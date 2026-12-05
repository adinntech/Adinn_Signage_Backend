import { Types } from 'mongoose';
import { z } from 'zod';
import { AppError } from '../../common/errors';
import { assertProjectAccess } from '../../common/project-access';
import { objectId, type Actor } from '../../common/query';
import { recordAudit } from '../audit/audit.service';
import { Project } from '../projects/project.model';
import { User } from '../users/user.model';
import { Suspense, SuspenseBalance } from './suspense.model';

/* ---------- money: integer paise inside, rupees (2 decimals max) outside ---------- */
export const toPaise = (rupees: number) => Math.round(rupees * 100);
export const toRupees = (paise: number) => paise / 100;
const rupees = z
  .number({ error: 'Enter an amount' })
  .finite()
  .min(0, 'Amount cannot be negative')
  .max(10_000_000, 'Amount is too large')
  .refine((v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6, 'Use at most 2 decimal places');

/** Optional part of the assign-logins payload. Only valid for an IN_HOUSE area (checked in `prepareAllocation`). */
export const suspenseInput = z.object({
  legKey: z.string().trim().min(1).max(80),
  amount: rupees,
  acknowledgedOutstanding: z.boolean().optional(),
  expectedBalanceRevision: z.number().int().min(0).optional(),
  remarks: z.string().trim().max(500).optional(),
});
export type SuspenseInput = z.infer<typeof suspenseInput>;
export const idempotencyKey = z.string().trim().min(8).max(100);
export const assigneeParam = z.object({ assigneeId: objectId });
export const idParam = z.object({ id: objectId });
export const settleBody = z.object({ verifiedExpense: rupees.default(0), returned: rupees.default(0) }).refine((v) => v.verifiedExpense + v.returned > 0, { message: 'Enter the verified expense or the returned cash' });

type Row = { _id: Types.ObjectId; project: Types.ObjectId; amountPaise: number; issuedPaise: number; settledPaise: number; returnedPaise: number; status: string; shopCount: number; estimatedPaise: number; allocatedAt: Date; issuedAt?: Date | null; legName?: string | null };
const outstandingOf = (r: Pick<Row, 'status' | 'issuedPaise' | 'settledPaise' | 'returnedPaise'>) => (r.status === 'ISSUED' ? Math.max(0, r.issuedPaise - r.settledPaise - r.returnedPaise) : 0);
const pendingOf = (r: Pick<Row, 'status' | 'amountPaise'>) => (r.status === 'PENDING_ISSUE' ? r.amountPaise : 0);

const view = (r: Row) => ({
  id: String(r._id), legName: r.legName ?? null, shops: r.shopCount, status: r.status,
  estimated: toRupees(r.estimatedPaise), allocated: toRupees(r.amountPaise), issued: toRupees(r.issuedPaise),
  settled: toRupees(r.settledPaise), returned: toRupees(r.returnedPaise), outstanding: toRupees(outstandingOf(r)),
  pendingIssue: toRupees(pendingOf(r)), allocatedAt: r.allocatedAt, issuedAt: r.issuedAt ?? null,
});

export async function balanceRevision(userId: string): Promise<number> {
  const b = await SuspenseBalance.findOneAndUpdate({ user: userId }, { $setOnInsert: { revision: 0 } }, { upsert: true, new: true }).lean();
  return b!.revision;
}

/** One person's suspense: totals, and project-wise (open allocations only; a closed one carries no money). */
export async function summaryFor(userId: string) {
  const [rows, revision] = await Promise.all([
    Suspense.find({ user: userId, status: { $in: ['PENDING_ISSUE', 'ISSUED'] } }).sort({ allocatedAt: -1, _id: -1 }).lean() as unknown as Promise<Row[]>,
    balanceRevision(userId),
  ]);
  const projects = await Project.find({ _id: { $in: [...new Set(rows.map((r) => String(r.project)))] } }).select('name code').lean();
  const info = new Map(projects.map((p) => [String(p._id), p]));
  const byProject = new Map<string, { projectId: string; code: string | null; name: string | null; shops: number; issued: number; outstanding: number; pendingIssue: number; allocations: ReturnType<typeof view>[] }>();
  for (const r of rows) {
    const k = String(r.project);
    const p = info.get(k);
    const e = byProject.get(k) ?? { projectId: k, code: p?.code ?? null, name: p?.name ?? null, shops: 0, issued: 0, outstanding: 0, pendingIssue: 0, allocations: [] };
    e.shops += r.shopCount;
    e.issued += toRupees(r.issuedPaise);
    e.outstanding += toRupees(outstandingOf(r));
    e.pendingIssue += toRupees(pendingOf(r));
    e.allocations.push(view(r));
    byProject.set(k, e);
  }
  const projectsOut = [...byProject.values()];
  const outstanding = rows.reduce((n, r) => n + outstandingOf(r), 0);
  const pending = rows.reduce((n, r) => n + pendingOf(r), 0);
  return {
    outstanding: toRupees(outstanding), pendingIssue: toRupees(pending), projectCount: projectsOut.length,
    shopCount: projectsOut.reduce((n, p) => n + p.shops, 0), balanceRevision: revision, projects: projectsOut,
    _paise: { outstanding, pending },
  };
}
const publicSummary = ({ _paise, ...rest }: Awaited<ReturnType<typeof summaryFor>>) => rest;

async function requireInhouse(userId: string) {
  const u = await User.findOne({ _id: userId, isActive: true, deletedAt: null }).select('name role employeeId').lean();
  if (!u) throw AppError.notFound('Recce person not found');
  if (u.role !== 'RECCE_EXECUTIVE') throw AppError.badRequest('Suspense is only for in-house recce persons');
  return u;
}

/** Operations view while picking a person. */
export async function summaryForAssignee(assigneeId: string) {
  const u = await requireInhouse(assigneeId);
  return { assignee: { id: assigneeId, name: u.name, employeeId: u.employeeId ?? null }, ...publicSummary(await summaryFor(assigneeId)) };
}

/** The signed-in in-house person's own suspense. The id always comes from the token, never from the request. */
export async function mySummary(actor: Actor) {
  if (actor.role !== 'RECCE_EXECUTIVE') throw AppError.forbidden('Suspense is only for in-house recce logins');
  return publicSummary(await summaryFor(actor.id));
}
export async function myProject(actor: Actor, projectId: string) {
  if (actor.role !== 'RECCE_EXECUTIVE') throw AppError.forbidden('Suspense is only for in-house recce logins');
  const rows = (await Suspense.find({ user: actor.id, project: projectId }).sort({ allocatedAt: -1, _id: -1 }).lean()) as unknown as Row[];
  const open = rows.filter((r) => r.status !== 'CANCELLED');
  const sum = (f: (r: Row) => number) => toRupees(open.reduce((n, r) => n + f(r), 0));
  return {
    projectId, shops: open.reduce((n, r) => n + r.shopCount, 0), estimated: sum((r) => r.estimatedPaise), allocated: sum((r) => r.amountPaise),
    issued: sum((r) => r.issuedPaise), settled: sum((r) => r.settledPaise), returned: sum((r) => r.returnedPaise), outstanding: sum(outstandingOf), pendingIssue: sum(pendingOf),
    allocations: rows.map(view),
  };
}

export interface AllocationCheck { existing: InstanceType<typeof Suspense> | null; revision: number }

/**
 * Checks everything BEFORE shops are touched. Nothing is written here (opening the modal or choosing a person never makes a record).
 * Throws 409 when the person already has open suspense and the warning was not acknowledged, or the balance changed since it was shown.
 */
export async function prepareAllocation(i: { projectId: string; userId: string; legChannel: string | null | undefined; legKey: string; input: SuspenseInput; key: string | undefined }): Promise<AllocationCheck> {
  if (i.input.legKey !== i.legKey) throw AppError.badRequest('Suspense must name the area it is for');
  if (i.legChannel !== 'IN_HOUSE') throw new AppError(422, 'VALIDATION_ERROR', 'Suspense can only be given to an in-house area', [{ path: 'suspense', message: 'Not an in-house area' }]);
  await requireInhouse(i.userId);
  if (i.key) {
    const dup = await Suspense.findOne({ idempotencyKey: i.key });
    if (dup) {
      if (String(dup.user) !== i.userId || String(dup.project) !== i.projectId) throw AppError.conflict('This idempotency key was used for another allocation');
      return { existing: dup, revision: await balanceRevision(i.userId) };
    }
  }
  const sum = await summaryFor(i.userId);
  const open = sum._paise.outstanding + sum._paise.pending;
  if (open > 0) {
    if (!i.input.acknowledgedOutstanding) throw new AppError(409, 'SUSPENSE_ACK_REQUIRED', 'This person already has suspense. Review it and acknowledge before allocating.', { existing: publicSummary(sum) });
    if (i.input.expectedBalanceRevision !== sum.balanceRevision) throw new AppError(409, 'STALE_BALANCE', 'The suspense balance changed after you opened this. Review it again.', { existing: publicSummary(sum) });
  } else if (i.input.expectedBalanceRevision !== undefined && i.input.expectedBalanceRevision !== sum.balanceRevision) {
    throw new AppError(409, 'STALE_BALANCE', 'The suspense balance changed after you opened this. Review it again.', { existing: publicSummary(sum) });
  }
  return { existing: null, revision: sum.balanceRevision };
}

/** Writes the record. The revision is moved with compare-and-set, so two requests that saw the same balance cannot both pass. */
export async function createAllocation(i: { projectId: string; userId: string; legKey: string; legName: string; shops: number; estimatedRupees: number; input: SuspenseInput; key: string | undefined; check: AllocationCheck; actor: Actor }) {
  if (i.check.existing) return i.check.existing;
  const bumped = await SuspenseBalance.findOneAndUpdate({ user: i.userId, revision: i.check.revision }, { $inc: { revision: 1 } });
  if (!bumped) throw new AppError(409, 'STALE_BALANCE', 'The suspense balance changed while allocating. Review it again.', { existing: publicSummary(await summaryFor(i.userId)) });
  try {
    const doc = await Suspense.create({
      project: i.projectId, user: i.userId, legKey: i.legKey, legName: i.legName, shopCount: i.shops, estimatedPaise: toPaise(i.estimatedRupees),
      amountPaise: toPaise(i.input.amount), remarks: i.input.remarks, allocatedBy: i.actor.id, idempotencyKey: i.key,
      ackOutstandingPaise: i.input.acknowledgedOutstanding ? 1 : 0, ackBalanceRevision: i.input.expectedBalanceRevision,
      history: [{ by: i.actor.id, action: 'ALLOCATED', note: i.input.remarks }],
    });
    await recordAudit({ actor: i.actor, action: 'SUSPENSE_ALLOCATE', entity: 'Suspense', entityId: doc._id, project: i.projectId, reason: `₹${i.input.amount} for ${i.legName}` });
    return doc;
  } catch (e) {
    // A duplicate key means the same request raced itself: return the record that won.
    if (i.key && (e as { code?: number }).code === 11000) { const won = await Suspense.findOne({ idempotencyKey: i.key }); if (won) return won; }
    throw e;
  }
}

/** Compensation when the shop assignment fails after the record was written: no orphan suspense. */
export const discardAllocation = (id: unknown) => Suspense.deleteOne({ _id: id, status: 'PENDING_ISSUE' });

async function loadFor(id: string) {
  const doc = await Suspense.findById(id);
  if (!doc) throw AppError.notFound('Suspense record not found');
  return doc;
}
const touch = (userId: Types.ObjectId) => SuspenseBalance.updateOne({ user: userId },{ $inc: { revision: 1 } }, { upsert: true });

/** Finance confirms the cash was handed over. From here it counts as outstanding. */
export async function issue(id: string, actor: Actor) {
  const doc = await loadFor(id);
  const r = await Suspense.updateOne({ _id: id, status: 'PENDING_ISSUE' }, { $set: { status: 'ISSUED', issuedPaise: doc.amountPaise, issuedBy: actor.id, issuedAt: new Date() }, $push: { history: { by: actor.id, action: 'ISSUED' } } });
  if (!r.modifiedCount) throw AppError.conflict('Only a pending suspense can be issued');
  await touch(doc.user);
  await recordAudit({ actor, action: 'SUSPENSE_ISSUE', entity: 'Suspense', entityId: doc._id, project: String(doc.project), reason: `₹${toRupees(doc.amountPaise)} issued` });
  return view((await Suspense.findById(id).lean()) as unknown as Row);
}

/** Verified expense and cash returned reduce the outstanding. Completed recce never settles by itself. */
export async function settle(id: string, body: z.infer<typeof settleBody>, actor: Actor) {
  const doc = await loadFor(id);
  if (doc.status !== 'ISSUED') throw AppError.conflict('Only an issued suspense can be settled');
  const exp = toPaise(body.verifiedExpense);
  const ret = toPaise(body.returned);
  const left = doc.issuedPaise - doc.settledPaise - doc.returnedPaise;
  if (exp + ret > left) throw AppError.conflict(`Expense plus returned cash (₹${toRupees(exp + ret)}) is more than the outstanding ₹${toRupees(left)}`);
  const done = exp + ret === left;
  const r = await Suspense.updateOne(
    { _id: id, status: 'ISSUED', settledPaise: doc.settledPaise, returnedPaise: doc.returnedPaise },
    { $inc: { settledPaise: exp, returnedPaise: ret }, $set: { settledBy: actor.id, settledAt: new Date(), ...(done ? { status: 'SETTLED' } : {}) }, $push: { history: { by: actor.id, action: done ? 'SETTLED' : 'PART_SETTLED', note: `expense ₹${body.verifiedExpense}, returned ₹${body.returned}` } } },
  );
  if (!r.modifiedCount) throw AppError.conflict('This suspense changed. Reload and try again');
  await touch(doc.user);
  await recordAudit({ actor, action: 'SUSPENSE_SETTLE', entity: 'Suspense', entityId: doc._id, project: String(doc.project), reason: `expense ₹${body.verifiedExpense}, returned ₹${body.returned}` });
  return view((await Suspense.findById(id).lean()) as unknown as Row);
}

/** Only money not yet handed over can be cancelled. An issued amount stays with the person until it is settled. */
export async function cancel(id: string, actor: Actor) {
  const doc = await loadFor(id);
  await assertProjectAccess({ id: actor.id, role: actor.role }, String(doc.project));
  const r = await Suspense.updateOne({ _id: id, status: 'PENDING_ISSUE' }, { $set: { status: 'CANCELLED' }, $push: { history: { by: actor.id, action: 'CANCELLED' } } });
  if (!r.modifiedCount) throw AppError.conflict('Only a pending suspense can be cancelled. Issued money must be settled');
  await touch(doc.user);
  await recordAudit({ actor, action: 'SUSPENSE_CANCEL', entity: 'Suspense', entityId: doc._id, project: String(doc.project), reason: `₹${toRupees(doc.amountPaise)} cancelled before issue` });
  return view((await Suspense.findById(id).lean()) as unknown as Row);
}
