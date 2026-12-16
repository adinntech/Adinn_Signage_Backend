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
