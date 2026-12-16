import { createHash } from 'node:crypto';
import { Types } from 'mongoose';
import { z } from 'zod';
import { AppError } from '../../common/errors';
import { assertNotCancelled } from '../../common/project-access';
import { objectId, type Actor } from '../../common/query';
import { recordAudit } from '../audit/audit.service';
import type { Role } from '../roles/roles';
import { clientNameOf } from '../clients/clientDetails';
import { getPolicy as getApprovalPolicy, needsCmd } from '../inhouse-approval/inhouseApproval.service';
import { notify } from '../notifications/notification.service';
import { Project } from '../projects/project.model';
import { RecceSubmission } from '../recce-review/recceReview.model';
import { Site } from '../sites/site.model';
import { Suspense } from '../suspense/suspense.model';
import { User } from '../users/user.model';
import { Vendor } from '../vendors/vendor.model';
import { calculateLeg } from './costing.calc';
import { CostPlan } from './costing.model';
import { autoAssignApproved, getPlan, getPolicy, legInput, legShopFilter, personTrip, ratesOf, requireProject, syncInhouseSuspense, tripContext, vendorKmForLeg, withLiveTravel, type LegDoc } from './costing.service';
import { PlanVersion, type ItemStatus, type PlanItem, type PlanItemFields } from './planVersion.model';
import { mailCmdApprovedSafe } from '../inhouse-allowance/inhouseAllowance.service';

/**
 * Recce plan approval by the Operation Head (and CMD for in-house amounts above the limit). Replaces the Finance special
 * approval for plans sent from 2026-12-09. Every send makes a version; see planVersion.model.ts.
 */

export const submitBody = z.object({
  justification: z.string().trim().max(1000).optional(),
  /** In-house areas: who does them. One person without siteIds = the whole area; several people = each with their own shops. */
  inhouse: z
    .array(z.object({ legKey: z.string().trim().min(1).max(80), userId: objectId, siteIds: z.array(objectId).max(3000).optional() }))
    .max(300)
    .default([]),
});

const decisionBase = {
  itemKey: z.string().trim().min(1).max(200),
  /** The version and the line the approver saw: a decision on an older version or a changed line is refused. */
  versionNo: z.number().int().min(1),
  fingerprint: z.string().trim().min(8).max(100),
  comment: z.string().trim().max(1000).optional(),
};
export const headBody = z
  .object({ ...decisionBase, decision: z.enum(['APPROVE', 'REJECT', 'CHANGE_VENDOR']), vendorId: objectId.optional(), suggestedVendorId: objectId.optional() })
  .refine((v) => v.decision !== 'REJECT' || (v.comment?.length ?? 0) >= 3, { path: ['comment'], message: 'Give the reason for rejecting' })
  .refine((v) => v.decision !== 'CHANGE_VENDOR' || !!v.vendorId, { path: ['vendorId'], message: 'Choose the vendor' });
export const cmdBody = z
  .object({ ...decisionBase, decision: z.enum(['APPROVE', 'REJECT']) })
  .refine((v) => v.decision !== 'REJECT' || (v.comment?.length ?? 0) >= 3, { path: ['comment'], message: 'Give the reason for rejecting' });

const r2 = (n: number) => Math.round(n * 100) / 100;
const PENDING: ItemStatus[] = ['PENDING_HEAD', 'PENDING_CMD'];
const fingerprintOf = (i: { kind: string; employee?: unknown; vendor?: unknown; siteIds: unknown[]; amount: number }) =>
  createHash('sha1').update(JSON.stringify([i.kind, String(i.employee ?? ''), String(i.vendor ?? ''), i.siteIds.map(String).sort(), r2(i.amount).toFixed(2)])).digest('hex').slice(0, 24);
const planStatusOf = (items: { status: string }[]) =>
  items.some((i) => PENDING.includes(i.status as ItemStatus)) ? 'APPROVAL_PENDING' : items.some((i) => i.status === 'REJECTED') ? 'REJECTED' : 'APPROVED';
const nameOf = async (id: string) => (await User.findById(id).select('name').lean())?.name ?? null;
const usersWithRole = async (role: Role) => (await User.find({ role, isActive: true, deletedAt: null }).select('_id').lean()).map((u) => u._id);

type NewItem = Omit<PlanItemFields, 'decisions' | 'status' | 'change' | 'carriedFrom' | 'fingerprint' | 'needsCmd'>;

