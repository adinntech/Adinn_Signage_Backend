import { manualPoints } from './capture.service';
import { checkpointsOf } from './checkpoints.service';
import { episodesOf } from './stationary-raw.service';
import ExcelJS from 'exceljs';
import { onSessionForceEnded } from '../travel/travel.service';
import { Types } from 'mongoose';
import { z } from 'zod';
import { AppError } from '../../common/errors';
import { assertProjectAccess } from '../../common/project-access';
import { objectId, type Actor } from '../../common/query';
import { env } from '../../config/env';
import { recordAudit } from '../audit/audit.service';
import { AuditLog } from '../audit/auditLog.model';
import { notify } from '../notifications/notification.service';
import { Project } from '../projects/project.model';
import { Site } from '../sites/site.model';
import { User } from '../users/user.model';
import { Vendor } from '../vendors/vendor.model';
import { LocationFix, ProjectLifecycle, ProjectWorkSession, ShopInteraction, TrackingAlert, TrackingHeartbeat } from './lifecycle.model';
import { RecceSubmission } from '../recce-review/recceReview.model';
import { emitSessionEnded } from './tracking.bus';
import { trackingStateOf, type StateInput } from './tracking-state';
import { alertMs, gpsLivenessAt, metres, monitoringStalled, routeOf, stationaryOf, trackingEvidenceAt } from './tracking.service';
import { isStateNote, sessionPeriods } from './periods';
import { trustedFixes, trustedLast, type TrustSession } from './trusted';

/**
 * Phase 3e: freshness of a shown position. `stale` = neither the last accepted fix nor a (MOTION) stationary heartbeat is inside the alert
 * window (same evidence rule as the sweep, `trackingEvidenceAt`). `stationary` = the fix itself is old but a recent heartbeat proves the
 * service runs and the person has not moved: the shown point stays the real last fix with its real time (nothing is moved or invented).
 * Without heartbeats (INTERVAL, ON_DEMAND, older phones) this is exactly the old fix-only rule.
 */
/**
 * Period View of one session: phone-confirmed motion states (status-only state notes + stationary heartbeats; trusted GPS points as
 * liveness only) when the phone sent notes, else the existing GPS timeline. Counts use the accepted route points only.
 */
function periodsFor(
  s: { startedAt: Date; endedAt?: Date | null },
  trusted: { capturedAt: Date }[],
  accepted: { capturedAt: Date }[],
  intervals: Parameters<typeof sessionPeriods>[0]['intervals'],
  allNotes: { at: Date; motionState?: string | null; eventId?: string | null; gpsAt?: Date | null }[],
  now: Date,
) {
  // GPS recovery rule: a heartbeat that reports its last usable GPS reading is state evidence only while that reading is recent; during
  // a GPS stall it proves the service ran, not where the person was, so the gap rule shows Unknown. Older phones (no gpsAt) unchanged.
  const notes = allNotes.filter((h) => h.gpsAt === undefined || (!!h.gpsAt && +h.at - +h.gpsAt <= alertMs()));
  // GPS points prove tracking was alive (state null); the phone's state comes from its notes and stationary heartbeats only.
  const evidence = [...trusted.map((f) => ({ at: f.capturedAt, state: null })), ...notes.map((h) => ({ at: h.at, state: h.motionState ?? null }))];
  const p = sessionPeriods({ startedAt: s.startedAt, endedAt: s.endedAt ?? null, now, evidence, points: accepted, intervals, hasStateNotes: notes.some((h) => isStateNote(h.eventId)) });
  return { periodBasis: p.basis, periods: p.periods };
}

/**
 * `liveAt` = the MOTION liveness time ([gpsLivenessAt]): the last usable GPS reading for phones that report it, the last heartbeat
 * for older phones. A running service with a stuck GPS therefore shows "Not recent", never "Current location — Stationary".
 */
export function positionFreshness(fixAt: Date | null | undefined, liveAt: Date | null | undefined, now: Date) {
  const windowMs = env.TRACKING_ALERT_MINUTES * 60_000;
  const fixStale = !fixAt || +now - +fixAt > windowMs;
  const heartbeatFresh = !!liveAt && +now - +liveAt <= windowMs && +liveAt <= +now + 60_000;
  return { stale: fixStale && !heartbeatFresh, stationary: fixStale && heartbeatFresh };
}

/** Additive tracking-health facts kept apart (GPS recovery phase): last usable GPS reading and a GPS monitoring stall. */
function gpsHealth(s: { startedAt: Date; endedAt?: Date | null; tracking?: unknown }, now: Date) {
  const t = s.tracking as { lastGpsAt?: Date | null; heartbeatGps?: boolean | null; recovery?: { required?: boolean | null; reason?: string | null; at?: Date | null } | null } | null | undefined;
  // Phase 3 (additive): tracking state kept apart from the lifecycle, with the last GPS evidence and the last heartbeat shown separately.
  const d = trackingStateOf(s as StateInput, now, alertMs());
  return {
    lastGpsAt: t?.lastGpsAt ?? null, monitoringStalled: monitoringStalled(s as Parameters<typeof monitoringStalled>[0], now),
    state: d.state, stateReason: d.reason, lastGpsEvidenceAt: d.lastGpsAt, lastReadingAt: d.lastReadingAt, lastReadingAccuracyM: d.lastReadingAccuracyM,
    lastGpsAccuracyM: d.lastGpsAccuracyM, sync: d.sync, pendingReported: d.pending,
    recovery: t?.recovery?.required ? { required: true, reason: t.recovery.reason ?? null, at: t.recovery.at ?? null } : null,
  };
}
import { buildRoadRoute, planRoad, type PlanOpts, confirmationOf, dayKeyIST, endpointHash, LOAD_MAX_REQUESTS, pairId, PERMANENT_UNCERTAIN, planSummary, ROAD_GAP_MS, ROAD_MODE, roadProviderName, roadUsageShared, supportsRoad, travelPairRule, type PairPlan, type RoadPoint, type RoadSegment } from './road-route';
import { RoadSegmentOutcome } from './road-route.outcome.model';
import { claimBuild, expiredSavedCount, gapDetails, lateArrivalCount, matchSaved, releaseBuild, savedAsSegment, savedSegments, saveSegments, waitForBuild } from './estimated-route.service';
import { eligibleRoutePoints, onSessionEndedRoute, roadDisabledReason, roadRouteOn, routeJobsOn, routeStateOf, trackedRoadBuild } from './road-route.state';
import { RoadRouteRequest } from './road-route.model';
import { BikeJourney, TravelRecord } from '../travel/travel.model';
import { timelineOf } from './timeline';
import { labelEpisodes, placeContext, radiusFor } from './places';
import { analyticsOf, sessionDistances } from './analytics.service';

const oid = (v: string | Types.ObjectId) => new Types.ObjectId(String(v));
const MAX_ROUTE_POINTS = 1500;
const VISIT_RADIUS_M = 100; // supporting evidence only, never what decides a visit

/* ------------------------------------------------ validators ------------------------------------------------ */

