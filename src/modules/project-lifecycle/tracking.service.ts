import { Types } from 'mongoose';
import { z } from 'zod';
import { AppError } from '../../common/errors';
import { objectId, type Actor } from '../../common/query';
import { env } from '../../config/env';
import { notify } from '../notifications/notification.service';
import { Project } from '../projects/project.model';
import { stageRecipients } from '../recce-review/recceReview.common';
import { User } from '../users/user.model';
import { Site } from '../sites/site.model';
import { acceptOnDemand } from './capture.service';
import { reconcileAutoEndLocations } from './end-location';
import { emitPersisted } from './tracking.bus';
import { noteTrustedPoints } from './road-route.state';
import { StationaryObservation, StationarySummary } from './tracking-evidence.model';
import { ingestObservations, observationBody, RAW_BATCH_MAX } from './stationary-raw.service';
import { checkpointBody, ingestCheckpoints } from './checkpoints.service';
import { noteStream } from './tracking-stream';
import { healthOfState, trackingStateOf, type StateInput } from './tracking-state';
import { CAPTURE_MODES, FAULT_REASONS, LocationFix, MOTION_STATES, ProjectWorkSession, SHOP_EVENT_KINDS, SHOP_EVENT_REASONS, ShopInteraction, TrackingAlert, TrackingHeartbeat } from './lifecycle.model';

const oid = (v: string | Types.ObjectId) => new Types.ObjectId(String(v));
const MIN = 60_000;
export const alertMs = () => env.TRACKING_ALERT_MINUTES * MIN;
/**
 * A periodic fix captured BEFORE a session started never belongs to it (an offline point must not join a project started later), so
 * there is no start tolerance. The phone's own START reading is stored by the server from the Start request, not through here.
 * After End a 60 s grace covers the phone clock running slightly behind the server.
 */
const END_TOLERANCE_MS = 60_000;
const FUTURE_TOLERANCE_MS = 2 * MIN;
const MAX_AGE_MS = 30 * 24 * 3600_000;
/** Late = reached the server more than this long after it was captured (offline batch). */
const LATE_MS = 15 * MIN;

/* ------------------------------------------------ validators ------------------------------------------------ */

const eventId = z.string().trim().min(8).max(80);
/** Phase 4 (additive): position of a record in the phone's encrypted queue. Sent only to servers that answer `streamSeq: true`. */
const seqFields = { seq: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(), streamId: z.string().trim().min(4).max(80).optional() };
const summaryBody = z.object({
  eventId,
  from: z.coerce.date(),
  to: z.coerce.date(),
  observations: z.number().int().min(0).max(100000),
  usableObservations: z.number().int().min(0).max(100000),
  anchor: z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180), accuracy: z.number().min(0).max(100000), capturedAt: z.coerce.date() }).strict(),
  accuracyP50M: z.number().min(0).max(100000).nullable().optional(),
  maxSpreadM: z.number().min(0).max(1000000).nullable().optional(),
  endReason: z.enum(['DEPARTED', 'SESSION_ENDED', 'INTERRUPTED', 'SERVICE_STOPPED']).default('DEPARTED'),
  configVersion: z.number().int().min(1).max(9).optional(),
  episodeId: z.string().trim().min(4).max(120).optional(), // config v4
  rawCount: z.number().int().min(0).max(1_000_000).optional(), // config v4
  sessionIds: z.array(objectId).min(1).max(20),
  ...seqFields,
}).strict();
export const fixesBody = z.object({
  deviceId: z.string().trim().min(1).max(80).optional(),
  batchId: z.string().trim().min(1).max(80).optional(),
  fixes: z.array(z.object({
    eventId,
    capturedAt: z.coerce.date(),
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
    accuracy: z.number().min(0).max(100000),
    provider: z.string().trim().max(30).optional(),
    source: z.enum(['PERIODIC', 'ON_DEMAND']), // START / END fixes are made by the server from the Start / End requests
    captureRequestId: objectId.optional(), // ON_DEMAND only: the Operations request this reading answers
    sessionIds: z.array(objectId).min(1).max(20),
    elapsedMs: z.number().int().min(0).optional(),
    speed: z.number().min(0).max(300).optional(),
    bearing: z.number().min(0).max(360).optional(),
    mock: z.boolean().optional(),
    fixAgeMs: z.number().int().min(0).max(24 * 3600_000).optional(),
    // ON_DEMAND: sent by the phone with its Current Location reading (additive; older values unchanged).
    // AUTO_END_FINAL: the phone's last reading before the automatic End. STAY_UPDATE (config v2): the newest 20 s stationary sample,
    // sent about every 10 min while the person stays in one place (a real reading; sent only by phones holding a v2 grant).
    captureReason: z.enum(['SCHEDULED', 'REFINED', 'RESUMED', 'ON_DEMAND', 'AUTO_END_FINAL', 'STAY_UPDATE']).optional(),
    motionState: z.enum(MOTION_STATES).optional(), // additive, informational
    captureMode: z.enum(CAPTURE_MODES).optional(), // additive (Phase 3): which capture mode produced the reading
    configVersion: z.number().int().min(1).max(9).optional(), // additive (Phase 6): tracking config the phone ran when it captured
    ...seqFields,
  }).strict()).max(100).default([]),
  faults: z.array(z.object({ eventId, at: z.coerce.date(), reason: z.enum(FAULT_REASONS), sessionIds: z.array(objectId).min(1).max(20), ...seqFields }).strict()).max(50).default([]),
  /** Shop screen opened / closed in the app (interaction time, not physical arrival). */
  shopEvents: z.array(z.object({ eventId, at: z.coerce.date(), kind: z.enum(SHOP_EVENT_KINDS), reason: z.enum(SHOP_EVENT_REASONS), siteId: objectId, sessionIds: z.array(objectId).min(1).max(20) }).strict()).max(100).default([]),
  /** MOTION stationary heartbeats (additive): status only, no coordinate fields exist in this shape on purpose. */
  // `gpsAt` (additive, GPS recovery phase): time of the phone's newest usable GPS reading, null = none yet. Time only, no coordinate.
  // Sent only by phones the server told (`heartbeatGps` in the answer) that it understands the field.
  // Phase 3 (additive, `heartbeatReading`): newest reading of ANY quality (time + accuracy only) and the queue size, so the office can
  // tell "GPS weak" (readings, all too inaccurate) from "no reading at all".
  heartbeats: z.array(z.object({
    eventId, at: z.coerce.date(), motionState: z.enum(MOTION_STATES), sessionIds: z.array(objectId).min(1).max(20), gpsAt: z.coerce.date().nullable().optional(),
    lastReadingAt: z.coerce.date().nullable().optional(), lastReadingAccuracyM: z.number().min(0).max(100000).nullable().optional(),
    gpsAccuracyM: z.number().min(0).max(100000).nullable().optional(), pending: z.number().int().min(0).max(10_000_000).optional(),
    ...seqFields,
  }).strict()).max(50).default([]),
  /** Phase 4 (additive): the phone's queue position at upload time (no coordinate). */
  stream: z.object({ id: z.string().trim().min(4).max(80), highestSeq: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER), pending: z.number().int().min(0).max(10_000_000) }).strict().optional(),
  /** Phase 4 (additive): one summary per confirmed stop; the raw stationary readings stay on the phone. */
  stationarySummaries: z.array(summaryBody).max(50).default([]),
  /** Stationary checkpoints (additive, config v3): one per 10-minute boundary of a confirmed stop. */
  stationaryCheckpoints: z.array(checkpointBody).max(50).default([]),
  /** Raw 10 s readings (additive, config v4), sent in batches after a stop; own collection, never route points. */
  stationaryObservations: z.array(observationBody).max(RAW_BATCH_MAX).default([]),
}).strict();

