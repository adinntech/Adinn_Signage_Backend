// Pure cost rules for "vendor vs in-house", worked out per area (district) of a project. The only place these formulas
// live; the web shows exactly what this returns.
import { fieldDays } from '../recce-cost/recceCost.calc';

export interface CostRates {
  /** Vendor price per shop, and the higher price when the area is far from the start point. */
  vendorRatePerShop: number;
  vendorFarRatePerShop: number;
  /** One-way distance (km) from which the vendor's far rate applies. */
  vendorFarKm: number;
  /** In-house: food for one person for one day = three meals (a third each), counted from the trip's start and end time. */
  foodPerDay: number;
  /** In-house: one night's stay (set by admin, normally 400-500). */
  stayPerNight: number;
  /** In-house: fuel for every km of the route. */
  fuelRatePerKm: number;
  /** In-house: local expenses (auto / bus / parking in the shop area) for every field day. */
  localPerDay: number;
  /** Per-shop limit; above it (vendor bargained too high, or in-house too costly) a special approval is needed. */
  thresholdPerShop: number;
  /** Worst case per shop for in-house. */
  worstCasePerShop: number;
  /** In-house costing more than this % above the vendor cost needs special approval. */
  overVendorPercent: number;
  /** Bike is allowed up to this ONE-WAY distance (km); beyond it the bus is suggested (a person may override, with a reason). */
  bikeMaxKm: number;
  /** 0 = the bike limit is judged on the first shop's one-way distance; 1 = on the km of the whole route (Admin "Counted as: whole claim distance"). */
  bikeLimitWholeTrip: number;
  /** One-way basis: the bike limit is judged on the Nth nearest shop (1 = nearest). */
  bikeCheckShops: number;
  /** Stay is allowed only for an area with at least this many shops; fewer shops: no stay (compare with a vendor, or override with a reason). */
  stayMinShops: number;
  /** Lunch counts only when the trip is still running this many minutes after 13:00 (back by 13:00 = no lunch). */
  lunchGraceMinutes: number;
  /** By bus: local expenses at the shop area per field day (auto / Rapido / bike taxi), and once per trip between the office (start location) and the bus stand (bike parking, local bus or auto, both ends). */
  localBusPerDay: number;
  busHomeLocalPerTrip: number;
  /** By bus: approximate bus + local running for every km of the route (the fuel rate per km is NOT used on a bus trip). */
  busLocalPerKm: number;
  /**
   * Bus fare table by ONE-WAY distance, per seat: a tier covers up to its km; the last tier covers everything above.
   * Normal / Deluxe / Superfast fares differ, e.g. Madurai to Coimbatore ₹150 to ₹160+.
   */
  busTier1Km: number; busTier1Normal: number; busTier1Deluxe: number; busTier1Super: number;
  busTier2Km: number; busTier2Normal: number; busTier2Deluxe: number; busTier2Super: number;
  busTier3Km: number; busTier3Normal: number; busTier3Deluxe: number; busTier3Super: number;
  busTier4Normal: number; busTier4Deluxe: number; busTier4Super: number;
}

export const DEFAULT_RATES: CostRates = {
  vendorRatePerShop: 300,
  vendorFarRatePerShop: 350,
  vendorFarKm: 150,
  foodPerDay: 300,
  stayPerNight: 450,
  fuelRatePerKm: 3,
  localPerDay: 0,
  thresholdPerShop: 400,
  worstCasePerShop: 450,
  overVendorPercent: 25,
  bikeMaxKm: 150,
  bikeLimitWholeTrip: 0,
  bikeCheckShops: 1,
  stayMinShops: 3,
  lunchGraceMinutes: 60,
  localBusPerDay: 250,
  busHomeLocalPerTrip: 150,
  busLocalPerKm: 1,
  // Sample fares: Admin edits them in Cost rates.
  busTier1Km: 200, busTier1Normal: 150, busTier1Deluxe: 160, busTier1Super: 180,
  busTier2Km: 300, busTier2Normal: 220, busTier2Deluxe: 240, busTier2Super: 270,
  busTier3Km: 400, busTier3Normal: 300, busTier3Deluxe: 330, busTier3Super: 370,
  busTier4Normal: 400, busTier4Deluxe: 440, busTier4Super: 500,
};

