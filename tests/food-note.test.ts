import { describe, expect, it } from 'vitest';
import { DEFAULT_RATES, foodNoteOf, foodSuggestion } from '../src/modules/recce-cost/recceCost.calc';
import { calculateLeg, DEFAULT_RATES as COST_RATES } from '../src/modules/costing/costing.calc';

const ist = (d: string, t: string) => new Date(`${d}T${t}:00+05:30`);
const note = (a: [string, string], b: [string, string], rates = DEFAULT_RATES) => foodNoteOf(foodSuggestion(ist(...a), ist(...b), rates).days);

describe('food note: same days are counted together, not listed one by one', () => {
  it('5 full days and a half day: "5 full days × ₹300 = ₹1,500 · Day 6: breakfast + lunch = ₹200" (total ₹1,700)', () => {
    const f = foodSuggestion(ist('2026-12-01', '06:00'), ist('2026-12-06', '16:00'), DEFAULT_RATES);
    expect(f.days).toHaveLength(6);
    expect(f.suggested).toBe(1700);
    expect(foodNoteOf(f.days)).toBe('5 full days × ₹300 = ₹1,500 · Day 6: breakfast + lunch = ₹200');
  });
  it('one full day, and a one-day trip with one meal', () => {
    expect(note(['2026-12-01', '06:00'], ['2026-12-01', '23:00'])).toBe('Day 1: full day = ₹300');
    expect(note(['2026-12-01', '08:00'], ['2026-12-01', '14:00'])).toBe('Day 1: breakfast = ₹100');
  });
  it('two days with the same partial meals are grouped with their day numbers; order of days is kept', () => {
    // day 1 lunch + dinner, day 2 full, day 3 full, day 4 breakfast + lunch
    const text = note(['2026-12-01', '14:00'], ['2026-12-04', '16:00']);
    expect(text).toBe('Day 1: lunch + dinner = ₹200 · 2 full days × ₹300 = ₹600 · Day 4: breakfast + lunch = ₹200');
  });
  it('a daily maximum below the meals is said so', () => {
    expect(note(['2026-12-01', '06:00'], ['2026-12-01', '23:00'], { ...DEFAULT_RATES, dailyFoodMax: 250 })).toBe('Day 1: full day = ₹250 (daily limit)');
  });
  it('flat food per day: days are counted together', () => {
    const flat = { ...DEFAULT_RATES, foodMode: 'DAILY_FLAT' as const, foodFlatPerDay: 250 };
    expect(note(['2026-12-01', '09:00'], ['2026-12-03', '11:00'], flat)).toBe('3 days × ₹250 flat = ₹750');
    expect(note(['2026-12-01', '09:00'], ['2026-12-01', '11:00'], flat)).toBe('Day 1: ₹250 flat');
  });
  it('the amount of every group adds up to the food amount', () => {
    const f = foodSuggestion(ist('2026-12-01', '06:00'), ist('2026-12-06', '16:00'), DEFAULT_RATES);
    const sums = [...foodNoteOf(f.days).matchAll(/= ₹([\d,]+)/g)].map((m) => Number(m[1]!.replace(/,/g, '')));
    expect(sums.reduce((a, b) => a + b, 0)).toBe(f.suggested);
  });
  it('the cost row carries the short note and the amount of the whole food', () => {
    const f = foodSuggestion(ist('2026-12-01', '06:00'), ist('2026-12-06', '16:00'), DEFAULT_RATES);
    const r = calculateLeg({ shops: 20, distanceKm: 60, routeKm: 120, tripStart: '2026-12-01T06:00', tripEnd: '2026-12-06T16:00', foodAmount: f.suggested, foodMeals: 17, foodNote: foodNoteOf(f.days) }, COST_RATES).inHouse;
    const food = r.lines.find((l) => l.key === 'food')!;
    expect(food.amount).toBe(1700);
    expect(food.how).toBe('5 full days × ₹300 = ₹1,500 · Day 6: breakfast + lunch = ₹200');
    expect(food.how).not.toContain('Day 2');
  });
});
