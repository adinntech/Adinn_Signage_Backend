import { env } from '../../config/env';
import { hasCoords, haversineKm, type LatLng } from './allocation.geo';

// Map lookups for shop allocation. With GOOGLE_MAPS_API_KEY set, Google answers (addresses are found the way a person finds
// them in Google Maps, and routes are real two-wheeler routes). Without a key the open services (OpenStreetMap Nominatim for
// addresses, OSRM for routes) are used. When nothing answers, callers fall back to a straight-line estimate.

const osmHeaders = () => ({ 'User-Agent': env.MAPS_USER_AGENT, Accept: 'application/json', 'Accept-Language': 'en' });
const TIMEOUT_MS = 9000;
const googleOn = () => !!env.GOOGLE_MAPS_API_KEY;

export interface GeocodeHit extends LatLng { quality: 'ADDRESS' | 'AREA' | 'PINCODE' }
export interface GeocodeQuery { /** The shop's name. With it, Google Places is asked too (the way the Google Maps search box finds a shop by name). */ name?: string | undefined; address?: string | undefined; area?: string | undefined; district?: string | undefined; pincode?: string | undefined }

const key = (s?: string) => (s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
const clean = (s?: string) => (s ?? '').replace(/\s+/g, ' ').replace(/[,\s]+$/, '').trim();
// Tamil Nadu and the neighbouring states sit well inside this box; a hit outside India is a wrong match.
const inIndia = (p: LatLng) => p.lat >= 6 && p.lat <= 37.5 && p.lng >= 68 && p.lng <= 98;

async function osmSearch(q: string): Promise<LatLng | null> {
  const url = `${env.geocoderUrl}/search?format=jsonv2&limit=1&countrycodes=in&q=${encodeURIComponent(q)}`;
  const res = await fetch(url, { headers: osmHeaders(), signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`Address lookup answered ${res.status}`);
  const body = (await res.json()) as { lat?: string; lon?: string }[];
  const first = body[0];
  const p = first ? { lat: Number(first.lat), lng: Number(first.lon) } : null;
  return p && hasCoords(p) && inIndia(p) ? p : null;
}

async function googleSearch(q: string): Promise<(LatLng & { exact: boolean; postal: boolean }) | null> {
  const url = `https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(q)}&components=country:IN&region=in&key=${encodeURIComponent(env.GOOGLE_MAPS_API_KEY)}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`Address lookup answered ${res.status}`);
  const body = (await res.json()) as { status?: string; results?: { geometry?: { location?: { lat: number; lng: number }; location_type?: string }; types?: string[] }[] };
  if (body.status === 'ZERO_RESULTS') return null;
  if (body.status !== 'OK') throw new Error(`Address lookup answered ${body.status}`);
  const r = body.results?.[0];
  const loc = r?.geometry?.location;
  const p = loc ? { lat: loc.lat, lng: loc.lng } : null;
  if (!p || !hasCoords(p) || !inIndia(p)) return null;
  const type = r?.geometry?.location_type;
  return { ...p, exact: type === 'ROOFTOP' || type === 'RANGE_INTERPOLATED', postal: !!r?.types?.includes('postal_code') };
}

/**
 * The exact spot Google Maps puts its pin on for a written address (rooftop / street-number level when Google knows it).
 * `exact` is false when Google only matched a street or an area. Null when no Google key is set or nothing matches.
 */
export async function googlePin(address: string): Promise<{ lat: number; lng: number; exact: boolean } | null> {
  if (!googleOn() || !address.trim()) return null;
  const g = await googleSearch(address.trim());
  return g ? { lat: g.lat, lng: g.lng, exact: g.exact } : null;
}

/**
 * Looks a place up the way the Google Maps search box does (business and building names such as "Adinn Advertising Services
 * Limited, Factory"), which the address Geocoding API cannot do. Needs Places API (New) on the key. Null when there is no key,
 * no match, or Google refuses (the caller then falls back to address geocoding).
 */
export async function googlePlace(text: string, near?: { at: LatLng; radiusKm: number }): Promise<{ lat: number; lng: number; name: string; address: string; types: string[] } | null> {
  if (!googleOn() || !text.trim()) return null;
  try {
    const res = await fetch('https://places.googleapis.com/v1/places:searchText', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': env.GOOGLE_MAPS_API_KEY, 'X-Goog-FieldMask': 'places.displayName,places.formattedAddress,places.location,places.types' },
      body: JSON.stringify({ textQuery: text.trim(), regionCode: 'IN', languageCode: 'en', maxResultCount: 1, ...(near ? { locationBias: { circle: { center: { latitude: near.at.lat, longitude: near.at.lng }, radius: Math.min(50000, near.radiusKm * 1000) } } } : {}) }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { places?: { displayName?: { text?: string }; formattedAddress?: string; types?: string[]; location?: { latitude: number; longitude: number } }[] };
    const p = body.places?.[0];
    const at = p?.location ? { lat: p.location.latitude, lng: p.location.longitude } : null;
    return at && hasCoords(at) && inIndia(at) ? { ...at, name: p?.displayName?.text ?? '', address: p?.formattedAddress ?? '', types: p?.types ?? [] } : null;
  } catch {
    return null;
  }
}

/** The address Google Maps shows for a spot (used to tell the person what the start point pin is). Null when there is no key or no match. */
export async function googleAddressAt(p: LatLng): Promise<string | null> {
  if (!googleOn()) return null;
  const url = `https://maps.googleapis.com/maps/api/geocode/json?latlng=${p.lat},${p.lng}&region=in&language=en&key=${encodeURIComponent(env.GOOGLE_MAPS_API_KEY)}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) return null;
  const body = (await res.json()) as { status?: string; results?: { formatted_address?: string }[] };
  return body.status === 'OK' ? (body.results?.[0]?.formatted_address ?? null) : null;
}

/** A Places hit this far (km) from the address lookup is taken for a same-named business in another place and ignored. */
const PLACE_SAME_AREA_KM = 5;
/** Listings that are homes, not shops: a person's name typed as the shop name can match one ("Harish Home"), and it must not become the pin. */
const RESIDENTIAL = ['apartment_building', 'housing_complex', 'apartment_complex', 'lodging', 'residential', 'premise_home'];

/** Words that say nothing about which business a shop is. */
const GENERIC = new Set(['shop', 'store', 'stores', 'and', 'the', 'new', 'sri', 'shree', 'traders', 'trading', 'enterprises', 'private', 'limited', 'ltd', 'pvt']);
const tokens = (s: string) => (s.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []).filter((t) => !GENERIC.has(t));
/** True when the Google listing carries the shop's own name (a person's name typed as the shop name must not pull a random business). */
const sameBusiness = (shop: string, listing: string) => { const a = new Set(tokens(shop)); return tokens(listing).some((t) => a.has(t)); };
const LOCAL_GENERIC = new Set(['nagar', 'colony', 'street', 'road', 'main', 'cross', 'madurai', 'tamil', 'nadu', 'india', 'complex', 'garden', 'near', 'opposite']);
/** A building / shop / numbered address (a real spot) rather than only a street, locality or pincode. */
const pointLevel = (types: string[]) => types.some((t) => ['establishment', 'point_of_interest', 'premise', 'subpremise', 'street_address'].includes(t));
const streetLevel = (types: string[]) => pointLevel(types) || types.includes('route');
/**
 * The address without door numbers and the pincode ("A2,G1 denniys garden, ganeshan nagar, sambakulam, madurai-625007" ->
 * "denniys garden, ganeshan nagar, sambakulam, madurai"), so the street and locality alone can still place the pin nearby.
 */
export function withoutDoorNo(address: string): string {
  return clean(address)
    .split(',')
    .map((seg) => seg.replace(/-?\s*\b\d{5,6}\b/g, '').replace(/^\s*(?:(?:no|door\s*no)\.?\s*)?[A-Za-z]?\d+[\w/-]*\s*/i, '').replace(/[-\s]+$/, '').trim())
    .filter((seg) => seg && !/^[A-Za-z]?\d[\w/-]*$/.test(seg))
    .join(', ');
}

/**
 * Finds a shop's position, the way a person finds it in Google Maps: the written address in the search box first (Google Places,
 * the same lookup as "Find on map"), then the shop's own listing by name, then the geocoder, then the street without its door
 * number, then area / pincode. Says how exact the match is. A hit outside the shop's own pincode / district area is never taken.
 */
export async function geocode(q: GeocodeQuery, pause: () => Promise<void> = async () => undefined): Promise<GeocodeHit | null> {
  const hit = await geocodeCore(q, pause);
  if (!hit || !googleOn()) return hit;
  return await keepInOwnPincode(q, await keepInOwnLocality(q, hit));
}

/**
 * A place name reduced to how it sounds, because one Tamil name is spelt many ways in English: "Palanganatham", "Palangantham"
 * (Google's spelling) and "Pazhanganatham" are the same place. zh reads as l, th / dh as t / d, double letters count once and
 * the vowels after the first letter are ignored.
 */
const soundKey = (s: string) => key(s).replace(/zh/g, 'l').replace(/([td])h/g, '$1').replace(/(?!^)[aeiouy]/g, '').replace(/(.)\1+/g, '$1');
/** True when the two names are the same place: one holds the other, or they sound alike (short names must match as written). */
export function samePlaceName(typed: string, listed: string): boolean {
  const a = key(typed), b = key(listed);
  if (a.includes(b) || b.includes(a)) return true;
  return soundKey(typed).length >= 4 && soundKey(typed) === soundKey(listed);
}

/** A found pin farther than this from the centre of the shop's own locality (its "Location" / area name) is checked again near that locality. */
const LOCALITY_CHECK_KM = 2.5;
/** Farther than this and nothing named near the locality was found: the pin is a different part of the city, so the locality centre is used. */
const LOCALITY_WRONG_KM = 6;
/**
 * A door number plus a street name can make the lookup pick a same-named street in another part of the city (e.g. "Saraiya Kadai street,
 * Thavittusandhai" found 3-6 km away from the real Thavittu Sandhai). When the shop names its locality and Google knows that locality,
 * a pin far from it is looked up again with the search limited to the locality; the street or the nearest named spot there wins.
 */
async function keepInOwnLocality(q: GeocodeQuery, hit: GeocodeHit): Promise<GeocodeHit> {
  const district = clean(q.district);
  // The pincode typed in the address wins over the pincode field (an edited address may not have updated the field).
  const shopPin = clean(q.address).match(/\b[1-9]\d{5}\b/)?.[0] ?? (/^[1-9]\d{5}$/.test(clean(q.pincode)) ? clean(q.pincode) : '');
  const pinOf = async (p: LatLng) => (await googleAddressAt(p).catch(() => null))?.match(/\b[1-9]\d{5}\b/)?.[0] ?? '';
  // A pin that already lies in the shop's own pincode is right, even when another place has the same locality name (Meenakshi Nagar
  // exists in several parts of Madurai).
  const hitPin = shopPin ? await pinOf(hit) : '';
  if (shopPin && hitPin === shopPin) return hit;
  const written = clean(q.address).replace(/-?\s*\b\d{5,6}\b/g, '');
  const parts = withoutDoorNo(written).split(',').map(clean).filter((l) => l && key(l) !== key(district) && !LOCAL_GENERIC.has(key(l)));
  // No "Location" typed: the last line of the address before the district is usually the locality.
  const area = clean(q.area) || parts[parts.length - 1] || '';
  if (area.length < 4 || key(area) === key(district) || /^\d+$/.test(key(area))) return hit;
  const centre = await googlePlace([area, district, 'India'].filter(Boolean).join(', '));
  if (!centre) return hit;
  const named = key(centre.name);
  if (named.length < 4 || !samePlaceName(area, centre.name)) return hit; // Google did not find a place of that name
  const away = haversineKm(hit, centre);
  if (away <= LOCALITY_CHECK_KM) return hit;
  const lines = withoutDoorNo(written).split(',').map(clean).filter((l) => l && key(l) !== key(district));
  for (let i = 0; i < lines.length; i++) {
    const text = [...lines.slice(i), ...(lines.slice(i).some((l) => key(l).includes(key(area))) ? [] : [area]), district, 'India'].filter(Boolean).join(', ');
    const near = await googlePlace(text, { at: centre, radiusKm: LOCALITY_CHECK_KM });
    if (near && haversineKm(near, centre) <= LOCALITY_CHECK_KM) return { lat: near.lat, lng: near.lng, quality: pointLevel(near.types) ? 'ADDRESS' : 'AREA' };
  }
  return away > LOCALITY_WRONG_KM ? { lat: centre.lat, lng: centre.lng, quality: 'AREA' } : hit;
}

async function geocodeCore(q: GeocodeQuery, pause: () => Promise<void>): Promise<GeocodeHit | null> {
  const anchor = await anchorOf(q);
  const byAddress = await geocodeByAddress(q, pause, anchor);
  if (!googleOn()) return byAddress;
  const bias = anchor ? { at: anchor.at, radiusKm: anchor.km } : undefined;
  const fits = (p: LatLng) => !anchor || withinAnchor(p, anchor);
  const tail = [clean(q.area), clean(q.district), clean(q.pincode)].filter(Boolean);
  const at = (p: LatLng, quality: GeocodeHit['quality'] = 'ADDRESS'): GeocodeHit => ({ lat: p.lat, lng: p.lng, quality });

  // 1. The full written address, searched like the Google Maps search box (a 5-digit pincode typo is dropped from the text).
  const written = clean(q.address).replace(/-?\s*\b\d{5}\b(?!\d)/g, '');
  // Two ways of asking, because each can go wrong: with the location / district / pincode added again Google may pick a business named
  // like the colony; without them it may pick a bank in the same road. The answer that is a door / street address inside the shop's own
  // pincode wins; otherwise the first one that fits the area.
  const shopPin = clean(q.address).match(/\b[1-9]\d{5}\b/)?.[0] ?? (/^[1-9]\d{5}$/.test(clean(q.pincode)) ? clean(q.pincode) : '');
  const extra = tail.filter((t) => !key(written).includes(key(t)));
  const ask = async (more: string[]) => { const p = written ? await googlePlace([written, ...more, 'India'].join(', '), bias) : null; return p && fits(p) ? p : null; };
  const askedA = await ask(extra);
  const askedB = extra.length < tail.length ? await ask(tail) : null;
  const doorLevel = (p: { types: string[] }) => p.types.some((t) => ['premise', 'subpremise', 'street_address'].includes(t));
  const rankOf = (p: { types: string[]; address: string } | null) => (!p ? -1 : (doorLevel(p) ? 2 : 0) + (shopPin && p.address.includes(shopPin) ? 1 : 0));
  const fullOk = rankOf(askedB) > rankOf(askedA) ? askedB : askedA;

  const lines = withoutDoorNo(written).split(',').map(clean).filter((l) => l && key(l) !== key(clean(q.district)));
  // A door number alone can make Google pick a same-numbered house in another colony, so a point hit counts only when its address names a
  // place from the written address (colony, village ...).
  const localWords = new Set(lines.flatMap((l) => tokens(l)).filter((t) => t.length >= 4 && !LOCAL_GENERIC.has(t)));
  const namesLocality = (h: { name: string; address: string }) => !localWords.size || tokens(`${h.name} ${h.address}`).some((t) => localWords.has(t));
  // 2. The shop's own listing by name; only when it carries the shop's name and sits in the same area (a person's name typed as the
  //    shop name, e.g. "Sathish Kumar", would otherwise find some other business).
  const name = clean(q.name);
  const named = name ? await googlePlace([name, written, ...extra, 'India'].filter(Boolean).join(', '), bias) : null;
  if (named && fits(named) && !named.types.some((t) => RESIDENTIAL.includes(t)) && sameBusiness(name, named.name) && namesLocality(named) && (!fullOk || haversineKm(named, fullOk) <= PLACE_SAME_AREA_KM)) return at(named);

  // The same door number in the shop's own pincode is the shop, even when Google names the colony differently ("Villapuram Colony" is
  // "TNHB Colony" on the map).
  const samePincode = !!(fullOk && shopPin && fullOk.address.includes(shopPin));
  if (fullOk && pointLevel(fullOk.types) && (namesLocality(fullOk) || (samePincode && /\d/.test(written)))) return at(fullOk);
  // 3. Door number dropped, then the first line dropped each time (landmark, street, village): the nearest named place on the map.
  let near: { hit: LatLng; types: string[] } | null = null;
  for (let i = 0; i < lines.length && !near; i++) {
    const text = lines.slice(i).join(', ');
    const rest = tail.filter((t) => !key(text).includes(key(t)));
    const hit = await googlePlace([text, ...rest, 'India'].join(', '), bias);
    if (hit && fits(hit)) near = { hit, types: hit.types };
  }
  // The geocoder's exact-looking answer for a door number it does not really know can sit in another colony; it is kept only when it
  // agrees with the named place found from the street / locality.
  // An address with no door number names only a street: the street Google found (in the shop's own pincode) is the right pin. The
  // geocoder's "exact" answer for it is just some point on a nearby block (a plus-code with no building), so it must not replace the street.
  const hasDoor = written.split(',').some((seg) => /^\s*(?:(?:plot|door|d)\s*\/?\s*no\.?\s*:?\s*|no\.?\s*)?[A-Za-z]?\d/i.test(seg));
  if (!hasDoor && fullOk && streetLevel(fullOk.types) && (!shopPin || fullOk.address.includes(shopPin)) && (!byAddress || haversineKm(byAddress, fullOk) > 0.1)) return at(fullOk, pointLevel(fullOk.types) ? 'ADDRESS' : 'AREA');
  if (byAddress?.quality === 'ADDRESS' && (!near || haversineKm(byAddress, near.hit) <= 2)) return byAddress;
  if (near) return at(near.hit, pointLevel(near.types) ? 'ADDRESS' : 'AREA');
  if (fullOk && streetLevel(fullOk.types)) return at(fullOk);
  return byAddress ?? (fullOk ? at(fullOk, 'AREA') : null);
}

/** The area a shop must lie in: around its pincode when it has one, else around its district. Used to reject a wrong match far away. */
interface Anchor { at: LatLng; km: number }
/** A pincode covers a few villages; an exact-looking pin further than this from its centre is a same-named street elsewhere. */
const PINCODE_ANCHOR_KM = 15;
/**
 * True when a saved pin lies outside the shop's own pincode (or, without one, district) area, so it is a wrong match and must be
 * looked up again. False when it fits, or when nothing can tell (no Google key, no pincode / district, lookup failed).
 */
export async function pinLooksWrong(q: GeocodeQuery, p: LatLng): Promise<boolean> {
  const a = await anchorOf(q);
  return !!a && !withinAnchor(p, a);
}
const withinAnchor = (p: LatLng, a: Anchor) => haversineKm(p, a.at) <= a.km;
const anchorCache = new Map<string, Anchor | null>();
async function anchorOf(q: GeocodeQuery): Promise<Anchor | null> {
  if (!googleOn()) return null;
  const pin = clean(q.pincode);
  const district = clean(q.district);
  const pick = /^\d{6}$/.test(pin) ? { key: `pin:${pin}`, text: `${pin}, India`, km: PINCODE_ANCHOR_KM } : district ? { key: `dist:${district.toLowerCase()}`, text: `${district}, Tamil Nadu, India`, km: 70 } : null;
  if (!pick) return null;
  if (anchorCache.has(pick.key)) return anchorCache.get(pick.key) ?? null;
  try {
    const g = await googleSearch(pick.text);
    const a = g ? { at: { lat: g.lat, lng: g.lng }, km: pick.km } : null;
    anchorCache.set(pick.key, a);
    return a;
  } catch { return null; }
}

async function geocodeByAddress(q: GeocodeQuery, pause: () => Promise<void>, anchor: Anchor | null = null): Promise<GeocodeHit | null> {
  if (!googleOn() && !env.geocoderUrl) return null;
  const district = clean(q.district);
  const tries: { text: string; quality: GeocodeHit['quality'] }[] = [];
  if (clean(q.address)) tries.push({ text: [clean(q.address), clean(q.area), district, clean(q.pincode), 'India'].filter(Boolean).join(', '), quality: 'ADDRESS' });
  if (clean(q.area)) tries.push({ text: [clean(q.area), district, 'Tamil Nadu', 'India'].filter(Boolean).join(', '), quality: 'AREA' });
  // No exact match: the village / town named in the address itself (last line first), so the pin lands on that place rather than a
  // same-named street elsewhere. Door numbers, streets, the district and the state are skipped; the anchor still rejects a far match.
  for (const seg of clean(q.address).split(',').map(clean).reverse().slice(0, 4)) {
    if (!seg || /\d/.test(seg) || key(seg) === key(district) || /^(tamil\s*nadu|india)$/i.test(seg) || /\b(road|street|st|lane|nagar|colony|main)\b/i.test(seg) || seg === clean(q.area)) continue;
    tries.push({ text: [seg, district, 'Tamil Nadu', 'India'].filter(Boolean).join(', '), quality: 'AREA' });
  }
  if (/^\d{6}$/.test(clean(q.pincode))) tries.push({ text: `${clean(q.pincode)}, India`, quality: 'PINCODE' });
  // Last resort so a shop never stays off the map: the district itself (travel is then counted to the district town).
  if (district) tries.push({ text: `${district}, Tamil Nadu, India`, quality: 'AREA' });
  for (const t of tries) {
    if (googleOn()) {
      const g = await googleSearch(t.text);
      // A match outside the shop's own pincode / district is a same-named street elsewhere: try the next, looser lookup instead.
      if (g && anchor && t.quality !== 'PINCODE' && !withinAnchor(g, anchor)) { await pause(); continue; }
      // Google says how exact it was; a loose match for a full address is only as good as the area.
      if (g) return { lat: g.lat, lng: g.lng, quality: t.quality === 'ADDRESS' && !g.exact ? (g.postal ? 'PINCODE' : 'AREA') : t.quality };
    } else {
      const p = await osmSearch(t.text);
      if (p) return { ...p, quality: t.quality };
    }
    await pause();
  }
  return null;
}

/** One stretch of the route: from one stop to the next (the last leg ends at the end point). */
export interface TripLeg { km: number; minutes: number; /** Where the road meets the stop this leg ends at (on the road, which can sit a few metres from the building). */ to?: LatLng; /** Where this leg starts on the road. */ from?: LatLng }
export type TripSource = 'GOOGLE' | 'OSRM';
export type TravelMode = 'TWO_WHEELER' | 'DRIVE';
export interface TripOptions {
  /** Where the trip ends. Blank = back at the start point (round trip) unless `returnTrip` is false (then it ends at the last stop). */
  end?: LatLng | null | undefined;
  /** Come back to the start point. Default true. Ignored when `end` is given. */
  returnTrip?: boolean | undefined;
  mode?: TravelMode | undefined;
  /** Visit the stops in the order given instead of letting Google reorder them (the screen already numbered them). */
  keepOrder?: boolean | undefined;
}
/** `km` and `minutes` are the whole trip as the road service measured it, never a sum of start-to-shop distances. */
export interface RoadTrip { order: number[]; km: number; minutes: number; path: [number, number][]; legs: TripLeg[]; source: TripSource; mode: string }

const meters = (m?: number) => Math.round(((m ?? 0) / 1000) * 10) / 10;
const secs = (d?: string) => Math.round(parseInt(d ?? '0', 10) / 60);
/** Splits the points into the start, the stops in between and the end of the trip (the start again for a round trip). */
function shape(points: TripPoint[], o: TripOptions): { start: TripPoint; stops: TripPoint[]; end: TripPoint; roundTrip: boolean } {
  const start = points[0]!;
  const roundTrip = !o.end && o.returnTrip !== false;
  const lastIsEnd = !o.end && o.returnTrip === false;
  const stops = lastIsEnd ? points.slice(1, -1) : points.slice(1);
  const end = o.end ?? (lastIsEnd ? points[points.length - 1]! : start);
  return { start, stops, end, roundTrip };
}

/** Decodes Google's encoded polyline into [lat, lng] points. */
export function decodePolyline(encoded: string): [number, number][] {
  const out: [number, number][] = [];
  let i = 0, lat = 0, lng = 0;
  while (i < encoded.length) {
    for (const axis of [0, 1] as const) {
      let shift = 0, result = 0, b: number;
      do { b = encoded.charCodeAt(i++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20 && i < encoded.length + 1);
      const d = result & 1 ? ~(result >> 1) : result >> 1;
      if (axis === 0) lat += d; else lng += d;
    }
    out.push([lat / 1e5, lng / 1e5]);
  }
  return out;
}

/** A stop on a route: its position, plus the written address when known (Google then finds the place itself, as Google Maps does). */
export type TripPoint = LatLng & { address?: string | undefined };

/** Throws with Google's own reason (quota, key blocked, API not enabled ...) so it can be shown instead of hidden. */
async function googleTrip(points: TripPoint[], o: TripOptions, useAddress = true): Promise<RoadTrip> {
  const ll = (p: TripPoint) => (useAddress && p.address?.trim() ? { address: p.address.trim() } : { location: { latLng: { latitude: p.lat, longitude: p.lng } } });
  const { start, stops, end } = shape(points, o);
  const mode = o.mode ?? env.GOOGLE_TRAVEL_MODE;
  const res = await fetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': env.GOOGLE_MAPS_API_KEY,
      'X-Goog-FieldMask': 'routes.distanceMeters,routes.duration,routes.polyline.encodedPolyline,routes.optimizedIntermediateWaypointIndex,routes.legs.distanceMeters,routes.legs.duration,routes.legs.startLocation,routes.legs.endLocation',
    },
    body: JSON.stringify({ origin: ll(start), destination: ll(end), intermediates: stops.map(ll), travelMode: mode, optimizeWaypointOrder: stops.length > 1 && !o.keepOrder, polylineQuality: 'HIGH_QUALITY' }),
    signal: AbortSignal.timeout(TIMEOUT_MS * 2),
  });
  if (!res.ok) {
    const err = (await res.json().catch(() => null)) as { error?: { status?: string; message?: string } } | null;
    // A written address Google cannot place must not break the whole route: ask again with the stored positions.
    if (useAddress && res.status === 400 && [...stops, end, start].some((p) => p.address?.trim())) return googleTrip(points, o, false);
    throw new Error(`Google Routes answered ${res.status}${err?.error?.status ? ` ${err.error.status}` : ''}${err?.error?.message ? `: ${err.error.message}` : ''}`);
  }
  const body = (await res.json()) as { routes?: { distanceMeters?: number; duration?: string; polyline?: { encodedPolyline?: string }; optimizedIntermediateWaypointIndex?: number[]; legs?: { distanceMeters?: number; duration?: string; startLocation?: { latLng?: { latitude: number; longitude: number } }; endLocation?: { latLng?: { latitude: number; longitude: number } } }[] }[] };
  const r = body.routes?.[0];
  if (!r || r.distanceMeters == null) throw new Error('Google Routes found no road route between these places');
  const order = r.optimizedIntermediateWaypointIndex?.length === stops.length ? r.optimizedIntermediateWaypointIndex : stops.map((_, i) => i);
  return {
    order,
    km: meters(r.distanceMeters),
    minutes: secs(r.duration),
    path: r.polyline?.encodedPolyline ? decodePolyline(r.polyline.encodedPolyline) : [],
    legs: (r.legs ?? []).map((l) => ({ km: meters(l.distanceMeters), minutes: secs(l.duration), ...(l.endLocation?.latLng ? { to: { lat: l.endLocation.latLng.latitude, lng: l.endLocation.latLng.longitude } } : {}), ...(l.startLocation?.latLng ? { from: { lat: l.startLocation.latLng.latitude, lng: l.startLocation.latLng.longitude } } : {}) })),
    source: 'GOOGLE',
    mode,
  };
}

