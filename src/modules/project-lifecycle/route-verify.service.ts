import crypto from 'node:crypto';
import mongoose, { Types } from 'mongoose';
import { z } from 'zod';
import { AppError } from '../../common/errors';
import { objectId, type Actor } from '../../common/query';
import { env } from '../../config/env';
import { recordAudit } from '../audit/audit.service';
import { decodePolyline } from '../allocation/allocation.maps';
import { Site } from '../sites/site.model';
import { LocationFix, ShopInteraction } from './lifecycle.model';
import { radiusFor } from './places';
import { assessLegs, prepareInputs, splitForRoads, WINDOW_CONFLICT_M, type RoadInput, type RoadPointOut, type RoadRun } from './road-quality';
import { RoadRouteBudget } from './road-route.model';
import { sessionEvidence } from './route-evidence';
import { checkpointsOf } from './checkpoints.service';
import { timelineOf } from './timeline';
import { gapMsFor } from './tracking-config';
import { EstimatedRoute, RoadMatch, StationarySummary } from './tracking-evidence.model';
import { metres, routeOf } from './tracking.service';
import { trustedFixes } from './trusted';

/*
 * Phase 8: route verification for Operations / Admin. Three geometries are kept apart and never merged:
 *  1. Raw GPS route: the immutable accepted readings (never changed).
 *  2. Actual GPS Road-Matched Route — Google Roads API snapToRoads (interpolate=true). Input = accepted moving readings only (no
 *     heartbeat, no STAY_UPDATE, one reading per confirmed stop), split at route gaps (never snapped across a gap), <= 100 points per
 *     request with a small overlap. Result kept separately (RoadMatch) with a processing version.
 *  3. Estimated Road Route — Google Routes API computeRoutes (DRIVE) from the session Start through the chosen shops to the End.
 *
 * Google Maps Platform terms (Service Specific Terms, Roads B.18.3 / Routes B.20.3, read 2026-12-28): latitude / longitude may be cached
 * for at most 30 consecutive days; Routes distance, duration and encoded polylines have no caching permission. So: only decoded lat/lng are
 * stored, every record expires after 30 days (TTL), lengths are computed here from those points, and Google's own distance / duration
 * are returned only in the answer to the request that produced them. Requests are never automatic (an explicit Operations action), are
 * bounded by a shared daily counter per API, and identical repeats reuse the cached result instead of calling Google again.
 */

/** 2 = input filter, window joins on a shared reading, graded pieces (road-quality.ts). Version 1 records stay readable as they are. */
export const ROADS_PROCESSING_VERSION = 2;
const ROADS_MAX_POINTS = 100;
const ROADS_OVERLAP = 5;
const CACHE_DAYS = 30;
const PROCESSING_STALE_MS = 2 * 60_000;
const TIMEOUT_MS = 20_000;
const expiry = (now: Date) => new Date(+now + CACHE_DAYS * 24 * 3600_000);
const sha = (v: string) => crypto.createHash('sha256').update(v).digest('hex');

type Mode = 'OFF' | 'GOOGLE' | 'MOCK';
// Actual Roads matching uses ONLY the dedicated Roads key (no GOOGLE_MAPS_API_KEY fallback). Empty = CONFIGURATION_REQUIRED, no request.
const roadsKey = () => env.GOOGLE_ROADS_API_KEY;
const routesKey = () => env.GOOGLE_ROUTES_API_KEY || env.GOOGLE_MAPS_API_KEY;

/** Configuration status for the screen (names only, never a key value). */
export function verifyConfig() {
  // dedicated = true: only keyName is accepted, so the setup text offers no GOOGLE_MAPS_API_KEY alternative.
  const one = (mode: Mode, hasKey: boolean, keyName: string, api: string, budget: number, dedicated = false) => ({
    mode,
    status: mode === 'OFF' ? 'DISABLED' : mode === 'MOCK' ? 'MOCK' : hasKey ? 'READY' : 'CONFIGURATION_REQUIRED',
    dailyRequests: budget,
    setup: mode === 'GOOGLE' && !hasKey
      ? dedicated
        ? `Set the dedicated ${keyName} on the server with the ${api} enabled, billing on and the key restricted to that API and the server. GOOGLE_MAPS_API_KEY is not used for the ${api}.`
        : `Set ${keyName} (or GOOGLE_MAPS_API_KEY) on the server with the ${api} enabled, billing on and the key restricted to that API and the server.`
      : null,
  });
  return {
    roads: one(env.GOOGLE_ROADS_MATCH as Mode, !!roadsKey(), 'GOOGLE_ROADS_API_KEY', 'Roads API', env.GOOGLE_ROADS_DAILY_REQUESTS, true),
    estimate: one(env.GOOGLE_ROUTES_ESTIMATE as Mode, !!routesKey(), 'GOOGLE_ROUTES_API_KEY', 'Routes API', env.GOOGLE_ROUTES_ESTIMATE_DAILY_REQUESTS),
    attribution: 'Google Maps',
    cacheDays: CACHE_DAYS,
  };
}

/* ------------------------------------------------ shared daily counter per API ------------------------------------------------ */

