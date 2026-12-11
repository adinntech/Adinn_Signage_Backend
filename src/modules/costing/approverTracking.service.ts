import { Types } from 'mongoose';
import { AppError } from '../../common/errors';
import { clientNameOf } from '../clients/clientDetails';
import { Project } from '../projects/project.model';
import { RecceBill } from '../recce-bills/recceBill.model';
import { RecceSubmission } from '../recce-review/recceReview.model';
import { Suspense } from '../suspense/suspense.model';
import { CostPlan } from './costing.model';
import { PlanVersion, type PlanItem } from './planVersion.model';

/**
 * Project Tracking for the Operation Head / CMD (2026-12-11), read only. Every project's latest plan version: who does
 * which shops (in-house / vendor), the amounts, approved / waiting / rejected, recce progress, and for in-house people
 * the suspense Operations allocated / issued and the bills they submitted. Old versions are not counted here.
 */
const r2 = (n: number) => Math.round(n * 100) / 100;
const rs = (paise: number) => r2(paise / 100);
const DONE = ['SUBMITTED', 'UNDER_REVIEW', 'APPROVED'];

type Counts = { approved: number; waiting: number; rejected: number };
type Money = { allocated: number; issued: number; settled: number; returned: number; balance: number };
type Bills = { count: number; submitted: number; approved: number; pending: number; rejected: number };
type Progress = { shops: number; done: number; approved: number; rework: number; pending: number };

const counts = (): Counts => ({ approved: 0, waiting: 0, rejected: 0 });
const money = (): Money => ({ allocated: 0, issued: 0, settled: 0, returned: 0, balance: 0 });
const bills = (): Bills => ({ count: 0, submitted: 0, approved: 0, pending: 0, rejected: 0 });
const progress = (): Progress => ({ shops: 0, done: 0, approved: 0, rework: 0, pending: 0 });
const count = (c: Counts, status: string) => { if (status === 'APPROVED') c.approved++; else if (status === 'REJECTED') c.rejected++; else c.waiting++; };
const addMoney = (a: Money, b: Money) => { for (const k of Object.keys(a) as (keyof Money)[]) a[k] = r2(a[k] + b[k]); };
const addBills = (a: Bills, b: Bills) => { for (const k of Object.keys(a) as (keyof Bills)[]) a[k] = r2(a[k] + b[k]); };
const addProgress = (a: Progress, b: Progress) => { for (const k of Object.keys(a) as (keyof Progress)[]) a[k] += b[k]; };

