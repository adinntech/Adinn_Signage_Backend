import { Types } from 'mongoose';
import { env } from '../../config/env';
import { z } from 'zod';
import { AppError } from '../../common/errors';
import { assertNotCancelled } from '../../common/project-access';
import { escapeRegex, objectId, type Actor } from '../../common/query';
import { listAudit, recordAudit } from '../audit/audit.service';
import { hasCoords, haversineKm, nearestOrder, roadKm, ROAD_FACTOR, type LatLng } from '../allocation/allocation.geo';
import { repairWrongPins } from '../allocation/allocation.pins';
import { geocode, googleAddressAt, googleMapsAddressUrl, googlePlace, roadTripResult, type TripPoint } from '../allocation/allocation.maps';
import { notifyNewShops } from '../allocation/allocation.notify';
import { addressOf, planRoute, type RouteSite } from '../allocation/allocation.route';
import { clientNameOf } from '../clients/clientDetails';
import { listExpenses, notifyApprovers } from '../expenses/expense.service';
import { notify } from '../notifications/notification.service';
import { Project } from '../projects/project.model';
import { advanceStage, changeStatus } from '../projects/project.service';
import { User } from '../users/user.model';
import { normKey } from '../sites/site.fields';
import { readDistrict } from '../sites/site.place';
import { Site } from '../sites/site.model';
import { clusterShops, type Cluster } from './costing.cluster';
import { chainRoute, mergeRuns } from './costing.chain';
import { NO_ADDRESS, verifiedFilter } from '../sites/site.ready';
import { VendorPrice } from '../vendors/vendorPrice.model';
import { pricesOfZohoVendors, setZohoVendorPrice } from '../vendors/vendorPrice.service';
import { Vendor } from '../vendors/vendor.model';
import { adoptZohoVendor } from '../vendors/vendor.service';
import { VendorRateApproval } from '../vendors/vendorRateApproval.model';
import { calculateLeg, DEFAULT_RATES, estimateFieldTrip, estimateTrip, PLANNING, suggestTransport, totalsOf, type Channel, type CostRates, type LegInput, type Transport } from './costing.calc';
import { BaseLocation } from './baseLocation.model';
import { CHANNELS, CostPlan, CostPolicy } from './costing.model';
import { PlanVersion, type PlanItem } from './planVersion.model';
import { ratesAt } from '../recce-cost/recceCost.service';
import { fieldDays, foodNoteOf, foodSuggestion } from '../recce-cost/recceCost.calc';
import { syncLegSuspense, createAllocation, discardAllocation, idempotencyKey, prepareAllocation, suspenseInput } from '../suspense/suspense.service';

const money = z.coerce.number().min(0).max(100_000_000);
const dateTime = z.string().trim().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/, 'Pick the date and time').optional().or(z.literal('').transform(() => undefined));
const day = z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, 'Pick a date').optional().or(z.literal('').transform(() => undefined));

export const legBody = z
  .object({
    key: z.string().trim().min(1).max(80),
    name: z.string().trim().min(1, 'Name the area').max(120),
    district: z.string().trim().max(120).optional().or(z.literal('').transform(() => undefined)),
    shops: z.coerce.number().int().min(1, 'At least one shop').max(100000),
    distanceKm: money.default(0),
    routeKm: money.nullable().optional(),
    deadline: day,
    channel: z.enum(CHANNELS).nullable().optional(),
    vendorId: objectId.nullable().optional(),
    vendorRate: money.nullable().optional(),
    vendorOther: money.default(0),
    tripStart: dateTime,
    tripEnd: dateTime,
    clientsShared: z.coerce.number().int().min(1).max(20).default(1),
    otherAmount: money.default(0),
    transport: z.enum(['BIKE', 'BUS']).nullable().optional(),
    transportReason: z.string().trim().max(500).nullable().optional(),
    stayOverride: z.boolean().nullable().optional(),
    stayReason: z.string().trim().max(500).nullable().optional(),
    stayAmountOverride: money.nullable().optional(),
  })
  .superRefine((v, ctx) => {
    if (v.tripStart && v.tripEnd && v.tripEnd < v.tripStart) ctx.addIssue({ code: 'custom', path: ['tripEnd'], message: 'The trip must end after it starts' });
    if (v.channel === 'VENDOR' && !v.vendorId) ctx.addIssue({ code: 'custom', path: ['vendorId'], message: 'Choose the vendor' });
  });
export const legsBody = z
  .object({ legs: z.array(legBody).min(1, 'Add at least one area').max(100), refreshRates: z.boolean().optional() })
  .superRefine((v, ctx) => {
    const seen = new Set<string>();
    v.legs.forEach((l, i) => {
      if (seen.has(l.key)) ctx.addIssue({ code: 'custom', path: ['legs', i, 'key'], message: 'Two areas have the same key' });
      seen.add(l.key);
    });
  });
export const submitBody = z.object({ justification: z.string().trim().max(1000).optional() });
export const decideBody = z
  .object({ approve: z.boolean(), remark: z.string().trim().max(1000).optional() })
  .refine((v) => v.approve || !!v.remark, { path: ['remark'], message: 'Say why it is rejected' });
export const clientBody = z
  .object({ decision: z.enum(['ACCEPTED', 'REJECTED', 'PENDING']), remark: z.string().trim().max(1000).optional() })
  .refine((v) => v.decision !== 'REJECTED' || (v.remark?.length ?? 0) >= 3, { path: ['remark'], message: "Give the client's reason for rejecting the cost" });
export const policyBody = z.object(Object.fromEntries(Object.keys(DEFAULT_RATES).map((k) => [k, money])) as Record<keyof CostRates, z.ZodNumber>).partial();

const RATE_KEYS = Object.keys(DEFAULT_RATES) as (keyof CostRates)[];
export const ratesOf = (d: Record<string, unknown> | null | undefined): CostRates => Object.fromEntries(RATE_KEYS.map((k) => [k, Number(d?.[k] ?? DEFAULT_RATES[k])])) as unknown as CostRates;

/**
 * Travel (fuel) rate per km comes from Recce cost > rates (the km rate Admin set there) once a version was saved; before that, the
 * Admin cost rates value is used. Applied to every plan, old or new, so the label and the amount always follow the live rate.
 */
export async function withLiveTravel(r: CostRates): Promise<CostRates> {
  const live = await ratesAt();
  // Once Recce cost rates were saved, the bike limit, the local travel by bus, the night rate and the food per day also follow them (one place for Admin to set).
  return live.version ? { ...r, fuelRatePerKm: live.rates.kmRate, bikeMaxKm: live.rates.bikeMaxKm, bikeLimitWholeTrip: live.rates.bikeKmBasis === 'DAY_TOTAL' ? 1 : 0, bikeCheckShops: live.rates.bikeCheckShops ?? 1, localBusPerDay: live.rates.localBusPerDay, busHomeLocalPerTrip: live.rates.busHomeLocalPerTrip, busLocalPerKm: live.rates.busLocalPerKm, suspenseBufferPercent: live.rates.suspenseBufferPercent, localReturnKm: live.rates.localReturnKm ?? DEFAULT_RATES.localReturnKm, stayPerNight: live.rates.stayPerNight, foodPerDay: live.rates.foodMode === 'DAILY_FLAT' ? live.rates.foodFlatPerDay : live.rates.dailyFoodMax } : r;
}

export async function getPolicy() {
  const d = await CostPolicy.findOneAndUpdate({ key: 'default' }, { $setOnInsert: { key: 'default' } }, { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }).lean();
  return withLiveTravel(ratesOf(d));
}
export async function updatePolicy(body: z.infer<typeof policyBody>, actor: Actor) {
  await getPolicy();
  const d = await CostPolicy.findOneAndUpdate({ key: 'default' }, { $set: { ...body, updatedBy: actor.id } }, { returnDocument: 'after' }).lean();
  await recordAudit({ actor, action: 'UPDATE', entity: 'CostPolicy', entityId: d!._id, changes: Object.entries(body).map(([field, newValue]) => ({ field, oldValue: null, newValue })), reason: 'Cost rates changed' });
  return ratesOf(d);
}

const PROJECT_FIELDS = 'code client clientDetails siteCount status targetDate owner createdBy assignedTo originName originLat originLng requirementType';
export async function requireProject(projectId: string) {
  const p = await Project.findOne({ _id: projectId, deletedAt: null }).select(PROJECT_FIELDS).lean();
  if (!p) throw AppError.notFound('Project not found');
  return p;
}
const originOf = (p: { originLat?: number | null; originLng?: number | null }): LatLng | null => (hasCoords({ lat: p.originLat, lng: p.originLng }) ? { lat: p.originLat as number, lng: p.originLng as number } : null);
/** Most vendors offered per area (registered ones and Zoho ones each), so the pick list stays readable. */
const MAX_OFFERED = 10;
const isoDay = (d?: Date | null) => (d ? d.toISOString().slice(0, 10) : undefined);
const districtRe = (name: string) => new RegExp(`^\\s*${escapeRegex(name.trim())}\\s*$`, 'i');
/** The shops of one plan area: its cluster key, else its district. */
export const legShopFilter = (projectId: string, leg: { key: string; district?: string | null; clustered?: boolean | null; slot?: number | null }) =>
  ({ project: projectId, deletedAt: null, ...(leg.clustered ? { planArea: leg.key } : { district: districtRe(leg.district ?? ''), ...slotFilter(leg.slot) }) });
/** 2026-12-20: shops of one Slot (unset on a shop = Slot 1). */
export const slotFilter = (slot?: number | null) => (slot && slot > 1 ? { slot } : { slot: { $in: [null, 1] } });

export type LegDoc = {
  key: string; name: string; district?: string | null; shops: number; distanceKm?: number | null; firstShopKm?: number | null; vendorKm?: number | null; routeKm?: number | null; deadline?: string | null;
  channel?: Channel | null; vendor?: Types.ObjectId | null; vendorName?: string | null; vendorRate?: number | null; cardRate?: number | null; cardFarRate?: number | null;
  vendorOther?: number | null; tripStart?: string | null; tripEnd?: string | null; clientsShared?: number | null; otherAmount?: number | null; clustered?: boolean | null; autoSelected?: boolean | null;
  transport?: Transport | null; transportReason?: string | null; stayOverride?: boolean | null; stayReason?: string | null;
  stayAmountOverride?: number | null; scheduled?: boolean | null; splitFrom?: string | null; farPrice?: boolean | null; slot?: number | null;
  /** One stop of a run that covers several areas (see costing.chain.ts); `solo` = the numbers the area had on its own. */
  trip?: { key: string; shops: number; km: number; pos?: number; solo?: { routeKm?: number | null; firstShopKm?: number | null; tripStart?: string | null; tripEnd?: string | null } | null } | null;
};
export const legInput = (l: LegDoc): LegInput => ({
  shops: l.shops, distanceKm: l.distanceKm ?? 0, firstShopKm: l.firstShopKm, vendorKm: l.vendorKm, routeKm: l.routeKm, tripStart: l.tripStart, tripEnd: l.tripEnd, clientsShared: l.clientsShared ?? 1,
  otherAmount: l.otherAmount ?? 0, vendorRate: l.vendorRate, vendorOther: l.vendorOther ?? 0, cardRate: l.cardRate, cardFarRate: l.cardFarRate,
  transport: l.transport, transportReason: l.transportReason, stayOverride: l.stayOverride, stayReason: l.stayReason,
  stayAmountOverride: l.stayAmountOverride, farPrice: l.farPrice,
  ...(l.trip?.shops ? { tripShare: Math.min(1, l.shops / l.trip.shops), tripShops: l.trip.shops, tripKm: l.trip.km } : {}),
});

/** What an area gets back when its shared trip is undone: the km, first-shop km and trip dates it had on its own. */
export function soloPatch(l: Pick<LegDoc, 'trip' | 'routeKm' | 'firstShopKm' | 'tripStart' | 'tripEnd'>): Partial<LegDoc> {
  const s = l.trip?.solo;
  return { routeKm: s?.routeKm ?? l.routeKm ?? null, firstShopKm: s?.firstShopKm ?? l.firstShopKm ?? null, tripStart: s?.tripStart ?? l.tripStart ?? null, tripEnd: s?.tripEnd ?? l.tripEnd ?? null, trip: null };
}
/** The keys of the legs that share a trip with this one (itself included), or just itself. */
export const tripMates = (legs: { key: string; trip?: LegDoc['trip'] }[], key: string) => {
  const t = legs.find((l) => l.key === key)?.trip?.key;
  return t ? legs.filter((l) => l.trip?.key === t).map((l) => l.key) : [key];
};
/** Undoes the shared trip of one area: every area of that trip is priced on its own again. Returns the names of the areas that were released. */
export function releaseTripOf(legs: { key: string; name: string; set: (v: Record<string, unknown>) => unknown; toObject: () => LegDoc }[], key: string): string[] {
  const t = legs.find((l) => l.key === key)?.toObject().trip?.key;
  if (!t) return [];
  const names: string[] = [];
  for (const l of legs) {
    const o = l.toObject();
    if (o.trip?.key !== t) continue;
    l.set({ ...soloPatch(o), trip: undefined });
    names.push(l.name);
  }
  return names;
}

const wallDate = (wall: string) => new Date(`${wall}:00+05:30`);
/**
 * The calculation input of a leg. A leg whose trip dates were given by Operations (the recce schedule or an edit) takes food and stay
 * from the Recce cost rate settings: meal windows with the minimum overlap and daily maximum, the night rate and the stay cap.
 * Legs without such dates keep the earlier calculation unchanged.
 */
async function legCalcInput(l: LegDoc, projectId?: string): Promise<LegInput> {
  const withFare = legInput(l);
  // A saved vendor choice from before the vendor's distance was kept: work it out now, so the far price never follows the start point.
  if (l.channel === 'VENDOR' && l.vendor && l.vendorKm == null && projectId) withFare.vendorKm = await vendorKmForLeg(String(l.vendor), l, projectId);
  if (!l.scheduled || !l.tripStart || !l.tripEnd) return withFare;
  const { rates } = await ratesAt(wallDate(l.tripStart));
  return { ...withFare, ...scheduledExtras(l.tripStart, l.tripEnd, rates) };
}

function scheduledExtras(start: string, end: string, rates: Parameters<typeof foodSuggestion>[2]) {
  const f = foodSuggestion(wallDate(start), wallDate(end), rates);
  return { foodNote: foodNoteOf(f.days), foodAmount: f.suggested, foodMeals: f.days.reduce((a, d) => a + (d.meals.length || (d.suggested > 0 ? 1 : 0)), 0), stayRate: rates.stayPerNight, stayCap: rates.stayMaxAmount };
}

/** The shops grouped by district: how many, how many have a map position, and where they are on average. */
async function districtSummary(projectId: string) {
  const rows = await Site.aggregate([
    { $match: { project: new Types.ObjectId(projectId), deletedAt: null } },
    {
      $group: {
        _id: { $toLower: { $trim: { input: { $ifNull: ['$district', ''] } } } },
        name: { $first: '$district' },
        shops: { $sum: 1 },
        located: { $sum: { $cond: [{ $and: [{ $ne: [{ $ifNull: ['$lat', null] }, null] }, { $ne: [{ $ifNull: ['$lng', null] }, null] }] }, 1, 0] } },
        lat: { $avg: '$lat' },
        lng: { $avg: '$lng' },
      },
    },
    { $sort: { shops: -1, _id: 1 } },
  ]);
  return rows.map((r) => ({
    key: normKey(r._id) || 'no-district',
    name: (r.name ? String(r.name).trim() : '') || null,
    shops: r.shops as number,
    located: r.located as number,
    centre: r.lat != null && r.lng != null ? ({ lat: r.lat, lng: r.lng } as LatLng) : null,
  }));
}

/** The plan (or an empty starting point), with every figure worked out, the shops by district and the real expenses. */
export async function getPlan(projectId: string) {
  const project = await requireProject(projectId);
  const [saved, policy, sqft, expenses, districts] = await Promise.all([
    CostPlan.findOne({ project: projectId }).lean(),
    getPolicy(),
    Site.aggregate([{ $match: { project: new Types.ObjectId(projectId), deletedAt: null } }, { $group: { _id: null, s: { $sum: '$sqft' }, n: { $sum: 1 } } }]),
    listExpenses(projectId),
    districtSummary(projectId),
  ]);
  const plan = saved ?? { _id: null, project: projectId, legs: [] as LegDoc[], status: 'DRAFT' as const, clientDecision: 'PENDING' as const };
  const rates = saved?.rates ? await withLiveTravel(ratesOf(saved.rates as Record<string, unknown>)) : policy;
  const origin = originOf(project);
  const legs = await Promise.all((plan.legs as unknown as LegDoc[]).map(async (l) => ({ ...l, vendor: l.vendor ? String(l.vendor) : null, calc: calculateLeg(await legCalcInput(l, projectId), rates) })));
  const totals = totalsOf(legs);
  // Areas done in one run (trip chaining): one row per run for the screen.
  const runs = new Map<string, { key: string; areas: { key: string; name: string; shops: number; km: number; total: number; pos: number; soloKm: number | null }[]; shops: number; km: number; days: number; nights: number; total: number }>();
  for (const l of legs) {
    const t = l.trip;
    if (!t?.key || l.channel !== 'IN_HOUSE') continue;
    const r = runs.get(t.key) ?? { key: t.key, areas: [], shops: t.shops, km: t.km, days: l.calc.inHouse.days, nights: l.calc.inHouse.nights, total: 0 };
    r.areas.push({ key: l.key, name: l.name, shops: l.shops, km: l.routeKm ?? 0, total: l.calc.inHouse.total, pos: t.pos ?? 0, soloKm: t.solo?.routeKm ?? null });
    r.total = Math.round((r.total + l.calc.inHouse.total) * 100) / 100;
    runs.set(t.key, r);
  }
  // The areas of a run in the order the team visits them.
  for (const r of runs.values()) r.areas.sort((a, b) => a.pos - b.pos);
  const totalSqft = Math.round((sqft[0]?.s ?? 0) * 100) / 100;
  const allChosen = legs.length > 0 && totals.chosenLegs === legs.length;
  const inHouse = legs
    .filter((l) => l.channel === 'IN_HOUSE')
    .reduce((a, l) => ({ food: a.food + l.calc.inHouse.food, stay: a.stay + l.calc.inHouse.stay, fuel: a.fuel + l.calc.inHouse.fuel, other: a.other + l.calc.inHouse.other, total: a.total + l.calc.inHouse.total }), { food: 0, stay: 0, fuel: 0, other: 0, total: 0 });
  // 2026-12-22: slots whose areas are approved or waiting for approval (same rule as the engine apply guard): Pre-setup shows them read only.
  const locked = await lockedLines(projectId);
  const bySlot = new Map<number, { locked: number; approved: number; total: number }>();
  for (const l of legs) {
    const s = (l as { slot?: number | null }).slot ?? 1;
    const x = bySlot.get(s) ?? { locked: 0, approved: 0, total: 0 };
    x.total += 1;
    const why = locked.get(l.key);
    if (why) { x.locked += 1; if (why === 'already approved') x.approved += 1; }
    bySlot.set(s, x);
  }
  const legKeys = new Set(legs.map((l) => l.key));
  if ([...locked.keys()].some((k) => !legKeys.has(k))) { const x = bySlot.get(1) ?? { locked: 0, approved: 0, total: 0 }; x.locked += 1; bySlot.set(1, x); }
  const lockedSlots = [...bySlot.entries()].filter(([, x]) => x.locked > 0).map(([slot, x]) => ({ slot, status: x.total > 0 && x.approved === x.total ? ('APPROVED' as const) : ('PENDING' as const) }));
  return {
    plan: { ...plan, legs },
    lockedSlots,
    saved: !!saved,
    rates,
    policy,
    totals,
    trips: [...runs.values()],
    districts: districts.map((d) => ({ key: d.key, name: d.name, shops: d.shops, located: d.located, distanceKm: origin && d.centre ? roadKm(origin, d.centre) : null })),
    project: { deadline: isoDay(project.targetDate), origin: origin ? { name: project.originName ?? 'Start point', ...origin } : null, status: project.status },
    shopsRecorded: sqft[0]?.n ?? 0,
    totalSqft,
    inHouseByCategory: inHouse,
    // What the client is shown after the recce: the chosen channels' total, per shop and per square foot.
    clientCost: allChosen ? { total: totals.chosenTotal, perShop: totals.perShop, perSqft: totalSqft ? Math.round((totals.chosenTotal / totalSqft) * 100) / 100 : null } : null,
    actual: { ...expenses.totals, byCategory: expenses.byCategory, perShop: totals.shops ? Math.round((expenses.totals.all / totals.shops) * 100) / 100 : 0 },
  };
}

