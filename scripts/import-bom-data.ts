// Puts the BOM Studio data into the CRM Atlas database (signage_recce) as bom_* collections:
//   bom_projects, bom_notifications, bom_users, bom_inventorycategories, bom_inventorycounters, bom_inventoryitems, bom_materialrules.
// The BOM Studio server (signage-bom, COLLECTION_PREFIX=bom_) reads and writes exactly these collections. No CRM collection
// (projects, notifications, users, ...) is ever touched: every name written here starts with the prefix.
//
// Source is either the local BOM export folder, or another database of the same cluster (--from-db=signage_recce_bom,
// the temporary database an earlier step used).
//
// Safety rules:
//  - Dry run is the default. Nothing is written without --apply.
//  - Documents are upserted by their original _id, so running it twice does not duplicate anything.
//  - Old PIN data of the BOM accounts (pinHash, activation, lock counters, temp PIN) is NOT copied: BOM Studio is entered
//    from the CRM login (single sign-in), so no PIN login exists for these accounts.
//  - --drop-source (only with --from-db) drops the source database's collections after every document was found in bom_*.
//
// Usage (PowerShell, from the backend folder):
//   npx tsx scripts/import-bom-data.ts "<export folder>" [--apply]
//   npx tsx scripts/import-bom-data.ts --from-db=signage_recce_bom [--apply] [--drop-source]
//   add --prefix=<x> to use another prefix (default bom_)
import fs from 'node:fs';
import path from 'node:path';
import mongoose from 'mongoose';
import { connectDb, disconnectDb } from '../src/config/db';

const { EJSON } = mongoose.mongo.BSON;
const NAMES = ['projects', 'notifications', 'inventorycategories', 'inventorycounters', 'inventoryitems', 'materialrules', 'users'];
const SECRET_USER_FIELDS = ['pinHash', 'activation', 'failedPinAttempts', 'lockedUntil', 'tempPin'];

type Doc = Record<string, unknown>;

async function main() {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const dropSource = args.includes('--drop-source');
  const fromDb = args.find((a) => a.startsWith('--from-db='))?.slice(10);
  const prefix = args.find((a) => a.startsWith('--prefix='))?.slice(9) || 'bom_';
  const dir = args.find((a) => !a.startsWith('--'));
  if (!prefix) throw new Error('A collection prefix is required');
  if (!fromDb && (!dir || !fs.existsSync(dir))) throw new Error('Usage: npx tsx scripts/import-bom-data.ts "<export folder>" [--apply]   |   --from-db=<name> [--apply] [--drop-source]');
  if (dropSource && !fromDb) throw new Error('--drop-source only works with --from-db');

  await connectDb();
  const crm = mongoose.connection.db!;
  if (fromDb && fromDb === crm.databaseName) throw new Error('--from-db must be another database than the CRM one');
  const source = fromDb ? mongoose.connection.useDb(fromDb, { useCache: true }).db! : null;
  console.log(`CRM database: ${crm.databaseName}   prefix: ${prefix}   source: ${fromDb ?? dir}   mode: ${apply ? 'APPLY' : 'DRY RUN'}`);

  for (const name of NAMES) {
    let docs: Doc[];
    if (source) {
      if (!(await source.listCollections({ name }).toArray()).length) {
        console.log(`${name}: not in ${fromDb}, skipped`);
        continue;
      }
      docs = (await source.collection(name).find({}).toArray()) as Doc[];
    } else {
      const full = path.join(dir!, `${name}.json`);
      if (!fs.existsSync(full)) {
        console.log(`${name}.json: missing, skipped`);
        continue;
      }
      const raw = EJSON.parse(fs.readFileSync(full, 'utf8'), { relaxed: false }) as unknown;
      docs = (Array.isArray(raw) ? raw : [raw]) as Doc[];
    }
    if (name === 'users') docs = docs.map((d) => Object.fromEntries(Object.entries(d).filter(([k]) => !SECRET_USER_FIELDS.includes(k))));

    const target = crm.collection(prefix + name);
    const ids = docs.map((d) => d._id as never);
    const there = ids.length ? await target.countDocuments({ _id: { $in: ids } }) : 0;
    console.log(`${name}: ${docs.length} documents (${there} already in ${prefix}${name})`);
    if (!apply) continue;
    if (docs.length) await target.bulkWrite(docs.map((d) => ({ replaceOne: { filter: { _id: d._id as never }, replacement: d, upsert: true } })), { ordered: false });
    const found = ids.length ? await target.countDocuments({ _id: { $in: ids } }) : 0;
    console.log(`   written, ${prefix}${name} now has ${await target.countDocuments()} (${found}/${docs.length} of the source found)`);
    if (found !== docs.length) throw new Error(`${name}: verification failed, nothing dropped`);
    if (source && dropSource) {
      await source.collection(name).drop();
      console.log(`   dropped ${fromDb}.${name}`);
    }
  }
  await disconnectDb();
}
main().catch((e) => {
  console.error(e.message ?? e);
  process.exit(1);
});
