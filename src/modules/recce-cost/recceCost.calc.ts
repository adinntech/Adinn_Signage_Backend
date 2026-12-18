/** Pure recce-cost calculations. The server is the only source of truth; the web screen shows these values. */

export const DEFAULT_RATES = {
  kmRate: 3,
  breakfast: { from: '07:00', to: '10:00', amount: 100 },
  lunch: { from: '14:00', to: '16:00', amount: 100 },
  dinner: { from: '20:00', to: '22:00', amount: 100 },
  dailyFoodMax: 300,
  mealMinOverlapMinutes: 60,
  stayDistanceKm: 200,
  stayDurationHours: 6,
  stayPerNight: 800,
  stayMaxAmount: 4000,
  stayOrigin: 'OFFICE' as const,
  /** How the distance and travel-time limits combine. The default is the behaviour claims always had. */
  stayRule: 'DISTANCE_OR_DURATION' as 'DISTANCE_OR_DURATION' | 'DISTANCE_AND_DURATION' | 'DISTANCE_ONLY' | 'DURATION_ONLY',
  receiptRequiredAbove: 100,
  adminApprovalAbove: 5000,
  maxTripKm: 1000,
  /** Bike is allowed up to this distance (see bikeKmBasis); beyond it the claim is flagged and Bus / Train is expected. */
  bikeMaxKm: 150,
  bikeKmBasis: 'ONE_WAY' as 'ONE_WAY' | 'DAY_TOTAL',
  /** One-way basis: the bike limit is judged on the Nth nearest shop of a route (1 = the nearest shop, 2 = the second nearest, up to 5). */
  bikeCheckShops: 1,
  /** MEAL_WINDOWS = meals counted from the time windows (the behaviour claims always had). DAILY_FLAT = one fixed amount for every recce day. */
  foodMode: 'MEAL_WINDOWS' as 'MEAL_WINDOWS' | 'DAILY_FLAT',
  foodFlatPerDay: 300,
  /** The recce day: the team works between these two times (India time). */
  workStart: '06:00',
  workEnd: '18:00',
  /** Least time one shop takes (measuring, photos, dealer talk, moving between nearby shops). */
  minutesPerShop: 90,
  /** Average road speed used to turn km into travel time. */
  avgSpeedKmph: 40,
  /** By bus: "Local travel in the shop city" (auto / bike taxi / city bus) per field day, and "Bus stand ↔ office travel" once per trip. Approximate. */
  localBusPerDay: 250,
  busHomeLocalPerTrip: 150,
  /** By bus: "Public transport charges" per km of the route, charged instead of the own-vehicle km rate. */
  busLocalPerKm: 1,
  /**
   * Bus day trip from the start point (leave early, come back late the same day, no stay). The shops are still done inside the
   * work window above; only the journey may start earlier and end later. Never used for a bike trip.
   */
  travelStart: '05:00',
  travelEnd: '22:00',
  /** Longest day on duty (leaving to returning) a bus day trip may take; beyond it the trip becomes an overnight stay. */
  maxDutyHours: 16,
  /** The cash advance (suspense) given to an in-house person is the plan's travel cost plus this %, so a dearer bus fare never leaves them short. The bill settles it later. */
  suspenseBufferPercent: 7,
  /** Areas on the same road are done in ONE run (base, area, area, base) when that costs less than separate trips; a run may last at most this many field days. */
  maxTripDays: 2,
  /**
   * An area whose shops are this close (km, one way, from the start point) is a LOCAL area: the team goes home every night, so a many-shop area
   * is done over several days WITHOUT a stay. Stay is for areas too far to go home from (or a person switches it on by hand).
   */
  localReturnKm: 50,
};
export type Rates = typeof DEFAULT_RATES;

/** Admin policy that is configured with the rates but is not used by the existing claim calculation yet. */
export const TRANSPORT_MODES = ['OWN_VEHICLE', 'BUS', 'TRAIN', 'AUTO', 'CAB', 'RAPIDO', 'METRO', 'BIKE', 'OTHER'] as const;
export const LOCAL_ALLOWANCE_UNITS = ['PER_DAY', 'PER_TRIP', 'PER_PERSON'] as const;
export const DEFAULT_POLICY = {
  longDistanceWarnKm: 500,
  transportModes: [...TRANSPORT_MODES] as string[],
  localAllowance: { amount: 0, unit: 'PER_DAY' as (typeof LOCAL_ALLOWANCE_UNITS)[number] },
  stayManualOverride: { allowed: true, reasonRequired: true },
  /** Travel modes that always need a bill, whatever the amount (empty = only the amount rule applies). */
  receiptRequiredModes: [] as string[],
  additional: { tollAllowed: true, parkingAllowed: true, otherAllowed: true, exceptionReasonRequired: true },
};
export type RatePolicy = typeof DEFAULT_POLICY;

