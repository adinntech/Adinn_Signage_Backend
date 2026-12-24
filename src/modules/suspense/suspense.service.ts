import { Types } from 'mongoose';
import { z } from 'zod';
import { AppError } from '../../common/errors';
import { assertProjectAccess } from '../../common/project-access';
import { objectId, type Actor } from '../../common/query';
import { recordAudit } from '../audit/audit.service';
import { Project } from '../projects/project.model';
import { User } from '../users/user.model';
import { Suspense, SuspenseBalance } from './suspense.model';
import { OPEN_BILL_STATUSES, RecceBill } from '../recce-bills/recceBill.model';
import { OPEN_RETURN_STATUSES, RecceReturn } from '../recce-returns/recceReturn.model';
import { TravelRecord } from '../travel/travel.model';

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

/** Open bills (waiting for review or settlement) of one person, per project, in paise. Rejected and settled bills are not counted. */
async function openBillsByProject(userId: string, projectId?: string) {
  const match: Record<string, unknown> = { user: new Types.ObjectId(userId), status: { $in: OPEN_BILL_STATUSES } };
  if (projectId) match.project = new Types.ObjectId(projectId);
  const agg = (await RecceBill.aggregate([{ $match: match }, { $group: { _id: '$project', paise: { $sum: '$amountPaise' }, count: { $sum: 1 } } }])) as { _id: Types.ObjectId; paise: number; count: number }[];
  return new Map(agg.map((a) => [String(a._id), { paise: a.paise, count: a.count }]));
}
/** "Submitted Bills & Amount": additive keys, never part of settled or outstanding until a bill is settled. */
const billKeys = (b: { paise: number; count: number } | undefined) => ({ submittedBillsAmount: toRupees(b?.paise ?? 0), submittedBillsCount: b?.count ?? 0 });

/** Cash-return requests of one person per project (paise, current version of each request once), by status group. */
type ReturnTotals = { pending: number; pendingCount: number; rejected: number; rejectedCount: number; approvedCount: number };
async function returnsByProject(userId: string, projectId?: string) {
  const match: Record<string, unknown> = { user: new Types.ObjectId(userId) };
  if (projectId) match.project = new Types.ObjectId(projectId);
  const agg = (await RecceReturn.aggregate([{ $match: match }, { $group: { _id: { p: '$project', s: '$status' }, paise: { $sum: '$amountPaise' }, count: { $sum: 1 } } }])) as { _id: { p: Types.ObjectId; s: string }; paise: number; count: number }[];
  const out = new Map<string, ReturnTotals>();
  for (const a of agg) {
    const k = String(a._id.p);
    const t = out.get(k) ?? { pending: 0, pendingCount: 0, rejected: 0, rejectedCount: 0, approvedCount: 0 };
    if ((OPEN_RETURN_STATUSES as string[]).includes(a._id.s)) { t.pending += a.paise; t.pendingCount += a.count; }
    else if (a._id.s === 'REJECTED') { t.rejected += a.paise; t.rejectedCount += a.count; }
    else if (a._id.s === 'RETURNED') t.approvedCount += a.count;
    out.set(k, t);
  }
  return out;
}
/**
 * Cash a person may still return on a project (paise): outstanding - open returns - open bills, never below zero
 * (decision of 2026-12-08: bills come first, so a return never makes a later bill approval fail).
 * `excludeReturnId` leaves one request out (its own edit or approval).
 */