export const sessionsQuery = z.object({
  personId: objectId.optional(),
  type: z.enum(['IN_HOUSE', 'VENDOR']).optional(),
  status: z.enum(['ACTIVE', 'ENDED']).optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
export const sessionParam = z.object({ projectId: objectId, sessionId: objectId });
/** Optional day scope of the road route: a real calendar day, read as an Asia/Kolkata day. Strict: a mistyped parameter never routes the whole session. */
const istDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD').refine((v) => { const d = new Date(`${v}T00:00:00Z`); return !Number.isNaN(+d) && d.toISOString().slice(0, 10) === v; }, 'Not a calendar day');
/**
 * Road route query. `confirmed=1` = progressive "Load Road Route": `fromAt` and `toAt` (ISO) are required and only ELIGIBLE pairs (confirmation
 * buffer) whose END is in (fromAt, toAt] are routed. Without `confirmed` the earlier day / whole-session answer is unchanged.
 */
export const savedRoadQuery = z.object({ day: istDay.optional() }).strict();
export const roadQuery = z.object({ day: istDay.optional(), confirmed: z.literal('1').optional(), fromAt: z.iso.datetime({ offset: true }).optional(), toAt: z.iso.datetime({ offset: true }).optional() }).strict()
  .superRefine((v, ctx) => {
    if (v.confirmed) {
      if (!v.fromAt) ctx.addIssue({ code: 'custom', path: ['fromAt'], message: 'fromAt is required with confirmed=1' });
      if (!v.toAt) ctx.addIssue({ code: 'custom', path: ['toAt'], message: 'toAt is required with confirmed=1' });
      if (v.fromAt && v.toAt && Date.parse(v.fromAt) >= Date.parse(v.toAt)) ctx.addIssue({ code: 'custom', path: ['toAt'], message: 'toAt must be later than fromAt' });
    } else if (v.fromAt || v.toAt) ctx.addIssue({ code: 'custom', path: ['confirmed'], message: 'fromAt / toAt are only used with confirmed=1' });
  });
export type RoadRange = { fromAt: Date; toAt: Date };
export const forceEndBody = z.object({ reason: z.string().trim().min(5).max(500), confirm: z.literal(true), idempotencyKey: z.string().trim().min(8).max(80).optional() }).strict();

/* ------------------------------------------------ helpers ------------------------------------------------ */

/** Project scope (assigned-only roles) AND the project must not be deleted, for every role: a deleted project's GPS is never served. */
async function assertLiveProject(actor: Actor, projectId: string) {
  await assertProjectAccess(actor, projectId);
  if (!(await Project.exists({ _id: projectId, deletedAt: null }))) throw AppError.notFound('Project not found');
}

/** Time of `s` inside [from, to] (overlap rule): a session from 22:00 to 02:00 counts 2 h for a range that starts at midnight. */
export function overlapMs(s: { startedAt: Date; endedAt?: Date | null | undefined }, now: Date, from?: Date, to?: Date) {
  const a = Math.max(+s.startedAt, from ? +from : -Infinity);
  const b = Math.min(s.endedAt ? +s.endedAt : +now, to ? +to : Infinity);
  return Math.max(0, b - a);
}
const fullMs = (s: { startedAt: Date; endedAt?: Date | null | undefined }, now: Date) => Math.max(0, (s.endedAt ? +s.endedAt : +now) - +s.startedAt);

function dateRange(q: { from?: Date | undefined; to?: Date | undefined }) {
  // A "to" given as a plain day covers that whole day (inclusive end).
  const to = q.to && q.to.getUTCHours() === 0 && q.to.getUTCMinutes() === 0 && q.to.getUTCSeconds() === 0 ? new Date(+q.to + 24 * 3600_000) : q.to;
  return { from: q.from, to };
}

async function people(sessions: { assignee: Types.ObjectId; channel: string }[]) {
  const users = await User.find({ _id: { $in: [...new Set(sessions.map((s) => String(s.assignee)))].map(oid) } }).select('name role vendorId').lean();
  const vendors = new Map((await Vendor.find({ _id: { $in: users.map((u) => u.vendorId).filter(Boolean) } }).select('name').lean()).map((v) => [String(v._id), v.name]));
  return new Map(users.map((u) => [String(u._id), { id: String(u._id), name: u.name, vendorName: u.vendorId ? (vendors.get(String(u.vendorId)) ?? null) : null }]));
}

/** Everything the list, summary and export share: the project's sessions matching the filters. */
async function matching(actor: Actor, projectId: string, q: z.infer<typeof sessionsQuery>) {
  await assertLiveProject(actor, projectId);
  const project = await Project.findOne({ _id: projectId, deletedAt: null }).select('code name').lean();
  if (!project) throw AppError.notFound('Project not found');
  const { from, to } = dateRange(q);
  const f: Record<string, unknown> = { project: oid(projectId) };
  if (q.personId) f.assignee = oid(q.personId);
  if (q.type) f.channel = q.type;
  if (q.status) f.endedAt = q.status === 'ACTIVE' ? null : { $ne: null };
  const and: Record<string, unknown>[] = [];
  if (to) and.push({ startedAt: { $lte: to } });
  if (from) and.push({ $or: [{ endedAt: null }, { endedAt: { $gte: from } }] });
  if (and.length) f.$and = and;
  const sessions = await ProjectWorkSession.find(f).sort({ startedAt: -1 }).lean();
  return { project, sessions, from, to, now: new Date() };
}

/* ------------------------------------------------ list + summary ------------------------------------------------ */

export async function listSessions(actor: Actor, projectId: string, q: z.infer<typeof sessionsQuery>) {
  const { project, sessions, from, to, now } = await matching(actor, projectId, q);
  const summary = {
    totalDurationMs: sessions.reduce((n, s) => n + overlapMs(s, now, from, to), 0),
    fullDurationMs: sessions.reduce((n, s) => n + fullMs(s, now), 0),
    active: sessions.filter((s) => !s.endedAt).length,
    ended: sessions.filter((s) => !!s.endedAt).length,
    total: sessions.length,
  };
  const page = sessions.slice((q.page - 1) * q.limit, q.page * q.limit);
  const who = await people(sessions);
  const current = await currentShopCounts(projectId, [...new Set(sessions.map((s) => String(s.assignee)))]);
  const dist = await distances(page);
  const items = page.map((s) => itemOf(s, who, current, dist, now, from, to));
  // Everyone with shops or sessions on the project (so the Person dropdown also lists people who have not started yet).
  const assigned = await Site.find({ project: oid(projectId), deletedAt: null, assignedTo: { $ne: null } }).select('assignedTo channel').lean();
  const everyone = await ProjectLifecycle.find({ project: oid(projectId) }).select('assignee channel').lean();
  const ids = new Set([...assigned.map((a) => String(a.assignedTo)), ...everyone.map((e) => String(e.assignee))]);
  const names = await User.find({ _id: { $in: [...ids].map(oid) }, role: { $in: ['VENDOR', 'RECCE_EXECUTIVE'] } }).select('name role vendorId').lean();
  const persons = names.map((u) => ({ id: String(u._id), name: u.name, type: u.role === 'VENDOR' ? 'VENDOR' : 'IN_HOUSE' })).sort((a, b) => a.name.localeCompare(b.name));
  return { project: { id: projectId, code: project.code, name: project.name }, generatedAt: now, summary, persons, items, meta: { page: q.page, limit: q.limit, total: sessions.length } };
}

async function currentShopCounts(projectId: string, userIds: string[]) {
  const rows = await Site.aggregate([{ $match: { project: oid(projectId), deletedAt: null, assignedTo: { $in: userIds.map(oid) } } }, { $group: { _id: '$assignedTo', n: { $sum: 1 } } }]);
  return new Map(rows.map((r) => [String(r._id), r.n as number]));
}

/** Recorded GPS distance per session: the same measurement as the travel-distance analytics (trusted, accepted, gaps over 30 min not joined). */
async function distances(list: (TrustSession & { _id: Types.ObjectId })[]) {
  const out = new Map<string, number | null>();
  for (const [id, d] of await sessionDistances(list)) out.set(id, d.recordedM);
  return out;
}

/** Travel distance + session KPIs of the project for the page filters (summary cards and their popups). No coordinates. */
export async function sessionAnalytics(actor: Actor, projectId: string, q: z.infer<typeof sessionsQuery>) {
  const { project, sessions, now } = await matching(actor, projectId, q);
  return { project: { id: projectId, code: project.code, name: project.name }, ...(await analyticsOf(sessions as never, now)) };
}

function itemOf(s: any, who: Map<string, any>, current: Map<string, number>, dist: Map<string, number | null>, now: Date, from?: Date, to?: Date) {
  const p = who.get(String(s.assignee));
  const longRunning = !s.endedAt && +now - +s.startedAt > env.SESSION_LONG_RUNNING_HOURS * 3600_000;
  return {
    id: String(s._id),
    person: { id: String(s.assignee), name: p?.name ?? 'Unknown', type: s.channel, vendorName: p?.vendorName ?? null },
    assignedShops: { atStart: s.assignedAtStart?.count ?? null, atEnd: s.assignedAtEnd?.count ?? null, current: current.get(String(s.assignee)) ?? 0 },
    status: s.endedAt ? 'ENDED' : 'ACTIVE',
    start: { at: s.startedAt, gps: s.startGps ? { lat: s.startGps.lat, lng: s.startGps.lng, accuracy: s.startGps.accuracy, flags: s.startGps.flags ?? [] } : null },
    end: s.endedAt ? { at: s.endedAt, gps: s.endGps ? { lat: s.endGps.lat, lng: s.endGps.lng, accuracy: s.endGps.accuracy, flags: s.endGps.flags ?? [] } : null, locationUnavailable: s.endLocation?.unavailable ? { reason: s.endLocation.reason, attemptedAt: s.endLocation.attemptedAt } : null, locationInfo: s.endLocation?.status ? { status: s.endLocation.status, source: s.endLocation.source ?? null, capturedAt: s.endLocation.capturedAt ?? null, receivedAt: s.endLocation.receivedAt ?? null, reason: s.endLocation.reason ?? null } : null } : null,
    endKind: s.endKind ?? null,
    autoEnded: s.endKind === 'AUTO_END' ? { reason: s.autoEnd?.reason ?? 'DAILY_CUTOFF', businessDate: s.autoEnd?.businessDate ?? null, effectiveAt: s.endedAt, processedAt: s.endProcessedAt ?? null, late: !!s.autoEnd?.late } : null,
    forced: s.endKind === 'FORCE_END' ? { reason: s.forceReason ?? '' } : null,
    durationMs: fullMs(s, now),
    applicableMs: overlapMs(s, now, from, to),
    distanceM: dist.get(String(s._id)) ?? null,
    tracking: { health: s.endedAt ? 'STOPPED' : (s.tracking?.health ?? 'UNKNOWN'), lastFixAt: s.tracking?.lastFixAt ?? null, lastSyncAt: s.tracking?.lastSyncAt ?? null, failure: s.tracking?.failure?.reason ? { reason: s.tracking.failure.reason, at: s.tracking.failure.at } : null, fixCount: s.tracking?.fixCount ?? 0 },
    longRunning,
  };
}

/* ------------------------------------------------ export ------------------------------------------------ */

/** A cell that starts with = + - @ would run as a formula in Excel: it is stored as text with a leading quote. */
const safe = (v: unknown) => (typeof v === 'string' && /^[=+\-@\t\r]/.test(v) ? `'${v}` : v);
const hms = (ms: number) => `${String(Math.floor(ms / 3600_000)).padStart(2, '0')}:${String(Math.floor(ms / 60_000) % 60).padStart(2, '0')}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`;

export async function exportSessions(actor: Actor, projectId: string, q: z.infer<typeof sessionsQuery>) {
  const { project, sessions, from, to, now } = await matching(actor, projectId, q);
  const who = await people(sessions);
  const current = await currentShopCounts(projectId, [...new Set(sessions.map((s) => String(s.assignee)))]);
  const dist = await distances(sessions);
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Recce Sessions');
  const stamp = new Date();
  ws.addRow([`Recce Sessions: ${project.code}`]).font = { bold: true, size: 13 };
  ws.addRow(['Exported at (UTC)', stamp.toISOString()]);
  ws.addRow(['Filters', safe(`person=${q.personId ?? 'all'}; type=${q.type ?? 'all'}; status=${q.status ?? 'all'}; from=${from?.toISOString() ?? '-'}; to=${to?.toISOString() ?? '-'}`)]);
  ws.addRow([]);
  const head = ws.addRow(['Project', 'Person', 'Type', 'Vendor company', 'Session ID', 'Assigned shops (start)', 'Assigned shops (end)', 'Assigned shops (now)', 'Start (UTC)', 'Start lat', 'Start lng', 'Start accuracy (m)', 'End (UTC)', 'End lat', 'End lng', 'End accuracy (m)', 'End location', 'Duration', 'Duration (s)', 'Duration in filter (s)', 'Status', 'End action', 'Tracking health', 'Location availability', 'Estimated distance (km)']);
  head.font = { bold: true };
  for (const s of sessions) {
    const it = itemOf(s, who, current, dist, stamp, from, to);
    ws.addRow([
      safe(project.code), safe(it.person.name), it.person.type === 'VENDOR' ? 'Vendor' : 'In-house', safe(it.person.vendorName ?? ''), String(s._id),
      it.assignedShops.atStart ?? '', it.assignedShops.atEnd ?? '', it.assignedShops.current,
      s.startedAt.toISOString(), it.start.gps?.lat ?? '', it.start.gps?.lng ?? '', it.start.gps?.accuracy ?? '',
      s.endedAt ? s.endedAt.toISOString() : '', it.end?.gps?.lat ?? '', it.end?.gps?.lng ?? '', it.end?.gps?.accuracy ?? '',
      !s.endedAt ? '' : it.end?.gps ? 'Captured' : `Unavailable (${it.end?.locationUnavailable?.reason ?? 'unknown'})`,
      hms(it.durationMs), Math.round(it.durationMs / 1000), Math.round(it.applicableMs / 1000), it.status, safe(s.endKind ?? ''), it.tracking.health,
      it.start.gps ? 'Start location available' : 'No start location', it.distanceM == null ? '' : Math.round(it.distanceM / 10) / 100,
    ]);
  }
  // Travel distance sheets (additive; the sheet above is unchanged). Recorded GPS distance is straight legs between accepted points;
  // road-estimated distance is not stored, so it is never exported.
  const a = await analyticsOf(sessions as never, stamp);
  const km = (m: number | null) => (m === null ? 'Not available' : Math.round(m / 10) / 100);
  const sum = wb.addWorksheet('Project Summary');
  for (const [k, v] of [['Recorded GPS distance (km)', km(a.summary.recordedM)], ['In-house (km)', km(a.summary.inHouseM)], ['Vendor (km)', km(a.summary.vendorM)], ['Road-estimated distance', 'Not stored (map only, after Load Road Route)'],
    ['Sessions without distance', a.summary.sessionsWithoutDistance], ['Sparse legs (low confidence)', a.summary.sparseLegs], ['GPS gaps over 30 min (not counted)', a.summary.gaps], ['Low-accuracy legs over 50 m (not counted)', a.summary.lowAccuracyLegs], ['Sessions with partial distance', a.summary.partialSessions],
    ['Active persons', a.summary.activePersons], ['Ended sessions', a.summary.ended], ['Manually ended', a.summary.endedManual], ['Complete & End', a.summary.endedComplete], ['Automatically ended', a.summary.endedAuto], ['Force ended', a.summary.endedForce], ['Total sessions', a.summary.total]] as const) sum.addRow([k, v]);
  const detail = wb.addWorksheet('Session Distance');
  detail.addRow(['Type', 'Vendor', 'Person', 'Login', 'Session', 'Status', 'End action', 'Start (UTC)', 'End (UTC)', 'Duration', 'Recorded GPS distance (km)', 'Accepted points', 'Excluded readings', 'Sparse legs', 'Gaps > 30 min', 'Low-accuracy legs (not counted)', 'High-accuracy legs (<= 20 m)', 'Confidence', 'Data availability']).font = { bold: true };
  for (const p of [...a.inHouse, ...a.vendors.flatMap((v) => v.logins)]) for (const r of p.sessionsList) {
    detail.addRow([p.type === 'VENDOR' ? 'Vendor' : 'In-house', safe(p.vendorName ?? ''), safe(p.name), safe(p.login ?? ''), r.id, r.status, r.endKind ?? '', r.startedAt.toISOString(), r.endedAt ? r.endedAt.toISOString() : '', hms(r.durationMs), km(r.recordedM), r.points, r.excluded, r.sparseLegs, r.gaps, r.lowAccuracyLegs, r.highAccuracyLegs, r.confidence, r.availability]);
  }
  return { buffer: Buffer.from((await wb.xlsx.writeBuffer()) as ArrayBuffer), filename: `recce-sessions-${project.code}.xlsx` };
}

/* ------------------------------------------------ route, visits, alerts, live ------------------------------------------------ */

export async function sessionOf(actor: Actor, projectId: string, sessionId: string) {
  await assertLiveProject(actor, projectId);
  const s = await ProjectWorkSession.findOne({ _id: sessionId, project: oid(projectId) }).lean();
  if (!s) throw AppError.notFound('Session not found');
  return s;
}

function sample<T>(list: T[], max: number) {
  if (list.length <= max) return list;
  const step = (list.length - 1) / (max - 1);
  return Array.from({ length: max }, (_, i) => list[Math.round(i * step)]!);
}

/**
 * Travelled distance of a session. Config v4: a STAY_UPDATE reading (the same place sampled again) never adds distance. Older sessions keep
 * the figure they always had (`all`), so no stored history changes.
 */
function movedM(s: { trackingConfigVersion?: number | null }, fixes: { lat: number; lng: number; accuracy: number; capturedAt: Date }[], all: number) {
  if ((s.trackingConfigVersion ?? 1) < 4) return all;
  return routeOf(fixes.filter((f) => (f as { captureReason?: string | null }).captureReason !== 'STAY_UPDATE')).distanceM;
}

export async function sessionRoute(actor: Actor, projectId: string, sessionId: string) {
  const s = await sessionOf(actor, projectId, sessionId);
  // Only fixes the server attached to THIS session (never another session's or project's).
  const raw = await LocationFix.find({ sessions: s._id, source: { $ne: 'ON_DEMAND' } }).select('lat lng accuracy capturedAt receivedAt deviceId verification source eventId quality captureReason').sort({ capturedAt: 1 }).lean();
  const trust = trustedFixes(s, raw);
  const r = routeOf(trust.fixes);
  const now = new Date();
  const radiusM = radiusFor(s);
  const t0 = timelineOf(r.points, { sessionId: String(s._id), startedAt: s.startedAt, endedAt: s.endedAt ?? null, radiusM });
  // Additive: each stay carries `place` (ADINN Factory / Head Office / assigned shop / ambiguous / null). Display context only.
  const places = await placeContext([s]);
  const timeline = { ...t0, episodes: labelEpisodes(t0.episodes, places.shopsFor(s), places.openedFor(s._id)) };
  const notes = await TrackingHeartbeat.find({ sessions: s._id }).select('at motionState eventId gpsAt').sort({ at: 1 }).lean();
  return {
    // Additive (Session Capture Period View): Stationary / Movement / Unknown periods with accepted-point counts (derived, never stored).
    ...periodsFor(s, trust.fixes, r.points, timeline.intervals, notes, now),
    sessionId: String(s._id), status: s.endedAt ? 'ENDED' : 'ACTIVE', startedAt: s.startedAt, endedAt: s.endedAt ?? null,
    points: sample(r.points, MAX_ROUTE_POINTS).map((p) => ({ at: p.capturedAt, receivedAt: p.receivedAt, lat: p.lat, lng: p.lng, accuracy: p.accuracy, source: p.source, legM: Math.round(p.legM), sync: +p.receivedAt - +p.capturedAt > 15 * 60_000 ? 'DELAYED' : 'ON_TIME', verification: p.verification, quality: (p as { quality?: string | null }).quality ?? null })),
    stationary: stationaryOf(r.points, { now, active: !s.endedAt, radiusM }),
    missingIntervals: stationaryOf(r.points, { now, radiusM }).missingIntervals,
    trackingConfigVersion: s.trackingConfigVersion ?? 1, stationaryRadiusM: radiusM,
    sessionDurationMs: fullMs(s, now),
    latestAccepted: r.points.length ? { at: r.points[r.points.length - 1]!.capturedAt, lat: r.points[r.points.length - 1]!.lat, lng: r.points[r.points.length - 1]!.lng, accuracy: r.points[r.points.length - 1]!.accuracy } : null,
    totalPoints: r.points.length, skippedPoints: r.skipped, skippedBy: r.skippedBy, rules: r.rules, distanceM: Math.round(movedM(s, trust.fixes, r.distanceM)),
    // Additive: readings kept as raw history only (another phone of the same login) and whether the owning phone is unknown.
    otherDevicePoints: trust.excluded, ownershipReview: trust.ownershipReview,
    // Additive, derived (never stored): stationary episodes, travel / stationary / unknown intervals and the cleaned path to draw.
    analysis: analysisOf(timeline, MAX_ROUTE_POINTS),
    distanceNote: `Estimated from GPS samples (straight lines between accepted points), not road distance. Points less accurate than ${r.rules.maxAccuracyM} m, repeated readings and jumps faster than ${r.rules.maxSpeedKmh} km/h are left out; missing intervals are not filled in.`,
    tracking: { health: s.endedAt ? 'STOPPED' : (s.tracking?.health ?? 'UNKNOWN'), lastFixAt: s.tracking?.lastFixAt ?? null, lastSyncAt: s.tracking?.lastSyncAt ?? null, lastFix: s.tracking?.lastFix ?? null, failure: s.tracking?.failure ?? null, nextCaptureAt: s.endedAt || !s.tracking?.lastFixAt ? null : new Date(+s.tracking.lastFixAt + 10 * 60_000), stale: !s.endedAt && +now - +trackingEvidenceAt(s) > env.TRACKING_ALERT_MINUTES * 60_000, lastHeartbeatAt: s.tracking?.lastHeartbeatAt ?? null, ...gpsHealth(s, now) },
  };
}

const roadOff = () => !roadRouteOn();

/** Recorded points and routing rule of ONE session (always the whole session: a day scope is applied later, pair by pair). Reads only. */
async function roadInputs(s: Awaited<ReturnType<typeof sessionOf>>) {
  // Same eligibility as the batch trigger (`eligibleRoutePoints`: owner rule + route rules), then the cleaned path (stationary jitter
  // collapsed to one place, single outliers left out): no request is spent on GPS noise.
  const pts = timelineOf((await eligibleRoutePoints(s)).points, { sessionId: String(s._id), radiusM: radiusFor(s) }).path.map((p) => ({ lat: p.lat, lng: p.lng, capturedAt: p.at, accuracy: p.accuracy }));
  const first = pts[0], last = pts[pts.length - 1];
  const grace = 5 * 60_000;
  const journeys = first && last
    ? await BikeJourney.find({ user: s.assignee, status: { $in: ['ACTIVE', 'CLOSED'] }, 'start.capturedAt': { $lte: new Date(+last.capturedAt + grace) }, $or: [{ status: 'ACTIVE' }, { 'end.capturedAt': { $gte: new Date(+first.capturedAt - grace) } }] }).select('status start.capturedAt end.capturedAt').lean()
    : [];
  // Travel-mode resolver (route display only; petrol claim evidence and travel records are never changed). Precedence per pair:
  //  A confirmed bike journey -> TWO_WHEELER / JOURNEY (always wins, only its own interval)
  //  B declared BIKE / WITH_BIKE -> TWO_WHEELER / DECLARED_MODE (whole session; no odometer needed)
  //  C travel mode genuinely unknown (vendor / legacy: no record) -> TWO_WHEELER / ASSUMED (labelled)
  //  D explicit PUBLIC_TRANSPORT / WITHOUT_BIKE -> DRIVE / PUBLIC_TRANSPORT_ESTIMATE (a road estimate, not proof of a car or bus)
  //  E BOTH -> journeys TWO_WHEELER, every other interval DRIVE / PUBLIC_TRANSPORT_ESTIMATE
  const record = await TravelRecord.findOne({ project: s.project, user: s.assignee }).select('mode sessions').lean();
  const entry = record?.sessions?.find((x) => String(x.session) === String(s._id));
  const declared = entry?.mode ?? record?.mode ?? null;
  const intervals = journeys.map((j) => ({ from: j.start.capturedAt, to: j.status === 'ACTIVE' ? null : j.end?.capturedAt ?? new Date(+j.start.capturedAt) }));
  const whole: PairPlan = declared === 'BIKE' || declared === 'WITH_BIKE' ? { mode: 'TWO_WHEELER', basis: 'DECLARED_MODE' }
    : declared === 'PUBLIC_TRANSPORT' || declared === 'WITHOUT_BIKE' || declared === 'BOTH' ? { mode: 'DRIVE', basis: 'PUBLIC_TRANSPORT_ESTIMATE' }
    : { mode: 'TWO_WHEELER', basis: 'ASSUMED' };
  const bikeBasis = journeys.length ? 'JOURNEY' : whole.basis;
  const rule = travelPairRule(intervals, new Date(), { ...whole, from: s.startedAt, to: s.endedAt ?? null });
  return { pts, rule, journeys, bikeBasis };
}

/**
 * Dry run for the same scope and access rule as `sessionRoadRoute`: window count and the most provider requests one load can send now.
 * Never calls the road service and never takes budget. The limits are per build (each explicit load), not cumulative over loads.
 */
export async function sessionRoadPlan(actor: Actor, projectId: string, sessionId: string, day: string | null = null) {
  const s = await sessionOf(actor, projectId, sessionId);
  if (roadOff()) return { sessionId: String(s._id), day, enabled: false, disabledReason: roadDisabledReason(), eligible: 0, notBike: 0, stationary: 0, gaps: 0, windows: 0, buildCap: env.TRACKING_ROAD_ROUTE_MAX_REQUESTS, capped: 0, remainingToday: 0, upperBound: 0 };
  const { pts, rule } = await roadInputs(s);
  return { sessionId: String(s._id), day, enabled: true, ...planSummary(pts, rule, day, await roadUsageShared()) };
}

/**
 * Estimated road route of ONE session (web History view). Same access rule and the same accepted points as `sessionRoute`; the road
 * path between two recorded points is reconstructed geometry for display only (never stored, never a visit, never money).
 * `day` (YYYY-MM-DD, Asia/Kolkata, END-point rule) limits windows, requests and the answer to that day; without it the whole session.
 * TRACKING_ROAD_ROUTE=OFF (default) answers `enabled:false` and sends no request to any map service.
 */
export async function sessionRoadRoute(actor: Actor, projectId: string, sessionId: string, day: string | null = null, range: RoadRange | null = null) {
  const s = await sessionOf(actor, projectId, sessionId);
  const off = roadOff();
  if (range) return confirmedRoadRoute(s, day, range, off);
  // TWO_WHEELER is used only inside CONFIRMED bike journeys (odometer evidence); every other interval stays sampled GPS.
  const base = { sessionId: String(s._id), day, enabled: !off, provider: off ? null : roadProviderName(), mock: !off && roadProviderName() === 'MOCK', travelMode: 'PER_SEGMENT', modeAssumed: false,
    note: 'Estimated Road Route: a plausible road path between two recorded GPS points (two-wheeler for a confirmed journey, declared bike mode or — when the travel mode was not recorded — an explicitly labelled assumption; ordinary roads for public transport / Without Bike). The person may have taken a different road. Recorded points are unchanged; gaps over 30 minutes are never joined. It is not proof of the road actually travelled or of the vehicle used.' };
  if (off) return { ...base, segments: [], gaps: [], roadDistanceM: null, coverage: null, bikeJourneys: 0, bikeBasis: 'NONE', usage: null, issue: 'Road route estimation is not enabled (needs approval for Google Routes API usage).' };
  const { pts, rule, journeys, bikeBasis } = await roadInputs(s);
  const last = pts[pts.length - 1];
  const key = `${String(s._id)}|${day ?? 'ALL'}|${pts.length}|${last ? +last.capturedAt : 0}`;
  const first = pts[0];
  // Metadata record + route-state events around the build (no Google content stored or emitted); the same running build is shared.
  const t = await trackedRoadBuild(key, { projectId: String(s.project), sessionId: String(s._id), personId: String(s.assignee), scope: day ?? 'ALL', fromAt: first?.capturedAt ?? null, toAt: last?.capturedAt ?? null, inputPoints: pts.length },
    () => buildRoadRoute(key, pts, ROAD_MODE, rule, day));
  const r = t.build;
  const sid = String(s._id);
  const count = (k: string) => r.segments.filter((x) => x.kind === k).length;
  const notBike = r.segments.filter((x) => x.reason === 'NOT_BIKE_JOURNEY').length;
  const byBasis = (k: string) => r.segments.filter((x) => x.kind === 'ROAD' && x.basis === k).length;
  const moving = r.segments.filter((x) => x.kind !== 'STATIONARY');
  const unroutedM = r.segments.filter((x) => x.kind === 'UNRESOLVED').reduce((n, x) => n + x.straightM, 0);
  const byConfidence = (k: string) => r.segments.filter((x) => x.kind === 'ROAD' && x.confidence === k).length;
  const gapMs = r.gaps.reduce((n, g) => n + (+g.toAt - +g.fromAt), 0);
  return {
    ...base,
    // Additive: a deterministic segment id (session + recorded pair times) and its display state (CONFIRMED / PENDING / FAILED / UNAVAILABLE / STATIONARY).
    segments: r.segments.map((x) => ({ ...x, segmentId: `${sid}:${+x.fromAt}:${+x.toAt}` })), gaps: r.gaps,
    routeState: { requestId: t.requestId, status: t.status, failureReason: r.issueCode, retryCount: r.retries, coveredTo: last?.capturedAt ?? null, builtAt: t.builtAt },
    roadDistanceM: r.segments.reduce((n, x) => n + (x.kind === 'ROAD' ? x.roadM ?? 0 : 0), 0),
    coverage: { pairs: r.segments.length, road: count('ROAD'), unresolved: count('UNRESOLVED'), stationary: count('STATIONARY'), notBike, roadByBasis: { JOURNEY: byBasis('JOURNEY'), DECLARED_MODE: byBasis('DECLARED_MODE'), ASSUMED: byBasis('ASSUMED'), PUBLIC_TRANSPORT_ESTIMATE: byBasis('PUBLIC_TRANSPORT_ESTIMATE') },
      // Routed share of the MOVING intervals; unrouted distance is the straight sampled distance of unresolved pairs (kept out of the road total).
      confidence: { HIGH: byConfidence('HIGH'), ACCEPTABLE: byConfidence('ACCEPTABLE'), LOW: byConfidence('LOW') }, maxSnapM: Math.max(0, ...r.segments.map((x) => Math.max(x.snapStartM ?? 0, x.snapEndM ?? 0))),
      roadSharePercent: moving.length ? Math.round((count('ROAD') / moving.length) * 100) : null, unroutedStraightM: Math.round(unroutedM), gapMs, requests: r.requests, notRequested: r.notRequested },
    bikeJourneys: journeys.length, bikeBasis, usage: await roadUsageShared(),
    issue: r.issue,
  };
}

type RoadSession = Awaited<ReturnType<typeof sessionOf>>;
/** Coverage figures of an answer (shared by the whole-session and the progressive answers). */
function coverageOf(segs: RoadSegment[], gaps: { fromAt: Date; toAt: Date }[], requests: number, notRequested: number) {
  const count = (k: string) => segs.filter((x) => x.kind === k).length;
  const byBasis = (k: string) => segs.filter((x) => x.kind === 'ROAD' && x.basis === k).length;
  const byConfidence = (k: string) => segs.filter((x) => x.kind === 'ROAD' && x.confidence === k).length;
  const byClass = (k: string) => segs.filter((x) => x.routeClass === k).length;
  const moving = segs.filter((x) => x.kind !== 'STATIONARY');
  return {
    pairs: segs.length, road: count('ROAD'), unresolved: count('UNRESOLVED'), stationary: count('STATIONARY'), notBike: segs.filter((x) => x.reason === 'NOT_BIKE_JOURNEY').length,
    roadByBasis: { JOURNEY: byBasis('JOURNEY'), DECLARED_MODE: byBasis('DECLARED_MODE'), ASSUMED: byBasis('ASSUMED'), PUBLIC_TRANSPORT_ESTIMATE: byBasis('PUBLIC_TRANSPORT_ESTIMATE') },
    confidence: { HIGH: byConfidence('HIGH'), ACCEPTABLE: byConfidence('ACCEPTABLE'), LOW: byConfidence('LOW') }, maxSnapM: Math.max(0, ...segs.map((x) => Math.max(x.snapStartM ?? 0, x.snapEndM ?? 0))),
    byClass: { ROAD_ALIGNED: byClass('ROAD_ALIGNED'), SUGGESTED: byClass('SUGGESTED'), UNCERTAIN: byClass('UNCERTAIN'), NOT_LOADED: byClass('NOT_LOADED') },
    roadSharePercent: moving.length ? Math.round((count('ROAD') / moving.length) * 100) : null, unroutedStraightM: Math.round(segs.filter((x) => x.kind === 'UNRESOLVED').reduce((n, x) => n + x.straightM, 0)),
    gapMs: gaps.reduce((n, g) => n + (+g.toAt - +g.fromAt), 0), requests, notRequested,
  };
}

/**
 * Progressive "Load Road Route" (explicit user action only; nothing else in the system calls this). Same access rule, trusted points and
 * travel-mode resolver as the whole-session answer. Differences:
 *  - only ELIGIBLE pairs are routed: the newest TRACKING_ROAD_CONFIRM_BUFFER points of an active session stay provisional (counted in points,
 *    never in time); an ended session makes every pair eligible; a GPS gap over 30 minutes is never routed or joined;
 *  - only pairs whose END lies in (fromAt, toAt] (and in `day`, if given);
 *  - a pair with an endpoint less accurate than 50 m, or with a stored permanent UNCERTAIN outcome for the SAME endpoints, is not sent;
 *  - each answer is classified (Road-aligned dense / Suggested sparse LOW / Uncertain); an Uncertain answer carries no geometry;
 *  - per-pair outcomes are stored as metadata (no geometry); an older build never overwrites a newer one.
 * The per-load cap, the shared daily budget and in-flight sharing are unchanged.
 */
async function confirmedRoadRoute(s: RoadSession, day: string | null, range: RoadRange, off: boolean, afterWait = false): Promise<Record<string, any>> {
  const sid = String(s._id);
  const base = { sessionId: sid, day, confirmed: true as const, range: { fromAt: range.fromAt, toAt: range.toAt }, enabled: !off, provider: off ? null : roadProviderName(), mock: !off && roadProviderName() === 'MOCK', travelMode: 'PER_SEGMENT', modeAssumed: false,
    note: 'Road-aligned and Suggested lines are planned road routes between two recorded GPS points (Google Routes). They are not proof of the road actually travelled. Recorded points are unchanged; gaps over 30 minutes are never joined.' };
  const { pts, rule, journeys, bikeBasis } = await roadInputs(s);
  const conf = confirmationOf(pts, env.TRACKING_ROAD_CONFIRM_BUFFER, !!s.endedAt);
  const inDay = (b: RoadPoint) => !day || dayKeyIST(b.capturedAt) === day;
  // Eligible (non-gap) pairs of the whole session, and how many of them lie after the asked range (the screen offers "Load again").
  let eligiblePairs = 0, eligibleAfterRange = 0;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]!, b = pts[i]!;
    if (conf.eligibleTo === null || +b.capturedAt > conf.eligibleTo || +b.capturedAt - +a.capturedAt > ROAD_GAP_MS || !inDay(b)) continue;
    eligiblePairs++;
    if (+b.capturedAt > +range.toAt) eligibleAfterRange++;
  }
  const confirmation = { buffer: conf.buffer, ended: conf.ended, confirmedTo: conf.confirmedTo, provisionalFrom: conf.provisionalFrom, points: pts.length, eligiblePairs, eligibleAfterRange };
  if (off) return { ...base, confirmation: { ...confirmation, remaining: 0 }, segments: [], gaps: [], roadDistanceM: null, coverage: null, bikeJourneys: 0, bikeBasis: 'NONE', usage: null, issue: 'Road route estimation is not enabled (needs approval for Google Routes API usage).' };

  // Stored permanent outcomes of the SAME endpoints are reused (no request); anything else is asked again (geometry is never stored).
  const stored = (await RoadSegmentOutcome.find({ session: s._id, toAt: { $gt: range.fromAt, $lte: range.toAt } }).select('segmentId endpointHash routeClass reason').lean()) as { segmentId: string; endpointHash: string; routeClass: string; reason: string | null }[];
  const known = new Map(stored.map((o) => [o.segmentId, o]));
  const fromCache = new Set<string>();
  // Saved Estimated Road Route (estimated-route.model.ts): a valid saved answer of the SAME pair + endpoints is reused, never asked again.
  const { usable, changed } = matchSaved(await savedSegments(s._id, range.fromAt, range.toAt), pts, sid);
  const fromSaved = new Set<string>();
  let needsProvider = 0;
  const preset = (a: RoadPoint, b: RoadPoint) => {
    if (!supportsRoad(a.accuracy) || !supportsRoad(b.accuracy)) return 'POOR_ACCURACY';
    const id = pairId(sid, a, b);
    if (usable.has(id)) { fromSaved.add(id); fromCache.add(id); return 'SAVED_ROUTE'; }
    const k = known.get(id);
    if (k && k.routeClass === 'UNCERTAIN' && k.reason && PERMANENT_UNCERTAIN.has(k.reason) && k.endpointHash === endpointHash(a, b)) { fromCache.add(id); return k.reason; }
    // Another worker already built this scope and found no saved answer for the pair: not asked again by this request.
    if (afterWait) return 'BUILT_ELSEWHERE';
    needsProvider++;
    return null;
  };
  const opts = { eligibleTo: conf.eligibleTo, fromAt: +range.fromAt, toAt: +range.toAt, preset, strict: true, maxRequests: LOAD_MAX_REQUESTS };
  // Coverage of this build ends at the last ELIGIBLE point in range (provisional points are never covered or settled).
  const covered = pts.filter((p) => conf.eligibleTo !== null && +p.capturedAt <= conf.eligibleTo && +p.capturedAt <= +range.toAt && +p.capturedAt > +range.fromAt);
  const coveredTo = covered[covered.length - 1]?.capturedAt ?? null;
  const last = pts[pts.length - 1];
  const key = `${sid}|${day ?? 'ALL'}|${pts.length}|${last ? +last.capturedAt : 0}|C${covered[0] ? +covered[0].capturedAt : 'none'}-${coveredTo ? +coveredTo : 'none'}|E${conf.eligibleTo ?? 'none'}`; // two clicks covering the same eligible pairs share one build
  const builtAt = new Date();
  // Dry pass (no request): which pairs would still go to the road service after saved / known answers.
  buildPlanOnly(pts, rule, day, opts);
  let newlySaved = 0;
  let processing = false;
  let t: { build: Awaited<ReturnType<typeof buildRoadRoute>>; requestId: string | null; status: string; builtAt: Date | null };
  if (needsProvider === 0) {
    // Everything routable is saved / known: answered from the database, no claim, no request, no route-state record.
    t = { build: await buildRoadRoute(key, pts, ROAD_MODE, rule, day, opts), requestId: null, status: 'COMPLETED', builtAt: null };
  } else {
    // One worker per build key across instances (MongoDB claim). The others wait, then answer from what it saved.
    const claimKey = `est:${key}`;
    const owner = await claimBuild(claimKey);
    if (!owner) {
      const released = await waitForBuild(claimKey);
      if (released && !afterWait) return confirmedRoadRoute(s, day, range, off, true);
      processing = true;
      t = { build: await buildRoadRoute(key, pts, ROAD_MODE, rule, day, { ...opts, preset: (a, b) => preset(a, b) ?? 'BUILT_ELSEWHERE' }), requestId: null, status: 'PENDING', builtAt: null };
    } else {
      try {
        t = await trackedRoadBuild(key, { projectId: String(s.project), sessionId: sid, personId: String(s.assignee), scope: day ?? 'ALL', fromAt: covered[0]?.capturedAt ?? null, toAt: coveredTo, inputPoints: covered.length },
          async (requestId) => {
            const b = await buildRoadRoute(key, pts, ROAD_MODE, rule, day, opts);
            await saveOutcomes(s, pts, b.segments, fromCache, builtAt, requestId);
            newlySaved = await saveSegments({ project: s.project, session: s._id, person: s.assignee ?? null, provider: roadProviderName(), requestId }, sid, pts, b.segments, builtAt);
            return b;
          });
      } finally {
        await releaseBuild(claimKey, owner);
      }
    }
  }
  const r = t.build;
  const byTime = new Map(pts.map((p) => [+p.capturedAt, p]));
  const segments = r.segments.map((x) => {
    const id = `${sid}:${+x.fromAt}:${+x.toAt}`;
    const sv = fromSaved.has(id) ? usable.get(id) : undefined;
    const a = byTime.get(+x.fromAt), b = byTime.get(+x.toAt);
    if (sv && a && b) return savedAsSegment(sv, a, b);
    if (x.reason === 'BUILT_ELSEWHERE') return { ...x, segmentId: id, routeClass: 'NOT_LOADED' as const, reason: 'NOT_REQUESTED' };
    return { ...x, segmentId: id, ...(fromCache.has(id) ? { cached: true } : {}) };
  });
  const used = segments.filter((x) => (x as { saved?: boolean }).saved) as unknown as { generatedAt: Date; expiresAt: Date; requestId: string | null }[];
  // Answered from saved records only: the route-state id is the build that produced them (newest), so concurrent callers see one build.
  const savedRequestId = [...used].sort((x, y) => +y.generatedAt - +x.generatedAt)[0]?.requestId ?? null;
  const newExpiry = newlySaved ? new Date(+builtAt + 30 * 24 * 3600_000) : null;
  const expiries = [...used.map((x) => +x.expiresAt), ...(newExpiry ? [+newExpiry] : [])];
  const persistence = {
    routeType: 'ESTIMATED' as const,
    status: processing ? 'PROCESSING' : newlySaved ? 'GENERATED' : used.length && r.requests === 0 ? 'SAVED' : r.issueCode ? 'FAILED' : 'NONE',
    loadedFromCache: used.length > 0 && r.requests === 0,
    savedPairs: used.length, newlySaved,
    generatedAt: used.length ? new Date(Math.min(...used.map((x) => +x.generatedAt))) : newlySaved ? builtAt : null,
    expiresAt: expiries.length ? new Date(Math.min(...expiries)) : null,
    isStale: false, replacedPairs: changed,
  };
  return {
    ...base,
    confirmation: { ...confirmation, remaining: segments.filter((x) => x.routeClass === 'NOT_LOADED').length },
    segments, gaps: r.gaps, gapDetails: await gapDetails(s._id, r.gaps),
    routeState: { requestId: t.requestId ?? savedRequestId, status: t.status, failureReason: r.issueCode, retryCount: r.retries, coveredTo, builtAt: t.builtAt },
    roadDistanceM: segments.reduce((n, x) => n + (x.kind === 'ROAD' ? x.roadM ?? 0 : 0), 0),
    coverage: coverageOf(segments as RoadSegment[], r.gaps, r.requests, r.notRequested),
    bikeJourneys: journeys.length, bikeBasis, usage: await roadUsageShared(),
    persistence,
    issue: r.issue,
  };
}

