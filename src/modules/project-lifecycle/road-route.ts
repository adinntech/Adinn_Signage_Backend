import { env } from '../../config/env';
import { decodePolyline } from '../allocation/allocation.maps';
import { metres } from './tracking.service';

/**
 * Estimated road route between RECORDED tracking points (presentation only).
 *
 * The accepted LocationFix points stay the evidence. Between two consecutive accepted points of one session a road service may
 * suggest a plausible road path; that path is reconstructed geometry, never stored as a fix, never used for visits or money.
 * Pairs across a GPS gap are never joined. A pair the service cannot match (or matches implausibly) stays UNRESOLVED and the web
 * shows it as a straight line, labelled as such. With TRACKING_ROAD_ROUTE=OFF (default) no request is sent at all.
 */

export const ROAD_GAP_MS = 30 * 60_000; // same interruption rule as the web map / playback
const POINTS_PER_REQUEST = 25; // origin + 23 intermediates + destination (Routes API allows 25 intermediates)
const TIMEOUT_MS = 15_000;

export type RoadPoint = { lat: number; lng: number; capturedAt: Date };
export type PairKind = 'ROAD' | 'UNRESOLVED' | 'STATIONARY';
export type RoadSegment = {
  fromAt: Date; toAt: Date;
  from: { lat: number; lng: number }; to: { lat: number; lng: number };
  kind: PairKind; straightM: number; roadM: number | null; path: [number, number][] | null;
  reason: string | null;
};
/** One leg per consecutive pair of the window, in order. null leg = the service returned nothing for that pair. */
export type RoadProvider = (window: RoadPoint[], mode: string) => Promise<({ distanceM: number; path: [number, number][] } | null)[]>;

/* ------------------------------------------------ provider (Google Routes, server-side key only) ------------------------------------------------ */

async function googleLegs(window: RoadPoint[], mode: string) {
  const ll = (p: RoadPoint) => ({ location: { latLng: { latitude: p.lat, longitude: p.lng } } });
  const res = await fetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': env.GOOGLE_MAPS_API_KEY, 'X-Goog-FieldMask': 'routes.legs.distanceMeters,routes.legs.polyline.encodedPolyline' },
    // Points stay in recorded order (no waypoint optimisation); each intermediate is a stop so every pair gets its own leg.
    body: JSON.stringify({ origin: ll(window[0]!), destination: ll(window[window.length - 1]!), intermediates: window.slice(1, -1).map(ll), travelMode: mode, polylineQuality: 'OVERVIEW' }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) {
    const err = (await res.json().catch(() => null)) as { error?: { status?: string } } | null;
    throw new Error(`Road service answered ${res.status}${err?.error?.status ? ` ${err.error.status}` : ''}`);
  }
  const body = (await res.json()) as { routes?: { legs?: { distanceMeters?: number; polyline?: { encodedPolyline?: string } }[] }[] };
  const legs = body.routes?.[0]?.legs ?? [];
  return Array.from({ length: window.length - 1 }, (_, i) => {
    const l = legs[i];
    return l && l.distanceMeters != null && l.polyline?.encodedPolyline ? { distanceM: l.distanceMeters, path: decodePolyline(l.polyline.encodedPolyline) } : null;
  });
}

let providerOverride: RoadProvider | null = null;
/** Test hook only: replaces the road service (never used by the running server). */
export function setRoadProviderForTests(p: RoadProvider | null) { providerOverride = p; cache.clear(); }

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
 */
export function planRoad(points: RoadPoint[]) {
  const pairs: { i: number; kind: 'GAP' | 'STATIONARY' | 'ROUTABLE'; straightM: number }[] = [];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!, b = points[i]!;
    const straightM = metres(a, b);
    const kind = +b.capturedAt - +a.capturedAt > ROAD_GAP_MS ? 'GAP' : straightM < env.STATIONARY_RADIUS_M ? 'STATIONARY' : 'ROUTABLE';
    pairs.push({ i, kind, straightM });
  }
  // Windows: maximal runs of ROUTABLE pairs, cut to at most POINTS_PER_REQUEST points (consecutive windows share their end point).
  const windows: number[][] = [];
  let cur: number[] = [];
  const flush = () => { if (cur.length >= 2) windows.push(cur); cur = []; };
  for (const p of pairs) {
    if (p.kind !== 'ROUTABLE') { flush(); continue; }
    if (!cur.length) cur = [p.i - 1];
    cur.push(p.i);
    if (cur.length === POINTS_PER_REQUEST) { const last = cur[cur.length - 1]!; windows.push(cur); cur = [last]; }
  }
  flush();
  return { pairs, windows };
}

