/**
 * TEST DATA ONLY (2026-12-16): dummy recce bills for every in-house person of one project, so the suspense clear flow
 * (Operations verify -> Move to Operation Head -> Head -> CMD -> settled -> Release balance) can be checked.
 *
 * For each person with an issued suspense on the project, bills are made for exactly the first release still open
 * (issued − settled − returned − bills already waiting): two ₹50 bills and the rest ₹100 bills (a last smaller bill when
 * the amount does not end in 00). Each bill has a generated "DUMMY BILL" PDF. The bills are marked `dummy: true`.
 *
 *   npx tsx src/scripts/dummy-recce-bills.ts --project 97787878            dry run: prints what it would make
 *   npx tsx src/scripts/dummy-recce-bills.ts --project 97787878 --apply    makes the bills
 *   npx tsx src/scripts/dummy-recce-bills.ts --project 97787878 --clean    removes the dummy bills (and takes their
 *                                                                           settled amounts back out of the suspense)
 * A balance already released (2nd release mail) is not undone by --clean.
 *
 * 2026-12-19 overflow test: add --flows to give each person (A-Z by name) a different case instead of "exactly the first release":
 *   1 EXACT     bills = first release                       -> Release pending: full balance
 *   2 ADJUST    bills = first release + 60% of the balance  -> overflow from the pending release, release = 40% of the balance
 *   3 ADJUST_ALL bills = the whole allocation               -> overflow = whole balance, release now ₹0
 *   4 PAY       bills = allocation + ₹200                   -> whole balance taken off + ₹200 "Paid overflow" at CMD
 *   5 SHORT     bills = 60% of the first release            -> Release button not ready ("₹X more approved bills needed")
 *   (6th person onwards repeats from 1.) The first-release part and the overflow part are made as separate bills.
 *   npx tsx src/scripts/dummy-recce-bills.ts --project 94384389 --flows --apply
 */
import { randomUUID } from 'node:crypto';
import PDFDocument from 'pdfkit';
import { Types } from 'mongoose';
import { connectDb, disconnectDb } from '../config/db';
import { nextSeq } from '../common/counter.model';
import { clientNameOf } from '../modules/clients/clientDetails';
import { discardStoredFiles, storeEmbeddedFile } from '../modules/files/file.service';
import type { StoredFile } from '../modules/files/storedFile.schema';
import { Project } from '../modules/projects/project.model';
import { RecceBill } from '../modules/recce-bills/recceBill.model';
import { Suspense } from '../modules/suspense/suspense.model';
import { User } from '../modules/users/user.model';

const arg = (name: string) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
const rupees = (paise: number) => `₹${(paise / 100).toFixed(2)}`;

/** Two ₹50 bills, then ₹100 bills, then any remainder (all in paise). */
function split(total: number) {
  if (total < 10000) return total > 0 ? [total] : [];
  const out = [5000, 5000];
  let left = total - 10000;
  while (left >= 10000) { out.push(10000); left -= 10000; }
  if (left > 0) out.push(left);
  return out;
}

function billPdf(t: { billNo: string; person: string; project: string; amount: string; n: number }) {
  return new Promise<Buffer>((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A6', margin: 24 });
    const parts: Buffer[] = [];
    doc.on('data', (c: Buffer) => parts.push(c));
    doc.on('end', () => resolve(Buffer.concat(parts)));
    doc.on('error', reject);
    doc.fontSize(16).fillColor('#DC2626').text('DUMMY BILL (TEST)', { align: 'center' });
    doc.moveDown().fontSize(10).fillColor('#111827');
    doc.text(`Bill no: ${t.billNo}`).text(`Person: ${t.person}`).text(`Project: ${t.project}`).text(`Line: ${t.n}`).text(`Date: ${new Date().toLocaleDateString('en-IN')}`);
    doc.moveDown().fontSize(18).text(`Amount: Rs. ${t.amount}`, { align: 'center' });
    doc.moveDown().fontSize(8).fillColor('#6B7280').text('Generated for testing the suspense flow. Not a real bill.', { align: 'center' });
    doc.end();
  });
}

