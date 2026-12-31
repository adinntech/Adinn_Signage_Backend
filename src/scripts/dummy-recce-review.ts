/**
 * TEST DATA ONLY (2026-12-29): makes the pending VENDOR shops of one project reviewable, so Recce Operations can approve / reject them
 * and the Recce Bills -> Vendor money (Normal eligible / Approved refusal / Pending work) can be checked.
 *
 * For the vendor shops still pending (no approved recce, no active refusal):
 *   - the first --refusals shops WITHOUT recce data get a dummy shop refusal (PENDING_REVIEW, visit proof copied from a real refusal);
 *   - the rest get a dummy recce submission (SUBMITTED, version 1, waiting for OPS then CS), the boards / photos copied from a real
 *     submission under review. A shop that already had a recce record keeps it as `dummyBackup`, and --clean puts it back.
 * Unit versions are built by the real `syncAfterSubmit`. Records are marked `dummy: true`. Photos point at the template's stored files.
 *
 *   npx tsx src/scripts/dummy-recce-review.ts --project 86556655                  dry run
 *   npx tsx src/scripts/dummy-recce-review.ts --project 86556655 --apply          makes the records (default --refusals 2)
 *   npx tsx src/scripts/dummy-recce-review.ts --project 86556655 --clean          removes them (restores backed-up recce records)
 */
import { Types } from 'mongoose';
import { connectDb, disconnectDb } from '../config/db';
import { Project } from '../modules/projects/project.model';
import { Site } from '../modules/sites/site.model';
import { RecceConfig, RecceSubmission } from '../modules/recce-review/recceReview.model';
import { syncAfterSubmit } from '../modules/recce-review/recceReview.units';
import { REFUSAL_REASONS, ShopRefusal } from '../modules/shop-refusal/shopRefusal.model';

type Row = Record<string, any>;
const arg = (name: string) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
const has = (name: string) => process.argv.includes(name);
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v), (_k, x) => (typeof x === 'string' && /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(x) ? new Date(x) : x));

async function clean(projectId: Types.ObjectId) {
  const subs = await RecceSubmission.collection.find({ project: projectId, dummy: true }).toArray();
  for (const s of subs) {
    await RecceSubmission.collection.deleteOne({ _id: s._id });
    if (s.dummyBackup) await RecceSubmission.collection.insertOne(s.dummyBackup);
    console.log(`  recce ${String(s.site)}: removed${s.dummyBackup ? ', original record restored' : ''}`);
  }
  const refs = await ShopRefusal.collection.deleteMany({ project: projectId, dummy: true });
  console.log(`Removed ${subs.length} dummy recce submission(s) and ${refs.deletedCount} dummy refusal(s).`);
}