/** The plan's areas as lines: one per vendor area, one per in-house person (shops split when several people share an area). */
async function buildItems(projectId: string, body: z.infer<typeof submitBody>) {
  const view = await getPlan(projectId);
  const legs = view.plan.legs as (LegDoc & { calc: ReturnType<typeof calculateLeg> })[];
  if (!legs.length) throw AppError.conflict('There are no areas in the plan yet');
  const open = legs.filter((l) => !l.channel);
  if (open.length) throw AppError.conflict(`Choose in-house or a vendor for: ${open.map((l) => l.name).join(', ')}`);
  const inhouseKeys = new Set(legs.filter((l) => l.channel === 'IN_HOUSE').map((l) => l.key));
  const stray = body.inhouse.find((e) => !inhouseKeys.has(e.legKey));
  if (stray) throw AppError.badRequest(`${stray.legKey} is not an in-house area of this plan`);

  const userIds = [...new Set(body.inhouse.map((e) => e.userId))];
  const people = await User.find({ _id: { $in: userIds }, role: 'RECCE_EXECUTIVE', isActive: true, deletedAt: null }).select('name').lean();
  const person = new Map(people.map((u) => [String(u._id), u.name]));
  const missing = userIds.find((id) => !person.has(id));
  if (missing) throw AppError.conflict('Choose active in-house recce logins only');

  const items: NewItem[] = [];
  const seen = new Set<string>();
  // Lines already approved (fully, or by the Head) keep their numbers when sent again with the same person and shops.
  const prev = ((await PlanVersion.findOne({ project: projectId }).sort({ versionNo: -1 }).lean())?.items ?? []) as PlanItem[];
  const sameShops = (a: unknown[], b: string[]) => a.length === b.length && a.map(String).sort().join() === [...b].sort().join();
  for (const leg of legs) {
    const ids = (await Site.find(legShopFilter(projectId, leg)).select('_id').lean()).map((s) => String(s._id));
    const base = { legKey: leg.key, legName: leg.name, tripStart: leg.tripStart ?? undefined, tripEnd: leg.tripEnd ?? undefined };
    if (leg.channel === 'VENDOR') {
      const v = leg.vendor ? await Vendor.findOne({ _id: leg.vendor, deletedAt: null }).select('name status').lean() : null;
      if (!v || v.status !== 'ACTIVE') throw AppError.conflict(`${leg.vendorName ?? 'The vendor'} for ${leg.name} is not an active vendor`);
      items.push({ ...base, key: `VENDOR:${leg.key}`, kind: 'VENDOR', vendor: v._id, vendorName: v.name, siteIds: ids.map((id) => new Types.ObjectId(id)), shops: ids.length || leg.shops, days: 0, nights: 0, routeKm: 0, travel: 0, food: 0, stay: 0, local: 0, other: r2(leg.calc.vendor.other), amount: r2(leg.calc.vendor.total) });
      ids.forEach((id) => seen.add(id));
      continue;
    }
    const picks = body.inhouse.filter((e) => e.legKey === leg.key);
    if (!picks.length) throw new AppError(422, 'VALIDATION_ERROR', 'Validation failed', [{ path: 'inhouse', message: `Choose the in-house person for ${leg.name}` }]);
    if (new Set(picks.map((p) => p.userId)).size !== picks.length) throw AppError.badRequest(`The same person is chosen twice for ${leg.name}`);
    // One person: the whole area. Several: every shop of the area exactly once.
    const parts = picks.length === 1 && !picks[0]!.siteIds ? [{ userId: picks[0]!.userId, siteIds: ids }] : picks.map((p) => ({ userId: p.userId, siteIds: p.siteIds ?? [] }));
    if (picks.length > 1 || picks[0]!.siteIds) {
      const all = parts.flatMap((p) => p.siteIds);
      const inLeg = new Set(ids);
      if (parts.some((p) => !p.siteIds.length)) throw AppError.badRequest(`Give each person at least one shop in ${leg.name}`);
      if (new Set(all).size !== all.length) throw AppError.conflict(`A shop of ${leg.name} is given to two people`);
      if (all.some((id) => !inLeg.has(id))) throw AppError.conflict(`A chosen shop is not in ${leg.name}`);
      if (all.length !== ids.length) throw AppError.conflict(`${ids.length - all.length} shop(s) of ${leg.name} are not given to anyone`);
    }
    const h = leg.calc.inHouse;
    // 2026-12-10: a split area is costed person by person (each person's own road km, days, nights, travel, food and stay,
    // the recce engine's rules). One person keeps the whole area's figures. An approved line sent again unchanged keeps its numbers.
    const ctx = parts.length > 1 ? await tripContext(projectId, leg as LegDoc) : null;
    for (const p of parts) {
      const key = `IN_HOUSE:${leg.key}:${p.userId}`;
      const was = prev.find((x) => x.key === key && (x.status === 'APPROVED' || x.status === 'PENDING_CMD') && sameShops(x.siteIds, p.siteIds));
      const own = parts.length === 1 ? null : was ? null : await personTrip(projectId, leg as LegDoc, p.siteIds, ctx!);
      // One person on the whole area: the area's figures. One person left on their own shops (the rest was split off) with an
      // approved line: it keeps its numbers, like a split area does.
      const nums = parts.length === 1 && !(picks[0]!.siteIds?.length && was)
        ? { days: h.days, nights: h.nights, routeKm: r2(h.routeKm), travel: r2(h.fuel + h.bus), food: r2(h.food), stay: r2(h.stay), local: r2(h.local), other: r2(h.other), amount: r2(h.total) }
        : was
          ? { days: was.days, nights: was.nights, routeKm: was.routeKm, travel: was.travel, food: was.food, stay: was.stay, local: was.local, other: was.other, amount: was.amount, tripStart: was.tripStart ?? undefined, tripEnd: was.tripEnd ?? undefined }
          : { days: own!.days, nights: own!.nights, routeKm: own!.routeKm, travel: own!.travel, food: own!.food, stay: own!.stay, local: own!.local, other: own!.other, amount: own!.total, tripStart: own!.tripStart, tripEnd: own!.tripEnd };
      items.push({
        ...base, key, kind: 'IN_HOUSE', employee: new Types.ObjectId(p.userId), employeeName: person.get(p.userId),
        siteIds: p.siteIds.map((id) => new Types.ObjectId(id)), shops: p.siteIds.length || leg.shops, ...nums,
      });
      p.siteIds.forEach((id) => {
        if (seen.has(id)) throw AppError.conflict('A shop is in two areas of the plan');
        seen.add(id);
      });
    }
  }
  return items;
}

