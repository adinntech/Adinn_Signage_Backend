import { describe, expect, it } from 'vitest';
import { busFare, calculateLeg, DEFAULT_RATES, tripSpan } from '../src/modules/costing/costing.calc';

const R = DEFAULT_RATES;
const day = { tripStart: '2026-11-05T08:00', tripEnd: '2026-11-05T21:00' };
const twoDays = { tripStart: '2026-11-05T08:00', tripEnd: '2026-11-06T21:00' };

describe('bike or bus by one-way distance', () => {
  it('up to the bike limit: bike, fuel on the route km, no bus fare', () => {
    const r = calculateLeg({ shops: 5, distanceKm: 150, routeKm: 320, ...day }, R);
    expect(r.inHouse).toMatchObject({ transport: 'BIKE', suggestedTransport: 'BIKE', fuel: 960 });
    expect(r.missing).toEqual([]);
  });

  it('above the limit, a bus DAY trip: public transport per km only, no ticket fare, no fuel, no local add-ons', () => {
    const r = calculateLeg({ shops: 5, distanceKm: 151, routeKm: 400, ...day }, R);
    // local = 400 km x Rs 1 (public transport rate, NOT the Rs 3 fuel rate). Back home the same day: no Rs 250 a day / Rs 150 a trip.
    expect(r.inHouse).toMatchObject({ transport: 'BUS', suggestedTransport: 'BUS', fuel: 0, local: 400, nights: 0 });
    expect(r.inHouse.lines.find((l) => l.key === 'bus')).toBeUndefined();
    expect(r.inHouse.lines.find((l) => l.key === 'busLocalKm')).toMatchObject({ amount: 400, label: 'Public transport charges' });
    expect(r.inHouse.lines.find((l) => l.key === 'local')).toBeUndefined();
    expect(r.inHouse.lines.find((l) => l.key === 'busStand')).toBeUndefined();
    expect(r.inHouse.lines.find((l) => l.key === 'fuel')).toBeUndefined();
    expect(r.inHouse.lines.reduce((a, l) => a + l.amount, 0)).toBeCloseTo(r.inHouse.subtotal, 2);
  });

  it('a bus trip with a night away adds local travel for every day and the bus stand to office amount once', () => {
    const r = calculateLeg({ shops: 5, distanceKm: 151, routeKm: 400, ...twoDays }, R);
    expect(r.inHouse).toMatchObject({ transport: 'BUS', nights: 1, days: 2, local: 400 + 2 * 250 + 150 });
    expect(r.inHouse.lines.find((l) => l.key === 'local')).toMatchObject({ amount: 500 });
    expect(r.inHouse.lines.find((l) => l.key === 'busStand')).toMatchObject({ amount: 150 });
    expect(r.inHouse.lines.reduce((a, l) => a + l.amount, 0)).toBeCloseTo(r.inHouse.subtotal, 2);
  });

  it('the bus + local rate per km is its own Admin value, separate from the fuel rate', () => {
    const r = calculateLeg({ shops: 5, distanceKm: 151, routeKm: 400, ...day }, { ...R, busLocalPerKm: 2, fuelRatePerKm: 9 });
    expect(r.inHouse).toMatchObject({ fuel: 0, local: 800 });
  });

  it('forcing the bike above the limit (with a reason) uses the fuel rate, not the bus + local rate', () => {
    const r = calculateLeg({ shops: 5, distanceKm: 200, routeKm: 400, transport: 'BIKE', transportReason: 'Bus not available', ...day }, R);
    expect(r.inHouse).toMatchObject({ transport: 'BIKE', fuel: 400 * R.fuelRatePerKm });
    expect(r.inHouse.lines.find((l) => l.key === 'busLocalKm')).toBeUndefined();
  });

  it('"Counted as: whole claim distance" judges the km of the whole route, not the first shop', () => {
    // First shop 59 km away (bike by the one-way rule), but the whole tour is 342.7 km.
    const input = { shops: 41, distanceKm: 69, firstShopKm: 59, routeKm: 342.7, ...day };
    expect(calculateLeg(input, R).inHouse).toMatchObject({ transport: 'BIKE', fuel: 1028.1 });
    const whole = calculateLeg(input, { ...R, bikeMaxKm: 300, bikeLimitWholeTrip: 1 }).inHouse;
    expect(whole).toMatchObject({ transport: 'BUS', suggestedTransport: 'BUS', fuel: 0 });
    expect(whole.lines.find((l) => l.key === 'busLocalKm')).toMatchObject({ amount: 342.7 });
    expect(calculateLeg({ ...input, routeKm: 290 }, { ...R, bikeMaxKm: 300, bikeLimitWholeTrip: 1 }).inHouse.transport).toBe('BIKE');
  });

  it('the limit is changed with a number only', () => {
    const r = calculateLeg({ shops: 5, distanceKm: 151, routeKm: 400, ...day }, { ...R, bikeMaxKm: 200 });
    expect(r.inHouse.transport).toBe('BIKE');
  });

  it('choosing against the suggestion needs a reason', () => {
    const noReason = calculateLeg({ shops: 5, distanceKm: 200, transport: 'BIKE', ...day }, R);
    expect(noReason.missing[0]).toMatch(/reason for going by bike/);
    const withReason = calculateLeg({ shops: 5, distanceKm: 200, transport: 'BIKE', transportReason: 'Bus strike', ...day }, R);
    expect(withReason.missing).toEqual([]);
    expect(withReason.inHouse.transport).toBe('BIKE');
  });
});

