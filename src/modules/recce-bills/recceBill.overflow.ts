import { Types } from 'mongoose';
import type { Actor } from '../../common/query';
import { Suspense } from '../suspense/suspense.model';
import { settleFromBill, toRupees } from '../suspense/suspense.service';
import { OPEN_BILL_STATUSES, RecceBill } from './recceBill.model';

/**
 * Recce bill overflow (2026-12-19). A bill is paid, in this order, from:
 *   1. the cash already released to the person (issued - settled - returned)  -> settled at CMD's approval as before;
 *   2. the allocation not released yet ("pending release")                    -> ADJUST: taken off the pending release when
 *      Operations releases it (the person then gets the pending amount less this);
 *   3. beyond the whole allocation                                             -> PAY: paid to the person's account; CMD's
 *      approval marks it paid ("Paid overflow"), kept apart from the allocation.
 * Open bills show the split they would get now (oldest first); approved bills show the split stored at CMD's approval.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */
type Row = any;

export interface Split { within: number; adjust: number; pay: number }
export interface MoneyState { cash: number; pending: number }

const key = (projectId: unknown, userId: unknown) => `${String(projectId)}#${String(userId)}`;

/** Approved ADJUST amounts not taken off a release yet (paise), per project#user. */
async function unadjusted(filter: Record<string, unknown>) {
  const rows = await RecceBill.find({ ...filter, status: 'SETTLED', adjustPaise: { $gt: 0 }, adjustedAt: null }).select('project user adjustPaise').lean<Row[]>();
  const m = new Map<string, number>();
  for (const r of rows) m.set(key(r.project, r.user), (m.get(key(r.project, r.user)) ?? 0) + r.adjustPaise);
  return m;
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
  const t = { waiting: 0, adjustPending: 0, adjusted: 0, paid: 0, count: 0 };
  for (const b of bills) {
    const o = of.get(String(b._id));
    if (!o) continue;
    t.count += 1;
    if (o.predicted) t.waiting += o.adjust + o.pay;
    else { if (o.adjust) { if (o.adjustedAt) t.adjusted += o.adjust; else t.adjustPending += o.adjust; } t.paid += o.pay; }
  }
  return {
    allocation: toRupees(allocation), released: toRupees(issued), pendingRelease: toRupees(Math.max(0, allocation - issued)),
    overflow: { count: t.count, waiting: t.waiting, adjustPending: t.adjustPending, adjusted: t.adjusted, paid: t.paid },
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
  return rows.map((r) => {
    const used = r.settledPaise + r.returnedPaise;
    const balance = r.amountPaise - r.issuedPaise;
    const adjust = Math.min(balance, adj.get(key(r.project, r.user)) ?? 0);
    const waiting = open.get(String(r.user)) ?? 0;
    return {
      id: String(r._id), userId: String(r.user), area: r.legName ?? r.legKey,
      allocation: toRupees(r.amountPaise), firstRelease: toRupees(r.issuedPaise), approvedUsed: toRupees(used), balance: toRupees(balance),
      adjust: toRupees(adjust), net: toRupees(balance - adjust), openBills: waiting,
      /** First release covered by approved bills / returns and nothing still waiting. */
      ready: used >= r.issuedPaise && waiting === 0,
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
    const paise = b.get('adjustPaise') as number;
    if (done + paise > maxPaise) break;
    try {
      const parts = await settleFromBill({ userId, projectId, paise, ref: `${b.billNo}-adjust`, actor });
      const now = new Date();
      await RecceBill.updateOne({ _id: b._id, adjustedAt: null }, { $set: { adjustedAt: now }, $push: { settlement: { $each: parts }, events: { at: now, by: actor.id, action: 'OVERFLOW_ADJUSTED', amountPaise: paise } }, $inc: { rev: 1 } });
      done += paise;
    } catch (e) {
      console.error('overflow adjustment failed', { bill: b.billNo }, e);
      break;
    }
  }
  return done;
}