/** 2026-12-21: each loaded plan's areas as they were, so a save can tell which areas it changed. */
const legSnapshots = new WeakMap<object, Map<string, { sig: string; slot: number }>>();
const legSig = (l: unknown) => JSON.stringify(l, (k, v) => (k === '_id' ? undefined : v));
const legsNow = (plan: InstanceType<typeof CostPlan>) =>
  new Map((plan.legs as unknown as { toObject: () => LegDoc }[]).map((d) => { const l = d.toObject(); return [l.key, { sig: legSig(l), slot: l.slot ?? 1 }]; }));
/**
 * 2026-12-21: true when the only changed areas are areas of a new shop slot (Slot 2+) that are not in the sent version yet.
 * The sent lines then stay open for the Operation Head; the new slot is sent as the next version.
 */
async function onlyNewSlotAreas(plan: InstanceType<typeof CostPlan>) {
  const before = legSnapshots.get(plan);
  if (!before || plan.approvalFlow !== 'HEAD') return false;
  const now = legsNow(plan);
  const changed = [...new Set([...before.keys(), ...now.keys()])].filter((k) => before.get(k)?.sig !== now.get(k)?.sig);
  if (!changed.length || changed.some((k) => (now.get(k) ?? before.get(k))!.slot <= 1)) return false;
  const v = await PlanVersion.findOne({ project: plan.project }).sort({ versionNo: -1 }).select('items.legKey').lean();
  const sent = new Set(((v?.items ?? []) as { legKey?: string }[]).map((i) => i.legKey));
  return !changed.some((k) => sent.has(k));
}

/** Any edit to the numbers voids a confirmation or approval: the plan must be submitted again. */
async function reopen(plan: InstanceType<typeof CostPlan>) {
  if (plan.status === 'DRAFT') return;
  if (await onlyNewSlotAreas(plan)) { plan.set({ newSlotPending: true }); return; }
  // Head approval flow: shops already given out stay given (assignedAt kept); only the changed lines need a new approval.
  const keep = plan.approvalFlow === 'HEAD';
  plan.set({ status: 'DRAFT', justification: undefined, reviewRemark: undefined, reviewedBy: undefined, reviewedAt: undefined, requestedBy: undefined, requestedAt: undefined, ...(keep ? {} : { assignedAt: undefined, assignedBy: undefined }) });
}
async function loadEditable(projectId: string, actor: Actor, create = true) {
  await requireProject(projectId);
  await assertNotCancelled(projectId);
  let plan = await CostPlan.findOne({ project: projectId });
  if (!plan) {
    if (!create) throw AppError.conflict('Create the plan from the shops first');
    plan = new CostPlan({ project: projectId, rates: await getPolicy(), createdBy: actor.id, updatedBy: actor.id });
  }
  legSnapshots.set(plan, legsNow(plan));
  if (env.PLAN_LOCK_AFTER_CLIENT_ACCEPT === 'true' && plan.clientDecision === 'ACCEPTED') throw AppError.conflict('The client already accepted this cost, so it can no longer be edited');
  return plan;
}

/** Builds (or refreshes) the areas from the project's shops: one per district, keeping anything already filled in. */
export async function syncLegs(projectId: string, actor: Actor) {
  const project = await requireProject(projectId);
  // 2026-12-20: rebuilding the areas by district would drop approved areas and the areas of later slots.
  if ((await lockedLines(projectId)).size) throw AppError.conflict('Some areas are approved or waiting for approval: the areas cannot be rebuilt. Use the recce engine for the new slot instead');
  if (await CostPlan.exists({ project: projectId, 'legs.slot': { $gt: 1 } })) throw AppError.conflict('This plan has areas of more than one slot: use the recce engine for each slot instead');
  const plan = await loadEditable(projectId, actor);
  const groups = await districtSummary(projectId);
  if (!groups.length) throw AppError.conflict('This project has no shops yet. Extract the shops from the attached sheet first');
  const origin = originOf(project);
  const before = (plan.legs as unknown as LegDoc[]).map((l) => `${l.key}:${l.shops}`).join('|');
  const old = new Map((plan.legs as unknown as { toObject: () => LegDoc }[]).map((l) => [l.toObject().key, l.toObject()]));
  const legs = groups.map((g) => {
    const prev = old.get(g.key);
    const distance = origin && g.centre ? roadKm(origin, g.centre) : 0;
    const base = { key: g.key, name: g.name ?? 'No district', district: g.name ?? undefined, shops: g.shops };
    return prev
      ? { ...prev, ...base, distanceKm: prev.distanceKm || distance }
      : { ...base, distanceKm: distance, deadline: isoDay(project.targetDate), vendorOther: 0, clientsShared: 1, otherAmount: 0 };
  });
  // A shared trip is undone when one of its areas changed its shops or is gone: the areas are priced on their own again.
  const nowByKey = new Map(legs.map((l) => [l.key, l]));
  const broken = new Set<string>();
  for (const [k, o] of old) if (o.trip && nowByKey.get(k)?.shops !== o.shops) broken.add(o.trip.key);
  const fixed = legs.map((l) => { const t = (l as LegDoc).trip; return t && broken.has(t.key) ? { ...l, ...soloPatch(l as LegDoc), trip: undefined } : l; });
  plan.set({ legs: fixed, updatedBy: actor.id });
  if (legs.map((l) => `${l.key}:${l.shops}`).join('|') !== before) await reopen(plan);
  await plan.save();
  await recordAudit({ actor, action: 'COST_SYNC', entity: 'CostPlan', entityId: plan._id, project: projectId, reason: `${legs.length} area(s) from ${groups.reduce((a, g) => a + g.shops, 0)} shops` });
  return getPlan(projectId);
}

/** Saves what Operations entered for every area: channel, vendor and bargained price, trip dates, route km. */
export async function saveLegs(projectId: string, body: z.infer<typeof legsBody>, actor: Actor) {
  const plan = await loadEditable(projectId, actor);
  const ids = [...new Set(body.legs.map((l) => l.vendorId).filter(Boolean))] as string[];
  const vendors = await Vendor.find({ _id: { $in: ids }, deletedAt: null }).select('name status ratePerShop farRatePerShop').lean();
  const byId = new Map(vendors.map((v) => [String(v._id), v]));
  const before = new Map((plan.legs as unknown as { toObject: () => LegDoc }[]).map((l) => [l.toObject().key, l.toObject()]));
  const legs = body.legs.map(({ vendorId, ...l }) => {
    const v = vendorId ? byId.get(vendorId) : undefined;
    if (vendorId && !v) throw AppError.notFound('Vendor not found');
    if (l.channel === 'VENDOR' && v && v.status !== 'ACTIVE') throw AppError.conflict(`${v.name} is not an active vendor`);
    const was = before.get(l.key);
    // A choice stays "auto-selected" until a person changes the channel or the vendor.
    const sameChoice = !!was && (was.channel ?? null) === (l.channel ?? null) && String(was.vendor ?? '') === String(v?._id ?? '');
    return { ...l, firstShopKm: was?.firstShopKm ?? null, scheduled: !!was?.scheduled, clustered: !!was?.clustered, autoSelected: sameChoice && !!was?.autoSelected, vendor: v?._id ?? null, vendorName: v?.name ?? null, cardRate: v?.ratePerShop ?? null, cardFarRate: v?.farRatePerShop ?? null, channel: l.channel ?? null, ...(was?.trip ? { trip: was.trip } : {}) };
  });
  // Areas done in one run keep it. If a person changes who does one of them, its shops, km or dates, the run is undone: every area of it
  // is priced on its own again (the area that was edited keeps the dates it was given).
  const changedKeys = new Set<string>();
  for (const l of legs) {
    const w = before.get(l.key);
    if (!w?.trip) continue;
    const moved = (w.channel ?? null) !== (l.channel ?? null) || String(w.vendor ?? '') !== String(l.vendor ?? '') || w.shops !== l.shops || (w.routeKm ?? null) !== (l.routeKm ?? null) || (w.tripStart ?? null) !== (l.tripStart ?? null) || (w.tripEnd ?? null) !== (l.tripEnd ?? null);
    if (moved) changedKeys.add(l.key);
  }
  const undoneRuns = new Set(legs.filter((l) => changedKeys.has(l.key)).map((l) => (l as { trip?: LegDoc['trip'] }).trip?.key));
  const undoneNames: string[] = [];
  const legsOut = legs.map((l) => {
    const t = (l as { trip?: LegDoc['trip'] }).trip;
    if (!t || !undoneRuns.has(t.key)) return l;
    undoneNames.push(l.name);
    const back = soloPatch({ trip: t, routeKm: l.routeKm, firstShopKm: l.firstShopKm, tripStart: l.tripStart, tripEnd: l.tripEnd });
    return { ...l, routeKm: back.routeKm, firstShopKm: back.firstShopKm, ...(changedKeys.has(l.key) ? {} : { tripStart: back.tripStart, tripEnd: back.tripEnd }), trip: undefined };
  });
  if (body.refreshRates) plan.set({ rates: (await getPolicy()) as unknown as Record<string, number> });
  // A transport or stay choice that goes against the suggestion must carry its reason.
  const planRates = plan.rates && !body.refreshRates ? await withLiveTravel(ratesOf(plan.rates as unknown as Record<string, unknown>)) : await getPolicy();
  const missing = (await Promise.all(legs.map(async (l) => calculateLeg(await legCalcInput(l as unknown as LegDoc, projectId), planRates).missing.map((m) => `${l.name}: ${m}`)))).flat();
  if (missing.length) throw AppError.badRequest(missing[0]!, missing);
  plan.set({ legs: legsOut, updatedBy: actor.id });
  await reopen(plan);
  await plan.save();
  const changes = legs.flatMap((l) => {
    const was = before.get(l.key);
    const now = l.channel === 'VENDOR' ? `Vendor: ${l.vendorName ?? '-'}` : l.channel === 'IN_HOUSE' ? 'In-house' : 'Not chosen';
    const old = was?.channel === 'VENDOR' ? `Vendor: ${was.vendorName ?? '-'}` : was?.channel === 'IN_HOUSE' ? 'In-house' : 'Not chosen';
    return now === old ? [] : [{ field: `${l.name}: who does it`, oldValue: old, newValue: now }];
  });
  if (undoneNames.length) changes.push({ field: 'Shared trip', oldValue: undoneNames.join(' + '), newValue: 'Undone: each area is priced on its own round trip again' });
  await recordAudit({ actor, action: 'UPDATE', entity: 'CostPlan', entityId: plan._id, project: projectId, changes, reason: `${legs.length} area(s) saved` });
  return getPlan(projectId);
}

/** Road route for one area's shops: total km over real roads, days, time and a Google Maps link for each day. */
export async function routeLeg(projectId: string, key: string, actor: Actor, shopsPerDay = 8) {
  const project = await requireProject(projectId);
  const plan = await loadEditable(projectId, actor, false);
  const leg = plan.legs.find((l) => l.key === key);
  if (!leg) throw AppError.notFound('That area is not in the plan');
  const origin = originOf(project);
  if (!origin) throw AppError.conflict('Set the start point (office / hub) on the Shop Allocation map first');
  const filter = leg.district ? { district: districtRe(leg.district) } : { $or: [{ district: null }, { district: '' }] };
  const rows = await Site.find({ project: projectId, deletedAt: null, ...filter }).select('seq siteCode shopName dealerName district location address1 address2 address3 pincode lat lng').sort({ seq: 1 }).lean();
  const located = rows.filter((r) => hasCoords(r)) as unknown as RouteSite[];
  if (!located.length) throw AppError.conflict(`None of the ${rows.length} shop(s) in ${leg.name} has a map position. Use “Locate shops” first`);
  const route = await planRoute(origin, located, shopsPerDay);
  const farthest = Math.max(...located.map((s) => roadKm(origin, s)));
  leg.set({ routeKm: route.totalKm, distanceKm: Math.round(farthest * 10) / 10 });
  await reopen(plan);
  plan.updatedBy = actor.id as never;
  await plan.save();
  return {
    ...(await getPlan(projectId)),
    route: { key, located: located.length, missing: rows.length - located.length, roadDistance: route.roadDistance, warning: route.warning, totalKm: route.totalKm, days: route.days.map((d) => ({ day: d.day, km: d.km, minutes: d.minutes, stops: d.stops.length, source: d.source, provider: d.provider, mode: d.mode, googleUrl: d.googleUrl, googleAddressUrl: d.googleAddressUrl })) },
  };
}

export const roadPathBody = z.object({
  siteIds: z.array(objectId).min(1).max(300),
  origin: z.object({ lat: z.coerce.number().min(-90).max(90), lng: z.coerce.number().min(-180).max(180) }).optional(),
});

// Google Routes is a paid call; the same route is asked for again whenever someone hovers a card, so keep each answer for a while.
const ROAD_PATH_TTL_MS = 60 * 60 * 1000;
const roadPathCache = new Map<string, { at: number; value: Awaited<ReturnType<typeof computeRoadPath>> }>();
/** computeRoadPath with the hour-long memory; the planner map and the planner's cost both ask through here so they agree. */
export async function cachedRoadPath(points: TripPoint[]) {
  const key = points.map((p) => `${p.lat.toFixed(5)},${p.lng.toFixed(5)}${p.address ? `@${p.address}` : ''}`).join('|');
  const hit = roadPathCache.get(key);
  if (hit && Date.now() - hit.at < ROAD_PATH_TTL_MS) return hit.value;
  const value = await computeRoadPath(points);
  if (value.ok) {
    if (roadPathCache.size > 500) roadPathCache.clear();
    roadPathCache.set(key, { at: Date.now(), value });
  }
  return value;
}
/** Google allows 25 stops between the two ends, so a longer route is asked for in consecutive pieces. */
const ROAD_PATH_PIECE = 24;

export async function computeRoadPath(points: TripPoint[]) {
  const all = [...points, points[0]!]; // start, the stops in the given order, back to the start
  const path: [number, number][] = [];
  let km = 0, minutes = 0, provider: string | null = null, mode: string | null = null;
  const legs: { km: number; minutes: number; to?: LatLng; from?: LatLng }[] = [];
  for (let i = 0; i < all.length - 1; i += ROAD_PATH_PIECE + 1) {
    const piece = all.slice(i, Math.min(i + ROAD_PATH_PIECE + 2, all.length));
    const { trip, issue } = await roadTripResult(piece.slice(0, -1), { end: piece[piece.length - 1]!, keepOrder: true });
    if (!trip) return { ok: false as const, issue: issue ?? 'No road route was found' };
    path.push(...trip.path); legs.push(...trip.legs);
    km += trip.km; minutes += trip.minutes; provider = trip.source; mode = trip.mode;
  }
  return { ok: true as const, provider, mode, km: Math.round(km * 10) / 10, minutes, path, legs };
}

/**
 * The real road route (Google, two-wheeler) through the given shops in the given order, round trip from the start point, for the
 * planner map. Nothing is saved. Straight lines are never made up: when no road service answers, `issue` says why.
 */
export async function roadPath(projectId: string, body: z.infer<typeof roadPathBody>) {
  const project = await requireProject(projectId);
  const origin = body.origin ?? originOf(project);
  if (!origin) throw AppError.conflict('Set the start point (office / hub) first');
  const rows = await Site.find({ project: projectId, deletedAt: null, _id: { $in: body.siteIds } }).select('lat lng geoQuality').lean();
  const byId = new Map(rows.map((r) => [String(r._id), r]));
  const used = body.siteIds.filter((id) => { const r = byId.get(id); return r && hasCoords(r); });
  // The road line and the pin are both worked out from the SAME stored position, so the road ends right beside the pin. (Sending the
  // written address to Google Routes let it pick a different place than the pin, which drew long dashed lines to nowhere.)
  const stops: TripPoint[] = used.map((id) => { const r = byId.get(id)!; return { lat: r.lat as number, lng: r.lng as number }; });
  if (!stops.length) throw AppError.conflict('None of these shops has a map position yet');
  const value = await cachedRoadPath([origin, ...stops]);
  if (!value.ok) return { ...value, stopsAt: [], originRoad: null, stops: stops.length, missing: body.siteIds.length - stops.length };
  // The pin is the stored position (exact when it came from an address / listing / GPS / typed by hand; otherwise the nearest known
  // area, which the screen says); the road line ends on the road in front of it (leg i ends at stop i).
  const stopsAt = used.flatMap((siteId, i) => {
    const road = value.legs[i]?.to;
    const q = byId.get(siteId)?.geoQuality;
    return road ? [{ siteId, pin: { lat: stops[i]!.lat, lng: stops[i]!.lng }, road, exact: q === 'ADDRESS' || q === 'MANUAL' || q === 'GPS' }] : [];
  });
  const originAddress = await addressOfPlace(origin);
  return { ...value, stopsAt, originRoad: value.legs[0]?.from ?? null, originAddress, stops: stops.length, missing: body.siteIds.length - stops.length };
}

const placeNames = new Map<string, string | null>();
/** What Google Maps calls the spot the start point sits on, so a wrongly pinned start point is easy to notice. */
async function addressOfPlace(p: LatLng) {
  const key = `${p.lat.toFixed(5)},${p.lng.toFixed(5)}`;
  if (placeNames.has(key)) return placeNames.get(key) ?? null;
  try {
    const a = await googleAddressAt(p);
    if (placeNames.size > 500) placeNames.clear();
    placeNames.set(key, a);
    return a;
  } catch { return null; }
}

/**
 * Google Maps links for one area's shops, built from their written addresses (no map position needed): the shops in entry order,
 * eight to a day, each day starting and ending at the start point. Open them to see the stops and the distance in Google Maps.
 */
export async function legMapLinks(projectId: string, key: string, perDay = 8) {
  const project = await requireProject(projectId);
  const plan = await CostPlan.findOne({ project: projectId }).lean();
  const leg = (plan?.legs as unknown as LegDoc[] | undefined)?.find((l) => l.key === key);
  if (!leg) throw AppError.notFound('That area is not in the plan');
  const filter = leg.district ? { district: districtRe(leg.district) } : { $or: [{ district: null }, { district: '' }] };
  const rows = await Site.find({ project: projectId, deletedAt: null, ...filter }).select('seq siteCode shopName dealerName district location address1 address2 address3 pincode lat lng').sort({ seq: 1 }).lean();
  const origin = originOf(project);
  const days: { day: number; stops: number; googleUrl: string }[] = [];
  for (let i = 0; i < rows.length; i += perDay) {
    const chunk = rows.slice(i, i + perDay);
    days.push({ day: days.length + 1, stops: chunk.length, googleUrl: googleMapsAddressUrl(origin, chunk.map((c) => ({ address: addressOf(c as unknown as RouteSite), at: hasCoords(c) ? { lat: c.lat as number, lng: c.lng as number } : undefined }))) });
  }
  return { key, shops: rows.length, days };
}

/** Operations submits the finished plan. Anything over a limit goes to admin as a special approval; the rest is confirmed. */
export async function submitPlan(projectId: string, body: z.infer<typeof submitBody>, actor: Actor) {
  const project = await requireProject(projectId);
  const plan = await loadEditable(projectId, actor, false);
  const view = await getPlan(projectId);
  if (!view.plan.legs.length) throw AppError.conflict('There are no areas in the plan yet');
  const open = view.plan.legs.filter((l) => !l.channel);
  if (open.length) throw AppError.conflict(`Choose in-house or a vendor for: ${open.map((l) => l.name).join(', ')}`);
  const needs = view.totals.needsApproval;
  if (needs && (body.justification?.length ?? 0) < 5) throw new AppError(422, 'VALIDATION_ERROR', 'Validation failed', [{ path: 'justification', message: 'Part of this plan is over the cost limit. Explain why it is needed' }]);
  plan.set({ status: needs ? 'APPROVAL_PENDING' : 'CONFIRMED', justification: body.justification, requestedBy: actor.id, requestedAt: new Date(), reviewRemark: undefined, reviewedBy: undefined, reviewedAt: undefined, updatedBy: actor.id });
  await plan.save();
  await recordAudit({ actor, action: needs ? 'COST_APPROVAL_REQUEST' : 'COST_CONFIRM', entity: 'CostPlan', entityId: plan._id, project: projectId, reason: body.justification });
  if (needs) await notifyApprovers(project, `Special approval needed: ${project.code}`, `${view.totals.reasons.join(' ')} Reason given: ${body.justification}`, `cost-request:${plan._id}:${plan.requestedAt?.getTime()}`, actor);
  return getPlan(projectId);
}

