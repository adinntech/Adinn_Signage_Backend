import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { env } from '../../config/env';
import { decodePolyline } from '../allocation/allocation.maps';
import { metres } from './tracking.service';
import { RoadRouteBudget } from './road-route.model';

/**
 * Estimated road route between RECORDED tracking points (presentation only).
 *
 * The accepted LocationFix points stay the evidence. Between two consecutive accepted points of one session a road service may
 * suggest a plausible road path; that path is reconstructed geometry, never stored as a fix, never used for visits or money.
 * Pairs across a GPS gap are never joined. A pair the service cannot match (or matches implausibly) stays UNRESOLVED and the web
 * shows it as a straight line, labelled as such. With TRACKING_ROAD_ROUTE=OFF (default) no request is sent at all.
 *
 * Mode rule: a road is estimated ONLY for a pair that lies inside a CONFIRMED bike journey (odometer start/end evidence), always as
 * TWO_WHEELER. Every other pair (public transport, walking, unknown, outside a journey) stays "sampled GPS": no request, no invented road.
 * Storage rule (Google Maps Platform terms allow only latitude/longitude to be cached): route geometry is never stored or cached by the
 * server. The only memory kept is a per-day request counter; the same request in flight is shared, nothing is kept after it finishes.
 */

export const ROAD_GAP_MS = 30 * 60_000; // same interruption rule as the web map / playback
/** Asia/Kolkata calendar day "YYYY-MM-DD" (UTC+05:30, no DST). A pair belongs to the day of its END point (the same rule as the web map). */
export const dayKeyIST = (d: Date) => new Date(+d + 330 * 60_000).toISOString().slice(0, 10);
const POINTS_PER_REQUEST = 25; // origin + 23 intermediates + destination (Routes API allows 25 intermediates)
const TIMEOUT_MS = 15_000;

export type RoadPoint = { lat: number; lng: number; capturedAt: Date; accuracy?: number };
/**
 * Why a pair is routed: JOURNEY = confirmed odometer journey (TWO_WHEELER), DECLARED_MODE = bike mode chosen at Start (TWO_WHEELER),
 * ASSUMED = travel mode unknown (TWO_WHEELER, labelled "Two-wheeler Assumed"), PUBLIC_TRANSPORT_ESTIMATE = explicit public transport /
 * the older Without Bike (DRIVE roads; a road estimate only, never proof of a car or bus). Visualisation only: never a travel record.
 */
export type RoadBasis = 'JOURNEY' | 'DECLARED_MODE' | 'ASSUMED' | 'PUBLIC_TRANSPORT_ESTIMATE';
export type RoadMode = 'TWO_WHEELER' | 'DRIVE';
export type PairPlan = { mode: RoadMode; basis: RoadBasis };
/** Returns how the recorded pair (a -> b) is routed, or null (outside the session window: stays sampled GPS). Undefined rule = every pair (tests only). */
export type TravelPairRule = (a: RoadPoint, b: RoadPoint) => PairPlan | null;
export type BikeInterval = { from: Date; to: Date | null };
const BIKE_GRACE_MS = 5 * 60_000; // the Start fix and the odometer photo are taken a few seconds apart; same 5 min rule as the evidence checks
/**
 * Precedence per pair: a confirmed bike journey always wins (TWO_WHEELER / JOURNEY); every other pair of the session window uses the
 * whole-session plan (declared bike, assumed two-wheeler, public transport estimate, or Both = DRIVE outside journeys). An open journey /
 * session runs until `now`.
 */
export function travelPairRule(journeys: BikeInterval[], now = new Date(), whole?: PairPlan & { from: Date; to: Date | null }): TravelPairRule {
  const span = (i: BikeInterval) => [+i.from - BIKE_GRACE_MS, (i.to ? +i.to : +now) + BIKE_GRACE_MS] as const;
  const spans = journeys.map(span);
  const all = whole ? span(whole) : null;
  return (a, b) => {
    if (spans.some(([f, t]) => +a.capturedAt >= f && +b.capturedAt <= t)) return { mode: 'TWO_WHEELER', basis: 'JOURNEY' };
    if (whole && all && +a.capturedAt >= all[0] && +b.capturedAt <= all[1]) return { mode: whole.mode, basis: whole.basis };
    return null;
  };
}
export const bikePairRule = travelPairRule;
/**
 * Snap validation (accuracy-aware). The provider road must start / end near the recorded point it belongs to:
 * tolerance = 2 x the recorded GPS accuracy, between SNAP_MIN_TOL_M and SNAP_NORMAL_MAX_M. Within half of it = HIGH, within it = ACCEPTABLE,
 * above it but within SNAP_HARD_MAX_M = LOW (kept and labelled, never treated as a normal match), above SNAP_HARD_MAX_M = REJECTED
 * (sampled GPS). Even HIGH is an estimate, never an exact road.
 */
