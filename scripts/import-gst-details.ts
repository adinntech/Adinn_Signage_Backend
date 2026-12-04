/**
 * Puts GST registrations into this backend's own `gstdetails` collection, so the recce phone can show a number's business name,
 * PAN, address and status without the paid GST provider. Same record shape as the Roadshow project's GstDetail.
 *
 *   From a JSON file (one object or an array):   npx tsx scripts/import-gst-details.ts --file gst.json [--apply]
 *   Straight from the Roadshow database:         ROADSHOW_MONGODB_URI=<uri> npx tsx scripts/import-gst-details.ts --roadshow [--apply]
 * Without --apply nothing is written (a count and the first rows are shown). Existing numbers are updated, new ones added; a record
 * that is not a valid GST number is skipped and listed. The Roadshow database is only read.
 */
import fs from 'node:fs';
import mongoose from 'mongoose';
import { connectDb, disconnectDb } from '../src/config/db';
import { GstDetail } from '../src/modules/vendors/gstDetail.model';

const arg = (n: string) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined; };
const apply = process.argv.includes('--apply');
type Row = Record<string, unknown>;

async function readRoadshow(): Promise<Row[]> {
  const uri = process.env.ROADSHOW_MONGODB_URI;
  if (!uri) throw new Error('Set ROADSHOW_MONGODB_URI to read from the Roadshow database');
  const conn = await mongoose.createConnection(uri).asPromise();
  try { return (await conn.db!.collection('gstdetails').find({}).toArray()) as unknown as Row[]; } finally { await conn.close(); }
}

async function main() {
  const file = arg('--file');
  if (!file && !process.argv.includes('--roadshow')) throw new Error('Give --file <json> or --roadshow');
  const raw: Row[] = file ? [].concat(JSON.parse(fs.readFileSync(file, 'utf8')) as never) : await readRoadshow();
  await connectDb();
  let added = 0, updated = 0;
  const skipped: string[] = [];
  for (const r of raw) {
    const gst = String(r.gst_number ?? '').trim().toUpperCase();
    const doc = {
      gst_number: gst, business_name: r.business_name, business_pan: r.business_pan, business_address: r.business_address,
      business_department_code: r.business_department_code, business_entity_type: r.business_entity_type, business_registration_type: r.business_registration_type,
      business_registration_date: r.business_registration_date ? new Date(r.business_registration_date as string) : undefined, nature_of_business: r.nature_of_business, status: r.status ?? 'Active',
    };
    const bad = new GstDetail(doc).validateSync();
    if (bad) { skipped.push(`${gst || '(no number)'}: ${Object.values(bad.errors).map((e) => e.message).join('; ')}`); continue; }
    const had = await GstDetail.exists({ gst_number: gst });
    if (apply) await GstDetail.updateOne({ gst_number: gst }, { $set: doc }, { upsert: true });
    had ? updated++ : added++;
    if (raw.length <= 5) console.log(`${had ? 'update' : 'add   '} ${gst}  ${String(doc.business_name)}  [${String(doc.status)}]`);
  }
  console.log(`${apply ? 'Applied' : 'Dry run'}: ${raw.length} records, ${added} to add, ${updated} to update, ${skipped.length} skipped.`);
  for (const s of skipped.slice(0, 20)) console.log('  skipped', s);
  if (!apply) console.log('Add --apply to save.');
  await disconnectDb();
}
main().catch((e) => { console.error(e.message ?? e); process.exit(1); });
