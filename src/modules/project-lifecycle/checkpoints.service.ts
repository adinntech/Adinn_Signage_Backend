import { Types } from 'mongoose';
import { z } from 'zod';
import { env } from '../../config/env';
import { StationaryCheckpoint } from './tracking-evidence.model';
import { radiusFor } from './places';

/**
 * Stationary checkpoints (config v3 only): one record per 10-minute boundary of a confirmed stop, so Operations see a still person
 * without waiting for movement. Separate from STAY_UPDATE points (2 min, route evidence), stationary summaries (one per stop, sent at
 * departure) and the phone's raw 30 s samples (kept on the phone). Never a route point and never part of travelled distance.
 */
export const CHECKPOINT_INTERVAL_MS = 600_000;
/** Lowest session config version that produces checkpoints. v1 / v2 sessions keep their original rules (nothing is retrofitted). */
export const CHECKPOINT_MIN_CONFIG = 3;
const SEQ_TOLERANCE_MS = 5_000;
const FUTURE_TOLERANCE_MS = 2 * 60_000;
const MAX_AGE_MS = 30 * 24 * 3600_000;

const objectId = z.string().regex(/^[a-f\d]{24}$/i);
export const checkpointBody = z.object({
  eventId: z.string().trim().min(8).max(80),
  episodeId: z.string().trim().min(4).max(120),
  checkpointSeq: z.number().int().min(1).max(100_000),
  scheduledAt: z.coerce.date(),
  status: z.enum(['CAPTURED', 'PENDING']),
  reason: z.enum(['NO_GPS', 'GPS_WEAK']).nullable().optional(),
  capturedAt: z.coerce.date().optional(),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
  accuracy: z.number().min(0).max(100000).optional(),
  provider: z.string().trim().max(30).optional(),
  configVersion: z.number().int().min(1).max(9).optional(),
  /** Config v4: raw readings taken in this stop so far (count only). */
  rawCount: z.number().int().min(0).max(1_000_000).optional(),
  sessionIds: z.array(objectId).min(1).max(20),
  seq: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
  streamId: z.string().trim().min(4).max(80).optional(),
}).strict().superRefine((c, ctx) => {
  const hasFix = c.capturedAt !== undefined && c.lat !== undefined && c.lng !== undefined && c.accuracy !== undefined;
  const anyFix = c.capturedAt !== undefined || c.lat !== undefined || c.lng !== undefined || c.accuracy !== undefined || c.provider !== undefined;
  if (c.status === 'CAPTURED' && !hasFix) ctx.addIssue({ code: 'custom', message: 'A captured checkpoint needs capturedAt, lat, lng and accuracy' });
  // A pending checkpoint has no location at all: nothing may be reused or invented for it.
  if (c.status === 'PENDING' && anyFix) ctx.addIssue({ code: 'custom', message: 'A pending checkpoint carries no location' });
});
export type CheckpointInput = z.infer<typeof checkpointBody>;

export type CheckpointSess = { _id: Types.ObjectId; project: Types.ObjectId; trackingConfigVersion?: number | null };

function metres(a: { lat: number; lng: number }, b: { lat: number; lng: number }) {
  const r = Math.PI / 180;
  const dLat = (b.lat - a.lat) * r;
  const dLng = (b.lng - a.lng) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLng / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.sqrt(h));
}

/** Pure checks of one checkpoint (no database). Returns a refusal reason, or null when it may be stored. */
export function checkpointProblem(c: CheckpointInput, now: Date): string | null {
  if (+c.scheduledAt > +now + FUTURE_TOLERANCE_MS || +now - +c.scheduledAt > MAX_AGE_MS) return 'BAD_TIMESTAMP';
  if (c.status === 'CAPTURED') {
    if (c.lat === 0 && c.lng === 0) return 'INVALID_COORDINATES';
    if (c.accuracy! > env.STATIONARY_MAX_ACCURACY_M) return 'POOR_ACCURACY';
    const at = +c.capturedAt!;
    if (at > +now + FUTURE_TOLERANCE_MS) return 'BAD_TIMESTAMP';
    // The reading must belong to this boundary's window: at or after the boundary, before the next one.
    if (at < +c.scheduledAt - SEQ_TOLERANCE_MS || at >= +c.scheduledAt + CHECKPOINT_INTERVAL_MS + SEQ_TOLERANCE_MS) return 'OUTSIDE_WINDOW';
  }
  return null;
}

/**
 * Stores checkpoints for the sessions this phone may feed (caller already applied the owner / device / window rules and passes only
 * those sessions). Idempotent per (user, episodeId, checkpointSeq): a repeat is a duplicate; PENDING -> CAPTURED is the only change.
 * The boundary must agree with the episode's other checkpoints (scheduledAt differences = whole 10-minute steps).
 */
