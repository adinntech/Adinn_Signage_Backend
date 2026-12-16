import { describe, expect, it } from 'vitest';
import { DEFAULT_RATES, calculateLeg } from '../src/modules/costing/costing.calc';

describe('in-house cost breakdown lines carry the real working', () => {
  const base = { shops: 7, distanceKm: 300, firstShopKm: 238.7, routeKm: 647.7, tripStart: '2026-12-12T06:00', tripEnd: '2026-12-13T18:00', foodAmount: 500, foodMeals: 5, foodNote: 'Day 1: full day = ₹300 · Day 2: breakfast + lunch = ₹200', stayRate: 800, stayCap: 400 };
  it('adds up to the subtotal, and each row says how it was worked out (bus trip)', () => {
    const r = calculateLeg(base, DEFAULT_RATES).inHouse;
    expect(r.lines.reduce((a, l) => a + l.amount, 0)).toBeCloseTo(r.subtotal, 2);
    const by = Object.fromEntries(r.lines.map((l) => [l.key, l]));
    expect(by.food!.how).toContain('Day 2: breakfast + lunch = ₹200');
    expect(by.stay!.how).toContain('capped at ₹400');
    expect(by.stay!.amount).toBe(400);
    expect(by.bus).toBeUndefined(); // no ticket fare: the km are charged as Public transport charges
    expect(by.busLocalKm!.how).toMatch(/647.7 km × ₹1 per km/);
    expect(by.local!.how).toMatch(/2 days × ₹250 a day/);
    expect(by.busStand!.amount).toBe(150);
    expect(by.busStand!.label).toBe('Bus stand ↔ office travel');
    expect(by.fuel).toBeUndefined();
  });
  it('a hand-changed stay is marked edited and shows the rule amount', () => {
    const r = calculateLeg({ ...base, stayCap: 4000, stayAmountOverride: 1500, stayReason: 'Hotel was dearer' }, DEFAULT_RATES).inHouse;
    const stay = r.lines.find((l) => l.key === 'stay')!;
    expect(stay.edited).toBeTruthy();
    expect(stay.how).toContain('Rule: 1 night × ₹800 = ₹800');
    expect(stay.how).toContain('Changed to ₹1500');
  });
  it('a bike trip shows fuel km x rate and no bus row', () => {
    const r = calculateLeg({ shops: 4, distanceKm: 40, routeKm: 90, tripStart: '2026-12-12T07:00', tripEnd: '2026-12-12T18:00' }, DEFAULT_RATES).inHouse;
    expect(r.lines.find((l) => l.key === 'fuel')!.how).toMatch(/90 km × ₹/);
    expect(r.lines.find((l) => l.key === 'bus')).toBeUndefined();
    expect(r.lines.reduce((a, l) => a + l.amount, 0)).toBeCloseTo(r.subtotal, 2);
  });
});

describe('vendor far price judged on the vendor distance', () => {
  it('near vendor is not far even when the shops are far from the start point; far vendor is', () => {
    const base = { shops: 5, distanceKm: 400, cardRate: 300, cardFarRate: 450 };
    const on = { ...base, farPrice: true };
    expect(calculateLeg({ ...on, vendorKm: 40 }, DEFAULT_RATES).vendor).toMatchObject({ far: false, perShopRate: 300 });
    expect(calculateLeg({ ...on, vendorKm: 150 }, DEFAULT_RATES).vendor).toMatchObject({ far: true, perShopRate: 450 });
    expect(calculateLeg({ ...on, vendorKm: 149 }, DEFAULT_RATES).vendor.far).toBe(false);
  });
  it('a far vendor keeps the normal price until the travelling cost is switched on', () => {
    const base = { shops: 5, distanceKm: 400, cardRate: 300, cardFarRate: 450, vendorKm: 300 };
    expect(calculateLeg(base, DEFAULT_RATES).vendor).toMatchObject({ far: false, farAvailable: true, perShopRate: 300, total: 1500 });
    expect(calculateLeg({ ...base, farPrice: false }, DEFAULT_RATES).vendor).toMatchObject({ far: false, perShopRate: 300 });
    expect(calculateLeg({ ...base, farPrice: true }, DEFAULT_RATES).vendor).toMatchObject({ far: true, perShopRate: 450, total: 2250 });
    // Switched on for a near vendor: nothing is added (the vendor is not far).
    expect(calculateLeg({ ...base, vendorKm: 40, farPrice: true }, DEFAULT_RATES).vendor).toMatchObject({ far: false, farAvailable: false, perShopRate: 300 });
  });
});