export type Transport = 'BIKE' | 'BUS';
export type BusClass = 'NORMAL' | 'DELUXE' | 'SUPERFAST';
export const BUS_CLASSES: readonly BusClass[] = ['NORMAL', 'DELUXE', 'SUPERFAST'];

/** One-way bus fare per seat for the distance and class, from the tier table. */
export function busFare(oneWayKm: number, cls: BusClass, r: CostRates): number {
  const col = cls === 'DELUXE' ? 'Deluxe' : cls === 'SUPERFAST' ? 'Super' : 'Normal';
  const km = Math.max(0, oneWayKm);
  const tier = km <= r.busTier1Km ? 1 : km <= r.busTier2Km ? 2 : km <= r.busTier3Km ? 3 : 4;
  return (r as unknown as Record<string, number>)[`busTier${tier}${col}`] ?? 0;
}

export type Channel = 'VENDOR' | 'IN_HOUSE';

/** Meal times used to count meals between a trip's start and end. */
export const MEAL_HOURS = [8, 13, 20] as const; // breakfast, lunch, dinner

const NAIVE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/;
/** "2026-11-05T08:30" (a wall-clock time, no time zone) -> milliseconds on a fixed scale, or null when it is not valid. */
const wall = (s?: string | null) => {
  const m = s ? NAIVE.exec(s) : null;
  if (!m) return null;
  const t = Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!);
  return Number.isFinite(t) ? t : null;
};
const DAY = 86_400_000;

export interface TripSpan { valid: boolean; meals: number; days: number; nights: number }
/**
 * What a trip needs: meals eaten between start and end (breakfast 8:00, lunch 13:00, dinner 20:00), calendar days touched,
 * and nights away (midnights crossed). A missing or reversed time counts as one ordinary day (3 meals, no stay).
 */
export function tripSpan(start?: string | null, end?: string | null, lunchGraceMinutes = 0): TripSpan {
  const a = wall(start);
  const b = wall(end);
  if (a === null || b === null || b < a) return { valid: false, meals: 3, days: 1, nights: 0 };
  const firstDay = Math.floor(a / DAY);
  const lastDay = Math.floor(b / DAY);
  let meals = 0;
  for (const [i, h] of MEAL_HOURS.entries()) {
    for (let d = firstDay; d <= lastDay; d++) {
      const t = d * DAY + h * 3_600_000;
      // Leaving after the meal time loses that meal; lunch also needs the trip to run a little past 13:00 (back early = no lunch).
      const grace = i === 1 ? Math.max(0, lunchGraceMinutes) * 60_000 : 0;
      if (t >= a && t + grace <= b) meals++;
    }
  }
  return { valid: true, meals, days: lastDay - firstDay + 1, nights: lastDay - firstDay };
}

