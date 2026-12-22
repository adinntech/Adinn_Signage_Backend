import { describe, expect, it } from 'vitest';

// Pure mapping: no database. The catalog lookup is passed in by hand.
const lookup = new Map<string, { id: string; code: string; name: string }>();
for (const r of [
  { id: 'a1', code: 'GSB', name: 'GSB Board (Glow Sign Board)' },
  { id: 'a2', code: 'NLB', name: 'Non-Lit Board' },
  { id: 'a3', code: 'ACRYLIC', name: 'Clear Acrylic' },
  { id: 'a4', code: 'FOAM_VINYL', name: 'Foam Board with Vinyl' },
  { id: 'a5', code: 'MDF_GSB', name: 'MDF Board with GSB' },
  { id: 'a6', code: 'OWV', name: 'One-Way Vision' },
]) lookup.set(r.code, r);

describe('BOM media mapping (catalog record -> BOM board type)', async () => {
  const { mediaBom } = await import('../src/modules/bom-link/bomLink.media');
  const { boardTypeOf } = await import('../src/modules/bom-link/bomLink.service');

  it('GSB single side -> GSB Single, GSB double side -> GSB Double, with the catalog record id', () => {
    expect(mediaBom('GSB', 'Single side', lookup)).toMatchObject({ id: 'a1', status: 'MAPPED', boardType: 'gsb_single', boardTypes: ['gsb_single'] });
    expect(mediaBom('GSB', 'Double side', lookup)).toMatchObject({ id: 'a1', status: 'MAPPED', boardType: 'gsb_double', boardTypes: ['gsb_double'] });
  });

  it('NLB single side offers Non Lit (prefilled) and Lit', () => {
    expect(mediaBom('NLB', 'Single side', lookup)).toMatchObject({ id: 'a2', status: 'MAPPED', boardType: 'non_lit', boardTypes: ['non_lit', 'lit'] });
  });

  it('NLB double side is not developed in BOM yet', () => {
    expect(mediaBom('NLB', 'Double side', lookup)).toMatchObject({ status: 'NOT_DEVELOPED', boardType: null, boardTypes: [], note: 'Non-Lit Board – Double side: not yet developed in BOM' });
  });

  it('Acrylic, Foam Vinyl and every other media are "not yet developed", nothing prefilled', () => {
    for (const code of ['ACRYLIC', 'FOAM_VINYL', 'OWV', 'MDF_GSB']) {
      const m = mediaBom(code, 'Single side', lookup);
      expect(m.status).toBe('NOT_DEVELOPED');
      expect(m.boardType).toBeNull();
      expect(m.note).toMatch(/not yet developed in BOM$/);
    }
    expect(mediaBom('FOAM_VINYL', '', lookup).note).toBe('Foam Board with Vinyl: not yet developed in BOM');
  });

  it('the media NAME never matches (only the catalog code does)', () => {
    expect(mediaBom('Non-Lit Board', 'Single side', lookup)).toMatchObject({ id: null, status: 'NOT_DEVELOPED' });
  });

  it('works without a catalog lookup (code table only)', () => {
    expect(boardTypeOf('GSB', 'Double side')).toBe('gsb_double');
    expect(boardTypeOf('NLB', 'Single side')).toBe('non_lit');
    expect(boardTypeOf('MDF_GSB', 'Single side')).toBeUndefined();
    expect(boardTypeOf('SOMETHING', 'Single side')).toBeUndefined();
  });
});