/** Operations sends the plan (first time or after a rejection): a new version; unchanged approved lines keep their approval. */
export async function submitForApproval(projectId: string, body: z.infer<typeof submitBody>, actor: Actor) {
  const project = await requireProject(projectId);
  await assertNotCancelled(projectId);
  const plan = await CostPlan.findOne({ project: projectId });
  if (!plan) throw AppError.conflict('Create the plan from the shops first');
  const head = plan.approvalFlow === 'HEAD';
  // A rejected line can be given to someone else and sent again at once, while the other lines still wait for their approval.
  const fixing = head && !!(await PlanVersion.exists({ project: projectId, status: 'OPEN', 'items.status': 'REJECTED' }));
  if (head ? !fixing && !['DRAFT', 'REJECTED'].includes(plan.status) : plan.status === 'ASSIGNED') {
    throw AppError.conflict(plan.status === 'APPROVAL_PENDING' ? 'This plan is already waiting for the Operation Head' : 'Nothing changed since the last approval. Change the plan first.');
  }
  const built = await buildItems(projectId, body);
  const policy = await getApprovalPolicy();
  const prev = await PlanVersion.findOne({ project: projectId }).sort({ versionNo: -1 });
  const prevItems = (prev?.items ?? []) as PlanItem[];
  const items = built.map((b) => {
    const fingerprint = fingerprintOf(b);
    const was = prevItems.find((p) => p.key === b.key);
    const same = !!was && was.fingerprint === fingerprint;
    // An identical line keeps an approval it already has (Head approved / fully approved); anything else starts at the Head.
    const keep = same && (was.status === 'APPROVED' || was.status === 'PENDING_CMD');
    return {
      ...b, fingerprint, needsCmd: keep ? !!was.needsCmd : needsCmd(policy),
      status: (keep ? was.status : 'PENDING_HEAD') as ItemStatus,
      change: !was ? 'NEW' : same ? 'SAME' : 'CHANGED',
      ...(keep ? { carriedFrom: was.carriedFrom ?? prev!.versionNo, decisions: was.decisions } : { decisions: [] }),
    };
  });
  const removed = prevItems.filter((p) => !items.some((i) => i.key === p.key)).map((p) => ({ key: p.key, label: `${p.legName ?? p.legKey}: ${p.employeeName ?? p.vendorName ?? '-'}` }));
  const versionNo = (prev?.versionNo ?? 0) + 1;
  let version;
  try {
    version = await PlanVersion.create({
      project: projectId, plan: plan._id, versionNo, reason: prev ? `Sent again after changes (V${prev.versionNo})` : 'First plan from the recce engine',
      justification: body.justification, submittedBy: actor.id, submittedByName: await nameOf(actor.id), submittedAt: new Date(),
      policy: { limit: policy.limit, mode: policy.mode }, items, removed,
    });
  } catch (e) {
    if ((e as { code?: number }).code === 11000) throw AppError.conflict('This plan was just sent. Refresh the page.');
    throw e;
  }
  if (prev) await PlanVersion.updateOne({ _id: prev._id }, { $set: { status: 'SUPERSEDED' } });

  // Shops given out under an approval that no longer stands (line changed or removed) come back until the new line is approved.
  const kept = new Set(items.filter((i) => i.status === 'APPROVED').map((i) => i.key));
  const back = prevItems.filter((p) => p.status === 'APPROVED' && !kept.has(p.key)).flatMap((p) => p.siteIds);
  if (back.length) {
    await Site.updateMany({ project: projectId, _id: { $in: back } }, { $unset: { channel: 1, vendor: 1, allocatedAt: 1, allocatedBy: 1, assignedTo: 1, assignedToAt: 1, assignedToBy: 1 }, $set: { status: 'PENDING' } });
    await syncInhouseSuspense(projectId, actor);
  }

  const status = planStatusOf(items);
  plan.set({ approvalFlow: 'HEAD', status, justification: body.justification, requestedBy: actor.id, requestedAt: new Date(), reviewRemark: undefined, reviewedBy: undefined, reviewedAt: undefined, updatedBy: actor.id });
  await plan.save();
  await recordAudit({ actor, action: 'COST_APPROVAL_REQUEST', entity: 'CostPlan', entityId: plan._id, project: projectId, reason: `V${versionNo} sent to the Operation Head (${items.length} line(s))${body.justification ? `: ${body.justification}` : ''}` });
  const waitingHead = items.filter((i) => i.status === 'PENDING_HEAD').length;
  if (waitingHead) {
    await notify({
      kind: 'COST_APPROVAL', recipients: await usersWithRole('OPERATION_HEAD'), actorId: actor.id,
      title: `Recce plan to approve: ${project.code}`, body: `Version ${versionNo}: ${waitingHead} allocation(s) are waiting for your approval.`,
      project: { _id: project._id, code: project.code }, dedupe: (r) => `plan-v:${version._id}:${r}`,
    });
  }
  return getApproval(projectId);
}

/** Every version, newest first, with its lines, decisions and totals; plus the live policy. */
export async function getApproval(projectId: string) {
  await requireProject(projectId);
  const [plan, versions, policy] = await Promise.all([
    CostPlan.findOne({ project: projectId }).select('status approvalFlow assignedAt').lean(),
    PlanVersion.find({ project: projectId }).sort({ versionNo: -1 }).lean(),
    getApprovalPolicy(),
  ]);
  // Latest version: how many of each line's shops are already on the phone of the approved person / vendor.
  const onPhone = new Map<string, number>();
  for (const i of (versions[0]?.items ?? []) as PlanItem[]) {
    if (i.status !== 'APPROVED' || !i.siteIds.length) continue;
    const q = i.kind === 'IN_HOUSE' ? { assignedTo: i.employee } : { channel: 'VENDOR' as const, vendor: i.vendor, assignedTo: { $ne: null } };
    onPhone.set(i.key, await Site.countDocuments({ _id: { $in: i.siteIds }, deletedAt: null, ...q }));
  }
  return {
    plan: plan ? { status: plan.status, approvalFlow: plan.approvalFlow ?? null, assignedAt: plan.assignedAt ?? null } : null,
    policy,
    versions: versions.map((v) => {
      const items = v.items as PlanItem[];
      const sum = (f: (i: PlanItem) => boolean) => r2(items.filter(f).reduce((a, i) => a + i.amount, 0));
      return {
        id: String(v._id), versionNo: v.versionNo, status: v.status, reason: v.reason ?? null, justification: v.justification ?? null,
        submittedBy: v.submittedByName ?? null, submittedAt: v.submittedAt, policy: v.policy, removed: v.removed ?? [],
        totals: {
          amount: sum(() => true), inHouse: sum((i) => i.kind === 'IN_HOUSE'), vendor: sum((i) => i.kind === 'VENDOR'), shops: items.reduce((a, i) => a + i.shops, 0),
          approved: items.filter((i) => i.status === 'APPROVED').length, pending: items.filter((i) => PENDING.includes(i.status as ItemStatus)).length, rejected: items.filter((i) => i.status === 'REJECTED').length,
        },
        items: items.map((i) => ({ ...i, onPhone: v.versionNo === versions[0]!.versionNo ? (onPhone.get(i.key) ?? 0) : null, employee: i.employee ? String(i.employee) : null, vendor: i.vendor ? String(i.vendor) : null, siteIds: i.siteIds.map(String), decisions: (i.decisions ?? []).map((d) => ({ ...d, by: String(d.by), suggestedVendor: d.suggestedVendor ? String(d.suggestedVendor) : null })) })),
      };
    }),
  };
}