/** Runs only the pair classification (preset callbacks) of a build: no provider call. */
function buildPlanOnly(pts: RoadPoint[], rule: Parameters<typeof planRoad>[1], day: string | null, opts: PlanOpts) {
  planRoad(pts, rule, ROAD_MODE, day, opts);
}

/**
 * Saved Estimated Road Route of one session + IST day (or the whole session), read from the database only: never calls the road service,
 * never claims, never writes. Same access rule and same answer shape as the progressive Load, plus `persistence`:
 *  NONE (nothing saved), SAVED (saved answer, up to date), STALE (newer GPS pairs arrived or recorded endpoints changed since it was
 *  generated: the saved part is still shown, a new Load is needed), EXPIRED (only expired records are left: TTL deletion pending).
 */
export async function sessionSavedRoadRoute(actor: Actor, projectId: string, sessionId: string, day: string | null) {
  const s = await sessionOf(actor, projectId, sessionId);
  const off = roadOff();
  const sid = String(s._id);
  const fromAt = day ? new Date(Date.parse(`${day}T00:00:00+05:30`) - 1) : new Date('2000-01-01T00:00:00.000Z');
  const toAt = new Date(Date.now() + 60_000);
  const base = { sessionId: sid, day, confirmed: true as const, savedOnly: true as const, range: { fromAt, toAt }, enabled: !off, provider: off ? null : roadProviderName(), mock: !off && roadProviderName() === 'MOCK', travelMode: 'PER_SEGMENT', modeAssumed: false };
  if (off) return { ...base, segments: [], gaps: [], gapDetails: [], roadDistanceM: null, coverage: null, persistence: { routeType: 'ESTIMATED', status: 'NONE', loadedFromCache: false, savedPairs: 0, newlySaved: 0, generatedAt: null, expiresAt: null, isStale: false, replacedPairs: 0 }, issue: 'Road route estimation is not enabled (needs approval for Google Routes API usage).' };
  const { pts } = await roadInputs(s);
  const conf = confirmationOf(pts, env.TRACKING_ROAD_CONFIRM_BUFFER, !!s.endedAt);
  const inDay = (b: RoadPoint) => !day || dayKeyIST(b.capturedAt) === day;
  const { usable, changed } = matchSaved(await savedSegments(s._id, fromAt, toAt), pts, sid);
  const byTime = new Map(pts.map((p) => [+p.capturedAt, p]));
  const segments: ReturnType<typeof savedAsSegment>[] = [];
  const gaps: { fromAt: Date; toAt: Date }[] = [];
  let eligible = 0, newer = 0;
  const lastSaved = Math.max(-Infinity, ...[...usable.values()].map((x) => +x.toAt));
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]!, b = pts[i]!;
    if (!inDay(b) || +b.capturedAt <= +fromAt) continue;
    if (+b.capturedAt - +a.capturedAt > ROAD_GAP_MS) { gaps.push({ fromAt: a.capturedAt, toAt: b.capturedAt }); continue; }
    const sv = usable.get(pairId(sid, a, b));
    if (sv) { segments.push(savedAsSegment(sv, byTime.get(+sv.fromAt)!, byTime.get(+sv.toAt)!)); continue; }
    if (conf.eligibleTo === null || +b.capturedAt > conf.eligibleTo) continue;
    eligible++;
    if (+b.capturedAt > lastSaved) newer++;
  }
  const expired = segments.length ? 0 : await expiredSavedCount(s._id);
  const isStale = segments.length > 0 && (changed > 0 || newer > 0);
  const status = segments.length ? (isStale ? 'STALE' : 'SAVED') : expired ? 'EXPIRED' : 'NONE';
  return {
    ...base,
    confirmation: { buffer: conf.buffer, ended: conf.ended, confirmedTo: conf.confirmedTo, provisionalFrom: conf.provisionalFrom, points: pts.length, eligiblePairs: eligible + segments.length, eligibleAfterRange: 0, remaining: eligible },
    segments, gaps, gapDetails: await gapDetails(s._id, gaps),
    roadDistanceM: segments.reduce((n, x) => n + (x.roadM ?? 0), 0),
    coverage: coverageOf(segments as RoadSegment[], gaps, 0, 0),
    persistence: {
      routeType: 'ESTIMATED', status, loadedFromCache: segments.length > 0, savedPairs: segments.length, newlySaved: 0,
      generatedAt: segments.length ? new Date(Math.min(...segments.map((x) => +x.generatedAt))) : null,
      expiresAt: segments.length ? new Date(Math.min(...segments.map((x) => +x.expiresAt))) : null,
      isStale, replacedPairs: changed, newerPairs: newer,
    },
    diagnostics: { lateArrivals: await lateArrivalCount(s._id) },
    issue: null,
  };
}

