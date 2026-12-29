import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  REGRADE_ALGORITHM_VERSION, regradeMatch, regradeSegment,
  type RegradeReading, type StoredRun, type StoredSegment,
} from '../src/modules/project-lifecycle/road-regrade';

// Straight north-going road along lng 78, one snapped vertex per reading every ~10 m. `e` = raw offset east in metres.
const M = 1 / 111_195;
const COS = Math.cos((10 * Math.PI) / 180);
const ID = (i: number) => `ev${i}`;
type Opt = { e?: number; accuracy?: number | null; verification?: string };
function reading(i: number, o: Opt = {}): RegradeReading {
  return { eventId: ID(i), lat: 10 + i * 10 * M, lng: 78 + ((o.e ?? 0) * M) / COS, accuracy: o.accuracy === undefined ? 6 : o.accuracy, verification: o.verification ?? 'ACCEPTED' };
}
function segment(n: number, runs?: StoredRun[]): StoredSegment {
  return {
    points: Array.from({ length: n }, (_, i) => [10 + i * 10 * M, 78, i]),
    sourceEventIds: Array.from({ length: n }, (_, i) => ID(i)),
    runs: runs ?? [{ start: 0, end: n - 1, fromSource: 0, toSource: n - 1, confidence: 'HIGH', reasons: [], distanceM: (n - 1) * 10 }],
    status: 'MATCHED',
  };
}
const readings = (n: number, f: (i: number) => Opt = () => ({})) => Array.from({ length: n }, (_, i) => reading(i, f(i)));
function deepFreeze<T>(o: T): T { if (o && typeof o === 'object') { Object.values(o).forEach(deepFreeze); Object.freeze(o); } return o; }
const RANK = { LOW: 0, MEDIUM: 1, HIGH: 2 } as const;

afterEach(() => vi.restoreAllMocks());

describe('road-regrade: clean data', () => {
  it('keeps a clean straight drive HIGH and CONSISTENT', () => {
    const out = regradeSegment(segment(8), readings(8));
    expect(out.pairs).toHaveLength(7);
    expect(out.pairs.every((p) => p.finalConfidence === 'HIGH' && p.regradeReasons.length === 0)).toBe(true);
    expect(out.identity).toBe('CONSISTENT');
    expect(out.downgradedPairs).toBe(0);
    expect(out.gradingVersion).toBe(REGRADE_ALGORITHM_VERSION);
  });
  it('small jitter under 12 m stays HIGH', () => {
    const out = regradeSegment(segment(8), readings(8, (i) => ({ e: i % 2 ? 4 : -4 })));
    expect(out.counts).toEqual({ HIGH: 7, MEDIUM: 0, LOW: 0 });
  });
});

describe('R1 same-side offset', () => {
  it('3+ accurate readings >=12 m on one side cap to MEDIUM and mark AMBIGUOUS', () => {
    const out = regradeSegment(segment(8), readings(8, (i) => (i >= 2 && i <= 5 ? { e: 15 } : {})));
    const capped = out.pairs.filter((p) => p.regradeReasons.includes('RG_SIDE_OFFSET'));
    expect(capped.map((p) => [p.fromSource, p.toSource])).toEqual([[2, 3], [3, 4], [4, 5]]);
    expect(capped.every((p) => p.finalConfidence === 'MEDIUM' && p.originalConfidence === 'HIGH')).toBe(true);
    expect(out.identity).toBe('AMBIGUOUS');
  });
  it('only 2 offset readings do not fire', () => {
    const out = regradeSegment(segment(8), readings(8, (i) => (i === 3 || i === 4 ? { e: 15 } : {})));
    expect(out.pairs.some((p) => p.regradeReasons.includes('RG_SIDE_OFFSET'))).toBe(false);
  });
  it('alternating sides do not fire', () => {
    const out = regradeSegment(segment(8), readings(8, (i) => (i >= 2 && i <= 5 ? { e: i % 2 ? 15 : -15 } : {})));
    expect(out.pairs.some((p) => p.regradeReasons.includes('RG_SIDE_OFFSET'))).toBe(false);
  });
  it('inaccurate readings (accuracy > 15) do not fire R1', () => {
    const out = regradeSegment(segment(8), readings(8, (i) => (i >= 2 && i <= 5 ? { e: 25, accuracy: 20 } : {})));
    expect(out.pairs.some((p) => p.regradeReasons.includes('RG_SIDE_OFFSET'))).toBe(false);
  });
  it('offset below the reading accuracy does not fire', () => {
    const out = regradeSegment(segment(8), readings(8, (i) => (i >= 2 && i <= 5 ? { e: 13, accuracy: 14 } : {})));
    expect(out.pairs.some((p) => p.regradeReasons.includes('RG_SIDE_OFFSET'))).toBe(false);
  });
});