/** The open version's line as the approver saw it; refuses stale, changed or already decided lines. */
async function openLine(projectId: string, b: { itemKey: string; versionNo: number; fingerprint: string }, status: ItemStatus, actor: Actor) {
  const plan = await CostPlan.findOne({ project: projectId }).select('status approvalFlow legs rates requestedBy').lean();
  if (!plan || plan.approvalFlow !== 'HEAD') throw AppError.conflict('This plan is not waiting for the Operation Head');
  if (plan.status === 'DRAFT') throw AppError.conflict('Operations is changing this plan. Wait for the new version.');
  const v = await PlanVersion.findOne({ project: projectId }).sort({ versionNo: -1 }).lean();
  if (!v || v.status !== 'OPEN' || v.versionNo !== b.versionNo) throw AppError.conflict('This plan was sent again. Refresh to see the latest version.');
  if (String(v.submittedBy) === actor.id) throw AppError.forbidden('You sent this plan, so you cannot approve it');
  const item = (v.items as PlanItem[]).find((i) => i.key === b.itemKey);
  if (!item) throw AppError.notFound('That allocation is not in this version');
  if (item.fingerprint !== b.fingerprint) throw AppError.conflict('This allocation changed. Refresh to see it again.');
  if (item.status !== status) throw AppError.conflict('This allocation was already decided');
  return { plan, v, item };
}

/** Writes one decision only if the line is still exactly as checked (two approvers at once: the second is refused). */
async function writeLine(vId: unknown, item: PlanItem, set: Record<string, unknown>, decision: Record<string, unknown>) {
  const done = await PlanVersion.findOneAndUpdate(
    { _id: vId, status: 'OPEN', items: { $elemMatch: { key: item.key, status: item.status, fingerprint: item.fingerprint } } },
    { $set: Object.fromEntries(Object.entries(set).map(([k, val]) => [`items.$.${k}`, val])), $push: { 'items.$.decisions': decision } },
    { returnDocument: 'after' },
  ).lean();
  if (!done) throw AppError.conflict('This allocation was already decided');
  return done;
}

/** Plan status follows the open version; Operations is told about final decisions. */
async function afterDecision(projectId: string, v: { items: unknown[]; versionNo: number }, text: { title: string; body: string }, actor: Actor, also: unknown[] = [], quiet = false) {
  const items = v.items as PlanItem[];
  const plan = await CostPlan.findOneAndUpdate({ project: projectId, status: { $nin: ['DRAFT', 'ASSIGNED'] } }, { $set: { status: planStatusOf(items) } }, { returnDocument: 'after' }).lean();
  if (quiet) return; // bulk approval sends one summary instead
  const project = await requireProject(projectId);
  await notify({
    kind: 'COST_APPROVAL', recipients: [plan?.requestedBy, project.assignedTo, ...also].filter(Boolean) as never[], actorId: actor.id,
    title: text.title, body: text.body, project: { _id: project._id, code: project.code }, dedupe: (r) => `plan-d:${projectId}:${v.versionNo}:${text.title}:${Date.now()}:${r}`,
  });
}

export async function headDecision(projectId: string, b: z.infer<typeof headBody>, actor: Actor) {
  const r = await headOne(projectId, b, actor);
  if (r.status === 'APPROVED') await autoAssignApproved(projectId, actor); // final approval: straight to the phone
  return getApproval(projectId);
}

/** One Head decision. `quiet`: no notifications (bulk approval sends one summary). */
async function headOne(projectId: string, b: z.infer<typeof headBody>, actor: Actor, quiet = false) {
  const { plan, v, item } = await openLine(projectId, b, 'PENDING_HEAD', actor);
  const byName = await nameOf(actor.id);
  const at = new Date();
  const who = item.employeeName ?? item.vendorName ?? '-';
  let set: Record<string, unknown>;
  const decision: Record<string, unknown> = { stage: 'HEAD', by: actor.id, byName, at, comment: b.comment };
  if (b.decision === 'APPROVE') {
    set = { status: item.needsCmd ? 'PENDING_CMD' : 'APPROVED' };
    decision.decision = 'APPROVED';
  } else if (b.decision === 'REJECT') {
    set = { status: 'REJECTED' };
    decision.decision = 'REJECTED';
    if (b.suggestedVendorId) {
      const s = await Vendor.findOne({ _id: b.suggestedVendorId, deletedAt: null, status: 'ACTIVE' }).select('name').lean();
      if (!s) throw AppError.conflict('The suggested vendor is not an active vendor');
      Object.assign(decision, { suggestedVendor: s._id, suggestedVendorName: s.name });
    }
  } else {
    // Head picks another vendor for a vendor area: final for that line; the plan's area takes the new vendor at its card rate.
    if (item.kind !== 'VENDOR') throw AppError.badRequest('Only a vendor area can change vendor');
    if (String(item.vendor) === b.vendorId) throw AppError.badRequest('That is already the vendor of this area');
    const nv = await Vendor.findOne({ _id: b.vendorId, deletedAt: null }).select('name status ratePerShop farRatePerShop').lean();
    if (!nv || nv.status !== 'ACTIVE') throw AppError.conflict('Choose an active vendor');
    const leg = (plan.legs as unknown as LegDoc[]).find((l) => l.key === item.legKey);
    if (!leg) throw AppError.conflict('That area is no longer in the plan');
    const rates = plan.rates ? await withLiveTravel(ratesOf(plan.rates as unknown as Record<string, unknown>)) : await getPolicy();
    const vendorKm = await vendorKmForLeg(String(nv._id), leg, projectId);
    const moved = { ...leg, vendor: nv._id, vendorKm, vendorName: nv.name, vendorRate: null, cardRate: nv.ratePerShop ?? null, cardFarRate: nv.farRatePerShop ?? null };
    const amount = r2(calculateLeg(legInput(moved), rates).vendor.total);
    await CostPlan.updateOne({ project: projectId, 'legs.key': leg.key }, { $set: { 'legs.$.vendor': nv._id, 'legs.$.vendorKm': vendorKm, 'legs.$.vendorName': nv.name, 'legs.$.vendorRate': null, 'legs.$.cardRate': moved.cardRate, 'legs.$.cardFarRate': moved.cardFarRate, 'legs.$.autoSelected': false } });
    set = { status: item.needsCmd ? 'PENDING_CMD' : 'APPROVED', vendor: nv._id, vendorName: nv.name, amount, fingerprint: fingerprintOf({ ...item, vendor: nv._id, amount }) };
    Object.assign(decision, { decision: 'VENDOR_CHANGED', fromVendorName: item.vendorName, toVendorName: nv.name });
  }
  const after = await writeLine(v._id, item, set, decision);
  await recordAudit({ actor, action: 'PLAN_HEAD_DECISION', entity: 'CostPlan', entityId: plan._id, project: projectId, changes: [{ field: `${item.legName}: ${who}`, oldValue: 'PENDING_HEAD', newValue: String(set.status) }], reason: decision.decision === 'VENDOR_CHANGED' ? `Vendor ${item.vendorName} → ${String(set.vendorName)}` : b.comment });
  if (set.status === 'PENDING_CMD' && !quiet) {
    const project = await requireProject(projectId);
    await notify({
      kind: 'COST_APPROVAL', recipients: await usersWithRole('CMD'), actorId: actor.id,
      title: `Recce allocation to approve: ${project.code}`, body: `${who}, ${item.legName}: ₹${String(set.amount ?? item.amount)}. Approved by ${byName ?? 'the Operation Head'}.`,
      project: { _id: project._id, code: project.code }, dedupe: (r) => `plan-cmd:${v._id}:${item.key}:${r}`,
    });
  }
  const word = set.status === 'PENDING_CMD' ? (decision.decision === 'VENDOR_CHANGED' ? `changed to vendor ${String(set.vendorName)} by the Operation Head, now with CMD` : 'approved by the Operation Head, now with CMD') : set.status === 'APPROVED' ? (decision.decision === 'VENDOR_CHANGED' ? `approved with vendor ${String(set.vendorName)}` : 'approved') : 'rejected';
  await afterDecision(projectId, after, { title: `Recce plan V${v.versionNo}: ${who} ${set.status === 'REJECTED' ? 'rejected' : 'approved'}`, body: `${item.legName}: ${who} ${word}${b.comment ? `. ${b.comment}` : ''}` }, actor, [], quiet);
  return { status: String(set.status), who, legName: item.legName ?? item.legKey, heads: [] as unknown[] };
}

