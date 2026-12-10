import { buildItinerary, roadKm, type LatLng } from './allocation.geo';
import { googleMapsAddressUrl, googleMapsUrl, roadTripResult, type TripOptions } from './allocation.maps';

export interface RouteSite extends LatLng {
  _id: unknown;
  siteCode: string;
  shopName?: string | undefined;
  dealerName?: string | undefined;
  district?: string | undefined;
  location?: string | undefined;
  address1?: string | undefined;
  address2?: string | undefined;
  address3?: string | undefined;
  pincode?: string | undefined;
}

export interface RouteDay {
  day: number;
  km: number;
  minutes: number | null;
  source: 'ROAD' | 'ESTIMATE';
  /** Which service measured the road distance, and the travel mode it used (null for an estimate). */
  provider: 'GOOGLE' | 'OSRM' | null;
  mode: string | null;
  path: [number, number][];
  /** Google Maps route through the shop positions. */
  googleUrl: string;
  /** The same stops typed in as written addresses, the way a person would enter them in Google Maps. */
  googleAddressUrl: string;
  /** legKm / legMinutes = the road leg arriving at this stop from the previous one (from the road service). */
  stops: { id: unknown; name: string; district: string | null; area: string | null; lat: number; lng: number; legKm: number; legMinutes: number | null }[];
  /** The leg from the last stop to the end point. */
  returnLeg: { km: number; minutes: number } | null;
}

const nameOf = (s: RouteSite) => s.shopName || s.dealerName || s.siteCode;
/** Shop name and written address, as typed into Google Maps. */
export const addressOf = (s: RouteSite) => [s.shopName || s.dealerName, s.address1, s.address2, s.address3 ?? s.location, s.district, s.pincode].map((x) => (x ?? '').trim()).filter(Boolean).join(', ');

/**
 * The written address alone (no shop name), as Google Maps would take it for a stop. Empty when the shop has no street or
 * area text, because a bare district would drop the stop at the district centre. A pincode must be there too, so Google
 * does not guess a same-named street in another town.
 */
export const placeAddress = (s: Pick<RouteSite, 'address1' | 'address2' | 'address3' | 'location' | 'district' | 'pincode'>) => {
  const street = [s.address1, s.address2, s.address3 ?? s.location].map((x) => (x ?? '').trim()).filter(Boolean);
  // The pincode is often only inside the address text itself.
  const pin = (s.pincode ?? '').trim() || /\b\d{6}\b/.exec(street.join(' '))?.[0] || '';
  if (!street.length || !/^\d{6}$/.test(pin)) return '';
  const text = street.join(', ');
  return [text, (s.district ?? '').trim(), text.includes(pin) ? '' : pin].filter(Boolean).join(', ');
};

/**
 * Cuts the shops into days of `shopsPerDay` and plans each day as a round trip from the start point: the visiting order and
 * the distance come from real roads (like a Google Maps multi-stop route), or a straight-line estimate when the road service
 * is not reachable. Shared by the Movement screen and the per-area route in the cost plan.
 */
export async function planRoute(origin: LatLng, sites: RouteSite[], shopsPerDay: number, opts: TripOptions = {}) {
  const grouped = buildItinerary(origin, sites, shopsPerDay);
  let road = 0;
  const issues = new Set<string>();
  const days: RouteDay[] = [];
  for (const g of grouped.days) {
    const stops = g.stops.map((x) => x.stop);
    const { trip, issue } = await roadTripResult([origin, ...stops], opts);
    if (issue) issues.add(issue);
    const ordered = trip ? trip.order.map((i) => stops[i]!) : stops;
    const end = opts.end ?? (opts.returnTrip === false ? ordered[ordered.length - 1]! : origin);
    const legs = [origin, ...ordered, end];
    // No road answer: a straight-line figure, labelled ESTIMATE (never passed off as a road distance).
    const km = trip ? trip.km : Math.round(legs.slice(1).reduce((a, p, i) => a + roadKm(legs[i]!, p), 0) * 10) / 10;
    if (trip) road++;
    days.push({
      day: g.day,
      km,
      minutes: trip?.minutes ?? null,
      source: trip ? 'ROAD' : 'ESTIMATE',
      provider: trip?.source ?? null,
      mode: trip?.mode ?? null,
      path: trip?.path ?? legs.map((p) => [p.lat, p.lng] as [number, number]),
      googleUrl: googleMapsUrl(origin, ordered, end),
      googleAddressUrl: googleMapsAddressUrl(origin, ordered.map((o) => ({ address: addressOf(o), at: o }))),
      stops: ordered.map((st, i) => ({ id: st._id, name: nameOf(st), district: st.district ?? null, area: st.location ?? null, lat: st.lat, lng: st.lng, legKm: trip?.legs[i]?.km ?? roadKm(i === 0 ? origin : ordered[i - 1]!, st), legMinutes: trip?.legs[i]?.minutes ?? null })),
      returnLeg: trip?.legs[ordered.length] ? { ...trip.legs[ordered.length]! } : null,
    });
  }
  const totalKm = Math.round(days.reduce((a, d) => a + d.km, 0) * 10) / 10;
  const roadDistance = days.length > 0 && road === days.length;
  const warning = roadDistance ? null : `Road distance could not be found${issues.size ? ` (${[...issues].join('; ')})` : ''}. The km shown is a straight-line ESTIMATE, not a road distance.`;
  return { days, totalKm, roadDistance, warning };
}
