import { snapTolerance } from './road-route';
import { metres } from './tracking.service';

/*
 * Quality rules around Google Roads snapToRoads (pure; nothing here reads or writes the database, and raw readings are never changed).
 *
 * snapToRoads accepts coordinates only: no time, accuracy, speed or bearing, and it answers without any confidence or alternative road.
 * So the evidence the phone recorded is used on both sides of the request:
 *  - before: `prepareInputs` leaves out readings that would pull the path to a wrong road, and splits where the road between two readings
 *    would be a guess (a long hole in distance);
 *  - after: `assessLegs` compares every snapped pair with its raw readings (offset against reported accuracy, direction of travel, detour,
 *    implied speed, road flip) and grades it. A LOW pair is shown as uncertain, never as the travelled road.
 * A HIGH pair still means "consistent with the readings", never proof of the exact road.
 */

export type RoadInput = { eventId: string; lat: number; lng: number; accuracy: number; capturedAt: Date; speed?: number | null; bearing?: number | null };
export type RoadPointOut = [number, number, number]; // lat, lng, index of the source reading (-1 = interpolated)
export type Confidence = 'HIGH' | 'MEDIUM' | 'LOW';
export type LegReason =
  | 'POOR_ACCURACY' | 'OFFSET_ABOVE_ACCURACY' | 'OFFSET_BORDERLINE' | 'DIRECTION_MISMATCH' | 'DETOUR_TOO_LONG' | 'IMPLAUSIBLE_SPEED'
  | 'ROAD_FLIP' | 'UNMATCHED_READING' | 'BATCH_CONFLICT' | 'SPARSE_READINGS';

/** Less accurate than this is not sent: it can lie several roads away. 50-100 m is sent, and its pairs are graded LOW. */
export const ROADS_INPUT_MAX_ACCURACY_M = 100;
/** Above this a reading supports no road claim (same limit as the phone and the Routes view). */
const SUPPORT_ACCURACY_M = 50;
/** Google's advice for snapToRoads: consecutive points within 300 m of each other. */
export const ROADS_ADVISED_SPACING_M = 300;
/** Further apart than this, the road between the two readings would be a guess: the path is split there, never interpolated. */
export const ROADS_SPLIT_M = 1000;
/** The phone's bearing is only meaningful while really moving (about 11 km/h). */
const BEARING_MIN_SPEED_MPS = 3;
const BEARING_MAX_DIFF_DEG = 60;
const MAX_SPEED_KMH = 150;
/** Two request windows that put the same reading further apart than this chose different roads. */
export const WINDOW_CONFLICT_M = 20;

/** Leaves out readings that would mislead the matching, with a count per reason. Order is kept. */
export function prepareInputs<T extends RoadInput>(points: T[]) {
  const skipped = { lowAccuracy: 0, repeated: 0, spike: 0 };
  const near: T[] = [];
  for (const p of points) {
    if (p.accuracy > ROADS_INPUT_MAX_ACCURACY_M) { skipped.lowAccuracy++; continue; }
    const prev = near[near.length - 1];
    if (prev && prev.lat === p.lat && prev.lng === p.lng) { skipped.repeated++; continue; } // the same position delivered again
    near.push(p);
  }
  const out: T[] = [];
  near.forEach((p, i) => {
    const a = out[out.length - 1], c = near[i + 1];
    if (a && c) {
      // Out-and-back caused by one clearly worse reading. A real U-turn has normal accuracy, so it is never removed.
      const excess = metres(a, p) + metres(p, c) - metres(a, c);
      if (p.accuracy >= 2 * Math.max(a.accuracy, c.accuracy) && p.accuracy > 20 && excess > p.accuracy) { skipped.spike++; return; }
    }
    out.push(p);
  });
  return { points: out, skipped };
}

/** Splits at a time gap (`gapMs`) and at a distance hole (ROADS_SPLIT_M). Both are left open: never matched, never joined. */
export function splitForRoads<T extends RoadInput>(points: T[], gapMs: number) {
  const segments: T[][] = [];
  let cur: T[] = [];
  let timeGaps = 0, distanceHoles = 0;
  for (const p of points) {
    const prev = cur[cur.length - 1];
    if (prev) {
      const time = +p.capturedAt - +prev.capturedAt > gapMs;
      const far = !time && metres(prev, p) > ROADS_SPLIT_M;
      if (time) timeGaps++;
      if (far) distanceHoles++;
      if (time || far) { segments.push(cur); cur = []; }
    }
    cur.push(p);
  }
  if (cur.length) segments.push(cur);
  return { segments, timeGaps, distanceHoles };
}

const rad = Math.PI / 180;
function heading(a: number[], b: number[]) {
  const y = Math.sin((b[1]! - a[1]!) * rad) * Math.cos(b[0]! * rad);
  const x = Math.cos(a[0]! * rad) * Math.sin(b[0]! * rad) - Math.sin(a[0]! * rad) * Math.cos(b[0]! * rad) * Math.cos((b[1]! - a[1]!) * rad);
  return (Math.atan2(y, x) / rad + 360) % 360;
}
const angle = (a: number, b: number) => { const d = Math.abs(a - b) % 360; return d > 180 ? 360 - d : d; };
const at = (p: number[]) => ({ lat: p[0]!, lng: p[1]! });

