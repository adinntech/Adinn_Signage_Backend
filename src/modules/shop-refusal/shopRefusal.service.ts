import path from 'node:path';
import { Types } from 'mongoose';
import { z } from 'zod';
import { AppError } from '../../common/errors';
import { assertProjectAccess } from '../../common/project-access';
import type { Actor } from '../../common/query';
import { haversineKm } from '../allocation/allocation.geo';
import { recordAudit } from '../audit/audit.service';
import { clientNameOf } from '../clients/clientDetails';
import { calculateLeg } from '../costing/costing.calc';
import { CostPlan } from '../costing/costing.model';
import { discardStoredFiles, storeEmbeddedFile, type UploadedFile } from '../files/file.service';
import { getStorageFor, type StorageType } from '../files/storage';
import type { StoredFile } from '../files/storedFile.schema';
import { notify } from '../notifications/notification.service';
import { ProjectLifecycle } from '../project-lifecycle/lifecycle.model';
import { assertSessionForWrite, claimUnassignedSite, sessionStatus } from '../project-lifecycle/lifecycle.gate';
import { Project } from '../projects/project.model';
import { CLOSED_PROJECT, assertCanSeeProject, assertProjectOpen, nameMap, oid, shopDisplayName, siteLabel, stageRecipients } from '../recce-review/recceReview.common';
import { mySite } from '../recce-review/recceReview.field';
import { CATEGORY_LABEL, RecceSubmission } from '../recce-review/recceReview.model';
import { presentShopUnits } from '../recce-review/recceReview.units';
import { assignmentKeyOf, contactStateOf, effectiveStatus, reopenContact } from '../shop-contact/shopContact.service';
import { Site } from '../sites/site.model';
import { Vendor } from '../vendors/vendor.model';
import { routingOf } from '../mailSettings/mailRouting.service';
import { VendorPaymentRequest } from '../vendor-payments/vendorPayment.model';
import { ACTIVE_REFUSAL, REFUSAL_PERCENT, REFUSAL_REASON_CODES, REFUSAL_REASONS, ShopRefusal, type RefusalStatus } from './shopRefusal.model';

/* ------------------------------------------------------------------ rules */

export const MAX_VOICE = 3;
const VOICE_EXT = new Set(['.m4a', '.aac', '.mp3', '.ogg', '.wav', '.webm']);
const PHOTO_EXT = new Set(['.jpg', '.jpeg', '.png']);
/** The GPS fix must be read for the photo: at most this far apart (the phone reads the fix just before the shutter). */
export const MAX_GPS_PHOTO_GAP_MS = 5 * 60 * 1000;
/** An offline phone may send the proof later, but not a photo older than this. */
export const MAX_PHOTO_AGE_MS = 24 * 3600 * 1000;
/** Allowed phone clock drift. */
const CLOCK_SKEW_MS = 2 * 60 * 1000;
/** Same accuracy rule the recce photos and the project Start already use (flags only, never a geofence). */
const UNVERIFIED_M = 50;
const WEAK_M = 200;
export const REVIEW_ROLES = ['OPERATIONS', 'RECCE_COORDINATOR', 'CLIENT_SERVICING', 'SUPER_ADMIN'];
/** The in-house bills / vendor money screens of Recce Tracking (same reviewers as the in-house bills). */
export const MONEY_ROLES = ['OPERATIONS', 'RECCE_COORDINATOR', 'SUPER_ADMIN'];

const reasonText = z.string().trim().min(5, 'Give the reason (at least 5 characters)').max(500, 'The reason is too long');

/** The JSON part (`meta`) of `POST /recce/shops/:siteId/refusal`. Unknown keys are refused. */
export const refusalMeta = z
  .object({
    idempotencyKey: z.string().trim().min(8).max(100),
    reasonCode: z.enum(REFUSAL_REASON_CODES, { error: 'Choose the reason' }),
    remarks: z.string().trim().max(1000, 'Remarks are too long').default(''),
    photo: z
      .object({
        lat: z.number().min(-90).max(90),
        lng: z.number().min(-180).max(180),
        accuracy: z.number().positive().max(100000),
        gpsAt: z.coerce.date(),
        capturedAt: z.coerce.date(),
        source: z.literal('CAMERA'),
      })
      .strict(),
  })
  .strict();
export type RefusalMeta = z.infer<typeof refusalMeta>;

export function parseMeta(raw: unknown): RefusalMeta {
  let v: unknown = raw;
  if (typeof raw === 'string') {
    try {
      v = JSON.parse(raw);
    } catch {
      throw AppError.badRequest('meta must be JSON');
    }
  }
  return refusalMeta.parse(v);
}

export const decisionBody = z.object({ expectedRev: z.number().int().min(0), comment: z.string().trim().max(500).optional() }).strict();
export const rejectBody = z.object({ expectedRev: z.number().int().min(0), reason: reasonText }).strict();
export const revertBody = z.object({ expectedRev: z.number().int().min(0), reason: reasonText, confirm: z.literal(true, { error: 'Confirm the revert' }) }).strict();
export const listQuery = z.object({ status: z.enum(['PENDING_REVIEW', 'APPROVED', 'REJECTED', 'REVERTED']).optional() }).strict();

const stale = () => new AppError(409, 'STALE_REFUSAL', 'This refusal was changed by someone else. Reload it and try again.');
const gpsError = (m: string) => new AppError(422, 'GPS_REQUIRED', m);

/* ------------------------------------------------------------------ types */

type SiteLean = { _id: Types.ObjectId; project: Types.ObjectId; channel?: string | null; vendor?: Types.ObjectId | null; assignedTo?: Types.ObjectId | null; lat?: number | null; lng?: number | null; shopName?: string | null; dealerName?: string | null; siteCode?: string | null };
type RefusalLean = any; // lean document of ShopRefusal (shape in the model)

/* ------------------------------------------------------------------ vendor rate (authoritative: the project's cost plan) */

export type ShopRate = { ratePaise: number; legKey: string; vendor: string; negotiated: boolean; far: boolean; plan: Types.ObjectId };

/**
 * Per-shop vendor rate of a project, from the cost plan the shops were allocated with: the area (leg) the shop belongs to, priced for
 * that leg's vendor exactly as the plan prices it (negotiated rate, else the vendor's card, else the plan's company rate). A shop whose
 * leg is not a vendor leg, or whose vendor differs from the leg's vendor, has no authoritative rate (never guessed, never hard-coded).
 */
export async function vendorRatesFor(projectId: string | Types.ObjectId): Promise<Map<string, ShopRate>> {
  const out = new Map<string, ShopRate>();
  const plan = await CostPlan.findOne({ project: projectId }).lean();
  if (!plan) return out;
  const { legShopFilter, legInput, ratesOf } = await import('../costing/costing.service.js');
  const rates = ratesOf(plan.rates as never);
  for (const leg of (plan.legs ?? []) as any[]) {
    if (leg.channel !== 'VENDOR' || !leg.vendor) continue;
    const calc = calculateLeg(legInput(leg), rates);
    const ratePaise = Math.round(calc.vendor.perShopRate * 100);
    if (!(ratePaise > 0)) continue;
    const sites = await Site.find({ ...legShopFilter(String(projectId), leg), channel: 'VENDOR' }).select('_id vendor').lean();
    for (const s of sites) {
      if (String(s.vendor ?? '') !== String(leg.vendor) || out.has(String(s._id))) continue;
      out.set(String(s._id), { ratePaise, legKey: leg.key, vendor: String(leg.vendor), negotiated: calc.vendor.negotiated, far: calc.vendor.far, plan: plan._id });
    }
  }
  return out;
}

