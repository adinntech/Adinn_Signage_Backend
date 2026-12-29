/**
 * Phase 3D-1: pure stored-data road regrade engine.
 *
 * Re-checks an already stored RoadMatch (segments with `points`, `sourceEventIds`, `runs`) against the raw LocationFix readings,
 * applying only the rules Phase 3C-B found computable from stored data:
 *   R1 same-side offset, R2 offset trend, R5 poor accuracy protection, R6 gap-edge HIGH prevention,
 *   R7 CLOCK_SUSPECT cap, R8 explicit ambiguity outcome.
 *
 * Guarantees:
 *   - PURE: no runtime imports, no I/O, no database, no network, no Google call, no clock, no randomness. Inputs are never mutated.
 *   - MONOTONIC: final = min(original, regrade cap). A grade is never raised. Ungraded (v1) pieces are capped at MEDIUM.
 *   - Original reasons (incl. ROAD_FLIP / BATCH_CONFLICT, which cannot be recomputed because placeId and window conflicts are not
 *     persisted) are kept verbatim in `originalReasons`; new reasons are in `regradeReasons`, all prefixed `RG_`.
 *   - Output carries no distance / petrol-claim fields. It is a reference evaluation only; nothing is persisted.
 *
 * Not used anywhere yet (no route, no worker, no view). Wiring needs separate approval.
 */

/** Algorithm version of this pure regrade (not persisted, unrelated to ROADS_PROCESSING_VERSION). */
export const REGRADE_ALGORITHM_VERSION = 1;

export const RG_SIDE_OFFSET_MIN_M = 12;
export const RG_ACCURATE_MAX_M = 15;
export const RG_SIDE_OFFSET_MIN_READINGS = 3;
export const RG_TREND_MIN_READINGS = 4;
export const RG_TREND_MIN_CHANGE_M = 10;
export const RG_TREND_MAX_HEADING_CHANGE_DEG = 20;
export const RG_POOR_ACCURACY_M = 30;
export const RG_POOR_ACCURACY_MIN_READINGS = 3;
export const RG_BLOCK_ACCURACY_M = 50;

export type Confidence = 'HIGH' | 'MEDIUM' | 'LOW';
export type OriginalConfidence = Confidence | 'UNGRADED';
export type RoadIdentity = 'CONSISTENT' | 'AMBIGUOUS' | 'UNKNOWN';
export type RegradeReason =
  | 'RG_SIDE_OFFSET' | 'RG_OFFSET_TREND' | 'RG_POOR_ACCURACY' | 'RG_POOR_ACCURACY_BLOCK'
  | 'RG_GAP_EDGE' | 'RG_CLOCK_SUSPECT' | 'RG_INSUFFICIENT_SOURCE' | 'RG_UNGRADED_ORIGINAL';

export interface StoredRun { start?: number; end?: number; fromSource: number; toSource: number; confidence?: Confidence | null; reasons?: readonly string[] | null; distanceM?: number }
export interface StoredSegment {
  points?: readonly (readonly number[])[] | null;
  sourceEventIds?: readonly string[] | null;
  runs?: readonly StoredRun[] | null;
  status?: string | null;
}
export interface RegradeReading { eventId: string; lat: number; lng: number; accuracy?: number | null; verification?: string | null }
export interface SegmentContext { gapBefore?: boolean; gapAfter?: boolean }

export interface RegradePair {
  fromSource: number; toSource: number; fromEventId: string; toEventId: string;
  originalConfidence: OriginalConfidence; regradeCap: Confidence | null; finalConfidence: Confidence;
  originalReasons: string[]; regradeReasons: RegradeReason[];
}
export interface SegmentRegrade {
  gradingVersion: number; pairs: RegradePair[]; identity: RoadIdentity; insufficientSource: boolean;
  downgradedPairs: number; counts: Record<Confidence, number>;
}
export interface MatchRegrade { gradingVersion: number; segments: SegmentRegrade[]; identity: RoadIdentity; downgradedPairs: number }

const RANK: Record<Confidence, number> = { LOW: 0, MEDIUM: 1, HIGH: 2 };
const minConf = (a: Confidence, b: Confidence | null): Confidence => (b && RANK[b] < RANK[a] ? b : a);

// --- local geometry (no imports on purpose: the grading module pulls env loading through its import chain) ---
const R_EARTH = 6_371_000;
const rad = (d: number) => (d * Math.PI) / 180;
function metres(a: readonly number[], b: readonly number[]): number {
  const dLat = rad(b[0]! - a[0]!), dLng = rad(b[1]! - a[1]!);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[0]!)) * Math.cos(rad(b[0]!)) * Math.sin(dLng / 2) ** 2;
  return 2 * R_EARTH * Math.asin(Math.min(1, Math.sqrt(h)));
}
/** Local east/north metres of b relative to a. */
function enu(a: readonly number[], b: readonly number[]): [number, number] {
  return [rad(b[1]! - a[1]!) * R_EARTH * Math.cos(rad(a[0]!)), rad(b[0]! - a[0]!) * R_EARTH];
}
function heading(a: readonly number[], b: readonly number[]): number {
  const [x, y] = enu(a, b);
  return ((Math.atan2(x, y) * 180) / Math.PI + 360) % 360;
}
const angle = (a: number, b: number) => { const d = Math.abs(a - b) % 360; return d > 180 ? 360 - d : d; };
/** Heading of the snapped path at vertex i, using the nearest vertices at least 5 m away. */
function pathHeading(points: readonly (readonly number[])[], i: number): number | null {
  let p = i, n = i;
  while (p > 0 && metres(points[p]!, points[i]!) < 5) p--;
  while (n < points.length - 1 && metres(points[i]!, points[n]!) < 5) n++;
  return p === n || metres(points[p]!, points[n]!) < 5 ? null : heading(points[p]!, points[n]!);
}