/** Admin / Finance approve or reject the special-approval request. */
export async function decideApproval(projectId: string, body: z.infer<typeof decideBody>, actor: Actor) {
  const project = await requireProject(projectId);
  const plan = await CostPlan.findOne({ project: projectId });
  if (!plan || plan.status !== 'APPROVAL_PENDING') throw AppError.conflict('There is no special approval waiting for this project');
  if (plan.approvalFlow === 'HEAD') throw AppError.conflict('This plan is approved by the Operation Head, not here');
  plan.set({ status: body.approve ? 'APPROVED' : 'REJECTED', reviewRemark: body.remark, reviewedBy: actor.id, reviewedAt: new Date(), updatedBy: actor.id });
  await plan.save();
  await recordAudit({ actor, action: 'COST_APPROVAL', entity: 'CostPlan', entityId: plan._id, project: projectId, changes: [{ field: 'status', oldValue: 'APPROVAL_PENDING', newValue: plan.status }], reason: body.remark });
  const client = { name: await clientNameOf(project) };
  await notify({
    kind: 'COST_APPROVAL', recipients: [plan.requestedBy, project.assignedTo], actorId: actor.id,
    title: `Special approval ${body.approve ? 'granted' : 'rejected'}: ${project.code}`,
    body: body.approve ? `Your recce plan was approved.${body.remark ? ` ${body.remark}` : ''}` : `Your recce plan was rejected: ${body.remark}. Change it and submit again.`,
    project: { _id: project._id, code: project.code, clientName: client?.name ?? undefined }, dedupe: (r) => `cost-decision:${plan._id}:${plan.reviewedAt?.getTime()}:${r}`,
  });
  return getPlan(projectId);
}

/** Head approval flow: the lines of the latest version; null for an older plan (Finance special approval, no gate here). */
export async function headLines(plan: { project: Types.ObjectId; approvalFlow?: string | null }): Promise<PlanItem[] | null> {
  if (plan.approvalFlow !== 'HEAD') return null;
  const v = await PlanVersion.findOne({ project: plan.project }).sort({ versionNo: -1 }).lean();
  return (v?.items as PlanItem[] | undefined) ?? [];
}
/** An approved line still describes the area as the plan has it now (same channel, same vendor). */
const lineMatchesLeg = (i: PlanItem, leg: { channel?: string | null; vendor?: unknown }) =>
  i.status === 'APPROVED' && i.kind === leg.channel && (i.kind !== 'VENDOR' || String(i.vendor) === String(leg.vendor));
/**
 * Lines of an area that may go out now. A vendor area: only when its line is approved. An in-house area goes person by
 * person (2026-12-10): each finally approved person takes their own shops, while a rejected or waiting person's shops wait.
 */
const goLines = (mine: PlanItem[], leg: { channel?: string | null; vendor?: unknown }) =>
  leg.channel === 'IN_HOUSE' ? mine.filter((i) => lineMatchesLeg(i, leg)) : mine.length && mine.every((i) => lineMatchesLeg(i, leg)) ? mine : [];
/** Plan is live for the logins / suspense: assigned (older plans), or Head flow with shops given out. */
const isLive = (plan: { status?: string | null; approvalFlow?: string | null; assignedAt?: Date | null }) => plan.status === 'ASSIGNED' || (plan.approvalFlow === 'HEAD' && !!plan.assignedAt);

/** The final step: gives every area's shops to the chosen in-house team or vendor (what Shop Allocation then shows). */
export async function assignPlan(projectId: string, actor: Actor) {
  await requireProject(projectId);
  await assertNotCancelled(projectId);
  const plan = await CostPlan.findOne({ project: projectId });
  if (!plan) throw AppError.conflict('There is no plan yet');
  // Head approval flow: only finally approved lines go out (vendor: the whole area; in-house: each approved person's shops).
  const lines = await headLines(plan);
  if (lines) {
    if (plan.status === 'DRAFT') throw AppError.conflict('The plan was changed after it was sent. Send it for approval again');
    if (!lines.some((i) => i.status === 'APPROVED')) throw AppError.conflict('Nothing in this plan is approved by the Operation Head yet');
  } else if (!['CONFIRMED', 'APPROVED', 'ASSIGNED'].includes(plan.status)) throw AppError.conflict('Submit the plan, and get any special approval, before assigning the shops');
  let assigned = 0;
  const skipped: string[] = [];
  for (const leg of plan.legs) {
    if (!leg.channel || !leg.district) { skipped.push(leg.name); continue; }
    const all = lines?.filter((i) => i.legKey === leg.key) ?? null;
    const mine = all ? goLines(all, leg) : null;
    if (all && mine && !mine.length) { skipped.push(`${leg.name} (not approved)`); continue; }
    if (all && mine && mine.length < all.length) skipped.push(`${leg.name}: ${all.length - mine.length} person(s) not approved yet`);
    if (leg.channel === 'VENDOR') {
      const v = leg.vendor ? await Vendor.findOne({ _id: leg.vendor, deletedAt: null }).select('name status').lean() : null;
      if (!v || v.status !== 'ACTIVE') throw AppError.conflict(`${leg.vendorName ?? 'The vendor'} for ${leg.name} is no longer active`);
    }
    const now = new Date();
    // Head flow: only the approved shops, and only those not already with the approved person / vendor (a later
    // "assign" for newly approved areas must not take back the shops already given out).
    const filters = mine
      ? mine.map((i) => ({
          project: projectId, deletedAt: null, _id: { $in: i.siteIds },
          $or: i.kind === 'VENDOR' ? [{ channel: { $ne: 'VENDOR' as const } }, { vendor: { $ne: i.vendor } }] : [{ channel: { $ne: 'IN_HOUSE' as const } }, { assignedTo: { $nin: [null, i.employee] } }],
        }))
      : [legShopFilter(projectId, leg)];
    for (const filter of filters) {
    const r = await Site.updateMany(
      filter,
      // A fresh allocation clears any earlier login assignment: Operations picks the login again afterwards.
      leg.channel === 'VENDOR'
        ? { $set: { channel: 'VENDOR', vendor: leg.vendor, allocatedAt: now, allocatedBy: actor.id, status: 'PENDING' }, $unset: { assignedTo: 1, assignedToAt: 1, assignedToBy: 1 } }
        : { $set: { channel: 'IN_HOUSE', allocatedAt: now, allocatedBy: actor.id, status: 'PENDING' }, $unset: { vendor: 1, assignedTo: 1, assignedToAt: 1, assignedToBy: 1 } },
    );
    assigned += r.modifiedCount;
    if (r.modifiedCount > 0) await notifyNewShops(projectId, leg.channel === 'VENDOR' ? { kind: 'VENDOR', vendorId: String(leg.vendor) } : { kind: 'IN_HOUSE' }, r.modifiedCount, actor, leg.slot);
    }
  }
  // Head flow: the plan is ASSIGNED only when every line is approved; until then it keeps its approval status.
  plan.set({ status: !lines || lines.every((i) => i.status === 'APPROVED') ? 'ASSIGNED' : plan.status, assignedAt: new Date(), assignedBy: actor.id, updatedBy: actor.id });
  await plan.save();
  await recordAudit({ actor, action: 'COST_ASSIGN', entity: 'CostPlan', entityId: plan._id, project: projectId, reason: `${assigned} shop(s) assigned${skipped.length ? `; not matched: ${skipped.join(', ')}` : ''}` });

  // The recce is now running: the project goes to IN_PROGRESS (one step at a time, the same checks as Operations' own button).
  let stage: string | null = null;
  try {
    for (let i = 0; i < 2; i++) {
      const p = await Project.findById(projectId).select('status').lean();
      if (!p || !['RECCE_ASSIGNED', 'PLANNING'].includes(p.status)) { stage = p?.status ?? null; break; }
      stage = (await advanceStage(projectId, { stage: p.status === 'RECCE_ASSIGNED' ? 'PLANNING' : 'IN_PROGRESS' }, actor)).status as string;
    }
  } catch (e) {
    stage = null; // shops stay assigned; Operations can start the recce by hand (the reason shows in the project page)
    console.error('project could not move to in progress after assigning', e instanceof Error ? e.message : e);
  }

  // A vendor can only see its shops with a mobile login. Tell Operations which vendors still have none.
  const vendorIds = [...new Set(plan.legs.filter((l) => l.channel === 'VENDOR' && l.vendor).map((l) => String(l.vendor)))];
  const vendorsWithoutLogin: { id: string; name: string; email: string | null; mobile: string | null }[] = [];
  for (const id of vendorIds) {
    if (await User.exists({ role: 'VENDOR', vendorId: id, isActive: true, deletedAt: null })) continue;
    const v = await Vendor.findById(id).select('name email mobile').lean();
    if (v) vendorsWithoutLogin.push({ id, name: v.name, email: v.email ?? null, mobile: v.mobile ?? null });
  }
  return { ...(await getPlan(projectId)), assigned, skipped, stage, vendorsWithoutLogin };
}

export const loginsBody = z.object({
  legs: z.array(z.object({ key: z.string().trim().min(1).max(80), userId: objectId })).min(1).max(100),
  /** Optional: cash advance for ONE in-house area. Vendor areas are rejected. */
  suspense: suspenseInput.optional(),
  idempotencyKey: idempotencyKey.optional(),
});

/** Active recce mobile logins that may take a plan area: the vendor's own logins, or the in-house recce executives. */
async function loginsFor(leg: { channel?: string | null; vendor?: unknown }) {
  const filter: Record<string, unknown> = leg.channel === 'VENDOR' ? { role: 'VENDOR', vendorId: leg.vendor } : { role: 'RECCE_EXECUTIVE' };
  const users = await User.find({ ...filter, isActive: true, deletedAt: null }).select('name phone employeeId').sort({ name: 1 }).lean();
  return users.map((u) => ({ id: String(u._id), name: u.name, phone: u.phone ?? null, employeeId: u.employeeId ?? null }));
}

/** Step after "Confirm & assign": for every area, the logins to choose from and who already holds its shops (with when and by whom). */
export async function legLogins(projectId: string) {
  await requireProject(projectId);
  const plan = await CostPlan.findOne({ project: projectId });
  if (!plan || !isLive(plan)) throw AppError.conflict('Assign the shops to the in-house team or vendors first');
  const lines = await headLines(plan);
  const out = [];
  for (const leg of plan.legs) {
    if (!leg.channel || !leg.district) continue;
    // Head flow: an area shows only when it is approved; in-house areas offer only the approved people (with their shops).
    // (the same rule as assignPlan: a vendor area when its line is approved; an in-house area person by person)
    const all = lines?.filter((i) => i.legKey === leg.key) ?? null;
    const mine = all ? goLines(all, leg) : null;
    if (mine && !mine.length) continue;
    const approvedIds = mine && leg.channel === 'IN_HOUSE' ? new Set(mine.map((i) => String(i.employee))) : null;
    // In-house: only the approved people's shops count here; the others wait for their approval.
    const filter = { ...legShopFilter(projectId, leg), ...(approvedIds && mine ? { _id: { $in: mine.flatMap((i) => i.siteIds) } } : {}) };
    const [logins, holders] = await Promise.all([
      loginsFor(leg).then((l) => (approvedIds ? l.filter((u) => approvedIds.has(u.id)) : l)),
      Site.aggregate<{ _id: Types.ObjectId | null; shops: number; at: Date | null; by: Types.ObjectId | null }>([
        { $match: { ...filter, project: new Types.ObjectId(projectId) } },
        { $group: { _id: '$assignedTo', shops: { $sum: 1 }, at: { $max: '$assignedToAt' }, by: { $last: '$assignedToBy' } } },
      ]),
    ]);
    const byIds = holders.map((h) => h.by).filter((x): x is Types.ObjectId => !!x);
    const names = new Map((byIds.length ? await User.find({ _id: { $in: byIds } }).select('name').lean() : []).map((u) => [String(u._id), u.name]));
    out.push({
      key: leg.key, name: leg.name, channel: leg.channel, vendorName: leg.vendorName ?? null, vendorId: leg.vendor ? String(leg.vendor) : null, shops: holders.reduce((n, h) => n + h.shops, 0), logins,
      holders: holders.filter((h) => h._id).map((h) => ({ userId: String(h._id), shops: h.shops, assignedAt: h.at, assignedBy: h.by ? (names.get(String(h.by)) ?? null) : null })),
      unassigned: holders.find((h) => !h._id)?.shops ?? 0,
      ...(mine ? { approved: mine.map((i) => ({ userId: i.employee ? String(i.employee) : null, name: i.employeeName ?? i.vendorName ?? null, shops: i.shops, amount: i.amount })) } : {}),
      // People of the area not approved yet (waiting or rejected): shown so Operations knows why their shops are not out.
      ...(all && mine ? { notReady: all.filter((i) => !mine.includes(i)).map((i) => ({ name: i.employeeName ?? i.vendorName ?? null, shops: i.shops, status: i.status })) } : {}),
    });
  }
  return out;
}

/**
 * Shows each in-house recce person the estimated cost of the shops they hold (no approval step), area by area.
 * Called after shops are given to logins or moved on the allocation screen. Never fails the caller.
 */
export async function syncInhouseSuspense(projectId: string, actor: Actor) {
  try {
    const plan = await CostPlan.findOne({ project: projectId });
    if (!plan || !isLive(plan)) return;
    const rates = plan.rates ? await withLiveTravel(ratesOf(plan.rates as unknown as Record<string, unknown>)) : await getPolicy();
    // Head flow: a person holding exactly the shops of their approved line gets that line's own amount (split areas are
    // costed person by person); anyone else gets the area's estimate shared by shops, as before.
    const lines = (await headLines(plan))?.filter((i) => i.status === 'APPROVED' && i.kind === 'IN_HOUSE') ?? [];
    // Every area is checked, whatever the plan says for it: shops moved to an in-house login on the allocation screen
    // (e.g. out of a vendor's area) are costed at the area's in-house estimate, shared by the shops that moved.
    for (const leg of plan.legs) {
      const holders = await Site.aggregate<{ _id: Types.ObjectId; n: number }>([
        { $match: { ...legShopFilter(projectId, leg), project: new Types.ObjectId(projectId), channel: 'IN_HOUSE', assignedTo: { $ne: null } } },
        { $group: { _id: '$assignedTo', n: { $sum: 1 } } },
      ]);
      const inHouse = calculateLeg(await legCalcInput(leg as unknown as LegDoc, projectId), rates).inHouse;
      await syncLegSuspense({
        projectId, legKey: leg.key, legName: leg.name, legShops: leg.shops, actor,
        // The person holds the estimate plus the travel margin (Admin "Suspense buffer"); the bill settles it later. A person's own approved amount gets the same share of margin.
        estimatedRupees: inHouse.total, bufferRatio: inHouse.total > 0 ? inHouse.suspenseBuffer / inHouse.total : 0,
        holders: holders.map((h) => {
          // 2026-12-15: a person may hold two approved lines in one area (their own + an add-on): their amounts add up.
          const mine = lines.filter((i) => i.legKey === leg.key && String(i.employee) === String(h._id));
          const shops = mine.reduce((a, i) => a + i.shops, 0);
          // 2026-12-15: the first release of each line (the whole amount when none was set) is what is issued now.
          const r = (n: number) => Math.round(n * 100) / 100;
          const amount = mine.reduce((a, i) => a + i.amount, 0);
          const release = mine.reduce((a, i) => a + (i.releaseAmount ?? i.amount), 0);
          // 2026-12-20: shops moved since approval: keep the approved share of first release instead of releasing the whole amount.
          return { userId: String(h._id), shops: h.n, ...(mine.length && shops === h.n ? { amount: r(amount), release: r(release) } : mine.length && amount > 0 ? { releaseRatio: Math.min(1, release / amount) } : {}) };
        }),
      });
    }
  } catch (e) { console.error('suspense sync failed', e); }
}

/** After a rate change: re-works the suspense of every project whose plan is assigned, so each person shows the new cost. */
export async function syncAllInhouseSuspense(actor: Actor) {
  const plans = await CostPlan.find({ $or: [{ status: 'ASSIGNED' }, { approvalFlow: 'HEAD', assignedAt: { $ne: null } }] }).select('project').lean();
  for (const p of plans) await syncInhouseSuspense(String(p.project), actor);
  return { projects: plans.length };
}

/** Gives each area's shops to the chosen recce mobile login: status IN_PROGRESS, with the date and time and who assigned. */
export async function assignLogins(projectId: string, body: z.infer<typeof loginsBody>, actor: Actor) {
  const project = await requireProject(projectId);
  await assertNotCancelled(projectId);
  const legs = await legLogins(projectId);
  const plan = await CostPlan.findOne({ project: projectId });
  let given = 0;
  // Suspense (in-house only): everything is checked first, the record is written before the shops move, and removed again if they fail.
  let suspense: Awaited<ReturnType<typeof createAllocation>> | null = null;
  let suspenseIsNew = false;
  if (body.suspense) {
    const s = body.suspense;
    const pick = body.legs.find((l) => l.key === s.legKey);
    const view = legs.find((l) => l.key === s.legKey);
    const leg = plan?.legs.find((l) => l.key === s.legKey);
    if (!pick || !view || !leg) throw AppError.badRequest('Suspense must name an area that is being assigned');
    const rates = plan?.rates ? await withLiveTravel(ratesOf(plan.rates as unknown as Record<string, unknown>)) : await getPolicy();
    const estimated = calculateLeg(await legCalcInput(leg as unknown as LegDoc, projectId), rates).inHouse.total; // worked out here, never taken from the client
    const check = await prepareAllocation({ projectId, userId: pick.userId, legChannel: leg.channel, legKey: s.legKey, input: s, key: body.idempotencyKey });
    suspenseIsNew = !check.existing;
    suspense = await createAllocation({ projectId, userId: pick.userId, legKey: s.legKey, legName: view.name, shops: view.shops, estimatedRupees: estimated, input: s, key: body.idempotencyKey, check, actor });
  }
  const lines = plan ? await headLines(plan) : null;
  try {
  for (const pick of body.legs) {
    const view = legs.find((l) => l.key === pick.key);
    const leg = plan?.legs.find((l) => l.key === pick.key);
    if (!view || !leg) throw AppError.conflict('That area is not part of the plan or is not approved yet');
    // Head flow (checked here, not only in the screen): an in-house login takes only the shops approved for that person.
    let only: Types.ObjectId[] | null = null;
    if (lines) {
      const mine = lines.filter((i) => i.legKey === leg.key && lineMatchesLeg(i, leg));
      if (leg.channel === 'IN_HOUSE') {
        // Their own line and any add-on line (2026-12-15): every approved shop of this person in the area.
        const theirs = mine.filter((i) => String(i.employee) === pick.userId);
        if (!theirs.length) throw AppError.conflict(`That person is not approved for ${view.name}. Only the person the Operation Head approved can take these shops.`);
        only = theirs.flatMap((i) => i.siteIds as Types.ObjectId[]);
      } else if (!mine.length) throw AppError.conflict(`${view.name} is not approved yet`);
    }
    if (!view.logins.some((u) => u.id === pick.userId)) throw AppError.conflict(`That login cannot take ${view.name}. Pick one of the ${view.channel === 'VENDOR' ? 'vendor' : 'in-house'} logins.`);
    const now = new Date();
    // Shops this login already holds are left as they are (2026-12-15): an added share never resets their recce status.
    const r = await Site.updateMany({ ...legShopFilter(projectId, leg), channel: leg.channel, assignedTo: { $ne: new Types.ObjectId(pick.userId) }, ...(only ? { _id: { $in: only } } : {}) }, { $set: { assignedTo: pick.userId, assignedToAt: now, assignedToBy: actor.id, status: 'IN_PROGRESS' } });
    given += r.modifiedCount;
    if (r.modifiedCount > 0) {
      await notify({
        kind: 'SHOPS_ADDED', recipients: [new Types.ObjectId(pick.userId)] as never[], actorId: actor.id,
        title: `New shops assigned: ${project.code}`, body: `${r.modifiedCount} shop${r.modifiedCount === 1 ? '' : 's'} in ${view.name} are assigned to you. Open the project in the app to start the recce.`,
        project: { _id: project._id, code: project.code }, dedupe: (rcp) => `shops-login:${projectId}:${pick.key}:${rcp}:${now.getTime()}`,
      });
    }
  }
  } catch (e) {
    if (suspense && suspenseIsNew) await discardAllocation(suspense._id);
    throw e;
  }
  // In-house areas show their estimated cost in the chosen login (no approval step). A failure here must not undo the assignment.
  await syncInhouseSuspense(projectId, actor);
  await recordAudit({ actor, action: 'COST_ASSIGN_LOGIN', entity: 'CostPlan', entityId: plan!._id, project: projectId, reason: `${given} shop(s) given to recce logins` });
  return {
    given, legs: await legLogins(projectId),
    ...(suspense ? { suspense: { id: String(suspense._id), amount: suspense.amountPaise / 100, estimated: suspense.estimatedPaise / 100, status: suspense.status } } : {}),
  };
}

