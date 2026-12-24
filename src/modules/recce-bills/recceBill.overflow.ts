import { Types } from 'mongoose';
import { AppError } from '../../common/errors';
import type { Actor } from '../../common/query';
import { recordAudit } from '../audit/audit.service';
import { Suspense } from '../suspense/suspense.model';
import { settleFromBill, toRupees } from '../suspense/suspense.service';
import { OPEN_BILL_STATUSES, RecceBill } from './recceBill.model';
import { TravelRecord } from '../travel/travel.model';

/**
 * Recce bill overflow (2026-12-19). A bill is paid, in this order, from:
 *   1. the cash already released to the person (issued - settled - returned)  -> settled at CMD's approval as before;
 *   2. the allocation not released yet ("pending release")                    -> ADJUST: taken off the pending release when
 *      Operations releases it (the person then gets the pending amount less this);
 *   3. beyond the whole allocation                                             -> PAY: paid to the person's account. 2026-12-20: CMD's
 *      approval only approves it; Operations release it ("Release overflow amount"), which marks it paid ("Paid overflow").
 * Open bills show the split they would get now (oldest first); approved bills show the split stored at CMD's approval.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */
type Row = any;

export interface Split { within: number; adjust: number; pay: number }
export interface MoneyState { cash: number; pending: number }

const key = (projectId: unknown, userId: unknown) => `${String(projectId)}#${String(userId)}`;

/** Approved ADJUST amounts not taken off a release yet (paise), per project#user. */
async function unadjusted(filter: Record<string, unknown>) {
  const rows = await RecceBill.find({ ...filter, status: 'SETTLED', adjustPaise: { $gt: 0 }, adjustedAt: null }).select('project user adjustPaise adjustDonePaise').lean<Row[]>();
  const m = new Map<string, number>();
  // 2026-12-20: only what is still to take off (a bill may be partly taken off an earlier release).
  for (const r of rows) m.set(key(r.project, r.user), (m.get(key(r.project, r.user)) ?? 0) + Math.max(0, r.adjustPaise - (r.adjustDonePaise ?? 0)));
  // 2026-12-24 (Stage E): CMD-approved petrol paid from the pending release counts the same way.
  for (const r of await petrolAdjustOpen(filter)) m.set(key(r.project, r.user), (m.get(key(r.project, r.user)) ?? 0) + Math.max(0, r.approval.adjustPaise - (r.approval.adjustDonePaise ?? 0)));
  return m;
}

/** 2026-12-24: CMD-approved petrol claims with a pending-release part not settled yet. */
function petrolAdjustOpen(filter: Record<string, unknown>) {
  return TravelRecord.find({ ...filter, 'approval.stage': 'APPROVED', 'approval.adjustPaise': { $gt: 0 }, 'approval.adjustedAt': null }).select('project user approval').lean<Row[]>();
}

/** Released cash still free and allocation not released yet (less the approved adjustments), per project#user (paise). */
async function states(filter: Record<string, unknown>) {
  const [rows, adj] = await Promise.all([
    Suspense.find({ ...filter, status: { $ne: 'CANCELLED' } }).select('project user status amountPaise issuedPaise settledPaise returnedPaise').lean<Row[]>(),
    unadjusted(filter),
  ]);
  const m = new Map<string, MoneyState & { allocation: number; issued: number }>();
  for (const r of rows) {
    const k = key(r.project, r.user);
    const s = m.get(k) ?? { cash: 0, pending: 0, allocation: 0, issued: 0 };
    if (r.status === 'ISSUED') s.cash += Math.max(0, r.issuedPaise - r.settledPaise - r.returnedPaise);
    if (r.status !== 'PENDING_ISSUE') s.pending += Math.max(0, r.amountPaise - r.issuedPaise);
    s.allocation += r.amountPaise;
    s.issued += r.status === 'PENDING_ISSUE' ? 0 : r.issuedPaise;
    m.set(k, s);
  }
  for (const [k, a] of adj) {
    const s = m.get(k) ?? { cash: 0, pending: 0, allocation: 0, issued: 0 };
    s.pending = Math.max(0, s.pending - a);
    m.set(k, s);
  }
  return m;
}