describe('bus fare tier table (stored rates, not used to price a trip since 2026-12-16)', () => {
  it('normal / deluxe / superfast and the last tier', () => {
    expect(busFare(180, 'NORMAL', R)).toBe(150);
    expect(busFare(180, 'DELUXE', R)).toBe(160);
    expect(busFare(180, 'SUPERFAST', R)).toBe(180);
    expect(busFare(200, 'NORMAL', R)).toBe(150); // a tier covers up to its km
    expect(busFare(201, 'NORMAL', R)).toBe(220);
    expect(busFare(900, 'SUPERFAST', R)).toBe(500);
  });
});

describe('stay needs enough shops', () => {
  it('fewer shops than the rule: nights are not paid, and the reason says compare with a vendor', () => {
    const r = calculateLeg({ shops: 2, distanceKm: 100, ...twoDays }, R);
    expect(r.inHouse).toMatchObject({ nights: 1, stay: 0, stayBlockedNights: 1 });
    expect(r.reasons.join(' ')).toMatch(/stay is not allowed for 2 shop/);
  });
  it('enough shops: stay is paid', () => {
    const r = calculateLeg({ shops: 3, distanceKm: 100, ...twoDays }, R);
    expect(r.inHouse).toMatchObject({ stay: 450, stayBlockedNights: 0 });
  });
  it('a person can allow it with a reason, or refuse it with a reason', () => {
    expect(calculateLeg({ shops: 2, distanceKm: 100, stayOverride: true, ...twoDays }, R).missing[0]).toMatch(/reason for allowing stay/);
    expect(calculateLeg({ shops: 2, distanceKm: 100, stayOverride: true, stayReason: 'Far shops', ...twoDays }, R).inHouse.stay).toBe(450);
    expect(calculateLeg({ shops: 5, distanceKm: 100, stayOverride: false, ...twoDays }, R).missing[0]).toMatch(/reason for not allowing stay/);
    expect(calculateLeg({ shops: 5, distanceKm: 100, stayOverride: false, stayReason: 'Same-day return', ...twoDays }, R).inHouse.stay).toBe(0);
  });
});

describe('lunch only when the trip runs past 13:00 + grace', () => {
  it('back by 13:00 or 13:30: no lunch; 14:00 or later: lunch', () => {
    expect(tripSpan('2026-11-05T08:00', '2026-11-05T13:00', 60).meals).toBe(1); // breakfast only
    expect(tripSpan('2026-11-05T08:00', '2026-11-05T13:30', 60).meals).toBe(1);
    expect(tripSpan('2026-11-05T08:00', '2026-11-05T14:00', 60).meals).toBe(2);
    expect(tripSpan('2026-11-05T08:00', '2026-11-05T14:00', 0).meals).toBe(2);
  });
  it('leaving after 8:00 loses breakfast', () => {
    expect(tripSpan('2026-11-05T08:30', '2026-11-05T14:30', 60).meals).toBe(1);
  });
  it('calculateLeg uses the policy grace', () => {
    const early = calculateLeg({ shops: 5, distanceKm: 50, tripStart: '2026-11-05T08:00', tripEnd: '2026-11-05T13:30' }, R);
    expect(early.inHouse.meals).toBe(1);
    expect(calculateLeg({ shops: 5, distanceKm: 50, tripStart: '2026-11-05T08:00', tripEnd: '2026-11-05T13:30' }, { ...R, lunchGraceMinutes: 0 }).inHouse.meals).toBe(2);
  });
});

describe('bike limit judged on the Nth nearest shop', () => {
  const day = { tripStart: '2026-12-14T06:00', tripEnd: '2026-12-14T18:00' };
  it('the reason names the shop that decided it', () => {
    const first = calculateLeg({ shops: 4, distanceKm: 100, firstShopKm: 160, ...day }, R).reasons.join(' ');
    expect(first).toMatch(/the first shop is 160 km/);
    const second = calculateLeg({ shops: 4, distanceKm: 100, firstShopKm: 180, ...day }, { ...R, bikeCheckShops: 2 });
    expect(second.inHouse.transport).toBe('BUS');
    expect(second.reasons.join(' ')).toMatch(/the 2nd nearest shop is 180 km/);
  });
});
