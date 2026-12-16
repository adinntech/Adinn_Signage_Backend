import path from 'node:path';
import { Types } from 'mongoose';
import { AppError } from '../../common/errors';
import { AuditLog } from '../audit/auditLog.model';
import { clientNameOf, contactPersonsOf } from '../clients/clientDetails';
import { InhouseAllowanceRequest } from '../inhouse-allowance/inhouseAllowance.model';
import { RecceReturn } from '../recce-returns/recceReturn.model';
import { Site } from '../sites/site.model';
import { contentDisposition, getStorageFor, type Disposition, type StorageType } from '../files/storage';
import { Project } from '../projects/project.model';
import { RecceBill } from '../recce-bills/recceBill.model';
import { RecceSubmission } from '../recce-review/recceReview.model';
import { revisionLabel } from '../ratecards/ratecard.model';
import { SalesOrder } from '../sales/sales.model';
import { Suspense } from '../suspense/suspense.model';
import { User } from '../users/user.model';
import { CostPlan } from './costing.model';
import { PlanVersion, type PlanItem } from './planVersion.model';

/**
 * Project Tracking for the Signage Head (Operation Head) / CMD (2026-12-11), read only. Every project's latest plan version:
 * who does which shops (in-house / vendor), the amounts, approved / waiting / rejected, recce progress, and for in-house
 * people the suspense Operations allocated / issued and the bills they submitted. Old versions are not counted here.
 */
const r2 = (n: number) => Math.round(n * 100) / 100;
const rs = (paise: number) => r2(paise / 100);
const DONE = ['SUBMITTED', 'UNDER_REVIEW', 'APPROVED'];

/** waiting = head + cmd. */
type Counts = { approved: number; waiting: number; rejected: number; head: number; cmd: number };
type Money = { allocated: number; issued: number; settled: number; returned: number; balance: number };
type Bills = { count: number; submitted: number; approved: number; pending: number; rejected: number };
type Progress = { shops: number; done: number; approved: number; rework: number; pending: number };
type Decision = { stage: string; decision: string; byName: string | null; at: Date; comment: string | null; fromVendorName: string | null; toVendorName: string | null; suggestedVendorName: string | null };

const counts = (): Counts => ({ approved: 0, waiting: 0, rejected: 0, head: 0, cmd: 0 });
const money = (): Money => ({ allocated: 0, issued: 0, settled: 0, returned: 0, balance: 0 });
const bills = (): Bills => ({ count: 0, submitted: 0, approved: 0, pending: 0, rejected: 0 });
const progress = (): Progress => ({ shops: 0, done: 0, approved: 0, rework: 0, pending: 0 });
const count = (c: Counts, status: string) => {
  if (status === 'APPROVED') c.approved++;
  else if (status === 'REJECTED') c.rejected++;
  else { c.waiting++; if (status === 'PENDING_CMD') c.cmd++; else c.head++; }
};
const addCounts = (a: Counts, b: Counts) => { for (const k of Object.keys(a) as (keyof Counts)[]) a[k] += b[k]; };
const addMoney = (a: Money, b: Money) => { for (const k of Object.keys(a) as (keyof Money)[]) a[k] = r2(a[k] + b[k]); };
const addBills = (a: Bills, b: Bills) => { for (const k of Object.keys(a) as (keyof Bills)[]) a[k] = r2(a[k] + b[k]); };
const addProgress = (a: Progress, b: Progress) => { for (const k of Object.keys(a) as (keyof Progress)[]) a[k] += b[k]; };
const later = (a: Date | null, b?: Date | null) => (b && (!a || b > a) ? b : a);
const decisionsOf = (i: PlanItem): Decision[] => (i.decisions ?? []).map((d) => ({
  stage: d.stage, decision: d.decision, byName: d.byName ?? null, at: d.at, comment: d.comment ?? null,
  fromVendorName: d.fromVendorName ?? null, toVendorName: d.toVendorName ?? null, suggestedVendorName: d.suggestedVendorName ?? null,
}));

