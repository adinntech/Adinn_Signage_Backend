/**
 * Puts the boards (`mediaItems`) of recce shops back into THIS backend's own shape.
 *
 * Some shop documents had their `mediaItems` rewritten by another branch's "units" model (items with `mediaKey`, `sideType`,
 * `units[]` and no `key`). This backend reads `key`, so those shops showed 0% progress. Photos, versions, reviews, marks and
 * rework live in other fields and were never changed; only `mediaItems` is rebuilt here, nothing else is touched.
 *
 * Where each shop's boards come from:
 *   - shop already submitted / in review / approved / rejected (boards are locked): the immutable snapshot of its current version
 *     (`versions[].mediaItems`, written by this backend at submit). Falls back to the conversion below if that snapshot is unusable.
 *   - shop still open for the recce person (in progress / rework): converted back from the units record
 *     (mediaKey -> key, sideType -> sided, first unit's size and placement), because the recce person may have edited it after submit.
 * Every shop is checked after rebuilding: each board needs a key, and every live photo's `mediaKey` must belong to a board.
 *
 *   Dry run (nothing written):  npx tsx scripts/restore-recce-items.ts
 *   Apply:                      npx tsx scripts/restore-recce-items.ts --apply
 *   One shop:                   add --site <siteCode>   (for example 22071932-S002)
 * With --apply the old `mediaItems` of every changed shop is first saved to a JSON file (`--backup <path>`, default beside this script)
 * and each write is compare-and-set on `rev`, so a shop that changed meanwhile is skipped (run again).
 */
import fs from 'node:fs';
import path from 'node:path';
import { connectDb, disconnectDb } from '../src/config/db';
import { RecceSubmission } from '../src/modules/recce-review/recceReview.model';
import { Site } from '../src/modules/sites/site.model';

type Json = Record<string, any>;
const arg = (n: string) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined; };
const apply = process.argv.includes('--apply');
const LOCKED = ['SUBMITTED', 'UNDER_REVIEW', 'APPROVED', 'REJECTED'];
const UNITS = ['FT', 'IN', 'M', 'CM', 'MM'];
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const compact = (o: Json) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== ''));

/** One item of the units record back to this backend's board shape. */
function fromUnits(it: Json): Json {
  const u0: Json = it.units?.[0] ?? {};
  const m: Json = u0.measurement ?? {};
  const unit = UNITS.includes(m.unit) ? m.unit : UNITS.includes(it.unit) ? it.unit : 'FT';
  return compact({
    key: it.mediaKey, name: it.name, quantity: num(it.quantity) && it.quantity >= 1 ? it.quantity : 1,
    width: num(m.width) ?? num(it.width), height: num(m.height) ?? num(it.height), unit,
    notes: it.notes, mediaType: it.mediaType, seq: it.seq,
    sided: ['SINGLE', 'DOUBLE'].includes(it.sideType) ? it.sideType : undefined,
    condition: ['EXISTING', 'PROPOSED'].includes(it.condition) ? it.condition : undefined,
    position: typeof u0.placement === 'string' ? u0.placement.slice(0, 120) : undefined,
    installationNotes: it.installationNotes, mediaCode: it.mediaCode, installationType: it.installationType,
    answers: it.answers && !Array.isArray(it.answers) && Object.keys(it.answers).length ? it.answers : undefined,
  });
}

/** Snapshot items as stored by this backend, only the fields of the board schema. */
const fromSnapshot = (it: Json): Json => compact({
  key: it.key, name: it.name, quantity: it.quantity, width: it.width, height: it.height, unit: it.unit, notes: it.notes, mediaType: it.mediaType, seq: it.seq,
  sided: it.sided, condition: it.condition, position: it.position, installationNotes: it.installationNotes, mediaCode: it.mediaCode,
  installationType: it.installationType, answers: it.answers && Object.keys(it.answers).length ? it.answers : undefined,
});

const bad = (items: Json[]) => !items.length || items.some((i) => !i.key || !i.name) || new Set(items.map((i) => i.key)).size !== items.length;