let budgetEpoch = 0;
export function resetVerifyBudgetForTests() { budgetEpoch++; }
const dayKey = (kind: string, d: Date) => `${kind}:${d.toISOString().slice(0, 10)}${budgetEpoch ? `#t${budgetEpoch}` : ''}`;
/** One request from today's counter of that API (atomic, shared across instances); false = none left or the counter failed (fail closed). */
export async function takeApiBudget(kind: 'ROADS' | 'ESTIMATE', now = new Date()): Promise<boolean> {
  const limit = kind === 'ROADS' ? env.GOOGLE_ROADS_DAILY_REQUESTS : env.GOOGLE_ROUTES_ESTIMATE_DAILY_REQUESTS;
  if (limit <= 0 || mongoose.connection.readyState !== 1) return false;
  const day = dayKey(kind, now);
  const inc = (upsert: boolean) => RoadRouteBudget.findOneAndUpdate({ day, requests: { $lt: limit } }, { $inc: { requests: 1 }, $setOnInsert: { createdAt: now } }, { upsert, returnDocument: 'after' }).lean();
  try { if (await inc(true)) return true; } catch (e) { if ((e as { code?: number }).code !== 11000) return false; }
  try { return !!(await inc(false)); } catch { return false; }
}
export async function apiUsage(kind: 'ROADS' | 'ESTIMATE', now = new Date()) {
  const d = (await RoadRouteBudget.findOne({ day: dayKey(kind, now) }).select('requests').lean()) as { requests?: number } | null;
  return { day: now.toISOString().slice(0, 10), requests: d?.requests ?? 0, dailyLimit: kind === 'ROADS' ? env.GOOGLE_ROADS_DAILY_REQUESTS : env.GOOGLE_ROUTES_ESTIMATE_DAILY_REQUESTS };
}

/* ------------------------------------------------ providers (overridable in tests) ------------------------------------------------ */

export class VerifyServiceError extends Error {
  constructor(message: string, readonly code: 'QUOTA_EXCEEDED' | 'SERVICE_REJECTED' | 'SERVICE_UNAVAILABLE' | 'TIMEOUT' | 'NETWORK' | 'INVALID_RESPONSE') { super(message); }
}
type Snapped = { lat: number; lng: number; originalIndex: number | null; placeId?: string | null };
export type RoadsProvider = (points: { lat: number; lng: number }[]) => Promise<Snapped[]>;
export type RoutesProvider = (points: { lat: number; lng: number }[]) => Promise<{ distanceM: number | null; durationS: number | null; path: [number, number][] } | null>;
let roadsOverride: RoadsProvider | null = null;
let routesOverride: RoutesProvider | null = null;
export function setVerifyProvidersForTests(p: { roads?: RoadsProvider | null; routes?: RoutesProvider | null }) {
  if (p.roads !== undefined) roadsOverride = p.roads;
  if (p.routes !== undefined) routesOverride = p.routes;
}

async function googleFetch(url: string, init: RequestInit) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) }).catch((e: unknown) => {
    const name = (e as { name?: string } | null)?.name;
    throw new VerifyServiceError(name === 'TimeoutError' || name === 'AbortError' ? 'Google service timed out' : 'Google service unreachable', name === 'TimeoutError' || name === 'AbortError' ? 'TIMEOUT' : 'NETWORK');
  });
  if (!res.ok) {
    // Only the HTTP status and Google's status word are kept (never the key, never the request URL).
    const err = (await res.json().catch(() => null)) as { error?: { status?: string } } | null;
    const msg = `Google answered ${res.status}${err?.error?.status ? ` ${err.error.status}` : ''}`;
    if (res.status === 429 || err?.error?.status === 'RESOURCE_EXHAUSTED') throw new VerifyServiceError(msg, 'QUOTA_EXCEEDED');
    if (res.status >= 500) throw new VerifyServiceError(msg, 'SERVICE_UNAVAILABLE');
    throw new VerifyServiceError(msg, 'SERVICE_REJECTED');
  }
  return res.json() as Promise<unknown>;
}

const googleRoads: RoadsProvider = async (points) => {
  const path = points.map((p) => `${p.lat.toFixed(6)},${p.lng.toFixed(6)}`).join('|');
  const body = (await googleFetch(`https://roads.googleapis.com/v1/snapToRoads?interpolate=true&path=${encodeURIComponent(path)}`, { method: 'GET', headers: { 'X-Goog-Api-Key': roadsKey() } })) as { snappedPoints?: { location?: { latitude?: number; longitude?: number }; originalIndex?: number; placeId?: string }[] };
  return (body.snappedPoints ?? [])
    .filter((x) => Number.isFinite(x.location?.latitude) && Number.isFinite(x.location?.longitude))
    .map((x) => ({ lat: x.location!.latitude!, lng: x.location!.longitude!, originalIndex: Number.isInteger(x.originalIndex) ? x.originalIndex! : null, placeId: x.placeId ?? null }));
};
/** MOCK: every input point "snapped" onto itself plus one interpolated midpoint per pair. No network request. */
const mockRoads: RoadsProvider = async (points) => points.flatMap((p, i) => {
  const out: Snapped[] = [{ lat: p.lat, lng: p.lng, originalIndex: i }];
  const n = points[i + 1];
  if (n) out.push({ lat: (p.lat + n.lat) / 2, lng: (p.lng + n.lng) / 2, originalIndex: null });
  return out;
});