export async function cmdDecision(projectId: string, b: z.infer<typeof cmdBody>, actor: Actor) {
  const r = await cmdOne(projectId, b, actor);
  if (r.status !== 'APPROVED') return getApproval(projectId);
  await autoAssignApproved(projectId, actor); // final approval: straight to the phone
  const allowanceMail = await mailCmdApprovedSafe(projectId, b.versionNo, [b.itemKey], actor); // in-house: the allowance mail to Accounts
  return { ...(await getApproval(projectId)), allowanceMail };
}

async function cmdOne(projectId: string, b: z.infer<typeof cmdBody>, actor: Actor, quiet = false) {
  const { plan, v, item } = await openLine(projectId, b, 'PENDING_CMD', actor);
  // Two different people: the Head approval and the CMD approval cannot be the same person.
  if ((item.decisions ?? []).some((d) => d.stage === 'HEAD' && String(d.by) === actor.id)) throw AppError.forbidden('You approved this as the Operation Head, so CMD must be someone else');
  const status = b.decision === 'APPROVE' ? 'APPROVED' : 'REJECTED';
  const after = await writeLine(v._id, item, { status }, { stage: 'CMD', decision: status, by: actor.id, byName: await nameOf(actor.id), at: new Date(), comment: b.comment });
  const who = item.employeeName ?? item.vendorName ?? '-';
  await recordAudit({ actor, action: 'PLAN_CMD_DECISION', entity: 'CostPlan', entityId: plan._id, project: projectId, changes: [{ field: `${item.legName}: ${who}`, oldValue: 'PENDING_CMD', newValue: status }], reason: b.comment });
  await afterDecision(projectId, after, { title: `Recce plan V${v.versionNo}: ${who} ${status === 'APPROVED' ? 'approved by CMD' : 'rejected by CMD'}`, body: `${item.legName}: ₹${item.amount}${b.comment ? `. ${b.comment}` : ''}` }, actor, (item.decisions ?? []).filter((d) => d.stage === 'HEAD').map((d) => d.by), quiet);
  return { status, who, legName: item.legName ?? item.legKey, heads: (item.decisions ?? []).filter((d) => d.stage === 'HEAD').map((d) => d.by) as unknown[] };
}

// ---------- Bulk approve (2026-12-10): tick several lines, approve them together. Rejecting stays one by one. ----------

export const bulkBody = z.object({
  versionNo: z.number().int().min(1),
  items: z.array(z.object({ itemKey: z.string().trim().min(1).max(200), fingerprint: z.string().trim().min(6).max(64) })).min(1, 'Choose at least one allocation').max(300),
  comment: z.string().trim().max(1000).optional(),
});

/**
 * Each line goes through the same checks as a single approval (version, fingerprint, sender, same person). A line that
 * cannot be approved (someone decided it meanwhile) is skipped with the reason; the others still go through.
 */
