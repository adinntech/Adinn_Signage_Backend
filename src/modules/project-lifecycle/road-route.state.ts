import { queueAutoRoadMatch } from './road-match.auto';
import { Types } from 'mongoose';
import { env } from '../../config/env';
import { LocationFix, ProjectWorkSession } from './lifecycle.model';
import { routeOf } from './tracking.service';
import { trustedFixes } from './trusted';
import { segmentState, type RoadBuild } from './road-route';
import { RoadRouteRequest, type RouteRequestStatus, type RouteRequestTrigger } from './road-route.model';
import { emitRouteJob, emitRouteState } from './tracking.bus';

/**
 * Road-route state (Phase 2): metadata records + `tracking:route-state` events. Every event is sent only AFTER its record was written,
 * and a COMPLETED event only after the road service really answered. No Google content is stored or emitted here.
 */
/** GOOGLE needs the server key; MOCK (local testing, refused in production) needs none and never calls the network. */
export const roadRouteOn = () => env.TRACKING_ROAD_ROUTE === 'MOCK' || (env.TRACKING_ROAD_ROUTE === 'GOOGLE' && !!env.GOOGLE_MAPS_API_KEY);
/** Batch metadata is recorded when the road service is on, or when the route-job queue is switched on by itself (no provider calls). */
/** Non-secret reason why road routes are off (null when on). Never contains the key. */
export const roadDisabledReason = (): 'PROVIDER_OFF' | 'API_KEY_MISSING' | null =>
  roadRouteOn() ? null : env.TRACKING_ROAD_ROUTE === 'GOOGLE' ? 'API_KEY_MISSING' : 'PROVIDER_OFF';
export const routeJobsOn = () => roadRouteOn() || env.TRACKING_ROUTE_JOBS === 'true';
const oid = (id: string) => new Types.ObjectId(id);
/** A VIEW build still PENDING after this long was interrupted (process restart): shown as FAILED / INTERRUPTED, never as running. */
export const VIEW_STALE_MS = 5 * 60_000;

type Doc = {
  requestId: string; project: unknown; session: unknown; person: unknown; trigger: string; scope: string; status: string;
  fromAt?: Date | null; toAt?: Date | null; inputPoints?: number; retryCount?: number; roadSegments?: number; pendingSegments?: number; failedSegments?: number;
  failureReason?: string | null; resolvedBy?: string | null; createdAt: Date; completedAt?: Date | null; requests?: number; windows?: number; late?: boolean;
  job?: { status?: string; attempts?: number; pointCount?: number | null; estimatedRequests?: number | null; processedAt?: Date | null; lastRequestAt?: Date | null; failureCode?: string | null; batchSequence?: number | null; seq?: number | null; claimedAt?: Date | null; finalizedAt?: Date | null } | null;
};

/** Public view of a record (REST and socket share it). A VIEW record left PENDING by a restart reads as FAILED / INTERRUPTED. */
export function viewOf(d: Doc, now = new Date()) {
  const stale = d.trigger === 'VIEW' && d.status === 'PENDING' && +now - +d.createdAt > VIEW_STALE_MS;
  return {
    requestId: d.requestId, projectId: String(d.project), sessionId: String(d.session), personId: String(d.person), trigger: d.trigger, scope: d.scope,
    status: stale ? 'FAILED' : d.status, fromAt: d.fromAt ?? null, toAt: d.toAt ?? null, inputPoints: d.inputPoints ?? 0, retryCount: d.retryCount ?? 0,
    roadSegments: d.roadSegments ?? 0, pendingSegments: d.pendingSegments ?? 0, failedSegments: d.failedSegments ?? 0,
    failureReason: stale ? 'INTERRUPTED' : (d.failureReason ?? null), resolvedBy: d.resolvedBy ?? null,
    createdAt: d.createdAt, completedAt: d.completedAt ?? null, at: d.completedAt ?? d.createdAt, late: !!d.late,
    // Additive (Phase 3c): processing metadata of a batch; null for VIEW records.
    job: d.job ? { status: d.job.status ?? 'PENDING', attempts: d.job.attempts ?? 0, pointCount: d.job.pointCount ?? null, estimatedRequests: d.job.estimatedRequests ?? null, processedAt: d.job.processedAt ?? null, lastRequestAt: d.job.lastRequestAt ?? null, failureCode: d.job.failureCode ?? null, batchSequence: d.job.batchSequence ?? null, seq: d.job.seq ?? 0 } : null,
  };
}
const emit = (d: Doc) => {
  const v = viewOf(d);
  emitRouteState({ requestId: v.requestId, projectId: v.projectId, sessionId: v.sessionId, personId: v.personId, trigger: v.trigger, scope: v.scope, status: v.status, fromAt: v.fromAt, toAt: v.toAt, inputPoints: v.inputPoints, retryCount: v.retryCount, roadSegments: v.roadSegments, pendingSegments: v.pendingSegments, failedSegments: v.failedSegments, failureReason: v.failureReason, resolvedBy: v.resolvedBy, late: v.late, at: v.at, jobStatus: v.job?.status ?? null });
  if (d.job) {
    const j = d.job;
    const at = [j.finalizedAt, j.processedAt, j.claimedAt, d.createdAt].filter((x): x is Date => !!x).reduce((m, x) => (+x > +m ? x : m), d.createdAt);
    emitRouteJob({ projectId: v.projectId, sessionId: v.sessionId, requestId: v.requestId, jobStatus: j.status ?? 'PENDING', seq: j.seq ?? 0, at });
  }
};
export const emitRouteDoc = (d: unknown) => emit(d as Doc);

