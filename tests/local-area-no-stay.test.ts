import { describe, expect, it } from 'vitest';
import { calculateLeg, DEFAULT_RATES } from '../src/modules/costing/costing.calc';
import { DEFAULT_RATES as RECCE, fieldDays } from '../src/modules/recce-cost/recceCost.calc';

// Project A.R.PUBLICITY (Madurai start point, 18 shops in Madurai, Colony & Kalavasal ...): the plan paid 2 nights of stay for a local area.
const field = { workStart: RECCE.workStart, workEnd: RECCE.workEnd, minutesPerShop: RECCE.minutesPerShop, avgSpeedKmph: RECCE.avgSpeedKmph, localReturnKm: RECCE.localReturnKm };

describe('a local area is done over several days with no stay', () => {
  it('18 shops 11 km from the start: 3 days, the team goes home every night, no night away', () => {
    const f = fieldDays(18, 11, field);
    expect(f).toMatchObject({ stay: false, nights: 0, homeEveryDay: true });
    expect(f.days).toBeGreaterThan(1);
    expect(f.perDay.reduce((a, b) => a + b, 0)).toBe(18);
  });

  it('a far area with the same shops still spends nights away (stay)', () => {
    const f = fieldDays(18, 120, field);
    expect(f).toMatchObject({ stay: true, homeEveryDay: false });
    expect(f.nights).toBeGreaterThan(0);
  });

  it('Operations can still force a stay on a local area', () => {
    expect(fieldDays(18, 11, field, { stay: true })).toMatchObject({ stay: true, homeEveryDay: false });
  });

  it('the limit is an Admin value: 0 switches the local rule off', () => {
    expect(fieldDays(18, 11, { ...field, localReturnKm: 0 })).toMatchObject({ stay: true, homeEveryDay: false });
  });

  it('the cost of the 3-day local area has no stay, no night, and says why', () => {
    const r = calculateLeg({ shops: 18, distanceKm: 11, routeKm: 112.7, tripStart: '2026-12-19T06:00', tripEnd: '2026-12-21T18:00' }, DEFAULT_RATES);
    expect(r.inHouse).toMatchObject({ days: 3, nights: 0, stay: 0, stayBlockedNights: 0 });
    expect(r.inHouse.lines.find((l) => l.key === 'stay')).toBeUndefined();
    expect(r.reasons.some((x) => /Local area/.test(x))).toBe(true);
    expect(r.missing).toEqual([]);
  });

  it('a person can still allow stay by hand (with a reason) and it is paid', () => {
    const r = calculateLeg({ shops: 18, distanceKm: 11, routeKm: 112.7, tripStart: '2026-12-19T06:00', tripEnd: '2026-12-21T18:00', stayOverride: true, stayReason: 'Late shop timings' }, DEFAULT_RATES);
    expect(r.inHouse.nights).toBe(2);
    expect(r.inHouse.stay).toBe(2 * DEFAULT_RATES.stayPerNight);
  });

  it('the same dates for a far area (140 km) still pay the stay', () => {
    const r = calculateLeg({ shops: 18, distanceKm: 140, routeKm: 400, tripStart: '2026-12-19T06:00', tripEnd: '2026-12-21T18:00' }, DEFAULT_RATES);
    expect(r.inHouse.nights).toBe(2);
    expect(r.inHouse.stay).toBe(2 * DEFAULT_RATES.stayPerNight);
  });

  it('one stop of a long shared run is judged on the whole run, not as local', () => {
    const r = calculateLeg({ shops: 2, distanceKm: 30, routeKm: 120, tripKm: 400, tripShops: 6, tripShare: 1 / 3, tripStart: '2026-12-19T06:00', tripEnd: '2026-12-20T18:00' }, DEFAULT_RATES);
    expect(r.inHouse.nights).toBe(1);
  });
});