export interface LegInput {
  shops: number;
  /** One-way distance from the start point to this area (km). */
  distanceKm: number;
  /** Road km the vendor travels from where they are based to these shops. When given, the vendor's far price depends on it (not on the start point). */
  vendorKm?: number | null | undefined;
  /** One-way road km from the start point to the FIRST (nearest) shop; the bike limit is judged on this when known. */
  firstShopKm?: number | null | undefined;
  /** Total km the in-house team travels for this area (all days). Blank = a round trip of 2 x distance. */
  routeKm?: number | null | undefined;
  tripStart?: string | null | undefined;
  tripEnd?: string | null | undefined;
  /** Projects of different clients covered on the same trip; the in-house cost is shared between them. */
  clientsShared?: number | undefined;
  otherAmount?: number | undefined;
  /** Vendor price per shop agreed for this area (after bargaining). Blank = the vendor's rate card, or the company rate. */
  vendorRate?: number | null | undefined;
  vendorOther?: number | undefined;
  /** The vendor's far (travelling) price counts only when a person switched it on for this area AND the vendor really is far; never by distance alone. */
  farPrice?: boolean | null | undefined;
  /** The chosen vendor's own rate card, when they have one. */
  cardRate?: number | null | undefined;
  cardFarRate?: number | null | undefined;
  /** How the team travels. Blank = the suggestion (bike up to the bike limit, bus beyond it). Choosing the other one needs a reason. */
  transport?: Transport | null | undefined;
  busClass?: BusClass | null | undefined;
  transportReason?: string | null | undefined;
  /** One-way bus fare per seat from the Admin bus fare master for this route (looked up by the service). Beats the distance table. */
  busFareMaster?: number | null | undefined;
  /** One-way bus fare per seat fixed by a person (needs transportReason). Beats the master. */
  busFareOverride?: number | null | undefined;
  /** Stay was allowed (or refused) by a person against the shop-count rule; needs a reason. */
  stayOverride?: boolean | null | undefined;
  stayReason?: string | null | undefined;
  /** A person fixed the stay amount for the whole trip (needs a reason). Wins over nights x rate. */
  stayAmountOverride?: number | null | undefined;
  /** Set when Operations gave the trip dates: food and stay then follow the Recce cost rate settings (meal windows, night rate and cap). */
  foodAmount?: number | undefined;
  foodMeals?: number | undefined;
  stayRate?: number | undefined;
  stayCap?: number | undefined;
  /** Plain words for how the food was counted (which meals on which day), written by the service from the Recce cost rules. */
  foodNote?: string | undefined;
}

/** One row of the in-house cost: what it is, how the amount was worked out, and the amount. Built once here so every screen shows the same figures. */
export interface BreakdownLine { key: string; label: string; how: string; amount: number; /** Set when a person changed the figure. */ edited?: string }

export interface LegResult {
  vendor: { perShopRate: number; /** The per-shop price without and with the travelling (far) cost, so a screen can show both. */ normalRate: number; farRate: number; far: boolean; farAvailable: boolean; negotiated: boolean; shopCost: number; other: number; total: number; perShop: number };
  inHouse: {
    meals: number; days: number; nights: number; datesAssumed: boolean; routeKm: number; food: number; stay: number; stayAuto: number; fuel: number; local: number; other: number; subtotal: number; total: number; perShop: number;
    /** Bus fare for the whole team trip (there and back), 0 when going by bike. */
    bus: number;
    transport: Transport; suggestedTransport: Transport; busClass: BusClass; busFarePerSeat: number;
    /** Where the bus fare came from: a person's edit, the Admin fare master (route), or the distance table estimate. */
    busFareSource: 'EDITED' | 'MASTER' | 'ESTIMATE';
    /** Nights away that the shop-count rule did not allow (stay counted 0 unless overridden). */
    stayBlockedNights: number;
    /** The rows that add up to the subtotal, each with its own working. */
    lines: BreakdownLine[];
    /** Clients that share this trip (the subtotal is divided by it). */
    sharedBy: number;
  };
  /** Things a person must fix before saving: an override with no reason. */
  missing: string[];
  comparison: { difference: number; inHouseSavingPercent: number; inHouseOverVendorPercent: number; cheaper: Channel };
  flags: { inHouseOverThreshold: boolean; inHouseWorstCase: boolean; inHouseOverVendor: boolean; vendorOverThreshold: boolean };
  /** Whether choosing this channel for this area needs a special approval from admin. */
  needsApproval: Record<Channel, boolean>;
  recommended: Channel;
  reasons: string[];
}

const r2 = (n: number) => Math.round(n * 100) / 100;
const nn = (n: number | null | undefined) => (typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : 0);

