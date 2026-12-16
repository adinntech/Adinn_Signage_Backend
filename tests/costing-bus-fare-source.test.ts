import { describe, expect, it } from 'vitest';
import { calculateLeg, DEFAULT_RATES } from '../src/modules/costing/costing.calc';

const base = { shops: 8, distanceKm: 210, tripStart: '2026-12-10T07:00', tripEnd: '2026-12-12T18:00' };

describe('bike up to 150 km, bus beyond, bus fare by route', () => {
  it('suggests bike at exactly 150 km and bus above it', () => {
    expect(calculateLeg({ ...base, distanceKm: 150 }, DEFAULT_RATES).inHouse.suggestedTransport).toBe('BIKE');
    expect(calculateLeg({ ...base, distanceKm: 151 }, DEFAULT_RATES).inHouse.suggestedTransport).toBe('BUS');
  });

  it('uses the Admin route fare when the master has one (Madurai to Coimbatore), not the distance table', () => {
    const r = calculateLeg({ ...base, busFareMaster: 160 }, DEFAULT_RATES).inHouse;
    expect(r.transport).toBe('BUS');
    expect(r.busFareSource).toBe('MASTER');
    expect(r.busFarePerSeat).toBe(160);
    expect(r.bus).toBe(320); // there and back
  });

  it('falls back to the distance table (an estimate) when the route is not in the master', () => {
    const r = calculateLeg(base, DEFAULT_RATES).inHouse;
    expect(r.busFareSource).toBe('ESTIMATE');
    expect(r.busFarePerSeat).toBe(DEFAULT_RATES.busTier2Normal);
  });

  it('a person-edited fare wins over the master and needs a reason', () => {
    const noReason = calculateLeg({ ...base, busFareMaster: 160, busFareOverride: 175 }, DEFAULT_RATES);
    expect(noReason.missing.join(' ')).toMatch(/reason for changing the bus fare/i);
    const ok = calculateLeg({ ...base, busFareMaster: 160, busFareOverride: 175, transportReason: 'Night bus costs more' }, DEFAULT_RATES);
    expect(ok.missing).toEqual([]);
    expect(ok.inHouse.busFareSource).toBe('EDITED');
    expect(ok.inHouse.bus).toBe(350);
  });

  it('stay follows the nights between the start and end date and can be fixed by hand with a reason', () => {
    const auto = calculateLeg({ ...base, busFareMaster: 160 }, DEFAULT_RATES).inHouse;
    expect(auto.nights).toBe(2);
    expect(auto.stay).toBe(2 * DEFAULT_RATES.stayPerNight);
    const hand = calculateLeg({ ...base, stayAmountOverride: 1200, stayReason: 'Hotel rate' }, DEFAULT_RATES).inHouse;
    expect(hand.stay).toBe(1200);
  });
});
