import { z } from 'zod';
import { AppError } from '../../common/errors';
import type { Actor } from '../../common/query';
import { recordAudit } from '../audit/audit.service';
import { syncAllInhouseSuspense } from '../costing/costing.service'; // used only inside saveRates, so the two files may import each other
import { DEFAULT_POLICY, DEFAULT_RATES, LOCAL_ALLOWANCE_UNITS, TRANSPORT_MODES, calcTrip, type RatePolicy, type Rates } from './recceCost.calc';
import { RecceRateConfig, RecceTrip, STAY_ORIGINS, STAY_RULES } from './recceCost.model';

/**
 * Central rate configuration service: the one place that reads, validates, versions and previews Admin recce rates.
 * Every save is a NEW immutable version; claims keep the snapshot they were submitted with.
 */
const money = z.coerce.number().min(0).max(1_000_000);
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM');
const meal = z.object({ from: hhmm, to: hhmm, amount: money }).refine((m) => m.from < m.to, { message: 'Window end must be after start' });
const toMin = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));

export const rateBody = z.object({
  /** Date AND time from which this version applies (India time when no offset is sent). */
  effectiveFrom: z.coerce.date(),
  kmRate: money,
  breakfast: meal,
  lunch: meal,
  dinner: meal,
  dailyFoodMax: money,
  mealMinOverlapMinutes: z.coerce.number().int().min(0).max(600),
  stayDistanceKm: money,
  stayDurationHours: z.coerce.number().min(0).max(240),
  stayPerNight: money,
  stayMaxAmount: money,
  stayOrigin: z.enum(STAY_ORIGINS).default('OFFICE'),
  stayRule: z.enum(STAY_RULES).default('DISTANCE_OR_DURATION'),
  receiptRequiredAbove: money,
  adminApprovalAbove: money,
  maxTripKm: z.coerce.number().min(1).max(10_000),
  workStart: hhmm.default(DEFAULT_RATES.workStart),
  workEnd: hhmm.default(DEFAULT_RATES.workEnd),
  minutesPerShop: z.coerce.number().int().min(15).max(480).default(DEFAULT_RATES.minutesPerShop),
  avgSpeedKmph: z.coerce.number().min(5).max(120).default(DEFAULT_RATES.avgSpeedKmph),
  localBusPerDay: money.default(DEFAULT_RATES.localBusPerDay),
  busHomeLocalPerTrip: money.default(DEFAULT_RATES.busHomeLocalPerTrip),
  busLocalPerKm: money.default(DEFAULT_RATES.busLocalPerKm),
  travelStart: hhmm.default(DEFAULT_RATES.travelStart),
  travelEnd: hhmm.default(DEFAULT_RATES.travelEnd),
  maxDutyHours: z.coerce.number().min(1).max(24).default(DEFAULT_RATES.maxDutyHours),
  suspenseBufferPercent: z.coerce.number().min(0).max(50).default(DEFAULT_RATES.suspenseBufferPercent),
  maxTripDays: z.coerce.number().int().min(1).max(7).default(DEFAULT_RATES.maxTripDays),
  localReturnKm: z.coerce.number().min(0).max(500).default(DEFAULT_RATES.localReturnKm),
  bikeMaxKm: z.coerce.number().min(1).max(5_000).default(DEFAULT_RATES.bikeMaxKm),
  bikeKmBasis: z.enum(['ONE_WAY', 'DAY_TOTAL']).default(DEFAULT_RATES.bikeKmBasis),
  bikeCheckShops: z.coerce.number().int().min(1).max(5).default(DEFAULT_RATES.bikeCheckShops),
  foodMode: z.enum(['MEAL_WINDOWS', 'DAILY_FLAT']).default(DEFAULT_RATES.foodMode),
  foodFlatPerDay: money.default(DEFAULT_RATES.foodFlatPerDay),
  receiptRequiredModes: z.array(z.enum(TRANSPORT_MODES)).max(TRANSPORT_MODES.length).default([]),
  longDistanceWarnKm: z.coerce.number().min(0).max(10_000).default(DEFAULT_POLICY.longDistanceWarnKm),
  transportModes: z.array(z.enum(TRANSPORT_MODES)).min(1, 'Allow at least one transport mode').max(TRANSPORT_MODES.length).default(DEFAULT_POLICY.transportModes as (typeof TRANSPORT_MODES)[number][]),
  localAllowance: z.object({ amount: money, unit: z.enum(LOCAL_ALLOWANCE_UNITS) }).default(DEFAULT_POLICY.localAllowance),
  stayManualOverride: z.object({ allowed: z.boolean(), reasonRequired: z.boolean() }).default(DEFAULT_POLICY.stayManualOverride),
  additional: z.object({ tollAllowed: z.boolean(), parkingAllowed: z.boolean(), otherAllowed: z.boolean(), exceptionReasonRequired: z.boolean() }).default(DEFAULT_POLICY.additional),
  /** Mandatory: why the rates change. */
  reason: z.string().trim().min(1, 'Please enter a reason for this change').max(300),
}).superRefine((v, ctx) => {
  const w = (['breakfast', 'lunch', 'dinner'] as const).map((k) => ({ k, from: toMin(v[k].from), to: toMin(v[k].to) })).sort((a, b) => a.from - b.from);
  for (let i = 1; i < w.length; i++) if (w[i]!.from < w[i - 1]!.to) ctx.addIssue({ code: 'custom', path: [w[i]!.k, 'from'], message: `${w[i]!.k} window overlaps ${w[i - 1]!.k}` });
  if (v.stayMaxAmount < v.stayPerNight) ctx.addIssue({ code: 'custom', path: ['stayMaxAmount'], message: 'Maximum stay amount cannot be below the allowance per night' });
  if (v.longDistanceWarnKm > v.maxTripKm) ctx.addIssue({ code: 'custom', path: ['longDistanceWarnKm'], message: 'Long-distance warning cannot be above the trip flag limit' });
  if (toMin(v.workEnd) - toMin(v.workStart) < v.minutesPerShop) ctx.addIssue({ code: 'custom', path: ['workEnd'], message: 'The working day must be long enough for at least one shop' });
  // A bus day trip may leave before the work window opens and return after it closes, never the other way round.
  if (toMin(v.travelStart) > toMin(v.workStart)) ctx.addIssue({ code: 'custom', path: ['travelStart'], message: 'The earliest start cannot be after the recce day starts' });
  if (toMin(v.travelEnd) < toMin(v.workEnd)) ctx.addIssue({ code: 'custom', path: ['travelEnd'], message: 'The latest return cannot be before the recce day ends' });
  if (v.foodMode === 'DAILY_FLAT' && v.foodFlatPerDay > v.dailyFoodMax) ctx.addIssue({ code: 'custom', path: ['foodFlatPerDay'], message: 'The flat food amount cannot be above the daily maximum' });
  if (v.dailyFoodMax < Math.max(v.breakfast.amount, v.lunch.amount, v.dinner.amount)) ctx.addIssue({ code: 'custom', path: ['dailyFoodMax'], message: 'Daily maximum is below a single meal allowance' });
});
export type RateBody = z.infer<typeof rateBody>;

