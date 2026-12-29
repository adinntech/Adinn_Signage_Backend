import { randomUUID } from 'node:crypto';
import type { Types } from 'mongoose';
import { EstimatedRouteClaim, EstimatedRouteSegment, ESTIMATED_ROUTE_RETENTION_MS, ESTIMATED_ROUTE_VERSION } from './estimated-route.model';
import { dayKeyIST, endpointHash, type RoadPoint, type RoadSegment } from './road-route';
import { LocationFix, TrackingAlert } from './lifecycle.model';

/**
 * Saved Estimated Road Route (see estimated-route.model.ts). Reuse rule: a saved pair is used only when the live recorded pair has the SAME
 * times and endpoints (`endpointHash`), the record is not expired and has the current processing version. Nothing here calls Google.
 */
export type SavedSeg = { segmentId: string; endpointHash: string; fromAt: Date; toAt: Date; straightM: number | null; roadM: number | null; path: number[][]; basis: string | null; mode: string | null; routeClass: 'ROAD_ALIGNED' | 'SUGGESTED'; support: string | null; confidence: string | null; snapStartM: number | null; snapEndM: number | null; snapToleranceM: number | null; requestId?: string | null; generatedAt: Date; expiresAt: Date };

/** Valid (not expired, current version) saved pairs of a session whose END lies in (fromAt, toAt]. */
export async function savedSegments(sessionId: Types.ObjectId | string, fromAt: Date | null, toAt: Date | null, now = new Date()): Promise<SavedSeg[]> {
  const toCond: Record<string, Date> = {};
  if (fromAt) toCond.$gt = fromAt;
  if (toAt) toCond.$lte = toAt;
  const q: Record<string, unknown> = { session: sessionId, version: ESTIMATED_ROUTE_VERSION, expiresAt: { $gt: now } };
  if (fromAt || toAt) q.toAt = toCond;
  return (await EstimatedRouteSegment.find(q).sort({ generatedAt: -1 }).lean()) as unknown as SavedSeg[];
}

/** Saved records that exist but are already expired (TTL deletion not run yet): only to say "Route expired" on screen. */
export async function expiredSavedCount(sessionId: Types.ObjectId | string, now = new Date()) {
  return EstimatedRouteSegment.countDocuments({ session: sessionId, version: ESTIMATED_ROUTE_VERSION, expiresAt: { $lte: now } });
}

/** Saved pairs keyed by segmentId that still match the live pair's endpoints (newest answer wins). */
export function matchSaved(saved: SavedSeg[], pts: RoadPoint[], sid: string) {
  const byTime = new Map(pts.map((p) => [+p.capturedAt, p]));
  const usable = new Map<string, SavedSeg>();
  let changed = 0;
  for (const x of saved) {
    if (usable.has(x.segmentId)) continue;
    const a = byTime.get(+x.fromAt), b = byTime.get(+x.toAt);
    if (!a || !b || x.segmentId !== `${sid}:${+x.fromAt}:${+x.toAt}`) { changed++; continue; }
    if (endpointHash(a, b) !== x.endpointHash) { changed++; continue; }
    usable.set(x.segmentId, x);
  }
  return { usable, changed };
}

/** A saved pair as an answer segment (recorded endpoints from the live readings; geometry from the saved record). */
export function savedAsSegment(x: SavedSeg, a: RoadPoint, b: RoadPoint): RoadSegment & { segmentId: string; saved: true; generatedAt: Date; expiresAt: Date; requestId: string | null } {
  return {
    fromAt: x.fromAt, toAt: x.toAt, from: { lat: a.lat, lng: a.lng }, to: { lat: b.lat, lng: b.lng },
    kind: 'ROAD', straightM: x.straightM ?? 0, roadM: x.roadM, path: x.path as [number, number][], reason: null,
    basis: x.basis as RoadSegment['basis'], mode: x.mode as RoadSegment['mode'],
    snapStartM: x.snapStartM, snapEndM: x.snapEndM, snapToleranceM: x.snapToleranceM, confidence: x.confidence as RoadSegment['confidence'],
    attempted: false, state: 'CONFIRMED', routeClass: x.routeClass, support: x.support as RoadSegment['support'], cached: true,
    segmentId: x.segmentId, saved: true, generatedAt: x.generatedAt, expiresAt: x.expiresAt, requestId: x.requestId ?? null,
  };
}

/**
 * Saves the road-aligned / suggested answers of one build. Only decoded lat/lng path + engine numbers; fixed 30-day expiry from now.
 * Guard: an existing record of the same pair/endpoints/version is replaced only by a NEWER build (`generatedAt` older), so a slow, older
 * worker can never overwrite a newer answer. Failed / uncertain pairs are never written, so a failed rebuild keeps the previous record.
 */