/* ------------------------------------------------ VIEW builds (authorised retrieval) ------------------------------------------------ */

export type ViewMeta = { projectId: string; sessionId: string; personId: string; scope: string; fromAt: Date | null; toAt: Date | null; inputPoints: number };
const tracked = new Map<string, Promise<{ build: RoadBuild; requestId: string; status: RouteRequestStatus; builtAt: Date }>>();
const counts = (b: RoadBuild) => {
  const st = b.segments.map((x) => x.state ?? segmentState(x));
  return { roadSegments: st.filter((x) => x === 'CONFIRMED').length, pendingSegments: st.filter((x) => x === 'PENDING').length, failedSegments: st.filter((x) => x === 'FAILED').length };
};
/** A build that was stopped by a service problem (quota, timeout, network, rejected, budget) = FAILED; the provider answered every sent window = COMPLETED. */
export const buildStatus = (b: RoadBuild): RouteRequestStatus => (b.issueCode ? 'FAILED' : 'COMPLETED');

/**
 * Runs one road build with its metadata record. The same `key` (session + scope + points) while one is running shares that run: one
 * record, one set of provider calls (in-flight deduplication inside this process; several API instances do not share it).
 */
export function trackedRoadBuild(key: string, meta: ViewMeta, run: (requestId: string) => Promise<RoadBuild>) {
  const running = tracked.get(key);
  if (running) return running;
  const job = (async () => {
    const requestId = `rv_${new Types.ObjectId().toHexString()}`;
    const now = new Date();
    const doc = await RoadRouteRequest.create({ requestId, project: oid(meta.projectId), session: oid(meta.sessionId), person: oid(meta.personId), trigger: 'VIEW', scope: meta.scope, status: 'PENDING', fromAt: meta.fromAt, toAt: meta.toAt, inputPoints: meta.inputPoints, createdAt: now, transitions: [{ at: now, status: 'PENDING' }] });
    emit(doc.toObject() as Doc);
    let build: RoadBuild;
    try {
      build = await run(requestId);
    } catch (e) {
      await finish(requestId, 'FAILED', { failureReason: 'SERVICE_FAILED' });
      throw e;
    }
    const status = buildStatus(build);
    await finish(requestId, status, { windows: build.windows, requests: build.requests, retryCount: build.retries, failureReason: build.issueCode, ...counts(build) });
    const builtAt = new Date();
    await settleBatches(meta, build, status, requestId);
    return { build, requestId, status, builtAt };
  })().finally(() => tracked.delete(key));
  tracked.set(key, job);
  return job;
}

async function finish(requestId: string, status: RouteRequestStatus, set: Record<string, unknown>) {
  const at = new Date();
  // Compare-and-set: only a PENDING record moves, and it never moves back.
  const d = await RoadRouteRequest.findOneAndUpdate({ requestId, status: 'PENDING' }, { $set: { ...set, status, completedAt: at }, $push: { transitions: { at, status } } }, { new: true }).lean();
  if (d) emit(d as unknown as Doc);
}

/** Outstanding batches of the session that this build covered take its outcome (a day build settles only batches of that day). */
async function settleBatches(meta: ViewMeta, build: RoadBuild, status: RouteRequestStatus, requestId: string) {
  if (!meta.toAt) return;
  const filter: Record<string, unknown> = { session: oid(meta.sessionId), trigger: { $in: ['BATCH', 'SESSION_END'] }, status: 'PENDING', toAt: { $lte: meta.toAt } };
  if (meta.scope !== 'ALL') {
    const start = Date.parse(`${meta.scope}T00:00:00+05:30`);
    filter.toAt = { $gte: new Date(start), $lt: new Date(start + 24 * 3600_000), $lte: meta.toAt };
  }
  const open = await RoadRouteRequest.find(filter).select('requestId').lean();
  const c = counts(build);
  // Request metadata on the covered batches (time only; the geometry itself went to the screen and was not kept).
  const covered: Record<string, unknown> = { ...filter };
  delete covered.status;
  await RoadRouteRequest.updateMany({ ...covered, job: { $ne: null } }, { $set: { 'job.lastRequestAt': new Date() } });
  for (const o of open) await finish(o.requestId, status, { resolvedBy: requestId, retryCount: build.retries, failureReason: build.issueCode, ...c });
}