/**
 * Per-pair outcome metadata (never geometry). The write is conditional on `builtAt`: only an outcome written by an OLDER build is replaced,
 * so a slow, older response can never overwrite a newer one (a newer record makes the guarded upsert collide: ignored).
 */
async function saveOutcomes(s: RoadSession, pts: RoadPoint[], segs: RoadSegment[], fromCache: Set<string>, builtAt: Date, requestId: string) {
  const sid = String(s._id);
  const byTime = new Map(pts.map((p) => [+p.capturedAt, p]));
  const now = new Date();
  await Promise.all(segs.map(async (x) => {
    if (x.kind === 'STATIONARY' || !x.routeClass || x.routeClass === 'NOT_LOADED') return;
    const segmentId = `${sid}:${+x.fromAt}:${+x.toAt}`;
    if (fromCache.has(segmentId)) return; // classified from this very record: nothing new
    const a = byTime.get(+x.fromAt), b = byTime.get(+x.toAt);
    if (!a || !b) return;
    try {
      await RoadSegmentOutcome.updateOne(
        { segmentId, builtAt: { $lt: builtAt } },
        { $set: { project: s.project, session: s._id, fromAt: x.fromAt, toAt: x.toAt, endpointHash: endpointHash(a, b), routeClass: x.routeClass, support: x.support ?? null, confidence: x.confidence ?? null, reason: x.reason ?? null, builtAt, requestId, updatedAt: now }, $inc: { attempts: x.attempted ? 1 : 0 } },
        { upsert: true },
      );
    } catch (e) {
      if ((e as { code?: number }).code !== 11000) throw e; // 11000 = a newer build already wrote this pair: keep it
    }
  }));
}

