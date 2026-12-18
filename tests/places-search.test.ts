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

  it('searches the written address in Places even when there is no shop name (same as Find on map)', async () => {
    const seen: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => { seen.push(url); return url.includes('places.googleapis.com')
      ? json({ places: [{ displayName: { text: 'Bypass Rd' }, formattedAddress: 'Bypass Rd, Ponmeni', types: ['street_address'], location: { latitude: 9.9246, longitude: 78.0943 } }] })
      : json(wrongBuilding); }));
    expect(await geocode({ address: ask.address, district: ask.district })).toEqual({ lat: 9.9246, lng: 78.0943, quality: 'ADDRESS' });
    expect(seen.some((u) => u.includes('places.googleapis.com'))).toBe(true);
  });

  it("does not let a person's name typed as the shop name pull a random business", async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: { body?: string }) => {
      if (!url.includes('places.googleapis.com')) return json(wrongBuilding);
      const text = String(JSON.parse(init?.body ?? '{}').textQuery);
      return text.startsWith('Sathish')
        ? json({ places: [{ displayName: { text: 'Sathish Kumar Tailors' }, formattedAddress: 'Elsewhere', types: ['establishment'], location: { latitude: 9.9, longitude: 78.2 } }] })
        : json({ places: [{ displayName: { text: 'Denniys Garden' }, formattedAddress: 'Sambakulam, Madurai 625007', types: ['premise'], location: { latitude: 9.95, longitude: 78.15 } }] });
    }));
    const r = await geocode({ name: 'Mahesh', address: 'A2,G1 denniys garden, ganeshan nagar, sambakulam, madurai-625007', district: 'MADURAI' });
    expect(r).toEqual({ lat: 9.95, lng: 78.15, quality: 'ADDRESS' });
  });

  it('removes door numbers and the pincode to find the street and locality', async () => {
    const { withoutDoorNo } = await import('../src/modules/allocation/allocation.maps');
    expect(withoutDoorNo('A2,G1 denniys garden, ganeshan nagar, sambakulam, madurai-625007')).toBe('denniys garden, ganeshan nagar, sambakulam, madurai');
    expect(withoutDoorNo('2/47/i , kurinji nagar, narasingam, othakadai, madurai-62507')).toBe('kurinji nagar, narasingam, othakadai, madurai');
    expect(withoutDoorNo('2/251, sikkandhar complex,  Thirumogur Rd, Otthakadai, Madurai, Tamil Nadu 625107')).toBe('sikkandhar complex, Thirumogur Rd, Otthakadai, Madurai, Tamil Nadu');
  });
});

describe('Nearest place when the exact address is unknown', () => {
  let geocode: typeof import('../src/modules/allocation/allocation.maps').geocode;
  beforeAll(async () => { ({ geocode } = await import('../src/modules/allocation/allocation.maps')); });

  it('drops the door number, then the landmark, then the street, until a place is found', async () => {
    const asked: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: { body?: string }) => {
      if (!url.includes('places.googleapis.com')) return json({ status: 'ZERO_RESULTS', results: [] });
      const text = String(JSON.parse(init?.body ?? '{}').textQuery);
      asked.push(text);
      // Google knows only the village, not the colony or the street.
      return text.startsWith('narasingam') ? json({ places: [{ displayName: { text: 'Narasingam' }, formattedAddress: 'Narasingam, Madurai', types: ['locality'], location: { latitude: 9.97, longitude: 78.18 } }] }) : json({});
    }));
    const r = await geocode({ address: '2/47/i , kurinji nagar, narasingam, othakadai, madurai-62507', district: 'MADURAI' });
    expect(r).toEqual({ lat: 9.97, lng: 78.18, quality: 'AREA' });
    expect(asked.findIndex((t) => t.startsWith('kurinji nagar'))).toBeLessThan(asked.findIndex((t) => t.startsWith('narasingam')));
  });

  it("rejects a numbered house in another colony and a first name that matches a business elsewhere", async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: { body?: string }) => {
      if (!url.includes('places.googleapis.com')) return json({ status: 'OK', results: [{ geometry: { location: { lat: 9.9507, lng: 78.1258 }, location_type: 'ROOFTOP' }, types: [] }] });
      const text = String(JSON.parse(init?.body ?? '{}').textQuery);
      if (text.startsWith('Arun')) return json({ places: [{ displayName: { text: 'Arun Canns Private Limited' }, formattedAddress: 'Karuppayurani, Madurai', types: ['establishment'], location: { latitude: 9.9322, longitude: 78.1854 } }] });
      if (text.startsWith('2/47')) return json({ places: [{ displayName: { text: 'i, 69/47, 2nd St' }, formattedAddress: 'Bharathi Nagar, Viswanathapuram, Madurai', types: ['subpremise'], location: { latitude: 9.9507, longitude: 78.1258 } }] });
      return text.startsWith('kurinji') ? json({ places: [{ displayName: { text: 'Kurinji Nagar' }, formattedAddress: 'Kurinji Nagar, Narasingam, Othakadai', types: ['point_of_interest', 'establishment'], location: { latitude: 9.9653, longitude: 78.1843 } }] }) : json({});
    }));
    expect(await geocode({ name: 'Arun', address: '2/47/i , kurinji nagar, narasingam, othakadai, madurai-62507', district: 'MADURAI' })).toEqual({ lat: 9.9653, lng: 78.1843, quality: 'ADDRESS' });
  });
});
