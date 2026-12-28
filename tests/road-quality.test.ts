import { beforeAll, describe, expect, it } from 'vitest';
import type { RoadInput, RoadPointOut } from '../src/modules/project-lifecycle/road-quality';

/** Rules around Google Roads snapToRoads (pure): input filter, splits, window joins and grading. No network, no database. */
let q: typeof import('../src/modules/project-lifecycle/road-quality');
let v: typeof import('../src/modules/project-lifecycle/route-verify.service');
beforeAll(async () => {
  process.env.JWT_ACCESS_SECRET = 'test-secret-test-secret-test-secret-123';
  q = await import('../src/modules/project-lifecycle/road-quality');
  v = await import('../src/modules/project-lifecycle/route-verify.service');
});

const T0 = Date.parse('2026-12-20T05:00:00Z');
const M = 1 / 111_195; // one metre of latitude in degrees
/** Reading `n` metres north and `e` metres east of the origin, `s` seconds after the start. */
const r = (n: number, s: number, x: Partial<RoadInput> & { e?: number } = {}): RoadInput => {
  const { e = 0, ...rest } = x;
  return { eventId: `e${n}-${s}`, lat: 10 + n * M, lng: 78 + (e * M) / Math.cos((10 * Math.PI) / 180), accuracy: 10, capturedAt: new Date(T0 + s * 1000), ...rest };
};
const out = (n: number, src: number, e = 0): RoadPointOut => { const p = r(n, 0, { e }); return [p.lat, p.lng, src]; };
const line = (count: number, step = 200) => Array.from({ length: count }, (_, i) => r(i * step, i * 30));

describe('input filter', () => {
  it('keeps moderate accuracy, leaves out very poor and repeated readings, counts each', () => {
    const p = q.prepareInputs([r(0, 0), r(100, 10, { accuracy: 80 }), r(200, 20, { accuracy: 150 }), r(300, 30), r(300, 40), r(400, 50)]);
    expect(p.points.map((x) => x.accuracy)).toEqual([10, 80, 10, 10]);
    expect(p.skipped).toEqual({ lowAccuracy: 1, repeated: 1, spike: 0 });
  });
  it('drops an out-and-back reading only when it is clearly the worse one; a real U-turn stays', () => {
    expect(q.prepareInputs([r(0, 0), r(50, 10, { e: 200, accuracy: 60 }), r(100, 20)]).skipped.spike).toBe(1);
    expect(q.prepareInputs([r(0, 0), r(200, 10), r(5, 20)]).skipped.spike).toBe(0);
  });
  it('does not change the readings it was given', () => {
    const input = [r(0, 0), r(0, 10), r(100, 20)];
    const copy = structuredClone(input);
    q.prepareInputs(input);
    expect(input).toEqual(copy);
  });
  it('splits at a time gap and at a hole over 1 km; never joins them', () => {
    const s = q.splitForRoads([r(0, 0), r(100, 30), r(200, 700), r(300, 730), r(1500, 760), r(1600, 790)], 300_000);
    expect(s.segments.map((x) => x.length)).toEqual([2, 2, 2]);
    expect([s.timeGaps, s.distanceHoles]).toEqual([1, 1]);
  });
});

describe('window joins', () => {
  const snap = (start: number, count: number, e = 0) => ({
    start,
    snapped: Array.from({ length: count }, (_, i) => [{ lat: out((start + i) * 200, 0, e)[0], lng: out(0, 0, e)[1], originalIndex: i }, ...(i < count - 1 ? [{ lat: out((start + i) * 200 + 100, 0)[0], lng: out(0, 0, e + 30)[1], originalIndex: null }] : [])]).flat(),
  });
  it('keeps the interpolated road on both sides of the join (it used to be cut to a straight line)', () => {
    const pts = v.stitch([snap(0, 100), snap(95, 20)], 5);
    expect(pts.filter((p) => p[2] >= 0).map((p) => p[2])).toEqual(Array.from({ length: 115 }, (_, i) => i));
    expect(pts.filter((p) => p[2] === -1)).toHaveLength(114); // one road vertex between every pair, the join included
  });
  it('reports a reading that two windows placed on different roads', () => {
    const conflicts = new Set<number>();
    v.stitch([snap(0, 100), snap(95, 20, 60)], 5, conflicts);
    expect(conflicts.size).toBe(1);
  });
  it('100 points = one request, 101 = two', () => {
    expect(v.roadsBatches(Array.from({ length: 100 }))).toHaveLength(1);
    expect(v.roadsBatches(Array.from({ length: 101 })).map((b) => [b.start, b.items.length])).toEqual([[0, 100], [95, 6]]);
  });
});