/** Route state of one session (REST recovery after a socket reconnect). Same access rule as the road route. */
export async function sessionRoadState(actor: Actor, projectId: string, sessionId: string) {
  const s = await sessionOf(actor, projectId, sessionId);
  return routeStateOf(String(s._id));
}

/** The timeline with its drawn path thinned to max points (episodes, intervals and the summary always come from every accepted point). */
function analysisOf(t: ReturnType<typeof timelineOf>, max: number) {
  return { ...t, path: sample(t.path, max), thinned: t.path.length > max };
}

const VISIT_MERGE_GAP_MS = 10 * 60_000; // app back in front within 10 min on the same shop = the same visit

type Seg = { openedAt: Date; closedAt: Date | null; closeReason: string | null };
/**
 * Visits of ONE session from the shop interaction events (screen opened / closed, app to background and back). A visit is a run of
 * segments on the same shop; interaction time = the sum of CLOSED segments only. A segment never closed (app killed, phone off, project
 * ended with the shop open, another shop opened without a close) keeps an unknown end: nothing is invented.
 */
export function visitsFromEvents(events: { site: unknown; kind: string; reason: string; at: Date }[]) {
  const visits: { siteId: string; segments: Seg[] }[] = [];
  let open: { siteId: string; seg: Seg } | null = null;
  for (const e of [...events].sort((x, y) => +x.at - +y.at)) {
    const siteId = String(e.site);
    if (e.kind === 'OPEN') {
      if (open && open.siteId === siteId) continue; // repeated open of the shop already open
      open = null; // a different shop opened without a close: the previous end stays unknown
      const last = visits[visits.length - 1];
      const lastSeg = last?.segments[last.segments.length - 1];
      const seg: Seg = { openedAt: e.at, closedAt: null, closeReason: null };
      if (last && last.siteId === siteId && lastSeg?.closedAt && +e.at - +lastSeg.closedAt <= VISIT_MERGE_GAP_MS) last.segments.push(seg);
      else visits.push({ siteId, segments: [seg] });
      open = { siteId, seg };
    } else if (open && open.siteId === siteId) {
      open.seg.closedAt = e.at;
      open.seg.closeReason = e.reason;
      open = null;
    } // a close with no matching open is ignored
  }
  return visits.map((v) => {
    const first = v.segments[0]!;
    const last = v.segments[v.segments.length - 1]!;
    const interactionMs = v.segments.reduce((n, g) => n + (g.closedAt ? +g.closedAt - +g.openedAt : 0), 0);
    return { siteId: v.siteId, openedAt: first.openedAt, closedAt: last.closedAt, exitKnown: !!last.closedAt, interactionMs, unknownSegments: v.segments.filter((g) => !g.closedAt).length, segments: v.segments };
  });
}