export async function returnAvailability(userId: string, projectId: string, excludeReturnId?: string) {
  const user = new Types.ObjectId(userId);
  const project = new Types.ObjectId(projectId);
  const rFilter: Record<string, unknown> = { user, project, status: { $in: OPEN_RETURN_STATUSES } };
  if (excludeReturnId) rFilter._id = { $ne: new Types.ObjectId(excludeReturnId) };
  const [rows, bills, returns, petrol] = await Promise.all([
    Suspense.find({ user, project, status: 'ISSUED' }).select('status issuedPaise settledPaise returnedPaise').lean() as unknown as Promise<Row[]>,
    RecceBill.find({ user, project, status: { $in: OPEN_BILL_STATUSES } }).select('amountPaise').lean(),
    RecceReturn.find(rFilter).select('amountPaise').lean(),
    // 2026-12-24 (Stage E): a petrol claim Operations verified and still with the Operation Head / CMD is paid from this cash first.
    TravelRecord.find({ user, project, 'review.status': 'VERIFIED', 'approval.stage': { $in: ['HEAD', 'CMD', null] } }).select('review.verifiedAmountPaise').lean(),
  ]);
  const outstanding = rows.reduce((n, r) => n + outstandingOf(r), 0);
  const openBills = bills.reduce((n, b) => n + (b.amountPaise as number), 0);
  const openReturns = returns.reduce((n, b) => n + (b.amountPaise as number), 0);
  const openPetrol = petrol.reduce((n, r) => n + ((r.review as { verifiedAmountPaise?: number } | undefined)?.verifiedAmountPaise ?? 0), 0);
  return { outstanding, openBills, openReturns, openPetrol, available: Math.max(0, outstanding - openBills - openPetrol - openReturns) };
}
/** Additive return keys (existing keys keep their meaning). `available` is in paise or undefined when not computed. */
const returnKeys = (t: ReturnTotals | undefined, available?: number) => ({
  pendingReturnAmount: toRupees(t?.pending ?? 0), pendingReturnCount: t?.pendingCount ?? 0,
  rejectedReturnAmount: toRupees(t?.rejected ?? 0), rejectedReturnCount: t?.rejectedCount ?? 0,
  approvedReturnCount: t?.approvedCount ?? 0,
  ...(available === undefined ? {} : { availableReturnAmount: toRupees(available) }),
});

/**
 * Excess expense per project for one in-house person (paise). Ledger semantics (verified): for every non-cancelled allocation
 * `issued - settled - returned` is its outstanding, and settled cash can never exceed issued minus returned (settle and
 * settleFromBill refuse it). So, per project:
 *   recognised expense = settled + open bills (PENDING / SETTLING, current version only; rejected / settled bills excluded)
 *   net issued cash    = issued - returned
 *   excess             = max(0, recognised expense - net issued cash)
 * Computed project by project; a surplus in one project never offsets another. Read-only: nothing is written.
 */
export interface ProjectExcess {
  projectId: string; issued: number; settled: number; returned: number; outstanding: number; pendingIssue: number;
  billPaise: number; billCount: number; pendingBills: number; settlingBills: number; recognised: number; excess: number; lastUpdatedAt: Date | null;
}
export async function excessByProject(userId: string, projectId?: string): Promise<Map<string, ProjectExcess>> {
  const user = new Types.ObjectId(userId);
  const sFilter: Record<string, unknown> = { user, status: { $ne: 'CANCELLED' } };
  const bFilter: Record<string, unknown> = { user, status: { $in: OPEN_BILL_STATUSES } };
  if (projectId) sFilter.project = bFilter.project = new Types.ObjectId(projectId);
  const [rows, bills, adjusts] = await Promise.all([
    Suspense.find(sFilter).select('project status issuedPaise settledPaise returnedPaise amountPaise updatedAt').lean() as unknown as Promise<(Row & { updatedAt?: Date })[]>,
    RecceBill.find(bFilter).select('project status amountPaise updatedAt').lean() as unknown as Promise<{ project: Types.ObjectId; status: string; amountPaise: number; updatedAt?: Date }[]>,
    // 2026-12-19: approved overflow waiting to be taken off the pending release is still spent above the released cash.
    RecceBill.find({ ...bFilter, status: 'SETTLED', adjustPaise: { $gt: 0 }, adjustedAt: null }).select('project adjustPaise adjustDonePaise').lean() as unknown as Promise<{ project: Types.ObjectId; adjustPaise: number; adjustDonePaise?: number }[]>,
  ]);
  const out = new Map<string, ProjectExcess>();
  const get = (pid: string) => {
    let e = out.get(pid);
    if (!e) {
      e = { projectId: pid, issued: 0, settled: 0, returned: 0, outstanding: 0, pendingIssue: 0, billPaise: 0, billCount: 0, pendingBills: 0, settlingBills: 0, recognised: 0, excess: 0, lastUpdatedAt: null };
      out.set(pid, e);
    }
    return e;
  };
  const later = (e: ProjectExcess, d?: Date) => { if (d && (!e.lastUpdatedAt || d > e.lastUpdatedAt)) e.lastUpdatedAt = d; };
  for (const r of rows) {
    const e = get(String(r.project));
    e.issued += r.issuedPaise; e.settled += r.settledPaise; e.returned += r.returnedPaise;
    e.outstanding += outstandingOf(r); e.pendingIssue += pendingOf(r);
    later(e, r.updatedAt);
  }
  for (const b of bills) {
    const e = get(String(b.project));
    e.billPaise += b.amountPaise; e.billCount += 1;
    if (b.status === 'SETTLING') e.settlingBills += 1; else e.pendingBills += 1;
    later(e, b.updatedAt);
  }
  const adj = new Map<string, number>();
  for (const a of adjusts) { get(String(a.project)); adj.set(String(a.project), (adj.get(String(a.project)) ?? 0) + Math.max(0, a.adjustPaise - (a.adjustDonePaise ?? 0))); }
  for (const e of out.values()) {
    e.recognised = e.settled + e.billPaise + (adj.get(e.projectId) ?? 0);
    e.excess = Math.max(0, e.recognised - (e.issued - e.returned));
  }
  return out;
}
const totalExcess = (m: Map<string, ProjectExcess>) => [...m.values()].reduce((n, e) => n + e.excess, 0);

