// Trip chaining: areas that lie on the same road are done in ONE run (start point, area, area, ..., start point) instead of one round trip
// each. The planner groups shops into areas first (costing.cluster.ts); this file decides which areas share a run. Pure functions (no
// database, no Google): the planner prices a candidate run with its own cost rules and passes that price in as `price`.
import { haversineKm, nearestOrder, roadKm, type LatLng } from '../allocation/allocation.geo';

export interface ChainArea {
  key: string;
  shops: number;
  /** The shops that have a map position. */
  pts: LatLng[];
}

const r1 = (n: number) => Math.round(n * 10) / 10;
/** Most areas whose every visiting order is tried; above it the nearest area is taken next. */
const TRY_ALL_UP_TO = 6;

/** Km of one run through the areas in this order: start point, every shop of the first area (nearest next), the next area, ..., back to the start point. */
function runOf(origin: LatLng, ordered: ChainArea[]) {
  let at = origin;
  let km = 0;
  const stops: LatLng[] = [];
  for (const a of ordered) {
    for (const p of nearestOrder(at, a.pts)) {
      km += roadKm(at, p);
      at = p;
      stops.push(p);
    }
  }
  km += roadKm(at, origin);
  return { km, stops };
}

function permutations<T>(list: T[]): T[][] {
  if (list.length <= 1) return [list];
  return list.flatMap((x, i) => permutations([...list.slice(0, i), ...list.slice(i + 1)]).map((rest) => [x, ...rest]));
}

/**
 * The shortest way through several areas in one run. Few areas: every order is tried. Many: the area whose nearest shop is closest to
 * where the team stands is taken next. Km are straight line x 1.25 (the planner replaces them with Google road km when it can).
 */
export function chainRoute(origin: LatLng, areas: ChainArea[]) {
  const located = areas.filter((a) => a.pts.length > 0);
  if (located.length <= TRY_ALL_UP_TO) {
    let best: { order: ChainArea[]; km: number; stops: LatLng[] } | null = null;
    for (const order of permutations(located)) {
      const r = runOf(origin, order);
      if (!best || r.km < best.km - 1e-9) best = { order, ...r };
    }
    const b = best ?? { order: [], km: 0, stops: [] };
    return { order: b.order.map((a) => a.key), km: r1(b.km), stops: b.stops };
  }
  const left = [...located];
  const order: ChainArea[] = [];
  let at = origin;
  while (left.length) {
    let bi = 0;
    let bd = Infinity;
    left.forEach((a, i) => {
      const d = Math.min(...a.pts.map((p) => haversineKm(at, p)));
      if (d < bd) { bd = d; bi = i; }
    });
    const [a] = left.splice(bi, 1) as [ChainArea];
    order.push(a);
    at = nearestOrder(at, a.pts).at(-1) ?? at;
  }
  const r = runOf(origin, order);
  return { order: order.map((a) => a.key), km: r1(r.km), stops: r.stops };
}

/** Rupees by which a preferred join (the areas of one district) may save less than another join and still be taken first: "about the same cost". */
export const PREFER_BAND = 50;

/** What the planner says a candidate run costs: its in-house cost, its field days, and whether it is allowed at all (fits the recce window, no new approval needed). */
export interface RunPrice { cost: number; days: number; ok: boolean }
export interface Run<T extends ChainArea> { members: T[]; cost: number; /** What the same areas cost when each goes alone. */ baseline: number }

/** Up to this many areas EVERY way of grouping them into runs is tried (the best one is taken); above it the savings merge below. 6 areas = 203 groupings. */
const TRY_ALL_GROUPINGS_UP_TO = 6;

/**
 * Best fit. Few areas: every way to group them into runs is tried and the cheapest grouping is taken, so a run is made only when it is part of
 * the cheapest whole plan (a greedy pairing can miss a better grouping). A run counts when it is allowed, lasts at most `maxDays` field days and
 * costs at least `minSaving` rupees less than its areas apart. `prefer` (the areas of ONE district) takes PREFER_BAND rupees off such a run when
 * grouping are compared, so a district is one trip and the next district another when the cost is about the same. Many areas: see `savingsMerge`.
 */