/**
 * How many field days an area needs. The working window (workStart to workEnd) holds shops of `minutesPerShop` each.
 * - Same day return: the window must also hold the drive there and back, so it fits only a few shops.
 * - With a stay: the first day loses the drive out, the last day loses the drive back, the days between are full.
 * `stay: true` forces an overnight trip even when one day would do. Returns the shops per day so the plan can be explained.
 * `bus: true` (a bus trip, never a bike) also allows a DAY TRIP that leaves at `travelStart` and is back by `travelEnd` (at most
 * `maxDutyHours` on duty): the shops are still done inside the work window, only the journey may start earlier and end later.
 * A far area that fits such a day is a one-day trip with no night; otherwise it is the overnight trip below. A rate set without
 * the travel fields (older callers) behaves exactly as before.
 */
export type FieldRates = Pick<Rates, 'workStart' | 'workEnd' | 'minutesPerShop' | 'avgSpeedKmph'> & Partial<Pick<Rates, 'travelStart' | 'travelEnd' | 'maxDutyHours' | 'localReturnKm'>>;
export function fieldDays(shops: number, oneWayKm: number, rates: FieldRates, opts: { stay?: boolean; bus?: boolean } = {}) {
  const toMinutes = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
  const window = Math.max(60, toMinutes(rates.workEnd) - toMinutes(rates.workStart));
  const per = Math.max(15, rates.minutesPerShop);
  const drive = Math.round((Math.max(0, oneWayKm) / Math.max(5, rates.avgSpeedKmph)) * 60);
  const fit = (minutes: number) => Math.max(0, Math.floor(minutes / per));
  const total = Math.max(1, Math.floor(shops));
  const shopsPerFullDay = fit(window);
  const normalCapacity = fit(window - 2 * drive);
  // A bus day trip: leave at travelStart, reach the area (never before the work window opens), finish the shops by the work
  // window's end and still be back by travelEnd, all within maxDutyHours.
  let dayTripCapacity = 0;
  if (opts.bus && rates.travelStart && rates.travelEnd) {
    const leave = toMinutes(rates.travelStart);
    const duty = Math.min(toMinutes(rates.travelEnd) - leave, Math.round((rates.maxDutyHours ?? 24) * 60));
    const arrive = Math.max(leave + drive, toMinutes(rates.workStart));
    const lastShopEnds = Math.min(toMinutes(rates.workEnd), leave + duty - drive);
    if (duty > 0) dayTripCapacity = fit(lastShopEnds - arrive);
  }
  const sameDayCapacity = Math.max(normalCapacity, dayTripCapacity);
  const common = { shopsPerFullDay, driveMinutesOneWay: drive, sameDayCapacity };
  if (!opts.stay && normalCapacity >= total) return { days: 1, nights: 0, stay: false, perDay: [total], dayTrip: false, homeEveryDay: false, startTime: rates.workStart, endTime: rates.workEnd, ...common };
  if (!opts.stay && dayTripCapacity >= total) return { days: 1, nights: 0, stay: false, perDay: [total], dayTrip: true, homeEveryDay: false, startTime: rates.travelStart!, endTime: rates.travelEnd!, ...common };
  // A LOCAL area (shops within localReturnKm of the start point): more shops than one day holds are done over several days, the team
  // going home every night. No night is spent away, so no stay. A person can still force a stay (opts.stay).
  const homeKm = rates.localReturnKm ?? 0;
  if (!opts.stay && homeKm > 0 && oneWayKm > 0 && oneWayKm <= homeKm && normalCapacity >= 1) {
    const perDay: number[] = [];
    for (let left = total; left > 0 && perDay.length < 60; left -= normalCapacity) perDay.push(Math.min(left, normalCapacity));
    return { days: perDay.length, nights: 0, stay: false, perDay, dayTrip: false, homeEveryDay: true, startTime: rates.workStart, endTime: rates.workEnd, ...common };
  }
  const perDay: number[] = [];
  let left = total;
  for (let d = 1; left > 0 && d <= 25; d++) {
    // Every overnight trip loses the drive out on day 1; the drive back is taken from the last day, so it is settled after the loop.
    const cap = fit(window - (d === 1 ? drive : 0));
    const take = Math.min(left, Math.max(0, cap));
    perDay.push(take);
    left -= take;
  }
  // The last day also has to hold the drive back: move shops forward one day when it does not fit.
  const lastCap = fit(window - drive);
  // A drive back longer than a whole working window (far shops) leaves no room for shops on the last day: it gets a day of its own.
  if (lastCap <= 0) { if (perDay[perDay.length - 1]! > 0) perDay.push(0); }
  else while (perDay.length > 1 && perDay[perDay.length - 1]! > lastCap) { const over = perDay[perDay.length - 1]! - lastCap; perDay[perDay.length - 1] = lastCap; perDay.push(over); }
  if (perDay.length < 2) perDay.push(0); // a forced stay still spends the night away and comes back the next day
  return { days: perDay.length, nights: perDay.length - 1, stay: true, perDay, dayTrip: false, homeEveryDay: false, startTime: rates.workStart, endTime: rates.workEnd, ...common };
}