/* ------------------------------------------------ outstanding batches ------------------------------------------------ */

type TrustSess = { _id: Types.ObjectId; deviceId?: string | null; tracking?: { boundDeviceId?: string | null } | null };
/**
 * The ONE eligibility rule for route input (Phase 2.1): readings attached to the session (ON_DEMAND excluded), then the Phase 1 owner rule
 * (`trustedFixes`: bound phone > Start phone > START-fix phone; OTHER_DEVICE / another phone = raw history only; unknown owner = only
 * OTHER_DEVICE dropped), then the route rules (`routeOf`: accuracy, repeats, jumps). The road route (`roadInputs`), the sessions list
 * distance, the route / overall views and the batch trigger all start from exactly this, so they never disagree about a reading.
 */
export async function eligibleRoutePoints(s: TrustSess) {
  const raw = await LocationFix.find({ sessions: s._id, source: { $ne: 'ON_DEMAND' } })
    .select('lat lng accuracy capturedAt receivedAt deviceId verification source eventId').sort({ capturedAt: 1 }).lean();
  const trust = trustedFixes(s, raw);
  return { points: routeOf(trust.fixes).points, trust };
}

/**
 * Called after trusted readings of these sessions were stored (ingest), or with `final` when a session ended. Never calls the road service,
 * never throws (tracking must not fail). Counts only `eligibleRoutePoints`:
 *  - NEW readings after the newest batch end: ONE outstanding batch once TRACKING_ROAD_ROUTE_BATCH_POINTS exist (any count > 0 at the end).
 *    Id = `rb_<session>_<fromAt>`: two concurrent ingests create one record.
 *  - LATE readings (offline upload): captured at or before that batch end but received after the newest batch record was written. They
 *    open one LATE batch over their own capture range (id from the newest receive time), so the screen fetches one fresh route that
 *    includes them. Nothing is fabricated or re-dated: the readings keep their capture time and are ordered by it.
 */
export async function noteTrustedPoints(sessionIds: string[], opts: { final?: boolean } = {}) {
  if (!routeJobsOn()) return [] as string[];
  const opened: string[] = [];
  const open = async (s: { _id: Types.ObjectId; project: Types.ObjectId; assignee: Types.ObjectId }, requestId: string, trigger: RouteRequestTrigger, fromAt: Date, toAt: Date, n: number, late: boolean) => {
    const now = new Date();
    try {
      const seq = (await RoadRouteRequest.countDocuments({ session: s._id, trigger: { $in: ['BATCH', 'SESSION_END'] } })) + 1;
      const deviceId = (s as { tracking?: { boundDeviceId?: string | null } | null; deviceId?: string | null }).tracking?.boundDeviceId ?? (s as { deviceId?: string | null }).deviceId ?? null;
      const doc = await RoadRouteRequest.create({ requestId, project: s.project, session: s._id, person: s.assignee, trigger, scope: 'ALL', status: 'PENDING', fromAt, toAt, inputPoints: n, late, createdAt: now, transitions: [{ at: now, status: 'PENDING' }], job: { status: 'PENDING', attempts: 0, nextRetryAt: now, batchSequence: seq, deviceId, seq: 1 } });
      emit(doc.toObject() as Doc);
      opened.push(requestId);
    } catch (e) {
      if ((e as { code?: number }).code !== 11000) throw e; // the same batch was opened by a concurrent ingest: nothing more to do
    }
  };
  for (const sid of new Set(sessionIds)) {
    try {
      const s = await ProjectWorkSession.findById(sid).select('project assignee startedAt endedAt deviceId tracking.boundDeviceId').lean();
      if (!s) continue;
      const batches = { session: s._id, trigger: { $in: ['BATCH', 'SESSION_END'] as RouteRequestTrigger[] } };
      const last = (await RoadRouteRequest.findOne(batches).sort({ toAt: -1 }).select('toAt').lean()) as { toAt?: Date | null } | null;
      const newestRec = (await RoadRouteRequest.findOne(batches).sort({ createdAt: -1 }).select('createdAt').lean()) as { createdAt: Date } | null;
      const { points } = await eligibleRoutePoints(s as unknown as TrustSess);
      const fromAt = last?.toAt ?? new Date(+s.startedAt - 1);
      // Late readings first (they belong before the new range).
      if (last?.toAt && newestRec) {
        const late = points.filter((p) => +p.capturedAt <= +last.toAt! && +(p as { receivedAt?: Date }).receivedAt! > +newestRec.createdAt);
        if (late.length) {
          const recv = Math.max(...late.map((p) => +(p as { receivedAt?: Date }).receivedAt!));
          await open(s as never, `rb_${String(s._id)}_late_${recv}`, 'BATCH', new Date(+late[0]!.capturedAt - 1), late[late.length - 1]!.capturedAt, late.length, true);
        }
      }
      const fresh = points.filter((p) => +p.capturedAt > +fromAt);
      if (!fresh.length || (fresh.length < env.TRACKING_ROAD_ROUTE_BATCH_POINTS && !opts.final)) continue;
      await open(s as never, `rb_${String(s._id)}_${+fromAt}`, opts.final ? 'SESSION_END' : 'BATCH', fromAt, fresh[fresh.length - 1]!.capturedAt, fresh.length, false);
    } catch {
      // Route state is secondary: a failure here never fails the GPS upload or the session end.
    }
  }
  return opened;
}

