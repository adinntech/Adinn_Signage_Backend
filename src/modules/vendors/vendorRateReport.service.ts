import { randomBytes } from 'node:crypto';
import { Types } from 'mongoose';
import { z } from 'zod';
import { AppError } from '../../common/errors';
import { objectId, type Actor } from '../../common/query';
import { googleMapsUrl, googleStaticMapImage } from '../allocation/allocation.maps';
import { addressOf, type RouteSite } from '../allocation/allocation.route';
import { clientNameOf } from '../clients/clientDetails';
import { requireProject, roadPath } from '../costing/costing.service';
import { discardStoredFiles, storeEmbeddedFile, uploadFiles } from '../files/file.service';
import { Site } from '../sites/site.model';
import { User } from '../users/user.model';
import { Vendor } from './vendor.model';
import { VendorPrice } from './vendorPrice.model';
import { pricesOfZohoVendors, priceHistoryOfZohoVendor } from './vendorPrice.service';
import { VendorRateApproval } from './vendorRateApproval.model';
import { companyRates } from './vendorRateApproval.service';
import { renderRateReportPdf, type RateReportArea, type RateReportInput } from './vendorRateReport.pdf';
import { VendorRateReport } from './vendorRateReport.model';

const point = z.object({ lat: z.coerce.number().min(-90).max(90), lng: z.coerce.number().min(-180).max(180) });

export const rateReportBody = z.object({
  /** Made from a route of a project: the area's shops, their cost and the road route are added. */
  project: z
    .object({
      id: objectId,
      areaName: z.string().trim().min(1).max(120),
      /** The shops of this area (they are the ones priced). */
      siteIds: z.array(objectId).min(1).max(2000),
      /** The shops of the whole run in visiting order (a shared trip covers more than one area). */
      routeSiteIds: z.array(objectId).min(1).max(2000).optional(),
      origin: point.extend({ name: z.string().trim().max(120).optional() }).optional(),
      /** The far-distance (travelling) price is on for this area. */
      far: z.boolean().optional(),
    })
    .optional(),
});
export type RateReportBody = z.infer<typeof rateReportBody>;

/** Google Maps opens about ten places in one link, so a long route is given in parts. */
const STOPS_PER_LINK = 9;

async function areaOf(body: NonNullable<RateReportBody['project']>): Promise<RateReportArea> {
  const project = await requireProject(body.id);
  const routeIds = body.routeSiteIds?.length ? body.routeSiteIds : body.siteIds;
  const ids = [...new Set([...body.siteIds, ...routeIds])];
  const rows = await Site.find({ project: body.id, deletedAt: null, _id: { $in: ids } }).select('seq siteCode shopName dealerName district location address1 address2 address3 pincode lat lng').lean();
  const byId = new Map(rows.map((r) => [String(r._id), r]));
  const shops = new Set(body.siteIds.filter((id) => byId.has(id))).size;
  if (!shops) throw AppError.badRequest('These shops are not in this project');
  const ordered = routeIds.flatMap((id) => { const s = byId.get(id); return s ? [s] : []; });
  const located = ordered.filter((s) => s.lat != null && s.lng != null);
  const origin = body.origin ?? (project.originLat != null && project.originLng != null ? { lat: project.originLat, lng: project.originLng } : null);

  // The same road route the planner map shows (kept for an hour, so this is usually no new Google call).
  let road: Awaited<ReturnType<typeof roadPath>> | null = null;
  let note: string | null = null;
  if (!origin) note = 'The start point is not set.';
  else if (!located.length) note = 'None of these shops has a map position yet.';
  else {
    try {
      // The road service takes 300 shops at most; a longer run is drawn for its first 300 (the links still cover every shop).
      road = await roadPath(body.id, { siteIds: located.slice(0, 300).map((s) => String(s._id)), origin: { lat: origin.lat, lng: origin.lng } });
      if (!road.ok) note = `Road distance is not available: ${road.issue}.`;
    } catch (e) {
      note = e instanceof Error ? e.message : 'Road distance is not available.';
    }
  }
  const ok = road?.ok ? road : null;
  const points = located.map((s) => ({ lat: s.lat as number, lng: s.lng as number }));
  const links: { label: string; url: string }[] = [];
  if (origin && points.length) {
    const parts = Math.ceil(points.length / STOPS_PER_LINK);
    for (let p = 0; p < parts; p++) {
      const from = p * STOPS_PER_LINK;
      const chunk = points.slice(from, from + STOPS_PER_LINK);
      // Each part starts where the one before ended; the last one comes back to the start point.
      const start = p === 0 ? origin : points[from - 1]!;
      const url = p === parts - 1 ? googleMapsUrl(start, chunk, origin) : googleMapsUrl(start, chunk.slice(0, -1), chunk[chunk.length - 1]!);
      links.push({ label: parts === 1 ? 'Open this route in Google Maps' : `Open in Google Maps: part ${p + 1} of ${parts} (shops ${from + 1}-${from + chunk.length})`, url });
    }
  }
  const stop = (s: (typeof rows)[number] | undefined) => (s ? { name: s.shopName || s.dealerName || s.siteCode || 'Shop', address: addressOf({ ...s, shopName: '', dealerName: '' } as unknown as RouteSite) } : null);
  const path = ok?.path ?? [];
  return {
    projectCode: project.code,
    clientName: (await clientNameOf(project)) ?? '',
    areaName: body.areaName,
    shops,
    field: body.far ? 'farRatePerShop' : 'ratePerShop',
    route: {
      km: ok?.km ?? null,
      minutes: ok?.minutes ?? null,
      note,
      startName: body.origin?.name || project.originName || 'Start point',
      startAddress: ok?.originAddress ?? '',
      first: stop(ordered[0]),
      last: stop(ordered[ordered.length - 1]),
      stops: ordered.length,
      links,
      image: path.length ? await googleStaticMapImage({ origin: origin ?? null, stops: points, path }) : null,
      path,
      points: points.map((p) => [p.lat, p.lng]),
      origin: origin ? [origin.lat, origin.lng] : null,
    },
  };
}