/** 50% of the shop's authoritative rate, frozen at approval (paise). */
async function entitlementFor(r: RefusalLean) {
  if (r.channel !== 'VENDOR') return { status: 'NOT_APPLICABLE', percent: REFUSAL_PERCENT, ratePaise: null, amountPaise: null, source: null, computedAt: new Date(), withdrawnAt: null };
  const rate = (await vendorRatesFor(r.project)).get(String(r.site));
  if (!rate || rate.vendor !== String(r.vendor ?? '')) return { status: 'RATE_UNAVAILABLE', percent: REFUSAL_PERCENT, ratePaise: null, amountPaise: null, source: null, computedAt: new Date(), withdrawnAt: null };
  return {
    status: 'ELIGIBLE', percent: REFUSAL_PERCENT, ratePaise: rate.ratePaise, amountPaise: Math.round((rate.ratePaise * REFUSAL_PERCENT) / 100),
    source: { plan: rate.plan, legKey: rate.legKey, vendor: oid(rate.vendor), negotiated: rate.negotiated, far: rate.far }, computedAt: new Date(), withdrawnAt: null,
  };
}

/* ------------------------------------------------------------------ presenting */

const fileMeta = (f?: StoredFile | null) => (f ? { id: String(f.fileId), name: f.name ?? 'file', size: f.size ?? 0, mimeType: f.mimeType ?? 'application/octet-stream' } : null);

async function presentMany(list: RefusalLean[], opts: { finance: boolean }) {
  const ids = list.flatMap((r) => [r.assignee, r.createdBy, r.approval?.user, r.rejection?.user, r.revert?.user, ...(r.events ?? []).map((e: any) => e.by)]).filter(Boolean);
  const names = await nameMap(ids);
  const nm = (id: unknown) => (id ? (names.get(String(id)) ?? null) : null);
  const actorOut = (a: any) => (a?.user ? { by: nm(a.user), role: a.role ?? null, at: a.at ?? null, note: a.note ?? null } : null);
  return list.map((r) => ({
    id: String(r._id), siteId: String(r.site), projectId: String(r.project), submissionId: r.submission ? String(r.submission) : null,
    status: r.status as RefusalStatus, rev: r.rev ?? 0, channel: r.channel, assignee: nm(r.assignee), submittedBy: nm(r.createdBy), submittedAt: r.createdAt,
    reasonCode: r.reasonCode, reasonLabel: r.reasonLabel, remarks: r.remarks ?? '',
    photo: fileMeta(r.photo), voice: (r.voice ?? []).map(fileMeta),
    gps: { lat: r.gps?.lat ?? null, lng: r.gps?.lng ?? null, accuracy: r.gps?.accuracy ?? null, gpsAt: r.gps?.gpsAt ?? null },
    photoCapturedAt: r.photoCapturedAt, receivedAt: r.receivedAt, photoSource: r.photoSource ?? 'CAMERA',
    shopLocation: r.shopLocation?.lat != null ? { lat: r.shopLocation.lat, lng: r.shopLocation.lng } : null, distanceM: r.distanceM ?? null, flags: r.flags ?? [],
    contact: { attemptId: r.contactAttempt ? String(r.contactAttempt) : null, cycle: r.contactCycle ?? 0, confirmedAt: r.contactConfirmedAt ?? null },
    sessionId: r.session ? String(r.session) : null,
    approval: actorOut(r.approval), rejection: actorOut(r.rejection),
    revert: r.revert?.user ? { by: nm(r.revert.user), role: r.revert.role ?? null, at: r.revert.at ?? null, reason: r.revert.reason ?? '', previousStatus: r.revert.previousStatus ?? null, ...(opts.finance ? { previousEntitlement: r.revert.previousEntitlement ?? null } : {}) } : null,
    ...(opts.finance ? { entitlement: { status: r.entitlement?.status ?? 'NONE', percent: r.entitlement?.percent ?? REFUSAL_PERCENT, ratePaise: r.entitlement?.ratePaise ?? null, amountPaise: r.entitlement?.amountPaise ?? null, computedAt: r.entitlement?.computedAt ?? null, withdrawnAt: r.entitlement?.withdrawnAt ?? null } } : {}),
    events: (r.events ?? []).map((e: any) => ({ at: e.at, kind: e.kind, from: e.from ?? null, to: e.to ?? null, by: nm(e.by), role: e.role ?? null, note: e.note ?? null })),
  }));
}

/** The key of the board seeded from the BD shop list when the recce starts (not media the person added). */
const SEED_KEY = 'm1';
/** A claim / write marker older than this is a crashed request and is ignored. */
export const GUARD_MS = 60_000;
/** Current ACTIVE media types of the shop (stored boards, the BD-list seed excluded). Derived each time: deleting them all makes it 0 again. */
export function activeMediaCount(sub: { mediaItems?: unknown[] | null } | null | undefined) {
  return (sub?.mediaItems ?? []).filter((i) => (i as { mediaKey?: string }).mediaKey !== SEED_KEY).length;
}

/**
 * The `refusal` block of a shop for the phone (detail and list row). Derived from the stored refusals and the shop's state; the phone
 * shows the "Shop Refused" action only when `canRefuse` is true, and the server re-checks every condition on submit anyway.
 */
export function refusalBlock(latest: RefusalLean | null, ctx: { contactConfirmed: boolean; sessionActive: boolean; projectClosed: boolean; sub: { status: string; currentVersion?: number | null; mediaItems?: unknown[] | null } | null }) {
  const status: RefusalStatus | null = latest?.status ?? null;
  const active = !!status && (ACTIVE_REFUSAL as string[]).includes(status);
  const subOk = !ctx.sub || (ctx.sub.status === 'IN_PROGRESS' && (ctx.sub.currentVersion ?? 0) === 0);
  const blockedReason = active ? 'REFUSAL_ACTIVE' : ctx.projectClosed ? 'PROJECT_CLOSED' : !ctx.sessionActive ? 'PROJECT_NOT_STARTED' : !ctx.contactConfirmed ? 'CONTACT_NOT_CONFIRMED' : !subOk ? 'RECCE_SUBMITTED' : activeMediaCount(ctx.sub) > 0 ? 'MEDIA_ADDED' : null;
  return {
    status, active, canRefuse: blockedReason === null, blockedReason, activeMediaCount: activeMediaCount(ctx.sub),
    current: latest
      ? {
          id: String(latest._id), status, reasonCode: latest.reasonCode, reasonLabel: latest.reasonLabel, remarks: latest.remarks ?? '', submittedAt: latest.createdAt,
          decidedAt: latest.approval?.at ?? latest.rejection?.at ?? null, decidedRole: latest.approval?.role ?? latest.rejection?.role ?? null,
          rejectionReason: status === 'REJECTED' ? (latest.rejection?.note ?? null) : null,
        }
      : null,
    /** The last refusal was reverted by a reviewer: the shop is back to normal recce (fresh contact verification first). */
    reopened: status === 'REVERTED' ? { at: latest.revert?.at ?? null, reason: latest.revert?.reason ?? '', role: latest.revert?.role ?? null } : null,
    reasons: REFUSAL_REASONS,
  };
}
export type RefusalBlock = ReturnType<typeof refusalBlock>;

/** Latest refusal per shop (lists). */
export async function latestRefusals(siteIds: (Types.ObjectId | string)[]) {
  const out = new Map<string, RefusalLean>();
  if (!siteIds.length) return out;
  const rows = await ShopRefusal.find({ site: { $in: siteIds } }).sort({ createdAt: -1 }).select('-photo -voice -events').lean();
  for (const r of rows) if (!out.has(String(r.site))) out.set(String(r.site), r);
  return out;
}

/* ------------------------------------------------------------------ field (vendor / in-house) */

