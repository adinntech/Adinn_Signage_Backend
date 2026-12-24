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
import { Site } from '../sites/site.model';
import { RecceSubmission } from '../recce-review/recceReview.model';
import { ShopRefusal } from '../shop-refusal/shopRefusal.model';
import { permissionsFor } from '../roles/roles';
import { billAmount, parseMeta } from '../recce-bills/recceBill.service';
import { projectMoney, returnAvailability, returnFromRequest, toPaise, toRupees } from '../suspense/suspense.service';
import { OPEN_RETURN_STATUSES, RecceReturn, type RecceReturnStatus } from './recceReturn.model';

export { parseMeta };

/* ------------------------------------------------------------------ input rules */

/** Same money rule as a bill: rupees, more than zero, at most 2 decimals, at most ₹10,00,000 per row. */
const returnAmount = billAmount;
const description = z.string().trim().max(1000, 'Description is too long').default('');
const rowKey = z.string().regex(/^[A-Za-z0-9_-]{1,40}$/, 'Invalid row key');
export const MAX_ROWS = 20;
export const MAX_FILES_PER_RETURN = 10;
export const MAX_VOICE_PER_RETURN = 3;

export const submitMeta = z.strictObject({
  idempotencyKey: z.string().trim().min(8).max(100),
  returns: z.array(z.strictObject({ key: rowKey, amount: returnAmount, description })).min(1, 'Add at least one return').max(MAX_ROWS, `At most ${MAX_ROWS} returns at a time`),
});
export const editMeta = z.strictObject({
  expectedVersion: z.number().int().min(1),
  amount: returnAmount,
  description,
  keepFiles: z.array(objectId).max(MAX_FILES_PER_RETURN).default([]),
  keepVoice: z.array(objectId).max(MAX_VOICE_PER_RETURN).default([]),
});
export const reviewBody = z.strictObject({ expectedVersion: z.number().int().min(1) });
export const rejectBody = z.strictObject({ expectedVersion: z.number().int().min(1), reason: z.string().trim().min(5, 'Enter the reason (at least 5 characters)').max(500) });
export const reviewListQuery = z.object({
  projectId: objectId,
  status: z.enum(['PENDING', 'REJECTED', 'POSTING', 'RETURNED']).optional(),
  userId: objectId.optional(),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

// Payment screenshots are pictures only (content is checked again by the file service); voice notes as for bills.
const PROOF_EXT = new Set(['.jpg', '.jpeg', '.png']);
const VOICE_EXT = new Set(['.m4a', '.aac', '.mp3', '.ogg', '.wav', '.webm']);

/* ------------------------------------------------------------------ helpers */

interface ReturnVersion { version: number; amountPaise: number; description?: string | null; files?: StoredFile[] | null; voice?: StoredFile[] | null; submittedAt: Date }
interface ReturnEvent { at: Date; by?: Types.ObjectId | null; action: string; version?: number | null; amountPaise?: number | null; reason?: string | null }
interface ReturnLean {
  _id: Types.ObjectId; returnNo: string; batchId: string; project: Types.ObjectId; user: Types.ObjectId; status: string; currentVersion: number; amountPaise: number;
  versions: ReturnVersion[]; events: ReturnEvent[]; submittedAt: Date; updatedAt?: Date;
  rejectedBy?: Types.ObjectId | null; rejectedAt?: Date | null; rejectionReason?: string | null; rejectedVersion?: number | null;
  approvedBy?: Types.ObjectId | null; approvedAt?: Date | null; approvedVersion?: number | null; returnedAt?: Date | null; settlementRef?: string | null;
}

async function projectInfo(projectId: string) {
  const p = await Project.findOne({ _id: projectId, deletedAt: null }).select('code name client clientDetails assignedTo').lean();
  if (!p) throw AppError.notFound('Project not found');
  return p;
}

/** Only an in-house recce login, and only a project it works on. A vendor (or any other) token is refused. */
async function assertInhouse(actor: Actor, projectId: string) {
  if (actor.role !== 'RECCE_EXECUTIVE') throw AppError.forbidden('Cash returns are only for in-house recce logins');
  await assertProjectAccess(actor, projectId);
}

/** Recce Operations / Coordinator (and Super Admin): only projects in their existing scope. */
async function assertReviewer(actor: Actor, projectId: string) {
  if (!['OPERATIONS', 'RECCE_COORDINATOR', 'SUPER_ADMIN'].includes(actor.role)) throw AppError.forbidden();
  await assertProjectAccess(actor, projectId);
}

/**
 * 2026-12-23: view only. Operations / Coordinator as above; the Operation Head and CMD (approver permissions, every project,
 * like their project tracking page) may read the returns and their photos but never approve or reject them.
 */
async function assertViewer(actor: Actor, projectId: string) {
  const have = (permissionsFor(actor.role as never) ?? []) as readonly string[];
  if (have.includes('inhouse:approve-head') || have.includes('inhouse:approve-cmd')) return;
  await assertReviewer(actor, projectId);
}

/**
 * 2026-12-23: a cash return is allowed only after the person's recce on the project is done: every in-house shop assigned
 * to them has a submitted recce (submitted, under review, approved or rejected) or an approved refusal; none is still not
 * started, in progress or in rework.
 */
const RECCE_DONE = ['SUBMITTED', 'UNDER_REVIEW', 'APPROVED', 'REJECTED'];
async function assertRecceDone(actor: Actor, projectId: string) {
  const sites = await Site.find({ project: projectId, assignedTo: actor.id, channel: 'IN_HOUSE', deletedAt: null }).select('_id').lean();
  if (!sites.length) return;
  const ids = sites.map((s) => s._id);
  const [subs, refused] = await Promise.all([
    RecceSubmission.find({ project: projectId, site: { $in: ids } }).select('site status').lean(),
    ShopRefusal.find({ site: { $in: ids }, active: true, status: 'APPROVED' }).select('site').lean(),
  ]);
  const done = new Set([
    ...subs.filter((s) => RECCE_DONE.includes(String(s.status))).map((s) => String(s.site)),
    ...refused.map((r) => String(r.site)),
  ]);
  const open = sites.filter((s) => !done.has(String(s._id))).length;
  if (open) {
    throw new AppError(409, 'RECCE_NOT_COMPLETED', `Finish the recce of all your shops first: ${open} of ${sites.length} shop(s) are not submitted yet`, { open, total: sites.length });
  }
}

const exceeds =(paise: number, available: number) =>
  new AppError(409, 'RETURN_EXCEEDS_AVAILABLE', `The return (₹${toRupees(paise)}) is more than the amount you can return on this project (₹${toRupees(available)})`, { available: toRupees(available), amount: toRupees(paise) });

async function storeRowFiles(actor: Actor, project: Awaited<ReturnType<typeof projectInfo>>, returnId: Types.ObjectId, files: UploadedFile[], voice: UploadedFile[]) {
  for (const f of files) if (!PROOF_EXT.has(path.extname(f.originalname).toLowerCase())) throw AppError.badRequest(`${f.originalname}: only JPG or PNG payment screenshots are accepted`);
  for (const f of voice) if (!VOICE_EXT.has(path.extname(f.originalname).toLowerCase())) throw AppError.badRequest(`${f.originalname}: this voice note format is not accepted`);
  const clientName = (await clientNameOf(project as never)) ?? 'Client';
  const stored: { files: StoredFile[]; voice: StoredFile[] } = { files: [], voice: [] };
  const owner = { entity: 'RecceReturn', id: returnId };
  try {
    for (const f of files) stored.files.push(await storeEmbeddedFile({ category: 'RECCE_RETURN_PROOF', clientName, folderKey: project.code, file: f, actor, owner } as never));
    for (const f of voice) stored.voice.push(await storeEmbeddedFile({ category: 'RECCE_RETURN_VOICE_NOTE', clientName, folderKey: project.code, file: f, actor, owner } as never));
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

/** Everything a client shows for one return. Files are opened through the return's own file route (never a storage URL). */
function present(r: ReturnLean, names: Map<string, { name: string; role: string }>) {
  const n = (id: unknown) => (id ? (names.get(String(id))?.name ?? null) : null);
  const cur = r.versions.find((v) => v.version === r.currentVersion) ?? r.versions[r.versions.length - 1]!;
  const lastEvent = r.events[r.events.length - 1];
  return {
    id: String(r._id),
    returnNo: r.returnNo,
    batchId: r.batchId,
    projectId: String(r.project),
    user: { id: String(r.user), name: n(r.user) },
    status: r.status as RecceReturnStatus,
    resubmitted: r.status === 'PENDING' && lastEvent?.action === 'RESUBMITTED',
    currentVersion: r.currentVersion,
    amount: toRupees(r.amountPaise),
    description: cur.description ?? '',
    files: (cur.files ?? []).map(fileView),
    voice: (cur.voice ?? []).map(fileView),
    submittedAt: r.submittedAt,
    lastSubmittedAt: cur.submittedAt,
    updatedAt: r.updatedAt,
    editable: r.status === 'PENDING' || r.status === 'REJECTED',
    rejection: r.rejectedAt ? { by: n(r.rejectedBy), at: r.rejectedAt, reason: r.rejectionReason ?? '', version: r.rejectedVersion ?? null } : null,
    approval: r.approvedAt ? { by: n(r.approvedBy), at: r.approvedAt, version: r.approvedVersion ?? null } : null,
    returnedAt: r.returnedAt ?? null,
    settlementRef: r.settlementRef ?? null,
    versions: r.versions.map((v) => ({ version: v.version, amount: toRupees(v.amountPaise), description: v.description ?? '', files: (v.files ?? []).map(fileView), voice: (v.voice ?? []).map(fileView), submittedAt: v.submittedAt })),
    events: r.events.map((e) => ({ at: e.at, action: e.action, version: e.version ?? null, amount: e.amountPaise != null ? toRupees(e.amountPaise) : null, reason: e.reason ?? null, by: n(e.by) })),
  };
}

async function presentAll(list: ReturnLean[]) {
  const names = await namesOf(list.flatMap((r) => [r.user, r.rejectedBy, r.approvedBy, ...r.events.map((e) => e.by)]));
  return list.map((r) => present(r, names));
}

/** Counts and amounts per status (current version of each request, each request once). */
function overview(list: ReturnLean[]) {
  const by = (s: RecceReturnStatus[]) => list.filter((r) => s.includes(r.status as RecceReturnStatus));
  const sum = (l: ReturnLean[]) => toRupees(l.reduce((n, r) => n + r.amountPaise, 0));
  const open = by(OPEN_RETURN_STATUSES);
  const approved = by(['RETURNED']);
  const rejected = by(['REJECTED']);
  return {
    total: { count: list.length, amount: sum(list) },
    pending: { count: open.length, amount: sum(open) },
    returned: { count: approved.length, amount: sum(approved) },
    rejected: { count: rejected.length, amount: sum(rejected) },
    pendingReturnAmount: sum(open), pendingReturnCount: open.length,
    rejectedReturnAmount: sum(rejected), rejectedReturnCount: rejected.length,
    approvedReturnCount: approved.length,
  };
}

const opsOf = (p: { assignedTo?: unknown }) => (p.assignedTo ? [String(p.assignedTo)] : []);
const availabilityView = (a: Awaited<ReturnType<typeof returnAvailability>>) => ({
  outstanding: toRupees(a.outstanding), pendingBills: toRupees(a.openBills), pendingReturns: toRupees(a.openReturns), available: toRupees(a.available),
});

/* ------------------------------------------------------------------ in-house person (mobile) */

/**
 * Submits one or more returns at once (rows of the Submit Return screen). Each row becomes its own request, sharing one batch id.
 * The total must fit the available amount (outstanding - open returns - open bills). A retry with the same key returns the first result.
 */
export async function submitReturns(actor: Actor, projectId: string, meta: z.infer<typeof submitMeta>, uploads: (UploadedFile & { fieldname: string })[]) {
  await assertInhouse(actor, projectId);
  await assertNotCancelled(projectId);
  const already = await RecceReturn.find({ user: actor.id, submissionKey: meta.idempotencyKey }).sort({ returnNo: 1 }).lean();
  if (already.length) {
    if (already.some((r) => String(r.project) !== projectId)) throw AppError.conflict('This idempotency key was used for another project');
    return { batchId: already[0]!.batchId, returns: await presentAll(already as never) };
  }
  await assertRecceDone(actor, projectId);
  const keys = meta.returns.map((r) => r.key);
  if (new Set(keys).size !== keys.length) throw AppError.badRequest('Two returns have the same row key');
  const known = new Set(keys.flatMap((k) => [`file_${k}`, `voice_${k}`]));
  const stray = uploads.find((u) => !known.has(u.fieldname));
  if (stray) throw AppError.badRequest(`Unexpected file field ${stray.fieldname}`);
  for (const r of meta.returns) {
    const files = uploads.filter((u) => u.fieldname === `file_${r.key}`);
    const voice = uploads.filter((u) => u.fieldname === `voice_${r.key}`);
    if (!files.length) throw new AppError(422, 'VALIDATION_ERROR', 'Every return needs at least one payment screenshot', [{ path: `returns.${r.key}.files`, message: 'Attach the payment screenshot' }]);
    if (files.length > MAX_FILES_PER_RETURN) throw AppError.badRequest(`At most ${MAX_FILES_PER_RETURN} screenshots per return`);
    if (voice.length > MAX_VOICE_PER_RETURN) throw AppError.badRequest(`At most ${MAX_VOICE_PER_RETURN} voice notes per return`);
  }
  const total = meta.returns.reduce((n, r) => n + toPaise(r.amount), 0);
  const avail = await returnAvailability(actor.id, projectId);
  if (total > avail.available) throw exceeds(total, avail.available);
  const project = await projectInfo(projectId);
  const batchId = randomUUID();
  const now = new Date();
  const stored: StoredFile[] = [];
  const docs: Record<string, unknown>[] = [];
  try {
    for (const r of meta.returns) {
      const _id = new Types.ObjectId();
      const files = await storeRowFiles(actor, project, _id, uploads.filter((u) => u.fieldname === `file_${r.key}`), uploads.filter((u) => u.fieldname === `voice_${r.key}`));
      stored.push(...files.files, ...files.voice);
      const paise = toPaise(r.amount);
      docs.push({
        _id, returnNo: `RR-${String(await nextSeq('recceReturn')).padStart(6, '0')}`, batchId, project: projectId, user: actor.id, status: 'PENDING',
        currentVersion: 1, amountPaise: paise, submittedAt: now, submissionKey: meta.idempotencyKey, rowKey: r.key,
        versions: [{ version: 1, amountPaise: paise, description: r.description, files: files.files, voice: files.voice, submittedAt: now, submittedBy: actor.id }],
        events: [{ at: now, by: actor.id, action: 'SUBMITTED', version: 1, amountPaise: paise }],
      });
    }
    await RecceReturn.insertMany(docs, { ordered: true });
  } catch (e) {
    await discardStoredFiles(stored);
    if ((e as { code?: number }).code === 11000) {
      await RecceReturn.deleteMany({ _id: { $in: docs.map((d) => d._id) }, submissionKey: meta.idempotencyKey, user: actor.id, batchId });
      const won = await RecceReturn.find({ user: actor.id, submissionKey: meta.idempotencyKey }).sort({ returnNo: 1 }).lean();
      if (won.length) return { batchId: won[0]!.batchId, returns: await presentAll(won as never) };
    }
    throw e;
  }
  await recordAudit({ actor, action: 'RECCE_RETURN_SUBMIT', entity: 'RecceReturn', entityId: docs[0]!._id as Types.ObjectId, project: projectId, reason: `${docs.length} return(s), ₹${toRupees(total)}` });
  const client = { name: await clientNameOf(project as never) };
  void notify({
    recipients: opsOf(project), kind: 'COST_APPROVAL', title: 'Cash return submitted',
    body: `${docs.length} cash return(s) for ₹${toRupees(total)} are waiting for review on ${project.code}.`,
    project: { _id: project._id, code: project.code, clientName: client.name ?? undefined }, path: `/recce-tracking?project=${projectId}&tab=returns`, actorId: actor.id,
    dedupe: (r) => `recce-return-submit:${batchId}:${r}`,
  });
  const out = await RecceReturn.find({ batchId }).sort({ returnNo: 1 }).lean();
  return { batchId, returns: await presentAll(out as never) };
}

/** The person's own returns of one project, newest first, with the summary and what can still be returned. */
export async function myReturns(actor: Actor, projectId: string) {
  await assertInhouse(actor, projectId);
  const list = await RecceReturn.find({ project: projectId, user: actor.id }).sort({ submittedAt: -1, returnNo: -1 }).lean();
  return { projectId, summary: overview(list as never), availability: availabilityView(await returnAvailability(actor.id, projectId)), returns: await presentAll(list as never) };
}

async function myReturn(actor: Actor, projectId: string, returnId: string) {
  await assertInhouse(actor, projectId);
  const r = await RecceReturn.findOne({ _id: returnId, project: projectId, user: actor.id });
  if (!r) throw AppError.notFound('Return not found');
  return r;
}

export async function myReturnDetail(actor: Actor, projectId: string, returnId: string) {
  const r = await myReturn(actor, projectId, returnId);
  return (await presentAll([r.toObject() as never]))[0];
}

/** Edit of a PENDING return, or correction of a REJECTED one (= resubmit). Appends a new immutable version. A posted return never changes. */
export async function editReturn(actor: Actor, projectId: string, returnId: string, meta: z.infer<typeof editMeta>, uploads: (UploadedFile & { fieldname: string })[]) {
  const r = await myReturn(actor, projectId, returnId);
  await assertNotCancelled(projectId);
  if (r.status !== 'PENDING' && r.status !== 'REJECTED') throw AppError.conflict('An approved return cannot be changed');
  if (r.currentVersion !== meta.expectedVersion) throw AppError.conflict('This return changed meanwhile. Reload and try again');
  const stray = uploads.find((u) => u.fieldname !== 'file' && u.fieldname !== 'voice');
  if (stray) throw AppError.badRequest(`Unexpected file field ${stray.fieldname}`);
  const cur = r.versions.find((v) => v.version === r.currentVersion)!;
  const keepFiles = (cur.files ?? []).filter((f) => meta.keepFiles.includes(String(f.fileId)));
  const keepVoice = (cur.voice ?? []).filter((f) => meta.keepVoice.includes(String(f.fileId)));
  if (keepFiles.length !== meta.keepFiles.length || keepVoice.length !== meta.keepVoice.length) throw AppError.badRequest('A kept file is not part of this return');
  const newFiles = uploads.filter((u) => u.fieldname === 'file');
  const newVoice = uploads.filter((u) => u.fieldname === 'voice');
  if (keepFiles.length + newFiles.length === 0) throw new AppError(422, 'VALIDATION_ERROR', 'Every return needs at least one payment screenshot', [{ path: 'files', message: 'Attach the payment screenshot' }]);
  if (keepFiles.length + newFiles.length > MAX_FILES_PER_RETURN) throw AppError.badRequest(`At most ${MAX_FILES_PER_RETURN} screenshots per return`);
  if (keepVoice.length + newVoice.length > MAX_VOICE_PER_RETURN) throw AppError.badRequest(`At most ${MAX_VOICE_PER_RETURN} voice notes per return`);
  const paise = toPaise(meta.amount);
  const avail = await returnAvailability(actor.id, projectId, String(r._id));
  if (paise > avail.available) throw exceeds(paise, avail.available);
  const project = await projectInfo(projectId);
  const stored = await storeRowFiles(actor, project, r._id, newFiles, newVoice);
  const now = new Date();
  const version = r.currentVersion + 1;
  const action = r.status === 'REJECTED' ? 'RESUBMITTED' : 'EDITED';
  const res = await RecceReturn.updateOne(
    { _id: r._id, rev: r.rev, currentVersion: r.currentVersion, status: { $in: ['PENDING', 'REJECTED'] } },
    {
      $set: { status: 'PENDING', currentVersion: version, amountPaise: paise },
      $unset: { rejectedBy: 1, rejectedAt: 1, rejectionReason: 1, rejectedVersion: 1 },
      $inc: { rev: 1 },
      $push: {
        versions: { version, amountPaise: paise, description: meta.description, files: [...keepFiles, ...stored.files], voice: [...keepVoice, ...stored.voice], submittedAt: now, submittedBy: actor.id },
        events: { at: now, by: actor.id, action, version, amountPaise: paise },
      },
    },
  );
  if (!res.modifiedCount) {
    await discardStoredFiles([...stored.files, ...stored.voice]);
    throw AppError.conflict('This return changed meanwhile. Reload and try again');
  }
  await recordAudit({ actor, action: `RECCE_RETURN_${action}`, entity: 'RecceReturn', entityId: r._id, project: projectId, reason: `${r.returnNo} v${version} ₹${meta.amount}` });
  void notify({
    recipients: opsOf(project), kind: 'COST_APPROVAL', title: action === 'RESUBMITTED' ? 'Cash return resubmitted' : 'Cash return edited',
    body: `${r.returnNo} (₹${meta.amount}) is waiting for review on ${project.code}.`,
    project: { _id: project._id, code: project.code }, path: `/recce-tracking?project=${projectId}&tab=returns`, actorId: actor.id, dedupe: (x) => `recce-return-${action.toLowerCase()}:${r._id}:${version}:${x}`,
  });
  return myReturnDetail(actor, projectId, returnId);
}

/* ------------------------------------------------------------------ files (owner or reviewer) */

async function streamOf(r: ReturnLean, fileId: string) {
  const f = r.versions.flatMap((v) => [...(v.files ?? []), ...(v.voice ?? [])]).find((x) => String(x.fileId) === fileId);
  if (!f?.key || !f.storage) throw AppError.notFound('File not found');
  return { stream: await getStorageFor(f.storage as StorageType).stream(f.key), mimeType: f.mimeType ?? 'application/octet-stream', size: f.size ?? undefined, name: f.name ?? 'file' };
}

export async function myReturnFile(actor: Actor, projectId: string, returnId: string, fileId: string) {
  const r = await myReturn(actor, projectId, returnId);
  return streamOf(r.toObject() as never, fileId);
}

/* ------------------------------------------------------------------ Recce Operations (web /recce-tracking) */

export async function reviewList(actor: Actor, q: z.infer<typeof reviewListQuery>) {
  await assertViewer(actor, q.projectId);
  const filter: Record<string, unknown> = { project: q.projectId };
  if (q.userId) filter.user = q.userId;
  if (q.from || q.to) {
    const range: Record<string, Date> = {};
    if (q.from) range.$gte = new Date(`${q.from}T00:00:00+05:30`);
    if (q.to) range.$lte = new Date(`${q.to}T23:59:59.999+05:30`);
    filter.submittedAt = range;
  }
  const all = await RecceReturn.find(filter).sort({ submittedAt: -1, returnNo: -1 }).lean();
  const shown = q.status ? all.filter((r) => r.status === q.status) : all;
  const userIds = [...new Set(all.map((r) => String(r.user)))];
  const people = await namesOf(userIds.map((id) => new Types.ObjectId(id)));
  // Each person's own ledger position on this project (read from the suspense, never recalculated by the web).
  const balances = new Map(await Promise.all(userIds.map(async (u) => [u, await returnAvailability(u, q.projectId)] as const)));
  const rows = await presentAll(shown as never);
  return {
    projectId: q.projectId,
    summary: overview(all as never),
    suspense: await projectMoney(q.projectId, q.userId),
    people: [...people.entries()].map(([id, p]) => ({ id, name: p.name })),
    returns: rows.map((r) => {
      const b = balances.get(r.user.id);
      if (!b) return { ...r, balance: null };
      const amountPaise = toPaise(r.amount);
      const open = (OPEN_RETURN_STATUSES as string[]).includes(r.status);
      // What this request may still use: its own amount is not counted against itself.
      const available = Math.max(0, b.outstanding - b.openBills - (b.openPetrol ?? 0) - (b.openReturns - (open ? amountPaise : 0)));
      return {
        ...r,
        balance: {
          outstanding: toRupees(b.outstanding),
          outstandingAfter: r.status === 'PENDING' ? toRupees(Math.max(0, b.outstanding - amountPaise)) : null,
          available: toRupees(available),
          fits: r.status === 'PENDING' ? amountPaise <= available : null,
        },
      };
    }),
  };
}

async function reviewerReturn(actor: Actor, returnId: string, viewOnly = false) {
  const r = await RecceReturn.findById(returnId);
  if (!r) throw AppError.notFound('Return not found');
  await (viewOnly ? assertViewer : assertReviewer)(actor, String(r.project));
  return r;
}

export async function reviewReturnFile(actor: Actor, returnId: string, fileId: string) {
  const r = await reviewerReturn(actor, returnId, true);
  return streamOf(r.toObject() as never, fileId);
}

/**
 * Approve = post (decision of 2026-12-08): the current version's amount moves into `returned` of the person's suspense for this
 * project (oldest issued allocation first) and outstanding drops by the same amount; issued and settled never change.
 * The available amount is checked again here (409 RETURN_EXCEEDS_AVAILABLE; the request then stays pending).
 */
export async function approveReturn(actor: Actor, returnId: string, body: z.infer<typeof reviewBody>) {
  const r = await reviewerReturn(actor, returnId);
  if (r.status === 'RETURNED' || r.status === 'POSTING') throw AppError.conflict('This return is already approved');
  if (r.status !== 'PENDING') throw AppError.conflict('Only a return waiting for review can be approved');
  if (r.currentVersion !== body.expectedVersion) throw AppError.conflict('The return was changed after you opened it. Review the new version');
  const lock = await RecceReturn.updateOne({ _id: r._id, rev: r.rev, status: 'PENDING', currentVersion: body.expectedVersion }, { $set: { status: 'POSTING' }, $inc: { rev: 1 } });
  if (!lock.modifiedCount) throw AppError.conflict('This return changed meanwhile. Reload and try again');
  const ref = `${r.returnNo}-v${r.currentVersion}`;
  let parts: { suspense: Types.ObjectId; paise: number }[];
  try {
    const avail = await returnAvailability(String(r.user), String(r.project), String(r._id));
    if (r.amountPaise > avail.available) throw exceeds(r.amountPaise, avail.available);
    parts = await returnFromRequest({ userId: String(r.user), projectId: String(r.project), paise: r.amountPaise, ref, actor });
  } catch (e) {
    await RecceReturn.updateOne({ _id: r._id, status: 'POSTING' }, { $set: { status: 'PENDING' }, $inc: { rev: 1 } });
    throw e;
  }
  const now = new Date();
  await RecceReturn.updateOne(
    { _id: r._id, status: 'POSTING' },
    {
      $set: { status: 'RETURNED', approvedBy: actor.id, approvedAt: now, approvedVersion: r.currentVersion, returnedAt: now, settlementRef: ref, settlement: parts },
      $inc: { rev: 1 },
      $push: { events: { at: now, by: actor.id, action: 'RETURNED', version: r.currentVersion, amountPaise: r.amountPaise } },
    },
  );
  await recordAudit({ actor, action: 'RECCE_RETURN_APPROVE', entity: 'RecceReturn', entityId: r._id, project: String(r.project), reason: `${ref} ₹${toRupees(r.amountPaise)} returned` });
  const p = await Project.findById(r.project).select('code').lean();
  void notify({
    recipients: [String(r.user)], kind: 'COST_APPROVAL', title: 'Cash return approved',
    body: `${r.returnNo} (₹${toRupees(r.amountPaise)}) was approved and posted to your suspense.`, project: p ? { _id: p._id, code: p.code } : undefined, actorId: actor.id,
    dedupe: (x) => `recce-return-approved:${r._id}:${x}`,
  });
  return reviewOne(r._id);
}

/** Rejects the current version of ONE return with a reason; balances stay unchanged. */
export async function rejectReturn(actor: Actor, returnId: string, body: z.infer<typeof rejectBody>) {
  const r = await reviewerReturn(actor, returnId);
  if (r.status !== 'PENDING') throw AppError.conflict(r.status === 'REJECTED' ? 'This return is already rejected' : 'An approved return cannot be rejected');
  if (r.currentVersion !== body.expectedVersion) throw AppError.conflict('The return was changed after you opened it. Review the new version');
  const now = new Date();
  const res = await RecceReturn.updateOne(
    { _id: r._id, rev: r.rev, status: 'PENDING', currentVersion: body.expectedVersion },
    {
      $set: { status: 'REJECTED', rejectedBy: actor.id, rejectedAt: now, rejectionReason: body.reason, rejectedVersion: r.currentVersion },
      $inc: { rev: 1 },
      $push: { events: { at: now, by: actor.id, action: 'REJECTED', version: r.currentVersion, amountPaise: r.amountPaise, reason: body.reason } },
    },
  );
  if (!res.modifiedCount) throw AppError.conflict('This return changed meanwhile. Reload and try again');
  await recordAudit({ actor, action: 'RECCE_RETURN_REJECT', entity: 'RecceReturn', entityId: r._id, project: String(r.project), reason: `${r.returnNo} v${r.currentVersion}: ${body.reason}` });
  const p = await Project.findById(r.project).select('code').lean();
  void notify({
    recipients: [String(r.user)], kind: 'COST_APPROVAL', title: 'Cash return rejected',
    body: `${r.returnNo} (₹${toRupees(r.amountPaise)}) was rejected: ${body.reason}`, project: p ? { _id: p._id, code: p.code } : undefined, actorId: actor.id,
    dedupe: (x) => `recce-return-rejected:${r._id}:${r.currentVersion}:${x}`,
  });
  return reviewOne(r._id);
}

async function reviewOne(id: Types.ObjectId) {
  const r = await RecceReturn.findById(id).lean();
  return (await presentAll([r as never]))[0];
}
