import { Types } from 'mongoose';
import { env } from '../../config/env';
import { LocationFix, ProjectWorkSession } from './lifecycle.model';
import { segmentState, type RoadBuild } from './road-route';
import { RoadRouteRequest, type RouteRequestStatus, type RouteRequestTrigger } from './road-route.model';
import { emitRouteState } from './tracking.bus';

/**
 * Road-route state (Phase 2): metadata records + `tracking:route-state` events. Every event is sent only AFTER its record was written,
 * and a COMPLETED event only after the road service really answered. No Google content is stored or emitted here.
 */
export const roadRouteOn = () => env.TRACKING_ROAD_ROUTE !== 'OFF' && !!env.GOOGLE_MAPS_API_KEY;
const oid = (id: string) => new Types.ObjectId(id);
/** A VIEW build still PENDING after this long was interrupted (process restart): shown as FAILED / INTERRUPTED, never as running. */
export const VIEW_STALE_MS = 5 * 60_000;

type Doc = {
  requestId: string; project: unknown; session: unknown; person: unknown; trigger: string; scope: string; status: string;
  fromAt?: Date | null; toAt?: Date | null; inputPoints?: number; retryCount?: number; roadSegments?: number; pendingSegments?: number; failedSegments?: number;
  failureReason?: string | null; resolvedBy?: string | null; createdAt: Date; completedAt?: Date | null; requests?: number; windows?: number;
};

/** Public view of a record (REST and socket share it). A VIEW record left PENDING by a restart reads as FAILED / INTERRUPTED. */
export function viewOf(d: Doc, now = new Date()) {
  const stale = d.trigger === 'VIEW' && d.status === 'PENDING' && +now - +d.createdAt > VIEW_STALE_MS;
  return {
    requestId: d.requestId, projectId: String(d.project), sessionId: String(d.session), personId: String(d.person), trigger: d.trigger, scope: d.scope,
    status: stale ? 'FAILED' : d.status, fromAt: d.fromAt ?? null, toAt: d.toAt ?? null, inputPoints: d.inputPoints ?? 0, retryCount: d.retryCount ?? 0,
    roadSegments: d.roadSegments ?? 0, pendingSegments: d.pendingSegments ?? 0, failedSegments: d.failedSegments ?? 0,
    failureReason: stale ? 'INTERRUPTED' : (d.failureReason ?? null), resolvedBy: d.resolvedBy ?? null,
    createdAt: d.createdAt, completedAt: d.completedAt ?? null, at: d.completedAt ?? d.createdAt,
  };
}
const emit = (d: Doc) => {
  const v = viewOf(d);
  emitRouteState({ requestId: v.requestId, projectId: v.projectId, sessionId: v.sessionId, personId: v.personId, trigger: v.trigger, scope: v.scope, status: v.status, fromAt: v.fromAt, toAt: v.toAt, inputPoints: v.inputPoints, retryCount: v.retryCount, roadSegments: v.roadSegments, pendingSegments: v.pendingSegments, failedSegments: v.failedSegments, failureReason: v.failureReason, resolvedBy: v.resolvedBy, at: v.at });
};

/* ------------------------------------------------ VIEW builds (authorised retrieval) ------------------------------------------------ */