/** Project-wise excess details of the signed-in in-house person (only projects with an excess). */
export async function myExcess(actor: Actor) {
  if (actor.role !== 'RECCE_EXECUTIVE') throw AppError.forbidden('Suspense is only for in-house recce logins');
  const m = await excessByProject(actor.id);
  const list = [...m.values()].filter((e) => e.excess > 0);
  const info = new Map((await Project.find({ _id: { $in: list.map((e) => e.projectId) } }).select('name code').lean()).map((p) => [String(p._id), p]));
  return {
    excessAmount: toRupees(totalExcess(m)),
    excessProjectCount: list.length,
    projects: list
      .sort((a, b) => b.excess - a.excess)
      .map((e) => ({
        projectId: e.projectId, code: info.get(e.projectId)?.code ?? null, name: info.get(e.projectId)?.name ?? null,
        issued: toRupees(e.issued), outstanding: toRupees(e.outstanding), settled: toRupees(e.settled), returned: toRupees(e.returned),
        submittedBillsAmount: toRupees(e.billPaise), submittedBillsCount: e.billCount,
        recognizedExpense: toRupees(e.recognised), excessAmount: toRupees(e.excess),
        billStatus: { pending: e.pendingBills, settling: e.settlingBills }, lastUpdatedAt: e.lastUpdatedAt,
      })),
  };
}

/** Project money for Recce Operations' bill review: every in-house person of the project, or one person (read-only). */
export async function projectMoney(projectId: string, userId?: string) {
  const filter: Record<string, unknown> = { project: new Types.ObjectId(projectId), status: { $ne: 'CANCELLED' } };
  if (userId) filter.user = new Types.ObjectId(userId);
  const rows = (await Suspense.find(filter).select('status issuedPaise settledPaise returnedPaise').lean()) as unknown as Row[];
  return {
    issued: toRupees(rows.reduce((n, r) => n + r.issuedPaise, 0)),
    outstanding: toRupees(rows.reduce((n, r) => n + outstandingOf(r), 0)),
    // Additive (Return Amount tiles): ledger totals, as stored.
    settled: toRupees(rows.reduce((n, r) => n + r.settledPaise, 0)),
    returned: toRupees(rows.reduce((n, r) => n + r.returnedPaise, 0)),
    scope: userId ? 'PERSON' : 'PROJECT',
    // Additive: the same excess the phone shows (`excessByProject`), per person and never offset between people.
    excess: await projectExcess(projectId, userId),
  };
}

/**
 * Excess of one project for the web (Recce Bills): one person's figure, or the sum of every person's own figure on the project
 * (one person's unused cash never hides another person's excess). Same calculation as the phone; nothing is recalculated on the web.
 */