const googleRoutes: RoutesProvider = async (points) => {
  const ll = (p: { lat: number; lng: number }) => ({ location: { latLng: { latitude: p.lat, longitude: p.lng } } });
  const body = (await googleFetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': routesKey(), 'X-Goog-FieldMask': 'routes.distanceMeters,routes.duration,routes.polyline.encodedPolyline' },
    body: JSON.stringify({ origin: ll(points[0]!), destination: ll(points[points.length - 1]!), intermediates: points.slice(1, -1).map(ll), travelMode: 'DRIVE', polylineQuality: 'HIGH_QUALITY' }),
  })) as { routes?: { distanceMeters?: number; duration?: string; polyline?: { encodedPolyline?: string } }[] };
  const r = body.routes?.[0];
  if (!r?.polyline?.encodedPolyline) return null;
  const secs = r.duration ? Number(String(r.duration).replace(/s$/, '')) : NaN;
  return { distanceM: r.distanceMeters ?? null, durationS: Number.isFinite(secs) ? secs : null, path: decodePolyline(r.polyline.encodedPolyline) };
};
const mockRoutes: RoutesProvider = async (points) => {
  const path = points.map((p) => [p.lat, p.lng] as [number, number]);
  return { distanceM: Math.round(lengthOf(path)), durationS: null, path };
};

function lengthOf(path: number[][]) {
  let m = 0;
  for (let i = 1; i < path.length; i++) m += metres({ lat: path[i - 1]![0]!, lng: path[i - 1]![1]! }, { lat: path[i]![0]!, lng: path[i]![1]! });
  return m;
}

/* ------------------------------------------------ Roads: input selection ------------------------------------------------ */

type Sess = { _id: Types.ObjectId; project: Types.ObjectId; assignee: Types.ObjectId; startedAt: Date; endedAt?: Date | null; trackingConfigVersion?: number | null; deviceId?: string | null; tracking?: { boundDeviceId?: string | null } | null; startGps?: { lat: number; lng: number } | null; endGps?: { lat: number; lng: number } | null };
type In = RoadInput;

/** Pure: moving readings split at gaps, one real reading per confirmed stop. Segments with fewer than 2 points are dropped (counted). */
export function roadsSegments(s: Sess, fixes: (In & { captureReason?: string | null })[]) {
  const moving = fixes.filter((f) => f.captureReason !== 'STAY_UPDATE');
  const r = routeOf(moving);
  const tl = timelineOf(r.points, { sessionId: String(s._id), startedAt: s.startedAt, endedAt: s.endedAt ?? null, radiusM: radiusFor(s) });
  const byTime = new Map(r.points.map((p) => [+p.capturedAt, p]));
  const seen = new Set<string>();
  const chosen: In[] = [];
  let stopPoints = 0;
  for (const p of tl.path) {
    const real = byTime.get(+p.at);
    if (!real) continue;
    if (p.episodeId) { if (seen.has(p.episodeId)) { stopPoints++; continue; } seen.add(p.episodeId); }
    chosen.push(real);
  }
  const ready = prepareInputs(chosen);
  const { segments, timeGaps, distanceHoles } = splitForRoads(ready.points, gapMsFor(s));
  const usable = segments.filter((x) => x.length >= 2);
  return {
    segments: usable,
    skipped: { stayUpdates: fixes.length - moving.length, routeRules: r.skipped, stopPoints, singlePointSegments: segments.length - usable.length, ...ready.skipped, timeGaps, distanceHoles },
    inputPoints: usable.reduce((n, x) => n + x.length, 0),
  };
}

/** Pure: request windows of one segment (<= 100 points, `overlap` points repeated so the joins line up). */
export function roadsBatches<T>(points: T[], max = ROADS_MAX_POINTS, overlap = ROADS_OVERLAP): { start: number; items: T[] }[] {
  if (points.length <= max) return [{ start: 0, items: points }];
  const out: { start: number; items: T[] }[] = [];
  for (let start = 0; start < points.length; start += max - overlap) {
    out.push({ start, items: points.slice(start, start + max) });
    if (start + max >= points.length) break;
  }
  return out;
}

/**
 * Pure: joins window answers on ONE reading both windows matched (the shared reading they place closest together), so the road geometry
 * on both sides of the join is kept. When even that reading lies on different roads it is added to `conflicts`. With no shared reading the
 * new window starts at its first new reading; the unmatched readings in between make that pair LOW.
 */
export function stitch(windows: { start: number; snapped: Snapped[] }[], overlap = ROADS_OVERLAP, conflicts?: Set<number>) {
  const out: RoadPointOut[] = [];
  windows.forEach((w, k) => {
    const next = w.snapped.map((p) => [p.lat, p.lng, p.originalIndex != null ? w.start + p.originalIndex : -1] as RoadPointOut);
    if (k === 0) { out.push(...next); return; }
    let join: { o: number; n: number; gap: number } | null = null;
    for (let src = w.start; src < w.start + overlap; src++) {
      const o = out.findIndex((p) => p[2] === src), n = next.findIndex((p) => p[2] === src);
      if (o < 0 || n < 0) continue;
      const gap = metres({ lat: out[o]![0], lng: out[o]![1] }, { lat: next[n]![0], lng: next[n]![1] });
      if (!join || gap < join.gap) join = { o, n, gap };
    }
    if (join) {
      if (join.gap > WINDOW_CONFLICT_M) conflicts?.add(out[join.o]![2]);
      out.splice(join.o + 1);
      out.push(...next.slice(join.n + 1));
    } else {
      const from = next.findIndex((p) => p[2] >= w.start + overlap);
      if (from >= 0) out.push(...next.slice(from));
    }
  });
  return out;
}