const IST_MIN = 330;
const DAY = 24 * 60;
const r2 = (n: number) => Math.round(n * 100) / 100;
const toMin = (hhmm: string) => {
  const [h = 0, m = 0] = hhmm.split(':').map(Number);
  return h * 60 + m;
};
/** Minutes since epoch in IST, so "calendar day" and meal windows follow Indian local time. */
const istMinutes = (d: Date) => Math.floor(d.getTime() / 60000) + IST_MIN;

export interface MealDay {
  date: string;
  meals: { meal: 'breakfast' | 'lunch' | 'dinner'; amount: number }[];
  suggested: number;
}

/** Meals per calendar day: a meal counts when the trip overlaps its window by at least mealMinOverlapMinutes. */
export function foodSuggestion(start: Date, end: Date | undefined, rates: Rates): { days: MealDay[]; suggested: number; durationHours: number } {
  if (!end || end <= start) return { days: [], suggested: 0, durationHours: 0 };
  const s = istMinutes(start);
  const e = istMinutes(end);
  const days: MealDay[] = [];
  for (let dayStart = Math.floor(s / DAY) * DAY; dayStart < e; dayStart += DAY) {
    if (rates.foodMode === 'DAILY_FLAT') {
      // One fixed amount for every calendar day the trip touches.
      days.push({ date: new Date(dayStart * 60000).toISOString().slice(0, 10), meals: [], suggested: Math.min(rates.dailyFoodMax, rates.foodFlatPerDay) });
      continue;
    }
    const meals: MealDay['meals'] = [];
    for (const meal of ['breakfast', 'lunch', 'dinner'] as const) {
      const w = rates[meal];
      const overlap = Math.min(e, dayStart + toMin(w.to)) - Math.max(s, dayStart + toMin(w.from));
      if (overlap >= rates.mealMinOverlapMinutes && overlap > 0) meals.push({ meal, amount: w.amount });
    }
    const suggested = Math.min(rates.dailyFoodMax, meals.reduce((a, m) => a + m.amount, 0));
    days.push({ date: new Date((dayStart - IST_MIN) * 60000 + IST_MIN * 60000).toISOString().slice(0, 10), meals, suggested });
  }
  return { days, suggested: r2(days.reduce((a, d) => a + d.suggested, 0)), durationHours: r2((e - s) / 60) };
}

const inrText = (n: number) => `₹${r2(n).toLocaleString('en-IN')}`;
/**
 * The food of a trip in one short line. Days that cost the same are counted together ("5 full days × ₹300 = ₹1,500") and only the
 * days that differ are named ("Day 6: breakfast + lunch = ₹200"). The amounts after "=" add up to the food amount.
 */