/* ------------------------------------------------ build (bounded, cached) ------------------------------------------------ */

type Result = { segments: RoadSegment[]; gaps: { fromAt: Date; toAt: Date }[]; requests: number; notRequested: number; issue: string | null };
const cache = new Map<string, { at: number; value: Result }>();
const inflight = new Map<string, Promise<Result>>();

export async function buildRoadRoute(key: string, points: RoadPoint[], mode: string): Promise<Result> {
  const ttl = env.TRACKING_ROAD_ROUTE_CACHE_HOURS * 3600_000;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ttl) return hit.value;
  const running = inflight.get(key);
  if (running) return running;
  const job = compute(points, mode).finally(() => inflight.delete(key));
  inflight.set(key, job);
  const value = await job;
  // A failed request is not cached, so the next open tries again; a good answer is kept for a few hours only (memory, not the DB).
  if (!value.issue && ttl > 0) {
    if (cache.size >= 300) cache.delete(cache.keys().next().value!);
    cache.set(key, { at: Date.now(), value });
  }
  return value;
}

async function compute(points: RoadPoint[], mode: string): Promise<Result> {
  const provider = providerOverride ?? googleLegs;
  const { pairs, windows } = planRoad(points);
  const legs = new Map<number, { distanceM: number; path: [number, number][] } | null>();
  let issue: string | null = null;
  let requests = 0;
  const allowed = windows.slice(0, env.TRACKING_ROAD_ROUTE_MAX_REQUESTS);
  for (const w of allowed) {
    try {
      requests++;
      const out = await provider(w.map((i) => points[i]!), mode);
      w.slice(1).forEach((pi, k) => legs.set(pi, out[k] ?? null));
    } catch (e) {
      issue = e instanceof Error ? e.message : 'Road service failed';
      break; // quota / key / network: stop, never retry in a loop
    }
  }
  const notRequested = windows.length - Math.min(requests, windows.length);
  const segments: RoadSegment[] = [];
  const gaps: Result['gaps'] = [];
  for (const p of pairs) {
    const a = points[p.i - 1]!, b = points[p.i]!;
    if (p.kind === 'GAP') { gaps.push({ fromAt: a.capturedAt, toAt: b.capturedAt }); continue; }
    const base = { fromAt: a.capturedAt, toAt: b.capturedAt, from: { lat: a.lat, lng: a.lng }, to: { lat: b.lat, lng: b.lng }, straightM: Math.round(p.straightM) };
    if (p.kind === 'STATIONARY') { segments.push({ ...base, kind: 'STATIONARY', roadM: null, path: null, reason: null }); continue; }
    const leg = legs.get(p.i);
    if (leg === undefined) { segments.push({ ...base, kind: 'UNRESOLVED', roadM: null, path: null, reason: issue ? 'SERVICE_FAILED' : 'NOT_REQUESTED' }); continue; }
    if (!leg || leg.path.length < 2) { segments.push({ ...base, kind: 'UNRESOLVED', roadM: null, path: null, reason: 'NO_ROAD_FOUND' }); continue; }
    if (!plausible(p.straightM, leg.distanceM, (+b.capturedAt - +a.capturedAt) / 1000)) { segments.push({ ...base, kind: 'UNRESOLVED', roadM: null, path: null, reason: 'IMPLAUSIBLE' }); continue; }
    segments.push({ ...base, kind: 'ROAD', roadM: Math.round(leg.distanceM), path: leg.path, reason: null });
  }
  return { segments, gaps, requests, notRequested, issue };
}