describe('R2 offset trend', () => {
  it('steadily drifting offset (>=10 m over 4+ readings) on a straight road caps MEDIUM', () => {
    const out = regradeSegment(segment(8), readings(8, (i) => (i >= 1 && i <= 5 ? { e: -2 - (i - 1) * 3 } : {})));
    const t = out.pairs.filter((p) => p.regradeReasons.includes('RG_OFFSET_TREND'));
    expect(t.length).toBeGreaterThanOrEqual(3);
    expect(t.every((p) => p.finalConfidence === 'MEDIUM')).toBe(true);
    expect(out.identity).toBe('AMBIGUOUS');
  });
  it('small drift under 10 m does not fire', () => {
    const out = regradeSegment(segment(8), readings(8, (i) => (i >= 1 && i <= 5 ? { e: -1 - (i - 1) * 1.5 } : {})));
    expect(out.pairs.some((p) => p.regradeReasons.includes('RG_OFFSET_TREND'))).toBe(false);
  });
  it('does not fire when the road itself turns (heading change >= 20 deg)', () => {
    // Road turns east at vertex 3; readings stay on the snapped vertices (offset 0) except a growing pull that follows the bend.
    const pts: number[][] = [];
    for (let i = 0; i < 4; i++) pts.push([10 + i * 10 * M, 78, i]);
    for (let i = 4; i < 8; i++) pts.push([10 + 3 * 10 * M, 78 + ((i - 3) * 10 * M) / COS, i]);
    const seg: StoredSegment = { points: pts, sourceEventIds: pts.map((_, i) => ID(i)), runs: segment(8).runs, status: 'MATCHED' };
    const rs = pts.map((p, i) => ({ eventId: ID(i), lat: p[0]! + (i >= 1 && i <= 5 ? (i * 3 * M) : 0), lng: p[1]!, accuracy: 6, verification: 'ACCEPTED' }));
    const out = regradeSegment(seg, rs);
    expect(out.pairs.some((p) => p.regradeReasons.includes('RG_OFFSET_TREND'))).toBe(false);
  });
});

describe('R5 poor accuracy', () => {
  it('3 consecutive readings with accuracy > 30 cap MEDIUM', () => {
    const out = regradeSegment(segment(8), readings(8, (i) => (i >= 2 && i <= 4 ? { accuracy: 35 } : {})));
    const p = out.pairs.filter((x) => x.regradeReasons.includes('RG_POOR_ACCURACY'));
    expect(p.map((x) => x.fromSource)).toEqual([2, 3]);
    expect(p.every((x) => x.finalConfidence === 'MEDIUM')).toBe(true);
  });
  it('2 poor readings alone do not fire', () => {
    const out = regradeSegment(segment(8), readings(8, (i) => (i === 2 || i === 3 ? { accuracy: 35 } : {})));
    expect(out.counts.HIGH).toBe(7);
  });
  it('a single reading worse than 50 m makes its pairs LOW', () => {
    const out = regradeSegment(segment(8), readings(8, (i) => (i === 4 ? { accuracy: 60 } : {})));
    const low = out.pairs.filter((x) => x.finalConfidence === 'LOW');
    expect(low.map((x) => [x.fromSource, x.toSource])).toEqual([[3, 4], [4, 5]]);
    expect(low.every((x) => x.regradeReasons.includes('RG_POOR_ACCURACY_BLOCK'))).toBe(true);
  });
  it('null accuracy is neither accurate nor poor', () => {
    const out = regradeSegment(segment(6), readings(6, () => ({ accuracy: null })));
    expect(out.counts.HIGH).toBe(5);
  });
});

describe('R6 gap edges', () => {
  it('first and last pairs next to a gap are capped MEDIUM', () => {
    const out = regradeSegment(segment(6), readings(6), { gapBefore: true, gapAfter: true });
    expect(out.pairs[0]!.finalConfidence).toBe('MEDIUM');
    expect(out.pairs[4]!.finalConfidence).toBe('MEDIUM');
    expect(out.pairs[0]!.regradeReasons).toContain('RG_GAP_EDGE');
    expect(out.pairs.slice(1, 4).every((p) => p.finalConfidence === 'HIGH')).toBe(true);
  });
  it('regradeMatch applies gap edges only at inner segment boundaries', () => {
    const segA = segment(5), segB = segment(5);
    segB.sourceEventIds = segB.sourceEventIds!.map((x) => `b${x}`);
    const rs = [...readings(5), ...readings(5).map((r) => ({ ...r, eventId: `b${r.eventId}` }))];
    const out = regradeMatch([segA, segB], rs);
    expect(out.segments[0]!.pairs[0]!.finalConfidence).toBe('HIGH');
    expect(out.segments[0]!.pairs[3]!.regradeReasons).toContain('RG_GAP_EDGE');
    expect(out.segments[1]!.pairs[0]!.regradeReasons).toContain('RG_GAP_EDGE');
    expect(out.segments[1]!.pairs[3]!.finalConfidence).toBe('HIGH');
    expect(out.downgradedPairs).toBe(2);
  });
});