/** Shop visits of a session: app interaction times (opened / exited) with GPS within 100 m as supporting evidence only. */
export async function sessionVisits(actor: Actor, projectId: string, sessionId: string) {
  const s = await sessionOf(actor, projectId, sessionId);
  const events = await ShopInteraction.find({ session: s._id }).select('site kind reason at').sort({ at: 1 }).lean();
  let visits = visitsFromEvents(events);
  let source: 'INTERACTION_EVENTS' | 'SHOP_STARTED_EVENT' = 'INTERACTION_EVENTS';
  if (!events.length) {
    // Older app (no interaction events): only the "shop visit started" record, i.e. the first time the shop was started. End unknown.
    const until = s.endedAt ?? new Date();
    const old = await AuditLog.find({ project: oid(projectId), user: s.assignee, entity: 'RecceSubmission', action: 'SHOP_VISIT_STARTED', at: { $gte: s.startedAt, $lte: until } }).select('at meta').sort({ at: 1 }).lean();
    visits = old.map((e) => ({ siteId: String((e.meta as { site?: unknown } | undefined)?.site ?? ''), openedAt: e.at, closedAt: null, exitKnown: false, interactionMs: 0, unknownSegments: 1, segments: [{ openedAt: e.at, closedAt: null, closeReason: null }] })).filter((v) => v.siteId);
    source = 'SHOP_STARTED_EVENT';
  }
  const sites = await Site.find({ _id: { $in: [...new Set(visits.map((v) => v.siteId))].map(oid) } }).select('siteCode shopName dealerName lat lng').lean();
  const siteBy = new Map(sites.map((x) => [String(x._id), x]));
  // GPS evidence near a shop comes only from the session's own phone.
  const fixes = trustedFixes(s, await LocationFix.find({ sessions: s._id, source: { $ne: 'ON_DEMAND' } }).select('lat lng capturedAt deviceId verification source eventId').sort({ capturedAt: 1 }).lean()).fixes;
  return {
    sessionId: String(s._id),
    source,
    visits: visits.map((v) => {
      const site = siteBy.get(v.siteId);
      // Evidence window: the visit's own app time (an open end looks 30 min ahead at most); a GPS gap is never counted as visit time.
      const to = v.closedAt ?? new Date(+v.openedAt + 30 * 60_000);
      const near = site?.lat != null && site?.lng != null ? fixes.filter((f) => +f.capturedAt >= +v.openedAt - 5 * 60_000 && +f.capturedAt <= +to && metres(f, { lat: site.lat!, lng: site.lng! }) <= VISIT_RADIUS_M) : [];
      return {
        siteId: v.siteId, siteCode: site?.siteCode ?? '', shopName: site?.shopName ?? site?.dealerName ?? '', lat: site?.lat ?? null, lng: site?.lng ?? null,
        openedAt: v.openedAt, exitedAt: v.closedAt, exit: v.exitKnown ? 'RECORDED' : 'UNKNOWN',
        interactionMs: v.interactionMs, interactionComplete: v.unknownSegments === 0, segments: v.segments.length,
        gpsEvidence: { radiusM: VISIT_RADIUS_M, fixesNearby: near.length, firstAt: near[0]?.capturedAt ?? null, lastAt: near[near.length - 1]?.capturedAt ?? null, shopHasLocation: site?.lat != null },
      };
    }),
    note: source === 'INTERACTION_EVENTS'
      ? 'Opened / exited are times the shop screen was open in the app (interaction time), not a confirmed physical arrival or departure. Unknown means the app did not report an exit (closed by the phone, offline, or the project ended with the shop open). GPS within 100 m is supporting evidence only.'
      : 'This session has no interaction events (older app): only the time the shop was first started is known; exit is unknown.',
  };
}

export async function sessionAlerts(actor: Actor, projectId: string, sessionId?: string) {
  await assertLiveProject(actor, projectId);
  const f: Record<string, unknown> = { project: oid(projectId) };
  if (sessionId) f.session = oid(sessionId);
  const list = await TrackingAlert.find(f).sort({ openedAt: -1 }).limit(200).lean();
  const who = await User.find({ _id: { $in: [...new Set(list.map((a) => String(a.user)))].map(oid) } }).select('name').lean();
  const name = new Map(who.map((u) => [String(u._id), u.name]));
  return list.map((a) => ({ id: String(a._id), sessionId: String(a.session), person: name.get(String(a.user)) ?? '', type: a.type, reason: a.reason, openedAt: a.openedAt, resolvedAt: a.resolvedAt ?? null, status: a.resolvedAt ? 'RESOLVED' : 'OPEN', lastFixAt: a.lastFixAt ?? null, lastSyncAt: a.lastSyncAt ?? null }));
}

const SHOP_STATUS = (status?: string | null) =>
  status === 'APPROVED' || status === 'SUBMITTED' || status === 'UNDER_REVIEW' ? 'SUBMITTED' : status === 'REWORK_REQUIRED' || status === 'REJECTED' ? 'REWORK' : status === 'IN_PROGRESS' ? 'PENDING' : 'NOT_STARTED';

/**
 * Live view: every person of the project with their latest session and last known position; an old point is marked stale, never "live".
 * `shopId` (optional) adds the straight-line distance from each person's latest valid fix to that shop.
 */