/** Splits an amount over the state (and uses it up). */
export function splitOf(paise: number, s: MoneyState): Split {
  const within = Math.min(paise, s.cash);
  s.cash -= within;
  const adjust = Math.min(paise - within, s.pending);
  s.pending -= adjust;
  return { within, adjust, pay: paise - within - adjust };
}

/** The split for one person's bill right now (CMD approval). */
export async function stateOf(userId: string, projectId: string): Promise<MoneyState> {
  const s = (await states({ user: new Types.ObjectId(userId), project: new Types.ObjectId(projectId) })).get(key(projectId, userId));
  return { cash: s?.cash ?? 0, pending: s?.pending ?? 0 };
}

export interface BillOverflow { adjust: number; pay: number; adjustedAt: Date | null; paidAt: Date | null; predicted: boolean }

/**
 * Overflow of each bill (rupees), by bill id. Approved: stored at CMD's approval. Open: what it would be now, oldest open bill
 * first over the person's free cash and pending release. Rejected: none.
 */
export async function overflowOf(bills: Row[]): Promise<Map<string, BillOverflow>> {
  const out = new Map<string, BillOverflow>();
  for (const b of bills) {
    if ((b.adjustPaise ?? 0) > 0 || (b.payPaise ?? 0) > 0) out.set(String(b._id), { adjust: toRupees(b.adjustPaise ?? 0), pay: toRupees(b.payPaise ?? 0), adjustedAt: b.adjustedAt ?? null, paidAt: b.paidAt ?? null, predicted: false });
  }
  const pairs = [...new Set(bills.filter((b) => OPEN_BILL_STATUSES.includes(b.status)).map((b) => key(b.project, b.user)))];
  if (!pairs.length) return out;
  const or = pairs.map((p) => { const [project, user] = p.split('#'); return { project: new Types.ObjectId(project), user: new Types.ObjectId(user) }; });
  const [st, open] = await Promise.all([
    states({ $or: or }),
    RecceBill.find({ $or: or, status: { $in: OPEN_BILL_STATUSES } }).sort({ submittedAt: 1, billNo: 1 }).select('project user amountPaise').lean<Row[]>(),
  ]);
  for (const b of open) {
    const s = st.get(key(b.project, b.user)) ?? { cash: 0, pending: 0, allocation: 0, issued: 0 };
    st.set(key(b.project, b.user), s);
    const x = splitOf(b.amountPaise, s);
    if (x.adjust + x.pay > 0) out.set(String(b._id), { adjust: toRupees(x.adjust), pay: toRupees(x.pay), adjustedAt: null, paidAt: null, predicted: true });
  }
  return out;
}

/** Money of a project (one person when given) for the Recce Bills tiles: allocation, pending release and the overflow totals. */
export async function overflowMoney(projectId: string, userId?: string) {
  const filter: Record<string, unknown> = { project: new Types.ObjectId(projectId), ...(userId ? { user: new Types.ObjectId(userId) } : {}) };
  const [st, bills] = await Promise.all([
    states(filter),
    RecceBill.find({ ...filter, status: { $in: [...OPEN_BILL_STATUSES, 'SETTLED'] } }).select('project user status amountPaise adjustPaise payPaise adjustedAt paidAt submittedAt billNo').lean<Row[]>(),
  ]);
  const of = await overflowOf(bills);
  let allocation = 0; let issued = 0;
  for (const s of st.values()) { allocation += s.allocation; issued += s.issued; }
  const t = { waiting: 0, adjustPending: 0, adjusted: 0, paid: 0, payApproved: 0, count: 0 };
  for (const b of bills) {
    const o = of.get(String(b._id));
    if (!o) continue;
    t.count += 1;
    if (o.predicted) t.waiting += o.adjust + o.pay;
    else { if (o.adjust) { if (o.adjustedAt) t.adjusted += o.adjust; else t.adjustPending += o.adjust; } if (o.paidAt) t.paid += o.pay; else t.payApproved += o.pay; }
  }
  // 2026-12-24 (Stage E): CMD-approved petrol (from the pending release / above the allocation) in the same totals, and on its own.
  const petrol = { adjust: 0, pay: 0, paid: 0, within: 0 };
  for (const r of await TravelRecord.find({ ...filter, 'approval.stage': 'APPROVED' }).select('approval').lean<Row[]>()) {
    const a = r.approval ?? {};
    const adj = toRupees(a.adjustPaise ?? 0), pay = toRupees(a.payPaise ?? 0);
    petrol.within += toRupees(a.withinPaise ?? 0); petrol.adjust += adj; petrol.pay += pay;
    if (adj) { t.count += 1; if (a.adjustedAt) t.adjusted += adj; else t.adjustPending += adj; }
    if (pay) { if (!adj) t.count += 1; if (a.paidAt) { t.paid += pay; petrol.paid += pay; } else t.payApproved += pay; }
  }
  return {
    petrol,
    allocation: toRupees(allocation), released: toRupees(issued), pendingRelease: toRupees(Math.max(0, allocation - issued)),
    overflow: { count: t.count, waiting: t.waiting, adjustPending: t.adjustPending, adjusted: t.adjusted, paid: t.paid, payApproved: t.payApproved },
  };
}

