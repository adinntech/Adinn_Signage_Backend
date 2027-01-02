import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { Types } from 'mongoose';
import { z } from 'zod';
import { AppError } from '../../common/errors';
import { nextSeq } from '../../common/counter.model';
import { assertNotCancelled, assertProjectAccess } from '../../common/project-access';
import { objectId, type Actor } from '../../common/query';
import { recordAudit } from '../audit/audit.service';
import { clientNameOf } from '../clients/clientDetails';
import { discardStoredFiles, storeEmbeddedFile, type UploadedFile } from '../files/file.service';
import { getStorageFor, type StorageType } from '../files/storage';
import type { StoredFile } from '../files/storedFile.schema';
import { notify } from '../notifications/notification.service';
import { Project } from '../projects/project.model';
import { User } from '../users/user.model';
import { projectMoney, settleFromBill, toPaise, toRupees } from '../suspense/suspense.service';
import { Suspense } from '../suspense/suspense.model';
import { Site } from '../sites/site.model';
import { RecceBill, type BillStage, type RecceBillStatus } from './recceBill.model';
import { overflowMoney, overflowOf, overflowPayouts, pendingReleases, releaseOverflow, splitOf, stateOf } from './recceBill.overflow';
import { InhouseAllowanceRequest } from '../inhouse-allowance/inhouseAllowance.model';

// ---------- 2026-12-29: Accounts' answer on the overflow release mails (read from their reply, or marked by hand) ----------
type OverflowAccounts = { paid: number; awaiting: number; rejected: number; review: number; failed: number; mails: number; last: { status: string | null; from: string | null; at: Date | null; snippet: string | null } | null };
const accStatus = (r: { status: string; paymentStatus?: string | null }) => (r.status === 'FAILED' ? 'FAILED' : r.paymentStatus ?? 'AWAITING');
const r2a = (n: number) => Math.round(n * 100) / 100;
/** Per person: the overflow amounts Accounts paid / not answered yet / rejected / to check, and mails that failed. Status only. */
async function overflowAccounts(projectId: string, userId?: string) {
  const recs = await InhouseAllowanceRequest.find({ project: projectId, source: 'OVERFLOW_RELEASE', ...(userId ? { user: userId } : {}) })
    .select('user status totalAmount paymentStatus paymentReply').lean();
  const out = new Map<string, OverflowAccounts>();
  for (const r of recs) {
    const k = String(r.user);
    const x = out.get(k) ?? { paid: 0, awaiting: 0, rejected: 0, review: 0, failed: 0, mails: 0, last: null };
    const s = accStatus(r as never);
    const key = s === 'PAID' ? 'paid' : s === 'REJECTED' ? 'rejected' : s === 'REVIEW' ? 'review' : s === 'FAILED' ? 'failed' : 'awaiting';
    x[key] = r2a(x[key] + (r.totalAmount ?? 0));
    x.mails += 1;
    const p = r.paymentReply as { status?: string; from?: string; receivedAt?: Date; at?: Date; snippet?: string } | null | undefined;
    const at = p ? p.receivedAt ?? p.at ?? null : null;
    if (p && (!x.last?.at || (at && at > x.last.at))) x.last = { status: p.status ?? null, from: p.from ?? null, at, snippet: p.snippet ?? null };
    out.set(k, x);
  }
  return out;
}
/** The whole project (Recce Tracking with no person picked): every person's amounts added. */
function addAccounts(list: OverflowAccounts[]): OverflowAccounts | null {
  if (!list.length) return null;
  return list.reduce((t, x) => ({
    paid: r2a(t.paid + x.paid), awaiting: r2a(t.awaiting + x.awaiting), rejected: r2a(t.rejected + x.rejected), review: r2a(t.review + x.review), failed: r2a(t.failed + x.failed),
    mails: t.mails + x.mails, last: !t.last?.at || (x.last?.at && x.last.at > t.last.at) ? x.last ?? t.last : t.last,
  }));
}
/** Each bill with a released overflow: Accounts' answer on the overflow mail that carried it (its row reads "Overflow · <bill no> ..."). */
async function withOverflowAccounts<T extends { billNo: string; projectId: string; overflow?: { paidAt?: unknown } | null }>(list: T[]): Promise<T[]> {
  const paid = list.filter((b) => b.overflow?.paidAt);
  if (!paid.length) return list;
  const recs = await InhouseAllowanceRequest.find({ source: 'OVERFLOW_RELEASE', project: { $in: [...new Set(paid.map((b) => b.projectId))] } })
    .select('project status paymentStatus rows createdAt').sort({ createdAt: 1 }).lean();
  const st = new Map<string, string>();
  for (const r of recs) for (const row of r.rows ?? []) {
    const m = /^Overflow · (\S+)/.exec(row.description ?? '');
    if (m) st.set(`${String(r.project)}:${m[1]}`, accStatus(r as never));
  }
  return list.map((b) => {
    const s = b.overflow?.paidAt ? st.get(`${b.projectId}:${b.billNo}`) : undefined;
    return s ? { ...b, overflow: { ...b.overflow!, accounts: s } } : b;
  });
}

/* ------------------------------------------------------------------ input rules */