async function bulkApprove(projectId: string, b: z.infer<typeof bulkBody>, actor: Actor, stage: 'HEAD' | 'CMD') {
  const done: Awaited<ReturnType<typeof headOne>>[] = [];
  const skipped: { itemKey: string; reason: string }[] = [];
  const cmdApproved: string[] = [];
  for (const it of b.items) {
    const line = { itemKey: it.itemKey, versionNo: b.versionNo, fingerprint: it.fingerprint, decision: 'APPROVE' as const, ...(b.comment ? { comment: b.comment } : {}) };
    try {
      const r = stage === 'HEAD' ? await headOne(projectId, line, actor, true) : await cmdOne(projectId, line, actor, true);
      done.push(r);
      if (stage === 'CMD' && r.status === 'APPROVED') cmdApproved.push(it.itemKey);
    } catch (e) {
      if (!(e instanceof AppError)) throw e;
      skipped.push({ itemKey: it.itemKey, reason: e.message });
    }
  }
  if (done.length) {
    const project = await requireProject(projectId);
    const v = await PlanVersion.findOne({ project: projectId, versionNo: b.versionNo }).lean();
    const names = done.map((d) => `${d.legName}: ${d.who}`).join(', ');
    const toCmd = done.filter((d) => d.status === 'PENDING_CMD');
    if (toCmd.length) {
      await notify({
        kind: 'COST_APPROVAL', recipients: await usersWithRole('CMD'), actorId: actor.id,
        title: `Recce allocations to approve: ${project.code}`, body: `${toCmd.length} allocation(s) approved by ${(await nameOf(actor.id)) ?? 'the Operation Head'}: ${toCmd.map((d) => `${d.legName}: ${d.who}`).join(', ')}.`,
        project: { _id: project._id, code: project.code }, dedupe: (r) => `plan-cmd-bulk:${projectId}:${b.versionNo}:${Date.now()}:${r}`,
      });
    }
    if (v) {
      const by = stage === 'HEAD' ? 'the Operation Head' : 'CMD';
      await afterDecision(projectId, v, { title: `Recce plan V${b.versionNo}: ${done.length} approved by ${by}`, body: `${names}${b.comment ? `. ${b.comment}` : ''}` }, actor, done.flatMap((d) => d.heads));
    }
  }
  if (done.some((d) => d.status === 'APPROVED')) await autoAssignApproved(projectId, actor);
  // CMD: every in-house person approved together goes to Accounts in one allowance mail.
  const allowanceMail = cmdApproved.length ? await mailCmdApprovedSafe(projectId, b.versionNo, cmdApproved, actor) : null;
  return { approved: done.length, skipped, view: await getApproval(projectId), allowanceMail };
}
export const headBulk = (projectId: string, b: z.infer<typeof bulkBody>, actor: Actor) => bulkApprove(projectId, b, actor, 'HEAD');
export const cmdBulk = (projectId: string, b: z.infer<typeof bulkBody>, actor: Actor) => bulkApprove(projectId, b, actor, 'CMD');

const OPEN_PROJECT = ['RECCE_ASSIGNED', 'PLANNING', 'IN_PROGRESS', 'CLIENT_APPROVAL', 'ACTIVE', 'NEW'];
const low = (x?: string | null) => (x ?? '').trim().toLowerCase();

/**
 * Vendor workload for choosing a vendor (Operations and the Operation Head): every active vendor that works in, or is based in,
 * one of this project's plan districts, plus every vendor with shops now; their projects, shops and how many are done.
 */
export async function vendorWorkload(projectId: string) {
  await requireProject(projectId);
  const plan = await CostPlan.findOne({ project: projectId }).select('legs.district legs.name').lean();
  const here = new Set((plan?.legs ?? []).map((l) => low(l.district ?? l.name)).filter(Boolean));
  const [vendors, shops, recce] = await Promise.all([
    Vendor.find({ deletedAt: null, status: 'ACTIVE' }).select('name district mobile ratePerShop').lean(),
    Site.aggregate<{ _id: { vendor: Types.ObjectId; project: Types.ObjectId }; shops: number; districts: string[] }>([
      { $match: { deletedAt: null, channel: 'VENDOR', vendor: { $ne: null } } },
      { $group: { _id: { vendor: '$vendor', project: '$project' }, shops: { $sum: 1 }, districts: { $addToSet: '$district' } } },
    ]),
    RecceSubmission.aggregate<{ _id: { vendor: Types.ObjectId; project: Types.ObjectId }; submitted: number; approved: number }>([
      { $match: { channel: 'VENDOR', vendor: { $ne: null } } },
      { $group: { _id: { vendor: '$vendor', project: '$project' }, submitted: { $sum: { $cond: [{ $ne: ['$status', 'IN_PROGRESS'] }, 1, 0] } }, approved: { $sum: { $cond: [{ $eq: ['$status', 'APPROVED'] }, 1, 0] } } } },
    ]),
  ]);
  const projects = new Map((await Project.find({ _id: { $in: [...new Set(shops.map((x) => String(x._id.project)))] }, deletedAt: null }).select('code campaign status').lean()).map((p) => [String(p._id), p]));
  const done = new Map(recce.map((r) => [`${r._id.vendor}:${r._id.project}`, r]));
  const out = vendors.map((v) => {
    const mine = shops.filter((x) => String(x._id.vendor) === String(v._id) && projects.has(String(x._id.project)));
    const list = mine.map((x) => {
      const p = projects.get(String(x._id.project))!;
      const d = done.get(`${v._id}:${x._id.project}`);
      return { projectId: String(p._id), code: p.code, campaign: (p as { campaign?: string }).campaign ?? null, status: p.status, shops: x.shops, submitted: d?.submitted ?? 0, approved: d?.approved ?? 0, pending: Math.max(0, x.shops - (d?.submitted ?? 0)), districts: x.districts.filter(Boolean), thisProject: String(p._id) === projectId };
    });
    const nearDistricts = [...new Set(list.flatMap((p) => (OPEN_PROJECT.includes(p.status) ? p.districts : [])).filter((d) => here.has(low(d))))];
    return {
      id: String(v._id), name: v.name, district: v.district ?? null, mobile: v.mobile ?? null, ratePerShop: v.ratePerShop ?? null,
      basedHere: here.has(low(v.district)), workingHere: nearDistricts,
      projects: list.length, activeProjects: list.filter((p) => OPEN_PROJECT.includes(p.status)).length,
      shops: list.reduce((a, p) => a + p.shops, 0), submitted: list.reduce((a, p) => a + p.submitted, 0), approved: list.reduce((a, p) => a + p.approved, 0), pending: list.reduce((a, p) => a + p.pending, 0),
      list: list.sort((a, b) => Number(OPEN_PROJECT.includes(b.status)) - Number(OPEN_PROJECT.includes(a.status))),
    };
  });
  return out
    .filter((v) => v.basedHere || v.workingHere.length || v.projects)
    .sort((a, b) => Number(!!b.workingHere.length) - Number(!!a.workingHere.length) || Number(b.basedHere) - Number(a.basedHere) || b.activeProjects - a.activeProjects)
    .slice(0, 60);
}