export function foodNoteOf(days: MealDay[]): string {
  const groups: { from: number; n: number; day: MealDay }[] = [];
  const same = (a: MealDay, b: MealDay) => a.suggested === b.suggested && a.meals.map((m) => m.meal).join('+') === b.meals.map((m) => m.meal).join('+');
  days.forEach((day, i) => {
    const last = groups[groups.length - 1];
    if (last && same(last.day, day)) last.n += 1;
    else groups.push({ from: i + 1, n: 1, day });
  });
  return groups
    .map(({ from, n, day }) => {
      const a = inrText(day.suggested);
      const total = inrText(day.suggested * n);
      const names = day.meals.map((m) => m.meal).join(' + ');
      const limit = day.meals.reduce((s, m) => s + m.amount, 0) > day.suggested + 0.005 ? ' (daily limit)' : '';
      if (!day.meals.length) return day.suggested > 0 ? (n === 1 ? `Day ${from}: ${a} flat` : `${n} days × ${a} flat = ${total}`) : n === 1 ? `Day ${from}: no meal` : `${n} days: no meal`;
      if (day.meals.length === 3) return n === 1 ? `Day ${from}: full day = ${a}${limit}` : `${n} full days × ${a}${limit} = ${total}`;
      return n === 1 ? `Day ${from}: ${names} = ${a}${limit}` : `${n} days (${names}) × ${a}${limit} = ${total}`;
    })
    .join(' · ');
}

/** Calendar nights spent away (start date to end date in IST). */
export function nightsBetween(start: Date, end: Date | undefined): number {
  if (!end || end <= start) return 0;
  return Math.max(0, Math.floor(istMinutes(end) / DAY) - Math.floor(istMinutes(start) / DAY));
}

export function stayEligibility(input: { distanceKm?: number; hours?: number }, rates: Rates) {
  const byDistance = (input.distanceKm ?? 0) >= rates.stayDistanceKm && rates.stayDistanceKm > 0;
  const byDuration = (input.hours ?? 0) >= rates.stayDurationHours && rates.stayDurationHours > 0;
  const rule = rates.stayRule ?? 'DISTANCE_OR_DURATION';
  const eligible = rule === 'DISTANCE_ONLY' ? byDistance : rule === 'DURATION_ONLY' ? byDuration : rule === 'DISTANCE_AND_DURATION' ? byDistance && byDuration : byDistance || byDuration;
  const reason = eligible
    ? [byDistance && `Distance ${input.distanceKm} km ≥ ${rates.stayDistanceKm} km`, byDuration && `Travel time ${input.hours} h ≥ ${rates.stayDurationHours} h`].filter(Boolean).join(' and ')
    : rule === 'DISTANCE_ONLY' ? `Below the limit (${rates.stayDistanceKm} km)`
      : rule === 'DURATION_ONLY' ? `Below the limit (${rates.stayDurationHours} h)`
        : `Below the limits (${rates.stayDistanceKm} km ${rule === 'DISTANCE_AND_DURATION' ? 'and' : 'or'} ${rates.stayDurationHours} h)`;
  return { eligible, reason };
}

/** The longest bike trip allowed, in the unit of the odometer distance of one claim (a round trip when the limit is counted one-way). */
export const bikeLimitKm = (rates: Rates) => (rates.bikeKmBasis === 'DAY_TOTAL' ? rates.bikeMaxKm : rates.bikeMaxKm * 2);
export const bikeAllowed = (distanceKm: number, rates: Rates) => distanceKm <= bikeLimitKm(rates);
/** A bill is mandatory when the amount is above the limit, or the travel mode is one the Admin always wants a bill for. */
export const receiptNeeded = (mode: string | undefined, amount: number, rates: Rates, policy: RatePolicy) =>
  amount > rates.receiptRequiredAbove || (!!mode && policy.receiptRequiredModes.includes(mode) && amount > 0);

export const suggestedStay = (nights: number, rates: Rates) => r2(Math.min(nights * rates.stayPerNight, rates.stayMaxAmount));

