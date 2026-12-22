import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

// Real Google provider code path with a MOCKED fetch (no network, no billable request, no database).
// Proves: HIGH_QUALITY per-leg polylines, recorded order, no optimisation, batching without duplicated / missing legs,
// failure handling (403, 429, timeout, invalid body), the daily budget under concurrency, and that no key reaches any answer.

const KEY = 'test-key-not-real-0123456789';
let rr: typeof import('../src/modules/project-lifecycle/road-route');
let envRef: Record<string, unknown>;
const realFetch = globalThis.fetch;

beforeAll(async () => {
  process.env.NODE_ENV = 'test';
  process.env.MONGODB_URI = 'mongodb://127.0.0.1:1/unused';
  process.env.JWT_ACCESS_SECRET = 'test-secret-test-secret-test-secret-123';
  envRef = (await import('../src/config/env')).env as unknown as Record<string, unknown>;
  rr = await import('../src/modules/project-lifecycle/road-route');
});
afterEach(() => { globalThis.fetch = realFetch; rr.setRoadProviderForTests(null); rr.resetRoadUsageForTests(); envRef.TRACKING_ROAD_ROUTE_DAILY_BUDGET = 300; envRef.TRACKING_ROAD_ROUTE_MAX_REQUESTS = 20; });

/** Google polyline encoder (test only) for [lat, lng] pairs. */
function encode(path: [number, number][]) {
  let la = 0, ln = 0, out = '';
  const enc = (v: number) => { v = v < 0 ? ~(v << 1) : v << 1; let s = ''; while (v >= 0x20) { s += String.fromCharCode((0x20 | (v & 0x1f)) + 63); v >>= 5; } return s + String.fromCharCode(v + 63); };
  for (const [a, b] of path) { const x = Math.round(a * 1e5), y = Math.round(b * 1e5); out += enc(x - la) + enc(y - ln); la = x; ln = y; }
  return out;
}
const t0 = Date.parse('2026-12-15T04:00:00Z');
// A straight chain of points 600 m apart, 10 minutes apart (all ROUTABLE).
const chain = (n: number) => Array.from({ length: n }, (_, i) => ({ lat: 9.9 + i * 0.0054, lng: 78.1, capturedAt: new Date(t0 + i * 10 * 60_000) }));
type Req = { url: string; headers: Record<string, string>; body: { origin: { location: { latLng: { latitude: number } } }; destination: unknown; intermediates: { location: { latLng: { latitude: number } } }[]; travelMode: string; polylineQuality: string; optimizeWaypointOrder?: unknown } };

function mockGoogle(handler: (req: Req) => { status: number; json?: unknown } | Promise<{ status: number; json?: unknown }>) {
  const seen: Req[] = [];
  globalThis.fetch = (async (url: string, init: { headers: Record<string, string>; body: string }) => {
    if (!String(url).includes('routes.googleapis.com')) throw new Error('unexpected host');
    const req = { url: String(url), headers: init.headers, body: JSON.parse(init.body) } as Req;
    seen.push(req);
    const r = await handler(req);
    return new Response(JSON.stringify(r.json ?? {}), { status: r.status });
  }) as typeof fetch;
  return seen;
}
/** Answers every leg with a bent two-vertex-plus path (so it is not a straight line). */
const okLegs = (req: Req) => {
  const lats = [req.body.origin.location.latLng.latitude, ...req.body.intermediates.map((i) => i.location.latLng.latitude), (req.body.destination as Req['body']['origin']).location.latLng.latitude];
  const legs = lats.slice(1).map((b, i) => { const a = lats[i]!; const dist = Math.round(Math.abs(b - a) * 111_000 * 1.3); return { distanceMeters: dist, polyline: { encodedPolyline: encode([[a, 78.1], [(a + b) / 2, 78.1006], [b, 78.1]]) } }; });
  return { status: 200, json: { routes: [{ legs }] } };
};