/**
 * 2026-12-10: after the final approval (Head only mode: the Head; Head + CMD mode: CMD) the approved areas go to the phone
 * by themselves: the shops go to the in-house team / vendor (assignPlan), then to each approved person's login (their own
 * shops) or the vendor's login. Vendor areas when approved; in-house areas person by person (each approved person's own shops). Never fails the decision: a problem is told to
 * Operations, who can still use the Assign buttons.
 */
export async function autoAssignApproved(projectId: string, actor: Actor) {
  const project = await requireProject(projectId);
  const plan = await CostPlan.findOne({ project: projectId }).select('project legs status approvalFlow requestedBy').lean();
  if (!plan || plan.approvalFlow !== 'HEAD' || plan.status === 'DRAFT' || project.status === 'CANCELLED') return null;
  const lines = (await headLines(plan)) ?? [];
  const ready = plan.legs.filter((leg) => !!leg.channel && !!leg.district && goLines(lines.filter((i) => i.legKey === leg.key), leg).length > 0);
  if (!ready.length) return null;
  const tell = (title: string, body: string) => notify({
    kind: 'COST_APPROVAL', recipients: [plan.requestedBy, project.assignedTo].filter(Boolean) as never[], actorId: actor.id,
    title, body, project: { _id: project._id, code: project.code }, dedupe: (r) => `plan-auto:${projectId}:${Date.now()}:${r}`,
  });
  try {
    await assignPlan(projectId, actor);
    const picks: { key: string; userId: string }[] = [];
    const noLogin: string[] = [];
    for (const leg of ready) {
      if (leg.channel === 'IN_HOUSE') {
        for (const i of goLines(lines.filter((x) => x.legKey === leg.key), leg).filter((x) => x.employee)) {
          const waiting = await Site.exists({ _id: { $in: i.siteIds }, project: projectId, deletedAt: null, channel: 'IN_HOUSE', assignedTo: { $ne: i.employee } });
          if (waiting && !picks.some((x) => x.key === leg.key && x.userId === String(i.employee))) picks.push({ key: leg.key, userId: String(i.employee) });
        }
      } else {
        // A vendor has one mobile login.
        const login = await User.findOne({ role: 'VENDOR', vendorId: leg.vendor, isActive: true, deletedAt: null }).sort({ createdAt: 1 }).select('_id').lean();
        if (!login) { noLogin.push(leg.vendorName ?? leg.name); continue; }
        if (await Site.exists({ ...legShopFilter(projectId, leg as unknown as LegDoc), channel: 'VENDOR', assignedTo: { $ne: login._id } })) picks.push({ key: leg.key, userId: String(login._id) });
      }
    }
    const r = picks.length ? await assignLogins(projectId, { legs: picks }, actor) : { given: 0 };
    if (r.given) await tell(`Approved shops sent to the mobile app: ${project.code}`, `${r.given} shop(s) of ${ready.map((l) => l.name).join(', ')} are now on the recce phones.`);
    if (noLogin.length) await tell(`Vendor has no mobile login: ${project.code}`, `${noLogin.join(', ')} has no active mobile login, so the approved shops are not on a phone yet. Create the login, then use Give to recce login.`);
    return { given: r.given, noLogin };
  } catch (e) {
    console.error('auto assign after approval failed', e instanceof Error ? e.message : e);
    await tell(`Approved, but not sent to the mobile app: ${project.code}`, `${e instanceof Error ? e.message : 'Something went wrong'}. Use Confirm & assign shops on the recce plan.`);
    return null;
  }
}

/** The client's answer to the cost. A rejected cost closes the project as LOSS, with the reason. */
export async function clientDecision(projectId: string, body: z.infer<typeof clientBody>, actor: Actor) {
  await requireProject(projectId);
  await assertNotCancelled(projectId);
  const plan = await CostPlan.findOne({ project: projectId });
  if (!plan) throw AppError.conflict('Create the plan first');
  if (body.decision === 'ACCEPTED' && !['CONFIRMED', 'APPROVED', 'ASSIGNED'].includes(plan.status)) throw AppError.conflict('Confirm the plan (and get any special approval) before the client accepts');
  plan.set({ clientDecision: body.decision, clientRemark: body.remark, clientDecidedAt: body.decision === 'PENDING' ? undefined : new Date(), updatedBy: actor.id });
  await plan.save();
  await recordAudit({ actor, action: 'CLIENT_COST_DECISION', entity: 'CostPlan', entityId: plan._id, project: projectId, changes: [{ field: 'clientDecision', oldValue: null, newValue: body.decision }], reason: body.remark });
  if (body.decision === 'REJECTED') await changeStatus(projectId, 'LOSS', `Client rejected the cost: ${body.remark}`, actor);
  return getPlan(projectId);
}

/**
 * A vendor's own price per shop: what is saved on the vendor, else the cost saved for their Zoho record (Vendor rates). The
 * company rate is used only when neither exists. Also returns the rate requests still waiting for the approver's reply.
 */
async function withOwnPrices<T extends { _id: unknown; zohoContactId?: string | null; ratePerShop?: number | null; farRatePerShop?: number | null }>(list: T[]) {
  const ids = list.map((v) => v.zohoContactId).filter((x): x is string => !!x);
  const zoho = ids.length ? await VendorPrice.find({ zohoContactId: { $in: ids } }).select('zohoContactId ratePerShop farRatePerShop').lean() : [];
  const byZoho = new Map(zoho.map((z) => [z.zohoContactId, z]));
  for (const v of list) {
    const z = v.zohoContactId ? byZoho.get(v.zohoContactId) : undefined;
    if (v.ratePerShop == null && z?.ratePerShop != null) v.ratePerShop = z.ratePerShop;
    if (v.farRatePerShop == null && z?.farRatePerShop != null) v.farRatePerShop = z.farRatePerShop;
  }
  const waiting = list.length ? await VendorRateApproval.find({ status: 'PENDING', vendor: { $in: list.map((v) => v._id as Types.ObjectId) } }).select('vendor requested limit').lean() : [];
  return new Map(waiting.map((w) => [String(w.vendor), { requested: w.requested?.ratePerShop ?? null, limit: w.limit?.ratePerShop ?? null }]));
}

/** The same for Zoho vendors that only have a cost saved (city and address from Zoho). */
async function ensureZohoPlaces(list: { zohoContactId: string; city?: string | null; address?: string | null; lat?: number | null; lng?: number | null; geoAt?: Date | null }[]) {
  if (env.NODE_ENV === 'test') return;
  const todo = list.filter((z) => !hasCoords(z) && !z.geoAt && (z.city || z.address)).slice(0, 5);
  for (const z of todo) {
    const hit = await geocode({ address: z.address ?? undefined, area: z.city ?? undefined, district: z.city ?? undefined }, () => new Promise((r) => setTimeout(r, 1100)));
    await VendorPrice.updateOne({ zohoContactId: z.zohoContactId }, { $set: { geoAt: new Date(), ...(hit ? { lat: hit.lat, lng: hit.lng } : {}) } });
    if (hit) { z.lat = hit.lat; z.lng = hit.lng; }
    z.geoAt = new Date();
  }
}

/**
 * Finds where vendors are (from address, pincode or district) once and keeps it, so the planner can offer the nearest vendor
 * when nobody works in an area. A few per call; one that cannot be found is not tried again.
 */
async function ensureVendorPlaces(list: { _id: unknown; ratePerShop?: number | null; address?: string | null; district?: string | null; pincode?: string | null; lat?: number | null; lng?: number | null; geoAt?: Date | null }[]) {
  if (env.NODE_ENV === 'test') return; // tests never call the address service
  const todo = list.filter((v) => v.ratePerShop != null && !hasCoords(v) && !v.geoAt).slice(0, 5);
  for (const v of todo) {
    const hit = await geocode({ address: v.address ?? undefined, area: v.district ?? undefined, district: v.district ?? undefined, pincode: v.pincode ?? undefined }, () => new Promise((r) => setTimeout(r, 1100)));
    await Vendor.updateOne({ _id: v._id }, { $set: { geoAt: new Date(), ...(hit ? { lat: hit.lat, lng: hit.lng } : {}) } });
    if (hit) { v.lat = hit.lat; v.lng = hit.lng; }
    v.geoAt = new Date();
  }
}

// ---------- Smart plan: who should do which area ----------
export const suggestBody = z.object({
  /** Skills the recce needs (e.g. "measurement"). Vendors that have them rank first. */
  skills: z.array(z.string().trim().min(1).max(60)).max(10).default([]),
  /** When true, vendors without every listed skill are left out. */
  requireSkills: z.boolean().default(false),
  /** `area` groups nearby shops (one trip covers them); `district` keeps whole districts together. */
  groupBy: z.enum(['area', 'district']).default('area'),
  /** Who may be suggested: only vendors, only the in-house team, or whichever is cheaper. */
  mode: z.enum(['BOTH', 'VENDOR', 'IN_HOUSE']).default('BOTH'),
  /** When true, the groups and the best choice for each are saved into the plan (as a draft). */
  apply: z.boolean().default(false),
  /** Operations' own pick per area before "Use this plan": the area key -> `IN_HOUSE` or a vendor id from that area's offered vendors. */
  /** The recce window Operations entered (India wall-clock). Food and stay then follow the Recce cost rate settings. */
  schedule: z.object({ start: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/, 'Pick the start date and time'), end: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/, 'Pick the end date and time') }).refine((v) => v.end > v.start, { path: ['end'], message: 'The recce must end after it starts' }).optional(),
  overrides: z.record(z.string().max(120), z.string().regex(/^(IN_HOUSE|[a-f\d]{24}|zoho:\d{10,25})$/i, 'Invalid vendor')).default({}),
  /** Areas where Operations switched accommodation on: the team stays overnight (at least one night) even when the trip fits one day. Area key -> true. */
  stayAreas: z.record(z.string().max(120), z.boolean()).default({}),
  /** Areas where Operations switched the vendor's travelling (far) price on. Without it a far vendor is priced at the normal rate. Area key -> true. */
  farAreas: z.record(z.string().max(120), z.boolean()).default({}),
  /** Areas Operations wants done on their own round trip, never in a run shared with another area. Area key -> true. */
  separateAreas: z.record(z.string().max(120), z.boolean()).default({}),
  /** 2026-12-20: run the engine on one Slot of shops only (1 = the first list). Areas of the other slots are kept as they are. */
  slot: z.number().int().min(1).max(999).default(1),
});

/** What the planner keeps about each area while it decides trips (not sent to the screen). */
interface AreaCtx { g: Cluster; count: number; bikeKm: number; forceStay: boolean; /** The area's own choice (in-house or best vendor) breaks a limit and needs special approval. */ needs: boolean }
/** One run that covers several areas, as the screen shows it. */
export interface TripInfo {
  key: string; number: number;
  /** The areas of the run in the ORDER THEY ARE VISITED, each with what it would cost on its own round trip (in-house) and its km then. */
  areas: { key: string; name: string; shops: number; soloKm: number; soloTotal: number }[];
  shops: number; routeKm: number;
  /** This area's part of the run (shops / run shops). */
  share: number;
  days: number; nights: number;
  /** Cost of the run, what the same areas cost when each goes alone, and the difference. */
  tripCost: number; separateCost: number; saving: number;
}

/**
 * Distance a vendor travels to the area: none when they work there, else from where they are based to the shops. When the place of the
 * vendor or the shops is unknown nothing is guessed from the start point: it counts as near, so the far price is never applied by mistake.
 */
const vendorKm = (local: boolean, at: LatLng | null, centre: LatLng | null) =>
  local ? 0 : at && centre ? Math.round(haversineKm(at, centre) * ROAD_FACTOR) : 0;
const districtPoints = new Map<string, LatLng | null>();
/** Where a district is on the map (its main town), found once and remembered; null when it cannot be found. */
async function districtPoint(district?: string | null): Promise<LatLng | null> {
  const d = (district ?? '').trim();
  if (!d || env.NODE_ENV === 'test') return null;
  const k = normKey(d);
  if (districtPoints.has(k)) return districtPoints.get(k) ?? null;
  try {
    const hit = await geocode({ area: d, district: d });
    const p = hit ? { lat: hit.lat, lng: hit.lng } : null;
    districtPoints.set(k, p);
    return p;
  } catch { return null; }
}
/** Road km from a registered vendor's place (address position, else their district) to the shops of one planned area. */
export async function vendorKmForLeg(vendorId: string, leg: { key: string; district?: string | null }, projectId: string): Promise<number | null> {
  const v = await Vendor.findById(vendorId).select('district serviceAreas lat lng').lean();
  if (!v) return null;
  const sites = await Site.find({ project: projectId, deletedAt: null, planArea: leg.key }).select('lat lng location').lean();
  const located = sites.filter((s) => hasCoords(s));
  const centre = located.length ? { lat: located.reduce((a, s) => a + (s.lat as number), 0) / located.length, lng: located.reduce((a, s) => a + (s.lng as number), 0) / located.length } : null;
  const places = [leg.district, ...sites.map((s) => s.location)].filter((p): p is string => !!p);
  const local = places.some((p) => sameName(v.district, p) || (v.serviceAreas ?? []).some((a) => sameName(a, p)));
  const at = hasCoords(v) ? { lat: v.lat as number, lng: v.lng as number } : await districtPoint(v.district);
  return vendorKm(local, at, centre);
}
/** Same place by name. A district written another way ("Trichy", "Tiruchirappalli") is the same district, so a vendor typed one way still covers shops typed the other. */
const placeKeyOf = (x: string) => normKey(readDistrict(x)?.official ?? x);
const sameName = (a?: string | null, b?: string | null) => !!a && !!b && placeKeyOf(a) === placeKeyOf(b);
const tomorrow = () => new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);

/**
 * 1. Groups the project's shops into work areas: nearby shops together (one trip covers them, so the in-house team's travel,
 *    food and stay are shared), or whole districts.
 * 2. Prices each area for the in-house team (travel + food + stay only, from the area's real tour km and the days it needs)
 *    and for every active vendor that works there (price per shop, skills respected).
 * 3. Recommends the cheaper one; a choice that breaks a limit loses to one that does not. Also says from how many shops in one
 *    trip the in-house team beats the vendor.
 */