async function osrmTrip(points: LatLng[], o: TripOptions): Promise<RoadTrip | null> {
  const { start, stops, end, roundTrip } = shape(points, o);
  // A trip that ends somewhere else is solved with the end fixed as the last point.
  const all = roundTrip ? [start, ...stops] : [start, ...stops, end];
  const coords = all.map((p) => `${p.lng},${p.lat}`).join(';');
  const url = `${env.routingUrl}/trip/v1/driving/${coords}?roundtrip=${roundTrip}&source=first${roundTrip ? '' : '&destination=last'}&steps=false&geometries=geojson&overview=simplified`;
  const res = await fetch(url, { headers: osmHeaders(), signal: AbortSignal.timeout(TIMEOUT_MS * 2) });
  if (!res.ok) return null;
  const body = (await res.json()) as { code?: string; trips?: { distance: number; duration: number; geometry?: { coordinates: [number, number][] }; legs?: { distance: number; duration: number }[] }[]; waypoints?: { waypoint_index: number }[] };
  const trip = body.trips?.[0];
  if (body.code !== 'Ok' || !trip || !body.waypoints) return null;
  // waypoints[i].waypoint_index is where input point i falls in the trip; sort the inputs by it.
  const keep = (i: number) => i !== 0 && (roundTrip || i !== all.length - 1);
  const order = body.waypoints.map((w, i) => ({ i, at: w.waypoint_index })).filter((x) => keep(x.i)).sort((a, b) => a.at - b.at).map((x) => x.i - 1);
  return {
    order,
    km: meters(trip.distance),
    minutes: Math.round(trip.duration / 60),
    path: (trip.geometry?.coordinates ?? []).map(([lng, lat]) => [lat, lng] as [number, number]),
    legs: (trip.legs ?? []).map((l) => ({ km: meters(l.distance), minutes: Math.round(l.duration / 60) })),
    source: 'OSRM',
    mode: 'DRIVE',
  };
}