describe('grading', () => {
  const grade = (src: RoadInput[], pts: RoadPointOut[], o = {}) => q.assessLegs(src, pts, o).runs.map((x) => [x.confidence, ...x.reasons]);
  const straight = (n: number, e = 0) => Array.from({ length: n }, (_, i) => out(i * 200, i, e));
  it('close to the readings, same direction = HIGH; neighbours are merged; distance and offsets are measured', () => {
    const a = q.assessLegs(line(4).map((x) => ({ ...x, speed: 8, bearing: 2 })), straight(4, 6));
    expect(a.runs).toHaveLength(1);
    expect(a.runs[0]).toMatchObject({ confidence: 'HIGH', fromSource: 0, toSource: 3, reasons: [] });
    expect(a.runs[0]!.distanceM).toBeGreaterThan(595);
    expect(a.offsetMedianM).toBeCloseTo(6, 0);
  });
  it('offset is judged against the reported accuracy', () => {
    expect(grade(line(3), straight(3, 30))).toEqual([['MEDIUM', 'OFFSET_BORDERLINE']]);
    expect(grade(line(3), straight(3, 60))).toEqual([['LOW', 'OFFSET_ABOVE_ACCURACY']]);
  });
  it('opposite direction (bearing) = LOW, but a bearing at walking speed is ignored', () => {
    expect(grade(line(3).map((x) => ({ ...x, speed: 10, bearing: 180 })), straight(3))).toEqual([['LOW', 'DIRECTION_MISMATCH']]);
    expect(grade(line(3).map((x) => ({ ...x, speed: 1, bearing: 180 })), straight(3))).toEqual([['HIGH']]);
    expect(grade(line(3).map((x) => ({ ...x, speed: null, bearing: null })), straight(3))).toEqual([['HIGH']]);
  });
  it('one reading on a parallel road between two on the same road = LOW', () => {
    expect(grade(line(3), straight(3), { places: ['main', 'service', 'main'] })).toEqual([['LOW', 'ROAD_FLIP']]);
    expect(grade(line(3), straight(3), { places: ['a', 'b', 'c'] })).toEqual([['HIGH']]); // ordinary travel along a road
  });
  it('poor accuracy, long detour, impossible speed, unmatched reading and window conflict = LOW', () => {
    expect(grade(line(2).map((x) => ({ ...x, accuracy: 80 })), straight(2))[0]).toContain('POOR_ACCURACY');
    expect(grade(line(2), [out(0, 0), out(100, -1, 400), out(200, 1)])[0]).toContain('DETOUR_TOO_LONG');
    expect(grade([r(0, 0), r(900, 10)], [out(0, 0), out(900, 1)])[0]).toContain('IMPLAUSIBLE_SPEED');
    expect(grade(line(3), [out(0, 0), out(400, 2)])[0]).toContain('UNMATCHED_READING');
    expect(grade(line(3), straight(3), { conflicts: new Set([1]) })[0]).toContain('BATCH_CONFLICT');
  });
  it('readings over 300 m apart are at most MEDIUM', () => {
    expect(grade([r(0, 0), r(500, 60)], [out(0, 0), out(500, 1)])).toEqual([['MEDIUM', 'SPARSE_READINGS']]);
  });
  it('only the doubtful part is LOW; nothing matched = no pieces', () => {
    const src = line(5); src[4] = { ...src[4]!, accuracy: 90 };
    expect(grade(src, straight(5)).map((x) => x[0])).toEqual(['HIGH', 'LOW']);
    expect(q.assessLegs(src, [])).toEqual({ runs: [], matchedInputs: 0, offsetMedianM: null, offsetMaxM: null });
  });
});