/** Rupees, more than zero, at most 2 decimals, at most ₹10,00,000 per bill. Numbers only (no strings, no exponent forms). */
export const billAmount = z
  .number({ error: 'Enter the bill amount' })
  .finite()
  .gt(0, 'The amount must be more than zero')
  .max(1_000_000, 'The amount is too large')
  .refine((v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6, 'Use at most 2 decimal places');
const description = z.string().trim().max(1000, 'Description is too long').default('');
const rowKey = z.string().regex(/^[A-Za-z0-9_-]{1,40}$/, 'Invalid row key');
export const MAX_ROWS = 20;
export const MAX_FILES_PER_BILL = 10;
export const MAX_VOICE_PER_BILL = 3;

export const submitMeta = z.object({
  idempotencyKey: z.string().trim().min(8).max(100),
  bills: z.array(z.object({ key: rowKey, amount: billAmount, description })).min(1, 'Add at least one bill').max(MAX_ROWS, `At most ${MAX_ROWS} bills at a time`),
});
export const editMeta = z.object({
  expectedVersion: z.number().int().min(1),
  amount: billAmount,
  description,
  keepFiles: z.array(objectId).max(MAX_FILES_PER_BILL).default([]),
  keepVoice: z.array(objectId).max(MAX_VOICE_PER_BILL).default([]),
});
const versionOnly = z.object({ expectedVersion: z.number().int().min(1) });
/** 2026-12-24: amount = part approval (the amount to approve, at most the claimed amount; reason required when it changes). */
export const reviewBody = versionOnly.extend({ amount: billAmount.optional(), reason: z.string().trim().max(500).optional() });
export const rejectBody = versionOnly.extend({ reason: z.string().trim().min(5, 'Enter the reason (at least 5 characters)').max(500) });
export const reviewListQuery = z.object({
  projectId: objectId,
  // 2026-12-16: TO_VERIFY / VERIFIED (with Operations), WITH_HEAD, WITH_CMD, REJECTED_ABOVE (by the Head or CMD).
  status: z.enum(['PENDING', 'REJECTED', 'SETTLING', 'SETTLED', 'TO_VERIFY', 'VERIFIED', 'WITH_HEAD', 'WITH_CMD', 'REJECTED_ABOVE']).optional(),
  userId: objectId.optional(),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

/** The JSON part of a multipart request (field `meta`). */
export function parseMeta<T>(schema: z.ZodType<T>, raw: unknown): T {
  let v: unknown = raw;
  if (typeof raw === 'string') {
    try {
      v = JSON.parse(raw);
    } catch {
      throw AppError.badRequest('meta must be JSON');
    }
  }
  return schema.parse(v);
}

const BILL_EXT = new Set(['.jpg', '.jpeg', '.png', '.pdf']);
const VOICE_EXT = new Set(['.m4a', '.aac', '.mp3', '.ogg', '.wav', '.webm']);

/* ------------------------------------------------------------------ helpers */

interface BillVersion { version: number; amountPaise: number; description?: string | null; files?: StoredFile[] | null; voice?: StoredFile[] | null; submittedAt: Date }
interface BillEvent { at: Date; by?: Types.ObjectId | null; action: string; version?: number | null; amountPaise?: number | null; reason?: string | null }
/** A bill as read with `.lean()` / `.toObject()`. */
interface BillLean {
  _id: Types.ObjectId; billNo: string; batchId: string; project: Types.ObjectId; user: Types.ObjectId; status: string; currentVersion: number; amountPaise: number;
  versions: BillVersion[]; events: BillEvent[]; submittedAt: Date; updatedAt?: Date;
  rejectedBy?: Types.ObjectId | null; rejectedAt?: Date | null; rejectionReason?: string | null; rejectedVersion?: number | null;
  approvedBy?: Types.ObjectId | null; approvedAt?: Date | null; approvedVersion?: number | null; settledAt?: Date | null; settlementRef?: string | null;
}

/** 2027-01-01: a bill in an excess return mail to Accounts (sent or waiting for a resend) can no longer be rejected / un-verified / changed. */
async function assertNotInExcessMail(b: { _id: unknown }) {
  if (await InhouseAllowanceRequest.exists({ source: 'EXCESS_RETURN', 'excess.billIds': b._id as never }))
    throw AppError.conflict('This bill is in the excess return mail sent to Accounts. It cannot be changed now');
}

async function projectInfo(projectId: string) {
  const p = await Project.findOne({ _id: projectId, deletedAt: null }).select('code name client clientDetails assignedTo').lean();
  if (!p) throw AppError.notFound('Project not found');
  return p;
}

/** Only an in-house recce login, and only a project it works on (same scope as its shops). */
async function assertInhouse(actor: Actor, projectId: string) {
  if (actor.role !== 'RECCE_EXECUTIVE') throw AppError.forbidden('Bills are only for in-house recce logins');
  await assertProjectAccess(actor, projectId);
}

/** Recce Operations (and Super Admin): only projects in their existing scope. */
async function assertReviewer(actor: Actor, projectId: string) {
  if (!['OPERATIONS', 'RECCE_COORDINATOR', 'SUPER_ADMIN'].includes(actor.role)) throw AppError.forbidden();
  await assertProjectAccess(actor, projectId);
}

/** Stores the bill pictures / PDFs and voice notes of one row (validated: type, real content, size). */
async function storeRowFiles(actor: Actor, project: Awaited<ReturnType<typeof projectInfo>>, billId: Types.ObjectId, files: UploadedFile[], voice: UploadedFile[]) {
  for (const f of files) if (!BILL_EXT.has(path.extname(f.originalname).toLowerCase())) throw AppError.badRequest(`${f.originalname}: only JPG, PNG or PDF bills are accepted`);
  for (const f of voice) if (!VOICE_EXT.has(path.extname(f.originalname).toLowerCase())) throw AppError.badRequest(`${f.originalname}: this voice note format is not accepted`);
  const clientName = (await clientNameOf(project as never)) ?? 'Client';
  const stored: { files: StoredFile[]; voice: StoredFile[] } = { files: [], voice: [] };
  const owner = { entity: 'RecceBill', id: billId };
  try {
    for (const f of files) stored.files.push(await storeEmbeddedFile({ category: 'RECCE_BILL', clientName, folderKey: project.code, file: f, actor, owner } as never));
    for (const f of voice) stored.voice.push(await storeEmbeddedFile({ category: 'RECCE_BILL_VOICE_NOTE', clientName, folderKey: project.code, file: f, actor, owner } as never));
  } catch (e) {
    await discardStoredFiles([...stored.files, ...stored.voice]);
    throw e;
  }
  return stored;
}

const fileView = (f: StoredFile) => ({ id: String(f.fileId), name: f.name ?? 'file', mimeType: f.mimeType ?? null, size: f.size ?? null, kind: f.kind ?? null });

async function namesOf(ids: (Types.ObjectId | null | undefined)[]) {
  const list = [...new Set(ids.filter(Boolean).map(String))];
  const users = list.length ? await User.find({ _id: { $in: list } }).select('name role').lean() : [];
  return new Map(users.map((u) => [String(u._id), { name: u.name as string, role: u.role as string }]));
}

/** Everything a client shows for one bill. Files are opened through the bill's own file route (never a storage URL). */
function present(b: BillLean, names: Map<string, { name: string; role: string }>) {
  const n = (id: unknown) => (id ? (names.get(String(id))?.name ?? null) : null);
  const cur = b.versions.find((v) => v.version === b.currentVersion) ?? b.versions[b.versions.length - 1]!;
  const lastEvent = b.events[b.events.length - 1];
  return {
    id: String(b._id),
    billNo: b.billNo,
    batchId: b.batchId,
    projectId: String(b.project),
    user: { id: String(b.user), name: n(b.user) },
    status: b.status as RecceBillStatus,
    /** Pending again after a rejection (label "Resubmitted"). */
    resubmitted: b.status === 'PENDING' && lastEvent?.action === 'RESUBMITTED',
    currentVersion: b.currentVersion,
    amount: toRupees(b.amountPaise),
    // 2026-12-24 part approval: what the person claimed and the rejected part (null = nothing cut).
    claimedAmount: (b as { claimedPaise?: number }).claimedPaise != null ? toRupees((b as { claimedPaise?: number }).claimedPaise!) : null,
    cutAmount: (b as { claimedPaise?: number }).claimedPaise != null ? toRupees((b as { claimedPaise?: number }).claimedPaise! - b.amountPaise) : null,
    description: cur.description ?? '',
    files: (cur.files ?? []).map(fileView),
    voice: (cur.voice ?? []).map(fileView),
    submittedAt: b.submittedAt,
    lastSubmittedAt: cur.submittedAt,
    updatedAt: b.updatedAt,
    // 2026-12-15: whose turn a pending bill is; it can be changed only before Operations approved it.
    stage: (b.status === 'PENDING' ? ((b as { stage?: string }).stage ?? 'OPS') : null) as 'OPS' | 'HEAD' | 'CMD' | null,
    editable: b.status === 'REJECTED' || (b.status === 'PENDING' && ((b as { stage?: string }).stage ?? 'OPS') === 'OPS' && (b as { claimedPaise?: number }).claimedPaise == null),
    verified: !!(b as { opsVerifiedAt?: Date }).opsVerifiedAt && b.status === 'PENDING' && ((b as { stage?: string }).stage ?? 'OPS') === 'OPS',
    step: stepOf(b),
    opsApproval: (b as { opsApprovedAt?: Date }).opsApprovedAt ? { by: n((b as { opsApprovedBy?: unknown }).opsApprovedBy), at: (b as { opsApprovedAt?: Date }).opsApprovedAt! } : null,
    headApproval: (b as { headApprovedAt?: Date }).headApprovedAt ? { by: n((b as { headApprovedBy?: unknown }).headApprovedBy), at: (b as { headApprovedAt?: Date }).headApprovedAt! } : null,
    rejection: b.rejectedAt ? { by: n(b.rejectedBy), at: b.rejectedAt, reason: b.rejectionReason ?? '', version: b.rejectedVersion ?? null, stage: (b as { rejectedStage?: string }).rejectedStage ?? 'OPS' } : null,
    approval: b.approvedAt ? { by: n(b.approvedBy), at: b.approvedAt, version: b.approvedVersion ?? null } : null,
    settledAt: b.settledAt ?? null,
    settlementRef: b.settlementRef ?? null,
    versions: b.versions.map((v) => ({ version: v.version, amount: toRupees(v.amountPaise), description: v.description ?? '', files: (v.files ?? []).map(fileView), voice: (v.voice ?? []).map(fileView), submittedAt: v.submittedAt })),
    events: b.events.map((e) => ({ at: e.at, action: e.action, version: e.version ?? null, amount: e.amountPaise != null ? toRupees(e.amountPaise) : null, fromAmount: (e as { fromPaise?: number }).fromPaise != null ? toRupees((e as { fromPaise?: number }).fromPaise!) : null, reason: e.reason ?? null, by: n(e.by) })),
  };
}

async function presentAll(bills: BillLean[]) {
  const [names, over] = await Promise.all([
    namesOf(bills.flatMap((b) => [b.user, b.rejectedBy, b.approvedBy, (b as { opsApprovedBy?: Types.ObjectId }).opsApprovedBy, (b as { headApprovedBy?: Types.ObjectId }).headApprovedBy, ...b.events.map((e) => e.by)])),
    overflowOf(bills),
  ]);
  // 2026-12-19: overflow part of the bill (null = fully inside the released cash).
  return bills.map((b) => ({ ...present(b, names), overflow: over.get(String(b._id)) ?? null }));
}

/** Counts and amounts per status (latest version of each bill, each bill once). */
/** 2026-12-16: where a bill is in Operations -> Operation Head -> CMD. */
function stepOf(b: BillLean) {
  const x = b as unknown as { status: string; stage?: string; opsVerifiedAt?: Date; rejectedStage?: string };
  if (x.status === 'REJECTED') return x.rejectedStage === 'HEAD' || x.rejectedStage === 'CMD' ? 'REJECTED_ABOVE' : 'REJECTED';
  if (x.status !== 'PENDING') return x.status;
  if (x.stage === 'HEAD') return 'WITH_HEAD';
  if (x.stage === 'CMD') return 'WITH_CMD';
  return x.opsVerifiedAt ? 'VERIFIED' : 'TO_VERIFY';
}

function overview(bills: BillLean[]) {
  const by = (s: RecceBillStatus[]) => bills.filter((b) => s.includes(b.status as RecceBillStatus));
  const sum = (l: BillLean[]) => toRupees(l.reduce((n, b) => n + b.amountPaise, 0));
  const open = by(['PENDING', 'SETTLING']);
  // 2026-12-24 part approval: a rejected bill counts its claimed amount; the cut part of the other bills is rejected too.
  const claimedOf = (b: BillLean) => (b as { claimedPaise?: number }).claimedPaise ?? b.amountPaise;
  const cut = bills.filter((b) => b.status !== 'REJECTED' && claimedOf(b) > b.amountPaise);
  const cutPaise = cut.reduce((n, b) => n + claimedOf(b) - b.amountPaise, 0);
  const rejectedPaise = by(['REJECTED']).reduce((n, b) => n + claimedOf(b), 0);
  return {
    total: { count: bills.length, amount: sum(bills) },
    pending: { count: open.length, amount: sum(open) },
    // 2026-12-24: a part-cut bill counts as one rejected bill too ("1 bill · ₹100").
    rejected: { count: by(['REJECTED']).length + cut.length, amount: toRupees(rejectedPaise + cutPaise), partCut: { count: cut.length, amount: toRupees(cutPaise) } },
    settled: { count: by(['SETTLED']).length, amount: sum(by(['SETTLED'])) },
    // Approved by Recce Operations (approve = settle): settled plus the short SETTLING step, each bill once, its current version only.
    approved: { count: by(['SETTLING', 'SETTLED']).length, amount: sum(by(['SETTLING', 'SETTLED'])) },
    // 2026-12-16: the approval chain.
    toVerify: { count: bills.filter((b) => stepOf(b) === 'TO_VERIFY').length, amount: sum(bills.filter((b) => stepOf(b) === 'TO_VERIFY')) },
    verified: { count: bills.filter((b) => stepOf(b) === 'VERIFIED').length, amount: sum(bills.filter((b) => stepOf(b) === 'VERIFIED')) },
    withHead: { count: bills.filter((b) => stepOf(b) === 'WITH_HEAD').length, amount: sum(bills.filter((b) => stepOf(b) === 'WITH_HEAD')) },
    withCmd: { count: bills.filter((b) => stepOf(b) === 'WITH_CMD').length, amount: sum(bills.filter((b) => stepOf(b) === 'WITH_CMD')) },
    rejectedAbove: { count: bills.filter((b) => stepOf(b) === 'REJECTED_ABOVE').length, amount: sum(bills.filter((b) => stepOf(b) === 'REJECTED_ABOVE')) },
    submittedBillsAmount: sum(open),
    submittedBillsCount: open.length,
  };
}

const opsOf = (p: { assignedTo?: unknown }) => (p.assignedTo ? [String(p.assignedTo)] : []);

/* ------------------------------------------------------------------ in-house person (mobile) */

/**
 * Submits one or more bills at once (rows of the Submit Bills screen). Each row becomes its own bill, all sharing one batch id.
 * The time stamps come from the server. A retry with the same idempotency key returns the bills of the first call.
 */
export async function submitBills(actor: Actor, projectId: string, meta: z.infer<typeof submitMeta>, uploads: (UploadedFile & { fieldname: string })[]) {
  await assertInhouse(actor, projectId);
  await assertNotCancelled(projectId);
  const already = await RecceBill.find({ user: actor.id, submissionKey: meta.idempotencyKey }).sort({ billNo: 1 }).lean();
  if (already.length) {
    if (already.some((b) => String(b.project) !== projectId)) throw AppError.conflict('This idempotency key was used for another project');
    return { batchId: already[0]!.batchId, bills: await presentAll(already as never) };
  }
  const keys = meta.bills.map((b) => b.key);
  if (new Set(keys).size !== keys.length) throw AppError.badRequest('Two bills have the same row key');
  const known = new Set(keys.flatMap((k) => [`file_${k}`, `voice_${k}`]));
  const stray = uploads.find((u) => !known.has(u.fieldname));
  if (stray) throw AppError.badRequest(`Unexpected file field ${stray.fieldname}`);
  for (const b of meta.bills) {
    const files = uploads.filter((u) => u.fieldname === `file_${b.key}`);
    const voice = uploads.filter((u) => u.fieldname === `voice_${b.key}`);
    if (!files.length) throw new AppError(422, 'VALIDATION_ERROR', 'Every bill needs at least one picture or PDF', [{ path: `bills.${b.key}.files`, message: 'Attach the bill' }]);
    if (files.length > MAX_FILES_PER_BILL) throw AppError.badRequest(`At most ${MAX_FILES_PER_BILL} files per bill`);
    if (voice.length > MAX_VOICE_PER_BILL) throw AppError.badRequest(`At most ${MAX_VOICE_PER_BILL} voice notes per bill`);
  }
  const project = await projectInfo(projectId);
  const batchId = randomUUID();
  const now = new Date();
  const stored: StoredFile[] = [];
  const docs: Record<string, unknown>[] = [];
  try {
    for (const b of meta.bills) {
      const _id = new Types.ObjectId();
      const files = await storeRowFiles(actor, project, _id, uploads.filter((u) => u.fieldname === `file_${b.key}`), uploads.filter((u) => u.fieldname === `voice_${b.key}`));
      stored.push(...files.files, ...files.voice);
      const paise = toPaise(b.amount);
      docs.push({
        _id, billNo: `RB-${String(await nextSeq('recceBill')).padStart(6, '0')}`, batchId, project: projectId, user: actor.id, status: 'PENDING',
        currentVersion: 1, amountPaise: paise, submittedAt: now, submissionKey: meta.idempotencyKey, rowKey: b.key,
        versions: [{ version: 1, amountPaise: paise, description: b.description, files: files.files, voice: files.voice, submittedAt: now, submittedBy: actor.id }],
        events: [{ at: now, by: actor.id, action: 'SUBMITTED', version: 1, amountPaise: paise }],
      });
    }
    await RecceBill.insertMany(docs, { ordered: true });
  } catch (e) {
    await discardStoredFiles(stored);
    // The same submit raced itself (double tap / network retry): hand back what the first one stored.
    if ((e as { code?: number }).code === 11000) {
      await RecceBill.deleteMany({ _id: { $in: docs.map((d) => d._id) }, submissionKey: meta.idempotencyKey, user: actor.id, batchId });
      const won = await RecceBill.find({ user: actor.id, submissionKey: meta.idempotencyKey }).sort({ billNo: 1 }).lean();
      if (won.length) return { batchId: won[0]!.batchId, bills: await presentAll(won as never) };
    }
    throw e;
  }
  const total = docs.reduce((n, d) => n + (d.amountPaise as number), 0);
  await recordAudit({ actor, action: 'RECCE_BILL_SUBMIT', entity: 'RecceBill', entityId: docs[0]!._id as Types.ObjectId, project: projectId, reason: `${docs.length} bill(s), ₹${toRupees(total)}` });
  const client = { name: await clientNameOf(project as never) };
  void notify({
    recipients: opsOf(project), kind: 'COST_APPROVAL', title: 'Recce bills submitted',
    body: `${docs.length} bill(s) for ₹${toRupees(total)} are waiting for review on ${project.code}.`,
    project: { _id: project._id, code: project.code, clientName: client.name ?? undefined }, path: `/recce-tracking?project=${projectId}&tab=bills`, actorId: actor.id,
    dedupe: (r) => `recce-bill-submit:${batchId}:${r}`,
  });
  const out = await RecceBill.find({ batchId }).sort({ billNo: 1 }).lean();
  return { batchId, bills: await presentAll(out as never) };
}

/** The person's own bills of one project, newest first, with the totals of the "Submitted Bills & Amount" tile. */
export async function myBills(actor: Actor, projectId: string) {
  await assertInhouse(actor, projectId);
  const bills = await RecceBill.find({ project: projectId, user: actor.id }).sort({ submittedAt: -1, billNo: -1 }).lean();
  return { projectId, summary: overview(bills as never), bills: await presentAll(bills as never) };
}

async function myBill(actor: Actor, projectId: string, billId: string) {
  await assertInhouse(actor, projectId);
  const b = await RecceBill.findOne({ _id: billId, project: projectId, user: actor.id });
  if (!b) throw AppError.notFound('Bill not found');
  return b;
}

export async function myBillDetail(actor: Actor, projectId: string, billId: string) {
  const b = await myBill(actor, projectId, billId);
  return (await presentAll([b.toObject() as never]))[0];
}

/**
 * Edit of a PENDING bill, or correction of a REJECTED one (= resubmit). Appends a new immutable version; earlier versions,
 * files and the rejection stay in the history. A settled (or settling) bill can never change. `expectedVersion` must be the
 * version the person saw, so an edit never overwrites a review made meanwhile.
 */
export async function editBill(actor: Actor, projectId: string, billId: string, meta: z.infer<typeof editMeta>, uploads: (UploadedFile & { fieldname: string })[]) {
  const b = await myBill(actor, projectId, billId);
  await assertNotCancelled(projectId);
  if (b.status !== 'PENDING' && b.status !== 'REJECTED') throw AppError.conflict('A settled bill cannot be changed');
  if (b.status === 'PENDING' && (b.stage ?? 'OPS') !== 'OPS') throw AppError.conflict('This bill is already approved by Operations and is with the Operation Head / CMD. It cannot be changed now');
  // 2026-12-24: once a reviewer cut the amount (part approval) the person cannot change the pending bill.
  if (b.status === 'PENDING' && b.claimedPaise != null) throw AppError.conflict('Operations changed the amount of this bill (part approval). It cannot be changed now');
  if (b.status === 'PENDING') await assertNotInExcessMail(b);
  if (b.currentVersion !== meta.expectedVersion) throw AppError.conflict('This bill changed meanwhile. Reload and try again');
  const stray = uploads.find((u) => u.fieldname !== 'file' && u.fieldname !== 'voice');
  if (stray) throw AppError.badRequest(`Unexpected file field ${stray.fieldname}`);
  const cur = b.versions.find((v) => v.version === b.currentVersion)!;
  const keepFiles = (cur.files ?? []).filter((f) => meta.keepFiles.includes(String(f.fileId)));
  const keepVoice = (cur.voice ?? []).filter((f) => meta.keepVoice.includes(String(f.fileId)));
  if (keepFiles.length !== meta.keepFiles.length || keepVoice.length !== meta.keepVoice.length) throw AppError.badRequest('A kept file is not part of this bill');
  const newFiles = uploads.filter((u) => u.fieldname === 'file');
  const newVoice = uploads.filter((u) => u.fieldname === 'voice');
  if (keepFiles.length + newFiles.length === 0) throw new AppError(422, 'VALIDATION_ERROR', 'Every bill needs at least one picture or PDF', [{ path: 'files', message: 'Attach the bill' }]);
  if (keepFiles.length + newFiles.length > MAX_FILES_PER_BILL) throw AppError.badRequest(`At most ${MAX_FILES_PER_BILL} files per bill`);
  if (keepVoice.length + newVoice.length > MAX_VOICE_PER_BILL) throw AppError.badRequest(`At most ${MAX_VOICE_PER_BILL} voice notes per bill`);
  const project = await projectInfo(projectId);
  const stored = await storeRowFiles(actor, project, b._id, newFiles, newVoice);
  const now = new Date();
  const version = b.currentVersion + 1;
  const paise = toPaise(meta.amount);
  const action = b.status === 'REJECTED' ? 'RESUBMITTED' : 'EDITED';
  const res = await RecceBill.updateOne(
    { _id: b._id, rev: b.rev, currentVersion: b.currentVersion, status: { $in: ['PENDING', 'REJECTED'] } },
    {
      $set: { status: 'PENDING', stage: 'OPS', currentVersion: version, amountPaise: paise },
      $unset: { claimedPaise: 1, rejectedBy: 1, rejectedAt: 1, rejectionReason: 1, rejectedVersion: 1, rejectedStage: 1, opsVerifiedBy: 1, opsVerifiedAt: 1, opsApprovedBy: 1, opsApprovedAt: 1, headApprovedBy: 1, headApprovedAt: 1 },
      $inc: { rev: 1 },
      $push: {
        versions: { version, amountPaise: paise, description: meta.description, files: [...keepFiles, ...stored.files], voice: [...keepVoice, ...stored.voice], submittedAt: now, submittedBy: actor.id },
        // The rejection is kept in the history even though the bill is pending again.
        events: { at: now, by: actor.id, action, version, amountPaise: paise },
      },
    },
  );
  if (!res.modifiedCount) {
    await discardStoredFiles([...stored.files, ...stored.voice]);
    throw AppError.conflict('This bill changed meanwhile. Reload and try again');
  }
  await recordAudit({ actor, action: `RECCE_BILL_${action}`, entity: 'RecceBill', entityId: b._id, project: projectId, reason: `${b.billNo} v${version} ₹${meta.amount}` });
  if (action === 'RESUBMITTED') {
    void notify({
      recipients: opsOf(project), kind: 'COST_APPROVAL', title: 'Recce bill resubmitted', body: `${b.billNo} (₹${meta.amount}) was corrected and is waiting for review on ${project.code}.`,
      project: { _id: project._id, code: project.code }, path: `/recce-tracking?project=${projectId}&tab=bills`, actorId: actor.id, dedupe: (r) => `recce-bill-resubmit:${b._id}:${version}:${r}`,
    });
  }
  return myBillDetail(actor, projectId, billId);
}

/* ------------------------------------------------------------------ files (owner or reviewer) */

async function streamOf(b: BillLean, fileId: string) {
  const f = b.versions.flatMap((v) => [...(v.files ?? []), ...(v.voice ?? [])]).find((x) => String(x.fileId) === fileId);
  if (!f?.key || !f.storage) throw AppError.notFound('File not found');
  return { stream: await getStorageFor(f.storage as StorageType).stream(f.key), mimeType: f.mimeType ?? 'application/octet-stream', size: f.size ?? undefined, name: f.name ?? 'file' };
}

export async function myBillFile(actor: Actor, projectId: string, billId: string, fileId: string) {
  const b = await myBill(actor, projectId, billId);
  return streamOf(b.toObject() as never, fileId);
}

/* ------------------------------------------------------------------ Recce Operations (web /recce-tracking) */

export async function reviewList(actor: Actor, q: z.infer<typeof reviewListQuery>) {
  await assertReviewer(actor, q.projectId);
  const filter: Record<string, unknown> = { project: q.projectId };
  if (q.userId) filter.user = q.userId;
  if (q.from || q.to) {
    const range: Record<string, Date> = {};
    // Dates are IST calendar days.
    if (q.from) range.$gte = new Date(`${q.from}T00:00:00+05:30`);
    if (q.to) range.$lte = new Date(`${q.to}T23:59:59.999+05:30`);
    filter.submittedAt = range;
  }
  const all = await RecceBill.find(filter).sort({ submittedAt: -1, billNo: -1 }).lean();
  const shown = !q.status ? all : ['TO_VERIFY', 'VERIFIED', 'WITH_HEAD', 'WITH_CMD', 'REJECTED_ABOVE'].includes(q.status) ? all.filter((b) => stepOf(b as never) === q.status) : all.filter((b) => b.status === q.status);
  // 2026-12-16: the person list is every person with a bill on the project, whoever is picked in the filter.
  // 2026-12-22: plus every in-house person assigned a shop of the project (with or without a bill yet).
  const [billed, assigned] = await Promise.all([
    RecceBill.distinct('user', { project: q.projectId }),
    Site.distinct('assignedTo', { project: q.projectId, channel: 'IN_HOUSE', assignedTo: { $ne: null }, deletedAt: null }),
  ]);
  const everyone = [...new Set([...billed, ...assigned].filter(Boolean).map(String))];
  const people = await namesOf(everyone.map((id) => new Types.ObjectId(id)));
  const releases = await pendingReleases(q.projectId, q.userId);
  const payouts = await overflowPayouts(q.projectId, q.userId);
  const releaseNames = await namesOf([...releases, ...payouts].map((r) => new Types.ObjectId(r.userId)));
  const accounts = await overflowAccounts(q.projectId, q.userId);
  return {
    projectId: q.projectId,
    summary: overview(all as never),
    // Issued / outstanding suspense of this project (the chosen person only when filtered); read from the suspense ledger.
    suspense: await projectMoney(q.projectId, q.userId),
    // 2026-12-19: allocation, pending release, overflow totals and the "Release pending amount" rows.
    money: await overflowMoney(q.projectId, q.userId),
    releases: releases.map((r) => ({ ...r, name: releaseNames.get(r.userId)?.name ?? null })),
    // 2026-12-20: CMD-approved overflow above the allocation waiting for Operations to release it.
    payouts: payouts.map((r) => ({ ...r, name: releaseNames.get(r.userId)?.name ?? null })),
    people: [...people.entries()].map(([id, p]) => ({ id, name: p.name })),
    // 2026-12-29: Accounts' answer on the overflow release mails (the person picked, or the whole project).
    overflowAccounts: q.userId ? accounts.get(q.userId) ?? null : addAccounts([...accounts.values()]),
    bills: await withOverflowAccounts(await presentAll(shown as never)),
  };
}

export const overflowReleaseBody = z.object({ projectId: objectId, userId: objectId });
/** 2026-12-20: "Release overflow amount" (Operations): marks the CMD-approved overflow above the allocation of one person paid. */
export async function releaseOverflowOf(actor: Actor, body: z.infer<typeof overflowReleaseBody>) {
  // 2026-12-21: CMD releases (no Operations project scope); the project must exist.
  if (!(await Project.exists({ _id: body.projectId }))) throw AppError.notFound('Project not found');
  const before = (await overflowPayouts(body.projectId, body.userId).catch(() => []))[0] ?? null;
  const done = await releaseOverflow(body.projectId, body.userId, actor);
  // 2026-12-24: one mail to Accounts for this person (never fails the release; a failed mail is resent from Mail history).
  const { mailOverflowSafe } = await import('../inhouse-allowance/inhouseAllowance.service.js');
  const mail = await mailOverflowSafe(body.projectId, body.userId, before, done, actor);
  return { released: done.released, bills: done.bills, mail };
}

async function reviewerBill(actor: Actor, billId: string) {
  const b = await RecceBill.findById(billId);
  if (!b) throw AppError.notFound('Bill not found');
  await assertReviewer(actor, String(b.project));
  return b;
}

export async function reviewBillFile(actor: Actor, billId: string, fileId: string) {
  const b = await reviewerBill(actor, billId);
  return streamOf(b.toObject() as never, fileId);
}

/**
 * Approve = settle (decision of 2026-12-08): the current version's amount moves into `settled` of the person's suspense for
 * this project (oldest issued allocation first) and `outstanding` drops by the same amount. Only this bill changes.
 * A second approval, an approval of an old version or of a rejected bill is refused (409); so is an amount above the
 * outstanding (409 BILL_EXCEEDS_OUTSTANDING) — the bill then stays pending.
 */
export async function approveBill(actor: Actor, billId: string, body: z.infer<typeof reviewBody>) {
  const b = await reviewerBill(actor, billId);
  // 2026-12-16: Operations verifies the bill here; "Move to Operation Head" sends the verified bills together.
  return verifyOne(actor, b, body.expectedVersion, body.amount, body.reason);
}

/**
 * 2026-12-24 part approval: Operations / Operation Head / CMD set the amount to approve, from ₹0.01 up to what the person claimed for
 * this version (a later step may raise it back), with a reason. The rest counts as rejected. Settle / overflow use the new amount.
 */
async function setAmount(actor: Actor, b: InstanceType<typeof RecceBill>, stage: BillStage, amount: number | undefined, reason: string | undefined) {
  if (amount == null) return b;
  const paise = toPaise(amount);
  if (paise === b.amountPaise) return b;
  const claimed = b.claimedPaise ?? b.amountPaise;
  if (paise > claimed) throw AppError.badRequest(`The approved amount cannot be more than the claimed ₹${toRupees(claimed)}`);
  await assertNotInExcessMail(b);
  if ((reason?.trim().length ?? 0) < 5) throw AppError.badRequest('Enter the reason for the amount change (at least 5 characters)');
  const now = new Date();
  const res = await RecceBill.updateOne(
    { _id: b._id, rev: b.rev, status: 'PENDING', currentVersion: b.currentVersion },
    {
      ...(paise === claimed ? { $set: { amountPaise: paise }, $unset: { claimedPaise: 1 } } : { $set: { amountPaise: paise, claimedPaise: claimed } }),
      $inc: { rev: 1 },
      $push: { events: { at: now, by: actor.id, action: `AMOUNT_CHANGED_${stage}`, version: b.currentVersion, amountPaise: paise, fromPaise: b.amountPaise, reason: reason!.trim() } },
    },
  );
  if (!res.modifiedCount) throw AppError.conflict('This bill changed meanwhile. Reload and try again');
  const who = stage === 'OPS' ? 'Operations' : stage === 'HEAD' ? 'the Operation Head' : 'CMD';
  await recordAudit({ actor, action: 'RECCE_BILL_AMOUNT_CHANGE', entity: 'RecceBill', entityId: b._id, project: String(b.project), reason: `${b.billNo} v${b.currentVersion} (${stage}) ₹${toRupees(b.amountPaise)} → ₹${toRupees(paise)}: ${reason!.trim()}` });
  const p = await Project.findById(b.project).select('code').lean();
  void notify({
    recipients: [String(b.user)], kind: 'COST_APPROVAL', title: 'Bill amount changed',
    body: `${b.billNo}: ${who} set the amount to approve ₹${toRupees(paise)} of the claimed ₹${toRupees(claimed)}${claimed > paise ? ` (₹${toRupees(claimed - paise)} rejected)` : ''}: ${reason!.trim()}`,
    project: p ? { _id: p._id, code: p.code } : undefined, actorId: actor.id, dedupe: (r) => `recce-bill-amount:${b._id}:${b.rev}:${r}`,
  });
  return (await RecceBill.findById(b._id))!;
}

async function verifyOne(actor: Actor, b: InstanceType<typeof RecceBill>, expectedVersion: number, amount?: number, reason?: string) {
  if (b.status !== 'PENDING' || (b.stage ?? 'OPS') !== 'OPS') throw AppError.conflict(b.status === 'PENDING' ? 'This bill is already with the Operation Head / CMD' : b.status === 'REJECTED' ? 'This bill is rejected' : 'This bill is already settled');
  if (b.currentVersion !== expectedVersion) throw AppError.conflict('The bill was changed after you opened it. Review the new version');
  b = await setAmount(actor, b, 'OPS', amount, reason);
  if (b.opsVerifiedAt) return reviewOne(b._id);
  const now = new Date();
  const res = await RecceBill.updateOne(
    { _id: b._id, rev: b.rev, status: 'PENDING', currentVersion: expectedVersion, stage: { $in: [null, 'OPS'] } },
    { $set: { opsVerifiedBy: actor.id, opsVerifiedAt: now }, $inc: { rev: 1 }, $push: { events: { at: now, by: actor.id, action: 'VERIFIED', version: b.currentVersion, amountPaise: b.amountPaise } } },
  );
  if (!res.modifiedCount) throw AppError.conflict('This bill changed meanwhile. Reload and try again');
  return reviewOne(b._id);
}

export const verifyBulkBody = z.object({ items: z.array(z.object({ id: objectId, expectedVersion: z.number().int().min(1) })).min(1).max(300) });
export async function verifyBulk(actor: Actor, body: z.infer<typeof verifyBulkBody>) {
  let verified = 0;
  const skipped: { id: string; reason: string }[] = [];
  for (const it of body.items) {
    try { await verifyOne(actor, await reviewerBill(actor, it.id), it.expectedVersion); verified += 1; }
    catch (e) { if (!(e instanceof AppError)) throw e; skipped.push({ id: it.id, reason: e.message }); }
  }
  return { verified, skipped };
}

/** Takes the verification back while the bill is still with Operations. */
export async function unverifyBill(actor: Actor, billId: string) {
  const b = await reviewerBill(actor, billId);
  if (b.status !== 'PENDING' || (b.stage ?? 'OPS') !== 'OPS') throw AppError.conflict('This bill is already with the Operation Head / CMD');
  if (!b.opsVerifiedAt) return reviewOne(b._id);
  await assertNotInExcessMail(b);
  const now = new Date();
  await RecceBill.updateOne({ _id: b._id, rev: b.rev }, { $unset: { opsVerifiedBy: 1, opsVerifiedAt: 1 }, $inc: { rev: 1 }, $push: { events: { at: now, by: actor.id, action: 'UNVERIFIED', version: b.currentVersion, amountPaise: b.amountPaise } } });
  return reviewOne(b._id);
}

export const moveBody = z.object({ projectId: objectId, userId: objectId.optional() });
/** "Move to Operation Head": every verified bill of the project (one person when given) goes to the Head together. */
export async function moveToHead(actor: Actor, body: z.infer<typeof moveBody>) {
  await assertReviewer(actor, body.projectId);
  const bills = await RecceBill.find({ project: body.projectId, ...(body.userId ? { user: body.userId } : {}), status: 'PENDING', stage: { $in: [null, 'OPS'] }, opsVerifiedAt: { $ne: null } });
  if (!bills.length) throw AppError.badRequest('Verify the bills first, then move them to the Operation Head');
  const now = new Date();
  let moved = 0;
  let paise = 0;
  for (const b of bills) {
    const res = await RecceBill.updateOne(
      { _id: b._id, rev: b.rev, status: 'PENDING', stage: { $in: [null, 'OPS'] } },
      { $set: { stage: 'HEAD', opsApprovedBy: actor.id, opsApprovedAt: now }, $inc: { rev: 1 }, $push: { events: { at: now, by: actor.id, action: 'OPS_APPROVED', version: b.currentVersion, amountPaise: b.amountPaise } } },
    );
    if (res.modifiedCount) { moved += 1; paise += b.amountPaise; }
  }
  const p = await Project.findById(body.projectId).select('code').lean();
  await recordAudit({ actor, action: 'RECCE_BILL_MOVE_HEAD', entity: 'Project', entityId: body.projectId, project: body.projectId, reason: `${moved} bill(s) ₹${toRupees(paise)} moved to the Operation Head` });
  if (moved) {
    const to = (await User.find({ role: 'OPERATION_HEAD', isActive: true, deletedAt: null }).select('_id').lean()).map((u) => String(u._id));
    void notify({
      recipients: to, kind: 'COST_APPROVAL', title: 'Recce bills to approve', body: `${moved} bill(s) (₹${toRupees(paise)}) on ${p?.code ?? 'a project'} are waiting for your approval.`,
      project: p ? { _id: p._id, code: p.code } : undefined, path: '/operation-head/recce-bills', actorId: actor.id,
      dedupe: (r) => `recce-bills-head:${body.projectId}:${now.getTime()}:${r}`,
    });
  }
  return { moved, amount: toRupees(paise) };
}


/** One approval step: OPS -> HEAD, HEAD -> CMD. */
async function passBill(actor: Actor, b: InstanceType<typeof RecceBill>, stage: 'OPS' | 'HEAD', expectedVersion: number, amount?: number, reason?: string) {
  if (b.status !== 'PENDING' || (b.stage ?? 'OPS') !== stage) throw AppError.conflict(b.status === 'PENDING' ? 'This bill is not waiting for you' : b.status === 'REJECTED' ? 'This bill is rejected' : 'This bill is already settled');
  if (b.currentVersion !== expectedVersion) throw AppError.conflict('The bill was changed after you opened it. Review the new version');
  b = await setAmount(actor, b, stage, amount, reason);
  const now = new Date();
  const next = stage === 'OPS' ? 'HEAD' : 'CMD';
  const res = await RecceBill.updateOne(
    { _id: b._id, rev: b.rev, status: 'PENDING', currentVersion: expectedVersion, ...(stage === 'OPS' ? { stage: { $in: [null, 'OPS'] } } : { stage }) },
    { $set: { stage: next, ...(stage === 'OPS' ? { opsApprovedBy: actor.id, opsApprovedAt: now } : { headApprovedBy: actor.id, headApprovedAt: now }) }, $inc: { rev: 1 }, $push: { events: { at: now, by: actor.id, action: `${stage}_APPROVED`, version: b.currentVersion, amountPaise: b.amountPaise } } },
  );
  if (!res.modifiedCount) throw AppError.conflict('This bill changed meanwhile. Reload and try again');
  await recordAudit({ actor, action: `RECCE_BILL_${stage}_APPROVE`, entity: 'RecceBill', entityId: b._id, project: String(b.project), reason: `${b.billNo} v${b.currentVersion} ₹${toRupees(b.amountPaise)} → ${next}` });
  const p = await Project.findById(b.project).select('code').lean();
  const role = next === 'HEAD' ? 'OPERATION_HEAD' : 'CMD';
  const to = (await User.find({ role, isActive: true, deletedAt: null }).select('_id').lean()).map((u) => String(u._id));
  void notify({
    recipients: to, kind: 'COST_APPROVAL', title: 'Recce bill to approve', body: `${b.billNo} (₹${toRupees(b.amountPaise)}) on ${p?.code ?? 'a project'} is waiting for your approval.`,
    project: p ? { _id: p._id, code: p.code } : undefined, path: next === 'HEAD' ? '/operation-head/recce-bills' : '/cmd/recce-bills', actorId: actor.id,
    dedupe: (r) => `recce-bill-${next}:${b._id}:${b.currentVersion}:${r}`,
  });
  return reviewOne(b._id);
}

/** CMD's approval = settle (the old Operations approval): the amount moves into the person's suspense. */
async function settleBill(actor: Actor, b: InstanceType<typeof RecceBill>, body: z.infer<typeof reviewBody>) {
  if (b.status === 'SETTLED' || b.status === 'SETTLING') throw AppError.conflict('This bill is already settled');
  if (b.status !== 'PENDING') throw AppError.conflict('Only a bill waiting for review can be approved');
  if (b.stage !== 'CMD') throw AppError.conflict('This bill is not waiting for CMD');
  if (b.currentVersion !== body.expectedVersion) throw AppError.conflict('The bill was changed after you opened it. Review the new version');
  b = await setAmount(actor, b, 'CMD', body.amount, body.reason);
  const lock = await RecceBill.updateOne({ _id: b._id, rev: b.rev, status: 'PENDING', stage: 'CMD', currentVersion: body.expectedVersion }, { $set: { status: 'SETTLING' }, $inc: { rev: 1 } });
  if (!lock.modifiedCount) throw AppError.conflict('This bill changed meanwhile. Reload and try again');
  const ref = `${b.billNo}-v${b.currentVersion}`;
  let parts: { suspense: Types.ObjectId; paise: number }[];
  // 2026-12-19: only the part inside the released cash is settled now; the rest is overflow (adjust from the pending release, or pay).
  let split = { within: b.amountPaise, adjust: 0, pay: 0 };
  try {
    split = splitOf(b.amountPaise, await stateOf(String(b.user), String(b.project)));
    parts = split.within > 0 ? await settleFromBill({ userId: String(b.user), projectId: String(b.project), paise: split.within, ref, actor }) : [];
  } catch (e) {
    await RecceBill.updateOne({ _id: b._id, status: 'SETTLING' }, { $set: { status: 'PENDING' }, $inc: { rev: 1 } });
    throw e;
  }
  const now = new Date();
  await RecceBill.updateOne(
    { _id: b._id, status: 'SETTLING' },
    {
      $set: {
        status: 'SETTLED', approvedBy: actor.id, approvedAt: now, approvedVersion: b.currentVersion, settledAt: now, settlementRef: ref, settlement: parts,
        ...(split.adjust ? { adjustPaise: split.adjust } : {}), ...(split.pay ? { payPaise: split.pay } : {}),
      },
      $inc: { rev: 1 },
      $push: { events: { at: now, by: actor.id, action: 'SETTLED', version: b.currentVersion, amountPaise: b.amountPaise } },
    },
  );
  const extra = [split.adjust ? `overflow ₹${toRupees(split.adjust)} from the pending release` : '', split.pay ? `overflow ₹${toRupees(split.pay)} above the allocation, to be released by Operations` : ''].filter(Boolean).join(', ');
  await recordAudit({ actor, action: 'RECCE_BILL_APPROVE', entity: 'RecceBill', entityId: b._id, project: String(b.project), reason: `${ref} ₹${toRupees(b.amountPaise)} settled${extra ? ` (${extra})` : ''}` });
  const p = await Project.findById(b.project).select('code').lean();
  void notify({
    recipients: [String(b.user)], kind: 'COST_APPROVAL', title: 'Bill approved',
    body: `${b.billNo} (₹${toRupees(b.amountPaise)}${b.claimedPaise != null && b.claimedPaise > b.amountPaise ? ` of the claimed ₹${toRupees(b.claimedPaise)}, ₹${toRupees(b.claimedPaise - b.amountPaise)} rejected` : ''}) was approved and settled${extra ? ` (${extra})` : ''}.`, project: p ? { _id: p._id, code: p.code } : undefined, actorId: actor.id,
    dedupe: (r) => `recce-bill-settled:${b._id}:${r}`,
  });
  return reviewOne(b._id);
}

/** Rejects the current version of ONE bill with a reason; the person sees the amount and the reason and may correct it. */
export async function rejectBill(actor: Actor, billId: string, body: z.infer<typeof rejectBody>) {
  const b = await reviewerBill(actor, billId);
  return refuseBill(actor, b, 'OPS', body);
}

async function refuseBill(actor: Actor, b: InstanceType<typeof RecceBill>, stage: BillStage, body: z.infer<typeof rejectBody>) {
  if (b.status !== 'PENDING') throw AppError.conflict(b.status === 'REJECTED' ? 'This bill is already rejected' : 'A settled bill cannot be rejected');
  if ((b.stage ?? 'OPS') !== stage) throw AppError.conflict('This bill is not waiting for you');
  if (b.currentVersion !== body.expectedVersion) throw AppError.conflict('The bill was changed after you opened it. Review the new version');
  await assertNotInExcessMail(b);
  const now = new Date();
  const res = await RecceBill.updateOne(
    { _id: b._id, rev: b.rev, status: 'PENDING', currentVersion: body.expectedVersion },
    {
      $set: { status: 'REJECTED', rejectedBy: actor.id, rejectedAt: now, rejectionReason: body.reason, rejectedVersion: b.currentVersion, rejectedStage: stage },
      $inc: { rev: 1 },
      $push: { events: { at: now, by: actor.id, action: 'REJECTED', version: b.currentVersion, amountPaise: b.amountPaise, reason: body.reason } },
    },
  );
  if (!res.modifiedCount) throw AppError.conflict('This bill changed meanwhile. Reload and try again');
  await recordAudit({ actor, action: 'RECCE_BILL_REJECT', entity: 'RecceBill', entityId: b._id, project: String(b.project), reason: `${b.billNo} v${b.currentVersion} (${stage}): ${body.reason}` });
  const p = await Project.findById(b.project).select('code').lean();
  void notify({
    recipients: [String(b.user)], kind: 'COST_APPROVAL', title: 'Bill rejected',
    body: `${b.billNo} (₹${toRupees(b.amountPaise)}) was rejected${stage === 'OPS' ? '' : stage === 'HEAD' ? ' by the Operation Head' : ' by CMD'}: ${body.reason}`, project: p ? { _id: p._id, code: p.code } : undefined, actorId: actor.id,
    dedupe: (r) => `recce-bill-rejected:${b._id}:${b.currentVersion}:${r}`,
  });
  return reviewOne(b._id);
}

async function reviewOne(id: Types.ObjectId) {
  const b = await RecceBill.findById(id).lean();
  return (await presentAll([b as never]))[0];
}

/* ------------------------------------------------------------------ Operation Head / CMD (2026-12-15) */

export const approverListQuery = z.object({
  stage: z.enum(['HEAD', 'CMD']),
  /** 2026-12-16: pending = waiting for this approver; approved = this approver approved; rejected = rejected by this approver (Head: also by CMD after the Head). */
  tab: z.enum(['pending', 'approved', 'rejected']).default('pending'),
  projectId: objectId.optional(),
  userId: objectId.optional(),
});
export const approverDecision = z.object({ expectedVersion: z.number().int().min(1), decision: z.enum(['APPROVE', 'REJECT']), reason: z.string().trim().max(500).optional(), amount: billAmount.optional() })
  .refine((v) => v.decision !== 'REJECT' || (v.reason?.length ?? 0) >= 5, { path: ['reason'], message: 'Enter the reason (at least 5 characters)' });
export const approverBulk = z.object({ items: z.array(z.object({ id: objectId, expectedVersion: z.number().int().min(1) })).min(1).max(200) });

function tabFilter(stage: 'HEAD' | 'CMD', tab: 'pending' | 'approved' | 'rejected'): Record<string, unknown> {
  if (tab === 'pending') return { status: 'PENDING', stage };
  if (tab === 'approved') return stage === 'HEAD'
    ? { $or: [{ status: 'PENDING', stage: 'CMD' }, { status: { $in: ['SETTLING', 'SETTLED'] }, headApprovedAt: { $ne: null } }] }
    : { status: { $in: ['SETTLING', 'SETTLED'] }, headApprovedAt: { $ne: null } };
  return { status: 'REJECTED', rejectedStage: stage === 'HEAD' ? { $in: ['HEAD', 'CMD'] } : 'CMD' };
}

export const approverCountsQuery = z.object({ stage: z.enum(['HEAD', 'CMD']), projectId: objectId.optional() });
/** Bills and amount per tab (one project when given). */
export async function approverCounts(q: z.infer<typeof approverCountsQuery>) {
  const one = async (tab: 'pending' | 'approved' | 'rejected') => {
    const r = await RecceBill.aggregate<{ n: number; paise: number }>([{ $match: { ...tabFilter(q.stage, tab), ...(q.projectId ? { project: new Types.ObjectId(q.projectId) } : {}) } }, { $group: { _id: null, n: { $sum: 1 }, paise: { $sum: '$amountPaise' } } }]);
    return { count: r[0]?.n ?? 0, amount: toRupees(r[0]?.paise ?? 0) };
  };
  const [pending, approved, rejected] = await Promise.all([one('pending'), one('approved'), one('rejected')]);
  return { pending, approved, rejected };
}

/** One project for the Head / CMD: its details and each in-house person's suspense (issued = released, settled, returned, outstanding). */
export async function approverProject(projectId: string) {
  const p = await Project.findById(projectId).select('code name client clientDetails').lean();
  if (!p) throw AppError.notFound('Project not found');
  const rows = await Suspense.find({ project: projectId, status: { $ne: 'CANCELLED' } }).select('user amountPaise issuedPaise settledPaise returnedPaise').lean();
  const by = new Map<string, { amount: number; issued: number; settled: number; returned: number }>();
  for (const r of rows) {
    const k = String(r.user);
    const x = by.get(k) ?? { amount: 0, issued: 0, settled: 0, returned: 0 };
    x.amount += r.amountPaise ?? 0; x.issued += r.issuedPaise ?? 0; x.settled += r.settledPaise ?? 0; x.returned += r.returnedPaise ?? 0;
    by.set(k, x);
  }
  const users = await User.find({ _id: { $in: [...by.keys()] } }).select('name employeeId').lean();
  const uname = new Map(users.map((u) => [String(u._id), u]));
  // 2026-12-19: overflow per person (waiting / adjusted from the pending release / paid).
  const money = new Map(await Promise.all([...by.keys()].map(async (id) => [id, await overflowMoney(projectId, id)] as const)));
  // 2026-12-21: CMD-approved overflow waiting for CMD's release, person by person.
  const payouts = await overflowPayouts(projectId);
  // 2026-12-21: the Operations page figures per person (submitted / approved / rejected bills, overflow amount), same functions.
  const allBills = await RecceBill.find({ project: projectId, user: { $in: [...by.keys()] } }).lean();
  const billsOf = (id: string) => allBills.filter((b) => String(b.user) === id);
  // 2026-12-25: latest bill submission (any version) and latest bill change (any event) of the person on this project.
  const latest = (ds: (Date | null | undefined)[]) => ds.reduce<Date | null>((m, d) => (d && (!m || new Date(d) > m) ? new Date(d) : m), null);
  const timesOf = (id: string) => {
    const bs = billsOf(id) as unknown as { submittedAt?: Date; versions?: { submittedAt?: Date }[]; events?: { at?: Date }[] }[];
    return {
      lastSubmittedAt: latest(bs.flatMap((b) => [b.submittedAt, ...(b.versions ?? []).map((v) => v.submittedAt)])),
      lastUpdatedAt: latest(bs.flatMap((b) => [...(b.events ?? []).map((e) => e.at), b.submittedAt])),
    };
  };
  const excess = new Map(await Promise.all([...by.keys()].map(async (id) => [id, (await projectMoney(projectId, id)).excess] as const)));
  const accounts = await overflowAccounts(projectId);
  return {
    payouts: payouts.map((r) => ({ ...r, name: uname.get(r.userId)?.name ?? null })),
    id: String(p._id), code: p.code, name: p.name, client: (await clientNameOf(p as never)) ?? null,
    people: [...by.entries()].map(([id, x]) => ({
      id, name: uname.get(id)?.name ?? null, employeeId: (uname.get(id) as { employeeId?: string } | undefined)?.employeeId ?? null,
      approved: toRupees(x.amount), issued: toRupees(x.issued), settled: toRupees(x.settled), returned: toRupees(x.returned), outstanding: toRupees(x.issued - x.settled - x.returned),
      pendingRelease: money.get(id)?.pendingRelease ?? 0, overflow: money.get(id)?.overflow ?? null,
      // 2026-12-24 (Stage E): CMD-approved petrol of the person: from the cash held / pending release, above the allocation, paid.
      petrol: money.get(id)?.petrol ?? null,
      summary: (({ submittedBillsCount, submittedBillsAmount, approved, rejected }) => ({ submittedBillsCount, submittedBillsAmount, approved, rejected }))(overview(billsOf(id) as never)),
      excessAmount: (excess.get(id) as { excessAmount?: number } | null | undefined)?.excessAmount ?? null,
      ...timesOf(id),
      overflowAccounts: accounts.get(id) ?? null,
    })),
  };
}

/** Every project's bills for the Head / CMD, with project, client and person names. */
export async function approverList(q: z.infer<typeof approverListQuery>) {
  const filter: Record<string, unknown> = { ...tabFilter(q.stage, q.tab), ...(q.projectId ? { project: q.projectId } : {}), ...(q.userId ? { user: q.userId } : {}) };
  const bills = await RecceBill.find(filter).sort({ submittedAt: -1, billNo: -1 }).limit(1000).lean();
  const projects = await Project.find({ _id: { $in: [...new Set(bills.map((b) => String(b.project)))] } }).select('code name client clientDetails').lean();
  const pInfo = new Map(await Promise.all(projects.map(async (p) => [String(p._id), { code: p.code, name: p.name, client: (await clientNameOf(p as never)) ?? null }] as const)));
  const list = await withOverflowAccounts(await presentAll(bills as never));
  return list.map((b) => ({ ...b, project: pInfo.get(b.projectId) ?? { code: null, name: null, client: null } }));
}

async function approverBill(billId: string) {
  const b = await RecceBill.findById(billId);
  if (!b) throw AppError.notFound('Bill not found');
  return b;
}

/** Head: OPS-approved bill -> CMD, or reject. CMD: approve = settle, or reject. */
export async function approverDecide(actor: Actor, stage: 'HEAD' | 'CMD', billId: string, body: z.infer<typeof approverDecision>) {
  const b = await approverBill(billId);
  if (body.decision === 'REJECT') return refuseBill(actor, b, stage, { expectedVersion: body.expectedVersion, reason: body.reason! });
  // 2026-12-24: amount = part approval (reason required when it changes).
  return stage === 'HEAD' ? passBill(actor, b, 'HEAD', body.expectedVersion, body.amount, body.reason) : settleBill(actor, b, { expectedVersion: body.expectedVersion, amount: body.amount, reason: body.reason });
}

export async function approverBulkApprove(actor: Actor, stage: 'HEAD' | 'CMD', body: z.infer<typeof approverBulk>) {
  let approved = 0;
  const skipped: { id: string; reason: string }[] = [];
  for (const it of body.items) {
    try {
      await approverDecide(actor, stage, it.id, { expectedVersion: it.expectedVersion, decision: 'APPROVE' });
      approved += 1;
    } catch (e) {
      skipped.push({ id: it.id, reason: e instanceof Error ? e.message : 'Could not approve' });
    }
  }
  return { approved, skipped };
}

export async function approverBillFile(billId: string, fileId: string) {
  const b = await approverBill(billId);
  return streamOf(b.toObject() as never, fileId);
}
