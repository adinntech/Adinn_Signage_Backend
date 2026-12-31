import { Types } from 'mongoose';
import type { z } from 'zod';
import { fileContent, readStoredFile } from '../files/file.service';
import type { StoredFile } from '../files/storedFile.schema';
import { SalesOrder } from '../sales/sales.model';
import { exportShops, suggestionMatcher } from '../sales/handover.service';
import { AppError } from '../../common/errors';
import { nextSeqBlock } from '../../common/counter.model';
import { pageMeta, type Actor } from '../../common/query';
import { assertNotCancelled } from '../../common/project-access';
import { recordAudit } from '../audit/audit.service';
import { notifyProjectParty } from '../notifications/notification.service';
import { Project, Requirement } from '../projects/project.model';
import { addressChanged, PIN_TEXT_FIELDS, pinMissingInBackground } from '../allocation/allocation.pins';
import { parseWorkbook } from './excel.service';
import {
  autoMap, dupKeysOf, normalise, refineByContent, sqftOf, validateMapping,
  type MapTarget, type MappableField, type RowIssue, type Scenario, type Unit,
} from './site.fields';
import { ImportBatch, ImportRow, Site } from './site.model';
import { requireProject, syncSiteCount, tellRecceAboutNewShops } from './site.service';
import type { bulkSkipBody, commitBody, previewBody, rowListQuery, rowPatch } from './site.validators';

const CHUNK = 1000;
type Mapping = Record<string, MapTarget>;
type DupPolicy = 'skip' | 'import' | 'update';

async function getBatch(projectId: string, batchId: string) {
  const b = await ImportBatch.findOne({ _id: batchId, project: projectId });
  if (!b) throw AppError.notFound('Import not found');
  return b;
}

export async function defaultScenario(projectId: string): Promise<Scenario> {
  const r = await Requirement.findOne({ project: projectId }).select('siteDataScenario').lean();
  return (r?.siteDataScenario as Scenario | undefined) ?? 'MEASUREMENT_REQUIRED';
}

// ---- 1. upload & parse ----
export async function uploadSheet(projectId: string, file: { buffer: Buffer; originalname: string; size: number }, actor: Actor, sourceFileId?: string, slot?: number, suggest?: ((raw: Record<string, unknown>) => unknown[] | undefined) | null) {
  await requireProject(projectId);
  await assertNotCancelled(projectId);
  const parsed = await parseWorkbook(file.buffer, file.originalname);
  const scenario = await defaultScenario(projectId);
  const mapping = refineByContent(autoMap(parsed.headers), parsed.headers, parsed.rows.map((r) => r.raw));
  const batch = await ImportBatch.create({
    project: projectId, fileName: file.originalname.slice(0, 200), fileSize: file.size, sheetName: parsed.sheetName,
    headers: parsed.headers, mapping, scenario, totalRows: parsed.rows.length, createdBy: actor.id, sourceFileId, ...(slot && slot > 1 ? { slot } : {}),
  });
  // Extracting the same project file again starts from what was already corrected, not from the untouched sheet.
  const carried = sourceFileId ? await previousEdits(projectId, sourceFileId, String(batch._id)) : new Map<number, { overrides: unknown; edits: unknown[] }>();
  for (let i = 0; i < parsed.rows.length; i += CHUNK) {
    await ImportRow.insertMany(parsed.rows.slice(i, i + CHUNK).map((r) => ({ batch: batch._id, rowNumber: r.rowNumber, raw: r.raw, ...(carried.get(r.rowNumber) ?? {}), ...(suggest ? { suggestedMedia: suggest(r.raw) } : {}) })), { ordered: false });
  }
  const sample = parsed.rows.slice(0, 8);
  return { batch: batch.toObject(), suggestedMapping: mapping, sample, problems: validateMapping(mapping, scenario), sheets: parsed.sheets };
}