/**
 * Pending releases of a project (one person when given) for the "Release pending amount" button: ready only when the first release
 * is fully covered by approved bills / returns and no bill of the person is still waiting. Net = balance less approved adjustments.
 */
export async function pendingReleases(projectId: string, userId?: string) {
  const filter: Record<string, unknown> = { project: new Types.ObjectId(projectId), ...(userId ? { user: new Types.ObjectId(userId) } : {}) };
  const rows = await Suspense.find({ ...filter, auto: true, status: { $in: ['ISSUED', 'SETTLED'] }, $expr: { $lt: ['$issuedPaise', '$amountPaise'] } }).sort({ allocatedAt: 1 }).lean<Row[]>();
  if (!rows.length) return [];
  const [adj, openBills] = await Promise.all([
    unadjusted(filter),
    RecceBill.aggregate<{ _id: Types.ObjectId; n: number }>([{ $match: { ...filter, status: { $in: OPEN_BILL_STATUSES } } }, { $group: { _id: '$user', n: { $sum: 1 } } }]),
  ]);
  const open = new Map(openBills.map((x) => [String(x._id), x.n]));
  // 2026-12-20: a person with two or more rows (areas): the adjustment is shared out oldest row first, never counted twice.
  const left = new Map(adj);
  return rows.map((r) => {
    const used = r.settledPaise + r.returnedPaise;
    const balance = r.amountPaise - r.issuedPaise;
    const k = key(r.project, r.user);
    const adjust = Math.min(balance, left.get(k) ?? 0);
    left.set(k, (left.get(k) ?? 0) - adjust);
    const waiting = open.get(String(r.user)) ?? 0;
    return {
      id: String(r._id), userId: String(r.user), area: r.legName ?? r.legKey,
      allocation: toRupees(r.amountPaise), firstRelease: toRupees(r.issuedPaise), approvedUsed: toRupees(used), balance: toRupees(balance),
      // 2026-12-24: the overflow inside the allocation is the person's own money already spent: it is paid back with the
      // balance, never cut from it (net = the whole balance; adjust = the part of it that reimburses that overflow).
      adjust: toRupees(adjust), net: toRupees(balance), openBills: waiting,
      // 2026-12-21: each location on its own: its first release is covered by approved bills and nothing still waits (Operations release one or all).
      ready: r.issuedPaise - used <= 0 && waiting === 0,
      needMore: toRupees(Math.max(0, r.issuedPaise - used)),
    };
  });
}

/**
 * After the balance is released: the approved ADJUST amounts of the person on that project are settled against it (oldest first),
 * so the person's free cash is the balance less what was already spent. Returns the amount settled (paise).
 */