const FLOWS = ['EXACT', 'ADJUST', 'ADJUST_ALL', 'PAY', 'SHORT'] as const;

async function make(project: { _id: Types.ObjectId; code: string } & Record<string, unknown>, apply: boolean) {
  const flows = process.argv.includes('--flows');
  const rows = await Suspense.find({ project: project._id, status: { $in: ['ISSUED', 'SETTLED'] } }).select('user amountPaise issuedPaise settledPaise returnedPaise').lean();
  const byUser = new Map<string, { open: number; issued: number; allocation: number; used: number }>();
  for (const r of rows) {
    const x = byUser.get(String(r.user)) ?? { open: 0, issued: 0, allocation: 0, used: 0 };
    x.open += (r.issuedPaise ?? 0) - (r.settledPaise ?? 0) - (r.returnedPaise ?? 0);
    x.issued += r.issuedPaise ?? 0; x.allocation += r.amountPaise ?? 0; x.used += (r.settledPaise ?? 0) + (r.returnedPaise ?? 0);
    byUser.set(String(r.user), x);
  }
  if (!byUser.size) return console.log('No issued suspense on this project. Approve the plan (CMD) first.');
  const clientName = (await clientNameOf(project as never)) ?? 'Client';
  const names = new Map((await User.find({ _id: { $in: [...byUser.keys()] } }).select('name').lean()).map((u) => [String(u._id), String(u.name ?? '')]));
  const order = [...byUser.keys()].sort((a, b) => (names.get(a) ?? '').localeCompare(names.get(b) ?? ''));
  // 2026-12-28: --person <name> = only that in-house person (name, any case).
  const only = arg('--person')?.trim().toLowerCase();
  if (only) order.splice(0, order.length, ...order.filter((id) => (names.get(id) ?? '').toLowerCase() === only));
  if (only && !order.length) return console.log(`No in-house person named "${only}" with an issued suspense on this project.`);
  for (const [i, userId] of order.entries()) {
    const m = byUser.get(userId)!;
    const user = await User.findById(userId).select('name role').lean();
    const waiting = await RecceBill.find({ project: project._id, user: userId, status: { $in: ['PENDING', 'SETTLING'] } }).select('amountPaise').lean();
    const already = waiting.reduce((n, b) => n + b.amountPaise, 0);
    let amounts: number[];
    let label = '';
    const want = arg('--amount');
    if (want) {
      // 2026-12-29: --amount <rupees> = bills for exactly this total; the part above the open first release is a separate overflow bill set.
      const target = Math.round(Number(want) * 100);
      if (!Number.isFinite(target) || target <= 0) throw new Error('--amount must be a positive number of rupees');
      const first = Math.min(target, Math.max(0, m.open - already));
      amounts = [...split(first), ...split(target - first)];
      label = ` [amount ${rupees(target)}: ${rupees(first)} inside the open first release, ${rupees(target - first)} overflow]`;
    } else if (!flows) {
      amounts = split(m.open - already);
    } else {
      const flow = FLOWS[i % FLOWS.length]!;
      const balance = Math.max(0, m.allocation - m.issued);
      const whole = flow === 'EXACT' ? m.issued : flow === 'ADJUST' ? m.issued + Math.round(balance * 0.6) : flow === 'ADJUST_ALL' ? m.allocation : flow === 'PAY' ? m.allocation + 20000 : Math.round(m.issued * 0.6);
      // Total spend wanted, less what is already settled / returned / waiting; the first-release part and the overflow as separate bills.
      const target = Math.max(0, whole - m.used - already);
      const first = Math.min(target, Math.max(0, m.open - already));
      amounts = [...split(first), ...split(target - first)];
      label = ` [${flow}: allocation ${rupees(m.allocation)}, first release ${rupees(m.issued)}, total bills ${rupees(whole)}]`;
    }
    const target = amounts.reduce((n, a) => n + a, 0);
    console.log(`${user?.name ?? userId}${label}: open ${rupees(m.open)}, waiting bills ${rupees(already)} -> ${amounts.length} dummy bill(s) = ${rupees(target)} [${amounts.map((a) => a / 100).join(', ')}]`);
    if (!apply || !amounts.length || !user) continue;
    const actor = { id: userId, role: user.role } as never;
    const batchId = randomUUID();
    const now = new Date();
    const stored: StoredFile[] = [];
    const docs: Record<string, unknown>[] = [];
    try {
      for (const [k, paise] of amounts.entries()) {
        const _id = new Types.ObjectId();
        const billNo = `RB-${String(await nextSeq('recceBill')).padStart(6, '0')}`;
        const buffer = await billPdf({ billNo, person: user.name ?? 'Person', project: project.code, amount: (paise / 100).toFixed(2), n: k + 1 });
        const f = await storeEmbeddedFile({ category: 'RECCE_BILL', clientName, folderKey: project.code, file: { originalname: `dummy-${billNo}.pdf`, mimetype: 'application/pdf', size: buffer.length, buffer }, actor, owner: { entity: 'RecceBill', id: _id }, workflowAuthorized: true } as never);
        stored.push(f);
        docs.push({
          _id, billNo, batchId, project: project._id, user: userId, status: 'PENDING', stage: 'OPS', dummy: true,
          currentVersion: 1, amountPaise: paise, submittedAt: now, submissionKey: `dummy:${batchId}`, rowKey: `d${k + 1}`,
          versions: [{ version: 1, amountPaise: paise, description: `Dummy bill ${k + 1} – test`, files: [f], voice: [], submittedAt: now, submittedBy: userId }],
          events: [{ at: now, by: userId, action: 'SUBMITTED', version: 1, amountPaise: paise }],
        });
      }
      await RecceBill.insertMany(docs, { ordered: true });
      console.log(`  made ${docs.length} bill(s)`);
    } catch (e) {
      await discardStoredFiles(stored);
      throw e;
    }
  }
}