async function fieldView(actor: Actor, site: SiteLean) {
  const [list, state, sub, session, project] = await Promise.all([
    ShopRefusal.find({ site: site._id }).sort({ createdAt: -1 }).lean(),
    contactStateOf(site._id),
    RecceSubmission.findOne({ site: site._id }).select('status currentVersion mediaItems.mediaKey').lean(),
    sessionStatus(actor.id, site as never),
    Project.findById(site.project).select('status').lean(),
  ]);
  return {
    refusal: refusalBlock(list[0] ?? null, { contactConfirmed: effectiveStatus(site as never, state as never) === 'CONTACT_CONFIRMED', sessionActive: session.active, projectClosed: !project || CLOSED_PROJECT.includes(String(project.status)), sub: sub as never }),
    history: await presentMany(list, { finance: false }),
  };
}

/** `GET /recce/shops/:siteId/refusal`: the action state, the reasons and every refusal of the shop (no money). Own shops only. */
export async function fieldRefusal(actor: Actor, siteId: string) {
  return fieldView(actor, (await mySite(actor, siteId)) as SiteLean);
}

/**
 * Records one refusal with visit proof. Order: own shop, active session, idempotent replay, project open, contact confirmed in the
 * current verification cycle, no active refusal, recce not submitted, GPS / photo rules, files stored, record written (one active per
 * shop is enforced by a unique index, so two phones can never both succeed).
 */
export async function submitRefusal(actor: Actor, siteId: string, meta: RefusalMeta, files: (UploadedFile & { fieldname?: string })[]) {
  let site = (await mySite(actor, siteId)) as SiteLean;
  await assertSessionForWrite(actor, site as never);

  const replay = await ShopRefusal.findOne({ createdBy: oid(actor.id), idempotencyKey: meta.idempotencyKey }).select('site').lean();
  if (replay) {
    if (String(replay.site) !== String(site._id)) throw AppError.conflict('This request key was already used for another shop');
    return { ...(await fieldView(actor, site)), replayed: true };
  }
  await assertProjectOpen(site.project);

  const photos = files.filter((f) => f.fieldname === 'photo');
  const voice = files.filter((f) => f.fieldname === 'voice');
  if (photos.length + voice.length !== files.length) throw AppError.badRequest('Only the visit photo (field "photo") and voice notes (field "voice") can be attached');
  if (photos.length !== 1) throw new AppError(422, 'PHOTO_REQUIRED', 'Take one photo of the shop with the camera as visit proof.');
  if (!PHOTO_EXT.has(path.extname(photos[0]!.originalname).toLowerCase())) throw AppError.badRequest('The visit photo must be a JPG or PNG picture');
  if (voice.length > MAX_VOICE) throw AppError.badRequest(`At most ${MAX_VOICE} voice notes`);
  for (const f of voice) if (!VOICE_EXT.has(path.extname(f.originalname).toLowerCase())) throw AppError.badRequest(`${f.originalname}: this voice note format is not accepted`);
  if (meta.reasonCode === 'OTHER' && meta.remarks.length < 3 && voice.length === 0) throw AppError.badRequest('For "Other", explain the reason in the remarks or add a voice note');

  // Condition 1: a successful contact verification of the current assignee in the current cycle (a reverted shop needs a new one).
  const state: any = await contactStateOf(site._id);
  if (effectiveStatus(site as never, state) !== 'CONTACT_CONFIRMED' || !state?.confirmedAt || !state?.lastAttempt) {
    throw new AppError(409, 'SHOP_CONTACT_VERIFICATION_REQUIRED', 'Call the shop owner and confirm the contact before recording a refusal.');
  }
  if (await ShopRefusal.exists({ site: site._id, active: true })) throw new AppError(409, 'REFUSAL_ALREADY_ACTIVE', 'A refusal for this shop is already waiting for review or approved.');
  const sub = await RecceSubmission.findOne({ site: site._id }).select('status currentVersion').lean();
  if (sub && !(sub.status === 'IN_PROGRESS' && (sub.currentVersion ?? 0) === 0)) {
    throw new AppError(409, 'RECCE_ALREADY_SUBMITTED', 'This shop recce was already submitted. A refusal can only be recorded before the first submission.');
  }

  // Conditions 3-4: the photo carries its own fresh GPS fix.
  const now = Date.now();
  const p = meta.photo;
  if (p.lat === 0 && p.lng === 0) throw gpsError('The photo has no valid location. Turn on location and take the photo again.');
  if (Math.abs(p.capturedAt.getTime() - p.gpsAt.getTime()) > MAX_GPS_PHOTO_GAP_MS) throw gpsError('The location was not read for this photo. Take the photo again.');
  if (p.capturedAt.getTime() > now + CLOCK_SKEW_MS || p.gpsAt.getTime() > now + CLOCK_SKEW_MS) throw gpsError('The photo time is in the future. Check the phone date and time.');
  if (now - p.capturedAt.getTime() > MAX_PHOTO_AGE_MS) throw gpsError('This photo is too old. Take a new photo at the shop.');
  if (p.capturedAt.getTime() < new Date(state.confirmedAt).getTime() - CLOCK_SKEW_MS) throw gpsError('The photo was taken before the shop contact was confirmed. Take a new photo at the shop.');

  // A vendor login refusing an unassigned company shop takes it first (same rule as any other write: Option A, individual ownership).
  await claimUnassignedSite(actor, site as never);
  site = (await Site.findById(site._id).lean()) as SiteLean;

  const flags: string[] = [];
  if (p.accuracy > UNVERIFIED_M) flags.push('GPS_UNVERIFIED');
  if (p.accuracy > WEAK_M) flags.push('GPS_WEAK');
  const hasShop = typeof site.lat === 'number' && typeof site.lng === 'number' && !(site.lat === 0 && site.lng === 0);
  if (!hasShop) flags.push('NO_SHOP_LOCATION');
  const distanceM = hasShop ? Math.round(haversineKm({ lat: site.lat!, lng: site.lng! }, { lat: p.lat, lng: p.lng }) * 1000) : null;

  const project = await Project.findById(site.project).select('code name client clientDetails').lean();
  if (!project) throw AppError.notFound('Project not found');
  const lifecycle = await ProjectLifecycle.findOne({ project: site.project, assignee: oid(actor.id), channel: site.channel as never }).select('activeSession').lean();

  const refusalId = new Types.ObjectId();
  const stored: StoredFile[] = [];
  let photo: StoredFile;
  try {
    const clientName = (await clientNameOf(project as never)) ?? 'Client';
    const owner = { entity: 'ShopRefusal', id: refusalId };
    photo = await storeEmbeddedFile({ category: 'RECCE_REFUSAL_PHOTO', clientName, folderKey: project.code, file: photos[0]!, actor, owner } as never);
    stored.push(photo);
    for (const f of voice) stored.push(await storeEmbeddedFile({ category: 'RECCE_REFUSAL_VOICE_NOTE', clientName, folderKey: project.code, file: f, actor, owner } as never));
  } catch (e) {
    await discardStoredFiles(stored);
    throw e;
  }

  const reason = REFUSAL_REASONS.find((r) => r.code === meta.reasonCode)!;
  const at = new Date();
  // Media-added lock: the claim is one atomic update that succeeds only while no media was ever saved (saveDraft sets the flag first and
  // then looks for this claim / an active refusal, so exactly one of "add media" and "refuse" can win).
  const subId = (sub as { _id?: Types.ObjectId } | null)?._id;
  const mediaBlocked = () => new AppError(409, 'SHOP_REFUSAL_BLOCKED_MEDIA_EXISTS', 'Shop refusal is not allowed while active signage media exists.');
  let claimed = false;
  if (subId) {
    const r = await RecceSubmission.updateOne({ _id: subId, $or: [{ mediaWritingAt: null }, { mediaWritingAt: { $lt: new Date(Date.now() - GUARD_MS) } }], mediaItems: { $not: { $elemMatch: { mediaKey: { $ne: SEED_KEY } } } } }, { $set: { refusalClaimAt: new Date() } });
    if (!r.matchedCount) { await discardStoredFiles(stored); throw mediaBlocked(); }
    claimed = true;
  }
  try {
    await ShopRefusal.create({
      _id: refusalId, project: site.project, site: site._id, submission: (sub as any)?._id ?? null, channel: site.channel === 'VENDOR' ? 'VENDOR' : 'IN_HOUSE',
      vendor: site.channel === 'VENDOR' ? (site.vendor ?? null) : null, assignee: oid(actor.id), assignmentKey: assignmentKeyOf(site as never),
      contactAttempt: state.lastAttempt, contactCycle: state.cycle ?? 0, contactConfirmedAt: state.confirmedAt, session: lifecycle?.activeSession ?? null,
      reasonCode: reason.code, reasonLabel: reason.label, remarks: meta.remarks, voice: stored.slice(1) as never, photo: photo as never,
      gps: { lat: p.lat, lng: p.lng, accuracy: p.accuracy, gpsAt: p.gpsAt }, photoCapturedAt: p.capturedAt, photoSource: p.source,
      shopLocation: hasShop ? { lat: site.lat, lng: site.lng } : null, distanceM, flags, receivedAt: at,
      status: 'PENDING_REVIEW', active: true, rev: 0, entitlement: { status: 'NONE' },
      events: [{ at, kind: 'SUBMITTED', to: 'PENDING_REVIEW', by: oid(actor.id), role: actor.role }],
      idempotencyKey: meta.idempotencyKey, createdBy: oid(actor.id),
    });
  } catch (e) {
    await discardStoredFiles(stored);
    if ((e as { code?: number }).code === 11000) {
      if ((e as { keyPattern?: Record<string, unknown> }).keyPattern?.idempotencyKey) return { ...(await fieldView(actor, site)), replayed: true };
      throw new AppError(409, 'REFUSAL_ALREADY_ACTIVE', 'A refusal for this shop is already waiting for review or approved.');
    }
    throw e;
  } finally {
    if (claimed) await RecceSubmission.updateOne({ _id: subId }, { $unset: { refusalClaimAt: 1 } }).catch(() => undefined);
  }
  // Shops without a submission yet had no claim to take: look again now that the refusal exists (saveDraft does the mirror check).
  const after = await RecceSubmission.findOne({ site: site._id }).select('mediaItems.mediaKey mediaWritingAt').lean();
  const writing = (after as { mediaWritingAt?: Date } | null)?.mediaWritingAt;
  if (activeMediaCount(after as never) > 0 || (writing && Date.now() - +writing < GUARD_MS)) {
    await ShopRefusal.deleteOne({ _id: refusalId });
    await discardStoredFiles(stored);
    throw mediaBlocked();
  }

  await recordAudit({ actor, action: 'SHOP_REFUSAL_SUBMITTED', entity: 'ShopRefusal', entityId: refusalId, project: site.project, reason: reason.label } as never).catch(() => undefined);
  const name = siteLabel(site);
  const who = (await nameMap([actor.id])).get(actor.id) ?? 'Recce person';
  const [ops, cs] = await Promise.all([stageRecipients('OPS', site.project), stageRecipients('CS', site.project)]);
  await notify({
    recipients: [...ops, ...cs], kind: 'ACTIVITY', path: '/recce-tracking', site: site._id, actorId: actor.id, project: { _id: project._id, code: project.code },
    title: 'Shop refusal to verify', body: `${who} recorded that the owner of ${name} refused the board: ${reason.label}. Verify the visit proof.`,
    dedupe: (r) => `shop-refusal:${String(refusalId)}:submitted:${String(r)}`,
  }).catch(() => undefined);
  await chatCard(actor, site, refusalId, 'submitted', 'Shop Refusal Submitted', [{ label: 'Reason', value: reason.label }, { label: 'Status', value: 'Waiting for review' }], 'warning');
  return { ...(await fieldView(actor, site)), replayed: false };
}

