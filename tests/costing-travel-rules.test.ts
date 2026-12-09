import { describe, expect, it } from 'vitest';
import { busFare, calculateLeg, DEFAULT_RATES, tripSpan } from '../src/modules/costing/costing.calc';

const R = DEFAULT_RATES;
const day = { tripStart: '2026-11-05T08:00', tripEnd: '2026-11-05T21:00' };
const twoDays = { tripStart: '2026-11-05T08:00', tripEnd: '2026-11-06T21:00' };

describe('bike or bus by one-way distance', () => {
  it('up to the bike limit: bike, fuel on the route km, no bus fare', () => {
    const r = calculateLeg({ shops: 5, distanceKm: 150, routeKm: 320, ...day }, R);
    expect(r.inHouse).toMatchObject({ transport: 'BIKE', suggestedTransport: 'BIKE', bus: 0, fuel: 960 });
    expect(r.missing).toEqual([]);
  });

  it('above the limit: bus suggested, fare there and back + local costs, no fuel', () => {
    const r = calculateLeg({ shops: 5, distanceKm: 151, routeKm: 400, ...day }, R);
    // Tier 1 normal 150, there and back = 300; local = 1 day x 250 + 150 at the home end
    expect(r.inHouse).toMatchObject({ transport: 'BUS', suggestedTransport: 'BUS', busFarePerSeat: 150, bus: 300, fuel: 0, local: 400 });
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

describe('bus fare by distance tier and class', () => {
  it('normal / deluxe / superfast and the last tier', () => {
    expect(busFare(180, 'NORMAL', R)).toBe(150);
    expect(busFare(180, 'DELUXE', R)).toBe(160);
    expect(busFare(180, 'SUPERFAST', R)).toBe(180);
    expect(busFare(200, 'NORMAL', R)).toBe(150); // a tier covers up to its km
    expect(busFare(201, 'NORMAL', R)).toBe(220);
    expect(busFare(900, 'SUPERFAST', R)).toBe(500);
  });
  it('the chosen class changes the cost', () => {
    const n = calculateLeg({ shops: 5, distanceKm: 180, ...day }, R).inHouse.bus;
    const d = calculateLeg({ shops: 5, distanceKm: 180, busClass: 'DELUXE', ...day }, R).inHouse.bus;
    expect(d - n).toBe(20);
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