export function calculateLeg(input: LegInput, rates: CostRates): LegResult {
  const shops = Math.max(1, Math.floor(nn(input.shops)));
  const shared = Math.max(1, Math.floor(nn(input.clientsShared) || 1));

  // The far price is for a vendor who has to travel far: judged on the vendor's own distance to the shops when it is known.
  // The far price is never applied by distance alone: the vendor must be far AND Operations must have switched "Travelling cost" on for the area.
  const farAvailable = (input.vendorKm != null ? nn(input.vendorKm) : nn(input.distanceKm)) >= rates.vendorFarKm;
  const far = farAvailable && input.farPrice === true;
  const negotiated = nn(input.vendorRate) > 0;
  const card = far ? nn(input.cardFarRate) || nn(input.cardRate) : nn(input.cardRate);
  const perShopRate = negotiated ? nn(input.vendorRate) : card || (far ? rates.vendorFarRatePerShop : rates.vendorRatePerShop);
  const normalRate = negotiated ? nn(input.vendorRate) : nn(input.cardRate) || rates.vendorRatePerShop;
  const farRate = negotiated ? nn(input.vendorRate) : nn(input.cardFarRate) || nn(input.cardRate) || rates.vendorFarRatePerShop;
  const vShop = r2(shops * perShopRate);
  const vOther = r2(nn(input.vendorOther));
  const vTotal = r2(vShop + vOther);

  const trip = tripSpan(input.tripStart, input.tripEnd, rates.lunchGraceMinutes);
  const routeKm = nn(input.routeKm) || 2 * nn(input.distanceKm);
  const missing: string[] = [];
  const reasons: string[] = [];

  // Transport: judged on the ONE-WAY distance. Suggested by the bike limit; a person may choose the other, with a reason.
  // Admin "Counted as": one way = the first shop's distance from the start; whole claim distance = the km of the whole route.
  const wholeTrip = nn(rates.bikeLimitWholeTrip) > 0;
  const nth = Math.max(1, Math.min(5, Math.round(nn(rates.bikeCheckShops) || 1)));
  const bikeKm = wholeTrip ? routeKm : nn(input.firstShopKm) || nn(input.distanceKm);
  const suggestedTransport: Transport = bikeKm > rates.bikeMaxKm ? 'BUS' : 'BIKE';
  if (suggestedTransport === 'BUS') reasons.push(wholeTrip
    ? `In-house: bike is not allowed because the whole route is ${r2(bikeKm)} km (limit ${rates.bikeMaxKm} km for the whole trip). Bus is suggested; choose bike only with a reason.`
    : `In-house: bike is not allowed because ${nth > 1 ? `the ${nth === 2 ? '2nd' : nth === 3 ? '3rd' : `${nth}th`} nearest shop` : 'the first shop'} is ${r2(bikeKm)} km from the start (limit ${rates.bikeMaxKm} km one way). Bus is suggested; choose bike only with a reason.`);
  const transport: Transport = input.transport ?? suggestedTransport;
  if (transport !== suggestedTransport && !input.transportReason?.trim()) missing.push(`Give the reason for going by ${transport === 'BUS' ? 'bus' : 'bike'} (the suggestion is ${suggestedTransport === 'BUS' ? 'bus' : 'bike'})`);
  const busClass: BusClass = input.busClass ?? 'NORMAL';
  const busFareSource: 'EDITED' | 'MASTER' | 'ESTIMATE' = nn(input.busFareOverride) > 0 ? 'EDITED' : nn(input.busFareMaster) > 0 ? 'MASTER' : 'ESTIMATE';
  if (busFareSource === 'EDITED' && !input.transportReason?.trim()) missing.push('Give the reason for changing the bus fare');
  const busFarePerSeat = busFareSource === 'EDITED' ? nn(input.busFareOverride) : busFareSource === 'MASTER' ? nn(input.busFareMaster) : busFare(nn(input.distanceKm), busClass, rates);

  // Stay: only for an area with enough shops. Below that the nights are not paid (compare with a vendor) unless overridden.
  const stayAllowed = shops >= rates.stayMinShops;
  const stayOn = input.stayOverride === true || (input.stayOverride !== false && stayAllowed);
  if (input.stayOverride === true && !stayAllowed && !input.stayReason?.trim()) missing.push(`Give the reason for allowing stay with only ${shops} shop(s) (rule: ${rates.stayMinShops}+ shops)`);
  if (input.stayOverride === false && stayAllowed && trip.nights > 0 && !input.stayReason?.trim()) missing.push('Give the reason for not allowing stay');
  if (input.stayOverride === true && trip.valid && trip.nights === 0) missing.push('Stay needs at least one night: end the trip on a later date');
  const stayBlockedNights = !stayOn ? trip.nights : 0;
  if (stayBlockedNights > 0) reasons.push(`In-house: stay is not allowed for ${shops} shop(s) (needs ${rates.stayMinShops}+). Compare with a vendor, or allow stay with a reason.`);

  if (input.stayAmountOverride != null && stayOn && !input.stayReason?.trim()) missing.push('Give the reason for changing the stay amount');
  const meals = input.foodMeals ?? trip.meals;
  const food = input.foodAmount != null ? r2(input.foodAmount) : r2(trip.meals * (rates.foodPerDay / 3));
  const byNights = (stayOn ? trip.nights : 0) * (input.stayRate ?? rates.stayPerNight);
  const stayAuto = r2(!stayOn ? 0 : input.stayCap != null ? Math.min(byNights, input.stayCap) : byNights);
  const stay = r2(!stayOn ? 0 : input.stayAmountOverride != null ? nn(input.stayAmountOverride) : input.stayCap != null ? Math.min(byNights, input.stayCap) : byNights);
  const bus = transport === 'BUS' ? r2(2 * busFarePerSeat) : 0;
  const fuel = transport === 'BIKE' ? r2(routeKm * rates.fuelRatePerKm) : 0;
  // By bus the km are charged at the bus + local rate (not the fuel rate); the per-day and per-trip local amounts are added on top.
  const busLocalKm = transport === 'BUS' ? r2(routeKm * nn(rates.busLocalPerKm)) : 0;
  const local = r2(transport === 'BUS' ? busLocalKm + trip.days * nn(rates.localBusPerDay) + nn(rates.busHomeLocalPerTrip) : trip.days * nn(rates.localPerDay));
  const other = r2(nn(input.otherAmount));
  const subtotal = r2(food + stay + fuel + bus + local + other);
  const hTotal = r2(subtotal / shared);
  const inr0 = (n: number) => `₹${r2(n)}`;
  const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
  const nightRate = input.stayRate ?? rates.stayPerNight;
  const stayEdited = stayOn && input.stayAmountOverride != null && Math.abs(stay - stayAuto) > 0.005;
  const lines: BreakdownLine[] = [
    ...(transport === "BUS"
      ? [
          ...(busLocalKm > 0 ? [{ key: "busLocalKm", label: "Bus + local running", how: `${r2(routeKm)} km × ${inr0(nn(rates.busLocalPerKm))} per km (the ${inr0(rates.fuelRatePerKm)} fuel rate is not used by bus)`, amount: busLocalKm }] : []),
          ...(trip.days * nn(rates.localBusPerDay) > 0 ? [{ key: "local", label: "Auto / bike taxi at the shops", how: `${plural(trip.days, "day")} × ${inr0(nn(rates.localBusPerDay))} a day`, amount: r2(trip.days * nn(rates.localBusPerDay)) }] : []),
          ...(nn(rates.busHomeLocalPerTrip) > 0 ? [{ key: "busStand", label: "Bus stand / start location to office", how: `Once per trip, both ends: ${inr0(nn(rates.busHomeLocalPerTrip))}`, amount: r2(nn(rates.busHomeLocalPerTrip)) }] : []),
        ]
      : local > 0 ? [{ key: "local", label: "Local running", how: `${plural(trip.days, "day")} × ${inr0(nn(rates.localPerDay))}`, amount: local }] : []),
    { key: "food", label: "Food", how: input.foodNote ?? `${plural(meals, "meal")} × ${inr0(rates.foodPerDay / 3)}`, amount: food },
    ...(stayOn && trip.nights > 0 ? [{ key: "stay", label: "Stay", how: stayEdited ? `Rule: ${plural(trip.nights, "night")} × ${inr0(nightRate)}${input.stayCap != null && byNights > input.stayCap ? ` (capped at ${inr0(input.stayCap)})` : ""} = ${inr0(stayAuto)}. Changed to ${inr0(stay)}${input.stayReason ? ` — ${input.stayReason}` : ""}` : `${plural(trip.nights, "night")} × ${inr0(nightRate)}${input.stayCap != null && byNights > input.stayCap ? ` (capped at ${inr0(input.stayCap)})` : ""}`, amount: stay, ...(stayEdited ? { edited: "Stay amount changed by a person" } : {}) }] : []),
    ...(bus > 0 ? [{ key: "bus", label: "Bus fare", how: `2 ways × ${inr0(busFarePerSeat)} per seat (${busFareSource === "EDITED" ? "fare set by a person" : busFareSource === "MASTER" ? "Admin bus fare master" : "estimate from distance"})`, amount: bus, ...(busFareSource === "EDITED" ? { edited: "Bus fare changed by a person" } : {}) }] : []),
    ...(fuel > 0 ? [{ key: "fuel", label: "Bike fuel", how: `${r2(routeKm)} km × ${inr0(rates.fuelRatePerKm)} per km`, amount: fuel }] : []),
    ...(other > 0 ? [{ key: "other", label: "Other", how: "Added by a person", amount: other }] : []),
  ];

  const vendorPerShop = r2(vTotal / shops);
  const hPerShop = r2(hTotal / shops);
  const difference = r2(vTotal - hTotal);
  const overVendorPct = vTotal > 0 ? r2(((hTotal - vTotal) / vTotal) * 100) : 0;
  const flags = {
    inHouseOverThreshold: hPerShop > rates.thresholdPerShop,
    inHouseWorstCase: hPerShop >= rates.worstCasePerShop,
    inHouseOverVendor: overVendorPct > rates.overVendorPercent,
    vendorOverThreshold: vendorPerShop > rates.thresholdPerShop,
  };
  const needsApproval: Record<Channel, boolean> = {
    IN_HOUSE: flags.inHouseOverThreshold || flags.inHouseOverVendor,
    VENDOR: flags.vendorOverThreshold,
  };
  const cheaper: Channel = hTotal <= vTotal ? 'IN_HOUSE' : 'VENDOR';
  const other_ = cheaper === 'IN_HOUSE' ? 'VENDOR' : 'IN_HOUSE';
  // A channel that needs special approval is only recommended when the other one needs it too.
  const recommended: Channel = needsApproval[cheaper] && !needsApproval[other_] ? other_ : cheaper;

  if (flags.inHouseWorstCase) reasons.push(`In-house cost per shop (₹${hPerShop}) is at or above the worst-case limit of ₹${rates.worstCasePerShop}.`);
  else if (flags.inHouseOverThreshold) reasons.push(`In-house cost per shop (₹${hPerShop}) is above the ₹${rates.thresholdPerShop} limit.`);
  if (flags.inHouseOverVendor) reasons.push(`In-house costs ${overVendorPct}% more than the vendor (limit ${rates.overVendorPercent}%).`);
  if (flags.vendorOverThreshold) reasons.push(`Vendor price per shop (₹${vendorPerShop}) is above the ₹${rates.thresholdPerShop} limit.`);

  return {
    vendor: { perShopRate, normalRate, farRate, far, farAvailable, negotiated, shopCost: vShop, other: vOther, total: vTotal, perShop: vendorPerShop },
    inHouse: { meals, days: trip.days, nights: trip.nights, datesAssumed: !trip.valid, routeKm: r2(routeKm), food, stay, stayAuto, fuel, local, other, subtotal, total: hTotal, perShop: hPerShop, bus, transport, suggestedTransport, busClass, busFarePerSeat, busFareSource, stayBlockedNights, lines, sharedBy: shared },
    missing,
    comparison: { difference, inHouseSavingPercent: vTotal > 0 ? r2((difference / vTotal) * 100) : 0, inHouseOverVendorPercent: overVendorPct, cheaper },
    flags,
    needsApproval,
    recommended,
    reasons,
  };
}