/** Heading of the snapped path around point `i` (nearest vertices at least 5 m away; null when the path does not move). */
function pathHeading(points: RoadPointOut[], i: number) {
  let a = i, b = i;
  while (a > 0 && metres(at(points[a]!), at(points[i]!)) < 5) a--;
  while (b < points.length - 1 && metres(at(points[b]!), at(points[i]!)) < 5) b++;
  return metres(at(points[a]!), at(points[b]!)) < 5 ? null : heading(points[a]!, points[b]!);
}

/** Pieces of a snapped path with one grade. `start` / `end` index the path; `fromSource` / `toSource` index the segment's readings. */
export type RoadRun = { start: number; end: number; fromSource: number; toSource: number; confidence: Confidence; reasons: LegReason[]; distanceM: number };

/**
 * Grades every pair of consecutive matched readings of ONE segment and merges neighbours of the same grade.
 * `places` = road id per reading (used in memory only), `conflicts` = readings two request windows placed on different roads.
 */
export function assessLegs(sources: RoadInput[], points: RoadPointOut[], opts: { places?: (string | null)[]; conflicts?: Set<number> } = {}) {
  const pos = new Map<number, number>();
  points.forEach((p, i) => { if (p[2] >= 0 && !pos.has(p[2])) pos.set(p[2], i); });
  const matched = [...pos.keys()].sort((a, b) => a - b).filter((k) => k < sources.length);
  const offsets = matched.map((k) => metres(sources[k]!, at(points[pos.get(k)!]!)));

  // What each reading says on its own.
  const own = new Map<number, { low: LegReason[]; medium: LegReason[] }>();
  matched.forEach((k, n) => {
    const s = sources[k]!, i = pos.get(k)!, low: LegReason[] = [], medium: LegReason[] = [];
    const tolerance = snapTolerance(s.accuracy);
    if (s.accuracy > SUPPORT_ACCURACY_M) low.push('POOR_ACCURACY');
    if (offsets[n]! > tolerance) low.push('OFFSET_ABOVE_ACCURACY');
    else if (offsets[n]! > tolerance / 2) medium.push('OFFSET_BORDERLINE');
    if (s.bearing != null && s.speed != null && s.speed >= BEARING_MIN_SPEED_MPS) {
      const h = pathHeading(points, i);
      if (h != null && angle(h, s.bearing) > BEARING_MAX_DIFF_DEG) low.push('DIRECTION_MISMATCH');
    }
    // One reading alone on another road between two readings on the same road: typical of parallel / service roads and flyovers.
    const road = (x: number | undefined) => (x === undefined ? null : opts.places?.[x] ?? null);
    const before = road(matched[n - 1]), after = road(matched[n + 1]);
    if (before && before === after && road(k) && road(k) !== before) low.push('ROAD_FLIP');
    if (opts.conflicts?.has(k)) low.push('BATCH_CONFLICT');
    own.set(k, { low, medium });
  });

  const runs: RoadRun[] = [];
  for (let n = 1; n < matched.length; n++) {
    const ka = matched[n - 1]!, kb = matched[n]!;
    const a = sources[ka]!, b = sources[kb]!;
    const start = pos.get(ka)!, end = pos.get(kb)!;
    if (end <= start) continue;
    let roadM = 0;
    for (let i = start + 1; i <= end; i++) roadM += metres(at(points[i - 1]!), at(points[i]!));
    const straight = metres(a, b);
    const low = new Set<LegReason>([...own.get(ka)!.low, ...own.get(kb)!.low]);
    const medium = new Set<LegReason>([...own.get(ka)!.medium, ...own.get(kb)!.medium]);
    if (kb - ka > 1) low.add('UNMATCHED_READING');
    if (roadM > Math.max(1.5 * straight, straight + 300)) low.add('DETOUR_TOO_LONG');
    const hours = (+b.capturedAt - +a.capturedAt) / 3600_000;
    if (hours > 0 && roadM / 1000 / hours > MAX_SPEED_KMH) low.add('IMPLAUSIBLE_SPEED');
    if (straight > ROADS_ADVISED_SPACING_M) medium.add('SPARSE_READINGS');
    const confidence: Confidence = low.size ? 'LOW' : medium.size ? 'MEDIUM' : 'HIGH';
    const reasons = [...(low.size ? low : medium)];
    const last = runs[runs.length - 1];
    if (last && last.confidence === confidence && last.end === start) {
      last.end = end; last.toSource = kb; last.distanceM += roadM;
      last.reasons = [...new Set([...last.reasons, ...reasons])];
    } else runs.push({ start, end, fromSource: ka, toSource: kb, confidence, reasons, distanceM: roadM });
  }
  runs.forEach((r) => { r.distanceM = Math.round(r.distanceM); });
  const sorted = [...offsets].sort((a, b) => a - b);
  return {
    runs,
    matchedInputs: matched.length,
    offsetMedianM: sorted.length ? Math.round(sorted[Math.floor((sorted.length - 1) / 2)]! * 10) / 10 : null,
    offsetMaxM: sorted.length ? Math.round(sorted[sorted.length - 1]! * 10) / 10 : null,
  };
}