export const SNAP_MIN_TOL_M = 40;
export const SNAP_NORMAL_MAX_M = 150;
export const SNAP_HARD_MAX_M = 200;
export type RoadConfidence = 'HIGH' | 'ACCEPTABLE' | 'LOW' | 'REJECTED';
export type RoadCheck = { ok: boolean; confidence: RoadConfidence; snapStartM: number | null; snapEndM: number | null; snapToleranceM: number | null; reason: string | null };
export const snapTolerance = (accuracy: number | undefined) => Math.round(Math.min(SNAP_NORMAL_MAX_M, Math.max(SNAP_MIN_TOL_M, 2 * (Number.isFinite(accuracy) ? Math.max(0, accuracy!) : 0))));
export type PairKind = 'ROAD' | 'UNRESOLVED' | 'STATIONARY';
export const ROAD_MODE: RoadMode = 'TWO_WHEELER';
export type RoadSegment = {
  fromAt: Date; toAt: Date;
  from: { lat: number; lng: number }; to: { lat: number; lng: number };
  kind: PairKind; straightM: number; roadM: number | null; path: [number, number][] | null;
  reason: string | null;
  /** Why this pair was (or would be) routed as a two-wheeler; null for stationary pairs and pairs outside any bike basis. */
  basis: RoadBasis | null;
  mode: RoadMode | null;
  /** Snap check of a provider answer (absent when no road was requested for the pair). */
  snapStartM?: number | null; snapEndM?: number | null; snapToleranceM?: number | null; confidence?: RoadConfidence | null;
  /** Moving pairs only: true = its window was sent to the road service; false = never sent (cap, daily budget, stopped after a failure, no travel basis). */
  attempted?: boolean;
  /** Display state (Phase 2): see `segmentState`. */
  state?: SegmentState;
  /** Progressive road route class (see `classifyRoad`); null for stationary pairs. Never "verified" / "actual road". */
  routeClass?: RouteClass | null;
  /** DENSE (<= TRACKING_ROAD_SPARSE_GAP_SECONDS and <= TRACKING_ROAD_SPARSE_STRAIGHT_M) or SPARSE; null for stationary pairs. */
  support?: 'DENSE' | 'SPARSE' | null;
  /** true = classified from a stored outcome of the same endpoints (not sent to the road service again). */
  cached?: boolean;
};

/* ------------------------------------------------ progressive confirmation + route confidence ------------------------------------------------ */

/**
 * ROAD_ALIGNED = "Road-aligned (dense GPS)", SUGGESTED = "Suggested road (sparse GPS, LOW confidence)", UNCERTAIN = no acceptable road
 * (grey dashed), NOT_LOADED = eligible but not routed in this load (per-load cap / daily budget). Google Routes plans a route; it is never
 * proof of the road actually travelled, so no class is ever called verified or actual.
 */
export type RouteClass = 'ROAD_ALIGNED' | 'SUGGESTED' | 'UNCERTAIN' | 'NOT_LOADED';
/** Both endpoints must be at least this accurate (m) for any road class. */
export const SUPPORT_MAX_ACCURACY_M = 50;
/** A reading supports a road claim only with a KNOWN accuracy of at most 50 m (missing / null / non-finite = poor). */
export const supportsRoad = (accuracy: unknown) => typeof accuracy === 'number' && Number.isFinite(accuracy) && accuracy >= 0 && accuracy <= SUPPORT_MAX_ACCURACY_M;
/** UNCERTAIN reasons that do not change while the two recorded endpoints stay the same: not sent to the road service again. */
export const PERMANENT_UNCERTAIN = new Set(['NO_ROAD_FOUND', 'INVALID_GEOMETRY', 'SNAP_TOO_FAR', 'IMPLAUSIBLE', 'SNAP_LOW', 'DETOUR_TOO_LONG']);

export const pairSupport = (dtMs: number, straightM: number): 'DENSE' | 'SPARSE' =>
  dtMs <= env.TRACKING_ROAD_SPARSE_GAP_SECONDS * 1000 && straightM <= env.TRACKING_ROAD_SPARSE_STRAIGHT_M ? 'DENSE' : 'SPARSE';

