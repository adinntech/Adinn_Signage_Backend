import { CatalogMedia } from '../catalog/catalog.model';

/**
 * Which BOM Studio board type(s) a Recce board can be designed as (user decision 2026-12-22).
 * Developed in BOM Studio so far, and nothing else:
 *   GSB, single side  -> GSB Single          GSB, double side -> GSB Double side
 *   NLB, single side  -> Non Lit (prefilled) or Lit, Production picks
 * Every other media (NLB double side, Acrylic, Foam Vinyl, One-Way Vision, Plain Vinyl, MDF ...) is NOT_DEVELOPED: it is still listed
 * for the project, with the note "not yet developed in BOM", and nothing is prefilled.
 *
 * A board is matched through its media-catalog RECORD (the board stores the catalog code; the record's `_id` travels with the board in
 * the feed). The media NAME is never used to match. The catalog code is the key of the table below.
 */
export type BomMediaStatus = 'MAPPED' | 'NOT_DEVELOPED';
export interface BomMedia {
  /** `_id` of the CatalogMedia record (null when the code is not in the catalog). */
  id: string | null;
  code: string;
  name: string;
  side: string;
  status: BomMediaStatus;
  /** Prefilled BOM board type (first of `boardTypes`); null when not mapped. */
  boardType: string | null;
  /** Every BOM board type this media may be designed as (NLB single: Non Lit and Lit). */
  boardTypes: string[];
  note: string;
}

const RULES: Record<string, { single?: string[]; double?: string[] }> = {
  GSB: { single: ['gsb_single'], double: ['gsb_double'] },
  NLB: { single: ['non_lit', 'lit'] },
};

export type CatalogLookup = Map<string, { id: string; code: string; name: string }>;

/** Catalog records by upper-case code. */
export async function catalogLookup(): Promise<CatalogLookup> {
  const rows = await CatalogMedia.find({}).select('code name').lean();
  return new Map(rows.map((r) => [String(r.code).toUpperCase(), { id: String(r._id), code: String(r.code).toUpperCase(), name: String(r.name) }]));
}

export function mediaBom(mediaType: string | null | undefined, side: string | null | undefined, lookup?: CatalogLookup): BomMedia {
  const code = String(mediaType ?? '').trim().toUpperCase();
  const rec = lookup?.get(code);
  const name = rec?.name ?? String(mediaType ?? '').trim();
  const sideLabel = /double/i.test(String(side ?? '')) ? 'Double side' : /single/i.test(String(side ?? '')) ? 'Single side' : '';
  const base = { id: rec?.id ?? null, code, name, side: sideLabel };
  const types = RULES[code]?.[sideLabel === 'Double side' ? 'double' : 'single'];
  if (types?.length) return { ...base, status: 'MAPPED', boardType: types[0]!, boardTypes: types, note: '' };
  return { ...base, status: 'NOT_DEVELOPED', boardType: null, boardTypes: [], note: `${[name || 'This media', sideLabel].filter(Boolean).join(' – ')}: not yet developed in BOM` };
}