/** The corrections (values + history) typed in the most recent earlier import of this same project file, by sheet row number. */
async function previousEdits(projectId: string, sourceFileId: string, exceptBatch: string) {
  const out = new Map<number, { overrides: unknown; edits: unknown[] }>();
  const batches = await ImportBatch.find({ project: projectId, sourceFileId, _id: { $ne: exceptBatch }, status: { $ne: 'DISCARDED' } }).sort({ createdAt: -1 }).select('_id').lean();
  for (const b of batches) {
    const rows = await ImportRow.find({ batch: b._id, overrides: { $exists: true, $ne: null } }).select('rowNumber overrides edits').lean();
    if (!rows.length) continue;
    for (const r of rows) out.set(r.rowNumber, { overrides: r.overrides, edits: (r.edits ?? []) as unknown[] });
    break;
  }
  return out;
}

/**
 * "Extract" for a sheet the project already holds (the Excel BD attached): reads the stored file and stages it exactly like an
 * upload, so Operations never has to download and re-upload it. Review and commit then work as for any import.
 */
/** A file the BD / Client Servicing attached to the sales order (handover documents, shop lists, chat files) of this project. */
async function uploadFromHandoverFile(projectId: string, fileId: string, actor: Actor) {
  const project = await Project.findOne({ _id: projectId, deletedAt: null }).select('salesOrder').lean();
  const order = project?.salesOrder ? await SalesOrder.findOne({ _id: project.salesOrder, deletedAt: null }).select('handoverDocumentsArray.file handoverDocumentsArray.slot handoverMessagesArray.attachments salesprofile.attachments').lean() : null;
  // Every place the Attachments panel lists files from: uploaded handover documents, chat files and the files of the project code request mails.
  const all: (StoredFile | null | undefined)[] = [
    ...(order?.handoverDocumentsArray ?? []).map((d) => d.file as StoredFile | undefined),
    ...(order?.handoverMessagesArray ?? []).flatMap((m) => (m.attachments ?? []) as StoredFile[]),
    ...((order as { salesprofile?: { attachments?: StoredFile[] }[] } | null)?.salesprofile ?? []).flatMap((e) => (e.attachments ?? []) as StoredFile[]),
  ];
  const file = all.find((f) => f && String(f.fileId) === fileId);
  if (!file) throw AppError.notFound('That file is not an attachment of this project');
  const { name, content } = await readStoredFile(file);
  if (!/.(xlsx|csv)$/i.test(name)) throw AppError.badRequest('Only Excel (.xlsx) or CSV files can be extracted');
  // 2026-12-20: a Slot 2, 3... shop list: its shops are tagged with the slot when committed.
  const slot = (order?.handoverDocumentsArray ?? []).find((d) => String((d.file as StoredFile | undefined)?.fileId) === fileId)?.slot ?? undefined;
  // 2026-12-31: Suggested Media Types of the matching shop table rows ride along to the staged rows (then the Sites).
  const suggest = project?.salesOrder ? await suggestionMatcher(String(project.salesOrder), slot) : null;
  // 2026-12-21: a Slot 2+ list is read from the shop table (Client Servicing may edit it until it is extracted), not the raw upload.
  if (slot && slot > 1 && project?.salesOrder) {
    const t = await exportShops(String(project.salesOrder), slot);
    return uploadSheet(projectId, { buffer: t.buffer, originalname: name.replace(/\.(xlsx|csv)$/i, '') + '.xlsx', size: t.buffer.length }, actor, fileId, slot, suggest);
  }
  return uploadSheet(projectId, { buffer: content, originalname: name, size: content.length }, actor, fileId, slot ?? undefined, suggest);
}

