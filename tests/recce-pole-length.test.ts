import { describe, expect, it } from 'vitest';

/**
 * Site question `pole_length` (single / double pole): optional for older phones, but when sent it is a positive number up to 200.
 * Pure schema test (no database).
 */
describe('pole_length answer', async () => {
  process.env.MONGODB_URI ??= 'mongodb://127.0.0.1:1/unused';
  const { poleLengthOk, draftBody } = await import('../src/modules/recce-review/recceReview.field');

  it('accepts positive numbers and decimals (number or numeric text), and absence', () => {
    for (const v of [10, 10.5, 12, 7.25, '10', '7.25', undefined, null, '']) expect(poleLengthOk(v)).toBe(true);
  });

  it('refuses zero, negatives, letters, symbols and absurd values', () => {
    for (const v of [0, -1, '0', '-3', 'ten', '10ft', '1e3', '12.5.1', 201, Number.NaN, Number.POSITIVE_INFINITY, true]) expect(poleLengthOk(v)).toBe(false);
  });

  it('the draft body refuses a bad pole length on a board and on a unit, and keeps older payloads valid', () => {
    const item = (extra: Record<string, unknown>) => ({ mediaItems: [{ key: 'm1', name: 'NLB', quantity: 1, ...extra }] });
    expect(draftBody.safeParse(item({ answers: { existing_board: 'No' } })).success).toBe(true);
    expect(draftBody.safeParse(item({ answers: { pole_length: 10.5 } })).success).toBe(true);
    expect(draftBody.safeParse(item({ answers: { pole_length: 0 } })).success).toBe(false);
    expect(draftBody.safeParse(item({ answers: { pole_length: 'abc' } })).success).toBe(false);
    expect(draftBody.safeParse(item({ units: [{ key: 'm1_u1', answers: [{ key: 'pole_length', answer: '12' }] }] })).success).toBe(true);
    expect(draftBody.safeParse(item({ units: [{ key: 'm1_u1', answers: [{ key: 'pole_length', answer: '-2' }] }] })).success).toBe(false);
  });
});