async function main() {
  await connectDb();
  const filter: Json = { mediaItems: { $elemMatch: { key: { $exists: false } } } };
  const code = arg('--site');
  if (code) { const s = await Site.findOne({ siteCode: code }).select('_id').lean(); if (!s) throw new Error(`Shop ${code} not found`); filter.site = s._id; }
  const subs = await RecceSubmission.find(filter).setOptions({ strictQuery: false }).lean() as Json[];
  const sites = new Map((await Site.find({ _id: { $in: subs.map((s) => s.site) } }).select('siteCode').lean()).map((s) => [String(s._id), s.siteCode]));

  // The old boards are saved to a file BEFORE the first write, so a failure half way never loses them.
  if (apply && subs.length) {
    const file = arg('--backup') ?? path.join(__dirname, `restore-recce-items-backup-${new Date().toISOString().slice(0, 10)}.json`);
    fs.writeFileSync(file, JSON.stringify(subs.map((s) => ({ _id: String(s._id), site: sites.get(String(s.site)), rev: s.rev, mediaItems: s.mediaItems }))));
    console.log(`old mediaItems of ${subs.length} shops saved to ${file}\n`);
  }
  let written = 0, skipped = 0, problems = 0;
  const bySource: Record<string, number> = {};
  for (const sub of subs) {
    const label = `${sites.get(String(sub.site)) ?? String(sub.site)}  ${String(sub.status).padEnd(15)} v${sub.currentVersion ?? 0}`;
    const snap = (sub.versions ?? []).find((v: Json) => v.version === sub.currentVersion);
    const snapItems = ((snap?.mediaItems ?? []) as Json[]).map(fromSnapshot);
    const converted = ((sub.mediaItems ?? []) as Json[]).map(fromUnits);
    const useSnap = LOCKED.includes(sub.status) && !bad(snapItems);
    const items = useSnap ? snapItems : converted;
    const source = useSnap ? 'version snapshot' : 'units record';
    bySource[source] = (bySource[source] ?? 0) + 1;

    const notes: string[] = [];
    if (bad(items)) notes.push('BOARDS UNUSABLE (missing key/name or duplicate key)');
    const keys = new Set(items.map((i) => i.key));
    const orphans = [...new Set((sub.photos ?? []).filter((p: Json) => ['DRAFT', 'SUBMITTED'].includes(p.state) && p.mediaKey && !keys.has(p.mediaKey)).map((p: Json) => p.mediaKey))];
    if (orphans.length) notes.push(`photos point at missing boards: ${orphans.join(',')}`);
    // Cross-check: the two sources should agree on the identity and size of every board.
    if (!bad(snapItems) && !bad(converted)) {
      const diff = converted.filter((c) => { const s = snapItems.find((x) => x.key === c.key); return !s || s.name !== c.name || (s.width ?? null) !== (c.width ?? null) || (s.height ?? null) !== (c.height ?? null) || s.quantity !== c.quantity; }).map((c) => c.key);
      if (diff.length || converted.length !== snapItems.length) notes.push(`differs from version snapshot (boards ${diff.join(',') || 'count'})${useSnap ? ' - snapshot used' : ' - edited after submit?'}`);
    }
    if (notes.some((n) => n.startsWith('BOARDS') || n.startsWith('photos'))) problems++;
    console.log(`${label}  boards=${items.map((i) => i.key).join(',')}  from ${source}${notes.length ? '\n    ! ' + notes.join('\n    ! ') : ''}`);
    if (!apply || notes.some((n) => n.startsWith('BOARDS') || n.startsWith('photos'))) continue;

    const r = await RecceSubmission.updateOne({ _id: sub._id, rev: sub.rev }, { $set: { mediaItems: items }, $inc: { rev: 1 } }, { timestamps: false, strict: true });
    if (r.modifiedCount) written++; else { skipped++; console.warn('    skipped: changed meanwhile, run again'); }
  }
  console.log(`\n${subs.length} shops need restoring (${Object.entries(bySource).map(([k, v]) => `${v} from ${k}`).join(', ') || 'none'}), ${problems} with problems.`);
  console.log(apply ? `Applied: ${written} written, ${skipped} skipped, ${problems} left alone (problems).` : 'Dry run: nothing written. Add --apply to save.');
  await disconnectDb();
}
main().catch((e) => { console.error(e.message ?? e); process.exit(1); });