/**
 * Best trip through the points over real roads (like a Google Maps multi-stop route): starts at the first point and, by
 * default, comes back to it. `order` lists the other points' indexes in visiting order. The total and every leg come from the
 * road service itself. `issue` says why no road route was found (key, quota, no network ...) so callers can show it; a
 * straight-line figure is never made up here.
 */
export async function roadTripResult(points: TripPoint[], opts: TripOptions = {}): Promise<{ trip: RoadTrip | null; issue: string | null }> {
  if (points.length < 2) return { trip: null, issue: 'At least a start point and one stop are needed' };
  let issue: string | null = null;
  if (googleOn()) {
    try {
      return { trip: await googleTrip(points, opts), issue: null };
    } catch (e) {
      issue = e instanceof Error ? e.message : 'Google Routes failed';
    }
  }
  if (!env.routingUrl) return { trip: null, issue: issue ?? 'No road service is configured (set GOOGLE_MAPS_API_KEY)' };
  try {
    const t = await osrmTrip(points, opts);
    if (t) return { trip: t, issue: null };
    return { trip: null, issue: issue ?? 'The open road service found no route' };
  } catch (e) {
    return { trip: null, issue: issue ?? (e instanceof Error ? e.message : 'The road service did not answer') };
  }
}

export async function roadTrip(points: LatLng[], opts: TripOptions = {}): Promise<RoadTrip | null> {
  return (await roadTripResult(points, opts)).trip;
}