describe('Google road provider (mocked fetch)', () => {
  it('HIGH_QUALITY, TWO_WHEELER, recorded order, no optimisation, key only in the header, per-leg path decoded', async () => {
    envRef.GOOGLE_MAPS_API_KEY = KEY;
    const seen = mockGoogle(okLegs);
    const pts = chain(4);
    const r = await rr.buildRoadRoute('k1', pts, rr.ROAD_MODE);
    expect(seen).toHaveLength(1);
    const q = seen[0]!;
    expect(q.url).toBe('https://routes.googleapis.com/directions/v2:computeRoutes');
    expect(q.body.polylineQuality).toBe('HIGH_QUALITY');
    expect(q.body.travelMode).toBe('TWO_WHEELER');
    expect(q.body.optimizeWaypointOrder).toBeUndefined();
    expect(q.headers['X-Goog-FieldMask']).toContain('routes.legs.polyline.encodedPolyline');
    expect(q.body.origin.location.latLng.latitude).toBeCloseTo(pts[0]!.lat, 6);
    expect(q.body.intermediates.map((i) => i.location.latLng.latitude)).toEqual([pts[1]!.lat, pts[2]!.lat]);
    expect(JSON.stringify(q.body)).not.toContain(KEY);
    expect(r.segments.map((s) => s.kind)).toEqual(['ROAD', 'ROAD', 'ROAD']);
    r.segments.forEach((s, i) => { expect(s.path!.length).toBe(3); expect(s.from.lat).toBe(pts[i]!.lat); expect(s.to.lat).toBe(pts[i + 1]!.lat); expect(s.path![0]![0]).toBeCloseTo(pts[i]!.lat, 4); });
    expect(JSON.stringify(r)).not.toContain(KEY);
  });

  it('long journey: 30 points = 2 windows sharing one point, every pair has exactly one leg (no duplicate, none missing)', async () => {
    envRef.GOOGLE_MAPS_API_KEY = KEY;
    const seen = mockGoogle(okLegs);
    const pts = chain(30);
    const r = await rr.buildRoadRoute('k2', pts, rr.ROAD_MODE);
    expect(seen).toHaveLength(2);
    expect(r.requests).toBe(2);
    expect(seen[0]!.body.intermediates).toHaveLength(23); // 25 points = origin + 23 + destination
    expect(r.segments).toHaveLength(29);
    expect(r.segments.every((s) => s.kind === 'ROAD')).toBe(true);
    r.segments.forEach((s, i) => { expect(+s.fromAt).toBe(+pts[i]!.capturedAt); expect(+s.toAt).toBe(+pts[i + 1]!.capturedAt); });
  });

  it('failures: 403, 429, invalid body, timeout -> sanitized issue, GPS pairs stay unresolved, one request only (no retry loop)', async () => {
    envRef.GOOGLE_MAPS_API_KEY = KEY;
    for (const [status, json, expected] of [[403, { error: { status: 'PERMISSION_DENIED', message: `key ${KEY} blocked` } }, '403 PERMISSION_DENIED'], [429, { error: { status: 'RESOURCE_EXHAUSTED' } }, '429 RESOURCE_EXHAUSTED']] as const) {
      const seen = mockGoogle(() => ({ status, json }));
      const r = await rr.buildRoadRoute(`f${status}`, chain(30), rr.ROAD_MODE);
      expect(seen).toHaveLength(1);
      expect(r.issue).toContain(expected);
      expect(JSON.stringify(r)).not.toContain(KEY);
      expect(r.segments.every((s) => s.kind === 'UNRESOLVED' && s.reason !== null)).toBe(true);
      expect(r.notRequested).toBe(1);
    }
    const bad = mockGoogle(() => ({ status: 200, json: { routes: [] } }));
    const inv = await rr.buildRoadRoute('inv', chain(3), rr.ROAD_MODE);
    expect(bad).toHaveLength(1);
    expect(inv.segments.every((s) => s.kind === 'UNRESOLVED' && s.reason === 'NO_ROAD_FOUND')).toBe(true);
    globalThis.fetch = (async () => { throw new DOMException('timeout', 'TimeoutError'); }) as typeof fetch;
    const to = await rr.buildRoadRoute('to', chain(3), rr.ROAD_MODE);
    expect(to.issue).toBeTruthy();
    expect(to.segments.every((s) => s.kind === 'UNRESOLVED')).toBe(true);
  });

  it('Phase 2 classification: 503 and network errors get ONE bounded retry; 429 is QUOTA_EXCEEDED and never retried', async () => {
    envRef.GOOGLE_MAPS_API_KEY = KEY;
    envRef.TRACKING_ROAD_ROUTE_RETRY_DELAY_MS = 0;
    let n = 0;
    const seen = mockGoogle((req) => (n++ === 0 ? { status: 503, json: { error: { status: 'UNAVAILABLE' } } } : okLegs(req)));
    const a = await rr.buildRoadRoute('p2-503', chain(3), rr.ROAD_MODE);
    expect(seen).toHaveLength(2);
    expect([a.retries, a.issueCode, a.requests]).toEqual([1, null, 2]);
    expect(a.segments.every((s) => s.state === 'CONFIRMED')).toBe(true);
    const q = mockGoogle(() => ({ status: 429, json: { error: { status: 'RESOURCE_EXHAUSTED' } } }));
    const b = await rr.buildRoadRoute('p2-429', chain(3), rr.ROAD_MODE);
    expect(q).toHaveLength(1);
    expect([b.retries, b.issueCode]).toEqual([0, 'QUOTA_EXCEEDED']);
    expect(b.segments.every((s) => s.state === 'FAILED')).toBe(true);
    let calls = 0;
    globalThis.fetch = (async () => { calls++; throw new TypeError('fetch failed'); }) as typeof fetch;
    const c = await rr.buildRoadRoute('p2-net', chain(3), rr.ROAD_MODE);
    expect(calls).toBe(2); // 1 + TRACKING_ROAD_ROUTE_RETRIES (default 1)
    expect([c.issueCode, c.issue]).toEqual(['NETWORK', 'Road service unreachable']);
    expect(JSON.stringify(c)).not.toContain(KEY);
  });

  it('daily budget cannot be bypassed by concurrent requests (check and count happen before any await)', async () => {
    envRef.GOOGLE_MAPS_API_KEY = KEY;
    envRef.TRACKING_ROAD_ROUTE_DAILY_BUDGET = 3;
    const seen = mockGoogle(async (req) => { await new Promise((r) => setTimeout(r, 20)); return okLegs(req); });
    const rs = await Promise.all(Array.from({ length: 8 }, (_, i) => rr.buildRoadRoute(`c${i}`, chain(3), rr.ROAD_MODE)));
    expect(seen).toHaveLength(3);
    expect(rs.filter((r) => r.issue === 'DAILY_BUDGET_REACHED')).toHaveLength(5);
    expect(rr.roadUsage().requests).toBe(3);
  });

  it('the same request in flight is shared (one Google call), nothing is kept afterwards', async () => {
    envRef.GOOGLE_MAPS_API_KEY = KEY;
    const seen = mockGoogle(async (req) => { await new Promise((r) => setTimeout(r, 20)); return okLegs(req); });
    await Promise.all([rr.buildRoadRoute('same', chain(3), rr.ROAD_MODE), rr.buildRoadRoute('same', chain(3), rr.ROAD_MODE)]);
    expect(seen).toHaveLength(1);
    await rr.buildRoadRoute('same', chain(3), rr.ROAD_MODE);
    expect(seen).toHaveLength(2); // not cached
  });

  it('pair rule precedence: journey > whole-session plan; Both = journey TWO_WHEELER, rest DRIVE', () => {
    const p = (m: number) => ({ lat: 0, lng: 0, capturedAt: new Date(t0 + m * 60_000) });
    const jr = [{ from: new Date(t0), to: new Date(t0 + 30 * 60_000) }];
    const now = new Date(t0 + 999 * 60_000);
    const assumed = rr.travelPairRule(jr, now, { mode: 'TWO_WHEELER', basis: 'ASSUMED', from: new Date(t0), to: null });
    expect(assumed(p(5), p(15))).toEqual({ mode: 'TWO_WHEELER', basis: 'JOURNEY' }); // a confirmed journey outranks the assumption
    expect(assumed(p(60), p(70))).toEqual({ mode: 'TWO_WHEELER', basis: 'ASSUMED' });
    const both = rr.travelPairRule(jr, now, { mode: 'DRIVE', basis: 'PUBLIC_TRANSPORT_ESTIMATE', from: new Date(t0), to: null });
    expect(both(p(60), p(70))).toEqual({ mode: 'DRIVE', basis: 'PUBLIC_TRANSPORT_ESTIMATE' });
    expect(rr.travelPairRule([], now)(p(5), p(15))).toBeNull(); // no basis at all = sampled GPS
  });

  it('windows never mix travel modes: mode change splits the run, shared boundary point, no duplicated / missing leg', async () => {
    envRef.GOOGLE_MAPS_API_KEY = KEY;
    const seen = mockGoogle(okLegs);
    const pts = chain(20);
    const rule: import('../src/modules/project-lifecycle/road-route').TravelPairRule = (_a, b) => (+b.capturedAt <= +pts[10]!.capturedAt ? { mode: 'TWO_WHEELER', basis: 'JOURNEY' } : { mode: 'DRIVE', basis: 'PUBLIC_TRANSPORT_ESTIMATE' });
    const r = await rr.buildRoadRoute('mix', pts, 'TWO_WHEELER', rule);
    expect(seen.map((q) => q.body.travelMode)).toEqual(['TWO_WHEELER', 'DRIVE']);
    expect(seen[0]!.body.intermediates).toHaveLength(9);
    expect(seen[1]!.body.intermediates).toHaveLength(8);
    expect(r.segments).toHaveLength(19);
    expect(r.segments.every((s) => s.kind === 'ROAD')).toBe(true);
    expect(r.segments.slice(0, 10).every((s) => s.basis === 'JOURNEY' && s.mode === 'TWO_WHEELER')).toBe(true);
    expect(r.segments.slice(10).every((s) => s.basis === 'PUBLIC_TRANSPORT_ESTIMATE' && s.mode === 'DRIVE')).toBe(true);
  });

  it('a road for another place (train corridor / off-road snap, invalid coordinates, detour) is NOT drawn: unresolved with a reason', async () => {
    envRef.GOOGLE_MAPS_API_KEY = KEY;
    const pts = chain(3);
    // 1) starts 5 km away from the recorded point
    mockGoogle((req) => { const r = okLegs(req); (r.json.routes[0]!.legs as { polyline: { encodedPolyline: string } }[]).forEach((l) => { l.polyline.encodedPolyline = encode([[pts[0]!.lat + 0.05, 78.1], [pts[1]!.lat + 0.05, 78.1]]); }); return r; });
    const far = await rr.buildRoadRoute('snap', pts, 'TWO_WHEELER');
    expect(far.segments.every((s) => s.kind === 'UNRESOLVED' && s.reason === 'SNAP_TOO_FAR' && s.path === null && s.confidence === 'REJECTED')).toBe(true);
    // 2) absurd detour
    mockGoogle((req) => { const r = okLegs(req); (r.json.routes[0]!.legs as { distanceMeters: number }[]).forEach((l) => { l.distanceMeters *= 40; }); return r; });
    const detour = await rr.buildRoadRoute('detour', pts, 'TWO_WHEELER');
    expect(detour.segments.every((s) => s.kind === 'UNRESOLVED' && s.reason === 'IMPLAUSIBLE')).toBe(true);
    // 3) invalid coordinates in the encoded path
    mockGoogle((req) => { const r = okLegs(req); (r.json.routes[0]!.legs as { polyline: { encodedPolyline: string } }[]).forEach((l) => { l.polyline.encodedPolyline = '~~~~~~~~~~~~'; }); return r; });
    const junk = await rr.buildRoadRoute('junk', pts, 'TWO_WHEELER');
    expect(junk.segments.every((s) => s.kind === 'UNRESOLVED')).toBe(true);
  });

  /** Provider answers whose road starts / ends `snapM` metres (north) from the recorded points. */
  const snapped = (snapM: number) => (req: Req) => {
    const r = okLegs(req);
    const lats = [req.body.origin.location.latLng.latitude, ...req.body.intermediates.map((i) => i.location.latLng.latitude), (req.body.destination as Req['body']['origin']).location.latLng.latitude];
    (r.json.routes[0]!.legs as { polyline: { encodedPolyline: string } }[]).forEach((l, i) => { const a = lats[i]!, b = lats[i + 1]!; l.polyline.encodedPolyline = encode([[a + snapM / 111_320, 78.1], [(a + b) / 2, 78.1006], [b + snapM / 111_320, 78.1]]); });
    return r;
  };
  const withAcc = (n: number, acc: number) => chain(n).map((p) => ({ ...p, accuracy: acc }));

  it.each([
    // [gps accuracy m, snap m, expected confidence, kind]
    [10, 15, 'HIGH', 'ROAD'],        // good GPS, road right at the point
    [20, 30, 'ACCEPTABLE', 'ROAD'],  // ~20 m GPS: tolerance 40 m
    [50, 30, 'HIGH', 'ROAD'],        // ~50 m GPS: tolerance 100 m
    [50, 90, 'ACCEPTABLE', 'ROAD'],
    [20, 120, 'LOW', 'ROAD'],        // 100-150 m away from a good fix: kept but labelled LOW
    [100, 190, 'LOW', 'ROAD'],       // low accuracy GPS, still inside the hard maximum
    [20, 250, 'REJECTED', 'UNRESOLVED'], // above the accepted maximum
    [300, 250, 'REJECTED', 'UNRESOLVED'], // poor GPS never widens the hard maximum
    [20, 3000, 'REJECTED', 'UNRESOLVED'], // rural / no nearby road: the provider found a road kilometres away
  ] as const)('snap validation: accuracy %i m, snap %i m -> %s', async (acc, snap, conf, kind) => {
    envRef.GOOGLE_MAPS_API_KEY = KEY;
    mockGoogle(snapped(snap));
    const r = await rr.buildRoadRoute(`snap-${acc}-${snap}`, withAcc(3, acc), 'TWO_WHEELER');
    for (const s of r.segments) {
      expect(s.kind).toBe(kind);
      expect(s.confidence).toBe(conf);
      expect(s.snapStartM).toBeGreaterThanOrEqual(Math.max(0, snap - 8));
      expect(s.snapToleranceM).toBe(rr.snapTolerance(acc));
      if (kind === 'UNRESOLVED') { expect(s.path).toBeNull(); expect(s.reason).toBe('SNAP_TOO_FAR'); }
    }
  });

  it('tolerance model: 2 x accuracy, minimum 40 m, normal maximum 150 m, hard maximum 200 m', () => {
    expect([0, 10, 20, 50, 100, 400].map((a) => rr.snapTolerance(a))).toEqual([40, 40, 40, 100, 150, 150]);
    expect(rr.SNAP_HARD_MAX_M).toBe(200);
  });
});