export interface PlanTotals {
  shops: number;
  /** Legs with a channel chosen. */
  chosenLegs: number;
  legs: number;
  /** Total of the chosen channel of every chosen leg. */
  chosenTotal: number;
  /** Total if every leg took its recommended channel. */
  recommendedTotal: number;
  perShop: number;
  inHouseShops: number;
  vendorShops: number;
  /** Any chosen leg that breaks a limit. */
  needsApproval: boolean;
  reasons: string[];
}

export function totalsOf(legs: { name: string; shops: number; channel?: Channel | null | undefined; calc: LegResult }[]): PlanTotals {
  let shops = 0, chosenLegs = 0, chosenTotal = 0, recommendedTotal = 0, inHouseShops = 0, vendorShops = 0;
  let needsApproval = false;
  const reasons: string[] = [];
  for (const l of legs) {
    shops += l.shops;
    recommendedTotal += l.calc.recommended === 'IN_HOUSE' ? l.calc.inHouse.total : l.calc.vendor.total;
    if (!l.channel) continue;
    chosenLegs++;
    chosenTotal += l.channel === 'IN_HOUSE' ? l.calc.inHouse.total : l.calc.vendor.total;
    if (l.channel === 'IN_HOUSE') inHouseShops += l.shops; else vendorShops += l.shops;
    if (l.calc.needsApproval[l.channel]) {
      needsApproval = true;
      reasons.push(`${l.name}: ${l.calc.reasons.filter((r) => (l.channel === 'IN_HOUSE' ? /In-house/.test(r) : /Vendor/.test(r))).join(' ')}`.trim());
    }
  }
  const cost = r2(chosenTotal);
  return { shops, chosenLegs, legs: legs.length, chosenTotal: cost, recommendedTotal: r2(recommendedTotal), perShop: shops && chosenLegs === legs.length ? r2(cost / shops) : 0, inHouseShops, vendorShops, needsApproval, reasons };
}

