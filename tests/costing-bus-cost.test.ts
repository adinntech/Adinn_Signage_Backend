import { describe, expect, it } from 'vitest';
import { calculateLeg, DEFAULT_RATES } from '../src/modules/costing/costing.calc';

const base = { shops: 8, distanceKm: 210, routeKm: 420, tripStart: '2026-12-10T07:00', tripEnd: '2026-12-12T18:00' };
const sum = (lines: { amount: number }[]) => lines.reduce((a, l) => a + l.amount, 0);

describe('bike up to the limit, bus beyond it; a bus trip is priced per km with no ticket fare', () => {
  it('suggests bike at exactly 150 km and bus above it', () => {
    expect(calculateLeg({ ...base, distanceKm: 150 }, DEFAULT_RATES).inHouse.suggestedTransport).toBe('BIKE');
    expect(calculateLeg({ ...base, distanceKm: 151 }, DEFAULT_RATES).inHouse.suggestedTransport).toBe('BUS');
  });

  it('bus trip = public transport charges (route km x rate) + bus stand to office + local travel per day + food + stay', () => {
    const r = calculateLeg(base, DEFAULT_RATES).inHouse;
    expect(r.transport).toBe('BUS');
    const by = Object.fromEntries(r.lines.map((l) => [l.key, l]));
    expect(by.bus).toBeUndefined(); // no ticket fare line
    expect(by.fuel).toBeUndefined(); // the bike fuel rate is not used by bus
    expect(by.busLocalKm!.amount).toBe(420 * DEFAULT_RATES.busLocalPerKm);
    expect(by.busStand!.amount).toBe(DEFAULT_RATES.busHomeLocalPerTrip);
    expect(by.local!.amount).toBe(r.days * DEFAULT_RATES.localBusPerDay);
    expect(r.local).toBe(by.busLocalKm!.amount + by.busStand!.amount + by.local!.amount);
    expect(sum(r.lines)).toBeCloseTo(r.subtotal, 2);
    expect(r.subtotal).toBeCloseTo(r.food + r.stay + r.local, 2);
  });

  it('the old ticket fields on a saved area (class, master fare, hand-fixed fare) change nothing', () => {
    const plain = calculateLeg(base, DEFAULT_RATES).inHouse;
    const old = calculateLeg({ ...base, busClass: 'DELUXE', busFareMaster: 160, busFareOverride: 999 } as never, DEFAULT_RATES);
    expect(old.inHouse.subtotal).toBe(plain.subtotal);
    expect(old.missing).toEqual([]); // no "give the reason for changing the bus fare" any more
  });

  it('a bike trip has fuel only: no public transport, bus stand or local-travel rows', () => {
    const r = calculateLeg({ shops: 4, distanceKm: 40, routeKm: 90, tripStart: '2026-12-12T07:00', tripEnd: '2026-12-12T18:00' }, DEFAULT_RATES).inHouse;
    expect(r.transport).toBe('BIKE');
    expect(r.lines.map((l) => l.key).sort()).toEqual(['food', 'fuel']);
    expect(r.fuel).toBe(90 * DEFAULT_RATES.fuelRatePerKm);
  });

  it('stay follows the nights between the start and end date and can be fixed by hand with a reason', () => {
    const auto = calculateLeg(base, DEFAULT_RATES).inHouse;
    expect(auto.nights).toBe(2);
    expect(auto.stay).toBe(2 * DEFAULT_RATES.stayPerNight);
    const hand = calculateLeg({ ...base, stayAmountOverride: 1200, stayReason: 'Hotel rate' }, DEFAULT_RATES).inHouse;
    expect(hand.stay).toBe(1200);
  });
});