/**
 * Route confidence of ONE provider answer that already passed the existing checks (`validGeometry` + `plausible`). Stricter on purpose:
 *  - both endpoint accuracies <= 50 m, snap HIGH or ACCEPTABLE (LOW / REJECTED = UNCERTAIN);
 *  - DENSE pair: road <= max(1.5 x straight, straight + 300 m) -> ROAD_ALIGNED;
 *  - SPARSE pair (<= 30 min): road <= max(1.3 x straight, straight + 500 m) -> SUGGESTED (LOW confidence);
 *  - anything else UNCERTAIN. A 10-minute interval is always SPARSE (the sparse limits are capped at 300 s / 1000 m).
 */
export function classifyRoad(x: { dtMs: number; straightM: number; accA?: number | null; accB?: number | null; roadM: number; confidence: RoadConfidence | null | undefined }): { routeClass: RouteClass; reason: string | null; support: 'DENSE' | 'SPARSE' } {
  const support = pairSupport(x.dtMs, x.straightM);
  const bad = (reason: string) => ({ routeClass: 'UNCERTAIN' as const, reason, support });
  if (x.dtMs > ROAD_GAP_MS) return bad('GAP');
  if (!supportsRoad(x.accA) || !supportsRoad(x.accB)) return bad('POOR_ACCURACY');
  if (x.confidence !== 'HIGH' && x.confidence !== 'ACCEPTABLE') return bad('SNAP_LOW');
  const s = x.straightM;
  const limit = support === 'DENSE' ? Math.max(1.5 * s, s + 300) : Math.max(1.3 * s, s + 500);
  if (!(x.roadM <= limit)) return bad('DETOUR_TOO_LONG');
  return { routeClass: support === 'DENSE' ? 'ROAD_ALIGNED' : 'SUGGESTED', reason: null, support };
}

/**
 * Confirmation buffer (counted in accepted points, never in time): with N = TRACKING_ROAD_CONFIRM_BUFFER the newest N points of an ACTIVE
 * session stay provisional. Pairs ending at or before point n-N are eligible for a road request (P4 newest, N=2: P1-P2 eligible, P2-P4
 * provisional; P6 newest: P1-P4 eligible, P4-P6 provisional). Time passing without a new point changes nothing. An ended session: every
 * pair is eligible (a GPS gap > 30 min still stays a gap).
 */
export function confirmationOf(points: { capturedAt: Date }[], buffer: number, ended: boolean) {
  const n = points.length;
  if (!n) return { buffer, ended, confirmedTo: null as Date | null, provisionalFrom: null as Date | null, eligibleTo: null as number | null };
  if (ended) return { buffer, ended, confirmedTo: points[n - 1]!.capturedAt, provisionalFrom: null as Date | null, eligibleTo: +points[n - 1]!.capturedAt };
  const k = n - 1 - buffer; // last index that may END an eligible pair
  if (k < 1) return { buffer, ended, confirmedTo: null as Date | null, provisionalFrom: points[0]!.capturedAt, eligibleTo: null as number | null };
  return { buffer, ended, confirmedTo: points[k]!.capturedAt, provisionalFrom: points[k]!.capturedAt, eligibleTo: +points[k]!.capturedAt };
}
/** Pair identity: session + recorded times; the endpoints themselves as a one-way hash (6 decimals, about 0.1 m). */
export const pairId = (sessionId: string, a: { capturedAt: Date }, b: { capturedAt: Date }) => `${sessionId}:${+a.capturedAt}:${+b.capturedAt}`;
export const endpointHash = (a: { lat: number; lng: number }, b: { lat: number; lng: number }) =>
  crypto.createHash('sha1').update(`${a.lat.toFixed(6)},${a.lng.toFixed(6)};${b.lat.toFixed(6)},${b.lng.toFixed(6)}`).digest('hex');
/**
 * CONFIRMED = an accepted road answer (drawn solid). PENDING = routable but not routed yet (over the per-build cap, daily budget, stopped
 * before its window was sent): drawn amber dashed as provisional. FAILED = its window was sent and the service failed: not drawn as a road
 * (a visible gap). UNAVAILABLE = the service answered but no acceptable road exists (no road, snap too far, implausible, invalid) or no
 * travel basis: a gap. STATIONARY = GPS jitter at one place (no line). GPS gaps over 30 min are not segments at all.
 */
export type SegmentState = 'CONFIRMED' | 'PENDING' | 'FAILED' | 'UNAVAILABLE' | 'STATIONARY';
export function segmentState(s: Pick<RoadSegment, 'kind' | 'reason' | 'attempted'>): SegmentState {
  if (s.kind === 'ROAD') return 'CONFIRMED';
  if (s.kind === 'STATIONARY') return 'STATIONARY';
  if (s.reason === 'NOT_REQUESTED' || s.reason === 'DAILY_BUDGET') return 'PENDING';
  if (s.reason === 'SERVICE_FAILED') return s.attempted ? 'FAILED' : 'PENDING';
  return 'UNAVAILABLE';
}
/** One leg per consecutive pair of the window, in order. null leg = the service returned nothing for that pair. */
export type RoadProvider = (window: RoadPoint[], mode: string) => Promise<({ distanceM: number; path: [number, number][] } | null)[]>;