/** Planning assumptions used when the real trip dates are not known yet (from the earlier recce planner). */
export const PLANNING = { avgSpeedKmph: 40, minutesPerShop: 45, workingHoursPerDay: 9 } as const;

/**
 * Field days a team needs for an area: driving time (round trip) plus the time at the shops, divided by a working day.
 * Returns wall-clock trip start / end strings that `tripSpan` turns into meals and nights (3 meals a day, one night less than days).
 */
/**
 * The Recce engine's field plan: working window, minutes per shop, drive time and (if asked) an overnight stay decide the days.
 * Same result shape as `estimateTrip`, plus the shops per day. The trip runs from workStart on day 1 to workEnd on the last day.
 */
export function estimateFieldTrip(shops: number, oneWayKm: number, routeKm: number | undefined, startDay: string, rates: Parameters<typeof fieldDays>[2], opts: { stay?: boolean } = {}) {
  const f = fieldDays(shops, oneWayKm, rates, opts);
  const km = routeKm && routeKm > 0 ? routeKm : 2 * Math.max(0, oneWayKm);
  const end = new Date(Date.parse(`${startDay}T00:00:00Z`) + (f.days - 1) * 86_400_000).toISOString().slice(0, 10);
  return { days: f.days, hours: r2(f.days * ((Number(rates.workEnd.slice(0, 2)) * 60 + Number(rates.workEnd.slice(3)) - Number(rates.workStart.slice(0, 2)) * 60 - Number(rates.workStart.slice(3))) / 60)), routeKm: r2(km), tripStart: `${startDay}T${rates.workStart}`, tripEnd: `${end}T${rates.workEnd}`, plan: f };
}

export function estimateTrip(shops: number, distanceKm: number, routeKm?: number, startDay = '2000-01-03') {
  const km = routeKm && routeKm > 0 ? routeKm : 2 * Math.max(0, distanceKm);
  const hours = km / PLANNING.avgSpeedKmph + (Math.max(1, shops) * PLANNING.minutesPerShop) / 60;
  const days = Math.min(25, Math.max(1, Math.ceil(hours / PLANNING.workingHoursPerDay)));
  const end = new Date(Date.parse(`${startDay}T00:00:00Z`) + (days - 1) * 86_400_000).toISOString().slice(0, 10);
  return { days, hours: r2(hours), routeKm: r2(km), tripStart: `${startDay}T08:00`, tripEnd: `${end}T20:00` };
}