/** Recce done on the phone: the shop was submitted (waiting, in review or approved). Rework and in-progress are not done. */
const DONE = ['SUBMITTED', 'UNDER_REVIEW', 'APPROVED'];

/**
 * In-house recce staff and their work (2026-12-10): projects in hand, open shops, shops completed on the phone, rework,
 * last submit, and whether they already worked in this project's districts. Helps Operations split and the Head approve.
 */
export async function inhouseWorkload(projectId: string) {
  await requireProject(projectId);
  const plan = await CostPlan.findOne({ project: projectId }).select('legs.district legs.name').lean();
  const here = new Set((plan?.legs ?? []).map((l) => low(l.district ?? l.name)).filter(Boolean));
  const users = await User.find({ role: 'RECCE_EXECUTIVE', isActive: true, deletedAt: null }).select('name phone employeeId').sort({ name: 1 }).lean();
  const ids = users.map((u) => u._id);
  const [shops, recce, cash] = await Promise.all([
    Site.aggregate<{ _id: { user: Types.ObjectId; project: Types.ObjectId }; shops: number; districts: string[] }>([
      { $match: { deletedAt: null, assignedTo: { $in: ids } } },
      { $group: { _id: { user: '$assignedTo', project: '$project' }, shops: { $sum: 1 }, districts: { $addToSet: '$district' } } },
    ]),
    RecceSubmission.aggregate<{ _id: { user: Types.ObjectId; project: Types.ObjectId }; done: number; rework: number; approved: number; last: Date | null }>([
      { $match: { assignee: { $in: ids } } },
      { $group: {
        _id: { user: '$assignee', project: '$project' },
        done: { $sum: { $cond: [{ $in: ['$status', DONE] }, 1, 0] } },
        rework: { $sum: { $cond: [{ $eq: ['$status', 'REWORK_REQUIRED'] }, 1, 0] } },
        approved: { $sum: { $cond: [{ $eq: ['$status', 'APPROVED'] }, 1, 0] } },
        last: { $max: { $cond: [{ $in: ['$status', DONE] }, '$submittedAt', null] } },
      } },
    ]),
    // Suspense (cash for the trip) per person and project; cancelled ones do not count.
    Suspense.aggregate<{ _id: { user: Types.ObjectId; project: Types.ObjectId }; issued: number; settled: number; returned: number }>([
      { $match: { user: { $in: ids }, status: { $ne: 'CANCELLED' } } },
      { $group: { _id: { user: '$user', project: '$project' }, issued: { $sum: '$issuedPaise' }, settled: { $sum: '$settledPaise' }, returned: { $sum: '$returnedPaise' } } },
    ]),
  ]);
  const pids = [...new Set([...shops, ...recce, ...cash].map((x) => String(x._id.project)))];
  const projects = new Map((await Project.find({ _id: { $in: pids }, deletedAt: null }).select('code campaign status').lean()).map((p) => [String(p._id), p]));
  const k = (u: unknown, p: unknown) => `${String(u)}:${String(p)}`;
  const given = new Map(shops.map((x) => [k(x._id.user, x._id.project), x]));
  const sub = new Map(recce.map((x) => [k(x._id.user, x._id.project), x]));
  const money = new Map(cash.map((x) => [k(x._id.user, x._id.project), x]));
  // Rupees. Balance = what the person still holds: issued - settled (bills accepted) - returned.
  const susp = (m?: { issued: number; settled: number; returned: number }) => {
    const issued = (m?.issued ?? 0) / 100, settled = (m?.settled ?? 0) / 100, returned = (m?.returned ?? 0) / 100;
    return { issued, settled, returned, balance: r2(issued - settled - returned) };
  };
  return users.map((u) => {
    const mine = pids.filter((p) => projects.has(p) && (given.has(k(u._id, p)) || sub.has(k(u._id, p)) || money.has(k(u._id, p))));
    const list = mine.map((pid) => {
      const p = projects.get(pid)!;
      const g = given.get(k(u._id, pid));
      const s = sub.get(k(u._id, pid));
      const shopsHere = g?.shops ?? 0;
      const done = s?.done ?? 0;
      const rework = s?.rework ?? 0;
      return {
        projectId: pid, code: p.code, campaign: (p as { campaign?: string }).campaign ?? null, status: p.status,
        shops: shopsHere, completed: done, approved: s?.approved ?? 0, rework, open: Math.max(0, shopsHere - done - rework),
        suspense: susp(money.get(k(u._id, pid))),
        districts: (g?.districts ?? []).filter(Boolean), thisProject: pid === projectId, last: s?.last ?? null,
      };
    });
    const active = list.filter((p) => p.open + p.rework > 0);
    const last = list.reduce<Date | null>((a, p) => (p.last && (!a || p.last > a) ? p.last : a), null);
    return {
      id: String(u._id), name: u.name, employeeId: u.employeeId ?? null, phone: u.phone ?? null,
      activeProjects: active.length, openShops: list.reduce((a, p) => a + p.open, 0),
      completed: list.reduce((a, p) => a + p.completed, 0), approved: list.reduce((a, p) => a + p.approved, 0),
      suspense: (['issued', 'settled', 'returned', 'balance'] as const).reduce((o, f) => ({ ...o, [f]: r2(list.reduce((a, p) => a + p.suspense[f], 0)) }), { issued: 0, settled: 0, returned: 0, balance: 0 }),
      rework: list.reduce((a, p) => a + p.rework, 0), lastSubmitAt: last,
      workedHere: [...new Set(list.flatMap((p) => p.districts).filter((d) => here.has(low(d))))],
      list: list.map(({ last: _l, ...p }) => p).sort((a, b) => b.open + b.rework - (a.open + a.rework)),
    };
  }).sort((a, b) => Number(!!b.workedHere.length) - Number(!!a.workedHere.length) || a.openShops - b.openShops || a.name.localeCompare(b.name));
}

