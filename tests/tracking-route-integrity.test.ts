import { describe, expect, it } from 'vitest';
import { routeOf } from '../src/modules/project-lifecycle/tracking.service';
import { timelineOf, type TPoint } from '../src/modules/project-lifecycle/timeline';

// F14 (2026-12-24): verification of the CURRENT route / distance rules. Nothing here changes the official calculation; tests marked
// "current behaviour" document a known effect that needs a separate approval to change.
const T0 = Date.UTC(2026, 11, 24, 4, 0);
type F = TPoint & { eventId: string; captureReason?: string };
const P = (min: number, dLatM: number, acc = 10, captureReason?: string, dLngM = 0): F => ({
  eventId: `e${min}_${dLatM}_${dLngM}`, capturedAt: new Date(T0 + min * 60_000), lat: 9.9 + dLatM / 111_320, lng: 78.1 + dLngM / 109_600, accuracy: acc, captureReason,
});

describe('F14 route and distance integrity (current rules)', () => {
  it('moving points: distance = sum of legs, walked in capture order whatever the arrival order', () => {
    const pts = [P(0, 0), P(1, 500), P(2, 1000)];
    const a = routeOf(pts); const b = routeOf([pts[2]!, pts[0]!, pts[1]!]);
    expect(Math.abs(a.distanceM - 1000)).toBeLessThan(2);
    expect(b.distanceM).toBe(a.distanceM);
  });

  it('idempotent: the same fixes twice (a duplicate upload) give the same distance', () => {
    const pts = [P(0, 0), P(1, 500), P(2, 1000)];
    expect(routeOf([...pts, ...pts]).distanceM).toBe(routeOf(pts).distanceM);
    expect(routeOf([...pts, ...pts]).skippedBy.duplicate).toBe(3);
  });

  it('poor accuracy and impossible jumps are left out of the distance', () => {
    const r = routeOf([P(0, 0), P(1, 300, 500), P(2, 50_000), P(3, 400)]);
    expect(r.skippedBy.poorAccuracy).toBe(1);
    expect(r.skippedBy.jump).toBe(1);
    expect(Math.abs(r.distanceM - 400)).toBeLessThan(2);
  });

  it('v2 STAY_UPDATE points at a stop: the cleaned timeline counts 0 travel; the raw route distance counts their drift (current behaviour)', () => {
    // 2 h at one place, a STAY_UPDATE every 10 min drifting within 20 m (v2 radius 25 m)
    const stay = Array.from({ length: 13 }, (_, i) => P(i * 10, i % 2 ? 18 : 0, 10, i ? 'STAY_UPDATE' : undefined));
    const t = timelineOf(stay, { sessionId: 'S', radiusM: 25 });
    expect(t.summary.travelDistanceM).toBe(0);
    expect(t.episodes).toHaveLength(1);
    const raw = routeOf(stay).distanceM;
    expect(raw).toBeGreaterThan(200); // 12 legs x 18 m of drift: what a change would remove (needs approval)
  });

  it('unknown gaps are never travel in the cleaned timeline; the raw route still joins them (current behaviour)', () => {
    const pts = [P(0, 0), P(1, 30), P(90, 3000), P(91, 3030)];
    const t = timelineOf(pts, { sessionId: 'S', radiusM: 25 });
    expect(t.intervals.some((i) => i.kind === 'UNKNOWN')).toBe(true);
    expect(t.summary.travelDistanceM).toBeLessThan(100);
    expect(Math.round(routeOf(pts).distanceM)).toBeGreaterThan(3000);
  });

  it('historical v1 (50 m) vs v2 (25 m): a 40 m pair is one stay under v1, travel under v2', () => {
    const pts = [P(0, 0), P(5, 0), P(10, 40), P(15, 40), P(20, 40)];
    const v1 = timelineOf(pts, { sessionId: 'S', radiusM: 50 });
    const v2 = timelineOf(pts, { sessionId: 'S', radiusM: 25 });
    expect(v1.episodes).toHaveLength(1);
    expect(v2.episodes.length === 1 && v2.episodes[0]!.points === pts.length).toBe(false);
  });

  it('timeline is idempotent for duplicated / reordered input', () => {
    const pts = [P(0, 0), P(10, 5), P(20, 800), P(30, 1600)];
    const a = timelineOf(pts, { sessionId: 'S', radiusM: 25 }).summary;
    const b = timelineOf([...pts].reverse(), { sessionId: 'S', radiusM: 25 }).summary;
    expect(b.travelDistanceM).toBe(a.travelDistanceM);
  });
});