export async function projectExcess(projectId: string, userId?: string) {
  const pid = new Types.ObjectId(projectId);
  const users = userId
    ? [userId]
    : [...new Set([
        ...(await Suspense.distinct('user', { project: pid, status: { $ne: 'CANCELLED' } })),
        ...(await RecceBill.distinct('user', { project: pid, status: { $in: OPEN_BILL_STATUSES } })),
      ].map(String))];
  const people = (await Promise.all(users.map(async (u) => ({ u, e: (await excessByProject(u, projectId)).get(projectId) })))).filter((x) => !!x.e) as { u: string; e: ProjectExcess }[];
  const t = { issued: 0, outstanding: 0, settled: 0, returned: 0, billPaise: 0, billCount: 0, pendingBills: 0, settlingBills: 0, recognised: 0, excess: 0 };
  for (const { e } of people) {
    t.issued += e.issued; t.outstanding += e.outstanding; t.settled += e.settled; t.returned += e.returned;
    t.billPaise += e.billPaise; t.billCount += e.billCount; t.pendingBills += e.pendingBills; t.settlingBills += e.settlingBills;
    t.recognised += e.recognised; t.excess += e.excess;
  }
  const names = new Map((await User.find({ _id: { $in: people.filter((p) => p.e.excess > 0).map((p) => p.u) } }).select('name').lean()).map((x) => [String(x._id), String(x.name ?? '')]));
  return {
    excessAmount: toRupees(t.excess),
    issued: toRupees(t.issued), outstanding: toRupees(t.outstanding), settled: toRupees(t.settled), returned: toRupees(t.returned),
    submittedBillsAmount: toRupees(t.billPaise), submittedBillsCount: t.billCount, billStatus: { pending: t.pendingBills, settling: t.settlingBills },
    recognizedExpense: toRupees(t.recognised),
    people: people.filter((p) => p.e.excess > 0).map((p) => ({ userId: p.u, name: names.get(p.u) ?? null, excessAmount: toRupees(p.e.excess) })),
  };
}