export async function suggestPlan(projectId: string, body: z.infer<typeof suggestBody>, actor: Actor) {
  const project = await requireProject(projectId);
  const readiness = await verificationOf(projectId, project.requirementType);
  if (!readiness.total) throw AppError.conflict('This project has no shops yet. Extract the shops from the attached sheet first');
  if (!readiness.verified) throw AppError.conflict(`None of the ${readiness.total} shops is verified yet. Check the shop details in Shop verification first (shops without an address cannot be verified), then analyse`);
  // The smart plan works on verified shops; the others wait and are reported.
  const slot = body.slot ?? 1;
  const sites = await Site.find({ project: projectId, deletedAt: null, ...verifiedFilter(project.requirementType), ...slotFilter(slot) }).select('shopName dealerName district location address1 address2 address3 pincode lat lng geoQuality').lean();
  if (!sites.length) throw AppError.conflict(`No verified shop in Slot ${slot} yet. Verify the shops of this slot in Shop verification first`);
  // A pin saved far outside the shop's own pincode / district is looked up again before the shops are grouped.
  await repairWrongPins(sites);
  const saved = await CostPlan.findOne({ project: projectId }).select('rates').lean();
  const rates = saved?.rates ? await withLiveTravel(ratesOf(saved.rates as Record<string, unknown>)) : await getPolicy();
  // The project's own start point, else the company's default base, so the plan is priced with travel straight away.
  const own = originOf(project);
  // No start point chosen: the in-house team starts only from a saved Adinn place (Head Office, Factory), the one nearer to the shops.
  const placed = sites.filter(hasCoords) as unknown as LatLng[];
  const middle: LatLng | null = placed.length ? { lat: placed.reduce((a, p) => a + p.lat, 0) / placed.length, lng: placed.reduce((a, p) => a + p.lng, 0) / placed.length } : null;
  const places = await BaseLocation.find().select('name lat lng').lean();
  const hub = middle ? [...places].sort((a, b) => haversineKm(middle, a) - haversineKm(middle, b))[0] : places[0];
  const fallback = hub ?? { name: env.DEFAULT_BASE_NAME, lat: env.DEFAULT_BASE_LAT, lng: env.DEFAULT_BASE_LNG };
  const origin: LatLng = own ?? { lat: fallback.lat, lng: fallback.lng };
  const base = { name: own ? (project.originName ?? 'Start point') : fallback.name, ...origin, isDefault: !own };
  const unlocated = sites.length - placed.length;
  const vendors = await Vendor.find({ status: 'ACTIVE', deletedAt: null }).select('name district pincode serviceAreas skills ratePerShop farRatePerShop shopsPerDay availability address zohoContactId lat lng geoAt').lean();
  const pending = await withOwnPrices(vendors);
  await ensureVendorPlaces(vendors);
  // Zoho vendors that have a cost added in Vendor master but are not registered yet: shown as nearby options (they cannot be given shops until registered).
  const registeredZoho = new Set(vendors.map((v) => v.zohoContactId).filter(Boolean));
  const unregistered = (await VendorPrice.find({ ratePerShop: { $ne: null }, zohoStatus: { $ne: 'inactive' } }).select('zohoContactId vendorNo name city address skills ratePerShop farRatePerShop lat lng geoAt').lean()).filter((z) => !registeredZoho.has(z.zohoContactId));
  await ensureZohoPlaces(unregistered);
  // Only vendors listed in Vendor master with a cost ("Vendors with cost") are offered. Each carries the approval answer for its price.
  const zohoIds = [...vendors.map((v) => v.zohoContactId), ...unregistered.map((z) => z.zohoContactId)].filter((x): x is string => !!x);
  const approvalOf = new Map<string, string>();
  if (zohoIds.length) for (const a of await VendorRateApproval.find({ zohoContactId: { $in: zohoIds } }).sort({ createdAt: 1 }).select('zohoContactId status').lean()) if (a.status !== 'REPLACED') approvalOf.set(a.zohoContactId, a.status);
  const approvalTag = (id?: string | null) => { const a = id ? approvalOf.get(id) : undefined; return a === 'PENDING' ? 'Waiting for approval' : a === 'NOT_APPROVED' ? 'Rejected: company rate applied' : ''; };
  const wanted = body.skills.map((s) => s.toLowerCase());
  const zoho = await zohoVendorsWithPlace();
  const startDay = body.schedule ? body.schedule.start.slice(0, 10) : tomorrow();
  const live = await ratesAt(body.schedule ? wallDate(body.schedule.start) : new Date());
  // The Recce engine (working window, minutes per shop, first-shop bike rule, food and stay from Recce cost rates) runs when a recce window
  // is given or Admin has saved Recce cost rates; otherwise the earlier estimate is kept unchanged.
  const useRecce = !!body.schedule || !!live.version;
  const busy = new Set(vendors.filter((v) => v.availability === 'BUSY').map((v) => String(v._id)));
  // A vendor whose address could not be placed is placed at the main town of their district, so the distance to the shops is still real.
  const vendorPlace = new Map<string, LatLng | null>();
  for (const v of vendors) if (!hasCoords(v)) vendorPlace.set(String(v._id), await districtPoint(v.district));

  const shops = sites.map((s) => ({ id: String(s._id), district: (s.district ?? '').trim(), location: s.location ?? null, lat: s.lat ?? null, lng: s.lng ?? null, pincode: s.pincode ?? null }));
  // `district` mode: a radius so large that nothing splits inside a district.
  const clusters = clusterShops(shops, origin, body.groupBy === 'district' ? 100000 : undefined);
  // 2026-12-20: Slot 2+ areas get their own keys and names, so they never clash with the areas (and approvals) of earlier slots.
  if (slot > 1) for (const g of clusters) { g.key = `s${slot}-${g.key}`; g.name = `${g.name} · Slot ${slot}`; }
  // Travel is priced on the real two-wheeler road km (Google), in the same visiting order the map draws. The straight-line x 1.25
  // figure from the grouping stays only where no road service answers, and then the area carries a warning saying so.
  const roadIssue = new Map<string, string>();
  /** Area key -> real road km / straight-line km of its own round trip (below 1 when the road is shorter than the estimate). */
  const roadRatio = new Map<string, number>();
  for (let i = 0; i < clusters.length; i += 4) {
    await Promise.all(clusters.slice(i, i + 4).map(async (g) => {
      const pts = g.shops.filter(hasCoords).map((x) => ({ lat: x.lat as number, lng: x.lng as number, })) as TripPoint[];
      if (!pts.length) return;
      const r = await cachedRoadPath([origin, ...nearestOrder(origin, pts)]);
      // Keep how much the real road differs from the straight-line figure, so a candidate shared trip can be judged on the same scale (see priceRun).
      if (r.ok) { if (g.routeKm > 0) roadRatio.set(g.key, r.km / g.routeKm); g.routeKm = r.km; } else roadIssue.set(g.key, r.issue);
    }));
  }

  const ctxs = new Map<string, AreaCtx>();
  const proposals = clusters.map((g) => {
    const count = g.shops.length;
    const warnings: string[] = [];
    if (roadIssue.has(g.key)) warnings.push(`Road km could not be found (${roadIssue.get(g.key)}); a straight-line estimate is used for travel.`);
    if (g.located === 0) warnings.push('None of these shops are on the map, so travel is not counted. Use "Locate shops from address" in Shop Allocation.');
    else if (g.located < count) warnings.push(`${count - g.located} of ${count} shops are not on the map; their travel is not counted.`);
    const forceStay = body.stayAreas[g.key] === true;
    // The bike limit is judged on the Nth nearest shop (Admin "Check the nearest shops"); the drive time still uses the nearest one.
    const nth = Math.max(1, Math.min(5, Math.round(live.rates.bikeCheckShops ?? 1)));
    const bikeKm = g.nearKms.length ? g.nearKms[Math.min(nth, g.nearKms.length) - 1]! : g.firstKm;
    const farOn = body.farAreas[g.key] === true;
    // Switching accommodation on runs the field engine for that area even before Admin has saved Recce cost rates.
    const engine = useRecce || forceStay;
    // A bus trip (bike is not allowed that far) may be a DAY TRIP: leave early, back late the same day, no stay. Bike trips never are.
    const byBus = suggestTransport({ firstShopKm: bikeKm || null, distanceKm: g.distanceKm, routeKm: g.routeKm || 2 * (g.firstKm || g.distanceKm) }, rates).transport === 'BUS';
    const est = engine ? estimateFieldTrip(count, g.firstKm || g.distanceKm, g.routeKm || undefined, startDay, live.rates, { stay: forceStay, bus: byBus }) : { ...estimateTrip(count, g.distanceKm, g.routeKm || undefined, startDay), plan: null };
    // With a recce window the area's trip starts when the window starts and lasts the days the area needs (never past the window's end).
    if (body.schedule) {
      const w = areaWindow(body.schedule, est.days, est.plan?.dayTrip ? { start: est.plan.startTime, end: est.plan.endTime } : undefined);
      est.tripStart = w.start; est.tripEnd = w.end;
      if (w.short) warnings.push(`This area needs about ${est.days} day(s) but the recce window has ${w.windowDays}. Extend the end date or give it to a vendor.`);
    }
    const inHouse = calculateLeg({ shops: count, distanceKm: g.distanceKm, firstShopKm: bikeKm || null, routeKm: est.routeKm, tripStart: est.tripStart, tripEnd: est.tripEnd, ...(engine ? scheduledExtras(est.tripStart, est.tripEnd, live.rates) : {}), ...(forceStay ? { stayOverride: true, stayReason: "Accommodation switched on by Operations" } : {}) }, rates);

    const all = vendors
      .map((v) => {
        const local = sameName(v.district, g.district) || g.towns.some((t) => sameName(v.district, t));
        const places = [g.district, ...g.towns, ...g.pincodes].filter(Boolean);
        const covers = local || (v.serviceAreas ?? []).some((a) => places.some((p) => sameName(a, p))) || (!!v.address && places.some((p) => normKey(p).length >= 4 && normKey(v.address ?? '').includes(normKey(p))));
        const have = (v.skills ?? []).map((s) => s.toLowerCase());
        const skillMatch = wanted.length === 0 || wanted.every((w) => have.some((h) => h.includes(w)));
        const at = hasCoords(v) ? { lat: v.lat as number, lng: v.lng as number } : (vendorPlace.get(String(v._id)) ?? null);
        // The vendor's "far" rate depends on how far the vendor is from these shops, not on how far the shops are from ADINN.
        const calc = calculateLeg({ shops: count, distanceKm: vendorKm(local, at, g.centre), cardRate: v.ratePerShop, cardFarRate: v.farRatePerShop, farPrice: farOn }, rates);
        const awayKm = vendorKm(local, at, g.centre);
        return { point: at, place: v.district ?? null, hasCost: !!v.zohoContactId && v.ratePerShop != null, approvalTag: approvalTag(v.zohoContactId), nearKm: null as number | null, rateSource: (v.ratePerShop != null ? 'VENDOR' : 'COMPANY') as 'VENDOR' | 'COMPANY', pendingRate: pending.get(String(v._id))?.requested ?? null, vendorId: String(v._id), name: v.name, covers, local, skillMatch, skills: v.skills ?? [], perShopRate: calc.vendor.perShopRate, normalRate: calc.vendor.normalRate, farRate: calc.vendor.farRate, far: calc.vendor.far, farAvailable: calc.vendor.farAvailable, awayKm, total: calc.vendor.total, perShop: calc.vendor.perShop, needsApproval: calc.needsApproval.VENDOR, cardRate: v.ratePerShop ?? null, cardFarRate: v.farRatePerShop ?? null, shopsPerDay: v.shopsPerDay ?? null, days: v.shopsPerDay ? Math.ceil(count / v.shopsPerDay) : null };
      });
    const rank = (a: (typeof all)[number], b: (typeof all)[number]) => Number(a.needsApproval) - Number(b.needsApproval) || Number(b.skillMatch) - Number(a.skillMatch) || a.total - b.total || Number(b.local) - Number(a.local);
    // Only vendors with a price saved are offered. Shown: the one that works in the area (cheapest), the nearest ones, the lowest cost.
    const from = g.centre ?? origin;
    const priced = all
      .filter((o) => o.hasCost && (o.skillMatch || !body.requireSkills) && !busy.has(o.vendorId))
      .map((o) => ({ ...o, nearKm: o.point ? Math.round(haversineKm(from, o.point) * ROAD_FACTOR) : null as number | null }));
    const covering = priced.filter((o) => o.covers).sort(rank);
    const byNear = [...priced].filter((o) => o.nearKm != null).sort((a, b) => a.nearKm! - b.nearKm! || a.total - b.total);
    const lowest = [...priced].sort((a, b) => a.total - b.total)[0];
    const lead = covering[0] ?? byNear[0] ?? lowest;
    const picked = new Map<string, (typeof priced)[number]>();
    for (const o of [lead, ...[...priced].sort((a, b) => a.total - b.total).slice(0, 3), ...byNear.slice(0, 2), ...covering.slice(1, 2)]) if (o && !picked.has(o.vendorId)) picked.set(o.vendorId, o);
    // Every vendor with a cost is offered (nearest first after the suggested ones), so Operations can pick any of them before using the plan.
    for (const o of [...priced].sort((a, b) => (a.nearKm ?? 1e9) - (b.nearKm ?? 1e9) || a.total - b.total)) if (!picked.has(o.vendorId)) picked.set(o.vendorId, o);
    const options = [...picked.values()].slice(0, MAX_OFFERED).map((o) => ({ ...o, tags: [o.approvalTag, o.covers ? 'Works in this area' : '', o === byNear[0] ? 'Nearest' : '', o === lowest ? 'Lowest cost' : ''].filter(Boolean) }));
    const nearest = covering.length === 0 && options.length > 0;
    const outside = unregistered
      .map((z) => {
        const hay = normKey(`${z.city ?? ''} ${z.address ?? ''}`);
        const places = [g.district, ...g.towns, ...g.pincodes].filter(Boolean);
        const covers = places.some((p) => normKey(p).length >= 4 && hay.includes(normKey(p)));
        const have = (z.skills ?? []).map((s) => s.toLowerCase());
        const skillMatch = wanted.length === 0 || wanted.every((w) => have.some((h) => h.includes(w)));
        const km = hasCoords(z) ? Math.round(haversineKm(from, { lat: z.lat as number, lng: z.lng as number }) * ROAD_FACTOR) : null;
        const calc = calculateLeg({ shops: count, distanceKm: covers ? 0 : km ?? 0, cardRate: z.ratePerShop, cardFarRate: z.farRatePerShop, farPrice: farOn }, rates);
        return { vendorId: `zoho:${z.zohoContactId}`, name: z.name ?? 'Zoho vendor', place: z.city ?? null, registered: false, covers, local: covers, skillMatch, skills: z.skills ?? [], perShopRate: calc.vendor.perShopRate, normalRate: calc.vendor.normalRate, farRate: calc.vendor.farRate, far: calc.vendor.far, farAvailable: calc.vendor.farAvailable, awayKm: covers ? 0 : km ?? 0, total: calc.vendor.total, perShop: calc.vendor.perShop, needsApproval: calc.needsApproval.VENDOR, cardRate: z.ratePerShop ?? null, cardFarRate: z.farRatePerShop ?? null, shopsPerDay: null, days: null, rateSource: 'VENDOR' as const, pendingRate: null, nearKm: km, tags: [approvalTag(z.zohoContactId)].filter(Boolean) };
      })
      .filter((o) => o.skillMatch || !body.requireSkills)
      .sort((a, b) => (a.nearKm ?? 1e9) - (b.nearKm ?? 1e9) || a.total - b.total)
      .slice(0, MAX_OFFERED);
    // Zoho vendors with a cost can be given shops too (their CRM record is created then), so the cheapest of both groups is suggested.
    const best = [options[0], ...outside.filter((o) => o.skillMatch || !body.requireSkills)].filter((o): o is NonNullable<typeof o> => !!o).sort((a, b) => Number(a.needsApproval) - Number(b.needsApproval) || a.total - b.total)[0];
    const registered = new Set(vendors.map((v) => v.zohoContactId).filter(Boolean));
    const zohoNear = zohoMatches(zoho, [g.district, ...g.towns], g.pincodes).filter((z) => !registered.has(z.zohoContactId)).slice(0, 5);

    const reasons: string[] = [];
    let channel: Channel = 'IN_HOUSE';
    if (nearest && best) reasons.push(`No vendor with a price is based in or serves ${g.name}. The nearest is ${best.name}${best.nearKm != null ? `, about ${best.nearKm} km away` : ''}.`);
    if (covering.length === 0 && zohoNear.length) reasons.push(`Zoho vendors near this area (not registered yet): ${zohoNear.slice(0, 3).map((z) => `${z.name} (${z.city || z.match.toLowerCase()})`).join(', ')}. Register one in Vendor master to give them these shops.`);
    if (!best) {
      reasons.push(`No registered vendor covers ${g.name}${body.requireSkills && wanted.length ? ' with the needed skills' : ''}, so the in-house team is suggested.`);
    }
    else {
      const hNeeds = inHouse.needsApproval.IN_HOUSE;
      const vNeeds = best.needsApproval;
      channel = hNeeds === vNeeds ? (inHouse.inHouse.total <= best.total ? 'IN_HOUSE' : 'VENDOR') : hNeeds ? 'VENDOR' : 'IN_HOUSE';
      const gap = Math.round(Math.abs(inHouse.inHouse.total - best.total));
      reasons.push(channel === 'IN_HOUSE'
        ? `In-house ₹${Math.round(inHouse.inHouse.total)} against ${best.name} ₹${Math.round(best.total)}: ${hNeeds === vNeeds ? `saves ₹${gap}` : 'the vendor price breaks a limit'}.`
        : `${best.name} ₹${Math.round(best.total)} against in-house ₹${Math.round(inHouse.inHouse.total)}: ${hNeeds === vNeeds ? `saves ₹${gap}` : 'in-house breaks a limit'}.`);
      // The in-house trip cost is mostly fixed (travel, food, stay); the vendor charges for every shop.
      const breakEven = best.perShopRate > 0 ? Math.ceil(inHouse.inHouse.total / best.perShopRate) : 0;
      if (breakEven > 0) reasons.push(channel === 'IN_HOUSE' ? `The team stays cheaper while one trip has at least ${breakEven} shops here (this area has ${count}).` : `The team would beat ${best.name} only with ${breakEven}+ shops in one trip (this area has ${count}).`);
      if (best.local) reasons.push(`${best.name} is based in ${g.district}.`);
      if (wanted.length && best.skillMatch) reasons.push(`Has the skills: ${body.skills.join(', ')}.`);
      if (wanted.length && !best.skillMatch) reasons.push('No covering vendor has every needed skill; the cheapest is shown.');
    }
    // Without a shop position the in-house travel is not counted, so its price is too low to compare: do not let it win.
    if (g.located === 0 && best && channel === 'IN_HOUSE') { channel = 'VENDOR'; reasons.unshift(`The in-house price is not reliable (no shop is on the map, so travel is not counted). ${best.name} is suggested until the shops are located.`); }
    if (body.mode === 'IN_HOUSE' && channel !== 'IN_HOUSE') { channel = 'IN_HOUSE'; reasons.unshift('In-house only was chosen, so the team is used for this area.'); }
    else if (body.mode === 'VENDOR') {
      if (best) { if (channel !== 'VENDOR') reasons.unshift(`Vendors only was chosen, so ${best.name} is used for this area.`); channel = 'VENDOR'; }
      else warnings.push('Vendors only was chosen but no active vendor covers this area. The team is shown; pick a vendor by hand or register one.');
    }
    reasons.push(`In-house trip: ${inHouse.inHouse.days} field day${inHouse.inHouse.days > 1 ? 's' : ''}, ${inHouse.inHouse.nights} night${inHouse.inHouse.nights === 1 ? '' : 's'}, about ${Math.round(est.routeKm)} km (travel ₹${Math.round(inHouse.inHouse.fuel)}, local ₹${Math.round(inHouse.inHouse.local)}, food ₹${Math.round(inHouse.inHouse.food)}, stay ₹${Math.round(inHouse.inHouse.stay)}).`);
    if (est.plan?.dayTrip) reasons.push(`Day trip by bus: leaves ${est.plan.startTime}, back the same day by ${est.plan.endTime} (up to ${live.rates.maxDutyHours} hours on duty), so no stay and no local-travel add-ons.`);
    if (channel === 'IN_HOUSE' && inHouse.needsApproval.IN_HOUSE) reasons.push(...inHouse.reasons.filter((r) => /In-house/.test(r)));
    const chosenTotal = channel === 'IN_HOUSE' ? inHouse.inHouse.total : best!.total;
    ctxs.set(g.key, { g, count, bikeKm, forceStay, needs: channel === 'IN_HOUSE' ? inHouse.needsApproval.IN_HOUSE : best!.needsApproval });
    return {
      key: g.key, name: g.name, district: g.district, towns: g.towns, shops: count, located: g.located, distanceKm: g.distanceKm, firstKm: g.firstKm, bikeKm, routeKm: est.routeKm, siteIds: g.shops.map((s) => s.id),
      stayForced: forceStay, farOn,
      fieldPlan: est.plan ? { ...est.plan, stayNeeded: fieldDays(count, g.firstKm || g.distanceKm, live.rates, { bus: byBus }).stay, minutesPerShop: live.rates.minutesPerShop, workStart: live.rates.workStart, workEnd: live.rates.workEnd } : null,
      tripStart: est.tripStart, tripEnd: est.tripEnd,
      inHouse: { total: inHouse.inHouse.total, perShop: inHouse.inHouse.perShop, needsApproval: inHouse.needsApproval.IN_HOUSE, days: inHouse.inHouse.days, nights: inHouse.inHouse.nights, travel: inHouse.inHouse.fuel, local: inHouse.inHouse.local, food: inHouse.inHouse.food, stay: inHouse.inHouse.stay, transport: inHouse.inHouse.transport, lines: inHouse.inHouse.lines, sharedBy: inHouse.inHouse.sharedBy },
      vendors: [...options.map(({ point: _p, hasCost: _h, approvalTag: _t, ...rest }) => ({ ...rest, registered: true })), ...outside],
      zohoNearby: zohoNear,
      recommended: { channel, vendorId: channel === 'VENDOR' ? best!.vendorId : null, vendorName: channel === 'VENDOR' ? best!.name : null, total: chosenTotal, perShop: Math.round((chosenTotal / count) * 100) / 100 },
      reasons, warnings,
      /** Set when this area shares one run with other areas (see below). */
      trip: null as TripInfo | null,
    };
  });

  // ---------- Trips: areas on the same road are done in ONE run when that costs less than a round trip each ----------
  // Each area above is priced as its own round trip (start point, area, start point). Areas that lie on the same road are joined into one
  // run (start point, area, area, start point) when the joint run costs less than the two apart, including a vendor area that joins the
  // team's run for a few extra km. Each area of a run carries its share (by shops) of the run's km, food, stay and local travel.
  const maxTripDays = Math.max(1, Math.round(live.rates.maxTripDays ?? 2));
  const soloOf = new Map<string, { routeKm: number; firstShopKm: number | null; tripStart: string; tripEnd: string }>();
  const tripInfos: TripInfo[] = [];
  if (useRecce && body.mode !== 'VENDOR' && proposals.length > 1) {
    const byKey = new Map(proposals.map((p) => [p.key, p]));
    const eligible = proposals.flatMap((p) => {
      const c = ctxs.get(p.key)!;
      const pick = body.overrides[p.key];
      // Not on the map, kept on its own round trip by Operations, or given to a vendor by Operations: no shared run.
      if (!c.g.located || body.separateAreas[p.key] === true || (pick && pick !== 'IN_HOUSE')) return [];
      const pts = c.g.shops.filter(hasCoords).map((x) => ({ lat: x.lat as number, lng: x.lng as number }));
      return [{ key: p.key, shops: p.shops, pts, district: p.district, baseline: pick === 'IN_HOUSE' ? p.inHouse.total : p.recommended.total }];
    });
    const areaOf = new Map(eligible.map((a) => [a.key, a]));
    /** The in-house price of one run through these areas, worked out with the same rules as one area on its own. */
    const priceRun = (keys: string[], km?: number) => {
      const cs = keys.map((k) => ctxs.get(k)!);
      const route = chainRoute(origin, keys.map((k) => areaOf.get(k)!));
      // A candidate run is judged on road km like every area on its own: the straight-line figure of the run is scaled by how much real roads
      // were shorter (or longer) for its areas. Without it a run that fits the day by road is refused because the estimate is 6 % longer.
      // The final run gets its own Google km below.
      const ratios = keys.map((k) => roadRatio.get(k)).filter((x): x is number => x != null);
      // (each area's g.routeKm is its road km by now; its straight-line km are that divided by its ratio)
      const roadKms = keys.map((k) => ctxs.get(k)!.g.routeKm);
      const scale = ratios.length === keys.length && roadKms.every((x) => x > 0) ? roadKms.reduce((a, x) => a + x, 0) / keys.reduce((a, k, i) => a + roadKms[i]! / roadRatio.get(k)!, 0) : 1;
      const runKm = km ?? Math.round(route.km * scale * 10) / 10;
      const shops = cs.reduce((a, c) => a + c.count, 0);
      const firstKm = Math.min(...cs.map((c) => c.g.firstKm || c.g.distanceKm));
      const bikeKm = Math.min(...cs.map((c) => c.bikeKm));
      const distanceKm = Math.max(...cs.map((c) => c.g.distanceKm));
      const stay = cs.some((c) => c.forceStay);
      const byBus = suggestTransport({ firstShopKm: bikeKm || null, distanceKm, routeKm: runKm }, rates).transport === 'BUS';
      // The journey is the whole run, so the drive each way is half of it.
      const est = estimateFieldTrip(shops, Math.max(firstKm, runKm / 2), runKm, startDay, live.rates, { stay, bus: byBus });
      let short = false;
      if (body.schedule) {
        const w = areaWindow(body.schedule, est.days, est.plan?.dayTrip ? { start: est.plan.startTime, end: est.plan.endTime } : undefined);
        est.tripStart = w.start; est.tripEnd = w.end; short = w.short;
      }
      const extras = { ...scheduledExtras(est.tripStart, est.tripEnd, live.rates), ...(stay ? { stayOverride: true, stayReason: "Accommodation switched on by Operations" } : {}) };
      const calc = calculateLeg({ shops, distanceKm, firstShopKm: bikeKm || null, routeKm: est.routeKm, tripStart: est.tripStart, tripEnd: est.tripEnd, ...extras }, rates);
      return { route, runKm, shops, bikeKm, distanceKm, stay, est, short, extras, calc, oneWay: Math.max(firstKm, runKm / 2) };
    };
    const runs = eligible.length > 1
      ? mergeRuns(eligible, (members) => {
          const r = priceRun(members.map((m) => m.key));
          // A run that would break a limit (needs special approval) is not made when none of its areas needed that on their own.
          const worse = r.calc.needsApproval.IN_HOUSE && !members.some((m) => ctxs.get(m.key)!.needs);
          return { cost: r.calc.inHouse.total, days: r.calc.inHouse.days, ok: !r.short && !worse && r.calc.missing.length === 0 };
        }, maxTripDays, 1, (members) => new Set(members.map((m) => m.district)).size === 1)
      : [];
    for (const run of runs) {
      if (run.members.length < 2) continue;
      const keys = run.members.map((m) => m.key);
      const first = priceRun(keys);
      // The real road km (Google) of the whole run; the straight-line figure stays where no road service answers.
      const road = await cachedRoadPath([origin, ...first.route.stops] as TripPoint[]);
      const fin = road.ok ? priceRun(keys, road.km) : first;
      // After the real km the run must still be cheaper than going separately.
      if (fin.short || fin.calc.inHouse.total > run.baseline - 0.5) continue;
      const number = tripInfos.length + 1;
      const tripKey = `trip-${[...keys].sort().join('+')}`;
      // In the order the team visits them (the route found above), each with its price on its own round trip, before the run changes the proposal.
      const visited = [...run.members].sort((x, y) => first.route.order.indexOf(x.key) - first.route.order.indexOf(y.key));
      const names = visited.map((m) => byKey.get(m.key)!.name);
      const soloAreas = visited.map((m) => { const q = byKey.get(m.key)!; return { key: m.key, name: q.name, shops: m.shops, soloKm: Math.round(q.routeKm * 10) / 10, soloTotal: q.inHouse.total }; });
      const saving = Math.round((run.baseline - fin.calc.inHouse.total) * 100) / 100;
      for (const m of run.members) {
        const p = byKey.get(m.key)!;
        const c = ctxs.get(m.key)!;
        soloOf.set(p.key, { routeKm: p.routeKm, firstShopKm: p.bikeKm || null, tripStart: p.tripStart, tripEnd: p.tripEnd });
        const share = c.count / fin.shops;
        const mine = calculateLeg({ shops: c.count, distanceKm: c.g.distanceKm, firstShopKm: fin.bikeKm || null, routeKm: Math.round(fin.runKm * share * 100) / 100, tripStart: fin.est.tripStart, tripEnd: fin.est.tripEnd, ...fin.extras, tripShare: share, tripShops: fin.shops, tripKm: fin.runKm }, rates);
        const h = mine.inHouse;
        const vendor = [...p.vendors].sort((a, b) => a.total - b.total)[0];
        p.routeKm = h.routeKm; p.bikeKm = fin.bikeKm; p.tripStart = fin.est.tripStart; p.tripEnd = fin.est.tripEnd; p.stayForced = fin.stay;
        p.fieldPlan = { ...fin.est.plan, stayNeeded: fieldDays(fin.shops, fin.oneWay, live.rates, { bus: fin.calc.inHouse.transport === 'BUS' }).stay, minutesPerShop: live.rates.minutesPerShop, workStart: live.rates.workStart, workEnd: live.rates.workEnd };
        p.inHouse = { total: h.total, perShop: h.perShop, needsApproval: mine.needsApproval.IN_HOUSE, days: h.days, nights: h.nights, travel: h.fuel, local: h.local, food: h.food, stay: h.stay, transport: h.transport, lines: h.lines, sharedBy: h.sharedBy };
        p.recommended = { channel: 'IN_HOUSE', vendorId: null, vendorName: null, total: h.total, perShop: Math.round((h.total / c.count) * 100) / 100 };
        p.trip = { key: tripKey, number, areas: soloAreas, shops: fin.shops, routeKm: fin.runKm, share, days: h.days, nights: h.nights, tripCost: fin.calc.inHouse.total, separateCost: run.baseline, saving };
        p.reasons = [
          `Trip ${number}: ${names.join(' + ')} are done in one run (${fin.shops} shops, about ${Math.round(fin.runKm)} km, ${h.days} field day${h.days > 1 ? 's' : ''}, ${h.nights} night${h.nights === 1 ? '' : 's'}). Each on its own round trip they would cost ₹${Math.round(run.baseline)}; in one run ₹${Math.round(fin.calc.inHouse.total)}, so ₹${Math.round(saving)} less.`,
          `This area's share of the run: ₹${Math.round(h.total)} (travel ₹${Math.round(h.fuel)}, local ₹${Math.round(h.local)}, food ₹${Math.round(h.food)}, stay ₹${Math.round(h.stay)}), split by shops.`,
          ...(vendor ? [`Alone, the lowest vendor for this area is ${vendor.name} at ₹${Math.round(vendor.total)}; the run is cheaper for the plan as a whole.`] : []),
          ...(fin.est.plan?.dayTrip ? [`Day trip by bus: leaves ${fin.est.plan.startTime}, back the same day by ${fin.est.plan.endTime}, so no stay and no local-travel add-ons.`] : []),
        ];
        if (!road.ok) p.warnings = [...p.warnings, `Road km of the shared trip could not be found (${road.issue}); a straight-line estimate is used for travel.`];
      }
      tripInfos.push(run.members.map((m) => byKey.get(m.key)!.trip!)[0]!);
    }
    // Two areas of ONE district that did not become one run: say why, in the hours and rupees of that run, so nobody has to guess.
    for (const a of eligible) {
      for (const b of eligible) {
        if (a.key >= b.key || a.district !== b.district) continue;
        const pa = byKey.get(a.key)!;
        const pb = byKey.get(b.key)!;
        if (pa.trip && pa.trip.key === pb.trip?.key) continue;
        const r = priceRun([a.key, b.key]);
        const separate = Math.round((a.baseline + b.baseline) * 100) / 100;
        const cost = Math.round(r.calc.inHouse.total);
        const hours = Math.round((r.runKm / Math.max(5, live.rates.avgSpeedKmph) + (r.shops * live.rates.minutesPerShop) / 60) * 10) / 10;
        const why = r.est.days > 1
          ? `one day would need about ${hours} hours on duty (the limit is ${live.rates.maxDutyHours ?? 16}); with a night it costs ₹${cost} against ₹${Math.round(separate)} apart`
          : r.calc.inHouse.total >= separate - 0.5 ? `it costs ₹${cost} against ₹${Math.round(separate)} apart, no saving` : 'the plan is cheaper with the other runs';
        const note = (other: typeof pa) => `Not one run with ${other.name} (same district): together ${r.shops} shops, about ${Math.round(r.runKm)} km, ${why}.`;
        pa.reasons = [...pa.reasons, note(pb)];
        pb.reasons = [...pb.reasons, note(pa)];
      }
    }
  }
  const round = (n: number) => Math.round(n * 100) / 100;
  const totals = {
    shops: proposals.reduce((a, p) => a + p.shops, 0),
    areas: proposals.length,
    suggested: round(proposals.reduce((a, p) => a + p.recommended.total, 0)),
    allInHouse: round(proposals.reduce((a, p) => a + p.inHouse.total, 0)),
    allVendor: round(proposals.reduce((a, p) => a + (p.vendors[0]?.total ?? p.inHouse.total), 0)),
    inHouseShops: proposals.filter((p) => p.recommended.channel === 'IN_HOUSE').reduce((a, p) => a + p.shops, 0),
    vendorShops: proposals.filter((p) => p.recommended.channel === 'VENDOR').reduce((a, p) => a + p.shops, 0),
    /** Runs that cover several areas, and the rupees they save against one round trip per area. */
    trips: tripInfos.length,
    tripSaving: round(tripInfos.reduce((a, t) => a + t.saving, 0)),
  };
  const slim = proposals.map(({ tripStart: _a, tripEnd: _b, ...rest }) => rest);
  if (!body.apply) return { applied: false, schedule: body.schedule ?? null, groupBy: body.groupBy, proposals: slim, totals, verification: readiness, base, unlocated };

  // Operation Head flow: a new engine plan would replace areas that are approved or waiting. Change only the rejected ones (step 4).
  const locked = await lockedLines(projectId);
  // 2026-12-20: only the areas of THIS slot are replaced, so only their approvals block it.
  const current = await CostPlan.findOne({ project: projectId }).select('legs.key legs.slot').lean();
  const slotKeys = new Set(((current?.legs ?? []) as { key: string; slot?: number | null }[]).filter((l) => (l.slot ?? 1) === slot).map((l) => l.key));
  if ([...locked.keys()].some((k) => slotKeys.has(k) || (slot === 1 && !((current?.legs ?? []) as { key: string }[]).some((l) => l.key === k))))
    throw AppError.conflict(`Slot ${slot} of this plan was already sent for approval and some areas are approved or waiting. Change only the rejected areas with "Reassign" in step 4.`);

  const plan = await loadEditable(projectId, actor);
  // The plan being replaced (when there is one), read before anything changes, so the history can say what this save changed.
  const before = plan.legs.length ? await getPlan(projectId) : null;
  if (!own) await Project.updateOne({ _id: projectId }, { originName: base.name, originLat: origin.lat, originLng: origin.lng });
  // One CRM record per Zoho vendor, even when several routes pick the same vendor (created once, one after the other).
  const adopted = new Map<string, Types.ObjectId>();
  const legOf = async (p: (typeof proposals)[number]) => {
    // A person's pick for this area wins over the suggestion; it must be one of the vendors offered for the area.
    const pick = body.overrides[p.key];
    if (pick && pick !== 'IN_HOUSE' && !p.vendors.some((o) => o.vendorId === pick)) throw AppError.badRequest(`That vendor is not offered for ${p.name}. Analyse again`);
    const channel = pick ? (pick === 'IN_HOUSE' ? 'IN_HOUSE' : 'VENDOR') : p.recommended.channel;
    const v = channel === 'VENDOR' ? p.vendors.find((o) => o.vendorId === (pick ?? p.recommended.vendorId)) : undefined;
    let vendorRecord: Types.ObjectId | null = null;
    if (v) {
      if (v.vendorId.startsWith('zoho:')) {
        vendorRecord = adopted.get(v.vendorId) ?? ((await adoptZohoVendor(v.vendorId.slice(5), actor))._id as Types.ObjectId);
        adopted.set(v.vendorId, vendorRecord);
      } else vendorRecord = new Types.ObjectId(v.vendorId);
    }
    return {
      key: p.key, name: p.name, district: p.district, shops: p.shops, distanceKm: p.distanceKm, firstShopKm: p.bikeKm, routeKm: p.routeKm, deadline: isoDay(project.targetDate),
      channel, vendor: vendorRecord, vendorKm: channel === 'VENDOR' ? (v?.awayKm ?? null) : null, vendorName: v?.name ?? null, cardRate: v?.cardRate ?? null, cardFarRate: v?.cardFarRate ?? null,
      farPrice: p.farOn, vendorOther: 0, tripStart: p.tripStart, tripEnd: p.tripEnd, clientsShared: 1, otherAmount: 0, clustered: body.groupBy === 'area' || slot > 1, autoSelected: !pick, ...(slot > 1 ? { slot } : {}), scheduled: useRecce || p.stayForced, ...(p.stayForced ? { stayOverride: true, stayReason: "Accommodation switched on by Operations" } : {}),
      ...(p.trip && channel === 'IN_HOUSE' ? { trip: { key: p.trip.key, shops: p.trip.shops, km: p.trip.routeKm, pos: Math.max(0, p.trip.areas.findIndex((a) => a.key === p.key)), solo: soloOf.get(p.key) } } : {}),
    };
  };
  const legs: Awaited<ReturnType<typeof legOf>>[] = [];
  for (const p of proposals) legs.push(await legOf(p));
  // Shops carry their area so that "Confirm and assign" gives each group to its team or vendor.
  // 2026-12-20: only this slot's shops are regrouped; the areas of the other slots stay in the plan as they are.
  await Site.updateMany({ project: projectId, deletedAt: null, ...slotFilter(slot) }, { $unset: { planArea: 1 } });
  if (body.groupBy === 'area' || slot > 1) for (const p of proposals) await Site.updateMany({ _id: { $in: p.siteIds } }, { $set: { planArea: p.key } });
  const others = (plan.legs as unknown as { toObject: () => LegDoc }[]).map((l) => l.toObject()).filter((l) => (l.slot ?? 1) !== slot);
  plan.set({ legs: slot === 1 ? [...legs, ...others] : [...others, ...legs], ...(slot === 1 ? { schedule: body.schedule ?? undefined } : {}), updatedBy: actor.id });
  await reopen(plan);
  await plan.save();
  // What a person changed against the engine's own suggestion goes to the history: accommodation, travelling (far) price, and a different vendor.
  const edits = proposals.flatMap((p, i) => {
    const leg = legs[i]!;
    const pick = body.overrides[p.key];
    const suggested = p.recommended.channel === 'VENDOR' ? p.recommended.vendorName ?? 'Vendor' : 'In-house team';
    const chosen = leg.channel === 'VENDOR' ? leg.vendorName ?? 'Vendor' : 'In-house team';
    return [
      ...(p.stayForced ? [{ field: `${p.name}: Accommodation`, oldValue: 'Follows the rule', newValue: 'Switched on by Operations' }] : []),
      ...(p.farOn ? [{ field: `${p.name}: Travelling cost (far price)`, oldValue: 'Off', newValue: 'On' }] : []),
      ...(pick && chosen !== suggested ? [{ field: `${p.name}: Who does it`, oldValue: `${suggested} (engine suggestion)`, newValue: chosen }] : []),
    ];
  });
  const fresh = await getPlan(projectId);
  // A first save lists what Operations changed against the engine's suggestion. A save over an earlier plan lists only what differs from that plan
  // (the suggestion lines would otherwise repeat, unchanged, on every save).
  const changes = before ? planChanges(before, fresh) : edits;
  const shopsBy = (c: 'IN_HOUSE' | 'VENDOR') => legs.filter((l) => l.channel === c).reduce((a, l) => a + l.shops, 0);
  await recordAudit({ actor, action: 'COST_SUGGEST_APPLY', entity: 'CostPlan', entityId: plan._id, project: projectId, ...(changes.length ? { changes } : {}), reason: `${before ? 'Plan saved again. ' : ''}${body.schedule ? `Recce ${body.schedule.start.replace('T', ' ')} to ${body.schedule.end.replace('T', ' ')}; ` : ''}${body.mode} mode, ${legs.length} area(s): ${shopsBy('IN_HOUSE')} shops in-house, ${shopsBy('VENDOR')} to vendors${totals.trips ? `, ${totals.trips} shared trip(s) saving ₹${totals.tripSaving}` : ''}, plan cost ₹${fresh.totals.chosenTotal.toLocaleString('en-IN', { maximumFractionDigits: 2 })}` });
  return { applied: true, groupBy: body.groupBy, proposals: slim, totals, verification: readiness, base, unlocated, plan: fresh };
}