const RATE_KEYS = Object.keys(DEFAULT_RATES) as (keyof Rates)[];
/** The claim-calculation rates from a stored version (a field a legacy version lacks takes the company default). */
export const pickRates = (d: Record<string, any>): Rates =>
  Object.fromEntries(RATE_KEYS.map((k) => {
    const v = d[k] ?? DEFAULT_RATES[k];
    return [k, v instanceof Object ? { from: v.from, to: v.to, amount: v.amount } : v];
  })) as unknown as Rates;
export const pickPolicy = (d: Record<string, any> | null): RatePolicy => ({
  receiptRequiredModes: d?.receiptRequiredModes?.length ? [...d.receiptRequiredModes] : [],
  longDistanceWarnKm: d?.longDistanceWarnKm ?? DEFAULT_POLICY.longDistanceWarnKm,
  transportModes: d?.transportModes?.length ? [...d.transportModes] : [...DEFAULT_POLICY.transportModes],
  localAllowance: { amount: d?.localAllowance?.amount ?? DEFAULT_POLICY.localAllowance.amount, unit: d?.localAllowance?.unit ?? DEFAULT_POLICY.localAllowance.unit },
  stayManualOverride: { allowed: d?.stayManualOverride?.allowed ?? true, reasonRequired: d?.stayManualOverride?.reasonRequired ?? true },
  additional: {
    tollAllowed: d?.additional?.tollAllowed ?? true, parkingAllowed: d?.additional?.parkingAllowed ?? true,
    otherAllowed: d?.additional?.otherAllowed ?? true, exceptionReasonRequired: d?.additional?.exceptionReasonRequired ?? true,
  },
});

/** The rate version in force at a date and time (newest one that started on or before it); company defaults if none was saved. */
export async function ratesAt(at: Date = new Date()): Promise<{ rates: Rates; policy: RatePolicy; version: string | null; effectiveFrom: Date | null }> {
  const v = await RecceRateConfig.findOne({ effectiveFrom: { $lte: at } }).sort({ effectiveFrom: -1, createdAt: -1 }).lean();
  return v ? { rates: pickRates(v), policy: pickPolicy(v), version: String(v._id), effectiveFrom: v.effectiveFrom } : { rates: DEFAULT_RATES, policy: pickPolicy(null), version: null, effectiveFrom: null };
}