/** One person's suspense: totals, and project-wise (open allocations only; a closed one carries no money). */
export async function summaryFor(userId: string) {
  const [rows, revision, bills, excess, returns] = await Promise.all([
    Suspense.find({ user: userId, status: { $in: ['PENDING_ISSUE', 'ISSUED'] } }).sort({ allocatedAt: -1, _id: -1 }).lean() as unknown as Promise<Row[]>,
    balanceRevision(userId),
    openBillsByProject(userId),
    excessByProject(userId),
    returnsByProject(userId),
  ]);
  const projects = await Project.find({ _id: { $in: [...new Set(rows.map((r) => String(r.project)))] } }).select('name code').lean();
  const info = new Map(projects.map((p) => [String(p._id), p]));
  // Sums are kept in integer paise and turned into rupees once, so 100.10 + 200.20 is exactly 300.30 (no float drift).
  const byProject = new Map<string, { projectId: string; code: string | null; name: string | null; shops: number; paise: { issued: number; outstanding: number; pending: number }; allocations: ReturnType<typeof view>[] }>();
  for (const r of rows) {
    const k = String(r.project);
    const p = info.get(k);
    const e = byProject.get(k) ?? { projectId: k, code: p?.code ?? null, name: p?.name ?? null, shops: 0, paise: { issued: 0, outstanding: 0, pending: 0 }, allocations: [] };
    e.shops += r.shopCount;
    e.paise.issued += r.issuedPaise;
    e.paise.outstanding += outstandingOf(r);
    e.paise.pending += pendingOf(r);
    e.allocations.push(view(r));
    byProject.set(k, e);
  }
  const projectsOut = [...byProject.values()].map(({ paise, ...e }) => ({
    ...e, issued: toRupees(paise.issued), outstanding: toRupees(paise.outstanding), pendingIssue: toRupees(paise.pending),
    /** What this project holds for the person in total (outstanding + not yet issued): the figure to show against the project. */
    amount: toRupees(paise.outstanding + paise.pending),
    ...billKeys(bills.get(e.projectId)),
    excessAmount: toRupees(excess.get(e.projectId)?.excess ?? 0),
    ...returnKeys(returns.get(e.projectId), Math.max(0, paise.outstanding - (bills.get(e.projectId)?.paise ?? 0) - (returns.get(e.projectId)?.pending ?? 0))),
  }));
  const outstanding = rows.reduce((n, r) => n + outstandingOf(r), 0);
  const pending = rows.reduce((n, r) => n + pendingOf(r), 0);
  return {
    outstanding: toRupees(outstanding), pendingIssue: toRupees(pending), projectCount: projectsOut.length,
    shopCount: projectsOut.reduce((n, p) => n + p.shops, 0), balanceRevision: revision, projects: projectsOut,
    // Bills waiting for review / settlement, every project of the person (also one whose suspense is already closed).
    ...billKeys([...bills.values()].reduce((a, b) => ({ paise: a.paise + b.paise, count: a.count + b.count }), { paise: 0, count: 0 })),
    // Sum of per-project excess (every project of the person, also one whose suspense is closed); no cross-project offset.
    excessAmount: toRupees(totalExcess(excess)),
    excessProjectCount: [...excess.values()].filter((e) => e.excess > 0).length,
    // Cash-return requests of every project of the person (pending = waiting for Recce Operations; not yet in `returned`).
    ...returnKeys([...returns.values()].reduce((a, t) => ({ pending: a.pending + t.pending, pendingCount: a.pendingCount + t.pendingCount, rejected: a.rejected + t.rejected, rejectedCount: a.rejectedCount + t.rejectedCount, approvedCount: a.approvedCount + t.approvedCount }), { pending: 0, pendingCount: 0, rejected: 0, rejectedCount: 0, approvedCount: 0 })),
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
/**
 * Operations / Finance view: every in-house person with what they hold, overall and project by project (biggest holder first).
 * Money is added in paise and turned into rupees once.
 */
export async function overview() {
  const rows = (await Suspense.find({ status: { $in: ['PENDING_ISSUE', 'ISSUED'] } }).lean()) as unknown as (Row & { user: Types.ObjectId })[];
  const [users, projects] = await Promise.all([
    User.find({ _id: { $in: [...new Set(rows.map((r) => String(r.user)))] } }).select('name employeeId').lean(),
    Project.find({ _id: { $in: [...new Set(rows.map((r) => String(r.project)))] } }).select('name code').lean(),
  ]);
  const uName = new Map(users.map((u) => [String(u._id), u]));
  const pInfo = new Map(projects.map((p) => [String(p._id), p]));
  const people = new Map<string, { userId: string; name: string | null; employeeId: string | null; paise: number; shops: number; byProject: Map<string, { projectId: string; code: string | null; name: string | null; shops: number; paise: number }> }>();
  for (const r of rows) {
    const uid = String(r.user);
    const pid = String(r.project);
    const u = uName.get(uid);
    const person = people.get(uid) ?? { userId: uid, name: u?.name ?? null, employeeId: u?.employeeId ?? null, paise: 0, shops: 0, byProject: new Map() };
    const amount = outstandingOf(r) + pendingOf(r);
    person.paise += amount;
    person.shops += r.shopCount;
    const pr = person.byProject.get(pid) ?? { projectId: pid, code: pInfo.get(pid)?.code ?? null, name: pInfo.get(pid)?.name ?? null, shops: 0, paise: 0 };
    pr.shops += r.shopCount;
    pr.paise += amount;
    person.byProject.set(pid, pr);
    people.set(uid, person);
  }
  const out = [...people.values()].map((p) => ({
    userId: p.userId, name: p.name, employeeId: p.employeeId, overall: toRupees(p.paise), projectCount: p.byProject.size, shopCount: p.shops,
    projects: [...p.byProject.values()].map((x) => ({ projectId: x.projectId, code: x.code, name: x.name, shops: x.shops, amount: toRupees(x.paise) })).sort((a, b) => b.amount - a.amount),
  })).sort((a, b) => b.overall - a.overall || String(a.name).localeCompare(String(b.name)));
  return { total: toRupees([...people.values()].reduce((n, p) => n + p.paise, 0)), people: out };
}

/** For the mobile calls that already exist (dashboard, shop list): the same summary, or null for anyone who is not in-house. */
export async function fieldSuspense(actor: Actor) {
  if (actor.role !== 'RECCE_EXECUTIVE') return null;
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
    ...billKeys((await openBillsByProject(actor.id, projectId)).get(projectId)),
    ...(await (async () => {
      const e = (await excessByProject(actor.id, projectId)).get(projectId);
      return { recognizedExpense: toRupees(e?.recognised ?? 0), excessAmount: toRupees(e?.excess ?? 0) };
    })()),
    ...returnKeys((await returnsByProject(actor.id, projectId)).get(projectId), (await returnAvailability(actor.id, projectId)).available),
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
      // No finance approval step for now: the amount shows in the login as soon as the shops are given.
      status: 'ISSUED', issuedPaise: toPaise(i.input.amount), issuedBy: i.actor.id, issuedAt: new Date(),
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

/**
 * Keeps the estimated-cost suspense of ONE in-house area in step with who holds its shops (no approval step).
 * Run AFTER the shops moved, so a failed assignment leaves nothing behind.
 */
/** Made from the estimated cost: marked auto, or (older records, made before the mark existed) first history note says so. */
const isAuto = (r: { auto?: boolean | null; history?: { note?: string | null }[] }) => !!r.auto || r.history?.[0]?.note === 'Estimated recce cost';

export async function syncLegSuspense(i: { projectId: string; legKey: string; legName: string; legShops: number; estimatedRupees: number; /** The margin added on top of the estimate (0.07 = 7%): the person holds estimate + margin, `estimated` keeps the plain estimate. */ bufferRatio?: number; holders: { userId: string; shops: number; /** Rupees: the person's own approved amount (split area); else the shop share. */ amount?: number; /** Rupees issued now: the first release (2026-12-15); else the amount. */ release?: number; /** 2026-12-20: first release / amount of the approved lines, used when the shops no longer match them. */ releaseRatio?: number }[]; actor: Actor }) {
  // 2026-12-20: SETTLED rows are read too, so a person whose bills used the whole amount is not given a new suspense on the next sync.
  const records = await Suspense.find({ project: i.projectId, legKey: i.legKey, status: { $in: ['PENDING_ISSUE', 'ISSUED', 'SETTLED'] } });
  const want = new Map(i.holders.filter((h) => h.shops > 0).map((h) => [h.userId, h.shops]));
  const ownAmount = new Map(i.holders.filter((h) => h.amount != null).map((h) => [h.userId, h.amount as number]));
  const ownRelease = new Map(i.holders.filter((h) => h.release != null).map((h) => [h.userId, h.release as number]));
  const touched = new Set<string>();
  // A person who no longer holds any shop of this area loses the amount (unless typed, or already settled/returned).
  for (const r of records) {
    if (r.status === 'SETTLED' || !isAuto(r) || r.settledPaise > 0 || r.returnedPaise > 0 || want.has(String(r.user))) continue;
    await Suspense.updateOne({ _id: r._id }, { $set: { status: 'CANCELLED' }, $push: { history: { by: i.actor.id, action: 'CANCELLED', note: 'No shop of this area is with this person now' } } });
    touched.add(String(r.user));
  }
  for (const [userId, shops] of want) {
    if (records.some((r) => String(r.user) === userId && !isAuto(r) && r.status !== 'SETTLED')) continue; // a typed amount stays as typed
    // Each holder shows their share: estimated cost x their shops / the area's shops. The person holds that plus the travel margin.
    const estPaise = toPaise(ownAmount.get(userId) ?? (i.legShops > 0 ? (i.estimatedRupees * shops) / i.legShops : i.estimatedRupees));
    // 2026-12-21: an amount approved by the Head / CMD is held exactly (no margin), so the balance released never goes above the approval.
    const paise = ownAmount.has(userId) ? estPaise : estPaise + Math.round(estPaise * Math.max(0, i.bufferRatio ?? 0));
    const note = paise === estPaise ? `₹${toRupees(paise)}` : `₹${toRupees(paise)} (estimate ₹${toRupees(estPaise)} + margin ₹${toRupees(paise - estPaise)})`;
    // 2026-12-15: only the first release is issued until the balance is released (then the whole amount).
    // 2026-12-20: shops no longer match the approved line: the same share of first release as approved (never the whole amount).
    const ratio = i.holders.find((h) => h.userId === userId)?.releaseRatio;
    const release = Math.min(paise, ownRelease.has(userId) ? toPaise(ownRelease.get(userId)!) : ratio != null ? Math.round(paise * ratio) : paise);
    // An open row first; else the settled one (bills used the whole amount), which is reopened only when the amount grows.
    const mine = records.find((r) => String(r.user) === userId && isAuto(r) && r.status !== 'SETTLED') ?? records.find((r) => String(r.user) === userId && isAuto(r));
    if (mine) {
      const used = mine.settledPaise + mine.returnedPaise;
      // Never below what was already handed out and used; the whole amount once the balance is released.
      const issued = mine.balanceReleasedAt ? paise : used > 0 ? Math.max(mine.issuedPaise, release) : release;
      // A settled row opens again only when there is something left to use (issued above what was used).
      const status = mine.status === 'SETTLED' && issued > used ? 'ISSUED' : mine.status;
      if (mine.shopCount !== shops || mine.amountPaise !== paise || mine.estimatedPaise !== estPaise || mine.issuedPaise !== issued || status !== mine.status) {
        await Suspense.updateOne({ _id: mine._id }, { $set: { shopCount: shops, estimatedPaise: estPaise, amountPaise: paise, issuedPaise: issued, status }, $push: { history: { by: i.actor.id, action: 'ADJUSTED', note: `${shops} shop(s), ${note}${issued < paise ? ` (₹${toRupees(issued)} released)` : ''}` } } });
        touched.add(userId);
      }
      continue;
    }
    const doc = await Suspense.create({
      project: i.projectId, user: userId, legKey: i.legKey, legName: i.legName, shopCount: shops, estimatedPaise: estPaise, amountPaise: paise, auto: true,
      status: 'ISSUED', issuedPaise: release, issuedBy: i.actor.id, issuedAt: new Date(), allocatedBy: i.actor.id,
      history: [{ by: i.actor.id, action: 'ALLOCATED', note: 'Estimated recce cost' }],
    });
    touched.add(userId);
    await recordAudit({ actor: i.actor, action: 'SUSPENSE_ALLOCATE', entity: 'Suspense', entityId: doc._id, project: i.projectId, reason: `${note} (estimated cost) for ${i.legName}` });
  }
  for (const u of touched) await touch(new Types.ObjectId(u));
}

/**
 * Settles an approved expense bill of an in-house person against the suspense of that project: the oldest ISSUED allocation
 * first, split over the next ones when needed. Uses the same outstanding rule as `settle` (issued - settled - returned) and
 * refuses (409) an amount larger than what is still outstanding, so outstanding never goes below zero.
 * Every allocation is changed with compare-and-set; if one of them changed meanwhile, the parts already applied are put back
 * and the call fails (409), so a bill is either settled in full or not at all.
 */
export async function settleFromBill(i: { userId: string; projectId: string; paise: number; ref: string; actor: Actor }) {
  if (!Number.isInteger(i.paise) || i.paise <= 0) throw AppError.badRequest('Invalid bill amount');
  return postAgainstIssued(i, 'settledPaise', (paise, available) =>
    new AppError(409, 'BILL_EXCEEDS_OUTSTANDING', `The bill (₹${toRupees(paise)}) is more than the outstanding suspense of this project (₹${toRupees(available)})`, { outstanding: toRupees(available), bill: toRupees(paise) }));
}

/**
 * An approved cash-return request (Recce Operations, decision of 2026-12-08): `returned` grows by the amount, outstanding drops
 * by the same amount; issued and settled never change. Same oldest-first split, compare-and-set and compensation as bills.
 */
export async function returnFromRequest(i: { userId: string; projectId: string; paise: number; ref: string; actor: Actor }) {
  if (!Number.isInteger(i.paise) || i.paise <= 0) throw AppError.badRequest('Invalid return amount');
  return postAgainstIssued(i, 'returnedPaise', (paise, available) =>
    new AppError(409, 'RETURN_EXCEEDS_OUTSTANDING', `The return (₹${toRupees(paise)}) is more than the outstanding suspense of this project (₹${toRupees(available)})`, { outstanding: toRupees(available), amount: toRupees(paise) }));
}

async function postAgainstIssued(i: { userId: string; projectId: string; paise: number; ref: string; actor: Actor }, field: 'settledPaise' | 'returnedPaise', tooMuch: (paise: number, available: number) => AppError) {
  const isBill = field === 'settledPaise';
  const rows = (await Suspense.find({ user: i.userId, project: i.projectId, status: 'ISSUED' }).sort({ allocatedAt: 1, _id: 1 }).lean()) as unknown as Row[];
  const available = rows.reduce((n, r) => n + outstandingOf(r), 0);
  if (i.paise > available) throw tooMuch(i.paise, available);
  const applied: { suspense: Types.ObjectId; paise: number }[] = [];
  let left = i.paise;
  const now = new Date();
  const what = (take: number) => (isBill ? `bill ${i.ref}: expense ₹${toRupees(take)}` : `return ${i.ref}: returned ₹${toRupees(take)}`);
  try {
    for (const r of rows) {
      if (left <= 0) break;
      const take = Math.min(left, outstandingOf(r));
      if (take <= 0) continue;
      // 2026-12-19: a suspense released only in part stays open for its balance release.
      const done = take === outstandingOf(r) && r.issuedPaise >= r.amountPaise;
      const res = await Suspense.updateOne(
        { _id: r._id, status: 'ISSUED', settledPaise: r.settledPaise, returnedPaise: r.returnedPaise },
        { $inc: { [field]: take }, $set: { settledBy: i.actor.id, settledAt: now, ...(done ? { status: 'SETTLED' } : {}) }, $push: { history: { by: i.actor.id, action: done ? 'SETTLED' : 'PART_SETTLED', note: what(take) } } },
      );
      if (!res.modifiedCount) throw AppError.conflict(isBill ? 'The suspense changed while settling. Reload and try again' : 'The suspense changed while posting the return. Reload and try again');
      applied.push({ suspense: r._id, paise: take });
      left -= take;
    }
  } catch (e) {
    for (const a of applied) {
      await Suspense.updateOne({ _id: a.suspense }, { $inc: { [field]: -a.paise }, $set: { status: 'ISSUED' }, $push: { history: { by: i.actor.id, action: 'SETTLE_REVERTED', note: `${isBill ? 'bill' : 'return'} ${i.ref}` } } }).catch((err) => console.error('suspense revert failed', { suspense: String(a.suspense) }, err));
    }
    throw e;
  }
  await touch(new Types.ObjectId(i.userId));
  await recordAudit({ actor: i.actor, action: isBill ? 'SUSPENSE_SETTLE' : 'SUSPENSE_RETURN', entity: 'Suspense', entityId: applied[0]!.suspense, project: i.projectId, reason: isBill ? `bill ${i.ref}: expense ₹${toRupees(i.paise)}` : `return ${i.ref}: returned ₹${toRupees(i.paise)}` });
  return applied;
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
  // Until real cash handover is tracked, an amount can be cancelled while nothing is settled or returned against it.
  const r = await Suspense.updateOne({ _id: id, status: { $in: ['PENDING_ISSUE', 'ISSUED'] }, settledPaise: 0, returnedPaise: 0 }, { $set: { status: 'CANCELLED' }, $push: { history: { by: actor.id, action: 'CANCELLED' } } });
  if (!r.modifiedCount) throw AppError.conflict('This suspense is already settled or closed and cannot be cancelled');
  await touch(doc.user);
  await recordAudit({ actor, action: 'SUSPENSE_CANCEL', entity: 'Suspense', entityId: doc._id, project: String(doc.project), reason: `₹${toRupees(doc.amountPaise)} cancelled before issue` });
  return view((await Suspense.findById(id).lean()) as unknown as Row);
}