type PlanView = Awaited<ReturnType<typeof getPlan>>;
/** What a new "Use this plan" changed against the plan it replaced, as history lines: cost, recce dates, and per area who does it and its shops. */
export function planChanges(before: PlanView, after: PlanView): { field: string; oldValue: string; newValue: string }[] {
  const out: { field: string; oldValue: string; newValue: string }[] = [];
  const dates = (v: PlanView) => { const s = (v.plan as { schedule?: { start: string; end: string } | null }).schedule; return s ? `${s.start.replace('T', ' ')} to ${s.end.replace('T', ' ')}` : 'Not set'; };
  const who = (l: { channel?: string | null; vendorName?: string | null }) => (l.channel === 'VENDOR' ? l.vendorName ?? 'Vendor' : l.channel === 'IN_HOUSE' ? 'In-house team' : 'Not chosen');
  const rupees = (n: number) => `₹${(Math.round(n * 100) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  if (Math.abs(before.totals.chosenTotal - after.totals.chosenTotal) > 0.005) out.push({ field: 'Plan cost', oldValue: rupees(before.totals.chosenTotal), newValue: rupees(after.totals.chosenTotal) });
  if (dates(before) !== dates(after)) out.push({ field: 'Recce dates', oldValue: dates(before), newValue: dates(after) });
  const was = new Map(before.plan.legs.map((l) => [l.key, l]));
  const now = new Map(after.plan.legs.map((l) => [l.key, l]));
  for (const l of after.plan.legs) {
    const o = was.get(l.key);
    if (!o) { out.push({ field: `${l.name}: Area`, oldValue: 'Not in the plan', newValue: `${l.shops} shop${l.shops === 1 ? '' : 's'}, ${who(l)}` }); continue; }
    if (who(o) !== who(l)) out.push({ field: `${l.name}: Who does it`, oldValue: who(o), newValue: who(l) });
    if (o.shops !== l.shops) out.push({ field: `${l.name}: Shops`, oldValue: String(o.shops), newValue: String(l.shops) });
    if (!!o.farPrice !== !!l.farPrice) out.push({ field: `${l.name}: Travelling cost (far price)`, oldValue: o.farPrice ? 'On' : 'Off', newValue: l.farPrice ? 'On' : 'Off' });
    const stay = (on: boolean) => (on ? 'Switched on by Operations' : 'Follows the rule');
    if ((o.stayOverride === true) !== (l.stayOverride === true)) out.push({ field: `${l.name}: Accommodation`, oldValue: stay(o.stayOverride === true), newValue: stay(l.stayOverride === true) });
  }
  for (const o of before.plan.legs) if (!now.has(o.key)) out.push({ field: `${o.name}: Area`, oldValue: `${o.shops} shop${o.shops === 1 ? '' : 's'}, ${who(o)}`, newValue: 'Not in the plan' });
  return out;
}

/** One area's trip inside the recce window: starts with the window, lasts the days the area needs, never past the window's end. */
export function areaWindow(w: { start: string; end: string }, days: number, dayTrip?: { start: string; end: string }) {
  const day = (d: string) => Date.parse(`${d}T00:00:00Z`);
  const windowDays = Math.round((day(w.end.slice(0, 10)) - day(w.start.slice(0, 10))) / 86_400_000) + 1;
  // A bus day trip keeps its own leave / return times (earlier and later than the recce day) on the window's first date.
  if (dayTrip) return { start: `${w.start.slice(0, 10)}T${dayTrip.start}`, end: `${w.start.slice(0, 10)}T${dayTrip.end}`, windowDays, short: false };
  const last = new Date(day(w.start.slice(0, 10)) + (days - 1) * 86_400_000).toISOString().slice(0, 10);
  let end = `${last}T${w.end.slice(11, 16)}`;
  if (end > w.end || end <= w.start) end = w.end;
  return { start: w.start, end, windowDays, short: days > windowDays };
}

// ---------- Edit one area's trip dates and stay (Operations) ----------
const wallReq = z.string().trim().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/, 'Pick the date and time');
export const tripBody = z.object({
  tripStart: wallReq,
  tripEnd: wallReq,
  /** true = stay allowed, false = stay refused, null = follow the rule. */
  stayOverride: z.boolean().nullable().default(null),
  /** Stay amount for the whole trip fixed by hand; null = nights x the night rate (capped). */
  stayAmountOverride: money.nullable().default(null),
  stayReason: z.string().trim().max(500).nullable().optional(),
  /** Travel. Left out = unchanged. transport null = follow the suggestion (bike up to the bike limit, bus beyond). */
  transport: z.enum(['BIKE', 'BUS']).nullable().optional(),
  /** Why travel differs from the suggestion. */
  transportReason: z.string().trim().max(500).nullable().optional(),
  /** Why the trip or stay is being changed. Always required: it goes to the history. */
  reason: z.string().trim().min(5, 'Say why you are changing it (at least 5 characters)').max(500),
}).superRefine((v, ctx) => { if (v.tripEnd <= v.tripStart) ctx.addIssue({ code: 'custom', path: ['tripEnd'], message: 'The trip must end after it starts' }); });

const stayWord = (o?: boolean | null) => (o === true ? 'Allowed by Operations' : o === false ? 'Not allowed by Operations' : 'Follows the rule');
/** Changes the trip dates (so days, nights, meals, food and stay are worked out again) and the stay choices of one area; the old and new values go to the history. */
export async function editLegTrip(projectId: string, key: string, body: z.infer<typeof tripBody>, actor: Actor) {
  const plan = await loadEditable(projectId, actor, false);
  const leg = plan.legs.find((l) => l.key === key);
  if (!leg) throw AppError.notFound('That area is not in the plan');
  const rates = plan.rates ? await withLiveTravel(ratesOf(plan.rates as unknown as Record<string, unknown>)) : await getPolicy();
  const was = leg.toObject() as unknown as LegDoc;
  const before = calculateLeg(await legCalcInput(was, projectId), rates).inHouse;
  const has = <K extends keyof typeof body>(k: K) => Object.prototype.hasOwnProperty.call(body, k) && body[k] !== undefined;
  const travel: Partial<LegDoc> = {
    ...(has('transport') ? { transport: body.transport ?? null } : {}),
    ...(has('transportReason') ? { transportReason: body.transportReason ?? null } : {}),
  };
  const next: LegDoc = { ...was, ...travel, tripStart: body.tripStart, tripEnd: body.tripEnd, stayOverride: body.stayOverride, stayAmountOverride: body.stayAmountOverride, stayReason: body.stayReason ?? null, scheduled: true };
  const after = calculateLeg(await legCalcInput(next, projectId), rates);
  if (after.missing.length) throw AppError.badRequest(after.missing[0]!, after.missing);
  const rows: [string, unknown, unknown][] = [
    ['Trip start', was.tripStart?.replace('T', ' '), body.tripStart.replace('T', ' ')],
    ['Trip end', was.tripEnd?.replace('T', ' '), body.tripEnd.replace('T', ' ')],
    ['Field days', before.days, after.inHouse.days],
    ['Nights', before.nights, after.inHouse.nights],
    ['Meals counted', before.meals, after.inHouse.meals],
    ['Food ₹', before.food, after.inHouse.food],
    ['Stay rule', stayWord(was.stayOverride), stayWord(body.stayOverride)],
    ['Stay amount ₹', before.stay, after.inHouse.stay],
    ['Travel by', before.transport, after.inHouse.transport],
    ['Fuel ₹', before.fuel, after.inHouse.fuel],
    ['Public transport + local travel ₹', before.local, after.inHouse.local],
    ['In-house cost ₹', before.total, after.inHouse.total],
  ];
  const changes = rows.filter(([, a, b]) => String(a ?? '') !== String(b ?? '')).map(([field, oldValue, newValue]) => ({ field: `${leg.name}: ${field}`, oldValue: oldValue ?? null, newValue: newValue ?? null }));
  if (!changes.some((c) => !c.field.endsWith('In-house cost ₹'))) throw AppError.conflict('Nothing was changed');
  // Areas done in one run share its dates, stay and travel choice, so the same change goes to each of them.
  const mates = tripMates(plan.legs as unknown as { key: string; trip?: LegDoc['trip'] }[], leg.key);
  for (const k of mates) plan.legs.find((l) => l.key === k)!.set({ tripStart: body.tripStart, tripEnd: body.tripEnd, stayOverride: body.stayOverride ?? undefined, stayAmountOverride: body.stayAmountOverride ?? undefined, stayReason: body.stayReason ?? undefined, ...travel, scheduled: true });
  if (mates.length > 1) changes.push({ field: 'Shared trip', oldValue: null, newValue: `Same dates and stay for: ${mates.map((k) => plan.legs.find((l) => l.key === k)!.name).join(' + ')}` });
  plan.updatedBy = actor.id as never;
  await reopen(plan);
  await plan.save();
  await recordAudit({ actor, action: 'PLAN_TRIP_EDIT', entity: 'CostPlan', entityId: plan._id, project: projectId, changes, reason: `${leg.name}: ${body.reason}${body.stayReason ? ` (stay: ${body.stayReason})` : ''}` });
  return getPlan(projectId);
}

// ---------- Named start points (Adinn Factory, Adinn Head Office) ----------
export const baseBody = z.object({ name: z.string().trim().min(2, 'Enter the place name').max(80), lat: z.coerce.number().min(-90).max(90), lng: z.coerce.number().min(-180).max(180) });
export const findPlaceBody = z.object({ address: z.string().trim().min(6, 'Type the full address').max(300) });
/** Finds a typed address on the map. Tries the whole address, then shorter ones (dropping the first lines, e.g. the door number), then the pincode. */
export async function findPlace(body: z.infer<typeof findPlaceBody>) {
  const parts = body.address.split(',').map((p) => p.trim()).filter(Boolean);
  const pincode = /\b\d{6}\b/.exec(body.address)?.[0];
  const pause = () => new Promise<void>((r) => setTimeout(r, env.NODE_ENV === 'test' ? 0 : 1100));
  // Most exact first: the whole address, then without the first line (door number, building), and so on; the pincode is the last resort.
  const clean = parts.map((p) => p.replace(/\b\d{6}\b/g, '').replace(/\s+/g, ' ').trim()).filter(Boolean);
  // The whole address, then its last 5, 4, 3 and 2 lines (area, town, state), so a building OpenStreetMap does not know still lands on its locality.
  const tries = [...new Set([clean.length, 5, 4, 3, 2].filter((n) => n >= 2 && n <= clean.length))];
  // First the Google Maps search box way: it knows business names ("Adinn Advertising Services Limited, Factory") and puts the pin where Google Maps does.
  const place = await googlePlace(body.address);
  if (place) return { lat: place.lat, lng: place.lng, exact: true, quality: 'ADDRESS' as const, label: [place.name, place.address].filter(Boolean).join(' · ') };
  for (const n of tries) {
    const hit = await geocode({ address: clean.slice(-n).join(', ') }, pause);
    if (hit) return { lat: hit.lat, lng: hit.lng, exact: n === clean.length, quality: hit.quality };
    await pause();
  }
  if (pincode) {
    const hit = await geocode({ pincode }, pause);
    if (hit) return { lat: hit.lat, lng: hit.lng, exact: false, quality: hit.quality };
  }
  throw AppError.notFound('That address was not found on the map. Click the place on the map instead');
}
export const listBases = () => BaseLocation.find().sort({ name: 1 }).select('name lat lng').lean();
export async function addBase(body: z.infer<typeof baseBody>, actor: Actor) {
  const nameKey = normKey(body.name);
  if (await BaseLocation.exists({ nameKey })) throw AppError.conflict(`${body.name} is already saved. Pick it from the list`);
  const b = await BaseLocation.create({ name: body.name, nameKey, lat: body.lat, lng: body.lng, createdBy: actor.id });
  await recordAudit({ actor, action: 'CREATE', entity: 'BaseLocation', entityId: b._id, reason: body.name });
  return { _id: b._id, name: b.name, lat: b.lat, lng: b.lng };
}
export async function removeBase(id: string, actor: Actor) {
  const b = await BaseLocation.findByIdAndDelete(id);
  if (!b) throw AppError.notFound('Place not found');
  await recordAudit({ actor, action: 'DELETE', entity: 'BaseLocation', entityId: b._id, reason: b.name });
  return { id };
}

// ---------- Editing the suggested areas, and who changed what ----------
export const editShopsBody = z.object({
  areaKey: z.string().trim().min(1).max(120),
  add: z.array(objectId).max(500).default([]),
  remove: z.array(objectId).max(500).default([]),
  reason: z.string().trim().min(3, 'Say why the shops are changed').max(300),
});

/** Every shop of the project with the planned area it sits in (none = not in any area), for the add / remove picker. */
export async function planShops(projectId: string) {
  await requireProject(projectId);
  const rows = await Site.find({ project: projectId, deletedAt: null }).sort({ seq: 1 }).limit(2000).select('shopName dealerName location district planArea lat lng pincode address1 address2 address3 slot').lean();
  return rows.map((s) => ({ id: String(s._id), name: s.shopName || s.dealerName || '-', location: s.location ?? '', district: s.district ?? '', planArea: s.planArea ?? null, lat: s.lat ?? null, lng: s.lng ?? null, pincode: (s.pincode ?? '').replace(/\D/g, ''), address: [s.address3, s.address2, s.address1].filter(Boolean).join(' '), slot: (s as { slot?: number | null }).slot ?? 1 }));
}

/**
 * Operations adds extra shops to a suggested area or takes shops out of it. Added shops move from their old area; removed
 * shops are left out of the plan (nobody is assigned them). Counts are refreshed, an area left empty is dropped, the plan goes
 * back to draft and every change is written to the history that admin can read.
 */
export async function editPlanShops(projectId: string, body: z.infer<typeof editShopsBody>, actor: Actor) {
  const plan = await loadEditable(projectId, actor, false);
  const leg = plan.legs.find((l) => l.key === body.areaKey);
  if (!leg) throw AppError.notFound('That area is not in the plan');
  if (!leg.clustered) throw AppError.conflict('Shops can be moved only in a plan grouped by nearby areas. Analyse with "Nearby areas" and use the plan again');
  // 2026-12-20: an approved / waiting area keeps its shops (its amount and first release were approved for them).
  const lockedNow = await lockedLines(projectId);
  if (lockedNow.has(leg.key)) throw AppError.conflict(`${leg.name} is ${lockedNow.get(leg.key)}: its shops cannot be changed`);
  const overlap = body.add.filter((x) => body.remove.includes(x));
  if (overlap.length || (!body.add.length && !body.remove.length)) throw AppError.badRequest('Pick shops to add or to remove, not the same shop in both');
  const base = { project: projectId, deletedAt: null };
  const adding = await Site.find({ ...base, _id: { $in: body.add }, planArea: { $ne: body.areaKey } }).select('shopName dealerName planArea slot').lean();
  // 2026-12-20: shops stay in their own slot, and never leave an approved / waiting area.
  if (adding.some((x) => ((x as { slot?: number | null }).slot ?? 1) !== (leg.slot ?? 1))) throw AppError.conflict(`Only shops of Slot ${leg.slot ?? 1} can be added to ${leg.name}`);
  const fromLocked = adding.find((x) => x.planArea && lockedNow.has(x.planArea));
  if (fromLocked) throw AppError.conflict(`${fromLocked.shopName || fromLocked.dealerName || "A shop"} is in an area that is ${lockedNow.get(fromLocked.planArea!)}: it cannot be moved`);
  const removing = await Site.find({ ...base, _id: { $in: body.remove }, planArea: body.areaKey }).select('shopName dealerName').lean();
  if (!adding.length && !removing.length) throw AppError.conflict('Nothing to change: the shops are already where you asked');
  const nameOf = (s: { shopName?: string | null; dealerName?: string | null }) => s.shopName || s.dealerName || 'shop';
  if (adding.length) await Site.updateMany({ _id: { $in: adding.map((s) => s._id) } }, { $set: { planArea: body.areaKey } });
  if (removing.length) await Site.updateMany({ _id: { $in: removing.map((s) => s._id) } }, { $unset: { planArea: 1 } });
  const counts = new Map((await Site.aggregate([{ $match: { project: new Types.ObjectId(projectId), deletedAt: null, planArea: { $exists: true, $ne: '' } } }, { $group: { _id: '$planArea', n: { $sum: 1 } } }])).map((r) => [String(r._id), r.n as number]));
  const changes: { field: string; oldValue: unknown; newValue: unknown }[] = [];
  // An area whose shops changed can no longer share a run with the others as planned: that run is undone.
  const undone: string[] = [];
  for (const l of [...plan.legs]) if ((counts.get(l.key) ?? 0) !== l.shops) undone.push(...releaseTripOf(plan.legs as unknown as Parameters<typeof releaseTripOf>[0], l.key));
  if (undone.length) changes.push({ field: 'Shared trip', oldValue: undone.join(' + '), newValue: 'Undone: each area is priced on its own round trip again' });
  const kept = plan.legs.filter((l) => {
    const n = counts.get(l.key) ?? 0;
    if (n !== l.shops) changes.push({ field: `${l.name}: shops`, oldValue: l.shops, newValue: n });
    if (n === 0) return false;
    l.shops = n;
    return true;
  });
  if (adding.length) changes.push({ field: `${leg.name}: added`, oldValue: null, newValue: adding.map(nameOf).slice(0, 30).join(', ') });
  if (removing.length) changes.push({ field: `${leg.name}: removed`, oldValue: removing.map(nameOf).slice(0, 30).join(', '), newValue: null });
  plan.set({ legs: kept, updatedBy: actor.id });
  await reopen(plan);
  await plan.save();
  await recordAudit({ actor, action: 'PLAN_SHOPS_EDIT', entity: 'CostPlan', entityId: plan._id, project: projectId, changes, reason: body.reason });
  return getPlan(projectId);
}

export const splitShareBody = z.object({
  /** The rejected in-house line whose shops go to the vendor: `IN_HOUSE:<area>:<user>`. */
  lineKey: z.string().trim().min(1).max(200),
  vendorId: z.string().regex(/^([a-f\d]{24}|zoho:\d{10,25})$/i, 'Invalid vendor'),
});

/**
 * Reassign (2026-12-12): a shared in-house area where one person's line was rejected and the others are approved or waiting.
 * A vendor takes whole areas only, so the rejected person's shops become a new area ("<area> · part N") given to the vendor.
 * The other people keep their own shops, so their lines (and approvals) stay as they are; the new area waits for the Head.
 */
/** 2026-12-15: off. A rejected in-house share goes to another in-house person only (vendor -> vendor likewise). */
const SPLIT_INHOUSE_TO_VENDOR = false as boolean;
export async function splitShareToVendor(projectId: string, body: z.infer<typeof splitShareBody>, actor: Actor) {
  const plan = await loadEditable(projectId, actor, false);
  const latest = await PlanVersion.findOne({ project: projectId }).sort({ versionNo: -1 }).select('items').lean();
  const item = ((latest?.items ?? []) as PlanItem[]).find((i) => i.key === body.lineKey);
  if (!item || item.status !== 'REJECTED' || item.kind !== 'IN_HOUSE') throw AppError.conflict('Only a rejected in-house share can be given to a vendor this way');
  // 2026-12-15: in-house -> in-house and vendor -> vendor only.
  if (!SPLIT_INHOUSE_TO_VENDOR) throw AppError.conflict('A rejected in-house area can be given only to another in-house person');
  const leg = plan.legs.find((l) => l.key === item.legKey);
  if (!leg || leg.channel !== 'IN_HOUSE') throw AppError.conflict('That area is no longer an in-house area of the plan');
  if (plan.legs.some((l) => (l as LegDoc).splitFrom === body.lineKey)) throw AppError.conflict('This share is already a separate area. Change its vendor there');
  const share = item.siteIds.map(String);
  const inLeg = new Set((await Site.find(legShopFilter(projectId, leg as LegDoc)).select('_id').lean()).map((s) => String(s._id)));
  const moving = share.filter((id) => inLeg.has(id));
  if (!moving.length) throw AppError.conflict('The shops of this share are no longer in the area');
  if (moving.length >= inLeg.size) throw AppError.conflict(`This share is the whole of ${leg.name}. Give the area to the vendor with Reassign`);
  const id = body.vendorId.startsWith('zoho:') ? String((await adoptZohoVendor(body.vendorId.slice(5), actor))._id) : body.vendorId;
  const v = await Vendor.findOne({ _id: id, deletedAt: null }).select('name status zohoContactId ratePerShop farRatePerShop').lean();
  if (!v) throw AppError.notFound('Vendor not found');
  await withOwnPrices([v]);
  if (v.status !== 'ACTIVE') throw AppError.conflict(`${v.name} is not an active vendor`);
  if (v.ratePerShop == null) throw AppError.conflict(`Add ${v.name}'s cost in Vendors with cost first`);
  let n = 2;
  while (plan.legs.some((l) => l.key === `${leg.key}-p${n}`)) n += 1;
  const key = `${leg.key}-p${n}`;
  // An area matched by district becomes an area of its own shops first, so the moved shops leave it.
  if (!leg.clustered) {
    await Site.updateMany({ _id: { $in: [...inLeg].filter((x) => !moving.includes(x)).map((x) => new Types.ObjectId(x)) } }, { $set: { planArea: leg.key } });
    leg.set({ clustered: true });
  }
  await Site.updateMany({ _id: { $in: moving.map((x) => new Types.ObjectId(x)) }, project: projectId }, { $set: { planArea: key } });
  const undoneRun = releaseTripOf(plan.legs as unknown as Parameters<typeof releaseTripOf>[0], leg.key);
  leg.set({ shops: leg.shops - moving.length });
  // The new area's shops are already moved to it, so the vendor's distance is to these shops (the far price never follows the start point).
  const partKm = await vendorKmForLeg(String(v._id), { key, district: leg.district }, projectId);
  plan.legs.push({
    key, name: `${leg.name} · part ${n}`, district: leg.district, shops: moving.length, distanceKm: leg.distanceKm, deadline: leg.deadline,
    tripStart: leg.tripStart, tripEnd: leg.tripEnd, clustered: true, clientsShared: leg.clientsShared ?? 1,
    channel: 'VENDOR', vendor: v._id, vendorKm: partKm, vendorName: v.name, cardRate: v.ratePerShop ?? null, cardFarRate: v.farRatePerShop ?? null, autoSelected: false, splitFrom: body.lineKey,
  } as never);
  plan.set({ updatedBy: actor.id });
  await reopen(plan);
  await plan.save();
  await recordAudit({
    actor, action: 'PLAN_SPLIT_TO_VENDOR', entity: 'CostPlan', entityId: plan._id, project: projectId,
    changes: [{ field: `${leg.name}: ${item.employeeName ?? 'rejected share'}`, oldValue: `${moving.length} shop(s) in-house`, newValue: `${key} · Vendor: ${v.name}` }, ...(undoneRun.length ? [{ field: 'Shared trip', oldValue: undoneRun.join(' + '), newValue: 'Undone: each area is priced on its own round trip again' }] : [])],
    reason: 'Rejected share given to a vendor as a new area',
  });
  return getPlan(projectId);
}