type VersionDoc = { project: Types.ObjectId; versionNo: number; submittedAt: Date; submittedByName?: string | null; reason?: string | null; justification?: string | null; policy?: { mode?: string | null } | null; items: unknown[] };

/** Everything for the given latest versions, worked out in one pass. */
async function build(versions: VersionDoc[]) {
  const ids = versions.map((v) => v.project);
  const [projects, plans, subs, cash, bill] = await Promise.all([
    Project.find({ _id: { $in: ids }, deletedAt: null }).select('code campaign status targetDate startDate client clientDetails siteCount assignedTo assignedBy createdBy salesOrder').lean(),
    CostPlan.find({ project: { $in: ids } }).select('project status').lean(),
    RecceSubmission.find({ project: { $in: ids } }).select('project site assignee vendor status updatedAt').lean(),
    Suspense.aggregate<{ _id: { user: Types.ObjectId; project: Types.ObjectId }; allocated: number; issued: number; settled: number; returned: number; last: Date | null }>([
      { $match: { project: { $in: ids }, status: { $ne: 'CANCELLED' } } },
      { $group: { _id: { user: '$user', project: '$project' }, allocated: { $sum: '$amountPaise' }, issued: { $sum: '$issuedPaise' }, settled: { $sum: '$settledPaise' }, returned: { $sum: '$returnedPaise' }, last: { $max: '$updatedAt' } } },
    ]),
    RecceBill.aggregate<{ _id: { user: Types.ObjectId; project: Types.ObjectId; status: string }; n: number; paise: number; last: Date | null }>([
      { $match: { project: { $in: ids } } },
      { $group: { _id: { user: '$user', project: '$project', status: '$status' }, n: { $sum: 1 }, paise: { $sum: '$amountPaise' }, last: { $max: '$updatedAt' } } },
    ]),
  ]);
  const k = (u: unknown, p: unknown) => `${String(u)}:${String(p)}`;
  const pById = new Map(projects.map((p) => [String(p._id), p]));
  const editing = new Set(plans.filter((p) => p.status === 'DRAFT').map((p) => String(p.project)));
  const bySite = new Map(subs.map((s) => [String(s.site), s]));
  // Last thing that happened in each project (plan, decisions, suspense, bills, recce).
  const lastOf = new Map<string, Date | null>();
  const touch = (pid: string, at?: Date | null) => lastOf.set(pid, later(lastOf.get(pid) ?? null, at ?? null));
  for (const s of subs) touch(String(s.project), (s as { updatedAt?: Date }).updatedAt);
  const moneyOf = new Map<string, Money>();
  for (const c of cash) {
    const issued = rs(c.issued), settled = rs(c.settled), returned = rs(c.returned);
    moneyOf.set(k(c._id.user, c._id.project), { allocated: rs(c.allocated), issued, settled, returned, balance: r2(issued - settled - returned) });
    touch(String(c._id.project), c.last);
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
    touch(String(b._id.project), b.last);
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

  // List columns (2026-12-14): order number, the Client Servicing person (who handed it over) and the Operations person.
  const orders = await SalesOrder.find({ _id: { $in: projects.map((p) => (p as { salesOrder?: unknown }).salesOrder).filter(Boolean) } }).select('orderNo recce.assignedBy createdBy').lean();
  const pIds = projects.flatMap((p) => { const x = p as { assignedTo?: unknown; assignedBy?: unknown; createdBy?: unknown }; return [x.assignedTo, x.assignedBy, x.createdBy]; });
  const oIds = orders.flatMap((o) => [(o as { recce?: { assignedBy?: unknown } }).recce?.assignedBy, o.createdBy]);
  const names = new Map((await User.find({ _id: { $in: [...pIds, ...oIds].filter(Boolean) } }).select('name').lean()).map((u) => [String(u._id), u.name]));
  const nameOf = (x: unknown) => (x ? names.get(String(x)) ?? null : null);
  const orderById = new Map(orders.map((o) => [String(o._id), o]));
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
    touch(pid, v.submittedAt);
    const lines = items.map((i) => {
      const pr = progressOf(pid, i);
      addProgress(prog, pr);
      count(i.kind === 'VENDOR' ? vendorCounts : inHouseCounts, i.status);
      const decisions = decisionsOf(i);
      for (const d of decisions) touch(pid, d.at);
      return {
        key: i.key, kind: i.kind, legName: i.legName ?? i.legKey, id: String((i.kind === 'VENDOR' ? i.vendor : i.employee) ?? ''),
        name: (i.kind === 'VENDOR' ? i.vendorName : i.employeeName) ?? '-', shops: i.shops, amount: i.amount, status: i.status,
        siteIds: (i.siteIds ?? []).map(String), progress: pr, change: i.change ?? 'NEW', carriedFrom: i.carriedFrom ?? null, needsCmd: !!i.needsCmd,
        trip: { start: i.tripStart ?? null, end: i.tripEnd ?? null, days: i.days ?? 0, nights: i.nights ?? 0, km: i.routeKm ?? 0, travel: i.travel ?? 0, food: i.food ?? 0, stay: i.stay ?? 0, local: i.local ?? 0, other: i.other ?? 0 },
        decisions,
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
      ...(() => {
        const x = p as { startDate?: Date; salesOrder?: unknown; assignedTo?: unknown; assignedBy?: unknown; createdBy?: unknown };
        const o = x.salesOrder ? orderById.get(String(x.salesOrder)) : undefined;
        return { startDate: x.startDate ?? null, orderNo: o?.orderNo ?? null, csPerson: nameOf((o as { recce?: { assignedBy?: unknown } } | undefined)?.recce?.assignedBy ?? x.assignedBy ?? o?.createdBy ?? x.createdBy), opsPerson: nameOf(x.assignedTo) };
      })(),
      versionNo: v.versionNo, submittedAt: v.submittedAt, submittedBy: v.submittedByName ?? null, editing: editing.has(pid),
      reason: v.reason ?? null, justification: v.justification ?? null, mode: v.policy?.mode ?? null,
      areas: [...new Set(lines.map((l) => l.legName))], lastActivity: lastOf.get(pid) ?? v.submittedAt,
      shops: shopsOf(() => true), inHouseShops: shopsOf((i) => i.kind === 'IN_HOUSE'), vendorShops: shopsOf((i) => i.kind === 'VENDOR'),
      total: amt(() => true), inHouse: amt((i) => i.kind === 'IN_HOUSE'), vendor: amt((i) => i.kind === 'VENDOR'),
      approvedAmount: amt((i) => i.status === 'APPROVED'),
      people: staff.length, vendors: new Set(items.filter((i) => i.kind === 'VENDOR').map((i) => String(i.vendor ?? i.key))).size,
      inHouseCounts, vendorCounts, progress: prog, suspense: pm, bills: pb, lines, staff: personMoney,
    };
    rows.push(row);

    for (const l of lines) {
      const id = l.id || l.key;
      const ref = { projectId: pid, code: p.code, client, legName: l.legName, shops: l.shops, amount: l.amount, status: l.status, progress: l.progress, decisions: l.decisions };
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
    addCounts(kpi.inHouseCounts, r.inHouseCounts); addCounts(kpi.vendorCounts, r.vendorCounts);
    addProgress(kpi.progress, r.progress); addMoney(kpi.suspense, r.suspense); addBills(kpi.bills, r.bills);
  }
  // The list does not need every line and shop id; the project page loads them.
  return { kpi, projects: rows.map(({ lines: _l, staff: _s, ...r }) => r), vendors, people };
}

/** One project: the same numbers plus every line (trip, decisions), every in-house person's suspense and bills. */
export async function trackingProject(projectId: string) {
  if (!Types.ObjectId.isValid(projectId)) throw AppError.notFound('Project not found');
  const v = await PlanVersion.findOne({ project: projectId, status: 'OPEN' }).lean();
  if (!v) throw AppError.notFound('This project has no plan sent for approval yet');
  const { rows } = await build([v] as never);
  if (!rows[0]) throw AppError.notFound('Project not found');
  return rows[0];
}

/**
 * One project's records for the Shops, Money & bills and Activity tabs (loaded when the tab opens): every shop's recce
 * status, every bill, every suspense allocation with its history, and the project's audit trail (newest 300).
 */
export async function trackingRecords(projectId: string) {
  if (!Types.ObjectId.isValid(projectId)) throw AppError.notFound('Project not found');
  const pid = new Types.ObjectId(projectId);
  const [subs, billRows, cash, audit] = await Promise.all([
    RecceSubmission.find({ project: pid }).select('site assignee vendor channel status currentVersion submittedAt finalApprovedAt summary reports._id reports.versionNo reports.scope reports.lang reports.createdAt reports.file.size').lean(),
    RecceBill.find({ project: pid }).sort({ submittedAt: -1 }).select('billNo user status amountPaise currentVersion versions.description versions.version versions.files submittedAt approvedBy approvedAt rejectedBy rejectedAt rejectionReason settledAt').lean(),
    Suspense.find({ project: pid }).sort({ allocatedAt: 1 }).select('user legName shopCount estimatedPaise amountPaise issuedPaise settledPaise returnedPaise status allocatedAt issuedAt settledAt remarks history').lean(),
    AuditLog.find({ project: pid }).sort({ at: -1 }).limit(300).select('user role action entity reason at').lean(),
  ]);
  const userIds = new Set<string>();
  for (const s of subs) userIds.add(String(s.assignee));
  for (const b of billRows) for (const u of [b.user, b.approvedBy, b.rejectedBy]) if (u) userIds.add(String(u));
  for (const c of cash) { userIds.add(String(c.user)); for (const h of c.history ?? []) if (h.by) userIds.add(String(h.by)); }
  for (const a of audit) userIds.add(String(a.user));
  const users = await User.find({ _id: { $in: [...userIds] } }).select('name').lean();
  const nameOf = new Map(users.map((u) => [String(u._id), u.name as string]));
  const nm = (id: unknown) => (id ? nameOf.get(String(id)) ?? null : null);
  return {
    shops: subs.map((s) => ({
      id: String(s._id), siteId: String(s.site),
      // Final report PDFs built on the phone, newest version first (each version keeps its own PDF).
      reports: [...(s.reports ?? [])].sort((a, b) => b.versionNo - a.versionNo || +new Date(b.createdAt ?? 0) - +new Date(a.createdAt ?? 0))
        .map((r) => ({ id: String(r._id), versionNo: r.versionNo, scope: r.scope, lang: r.lang ?? 'en', size: r.file?.size ?? 0, at: r.createdAt ?? null })), status: s.status, channel: s.channel ?? null, assignee: nm(s.assignee), version: s.currentVersion ?? 0,
      submittedAt: s.submittedAt ?? null, approvedAt: s.finalApprovedAt ?? null, units: (s.summary as { units?: number } | undefined)?.units ?? 0,
    })),
    bills: billRows.map((b) => {
      const cur = (b.versions ?? []).find((x) => x.version === b.currentVersion) ?? b.versions?.[b.versions.length - 1];
      return {
        id: String(b._id), billNo: b.billNo, userId: String(b.user), person: nm(b.user), status: b.status, amount: rs(b.amountPaise),
        versions: b.versions?.length ?? 1, description: cur?.description ?? '', files: cur?.files?.length ?? 0, submittedAt: b.submittedAt,
        approvedBy: nm(b.approvedBy), approvedAt: b.approvedAt ?? null, rejectedBy: nm(b.rejectedBy), rejectedAt: b.rejectedAt ?? null,
        rejectionReason: b.rejectionReason ?? null, settledAt: b.settledAt ?? null,
      };
    }),
    suspense: cash.map((c) => ({
      id: String(c._id), userId: String(c.user), person: nm(c.user), area: c.legName ?? null, shops: c.shopCount, status: c.status,
      estimated: rs(c.estimatedPaise), allocated: rs(c.amountPaise), issued: rs(c.issuedPaise), settled: rs(c.settledPaise), returned: rs(c.returnedPaise),
      balance: r2(rs(c.issuedPaise) - rs(c.settledPaise) - rs(c.returnedPaise)), remarks: c.remarks ?? null,
      history: (c.history ?? []).map((h) => ({ at: h.at, action: h.action, by: nm(h.by), note: h.note ?? null })),
    })),
    activity: audit.map((a) => ({ id: String(a._id), at: a.at, user: nm(a.user), role: a.role ?? null, action: a.action, entity: a.entity, reason: a.reason ?? null })),
  };
}

/** Opens a stored file (rate card PDF, recce report PDF) from the storage it was saved in. Private stream, never a public link. */
async function streamOf(file: { key?: string | null; storage?: string | null; name?: string | null; size?: number | null } | null | undefined, fallback: string, disposition: Disposition) {
  if (!file?.key || !file.storage) throw AppError.notFound('File not found');
  const stream = await getStorageFor(file.storage as StorageType).stream(file.key);
  return { stream, header: contentDisposition(disposition, path.basename(file.name ?? fallback)), size: file.size ?? undefined };
}

/**
 * Mind map of one project (2026-12-14), read only: the Client Servicing side (order, assign type, contacts, request
 * email, codes, hand-over to Operations), the project dates and people, the plan schedule, who holds which shops on the
 * phone (and since when), cash returns and allowance mails. Plan lines, money, bills and shops come from trackingProject /
 * trackingRecords; nothing here is a second count of them.
 */
export async function trackingFlow(projectId: string) {
  if (!Types.ObjectId.isValid(projectId)) throw AppError.notFound('Project not found');
  const pid = new Types.ObjectId(projectId);
  const p = await Project.findOne({ _id: pid, deletedAt: null })
    .select('code name campaign status statusReason estimationCode startDate targetDate createdAt createdBy assignedTo assignedAt assignedBy salesOrder siteCount originName')
    .lean() as unknown as Record<string, unknown> & { _id: Types.ObjectId; salesOrder?: Types.ObjectId | null };
  if (!p) throw AppError.notFound('Project not found');
  const [o, plan, holders, returns, allowances, firstSub] = await Promise.all([
    p.salesOrder
      ? SalesOrder.findById(p.salesOrder).select('orderNo createdAt createdBy clientDetails handoverType orderContacts soContacts declaredShopTotal shopList.fileName shopList.total handoverDocumentsArray.kind handoverMessagesArray._id salesprofile.kind salesprofile.to salesprofile.cc salesprofile.subject salesprofile.status salesprofile.error salesprofile.requestId salesprofile.sentAt salesprofile.createdAt salesprofile.rateCardRevision salesprofile.attachments.name recce').lean()
      : null,
    CostPlan.findOne({ project: pid }).select('status schedule originName assignedAt updatedAt').lean(),
    Site.aggregate<{ _id: { user: Types.ObjectId | null; channel: string | null; vendor: Types.ObjectId | null }; shops: number; first: Date | null; last: Date | null }>([
      { $match: { project: pid, deletedAt: null } },
      { $group: { _id: { user: '$assignedTo', channel: '$channel', vendor: '$vendor' }, shops: { $sum: 1 }, first: { $min: '$assignedToAt' }, last: { $max: '$assignedToAt' } } },
    ]),
    RecceReturn.find({ project: pid }).sort({ submittedAt: -1 }).select('user status amountPaise submittedAt approvedAt rejectionReason').lean(),
    InhouseAllowanceRequest.find({ project: pid }).sort({ createdAt: -1 }).select('requestId mailRequestId user userName totalAmount status source rows sentAt error createdAt').lean(),
    RecceSubmission.findOne({ project: pid, submittedAt: { $ne: null } }).sort({ submittedAt: 1 }).select('submittedAt').lean(),
  ]);
  const ord = o as unknown as (Record<string, unknown> & { recce?: Record<string, unknown> | null; clientDetails?: Record<string, unknown>[]; salesprofile?: Record<string, unknown>[]; handoverDocumentsArray?: { kind: string }[]; handoverMessagesArray?: unknown[]; orderContacts?: never[]; soContacts?: Record<string, unknown>[]; shopList?: { fileName?: string; total?: number } | null }) | null;
  const rc = ord?.recce ?? null;
  const client = ord?.clientDetails?.length ? ord.clientDetails[ord.clientDetails.length - 1]! : null;
  const ids = new Set<string>();
  const add = (x: unknown) => { if (x) ids.add(String(x)); };
  [p.createdBy, p.assignedTo, p.assignedBy, ord?.createdBy, rc?.assignee, rc?.assignedBy, rc?.codesSavedBy, rc?.handoverDoneBy, rc?.rateCardDoneBy].forEach(add);
  holders.forEach((h) => add(h._id.user));
  returns.forEach((r) => add(r.user));
  const users = await User.find({ _id: { $in: [...ids] } }).select('name role').lean();
  const nm = (x: unknown) => (x ? users.find((u) => String(u._id) === String(x))?.name ?? null : null);
  const at = (x: unknown) => (x instanceof Date ? x.toISOString() : x ? String(x) : null);
  const mails = (ord?.salesprofile ?? []).filter((m) => String(m.kind).endsWith('CODE_REQUEST'));
  const schedule = (plan as { schedule?: { start?: string; end?: string } | null } | null)?.schedule ?? null;
  return {
    project: {
      id: String(p._id), code: p.code, name: p.name, campaign: p.campaign ?? null, status: p.status, statusReason: p.statusReason ?? null,
      estimationCode: p.estimationCode ?? (rc?.estimationCode as string | undefined) ?? null, shops: p.siteCount ?? 0, origin: (plan as { originName?: string } | null)?.originName ?? p.originName ?? null,
      createdAt: at(p.createdAt), createdBy: nm(p.createdBy), operations: nm(p.assignedTo), assignedAt: at(p.assignedAt), assignedBy: nm(p.assignedBy),
      plannedStart: schedule?.start ?? at(p.startDate), plannedEnd: schedule?.end ?? at(p.targetDate),
      actualStart: at(holders.reduce<Date | null>((a, h) => (h.first && (!a || h.first < a) ? h.first : a), null)) ?? at(firstSub?.submittedAt),
      planStatus: plan?.status ?? null,
    },
    order: ord && {
      orderNo: ord.orderNo, createdAt: at(ord.createdAt), createdBy: nm(ord.createdBy),
      client: client && { name: client.name ?? null, clientId: client.zohoCustomerNo ?? rc?.clientId ?? null, email: client.email ?? null, phone: client.phone ?? null, address: [client.address, client.city, client.state].filter(Boolean).join(', ') + (client.pincode ? ` - ${client.pincode}` : '') },
      handoverType: ord.handoverType ?? null,
      contacts: contactPersonsOf(client as never, { orderContacts: ord.orderContacts }).map((k) => ({ name: k.name ?? '', designation: k.designation ?? null, phone: k.phone ?? null, email: k.email ?? null, isPrimary: !!k.isPrimary })),
      poc: (ord.soContacts ?? []).map((k) => ({ name: String(k.name ?? ''), designation: (k.designation as string) ?? null, phone: (k.phone as string) ?? null, email: (k.email as string) ?? null, isPrimary: !!k.isPrimary })),
      shopList: { file: ord.shopList?.fileName ?? null, total: ord.shopList?.total ?? (ord.declaredShopTotal as number | null) ?? null },
      documents: (ord.handoverDocumentsArray ?? []).length, messages: (ord.handoverMessagesArray ?? []).length,
      handoverDoneAt: at(rc?.handoverDoneAt), handoverDoneBy: nm(rc?.handoverDoneBy),
      rateCard: { required: !!rc?.rateCardRequired, choice: (rc?.rateCardChoice as string) ?? null, revision: (rc?.rateCardRevision as number) ?? null, doneAt: at(rc?.rateCardDoneAt), doneBy: nm(rc?.rateCardDoneBy) },
      emails: mails.map((m) => ({ kind: m.kind, requestId: m.requestId ?? null, status: m.status, error: m.error ?? null, subject: m.subject ?? null, to: (m.to as string[]) ?? [], cc: (m.cc as string[]) ?? [], at: at(m.sentAt ?? m.createdAt), rateCard: (m.rateCardRevision as number) ?? null, attachments: ((m.attachments as { name?: string }[]) ?? []).map((a) => a.name ?? 'File') })),
      codes: { projectCode: (rc?.projectCode as string) ?? null, estimationCode: (rc?.estimationCode as string) ?? null, clientId: (rc?.clientId as string) ?? client?.zohoCustomerNo ?? null, savedAt: at(rc?.codesSavedAt), savedBy: nm(rc?.codesSavedBy) },
      assign: { to: nm(rc?.assignee), by: nm(rc?.assignedBy), at: at(rc?.assignedAt), note: (rc?.note as string) ?? null },
    },
    mobile: holders.filter((h) => h._id.user).map((h) => ({ userId: String(h._id.user), name: nm(h._id.user), channel: h._id.channel, vendorId: h._id.vendor ? String(h._id.vendor) : null, shops: h.shops, firstAt: at(h.first), lastAt: at(h.last) })),
    unassigned: holders.filter((h) => !h._id.user).reduce((n, h) => n + h.shops, 0),
    returns: returns.map((r) => ({ id: String(r._id), userId: String(r.user), person: nm(r.user), status: r.status, amount: rs(r.amountPaise), submittedAt: at(r.submittedAt), approvedAt: at(r.approvedAt), rejectionReason: r.rejectionReason ?? null })),
    allowances: allowances.map((a) => ({ id: String(a._id), requestId: a.mailRequestId ?? a.requestId, userId: String(a.user), person: a.userName ?? null, amount: a.totalAmount, status: a.status, source: (a as { source?: string }).source ?? 'MANUAL', rows: (a.rows ?? []).map((r) => ({ from: r.fromDate, to: r.toDate, description: r.description, days: r.days, perDay: r.perDay, amount: r.amount })), sentAt: at(a.sentAt ?? a.createdAt), error: a.error ?? null })),
  };
}

type RateCardFlow = { rateCardRequired?: boolean | null; rateCardChoice?: string | null; rateCardRevision?: number | null; rateCardDoneAt?: Date | null } | null | undefined;
type RevisionDoc = { revision: number; quotationRef: string; clientName: string; clientAddress?: string | null; contact?: { name?: string | null; designation?: string | null; phone?: string | null; email?: string | null } | null; quotationDate: Date; subject: string; items?: { particulars: string; specifications?: string | null; unit: string; masterRate?: number | null; quotedRate: number; overrideReason?: string | null }[]; terms?: string | null; changes?: { field?: string | null; oldValue?: unknown; newValue?: unknown; changeType?: string | null; reason?: string | null }[]; pdf?: { key?: string | null; storage?: string | null; name?: string | null; size?: number | null } | null; createdAt?: Date | null };
async function orderOf(projectId: string) {
  if (!Types.ObjectId.isValid(projectId)) throw AppError.notFound('Project not found');
  const p = await Project.findOne({ _id: projectId, deletedAt: null }).select('salesOrder').lean();
  if (!p) throw AppError.notFound('Project not found');
  const salesOrder = (p as { salesOrder?: Types.ObjectId | null }).salesOrder;
  if (!salesOrder) return null;
  return SalesOrder.findById(salesOrder).select('rateCardArray recce.rateCardRequired recce.rateCardChoice recce.rateCardRevision recce.rateCardDoneAt').lean();
}

/**
 * The project's rate card: the one Client Servicing made in the order's Rate Card step and sent to Operations with the
 * request email (INCLUDED), plus every revision. SKIPPED: Client Servicing skipped it. NONE: no rate card for this project.
 */
export async function trackingRateCard(projectId: string) {
  const o = await orderOf(projectId);
  const r = (o as { recce?: RateCardFlow } | null)?.recce;
  const choice = (r?.rateCardChoice as 'INCLUDED' | 'SKIPPED' | null | undefined) ?? (r?.rateCardDoneAt ? 'INCLUDED' : null);
  const revs = [...(((o as { rateCardArray?: RevisionDoc[] } | null)?.rateCardArray) ?? [])].sort((a, b) => b.revision - a.revision);
  const latest = revs[0]?.revision ?? null;
  const included = choice === 'INCLUDED' ? (r?.rateCardRevision ?? latest) : null;
  return {
    state: revs.length ? 'READY' : choice === 'SKIPPED' ? 'SKIPPED' : 'NONE',
    required: !!r?.rateCardRequired, choice: choice ?? null, doneAt: r?.rateCardDoneAt ?? null,
    includedRevision: included, latestRevision: latest,
    revisions: revs.map((x) => ({
      revision: x.revision, label: revisionLabel(x.revision), quotationRef: x.quotationRef, clientName: x.clientName, clientAddress: x.clientAddress ?? null,
      contact: x.contact ?? null, quotationDate: x.quotationDate, subject: x.subject, createdAt: x.createdAt ?? null,
      items: (x.items ?? []).map((i) => ({ particulars: i.particulars, specifications: i.specifications ?? null, unit: i.unit, masterRate: i.masterRate ?? null, quotedRate: i.quotedRate, overrideReason: i.overrideReason ?? null })),
      // Terms are stored as sanitized HTML; the tracking page shows them as plain text.
      terms: x.terms ? x.terms.replace(/<br\s*\/?>|<\/(p|li|div)>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\n{3,}/g, '\n\n').trim() : null,
      changes: (x.changes ?? []).map((c) => ({ field: c.field ?? null, oldValue: c.oldValue ?? null, newValue: c.newValue ?? null, changeType: c.changeType ?? null, reason: c.reason ?? null })),
      hasPdf: !!x.pdf?.key,
    })),
  };
}

/** One rate card revision's PDF. */
export async function trackingRateCardPdf(projectId: string, revision: number, disposition: Disposition) {
  const o = await orderOf(projectId);
  const rev = ((o as { rateCardArray?: RevisionDoc[] } | null)?.rateCardArray ?? []).find((x) => x.revision === revision);
  if (!rev) throw AppError.notFound('Rate card not found');
  return streamOf(rev.pdf, `rate-card-${revisionLabel(revision)}.pdf`, disposition);
}

/** One shop's final report PDF (built on the recce phone) of one version. */
export async function trackingReportFile(projectId: string, submissionId: string, reportId: string, disposition: Disposition) {
  if (![projectId, submissionId, reportId].every((x) => Types.ObjectId.isValid(x))) throw AppError.notFound('Report not found');
  const sub = await RecceSubmission.findOne({ _id: submissionId, project: projectId }).select('reports').lean();
  const r = (sub?.reports ?? []).find((x) => String(x._id) === reportId);
  if (!r) throw AppError.notFound('Report not found');
  return streamOf(r.file, 'report.pdf', disposition);
}
