import { beforeAll, describe, expect, it } from 'vitest';
import type { RoadInput, RoadPointOut } from '../src/modules/project-lifecycle/road-quality';

/**
 * Phase 3A: road discrimination scenarios (pure; no network, no database, synthetic coordinates around an arbitrary origin).
 * Highway vs service road, four-way junction branches, turns, U-turn, ramps, flyover / ground road, poor GPS, gaps.
 * A "snapped" path stands in for what Google Roads could answer; nothing here calls Google.
 */
let q: typeof import('../src/modules/project-lifecycle/road-quality');
beforeAll(async () => {
  process.env.JWT_ACCESS_SECRET = 'test-secret-test-secret-test-secret-123';
  q = await import('../src/modules/project-lifecycle/road-quality');
});

const T0 = Date.parse('2026-12-20T05:00:00Z');
const M = 1 / 111_195; // one metre of latitude in degrees
const COS = Math.cos((10 * Math.PI) / 180);
type X = Partial<RoadInput> & { e?: number };
/** Reading `n` m north and `e` m east of a synthetic origin, `s` seconds after the start. */
const r = (n: number, s: number, x: X = {}): RoadInput => {
  const { e = 0, ...rest } = x;
  return { eventId: `e${n}-${e}-${s}`, lat: 10 + n * M, lng: 78 + (e * M) / COS, accuracy: 6, capturedAt: new Date(T0 + s * 1000), ...rest };
};
const snap = (n: number, src: number, e = 0): RoadPointOut => [10 + n * M, 78 + (e * M) / COS, src];
const grades = (runs: { confidence: string }[]) => runs.map((x) => x.confidence);
const reasons = (runs: { reasons: string[] }[]) => [...new Set(runs.flatMap((x) => x.reasons))];
const moving = { speed: 14, bearing: 0 }; // about 50 km/h, heading north

describe('Scenario A: highway vs parallel service road', () => {
  // Highway centre line at e=0, service road 18 m east (inside the 40 m snap tolerance).
  const onService = Array.from({ length: 6 }, (_, i) => r(i * 140, i * 10, { e: 18, ...moving }));
  it('readings steadily beside the snapped highway (same side, accurate) are not HIGH: MEDIUM / OFFSET_BORDERLINE', () => {
    const g = q.assessLegs(onService, onService.map((_, i) => snap(i * 140, i, 0)));
    expect(grades(g.runs)).toEqual(['MEDIUM']);
    expect(reasons(g.runs)).toContain('OFFSET_BORDERLINE');
    expect(g.runs[0]!.distanceM).toBeGreaterThan(600); // distance is unchanged (MEDIUM still counts)
  });
  it('the same readings snapped to the service road itself stay HIGH', () => {
    const g = q.assessLegs(onService, onService.map((_, i) => snap(i * 140, i, 18)));
    expect(grades(g.runs)).toEqual(['HIGH']);
  });
  it('normal GPS scatter on both sides of the right road stays HIGH (no false parallel-road flag)', () => {
    const scatter = Array.from({ length: 6 }, (_, i) => r(i * 140, i * 10, { e: i % 2 ? 13 : -13, ...moving }));
    const g = q.assessLegs(scatter, scatter.map((_, i) => snap(i * 140, i, 0)));
    expect(grades(g.runs)).toEqual(['HIGH']);
  });
  it('only two readings beside the road is not enough evidence (needs SIDE_OFFSET_MIN_READINGS in a row)', () => {
    const pts = [r(0, 0, moving), r(140, 10, { e: 18, ...moving }), r(280, 20, { e: 18, ...moving }), r(420, 30, moving), r(560, 40, moving)];
    const g = q.assessLegs(pts, pts.map((_, i) => snap(i * 140, i, 0)));
    expect(grades(g.runs)).toEqual(['HIGH']);
  });
  it('poor accuracy readings are not used as side-offset evidence (they cannot tell the two roads apart)', () => {
    const poor = onService.map((p) => ({ ...p, accuracy: 30 }));
    const g = q.assessLegs(poor, poor.map((_, i) => snap(i * 140, i, 0)));
    expect(reasons(g.runs)).not.toContain('ROAD_FLIP');
    expect(grades(g.runs)).not.toContain('LOW');
  });
  it('short excursion (2-3 readings within 60 s) to another road and back to the same road = LOW / ROAD_FLIP', () => {
    const pts = Array.from({ length: 7 }, (_, i) => r(i * 140, i * 10, moving));
    const places = ['HWY', 'HWY', 'SVC', 'SVC', 'SVC', 'HWY', 'HWY'];
    const g = q.assessLegs(pts, pts.map((_, i) => snap(i * 140, i, 0)), { places });
    expect(grades(g.runs)).toContain('LOW');
    expect(reasons(g.runs.filter((x) => x.confidence === 'LOW'))).toContain('ROAD_FLIP');
    expect(grades(g.runs)[0]).toBe('HIGH'); // only the doubtful part is LOW
  });
  it('a longer stay on the other road (4 readings) or a slow one (over 60 s, e.g. a stop) is a real road change, not a flip', () => {
    const pts = Array.from({ length: 8 }, (_, i) => r(i * 140, i * 10, moving));
    const four = q.assessLegs(pts, pts.map((_, i) => snap(i * 140, i, 0)), { places: ['HWY', 'HWY', 'SVC', 'SVC', 'SVC', 'SVC', 'HWY', 'HWY'] });
    expect(reasons(four.runs)).not.toContain('ROAD_FLIP');
    const slow = [r(0, 0, moving), r(140, 10, moving), r(280, 20, moving), r(420, 200, moving), r(560, 210, moving), r(700, 220, moving)];
    const g = q.assessLegs(slow, slow.map((_, i) => snap(i * 140, i, 0)), { places: ['HWY', 'HWY', 'SVC', 'SVC', 'HWY', 'HWY'] });
    expect(reasons(g.runs)).not.toContain('ROAD_FLIP');
  });
});

