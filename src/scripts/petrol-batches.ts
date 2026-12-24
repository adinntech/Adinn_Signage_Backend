/**
 * 2026-12-24: petrol claim batches. Turns each CMD-approved petrol claim made before batches existed (money in approval.*) into
 * batch 1: the CLOSED journeys started before CMD's approval, with the stored split (cash / pending release / overflow, paid).
 * When the person has journeys after that approval (e.g. Arun), the claim is opened again for those new journeys only.
 *
 *   npx tsx src/scripts/petrol-batches.ts            dry run (prints what would change)
 *   npx tsx src/scripts/petrol-batches.ts --apply    writes it
 */
import { connectDb, disconnectDb } from '../config/db';
import { BikeJourney, TravelRecord } from '../modules/travel/travel.model';
import { User } from '../modules/users/user.model';

/* eslint-disable @typescript-eslint/no-explicit-any */
const apply = process.argv.includes('--apply');
const rs = (p: number) => `₹${(p / 100).toFixed(2)}`;

(async () => {
  await connectDb();
  const recs = (await TravelRecord.find({ 'batches.0': { $exists: false }, 'approval.cmdAt': { $ne: null } }).lean()) as any[];
  console.log(`${apply ? 'APPLY' : 'DRY RUN'}: ${recs.length} approved petrol claim(s) without batches`);
  for (const r of recs) {
    const a = r.approval ?? {};
    const user = await User.findById(r.user).select('name').lean();
    const js = (await BikeJourney.find({ record: r._id }).sort({ seq: 1 }).lean()) as any[];
    const cmdAt = new Date(a.cmdAt).getTime();
    const before = js.filter((j) => j.status === 'CLOSED' && new Date(j.createdAt).getTime() <= cmdAt);
    const after = js.filter((j) => new Date(j.createdAt).getTime() > cmdAt);
    const claimed = before.reduce((n, j) => n + (j.amountPaise ?? 0), 0);
    const cmdEvent = [...(r.history ?? [])].reverse().find((h: any) => h.action === 'CMD_APPROVED');
    const approved = cmdEvent?.amountPaise ?? r.review?.verifiedAmountPaise ?? claimed;
    const batch = {
      no: 1, journeys: before.map((j) => j._id), evidenceVersion: cmdEvent?.evidenceVersion ?? r.review?.verifiedEvidenceVersion ?? null,
      claimedPaise: claimed, approvedPaise: approved, headBy: a.headBy, headAt: a.headAt, cmdBy: a.cmdBy, cmdAt: a.cmdAt,
      withinPaise: a.withinPaise ?? 0, adjustPaise: a.adjustPaise ?? 0, adjustDonePaise: a.adjustDonePaise ?? 0, adjustedAt: a.adjustedAt ?? null,
      payPaise: a.payPaise ?? 0, paidAt: a.paidAt ?? null, paidBy: a.paidBy, settlement: a.settlement ?? [],
    };
    console.log(`- ${user?.name ?? r.user} · project ${r.project}: batch 1 = journeys ${before.map((j) => j.seq).join(', ') || '-'} claimed ${rs(claimed)} approved ${rs(approved)} (cash ${rs(batch.withinPaise)}, pending release ${rs(batch.adjustPaise)}, overflow ${rs(batch.payPaise)}${batch.paidAt ? ' paid' : ''})`
      + (after.length ? ` · new claim: journeys ${after.map((j) => j.seq).join(', ')} ${rs(after.reduce((n, j) => n + (j.amountPaise ?? 0), 0))} -> Pending` : ' · stays approved'));
    if (!apply) continue;
    const update: any = { $set: { batches: [batch] }, $inc: { rev: 1 } };
    if (after.length) {
      update.$set['review.status'] = null; update.$set['approval.stage'] = null; update.$set['approval.rejectedStage'] = null;
      update.$unset = { 'review.verifiedAmountPaise': 1, 'review.verifiedEvidenceVersion': 1, 'approval.headBy': 1, 'approval.headAt': 1, 'approval.headRemarks': 1, 'approval.cmdBy': 1, 'approval.cmdAt': 1, 'approval.cmdRemarks': 1 };
    } else if (a.stage !== 'APPROVED' || r.review?.status !== 'VERIFIED') {
      update.$set['approval.stage'] = 'APPROVED'; update.$set['review.status'] = 'VERIFIED';
    }
    await TravelRecord.updateOne({ _id: r._id, rev: r.rev, 'batches.0': { $exists: false } }, update);
  }
  await disconnectDb();
})().catch((e) => { console.error(e); process.exit(1); });