/** Everything for the given latest versions, worked out in one pass. */
async function build(versions: { project: Types.ObjectId; versionNo: number; submittedAt: Date; submittedByName?: string | null; items: unknown[] }[]) {
  const ids = versions.map((v) => v.project);
  const [projects, plans, subs, cash, bill] = await Promise.all([
    Project.find({ _id: { $in: ids }, deletedAt: null }).select('code campaign status targetDate client clientDetails siteCount').lean(),
    CostPlan.find({ project: { $in: ids } }).select('project status').lean(),
    RecceSubmission.find({ project: { $in: ids } }).select('project site assignee vendor status').lean(),
    Suspense.aggregate<{ _id: { user: Types.ObjectId; project: Types.ObjectId }; allocated: number; issued: number; settled: number; returned: number }>([
      { $match: { project: { $in: ids }, status: { $ne: 'CANCELLED' } } },
      { $group: { _id: { user: '$user', project: '$project' }, allocated: { $sum: '$amountPaise' }, issued: { $sum: '$issuedPaise' }, settled: { $sum: '$settledPaise' }, returned: { $sum: '$returnedPaise' } } },
    ]),
    RecceBill.aggregate<{ _id: { user: Types.ObjectId; project: Types.ObjectId; status: string }; n: number; paise: number }>([
      { $match: { project: { $in: ids } } },
      { $group: { _id: { user: '$user', project: '$project', status: '$status' }, n: { $sum: 1 }, paise: { $sum: '$amountPaise' } } },
    ]),
  ]);
  const k = (u: unknown, p: unknown) => `${String(u)}:${String(p)}`;
  const pById = new Map(projects.map((p) => [String(p._id), p]));
  const editing = new Set(plans.filter((p) => p.status === 'DRAFT').map((p) => String(p.project)));
  const bySite = new Map(subs.map((s) => [String(s.site), s]));
  const moneyOf = new Map<string, Money>();
  for (const c of cash) {
    const issued = rs(c.issued), settled = rs(c.settled), returned = rs(c.returned);
    moneyOf.set(k(c._id.user, c._id.project), { allocated: rs(c.allocated), issued, settled, returned, balance: r2(issued - settled - returned) });
  }
  const billsOf = new Map<string, Bills>();
  for (const b of bill) {
    const key = k(b._id.user, b._id.project);
    const x = billsOf.get(key) ?? bills();
    const amt = rs(b.paise);
    x.count += b.n;
    x.submitted = r2(x.submitted + amt);
    if (b._id.status === 'REJECTED') x.rejected = r2(x.rejected + amt);
    else if (b._id.status === 'PENDING') x.pending = r2(x.pending + amt);
    else x.approved = r2(x.approved + amt); // SETTLING / SETTLED: Operations accepted the bill
    billsOf.set(key, x);
  }
  // Recce progress of one line: its shops, or (no shop list) everything that person / vendor holds in the project.
  const progressOf = (pid: string, i: PlanItem): Progress => {
    const mine = i.siteIds?.length
      ? i.siteIds.map((id) => bySite.get(String(id))).filter((s): s is NonNullable<typeof s> => !!s)
      : subs.filter((s) => String(s.project) === pid && (i.kind === 'VENDOR' ? String(s.vendor ?? '') === String(i.vendor ?? '-') : String(s.assignee) === String(i.employee ?? '-')));
    const done = mine.filter((s) => DONE.includes(s.status)).length;
    const rework = mine.filter((s) => s.status === 'REWORK_REQUIRED').length;
    return { shops: i.shops, done, approved: mine.filter((s) => s.status === 'APPROVED').length, rework, pending: Math.max(0, i.shops - done - rework) };
  };

  const rows = [];
  const vendors = new Map<string, { id: string; name: string; shops: number; amount: number; approvedAmount: number; counts: Counts; progress: Progress; list: unknown[]; projects: Set<string> }>();
  const people = new Map<string, { id: string; name: string; shops: number; amount: number; approvedAmount: number; counts: Counts; progress: Progress; suspense: Money; bills: Bills; list: unknown[]; projects: Set<string> }>();
  for (const v of versions) {
    const pid = String(v.project);
    const p = pById.get(pid);
    if (!p) continue;
    const client = await clientNameOf(p as never);
    const campaign = (p as { campaign?: string }).campaign ?? null;
    const items = v.items as PlanItem[];
    const inHouseCounts = counts(), vendorCounts = counts(), prog = progress();
    const lines = items.map((i) => {
      const pr = progressOf(pid, i);
      addProgress(prog, pr);
      count(i.kind === 'VENDOR' ? vendorCounts : inHouseCounts, i.status);
      return {
        key: i.key, kind: i.kind, legName: i.legName ?? i.legKey, id: String((i.kind === 'VENDOR' ? i.vendor : i.employee) ?? ''),
        name: (i.kind === 'VENDOR' ? i.vendorName : i.employeeName) ?? '-', shops: i.shops, amount: i.amount, status: i.status,
        siteIds: (i.siteIds ?? []).map(String), progress: pr,
      };
    });
    // Suspense and bills belong to a person in a project (not to one area line).
    const staff = [...new Set(items.filter((i) => i.kind === 'IN_HOUSE' && i.employee).map((i) => String(i.employee)))];
    const pm = money(), pb = bills();
    const personMoney = staff.map((u) => {
      const m = moneyOf.get(k(u, pid)) ?? money();
      const b = billsOf.get(k(u, pid)) ?? bills();
      addMoney(pm, m);
      addBills(pb, b);
      return { id: u, name: items.find((i) => String(i.employee) === u)?.employeeName ?? '-', suspense: m, bills: b };
    });
    const amt = (f: (i: PlanItem) => boolean) => r2(items.filter(f).reduce((a, i) => a + i.amount, 0));
    const shopsOf = (f: (i: PlanItem) => boolean) => items.filter(f).reduce((a, i) => a + i.shops, 0);
    const row = {
      projectId: pid, code: p.code, client, campaign, projectStatus: p.status, targetDate: (p as { targetDate?: Date }).targetDate ?? null,
      versionNo: v.versionNo, submittedAt: v.submittedAt, submittedBy: v.submittedByName ?? null, editing: editing.has(pid),
      shops: shopsOf(() => true), inHouseShops: shopsOf((i) => i.kind === 'IN_HOUSE'), vendorShops: shopsOf((i) => i.kind === 'VENDOR'),
      total: amt(() => true), inHouse: amt((i) => i.kind === 'IN_HOUSE'), vendor: amt((i) => i.kind === 'VENDOR'),
      approvedAmount: amt((i) => i.status === 'APPROVED'),
      people: staff.length, vendors: new Set(items.filter((i) => i.kind === 'VENDOR').map((i) => String(i.vendor ?? i.key))).size,
      inHouseCounts, vendorCounts, progress: prog, suspense: pm, bills: pb, lines, staff: personMoney,
    };
    rows.push(row);

    for (const l of lines) {
      const id = l.id || l.key;
      const ref = { projectId: pid, code: p.code, client, legName: l.legName, shops: l.shops, amount: l.amount, status: l.status, progress: l.progress };
      if (l.kind === 'VENDOR') {
        const x = vendors.get(id) ?? { id, name: l.name, shops: 0, amount: 0, approvedAmount: 0, counts: counts(), progress: progress(), list: [], projects: new Set<string>() };
        x.shops += l.shops; x.amount = r2(x.amount + l.amount); if (l.status === 'APPROVED') x.approvedAmount = r2(x.approvedAmount + l.amount);
        count(x.counts, l.status); addProgress(x.progress, l.progress); x.list.push(ref); x.projects.add(pid);
        vendors.set(id, x);
      } else {
        const x = people.get(id) ?? { id, name: l.name, shops: 0, amount: 0, approvedAmount: 0, counts: counts(), progress: progress(), suspense: money(), bills: bills(), list: [], projects: new Set<string>() };
        x.shops += l.shops; x.amount = r2(x.amount + l.amount); if (l.status === 'APPROVED') x.approvedAmount = r2(x.approvedAmount + l.amount);
        count(x.counts, l.status); addProgress(x.progress, l.progress);
        // Suspense / bills once per person and project, on the first line of that project.
        const first = !x.projects.has(pid);
        const m = first ? (moneyOf.get(k(id, pid)) ?? money()) : null;
        const b = first ? (billsOf.get(k(id, pid)) ?? bills()) : null;
        if (m && b) { addMoney(x.suspense, m); addBills(x.bills, b); }
        x.list.push({ ...ref, suspense: m, bills: b }); x.projects.add(pid);
        people.set(id, x);
      }
    }
  }
  const out = <T extends { projects: Set<string> }>(x: T) => ({ ...x, projects: x.projects.size });
  return { rows, vendors: [...vendors.values()].map(out).sort((a, b) => b.amount - a.amount), people: [...people.values()].map(out).sort((a, b) => b.amount - a.amount) };
}