const RETRY_CODES = new Set(['TIMEOUT', 'NETWORK', 'SERVICE_UNAVAILABLE']);
const RETRY_WAIT_MS = 800;

/* ------------------------------------------------ Roads: request ------------------------------------------------ */

/**
 * Segment errors worth another attempt later (the daily limit or a passing service problem). A refused request (SERVICE_REJECTED,
 * QUOTA_EXCEEDED, INVALID_RESPONSE) and low-confidence pieces are final answers and are never re-sent automatically.
 */
export const RECOVERABLE_SEGMENT_ERRORS = new Set(['DAILY_BUDGET_REACHED', 'TIMEOUT', 'NETWORK', 'SERVICE_UNAVAILABLE']);
const recoverableSeg = (x: { status?: string; error?: string | null }) => x.status === 'FAILED' && !!x.error && RECOVERABLE_SEGMENT_ERRORS.has(x.error);
/** A PARTIAL record with at least one recoverable failed segment may be taken again (only those segments are re-sent). */
export const partialRecoverable = (d: { status?: string; segments?: { status?: string; error?: string | null }[] } | null | undefined) =>
  d?.status === 'PARTIAL' && (d.segments ?? []).some(recoverableSeg);
/** What the worker should wait for: the next UTC day (budget), a back-off (service), or nothing. */
export function retryKindOf(d: { status?: string; segments?: { status?: string; error?: string | null }[] } | null | undefined): 'BUDGET' | 'TRANSIENT' | null {
  if (!partialRecoverable(d)) return null;
  return (d!.segments ?? []).some((x) => recoverableSeg(x) && x.error === 'DAILY_BUDGET_REACHED') ? 'BUDGET' : 'TRANSIENT';
}
const segKey = (x: { fromEventId?: string; toEventId?: string; inputPoints?: number }) => `${x.fromEventId}|${x.toEventId}|${x.inputPoints}`;