/* ------------------------------------------------ provider (Google Routes, server-side key only) ------------------------------------------------ */

/**
 * A classified road-service failure. `retryable` = a transient problem (timeout, network, 5xx) that one bounded retry may fix; quota (429 /
 * RESOURCE_EXHAUSTED) and other rejected requests are never retried. The message never carries the key or the request body.
 */
export type RoadIssueCode = 'QUOTA_EXCEEDED' | 'TIMEOUT' | 'NETWORK' | 'SERVICE_UNAVAILABLE' | 'SERVICE_REJECTED' | 'SERVICE_FAILED' | 'DAILY_BUDGET_REACHED';
export class RoadServiceError extends Error {
  constructor(message: string, readonly code: RoadIssueCode, readonly retryable: boolean) { super(message); }
}
const classify = (e: unknown): RoadServiceError => (e instanceof RoadServiceError ? e : new RoadServiceError(e instanceof Error ? e.message : 'Road service failed', 'SERVICE_FAILED', false));

async function googleLegs(window: RoadPoint[], mode: string) {
  const ll = (p: RoadPoint) => ({ location: { latLng: { latitude: p.lat, longitude: p.lng } } });
  const res = await fetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': env.GOOGLE_MAPS_API_KEY, 'X-Goog-FieldMask': 'routes.legs.distanceMeters,routes.legs.polyline.encodedPolyline' },
    // Points stay in recorded order (no waypoint optimisation); each intermediate is a stop so every pair gets its own leg.
    body: JSON.stringify({ origin: ll(window[0]!), destination: ll(window[window.length - 1]!), intermediates: window.slice(1, -1).map(ll), travelMode: mode, polylineQuality: 'HIGH_QUALITY' }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  }).catch((e: unknown) => {
    const name = (e as { name?: string } | null)?.name;
    if (name === 'TimeoutError' || name === 'AbortError') throw new RoadServiceError('Road service timed out', 'TIMEOUT', true);
    throw new RoadServiceError('Road service unreachable', 'NETWORK', true);
  });
  if (!res.ok) {
    const err = (await res.json().catch(() => null)) as { error?: { status?: string } } | null;
    const msg = `Road service answered ${res.status}${err?.error?.status ? ` ${err.error.status}` : ''}`;
    if (res.status === 429 || err?.error?.status === 'RESOURCE_EXHAUSTED') throw new RoadServiceError(msg, 'QUOTA_EXCEEDED', false);
    if (res.status >= 500) throw new RoadServiceError(msg, 'SERVICE_UNAVAILABLE', true);
    throw new RoadServiceError(msg, 'SERVICE_REJECTED', false);
  }
  const body = (await res.json()) as { routes?: { legs?: { distanceMeters?: number; polyline?: { encodedPolyline?: string } }[] }[] };
  const legs = body.routes?.[0]?.legs ?? [];
  return Array.from({ length: window.length - 1 }, (_, i) => {
    const l = legs[i];
    return l && l.distanceMeters != null && l.polyline?.encodedPolyline ? { distanceM: l.distanceMeters, path: decodePolyline(l.polyline.encodedPolyline) } : null;
  });
}

/**
 * TRACKING_ROAD_ROUTE=MOCK (local testing only; env.ts refuses it in production): deterministic fake geometry, a straight line between the
 * two recorded points cut into four parts. It never sends a network request and never uses the key. Answers are labelled MOCK.
 */
export async function mockLegs(window: RoadPoint[]) {
  return window.slice(1).map((b, i) => {
    const a = window[i]!;
    const path = Array.from({ length: 5 }, (_, k) => [a.lat + ((b.lat - a.lat) * k) / 4, a.lng + ((b.lng - a.lng) * k) / 4] as [number, number]);
    return { distanceM: metres(a, b), path };
  });
}
export const roadProviderName = () => (env.TRACKING_ROAD_ROUTE === 'MOCK' ? 'MOCK' : 'GOOGLE_ROUTES');

let providerOverride: RoadProvider | null = null;
/** Test hook only: replaces the road service (never used by the running server). */
export function setRoadProviderForTests(p: RoadProvider | null) { providerOverride = p; }