export async function uploadFromProjectFile(projectId: string, fileId: string, actor: Actor) {
  await requireProject(projectId);
  const holds = await Project.exists({ _id: projectId, files: { $elemMatch: { _id: fileId, category: { $in: ['BD_CLIENT_DETAILS', 'OPS_SURVEY_PROOF'] }, deletedAt: null } } });
  if (!holds) return uploadFromHandoverFile(projectId, fileId, actor);
  const { stream, name } = await fileContent(fileId, actor);
  if (!/\.(xlsx|csv)$/i.test(name)) throw AppError.badRequest('Only Excel (.xlsx) or CSV files can be extracted');
  const chunks: Buffer[] = [];
  for await (const c of stream as AsyncIterable<Buffer | string>) chunks.push(typeof c === 'string' ? Buffer.from(c) : c);
  const buffer = Buffer.concat(chunks);
  return uploadSheet(projectId, { buffer, originalname: name, size: buffer.length }, actor, fileId);
}

// ---- 2. apply mapping + validate ----
function rawFor(raw: Record<string, string>, mapping: Mapping) {
  const out: Partial<Record<MappableField, string>> = {};
  const extra: Record<string, string> = {};
  for (const [header, target] of Object.entries(mapping)) {
    const v = raw[header] ?? '';
    if (target === 'ignore') continue;
    if (target === 'extra') { if (v) extra[header] = v; continue; }
    out[target] = v;
  }
  return { out, extra };
}

interface Evaluated { state: 'VALID' | 'WARNING' | 'ERROR'; mapped: Record<string, unknown>; extra: Record<string, string>; errors: RowIssue[]; warnings: RowIssue[] }
function evaluate(raw: Record<string, string>, mapping: Mapping, scenario: Scenario, unit: Unit, overrides?: Record<string, unknown> | null): Evaluated {
  const { out, extra } = rawFor(raw, mapping);
  // What the person corrected in the review step wins over the sheet value, every time the rows are evaluated again.
  const n = normalise({ ...out, ...(overrides ?? {}) } as never, { scenario, defaultUnit: unit });
  const state = n.errors.length ? 'ERROR' : n.warnings.length ? 'WARNING' : 'VALID';
  return { state, mapped: n.value as Record<string, unknown>, extra, errors: n.errors, warnings: n.warnings };
}

/** Rows the commit will really bring in: not an error, not skipped, and (policy "skip") not a duplicate. */
const importableFilter = (batchId: string, policy: string): Record<string, unknown> => ({
  batch: new Types.ObjectId(batchId), state: { $ne: 'ERROR' }, skipped: { $ne: true }, ...(policy === 'skip' ? { 'dup.type': { $nin: ['FILE', 'EXISTING'] } } : {}),
});

async function existingKeys(projectId: string) {
  // Worked out from the stored fields (not the stored dupKey) so shops imported under the older rule are still recognised.
  const rows = await Site.find({ project: projectId, deletedAt: null }).sort({ seq: 1 }).select('shopName dealerName location mobile siteCode importBatch sourceRow').lean();
  const files = new Map((await ImportBatch.find({ project: projectId }).select('fileName').lean()).map((b) => [String(b._id), b.fileName ?? '']));
  const byKey = new Map<string, string>();
  const label = new Map<string, string>();
  for (const r of rows) {
    label.set(String(r._id), `${r.siteCode ?? ''} ${r.shopName || r.dealerName || ''}`.trim());
    // The row this shop came from in its sheet: the same row of the same file is the same shop, even after its name or mobile was corrected.
    const file = r.importBatch ? files.get(String(r.importBatch)) : '';
    const src = file && r.sourceRow ? [sourceKey(file, r.sourceRow)] : [];
    for (const k of [...src, ...dupKeysOf(r as never, IMPORT_DUP)]) if (!byKey.has(k)) byKey.set(k, String(r._id));
  }
  return { byKey, label };
}

/** Identity of a sheet row: file name + row number. Put first in a row's keys so it wins over a mobile / name match. */
const IMPORT_DUP = { mobile: false };
const sourceKey = (fileName: string, rowNumber: number) => `src:${fileName}#${rowNumber}`;
const rowKeys = (fileName: string | undefined, rowNumber: number, v: unknown) => [...(fileName ? [sourceKey(fileName, rowNumber)] : []), ...dupKeysOf(v as never, IMPORT_DUP)];