const accurate = (r: RegradeReading | undefined) => !!r && typeof r.accuracy === 'number' && r.accuracy <= RG_ACCURATE_MAX_M;

/** Regrade one stored segment. Never mutates its inputs. */
export function regradeSegment(segment: StoredSegment, readings: readonly RegradeReading[], ctx: SegmentContext = {}): SegmentRegrade {
  const byId = new Map<string, RegradeReading>();
  for (const r of readings) if (r && typeof r.eventId === 'string' && !byId.has(r.eventId)) byId.set(r.eventId, r);
  const ids = segment.sourceEventIds ?? [];
  const points = segment.points ?? [];
  const runs = segment.runs ?? [];

  // Source index -> first snapped vertex carrying it.
  const vertexOf = new Map<number, number>();
  points.forEach((p, i) => { const s = p[2]; if (typeof s === 'number' && s >= 0 && !vertexOf.has(s)) vertexOf.set(s, i); });
  const matched = [...vertexOf.keys()].filter((s) => s < ids.length).sort((a, b) => a - b);

  // Per matched source: reading, offset distance, side (+1 left / -1 right / 0 on line), signed offset, path heading.
  const info = matched.map((s) => {
    const r = byId.get(ids[s]!);
    const vi = vertexOf.get(s)!;
    const snap = points[vi]!;
    const h = pathHeading(points, vi);
    if (!r) return { s, r, dist: null as number | null, side: 0, signed: null as number | null, h };
    const raw = [r.lat, r.lng];
    const dist = metres(snap, raw);
    let side = 0;
    if (h != null && dist > 0) {
      const [dx, dy] = enu(snap, raw);
      const sin = (Math.sin(rad(h)) * dy - Math.cos(rad(h)) * dx) / dist;
      side = Math.abs(sin) < 0.5 ? 0 : Math.sign(sin);
    }
    return { s, r, dist, side, signed: side === 0 ? 0 : side * dist, h };
  });

  const caps: { cap: Confidence | null; reasons: Set<RegradeReason> }[] = matched.slice(1).map(() => ({ cap: null, reasons: new Set() }));
  const capPair = (k: number, c: Confidence, why: RegradeReason) => {
    if (k < 0 || k >= caps.length) return;
    caps[k]!.cap = caps[k]!.cap ? minConf(caps[k]!.cap!, c) : c;
    caps[k]!.reasons.add(why);
  };
  /** Cap every pair inside the source range [i, j] (indices into `info`). */
  const capSpan = (i: number, j: number, c: Confidence, why: RegradeReason) => { for (let k = i; k < j; k++) capPair(k, c, why); };

  // R1 same-side offset.
  for (let i = 0; i < info.length;) {
    const ok = (x: (typeof info)[number]) => accurate(x.r) && x.dist != null && x.dist >= Math.max(RG_SIDE_OFFSET_MIN_M, x.r!.accuracy!) && x.side !== 0;
    if (!ok(info[i]!)) { i++; continue; }
    let j = i;
    while (j + 1 < info.length && ok(info[j + 1]!) && info[j + 1]!.side === info[i]!.side) j++;
    if (j - i + 1 >= RG_SIDE_OFFSET_MIN_READINGS) capSpan(i, j, 'MEDIUM', 'RG_SIDE_OFFSET');
    i = j + 1;
  }

  // R2 offset trend: signed offset moving steadily one way while the road itself keeps its heading.
  for (let i = 0; i < info.length; i++) {
    for (const dir of [1, -1]) {
      let j = i;
      while (
        j + 1 < info.length && accurate(info[j]!.r) && accurate(info[j + 1]!.r) &&
        info[j]!.signed != null && info[j + 1]!.signed != null && dir * (info[j + 1]!.signed! - info[j]!.signed!) > 0
      ) j++;
      if (j - i + 1 < RG_TREND_MIN_READINGS) continue;
      const change = Math.abs(info[j]!.signed! - info[i]!.signed!);
      const h0 = info[i]!.h, h1 = info[j]!.h;
      if (change >= RG_TREND_MIN_CHANGE_M && h0 != null && h1 != null && angle(h0, h1) < RG_TREND_MAX_HEADING_CHANGE_DEG) capSpan(i, j, 'MEDIUM', 'RG_OFFSET_TREND');
    }
  }

  // R5 poor accuracy protection.
  const acc = (x: (typeof info)[number]) => (x.r && typeof x.r.accuracy === 'number' ? x.r.accuracy : null);
  info.forEach((x, i) => { const a = acc(x); if (a != null && a > RG_BLOCK_ACCURACY_M) { capPair(i - 1, 'LOW', 'RG_POOR_ACCURACY_BLOCK'); capPair(i, 'LOW', 'RG_POOR_ACCURACY_BLOCK'); } });
  for (let i = 0; i < info.length;) {
    const poor = (x: (typeof info)[number]) => { const a = acc(x); return a != null && a > RG_POOR_ACCURACY_M; };
    if (!poor(info[i]!)) { i++; continue; }
    let j = i;
    while (j + 1 < info.length && poor(info[j + 1]!)) j++;
    if (j - i + 1 >= RG_POOR_ACCURACY_MIN_READINGS) capSpan(i, j, 'MEDIUM', 'RG_POOR_ACCURACY');
    i = j + 1;
  }

  // R6 gap edges: a piece touching a recording gap is never HIGH.
  if (ctx.gapBefore) capPair(0, 'MEDIUM', 'RG_GAP_EDGE');
  if (ctx.gapAfter) capPair(caps.length - 1, 'MEDIUM', 'RG_GAP_EDGE');

  // R7 CLOCK_SUSPECT cap.
  info.forEach((x, i) => { if (x.r?.verification === 'CLOCK_SUSPECT') { capPair(i - 1, 'MEDIUM', 'RG_CLOCK_SUSPECT'); capPair(i, 'MEDIUM', 'RG_CLOCK_SUSPECT'); } });

  // Original grade of a pair: covering run, else the weakest overlapping run, else UNGRADED.
  const originalOf = (a: number, b: number): { conf: OriginalConfidence; reasons: string[] } => {
    const graded = runs.filter((r) => r && r.confidence && RANK[r.confidence] != null);
    const cover = graded.find((r) => r.fromSource <= a && b <= r.toSource);
    if (cover) return { conf: cover.confidence!, reasons: [...(cover.reasons ?? [])] };
    const over = graded.filter((r) => r.fromSource <= b && a <= r.toSource);
    if (!over.length) return { conf: 'UNGRADED', reasons: [] };
    const conf = over.reduce<Confidence>((m, r) => minConf(m, r.confidence!), 'HIGH');
    return { conf, reasons: [...new Set(over.flatMap((r) => [...(r.reasons ?? [])]))] };
  };

  let insufficientSource = false;
  const pairs: RegradePair[] = caps.map((c, k) => {
    const a = info[k]!, b = info[k + 1]!;
    const orig = originalOf(a.s, b.s);
    const reasons = new Set(c.reasons);
    let base: Confidence;
    if (orig.conf === 'UNGRADED') { base = 'MEDIUM'; reasons.add('RG_UNGRADED_ORIGINAL'); } else base = orig.conf;
    if (!a.r || !b.r) { insufficientSource = true; reasons.add('RG_INSUFFICIENT_SOURCE'); }
    const cap = c.cap;
    return {
      fromSource: a.s, toSource: b.s, fromEventId: ids[a.s]!, toEventId: ids[b.s]!,
      originalConfidence: orig.conf, regradeCap: cap, finalConfidence: minConf(base, cap),
      originalReasons: orig.reasons, regradeReasons: [...reasons].sort(),
    };
  });
  if (info.some((x) => !x.r)) insufficientSource = true;

  const ambiguous = pairs.some((p) => p.regradeReasons.includes('RG_SIDE_OFFSET') || p.regradeReasons.includes('RG_OFFSET_TREND')
    || p.originalReasons.includes('OFFSET_BORDERLINE') || p.originalReasons.includes('ROAD_FLIP'));
  const identity: RoadIdentity = ambiguous ? 'AMBIGUOUS' : insufficientSource || !pairs.length ? 'UNKNOWN' : 'CONSISTENT';
  const counts: Record<Confidence, number> = { HIGH: 0, MEDIUM: 0, LOW: 0 };
  for (const p of pairs) counts[p.finalConfidence]++;
  const downgradedPairs = pairs.filter((p) => p.originalConfidence !== 'UNGRADED' && RANK[p.finalConfidence] < RANK[p.originalConfidence]).length;
  return { gradingVersion: REGRADE_ALGORITHM_VERSION, pairs, identity, insufficientSource, downgradedPairs, counts };
}

/** Regrade every segment of a stored match. Segments are separated by recording gaps, so inner edges get R6. */
export function regradeMatch(segments: readonly StoredSegment[], readings: readonly RegradeReading[]): MatchRegrade {
  const out = segments.map((seg, i) => regradeSegment(seg, readings, { gapBefore: i > 0, gapAfter: i < segments.length - 1 }));
  const identity: RoadIdentity = out.some((s) => s.identity === 'AMBIGUOUS') ? 'AMBIGUOUS'
    : !out.length || out.some((s) => s.identity === 'UNKNOWN') ? 'UNKNOWN' : 'CONSISTENT';
  return { gradingVersion: REGRADE_ALGORITHM_VERSION, segments: out, identity, downgradedPairs: out.reduce((n, s) => n + s.downgradedPairs, 0) };
}