/** Valid coordinates and an accuracy-aware snap check of the road ends against the recorded pair (see SNAP_* above). */
export function validGeometry(path: [number, number][], a: RoadPoint, b: RoadPoint): RoadCheck {
  if (!path.length || !path.every(([la, ln]) => Number.isFinite(la) && Number.isFinite(ln) && Math.abs(la) <= 90 && Math.abs(ln) <= 180)) {
    return { ok: false, confidence: 'REJECTED', snapStartM: null, snapEndM: null, snapToleranceM: null, reason: 'INVALID_GEOMETRY' };
  }
  const first = path[0]!, last = path[path.length - 1]!;
  const snapStartM = Math.round(metres({ lat: first[0], lng: first[1] }, a));
  const snapEndM = Math.round(metres({ lat: last[0], lng: last[1] }, b));
  const tolA = snapTolerance(a.accuracy), tolB = snapTolerance(b.accuracy);
  const snapToleranceM = Math.max(tolA, tolB);
  const base = { snapStartM, snapEndM, snapToleranceM };
  if (snapStartM > SNAP_HARD_MAX_M || snapEndM > SNAP_HARD_MAX_M) return { ok: false, confidence: 'REJECTED', ...base, reason: 'SNAP_TOO_FAR' };
  const ratio = Math.max(snapStartM / tolA, snapEndM / tolB);
  if (ratio <= 0.5) return { ok: true, confidence: 'HIGH', ...base, reason: null };
  if (ratio <= 1) return { ok: true, confidence: 'ACCEPTABLE', ...base, reason: null };
  return { ok: true, confidence: 'LOW', ...base, reason: 'SNAP_ABOVE_TOLERANCE' };
}

/* ------------------------------------------------ pure planning ------------------------------------------------ */

/** A road leg is accepted only when it is plausible for the recorded pair: not far longer than the straight line, not faster than the speed rule. */
export function plausible(straightM: number, roadM: number, seconds: number) {
  if (!(roadM >= 0)) return false;
  if (roadM > Math.max(straightM * 3, straightM + 1500)) return false;
  const hours = Math.max(seconds, 1) / 3600;
  return roadM / 1000 / hours <= env.ROUTE_MAX_SPEED_KMH * 1.5;
}

/**
 * Splits accepted points into pairs and request windows. A gap (> 30 min) ends a run; a stationary pair (both points within the
 * stationary radius) needs no road and also ends a window, so no request is spent on GPS jitter.
 * `day` (IST, END-point rule) keeps only that day's pairs BEFORE windows are built. `points` must stay the whole session: every pair is
 * classified from its own two recorded points, so a day scope never changes a gap / stationary decision, and a pair crossing midnight
 * keeps its previous-day start point without bringing any other previous-day pair.
 */
/**
 * Progressive road route options (all optional; without them the planning is exactly the earlier one):
 *  - `eligibleTo` (ms): only pairs whose END is at or before it (the confirmation buffer); null = no pair is eligible yet.
 *  - `fromAt` / `toAt` (ms): only pairs with fromAt < END <= toAt (the range the screen asked to load).
 *  - `preset`: a reason when a pair is already known to be UNCERTAIN without asking (poor accuracy, or a permanent outcome for the same
 *    endpoints): such a pair is never sent to the road service.
 *  - `strict`: an answer that fails the route-confidence rules is returned without geometry (UNRESOLVED), never as a road.
 */
