/**
 * One-time update for the "CS OR OPS approval is enough" rule on the shop review (2026-12-04): a shop still under review whose current
 * version one stage has already APPROVED (and no stage rejected or sent back) becomes APPROVED; the other stage's pending review becomes
 * VOID ("not needed"). Same outcome rule as the review API (recceReview.review `overallOutcome`).
 *   Dry run:  npx tsx scripts/recalc-recce-approvals.ts        (lists the shops that would change)
 *   Apply:    npx tsx scripts/recalc-recce-approvals.ts --apply
 */
import { connectDb, disconnectDb } from '../src/config/db';
import { RecceSubmission, type ReviewStage } from '../src/modules/recce-review/recceReview.model';
import { overallOutcome } from '../src/modules/recce-review/recceReview.review';

async function main() {
  await connectDb();
  const apply = process.argv.includes('--apply');
  const subs = await RecceSubmission.find({ status: { $in: ['SUBMITTED', 'UNDER_REVIEW'] } }).select('_id status currentVersion rev versions.version versions.stages reviews').lean();
  let changed = 0;
  for (const s of subs) {
    const v = (s.versions ?? []).find((x) => x.version === s.currentVersion);
    const rs = (s.reviews ?? []).filter((r) => r.versionNo === s.currentVersion);
    const stages = ((v?.stages ?? []).length ? v!.stages : rs.map((r) => r.stage)) as ReviewStage[];
    const out = overallOutcome(stages, Object.fromEntries(rs.map((r) => [r.stage, r.decision ?? 'PENDING'])));
    if (out.status === s.status || out.status === 'UNDER_REVIEW') continue;
    changed++;
    console.log(`${String(s._id)}  ${s.status} -> ${out.status}`);
    if (!apply) continue;
    const r = await RecceSubmission.updateOne(
      { _id: s._id, rev: s.rev, status: s.status },
      { $set: { status: out.status, pendingStage: null, ...(out.status === 'APPROVED' ? { finalApprovedAt: new Date() } : {}), 'reviews.$[p].decision': 'VOID' }, $inc: { rev: 1 } },
      { arrayFilters: [{ 'p.versionNo': s.currentVersion, 'p.decision': 'PENDING' }] },
    );
    if (!r.modifiedCount) console.log(`  ${String(s._id)} changed meanwhile: run again`);
  }
  console.log(apply ? `Done: ${changed} of ${subs.length} shops under review updated.` : `Dry run: ${changed} of ${subs.length} shops under review would change. Add --apply to update.`);
  await disconnectDb();
}
main().catch((e) => {
  console.error(e.message ?? e);
  process.exit(1);
});
