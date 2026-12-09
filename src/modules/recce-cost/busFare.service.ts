import ExcelJS from 'exceljs';
import { Readable } from 'node:stream';
import { z } from 'zod';
import { AppError } from '../../common/errors';
import { escapeRegex, type Actor } from '../../common/query';
import { tabularFile } from '../../common/tabular';
import { loadXlsx } from '../../common/xlsxLoad';
import { recordAudit } from '../audit/audit.service';
import { User } from '../users/user.model';
import { BUS_CATEGORIES, BusFare } from './recceCost.model';

/** City-to-city bus fare master. No fare is invented: a route without an active row is "Fare not configured". */
export const FARE_NOT_CONFIGURED = 'Fare not configured';
const MAX_IMPORT_ROWS = 2000;
const city = z.string().trim().min(2, 'Enter the city').max(80).regex(/^[\p{L}\p{N} .'()-]+$/u, 'Letters, numbers and . - ( ) only');
const routeKeyOf = (from: string, to: string, category: string) => `${from.trim().toLowerCase().replace(/\s+/g, ' ')}|${to.trim().toLowerCase().replace(/\s+/g, ' ')}|${category}`;

export const fareBody = z.object({
  fromCity: city,
  toCity: city,
  category: z.enum(BUS_CATEGORIES),
  /** One-way fare per person in INR. */
  oneWayFare: z.coerce.number().min(0).max(100_000),
  effectiveFrom: z.coerce.date(),
  source: z.string().trim().min(3, 'Say where the fare comes from (for example "TNSTC counter, 12 Nov 2026")').max(200),
  lastVerifiedOn: z.coerce.date(),
  active: z.boolean().default(true),
  /** Needed whenever the route already has a fare (it is then a revision). */
  reason: z.string().trim().max(300).optional(),
}).superRefine((v, ctx) => {
  if (v.fromCity.trim().toLowerCase() === v.toCity.trim().toLowerCase()) ctx.addIssue({ code: 'custom', path: ['toCity'], message: 'From and To city cannot be the same' });
  if (v.lastVerifiedOn.getTime() > Date.now() + 86_400_000) ctx.addIssue({ code: 'custom', path: ['lastVerifiedOn'], message: 'Last verified date cannot be in the future' });
});
export type FareBody = z.infer<typeof fareBody>;

export const fareListQuery = z.object({
  q: z.string().trim().max(80).optional(),
  category: z.enum(BUS_CATEGORIES).optional(),
  active: z.enum(['true', 'false']).optional(),
});

const view = (r: any, state: string) => ({
  id: String(r._id), fromCity: r.fromCity, toCity: r.toCity, category: r.category, oneWayFare: r.oneWayFare, effectiveFrom: r.effectiveFrom,
  source: r.source, lastVerifiedOn: r.lastVerifiedOn, active: r.active !== false, reason: r.reason ?? null, previousFare: r.previousFare ?? null,
  createdBy: r.createdByName ?? null, createdAt: r.createdAt, routeKey: r.routeKey, state,
});

/** The fare row in force for a route at a date, or null (nothing saved yet, or the newest row is inactive). */
async function inForce(routeKey: string, at: Date) {
  return BusFare.findOne({ routeKey, effectiveFrom: { $lte: at } }).sort({ effectiveFrom: -1, createdAt: -1 }).lean();
}

/** Current and scheduled fares, one row per route + category, newest effective date first. */
export async function listFares(q: z.infer<typeof fareListQuery>, now = new Date()) {
  const filter: Record<string, unknown> = {};
  if (q.category) filter.category = q.category;
  if (q.q) { const re = new RegExp(escapeRegex(q.q), 'i'); filter.$or = [{ fromCity: re }, { toCity: re }]; }
  const rows = await BusFare.find(filter).sort({ effectiveFrom: -1, createdAt: -1 }).limit(5000).lean();
  const seen = new Set<string>();
  const out: ReturnType<typeof view>[] = [];
  for (const r of rows) {
    if (r.effectiveFrom > now) { out.push(view(r, 'SCHEDULED')); continue; }
    if (seen.has(r.routeKey)) continue;
    seen.add(r.routeKey);
    if (q.active && String(r.active !== false) !== q.active) continue;
    out.push(view(r, 'CURRENT'));
  }
  return out.sort((a, b) => +new Date(b.effectiveFrom) - +new Date(a.effectiveFrom) || a.fromCity.localeCompare(b.fromCity));
}

/** Every revision of one route + category, newest first. */
export async function fareHistory(routeKey: string, now = new Date()) {
  const rows = await BusFare.find({ routeKey }).sort({ effectiveFrom: -1, createdAt: -1 }).lean();
  const cur = rows.find((r) => r.effectiveFrom <= now)?._id;
  return rows.map((r) => view(r, r.effectiveFrom > now ? 'SCHEDULED' : String(r._id) === String(cur) ? 'CURRENT' : 'HISTORICAL'));
}

export async function lookupFare(from: string, to: string, category: string, at: Date = new Date()) {
  const key = routeKeyOf(from, to, category);
  const r = await inForce(key, at);
  if (!r || r.active === false) return { configured: false as const, message: FARE_NOT_CONFIGURED, fromCity: from, toCity: to, category };
  return { configured: true as const, fromCity: r.fromCity, toCity: r.toCity, category: r.category, oneWayFare: r.oneWayFare, source: r.source, lastVerifiedOn: r.lastVerifiedOn, effectiveFrom: r.effectiveFrom };
}

type Outcome = { created: true; revision: boolean } | { created: false; reason: string };
async function saveOne(body: FareBody, actor: Actor, byName: string | undefined, importing = false): Promise<Outcome> {
  const routeKey = routeKeyOf(body.fromCity, body.toCity, body.category);
  const latest = await BusFare.findOne({ routeKey }).sort({ effectiveFrom: -1, createdAt: -1 }).lean();
  const current = await inForce(routeKey, body.effectiveFrom);
  if (latest && !body.reason && !importing) throw new AppError(422, 'VALIDATION_ERROR', 'Validation failed', [{ path: 'reason', message: 'This route already has a fare: say why it is revised' }]);
  if (await BusFare.exists({ routeKey, effectiveFrom: body.effectiveFrom })) {
    if (importing) return { created: false, reason: 'A fare with this effective date already exists' };
    throw AppError.conflict('A fare for this route already starts at that date and time; choose a later effective date');
  }
  if (importing && current && current.oneWayFare === body.oneWayFare && (current.active !== false) === body.active) return { created: false, reason: 'No change from the current fare' };
  const doc = await BusFare.create({
    fromCity: body.fromCity, toCity: body.toCity, category: body.category, routeKey, oneWayFare: body.oneWayFare, effectiveFrom: body.effectiveFrom,
    source: body.source, lastVerifiedOn: body.lastVerifiedOn, active: body.active, reason: body.reason ?? (importing ? 'Excel import' : 'First fare'),
    previousFare: current?.oneWayFare, createdBy: actor.id, createdByName: byName,
  });
  await recordAudit({
    actor, action: latest ? 'BUS_FARE_REVISION' : 'BUS_FARE_CREATE', entity: 'BusFare', entityId: doc._id, reason: `${body.fromCity} → ${body.toCity} (${body.category}) ₹${body.oneWayFare}${body.reason ? ` · ${body.reason}` : ''}`,
    changes: [{ field: 'oneWayFare', oldValue: current?.oneWayFare as never, newValue: body.oneWayFare as never }, { field: 'active', oldValue: current?.active as never, newValue: body.active as never }],
  });
  return { created: true, revision: !!latest };
}

export async function saveFare(body: FareBody, actor: Actor) {
  const user = await User.findById(actor.id).select('name').lean();
  await saveOne(body, actor, user?.name);
  const key = routeKeyOf(body.fromCity, body.toCity, body.category);
  return (await fareHistory(key))[0];
}

// ---------- Excel / CSV import ----------
const norm = (t: string) => t.toLowerCase().replace(/[._]/g, ' ').replace(/\s+/g, ' ').trim();
const text = (v: ExcelJS.CellValue): string => {
  if (v == null) return '';
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === 'object') return 'richText' in v ? v.richText.map((x) => x.text).join('') : 'result' in v ? String(v.result ?? '') : 'text' in v ? String(v.text) : '';
  return String(v).trim();
};
const COLS: Record<string, RegExp> = {
  from: /^(from|from city|origin)$/, to: /^(to|to city|destination)$/, category: /^(category|bus category|service|service category|bus type)$/,
  fare: /^(fare|one way fare|oneway fare|one way fare inr|amount)$/, effective: /^(effective from|effective date|effective)$/,
  source: /^(source|fare source)$/, verified: /^(last verified|last verified on|verified on|last verified date)$/, active: /^(active|status)$/,
};
const parseDate = (t: string) => {
  const m = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/.exec(t);
  const d = m ? new Date(`${m[3]}-${m[2]!.padStart(2, '0')}-${m[1]!.padStart(2, '0')}T00:00:00+05:30`) : /^\d{4}-\d{2}-\d{2}$/.test(t) ? new Date(`${t}T00:00:00+05:30`) : new Date(t);
  return Number.isNaN(d.getTime()) ? null : d;
};

export async function importFares(file: { originalname: string; buffer: Buffer } | undefined, actor: Actor) {
  if (!file) throw AppError.badRequest('Choose an .xlsx or .csv file');
  const wb = new ExcelJS.Workbook();
  try {
    if (/\.csv$/i.test(file.originalname)) await wb.csv.read(Readable.from(file.buffer), { map: (v: unknown) => v }); // keep every cell as text: no date guessing in the server time zone
    else if (/\.xlsx$/i.test(file.originalname)) await loadXlsx(wb, file.buffer);
    else throw AppError.badRequest('Upload an .xlsx or .csv file');
  } catch (e) {
    if (e instanceof AppError) throw e;
    throw AppError.badRequest('The file could not be read. Use the sample sheet.');
  }
  const ws = wb.worksheets[0];
  if (!ws) throw AppError.badRequest('The file has no sheet');
  let col: Record<string, number> = {};
  let head = 0;
  for (let n = 1; n <= Math.min(ws.rowCount, 6) && !head; n++) {
    const f: Record<string, number> = {};
    ws.getRow(n).eachCell((c, i) => { const h = norm(text(c.value)); for (const [k, re] of Object.entries(COLS)) if (f[k] == null && re.test(h)) f[k] = i; });
    if (f.from && f.to && f.fare) { col = f; head = n; }
  }
  if (!head) throw AppError.badRequest('The sheet needs From, To and Fare columns (and Category, Effective From, Source, Last Verified). Use the sample sheet.');
  if (ws.rowCount - head > MAX_IMPORT_ROWS) throw AppError.badRequest(`Import at most ${MAX_IMPORT_ROWS} rows at a time`);
  const user = await User.findById(actor.id).select('name').lean();
  const result = { created: 0, revised: 0, skipped: [] as { row: number; reason: string }[] };
  for (let n = head + 1; n <= ws.rowCount; n++) {
    const g = (k: string) => (col[k] ? text(ws.getRow(n).getCell(col[k]!).value) : '');
    if (!g('from') && !g('to') && !g('fare')) continue;
    const eff = g('effective') ? parseDate(g('effective')) : new Date();
    const ver = g('verified') ? parseDate(g('verified')) : null;
    if (!eff || !ver) { result.skipped.push({ row: n, reason: 'Effective From and Last Verified must be dates (DD-MM-YYYY or YYYY-MM-DD)' }); continue; }
    const act = g('active').toLowerCase();
    const parsed = fareBody.safeParse({
      fromCity: g('from'), toCity: g('to'), category: (g('category') || 'ORDINARY').toUpperCase().replace(/\s+/g, '_'), oneWayFare: g('fare').replace(/[₹,\s]/g, ''),
      effectiveFrom: eff, source: g('source'), lastVerifiedOn: ver, active: !['no', 'false', 'inactive', '0'].includes(act),
    });
    if (!parsed.success) { result.skipped.push({ row: n, reason: parsed.error.issues.map((i) => i.message).join('; ') }); continue; }
    if (g('fare') === '') { result.skipped.push({ row: n, reason: 'Fare is empty: nothing is guessed' }); continue; }
    try {
      const out = await saveOne(parsed.data, actor, user?.name, true);
      if (out.created) { if (out.revision) result.revised++; else result.created++; } else result.skipped.push({ row: n, reason: out.reason });
    } catch (e) {
      result.skipped.push({ row: n, reason: e instanceof Error ? e.message : 'Could not save' });
    }
  }
  await recordAudit({ actor, action: 'BUS_FARE_IMPORT', entity: 'BusFare', entityId: actor.id, reason: `${result.created} new, ${result.revised} revised, ${result.skipped.length} skipped` });
  return result;
}

export const sampleSheet = () =>
  tabularFile('xlsx', 'Bus fares', [
    { header: 'From City', value: (r) => r.from }, { header: 'To City', value: (r) => r.to }, { header: 'Category', value: (r) => r.cat },
    { header: 'One Way Fare', value: (r) => r.fare }, { header: 'Effective From', value: (r) => r.eff }, { header: 'Source', value: (r) => r.src, width: 30 },
    { header: 'Last Verified', value: (r) => r.ver }, { header: 'Active', value: (r) => r.act },
  ], [{ from: 'Example City A', to: 'Example City B', cat: 'EXPRESS', fare: '', eff: '2026-12-01', src: 'Replace with the real source', ver: '2026-12-01', act: 'Yes' }]);