export type PlanOpts = { eligibleTo?: number | null; fromAt?: number | null; toAt?: number | null; preset?: (a: RoadPoint, b: RoadPoint) => string | null; strict?: boolean; maxRequests?: number };
/** Hard cap of provider requests (windows) for one explicit "Load Road Route" press, below the per-build env cap. */
export const LOAD_MAX_REQUESTS = 10;
export function planRoad(points: RoadPoint[], rule?: TravelPairRule, defaultMode: RoadMode = 'TWO_WHEELER', day?: string | null, opts: PlanOpts = {}) {
  const pairs: { i: number; kind: 'GAP' | 'STATIONARY' | 'NOT_BIKE' | 'PRESET' | 'ROUTABLE'; straightM: number; basis: RoadBasis | null; mode: RoadMode | null; preset?: string }[] = [];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!, b = points[i]!;
    if (day && dayKeyIST(b.capturedAt) !== day) continue; // out of scope: neither a window nor a result for this selection
    if (opts.eligibleTo !== undefined && (opts.eligibleTo === null || +b.capturedAt > opts.eligibleTo)) continue; // provisional: never requested
    if (opts.fromAt != null && +b.capturedAt <= opts.fromAt) continue;
    if (opts.toAt != null && +b.capturedAt > opts.toAt) continue;
    const straightM = metres(a, b);
    const plan = rule ? rule(a, b) : { mode: defaultMode, basis: 'JOURNEY' as RoadBasis };
    let kind: (typeof pairs)[number]['kind'] = +b.capturedAt - +a.capturedAt > ROAD_GAP_MS ? 'GAP' : straightM < env.STATIONARY_RADIUS_M ? 'STATIONARY' : !plan ? 'NOT_BIKE' : 'ROUTABLE';
    const preset = kind === 'ROUTABLE' && opts.preset ? opts.preset(a, b) : null;
    if (preset) kind = 'PRESET';
    pairs.push({ i, kind, straightM, basis: plan?.basis ?? null, mode: plan?.mode ?? null, ...(preset ? { preset } : {}) });
  }
  // Windows: maximal runs of ROUTABLE pairs with the SAME travel mode, cut to at most POINTS_PER_REQUEST points (consecutive windows
  // share their end point, every pair belongs to exactly one window).
  const windows: number[][] = [];
  const windowModes: RoadMode[] = [];
  let cur: number[] = [];
  let curMode: RoadMode = defaultMode;
  const flush = () => { if (cur.length >= 2) { windows.push(cur); windowModes.push(curMode); } cur = []; };
  for (const p of pairs) {
    if (p.kind !== 'ROUTABLE') { flush(); continue; }
    if (cur.length && (p.mode !== curMode || cur[cur.length - 1] !== p.i - 1)) flush(); // never join non-adjacent pairs
    if (!cur.length) { cur = [p.i - 1]; curMode = p.mode ?? defaultMode; }
    cur.push(p.i);
    if (cur.length === POINTS_PER_REQUEST) { const last = cur[cur.length - 1]!; windows.push(cur); windowModes.push(curMode); cur = [last]; }
  }
  flush();
  return { pairs, windows, windowModes };
}

/* ------------------------------------------------ build (bounded, nothing stored) ------------------------------------------------ */

type Result = { segments: RoadSegment[]; gaps: { fromAt: Date; toAt: Date }[]; requests: number; notRequested: number; issue: string | null; issueCode: RoadIssueCode | null; retries: number; windows: number };
export type RoadBuild = Result;
const inflight = new Map<string, Promise<Result>>();

/**
 * Daily budget of road-service requests (UTC day). With the database connected (the running server) the counter is ONE shared MongoDB
 * document per day: an atomic `$inc` guarded by `requests < budget`, so concurrent requests, several API instances and restarts can never
 * exceed it; a new UTC day is a new document (midnight rollover). Without a database (pure unit tests of the provider) an in-memory counter
 * with the same rule is used; the check and the count then happen before any await. Counter only: no geometry, no coordinates.
 */
const usage = { day: '', requests: 0 }; // in-memory counter / last known shared count
const utcDay = (d: Date) => d.toISOString().slice(0, 10);
const today = () => utcDay(new Date());
let budgetEpoch = 0; // tests only: a fresh shared counter per reset (production never changes it)
const budgetKey = (d: Date) => (budgetEpoch ? `${utcDay(d)}#t${budgetEpoch}` : utcDay(d));
const dbReady = () => mongoose.connection.readyState === 1;
function takeMemory(now: Date) {
  if (usage.day !== utcDay(now)) { usage.day = utcDay(now); usage.requests = 0; }
  if (usage.requests >= env.TRACKING_ROAD_ROUTE_DAILY_BUDGET) return false;
  usage.requests++;
  return true;
}
const remember = (now: Date, n: number) => { usage.day = utcDay(now); usage.requests = n; };
/** Takes one request from today's budget; false = no budget left (or the counter could not be read: fail closed, nothing is sent). */
export async function takeRoadBudget(now = new Date()): Promise<boolean> {
  if (!dbReady()) return takeMemory(now);
  const day = budgetKey(now);
  const limit = env.TRACKING_ROAD_ROUTE_DAILY_BUDGET;
  const inc = (upsert: boolean) => RoadRouteBudget.findOneAndUpdate({ day, requests: { $lt: limit } }, { $inc: { requests: 1 }, $setOnInsert: { createdAt: now } }, { upsert, returnDocument: 'after' }).lean();
  try {
    const d = await inc(true);
    if (d) { remember(now, d.requests); return true; }
  } catch (e) {
    // 11000: the day's document exists and is at the limit (the guarded filter missed, the insert collided), or two first requests raced.
    if ((e as { code?: number }).code !== 11000) return false;
  }
  try {
    const d = await inc(false);
    if (d) { remember(now, d.requests); return true; }
  } catch { return false; }
  remember(now, limit);
  return false;
}
/** Last known count (synchronous; the shared count when the database is used is read with `roadUsageShared`). */
export const roadUsage = () => ({ day: usage.day || today(), requests: usage.day === today() ? usage.requests : 0, dailyBudget: env.TRACKING_ROAD_ROUTE_DAILY_BUDGET });
/** Today's shared count (database) or the in-memory one. */
export async function roadUsageShared(now = new Date()) {
  if (!dbReady()) return roadUsage();
  const d = (await RoadRouteBudget.findOne({ day: budgetKey(now) }).select('requests').lean()) as { requests?: number } | null;
  remember(now, d?.requests ?? 0);
  return { day: utcDay(now), requests: d?.requests ?? 0, dailyBudget: env.TRACKING_ROAD_ROUTE_DAILY_BUDGET };
}
export function resetRoadUsageForTests() { usage.day = ''; usage.requests = 0; budgetEpoch++; }
/** Tests only: forgets the in-memory copy, as a restart would (the shared counter stays). */
export function forgetLocalRoadUsageForTests() { usage.day = ''; usage.requests = 0; }