describe('Scenario B: four-way junction (approach from the south, heading north)', () => {
  const approach = [r(-300, 0, moving), r(-150, 10, moving), r(0, 20, moving)];
  const branch = (dir: 'N' | 'E' | 'W' | 'S') => {
    const step = (k: number): [number, number] => (dir === 'N' ? [k * 150, 0] : dir === 'E' ? [0, k * 150] : dir === 'W' ? [0, -k * 150] : [-k * 150, 8]);
    const bearing = { N: 0, E: 90, W: 270, S: 180 }[dir];
    return [1, 2, 3].map((k) => { const [n, e] = step(k); return r(n, 20 + k * 10, { e, speed: 14, bearing }); });
  };
  it('U-turn, back south: kept; the readings after the turn are clean; the turning point itself may be graded LOW (conservative)', () => {
    const pts = [...approach, ...branch('S')];
    const g = q.assessLegs(pts, pts.map((p, i) => [p.lat, p.lng, i] as RoadPointOut));
    expect(g.matchedInputs).toBe(6);
    // Existing DIRECTION_MISMATCH rule: at the apex the phone's bearing (still north) differs from the path heading across the turn.
    // That pair is shown as uncertain, never as another road. Everything after the turn is consistent.
    const afterTurn = g.runs.filter((x) => x.fromSource >= 3);
    expect(afterTurn.length).toBeGreaterThan(0);
    expect(reasons(afterTurn)).not.toContain('DIRECTION_MISMATCH');
    expect(grades(g.runs.filter((x) => x.toSource <= 2))).toEqual(['HIGH']); // the approach is untouched
  });
  for (const [dir, label] of [['N', 'straight north'], ['E', 'right turn, east'], ['W', 'left turn, west']] as const) {
    it(`${label}: snapped to the branch the readings took = no direction / offset flag`, () => {
      const pts = [...approach, ...branch(dir)];
      const path = pts.map((p, i) => [p.lat, p.lng, i] as RoadPointOut);
      const g = q.assessLegs(pts, path);
      expect(g.matchedInputs).toBe(6);
      expect(reasons(g.runs)).not.toContain('DIRECTION_MISMATCH');
      expect(reasons(g.runs)).not.toContain('OFFSET_ABOVE_ACCURACY');
    });
  }
  it('right turn snapped to the straight-on branch is caught (offset / direction), never HIGH', () => {
    const pts = [...approach, ...branch('E')];
    const wrong = pts.map((p, i) => (i < 3 ? ([p.lat, p.lng, i] as RoadPointOut) : snap((i - 2) * 150, i, 0))); // drawn north instead of east
    const g = q.assessLegs(pts, wrong);
    const after = g.runs.filter((x) => x.fromSource >= 2);
    expect(grades(after)).toEqual(['LOW']);
    expect(reasons(after).some((x) => x === 'DIRECTION_MISMATCH' || x === 'OFFSET_ABOVE_ACCURACY')).toBe(true);
  });
  it('a single reading never decides the branch: one stray reading on a side road between two on the main road = ROAD_FLIP', () => {
    const pts = [r(0, 0, moving), r(140, 10, moving), r(280, 20, moving)];
    const g = q.assessLegs(pts, pts.map((_, i) => snap(i * 140, i, 0)), { places: ['MAIN', 'SIDE', 'MAIN'] });
    expect(grades(g.runs)).toEqual(['LOW']);
    expect(reasons(g.runs)).toContain('ROAD_FLIP');
  });
  it('a real U-turn with normal accuracy is kept by the input filter (not removed as a spike)', () => {
    expect(q.prepareInputs([r(0, 0), r(200, 10), r(5, 20)]).skipped.spike).toBe(0);
  });
});