(async () => {
  const code = arg('--project');
  if (!code) throw new Error('Give --project <code>');
  const apply = has('--apply');
  const wantRefusals = Number(arg('--refusals') ?? 2);
  await connectDb();
  const project = await Project.findOne({ code, deletedAt: null }).select('code name status').lean();
  if (!project) throw new Error(`Project ${code} not found`);
  console.log(`Project ${project.code} · ${project.name} · ${project.status}`);
  if (has('--clean')) { await clean(project._id); return; }

  const sites = await Site.find({ project: project._id, deletedAt: null, channel: 'VENDOR' }).select('siteCode shopName vendor assignedTo').sort({ siteCode: 1 }).lean();
  const subs = await RecceSubmission.find({ site: { $in: sites.map((s) => s._id) } }).lean<Row[]>();
  const refs = await ShopRefusal.find({ site: { $in: sites.map((s) => s._id) }, active: true }).select('site').lean();
  const subBy = new Map(subs.map((s) => [String(s.site), s]));
  const refused = new Set(refs.map((r) => String(r.site)));
  const pending = sites.filter(
    (s): s is typeof s & { vendor: Types.ObjectId; assignedTo: Types.ObjectId } =>
      !refused.has(String(s._id)) && subBy.get(String(s._id))?.status !== 'APPROVED' && !!s.vendor && !!s.assignedTo,
  );
  const noData = (s: Row) => !(subBy.get(String(s._id))?.versions ?? []).length && !(subBy.get(String(s._id))?.mediaItems ?? []).length;
  const refusalShops = pending.filter(noData).slice(0, wantRefusals);
  const recceShops = pending.filter((s) => !refusalShops.includes(s));

  const tplSub = await RecceSubmission.findOne({ channel: 'VENDOR', status: { $in: ['UNDER_REVIEW', 'SUBMITTED'] }, project: { $ne: project._id }, 'versions.0': { $exists: true } }).sort({ updatedAt: -1 }).lean<Row>();
  const tplRef = await ShopRefusal.findOne({ channel: 'VENDOR', project: { $ne: project._id }, 'photo.key': { $exists: true } }).sort({ createdAt: -1 }).lean<Row>();
  if (!tplSub) throw new Error('No vendor submission under review found to copy from');
  if (refusalShops.length && !tplRef) throw new Error('No vendor refusal found to copy from');

  console.log(`\nPending vendor shops: ${pending.length}`);
  for (const s of refusalShops) console.log(`  REFUSAL  ${s.siteCode} ${s.shopName}`);
  for (const s of recceShops) console.log(`  RECCE    ${s.siteCode} ${s.shopName}${subBy.get(String(s._id)) ? `  (has a ${subBy.get(String(s._id))!.status} record: backed up)` : ''}`);
  console.log(`Template recce: submission ${String(tplSub._id)} · ${(tplSub.mediaItems ?? []).length} board(s)`);
  if (!apply) { console.log('\nDry run. Add --apply to make them.'); return; }

  const cfg = await RecceConfig.findOne({}).lean<Row>();
  const stages: string[] = cfg?.stages?.length ? cfg.stages : ['OPS', 'CS'];
  const lastV = [...tplSub.versions].sort((a: Row, b: Row) => b.version - a.version)[0];
  const keepIds = new Set((lastV.photos ?? []).map(String));

  for (const s of recceShops) {
    const now = new Date();
    const dueAt = new Date(now.getTime() + (cfg?.slaHours ?? 24) * 3600_000);
    const old = subBy.get(String(s._id));
    // re-running on a shop that already has a dummy record: keep the ORIGINAL backup, never back up a dummy
    const backup = old?.dummy ? old.dummyBackup : old;
    const photos = clone(tplSub.photos.filter((p: Row) => keepIds.has(String(p._id)))).map((p: Row) => {
      delete p.replaces; delete p.supersededBy; delete p.removedAt; delete p.removedBy; delete p.removeReason;
      return { ...p, _id: new Types.ObjectId(p._id), state: 'SUBMITTED', version: 1, uploadedBy: s.assignedTo, createdAt: now };
    });
    const mediaItems = clone(tplSub.mediaItems).map((m: Row) => ({
      ...m,
      units: (m.units ?? []).map((u: Row) => {
        const { approvedAt: _a, correctionDraft: _c, ...rest } = u;
        return { ...rest, status: 'DRAFT', currentVersion: 0, photos: [], versions: [], reviews: [], reworks: [] };
      }),
    }));
    const version = {
      ...clone(lastV), _id: new Types.ObjectId(), version: 1, submittedBy: s.assignedTo, submittedAt: now,
      photos: photos.map((p: Row) => p._id), added: photos.map((p: Row) => p._id), removed: [], stages, sequential: false, dueAt,
      idempotencyKey: `dummy-submit-${String(s._id)}`,
    };
    const doc = {
      _id: old?._id ?? new Types.ObjectId(), project: project._id, site: s._id, assignee: s.assignedTo, channel: 'VENDOR', vendor: s.vendor,
      status: 'SUBMITTED', currentVersion: 1, mediaItems, notes: 'DUMMY TEST recce', gstNumber: '', installation: clone(tplSub.installation),
      angleSeq: clone(tplSub.angleSeq ?? {}), startedAt: now, submittedAt: now, dueAt, pendingStage: stages[0], priority: 'NORMAL', attempts: 1, rev: 0,
      photos, versions: [version], reviews: stages.map((stage) => ({ versionNo: 1, stage })), reworks: [], marks: [], itemReviews: [], reports: [],
    };
    if (old) await RecceSubmission.collection.deleteOne({ _id: old._id });
    try {
      await RecceSubmission.create(doc as never);
    } catch (e) {
      if (old) await RecceSubmission.collection.insertOne(old as never);
      throw e;
    }
    await RecceSubmission.collection.updateOne({ _id: doc._id }, { $set: { dummy: true, ...(backup ? { dummyBackup: backup } : {}) } });
    await syncAfterSubmit(doc._id);
    const after = await RecceSubmission.findById(doc._id).select('status summary').lean<Row>();
    console.log(`  RECCE    ${s.siteCode}: ${after?.status} · units ${JSON.stringify(after?.summary ?? {})}`);
  }

  for (const [i, s] of refusalShops.entries()) {
    const now = new Date();
    const reason = REFUSAL_REASONS[i % 2]!;
    const r = await ShopRefusal.create({
      project: project._id, site: s._id, submission: subBy.get(String(s._id))?._id ?? null, channel: 'VENDOR', vendor: s.vendor, assignee: s.assignedTo,
      assignmentKey: `VENDOR:${String(s.vendor)}`, contactAttempt: tplRef!.contactAttempt, contactCycle: 0, contactConfirmedAt: new Date(now.getTime() - 30 * 60_000),
      session: null, reasonCode: reason.code, reasonLabel: reason.label, remarks: 'DUMMY TEST refusal', voice: [],
      photo: tplRef!.photo, gps: { ...tplRef!.gps, gpsAt: now }, photoCapturedAt: now, photoSource: 'CAMERA', shopLocation: null, distanceM: null,
      flags: [], receivedAt: now, status: 'PENDING_REVIEW', active: true, rev: 0,
      events: [{ at: now, kind: 'SUBMITTED', to: 'PENDING_REVIEW', by: s.assignedTo, role: 'VENDOR', rev: 0 }],
      idempotencyKey: `dummy-refusal-${String(s._id)}`, createdBy: s.assignedTo,
    });
    await ShopRefusal.collection.updateOne({ _id: r._id }, { $set: { dummy: true } });
    console.log(`  REFUSAL  ${s.siteCode}: PENDING_REVIEW · ${reason.label}`);
  }
  console.log('\nDone. Clean: npx tsx src/scripts/dummy-recce-review.ts --project ' + code + ' --clean');
})()
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => disconnectDb());