/**
 * Makes the rate report PDF of one vendor as it stands now (every change up to the latest edit), keeps a copy in storage
 * (local or Spaces, as STORAGE_TYPE says; always private) and returns the file. It only reads the costs and the approvals:
 * nothing about them is changed. An amount still waiting is shown as requested, and the saved amount as the one in use.
 */
export async function createRateReport(contactId: string, body: RateReportBody, actor: Actor) {
  const [history, prices, company, vendor, typed, asked, user] = await Promise.all([
    priceHistoryOfZohoVendor(contactId),
    pricesOfZohoVendors([contactId]),
    companyRates(),
    Vendor.findOne({ zohoContactId: contactId, deletedAt: null }).select('name').lean(),
    VendorPrice.findOne({ zohoContactId: contactId }).select('name').lean(),
    VendorRateApproval.findOne({ zohoContactId: contactId }).sort({ createdAt: -1 }).select('vendorName').lean(),
    User.findById(actor.id).select('name').lean(),
  ]);
  const price = prices.get(contactId);
  const pending = price?.pending ?? null;
  if (!history.changes.length && !history.requests.length && price?.ratePerShop == null && !pending) throw AppError.conflict('No cost has been added for this vendor yet');
  const vendorName = vendor?.name ?? typed?.name ?? asked?.vendorName ?? 'Vendor';
  const now = new Date();
  const reportNo = `RR-${randomBytes(4).toString('hex').toUpperCase()}`;

  const input: RateReportInput = {
    reportNo,
    vendorName,
    generatedAt: now,
    generatedBy: user?.name ?? 'User',
    price: { inUse: price?.ratePerShop ?? null, requested: pending?.ratePerShop ?? null, company: company.ratePerShop },
    far: { inUse: price?.farRatePerShop ?? null, requested: pending?.farRatePerShop ?? null, company: company.farRatePerShop },
    pending: pending ? { requestId: pending.requestId, at: pending.requestedAt ?? null } : null,
    changes: history.changes,
    requests: history.requests,
    area: body.project ? await areaOf(body.project) : null,
  };
  const buffer = await renderRateReportPdf(input);
  const fileName = `Rate_Report_${vendorName.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'Vendor'}_${reportNo}.pdf`;
  const file = { originalname: fileName, buffer, mimetype: 'application/pdf', size: buffer.length };

  if (body.project) {
    await uploadFiles(body.project.id, 'OPS_VENDOR_RATE_REPORT', [file], actor);
  } else {
    const _id = new Types.ObjectId();
    const stored = await storeEmbeddedFile({ category: 'VENDOR_RATE_REPORT', clientName: vendorName, folderKey: contactId, file, actor, owner: { entity: 'Vendor', id: vendor?._id ?? _id } });
    try {
      await VendorRateReport.create({ _id, reportNo, zohoContactId: contactId, vendorName, file: stored as never, createdBy: actor.id });
    } catch (e) {
      await discardStoredFiles([stored]);
      throw e;
    }
  }
  return { buffer, fileName };
}