export async function settleAdjustments(userId: string, projectId: string, maxPaise: number, actor: Actor) {
  const bills = await RecceBill.find({ user: userId, project: projectId, status: 'SETTLED', adjustPaise: { $gt: 0 }, adjustedAt: null }).sort({ approvedAt: 1, _id: 1 });
  let done = 0;
  for (const b of bills) {
    if (done >= maxPaise) break;
    // 2026-12-20: a bill larger than what is left of this release is taken off in part; the rest waits for the next release.
    const before = (b.get('adjustDonePaise') as number | undefined) ?? 0;
    const paise = Math.min((b.get('adjustPaise') as number) - before, maxPaise - done);
    if (paise <= 0) continue;
    const full = before + paise >= (b.get('adjustPaise') as number);
    try {
      const parts = await settleFromBill({ userId, projectId, paise, ref: `${b.billNo}-adjust${before ? `-${before}` : ''}`, actor });
      const now = new Date();
      await RecceBill.updateOne(
        { _id: b._id, adjustedAt: null, adjustDonePaise: before ? before : { $in: [null, 0] } },
        { $set: { adjustDonePaise: before + paise, ...(full ? { adjustedAt: now } : {}) }, $push: { settlement: { $each: parts }, events: { at: now, by: actor.id, action: 'OVERFLOW_ADJUSTED', amountPaise: paise } }, $inc: { rev: 1 } },
      );
      done += paise;
    } catch (e) {
      console.error('overflow adjustment failed', { bill: b.billNo }, e);
      break;
    }
  }
  // 2026-12-24 (Stage E): then the CMD-approved petrol paid from the pending release, oldest first.
  const petrol = await TravelRecord.find({ user: userId, project: projectId, 'approval.stage': 'APPROVED', 'approval.adjustPaise': { $gt: 0 }, 'approval.adjustedAt': null }).sort({ 'approval.cmdAt': 1, _id: 1 });
  for (const r of petrol) {
    if (done >= maxPaise) break;
    const total = (r.get('approval.adjustPaise') as number) ?? 0;
    const before = (r.get('approval.adjustDonePaise') as number | undefined) ?? 0;
    const paise = Math.min(total - before, maxPaise - done);
    if (paise <= 0) continue;
    try {
      const parts = await settleFromBill({ userId, projectId, paise, ref: `PETROL-${String(r._id)}-adjust${before ? `-${before}` : ''}`, actor });
      const now = new Date();
      await TravelRecord.updateOne(
        { _id: r._id, 'approval.adjustedAt': null },
        { $set: { 'approval.adjustDonePaise': before + paise, ...(before + paise >= total ? { 'approval.adjustedAt': now } : {}) }, $push: { 'approval.settlement': { $each: parts }, history: { $each: [{ at: now, by: new Types.ObjectId(actor.id), role: actor.role, action: 'PETROL_ADJUSTED', amountPaise: paise }], $slice: -300 } }, $inc: { rev: 1 } },
      );
      done += paise;
    } catch (e) {
      console.error('petrol adjustment failed', { record: String(r._id) }, e);
      break;
    }
  }
  return done;
}

/**
 * 2026-12-20: CMD-approved overflow above the allocation (PAY) not released yet, person by person, for the
 * "Release overflow amount" modal: allocation, issued, approved bills and the bills carrying the overflow.
 */