/** Says exactly which shop already holds the number / name, and which of the two matched. */
function existingMessage(keys: string[], id: string, byKey: Map<string, string>, label: Map<string, string>) {
  const k = keys.find((x) => byKey.get(x) === id) ?? '';
  if (k.startsWith('src:')) return `This row of the file was already imported as ${label.get(id) || 'a shop'}`;
  const why = k.startsWith('mob:') ? `Mobile ${k.slice(4)} is already used by` : 'Same shop + dealer + location as';
  return `${why} ${label.get(id) || 'a shop'} in this project`;
}

export async function previewImport(projectId: string, batchId: string, body: z.infer<typeof previewBody>) {
  const batch = await getBatch(projectId, batchId);
  if (['COMMITTING', 'COMMITTED'].includes(batch.status)) throw AppError.conflict('This import is already committed');
  const scenario = body.scenario ?? (batch.scenario as Scenario) ?? 'MEASUREMENT_REQUIRED';
  const mapping = body.mapping as Mapping;
  for (const h of Object.keys(mapping)) if (!batch.headers.includes(h)) throw AppError.badRequest(`Unknown column "${h}"`);
  const problems = validateMapping(mapping, scenario);
  if (problems.length) throw AppError.badRequest('Column mapping is incomplete', problems.map((message) => ({ path: 'mapping', message })));

  const { byKey, label } = await existingKeys(projectId);
  const seenKey = new Map<string, number>();
  const summary = { valid: 0, warning: 0, error: 0, duplicates: 0, skipped: 0 };
  const ops: any[] = [];

  const cursor = ImportRow.find({ batch: batchId }).sort({ rowNumber: 1 }).lean().cursor();
  for await (const row of cursor) {
    const e = evaluate(row.raw as Record<string, string>, mapping, scenario, body.defaultUnit, row.overrides as Record<string, unknown> | undefined);
    let dup: { type: 'FILE' | 'EXISTING'; ref: string } | null = null;
    const warnings = [...e.warnings];
    const keys = rowKeys(batch.fileName ?? undefined, row.rowNumber, e.mapped);
    const dupKey = dupKeysOf(e.mapped as never, IMPORT_DUP).join(' ');
    const inFileRow = keys.map((k) => seenKey.get(k)).find((n) => n !== undefined);
    if (inFileRow !== undefined) {
      dup = { type: 'FILE', ref: String(inFileRow) };
      warnings.push({ field: 'shopName', code: 'DUPLICATE_IN_FILE', message: `Same shop + dealer + location as row ${inFileRow} in this file` });
    } else {
      for (const k of keys) seenKey.set(k, row.rowNumber);
      const existing = keys.map((k) => byKey.get(k)).find(Boolean);
      if (existing) {
        dup = { type: 'EXISTING', ref: existing };
        warnings.push({ field: 'shopName', code: 'DUPLICATE_EXISTING', message: existingMessage(keys, existing, byKey, label) });
      }
    }
    const state = e.errors.length ? 'ERROR' : warnings.length ? 'WARNING' : 'VALID';
    summary[state === 'ERROR' ? 'error' : state === 'WARNING' ? 'warning' : 'valid']++;
    if (dup) summary.duplicates++;
    if (row.skipped) summary.skipped++;
    ops.push({
      updateOne: { filter: { _id: row._id }, update: { $set: { mapped: e.mapped, extra: e.extra, errors: e.errors, warnings, state, dupKey, dup } } },
    });
    if (ops.length >= CHUNK) await ImportRow.bulkWrite(ops.splice(0));
  }
  if (ops.length) await ImportRow.bulkWrite(ops);
  const importable = await ImportRow.countDocuments(importableFilter(batchId, body.duplicatePolicy));
  batch.set({ mapping, scenario, defaultUnit: body.defaultUnit, duplicatePolicy: body.duplicatePolicy, status: 'PREVIEWED', summary: { ...summary, importable } });
  await batch.save();
  return batch.toObject();
}