export function mergeRuns<T extends ChainArea & { baseline: number }>(areas: T[], price: (members: T[]) => RunPrice | null, maxDays: number, minSaving = 1, prefer?: (members: T[]) => boolean): Run<T>[] {
  if (areas.length > TRY_ALL_GROUPINGS_UP_TO) return savingsMerge(areas, price, maxDays, minSaving, prefer);
  const n = areas.length;
  const alone = (a: T): Run<T> => ({ members: [a], cost: a.baseline, baseline: a.baseline });
  // Every set of two or more areas is priced once; it is usable when it saves enough against its areas apart.
  const usable = new Map<number, Run<T>>();
  for (let mask = 1; mask < 1 << n; mask++) {
    const members = areas.filter((_, i) => mask & (1 << i));
    if (members.length < 2) continue;
    const apart = members.reduce((a, m) => a + m.baseline, 0);
    const p = price(members);
    if (!p || !p.ok || p.days > maxDays || apart - p.cost < minSaving) continue;
    usable.set(mask, { members, cost: p.cost, baseline: apart });
  }
  const rank = (r: Run<T>) => r.cost - (r.members.length > 1 && prefer?.(r.members) ? PREFER_BAND : 0);
  const memo = new Map<number, { total: number; runs: Run<T>[] }>();
  /** The cheapest grouping of the areas in `left` (a bit mask): the lowest one goes alone or with some of the others in a usable run. */
  const solve = (left: number): { total: number; runs: Run<T>[] } => {
    if (!left) return { total: 0, runs: [] };
    const hit = memo.get(left);
    if (hit) return hit;
    const low = left & -left;
    const first = areas[Math.log2(low)]!;
    const rest = solve(left & ~low);
    let best = { total: rest.total + first.baseline, runs: [...rest.runs, alone(first)] };
    for (const [mask, run] of usable) {
      if (!(mask & low) || (mask & left) !== mask) continue;
      const others = solve(left & ~mask);
      const total = others.total + rank(run);
      if (total < best.total - 1e-9) best = { total, runs: [...others.runs, run] };
    }
    memo.set(left, best);
    return best;
  };
  // In the order of the first area of each run, so the trips are numbered the same way every time.
  return solve((1 << n) - 1).runs.sort((a, b) => areas.indexOf(a.members[0]!) - areas.indexOf(b.members[0]!));
}

/**
 * Savings merge (many areas). Every area starts as a run of its own at its `baseline` cost (what the plan says today: the cheaper of in-house and the best
 * vendor). Again and again the two runs whose joint run saves the most are joined, while the joint run is allowed, lasts at most `maxDays`
 * field days and saves at least `minSaving` rupees against the two apart. So a far area is done together with the area beside it only when
 * that is really cheaper, and a vendor area joins the team's run only when the extra km cost less than the vendor.
 * `prefer` marks the joins that are done first when they save nearly as much as the best one (within PREFER_BAND rupees): the planner
 * prefers the areas of ONE district, so a district is one trip and the next district is another when the cost is about the same.
 */
function savingsMerge<T extends ChainArea & { baseline: number }>(areas: T[], price: (members: T[]) => RunPrice | null, maxDays: number, minSaving = 1, prefer?: (members: T[]) => boolean): Run<T>[] {
  let runs: Run<T>[] = areas.map((a) => ({ members: [a], cost: a.baseline, baseline: a.baseline }));
  for (let guard = 0; guard < areas.length; guard++) {
    let best: { i: number; j: number; run: Run<T>; saving: number; rank: number } | null = null;
    for (let i = 0; i < runs.length; i++) {
      for (let j = i + 1; j < runs.length; j++) {
        const members = [...runs[i]!.members, ...runs[j]!.members];
        const p = price(members);
        if (!p || !p.ok || p.days > maxDays) continue;
        const saving = runs[i]!.cost + runs[j]!.cost - p.cost;
        // The saving must be real. Only the ORDER of the candidates is helped by `prefer`: a preferred join wins when it saves nearly as much.
        const rank = saving + (prefer?.(members) ? PREFER_BAND : 0);
        if (saving >= minSaving && (!best || rank > best.rank)) best = { i, j, saving, rank, run: { members, cost: p.cost, baseline: runs[i]!.baseline + runs[j]!.baseline } };
      }
    }
    if (!best) break;
    runs = [...runs.filter((_, k) => k !== best!.i && k !== best!.j), best.run];
  }
  return runs;
}