/** Dry run: what building this scope would need, with NO provider call and no budget taken. upperBound = most provider requests one build can send now. */
export function planSummary(points: RoadPoint[], rule?: TravelPairRule, day?: string | null, shared?: { requests: number; dailyBudget: number }) {
  const { pairs, windows } = planRoad(points, rule, ROAD_MODE, day);
  const n = (k: string) => pairs.filter((p) => p.kind === k).length;
  const u = shared ?? roadUsage();
  const remainingToday = Math.max(0, u.dailyBudget - u.requests);
  const capped = Math.min(windows.length, env.TRACKING_ROAD_ROUTE_MAX_REQUESTS);
  return { eligible: n('ROUTABLE'), notBike: n('NOT_BIKE'), stationary: n('STATIONARY'), gaps: n('GAP'), windows: windows.length, buildCap: env.TRACKING_ROAD_ROUTE_MAX_REQUESTS, capped, remainingToday, upperBound: Math.min(capped, remainingToday) };
}

/**
 * `key` must name the session AND the day scope. `key` only shares an identical request that is still running (two browser tabs at once); once it finishes nothing is kept, so a later
 * History view asks again (the web keeps the answer in the open page only).
 */
export async function buildRoadRoute(key: string, points: RoadPoint[], mode: string, isBike?: TravelPairRule, day?: string | null, opts: PlanOpts = {}): Promise<Result> {
  const running = inflight.get(key);
  if (running) return running;
  const job = compute(points, mode as RoadMode, isBike, day, opts).finally(() => inflight.delete(key));
  inflight.set(key, job);
  return job;
}

const snapOf = (c: RoadCheck) => ({ snapStartM: c.snapStartM, snapEndM: c.snapEndM, snapToleranceM: c.snapToleranceM, confidence: c.confidence });