export async function listRows(projectId: string, batchId: string, q: z.infer<typeof rowListQuery>) {
  const batch = await getBatch(projectId, batchId);
  const filter: Record<string, unknown> = { batch: new Types.ObjectId(batchId) };
  if (q.state === 'DUPLICATE') filter['dup.type'] = { $in: ['FILE', 'EXISTING'] };
  else if (q.state === 'IMPORT') Object.assign(filter, importableFilter(batchId, batch.duplicatePolicy ?? 'skip'));
  else if (q.state) filter.state = q.state;
  const [items, total] = await Promise.all([
    ImportRow.find(filter).sort({ rowNumber: 1 }).skip((q.page - 1) * q.limit).limit(q.limit).lean(),
    ImportRow.countDocuments(filter),
  ]);
  return { items, meta: pageMeta(q.page, q.limit, total) };
}

/** Inline fix of a staged row: edits the normalised values, re-validates, keeps duplicate flags. */
/**
 * Works the duplicate flags out again for the whole staged file, in sheet order, from the values as they are NOW (after edits).
 * Keeps the review numbers equal to what the commit will really do (a typed mobile number can make a row a duplicate).
 */
async function reflagDuplicates(projectId: string, batchId: string, fileName?: string) {
  const { byKey, label } = await existingKeys(projectId);
  const seenKey = new Map<string, number>();
  const ops: any[] = [];
  const cursor = ImportRow.find({ batch: batchId }).sort({ rowNumber: 1 }).lean().cursor();
  for await (const row of cursor) {
    const keys = rowKeys(fileName, row.rowNumber, row.mapped ?? {});
    let dup: { type: 'FILE' | 'EXISTING'; ref: string } | null = null;
    const inFileRow = keys.map((k) => seenKey.get(k)).find((n) => n !== undefined);
    if (inFileRow !== undefined) dup = { type: 'FILE', ref: String(inFileRow) };
    else {
      for (const k of keys) seenKey.set(k, row.rowNumber);
      const existing = keys.map((k) => byKey.get(k)).find(Boolean);
      if (existing) dup = { type: 'EXISTING', ref: existing };
    }
    const warnings = ((row.warnings ?? []) as RowIssue[]).filter((w) => !String(w.code).startsWith('DUPLICATE_'));
    if (dup?.type === 'FILE') warnings.push({ field: 'shopName', code: 'DUPLICATE_IN_FILE', message: `Same shop + dealer + location as row ${dup.ref} in this file` });
    if (dup?.type === 'EXISTING') warnings.push({ field: 'shopName', code: 'DUPLICATE_EXISTING', message: existingMessage(keys, dup.ref, byKey, label) });
    const state = (row.errors ?? []).length ? 'ERROR' : warnings.length ? 'WARNING' : 'VALID';
    const dupKey = dupKeysOf((row.mapped ?? {}) as never, IMPORT_DUP).join(' ');
    if (state === row.state && dupKey === row.dupKey && (dup?.type ?? null) === (row.dup?.type ?? null) && (dup?.ref ?? null) === (row.dup?.ref ?? null)) continue;
    ops.push({ updateOne: { filter: { _id: row._id }, update: { $set: { warnings, state, dupKey, dup } } } });
    if (ops.length >= CHUNK) await ImportRow.bulkWrite(ops.splice(0));
  }
  if (ops.length) await ImportRow.bulkWrite(ops);
}

