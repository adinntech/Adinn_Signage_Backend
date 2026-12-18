// Pure cost rules for "vendor vs in-house", worked out per area (district) of a project. The only place these formulas
// live; the web shows exactly what this returns.
import { fieldDays, type FieldRates } from '../recce-cost/recceCost.calc';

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
  /** By bus: "Local travel in the shop city" per field day (auto / Rapido / bike taxi / city bus), and "Bus stand ↔ office travel" once per trip (bike parking, local bus or auto, going and returning). */
  localBusPerDay: number;
  busHomeLocalPerTrip: number;
  /** By bus: "Public transport charges" for every km of the route (the fuel rate per km is NOT used on a bus trip). */
  busLocalPerKm: number;
  /** Suspense (cash advance) = the plan's travel cost + this %. The plan cost itself (compared with a vendor) stays without it. */
  suspenseBufferPercent: number;
  /** A LOCAL area (shops within this many km, one way, of the start point; not part of a long shared run): the team goes home every night, so no night is paid as stay. 0 = no local rule. */
  localReturnKm: number;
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
  suspenseBufferPercent: 7,
  localReturnKm: 50,
  // Sample fares: Admin edits them in Cost rates.
  busTier1Km: 200, busTier1Normal: 150, busTier1Deluxe: 160, busTier1Super: 180,
  busTier2Km: 300, busTier2Normal: 220, busTier2Deluxe: 240, busTier2Super: 270,
  busTier3Km: 400, busTier3Normal: 300, busTier3Deluxe: 330, busTier3Super: 370,
  busTier4Normal: 400, busTier4Deluxe: 440, busTier4Super: 500,
};

export type Transport = 'BIKE' | 'BUS';
export type BusClass = 'NORMAL' | 'DELUXE' | 'SUPERFAST';
export const BUS_CLASSES: readonly BusClass[] = ['NORMAL', 'DELUXE', 'SUPERFAST'];

/** One-way bus fare per seat for the distance and class, from the tier table. Not used to price a trip since 2026-12-16: a bus trip is charged "Public transport charges" (busLocalPerKm) only, no ticket fare. Kept with the stored tier rates. */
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
  transportReason?: string | null | undefined;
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
  /**
   * This area is one stop of a TRIP that covers several areas in one run (one person, base to area to area to base). `shops`, `routeKm` and the
   * per-area figures stay this area's own; these three describe the whole trip: `tripShops` = its shops (the stay rule counts them), `tripKm` =
   * its km (the bike limit counts them), `tripShare` = this area's part (0 to 1, its shops / tripShops) of what is charged per trip, not per km:
   * food, stay, local travel per day and the bus stand trip. The areas of one trip add up to the cost of the one run.
   */
  tripShare?: number | undefined;
  tripShops?: number | undefined;
  tripKm?: number | undefined;
}

/** One row of the in-house cost: what it is, how the amount was worked out, and the amount. Built once here so every screen shows the same figures. */
export interface BreakdownLine { key: string; label: string; how: string; amount: number; /** Set when a person changed the figure. */ edited?: string }