describe('Scenario E: highway entry and exit ramps', () => {
  it('leaving the highway onto a ramp and not coming back is a road change, not a flip', () => {
    const pts = Array.from({ length: 7 }, (_, i) => r(i * 140, i * 10, { e: i > 3 ? (i - 3) * 25 : 0, speed: 14, bearing: i > 3 ? 10 : 0 }));
    const g = q.assessLegs(pts, pts.map((p, i) => [p.lat, p.lng, i] as RoadPointOut), { places: ['HWY', 'HWY', 'HWY', 'HWY', 'RAMP', 'RAMP', 'RAMP'] });
    expect(reasons(g.runs)).not.toContain('ROAD_FLIP');
    expect(grades(g.runs)).toEqual(['HIGH']);
  });
  it('joining the highway from a ramp is a road change, not a flip', () => {
    const pts = Array.from({ length: 6 }, (_, i) => r(i * 140, i * 10, moving));
    const g = q.assessLegs(pts, pts.map((_, i) => snap(i * 140, i, 0)), { places: ['RAMP', 'RAMP', 'HWY', 'HWY', 'HWY', 'HWY'] });
    expect(reasons(g.runs)).not.toContain('ROAD_FLIP');
  });
});

describe('Scenario D: flyover vs ground road (same position, different road)', () => {
  it('readings switching between the flyover and the road below for 1-3 readings = LOW / ROAD_FLIP (level cannot be proven)', () => {
    const pts = Array.from({ length: 6 }, (_, i) => r(i * 140, i * 10, moving));
    const g = q.assessLegs(pts, pts.map((_, i) => snap(i * 140, i, 0)), { places: ['FLY', 'FLY', 'GROUND', 'GROUND', 'FLY', 'FLY'] });
    expect(reasons(g.runs.filter((x) => x.confidence === 'LOW'))).toContain('ROAD_FLIP');
  });
  it('the reading has no altitude field: road level is not part of the input', () => {
    const keys = Object.keys(r(0, 0, moving));
    expect(keys).not.toContain('altitude');
  });
});

describe('Scenario C: lane level', () => {
  it('grading output carries no lane: lane identification is not produced (LANE_LEVEL_UNAVAILABLE)', () => {
    const pts = Array.from({ length: 4 }, (_, i) => r(i * 140, i * 10, moving));
    const g = q.assessLegs(pts, pts.map((_, i) => snap(i * 140, i, 0)));
    for (const run of g.runs) expect(Object.keys(run).sort()).toEqual(['confidence', 'distanceM', 'end', 'fromSource', 'reasons', 'start', 'toSource']);
  });
});

describe('Scenario F: poor GPS, gaps, stationary', () => {
  it('poor accuracy (50-100 m) is sent but graded LOW; worse than 100 m is not sent', () => {
    const p = q.prepareInputs([r(0, 0), r(140, 10, { accuracy: 80 }), r(280, 20, { accuracy: 150 }), r(420, 30)]);
    expect(p.skipped.lowAccuracy).toBe(1);
    const g = q.assessLegs(p.points, p.points.map((x, i) => [x.lat, x.lng, i] as RoadPointOut));
    expect(reasons(g.runs)).toContain('POOR_ACCURACY');
    expect(grades(g.runs)).toEqual(['LOW']);
  });
  it('a GPS jump (one clearly worse reading out and back) is left out', () => {
    expect(q.prepareInputs([r(0, 0), r(50, 10, { e: 200, accuracy: 60 }), r(100, 20)]).skipped.spike).toBe(1);
  });
  it('a missing GPS stretch (time gap) splits the path; the two sides are never joined', () => {
    const s = q.splitForRoads([r(0, 0), r(140, 10), r(280, 900), r(420, 910)], 300_000);
    expect(s.segments.map((x) => x.length)).toEqual([2, 2]);
    expect(s.timeGaps).toBe(1);
  });
  it('a bearing at walking speed (or missing speed / bearing) never causes a direction flag', () => {
    const pts = [r(0, 0, { speed: 1, bearing: 180 }), r(140, 10, {}), r(280, 20, { bearing: 180 })];
    const g = q.assessLegs(pts, pts.map((_, i) => snap(i * 140, i, 0)));
    expect(reasons(g.runs)).not.toContain('DIRECTION_MISMATCH');
  });
});

describe('Phase 3A thresholds are documented constants (evidence rules, not business thresholds)', () => {
  it('values', () => {
    expect([q.SIDE_OFFSET_MIN_M, q.SIDE_OFFSET_MAX_ACCURACY_M, q.SIDE_OFFSET_MIN_READINGS, q.SHORT_FLIP_MAX_READINGS, q.SHORT_FLIP_MAX_MS]).toEqual([12, 15, 3, 3, 60_000]);
    expect(q.ROADS_INPUT_MAX_ACCURACY_M).toBe(100); // unchanged
  });
});
