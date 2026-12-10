import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

// Google Routes is replaced by a fake: no network, no database. The key only has to exist so the Google branch is taken.
let computeRoadPath: typeof import('../src/modules/costing/costing.service').computeRoadPath;
let cachedRoadPath: typeof import('../src/modules/costing/costing.service').cachedRoadPath;

type Body = { origin: { location: { latLng: { latitude: number } } }; destination: { location: { latLng: { latitude: number } } }; intermediates: unknown[]; optimizeWaypointOrder: boolean };
const calls: Body[] = [];

beforeAll(async () => {
  process.env.GOOGLE_MAPS_API_KEY = 'test-key';
  ({ computeRoadPath, cachedRoadPath } = await import('../src/modules/costing/costing.service'));
});
afterEach(() => { calls.length = 0; vi.unstubAllGlobals(); });

/** Each Google answer: one leg per stop plus the leg to the end, 1 km and 2 minutes each. */
function fakeGoogle() {
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body: string }) => {
    const b = JSON.parse(init.body) as Body;
    calls.push(b);
    const legs = b.intermediates.length + 1;
    return new Response(JSON.stringify({ routes: [{ distanceMeters: legs * 1000, duration: `${legs * 120}s`, polyline: { encodedPolyline: '_p~iF~ps|U_ulLnnqC' }, legs: Array.from({ length: legs }, (_, i) => ({ distanceMeters: 1000, duration: '120s', endLocation: { latLng: { latitude: 10 + i / 100, longitude: 78 } } })) }] }), { status: 200 });
  }));
}
const pt = (i: number) => ({ lat: 9 + i / 1000, lng: 78 + i / 1000 });

describe('road path (Google, two-wheeler)', () => {
  it('asks for the stops in the given order and comes back to the start', async () => {
    fakeGoogle();
    const r = await computeRoadPath([pt(0), pt(1), pt(2), pt(3)]);
    expect(r.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.optimizeWaypointOrder).toBe(false);
    expect(calls[0]!.origin.location.latLng.latitude).toBe(pt(0).lat);
    expect(calls[0]!.destination.location.latLng.latitude).toBe(pt(0).lat);
    expect(calls[0]!.intermediates).toHaveLength(3);
    if (r.ok) { expect(r.provider).toBe('GOOGLE'); expect(r.mode).toBe('TWO_WHEELER'); expect(r.km).toBe(4); expect(r.legs).toHaveLength(4); }
  });

  it('splits a route of more than 25 stops into pieces that join end to end', async () => {
    fakeGoogle();
    const points = Array.from({ length: 31 }, (_, i) => pt(i)); // start + 30 stops
    const r = await computeRoadPath(points);
    expect(r.ok).toBe(true);
    expect(calls.length).toBeGreaterThan(1);
    expect(calls.every((c) => c.intermediates.length <= 25)).toBe(true);
    // The pieces chain: each starts where the one before ended, and the last ends at the start point.
    for (let i = 1; i < calls.length; i++) expect(calls[i]!.origin.location.latLng.latitude).toBe(calls[i - 1]!.destination.location.latLng.latitude);
    expect(calls[calls.length - 1]!.destination.location.latLng.latitude).toBe(pt(0).lat);
    if (r.ok) expect(r.legs).toHaveLength(31); // 30 stops + the way back
  });

  it('says why when Google refuses, and never invents a line', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: { status: 'PERMISSION_DENIED', message: 'key blocked' } }), { status: 403 })));
    const r = await computeRoadPath([pt(0), pt(1)]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.issue).toMatch(/403.*PERMISSION_DENIED.*key blocked/);
  });

  it('sends a stop by its written address, like Google Maps, and the start by position', async () => {
    fakeGoogle();
    await computeRoadPath([pt(0), { ...pt(1), address: '26, 3rd St, Madurai 625011' }, pt(2)]);
    const body = calls[0] as unknown as { origin: Record<string, unknown>; intermediates: Record<string, unknown>[] };
    expect(body.origin).toHaveProperty('location');
    expect(body.intermediates[0]).toEqual({ address: '26, 3rd St, Madurai 625011' });
    expect(body.intermediates[1]).toHaveProperty('location');
  });

  it('returns where Google placed each stop, and asks for the detailed road line', async () => {
    fakeGoogle();
    const r = await computeRoadPath([pt(0), { ...pt(1), address: '4286, Villapuram Colony, Madurai 625012' }, pt(2)]);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.legs[0]!.to).toEqual({ lat: 10, lng: 78 });      // the stop given by address, as Google placed it
      expect(r.legs[1]!.to).toEqual({ lat: 10.01, lng: 78 });
    }
    expect(JSON.stringify(calls[0])).toContain('"polylineQuality":"HIGH_QUALITY"');
  });

  it('asks again with the stored positions when Google cannot place a written address', async () => {
    const seen: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_u: string, init: { body: string }) => {
      seen.push(init.body);
      if (init.body.includes('"address"')) return new Response(JSON.stringify({ error: { status: 'INVALID_ARGUMENT', message: 'cannot geocode' } }), { status: 400 });
      return new Response(JSON.stringify({ routes: [{ distanceMeters: 2000, duration: '240s', legs: [{ distanceMeters: 1000, duration: '120s' }, { distanceMeters: 1000, duration: '120s' }] }] }), { status: 200 });
    }));
    const r = await computeRoadPath([pt(0), { ...pt(1), address: 'zzz nowhere' }]);
    expect(seen).toHaveLength(2);
    expect(seen[1]).not.toContain('"address"');
    expect(r.ok).toBe(true);
  });

  it('asks Google only once for the same route (paid calls)', async () => {
    fakeGoogle();
    const pts = [pt(100), pt(101), pt(102)];
    await cachedRoadPath(pts);
    await cachedRoadPath(pts);
    expect(calls).toHaveLength(1);
  });
});