export const farPriceBody = z.object({ on: z.boolean(), reason: z.string().trim().min(3, 'Say why the travelling cost is changed').max(300) });
/** Switches the chosen vendor's travelling (far) price on or off for one area. Off by default; only a vendor that really is far gets it. The old and new price go to the history. */
export async function setFarPrice(projectId: string, key: string, body: z.infer<typeof farPriceBody>, actor: Actor) {
  const plan = await loadEditable(projectId, actor, false);
  const leg = plan.legs.find((l) => l.key === key);
  if (!leg) throw AppError.notFound('That area is not in the plan');
  if (leg.channel !== 'VENDOR' || !leg.vendor) throw AppError.conflict('Travelling cost applies to a vendor. Choose the vendor for this area first');
  const locked = (await lockedLines(projectId)).get(leg.key);
  if (locked) throw AppError.conflict(`${leg.name} is ${locked}. Only a rejected area can be changed.`);
  const rates = plan.rates ? await withLiveTravel(ratesOf(plan.rates as unknown as Record<string, unknown>)) : await getPolicy();
  const was = leg.toObject() as unknown as LegDoc;
  const before = calculateLeg(await legCalcInput(was, projectId), rates).vendor;
  if (body.on && !before.farAvailable) throw AppError.conflict(`${leg.vendorName ?? 'This vendor'} is not far from these shops (under ${rates.vendorFarKm} km), so there is no travelling cost to add`);
  if ((was.farPrice === true) === body.on) throw AppError.conflict('Nothing was changed');
  leg.set({ farPrice: body.on });
  const after = calculateLeg(await legCalcInput({ ...was, farPrice: body.on }, projectId), rates).vendor;
  plan.updatedBy = actor.id as never;
  await reopen(plan);
  await plan.save();
  await recordAudit({
    actor, action: 'PLAN_FAR_PRICE', entity: 'CostPlan', entityId: plan._id, project: projectId, reason: `${leg.name}: ${body.reason}`,
    changes: [
      { field: `${leg.name}: Travelling cost (far price)`, oldValue: was.farPrice === true ? 'On' : 'Off', newValue: body.on ? 'On' : 'Off' },
      { field: `${leg.name}: Price per shop ₹`, oldValue: before.perShopRate, newValue: after.perShopRate },
      { field: `${leg.name}: Vendor cost ₹`, oldValue: before.total, newValue: after.total },
    ],
  });
  return getPlan(projectId);
}