/** Streams the visit photo or a voice note of a refusal of this login's own shop. */
export async function fieldFile(actor: Actor, siteId: string, refusalId: string, fileId: string) {
  const site = await mySite(actor, siteId);
  return fileOf({ _id: refusalId, site: site._id }, fileId);
}

async function fileOf(filter: Record<string, unknown>, fileId: string) {
  const r = await ShopRefusal.findOne(filter).select('photo voice').lean<{ photo?: StoredFile; voice?: StoredFile[] }>();
  const f = [r?.photo, ...(r?.voice ?? [])].find((x) => x && String(x.fileId) === fileId);
  if (!f?.key || !f.storage) throw AppError.notFound('File not found');
  return { stream: await getStorageFor(f.storage as StorageType).stream(f.key), mimeType: f.mimeType ?? 'application/octet-stream', size: f.size ?? undefined, name: f.name ?? 'file' };
}

/* ------------------------------------------------------------------ reviewers (Client Servicing OR Recce Operations) */

function assertReviewer(actor: Actor) {
  if (!REVIEW_ROLES.includes(actor.role)) throw AppError.forbidden();
}

/**
 * The project must be one the reviewer may review (Recce Review rule: CS only their own projects) AND one they are scoped to (Operations /
 * Coordinator only the projects assigned to them). Anything else answers "not found", never another project's data.
 */
async function assertReviewAccess(actor: Actor, projectId: Types.ObjectId | string) {
  await assertCanSeeProject(actor, projectId);
  await assertProjectAccess(actor, String(projectId));
}

async function loadForReview(actor: Actor, id: string) {
  assertReviewer(actor);
  const r: RefusalLean = await ShopRefusal.findById(id).lean();
  if (!r) throw AppError.notFound('Refusal not found');
  await assertReviewAccess(actor, r.project);
  return r;
}

async function reviewView(r: RefusalLean, replayed = false) {
  const [p] = await presentMany([r], { finance: true });
  return { ...p!, replayed };
}

/** `GET /recce-review/projects/:projectId/refusals`: every refusal of the project (newest first), with shop names. */
export async function projectRefusals(actor: Actor, projectId: string, q: z.infer<typeof listQuery>) {
  assertReviewer(actor);
  await assertReviewAccess(actor, projectId);
  const list = await ShopRefusal.find({ project: oid(projectId), ...(q.status ? { status: q.status } : {}) }).sort({ createdAt: -1 }).limit(500).lean();
  const sites = new Map((await Site.find({ _id: { $in: list.map((r) => r.site) } }).select('shopName dealerName siteCode').lean()).map((s) => [String(s._id), s]));
  const out = await presentMany(list, { finance: true });
  return { items: out.map((r) => ({ ...r, shop: { id: r.siteId, siteCode: sites.get(r.siteId)?.siteCode ?? '', name: sites.get(r.siteId) ? shopDisplayName(sites.get(r.siteId)!) : null } })) };
}

/** `GET /recce-review/shops/:siteId/refusals`: the refusal review card of one shop (all its refusals, newest first). */
export async function shopRefusals(actor: Actor, siteId: string) {
  assertReviewer(actor);
  const site = await Site.findOne({ _id: siteId, deletedAt: null }).lean();
  if (!site) throw AppError.notFound('Shop not found');
  await assertReviewAccess(actor, site.project);
  const list = await ShopRefusal.find({ site: site._id }).sort({ createdAt: -1 }).lean();
  const vendorName = site.channel === 'VENDOR' && site.vendor ? (((await Vendor.findById(site.vendor).select('name').lean()) as { name?: string } | null)?.name ?? null) : null;
  return {
    shop: { id: String(site._id), siteCode: site.siteCode, name: shopDisplayName(site), channel: site.channel ?? null, vendorName },
    items: await presentMany(list, { finance: true }),
  };
}

