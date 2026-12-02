/**
 * One-off catalog tune-up for the first live recce test (2026-12-02):
 *   - "Wall condition" and "Board bottom height from ground" become INACTIVE (the phone stops asking them),
 *   - "Shop owner permission obtained?" stays active but becomes OPTIONAL.
 * The catalog version is raised so every phone picks the change up on its next refresh. Matching is by label, in every scope.
 * Re-run safe. To undo, switch them back in the admin catalog screen.
 *
 *   Dry run:  npx tsx scripts/tune-catalog-questions.ts
 *   Apply:    npx tsx scripts/tune-catalog-questions.ts --apply
 */
import { connectDb, disconnectDb } from '../src/config/db';
import { env } from '../src/config/env';
import { CatalogMeta, CatalogQuestion } from '../src/modules/catalog/catalog.model';

const INACTIVE = ['Wall condition', 'Board bottom height from ground'];
const OPTIONAL = ['Shop owner permission obtained?'];

async function main() {
  const apply = process.argv.includes('--apply');
  if (env.isProd) throw new Error('Refused when NODE_ENV=production');
  await connectDb();
  const off = await CatalogQuestion.find({ label: { $in: INACTIVE }, active: true }).select('scope scopeCode id label').lean();
  const opt = await CatalogQuestion.find({ label: { $in: OPTIONAL }, required: true }).select('scope scopeCode id label').lean();
  for (const q of off) console.log(`inactive  ${q.scope}/${q.scopeCode || '-'}  ${q.label}`);
  for (const q of opt) console.log(`optional  ${q.scope}/${q.scopeCode || '-'}  ${q.label}`);
  if (!apply) {
    console.log(`dry run: ${off.length} to make inactive, ${opt.length} to make optional. Add --apply to write.`);
  } else if (off.length + opt.length > 0) {
    await CatalogQuestion.updateMany({ label: { $in: INACTIVE } }, { $set: { active: false } });
    await CatalogQuestion.updateMany({ label: { $in: OPTIONAL } }, { $set: { required: false } });
    await CatalogMeta.updateOne({ _id: 'catalog' }, { $inc: { version: 1 } }, { upsert: true });
    console.log('applied, catalog version raised');
  } else {
    console.log('nothing to change');
  }
  await disconnectDb();
}

main().catch((e) => { console.error(e); process.exit(1); });