describe('R7 CLOCK_SUSPECT', () => {
  it('pairs touching a CLOCK_SUSPECT reading are capped MEDIUM', () => {
    const out = regradeSegment(segment(6), readings(6, (i) => (i === 2 ? { verification: 'CLOCK_SUSPECT' } : {})));
    expect(out.pairs.filter((p) => p.regradeReasons.includes('RG_CLOCK_SUSPECT')).map((p) => p.fromSource)).toEqual([1, 2]);
    expect(out.pairs[1]!.finalConfidence).toBe('MEDIUM');
  });
});

describe('monotonic protection', () => {
  it('never raises LOW or MEDIUM originals, and keeps ROAD_FLIP / BATCH_CONFLICT reasons', () => {
    const runs: StoredRun[] = [
      { fromSource: 0, toSource: 2, confidence: 'LOW', reasons: ['ROAD_FLIP'] },
      { fromSource: 2, toSource: 4, confidence: 'MEDIUM', reasons: ['BATCH_CONFLICT'] },
      { fromSource: 4, toSource: 6, confidence: 'HIGH', reasons: [] },
    ];
    const out = regradeSegment(segment(7, runs), readings(7));
    for (const p of out.pairs) {
      if (p.originalConfidence !== 'UNGRADED') expect(RANK[p.finalConfidence]).toBeLessThanOrEqual(RANK[p.originalConfidence]);
    }
    expect(out.pairs[0]!.finalConfidence).toBe('LOW');
    expect(out.pairs[0]!.originalReasons).toEqual(['ROAD_FLIP']);
    expect(out.pairs[2]!.finalConfidence).toBe('MEDIUM');
    expect(out.pairs[2]!.originalReasons).toEqual(['BATCH_CONFLICT']);
    expect(out.identity).toBe('AMBIGUOUS'); // original ROAD_FLIP
  });
  it('a LOW original stays LOW even when the regrade cap is MEDIUM', () => {
    const runs: StoredRun[] = [{ fromSource: 0, toSource: 7, confidence: 'LOW', reasons: ['OFFSET_ABOVE_ACCURACY'] }];
    const out = regradeSegment(segment(8, runs), readings(8, (i) => (i >= 2 && i <= 5 ? { e: 15 } : {})));
    expect(out.pairs.every((p) => p.finalConfidence === 'LOW')).toBe(true);
    expect(out.downgradedPairs).toBe(0);
  });
  it('original and regrade reasons stay separate; new codes are RG_-prefixed', () => {
    const runs: StoredRun[] = [{ fromSource: 0, toSource: 7, confidence: 'MEDIUM', reasons: ['OFFSET_BORDERLINE'] }];
    const out = regradeSegment(segment(8, runs), readings(8, (i) => (i === 3 ? { accuracy: 60 } : {})));
    for (const p of out.pairs) {
      expect(p.originalReasons).toEqual(['OFFSET_BORDERLINE']);
      expect(p.regradeReasons.every((r) => r.startsWith('RG_'))).toBe(true);
    }
  });
  it('ungraded v1 segments (no runs) are capped at MEDIUM, never HIGH', () => {
    const out = regradeSegment(segment(5, []), readings(5));
    expect(out.pairs.every((p) => p.originalConfidence === 'UNGRADED' && p.finalConfidence === 'MEDIUM' && p.regradeReasons.includes('RG_UNGRADED_ORIGINAL'))).toBe(true);
  });
  it('randomised inputs never produce a final above the original', () => {
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    const confs = ['HIGH', 'MEDIUM', 'LOW'] as const;
    for (let t = 0; t < 200; t++) {
      const n = 3 + Math.floor(rnd() * 10);
      const runs: StoredRun[] = [];
      for (let a = 0; a < n - 1;) { const b = Math.min(n - 1, a + 1 + Math.floor(rnd() * 3)); runs.push({ fromSource: a, toSource: b, confidence: confs[Math.floor(rnd() * 3)]!, reasons: [] }); a = b; }
      const rs = readings(n, () => ({ e: (rnd() - 0.5) * 40, accuracy: rnd() * 70, verification: rnd() < 0.1 ? 'CLOCK_SUSPECT' : 'ACCEPTED' }));
      const out = regradeSegment(segment(n, runs), rs, { gapBefore: rnd() < 0.5, gapAfter: rnd() < 0.5 });
      for (const p of out.pairs) {
        const ceiling = p.originalConfidence === 'UNGRADED' ? 'MEDIUM' : p.originalConfidence;
        expect(RANK[p.finalConfidence]).toBeLessThanOrEqual(RANK[ceiling]);
      }
    }
  });
});