/** Answer flags that tell a phone which additive fields this server understands (zod bodies are strict: older servers refuse them). */
export const TRACKING_CAPABILITIES = { heartbeatGps: true, heartbeatReading: true, streamSeq: true, stationarySummaryUpload: true, offlineEnd: true, recovery: true, stationaryCheckpointUpload: true, stationaryRawUpload: true } as const;

/** Quality label from horizontal accuracy (metres). Not an eligibility rule: a Low reading is stored as evidence and labelled. */
export function qualityOf(accuracy: number): 'PREFERRED' | 'ACCEPTABLE' | 'LOW' {
  return accuracy <= env.GPS_QUALITY_PREFERRED_M ? 'PREFERRED' : accuracy <= env.GPS_QUALITY_ACCEPTABLE_M ? 'ACCEPTABLE' : 'LOW';
}

/* ------------------------------------------------ geometry ------------------------------------------------ */

const R = 6371000;
export function metres(a: { lat: number; lng: number }, b: { lat: number; lng: number }) {
  const rad = (d: number) => (d * Math.PI) / 180;
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
/**
 * Rules for the ESTIMATED route distance only (Start / End verification keeps its own rules). Defaults: samples less accurate than
 * 200 m (the same limit photos use) and jumps faster than 150 km/h are left out. Configurable: ROUTE_MAX_ACCURACY_M, ROUTE_MAX_SPEED_KMH.
 */
export const routeRules = () => ({ maxAccuracyM: env.ROUTE_MAX_ACCURACY_M, maxSpeedKmh: env.ROUTE_MAX_SPEED_KMH });
export function routeOf<T extends { lat: number; lng: number; accuracy: number; capturedAt: Date }>(fixes: T[]) {
  const rules = routeRules();
  const kept: (T & { legM: number })[] = [];
  const skippedBy = { invalid: 0, poorAccuracy: 0, duplicate: 0, jump: 0 };
  let total = 0;
  // Offline batches arrive out of order: always walked in capture order. No point is invented for a missing interval.
  for (const f of [...fixes].sort((a, b) => +a.capturedAt - +b.capturedAt)) {
    if (!Number.isFinite(f.lat) || !Number.isFinite(f.lng) || Math.abs(f.lat) > 90 || Math.abs(f.lng) > 180 || (f.lat === 0 && f.lng === 0)) { skippedBy.invalid++; continue; }
    if (!(f.accuracy >= 0) || f.accuracy > rules.maxAccuracyM) { skippedBy.poorAccuracy++; continue; }
    const prev = kept[kept.length - 1];
    let leg = 0;
    if (prev) {
      leg = metres(prev, f);
      // The same reading twice (same time, or same place at the same second) adds nothing.
      if (+f.capturedAt === +prev.capturedAt) { skippedBy.duplicate++; continue; }
      const hours = (+f.capturedAt - +prev.capturedAt) / 3600_000;
      if (leg / 1000 / hours > rules.maxSpeedKmh) { skippedBy.jump++; continue; }
      total += leg;
    }
    kept.push({ ...f, legM: leg });
  }
  const skipped = skippedBy.invalid + skippedBy.poorAccuracy + skippedBy.duplicate + skippedBy.jump;
  return { points: kept, distanceM: total, skipped, skippedBy, rules };
}

/**
 * Estimated stationary time from ACCEPTED chronological fixes. A stay starts at its first reliable point (its anchor); each later point
 * within STATIONARY_RADIUS_M of the ANCHOR (not of the previous point, so slow drift cannot chain) extends it. A point further away
 * closes the stay and starts a new one. Readings less accurate than STATIONARY_MAX_ACCURACY_M are ignored (neither stay nor move).
 * Time counts only between consecutive in-stay points that are at most STATIONARY_MAX_GAP_MIN apart: a longer gap is MISSING, not stationary.
 * `current` stops growing when the last fix is stale (tracking interrupted) and is never "idle" evidence.
 */
export function stationaryOf<T extends { lat: number; lng: number; accuracy: number; capturedAt: Date }>(points: T[], opts: { now?: Date; active?: boolean; radiusM?: number } = {}) {
  const radius = opts.radiusM ?? env.STATIONARY_RADIUS_M;
  const maxGap = env.STATIONARY_MAX_GAP_MIN * MIN;
  const reliable = [...points].filter((p) => p.accuracy <= env.STATIONARY_MAX_ACCURACY_M).sort((a, b) => +a.capturedAt - +b.capturedAt);
  type Ep = { anchor: { lat: number; lng: number }; from: Date; to: Date; durationMs: number; points: number };
  const episodes: Ep[] = [];
  const missing: { from: Date; to: Date; ms: number }[] = [];
  let cur: Ep | null = null;
  let prev: T | null = null;
  for (const p of reliable) {
    if (prev && +p.capturedAt - +prev.capturedAt > maxGap) missing.push({ from: prev.capturedAt, to: p.capturedAt, ms: +p.capturedAt - +prev.capturedAt });
    if (cur && metres(cur.anchor, p) <= radius) {
      const gap = +p.capturedAt - +cur.to;
      if (gap <= maxGap) cur.durationMs += gap;
      cur.to = p.capturedAt;
      cur.points++;
    } else {
      cur = { anchor: { lat: p.lat, lng: p.lng }, from: p.capturedAt, to: p.capturedAt, durationMs: 0, points: 1 };
      episodes.push(cur);
    }
    prev = p;
  }
  const now = opts.now ?? new Date();
  const last = episodes[episodes.length - 1];
  const stale = !!last && !!opts.active && +now - +last.to > alertMs();
  const status = !last ? 'UNKNOWN' : stale ? 'STALE' : last.points >= 2 && last.durationMs > 0 ? 'STATIONARY' : 'MOVING_OR_NEW';
  return {
    radiusM: radius,
    status: status as 'UNKNOWN' | 'STALE' | 'STATIONARY' | 'MOVING_OR_NEW',
    current: last ? { since: last.from, lastAt: last.to, durationMs: last.durationMs, points: last.points, anchor: last.anchor } : null,
    episodes: episodes.filter((e) => e.points >= 2 && e.durationMs > 0).slice(-50),
    missingIntervals: missing.slice(-50),
    note: 'Estimated from GPS samples only. Time between samples more than ' + env.STATIONARY_MAX_GAP_MIN + ' minutes apart is not counted. It does not mean the person was idle.',
  };
}

/* ------------------------------------------------ session window ------------------------------------------------ */

type Sess = { _id: Types.ObjectId; project: Types.ObjectId; trackingConfigVersion?: number | null; startedAt: Date; endedAt: Date | null; deviceId?: string | null; tracking?: { boundDeviceId?: string | null } | null };
/**
 * Device binding (TRACKING_DEVICE_BOUND): may this upload's phone feed this session? A session bound at Start accepts only its own phone
 * (an upload without a phone id cannot prove it). A session without a binding (started before binding, or with the flag off) and any
 * session while the flag is off: true (the older behaviour). Judged per session, so a mismatch never blocks another session.
 */
export function deviceMayFeed(s: Sess, deviceId: string | undefined) {
  const bound = env.trackingDeviceBound ? s.tracking?.boundDeviceId ?? null : null;
  return !bound || bound === deviceId;
}
export function insideWindow(s: Sess, at: Date, now: Date) {
  const from = +s.startedAt;
  const to = (s.endedAt ? +s.endedAt : +now + FUTURE_TOLERANCE_MS) + END_TOLERANCE_MS;
  return +at >= from && +at <= to;
}

/* ------------------------------------------------ ingest ------------------------------------------------ */

/** The server's own START / END fix of a lifecycle request (idempotent per session + source). */
export async function recordLifecycleFix(userId: string, session: { _id: Types.ObjectId; project: Types.ObjectId }, source: 'START' | 'END', gps: { lat: number; lng: number; accuracy: number; deviceTime?: Date | null }, deviceId?: string | null) {
  const at = gps.deviceTime && Math.abs(+gps.deviceTime - Date.now()) < 24 * 3600_000 ? gps.deviceTime : new Date();
  const w = await LocationFix.updateOne(
    { user: oid(userId), eventId: `lifecycle:${session._id}:${source}` },
    { $setOnInsert: { user: oid(userId), eventId: `lifecycle:${session._id}:${source}`, deviceId: deviceId ?? null, capturedAt: at, receivedAt: new Date(), lat: gps.lat, lng: gps.lng, accuracy: gps.accuracy, provider: null, source, sessions: [session._id], projects: [session.project], verification: 'ACCEPTED', quality: qualityOf(gps.accuracy), via: 'APP' } },
    { upsert: true },
  );
  if (w.upsertedCount) emitPersisted({ eventId: `lifecycle:${session._id}:${source}`, projectId: String(session.project), sessionIds: [String(session._id)], userId, source, capturedAt: at, lat: gps.lat, lng: gps.lng, accuracy: gps.accuracy, quality: qualityOf(gps.accuracy), late: false, receivedAt: new Date() });
  return at;
}

export async function ingestFixes(actor: Actor, input: z.infer<typeof fixesBody>, opts: { via?: 'APP' | 'NATIVE'; grantMode?: 'INTERVAL' | 'MOTION' | null } = {}) {
  const now = new Date();
  const ids = [...new Set([...input.fixes.flatMap((f) => f.sessionIds), ...input.faults.flatMap((f) => f.sessionIds), ...input.shopEvents.flatMap((f) => f.sessionIds), ...input.heartbeats.flatMap((f) => f.sessionIds), ...input.stationarySummaries.flatMap((f) => f.sessionIds), ...input.stationaryCheckpoints.flatMap((f) => f.sessionIds), ...input.stationaryObservations.flatMap((f) => f.sessionIds)])];
  // Client ids are candidates only: a session counts when it belongs to THIS login.
  const candidates = ids.length ? ((await ProjectWorkSession.find({ _id: { $in: ids.map(oid) }, assignee: oid(actor.id) }).select('project startedAt endedAt deviceId tracking.boundDeviceId trackingConfigVersion').lean()) as unknown as Sess[]) : [];
  // A session of a deleted project takes nothing more.
  const alive = new Set((await Project.find({ _id: { $in: candidates.map((s) => s.project) }, deletedAt: null }).select('_id').lean()).map((p) => String(p._id)));
  const owned = candidates.filter((s) => alive.has(String(s.project)));
  const byId = new Map(owned.map((s) => [String(s._id), s]));
  const accepted: string[] = [];
  const duplicate: string[] = [];
  const rejected: { eventId: string; reason: string }[] = [];
  /** Stored as raw history only for at least one named session, because that session is bound to another phone. */
  const otherDevice: string[] = [];
  const touched = new Map<string, { newest: Date; eventId: string; fix: { lat: number; lng: number; accuracy: number }; n: number }>();

  const sorted = [...input.fixes].sort((a, b) => +a.capturedAt - +b.capturedAt);
  let prev: (typeof sorted)[number] | null = null;
  for (const f of sorted) {
    const at = f.capturedAt;
    if (f.source === 'ON_DEMAND') {
      // A manual reading: tied to its own request (never to client session ids), kept out of the periodic chain and of session health.
      const r = await acceptOnDemand(actor, f, input.deviceId, now, qualityOf, opts.via ?? 'APP');
      if (!r.ok) rejected.push({ eventId: f.eventId, reason: r.reason });
      else if (r.duplicate) duplicate.push(f.eventId);
      else accepted.push(f.eventId);
      continue;
    }
    if (f.lat === 0 && f.lng === 0) { rejected.push({ eventId: f.eventId, reason: 'INVALID_COORDINATES' }); continue; }
    if (+at > +now + FUTURE_TOLERANCE_MS) { rejected.push({ eventId: f.eventId, reason: 'FUTURE_TIMESTAMP' }); continue; }
    if (+now - +at > MAX_AGE_MS) { rejected.push({ eventId: f.eventId, reason: 'TOO_OLD' }); continue; }
    const named = f.sessionIds.map((id) => byId.get(id)).filter((s): s is Sess => !!s && insideWindow(s, at, now));
    if (!named.length) { rejected.push({ eventId: f.eventId, reason: 'NO_VALID_SESSION' }); continue; }
    // Device binding, per session: only the sessions this phone may feed take the reading; the others get it as raw history only.
    const sessions = named.filter((s) => deviceMayFeed(s, input.deviceId));
    const refused = named.filter((s) => !sessions.includes(s));
    // The phone's monotonic clock moves with real time even when the wall clock is changed: a big disagreement is flagged, not trusted.
    // One upload always comes from ONE phone (its grant's / request's device id), so consecutive readings of the batch share one monotonic
    // clock; a negative difference means the phone restarted between them (clock reset) and is not compared. (The earlier extra check
    // compared the upload's device id with itself and was always true; it is removed without changing the result.)
    let suspect = false;
    if (prev && f.elapsedMs != null && prev.elapsedMs != null) {
      const wall = +at - +prev.capturedAt;
      const mono = f.elapsedMs - prev.elapsedMs;
      if (mono >= 0 && Math.abs(wall - mono) > 5 * MIN) suspect = true;
    }
    prev = f;
    // Unbound (older) session started on another phone: kept and attached as before (the person may have switched phones) but marked.
    const other = !!input.deviceId && sessions.some((s) => s.deviceId && s.deviceId !== input.deviceId);
    const verification = !sessions.length ? 'OTHER_DEVICE' : suspect ? 'CLOCK_SUSPECT' : other ? 'OTHER_DEVICE' : +now - +at > LATE_MS ? 'ACCEPTED_LATE' : 'ACCEPTED';
    const r = await LocationFix.updateOne(
      { user: oid(actor.id), eventId: f.eventId },
      { $setOnInsert: { user: oid(actor.id), eventId: f.eventId, deviceId: input.deviceId ?? null, capturedAt: at, receivedAt: now, lat: f.lat, lng: f.lng, accuracy: f.accuracy, provider: f.provider ?? null, source: 'PERIODIC', sessions: sessions.map((s) => s._id), projects: [...new Set(named.map((s) => String(s.project)))].map(oid), ...(refused.length ? { otherDeviceSessions: refused.map((s) => s._id) } : {}), verification, elapsedMs: f.elapsedMs ?? null, batchId: input.batchId ?? null, speed: f.speed ?? null, bearing: f.bearing ?? null, mock: f.mock ?? null, fixAgeMs: f.fixAgeMs ?? null, quality: qualityOf(f.accuracy), captureReason: f.captureReason ?? null, motionState: f.motionState ?? null, captureMode: f.captureMode ?? null, via: opts.via ?? 'APP', streamId: f.streamId ?? null, seq: f.seq ?? null, configVersion: f.configVersion ?? null } },
      { upsert: true },
    );
    if (!r.upsertedCount) { duplicate.push(f.eventId); continue; }
    accepted.push(f.eventId);
    if (refused.length) otherDevice.push(f.eventId);
    // Published only after the write, once per project, and only with the sessions the reading belongs to (a duplicate was not written,
    // so it is not published again; a reading kept only as another phone's raw history is not published at all).
    // An older (unbound) session started on ANOTHER phone keeps this reading as raw history (attached + OTHER_DEVICE, as before), but it
    // never becomes that session's live location or a live map update: the route readers use the same owner rule (`trusted.ts`).
    const owned = sessions.filter((s) => !(input.deviceId && s.deviceId && s.deviceId !== input.deviceId));
    for (const pid of new Set(owned.map((s) => String(s.project)))) emitPersisted({ eventId: f.eventId, projectId: pid, sessionIds: owned.filter((s) => String(s.project) === pid).map((s) => String(s._id)), userId: actor.id, source: 'PERIODIC', capturedAt: at, lat: f.lat, lng: f.lng, accuracy: f.accuracy, quality: qualityOf(f.accuracy), late: +now - +at > LATE_MS, receivedAt: now, motionState: f.motionState ?? null });
    for (const s of owned) {
      const t = touched.get(String(s._id));
      const fx = { lat: f.lat, lng: f.lng, accuracy: f.accuracy };
      if (!t) touched.set(String(s._id), { newest: at, eventId: f.eventId, fix: fx, n: 1 });
      else { t.n++; if (+at > +t.newest || (+at === +t.newest && f.eventId > t.eventId)) { t.newest = at; t.eventId = f.eventId; t.fix = fx; } }
    }
  }

  for (const [sid, t] of touched) await touchSession(sid, t.newest, t.eventId, t.fix, t.n, now);
  // A late (offline) reading may improve the End location of a session the server ended automatically (bounded window; End time unchanged).
  if (touched.size) await reconcileAutoEndLocations([...touched.keys()], now);
  // Diagnostics: the capture mode the phone reports for this session (newest batch wins; absent = older app, not written).
  const modes = new Set(sorted.filter((f) => f.source !== 'ON_DEMAND' && f.captureMode).map((f) => f.captureMode!));
  if (modes.size === 1 && touched.size) await ProjectWorkSession.updateMany({ _id: { $in: [...touched.keys()].map(oid) }, endedAt: null }, { $set: { 'tracking.captureMode': [...modes][0] } });
  // Phase 2: new trusted readings may open an outstanding road-route batch (metadata only; never calls the road service, never throws).
  if (touched.size) await noteTrustedPoints([...touched.keys()]);

  for (const f of input.faults) {
    for (const id of f.sessionIds) {
      const s = byId.get(id);
      if (!s || s.endedAt) continue;
      if (!deviceMayFeed(s, input.deviceId)) continue; // another phone's GPS problem says nothing about the bound phone
      if (f.reason === 'RECOVERY_REQUIRED' || f.reason === 'RECOVERY_RESUMED') { await noteRecovery(s._id, f.reason, f.at); continue; }
      await ProjectWorkSession.updateOne({ _id: s._id, endedAt: null, $or: [{ 'tracking.failure.at': null }, { 'tracking.failure.at': { $lt: f.at } }] }, { $set: { 'tracking.failure': { reason: f.reason, at: f.at } } });
    }
  }

  // Phase 3e: the grant's stored capture mode labels every active session this phone may feed, ONCE (never overwritten later, so a
  // setting change never re-labels history). Same owner rule as a heartbeat. Older grants (null) and the app upload path write nothing.
  // A batch with only manual (ON_DEMAND) readings never touches session tracking (Current Location stays separate).
  if (opts.grantMode && (input.fixes.some((f) => f.source !== 'ON_DEMAND') || input.heartbeats.length > 0)) {
    const fed = owned.filter((s) => !s.endedAt && deviceMayFeed(s, input.deviceId) && !(input.deviceId && s.deviceId && s.deviceId !== input.deviceId)).map((s) => s._id);
    if (fed.length) await ProjectWorkSession.updateMany({ _id: { $in: fed }, endedAt: null, 'tracking.grantCaptureMode': null }, { $set: { 'tracking.grantCaptureMode': opts.grantMode } });
  }

  const shop = await ingestShopEvents(actor, input.shopEvents, byId, now);
  const heartbeats = await ingestHeartbeats(actor, input.heartbeats, byId, input.deviceId, now);
  const summaries = await ingestStationarySummaries(actor, input.stationarySummaries, byId, input.deviceId, now);
  // Same owner rule as a summary: sessions of this login that this phone may feed, inside their window at the boundary time.
  const checkpoints = await ingestCheckpoints(actor.id, input.stationaryCheckpoints, (c) => c.sessionIds.map((id) => byId.get(id))
    .filter((s): s is Sess => !!s && insideWindow(s, c.scheduledAt, now) && deviceMayFeed(s, input.deviceId) && !(input.deviceId && s.deviceId && s.deviceId !== input.deviceId)), input.deviceId, now);
  // Same owner rule, judged at the CAPTURE time: a batch that arrives long after the stop (or after End) is still valid.
  const observations = await ingestObservations(actor.id, input.stationaryObservations, (o) => o.sessionIds.map((id) => byId.get(id))
    .filter((s): s is Sess => !!s && insideWindow(s, o.capturedAt, now) && deviceMayFeed(s, input.deviceId) && !(input.deviceId && s.deviceId && s.deviceId !== input.deviceId)), input.deviceId, now);
  await noteStreams(actor, input, owned, now);

  const all = await ProjectWorkSession.find({ _id: { $in: ids.filter((i) => Types.ObjectId.isValid(i)).map(oid) }, assignee: oid(actor.id) }).select('project endedAt tracking.boundDeviceId').lean();
  // `otherDevice` (additive): the session is bound to another phone, so this phone's readings stay raw history for it.
  const live = new Map(all.map((s) => [String(s._id), { id: String(s._id), projectId: String(s.project), active: !s.endedAt && alive.has(String(s.project)), otherDevice: !deviceMayFeed(s as unknown as Sess, input.deviceId) }]));
  // `heartbeatGps` (additive): tells the phone this server accepts `gpsAt` on heartbeats (older servers refuse unknown fields).
  return { accepted, duplicate, rejected, otherDevice, shopEvents: shop, heartbeats, stationarySummaries: summaries, stationaryCheckpoints: checkpoints, stationaryObservations: observations, ...TRACKING_CAPABILITIES, sessions: ids.map((id) => live.get(id) ?? { id, projectId: null, active: false, otherDevice: false }) };
}

/**
 * MOTION stationary heartbeats: stored once per (user, eventId) and noted on every session this phone may feed (same owner rule as a
 * live location: device binding, and an unbound session started on another phone is not touched). They move `lastHeartbeatAt` only
 * forward, never `lastFix`, the route, the fix count or the live map. A heartbeat never resolves an alert by itself older than the window.
 *
 * GPS recovery phase (approved): a heartbeat WITH `gpsAt` (newer phones) keeps two signals apart: `lastHeartbeatAt` = the service is
 * alive, `lastGpsAt` = GPS really worked. Only a fresh `gpsAt` counts as tracking evidence and resolves an interruption; a fresh
 * heartbeat with an old / missing `gpsAt` is a GPS monitoring stall and must not hide it. Heartbeats WITHOUT the field (older phones)
 * keep the earlier rule unchanged.
 */
async function ingestHeartbeats(actor: Actor, list: z.infer<typeof fixesBody>['heartbeats'], byId: Map<string, Sess>, deviceId: string | undefined, now: Date) {
  const accepted: string[] = [];
  const duplicate: string[] = [];
  const rejected: { eventId: string; reason: string }[] = [];
  for (const h of [...list].sort((a, b) => +a.at - +b.at)) {
    if (+h.at > +now + FUTURE_TOLERANCE_MS || +now - +h.at > MAX_AGE_MS) { rejected.push({ eventId: h.eventId, reason: 'BAD_TIMESTAMP' }); continue; }
    const sessions = h.sessionIds.map((id) => byId.get(id))
      .filter((s): s is Sess => !!s && !s.endedAt && insideWindow(s, h.at, now) && deviceMayFeed(s, deviceId) && !(deviceId && s.deviceId && s.deviceId !== deviceId));
    if (!sessions.length) { rejected.push({ eventId: h.eventId, reason: 'NO_VALID_SESSION' }); continue; }
    const carriesGps = h.gpsAt !== undefined;
    // A reading time can never be later than the heartbeat that reports it (small clock slack); a bad value is stored as "none".
    const gpsAt = carriesGps && h.gpsAt && +h.gpsAt <= +h.at + FUTURE_TOLERANCE_MS && +h.gpsAt <= +now + FUTURE_TOLERANCE_MS ? h.gpsAt : null;
    const r = await TrackingHeartbeat.updateOne(
      { user: oid(actor.id), eventId: h.eventId },
      { $setOnInsert: { user: oid(actor.id), eventId: h.eventId, deviceId: deviceId ?? null, at: h.at, receivedAt: now, motionState: h.motionState, ...(carriesGps ? { gpsAt } : {}), ...(h.lastReadingAt !== undefined ? { lastReadingAt: h.lastReadingAt, lastReadingAccuracyM: h.lastReadingAccuracyM ?? null } : {}), ...(h.pending !== undefined ? { pending: h.pending } : {}), ...(h.streamId ? { streamId: h.streamId, seq: h.seq ?? null } : {}), sessions: sessions.map((s) => s._id), projects: [...new Set(sessions.map((s) => String(s.project)))].map(oid) } },
      { upsert: true },
    );
    if (!r.upsertedCount) { duplicate.push(h.eventId); continue; }
    accepted.push(h.eventId);
    for (const s of sessions) {
      const won = await ProjectWorkSession.updateOne(
        { _id: s._id, endedAt: null, $or: [{ 'tracking.lastHeartbeatAt': null }, { 'tracking.lastHeartbeatAt': { $lt: h.at } }] },
        { $set: { 'tracking.lastHeartbeatAt': h.at, 'tracking.motionState': h.motionState, 'tracking.captureMode': 'MOTION', 'tracking.lastSyncAt': now, ...(carriesGps ? { 'tracking.heartbeatGps': true } : {}) } },
      );
      if (won.modifiedCount && h.lastReadingAt !== undefined) {
        const reading = h.lastReadingAt && +h.lastReadingAt <= +h.at + FUTURE_TOLERANCE_MS ? h.lastReadingAt : null;
        await ProjectWorkSession.updateOne({ _id: s._id, endedAt: null }, { $set: { 'tracking.lastReadingAt': reading, 'tracking.lastReadingAccuracyM': reading ? h.lastReadingAccuracyM ?? null : null, ...(h.gpsAccuracyM != null ? { 'tracking.lastGpsAccuracyM': h.gpsAccuracyM } : {}) } });
      }
      if (!carriesGps) {
        // Older phone: a recent heartbeat proves the service runs again (earlier rule, unchanged; an old offline heartbeat never resolves it).
        if (won.modifiedCount && +now - +h.at <= alertMs()) {
          await ProjectWorkSession.updateOne({ _id: s._id, endedAt: null }, { $set: { 'tracking.health': 'TRACKING' } });
          await TrackingAlert.updateMany({ session: s._id, type: 'TRACKING_INTERRUPTED', resolvedAt: null }, { $set: { resolvedAt: now } });
        }
        continue;
      }
      if (!won.modifiedCount) await ProjectWorkSession.updateOne({ _id: s._id, endedAt: null }, { $set: { 'tracking.heartbeatGps': true } });
      // GPS evidence: only a usable reading inside this session's window, moved forward only (never by an older batch).
      if (!gpsAt || !insideWindow(s, gpsAt, now)) continue;
      const gpsWon = await ProjectWorkSession.updateOne(
        { _id: s._id, endedAt: null, $or: [{ 'tracking.lastGpsAt': null }, { 'tracking.lastGpsAt': { $lt: gpsAt } }] },
        { $set: { 'tracking.lastGpsAt': gpsAt } },
      );
      if (gpsWon.modifiedCount && +now - +gpsAt <= alertMs()) {
        await ProjectWorkSession.updateOne({ _id: s._id, endedAt: null }, { $set: { 'tracking.health': 'TRACKING' } });
        await TrackingAlert.updateMany({ session: s._id, type: 'TRACKING_INTERRUPTED', resolvedAt: null }, { $set: { resolvedAt: now } });
      }
    }
  }
  return { accepted, duplicate, rejected };
}

/**
 * Phase 5 recovery (visible, user-controlled): the phone reports RECOVERY_REQUIRED when it finds a session whose tracking service was
 * stopped (Force Stop, reboot, crash) and it did NOT restart on its own; RECOVERY_RESUMED when the person pressed Resume. Forward only.
 */
async function noteRecovery(sessionId: Types.ObjectId, reason: 'RECOVERY_REQUIRED' | 'RECOVERY_RESUMED', at: Date) {
  if (reason === 'RECOVERY_REQUIRED') {
    await ProjectWorkSession.updateOne({ _id: sessionId, endedAt: null, $or: [{ 'tracking.recovery.at': null }, { 'tracking.recovery.at': { $lt: at } }] }, { $set: { 'tracking.recovery': { required: true, reason: 'SERVICE_STOPPED', at, resolvedAt: null } } });
  } else {
    await ProjectWorkSession.updateOne({ _id: sessionId, endedAt: null, 'tracking.recovery.required': true, 'tracking.recovery.at': { $lte: at } }, { $set: { 'tracking.recovery.required': false, 'tracking.recovery.resolvedAt': at } });
  }
}

/**
 * Stationary summaries: one per (user, eventId), attached to the sessions this phone may feed (same owner rule as a live location).
 * Stored as evidence of a stop; never a route point and never part of distance. The anchor must be a reading inside the stop.
 */
async function ingestStationarySummaries(actor: Actor, list: z.infer<typeof fixesBody>['stationarySummaries'], byId: Map<string, Sess>, deviceId: string | undefined, now: Date) {
  const accepted: string[] = [];
  const duplicate: string[] = [];
  const rejected: { eventId: string; reason: string }[] = [];
  for (const m of list) {
    if (+m.to < +m.from || +m.anchor.capturedAt < +m.from - FUTURE_TOLERANCE_MS || +m.anchor.capturedAt > +m.to + FUTURE_TOLERANCE_MS) { rejected.push({ eventId: m.eventId, reason: 'BAD_RANGE' }); continue; }
    if (+m.to > +now + FUTURE_TOLERANCE_MS || +now - +m.from > MAX_AGE_MS) { rejected.push({ eventId: m.eventId, reason: 'BAD_TIMESTAMP' }); continue; }
    if (m.anchor.lat === 0 && m.anchor.lng === 0) { rejected.push({ eventId: m.eventId, reason: 'INVALID_COORDINATES' }); continue; }
    if (m.usableObservations > m.observations) { rejected.push({ eventId: m.eventId, reason: 'BAD_COUNTS' }); continue; }
    const sessions = m.sessionIds.map((id) => byId.get(id))
      .filter((s): s is Sess => !!s && insideWindow(s, m.from, now) && deviceMayFeed(s, deviceId) && !(deviceId && s.deviceId && s.deviceId !== deviceId));
    if (!sessions.length) { rejected.push({ eventId: m.eventId, reason: 'NO_VALID_SESSION' }); continue; }
    const r = await StationarySummary.updateOne(
      { user: oid(actor.id), eventId: m.eventId },
      { $setOnInsert: { user: oid(actor.id), eventId: m.eventId, deviceId: deviceId ?? null, streamId: m.streamId ?? null, seq: m.seq ?? null, sessions: sessions.map((s) => s._id), projects: [...new Set(sessions.map((s) => String(s.project)))].map(oid), from: m.from, to: m.to, observations: m.observations, usableObservations: m.usableObservations, anchor: m.anchor, accuracyP50M: m.accuracyP50M ?? null, maxSpreadM: m.maxSpreadM ?? null, episodeId: m.episodeId ?? null, rawCount: m.rawCount ?? null, endReason: m.endReason, configVersion: m.configVersion ?? null, receivedAt: now } },
      { upsert: true },
    );
    (r.upsertedCount ? accepted : duplicate).push(m.eventId);
  }
  return { accepted, duplicate, rejected };
}

/** Sequence bookkeeping of this upload (every record that carried a seq, accepted or duplicate) + the phone's queue report. */
async function noteStreams(actor: Actor, input: z.infer<typeof fixesBody>, owned: Sess[], now: Date) {
  const per = new Map<string, number[]>();
  const add = (r: { streamId?: string; seq?: number }) => { if (r.streamId && r.seq) per.set(r.streamId, [...(per.get(r.streamId) ?? []), r.seq]); };
  [...input.fixes, ...input.faults, ...input.heartbeats, ...input.stationarySummaries, ...input.stationaryCheckpoints].forEach(add);
  if (input.stream && !per.has(input.stream.id)) per.set(input.stream.id, []);
  if (!per.size) return;
  const sessionIds = owned.filter((s) => deviceMayFeed(s, input.deviceId)).map((s) => s._id);
  for (const [streamId, seqs] of per) {
    const report = input.stream?.id === streamId ? { highestSeq: input.stream.highestSeq, pending: input.stream.pending } : null;
    await noteStream({ userId: actor.id, deviceId: input.deviceId ?? null, streamId, seqs, report, sessionIds, now });
  }
  if (input.stream) {
    // Ended sessions too: an offline End is followed by the upload of what was still waiting, and the office sees it drain.
    const mine = owned.filter((s) => deviceMayFeed(s, input.deviceId) && !(input.deviceId && s.deviceId && s.deviceId !== input.deviceId)).map((s) => s._id);
    if (mine.length) await ProjectWorkSession.updateMany({ _id: { $in: mine }, $or: [{ 'tracking.sync.reportedAt': null }, { 'tracking.sync.reportedAt': { $lte: now } }] }, { $set: { 'tracking.sync': { pending: input.stream.pending, highestSeq: input.stream.highestSeq, streamId: input.stream.id, reportedAt: now } } });
  }
}

/**
 * Shop interaction events: stored once per (event, session) for every candidate session whose project owns the shop and whose time
 * window holds the event. The shop must be assigned to this login (or, for a vendor, be one of the company's shops).
 */
async function ingestShopEvents(actor: Actor, events: z.infer<typeof fixesBody>['shopEvents'], byId: Map<string, Sess>, now: Date) {
  const accepted: string[] = [];
  const duplicate: string[] = [];
  const rejected: { eventId: string; reason: string }[] = [];
  if (!events.length) return { accepted, duplicate, rejected };
  const me = await User.findById(actor.id).select('vendorId').lean();
  const sites = new Map((await Site.find({ _id: { $in: [...new Set(events.map((e) => e.siteId))].map(oid) }, deletedAt: null }).select('project assignedTo vendor').lean()).map((x) => [String(x._id), x]));
  for (const e of events) {
    const site = sites.get(e.siteId);
    const mine = site && (String(site.assignedTo ?? '') === actor.id || (!site.assignedTo && me?.vendorId && String(site.vendor ?? '') === String(me.vendorId)));
    if (!site || !mine) { rejected.push({ eventId: e.eventId, reason: 'SHOP_NOT_YOURS' }); continue; }
    if (+e.at > +now + FUTURE_TOLERANCE_MS || +now - +e.at > MAX_AGE_MS) { rejected.push({ eventId: e.eventId, reason: 'BAD_TIMESTAMP' }); continue; }
    const sessions = e.sessionIds.map((id) => byId.get(id)).filter((s): s is Sess => !!s && String(s.project) === String(site.project) && insideWindow(s, e.at, now));
    if (!sessions.length) { rejected.push({ eventId: e.eventId, reason: 'NO_VALID_SESSION' }); continue; }
    let added = 0;
    for (const s of sessions) {
      const r = await ShopInteraction.updateOne({ user: oid(actor.id), eventId: e.eventId, session: s._id }, { $setOnInsert: { user: oid(actor.id), eventId: e.eventId, session: s._id, project: s.project, site: site._id, kind: e.kind, reason: e.reason, at: e.at, receivedAt: now } }, { upsert: true });
      added += r.upsertedCount;
    }
    (added ? accepted : duplicate).push(e.eventId);
  }
  return { accepted, duplicate, rejected };
}

/**
 * Records the newest accepted fix on an ACTIVE session; a recent fix resolves the open alert, an old offline batch never does.
 * Ordering is decided by the database, not by an earlier read: the last-fix write is ONE conditional update that applies only while the
 * stored `lastFixAt` is older (or equal with a smaller event id: stable tie-breaker), so concurrent / delayed batches can never put an
 * older reading over a newer one. `receivedAt` stays on the fix itself (`lastSyncAt` = server time of this write).
 */
export async function touchSession(sessionId: string, newest: Date, eventId: string, fix: { lat: number; lng: number; accuracy: number }, n: number, now: Date) {
  const won = await ProjectWorkSession.updateOne(
    { _id: sessionId, endedAt: null, $or: [{ 'tracking.lastFixAt': null }, { 'tracking.lastFixAt': { $lt: newest } }, { 'tracking.lastFixAt': newest, 'tracking.lastFixEventId': { $lt: eventId } }] },
    { $set: { 'tracking.lastFixAt': newest, 'tracking.lastFix': fix, 'tracking.lastFixEventId': eventId, 'tracking.lastGpsAccuracyM': fix.accuracy } },
  );
  const s = await ProjectWorkSession.findOneAndUpdate({ _id: sessionId, endedAt: null }, { $set: { 'tracking.lastSyncAt': now }, $inc: { 'tracking.fixCount': n } }, { returnDocument: 'after' }).select('tracking').lean();
  if (!s) return; // ended session: history only, health stays STOPPED
  const effective = s.tracking?.lastFixAt;
  const recent = !!effective && +now - +effective <= alertMs();
  // Health follows the stored newest fix; set only while that fix is still the stored one (a newer write in between already decided).
  if (recent && s.tracking?.health !== 'TRACKING') await ProjectWorkSession.updateOne({ _id: sessionId, endedAt: null, 'tracking.lastFixAt': effective }, { $set: { 'tracking.health': 'TRACKING' } });
  if (won.modifiedCount && +now - +newest <= alertMs()) await TrackingAlert.updateMany({ session: oid(sessionId), type: 'TRACKING_INTERRUPTED', resolvedAt: null }, { $set: { resolvedAt: now } });
}

/* ------------------------------------------------ sweep: interruption + long running alerts ------------------------------------------------ */

async function officeRecipients(projectId: Types.ObjectId) {
  return [...(await stageRecipients('OPS', projectId)), ...(await stageRecipients('CS', projectId))];
}

/**
 * Newest proof that tracking works: the newest accepted fix or (MOTION) GPS liveness ([gpsLivenessAt]); the session start when
 * neither exists. Without heartbeats this is exactly the old `lastFixAt ?? startedAt`.
 */
type TrackingTimes = { lastFixAt?: Date | null; lastHeartbeatAt?: Date | null; lastGpsAt?: Date | null; heartbeatGps?: boolean | null };
export function trackingEvidenceAt(s: { startedAt: Date; tracking?: TrackingTimes | null }) {
  const fix = s.tracking?.lastFixAt ? +s.tracking.lastFixAt : 0;
  const live = gpsLivenessAt(s.tracking);
  const best = Math.max(fix, live ? +live : 0);
  return best > 0 ? new Date(best) : s.startedAt;
}

/**
 * MOTION GPS liveness without a stored point: a phone that sends `gpsAt` is judged by its last usable GPS reading only (a service
 * heartbeat is not GPS evidence: approved GPS recovery rule). An older phone (no `gpsAt`) keeps the earlier heartbeat rule.
 */
export function gpsLivenessAt(t: TrackingTimes | null | undefined): Date | null {
  if (!t) return null;
  return t.heartbeatGps ? t.lastGpsAt ?? null : t.lastHeartbeatAt ?? null;
}

/**
 * GPS monitoring stall: the tracking service still reports (a heartbeat inside the alert window) but GPS evidence is older than the
 * window. Only for phones that send `gpsAt` (older phones cannot tell the two apart). Status only; it never ends a session.
 */
export function monitoringStalled(s: { startedAt: Date; endedAt?: Date | null; tracking?: TrackingTimes | null }, now: Date) {
  if (s.endedAt || !s.tracking?.heartbeatGps || !s.tracking.lastHeartbeatAt) return false;
  const hbFresh = +now - +s.tracking.lastHeartbeatAt <= alertMs();
  return hbFresh && +now - +trackingEvidenceAt(s) > alertMs();
}

/** Every few minutes: marks stale active sessions, opens ONE alert per interruption episode, warns about long sessions. */
export async function sweepTracking(now = new Date()) {
  const all = await ProjectWorkSession.find({ endedAt: null }).select('project assignee channel startedAt tracking').lean();
  const live = new Set((await Project.find({ _id: { $in: [...new Set(all.map((s) => String(s.project)))].map(oid) }, deletedAt: null }).select('_id').lean()).map((p) => String(p._id)));
  const active = all.filter((s) => live.has(String(s.project))); // a deleted project raises no alert
  const opened = new Map<string, { project: Types.ObjectId; code: string; alertId: Types.ObjectId; reason: string }[]>();
  const codes = new Map((await Project.find({ _id: { $in: [...new Set(active.map((s) => String(s.project)))].map(oid) } }).select('code').lean()).map((p) => [String(p._id), p.code]));
  for (const s of active) {
    const ref = trackingEvidenceAt(s);
    // Phase 3: the tracking state decides. A confirmed stationary person whose service still reports (fresh heartbeat) is
    // STATIONARY_ACTIVE: tracking, no alert, even while GPS gives no new point (the earlier rule called that INTERRUPTED).
    const d = trackingStateOf(s as StateInput, now, alertMs());
    const health = healthOfState(d, s as StateInput, now, alertMs());
    const tr = s.tracking as { state?: string | null; stateReason?: string | null } | undefined;
    if (s.tracking?.health !== health || tr?.state !== d.state || tr?.stateReason !== d.reason) {
      await ProjectWorkSession.updateOne({ _id: s._id, endedAt: null }, { $set: { 'tracking.health': health, 'tracking.state': d.state, 'tracking.stateReason': d.reason, ...(tr?.state !== d.state ? { 'tracking.stateAt': now } : {}) } });
    }
    if (d.state === 'STATIONARY_ACTIVE') await TrackingAlert.updateMany({ session: s._id, type: 'TRACKING_INTERRUPTED', resolvedAt: null }, { $set: { resolvedAt: now } });
    if (health === 'INTERRUPTED') {
      // A reported fault explains the gap first; otherwise a still-reporting service with no usable GPS is a MONITORING_STALLED
      // (state GPS_WEAK), a stopped service the person must resume is RECOVERY_REQUIRED.
      const reason = d.state === 'RECOVERY_REQUIRED' ? 'RECOVERY_REQUIRED' : d.state === 'LOCATION_BLOCKED' ? d.reason : s.tracking?.failure && s.tracking.failure.at && +s.tracking.failure.at >= +ref ? s.tracking.failure.reason! : d.state === 'GPS_WEAK' || monitoringStalled(s, now) ? 'MONITORING_STALLED' : 'UNKNOWN';
      const r = await TrackingAlert.updateOne({ session: s._id, type: 'TRACKING_INTERRUPTED', resolvedAt: null }, { $setOnInsert: { project: s.project, session: s._id, user: s.assignee, type: 'TRACKING_INTERRUPTED', reason, openedAt: now, lastFixAt: s.tracking?.lastFixAt ?? null, lastSyncAt: s.tracking?.lastSyncAt ?? null } }, { upsert: true });
      if (r.upsertedId) {
        const key = String(s.assignee);
        opened.set(key, [...(opened.get(key) ?? []), { project: s.project, code: codes.get(String(s.project)) ?? '', alertId: r.upsertedId as Types.ObjectId, reason }]);
      }
    }
    if (+now - +s.startedAt > env.SESSION_LONG_RUNNING_HOURS * 3600_000 && !s.tracking?.longRunningAlertedAt) {
      const done = await ProjectWorkSession.updateOne({ _id: s._id, endedAt: null, 'tracking.longRunningAlertedAt': null }, { $set: { 'tracking.longRunningAlertedAt': now } });
      if (done.modifiedCount) {
        await TrackingAlert.create({ project: s.project, session: s._id, user: s.assignee, type: 'LONG_RUNNING', openedAt: now, resolvedAt: null });
        const proj = { _id: s.project, code: codes.get(String(s.project)) ?? '' };
        await notify({ recipients: await officeRecipients(s.project), kind: 'ACTIVITY', title: 'Long-running recce session', body: `A recce session on ${proj.code} has been active for more than ${env.SESSION_LONG_RUNNING_HOURS} hours. Check it and force-end it if needed.`, project: proj, path: `/recce-tracking?project=${String(s.project)}`, dedupe: (r) => `long-running:${String(s._id)}:${r}` });
      }
    }
  }
  for (const [userId, list] of opened) {
    // The person gets ONE notification even when the same phone affects several projects; the office gets one per project.
    // Kind TRACKING_ALERT: the phone opens its tracking status screen (with the real cause) from it. The project codes are listed once.
    // A GPS monitoring stall (service alive, no usable GPS) gets its own wording: the phone is running, the GPS is not giving a fix.
    const stalled = list.every((x) => x.reason === 'MONITORING_STALLED');
    const body = stalled
      ? `Tracking is running but GPS has not given a usable location for more than ${env.TRACKING_ALERT_MINUTES} minutes. Please check that Location is ON and move to an open area.`
      : `Your project location has not been updated for more than ${env.TRACKING_ALERT_MINUTES} minutes. Please check your GPS, internet connection and app permissions.`;
    await notify({ recipients: [userId], kind: 'TRACKING_ALERT', title: 'Location Not Updated', body: `${body} Projects: ${[...new Set(list.map((x) => x.code))].join(', ')}.`, path: 'tracking', dedupe: () => `track-user:${String(list[0]!.alertId)}` });
    const person = await User.findById(userId).select('name').lean();
    for (const a of list) {
      const what = a.reason === 'MONITORING_STALLED' ? `tracking is running but GPS gave no usable location for more than ${env.TRACKING_ALERT_MINUTES} minutes` : `no location for more than ${env.TRACKING_ALERT_MINUTES} minutes`;
      await notify({ recipients: await officeRecipients(a.project), kind: 'ACTIVITY', title: 'Recce tracking interrupted', body: `${person?.name ?? 'A recce person'}: ${what} on ${a.code}.`, project: { _id: a.project, code: a.code }, path: `/recce-tracking?project=${String(a.project)}`, dedupe: (r) => `track-office:${String(a.alertId)}:${r}` });
    }
  }
  return { checked: active.length, opened: [...opened.values()].flat().length };
}

export function startTrackingSweep() {
  if (!env.projectLifecycle) return;
  const t = setInterval(() => void sweepTracking().catch((e) => console.error('tracking sweep failed', e)), env.TRACKING_SWEEP_MINUTES * MIN);
  t.unref();
  return t;
}

/**
 * Retention of the periodic GPS history ONLY. Never touched: START / END fixes, session metadata (times, durations, snapshots),
 * alerts, audit, photos, PDFs and shop submissions. A periodic fix is one reading shared by every session it belongs to, so it goes
 * only when the reading itself is older than GPS_RETENTION_DAYS (same age for every project it serves).
 * `dryRun` (the default) only counts. Bounded batches; safe to run again (idempotent). Off in the job unless GPS_RETENTION_PURGE=true.
 */
export async function purgePeriodicFixes(opts: { now?: Date; dryRun?: boolean; batch?: number; maxBatches?: number } = {}) {
  const now = opts.now ?? new Date();
  const cutoff = new Date(+now - env.GPS_RETENTION_DAYS * 24 * 3600_000);
  const filter = { source: 'PERIODIC' as const, capturedAt: { $lt: cutoff } };
  const matched = await LocationFix.countDocuments(filter);
  if (opts.dryRun !== false) return { dryRun: true, cutoff, matched, deleted: 0 };
  const batch = opts.batch ?? env.GPS_RETENTION_BATCH;
  let deleted = 0;
  for (let i = 0; i < (opts.maxBatches ?? 1000); i++) {
    const ids = (await LocationFix.find(filter).select('_id').limit(batch).lean<{ _id: Types.ObjectId }[]>()).map((d) => d._id);
    if (!ids.length) break;
    deleted += (await LocationFix.deleteMany({ _id: { $in: ids }, source: 'PERIODIC' })).deletedCount ?? 0;
  }
  // Raw stationary readings follow the same age rule and the same switch (only readings the server holds are ever removed here).
  for (let i = 0; i < (opts.maxBatches ?? 1000); i++) {
    const ids = (await StationaryObservation.find({ capturedAt: { $lt: cutoff } }).select('_id').limit(batch).lean()).map((d) => d._id);
    if (!ids.length) break;
    await StationaryObservation.deleteMany({ _id: { $in: ids } });
  }
  console.log(JSON.stringify({ event: 'GPS_RETENTION_PURGE', cutoff: cutoff.toISOString(), retentionDays: env.GPS_RETENTION_DAYS, matched, deleted, at: now.toISOString() }));
  return { dryRun: false, cutoff, matched, deleted };
}
export function startFixRetention() {
  if (env.GPS_RETENTION_PURGE !== 'true') return;
  const run = () => void purgePeriodicFixes({ dryRun: false }).catch((e) => console.error('gps retention failed', e));
  run();
  const t = setInterval(run, 24 * 3600_000);
  t.unref();
}

/* ------------------------------------------------ logout guard ------------------------------------------------ */

/** The projects this login still has an active work session on (a normal logout is refused while there are any). */
export async function activeSessionsOf(userId: string) {
  const list = await ProjectWorkSession.find({ assignee: oid(userId), endedAt: null }).select('project').lean();
  if (!list.length) return [];
  // A session left on a deleted project never blocks sign out.
  const projects = await Project.find({ _id: { $in: list.map((s) => s.project) }, deletedAt: null }).select('code').lean();
  return projects.map((p) => ({ projectId: String(p._id), code: p.code }));
}
export async function assertNoActiveSessions(userId: string) {
  if (!env.projectLifecycle) return;
  const active = await activeSessionsOf(userId);
  if (active.length) throw new AppError(409, 'ACTIVE_SESSIONS', `End all active projects before logging out (${active.map((a) => a.code).join(', ')}).`, active.map((a) => ({ path: a.projectId, message: a.code })));
}
