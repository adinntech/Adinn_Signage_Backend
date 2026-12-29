import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// The real case: "palanganatham" written correctly landed 6.8 km away (Vandiyur), because Google spells the place "Palangantham"
// and the locality check took them for two different places. Google is answered by a fake here; no database is used.
const wrong = { lat: 9.91268, lng: 78.15528 };
const right = { lat: 9.9059, lng: 78.0935 };
let maps: typeof import('../src/modules/allocation/allocation.maps');

beforeAll(async () => {
  process.env.NODE_ENV = 'test';
  process.env.MONGODB_URI = 'mongodb://127.0.0.1:1/unused';
  process.env.JWT_ACCESS_SECRET = 'test-secret-test-secret-test-secret-123';
  process.env.GOOGLE_MAPS_API_KEY = 'test-key';
  vi.stubGlobal('fetch', async (url: string, init?: { body?: string }) => {
    const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
    if (String(url).includes('latlng=')) return json({ status: 'OK', results: [{ formatted_address: 'Madurai 625020' }] });
    if (String(url).includes('/geocode/')) return json({ status: 'OK', results: [{ geometry: { location: right, location_type: 'APPROXIMATE' }, types: ['locality'] }] });
    const q = (JSON.parse(init?.body ?? '{}') as { textQuery: string; locationBias?: unknown });
    const place = (at: typeof right, name: string, types: string[]) => json({ places: [{ displayName: { text: name }, formattedAddress: `${name}, Madurai`, types, location: { latitude: at.lat, longitude: at.lng } }] });
    if (/^pala?ng[a]?ntham, Madurai, India$/i.test(q.textQuery) || q.textQuery === 'palanganatham, Madurai, India') return place(right, 'Palangantham', ['locality']);
    // Every other search gives the same-named street in the other part of the city.
    return place(wrong, 'Manikandan Street', ['route']);
  });
  maps = await import('../src/modules/allocation/allocation.maps');
});
afterAll(() => vi.unstubAllGlobals());

describe('place names spelt differently', () => {
  it('takes the spellings of one Tamil place as the same place', () => {
    for (const typed of ['palanganatham', 'palangantham', 'Pazhanganatham', 'plnganatam']) expect(maps.samePlaceName(typed, 'Palangantham')).toBe(true);
  });

  it('keeps different places apart', () => {
    for (const typed of ['Pasumpon Nagar', 'Vandiyur', 'Madakulam', 'Alagiyur']) expect(maps.samePlaceName(typed, 'Palangantham')).toBe(false);
    expect(maps.samePlaceName('Anaiyur', 'Alagiyur')).toBe(false);
  });

  it('does not leave the shop in another part of the city when the correct spelling is typed', async () => {
    const hit = await maps.geocode({ address: 'No.4, Manikandan street, pasumpon nagar, palanganatham, Madurai', district: 'Madurai' });
    expect(hit).toMatchObject({ lat: right.lat, lng: right.lng, quality: 'AREA' });
  });
});