/** All projects with a plan sent for approval: KPIs, project-wise, vendor-wise and in-house person-wise. */
export async function trackingOverview() {
  const versions = await PlanVersion.find({ status: 'OPEN' }).sort({ submittedAt: -1 }).lean();
  const { rows, vendors, people } = await build(versions as never);
  const kpi = { projects: rows.length, shops: 0, inHouseShops: 0, vendorShops: 0, total: 0, inHouse: 0, vendor: 0, approvedAmount: 0, inHouseCounts: counts(), vendorCounts: counts(), progress: progress(), suspense: money(), bills: bills() };
  for (const r of rows) {
    kpi.shops += r.shops; kpi.inHouseShops += r.inHouseShops; kpi.vendorShops += r.vendorShops;
    kpi.total = r2(kpi.total + r.total); kpi.inHouse = r2(kpi.inHouse + r.inHouse); kpi.vendor = r2(kpi.vendor + r.vendor); kpi.approvedAmount = r2(kpi.approvedAmount + r.approvedAmount);
    for (const f of ['approved', 'waiting', 'rejected'] as const) { kpi.inHouseCounts[f] += r.inHouseCounts[f]; kpi.vendorCounts[f] += r.vendorCounts[f]; }
    addProgress(kpi.progress, r.progress); addMoney(kpi.suspense, r.suspense); addBills(kpi.bills, r.bills);
  }
  // The list does not need every line and shop id; the project page loads them.
  return { kpi, projects: rows.map(({ lines: _l, staff: _s, ...r }) => r), vendors, people };
}

/** One project: the same numbers plus every line, every in-house person's suspense and bills. */
export async function trackingProject(projectId: string) {
  if (!Types.ObjectId.isValid(projectId)) throw AppError.notFound('Project not found');
  const v = await PlanVersion.findOne({ project: projectId, status: 'OPEN' }).lean();
  if (!v) throw AppError.notFound('This project has no plan sent for approval yet');
  const { rows } = await build([v] as never);
  if (!rows[0]) throw AppError.notFound('Project not found');
  return rows[0];
}
