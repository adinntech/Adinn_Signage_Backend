import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

// Google is replaced by a fake: no network, no database. The key only has to exist so the Google branch is taken.
let findPlace: typeof import('../src/modules/costing/costing.service').findPlace;

beforeAll(async () => {
  process.env.GOOGLE_MAPS_API_KEY = 'test-key';
  ({ findPlace } = await import('../src/modules/costing/costing.service'));
});
afterEach(() => vi.unstubAllGlobals());

const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });

describe('Find place (Google Maps search first)', () => {
  it('finds a business name the way the Google Maps search box does', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      calls.push(url);
      return json({ places: [{ displayName: { text: 'Adinn Advertising Services Limited, Factory' }, formattedAddress: 'Thodaneri, Tamil Nadu 625402', location: { latitude: 9.9948625, longitude: 78.0393906 } }] });
    }));
    const r = await findPlace({ address: 'Adinn Advertising Services Limited, Factory' });
    expect(r).toMatchObject({ lat: 9.9948625, lng: 78.0393906, exact: true });
    expect((r as { label?: string }).label).toContain('Thodaneri');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('places.googleapis.com');
  });

  it('ignores a pin outside India', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => (url.includes('places.googleapis.com')
      ? json({ places: [{ displayName: { text: 'Adinn' }, formattedAddress: 'London', location: { latitude: 51.5, longitude: -0.12 } }] })
      : json({ status: 'OK', results: [{ geometry: { location: { lat: 9.93, lng: 78.1 }, location_type: 'ROOFTOP' }, types: [] }] }))));
    const r = await findPlace({ address: 'Adinn, Madurai' });
    expect(r.lat).toBe(9.93); // from the address lookup, not the London place
  });

  it('falls back to address geocoding when Google Places refuses', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => (url.includes('places.googleapis.com')
      ? json({ error: { status: 'PERMISSION_DENIED' } }, 403)
      : json({ status: 'OK', results: [{ geometry: { location: { lat: 9.9164, lng: 78.0938 }, location_type: 'ROOFTOP' }, types: [] }] }))));
    const r = await findPlace({ address: '29,2A, 1st Cross Street, Bypass Rd, Kalavasal, Madurai 625003' });
    expect(r).toMatchObject({ lat: 9.9164, lng: 78.0938 });
  });
});

describe('Locating a shop by its name and address', () => {
  let geocode: typeof import('../src/modules/allocation/allocation.maps').geocode;
  beforeAll(async () => { ({ geocode } = await import('../src/modules/allocation/allocation.maps')); });

  const wrongBuilding = { status: 'OK', results: [{ geometry: { location: { lat: 9.9204, lng: 78.0934 }, location_type: 'ROOFTOP' }, types: [] }] }; // a similar street number, ~500 m away
  const ask = { name: 'Unlimited Fashion Store', address: 'Unlimited Fashion Store - Ponmeni, Madurai, 81A, Room, No 78/3A, Bypass Rd, Ponmeni, Madurai 625016', district: 'MADURAI' };

  it("uses the shop's own Google listing when the address lookup lands on a wrong building", async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => (url.includes('places.googleapis.com')
      ? json({ places: [{ displayName: { text: 'Unlimited Fashion Store' }, formattedAddress: 'Bypass Rd, Ponmeni', location: { latitude: 9.9245, longitude: 78.0941 } }] })
      : json(wrongBuilding))));
    expect(await geocode(ask)).toEqual({ lat: 9.9245, lng: 78.0941, quality: 'ADDRESS' });
  });

  it('ignores a same-named business far away (more than 30 km)', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => (url.includes('places.googleapis.com')
      ? json({ places: [{ displayName: { text: 'Unlimited Fashion Store' }, formattedAddress: 'Chennai', location: { latitude: 13.08, longitude: 80.27 } }] })
      : json(wrongBuilding))));
    expect(await geocode(ask)).toMatchObject({ lat: 9.9204, lng: 78.0934 });
  });

  it('does not call Places when no shop name is given (street addresses stay on the cheaper lookup)', async () => {
    const seen: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => { seen.push(url); return json(wrongBuilding); }));
    await geocode({ address: ask.address, district: ask.district });
    expect(seen.some((u) => u.includes('places.googleapis.com'))).toBe(false);
  });
});