const pt = (p: LatLng) => `${p.lat.toFixed(6)},${p.lng.toFixed(6)}`;

/** A Google Maps directions link for a day's round trip using map positions (opens in the browser or the phone's Maps app; no key needed). */
export function googleMapsUrl(origin: LatLng, stops: LatLng[], end: LatLng = origin) {
  return `https://www.google.com/maps/dir/${[origin, ...stops, end].map(pt).join('/')}`;
}

/**
 * The same trip as Google Maps links built from each shop's written address, exactly as a person would type the stops in.
 * Needs no map position, so it works before the shops are located. `origin` is a position or a place name.
 */
export function googleMapsAddressUrl(origin: LatLng | string | null, stops: { address: string; at?: LatLng | undefined }[]) {
  // Positions stay as plain "lat,lng"; written addresses and place names are URL-encoded.
  const o = origin ? (typeof origin === 'string' ? encodeURIComponent(origin) : pt(origin)) : null;
  const parts = [o, ...stops.map((s) => (s.address.trim() ? encodeURIComponent(s.address.trim()) : s.at ? pt(s.at) : '')), o].filter((x): x is string => !!x);
  return `https://www.google.com/maps/dir/${parts.join('/')}`;
}

/** A pin farther than this from the centre of the shop's pincode (and not inside it) is a different part of the country, not a border case. */
const PINCODE_FAR_KM = 10;
/**
 * The pincode is the strongest fact on an address. When the pin found lies in another pincode, far from the shop's own, the search is
 * repeated around the pincode: the street from the address near the pincode centre when Google knows it, else the pincode centre itself
 * (shown as the nearest spot). A pin in the neighbouring pincode next door is left alone.
 */