export async function ingestCheckpoints(
  userId: string, list: CheckpointInput[], sessionsFor: (c: CheckpointInput) => CheckpointSess[], deviceId: string | undefined, now: Date,
) {
  const accepted: string[] = [];
  const duplicate: string[] = [];
  const upgraded: string[] = [];
  const rejected: { eventId: string; reason: string }[] = [];
  const user = new Types.ObjectId(userId);
  for (const c of [...list].sort((a, b) => a.checkpointSeq - b.checkpointSeq)) {
    const bad = checkpointProblem(c, now);
    if (bad) { rejected.push({ eventId: c.eventId, reason: bad }); continue; }
    const all = sessionsFor(c);
    if (!all.length) { rejected.push({ eventId: c.eventId, reason: 'NO_VALID_SESSION' }); continue; }
    // Locked session config: only v3 sessions produce checkpoints (v1 / v2 rules are never reinterpreted).
    const sessions = all.filter((s) => (s.trackingConfigVersion ?? 1) >= CHECKPOINT_MIN_CONFIG);
    if (!sessions.length) { rejected.push({ eventId: c.eventId, reason: 'CONFIG_VERSION' }); continue; }
    const others = await StationaryCheckpoint.find({ user, episodeId: c.episodeId }).select('checkpointSeq scheduledAt status lat lng accuracy capturedAt').sort({ checkpointSeq: 1 }).lean();
    const ref = others.find((o) => o.checkpointSeq !== c.checkpointSeq);
    if (ref && Math.abs(+c.scheduledAt - +ref.scheduledAt - (c.checkpointSeq - ref.checkpointSeq) * CHECKPOINT_INTERVAL_MS) > SEQ_TOLERANCE_MS) {
      rejected.push({ eventId: c.eventId, reason: 'BAD_SEQUENCE' }); continue;
    }
    const same = others.find((o) => o.checkpointSeq === c.checkpointSeq);
    if (same && Math.abs(+same.scheduledAt - +c.scheduledAt) > SEQ_TOLERANCE_MS) { rejected.push({ eventId: c.eventId, reason: 'BAD_SEQUENCE' }); continue; }
    let distanceFromAnchorM: number | null = null;
    let outsideRadius = false;
    if (c.status === 'CAPTURED') {
      const anchor = others.find((o) => o.status === 'CAPTURED' && o.checkpointSeq < c.checkpointSeq && o.lat != null);
      if (anchor) {
        distanceFromAnchorM = Math.round(metres({ lat: anchor.lat!, lng: anchor.lng! }, { lat: c.lat!, lng: c.lng! }));
        outsideRadius = distanceFromAnchorM > radiusFor(sessions[0]!) + (anchor.accuracy ?? 0) + c.accuracy!;
      }
    }
    const fix = c.status === 'CAPTURED'
      ? { status: 'CAPTURED', reason: null, capturedAt: c.capturedAt, lat: c.lat, lng: c.lng, accuracy: c.accuracy, provider: c.provider ?? null, distanceFromAnchorM, outsideRadius, capturedReceivedAt: now, ...(c.rawCount !== undefined ? { rawCount: c.rawCount } : {}) }
      : {};
    if (!same) {
      const base = {
        user, eventId: c.eventId, deviceId: deviceId ?? null, streamId: c.streamId ?? null, seq: c.seq ?? null,
        sessions: sessions.map((s) => s._id), projects: [...new Set(sessions.map((s) => String(s.project)))].map((p) => new Types.ObjectId(p)),
        episodeId: c.episodeId, checkpointSeq: c.checkpointSeq, scheduledAt: c.scheduledAt, status: c.status, reason: c.status === 'PENDING' ? (c.reason ?? 'NO_GPS') : null,
        configVersion: c.configVersion ?? null, rawCount: c.rawCount ?? null, receivedAt: now,
      };
      const r = await StationaryCheckpoint.updateOne({ user, episodeId: c.episodeId, checkpointSeq: c.checkpointSeq }, { $setOnInsert: { ...base, ...fix } }, { upsert: true });
      if (r.upsertedCount) { accepted.push(c.eventId); continue; }
    }
    if (c.status === 'CAPTURED') {
      // Only a pending boundary may take its real reading later; a captured one never changes (compare-and-set on status).
      const u = await StationaryCheckpoint.updateOne({ user, episodeId: c.episodeId, checkpointSeq: c.checkpointSeq, status: 'PENDING' }, { $set: fix });
      if (u.modifiedCount) { upgraded.push(c.eventId); continue; }
    }
    duplicate.push(c.eventId);
  }
  return { accepted, upgraded, duplicate, rejected };
}

export type CheckpointView = {
  episodeId: string; checkpointSeq: number; scheduledAt: Date; status: 'CAPTURED' | 'PENDING'; reason: string | null; missed: boolean;
  capturedAt: Date | null; lat: number | null; lng: number | null; accuracy: number | null; distanceFromAnchorM: number | null; outsideRadius: boolean;
  receivedAt: Date; sync: 'ON_TIME' | 'DELAYED'; rawCount: number | null;
};

/** Checkpoints of the given sessions, per session in boundary order. A PENDING boundary whose window has closed reads `missed`. */
export async function checkpointsOf(ids: Types.ObjectId[], now = new Date()) {
  const out = new Map<string, CheckpointView[]>();
  if (!ids.length) return out;
  const rows = await StationaryCheckpoint.find({ sessions: { $in: ids } }).sort({ scheduledAt: 1, checkpointSeq: 1 }).limit(5000).lean();
  for (const r of rows) {
    const at = r.status === 'CAPTURED' ? (r.capturedReceivedAt ?? r.receivedAt) : r.receivedAt;
    const v: CheckpointView = {
      episodeId: r.episodeId, checkpointSeq: r.checkpointSeq, scheduledAt: r.scheduledAt, status: r.status as 'CAPTURED' | 'PENDING', reason: r.reason ?? null,
      missed: r.status === 'PENDING' && +now >= +r.scheduledAt + CHECKPOINT_INTERVAL_MS,
      capturedAt: r.capturedAt ?? null, lat: r.lat ?? null, lng: r.lng ?? null, accuracy: r.accuracy ?? null,
      distanceFromAnchorM: r.distanceFromAnchorM ?? null, outsideRadius: !!r.outsideRadius, receivedAt: at,
      rawCount: r.rawCount ?? null,
      sync: r.status === 'CAPTURED' && r.capturedAt && +at - +r.capturedAt > 15 * 60_000 ? 'DELAYED' : 'ON_TIME',
    };
    for (const s of r.sessions) { const k = String(s); if (!out.has(k)) out.set(k, []); out.get(k)!.push(v); }
  }
  return out;
}