describe('missing / messy input', () => {
  it('a missing raw reading keeps the original grade and makes identity UNKNOWN', () => {
    const rs = readings(6).filter((r) => r.eventId !== ID(3));
    const out = regradeSegment(segment(6), rs);
    expect(out.insufficientSource).toBe(true);
    expect(out.identity).toBe('UNKNOWN');
    const touching = out.pairs.filter((p) => p.fromSource === 3 || p.toSource === 3);
    expect(touching.every((p) => p.finalConfidence === 'HIGH' && p.regradeReasons.includes('RG_INSUFFICIENT_SOURCE'))).toBe(true);
  });
  it('out-of-order and duplicate readings: lookup by eventId, first one wins', () => {
    const rs = readings(6).reverse();
    rs.push(reading(2, { accuracy: 90 })); // later duplicate is ignored
    const out = regradeSegment(segment(6), rs);
    expect(out.counts.HIGH).toBe(5);
  });
  it('failed segment with no points gives no pairs and UNKNOWN identity', () => {
    const out = regradeSegment({ points: [], sourceEventIds: [ID(0), ID(1)], runs: [], status: 'FAILED' }, readings(2));
    expect(out.pairs).toEqual([]);
    expect(out.identity).toBe('UNKNOWN');
  });
  it('null fields do not throw', () => {
    expect(() => regradeSegment({ points: null, sourceEventIds: null, runs: null }, [])).not.toThrow();
    expect(regradeMatch([], []).identity).toBe('UNKNOWN');
  });
  it('interpolated points (sourceIndex -1) are skipped', () => {
    const seg = segment(4);
    seg.points = [seg.points![0]!, [10 + 5 * M, 78, -1], ...seg.points!.slice(1)];
    const out = regradeSegment(seg, readings(4));
    expect(out.pairs.map((p) => [p.fromSource, p.toSource])).toEqual([[0, 1], [1, 2], [2, 3]]);
  });
});

describe('purity and safety', () => {
  it('does not mutate frozen inputs and leaves them structurally identical', () => {
    const seg = segment(8, [{ fromSource: 0, toSource: 7, confidence: 'HIGH', reasons: ['X'] }]);
    const rs = readings(8, (i) => (i >= 2 && i <= 5 ? { e: 15 } : i === 6 ? { accuracy: 60 } : {}));
    const segCopy = structuredClone(seg), rsCopy = structuredClone(rs);
    deepFreeze(seg); deepFreeze(rs);
    expect(() => regradeMatch([seg], rs)).not.toThrow();
    expect(seg).toEqual(segCopy);
    expect(rs).toEqual(rsCopy);
  });
  it('result does not alias input arrays', () => {
    const seg = segment(4, [{ fromSource: 0, toSource: 3, confidence: 'HIGH', reasons: ['A'] }]);
    const out = regradeSegment(seg, readings(4));
    out.pairs[0]!.originalReasons.push('Z');
    expect(seg.runs![0]!.reasons).toEqual(['A']);
  });
  it('is deterministic', () => {
    const run = () => regradeMatch([segment(8)], readings(8, (i) => ({ e: i * 2, accuracy: 5 + i * 5 })));
    expect(run()).toEqual(run());
  });
  it('makes zero network calls', () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => { throw new Error('network not allowed'); });
    regradeMatch([segment(8), segment(6)], readings(8, (i) => ({ e: i * 3, accuracy: i * 9 })));
    expect(spy).not.toHaveBeenCalled();
  });
  it('output has no distance or petrol-claim fields', () => {
    const json = JSON.stringify(regradeMatch([segment(6)], readings(6)));
    for (const k of ['distanceM', 'lowConfidenceM', 'roadMatchedM', 'approved', 'claim', 'odometer', 'petrol', 'amount']) expect(json).not.toContain(k);
  });
  it('module source has no runtime imports and no forbidden references', () => {
    const src = readFileSync(resolve(__dirname, '../src/modules/project-lifecycle/road-regrade.ts'), 'utf8');
    expect(src).not.toMatch(/^\s*import\s/m);
    expect(src).not.toMatch(/require\(/);
    for (const bad of ['mongoose', 'fetch(', 'route-verify', 'road-quality', 'takeApiBudget', 'requestRoadMatch', 'road-match.auto', 'process.env', 'Date.now', 'Math.random']) {
      expect(src).not.toContain(bad);
    }
  });
  it('ROADS_PROCESSING_VERSION is still 2', () => {
    const src = readFileSync(resolve(__dirname, '../src/modules/project-lifecycle/route-verify.service.ts'), 'utf8');
    expect(src).toMatch(/export const ROADS_PROCESSING_VERSION = 2;/);
  });
});