async function keepInOwnPincode(q: GeocodeQuery, hit: GeocodeHit): Promise<GeocodeHit> {
  const shopPin = clean(q.address).match(/\b[1-9]\d{5}\b/)?.[0] ?? (/^[1-9]\d{5}$/.test(clean(q.pincode)) ? clean(q.pincode) : '');
  if (!shopPin) return hit;
  const hitPin = (await googleAddressAt(hit).catch(() => null))?.match(/\b[1-9]\d{5}\b/)?.[0] ?? '';
  if (!hitPin || hitPin === shopPin) return hit;
  const centre = await googlePin(`${shopPin}, India`).catch(() => null);
  if (!centre || haversineKm(hit, centre) <= PINCODE_FAR_KM) return hit;
  const lines = withoutDoorNo(clean(q.address).replace(/-?\s*\b\d{5,6}\b/g, '')).split(',').map(clean).filter((l) => l && key(l) !== key(clean(q.district)));
  for (let i = 0; i < lines.length; i++) {
    const near = await googlePlace([...lines.slice(i), shopPin, 'India'].join(', '), { at: centre, radiusKm: 6 });
    if (near && haversineKm(near, centre) <= 6) return { lat: near.lat, lng: near.lng, quality: pointLevel(near.types) ? 'ADDRESS' : 'AREA' };
  }
  return { lat: centre.lat, lng: centre.lng, quality: 'AREA' };
}