export async function patchRow(projectId: string, batchId: string, rowId: string, body: z.infer<typeof rowPatch>, actor?: Actor) {
  const batch = await getBatch(projectId, batchId);
  if (['COMMITTING', 'COMMITTED'].includes(batch.status)) throw AppError.conflict('This import is already committed');
  const row = await ImportRow.findOne({ _id: rowId, batch: batchId });
  if (!row) throw AppError.notFound('Row not found');
  if (body.skipped !== undefined) row.skipped = body.skipped;
  if (body.mapped) {
    const before = (row.mapped ?? {}) as Record<string, unknown>;
    const merged = { ...before, ...body.mapped } as Record<string, unknown>;
    const n = normalise(merged as never, { scenario: batch.scenario as Scenario, defaultUnit: batch.defaultUnit as Unit });
    const warnings = [...n.warnings];
    const dupKey = dupKeysOf(n.value as never, IMPORT_DUP).join(' ');
    let dup = row.dup?.type && row.dup.type !== 'DEALER' ? { type: row.dup.type, ref: row.dup.ref ?? '' } : null;
    if (dup && dupKey !== row.dupKey) dup = null; // identity changed: the flags are worked out again for the whole file below
    row.set({ mapped: n.value, errors: n.errors, warnings, state: n.errors.length ? 'ERROR' : warnings.length ? 'WARNING' : 'VALID', dupKey, dup });
    row.markModified('mapped');
    // Remember the typed value (kept when the columns are mapped again or the same file is extracted again) and who changed what.
    const overrides = { ...((row.overrides ?? {}) as Record<string, unknown>), ...body.mapped };
    row.set('overrides', overrides);
    row.markModified('overrides');
    for (const [field, to] of Object.entries(body.mapped)) {
      const from = before[field] === undefined || before[field] === null ? '' : String(before[field]);
      const next = to === undefined || to === null ? '' : String(to);
      if (from === next) continue;
      row.edits.push({ field, from, to: next, at: new Date(), by: actor?.id as never });
    }
  }
  await row.save();
  if (body.mapped) await reflagDuplicates(projectId, batchId, batch.fileName ?? undefined);
  const fresh = await ImportRow.findById(rowId);
  const [valid, warning, error, skipped, duplicates] = await Promise.all([
    ImportRow.countDocuments({ batch: batchId, state: 'VALID' }), ImportRow.countDocuments({ batch: batchId, state: 'WARNING' }),
    ImportRow.countDocuments({ batch: batchId, state: 'ERROR' }), ImportRow.countDocuments({ batch: batchId, skipped: true }),
    ImportRow.countDocuments({ batch: batchId, 'dup.type': { $in: ['FILE', 'EXISTING'] } }),
  ]);
  const importable = await ImportRow.countDocuments(importableFilter(batchId, batch.duplicatePolicy ?? 'skip'));
  batch.summary = { valid, warning, error, skipped, duplicates, importable } as never;
  await batch.save();
  return { row: (fresh ?? row).toObject(), summary: batch.summary };
}