/** `actor` null = the automatic match after End (no human: requestedBy stays null and no AuditLog row; the session's autoRoadMatch is the trail). */
export async function requestRoadMatch(actor: Actor | null, s: Sess) {
  const cfg = verifyConfig().roads;
  if (cfg.status === 'DISABLED' || cfg.status === 'CONFIGURATION_REQUIRED') return { status: cfg.status, setup: cfg.setup, match: null };
  const raw = await LocationFix.find({ sessions: s._id, source: { $ne: 'ON_DEMAND' } }).select('eventId lat lng accuracy speed bearing capturedAt captureReason deviceId verification source').sort({ capturedAt: 1 }).lean();
  const trust = trustedFixes(s, raw as never[]) as unknown as { fixes: (In & { captureReason?: string | null })[] };
  const readings = readingsById(trust.fixes);
  const sel = roadsSegments(s, trust.fixes);
  if (!sel.inputPoints) throw new AppError(422, 'NOT_ENOUGH_POINTS', 'This session has no moving stretch with at least two accepted GPS readings to match to roads.');
  const inputHash = roadsInputHash(sel);
  const now = new Date();
  const provider = env.GOOGLE_ROADS_MATCH === 'MOCK' ? 'MOCK' : 'GOOGLE_ROADS';
  const claim = await claimRecord(RoadMatch, { session: s._id, inputHash, processingVersion: ROADS_PROCESSING_VERSION }, {
    project: s.project, session: s._id, processingVersion: ROADS_PROCESSING_VERSION, inputHash, provider, inputPoints: sel.inputPoints, skipped: sel.skipped, requestedBy: actor ? new Types.ObjectId(actor.id) : null, expireAt: expiry(now),
  }, now, partialRecoverable);
  if (!claim.mine) return { status: claim.doc.status, cached: true, retry: retryKindOf(claim.doc), requests: 0, match: matchView(claim.doc, readings) };
  // Retaken PARTIAL record: segments already answered (matched, or failed for a reason that is not recoverable) are kept as they are and
  // are NOT sent again; only recoverable failed segments (and segments never reached) are requested. Same input hash and version.
  const kept = new Map<string, Record<string, unknown>>();
  for (const x of (claim.doc.segments ?? []) as Record<string, any>[]) if (!recoverableSeg(x)) kept.set(segKey(x), x);
  const priorRequests = kept.size ? Number(claim.doc.requests ?? 0) : 0;

  const call = roadsOverride ?? (provider === 'MOCK' ? mockRoads : googleRoads);
  const segments: Record<string, unknown>[] = [];
  let requests = 0;
  let budgetHit = false;
  let firstError: string | null = null;
  for (const seg of sel.segments) {
    const prev = kept.get(segKey({ fromEventId: seg[0]!.eventId, toEventId: seg[seg.length - 1]!.eventId, inputPoints: seg.length }));
    if (prev) { segments.push(prev); continue; }
    if (budgetHit) {
      // The daily limit was reached on an earlier segment: this one is recorded as waiting for the budget (no request), so a later
      // attempt knows exactly which segments are still missing.
      segments.push({ fromEventId: seg[0]!.eventId, toEventId: seg[seg.length - 1]!.eventId, inputPoints: seg.length, points: [], sourceEventIds: seg.map((p) => p.eventId), matchedInputs: 0, runs: [], offsetMedianM: null, offsetMaxM: null, distanceM: 0, lowConfidenceM: 0, status: 'FAILED', error: 'DAILY_BUDGET_REACHED' });
      if (!firstError) firstError = 'DAILY_BUDGET_REACHED';
      continue;
    }
    const windows: { start: number; snapped: Snapped[] }[] = [];
    let failed: string | null = null;
    for (const b of roadsBatches(seg)) {
      if (!(await takeApiBudget('ROADS'))) { budgetHit = true; failed = 'DAILY_BUDGET_REACHED'; break; }
      const send = () => { requests++; return call(b.items.map((p) => ({ lat: p.lat, lng: p.lng }))); };
      try { windows.push({ start: b.start, snapped: await send() }); }
      catch (e) {
        failed = e instanceof VerifyServiceError ? e.code : 'SERVICE_FAILED';
        // One repeat for a passing problem only, counted in the daily limit. Quota and refused requests are never repeated.
        if (!RETRY_CODES.has(failed) || !(await takeApiBudget('ROADS'))) break;
        await new Promise((r) => setTimeout(r, env.NODE_ENV === 'test' ? 0 : RETRY_WAIT_MS));
        try { windows.push({ start: b.start, snapped: await send() }); failed = null; }
        catch (e2) { failed = e2 instanceof VerifyServiceError ? e2.code : 'SERVICE_FAILED'; break; }
      }
    }
    const conflicts = new Set<number>();
    const points = stitch(windows, ROADS_OVERLAP, conflicts);
    const places: (string | null)[] = seg.map(() => null);
    for (const w of windows) for (const p of w.snapped) if (p.originalIndex != null) places[w.start + p.originalIndex] = p.placeId ?? null;
    const graded = assessLegs(seg, points, { places, conflicts });
    const matchedInputs = graded.matchedInputs;
    const metresOf = (low: boolean) => graded.runs.filter((r) => (r.confidence === 'LOW') === low).reduce((n, r) => n + r.distanceM, 0);
    if (failed && !firstError) firstError = failed;
    segments.push({
      fromEventId: seg[0]!.eventId, toEventId: seg[seg.length - 1]!.eventId, inputPoints: seg.length,
      points: failed ? [] : points, sourceEventIds: seg.map((p) => p.eventId), matchedInputs: failed ? 0 : matchedInputs,
      runs: failed ? [] : graded.runs, offsetMedianM: failed ? null : graded.offsetMedianM, offsetMaxM: failed ? null : graded.offsetMaxM,
      distanceM: failed ? 0 : metresOf(false), lowConfidenceM: failed ? 0 : metresOf(true), status: failed ? 'FAILED' : matchedInputs < seg.length ? 'PARTIAL' : 'MATCHED', error: failed,
    });
  }
  const ok = segments.filter((x) => x.status !== 'FAILED');
  const status = !ok.length ? (budgetHit ? 'BUDGET_EXCEEDED' : 'FAILED') : ok.length < sel.segments.length || segments.some((x) => x.status === 'PARTIAL') ? 'PARTIAL' : 'COMPLETED';
  const doc = await RoadMatch.findOneAndUpdate(
    { _id: claim.doc._id, status: 'PROCESSING' },
    { $set: { status, segments, requests: priorRequests + requests, matchedPoints: ok.reduce((n, x) => n + (x.matchedInputs as number), 0), lowConfidenceM: ok.length ? ok.reduce((n, x) => n + (x.lowConfidenceM as number), 0) : null, distanceM: ok.length ? ok.reduce((n, x) => n + (x.distanceM as number), 0) : null, gapCount: Math.max(0, sel.segments.length - 1), error: firstError, finishedAt: new Date() } },
    { returnDocument: 'after' },
  ).lean();
  if (actor) await recordAudit({ actor, action: 'ROAD_MATCH_REQUESTED', entity: 'ProjectWorkSession', entityId: String(s._id), project: s.project, reason: `${status} (${requests} request(s))` }).catch(() => undefined);
  return { status, cached: false, requests, retry: retryKindOf(doc as never), match: doc ? matchView(doc, readings) : null };
}

type Reading = { lat: number; lng: number; at: Date };
const readingsById = (fixes: In[]) => new Map<string, Reading>(fixes.map((f) => [f.eventId, { lat: f.lat, lng: f.lng, at: f.capturedAt }]));
const roadsInputHash = (sel: ReturnType<typeof roadsSegments>) => sha(JSON.stringify(sel.segments.map((x) => x.map((p) => p.eventId))));

/**
 * Pieces to draw. A LOW piece never carries snapped geometry as if it were the road: it answers the raw readings it stands for, so the
 * screen shows it as uncertain. Older records (v1) have no grades and answer an empty list.
 */