export const vendorRateBody = z.object({
  vendorId: z.string().regex(/^([a-f\d]{24}|zoho:\d{10,25})$/i, 'Invalid vendor'),
  areaName: z.string().trim().min(1).max(120),
  ratePerShop: z.coerce.number().min(0).max(100000),
  farRatePerShop: z.coerce.number().min(0).max(100000).nullable().default(null),
  skills: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
});
/**
 * Operations corrects a vendor's price per shop from the route card. It is the vendor's cost in Vendor master (every project uses it) and is saved by
 * the same rules (above the company rate it waits for the approver); the project's planning history says who changed it, when, and from what.
 */
export async function editVendorRate(projectId: string, body: z.infer<typeof vendorRateBody>, actor: Actor) {
  await requireProject(projectId);
  await assertNotCancelled(projectId);
  const zoho = body.vendorId.startsWith('zoho:') ? body.vendorId.slice(5) : null;
  const record = zoho ? null : await Vendor.findOne({ _id: body.vendorId, deletedAt: null }).select('name zohoContactId').lean();
  const contactId = zoho ?? record?.zohoContactId;
  if (!contactId) throw AppError.notFound('This vendor has no cost in Vendor master');
  const before = (await pricesOfZohoVendors([contactId])).get(contactId);
  const saved = await setZohoVendorPrice(contactId, { ratePerShop: body.ratePerShop, farRatePerShop: body.farRatePerShop, ...(body.skills ? { skills: body.skills } : {}) }, actor);
  const name = record?.name ?? (await VendorPrice.findOne({ zohoContactId: contactId }).select('name').lean())?.name ?? 'Vendor';
  const money = (n: number | null) => (n == null ? 'Not set' : `₹${n}`);
  const waiting = saved.pending ? ' (waiting for approval)' : '';
  const changes = ([['price per shop', before?.ratePerShop ?? null, body.ratePerShop], ['travelling price per shop', before?.farRatePerShop ?? null, body.farRatePerShop]] as const)
    .filter(([, was, now]) => was !== now)
    .map(([what, was, now]) => ({ field: `${body.areaName}: ${name} ${what}`, oldValue: money(was), newValue: `${money(now)}${waiting}` }));
  if (changes.length) {
    const plan = await CostPlan.findOne({ project: projectId }).select('_id').lean();
    await recordAudit({ actor, action: 'PLAN_VENDOR_RATE', entity: 'CostPlan', entityId: plan?._id ?? new Types.ObjectId(projectId), project: projectId, changes, reason: saved.pending ? `${name}: sent for approval (${saved.pending.requestId}). The current price stays until the reply.` : `${name}: price changed in Vendor master` });
  }
  return saved;
}

export const chooseBody = z.object({ areaKey: z.string().trim().min(1).max(120), channel: z.enum(CHANNELS), vendorId: z.string().regex(/^([a-f\d]{24}|zoho:\d{10,25})$/i, 'Invalid vendor').optional() });

/** Operations picks who does one area (the in-house team or a given vendor) after seeing the comparison. */
export async function chooseArea(projectId: string, body: z.infer<typeof chooseBody>, actor: Actor) {
  const plan = await loadEditable(projectId, actor, false);
  const leg = plan.legs.find((l) => l.key === body.areaKey);
  if (!leg) throw AppError.notFound('That area is not in the plan');
  const locked = (await lockedLines(projectId)).get(leg.key);
  if (locked) throw AppError.conflict(`${leg.name} is ${locked}. Only a rejected area can be given to someone else.`);
  const was = leg.channel === 'VENDOR' ? `Vendor: ${leg.vendorName ?? '-'}` : leg.channel === 'IN_HOUSE' ? 'In-house' : 'Not chosen';
  // Giving one area of a shared run to a vendor undoes the run: the other areas are priced on their own round trip again.
  const undoneRun = body.channel === 'VENDOR' ? releaseTripOf(plan.legs as unknown as Parameters<typeof releaseTripOf>[0], leg.key) : [];
  if (body.channel === 'VENDOR') {
    if (!body.vendorId) throw AppError.badRequest('Pick the vendor');
    // A Zoho vendor from Vendor master gets its CRM record now.
    const id = body.vendorId.startsWith('zoho:') ? String((await adoptZohoVendor(body.vendorId.slice(5), actor))._id) : body.vendorId;
    const v = await Vendor.findOne({ _id: id, deletedAt: null }).select('name status zohoContactId ratePerShop farRatePerShop').lean();
    if (!v) throw AppError.notFound('Vendor not found');
    await withOwnPrices([v]);
    if (v.status !== 'ACTIVE') throw AppError.conflict(`${v.name} is not an active vendor`);
    if (v.ratePerShop == null) throw AppError.conflict(`Add ${v.name}'s cost in Vendors with cost first`);
    // A new vendor starts at the normal price: the travelling cost is switched on again by a person, for this vendor.
    leg.set({ vendorKm: await vendorKmForLeg(String(v._id), leg, projectId), channel: 'VENDOR', vendor: v._id, vendorName: v.name, cardRate: v.ratePerShop ?? null, cardFarRate: v.farRatePerShop ?? null, autoSelected: false, farPrice: false });
  } else {
    leg.set({ channel: 'IN_HOUSE', vendor: null, vendorName: null, cardRate: null, cardFarRate: null, autoSelected: false, farPrice: false });
  }
  const now = body.channel === 'VENDOR' ? `Vendor: ${leg.vendorName}` : 'In-house';
  plan.set({ updatedBy: actor.id });
  await reopen(plan);
  await plan.save();
  await recordAudit({ actor, action: 'PLAN_CHOOSE', entity: 'CostPlan', entityId: plan._id, project: projectId, changes: [{ field: `${leg.name}: who does it`, oldValue: was, newValue: now }, ...(undoneRun.length ? [{ field: 'Shared trip', oldValue: undoneRun.join(' + '), newValue: 'Undone: each area is priced on its own round trip again' }] : [])], reason: 'Chosen by Operations' });
  return getPlan(projectId);
}

/**
 * Operation Head flow: areas of the latest sent version that still have a line approved or waiting (area key -> why it is
 * locked). Such an area cannot be given to someone else or re-planned; only fully rejected areas can.
 */
export async function lockedLines(projectId: string) {
  const out = new Map<string, string>();
  const plan = await CostPlan.findOne({ project: projectId }).select('approvalFlow').lean();
  if (plan?.approvalFlow !== 'HEAD') return out;
  const v = await PlanVersion.findOne({ project: projectId }).sort({ versionNo: -1 }).select('items.legKey items.status').lean();
  for (const i of (v?.items ?? []) as { legKey: string; status: string }[]) {
    if (i.status === 'REJECTED') continue;
    if (i.status === 'APPROVED' || !out.has(i.legKey)) out.set(i.legKey, i.status === 'APPROVED' ? 'already approved' : 'waiting for approval');
  }
  return out;
}

/**
 * The recce engine's list for one area, for reassigning a rejected line: the in-house cost and every active vendor with a
 * price, priced the same way the plan prices them. Vendors that work in the area first, then the nearest, then the cheapest.
 */
export const legOptionsQuery = z.object({
  /** Manual choice: every active vendor (no Zoho or rate card needed; no 40 limit). */
  all: z.enum(['1', 'true']).optional(),
  /** Price for this many shops (one person's share of a split area) instead of the whole area. */
  shops: z.coerce.number().int().min(1).max(3000).optional(),
});
export async function legOptions(projectId: string, legKey: string, q: z.infer<typeof legOptionsQuery> = {}) {
  await requireProject(projectId);
  const plan = await CostPlan.findOne({ project: projectId }).lean();
  const found = plan?.legs.find((l) => l.key === legKey) as LegDoc | undefined;
  if (!plan || !found) throw AppError.notFound('That area is not in the plan');
  const leg: LegDoc = q.shops ? { ...found, shops: Math.min(q.shops, found.shops) } : found;
  const all = !!q.all;
  const rates = plan.rates ? await withLiveTravel(ratesOf(plan.rates as unknown as Record<string, unknown>)) : await getPolicy();
  const inHouse = calculateLeg(await legCalcInput({ ...leg, channel: 'IN_HOUSE' }, projectId), rates).inHouse;
  const sites = await Site.find(legShopFilter(projectId, leg)).select('lat lng district location').lean();
  const placed = sites.filter(hasCoords) as unknown as LatLng[];
  const centre = placed.length ? { lat: placed.reduce((a, p) => a + p.lat, 0) / placed.length, lng: placed.reduce((a, p) => a + p.lng, 0) / placed.length } : null;
  const towns = [leg.district, leg.name, ...sites.map((s) => s.district), ...sites.map((s) => s.location)].filter((x): x is string => !!x);
  const vendors = (await Vendor.find({ status: 'ACTIVE', deletedAt: null }).select('name district serviceAreas address ratePerShop farRatePerShop availability zohoContactId lat lng').lean());
  await withOwnPrices(vendors);
  // Only vendors with a cost added in "Vendors with cost". An increase above the company rate counts only once approved;
  // till then the tag says so (the saved price stays as it was).
  const zohoIds = vendors.map((v) => v.zohoContactId).filter((x): x is string => !!x);
  const approvalOf = new Map<string, string>();
  if (zohoIds.length) for (const a of await VendorRateApproval.find({ zohoContactId: { $in: zohoIds } }).sort({ createdAt: 1 }).select('zohoContactId status').lean()) if (a.status !== 'REPLACED') approvalOf.set(a.zohoContactId, a.status);
  const rateTag = (id?: string | null) => { const a = id ? approvalOf.get(id) : undefined; return a === 'PENDING' ? 'Increase waiting approval' : a === 'NOT_APPROVED' ? 'Increase rejected' : ''; };
  const list = [];
  for (const v of vendors.filter((x) => x.ratePerShop != null && (all || !!x.zohoContactId))) {
    const local = towns.some((t) => sameName(v.district, t));
    const covers = local || (v.serviceAreas ?? []).some((a) => towns.some((t) => sameName(a, t)));
    // Each option is priced at its own distance to these shops, never at the area's current vendor's saved km.
    const at = hasCoords(v) ? { lat: v.lat as number, lng: v.lng as number } : await districtPoint(v.district);
    const c = calculateLeg(await legCalcInput({ ...leg, channel: 'VENDOR', vendor: v._id, vendorKm: vendorKm(covers, at, centre), vendorRate: null, farPrice: false, cardRate: v.ratePerShop ?? null, cardFarRate: v.farRatePerShop ?? null }), rates).vendor;
    const nearKm = centre && hasCoords(v) ? Math.round(haversineKm(centre, { lat: v.lat as number, lng: v.lng as number }) * ROAD_FACTOR) : null;
    list.push({ vendorId: String(v._id), name: v.name, place: v.district ?? null, covers, nearKm, busy: v.availability === 'BUSY', perShopRate: c.perShopRate, normalRate: c.normalRate, farRate: c.farRate, farAvailable: c.farAvailable, total: c.total, perShop: c.perShop, hasRate: v.ratePerShop != null, rateTag: rateTag(v.zohoContactId), serviceAreas: (v.serviceAreas ?? []).slice(0, 8) });
  }
  list.sort((a, b) => Number(b.covers) - Number(a.covers) || (a.nearKm ?? 1e9) - (b.nearKm ?? 1e9) || a.total - b.total);
  const lowest = [...list].sort((a, b) => a.total - b.total)[0]?.vendorId;
  const nearest = [...list].filter((o) => o.nearKm != null).sort((a, b) => a.nearKm! - b.nearKm!)[0]?.vendorId;
  const best = list[0];
  return {
    key: leg.key, name: leg.name, shops: leg.shops, channel: leg.channel ?? null, vendorId: leg.vendor ? String(leg.vendor) : null,
    inHouse: { total: inHouse.total, perShop: inHouse.perShop, days: inHouse.days, nights: inHouse.nights },
    // Same rule as the engine: the cheaper of the in-house team and the best vendor.
    recommended: best && best.total < inHouse.total ? { channel: 'VENDOR' as const, vendorId: best.vendorId } : { channel: 'IN_HOUSE' as const, vendorId: null },
    vendors: (all ? list : list.slice(0, 40)).map((o) => ({ ...o, tags: [o.covers ? 'Works in this area' : '', o.vendorId === nearest ? 'Nearest' : '', o.vendorId === lowest ? 'Lowest cost' : '', o.busy ? 'Busy' : '', o.rateTag].filter(Boolean) })),
  };
}

/**
 * One person's own trip when an in-house area is split (2026-12-10): the same rules as the recce engine, on that person's
 * shops only. Road km from the start point through their shops (nearest next) and back; days from that km and their shop
 * count; the trip starts with the recce window (or the area's start) and never ends after it; then travel, food and stay.
 */
export async function personTrip(projectId: string, leg: LegDoc, siteIds: string[], ctx?: { rates: CostRates; window: { start: string; end: string } | null; origin: LatLng }) {
  const c = ctx ?? (await tripContext(projectId, leg));
  const sites = await Site.find({ _id: { $in: siteIds }, project: projectId, deletedAt: null }).select('lat lng').lean();
  const count = sites.length || siteIds.length;
  const share = leg.shops > 0 ? count / leg.shops : 1;
  const pts = sites.filter(hasCoords).map((s) => ({ lat: s.lat as number, lng: s.lng as number })) as TripPoint[];
  let routeKm = rnd2((leg.routeKm ?? 0) * share);
  if (pts.length) {
    const r = await cachedRoadPath([c.origin, ...nearestOrder(c.origin, pts)]);
    if (r.ok) routeKm = r.km;
  }
  const startDay = (c.window?.start ?? leg.tripStart ?? new Date(Date.now() + 86_400_000).toISOString()).slice(0, 10);
  const est = estimateTrip(count, leg.distanceKm ?? 0, routeKm || undefined, startDay);
  const w = c.window ? areaWindow(c.window, est.days) : { start: est.tripStart, end: est.tripEnd };
  const calc = calculateLeg(await legCalcInput({ ...leg, shops: count, routeKm: est.routeKm, tripStart: w.start, tripEnd: w.end, stayAmountOverride: null, otherAmount: rnd2((leg.otherAmount ?? 0) * share) }, projectId), c.rates).inHouse;
  const per = (n: number) => rnd2(n / Math.max(1, leg.clientsShared ?? 1));
  return {
    shops: count, routeKm: calc.routeKm, days: calc.days, nights: calc.nights, tripStart: w.start, tripEnd: w.end,
    travel: per(calc.fuel), food: per(calc.food), stay: per(calc.stay), local: per(calc.local), other: per(calc.other), total: calc.total,
  };
}
const rnd2 = (n: number) => Math.round(n * 100) / 100;

/** Rates, recce window (the plan's schedule, else the area's own trip dates) and start point used for a person's trip. */
export async function tripContext(projectId: string, leg: LegDoc) {
  const project = await requireProject(projectId);
  const plan = await CostPlan.findOne({ project: projectId }).select('rates schedule').lean();
  const rates = plan?.rates ? await withLiveTravel(ratesOf(plan.rates as unknown as Record<string, unknown>)) : await getPolicy();
  const s = (plan as { schedule?: { start?: string; end?: string } | null } | null)?.schedule;
  const window = s?.start && s?.end ? { start: s.start, end: s.end } : leg.tripStart && leg.tripEnd ? { start: leg.tripStart, end: leg.tripEnd } : null;
  const origin: LatLng = originOf(project) ?? { lat: env.DEFAULT_BASE_LAT, lng: env.DEFAULT_BASE_LNG };
  return { rates, window, origin };
}

export const splitPreviewBody = z.object({ parts: z.array(z.object({ userId: objectId.optional(), siteIds: z.array(objectId).min(1).max(3000) })).min(1).max(20) });
/** Operations' live preview while splitting an in-house area: each person's own days, km, travel, food, stay and total. */
export async function splitPreview(projectId: string, legKey: string, body: z.infer<typeof splitPreviewBody>) {
  const plan = await CostPlan.findOne({ project: projectId }).lean();
  const leg = plan?.legs.find((l) => l.key === legKey) as LegDoc | undefined;
  if (!leg) throw AppError.notFound('That area is not in the plan');
  const ctx = await tripContext(projectId, leg);
  const parts = [];
  for (const p of body.parts) parts.push({ userId: p.userId ?? null, ...(await personTrip(projectId, leg, p.siteIds, ctx)) });
  return { key: leg.key, parts, total: rnd2(parts.reduce((a, p) => a + p.total, 0)) };
}

/** Everything done to the plan (suggestions, shop changes, who does which area), newest first. */
export const planHistory = (projectId: string) => listAudit({ project: new Types.ObjectId(projectId), entity: 'CostPlan' }, 200);

// ---------- Shop verification status and Zoho vendors near an area ----------

/** How many shops are verified (Operations, and BD for a measurement project) and how many cannot be verified yet. */
export async function verificationOf(projectId: string, requirementType?: string | null) {
  const base = { project: projectId, deletedAt: null };
  const [total, verified, noAddress] = await Promise.all([
    Site.countDocuments(base),
    Site.countDocuments({ ...base, ...verifiedFilter(requirementType) }),
    Site.countDocuments({ ...base, ...NO_ADDRESS }),
  ]);
  return { total, verified, unverified: total - verified, noAddress, allVerified: total > 0 && verified === total };
}
export async function planReadiness(projectId: string) {
  const project = await requireProject(projectId);
  return verificationOf(projectId, project.requirementType);
}

interface ZohoPlace { zohoContactId: string; vendorNo?: string | null; name: string; city: string; address: string; mobile?: string | null; ratePerShop: number | null }
/** Active Zoho vendors that have a cost (the Zoho list itself is not stored) and a city or address, with their price per shop. */
async function zohoVendorsWithPlace(): Promise<ZohoPlace[]> {
  const rows = await VendorPrice.find({ ratePerShop: { $ne: null }, name: { $nin: [null, ''] }, zohoStatus: { $ne: 'inactive' }, $or: [{ city: { $nin: [null, ''] } }, { address: { $nin: [null, ''] } }] }).select('zohoContactId vendorNo name city address mobile ratePerShop').lean();
  return rows.map((r) => ({ zohoContactId: r.zohoContactId, vendorNo: r.vendorNo ?? null, name: r.name ?? '', city: r.city ?? '', address: r.address ?? '', mobile: r.mobile ?? null, ratePerShop: r.ratePerShop ?? null }));
}

/**
 * Zoho vendors that work near an area, found from the shops' area (town), district and pincode against the vendor's city and
 * address: the same town or pincode first, then the same district. Used when an address cannot be placed on the map.
 */
function zohoMatches(list: ZohoPlace[], places: string[], pincodes: string[]) {
  const [district, ...towns] = places;
  const out: (ZohoPlace & { match: 'AREA' | 'DISTRICT' })[] = [];
  const has = (hay: string, needle?: string) => !!needle && normKey(needle).length >= 4 && normKey(hay).includes(normKey(needle));
  for (const z of list) {
    const hay = `${z.city} ${z.address}`;
    const area = towns.some((t) => has(hay, t)) || pincodes.some((p) => p.length >= 6 && hay.replace(/\s/g, '').includes(p));
    if (area) out.push({ ...z, match: 'AREA' });
    else if (has(hay, district)) out.push({ ...z, match: 'DISTRICT' });
  }
  return out.sort((a, b) => Number(b.match === 'AREA') - Number(a.match === 'AREA') || (a.ratePerShop ?? Infinity) - (b.ratePerShop ?? Infinity) || a.name.localeCompare(b.name));
}