export async function liveView(actor: Actor, projectId: string, shopId?: string) {
  await assertLiveProject(actor, projectId);
  const sessions = await ProjectWorkSession.find({ project: oid(projectId) }).sort({ startedAt: -1 }).lean();
  const who = await people(sessions);
  const now = new Date();
  const byPerson = new Map<string, any>();
  for (const s of sessions) {
    const key = `${s.assignee}:${s.channel}`;
    const prev = byPerson.get(key);
    if (!prev || (!s.endedAt && prev.endedAt)) byPerson.set(key, s); // an active session wins over older ended ones
  }
  const picked = [...byPerson.values()];
  const shopRow = shopId && Types.ObjectId.isValid(shopId) ? await Site.findOne({ _id: shopId, project: oid(projectId), deletedAt: null }).select('lat lng siteCode').lean() : null;
  const sessIds = picked.map((s) => s._id);
  // One query for every person's accepted fixes (route distance + stationary): bounded to the picked sessions.
  const fixes = sessIds.length ? await LocationFix.find({ sessions: { $in: sessIds }, source: { $ne: 'ON_DEMAND' } }).select('lat lng accuracy capturedAt sessions deviceId verification source eventId captureReason').sort({ capturedAt: 1 }).lean() : [];
  const persons = picked.map((s) => {
    const all = fixes.filter((f) => f.sessions.some((x) => String(x) === String(s._id)));
    const trust = trustedFixes(s, all);
    // The stored last fix of an older session may be another phone's reading: then the newest trusted reading is shown instead.
    const fixed = trustedLast(s.tracking?.lastFixAt, all, trust.fixes);
    const last = fixed === undefined ? s.tracking?.lastFix : fixed;
    const at = fixed === undefined ? (s.tracking?.lastFixAt ?? null) : (fixed?.at ?? null);
    const fresh = positionFreshness(at, s.endedAt ? null : gpsLivenessAt(s.tracking), now);
    const stale = fresh.stale;
    const route = routeOf(trust.fixes);
    const st = stationaryOf(route.points, { now, active: !s.endedAt, radiusM: radiusFor(s) });
    const label = s.endedAt ? 'Last known location — Session ended' : s.tracking?.health === 'INTERRUPTED' ? 'Last known location — Tracking interrupted' : stale ? 'Last known location — Not recent' : fresh.stationary ? 'Current location — Stationary' : 'Current location';
    const hasShop = shopRow?.lat != null && shopRow?.lng != null;
    return {
      person: { id: String(s.assignee), name: who.get(String(s.assignee))?.name ?? 'Unknown', type: s.channel, vendorName: who.get(String(s.assignee))?.vendorName ?? null },
      sessionId: String(s._id), status: s.endedAt ? 'ENDED' : 'ACTIVE', startedAt: s.startedAt, endedAt: s.endedAt ?? null, durationMs: fullMs(s, now),
      tracking: { health: s.endedAt ? 'STOPPED' : (s.tracking?.health ?? 'UNKNOWN'), lastFixAt: at, lastSyncAt: s.tracking?.lastSyncAt ?? null, failure: s.tracking?.failure?.reason ? { reason: s.tracking.failure.reason, at: s.tracking.failure.at } : null, lastHeartbeatAt: s.tracking?.lastHeartbeatAt ?? null, ...gpsHealth(s, now) },
      lastLocation: last?.lat != null ? { lat: last.lat, lng: last.lng, accuracy: last.accuracy, at, stale, live: !stale && !s.endedAt, label, stationary: fresh.stationary && !s.endedAt } : null,
      locationAvailable: last?.lat != null,
      distanceTravelledM: Math.round(movedM(s, trust.fixes, route.distanceM)),
      acceptedPoints: route.points.length,
      otherDevicePoints: trust.excluded, ownershipReview: trust.ownershipReview,
      stationary: { status: st.status, durationMs: st.current?.durationMs ?? 0, since: st.current?.since ?? null, radiusM: st.radiusM },
      distanceToShop: shopId ? (!shopRow ? { available: false, reason: 'SHOP_NOT_FOUND' } : !hasShop ? { available: false, reason: 'SHOP_LOCATION_UNAVAILABLE' } : last?.lat == null ? { available: false, reason: 'PERSON_LOCATION_UNAVAILABLE' } : { available: true, metres: Math.round(metres({ lat: last.lat, lng: last.lng }, { lat: shopRow!.lat!, lng: shopRow!.lng! })), basedOn: at, stale, straightLine: true }) : undefined,
    };
  });
  const shops = await Site.find({ project: oid(projectId), deletedAt: null, lat: { $ne: null }, lng: { $ne: null } }).select('siteCode shopName dealerName address1 address2 district lat lng assignedTo').limit(500).lean();
  const subs = await RecceSubmission.find({ site: { $in: shops.map((x) => x._id) } }).select('site status mediaItems.units.status').lean();
  const stBy = new Map(subs.map((x) => [String(x.site), x.status]));
  const subBy = new Map(subs.map((x) => [String(x.site), String(x._id)]));
  // Units sent back by a reviewer (REWORK / REJECTED) while the shop as a whole may still be under review.
  const reworkBy = new Map(subs.map((x) => [String(x.site), ((x as { mediaItems?: { units?: { status?: string }[] }[] }).mediaItems ?? []).reduce((n, m) => n + (m.units ?? []).filter((u) => u.status === 'REWORK' || u.status === 'REJECTED').length, 0)]));
  const inter = await ShopInteraction.aggregate([{ $match: { project: oid(projectId) } }, { $sort: { at: 1 } }, { $group: { _id: { s: '$session', site: '$site' }, ev: { $push: { k: '$kind', at: '$at' } } } }]);
  const ms = new Map<string, number>();
  for (const g of inter) {
    let openAt: Date | null = null;
    let total = 0;
    for (const e of g.ev as { k: string; at: Date }[]) {
      if (e.k === 'OPEN') openAt = e.at;
      else if (openAt) { total += +e.at - +openAt; openAt = null; }
    }
    ms.set(String(g._id.site), (ms.get(String(g._id.site)) ?? 0) + total);
  }
  // Visit times per shop from the recorded app events (capture time `at`, never sync time). One event stream per SESSION, so an open shop
  // that another shop replaced without a close keeps an unknown end. These are in-app interaction times, not confirmed physical arrival / departure.
  const evAll = await ShopInteraction.find({ project: oid(projectId) }).select('session site kind reason at').sort({ at: 1 }).lean();
  const evBySession = new Map<string, typeof evAll>();
  for (const e of evAll) { const k = String(e.session); const l = evBySession.get(k); if (l) l.push(e); else evBySession.set(k, [e]); }
  const sessById = new Map(sessions.map((x) => [String(x._id), x]));
  const visitsBy = new Map<string, unknown[]>();
  for (const [sid, evs] of evBySession) {
    const sess = sessById.get(sid);
    if (!sess) continue;
    const vs = visitsFromEvents(evs.map((e) => ({ site: e.site, kind: e.kind, reason: e.reason ?? '', at: e.at })));
    vs.forEach((v, i) => {
      const l = visitsBy.get(v.siteId) ?? [];
      l.push({
        sessionId: sid, person: { id: String(sess.assignee), name: who.get(String(sess.assignee))?.name ?? 'Unknown', type: sess.channel },
        openedAt: v.openedAt, closedAt: v.closedAt, exitKnown: v.exitKnown, interactionMs: v.interactionMs, unknownSegments: v.unknownSegments,
        // Only the newest visit of a still running session can be "in progress"; any other open end is simply not recorded.
        active: !v.exitKnown && !sess.endedAt && i === vs.length - 1,
      });
      visitsBy.set(v.siteId, l);
    });
  }
  const visitsOf = (siteId: string) => ((visitsBy.get(siteId) ?? []) as { openedAt: Date }[]).sort((a, b) => +b.openedAt - +a.openedAt).slice(0, 20);
  const names = await User.find({ _id: { $in: shops.map((x) => x.assignedTo).filter(Boolean) } }).select('name').lean();
  const nameBy = new Map(names.map((u) => [String(u._id), u.name]));
  return {
    generatedAt: now, staleAfterMinutes: env.TRACKING_ALERT_MINUTES, persons,
    shops: shops.map((x) => ({ id: String(x._id), code: x.siteCode, name: x.shopName ?? x.dealerName ?? '', address: [x.address1, x.address2, x.district].filter(Boolean).join(', '), lat: x.lat, lng: x.lng, assignedTo: x.assignedTo ? String(x.assignedTo) : null, assignedName: x.assignedTo ? (nameBy.get(String(x.assignedTo)) ?? null) : null, status: SHOP_STATUS(stBy.get(String(x._id))), recceStatus: stBy.get(String(x._id)) ?? null, reworkUnits: reworkBy.get(String(x._id)) ?? 0, interactionMs: ms.get(String(x._id)) ?? 0, submissionId: subBy.get(String(x._id)) ?? null, visits: visitsOf(String(x._id)) })),
  };
}

/* ------------------------------------------------ overall route ------------------------------------------------ */

/** Same filters as the session list, but every matching session (not one page). Bounded: at most this many sessions / points. */
export const overallQuery = sessionsQuery.omit({ page: true, limit: true });
const MAX_OVERALL_SESSIONS = 200;
const MAX_OVERALL_FIXES = 60_000;
const MAX_POINTS_PER_SESSION = 600;

/**
 * Track Overall: one route PER SESSION (never joined to another session), with its own Start / End, distance, stationary time and gaps.
 * Distances and stationary time come from the full accepted points; only the drawn line is thinned to MAX_POINTS_PER_SESSION.
 * `number` = the session's position among the person's sessions on this project (1 = their first), stable across filters.
 */