/** Haversine distance in km. */
export function haversineKm(a: { lat?: number; lng?: number }, b: { lat?: number; lng?: number }) {
  if ([a.lat, a.lng, b.lat, b.lng].some((v) => typeof v !== 'number')) return undefined;
  const R = 6371;
  const rad = (x: number) => (x * Math.PI) / 180;
  const dLat = rad(b.lat! - a.lat!);
  const dLng = rad(b.lng! - a.lng!);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat!)) * Math.cos(rad(b.lat!)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

export interface TripCalcInput {
  transportType: 'PUBLIC' | 'PRIVATE';
  startAt: Date;
  endAt?: Date;
  legs: { amount: number }[];
  odoStart?: { reading?: number; gps?: { lat?: number; lng?: number; accuracy?: number }; capturedAt?: Date };
  odoEnd?: { reading?: number; gps?: { lat?: number; lng?: number; accuracy?: number }; capturedAt?: Date };
  misc: { amount: number }[];
  manualDistanceKm?: number;
  estimatedTravelHours?: number;
  stayNights?: number;
  stayClaimed?: number;
  stayException?: boolean;
  foodClaimed?: number;
  vehicleType?: string;
}

export function calcTrip(t: TripCalcInput, rates: Rates) {
  const flags: string[] = [];
  let distanceKm: number | undefined;
  if (t.transportType === 'PRIVATE') {
    const a = t.odoStart?.reading;
    const b = t.odoEnd?.reading;
    if (a !== undefined && b !== undefined) {
      if (b < a) flags.push('END_BELOW_START');
      else distanceKm = r2(b - a);
    }
    if (distanceKm !== undefined && distanceKm > rates.maxTripKm) flags.push('DISTANCE_ABOVE_LIMIT');
    if (distanceKm !== undefined && t.vehicleType === 'BIKE' && !bikeAllowed(distanceKm, rates)) flags.push('BIKE_ABOVE_LIMIT');
    if (t.odoStart && !t.odoStart.gps?.lat) flags.push('START_GPS_MISSING');
    if (t.odoEnd && !t.odoEnd.gps?.lat) flags.push('END_GPS_MISSING');
    for (const g of [t.odoStart?.gps, t.odoEnd?.gps]) if (g?.accuracy && g.accuracy > 100) { flags.push('GPS_LOW_ACCURACY'); break; }
    const straight = haversineKm(t.odoStart?.gps ?? {}, t.odoEnd?.gps ?? {});
    // The road distance can never be shorter than the straight line between the two GPS points.
    if (straight !== undefined && distanceKm !== undefined && distanceKm < straight * 0.9 - 1) flags.push('ODOMETER_SHORTER_THAN_GPS');
    if (t.odoStart?.capturedAt && t.odoEnd?.capturedAt && t.odoEnd.capturedAt < t.odoStart.capturedAt) flags.push('END_BEFORE_START_TIME');
  }
  const tripKm = t.transportType === 'PRIVATE' ? distanceKm : t.manualDistanceKm;
  const transportAmount = t.transportType === 'PRIVATE' ? r2((distanceKm ?? 0) * rates.kmRate) : r2(t.legs.reduce((a, l) => a + l.amount, 0));
  const miscAmount = r2(t.misc.reduce((a, m) => a + m.amount, 0));

  const food = foodSuggestion(t.startAt, t.endAt, rates);
  const foodAmount = t.foodClaimed ?? food.suggested;

  const hours = t.estimatedTravelHours ?? (food.durationHours || undefined);
  const stay = stayEligibility({ distanceKm: tripKm, hours }, rates);
  const stayAmount = r2(t.stayClaimed ?? 0);

  if (food.suggested < foodAmount) flags.push('FOOD_ABOVE_SUGGESTED');
  if (stayAmount > 0 && !stay.eligible && !t.stayException) flags.push('STAY_NOT_ELIGIBLE');

  const total = r2(transportAmount + miscAmount + foodAmount + stayAmount);
  return {
    distanceKm: tripKm,
    kmRate: rates.kmRate,
    transport: transportAmount,
    misc: miscAmount,
    food: { suggested: food.suggested, claimed: r2(foodAmount), days: food.days, durationHours: food.durationHours },
    stay: { ...stay, nights: t.stayNights ?? nightsBetween(t.startAt, t.endAt), suggested: suggestedStay(t.stayNights ?? nightsBetween(t.startAt, t.endAt), rates), claimed: stayAmount },
    total,
    needsAdminApproval: total > rates.adminApprovalAbove,
    flags,
  };
}

export interface VendorRateInput {
  ratePerShop: number; ratePerDay: number; ratePerLocation: number; fixedProjectRate: number;
  travelCharges: number; stayCharges: number; otherCharges: number;
}
/** Vendor cost for one assignment. A fixed project rate replaces the per-unit rates. */
export function calcVendorCost(rate: VendorRateInput, q: { shops: number; days: number; locations: number; additional?: number }) {
  const base = rate.fixedProjectRate > 0 ? rate.fixedProjectRate : q.shops * rate.ratePerShop + q.days * rate.ratePerDay + q.locations * rate.ratePerLocation;
  const extras = rate.travelCharges + rate.stayCharges + rate.otherCharges + (q.additional ?? 0);
  return { base: r2(base), extras: r2(extras), total: r2(base + extras) };
}