export async function saveSegments(ctx: { project: unknown; session: unknown; person: unknown; provider: string | null; requestId: string | null }, sid: string, pts: RoadPoint[], segs: RoadSegment[], builtAt: Date) {
  const byTime = new Map(pts.map((p) => [+p.capturedAt, p]));
  const expiresAt = new Date(+builtAt + ESTIMATED_ROUTE_RETENTION_MS);
  let saved = 0;
  for (const x of segs) {
    if (x.kind !== 'ROAD' || !x.path || x.path.length < 2 || (x.routeClass !== 'ROAD_ALIGNED' && x.routeClass !== 'SUGGESTED') || (x as { saved?: boolean }).saved) continue;
    const a = byTime.get(+x.fromAt), b = byTime.get(+x.toAt);
    if (!a || !b) continue;
    const segmentId = `${sid}:${+x.fromAt}:${+x.toAt}`;
    const hash = endpointHash(a, b);
    const path = x.path.filter((p) => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1])).map((p) => [p[0], p[1]]);
    try {
      await EstimatedRouteSegment.updateOne(
        { segmentId, endpointHash: hash, version: ESTIMATED_ROUTE_VERSION, generatedAt: { $lt: builtAt } },
        { $set: { project: ctx.project, session: ctx.session, person: ctx.person ?? null, routeType: 'ESTIMATED', status: 'READY', day: dayKeyIST(x.toAt), fromAt: x.fromAt, toAt: x.toAt, straightM: x.straightM, roadM: x.roadM, path, basis: x.basis, mode: x.mode, routeClass: x.routeClass, support: x.support ?? null, confidence: x.confidence ?? null, snapStartM: x.snapStartM ?? null, snapEndM: x.snapEndM ?? null, snapToleranceM: x.snapToleranceM ?? null, provider: ctx.provider, requestId: ctx.requestId, generatedAt: builtAt, expiresAt } },
        { upsert: true },
      );
      saved++;
    } catch (e) {
      if ((e as { code?: number }).code !== 11000) throw e; // a newer answer already holds this pair: keep it
    }
  }
  return saved;
}

/* ----------------------------------------------------------- cross-instance claim ----------------------------------------------------------- */

export const CLAIM_LEASE_MS = 2 * 60_000;
const WAIT_STEP_MS = 200;
export const CLAIM_WAIT_MS = 20_000;

/** Atomic claim of a build key (works across instances: unique `key` in MongoDB). Expired leases are taken over. */
export async function claimBuild(key: string, now = new Date()): Promise<string | null> {
  const owner = randomUUID();
  try {
    const r = await EstimatedRouteClaim.updateOne({ key, until: { $lte: now } }, { $set: { owner, until: new Date(+now + CLAIM_LEASE_MS), createdAt: now } }, { upsert: true });
    return r.upsertedCount || r.modifiedCount ? owner : null;
  } catch (e) {
    if ((e as { code?: number }).code === 11000) return null; // someone else holds a live lease
    throw e;
  }
}

export async function releaseBuild(key: string, owner: string) {
  await EstimatedRouteClaim.deleteOne({ key, owner });
}

/** Waits (bounded) until the holder of `key` releases or its lease ends. true = released. */
export async function waitForBuild(key: string, maxMs = CLAIM_WAIT_MS) {
  const end = Date.now() + maxMs;
  for (;;) {
    const c = await EstimatedRouteClaim.findOne({ key }).select('until').lean();
    if (!c || +c.until <= Date.now()) return true;
    if (Date.now() >= end) return false;
    await new Promise((r) => setTimeout(r, WAIT_STEP_MS));
  }
}

/* ------------------------------------------------------------------ gaps ------------------------------------------------------------------ */

export const REASON_UNAVAILABLE = 'Reason unavailable';
const LATE_ARRIVAL_MS = 10 * 60_000;

/**
 * Gap details from recorded times only (never invented points). A reason is given only when a stored TRACKING_INTERRUPTED alert of the
 * session was open inside the gap; otherwise "Reason unavailable".
 */
export async function gapDetails(sessionId: Types.ObjectId, gaps: { fromAt: Date; toAt: Date }[]) {
  if (!gaps.length) return [];
  const alerts = (await TrackingAlert.find({ session: sessionId, type: 'TRACKING_INTERRUPTED' }).select('openedAt resolvedAt reason').lean()) as { openedAt: Date; resolvedAt: Date | null }[];
  return gaps.map((g) => {
    const a = alerts.find((x) => +x.openedAt < +g.toAt && (!x.resolvedAt || +x.resolvedAt > +g.fromAt));
    return { fromAt: g.fromAt, toAt: g.toAt, durationMs: +g.toAt - +g.fromAt, reasonCode: a ? 'TRACKING_INTERRUPTED' : null, reason: a ? 'Tracking interrupted (no location received by the server)' : REASON_UNAVAILABLE };
  });
}

/** Readings of the session that reached the server more than 10 minutes after capture (late sync). Count only. */
export async function lateArrivalCount(sessionId: unknown) {
  const r = await LocationFix.aggregate([
    { $match: { sessions: sessionId, source: { $ne: 'ON_DEMAND' } } },
    { $project: { late: { $gt: [{ $subtract: ['$receivedAt', '$capturedAt'] }, LATE_ARRIVAL_MS] } } },
    { $group: { _id: null, late: { $sum: { $cond: ['$late', 1, 0] } }, total: { $sum: 1 } } },
  ]);
  return { late: r[0]?.late ?? 0, total: r[0]?.total ?? 0, thresholdMs: LATE_ARRIVAL_MS };
}