// ---- 3. commit ----
export async function commitImport(projectId: string, batchId: string, body: z.infer<typeof commitBody>, actor: Actor) {
  const project = await requireProject(projectId);
  await assertNotCancelled(projectId);
  const locked = await ImportBatch.findOneAndUpdate({ _id: batchId, project: projectId, status: 'PREVIEWED' }, { status: 'COMMITTING' }, { returnDocument: 'after' });
  if (!locked) {
    const b = await getBatch(projectId, batchId);
    throw AppError.conflict(b.status === 'COMMITTED' ? 'This import was already committed' : 'Preview the import (map columns) before committing');
  }
  const policy = (body.duplicatePolicy ?? locked.duplicatePolicy) as DupPolicy;
  try {
    const scenario = locked.scenario as Scenario;
    const { byKey } = await existingKeys(projectId);
    const seen = new Set<string>();
    const toCreate: any[] = [];
    const toUpdate: { id: string; row: any }[] = [];
    let errorRows = 0, skippedRows = 0;

    const cursor = ImportRow.find({ batch: batchId }).sort({ rowNumber: 1 }).lean().cursor();
    for await (const row of cursor) {
      if (row.skipped) { skippedRows++; continue; }
      // A row still flagged ERROR (e.g. an invalid mobile) is never imported. Re-validating below would not catch it,
      // because the staged values already had the bad field removed. Fixing the row in the review step clears the flag.
      if (row.state === 'ERROR') { errorRows++; continue; }
      // Re-validate: rows may have been edited after preview.
      const n = normalise(row.mapped as never, { scenario, defaultUnit: locked.defaultUnit as Unit });
      if (n.errors.length) { errorRows++; continue; }
      const keys = rowKeys(locked.fileName ?? undefined, row.rowNumber, n.value);
      const dupKey = dupKeysOf(n.value as never, IMPORT_DUP)[0] ?? '';
      const inFile = keys.some((k) => seen.has(k));
      const existingId = keys.map((k) => byKey.get(k)).find(Boolean);
      keys.forEach((k) => seen.add(k));
      if (existingId && !inFile && policy === 'update') { toUpdate.push({ id: existingId, row: { ...row, n } }); continue; }
      if ((inFile || existingId) && policy !== 'import') { skippedRows++; continue; }
      toCreate.push({ ...row, n, dupKey });
    }

    let created = 0;
    const repin: unknown[] = []; // shops whose map pin must be found (new shops and shops whose address changed)
    if (toCreate.length) {
      const start = await nextSeqBlock(`site:${projectId}`, toCreate.length);
      for (let i = 0; i < toCreate.length; i += CHUNK) {
        const docs = toCreate.slice(i, i + CHUNK).map((r, j) => {
          const seq = start + i + j;
          const v = r.n.value;
          const extra = r.extra && Object.keys(r.extra).length ? r.extra : undefined;
          return {
            ...v, extra, project: projectId, scenario, seq, siteCode: `${project.code}-S${String(seq).padStart(3, '0')}`,
            sqft: sqftOf(v.width, v.height, v.unit ?? 'ft', v.quantity ?? 1), dupKey: r.dupKey,
            importBatch: batchId, sourceRow: r.rowNumber, createdBy: actor.id, updatedBy: actor.id, ...(locked.slot ? { slot: locked.slot } : {}),
            ...(r.suggestedMedia?.length ? { suggestedMedia: r.suggestedMedia } : {}),
          };
        });
        const res = await Site.insertMany(docs, { ordered: false });
        created += res.length;
        repin.push(...res.map((d) => d._id));
      }
    }
    let updated = 0;
    if (toUpdate.length) {
      for (let i = 0; i < toUpdate.length; i += CHUNK) {
        const chunk = toUpdate.slice(i, i + CHUNK);
        const olds = new Map((await Site.find({ _id: { $in: chunk.map((c) => c.id) } }).select(PIN_TEXT_FIELDS.join(' ')).lean()).map((o) => [String(o._id), o]));
        const ops = [];
        for (const { id, row } of chunk) {
          const v = row.n.value; // only non-blank values overwrite existing data
          const extra = row.extra ?? {};
          const set: Record<string, unknown> = { ...v, ...Object.fromEntries(Object.entries(extra).map(([k, val]) => [`extra.${k}`, val])), sqft: sqftOf(v.width, v.height, v.unit ?? 'ft', v.quantity ?? 1), updatedBy: actor.id };
          if (row.suggestedMedia?.length) set.suggestedMedia = row.suggestedMedia;
          const old = olds.get(String(id));
          const unset: Record<string, 1> = {};
          // A shop whose name or address changed gets its map pin found again from the new text (never keeps the old place).
          if (old && addressChanged(old as never, { ...old, ...v } as never)) {
            Object.assign(unset, { lat: 1, lng: 1, geoQuality: 1 }); // the new pin is found in the background after the import
            repin.push(id);
          }
          ops.push({ updateOne: { filter: { _id: id }, update: { $set: set, ...(Object.keys(unset).length ? { $unset: unset } : {}) } } });
        }
        const r = await Site.bulkWrite(ops);
        updated += r.modifiedCount;
      }
    }
    await syncSiteCount(projectId);
    pinMissingInBackground(repin);
    const result = { created, updated, skippedRows, errorRows };
    locked.set({ status: 'COMMITTED', result, committedAt: new Date() });
    await locked.save();
    // Corrections typed in the review step, listed in plain words so the activity timeline shows what was changed.
    const edited = await ImportRow.find({ batch: batchId, 'edits.0': { $exists: true } }).sort({ rowNumber: 1 }).select('rowNumber edits').lean();
    const editNote = edited.length
      ? `. Edited before import: ${edited.slice(0, 8).map((r) => `row ${r.rowNumber} (${(r.edits ?? []).map((e) => `${e.field}: ${e.from || 'empty'} → ${e.to || 'empty'}`).join(', ')})`).join('; ')}${edited.length > 8 ? ` and ${edited.length - 8} more rows` : ''}`
      : '';
    await recordAudit({ actor, action: 'IMPORT_SITES', entity: 'ImportBatch', entityId: locked._id, project: projectId, reason: `${locked.fileName}: ${created} created, ${updated} updated, ${skippedRows} skipped, ${errorRows} with errors${editNote}` });
    if (created > 0) await tellRecceAboutNewShops(projectId, created, actor);
    if (created > 0) {
      await notifyProjectParty(
        projectId,
        'owner',
        {
          kind: 'SHOPS_IMPORTED',
          title: 'Shop list imported',
          body: `${created} shop${created > 1 ? 's' : ''} imported into project ${project.code} from ${locked.fileName}${skippedRows + errorRows ? ` (${skippedRows + errorRows} rows skipped)` : ''}.`,
          dedupe: (r) => `import:${locked._id}:${r}`,
        },
        actor.id,
      );
    }
    return locked.toObject();
  } catch (e) {
    // Sites created so far are kept (each has importBatch); allow retry with remaining state.
    await ImportBatch.updateOne({ _id: batchId }, { status: 'FAILED' });
    throw e;
  }
}