function runsView(x: Record<string, any>, readings: Map<string, Reading>) {
  return (x.runs ?? []).map((r: RoadRun) => {
    const ids: string[] = (x.sourceEventIds ?? []).slice(r.fromSource, r.toSource + 1);
    const raw = ids.map((id) => readings.get(id)).filter((p): p is Reading => !!p);
    return {
      confidence: r.confidence, reasons: r.reasons, distanceM: r.distanceM, readings: ids.length,
      from: raw[0]?.at ?? null, to: raw[raw.length - 1]?.at ?? null,
      path: r.confidence === 'LOW' ? raw.map((p) => [p.lat, p.lng]) : (x.points ?? []).slice(r.start, r.end + 1).map((p: number[]) => [p[0], p[1]]),
    };
  });
}

function matchView(d: Record<string, any>, readings: Map<string, Reading>, currentHash: string | null = null) {
  const segs: Record<string, any>[] = d.segments ?? [];
  // v1 stored snapped vertices in `matchedPoints`; readings matched is the sum over the segments for every version.
  const matched = segs.reduce((n, x) => n + (x.matchedInputs ?? 0), 0);
  return {
    graded: segs.some((x) => (x.runs ?? []).length > 0), unmatchedPoints: Math.max(0, d.inputPoints - matched),
    coverage: d.inputPoints ? Math.round((matched / d.inputPoints) * 1000) / 1000 : null,
    lowConfidenceM: d.lowConfidenceM ?? null, lowConfidenceSegments: segs.reduce((n, x) => n + (x.runs ?? []).filter((r: RoadRun) => r.confidence === 'LOW').length, 0),
    /** New readings arrived or the matching rules changed since this result. */
    outdated: d.processingVersion !== ROADS_PROCESSING_VERSION || (currentHash != null && d.inputHash !== currentHash),
    id: String(d._id), status: d.status, provider: d.provider, processingVersion: d.processingVersion, inputPoints: d.inputPoints, matchedPoints: matched,
    requests: d.requests, skipped: d.skipped, distanceM: d.distanceM, gapCount: d.gapCount, error: d.error, startedAt: d.startedAt, finishedAt: d.finishedAt, expiresAt: d.expireAt,
    segments: segs.map((x) => ({ fromPoint: readings.get(x.fromEventId) ?? null, toPoint: readings.get(x.toEventId) ?? null, runs: runsView(x, readings), offsetMedianM: x.offsetMedianM ?? null, offsetMaxM: x.offsetMaxM ?? null, fromEventId: x.fromEventId, toEventId: x.toEventId, inputPoints: x.inputPoints, matchedInputs: x.matchedInputs, status: x.status, error: x.error, distanceM: x.distanceM, path: (x.points ?? []).map((p: number[]) => [p[0], p[1]]), interpolated: (x.points ?? []).filter((p: number[]) => p[2] === -1).length })),
  };
}

/* ------------------------------------------------ Routes: estimate ------------------------------------------------ */

export const estimateBody = z.object({
  /** Shops in the order Operations chose (max 25). Omitted = the order the person opened them in this session. */
  siteIds: z.array(objectId).min(1).max(25).optional(),
}).strict();