async function compute(points: RoadPoint[], mode: RoadMode, isBike?: TravelPairRule, day?: string | null, opts: PlanOpts = {}): Promise<Result> {
  const provider = providerOverride ?? (env.TRACKING_ROAD_ROUTE === 'MOCK' ? mockLegs : googleLegs);
  const { pairs, windows, windowModes } = planRoad(points, isBike, mode, day, opts);
  const legs = new Map<number, { distanceM: number; path: [number, number][] } | null>();
  let issue: string | null = null;
  let issueCode: RoadIssueCode | null = null;
  let requests = 0, retries = 0, sentWindows = 0;
  const attempted = new Set<number>(); // pairs whose window was really sent
  const allowed = windows.slice(0, Math.min(env.TRACKING_ROAD_ROUTE_MAX_REQUESTS, opts.maxRequests ?? Infinity));
  outer: for (const [wi, w] of allowed.entries()) {
    for (let attempt = 0; ; attempt++) {
      // Every call (a retry too) takes budget: retries can never exceed the daily limit.
      if (!(await takeRoadBudget())) { issue = 'DAILY_BUDGET_REACHED'; issueCode = 'DAILY_BUDGET_REACHED'; break outer; } // GPS stays as recorded
      try {
        requests++;
        if (attempt === 0) sentWindows++;
        w.slice(1).forEach((pi) => attempted.add(pi));
        const out = await provider(w.map((i) => points[i]!), windowModes[wi]!);
        w.slice(1).forEach((pi, k) => legs.set(pi, out[k] ?? null));
        break;
      } catch (e) {
        const err = classify(e);
        // Bounded: a transient failure gets at most TRACKING_ROAD_ROUTE_RETRIES more attempts; quota / rejected / unknown errors stop at once.
        if (err.retryable && attempt < env.TRACKING_ROAD_ROUTE_RETRIES) {
          retries++;
          if (env.TRACKING_ROAD_ROUTE_RETRY_DELAY_MS) await new Promise((r) => setTimeout(r, env.TRACKING_ROAD_ROUTE_RETRY_DELAY_MS * (attempt + 1)));
          continue;
        }
        issue = err.message; issueCode = err.code;
        break outer; // stop this build; never loop
      }
    }
  }
  const notRequested = windows.length - sentWindows;
  const segments: RoadSegment[] = [];
  const gaps: Result['gaps'] = [];
  for (const p of pairs) {
    const a = points[p.i - 1]!, b = points[p.i]!;
    if (p.kind === 'GAP') { gaps.push({ fromAt: a.capturedAt, toAt: b.capturedAt }); continue; }
    const base = { fromAt: a.capturedAt, toAt: b.capturedAt, from: { lat: a.lat, lng: a.lng }, to: { lat: b.lat, lng: b.lng }, straightM: Math.round(p.straightM), basis: p.kind === 'STATIONARY' ? null : p.basis, mode: p.kind === 'STATIONARY' ? null : p.mode };
    if (p.kind === 'STATIONARY') { segments.push({ ...base, kind: 'STATIONARY', roadM: null, path: null, reason: null }); continue; }
    if (p.kind === 'NOT_BIKE') { segments.push({ ...base, kind: 'UNRESOLVED', roadM: null, path: null, reason: 'NOT_BIKE_JOURNEY', attempted: false }); continue; }
    if (p.kind === 'PRESET') { segments.push({ ...base, kind: 'UNRESOLVED', roadM: null, path: null, reason: p.preset!, attempted: false, routeClass: 'UNCERTAIN' }); continue; }
    const leg = legs.get(p.i);
    const sent = attempted.has(p.i);
    if (leg === undefined) {
      // Honest reason: over the per-build cap / no daily budget left / the service failed (attempted) or stopped the build (not attempted).
      const reason = issue === 'DAILY_BUDGET_REACHED' ? 'DAILY_BUDGET' : issue ? 'SERVICE_FAILED' : 'NOT_REQUESTED';
      segments.push({ ...base, kind: 'UNRESOLVED', roadM: null, path: null, reason, attempted: sent }); continue;
    }
    if (!leg || leg.path.length < 2) { segments.push({ ...base, kind: 'UNRESOLVED', roadM: null, path: null, reason: 'NO_ROAD_FOUND', attempted: true }); continue; }
    const check = validGeometry(leg.path, a, b);
    if (!check.ok) { segments.push({ ...base, kind: 'UNRESOLVED', roadM: null, path: null, reason: check.reason, attempted: true, ...snapOf(check) }); continue; }
    if (!plausible(p.straightM, leg.distanceM, (+b.capturedAt - +a.capturedAt) / 1000)) { segments.push({ ...base, kind: 'UNRESOLVED', roadM: null, path: null, reason: 'IMPLAUSIBLE', attempted: true, ...snapOf(check) }); continue; }
    const c = classifyRoad({ dtMs: +b.capturedAt - +a.capturedAt, straightM: p.straightM, accA: a.accuracy, accB: b.accuracy, roadM: leg.distanceM, confidence: check.confidence });
    // strict (progressive Load): an answer that fails the confidence rules is never handed out as a road (no geometry).
    if (opts.strict && c.routeClass === 'UNCERTAIN') { segments.push({ ...base, kind: 'UNRESOLVED', roadM: null, path: null, reason: c.reason, attempted: true, ...snapOf(check), routeClass: 'UNCERTAIN', support: c.support }); continue; }
    segments.push({ ...base, kind: 'ROAD', roadM: Math.round(leg.distanceM), path: leg.path, reason: null, attempted: true, ...snapOf(check), routeClass: c.routeClass, support: c.support });
  }
  for (const x of segments) {
    x.state = segmentState(x);
    if (x.kind === 'STATIONARY') { x.routeClass = null; x.support = null; continue; }
    x.support ??= pairSupport(+x.toAt - +x.fromAt, x.straightM);
    // Not sent in this load (per-load cap, daily budget, stopped before its window) = NOT_LOADED; everything else without a road = UNCERTAIN.
    x.routeClass ??= x.state === 'PENDING' ? 'NOT_LOADED' : 'UNCERTAIN';
  }
  return { segments, gaps, requests, notRequested, issue, issueCode, retries, windows: windows.length };
}
