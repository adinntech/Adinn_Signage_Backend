import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

// Google Routes / OSRM are mocked: no network, no database.
type Maps = typeof import('../src/modules/allocation/allocation.maps');
type Route = typeof import('../src/modules/allocation/allocation.route');
let maps: Maps;
let route: Route;

const A = { lat: 13.0827, lng: 80.2707 }; // start
const S1 = { lat: 12.9, lng: 80.2 };
const S2 = { lat: 12.8, lng: 80.1 };
const S3 = { lat: 12.7, lng: 80.0 };

beforeAll(async () => {
  process.env.NODE_ENV = 'test';
  process.env.MONGODB_URI = 'mongodb://127.0.0.1:1/unused';
  process.env.JWT_ACCESS_SECRET = 'test-secret-test-secret-test-secret-123';
  process.env.GOOGLE_MAPS_API_KEY = 'test-key';
  process.env.ROUTING_URL = '';
  process.env.GEOCODER_URL = '';
  maps = await import('../src/modules/allocation/allocation.maps');
  route = await import('../src/modules/allocation/allocation.route');
});
afterEach(() => vi.unstubAllGlobals());

const googleOk = (distanceMeters: number, legs: number[], order = [0, 1]) => ({
  ok: true,
  status: 200,
  json: async () => ({ routes: [{ distanceMeters, duration: '3600s', polyline: { encodedPolyline: '_p~iF~ps|U_ulLnnqC_mqNvxq`@' }, optimizedIntermediateWaypointIndex: order, legs: legs.map((m) => ({ distanceMeters: m, duration: '600s' })) }] }),
});

describe('Google road trip', () => {
  it('takes the total and the legs from Google, never from adding start-to-shop distances', async () => {
    const fetchMock = vi.fn(async () => googleOk(50_000, [20_000, 10_000, 20_000]));
    vi.stubGlobal('fetch', fetchMock);
    const { trip, issue } = await maps.roadTripResult([A, S1, S2]);
    expect(issue).toBeNull();
    expect(trip!.source).toBe('GOOGLE');
    expect(trip!.km).toBe(50);
    expect(trip!.legs.map((l) => l.km)).toEqual([20, 10, 20]);
    // Round trip by default: destination is the start point.
    const body = JSON.parse((fetchMock.mock.calls[0] as unknown as [string, { body: string }])[1].body);
    expect(body.origin.location.latLng.latitude).toBe(A.lat);
    expect(body.destination.location.latLng.latitude).toBe(A.lat);
    expect(body.intermediates).toHaveLength(2);
  });

  it('one way: ends at the last stop; custom end point: ends there', async () => {
    const fetchMock = vi.fn(async () => googleOk(30_000, [20_000, 10_000]));
    vi.stubGlobal('fetch', fetchMock);
    await maps.roadTripResult([A, S1, S2], { returnTrip: false });
    let body = JSON.parse((fetchMock.mock.calls[0] as unknown as [string, { body: string }])[1].body);
    expect(body.destination.location.latLng.latitude).toBe(S2.lat);
    expect(body.intermediates).toHaveLength(1);
    await maps.roadTripResult([A, S1, S2], { end: S3 });
    body = JSON.parse((fetchMock.mock.calls[1] as unknown as [string, { body: string }])[1].body);
    expect(body.destination.location.latLng.latitude).toBe(S3.lat);
    expect(body.intermediates).toHaveLength(2);
  });

  it('shows Google’s reason when the key or quota fails, and does not make up a distance', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 429, json: async () => ({ error: { status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded' } }) })));
    const { trip, issue } = await maps.roadTripResult([A, S1, S2]);
    expect(trip).toBeNull();
    expect(issue).toContain('429');
    expect(issue).toContain('Quota exceeded');
  });

  it('planRoute labels a failed road lookup as ESTIMATE with a warning', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network down'); }));
    const sites = [S1, S2].map((p, i) => ({ _id: i, siteCode: `S${i}`, ...p }));
    const r = await route.planRoute(A, sites, 8);
    expect(r.roadDistance).toBe(false);
    expect(r.days[0]!.source).toBe('ESTIMATE');
    expect(r.days[0]!.provider).toBeNull();
    expect(r.warning).toMatch(/ESTIMATE/);
    expect(r.warning).toMatch(/network down/);
  });

  it('planRoute with Google: ROAD source, real leg km per stop, return leg', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => googleOk(50_000, [20_000, 10_000, 20_000], [1, 0])));
    const sites = [S1, S2].map((p, i) => ({ _id: i, siteCode: `S${i}`, ...p }));
    const r = await route.planRoute(A, sites, 8);
    expect(r.roadDistance).toBe(true);
    expect(r.warning).toBeNull();
    const d = r.days[0]!;
    expect(d.provider).toBe('GOOGLE');
    expect(d.km).toBe(50);
    expect(d.stops.map((s) => s.id)).toEqual([1, 0]); // Google's optimised order
    expect(d.stops.map((s) => s.legKm)).toEqual([20, 10]);
    expect(d.returnLeg!.km).toBe(20);
  });
});
