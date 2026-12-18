import { Site } from '../sites/site.model';
import { hasCoords, type LatLng } from './allocation.geo';
import { geocode, pinLooksWrong } from './allocation.maps';

export interface PinSite {
  _id: unknown;
  shopName?: string | null;
  dealerName?: string | null;
  address1?: string | null;
  address2?: string | null;
  address3?: string | null;
  location?: string | null;
  district?: string | null;
  pincode?: string | null;
  lat?: number | null;
  lng?: number | null;
  geoQuality?: string | null;
}

export const PIN_TEXT_FIELDS = ['shopName', 'dealerName', 'location', 'district', 'address1', 'address2', 'address3', 'pincode'] as const;
type PinText = Partial<Record<(typeof PIN_TEXT_FIELDS)[number], unknown>>;

/** True when the shop's name or address text differs, so its saved pin (found from the old text) can no longer be trusted. */
export const addressChanged = (before: PinText, after: PinText) => PIN_TEXT_FIELDS.some((f) => String(after[f] ?? '') !== String(before[f] ?? ''));

/** The pin for a shop's current name + address, or null when the map cannot find it (or is not reachable). */
export async function pinForShop(d: PinText) {
  const s = (v: unknown) => (typeof v === 'string' && v.trim() ? v : undefined);
  try {
    return await geocode({ name: s(d.shopName) ?? s(d.dealerName), address: [d.address1, d.address2].filter(Boolean).join(', '), area: s(d.location) ?? s(d.address3) ?? s(d.address2), district: s(d.district), pincode: s(d.pincode) }, async () => undefined);
  } catch {
    return null;
  }
}

/**
 * Finds the map pin of every given shop that has none yet, one after another, without making the caller wait (an import of hundreds
 * of shops would otherwise time out). A pin typed or taken by GPS in the meantime is never overwritten. Failures are ignored; the
 * shop is then found later by "Locate shops" or the planner.
 */
export function pinMissingInBackground(ids: unknown[]): void {
  if (!ids.length || process.env.NODE_ENV === 'test') return; // tests must not call the real map service
  void (async () => {
    const sites = await Site.find({ _id: { $in: ids }, deletedAt: null, lat: null }).select('shopName dealerName address1 address2 address3 location district pincode').lean();
    for (const s of sites) {
      try {
        const hit = await pinForShop(s as never);
        if (hit) await Site.updateOne({ _id: s._id, lat: null }, { lat: hit.lat, lng: hit.lng, geoQuality: hit.quality });
      } catch { /* try again next time */ }
    }
  })().catch(() => undefined);
}

/**
 * A pin typed or taken by GPS is trusted. A pin found from the address (older versions saved some far from the real place) is
 * checked against the shop's own pincode / district: if it lies outside, the shop is looked up again. The new answer is the exact
 * address when it fits, else the nearest area / pincode centre (never a point in another district). If nothing is found the wrong
 * pin is cleared, so the shop is grouped by its town instead of drawn in a wrong place. Fixed pins are saved and also written
 * back into the given list. Returns how many shops were fixed.
 */
export async function repairWrongPins(sites: PinSite[]): Promise<{ fixed: number; cleared: number }> {
  let fixed = 0;
  let cleared = 0;
  for (const s of sites) {
    if (!hasCoords(s) || s.geoQuality === 'MANUAL' || s.geoQuality === 'GPS') continue;
    const q = {
      name: s.shopName || s.dealerName || undefined,
      address: [s.address1, s.address2].filter(Boolean).join(', '),
      area: s.location || s.address3 || s.address2 || undefined,
      district: s.district ?? undefined,
      pincode: s.pincode ?? undefined,
    };
    try {
      if (!(await pinLooksWrong(q, s as LatLng))) continue;
      const hit = await geocode(q);
      if (hit) {
        await Site.updateOne({ _id: s._id }, { lat: hit.lat, lng: hit.lng, geoQuality: hit.quality });
        s.lat = hit.lat;
        s.lng = hit.lng;
        s.geoQuality = hit.quality;
        fixed++;
      } else {
        await Site.updateOne({ _id: s._id }, { $unset: { lat: 1, lng: 1, geoQuality: 1 } });
        (s as PinSite).lat = null;
        (s as PinSite).lng = null;
        cleared++;
      }
    } catch {
      // The map service is not reachable: keep the pin as it is and try again next time.
    }
  }
  return { fixed, cleared };
}