export async function reviewFile(actor: Actor, refusalId: string, fileId: string) {
  const r = await loadForReview(actor, refusalId);
  return fileOf({ _id: r._id }, fileId);
}

/** The assigned person(s) of the shop: the login who sent the proof and, if different, the shop's current assignee. */
const fieldRecipients = async (r: RefusalLean) => {
  const site = await Site.findById(r.site).select('assignedTo').lean();
  return [...new Set([String(r.assignee), ...(site?.assignedTo ? [String(site.assignedTo)] : [])])].map(oid);
};

async function chatCard(actor: Actor, site: SiteLean, refusalId: Types.ObjectId | string, step: string, title: string, lines: { label: string; value: string }[], tone: string) {
  try {
    const { postShopMessage } = await import('../connect/connect.service.js');
    await postShopMessage(site.project, site._id, actor, { card: { title, lines: [{ label: 'Shop', value: siteLabel(site) }, ...lines], tone }, eventKey: `shop-refusal:${String(refusalId)}:${step}` });
  } catch {
    // the chat card is a convenience; the refusal record and the notification are the source of truth
  }
}

async function tellField(actor: Actor, r: RefusalLean, step: string, title: string, body: string) {
  const project = await Project.findById(r.project).select('code').lean();
  await notify({
    recipients: await fieldRecipients(r), kind: 'ACTIVITY', site: r.site, actorId: actor.id, project: project ? { _id: project._id, code: project.code } : undefined,
    title, body, dedupe: (to: unknown) => `shop-refusal:${String(r._id)}:${step}:${String(to)}`,
  } as never).catch(() => undefined);
}

/** Approve: visit evidence accepted; the shop counts as resolved and (vendor only) 50% of the shop's rate becomes the refusal entitlement. */
export async function approveRefusal(actor: Actor, id: string, body: z.infer<typeof decisionBody>) {
  const r = await loadForReview(actor, id);
  if (r.status === 'APPROVED') return reviewView(r, true); // the same decision again (second click / second reviewer): nothing changes
  if (r.status !== 'PENDING_REVIEW') throw new AppError(409, 'REFUSAL_NOT_PENDING', `This refusal is ${String(r.status).toLowerCase().replace('_', ' ')} and cannot be approved.`);
  if (body.expectedRev !== r.rev) throw stale();
  if (!r.photo?.key || r.gps?.lat == null || r.gps?.lng == null || !r.photoCapturedAt || !r.contactAttempt || !r.reasonCode) {
    throw new AppError(409, 'EVIDENCE_INCOMPLETE', 'The visit evidence of this refusal is incomplete, so it cannot be approved.');
  }
  await assertProjectOpen(r.project);
  const entitlement = await entitlementFor(r);
  const at = new Date();
  const won = await ShopRefusal.findOneAndUpdate(
    { _id: r._id, rev: r.rev, status: 'PENDING_REVIEW' },
    {
      $set: { status: 'APPROVED', active: true, approval: { user: oid(actor.id), role: actor.role, at, note: body.comment ?? null }, entitlement },
      $inc: { rev: 1 },
      $push: { events: { at, kind: 'APPROVED', from: 'PENDING_REVIEW', to: 'APPROVED', by: oid(actor.id), role: actor.role, note: body.comment ?? null, rev: r.rev + 1 } },
    },
    { new: true },
  ).lean();
  if (!won) {
    const now: RefusalLean = await ShopRefusal.findById(r._id).lean();
    if (now?.status === 'APPROVED') return reviewView(now, true);
    throw stale();
  }
  await recordAudit({ actor, action: 'SHOP_REFUSAL_APPROVED', entity: 'ShopRefusal', entityId: r._id, project: r.project, reason: body.comment ?? r.reasonLabel } as never).catch(() => undefined);
  const site = (await Site.findById(r.site).lean()) as SiteLean;
  await tellField(actor, won, 'approved', 'Shop refusal approved', `The refusal of ${siteLabel(site)} was verified. The shop is closed for recce.`);
  await chatCard(actor, site, r._id, 'approved', 'Shop Refusal Approved', [{ label: 'Reason', value: r.reasonLabel }], 'success');
  await reconcileShop(r, site);
  return reviewView(won);
}

/** Reject: the visit proof is not accepted; the shop goes back to normal recce (the contact stays confirmed), no entitlement. */
export async function rejectRefusal(actor: Actor, id: string, body: z.infer<typeof rejectBody>) {
  const r = await loadForReview(actor, id);
  if (r.status === 'REJECTED') return reviewView(r, true);
  if (r.status !== 'PENDING_REVIEW') throw new AppError(409, 'REFUSAL_NOT_PENDING', `This refusal is ${String(r.status).toLowerCase().replace('_', ' ')} and cannot be rejected.`);
  if (body.expectedRev !== r.rev) throw stale();
  const at = new Date();
  const won = await ShopRefusal.findOneAndUpdate(
    { _id: r._id, rev: r.rev, status: 'PENDING_REVIEW' },
    {
      $set: { status: 'REJECTED', active: false, rejection: { user: oid(actor.id), role: actor.role, at, note: body.reason } },
      $inc: { rev: 1 },
      $push: { events: { at, kind: 'REJECTED', from: 'PENDING_REVIEW', to: 'REJECTED', by: oid(actor.id), role: actor.role, note: body.reason, rev: r.rev + 1 } },
    },
    { new: true },
  ).lean();
  if (!won) {
    const now: RefusalLean = await ShopRefusal.findById(r._id).lean();
    if (now?.status === 'REJECTED') return reviewView(now, true);
    throw stale();
  }
  await recordAudit({ actor, action: 'SHOP_REFUSAL_REJECTED', entity: 'ShopRefusal', entityId: r._id, project: r.project, reason: body.reason } as never).catch(() => undefined);
  const site = (await Site.findById(r.site).lean()) as SiteLean;
  await tellField(actor, won, 'rejected', 'Shop refusal not accepted', `The refusal of ${siteLabel(site)} was not accepted: ${body.reason}. Continue the recce or send a new proof.`);
  await chatCard(actor, site, r._id, 'rejected', 'Shop Refusal Rejected', [{ label: 'Reason', value: body.reason }], 'danger');
  await reconcileShop(r, site);
  return reviewView(won);
}

/**
 * Revert an APPROVED refusal: REVERTED (record, evidence, approval and amounts all kept), the active entitlement withdrawn, the shop
 * reopened for normal recce with a fresh contact verification, and the assignee's project lifecycle recalculated (a completed project
 * reopens). One compare-and-set on `rev`; a second identical request returns the same result and only repeats the idempotent follow-ups.
 */
export async function revertRefusal(actor: Actor, id: string, body: z.infer<typeof revertBody>) {
  const r = await loadForReview(actor, id);
  if (r.status === 'REVERTED') {
    await afterRevert(actor, r);
    return reviewView(r, true);
  }
  if (r.status !== 'APPROVED') throw new AppError(409, 'REFUSAL_NOT_APPROVED', 'Only an approved refusal can be reverted.');
  if (body.expectedRev !== r.rev) throw stale();
  await assertProjectOpen(r.project);
  const at = new Date();
  const previousEntitlement = { status: r.entitlement?.status ?? 'NONE', ratePaise: r.entitlement?.ratePaise ?? null, amountPaise: r.entitlement?.amountPaise ?? null };
  const won = await ShopRefusal.findOneAndUpdate(
    { _id: r._id, rev: r.rev, status: 'APPROVED' },
    {
      $set: {
        status: 'REVERTED', active: false,
        revert: { user: oid(actor.id), role: actor.role, at, reason: body.reason, previousStatus: 'APPROVED', previousEntitlement, rev: r.rev + 1 },
        'entitlement.status': r.channel === 'VENDOR' ? 'WITHDRAWN' : (r.entitlement?.status ?? 'NOT_APPLICABLE'), 'entitlement.withdrawnAt': at,
      },
      $inc: { rev: 1 },
      $push: { events: { at, kind: 'REVERTED', from: 'APPROVED', to: 'REVERTED', by: oid(actor.id), role: actor.role, note: body.reason, rev: r.rev + 1 } },
    },
    { new: true },
  ).lean();
  if (!won) {
    const now: RefusalLean = await ShopRefusal.findById(r._id).lean();
    if (now?.status === 'REVERTED') {
      await afterRevert(actor, now);
      return reviewView(now, true);
    }
    throw stale();
  }
  await recordAudit({ actor, action: 'SHOP_REFUSAL_REVERTED', entity: 'ShopRefusal', entityId: r._id, project: r.project, reason: body.reason } as never).catch(() => undefined);
  await afterRevert(actor, won);
  return reviewView(won);
}