/**
 * Session ended (End, Complete & End, Force End, automatic End): the remaining readings become the last outstanding batch, and batches
 * already prepared are marked FINALIZED (metadata only; no road-service call, no claim that a road route exists).
 */
export const onSessionEndedRoute = async (sessionId: string) => {
  const opened = await noteTrustedPoints([sessionId], { final: true }).catch(() => [] as string[]);
  await finalizeReadyJobs(sessionId).catch(() => undefined);
  await queueAutoRoadMatch(sessionId).catch(() => undefined); // automatic Google Roads match (off unless GOOGLE_ROADS_AUTO_MATCH)
  return opened;
};

/** READY batches of an ended session become FINALIZED (unprocessed ones become FINALIZED when the worker prepares them). */
export async function finalizeReadyJobs(sessionId: string) {
  const now = new Date();
  const rows = await RoadRouteRequest.find({ session: oid(sessionId), 'job.status': 'READY' }).select('requestId').lean();
  for (const r of rows) {
    const d = await RoadRouteRequest.findOneAndUpdate({ requestId: r.requestId, 'job.status': 'READY' }, { $set: { 'job.status': 'FINALIZED', 'job.finalizedAt': now }, $inc: { 'job.seq': 1 } }, { new: true }).lean();
    if (d) emit(d as unknown as Doc);
  }
}

/* ------------------------------------------------ REST recovery ------------------------------------------------ */

/** Latest route state of one session (screens read it after a socket reconnect). Access is checked by the caller. */
export async function routeStateOf(sessionId: string) {
  const now = new Date();
  const rows = (await RoadRouteRequest.find({ session: oid(sessionId) }).sort({ createdAt: -1 }).limit(20).lean()) as unknown as Doc[];
  const list = rows.map((r) => viewOf(r, now));
  const views = list.filter((r) => r.trigger === 'VIEW');
  const lastCompleted = views.find((r) => r.status === 'COMPLETED') ?? null;
  // Job counters over ALL batches of the session (not just the 20 newest records).
  const agg = await RoadRouteRequest.aggregate<{ _id: string; n: number; lastProcessedAt: Date | null; lastRequestAt: Date | null }>([
    { $match: { session: oid(sessionId), job: { $ne: null } } },
    { $group: { _id: '$job.status', n: { $sum: 1 }, lastProcessedAt: { $max: '$job.processedAt' }, lastRequestAt: { $max: '$job.lastRequestAt' } } },
  ]);
  const by = (k: string) => agg.find((a) => a._id === k)?.n ?? 0;
  const maxOf = (k: 'lastProcessedAt' | 'lastRequestAt') => agg.reduce<Date | null>((m, a) => (a[k] && (!m || +a[k]! > +m) ? a[k]! : m), null);
  const sess = await ProjectWorkSession.findById(sessionId).select('endedAt').lean();
  const unfinished = by('PENDING') + by('PROCESSING') + by('RETRY_PENDING');
  const jobs = {
    pending: by('PENDING'), processing: by('PROCESSING'), ready: by('READY'), retryPending: by('RETRY_PENDING'), failed: by('FAILED'), finalized: by('FINALIZED'),
    lastProcessedAt: maxOf('lastProcessedAt'), lastRequestAt: maxOf('lastRequestAt'),
    finalization: !sess?.endedAt ? 'SESSION_ACTIVE' : unfinished ? 'FINALIZING' : 'FINALIZED',
  };
  return {
    sessionId, enabled: roadRouteOn(), jobsEnabled: routeJobsOn(), generatedAt: now, jobs,
    latest: views[0] ?? null,
    lastCompletedAt: lastCompleted?.completedAt ?? null,
    outstanding: list.filter((r) => r.trigger !== 'VIEW' && r.status === 'PENDING'),
    recent: list.slice(0, 10),
  };
}
