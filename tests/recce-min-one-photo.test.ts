import { describe, expect, it } from 'vitest';
import { Types } from 'mongoose';
import { MIN_ANGLES, ANGLE_CATEGORIES, missingFor } from '../src/modules/recce-review/recceReview.common';

/** The submit minimum is ONE valid angle photo per board (any of the seven). Pure rule test, no database. */
const SEVEN = ['SHOP_FRONT', 'LEFT_SIDE', 'RIGHT_SIDE', 'BACK_VIEW', 'CLOSE_UP', 'LONG_SHOT', 'SURROUNDINGS'];
const cfg = { requiredPhotos: { default: SEVEN } } as unknown as Parameters<typeof missingFor>[0];
const item = { key: 'm1', name: 'GSB', width: 6, height: 4, quantity: 1 };
const photo = (category: string, mediaKey: string | null = 'm1', state = 'DRAFT') => ({ _id: new Types.ObjectId(), category, mediaKey, state });

describe('minimum one angle photo per board', () => {
  it('the shared minimum is one', () => expect(MIN_ANGLES).toBe(1));

  it('no photo: every angle place is missing', () => {
    expect(missingFor(cfg, [item], []).missing).toHaveLength(7);
  });

  it.each(SEVEN)('one %s photo alone meets every angle place', (c) => {
    expect(missingFor(cfg, [item], [photo(c)]).missing).toEqual([]);
  });

  it('a removed or superseded photo does not count', () => {
    expect(missingFor(cfg, [item], [photo('SHOP_FRONT', 'm1', 'REMOVED')]).missing).toHaveLength(7);
    expect(missingFor(cfg, [item], [photo('SHOP_FRONT', 'm1', 'SUPERSEDED')]).missing).toHaveLength(7);
  });

  it('generated renders are not angle photos', () => {
    expect(ANGLE_CATEGORIES).not.toContain('DRAWING_2D');
    expect(missingFor(cfg, [item], [photo('DRAWING_2D'), photo('VIEW_3D')]).missing).toHaveLength(7);
  });

  it("another board's photo does not satisfy this board; a shop-level photo (no mediaKey) does", () => {
    const two = [item, { ...item, key: 'm2', name: 'NLB' }];
    const r = missingFor(cfg, two, [photo('SHOP_FRONT', 'm1')]);
    expect(r.missing.every((m) => m.mediaKey === 'm2')).toBe(true);
    expect(r.missing).toHaveLength(7);
    expect(missingFor(cfg, two, [photo('SHOP_FRONT', null)]).missing).toEqual([]);
  });

  it('a required measurement is still checked', () => {
    const cfgM = { requiredPhotos: { default: [...SEVEN, 'MEASUREMENT'] } } as unknown as Parameters<typeof missingFor>[0];
    const r = missingFor(cfgM, [{ ...item, width: null }], [photo('SHOP_FRONT')]);
    expect(r.missing.map((m) => m.category)).toContain('MEASUREMENT');
  });
});