export async function overallRoute(actor: Actor, projectId: string, q: z.infer<typeof overallQuery>) {
  const { project, sessions: all, from, to, now } = await matching(actor, projectId, { ...q, page: 1, limit: 100 });
  const truncated = all.length > MAX_OVERALL_SESSIONS;
  const sessions = all.slice(0, MAX_OVERALL_SESSIONS).sort((a, b) => +a.startedAt - +b.startedAt);
  const who = await people(sessions);
  // Session number per person: counted over ALL of the person's sessions on the project, not only the filtered ones.
  const starts = await ProjectWorkSession.find({ project: oid(projectId), assignee: { $in: [...new Set(sessions.map((s) => String(s.assignee)))].map(oid) } }).select('assignee channel startedAt').sort({ startedAt: 1 }).lean();
  const number = new Map<string, number>();
  const seen = new Map<string, number>();
  for (const s of starts) { const k = `${s.assignee}:${s.channel}`; const n = (seen.get(k) ?? 0) + 1; seen.set(k, n); number.set(String(s._id), n); }
  const ids = sessions.map((s) => s._id);
  const fixes = ids.length ? await LocationFix.find({ sessions: { $in: ids }, source: { $ne: 'ON_DEMAND' } }).select('lat lng accuracy capturedAt receivedAt sessions quality deviceId verification source eventId captureReason').sort({ capturedAt: 1 }).limit(MAX_OVERALL_FIXES).lean() : [];
  const fixesTruncated = fixes.length >= MAX_OVERALL_FIXES;
  const manual = await manualPoints(ids);
  const checkpoints = await checkpointsOf(ids, now);
  const episodes = await episodesOf(sessions, now);
  const bySession = new Map<string, typeof fixes>();
  for (const f of fixes) for (const sid of f.sessions) { const k = String(sid); if (!bySession.has(k)) bySession.set(k, []); bySession.get(k)!.push(f); }
  // Status-only state notes / heartbeats (no coordinate) for the Period View; one query for the picked sessions.
  const notes = ids.length ? await TrackingHeartbeat.find({ sessions: { $in: ids } }).select('at motionState sessions eventId gpsAt').sort({ at: 1 }).lean() : [];
  const alerts = ids.length ? await TrackingAlert.find({ session: { $in: ids } }).select('session type reason openedAt resolvedAt').lean() : [];
  // Additive (Phase 3d): route-job counts per session in ONE aggregate (metadata only; null when route jobs are off).
  const jobsOn = routeJobsOn();
  const jobAgg = jobsOn && ids.length ? await RoadRouteRequest.aggregate<{ _id: { s: Types.ObjectId; st: string }; n: number }>([
    { $match: { session: { $in: ids }, job: { $ne: null } } },
    { $group: { _id: { s: '$session', st: '$job.status' }, n: { $sum: 1 } } },
  ]) : [];
  const jobsOf = (sid: string) => {
    if (!jobsOn) return null;
    const by = (st: string) => jobAgg.find((a) => String(a._id.s) === sid && a._id.st === st)?.n ?? 0;
    return { pending: by('PENDING'), processing: by('PROCESSING'), ready: by('READY'), retryPending: by('RETRY_PENDING'), failed: by('FAILED'), finalized: by('FINALIZED') };
  };
  const places = await placeContext(sessions);
  const items = sessions.map((s) => {
    const mine = bySession.get(String(s._id)) ?? [];
    const trust = trustedFixes(s, mine);
    const r = routeOf(trust.fixes);
    const radiusM = radiusFor(s);
    const st = stationaryOf(r.points, { now, active: !s.endedAt, radiusM });
    const t0 = timelineOf(r.points, { sessionId: String(s._id), startedAt: s.startedAt, endedAt: s.endedAt ?? null, radiusM });
    const timeline = { ...t0, episodes: labelEpisodes(t0.episodes, places.shopsFor(s), places.openedFor(s._id)) };
    const p = who.get(String(s.assignee));
    const fixed = trustedLast(s.tracking?.lastFixAt, mine, trust.fixes);
    const lastFix = fixed === undefined ? s.tracking?.lastFix : fixed;
    const lastAt = fixed === undefined ? (s.tracking?.lastFixAt ?? null) : (fixed?.at ?? null);
    const fresh = positionFreshness(lastAt, s.endedAt ? null : gpsLivenessAt(s.tracking), now);
    const stale = !s.endedAt && fresh.stale;
    return {
      id: String(s._id), number: number.get(String(s._id)) ?? null,
      person: { id: String(s.assignee), name: p?.name ?? 'Unknown', type: s.channel, vendorName: p?.vendorName ?? null },
      status: s.endedAt ? 'ENDED' : 'ACTIVE', endKind: s.endKind ?? null, startedAt: s.startedAt, endedAt: s.endedAt ?? null,
      durationMs: fullMs(s, now), applicableMs: overlapMs(s, now, from, to),
      start: s.startGps ? { lat: s.startGps.lat, lng: s.startGps.lng, accuracy: s.startGps.accuracy } : null,
      end: s.endGps ? { lat: s.endGps.lat, lng: s.endGps.lng, accuracy: s.endGps.accuracy } : null,
      distanceM: Math.round(movedM(s, trust.fixes, r.distanceM)), acceptedPoints: r.points.length, skippedPoints: r.skipped, skippedBy: r.skippedBy,
      stationaryMs: st.episodes.reduce((n, e) => n + e.durationMs, 0), missingIntervals: st.missingIntervals,
      analysis: analysisOf(timeline, MAX_POINTS_PER_SESSION),
      trackingConfigVersion: s.trackingConfigVersion ?? 1, stationaryRadiusM: radiusM,
      // Additive (Session Capture Period View): derived periods with accepted-point counts; `points` below may be thinned.
      ...periodsFor(s, trust.fixes, r.points, timeline.intervals, notes.filter((h) => h.sessions.some((x) => String(x) === String(s._id))), now),
      totalPoints: r.points.length,
      manualPoints: manual.get(String(s._id)) ?? [],
      // Additive: 10-minute stationary checkpoints (config v3 only; never route points, never distance).
      stationaryCheckpoints: checkpoints.get(String(s._id)) ?? [],
      // Additive (config v4 only): each stop with its raw-reading counts and sync state.
      stationaryEpisodes: episodes.get(String(s._id)) ?? [],
      points: sample(r.points, MAX_POINTS_PER_SESSION).map((x) => ({ at: x.capturedAt, lat: x.lat, lng: x.lng, accuracy: x.accuracy, source: x.source, legM: Math.round(x.legM), quality: x.quality ?? null, sync: +x.receivedAt - +x.capturedAt > 15 * 60_000 ? 'DELAYED' : 'ON_TIME' })),
      lastLocation: lastFix?.lat != null ? { lat: lastFix.lat, lng: lastFix.lng, accuracy: lastFix.accuracy!, at: lastAt, stale, live: !stale && !s.endedAt, stationary: fresh.stationary && !s.endedAt } : null,
      // Additive: readings of another phone kept as raw history only; true = the owning phone could not be established (screen warns).
      otherDevicePoints: trust.excluded, ownershipReview: trust.ownershipReview,
      tracking: { health: s.endedAt ? 'STOPPED' : (s.tracking?.health ?? 'UNKNOWN'), lastFixAt: lastAt, failure: s.tracking?.failure?.reason ? { reason: s.tracking.failure.reason, at: s.tracking.failure.at } : null,
        // Additive (Phase 3d): server-side facts only (never the phone's own queue, which the server cannot see).
        lastSyncAt: s.tracking?.lastSyncAt ?? null, lastHeartbeatAt: s.tracking?.lastHeartbeatAt ?? null, captureMode: s.tracking?.captureMode ?? null, motionState: s.tracking?.motionState ?? null,
        // Additive (Phase 3e): mode of the tracking grant that fed this session (null = legacy grant / app upload path).
        grantCaptureMode: (s.tracking as { grantCaptureMode?: string | null } | undefined)?.grantCaptureMode ?? null,
        // Additive (GPS recovery): last usable GPS reading the phone reported, and a stall (service alive, GPS silent).
        ...gpsHealth(s, now) },
      routeJobs: jobsOf(String(s._id)),
      alerts: alerts.filter((a) => String(a.session) === String(s._id)).map((a) => ({ type: a.type, reason: a.reason, openedAt: a.openedAt, resolvedAt: a.resolvedAt ?? null, status: a.resolvedAt ? 'RESOLVED' : 'OPEN' })),
    };
  });
  return {
    project: { id: projectId, code: project.code, name: project.name },
    filters: { personId: q.personId ?? null, type: q.type ?? null, status: q.status ?? null, from: from ?? null, to: to ?? null },
    generatedAt: now,
    // Additive (Phase 3d): which route features the server runs (paid road calls stay OFF unless configured).
    routing: { roadRouteEnabled: roadRouteOn(), routeJobsEnabled: jobsOn, roadProvider: roadRouteOn() ? roadProviderName() : null, roadDisabledReason: roadDisabledReason(), confirmBuffer: env.TRACKING_ROAD_CONFIRM_BUFFER },
    totals: {
      sessions: items.length, persons: new Set(items.map((i) => `${i.person.id}:${i.person.type}`)).size,
      // Person-session time added together (two people working one hour = 2 h); not the elapsed project time.
      combinedApplicableMs: items.reduce((n, i) => n + i.applicableMs, 0), combinedFullMs: items.reduce((n, i) => n + i.durationMs, 0),
      distanceM: items.reduce((n, i) => n + i.distanceM, 0), stationaryMs: items.reduce((n, i) => n + i.stationaryMs, 0),
    },
    truncated: truncated || fixesTruncated, maxSessions: MAX_OVERALL_SESSIONS,
    sessions: items,
    note: 'Each session is its own route: the end of one session is never joined to the start of the next, and gaps without GPS are not filled in. Distances are estimated straight lines between accepted GPS points, not road distance.',
  };
}

/* ------------------------------------------------ force end ------------------------------------------------ */

/**
 * Recce Operations ends a stuck session. Behaves like a normal End: nothing is completed, no End location is invented and no phone data is
 * touched; the phone finds the session ended the next time it talks to the server and stops tracking it.
 */
export async function forceEnd(actor: Actor, projectId: string, sessionId: string, input: z.infer<typeof forceEndBody>) {
  // (sessionOf checks scope + that the project is not deleted)
  const s = await sessionOf(actor, projectId, sessionId);
  if (s.endedAt) {
    if (s.endKind === 'FORCE_END') return { sessionId, alreadyEnded: true };
    throw new AppError(409, 'SESSION_ALREADY_ENDED', 'This session has already ended.');
  }
  const rec = await ProjectLifecycle.findOne({ _id: s.lifecycle });
  if (!rec || String(rec.activeSession) !== String(s._id) || rec.sessionState !== 'IN_PROGRESS') throw new AppError(409, 'STALE_LIFECYCLE', 'The session changed. Refresh and try again.');
  const now = new Date();
  const won = await ProjectLifecycle.findOneAndUpdate(
    { _id: rec._id, rev: rec.rev, sessionState: 'IN_PROGRESS', activeSession: s._id },
    { $set: { sessionState: 'ENDED', activeSession: null, endedAt: now }, $inc: { rev: 1 }, $push: { transitions: { $each: [{ at: now, kind: 'FORCE_ENDED', from: 'IN_PROGRESS', to: 'ENDED', by: oid(actor.id), note: input.reason }], $slice: -200 } } },
    { new: true },
  );
  if (!won) throw new AppError(409, 'STALE_LIFECYCLE', 'The session changed. Refresh and try again.');
  const ev = await Site.find({ project: s.project, assignedTo: s.assignee, deletedAt: null }).select('_id').lean();
  await ProjectWorkSession.updateOne({ _id: s._id, endedAt: null }, { $set: { endedAt: now, endedBy: oid(actor.id), endKind: 'FORCE_END', forcedBy: oid(actor.id), forceReason: input.reason, endKey: input.idempotencyKey ?? `force-${String(s._id)}`, assignedAtEnd: { count: ev.length, ids: ev.map((x) => x._id) }, endLocation: { unavailable: true, reason: 'FORCE_ENDED', attemptedAt: now }, 'tracking.health': 'STOPPED' } });
  await TrackingAlert.updateMany({ session: s._id, resolvedAt: null }, { $set: { resolvedAt: now } });
  await onSessionForceEnded(String(s._id)).catch(() => undefined); // an open bike journey becomes INCOMPLETE (no evidence is invented)
  await onSessionEndedRoute(String(s._id));
  // Phase 2: office screens learn about the Force End at once (after the write; payload = ids, kind and times only), then re-read REST.
  emitSessionEnded({ projectId: String(s.project), sessionId: String(s._id), personId: String(s.assignee), endKind: 'FORCE_END', endedAt: now, processedAt: now, endLocationStatus: 'UNAVAILABLE' });
  await recordAudit({ actor, action: 'PROJECT_FORCE_ENDED', entity: 'ProjectLifecycle', entityId: String(rec._id), project: s.project, reason: input.reason }).catch(() => undefined);
  const project = await Project.findById(s.project).select('code').lean();
  await notify({ recipients: [s.assignee], kind: 'ACTIVITY', title: 'Project session ended by Operations', body: `Recce Operations ended your session on ${project?.code ?? 'the project'}. Reason: ${input.reason}`, ...(project ? { project: { _id: project._id, code: project.code } } : {}), actorId: actor.id, dedupe: () => `force-end:${String(s._id)}` });
  return { sessionId, alreadyEnded: false, endedAt: now };
}