export async function requestEstimate(actor: Actor, s: Sess, body: z.infer<typeof estimateBody>) {
  const cfg = verifyConfig().estimate;
  if (cfg.status === 'DISABLED' || cfg.status === 'CONFIGURATION_REQUIRED') return { status: cfg.status, setup: cfg.setup, estimate: null };
  let ids = body.siteIds ?? [];
  if (!ids.length) {
    const opened = await ShopInteraction.find({ session: s._id, kind: 'OPEN' }).sort({ at: 1 }).select('site').lean();
    ids = [...new Set(opened.map((o) => String(o.site)))];
  }
  if (new Set(ids).size !== ids.length) throw AppError.badRequest('A shop is listed twice');
  const sites = await Site.find({ _id: { $in: ids.map((i) => new Types.ObjectId(i)) }, project: s.project, deletedAt: null }).select('shopName siteCode lat lng').lean();
  const byId = new Map(sites.map((x) => [String(x._id), x]));
  const shops = ids.map((i) => byId.get(i)).filter((x): x is NonNullable<typeof x> => !!x);
  if (shops.length !== ids.length) throw new AppError(422, 'SHOP_NOT_IN_PROJECT', 'Every shop must belong to this project.');
  const located = shops.filter((x) => Number.isFinite(x.lat) && Number.isFinite(x.lng) && !(x.lat === 0 && x.lng === 0));
  if (!located.length) throw new AppError(422, 'NO_SHOP_LOCATIONS', 'None of these shops has a location, so a road route cannot be estimated.');
  const points: { kind: 'SESSION_START' | 'SESSION_END' | 'SHOP'; siteId: Types.ObjectId | null; label: string; lat: number; lng: number }[] = [];
  if (s.startGps) points.push({ kind: 'SESSION_START', siteId: null, label: 'Session start', lat: s.startGps.lat, lng: s.startGps.lng });
  for (const x of located) points.push({ kind: 'SHOP', siteId: x._id as Types.ObjectId, label: `${x.siteCode ?? ''} ${x.shopName ?? ''}`.trim(), lat: x.lat!, lng: x.lng! });
  if (s.endGps) points.push({ kind: 'SESSION_END', siteId: null, label: 'Session end', lat: s.endGps.lat, lng: s.endGps.lng });
  if (points.length < 2) throw new AppError(422, 'NOT_ENOUGH_POINTS', 'At least two points are needed for a route.');
  if (points.length > 27) throw new AppError(422, 'TOO_MANY_POINTS', 'At most 25 shops between start and end.');
  const inputHash = sha(JSON.stringify(points.map((p) => [p.kind, p.siteId ? String(p.siteId) : null, p.lat, p.lng])));
  const now = new Date();
  const provider = env.GOOGLE_ROUTES_ESTIMATE === 'MOCK' ? 'MOCK' : 'GOOGLE_ROUTES';
  const claim = await claimRecord(EstimatedRoute, { session: s._id, inputHash }, { project: s.project, session: s._id, inputHash, provider, travelMode: 'DRIVE', points, requestedBy: new Types.ObjectId(actor.id), expireAt: expiry(now) }, now);
  // A cached answer carries the path (lat/lng, 30-day cache allowed) but not Google's distance / duration (no caching permission).
  if (!claim.mine) return { status: claim.doc.status, cached: true, estimate: estimateView(claim.doc, null) };
  let status: string = 'FAILED';
  let error: string | null = null;
  let live: { distanceM: number | null; durationS: number | null } | null = null;
  let path: [number, number][] = [];
  if (!(await takeApiBudget('ESTIMATE'))) { status = 'BUDGET_EXCEEDED'; error = 'DAILY_BUDGET_REACHED'; }
  else {
    try {
      const r = await (routesOverride ?? (provider === 'MOCK' ? mockRoutes : googleRoutes))(points);
      if (!r) { status = 'NO_ROUTE'; error = 'NO_ROUTE_FOUND'; }
      else { status = 'COMPLETED'; path = r.path; live = { distanceM: r.distanceM, durationS: r.durationS }; }
    } catch (e) { error = e instanceof VerifyServiceError ? e.code : 'SERVICE_FAILED'; }
  }
  const doc = await EstimatedRoute.findOneAndUpdate({ _id: claim.doc._id, status: 'PROCESSING' }, { $set: { status, path, pathLengthM: path.length ? Math.round(lengthOf(path)) : null, error, finishedAt: new Date() } }, { returnDocument: 'after' }).lean();
  await recordAudit({ actor, action: 'ROUTE_ESTIMATE_REQUESTED', entity: 'ProjectWorkSession', entityId: String(s._id), project: s.project, reason: status }).catch(() => undefined);
  return { status, cached: false, estimate: doc ? estimateView(doc, live) : null };
}

function estimateView(d: Record<string, any>, live: { distanceM: number | null; durationS: number | null } | null) {
  return {
    id: String(d._id), status: d.status, provider: d.provider, travelMode: d.travelMode, error: d.error, startedAt: d.startedAt, finishedAt: d.finishedAt, expiresAt: d.expireAt,
    points: (d.points ?? []).map((p: Record<string, any>) => ({ kind: p.kind, siteId: p.siteId ? String(p.siteId) : null, label: p.label, lat: p.lat, lng: p.lng })),
    path: d.path ?? [], pathLengthM: d.pathLengthM ?? null,
    google: live ? { distanceM: live.distanceM, durationS: live.durationS, note: 'From this answer only; Google distance and duration are not stored.' } : null,
  };
}

/**
 * Idempotent claim of one request record: a new record is created PROCESSING (this caller runs the request); an existing COMPLETED /
 * PARTIAL / NO_ROUTE record (not expired) or a recent PROCESSING one is returned as is (duplicate click: no second Google call). A failed,
 * budget-stopped or stale PROCESSING record is taken over by one caller (compare-and-set on its status).
 */
async function claimRecord(M: typeof RoadMatch | typeof EstimatedRoute, key: Record<string, unknown>, insert: Record<string, unknown>, now: Date, alsoRetake?: (cur: Record<string, any>) => boolean): Promise<{ mine: boolean; doc: Record<string, any> }> {
  const Model = M as unknown as typeof RoadMatch;
  try {
    const doc = await Model.create({ ...insert, status: 'PROCESSING', startedAt: now });
    return { mine: true, doc: doc.toObject() };
  } catch (e) {
    if ((e as { code?: number }).code !== 11000) throw e;
  }
  const cur = (await Model.findOne(key).lean()) as Record<string, any> | null;
  if (!cur) throw new AppError(409, 'REQUEST_IN_PROGRESS', 'Another request for this route is running. Try again in a moment.');
  const retake = ['FAILED', 'BUDGET_EXCEEDED', 'CONFIGURATION_REQUIRED', 'DISABLED'].includes(cur.status) || (cur.status === 'PROCESSING' && +now - +new Date(cur.startedAt) > PROCESSING_STALE_MS) || !!alsoRetake?.(cur);
  if (!retake) return { mine: false, doc: cur };
  const won = await Model.findOneAndUpdate({ _id: cur._id, status: cur.status, startedAt: cur.startedAt }, { $set: { ...insert, status: 'PROCESSING', startedAt: now, finishedAt: null, error: null } }, { returnDocument: 'after' }).lean();
  return won ? { mine: true, doc: won as Record<string, any> } : { mine: false, doc: (await Model.findOne(key).lean()) as Record<string, any> };
}