/** Google's encoded polyline of the points. */
function encodePolyline(points: [number, number][]) {
  let out = '';
  let lat = 0;
  let lng = 0;
  const put = (v: number) => {
    let n = v < 0 ? ~(v << 1) : v << 1;
    while (n >= 0x20) {
      out += String.fromCharCode((0x20 | (n & 0x1f)) + 63);
      n >>= 5;
    }
    out += String.fromCharCode(n + 63);
  };
  for (const p of points) {
    const a = Math.round(p[0] * 1e5);
    const b = Math.round(p[1] * 1e5);
    put(a - lat);
    put(b - lng);
    lat = a;
    lng = b;
  }
  return out;
}

/**
 * A Google map picture (PNG) of a road route with the start point and the shops, for a printed report. Null when there is no
 * key or Google does not answer (for example "Maps Static API" is not enabled): the caller then draws the road line itself.
 */
export async function googleStaticMapImage(o: { origin: LatLng | null; stops: LatLng[]; path: [number, number][] }): Promise<Buffer | null> {
  if (!googleOn()) return null;
  // A long road line is thinned so the request stays inside Google's URL limit.
  const every = Math.max(1, Math.ceil(o.path.length / 400));
  const line = o.path.filter((_, i) => i % every === 0 || i === o.path.length - 1);
  const q = new URLSearchParams({ size: '640x340', scale: '2', maptype: 'roadmap', region: 'in' });
  if (line.length > 1) q.append('path', `color:0x2563EBff|weight:4|enc:${encodePolyline(line)}`);
  if (o.stops.length) q.append('markers', `size:small|color:0x9333EA|${o.stops.slice(0, 100).map(pt).join('|')}`);
  if (o.origin) q.append('markers', `color:green|label:S|${pt(o.origin)}`);
  q.append('key', env.GOOGLE_MAPS_API_KEY);
  try {
    const res = await fetch(`https://maps.googleapis.com/maps/api/staticmap?${q.toString()}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok || !res.headers.get('content-type')?.startsWith('image/png')) return null;
    return Buffer.from(await res.arrayBuffer());
  } catch {
    return null;
  }
}