/** Follow-ups of a revert; each is idempotent (contact reopened once per refusal, deduped notification / chat card, lifecycle recalculated). */
async function afterRevert(actor: Actor, r: RefusalLean) {
  const site = (await Site.findById(r.site).lean()) as SiteLean;
  if (!site) return;
  await reopenContact(site as never, r.revert?.reason ?? '', r.revert?.at ?? new Date(), String(r._id));
  await tellField(actor, r, 'reverted', 'Shop Reopened for Recce', 'The previous shop refusal has been reverted. Complete contact verification and proceed with normal Recce.');
  await chatCard(actor, site, r._id, 'reverted', 'Shop Refusal Reverted', [{ label: 'Reason', value: r.revert?.reason ?? '' }, { label: 'Next step', value: 'Fresh contact verification, then normal recce' }], 'warning');
  await reconcileShop(r, site);
}

/** Recalculates the lifecycle of the people the shop belongs to (completion counts and reopening). Never starts or ends a session. */
async function reconcileShop(r: RefusalLean, site: SiteLean) {
  const { reconcileFor } = await import('../project-lifecycle/lifecycle.service.js');
  const people = new Set([String(r.assignee), ...(site?.assignedTo ? [String(site.assignedTo)] : [])]);
  for (const u of people) await reconcileFor(u, String(r.project), r.channel).catch(() => undefined);
}

/* ------------------------------------------------------------------ vendor money (Recce Tracking -> Recce Bills -> Vendor) */

/** Where one vendor shop stands (2026-12-29). A rejected recce is shown as REWORK: the shop goes back to the vendor, never closed. */
export type VendorShopStatus = 'APPROVED' | 'REFUSED' | 'REFUSAL_PENDING' | 'PENDING_APPROVAL' | 'REWORK' | 'NOT_STARTED';
type SubLean = { status?: string; currentVersion?: number; summary?: { units?: number; approved?: number; underReview?: number; rework?: number }; updatedAt?: Date };
type VendorShopRow = {
  siteId: string; siteCode: string; shopName: string; vendorId: string; status: VendorShopStatus;
  boards: { total: number; approved: number; rework: number; pending: number };
  ratePaise: number | null; eligible: number; deduction: number; pending: number; refusalId: string | null; updatedAt: Date | null;
};
function shopStatusOf(refusal: string | undefined, sub: SubLean | undefined): VendorShopStatus {
  if (refusal === 'APPROVED') return 'REFUSED';
  if (refusal === 'PENDING_REVIEW') return 'REFUSAL_PENDING';
  if (!sub) return 'NOT_STARTED';
  if (sub.status === 'APPROVED') return 'APPROVED';
  if (sub.status === 'REWORK_REQUIRED' || sub.status === 'REJECTED' || (sub.summary?.rework ?? 0) > 0 || (sub.status === 'IN_PROGRESS' && (sub.currentVersion ?? 0) > 0)) return 'REWORK';
  if (sub.status === 'SUBMITTED' || sub.status === 'UNDER_REVIEW') return 'PENDING_APPROVAL';
  return 'NOT_STARTED';
}

/**
 * Consolidated vendor amounts of one project, per vendor and in total (paise). Per shop the entitlement is at most 100% of its rate:
 * an approved refusal = its frozen 50% (capped at the current rate), else an APPROVED recce = 100%, else nothing yet (pending work).
 * Never both. 2026-12-30: a vendor unlocks once every one of its shops is completed (approved recce or approved refusal, nothing
 * pending), whatever the project status. "Previously paid" = its payment mails that Accounts answered PAID. Nothing here pays anything.
 */
export async function vendorSummary(actor: Actor, projectId: string, approver = false) {
  // Operation Head / CMD (2026-12-29): the route checks their permission; they see every project, read only.
  if (!approver) {
    if (!MONEY_ROLES.includes(actor.role)) throw AppError.forbidden();
    await assertReviewAccess(actor, projectId);
  }
  const [money, routing] = await Promise.all([vendorMoneyOf(projectId), approver ? null : routingOf('INHOUSE_ALLOWANCE')]);
  // Recce Operations see who the payment mail goes to (read only: the Accounts recipients of In-house Allowance > Mail recipients); Head / CMD never send it.
  return { ...money, paymentMail: routing ? { to: routing.to, cc: routing.cc } : null };
}

/** One vendor payment mail as the screens show it (amounts in paise). */
const paymentView = (r: Record<string, any>) => ({
  id: String(r._id), requestId: r.requestId as string, kind: r.kind as 'FULL' | 'PARTIAL', amountPaise: r.amountPaise as number, status: r.status as string,
  paymentStatus: (r.paymentStatus ?? null) as 'PAID' | 'REJECTED' | 'REVIEW' | null, open: !!r.openKey, to: (r.to ?? []) as string[], cc: (r.cc ?? []) as string[],
  subject: r.subject ?? '', sentAt: r.sentAt ?? null, createdAt: r.createdAt ?? null, sentByName: r.sentByName ?? null, error: r.error ?? null, attempts: r.attempts ?? 1, paidAt: r.paidAt ?? null,
  reply: r.paymentReply ? { from: r.paymentReply.from ?? '', receivedAt: r.paymentReply.receivedAt ?? null, snippet: r.paymentReply.snippet ?? '', reason: r.paymentReply.reason ?? '' } : null,
});
export type VendorPaymentView = ReturnType<typeof paymentView>;