async function clean(project: { _id: Types.ObjectId }, apply: boolean) {
  const bills = await RecceBill.find({ project: project._id, dummy: true }).lean();
  console.log(`${bills.length} dummy bill(s) on this project`);
  if (!apply) return;
  for (const b of bills) {
    // A settled dummy bill: take its amount back out of the suspense rows it settled.
    for (const s of (b as unknown as { settlement?: { suspense: Types.ObjectId; paise: number }[] }).settlement ?? []) {
      const row = await Suspense.findById(s.suspense).select('status').lean();
      await Suspense.updateOne({ _id: s.suspense }, {
        $inc: { settledPaise: -s.paise },
        ...(row?.status === 'SETTLED' ? { $set: { status: 'ISSUED' } } : {}),
        $push: { history: { by: b.user, action: 'DUMMY_REMOVED', note: `dummy bill ${b.billNo}: ₹${(s.paise / 100).toFixed(2)} taken back` } },
      });
    }
    await discardStoredFiles(b.versions.flatMap((v) => [...(v.files ?? []), ...(v.voice ?? [])]) as never);
    await RecceBill.deleteOne({ _id: b._id });
  }
  console.log('removed');
}

async function main() {
  const code = arg('--project');
  if (!code) throw new Error('Give --project <project code>');
  const apply = process.argv.includes('--apply') || process.argv.includes('--clean');
  await connectDb();
  const project = await Project.findOne({ code, deletedAt: null }).lean();
  if (!project) throw new Error(`Project ${code} not found`);
  if (process.argv.includes('--clean')) await clean(project as never, apply);
  else await make(project as never, apply);
  if (!apply) console.log('Dry run. Add --apply to make the bills.');
}

main().then(() => disconnectDb()).catch(async (e) => { console.error(e); await disconnectDb(); process.exit(1); });