export async function discardImport(projectId: string, batchId: string) {
  const b = await getBatch(projectId, batchId);
  if (b.status === 'COMMITTED' || b.status === 'COMMITTING') throw AppError.conflict('A committed import cannot be discarded');
  await ImportRow.deleteMany({ batch: batchId });
  b.status = 'DISCARDED';
  await b.save();
}

export async function listImports(projectId: string) {
  await requireProject(projectId);
  return ImportBatch.find({ project: projectId, status: { $in: ['COMMITTED', 'FAILED'] } })
    .sort({ createdAt: -1 }).limit(50).select('-headers -mapping').populate('createdBy', 'name').lean();
}

export async function getImport(projectId: string, batchId: string) {
  return (await getBatch(projectId, batchId)).toObject();
}


/** Skip (or restore) many staged rows at once: every duplicate, every row with an error, every warning, or all of them. */
export async function bulkSkip(projectId: string, batchId: string, body: z.infer<typeof bulkSkipBody>) {
  const batch = await getBatch(projectId, batchId);
  if (['COMMITTING', 'COMMITTED'].includes(batch.status)) throw AppError.conflict('This import is already committed');
  const filter: Record<string, unknown> = { batch: new Types.ObjectId(batchId) };
  if (body.scope === 'DUPLICATE') filter['dup.type'] = { $in: ['FILE', 'EXISTING'] };
  else if (body.scope === 'ERROR') filter.state = 'ERROR';
  else if (body.scope === 'WARNING') filter.state = 'WARNING';
  const r = await ImportRow.updateMany(filter, { $set: { skipped: body.skipped } });
  const [valid, warning, error, skipped, duplicates] = await Promise.all([
    ImportRow.countDocuments({ batch: batchId, state: 'VALID' }), ImportRow.countDocuments({ batch: batchId, state: 'WARNING' }),
    ImportRow.countDocuments({ batch: batchId, state: 'ERROR' }), ImportRow.countDocuments({ batch: batchId, skipped: true }),
    ImportRow.countDocuments({ batch: batchId, 'dup.type': { $in: ['FILE', 'EXISTING'] } }),
  ]);
  const importable = await ImportRow.countDocuments(importableFilter(batchId, batch.duplicatePolicy ?? 'skip'));
  batch.summary = { valid, warning, error, skipped, duplicates, importable } as never;
  await batch.save();
  return { changed: r.modifiedCount, summary: batch.summary };
}