/** The vendor money of one project, without the access check (callers check it). */
async function vendorMoneyOf(projectId: string) {
  const project = await Project.findOne({ _id: projectId, deletedAt: null }).select('code name status').lean();
  if (!project) throw AppError.notFound('Project not found');
  const sites = await Site.find({ project: oid(projectId), deletedAt: null, channel: 'VENDOR' }).select('vendor assignedTo siteCode shopName dealerName').lean();
  const [rates, subs, refusals, payments] = await Promise.all([
    vendorRatesFor(projectId),
    RecceSubmission.find({ site: { $in: sites.map((s) => s._id) } }).select('site status currentVersion summary updatedAt reviews.decision reviews.decidedAt mediaItems.units.reviews.decision mediaItems.units.reviews.decidedAt').lean(),
    ShopRefusal.find({ site: { $in: sites.map((s) => s._id) } }).sort({ createdAt: -1 }).select('-photo -voice').lean(),
    VendorPaymentRequest.find({ project: oid(projectId) }).sort({ createdAt: -1 }).select('-payload -paymentHistory').lean(),
  ]);
  const subBy = new Map(subs.map((s) => [String(s.site), s]));
  const activeBy = new Map<string, RefusalLean>();
  for (const r of refusals) if (r.active && !activeBy.has(String(r.site))) activeBy.set(String(r.site), r);
  const vendorIds = [...new Set(sites.map((s) => String(s.vendor ?? '')).filter(Boolean))];
  const vendorNames = new Map((await Vendor.find({ _id: { $in: vendorIds } }).select('name code').lean()).map((v) => [String(v._id), { name: v.name as string, code: (v as { code?: string }).code ?? null }]));
  const completed = project.status === 'COMPLETED';
  // 2026-12-30: the last approve / reject / revert on any vendor shop (recce board reviews by Ops / CS, refusal decisions): "Last update" of the project.
  let lastDecisionAt = 0;
  const seen = (d: unknown) => { const t = d ? new Date(d as string).getTime() : 0; if (t > lastDecisionAt) lastDecisionAt = t; };
  const DECIDED = ['APPROVED', 'REJECTED', 'REVERTED'];
  for (const s of subs as unknown as Record<string, any>[]) {
    for (const r of s.reviews ?? []) if (DECIDED.includes(r.decision)) seen(r.decidedAt);
    for (const m of s.mediaItems ?? []) for (const u of m.units ?? []) for (const r of u.reviews ?? []) if (DECIDED.includes(r.decision)) seen(r.decidedAt);
  }
  for (const r of refusals) { seen(r.approval?.at); seen(r.rejection?.at); seen(r.revert?.at); }

  type Row = { vendorId: string; name: string; code: string | null; shops: number; rateMissing: number; allocated: number; normalEligible: number; normalShops: number; refusalEligible: number; refusalShops: number; refusalPending: number; refusalDeduction: number; pending: number; pendingShops: number; totalEligible: number; paid: number; payable: number; locked: boolean; requested: number; requests: VendorPaymentView[] };
  const rows = new Map<string, Row>();
  const shops: VendorShopRow[] = [];
  const rowOf = (vid: string) => {
    let row = rows.get(vid);
    if (!row) {
      const v = vendorNames.get(vid);
      row = { vendorId: vid, name: v?.name ?? 'Vendor', code: v?.code ?? null, shops: 0, rateMissing: 0, allocated: 0, normalEligible: 0, normalShops: 0, refusalEligible: 0, refusalShops: 0, refusalPending: 0, refusalDeduction: 0, pending: 0, pendingShops: 0, totalEligible: 0, paid: 0, payable: 0, locked: true, requested: 0, requests: [] };
      rows.set(vid, row);
    }
    return row;
  };
  for (const s of sites) {
    const vid = String(s.vendor ?? '');
    if (!vid) continue;
    const row = rowOf(vid);
    row.shops++;
    const rate = rates.get(String(s._id));
    const ratePaise = rate && rate.vendor === vid ? rate.ratePaise : null;
    if (ratePaise == null) row.rateMissing++;
    else row.allocated += ratePaise;
    const ref = activeBy.get(String(s._id));
    const sub = subBy.get(String(s._id)) as SubLean | undefined;
    const shop: VendorShopRow = {
      siteId: String(s._id), siteCode: s.siteCode ?? '', shopName: shopDisplayName(s) ?? '', vendorId: vid, status: shopStatusOf(ref?.status, sub),
      boards: { total: sub?.summary?.units ?? 0, approved: sub?.summary?.approved ?? 0, rework: sub?.summary?.rework ?? 0, pending: sub?.summary?.underReview ?? 0 },
      ratePaise, eligible: 0, deduction: 0, pending: 0, refusalId: ref ? String(ref._id) : null, updatedAt: (ref?.status === 'APPROVED' ? ref.approval?.at : null) ?? sub?.updatedAt ?? ref?.createdAt ?? null,
    };
    shops.push(shop);
    if (ref?.status === 'APPROVED') {
      // Frozen at approval; capped at today's rate so one shop never exceeds 100%.
      const frozen = ref.entitlement?.status === 'ELIGIBLE' ? (ref.entitlement.amountPaise ?? 0) : 0;
      const amount = ratePaise == null ? frozen : Math.min(frozen, ratePaise);
      row.refusalEligible += amount;
      row.refusalShops++;
      if (ratePaise != null) row.refusalDeduction += ratePaise - amount;
      shop.eligible = amount;
      shop.deduction = ratePaise == null ? 0 : ratePaise - amount;
      continue;
    }
    if (ref?.status === 'PENDING_REVIEW') row.refusalPending++;
    if (!ref && subBy.get(String(s._id))?.status === 'APPROVED' && ratePaise != null) {
      row.normalEligible += ratePaise;
      row.normalShops++;
      shop.eligible = ratePaise;
      continue;
    }
    row.pendingShops++;
    if (ratePaise != null) row.pending += ratePaise;
    shop.pending = ratePaise ?? 0;
  }
  for (const row of rows.values()) {
    row.totalEligible = row.normalEligible + row.refusalEligible;
    const mine = payments.filter((p) => String(p.vendor) === row.vendorId);
    row.requests = mine.map((p) => paymentView(p));
    row.paid = mine.reduce((a, p) => a + (p.paymentStatus === 'PAID' ? p.amountPaise : 0), 0);
    // Waiting for Accounts (sent, not yet PAID / REJECTED): shown, and no second mail until it is answered.
    row.requested = mine.reduce((a, p) => a + (p.openKey && p.status !== 'FAILED' ? p.amountPaise : 0), 0);
    row.locked = row.shops === 0 || row.pendingShops > 0;
    row.payable = row.locked ? 0 : Math.max(0, row.totalEligible - row.paid);
  }
  const vendors = [...rows.values()].sort((a, b) => a.name.localeCompare(b.name));
  const sum = (k: keyof Row) => vendors.reduce((a, v) => a + (v[k] as number), 0);
  const reverted = refusals.filter((r) => r.status === 'REVERTED');
  const revertedNames = await nameMap(reverted.map((r) => r.revert?.user).filter(Boolean));
  const siteBy = new Map(sites.map((s) => [String(s._id), s]));
  return {
    project: { id: projectId, code: project.code, name: project.name, status: project.status, completed },
    lastDecisionAt: lastDecisionAt ? new Date(lastDecisionAt) : null,
    paymentLocked: vendors.every((v) => v.locked),
    paymentNote: vendors.every((v) => v.locked) ? 'Vendor payment is released only after every shop of the vendor is completed.' : null,
    paidSource: 'ACCOUNTS_MAIL',
    totals: {
      vendors: vendors.length, shops: sum('shops'), rateMissing: sum('rateMissing'), allocated: sum('allocated'), normalEligible: sum('normalEligible'), refusalEligible: sum('refusalEligible'),
      refusalShops: sum('refusalShops'), refusalPending: sum('refusalPending'), refusalDeduction: sum('refusalDeduction'), pending: sum('pending'), pendingShops: sum('pendingShops'),
      totalEligible: sum('totalEligible'), paid: sum('paid'), payable: sum('payable'), requested: sum('requested'),
    },
    vendors,
    shops: shops.sort((a, b) => a.siteCode.localeCompare(b.siteCode, undefined, { numeric: true })),
    revertedHistory: reverted.map((r) => {
      const s = siteBy.get(String(r.site));
      return {
        id: String(r._id), siteId: String(r.site), siteCode: s?.siteCode ?? '', shopName: s ? shopDisplayName(s) : null, vendorId: r.vendor ? String(r.vendor) : null,
        vendorName: r.vendor ? (vendorNames.get(String(r.vendor))?.name ?? null) : null, reasonLabel: r.reasonLabel, revertedAt: r.revert?.at ?? null,
        revertedBy: r.revert?.user ? (revertedNames.get(String(r.revert.user)) ?? null) : null, revertedRole: r.revert?.role ?? null, revertReason: r.revert?.reason ?? '',
        previousEntitlementPaise: r.revert?.previousEntitlement?.amountPaise ?? null,
      };
    }),
  };
}

/* ------------------------------------------------------------------ one vendor shop: boards + history (read only, 2026-12-29) */