export async function overflowPayouts(projectId: string, userId?: string) {
  const filter: Record<string, unknown> = { project: new Types.ObjectId(projectId), ...(userId ? { user: new Types.ObjectId(userId) } : {}) };
  const bills = await RecceBill.find({ ...filter, status: 'SETTLED', payPaise: { $gt: 0 }, paidAt: null }).sort({ approvedAt: 1, _id: 1 }).select('user billNo amountPaise payPaise approvedAt').lean<Row[]>();
  // 2026-12-24 (Stage E): CMD-approved petrol above the allocation, shown as one more line of the person.
  const petrol = await TravelRecord.find({ ...filter, 'approval.stage': 'APPROVED', 'approval.payPaise': { $gt: 0 }, 'approval.paidAt': null }).select('user review approval').lean<Row[]>();
  for (const r of petrol) bills.push({ _id: r._id, user: r.user, billNo: 'Petrol claim', amountPaise: r.review?.verifiedAmountPaise ?? r.approval.payPaise, payPaise: r.approval.payPaise, approvedAt: r.approval.cmdAt ?? null, petrol: true });
  if (!bills.length) return [];
  const [st, approved] = await Promise.all([
    states(filter),
    RecceBill.aggregate<{ _id: Types.ObjectId; paise: number; n: number }>([{ $match: { ...filter, status: 'SETTLED' } }, { $group: { _id: '$user', paise: { $sum: '$amountPaise' }, n: { $sum: 1 } } }]),
  ]);
  const ok = new Map(approved.map((a) => [String(a._id), a]));
  const by = new Map<string, Row[]>();
  for (const b of bills) by.set(String(b.user), [...(by.get(String(b.user)) ?? []), b]);
  return [...by.entries()].map(([uid, list]) => {
    const s = st.get(key(projectId, uid));
    const pay = list.reduce((n: number, b: Row) => n + b.payPaise, 0);
    return {
      userId: uid, allocation: toRupees(s?.allocation ?? 0), issued: toRupees(s?.issued ?? 0),
      approvedBills: toRupees(ok.get(uid)?.paise ?? 0), approvedCount: ok.get(uid)?.n ?? 0, overflow: toRupees(pay),
      bills: list.map((b: Row) => ({ id: String(b._id), billNo: b.billNo, amount: toRupees(b.amountPaise), overflow: toRupees(b.payPaise), approvedAt: b.approvedAt ?? null, ...(b.petrol ? { petrol: true } : {}) })),
    };
  });
}

/** 2026-12-20: Operations release the CMD-approved overflow of one person: each bill is marked paid. Accounts mail: content to come. */
export async function releaseOverflow(projectId: string, userId: string, actor: Actor) {
  const bills = await RecceBill.find({ project: projectId, user: userId, status: 'SETTLED', payPaise: { $gt: 0 }, paidAt: null }).select('billNo payPaise');
  const petrol = await TravelRecord.find({ project: projectId, user: userId, 'approval.stage': 'APPROVED', 'approval.payPaise': { $gt: 0 }, 'approval.paidAt': null }).select('approval');
  if (!bills.length && !petrol.length) throw AppError.conflict('No approved overflow is waiting for this person');
  const now = new Date();
  let paise = 0; const released: string[] = [];
  // 2026-12-24 (Stage E): the petrol overflow is released with the bills.
  for (const r of petrol) {
    const pay = r.get('approval.payPaise') as number;
    const res = await TravelRecord.updateOne(
      { _id: r._id, 'approval.paidAt': null },
      { $set: { 'approval.paidAt': now, 'approval.paidBy': new Types.ObjectId(actor.id) }, $push: { history: { $each: [{ at: now, by: new Types.ObjectId(actor.id), role: actor.role, action: 'PETROL_OVERFLOW_PAID', amountPaise: pay }], $slice: -300 } }, $inc: { rev: 1 } },
    );
    if (res.modifiedCount) { paise += pay; released.push('Petrol claim'); }
  }
  for (const b of bills) {
    const res = await RecceBill.updateOne(
      { _id: b._id, paidAt: null },
      { $set: { paidAt: now, paidBy: actor.id }, $push: { events: { at: now, by: actor.id, action: 'OVERFLOW_PAID', amountPaise: b.get('payPaise') } }, $inc: { rev: 1 } },
    );
    if (res.modifiedCount) { paise += b.get('payPaise') as number; released.push(b.billNo); }
  }
  if (!released.length) throw AppError.conflict('This overflow was just released');
  await recordAudit({ actor, action: 'RECCE_OVERFLOW_RELEASE', entity: bills.length ? 'RecceBill' : 'TravelRecord', entityId: (bills[0] ?? petrol[0])!._id, project: projectId, reason: `Overflow ₹${toRupees(paise)} released (${released.join(', ')})` });
  return { released: toRupees(paise), bills: released, mail: { sent: 0, pending: true as const } };
}