export type ViewMeta = { projectId: string; sessionId: string; personId: string; scope: string; fromAt: Date | null; toAt: Date | null; inputPoints: number };
const tracked = new Map<string, Promise<{ build: RoadBuild; requestId: string; status: RouteRequestStatus }>>();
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
export function trackedRoadBuild(key: string, meta: ViewMeta, run: () => Promise<RoadBuild>) {
  const running = tracked.get(key);
  if (running) return running;
  const job = (async () => {
    const requestId = `rv_${new Types.ObjectId().toHexString()}`;
    const now = new Date();
    const doc = await RoadRouteRequest.create({ requestId, project: oid(meta.projectId), session: oid(meta.sessionId), person: oid(meta.personId), trigger: 'VIEW', scope: meta.scope, status: 'PENDING', fromAt: meta.fromAt, toAt: meta.toAt, inputPoints: meta.inputPoints, createdAt: now, transitions: [{ at: now, status: 'PENDING' }] });
    emit(doc.toObject() as Doc);
    let build: RoadBuild;
    try {
      build = await run();
    } catch (e) {
      await finish(requestId, 'FAILED', { failureReason: 'SERVICE_FAILED' });
      throw e;
    }
    const status = buildStatus(build);
    await finish(requestId, status, { windows: build.windows, requests: build.requests, retryCount: build.retries, failureReason: build.issueCode, ...counts(build) });
    await settleBatches(meta, build, status, requestId);
    return { build, requestId, status };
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
  for (const o of open) await finish(o.requestId, status, { resolvedBy: requestId, retryCount: build.retries, failureReason: build.issueCode, ...c });
}

/* ------------------------------------------------ outstanding batches ------------------------------------------------ */

/** Trusted, session-owned readings (ON_DEMAND and other-phone readings excluded) after `fromAt`. */
const trustedAfter = (sessionId: Types.ObjectId, fromAt: Date) => ({ sessions: sessionId, source: { $ne: 'ON_DEMAND' }, verification: { $ne: 'OTHER_DEVICE' }, capturedAt: { $gt: fromAt } }) as unknown as Parameters<typeof LocationFix.countDocuments>[0];

/**
 * Called after trusted readings of these sessions were stored (ingest), or with `final` when a session ended. Opens ONE outstanding batch
 * per session once TRACKING_ROAD_ROUTE_BATCH_POINTS new readings exist (any count > 0 at the end). Never calls the road service.
 * Idempotent: the batch id is derived from its start, so two concurrent ingests create one record. Never throws (tracking must not fail).
 */
export async function noteTrustedPoints(sessionIds: string[], opts: { final?: boolean } = {}) {
  if (!roadRouteOn()) return [] as string[];
  const opened: string[] = [];
  for (const sid of new Set(sessionIds)) {
    try {
      const s = await ProjectWorkSession.findById(sid).select('project assignee startedAt endedAt').lean();
      if (!s) continue;
      const prev = await RoadRouteRequest.findOne({ session: s._id, trigger: { $in: ['BATCH', 'SESSION_END'] } }).sort({ toAt: -1 }).select('toAt').lean();
      const fromAt = prev?.toAt ?? new Date(+s.startedAt - 1);
      const q = trustedAfter(s._id, fromAt);
      const n = await LocationFix.countDocuments(q);
      if (!n || (n < env.TRACKING_ROAD_ROUTE_BATCH_POINTS && !opts.final)) continue;
      const newest = (await LocationFix.findOne(q).sort({ capturedAt: -1 }).select('capturedAt').lean()) as { capturedAt: Date } | null;
      if (!newest) continue;
      const trigger: RouteRequestTrigger = opts.final ? 'SESSION_END' : 'BATCH';
      const requestId = `rb_${String(s._id)}_${+fromAt}`;
      const now = new Date();
      try {
        const doc = await RoadRouteRequest.create({ requestId, project: s.project, session: s._id, person: s.assignee, trigger, scope: 'ALL', status: 'PENDING', fromAt, toAt: newest.capturedAt, inputPoints: n, createdAt: now, transitions: [{ at: now, status: 'PENDING' }] });
        emit(doc.toObject() as Doc);
        opened.push(requestId);
      } catch (e) {
        if ((e as { code?: number }).code !== 11000) throw e; // the same batch was opened by a concurrent ingest: nothing more to do
      }
    } catch {
      // Route state is secondary: a failure here never fails the GPS upload or the session end.
    }
  }
  return opened;
}

/** Session ended (End, Complete & End, Force End, automatic End): the remaining readings become the last outstanding batch. */
export const onSessionEndedRoute = (sessionId: string) => noteTrustedPoints([sessionId], { final: true }).catch(() => [] as string[]);

/* ------------------------------------------------ REST recovery ------------------------------------------------ */

/** Latest route state of one session (screens read it after a socket reconnect). Access is checked by the caller. */
export async function routeStateOf(sessionId: string) {
  const now = new Date();
  const rows = (await RoadRouteRequest.find({ session: oid(sessionId) }).sort({ createdAt: -1 }).limit(20).lean()) as unknown as Doc[];
  const list = rows.map((r) => viewOf(r, now));
  const views = list.filter((r) => r.trigger === 'VIEW');
  const lastCompleted = views.find((r) => r.status === 'COMPLETED') ?? null;
  return {
    sessionId, enabled: roadRouteOn(), generatedAt: now,
    latest: views[0] ?? null,
    lastCompletedAt: lastCompleted?.completedAt ?? null,
    outstanding: list.filter((r) => r.trigger !== 'VIEW' && r.status === 'PENDING'),
    recent: list.slice(0, 10),
  };
}