type HistoryItem = { at: Date | string | null; kind: string; title: string; by: string | null; role: string | null; boards: string[]; note: string; amountPaise: number | null };
const REFUSAL_EVENT: Record<string, string> = { SUBMITTED: 'Refusal submitted', APPROVED: 'Refusal approved', REJECTED: 'Refusal rejected', REVERTED: 'Refusal reverted (shop reopened)' };

/**
 * Recce Tracking -> Recce Bills -> Vendor -> a shop: its boards (status, size, current photos, who approved) and one timeline of the
 * recce versions, Ops / CS decisions and refusal events, oldest first. Same access as the vendor summary.
 */
export async function vendorShopDetail(actor: Actor, projectId: string, siteId: string, approver = false) {
  if (!approver) {
    if (!MONEY_ROLES.includes(actor.role)) throw AppError.forbidden();
    await assertReviewAccess(actor, projectId);
  }
  const site = await Site.findOne({ _id: oid(siteId), project: oid(projectId), deletedAt: null, channel: 'VENDOR' }).select('siteCode shopName dealerName').lean();
  if (!site) throw AppError.notFound('Shop not found');
  const [sub, refusals] = await Promise.all([
    RecceSubmission.findOne({ site: site._id }).lean<Record<string, any>>(),
    ShopRefusal.find({ site: site._id }).sort({ createdAt: 1 }).select('-voice').lean<RefusalLean[]>(),
  ]);
  const boards = sub ? await presentShopUnits(sub) : [];
  const history: HistoryItem[] = [];
  // Recce: one entry per submit and per decision; the boards of the same action at the same minute are put together.
  const grouped = new Map<string, HistoryItem>();
  const add = (h: HistoryItem) => {
    const key = [h.kind, h.by, h.role, h.at ? new Date(h.at).toISOString().slice(0, 16) : '', h.note].join('|');
    const had = grouped.get(key);
    if (had) { had.boards.push(...h.boards); return; }
    grouped.set(key, h);
    history.push(h);
  };
  for (const b of boards as any[]) {
    for (const u of b.units ?? []) {
      const label = `${b.name} ${u.unitId}`;
      for (const v of u.versions ?? []) {
        add({ at: v.submittedAt, kind: v.version > 1 ? 'RESUBMITTED' : 'SUBMITTED', title: v.version > 1 ? `Recce re-submitted (v${v.version})` : 'Recce submitted', by: v.submittedBy, role: 'Vendor', boards: [label], note: '', amountPaise: null });
        for (const r of v.reviews ?? []) {
          if (!['APPROVED', 'REJECTED', 'REVERTED'].includes(r.decision)) continue;
          const reasons = (r.items ?? []).map((i: any) => `${i.categoryLabel ?? (i.kind === 'MEASUREMENT' ? 'Measurement' : 'Photo')}: ${i.reason}`);
          const note = [r.decision === 'REVERTED' ? r.revertReason : null, r.comment, ...reasons].filter(Boolean).join(' · ');
          const title = r.decision === 'APPROVED' ? `Approved by ${r.stageLabel}` : r.decision === 'REVERTED' ? `Approval reverted by ${r.stageLabel}, sent for rework` : `Sent for rework by ${r.stageLabel}`;
          add({ at: r.decidedAt, kind: r.decision === 'APPROVED' ? 'APPROVED' : 'REWORK', title, by: r.reviewer, role: r.stageLabel, boards: [label], note, amountPaise: null });
        }
      }
    }
  }
  const names = await nameMap(refusals.flatMap((r) => (r.events ?? []).map((e: any) => e.by)).filter(Boolean));
  for (const r of refusals) {
    for (const e of r.events ?? []) {
      const note = e.kind === 'SUBMITTED' ? [r.reasonLabel, r.remarks].filter(Boolean).join(' · ') : (e.note ?? '');
      const amount = e.kind === 'APPROVED' ? (r.entitlement?.amountPaise ?? r.revert?.previousEntitlement?.amountPaise ?? null) : e.kind === 'REVERTED' ? (r.revert?.previousEntitlement?.amountPaise ?? null) : null;
      history.push({ at: e.at, kind: `REFUSAL_${e.kind}`, title: REFUSAL_EVENT[e.kind] ?? e.kind, by: e.by ? (names.get(String(e.by)) ?? null) : null, role: e.role ?? null, boards: [], note, amountPaise: amount });
    }
  }
  history.sort((a, b) => (a.at ? +new Date(a.at) : 0) - (b.at ? +new Date(b.at) : 0));
  return {
    site: { id: String(site._id), siteCode: site.siteCode ?? '', shopName: shopDisplayName(site) },
    recce: sub ? { status: sub.status as string, version: (sub.currentVersion as number) ?? 0 } : null,
    boards: (boards as any[]).map((b) => ({
      key: b.key, name: b.name, units: (b.units ?? []).map((u: any) => {
        const cur = (u.versions ?? []).find((v: any) => v.version === u.currentVersion);
        const ok = (cur?.reviews ?? []).find((r: any) => r.decision === 'APPROVED');
        const ids = new Set((cur?.photos ?? []).map(String));
        return {
          unitId: u.unitId, status: u.status, version: u.currentVersion ?? 0, measurement: u.measurement ?? null,
          approvedBy: ok ? { name: ok.reviewer, stage: ok.stageLabel, at: ok.decidedAt } : null,
          photos: (u.photos ?? []).filter((p: any) => ids.has(String(p.id))).map((p: any) => ({ id: p.id, url: p.editedUrl ?? p.url, label: CATEGORY_LABEL[p.category as keyof typeof CATEGORY_LABEL] ?? p.category })),
        };
      }),
    })),
    refusals: refusals.map((r) => ({ id: String(r._id), status: r.status as string, reasonLabel: r.reasonLabel as string, photoFileId: r.photo?.fileId ? String(r.photo.fileId) : null, at: r.createdAt })),
    history,
  };
}

/* ------------------------------------------------------------------ Operation Head / CMD: every project with vendor shops (read only, 2026-12-29) */

/** One row per project that has vendor shops: the vendors, shop counts by status and the money (paise), as the vendor summary shows it. */
export async function vendorProjects() {
  const ids = await Site.distinct('project', { deletedAt: null, channel: 'VENDOR', vendor: { $ne: null } });
  const projects = await Project.find({ _id: { $in: ids }, deletedAt: null }).select('code name status client clientDetails updatedAt').sort({ updatedAt: -1 }).lean();
  const rows: Record<string, unknown>[] = [];
  for (let i = 0; i < projects.length; i += 5) {
    rows.push(...(await Promise.all(projects.slice(i, i + 5).map(async (p) => {
      const [d, client] = await Promise.all([vendorMoneyOf(String(p._id)), clientNameOf(p as never).catch(() => null)]);
      const count = (st: VendorShopStatus[]) => d.shops.filter((x) => st.includes(x.status)).length;
      return {
        projectId: String(p._id), code: p.code ?? '', name: p.name ?? '', client: client ?? '', status: p.status, completed: d.project.completed, locked: d.paymentLocked,
        vendors: d.vendors.map((v) => v.name), shops: d.totals.shops,
        counts: { approved: count(['APPROVED']), refused: count(['REFUSED']), pending: count(['PENDING_APPROVAL', 'REFUSAL_PENDING']), rework: count(['REWORK']), notStarted: count(['NOT_STARTED']) },
        allocated: d.totals.allocated, totalEligible: d.totals.totalEligible, pending: d.totals.pending, refusalDeduction: d.totals.refusalDeduction, paid: d.totals.paid, payable: d.totals.payable, requested: d.totals.requested,
        // 2026-12-30: the last shop approve / reject (user asked), not the project record's own update time.
        updatedAt: d.lastDecisionAt,
      };
    }))));
  }
  return rows;
}