export interface LegResult {
  vendor: { perShopRate: number; /** The per-shop price without and with the travelling (far) cost, so a screen can show both. */ normalRate: number; farRate: number; far: boolean; farAvailable: boolean; negotiated: boolean; shopCost: number; other: number; total: number; perShop: number };
  inHouse: {
    meals: number; days: number; nights: number; datesAssumed: boolean; routeKm: number; food: number; stay: number; stayAuto: number; fuel: number; local: number; other: number; subtotal: number; total: number; perShop: number;
    /** The margin added on the travel cost when the cash advance (suspense) is worked out; NOT part of `total`. */
    suspenseBuffer: number;
    transport: Transport; suggestedTransport: Transport;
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

/**
 * How the team is suggested to travel: bike up to the bike limit, bus beyond it. Admin "Counted as": one way = the Nth nearest
 * shop's distance from the start; whole claim distance = the km of the whole route. One place, used by the leg calculation and by
 * the planner (which has to know bus or bike before it can work out whether the trip is a day trip).
 */
export function suggestTransport(input: Pick<LegInput, 'firstShopKm' | 'distanceKm' | 'routeKm' | 'tripKm'>, rates: Pick<CostRates, 'bikeLimitWholeTrip' | 'bikeCheckShops' | 'bikeMaxKm'>) {
  // The bike limit is judged on the whole trip when the area is one stop of a shared trip (its own routeKm is only its share).
  const routeKm = nn(input.tripKm) || nn(input.routeKm) || 2 * nn(input.distanceKm);
  const wholeTrip = nn(rates.bikeLimitWholeTrip) > 0;
  const nth = Math.max(1, Math.min(5, Math.round(nn(rates.bikeCheckShops) || 1)));
  const bikeKm = wholeTrip ? routeKm : nn(input.firstShopKm) || nn(input.distanceKm);
  const transport: Transport = bikeKm > rates.bikeMaxKm ? 'BUS' : 'BIKE';
  return { transport, bikeKm, wholeTrip, nth, routeKm };
}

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
  const missing: string[] = [];
  const reasons: string[] = [];

  // Transport: judged on the ONE-WAY distance. Suggested by the bike limit; a person may choose the other, with a reason.
  const { transport: suggestedTransport, bikeKm, wholeTrip, nth } = suggestTransport(input, rates);
  // What is charged per km is this area's own km (its share of a shared trip's route).
  const routeKm = nn(input.routeKm) || 2 * nn(input.distanceKm);
  // A shared trip's per-trip costs (food, stay, local per day, bus stand) are split between its areas by their shops.
  const part = nn(input.tripShare) > 0 && nn(input.tripShare) < 1 ? nn(input.tripShare) : 1;
  const tripShops = Math.max(shops, Math.floor(nn(input.tripShops)));
  const shareNote = part < 1 ? `, this area's ${Math.round(part * 1000) / 10}% share of the shared trip (${tripShops} shops)` : '';
  if (suggestedTransport === 'BUS') reasons.push(wholeTrip
    ? `In-house: bike is not allowed because the whole route is ${r2(bikeKm)} km (limit ${rates.bikeMaxKm} km for the whole trip). Bus is suggested; choose bike only with a reason.`
    : `In-house: bike is not allowed because ${nth > 1 ? `the ${nth === 2 ? '2nd' : nth === 3 ? '3rd' : `${nth}th`} nearest shop` : 'the first shop'} is ${r2(bikeKm)} km from the start (limit ${rates.bikeMaxKm} km one way). Bus is suggested; choose bike only with a reason.`);
  const transport: Transport = input.transport ?? suggestedTransport;
  if (transport !== suggestedTransport && !input.transportReason?.trim()) missing.push(`Give the reason for going by ${transport === 'BUS' ? 'bus' : 'bike'} (the suggestion is ${suggestedTransport === 'BUS' ? 'bus' : 'bike'})`);

  // Stay: only for an area with enough shops. Below that the nights are not paid (compare with a vendor) unless overridden.
  // The stay rule counts the shops of the whole trip (one area of a shared trip may have a single shop).
  const stayAllowed = tripShops >= rates.stayMinShops;
  // A local area (close to the start point, not one stop of a long shared run): every night is spent at home, so there is nothing to pay as stay
  // however many shops or days it has. A person can still switch stay on by hand (override true).
  const localKm = nn(input.firstShopKm) || nn(input.distanceKm);
  const homeEveryDay = nn(rates.localReturnKm) > 0 && localKm > 0 && localKm <= nn(rates.localReturnKm) && nn(input.tripKm) === 0;
  const nights = homeEveryDay && input.stayOverride !== true ? 0 : trip.nights;
  const stayOn = input.stayOverride === true || (input.stayOverride !== false && stayAllowed);
  if (input.stayOverride === true && !stayAllowed && !input.stayReason?.trim()) missing.push(`Give the reason for allowing stay with only ${tripShops} shop(s) (rule: ${rates.stayMinShops}+ shops)`);
  if (input.stayOverride === false && stayAllowed && nights > 0 && !input.stayReason?.trim()) missing.push('Give the reason for not allowing stay');
  if (input.stayOverride === true && trip.valid && trip.nights === 0) missing.push('Stay needs at least one night: end the trip on a later date');
  const stayBlockedNights = !stayOn ? nights : 0;
  if (homeEveryDay && trip.nights > 0 && input.stayOverride !== true) reasons.push(`Local area: the shops are about ${r2(localKm)} km from the start point (local limit ${rates.localReturnKm} km), so the team goes home every night. No stay.`);
  if (stayBlockedNights > 0) reasons.push(`In-house: stay is not allowed for ${tripShops} shop(s) (needs ${rates.stayMinShops}+). Compare with a vendor, or allow stay with a reason.`);

  if (input.stayAmountOverride != null && stayOn && !input.stayReason?.trim()) missing.push('Give the reason for changing the stay amount');
  const meals = input.foodMeals ?? trip.meals;
  const food = r2(part * (input.foodAmount != null ? input.foodAmount : trip.meals * (rates.foodPerDay / 3)));
  const byNights = (stayOn ? nights : 0) * (input.stayRate ?? rates.stayPerNight);
  const stayAuto = r2(part * (!stayOn ? 0 : input.stayCap != null ? Math.min(byNights, input.stayCap) : byNights));
  const stay = r2(part * (!stayOn ? 0 : input.stayAmountOverride != null ? nn(input.stayAmountOverride) : input.stayCap != null ? Math.min(byNights, input.stayCap) : byNights));
  const fuel = transport === 'BIKE' ? r2(routeKm * rates.fuelRatePerKm) : 0;
  // By bus there is no ticket fare: the route km are charged as "Public transport charges" (not the fuel rate), and the per-day and per-trip local amounts are added.
  const busLocalKm = transport === 'BUS' ? r2(routeKm * nn(rates.busLocalPerKm)) : 0;
  // "Local travel in the shop city" (per day) and "Bus stand ↔ office travel" (per trip) are for a trip that spends a night away. A bus
  // day trip (back home the same day) pays only the public transport charges: the real claims show no such flat amounts on a day trip.
  const awayTrip = nights > 0;
  const localDays = transport === 'BUS' && awayTrip ? r2(part * trip.days * nn(rates.localBusPerDay)) : 0;
  const busStand = transport === 'BUS' && awayTrip ? r2(part * nn(rates.busHomeLocalPerTrip)) : 0;
  const local = r2(transport === 'BUS' ? busLocalKm + localDays + busStand : part * trip.days * nn(rates.localPerDay));
  const other = r2(nn(input.otherAmount));
  const subtotal = r2(food + stay + fuel + local + other);
  const hTotal = r2(subtotal / shared);
  // Suspense buffer: the advance covers the travel (bus / bike fuel / local) with a margin, because real fares come a little higher
  // than the estimate (a Rs 150 fare is really Rs 160). Food and stay are flat rates, so they get none. The plan's own total stays without it.
  const suspenseBuffer = r2(((fuel + local) * nn(rates.suspenseBufferPercent)) / 100 / shared);
  const inr0 = (n: number) => `₹${r2(n)}`;
  const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
  const nightRate = input.stayRate ?? rates.stayPerNight;
  const kmNote = nn(input.tripKm) > 0 && part < 1 ? ` (this area's share of the ${r2(nn(input.tripKm))} km shared trip)` : "";
  const stayEdited = stayOn && input.stayAmountOverride != null && Math.abs(stay - stayAuto) > 0.005;
  const lines: BreakdownLine[] = [
    ...(transport === "BUS"
      ? [
          ...(busLocalKm > 0 ? [{ key: "busLocalKm", label: "Public transport charges", how: `${r2(routeKm)} km × ${inr0(nn(rates.busLocalPerKm))} per km of the route${kmNote} (the ${inr0(rates.fuelRatePerKm)} fuel rate is for bikes only, not used by bus)`, amount: busLocalKm }] : []),
          ...(localDays > 0 ? [{ key: "local", label: "Local travel in the shop city", how: `${plural(trip.days, "day")} × ${inr0(nn(rates.localBusPerDay))} a day (auto / bike taxi / city bus), for a trip with a night away${shareNote}`, amount: localDays }] : []),
          ...(busStand > 0 ? [{ key: "busStand", label: "Bus stand ↔ office travel", how: `Once per trip, going and returning: ${inr0(nn(rates.busHomeLocalPerTrip))} (trip with a night away)${shareNote}`, amount: busStand }] : []),
        ]
      : local > 0 ? [{ key: "local", label: "Local travel in the shop city", how: `${plural(trip.days, "day")} × ${inr0(nn(rates.localPerDay))}${shareNote}`, amount: local }] : []),
    { key: "food", label: "Food", how: `${input.foodNote ?? `${plural(meals, "meal")} × ${inr0(rates.foodPerDay / 3)}`}${shareNote}`, amount: food },
    ...(stayOn && nights > 0 ? [{ key: "stay", label: "Stay", how: stayEdited ? `Rule: ${plural(nights, "night")} × ${inr0(nightRate)}${input.stayCap != null && byNights > input.stayCap ? ` (capped at ${inr0(input.stayCap)})` : ""} = ${inr0(stayAuto)}. Changed to ${inr0(stay)}${input.stayReason ? ` — ${input.stayReason}` : ""}` : `${plural(nights, "night")} × ${inr0(nightRate)}${input.stayCap != null && byNights > input.stayCap ? ` (capped at ${inr0(input.stayCap)})` : ""}${shareNote}`, amount: stay, ...(stayEdited ? { edited: "Stay amount changed by a person" } : {}) }] : []),
    ...(fuel > 0 ? [{ key: "fuel", label: "Bike fuel", how: `${r2(routeKm)} km × ${inr0(rates.fuelRatePerKm)} per km${kmNote}`, amount: fuel }] : []),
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
    inHouse: { meals, days: trip.days, nights, datesAssumed: !trip.valid, routeKm: r2(routeKm), food, stay, stayAuto, fuel, local, other, subtotal, total: hTotal, perShop: hPerShop, suspenseBuffer, transport, suggestedTransport, stayBlockedNights, lines, sharedBy: shared },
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
export function estimateFieldTrip(shops: number, oneWayKm: number, routeKm: number | undefined, startDay: string, rates: FieldRates, opts: { stay?: boolean; bus?: boolean } = {}) {
  const f = fieldDays(shops, oneWayKm, rates, opts);
  const km = routeKm && routeKm > 0 ? routeKm : 2 * Math.max(0, oneWayKm);
  const end = new Date(Date.parse(`${startDay}T00:00:00Z`) + (f.days - 1) * 86_400_000).toISOString().slice(0, 10);
  const minutes = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
  // A bus day trip runs from travelStart to travelEnd (see fieldDays); every other trip from workStart on day 1 to workEnd on the last day.
  const hours = f.dayTrip ? (minutes(f.endTime) - minutes(f.startTime)) / 60 : f.days * ((minutes(rates.workEnd) - minutes(rates.workStart)) / 60);
  return { days: f.days, hours: r2(hours), routeKm: r2(km), tripStart: `${startDay}T${f.startTime}`, tripEnd: `${end}T${f.endTime}`, plan: f };
}

export function estimateTrip(shops: number, distanceKm: number, routeKm?: number, startDay = '2000-01-03') {
  const km = routeKm && routeKm > 0 ? routeKm : 2 * Math.max(0, distanceKm);
  const hours = km / PLANNING.avgSpeedKmph + (Math.max(1, shops) * PLANNING.minutesPerShop) / 60;
  const days = Math.min(25, Math.max(1, Math.ceil(hours / PLANNING.workingHoursPerDay)));
  const end = new Date(Date.parse(`${startDay}T00:00:00Z`) + (days - 1) * 86_400_000).toISOString().slice(0, 10);
  return { days, hours: r2(hours), routeKm: r2(km), tripStart: `${startDay}T08:00`, tripEnd: `${end}T20:00` };
}
