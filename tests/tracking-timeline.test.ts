import { describe, expect, it } from 'vitest';
import { timelineOf, type TPoint } from '../src/modules/project-lifecycle/timeline';

// Pure derivation tests (default thresholds: radius 50 m, accuracy <= 50 m, gap 30 min). ~0.0001 deg lat = 11 m.
const T0 = Date.UTC(2026, 11, 12, 4, 0); // 09:30 IST
const P = (min: number, dLatM: number, acc = 12, dLngM = 0): TPoint => ({ capturedAt: new Date(T0 + min * 60_000), lat: 9.9 + dLatM / 111_320, lng: 78.1 + dLngM / 109_600, accuracy: acc });
const tl = (pts: TPoint[], extra: { startedAt?: Date; endedAt?: Date } = {}) => timelineOf(pts, { sessionId: 'S1', ...extra });
const kinds = (t: ReturnType<typeof tl>) => t.intervals.map((i) => i.kind);
const noOverlap = (t: ReturnType<typeof tl>) => {
  for (let i = 1; i < t.intervals.length; i++) expect(+t.intervals[i]!.from).toBeGreaterThanOrEqual(+t.intervals[i - 1]!.to);
  const sum = t.summary.travelMs + t.summary.stationaryMs + t.summary.unknownMs;
  expect(sum).toBe(+t.summary.observedTo! - +t.summary.observedFrom!);
};

describe('tracking timeline (stationary / travel / unknown)', () => {
  it('jitter within the radius is ONE stationary episode, drawn at one place; identical coordinates too', () => {
    const t = tl([P(0, 0), P(10, 20, 15, -15), P(20, -18, 20, 10), P(30, 5), P(40, 0), P(50, 0)]);
    expect(t.episodes).toHaveLength(1);
    expect(t.episodes[0]).toMatchObject({ points: 6, durationMs: 50 * 60_000, radiusM: 50 });
    expect(kinds(t)).toEqual(['STATIONARY']);
    expect(new Set(t.path.map((p) => `${p.lat},${p.lng}`)).size).toBe(1); // no zigzag: every member at the centre
    expect(t.summary.travelDistanceM).toBe(0);
    noOverlap(t);
  });

  it('a single noisy outlier inside a stay is left out (counted), not a journey', () => {
    const t = tl([P(0, 0), P(10, 10), P(20, 400), P(30, 5), P(40, 0)]);
    expect(t.episodes).toHaveLength(1);
    expect(t.episodes[0]!.outliers).toBe(1);
    expect(kinds(t)).toEqual(['STATIONARY']);
    expect(t.path.some((p) => Math.abs(p.lat - (9.9 + 400 / 111_320)) < 1e-9)).toBe(false);
  });

  it('two points outside confirm a departure; travel, then a second stay; return to the same place = a separate episode', () => {
    const t = tl([P(0, 0), P(10, 5), P(20, 600), P(30, 1500), P(40, 1510), P(50, 1505), P(60, 800), P(70, 10), P(80, 0)]);
    expect(kinds(t)).toEqual(['STATIONARY', 'TRAVEL', 'STATIONARY', 'TRAVEL', 'STATIONARY']);
    expect(t.episodes.map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(t.episodes[0]!.id).not.toBe(t.episodes[2]!.id); // morning and evening at the same place are never merged
    const travel = t.intervals.filter((i) => i.kind === 'TRAVEL');
    expect(travel.every((i) => i.kind === 'TRAVEL' && i.distanceM > 0)).toBe(true);
    noOverlap(t);
  });

  it('slow real movement never chains into one growing stay (anchor-based); short genuine travel stays travel', () => {
    const t = tl([P(0, 0), P(10, 40), P(20, 80), P(30, 120), P(40, 160), P(50, 200)]);
    // 40 m steps: pairs may form short stays, but no stay spans more than the radius from its anchor.
    for (const e of t.episodes) expect(e.maxSpreadM).toBeLessThanOrEqual(50);
    expect(t.summary.travelDistanceM).toBeGreaterThan(0);
    const short = tl([P(0, 0), P(10, 120), P(20, 240)]);
    expect(short.episodes).toHaveLength(0);
    expect(kinds(short)).toEqual(['TRAVEL']);
  });

  it('low-quality readings never start or extend a stay', () => {
    const t = tl([P(0, 0, 120), P(10, 10, 150), P(20, 5, 180)]);
    expect(t.episodes).toHaveLength(0);
    const edge = tl([P(0, 0, 50), P(10, 10, 50)]); // accuracy equal to the limit is accepted
    expect(edge.episodes).toHaveLength(1);
  });

  it('a GPS gap is UNKNOWN, splits the stay and is never stationary time; missing time after start / before end is unknown', () => {
    const t = tl([P(0, 0), P(10, 5), P(20, 0), P(80, 0), P(90, 5)], { startedAt: new Date(T0 - 45 * 60_000), endedAt: new Date(T0 + 140 * 60_000) });
    expect(kinds(t)).toEqual(['UNKNOWN', 'STATIONARY', 'UNKNOWN', 'STATIONARY', 'UNKNOWN']);
    expect(t.episodes).toHaveLength(2);
    expect(t.summary.stationaryMs).toBe(30 * 60_000);
    expect(t.intervals.map((i) => (i.kind === 'UNKNOWN' ? i.reason : '-'))).toEqual(['NO_GPS_AFTER_START', '-', 'GPS_GAP', '-', 'NO_GPS_BEFORE_END']);
  });

  it('out-of-order input is walked in capture order; an active session never grows past the last point', () => {
    const t = tl([P(20, 0), P(0, 0), P(10, 5)]);
    expect(t.episodes[0]!.durationMs).toBe(20 * 60_000);
    expect(+t.summary.observedTo!).toBe(T0 + 20 * 60_000);
  });

  it('cross-midnight stay keeps real times (no invented midnight point)', () => {
    const late = (min: number, d: number): TPoint => ({ ...P(0, d), capturedAt: new Date(Date.UTC(2026, 11, 12, 18, 20) + min * 60_000) }); // 23:50 IST
    const t = tl([late(0, 0), late(10, 5), late(20, 0)]);
    expect(t.path.map((p) => +p.at)).toEqual([0, 10, 20].map((m) => Date.UTC(2026, 11, 12, 18, 20) + m * 60_000));
  });
});