// ---------- Approver queues (Operation Head / CMD, every project) ----------

export const QUEUE_TABS = ['pending', 'cmd', 'approved', 'rejected'] as const;
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
export const queueQuery = z.object({
  tab: z.enum(QUEUE_TABS).default('pending'),
  q: z.string().trim().max(60).optional(),
  // Filters (2026-12-10): line type, area / district, staff or vendor name, date sent.
  type: z.enum(['IN_HOUSE', 'VENDOR']).optional(),
  district: z.string().trim().max(60).optional(),
  who: z.string().trim().max(60).optional(),
  from: day.optional(),
  to: day.optional(),
});
const tabFilter = (tab: (typeof QUEUE_TABS)[number]): Record<string, unknown> =>
  tab === 'pending' ? { 'items.status': 'PENDING_HEAD' }
    : tab === 'cmd' ? { 'items.status': 'PENDING_CMD' }
      : tab === 'rejected' ? { 'items.status': 'REJECTED' }
        : { 'items.0': { $exists: true }, items: { $not: { $elemMatch: { status: { $ne: 'APPROVED' } } } } };

/** The open (latest) version of every project in one tab: pending Head, pending CMD, fully approved, with a rejection. */
export async function approvalQueue(query: z.infer<typeof queueQuery>) {
  const sent: Record<string, Date> = {};
  if (query.from) sent.$gte = new Date(`${query.from}T00:00:00.000+05:30`);
  if (query.to) sent.$lte = new Date(`${query.to}T23:59:59.999+05:30`);
  const versions = await PlanVersion.find({ status: 'OPEN', ...tabFilter(query.tab), ...(Object.keys(sent).length ? { submittedAt: sent } : {}) }).sort({ submittedAt: -1 }).limit(200).lean();
  const ids = versions.map((v) => v.project);
  const [projects, plans] = await Promise.all([
    Project.find({ _id: { $in: ids }, deletedAt: null }).select('code campaign status targetDate client clientDetails siteCount').lean(),
    CostPlan.find({ project: { $in: ids } }).select('project status').lean(),
  ]);
  const pById = new Map(projects.map((p) => [String(p._id), p]));
  const editing = new Set(plans.filter((p) => p.status === 'DRAFT').map((p) => String(p.project)));
  const rows = [];
  const q = query.q?.toLowerCase();
  for (const v of versions) {
    const p = pById.get(String(v.project));
    if (!p) continue;
    const client = await clientNameOf(p as never);
    const campaign = (p as { campaign?: string }).campaign ?? null;
    if (q && ![p.code, client, campaign].some((x) => (x ?? '').toLowerCase().includes(q))) continue;
    const items = v.items as PlanItem[];
    const has = (f: (i: PlanItem) => boolean) => items.some(f);
    if (query.type && !has((i) => i.kind === query.type)) continue;
    if (query.district && !has((i) => low(i.legName ?? i.legKey).includes(low(query.district)))) continue;
    if (query.who && !has((i) => low(i.employeeName ?? i.vendorName).includes(low(query.who)))) continue;
    const cnt = (st: ItemStatus) => items.filter((i) => i.status === st).length;
    const amt = (f: (i: PlanItem) => boolean) => r2(items.filter(f).reduce((a, i) => a + i.amount, 0));
    rows.push({
      projectId: String(p._id), code: p.code, campaign, client, projectStatus: p.status, targetDate: (p as { targetDate?: Date }).targetDate ?? null,
      versionNo: v.versionNo, submittedBy: v.submittedByName ?? null, submittedAt: v.submittedAt, editing: editing.has(String(p._id)),
      people: items.filter((i) => i.kind === 'IN_HOUSE').length, vendors: items.filter((i) => i.kind === 'VENDOR').length,
      shops: items.reduce((a, i) => a + i.shops, 0),
      total: amt(() => true), inHouse: amt((i) => i.kind === 'IN_HOUSE'), vendor: amt((i) => i.kind === 'VENDOR'),
      waitingAmount: amt((i) => i.status === (query.tab === 'cmd' ? 'PENDING_CMD' : 'PENDING_HEAD')),
      overLimit: items.filter((i) => i.needsCmd).length,
      counts: { pendingHead: cnt('PENDING_HEAD'), pendingCmd: cnt('PENDING_CMD'), approved: cnt('APPROVED'), rejected: cnt('REJECTED') },
    });
  }
  return rows;
}

/** Dashboard numbers: projects in each tab, lines and amounts waiting. */
export async function approvalSummary() {
  const versions = await PlanVersion.find({ status: 'OPEN' }).select('project items.status items.amount items.kind').lean();
  // Same projects as the lists: a deleted project is not counted.
  const live = new Set((await Project.find({ _id: { $in: versions.map((v) => v.project) }, deletedAt: null }).select('_id').lean()).map((p) => String(p._id)));
  const open = versions.filter((v) => live.has(String(v.project)));
  const all = open.flatMap((v) => v.items as PlanItem[]);
  const sum = (st: ItemStatus) => r2(all.filter((i) => i.status === st).reduce((a, i) => a + i.amount, 0));
  const projects = (f: (items: PlanItem[]) => boolean) => open.filter((v) => f(v.items as PlanItem[])).length;
  return {
    projects: {
      pending: projects((x) => x.some((i) => i.status === 'PENDING_HEAD')),
      cmd: projects((x) => x.some((i) => i.status === 'PENDING_CMD')),
      approved: projects((x) => x.length > 0 && x.every((i) => i.status === 'APPROVED')),
      rejected: projects((x) => x.some((i) => i.status === 'REJECTED')),
    },
    lines: { pendingHead: all.filter((i) => i.status === 'PENDING_HEAD').length, pendingCmd: all.filter((i) => i.status === 'PENDING_CMD').length, approved: all.filter((i) => i.status === 'APPROVED').length, rejected: all.filter((i) => i.status === 'REJECTED').length },
    amounts: { pendingHead: sum('PENDING_HEAD'), pendingCmd: sum('PENDING_CMD'), approved: sum('APPROVED') },
  };
}
