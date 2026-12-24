import { Types } from 'mongoose';
import { env } from '../../config/env';
import { Site } from '../sites/site.model';
import { ShopInteraction } from './lifecycle.model';
import { metres } from './tracking.service';

/**
 * Place labels for stationary stays (display context only; no visit lifecycle, nothing stored). Approved 2026-12-24:
 * ADINN Factory and Head Office (fixed business locations, backend configuration, 50 m) and the person's assigned shops (50 m, only
 * shop coordinates of quality GPS or MANUAL; ADDRESS / AREA / PINCODE are never used). Two or more shops in range are resolved only by
 * the shop the person had open in the app during the stay; otherwise the stay is AMBIGUOUS. The nearest shop alone is never chosen.
 */
export const TRACKING_ZONES = [
  { id: 'ADINN_FACTORY', kind: 'FACTORY', name: 'ADINN FACTORY', lat: 9.9948625, lng: 78.0393906 },
  { id: 'ADINN_HEAD_OFFICE', kind: 'HEAD_OFFICE', name: 'ADINN HEAD OFFICE', lat: 9.9164259, lng: 78.093841 },
] as const;

export const SHOP_GEO_ELIGIBLE = ['GPS', 'MANUAL'] as const;

export type Place =
  | { kind: 'FACTORY' | 'HEAD_OFFICE'; id: string; name: string; distanceM: number }
  | { kind: 'SHOP'; siteId: string; name: string; code: string | null; distanceM: number; basis: 'GEOFENCE' | 'APP_OPEN' }
  | { kind: 'AMBIGUOUS'; candidates: number };

export type PlaceShop = { siteId: string; name: string; code: string | null; lat: number; lng: number };
export type OpenedShop = { siteId: string; from: Date; to: Date | null };

/** The stationary radius of a session: config version 2 = STATIONARY_RADIUS_V2_M, older sessions STATIONARY_RADIUS_M (unchanged). */
export function radiusFor(s: { trackingConfigVersion?: number | null }): number {
  return (s.trackingConfigVersion ?? 1) >= 2 ? env.STATIONARY_RADIUS_V2_M : env.STATIONARY_RADIUS_M;
}

/** Label of ONE stay (centre + time range). Office zones first (they are not shops), then assigned shops. Null = no known place. */
export function placeOf(center: { lat: number; lng: number }, from: Date, to: Date, shops: PlaceShop[], opened: OpenedShop[]): Place | null {
  const r = env.TRACKING_PLACE_RADIUS_M;
  for (const z of TRACKING_ZONES) {
    const d = metres(center, z);
    if (d <= r) return { kind: z.kind, id: z.id, name: z.name, distanceM: Math.round(d) };
  }
  const near = shops.map((s) => ({ s, d: metres(center, s) })).filter((x) => x.d <= r);
  if (!near.length) return null;
  const shop = (x: { s: PlaceShop; d: number }, basis: 'GEOFENCE' | 'APP_OPEN'): Place => ({ kind: 'SHOP', siteId: x.s.siteId, name: x.s.name, code: x.s.code, distanceM: Math.round(x.d), basis });
  if (near.length === 1) return shop(near[0]!, 'GEOFENCE');
  // Overlapping shops: only the shop opened in the app during the stay decides; anything else stays ambiguous.
  const overlaps = (o: OpenedShop) => +o.from <= +to && (o.to == null || +o.to >= +from);
  const openedIds = new Set(opened.filter(overlaps).map((o) => o.siteId));
  const picked = near.filter((x) => openedIds.has(x.s.siteId));
  return picked.length === 1 ? shop(picked[0]!, 'APP_OPEN') : { kind: 'AMBIGUOUS', candidates: near.length };
}

/** Adds `place` to each episode (returns new objects; the timeline itself is unchanged). */
export function labelEpisodes<E extends { center: { lat: number; lng: number }; from: Date; to: Date }>(episodes: E[], shops: PlaceShop[], opened: OpenedShop[]) {
  return episodes.map((e) => ({ ...e, place: placeOf(e.center, e.from, e.to, shops, opened) }));
}

/**
 * Shops and app-open ranges for the given sessions, in two queries. Shops = sites of the sessions' projects assigned to the session's
 * person (soft-deleted sites and sites without an eligible coordinate are left out). App-open ranges come from ShopInteraction events.
 */
export async function placeContext(sessions: { _id: Types.ObjectId; project: Types.ObjectId; assignee: Types.ObjectId }[]) {
  const projects = [...new Set(sessions.map((s) => String(s.project)))].map((x) => new Types.ObjectId(x));
  const people = [...new Set(sessions.map((s) => String(s.assignee)))].map((x) => new Types.ObjectId(x));
  const sites = sessions.length ? await Site.find({
    project: { $in: projects }, assignedTo: { $in: people }, deletedAt: null,
    lat: { $ne: null }, lng: { $ne: null }, geoQuality: { $in: SHOP_GEO_ELIGIBLE },
  }).select('project assignedTo shopName siteCode lat lng').lean() : [];
  const events = sessions.length ? await ShopInteraction.find({ session: { $in: sessions.map((s) => s._id) } }).select('session site kind at').sort({ at: 1 }).lean() : [];
  return {
    shopsFor(s: { project: Types.ObjectId; assignee: Types.ObjectId }): PlaceShop[] {
      return sites
        .filter((x) => String(x.project) === String(s.project) && String(x.assignedTo) === String(s.assignee) && typeof x.lat === 'number' && typeof x.lng === 'number')
        .map((x) => ({ siteId: String(x._id), name: x.shopName || x.siteCode, code: x.siteCode ?? null, lat: x.lat as number, lng: x.lng as number }));
    },
    openedFor(sessionId: Types.ObjectId): OpenedShop[] {
      const out: OpenedShop[] = [];
      const open = new Map<string, Date>();
      for (const e of events) {
        if (String(e.session) !== String(sessionId)) continue;
        const k = String(e.site);
        if (e.kind === 'OPEN') { if (!open.has(k)) open.set(k, e.at); }
        else if (open.has(k)) { out.push({ siteId: k, from: open.get(k)!, to: e.at }); open.delete(k); }
      }
      for (const [k, at] of open) out.push({ siteId: k, from: at, to: null });
      return out;
    },
  };
}