/** Flat dotted view of one configuration ("breakfast.amount": 100) used for field-level differences. */
export function flatten(rates: Rates, policy: RatePolicy): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const walk = (prefix: string, v: unknown) => {
    if (v instanceof Object && !Array.isArray(v) && !(v instanceof Date)) for (const [k, x] of Object.entries(v)) walk(prefix ? `${prefix}.${k}` : k, x);
    else out[prefix] = Array.isArray(v) ? [...v].sort().join(', ') : v;
  };
  walk('', { ...rates, ...policy });
  return out;
}
export function diffConfig(before: { rates: Rates; policy: RatePolicy }, after: { rates: Rates; policy: RatePolicy }) {
  const a = flatten(before.rates, before.policy);
  const b = flatten(after.rates, after.policy);
  return Object.keys(b).filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k])).map((field) => ({ field, oldValue: a[field], newValue: b[field] }));
}
const candidate = (body: RateBody) => ({ rates: pickRates(body), policy: pickPolicy(body) });

/** All versions newest first, each marked Current (in force now), Scheduled (starts later) or Historical. */
export async function rateHistory(now: Date = new Date()) {
  const rows = await RecceRateConfig.find().sort({ effectiveFrom: -1, createdAt: -1 }).populate('createdBy', 'name').lean();
  const currentId = rows.find((r) => r.effectiveFrom <= now)?._id;
  return rows.map((r) => ({ ...r, state: r.effectiveFrom > now ? 'SCHEDULED' : String(r._id) === String(currentId) ? 'CURRENT' : 'HISTORICAL' }));
}

export async function saveRates(body: RateBody, actor: Actor) {
  const before = await ratesAt(body.effectiveFrom);
  const changes = diffConfig(before, candidate(body));
  if (!changes.length) throw new AppError(422, 'VALIDATION_ERROR', 'Validation failed', [{ path: 'reason', message: 'Nothing is different from the version in force on that date' }]);
  const dup = await RecceRateConfig.exists({ effectiveFrom: body.effectiveFrom });
  const { reason, ...cfg } = body;
  const v = await RecceRateConfig.create({ ...cfg, reason, note: reason, previousVersion: before.version ?? undefined, changes, createdBy: actor.id });
  await recordAudit({
    actor, action: 'RECCE_RATE_CHANGE', entity: 'RecceRateConfig', entityId: v._id, reason,
    changes: changes.map((c) => ({ field: c.field, oldValue: c.oldValue as never, newValue: c.newValue as never })),
  });
  // The plan screens use this km rate, so every in-house person's suspense is re-worked with it (never fails the save).
  try { await syncAllInhouseSuspense(actor); } catch (e) { console.error('suspense re-sync after rate change failed', e); }
  return { ...v.toObject(), sameTimeAsAnotherVersion: !!dup };
}

/**
 * What saving this body would do, without saving: the field differences, and the effect on claims that are still open.
 * Submitted / approved / settled claims are never recalculated (they keep their snapshot).
 */
export async function previewImpact(body: RateBody) {
  const before = await ratesAt(body.effectiveFrom);
  const next = candidate(body);
  const changes = diffConfig(before, next);
  const trips = await RecceTrip.find({ startAt: { $gte: body.effectiveFrom } }).select('status startAt transportType legs odoStart odoEnd misc manualDistanceKm estimatedTravelHours endAt stayNights stayClaimed stayException foodClaimed calc').limit(1000).lean();
  let open = 0; let kept = 0; let delta = 0;
  const samples: { id: string; oldTotal: number; newTotal: number }[] = [];
  for (const t of trips as any[]) {
    if (!['DRAFT', 'REJECTED'].includes(t.status)) { kept++; continue; }
    // A later scheduled version may take over; only trips whose version is the one being replaced are affected.
    const inForce = await ratesAt(t.startAt);
    const input = { ...t, stayNights: t.stayNights || undefined, stayException: !!t.stayException?.approved };
    const oldTotal = calcTrip(input, inForce.rates).total;
    const newTotal = calcTrip(input, next.rates).total;
    open++; delta += newTotal - oldTotal;
    if (oldTotal !== newTotal && samples.length < 10) samples.push({ id: String(t._id), oldTotal, newTotal });
  }
  return {
    effectiveFrom: body.effectiveFrom, previousVersion: before.version, changes,
    claims: { openAffected: open, keepSnapshot: kept, totalChange: Math.round(delta * 100) / 100, examples: samples, limited: trips.length === 1000 },
  };
}
