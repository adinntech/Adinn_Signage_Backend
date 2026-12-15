import { describe, expect, it } from 'vitest';
import { clusterShops } from '../src/modules/costing/costing.cluster';

const origin = { lat: 9.9948674, lng: 78.0394638 };
const shop = (id: string, district: string, lat: number, lng: number) => ({ id, district, lat, lng });

describe('district sets', () => {
  it('keeps 3 Ariyalur shops as one set and 2 Perambalur shops as another', () => {
    const sets = clusterShops([
      shop('a1', 'Ariyalur', 11.25, 79.2), // Vadaveekam side
      shop('a2', 'Ariyalur', 11.3236, 79.2688), // Edayakurichi
      shop('a3', 'Ariyalur', 11.15, 79.15), // Thirukalappur side
      shop('p1', 'Perambalur', 11.0529, 78.8808), // Nambukurichi
      shop('p2', 'Perambalur', 11.2352, 78.8645), // Arumbavur
    ], origin);
    const by = Object.fromEntries(sets.map((s) => [s.district, s.shops.length]));
    expect(sets).toHaveLength(2);
    expect(by).toEqual({ Ariyalur: 3, Perambalur: 2 });
  });
});

describe('nearest shops of a route (for the bike limit)', () => {
  it('lists the road km of the nearest shops, nearest first, and firstKm is the nearest', () => {
    const [set] = clusterShops([
      shop('n1', 'Dindigul', 10.36, 77.98), // near
      shop('n2', 'Dindigul', 10.45, 77.52), // a little further
      shop('n3', 'Dindigul', 10.1, 77.9),
    ], origin, 100000); // whole district as one set
    expect(set!.nearKms).toHaveLength(3);
    expect([...set!.nearKms].sort((a, b) => a - b)).toEqual(set!.nearKms);
    expect(set!.firstKm).toBe(set!.nearKms[0]);
  });
});