/* ------------------------------------------------ verification view ------------------------------------------------ */

const MAX_RAW_POINTS = 2000;
/** Everything the Route Verification screen draws, each layer separate. */
export async function verificationView(s: Sess) {
  const evidence = await sessionEvidence(s);
  const raw = await LocationFix.find({ sessions: s._id, source: { $ne: 'ON_DEMAND' } }).select('eventId lat lng accuracy capturedAt captureReason source deviceId verification').sort({ capturedAt: 1 }).lean();
  const trust = trustedFixes(s, raw as never[]) as unknown as { fixes: (In & { captureReason?: string | null; source?: string | null })[] };
  const r = routeOf(trust.fixes.filter((f) => f.captureReason !== 'STAY_UPDATE'));
  const step = Math.max(1, Math.ceil(r.points.length / MAX_RAW_POINTS));
  // The newest usable result; a later failed attempt never hides it (its state is answered in `lastAttempt`).
  const newest = await RoadMatch.findOne({ session: s._id }).sort({ startedAt: -1 }).lean();
  const usable = newest && ['COMPLETED', 'PARTIAL'].includes(newest.status) ? newest : await RoadMatch.findOne({ session: s._id, status: { $in: ['COMPLETED', 'PARTIAL'] } }).sort({ startedAt: -1 }).lean();
  const match = usable ?? newest;
  const checkpoints = (await checkpointsOf([s._id])).get(String(s._id)) ?? [];
  const est = await EstimatedRoute.findOne({ session: s._id }).sort({ startedAt: -1 }).lean();
  const stops = await StationarySummary.find({ sessions: s._id }).select('from to observations usableObservations anchor accuracyP50M maxSpreadM endReason').sort({ from: 1 }).lean();
  return {
    sessionId: String(s._id), startedAt: s.startedAt, endedAt: s.endedAt ?? null,
    config: verifyConfig(),
    usage: { roads: await apiUsage('ROADS'), estimate: await apiUsage('ESTIMATE') },
    start: s.startGps ? { lat: s.startGps.lat, lng: s.startGps.lng } : null,
    end: s.endGps ? { lat: s.endGps.lat, lng: s.endGps.lng } : null,
    raw: { points: r.points.filter((_, i) => i % step === 0 || i === r.points.length - 1).map((p) => ({ at: p.capturedAt, lat: p.lat, lng: p.lng, accuracy: p.accuracy, eventId: p.eventId })), total: r.points.length, thinned: step > 1, skippedBy: r.skippedBy },
    gaps: evidence.gaps.map((g) => ({ ...g, fromPoint: pointAt(r.points, g.prevEventId), toPoint: pointAt(r.points, g.nextEventId) })),
    stationary: stops.map((x) => ({ from: x.from, to: x.to, durationMs: +x.to - +x.from, observations: x.observations, usableObservations: x.usableObservations, anchor: x.anchor, accuracyP50M: x.accuracyP50M, maxSpreadM: x.maxSpreadM, endReason: x.endReason })),
    distances: evidence.distances, counts: evidence.counts, sync: evidence.sync, distanceVersion: evidence.distanceVersion,
    stationaryCheckpoints: checkpoints, stationaryRadiusM: radiusFor(s),
    roadMatch: match ? matchView(match, readingsById(trust.fixes), roadsInputHash(roadsSegments(s, trust.fixes))) : null,
    autoMatch: (s as unknown as { autoRoadMatch?: Record<string, unknown> | null }).autoRoadMatch ? (({ state, trigger, queuedAt, lastRunAt, attempts, lastStatus, lastError, requests }) => ({ state, trigger, queuedAt, lastRunAt, attempts, lastStatus, lastError, requests, expired: (state === 'COMPLETED' || state === 'PARTIAL') && !match }))((s as unknown as { autoRoadMatch: Record<string, unknown> }).autoRoadMatch) : null,
    lastAttempt: newest ? { status: newest.status, error: newest.error ?? null, at: newest.startedAt } : null,
    estimate: est ? estimateView(est, null) : null,
    notes: {
      raw: 'Raw GPS: accepted readings as recorded (never changed). Straight lines between readings.',
      roads: 'Actual GPS Road-Matched Route — Google Roads API: the recorded readings snapped to roads; never snapped across a gap. Low-confidence pieces are shown as uncertain; no piece is proof of the exact road travelled.',
      estimate: 'Estimated Road Route — Google Routes API: a suggested DRIVE route through the chosen points; not where the person travelled.',
      gaps: evidence.note,
      cache: `Google results are kept for at most ${CACHE_DAYS} days (lat/lng only), then removed automatically.`,
    },
  };
}
function pointAt(points: { eventId: string; lat: number; lng: number; capturedAt: Date }[], eventId: string | null) {
  if (!eventId) return null;
  const p = points.find((x) => x.eventId === eventId);
  return p ? { lat: p.lat, lng: p.lng, at: p.capturedAt } : null;
}