// Day scope (Asia/Kolkata, END-point rule): pairs are selected BEFORE windows are built. Pure planning + mocked provider.
describe('day-scoped road reconstruction', () => {
  const at = (ist: string) => new Date(`${ist}:00+05:30`);
  /** Moving points 600 m apart at the given IST times; `same` repeats the previous place (stationary pair). */
  const track = (times: (string | { t: string; same: true })[]) => { let n = -1; return times.map((x) => { const same = typeof x !== 'string'; if (!same) n++; return { lat: 9.9 + n * 0.0054, lng: 78.1, capturedAt: at(same ? x.t : x) }; }); };
  /** One day = `runs` separate 2-point rides, 40 min apart (each ride = one window, each break = one GPS gap). */
  const rides = (day: string, runs: number) => Array.from({ length: runs }, (_, i) => { const m = i * 50; const f = (v: number) => `${day}T${String(6 + Math.floor(v / 60)).padStart(2, '0')}:${String(v % 60).padStart(2, '0')}`; return [f(m), f(m + 10)]; }).flat();
  const spy = () => { const seen: { pts: { capturedAt: Date }[]; mode: string }[] = []; rr.setRoadProviderForTests(async (w, mode) => { seen.push({ pts: w, mode }); return w.slice(1).map((b, i) => ({ distanceM: 800, path: [[w[i]!.lat, w[i]!.lng], [b.lat, b.lng]] as [number, number][] })); }); return seen; };
  const D1 = '2026-12-12', D2 = '2026-12-13', D3 = '2026-12-14';

  it('earlier days exhaust the full-session cap; a later day builds windows for that day only', async () => {
    envRef.TRACKING_ROAD_ROUTE_MAX_REQUESTS = 10;
    const pts = track([...rides(D1, 8), ...rides(D2, 6), ...rides(D3, 3)]);
    const seen = spy();
    const full = await rr.buildRoadRoute('full', pts, rr.ROAD_MODE);
    expect(seen).toHaveLength(10);
    expect(full.notRequested).toBe(7);
    expect(full.segments.filter((s) => rr.dayKeyIST(s.toAt) === D3).every((s) => s.reason === 'NOT_REQUESTED' && s.attempted === false)).toBe(true);
    seen.length = 0;
    const day = await rr.buildRoadRoute('d3', pts, rr.ROAD_MODE, undefined, D3);
    expect(seen).toHaveLength(3);
    expect(seen.flatMap((x) => x.pts).every((p) => rr.dayKeyIST(p.capturedAt) === D3)).toBe(true);
    expect(day.segments.map((s) => s.kind)).toEqual(['ROAD', 'ROAD', 'ROAD']);
    expect(day.notRequested).toBe(0);
    expect(day.gaps).toHaveLength(3); // the night before D3 ends on D3, plus two breaks inside it; other days' gaps are not reported
  });

  it('no day = unchanged full-session plan; the day plans partition it (every pair in exactly one day)', () => {
    const pts = track([...rides(D1, 2), `${D1}T23:45`, `${D2}T00:05`, `${D2}T00:20`, ...rides(D3, 1)]);
    const full = rr.planRoad(pts);
    expect(rr.planRoad(pts, undefined, 'TWO_WHEELER', null)).toEqual(full);
    const parts = [D1, D2, D3].flatMap((d) => rr.planRoad(pts, undefined, 'TWO_WHEELER', d).pairs);
    expect(parts).toEqual(full.pairs); // same identity (index), same classification, no duplicate, none lost
  });

  it('a pair crossing IST midnight belongs once to the day of its END point, with its previous-day start as context only', async () => {
    const pts = track([`${D1}T23:30`, `${D1}T23:50`, `${D2}T00:10`, `${D2}T00:25`]);
    const seen = spy();
    const d2 = await rr.buildRoadRoute('m2', pts, rr.ROAD_MODE, undefined, D2);
    const d1 = await rr.buildRoadRoute('m1', pts, rr.ROAD_MODE, undefined, D1);
    expect(seen.map((x) => x.pts.map((p) => +p.capturedAt))).toEqual([[+pts[1]!.capturedAt, +pts[2]!.capturedAt, +pts[3]!.capturedAt], [+pts[0]!.capturedAt, +pts[1]!.capturedAt]]);
    expect(d2.segments.map((s) => [+s.fromAt, +s.toAt])).toEqual([[+pts[1]!.capturedAt, +pts[2]!.capturedAt], [+pts[2]!.capturedAt, +pts[3]!.capturedAt]]);
    expect(d1.segments).toHaveLength(1);
    // 18:30Z is IST midnight, not UTC midnight and not the machine's own day.
    expect(rr.dayKeyIST(new Date('2026-12-12T18:29:59Z'))).toBe(D1);
    expect(rr.dayKeyIST(new Date('2026-12-12T18:30:00Z'))).toBe(D2);
  });

  it('a day with no movement, only gaps or no data makes zero provider calls', async () => {
    const pts = track([...rides(D1, 1), `${D2}T09:00`, { t: `${D2}T09:10`, same: true }, `${D2}T11:00`, `${D3}T11:00`]);
    const seen = spy();
    const idle = await rr.buildRoadRoute('z1', pts, rr.ROAD_MODE, undefined, D2);
    expect(idle.segments.map((s) => s.kind)).toEqual(['STATIONARY']);
    expect(idle.gaps).toHaveLength(2);
    const gapOnly = await rr.buildRoadRoute('z2', pts, rr.ROAD_MODE, undefined, D3);
    expect(gapOnly.segments).toEqual([]);
    expect(gapOnly.gaps).toHaveLength(1);
    const none = await rr.buildRoadRoute('z3', pts, rr.ROAD_MODE, undefined, '2026-11-01');
    expect([none.segments.length, none.gaps.length, none.requests]).toEqual([0, 0, 0]);
    expect(seen).toHaveLength(0);
    expect(rr.roadUsage().requests).toBe(0);
  });

  it('long day: the per-build cap stays in force and the counts add up; nothing over the cap is called attempted', async () => {
    envRef.TRACKING_ROAD_ROUTE_MAX_REQUESTS = 4;
    const pts = track([...rides(D1, 3), ...rides(D2, 9)]);
    const seen = spy();
    const plan = rr.planSummary(pts, undefined, D2);
    expect(plan).toMatchObject({ eligible: 9, windows: 9, capped: 4, upperBound: 4, gaps: 9 });
    expect(seen).toHaveLength(0); // planning never calls the provider
    expect(rr.roadUsage().requests).toBe(0); // ... and never takes budget
    const r = await rr.buildRoadRoute('cap', pts, rr.ROAD_MODE, undefined, D2);
    expect(seen).toHaveLength(4);
    expect(r.segments.filter((s) => s.kind === 'ROAD')).toHaveLength(4);
    expect(r.segments.filter((s) => s.reason === 'NOT_REQUESTED' && s.attempted === false)).toHaveLength(5);
  });

  it('daily budget: the bound follows what is left, the skipped pairs say DAILY_BUDGET (not a service failure)', async () => {
    envRef.TRACKING_ROAD_ROUTE_DAILY_BUDGET = 3;
    const pts = track([...rides(D1, 2), ...rides(D2, 2)]);
    const seen = spy();
    await rr.buildRoadRoute('b1', pts, rr.ROAD_MODE, undefined, D1);
    expect(rr.planSummary(pts, undefined, D2)).toMatchObject({ windows: 2, remainingToday: 1, upperBound: 1 });
    const r = await rr.buildRoadRoute('b2', pts, rr.ROAD_MODE, undefined, D2); // another day is NOT an extra allowance
    expect(seen).toHaveLength(3);
    expect(r.issue).toBe('DAILY_BUDGET_REACHED');
    expect(r.segments.map((s) => [s.kind, s.reason, s.attempted])).toEqual([['ROAD', null, true], ['UNRESOLVED', 'DAILY_BUDGET', false]]);
  });

  it('service failure: only the sent window counts as attempted', async () => {
    const pts = track(rides(D1, 3));
    rr.setRoadProviderForTests(async () => { throw new Error('Road service answered 503'); });
    const r = await rr.buildRoadRoute('sf', pts, rr.ROAD_MODE, undefined, D1);
    expect(r.segments.map((s) => [s.reason, s.attempted])).toEqual([['SERVICE_FAILED', true], ['SERVICE_FAILED', false], ['SERVICE_FAILED', false]]);
  });

  it('two days of one session in flight together never share an answer; the same day does', async () => {
    const pts = track([...rides(D1, 1), ...rides(D2, 2)]);
    const seen = spy();
    const [a, b, c] = await Promise.all([rr.buildRoadRoute(`s|${D1}`, pts, rr.ROAD_MODE, undefined, D1), rr.buildRoadRoute(`s|${D2}`, pts, rr.ROAD_MODE, undefined, D2), rr.buildRoadRoute(`s|${D2}`, pts, rr.ROAD_MODE, undefined, D2)]);
    expect(seen).toHaveLength(3); // 1 + 2, the third call is shared
    expect(a.segments).toHaveLength(1);
    expect(b.segments).toHaveLength(2);
    expect(c).toBe(b);
  });

  it('routing modes, idle breaks, gaps and non-adjacent pairs never share a window', async () => {
    const pts = track([`${D1}T09:00`, `${D1}T09:10`, `${D1}T09:20`, `${D1}T09:30`, { t: `${D1}T09:40`, same: true }, `${D1}T09:50`, `${D1}T10:40`, `${D1}T10:50`]);
    const rule = rr.travelPairRule([{ from: at(`${D1}T09:00`), to: at(`${D1}T09:11`) }], at(`${D1}T12:00`), { mode: 'DRIVE', basis: 'PUBLIC_TRANSPORT_ESTIMATE', from: at(`${D1}T08:00`), to: at(`${D1}T12:00`) });
    const { windows, windowModes } = rr.planRoad(pts, rule, 'TWO_WHEELER', D1);
    expect(windows).toEqual([[0, 1], [1, 2, 3], [4, 5], [6, 7]]);
    expect(windowModes).toEqual(['TWO_WHEELER', 'DRIVE', 'DRIVE', 'DRIVE']);
  });
});
