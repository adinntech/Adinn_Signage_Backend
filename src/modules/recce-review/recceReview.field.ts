import { Types } from 'mongoose';
import { env } from '../../config/env';
import { assertContactConfirmed, contactBlocks } from '../shop-contact/shopContact.service';
import { assertRecceWritable } from '../shop-refusal/shopRefusal.gate';
import { GUARD_MS, activeMediaCount, latestRefusals, refusalBlock } from '../shop-refusal/shopRefusal.service';
import { ShopRefusal } from '../shop-refusal/shopRefusal.model';
import { assertSessionForWrite, claimUnassignedSite, consumeIntents, sessionStatus } from '../project-lifecycle/lifecycle.gate';
import { z } from 'zod';
import { AppError } from '../../common/errors';
import { escapeRegex, objectId, pageMeta, type Actor } from '../../common/query';
import { assertBoardRefs } from '../catalog/catalog.service';
import { postShopMessage } from '../connect/connect.service';
import { discardStoredFiles, eraseStoredFile, storeEmbeddedFile, validateFiles, type UploadedFile } from '../files/file.service';
import type { StoredFile } from '../files/storedFile.schema';
import { notify } from '../notifications/notification.service';
import { Project } from '../projects/project.model';
import { Site } from '../sites/site.model';
import { checkGstForField } from '../vendors/gstPortal.service';
import { User } from '../users/user.model';
import {
  angleNumbers, angleScope, assertProjectOpen, boardEvidence, boardEvidenceProblems, clientNameFor, CLOSED_PROJECT, displayStatus, EDITABLE, FIELD_ROLES, flatItems, getConfig, mergeFieldItems, hasUsableGps, installationPending, isLivePhoto, isValidGstin, logEvent, missingFor, nameMap, oid, presentInstallation, presentPhoto, requiredCategories, reviewPath, roleMap, seedItems, shopDisplayName, shopOverviewMissing, shopOverviewGpsProblem, shownPercent, siteLabel, stageRecipients, timeOf, type Config, type MediaItem,
} from './recceReview.common';
import { correctionCounts, correctionScope, scopeLocksShop, ensureReworkCards, pendingUnitRework, resubmitCorrection, saveCorrectionMeasurement, correctionMeasurementBody, storedItemsOf, unitVersionHistory, syncAfterSubmit } from './recceReview.units';
import { listThread, markThreadRead, parsePost, postThread, unreadCount, type ThreadCtx, type threadQuery } from './recceReview.thread';
import { byPhotoOrder, photoHistory, photoReviews, presentItem, versionHistory, compareVersions, compareQuery } from './recceReview.versions';
import { CATEGORY_LABEL, ELECTRICAL_ACCESS, PHOTO_CATEGORIES, PHOTO_SOURCES, REVIEW_STAGES, TRI_STATES, RecceSubmission, SHOP_OVERVIEW_CATEGORY, STAGE_LABEL, isRenderCategory, type ReviewStage } from './recceReview.model';
import { nestBoards } from './recceReview.boards';

/* ------------------------------------------------ validators ------------------------------------------------ */

export const siteParam = z.object({ siteId: objectId });
export const gstBody = z.object({ gstNumber: z.string().trim().toUpperCase().max(20) });
export const photoParam = siteParam.extend({ photoId: objectId });
const text = (n: number) => z.string().trim().max(n);

/** Limits of the phone-only detail of one board (see boardDetails in the model). Exceeding one is a 422, never a silent cut. */
export const DETAILS_LIMITS = { boardBytes: 64 * 1024, requestBytes: 480 * 1024, depth: 8, string: 500, array: 300, key: /^[A-Za-z0-9_-]{1,80}$/ } as const;
const sizeOf = (v: unknown) => JSON.stringify(v).length;
/** First rule broken by the data (depth, key shape, string and array size), or null. Stops going deeper than the limit, so it cannot overflow the stack. */
function detailsProblem(v: unknown, depth: number): string | null {
  if (typeof v === 'string') return v.length > DETAILS_LIMITS.string ? `A text is longer than ${DETAILS_LIMITS.string} characters` : null;
  if (Array.isArray(v)) {
    if (v.length > DETAILS_LIMITS.array) return `A list has more than ${DETAILS_LIMITS.array} items`;
    if (depth > DETAILS_LIMITS.depth) return `Nested deeper than ${DETAILS_LIMITS.depth} levels`;
    for (const x of v) { const p = detailsProblem(x, depth + 1); if (p) return p; }
    return null;
  }
  if (v && typeof v === 'object') {
    if (depth > DETAILS_LIMITS.depth) return `Nested deeper than ${DETAILS_LIMITS.depth} levels`;
    for (const [k, x] of Object.entries(v)) {
      if (!DETAILS_LIMITS.key.test(k)) return `Key "${k.slice(0, 30)}" is not allowed (letters, digits, _ and - only, 1 to 80 characters)`;
      const p = detailsProblem(x, depth + 1);
      if (p) return p;
    }
  }
  return null;
}
const detailsBody = z
  .object({ v: z.number().int().min(1).max(99), data: z.record(z.string(), z.unknown()) })
  .superRefine((d, ctx) => {
    const problem = detailsProblem(d.data, 1);
    if (problem) return ctx.addIssue({ code: 'custom', path: ['data'], message: problem });
    if (sizeOf(d.data) > DETAILS_LIMITS.boardBytes) ctx.addIssue({ code: 'custom', path: ['data'], message: 'Too much detail for one board (64 KB at most)' });
  });

export const mediaItemBody = z.object({
  key: z.string().trim().min(1).max(20).regex(/^[a-z0-9_-]+$/i),
  name: z.string().trim().min(1).max(80),
  quantity: z.coerce.number().int().min(1).max(999).default(1),
  width: z.coerce.number().min(0).max(100000).optional(),
  height: z.coerce.number().min(0).max(100000).optional(),
  unit: z.enum(['FT', 'IN', 'M', 'CM', 'MM']).default('FT'),
  notes: text(500).optional(),
  // One physical board per item. Each has its own key (max 20 characters); `mediaType` + `seq` make its number ("GSB-01"), unique per shop.
  mediaType: z.string().trim().min(1).max(30).optional(),
  seq: z.coerce.number().int().min(1).max(99).optional(),
  sided: z.enum(['SINGLE', 'DOUBLE']).optional(),
  condition: z.enum(['EXISTING', 'PROPOSED']).optional(),
  position: text(120).optional(),
  installationNotes: text(500).optional(),
  // Per-board installation requirement: the catalog media code, the catalog installation code, and the answers to that board's site questions.
  mediaCode: z.string().trim().regex(/^[A-Z0-9_]{2,30}$/).optional(),
  installationType: z.string().trim().regex(/^[a-z0-9_]{2,40}$/).optional(),
  answers: z
    .record(z.string().regex(/^[a-z0-9_]{1,50}$/), z.union([text(300), z.number(), z.boolean()]))
    .refine((o) => Object.keys(o).length <= 60, 'Too many answers')
    .refine((o) => poleLengthOk(o.pole_length), 'Pole length must be a number greater than zero')
    .optional(),
  /**
   * The pieces of this board (quantity 2 = two units), each with its OWN size, installation, answers and notes (2026-12-05). Optional: a phone
   * that sends none keeps the old behaviour (one unit made of the board's own size). `key` is the phone's permanent id of the unit; photos and
   * the 2D / 3D pictures point at it through `unitKey`.
   */
  units: z
    .array(
      z.object({
        key: z.string().trim().min(1).max(40).regex(/^[a-z0-9_-]+$/i),
        unitNo: z.coerce.number().int().min(1).max(999).optional(),
        width: z.coerce.number().min(0).max(100000).optional(),
        height: z.coerce.number().min(0).max(100000).optional(),
        unit: z.enum(['FT', 'IN', 'M', 'CM', 'MM']).optional(),
        installationType: z.string().trim().regex(/^[a-z0-9_]{2,40}$/).optional(),
        answers: z.array(z.object({ key: z.string().trim().min(1).max(40), question: text(200).optional(), answer: text(500).optional() })).max(60).refine((a) => a.every((x) => x.key !== 'pole_length' || poleLengthOk(x.answer)), 'Pole length must be a number greater than zero').optional(),
        notes: text(500).optional(),
      }),
    )
    .max(100)
    .optional(),
  /** Phone-only data of this board, stored apart from the board (absent = keep what is stored, null = delete it). */
  details: detailsBody.nullable().optional(),
});
/**
 * Site question `pole_length` (single / double pole, 2026-12-31): the total pole length in the board's unit (ft by default). Optional (older
 * phones never send it); when sent it must be a positive number up to 200 (number or numeric text, never letters, zero or a negative).
 */
export const POLE_LENGTH_MESSAGE = 'Pole length must be a number greater than zero';
export function poleLengthOk(v: unknown): boolean {
  if (v === undefined || v === null || v === '') return true;
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d+(\.\d{1,3})?$/.test(v.trim()) ? Number(v.trim()) : NaN;
  return Number.isFinite(n) && n > 0 && n <= 200;
}
/** The unit a photo or a 2D / 3D picture belongs to: the phone's unit key (mediaItems[].units[].key). Optional; absent = the board's first unit. */
const unitKeyRule = z.string().trim().min(1).max(40).regex(/^[a-z0-9_-]+$/i);
const tri = z.enum(TRI_STATES);
const list = (n: number, each: number) => z.array(z.string().trim().min(1).max(each)).max(n);
/** Every field optional: a save only changes the fields it sends. Arrays are replaced as a whole. */
export const installationBody = z.object({
  ladderRequired: tri.optional(), scaffoldingRequired: tri.optional(), craneRequired: tri.optional(), hydraRequired: tri.optional(), manualInstallationPossible: tri.optional(),
  electricalAccess: z.enum(ELECTRICAL_ACCESS).optional(),
  installationHeightFt: z.number().min(0).max(500).nullable().optional(),
  accessRestrictions: list(10, 100).optional(), obstruction: text(300).optional(), roadsideConstraints: text(300).optional(), safetyNotes: text(500).optional(),
  additionalEquipment: list(20, 100).optional(), notes: text(500).optional(),
});
export const draftBody = z.object({ mediaItems: z.array(mediaItemBody).max(12).optional(), notes: text(2000).optional(), installation: installationBody.optional() })
  .refine((b) => b.mediaItems || b.notes !== undefined || b.installation, 'Nothing to save')
  .refine((b) => (b.mediaItems ?? []).reduce((n, i) => n + (i.details ? sizeOf(i.details.data) : 0), 0) <= DETAILS_LIMITS.requestBytes, { message: 'Too much detail in one save (480 KB at most)', path: ['mediaItems'] });
export const photoMeta = z.object({
  clientId: z.string().trim().min(8).max(80).optional(),
  category: z.enum(PHOTO_CATEGORIES),
  mediaKey: z.string().trim().max(20).default(''),
  unitKey: unitKeyRule.optional(),
  caption: text(300).default(''),
  capturedAt: z.coerce.date().optional(),
  lat: z.coerce.number().min(-90).max(90).optional(),
  lng: z.coerce.number().min(-180).max(180).optional(),
  gpsAccuracy: z.coerce.number().min(0).max(100000).optional(),
  source: z.enum(PHOTO_SOURCES).optional(),
  device: text(120).optional(),
  width: z.coerce.number().int().min(1).max(100000).optional(),
  height: z.coerce.number().int().min(1).max(100000).optional(),
  replaces: objectId.optional(),
});
export const photoPatch = z.object({ category: z.enum(PHOTO_CATEGORIES).optional(), mediaKey: z.string().trim().max(20).optional(), unitKey: unitKeyRule.optional(), caption: text(300).optional(), order: z.coerce.number().int().min(0).max(1000).optional() });
export const reorderBody = z.object({ ids: z.array(objectId).min(1).max(100) });
/** Every key at every depth of a mark is a plain word (no "$" or "."), so it is safe to store as a Mongo field name. */
const safeMarkKeys = (v: unknown, depth = 0): boolean => {
  if (depth > 6) return false;
  if (Array.isArray(v)) return v.every((x) => safeMarkKeys(x, depth + 1));
  if (v && typeof v === 'object') return Object.entries(v).every(([k, x]) => /^[A-Za-z0-9_-]{1,40}$/.test(k) && safeMarkKeys(x, depth + 1));
  return true;
};
const MAX_MARKS_BYTES = 256 * 1024;
/**
 * The marks of one photo. The phone sends its own vector shapes (type is any short word: rectangle, freehand, arrow, text ...; color is
 * a string or a number; extra fields such as points / rotation / itemId travel along), the older shape (rect / line / arrow / text / measure
 * with x, y, w, h, x2, y2) stays valid. At most 200 marks and 256 KB in all.
 */
export const annotationBody = z.object({
  annotations: z.array(z.object({
    type: z.string().trim().min(1).max(30),
    x: z.number().optional(), y: z.number().optional(),
    color: z.union([z.string().max(20), z.number()]).optional(),
  }).passthrough()).max(200),
}).refine((b) => JSON.stringify(b.annotations).length <= MAX_MARKS_BYTES, { message: 'The marks of one photo can be at most 256 KB', path: ['annotations'] })
  .refine((b) => safeMarkKeys(b.annotations), { message: 'The marks contain a field name that is not allowed', path: ['annotations'] });
export const removeBody = z.object({ reason: z.string().trim().min(3, 'Give a reason').max(300) });
export const submitBody = z.object({ idempotencyKey: z.string().trim().min(8).max(80), notes: text(2000).optional() });
export const messageBody = z.object({ body: z.string().trim().min(1).max(2000) });
export const myShopsQuery = z.object({
  projectId: objectId.optional(),
  q: z.string().trim().max(100).optional(),
  status: z.string().trim().max(30).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

/* ------------------------------------------------ assignment ------------------------------------------------ */

/** The site filter for the shops this login may work on. A vendor never sees another vendor's shops. */
export async function mineFilter(actor: Actor): Promise<Record<string, unknown>> {
  if (!FIELD_ROLES.includes(actor.role)) throw AppError.forbidden();
  const me = oid(actor.id);
  if (actor.role === 'VENDOR') {
    const u = await User.findOne({ _id: actor.id, role: 'VENDOR', isActive: true, deletedAt: null }).select('vendorId').lean();
    if (!u?.vendorId) throw AppError.forbidden('This login is not linked to a vendor. Ask the office to set it.');
    return { channel: 'VENDOR', vendor: u.vendorId, deletedAt: null, $or: [{ assignedTo: me }, { assignedTo: null }] };
  }
  return { channel: 'IN_HOUSE', assignedTo: me, deletedAt: null };
}

/** What the phone and reviewers see of the shop's sales manager details: text fields and card metadata only (never a storage key or link). */
export function presentSalesManager(sm: { name?: string | null; email?: string | null; phone?: string | null; card?: { name?: string | null; size?: number | null; mimeType?: string | null } | null; updatedAt?: Date | null } | null | undefined) {
  return {
    name: sm?.name ?? '', email: sm?.email ?? '', phone: sm?.phone ?? '',
    card: sm?.card?.name ? { name: sm.card.name, size: sm.card.size ?? 0, mimeType: sm.card.mimeType ?? 'image/jpeg' } : null,
    updatedAt: sm?.updatedAt ?? null,
  };
}

export async function mySite(actor: Actor, siteId: string) {
  const site = await Site.findOne({ ...(await mineFilter(actor)), _id: siteId }).lean();
  if (!site) throw AppError.notFound('Shop not found'); // also what another vendor's shop looks like
  return site;
}

/** A shop of this login for a CHANGE: the project work session must be active (Start pressed), unless the request carries upload intents. */
export async function mySiteWrite(actor: Actor, siteId: string, clientIds?: string[]) {
  const site = await mySite(actor, siteId);
  await assertSessionForWrite(actor, site, clientIds);
  await assertRecceWritable(site); // held by a shop refusal, or reopened and not verified again
  return site;
}

async function projectOf(id: Types.ObjectId) {
  const p = await Project.findOne({ _id: id, deletedAt: null }).select('code name client clientDetails status requirementType targetDate').lean();
  if (!p) throw AppError.notFound('Project not found');
  return p;
}

/** The shop's recce record. Created on first use; if the shop was given to another person since, the change is recorded. */
export async function ensureSubmission(actor: Actor, site: Awaited<ReturnType<typeof mySite>>) {
  const found = await RecceSubmission.findOne({ site: site._id });
  if (found) {
    if (String(found.assignee) !== actor.id) {
      if (!(EDITABLE as string[]).includes(found.status)) throw AppError.conflict('This shop was already submitted by someone else');
      const before = String(found.assignee);
      found.assignee = oid(actor.id);
      await found.save();
      await logEvent(actor, { submission: found._id, project: found.project, site: site._id, type: 'ASSIGNMENT_REASSIGNED', changes: [{ field: 'assignee', oldValue: before, newValue: actor.id }], visibility: 'REVIEW' });
    }
    await claimUnassignedSite(actor, site as never); // a vendor login writing to an unassigned shop of their company takes it (atomic)
    return found;
  }
  // A shop not started yet: the current assignee must have confirmed the shop contact first (shops already started are never blocked).
  await assertContactConfirmed(site as never);
  await claimUnassignedSite(actor, site as never); // a vendor login writing to an unassigned shop of their company takes it (atomic)
  try {
    const created = await RecceSubmission.create({
      project: site.project, site: site._id, assignee: actor.id, channel: site.channel, vendor: site.vendor, mediaItems: mergeFieldItems([], seedItems(site)), startedAt: new Date(),
    });
    await logEvent(actor, { submission: created._id, project: site.project, site: site._id, type: 'SHOP_VISIT_STARTED' });
    return created;
  } catch (e) {
    if ((e as { code?: number }).code === 11000) return (await RecceSubmission.findOne({ site: site._id }))!;
    throw e;
  }
}

export const ROUND_LOCKED = 'This shop is in rework. Only the items the reviewer rejected can be corrected.';

/** Whole-shop writes (draft, GST, sales manager, order, renders, full submit): refused while a rework names exactly what to fix. */
export function assertFullyEditable(sub: { status: string }) {
  assertEditable(sub.status);
  if (scopeLocksShop(sub as never)) throw AppError.conflict(ROUND_LOCKED);
}

export function assertEditable(status: string) {
  if ((EDITABLE as string[]).includes(status)) return;
  const why: Record<string, string> = {
    SUBMITTED: 'This shop is submitted and waiting for review. It cannot be changed now.',
    UNDER_REVIEW: 'This shop is under review. It cannot be changed now.',
    APPROVED: 'This shop is approved and locked. Ask the office to reopen it if it must change.',
    REJECTED: 'This shop was rejected. Ask the office to allow another attempt.',
  };
  throw AppError.conflict(why[status] ?? 'This shop cannot be changed now');
}


/** Statuses a write to a draft photo may match: the normal edit statuses, plus the open review statuses ONLY for a photo that answers a rejected photo. */
const OPEN_REVIEW = ['SUBMITTED', 'UNDER_REVIEW'];
type Scoped = { statuses: string[]; scoped: boolean };
/**
 * Backend gate for the scoped correction. A shop in IN_PROGRESS / REWORK_REQUIRED behaves exactly as before. A shop that is SUBMITTED /
 * UNDER_REVIEW stays locked, except for a photo that replaces a photo a reviewer rejected (derived `correctionScope`, never client input).
 */
export function editGate(sub: { status: string }, replaces?: unknown): Scoped {
  // REWORK_REQUIRED with a named scope behaves like the locked round: only the rejected photos may be answered.
  const round = scopeLocksShop(sub as never);
  if ((EDITABLE as string[]).includes(sub.status) && !round) return { statuses: EDITABLE as string[], scoped: false };
  if ((OPEN_REVIEW.includes(sub.status) || round) && replaces && correctionScope(sub as never)?.photoIds.has(String(replaces))) return { statuses: [...(EDITABLE as string[]), ...OPEN_REVIEW], scoped: true };
  if (round) throw AppError.conflict(ROUND_LOCKED);
  assertEditable(sub.status);
  return { statuses: EDITABLE as string[], scoped: false };
}

/* ------------------------------------------------ lists ------------------------------------------------ */

/** Every shop given to this login, with its recce status and progress. Screens A (projects) and B (shops) are built from this. */
export async function myShops(actor: Actor, q: z.infer<typeof myShopsQuery>) {
  const filter: Record<string, unknown> = { ...(await mineFilter(actor)) };
  if (q.projectId) filter.project = oid(q.projectId);
  const open = await Project.find({ status: { $nin: ['CANCELLED', 'LOSS'] }, deletedAt: null }).select('_id').lean();
  filter.project = q.projectId ? { $in: open.map((p) => p._id).filter((id) => String(id) === q.projectId) } : { $in: open.map((p) => p._id) };
  if (q.q) { const re = new RegExp(escapeRegex(q.q), 'i'); filter.$and = [{ $or: [{ shopName: re }, { dealerName: re }, { siteCode: re }, { district: re }, { location: re }] }]; }
  const sites = await Site.find(filter).select('project siteCode seq shopName dealerName location district address1 address2 address3 pincode mobile contactPerson boardType width height unit quantity remarks assignedTo assignedToAt channel vendor').sort({ project: 1, seq: 1 }).lean();
  const cfg = await getConfig();
  // The photos and rework requests of a shop are inside its own document: one read, only the few fields the list needs.
  const subs = await RecceSubmission.find({ site: { $in: sites.map((s) => s._id) } }).select('site status currentVersion mediaItems.units.currentVersion mediaItems.units.status mediaItems.units.reworks mediaItems.mediaKey mediaItems.key mediaItems.name mediaItems.quantity mediaItems.width mediaItems.height mediaItems.units.unitNo mediaItems.units.unitId mediaItems.units.fieldKey mediaItems.units.key mediaItems.units.measurement mediaItems.units.width mediaItems.units.height photos.category photos.mediaKey photos.state reworks.status').lean();
  const subBy = new Map(subs.map((s) => [String(s.site), s]));
  const reworkBy = new Set(subs.filter((s) => (s.reworks ?? []).some((r) => r.status === 'OPEN')).map((s) => String(s._id)));
  const projects = new Map((await Project.find({ _id: { $in: [...new Set(sites.map((s) => String(s.project)))] } }).select('code name client clientDetails requirementType targetDate status').lean()).map((p) => [String(p._id), p]));
  const clientNames = new Map<string, string | null>();
  for (const p of projects.values()) clientNames.set(String(p._id), await clientNameFor(p));
  const contacts = await contactBlocks(sites as never, new Set(subs.map((s) => String(s.site))));
  const refusals = await latestRefusals(sites.map((s) => s._id));

  let rows = sites.map((s) => {
    const sub = subBy.get(String(s._id)) ?? null;
    const project = projects.get(String(s.project))!;
    const ph = (sub?.photos ?? []).filter(isLivePhoto);
    // const items: MediaItem[] = sub?.mediaItems?.length ? flatItems(sub.mediaItems) : seedItems(s);
    // A started shop shows exactly what is stored (an empty list = every media type removed); only a shop not started yet shows the seed.
    // Stored lines use `mediaKey` (unit record); the app reads `key`, so they always go through flatItems.
    const items = sub ? flatItems(sub.mediaItems as never) : seedItems(s);
    const m = missingFor(cfg, items, ph.map((p) => ({ _id: p._id, category: p.category, mediaKey: p.mediaKey, state: p.state })), project?.requirementType);
    const draftCount = ph.filter((p) => p.state === 'DRAFT').length;
    const status = displayStatus(sub, draftCount, m.missing.length === 0 && boardEvidenceProblems(boardEvidence(items, ph as never)).length === 0);
    return {
      siteId: String(s._id), projectId: String(s.project), projectCode: project?.code ?? '', projectName: project?.name ?? '', client: clientNames.get(String(s.project)) ?? null,
      siteCode: s.siteCode, shopName: shopDisplayName(s), dealerName: s.dealerName ?? null, district: s.district ?? null, location: s.location ?? null,
      address: [s.address1, s.address2, s.address3, s.pincode].filter(Boolean).join(', '), contactPerson: s.contactPerson ?? null, mobile: s.mobile ?? null,
      mediaTypes: items.map((i) => ({ name: i.name, quantity: i.quantity ?? 1 })), assignedAt: s.assignedToAt ?? null, expectedBy: project?.targetDate ?? null,
      status, progress: shownPercent(status, m.percent), photoCount: ph.length, missing: m.missing.length, reworkOpen: reworkBy.has(String(sub?._id)), correction: sub ? correctionCounts(sub as never) : { boards: 0, items: 0 }, version: sub?.currentVersion ?? 0, submissionId: sub ? String(sub._id) : null,
      // Shop contact verification (additive): status, whether it still blocks the recce, latest hold reason.
      contact: contacts.get(String(s._id)) ?? null,
      // Shop refusal (additive): latest refusal status of the shop (PENDING_REVIEW / APPROVED / REJECTED / REVERTED) or null.
      refusal: refusalRow(refusals.get(String(s._id))),
    };
  });
  if (q.status) rows = rows.filter((r) => r.status === q.status);
  const total = rows.length;
  const summary = rows.reduce<Record<string, number>>((a, r) => ({ ...a, [r.status]: (a[r.status] ?? 0) + 1 }), {});
  return { items: rows.slice((q.page - 1) * q.limit, q.page * q.limit), meta: { ...pageMeta(q.page, q.limit, total), summary } };
}

/** The list row's refusal summary (null = never refused). */
const refusalRow = (r: { _id: unknown; status: string; reasonLabel: string } | undefined) => (r ? { id: String(r._id), status: r.status, reasonLabel: r.reasonLabel } : null);

/* ------------------------------------------------ one shop ------------------------------------------------ */

function correctionBlock(sub: unknown) {
  const sc = correctionScope(sub as never);
  if (!sc) return null;
  return { targets: sc.targets.map((t) => ({ reworkId: t.reworkId, mediaKey: t.mediaKey, unitKey: t.unitKey, unitId: t.unitId, stage: t.stage, version: t.version, photos: t.items.map((i) => ({ photoId: i.photoId, category: i.category, reason: i.reason })), fields: t.fields, measurement: t.measurement, draftMeasurement: t.draftMeasurement })) };
}

export async function shopDetail(actor: Actor, siteId: string) {
  const site = await mySite(actor, siteId);
  const [project, cfg, sub, session] = await Promise.all([projectOf(site.project), getConfig(), RecceSubmission.findOne({ site: site._id }).select('+boardDetails').lean(), sessionStatus(actor.id, site)]);
  // const items: MediaItem[] = sub?.mediaItems?.length ? flatItems(sub.mediaItems) : seedItems(site);
  // Stored lines use `mediaKey` (unit record); the app reads `key`, so they always go through flatItems.
  const items: MediaItem[] = sub ? flatItems(sub.mediaItems as never) : seedItems(site);
  const stored = (sub?.boardDetails ?? {}) as Record<string, { v: number; data: unknown; updatedAt: Date } | undefined>;
  const photos = (sub?.photos ?? []).filter(isLivePhoto).sort(byPhotoOrder);
  const [names, roles] = await Promise.all([nameMap(photos.map((p) => p.uploadedBy)), roleMap(photos.map((p) => p.uploadedBy))]);
  const m = missingFor(cfg, items, photos.map((p) => ({ _id: p._id, category: p.category, mediaKey: p.mediaKey, state: p.state })), project.requirementType);
  const draftCount = photos.filter((p) => p.state === 'DRAFT').length;
  const boardRows = boardEvidence(items, photos as never);
  const versions = [...(sub?.versions ?? [])].sort((a, b) => b.version - a.version);
  const reviews = [...(sub?.reviews ?? [])].sort((a, b) => b.versionNo - a.versionNo || a.stage.localeCompare(b.stage));
  const reviewers = await nameMap(reviews.map((r) => r.reviewer));
  // Units a reviewer already sent back while the shop round is still open: shown (read only) so the phone is not stuck on "waiting for approval".
  if (sub) await ensureReworkCards(sub);
  const advisory = sub ? pendingUnitRework(sub as never) : null;
  const reworks = [...(sub?.reworks ?? []), ...(advisory ? [advisory as never] : [])].sort((a, b) => timeOf(b.createdAt) - timeOf(a.createdAt));
  const requestedBy = await nameMap(reworks.map((r) => r.requestedBy));
  const reviewOf = photoReviews(photos, reworks as never, sub?.status, requestedBy);
  const status = displayStatus(sub, draftCount, m.missing.length === 0 && boardEvidenceProblems(boardRows).length === 0);
  const numbers = angleNumbers((sub?.photos ?? []) as never);
  const contact = (await contactBlocks([site as never], new Set(sub ? [String(site._id)] : []))).get(String(site._id)) ?? null;
  const refusal = refusalBlock((await latestRefusals([site._id])).get(String(site._id)) ?? null, {
    contactConfirmed: contact?.status === 'CONTACT_CONFIRMED', sessionActive: session.active, projectClosed: CLOSED_PROJECT.includes(String(project.status)), sub: sub as never,
  });
  const presented = await Promise.all(photos.map(async (p) => ({ ...(await presentPhoto(p as never, names, { withHistory: false, roles, angleNo: numbers.get(String(p._id)) })), review: reviewOf.get(String(p._id))! })));
  return {
    siteId: String(site._id), siteCode: site.siteCode, shopName: shopDisplayName(site), dealerName: site.dealerName ?? null, district: site.district ?? null, contactPerson: site.contactPerson ?? null, mobile: site.mobile ?? null,
    address: [site.address1, site.address2, site.address3, site.pincode].filter(Boolean).join(', '), lat: site.lat ?? null, lng: site.lng ?? null, geoQuality: (site as { geoQuality?: string | null }).geoQuality ?? null, remarks: site.remarks ?? null, salesManager: presentSalesManager(sub?.salesManager as never), gstNumber: sub?.gstNumber ?? '', gstCheck: sub?.gstCheck?.gstin && sub.gstCheck.gstin === sub.gstNumber ? sub.gstCheck : null,
    project: { id: String(project._id), code: project.code, name: project.name, client: await clientNameFor(project), expectedBy: project.targetDate ?? null, closed: CLOSED_PROJECT.includes(String(project.status)) },
    // Derived scope of the rework the phone may correct while the shop is still under review (never client input); `editable` stays as is.
    correction: correctionBlock(sub),
    // Shop contact verification (additive; `editable` keeps its meaning): a shop not started stays locked until the contact is confirmed.
    contact,
    // 2026-12-31 (additive): media types Client Servicing suggested for this shop (master media code + side). Hints only: the phone opens
    // Add Media Type with this media + side; no board exists until the recce person adds it. `added` = a board of this media + side is there.
    suggestedMedia: (((site as { suggestedMedia?: { mediaCode?: string | null; side?: string | null; label?: string | null }[] }).suggestedMedia) ?? []).map((s) => ({
      mediaCode: s.mediaCode ?? null, side: s.side ?? null, label: s.label ?? '',
      added: items.some((i) => !!s.mediaCode && i.mediaCode === s.mediaCode && (!s.side || !i.sided || i.sided === s.side)),
    })),
    // Shop refusal with visit proof (additive): whether "Shop Refused" may be sent, the latest refusal and a revert reopening.
    refusal,
    // Project work session (additive): while it is not active the shop is read only for this login (the backend refuses every change).
    session: { active: session.active, reason: session.reason },
    submissionId: sub ? String(sub._id) : null, status, rawStatus: sub?.status ?? 'NOT_STARTED', editable: session.active && !refusal.active && (!sub || ((EDITABLE as string[]).includes(sub.status) && !scopeLocksShop(sub as never))), version: sub?.currentVersion ?? 0, attempts: sub?.attempts ?? 0,
    // `units` (additive): each physical board's own size / installation / answers, so the phone keeps "Different installations" after a save.
    mediaItems: items.map((i) => ({ ...presentItem(i), ...(i.units?.length ? { units: i.units.map((u) => ({ key: u.key, unitNo: u.unitNo, width: u.width ?? null, height: u.height ?? null, unit: u.unit ?? 'FT', installationType: u.installationType ?? null, answers: u.answers ?? [], notes: u.notes ?? '' })) } : {}), required: requiredCatsOf(cfg, i, project.requirementType), details: stored[i.key] ? { v: stored[i.key]!.v, data: stored[i.key]!.data, updatedAt: stored[i.key]!.updatedAt } : null })), notes: sub?.notes ?? '',
    installation: presentInstallation(sub?.installation as never), installationPending: installationPending(sub?.installation as never),
    categories: PHOTO_CATEGORIES.map((c) => ({ key: c, label: CATEGORY_LABEL[c] })),
    photos: presented,
    // The same photos, grouped under the board they belong to (size, quantity, installation, questions, photos, 2D, 3D together).
    ...nestBoards(items, presented),
    progress: { percent: shownPercent(status, m.percent), required: m.required, done: m.done, missing: m.missing.map((x) => ({ ...x, label: x.category === 'DIMENSIONS' ? 'Width, height and quantity' : CATEGORY_LABEL[x.category as keyof typeof CATEGORY_LABEL] })), boards: boardRows, boardMissing: boardEvidenceProblems(boardRows) },
    versions: versions.map((v) => ({ version: v.version, submittedAt: v.submittedAt, photoCount: v.photos.length })),
    reviews: reviews.map((r) => ({ versionNo: r.versionNo, stage: r.stage, stageLabel: STAGE_LABEL[r.stage as ReviewStage], decision: r.decision, comment: r.comment, reviewer: r.reviewer ? (reviewers.get(String(r.reviewer)) ?? null) : null, decidedAt: r.decidedAt ?? null })),
    reworks: reworks.map((r) => ({ id: String(r._id), versionNo: r.versionNo, stage: r.stage, stageLabel: STAGE_LABEL[r.stage as ReviewStage], kind: r.kind, status: r.status, instructions: r.instructions, requestedBy: requestedBy.get(String(r.requestedBy)) ?? null, requestedAt: r.createdAt, items: r.items.map((i) => ({ id: String(i._id), type: i.type, category: i.category ?? null, categoryLabel: i.category ? CATEGORY_LABEL[i.category as keyof typeof CATEGORY_LABEL] : null, mediaKey: i.mediaKey ?? '', photo: i.photo ? String(i.photo) : null, note: i.note ?? '', rejected: !!i.rejected, section: (i as { section?: string | null }).section ?? null, label: (i as { label?: string | null }).label ?? '', resolved: i.resolved })) })),
    maxPhotos: cfg.maxPhotos,
  };
}
const requiredCatsOf = (cfg: Config, item: MediaItem, rt?: string | null) => missingFor(cfg, [item], [], rt).missing.filter((x) => x.category !== 'DIMENSIONS').map((x) => x.category);

/** The shop thread of one of this login's shops (system cards and replies). Only this shop's thread, nothing else of the channel. */
async function threadCtx(actor: Actor, siteId: string) {
  const site = await mySite(actor, siteId);
  const sub = await RecceSubmission.findOne({ site: site._id }).select('_id assignee mediaItems.mediaKey mediaItems.key reviewers pendingStage').lean();
  return { site, sub, side: 'FIELD' } as ThreadCtx;
}
export const shopThread = async (actor: Actor, siteId: string, q: z.infer<typeof threadQuery>) => listThread(actor, await threadCtx(actor, siteId), q);
export const sendShopMessage = async (actor: Actor, siteId: string, raw: Record<string, unknown> | undefined, file?: UploadedFile) => postThread(actor, await threadCtx(actor, siteId), parsePost(raw), file);
export const shopUnread = async (actor: Actor, siteId: string) => unreadCount(actor, await threadCtx(actor, siteId));
export const shopMarkRead = async (actor: Actor, siteId: string) => markThreadRead(actor, await threadCtx(actor, siteId));

/* ------------------------------------------------ draft: measurements, notes ------------------------------------------------ */

/**
 * Stores the phone-only details of the boards in ONE atomic update (the server stamps the time and the person itself).
 * `details` absent: the stored blob stays; null: it is deleted; an object: it replaces that board's blob. A board that left the list loses its blob.
 * Returns a size note for the audit log (never the blob itself), or null when nothing about details was sent or removed.
 */
async function saveBoardDetails(sub: { _id: Types.ObjectId }, items: z.infer<typeof mediaItemBody>[], keysBefore: string[], actor: Actor) {
  const now = new Date();
  const $set: Record<string, unknown> = {};
  const $unset: Record<string, ''> = {};
  let bytes = 0;
  for (const i of items) {
    if (i.details) { $set[`boardDetails.${i.key}`] = { v: i.details.v, data: i.details.data, updatedAt: now, updatedBy: oid(actor.id) }; bytes += sizeOf(i.details.data); }
    else if (i.details === null) $unset[`boardDetails.${i.key}`] = '';
  }
  const kept = new Set(items.map((i) => i.key));
  for (const k of keysBefore) if (!kept.has(k)) $unset[`boardDetails.${k}`] = '';
  const update: Record<string, unknown> = {};
  if (Object.keys($set).length) update.$set = $set;
  if (Object.keys($unset).length) update.$unset = $unset;
  if (!Object.keys(update).length) return null;
  const res = await RecceSubmission.updateOne({ _id: sub._id, status: { $in: EDITABLE } }, update);
  if (!res.matchedCount) throw AppError.conflict('This shop cannot be changed now');
  return `${Object.keys($set).length} board(s) saved, ${bytes} bytes; ${Object.keys($unset).length} removed`;
}

type UnitRefLine = { key: string; mediaCode?: string | null; units?: { key: string; installationType?: string | null }[] | null };
/**
 * One catalog reference per physical board (unit): the unit's own installation code must be a known, active catalog installation.
 * The media pairing is not repeated per unit (no media code here): the phone offers subtype-only choices (eg Projecting Mount =
 * flange_bracket on GSB / NLB Double Side) that the catalog's per-media list does not hold, and refusing them would break saves that work today.
 */
const unitRefs = (items: UnitRefLine[]) =>
  items.flatMap((i) => (i.units ?? []).map((u) => ({ key: `${i.key}/${u.key}`, mediaCode: null, installationType: u.installationType ?? null })));

/** True when a board line carries a per-board installation: the line's own code ("Same installation") or a unit's ("Different installations"). */
export const hasBoardInstallation = (i: UnitRefLine & { installationType?: string | null }) => !!i.installationType || (i.units ?? []).some((u) => !!u.installationType);

export async function saveDraft(actor: Actor, siteId: string, input: z.infer<typeof draftBody>) {
  const site = await mySiteWrite(actor, siteId);
  await assertProjectOpen(site.project);
  const sub = await ensureSubmission(actor, site);
  assertFullyEditable(sub);
  const raw = await RecceSubmission.findById(sub._id).lean();
  const stored = raw ? storedItemsOf(raw) : [];
  const before = { mediaItems: flatItems(stored), notes: sub.notes };
  const installBefore = presentInstallation(sub.installation as never);
  let droppedPhotos: typeof sub.photos = [] as never;
  if (input.mediaItems) {
    const keys = input.mediaItems.map((i) => i.key);
    if (new Set(keys).size !== keys.length) throw AppError.badRequest('Each media type needs its own key');
    const numbers = input.mediaItems.filter((i) => i.mediaType && i.seq).map((i) => `${i.mediaType!.toLowerCase()}-${i.seq}`);
    if (new Set(numbers).size !== numbers.length) throw AppError.badRequest('Two boards have the same number');
    // The media type / installation of a board must be one the catalog offers (checked only when it changed: an older draft can be saved again as it is).
    await assertBoardRefs(input.mediaItems, before.mediaItems);
    // Each physical board's OWN installation ("Different installations": units[].installationType) must be a catalog installation too.
    await assertBoardRefs(unitRefs(input.mediaItems), unitRefs(before.mediaItems));
    // A removed media type takes its DRAFT photos with it (same save, so they cannot orphan or revive it). Submitted photos belong
    // to an earlier version: such a media type cannot be dropped.
    const lost = new Set(sub.photos.filter((p) => isLivePhoto(p) && p.mediaKey && !keys.includes(p.mediaKey)).map((p) => p.mediaKey as string));
    if (sub.photos.some((p) => p.state === 'SUBMITTED' && lost.has(p.mediaKey as string))) {
      throw AppError.conflict('A media type with submitted photos cannot be removed. Remove its submitted photos (with a reason) first.');
    }
    if (lost.size) {
      droppedPhotos = sub.photos.filter((p) => p.state === 'DRAFT' && lost.has(p.mediaKey as string)) as never;
      sub.set('photos', sub.photos.filter((p) => !(p.state === 'DRAFT' && lost.has(p.mediaKey as string))));
    }
    // `details` never goes into mediaItems (versions, audit and old app builds stay as they were): it is stored apart, below.
    sub.set('mediaItems', mergeFieldItems(stored, input.mediaItems.map(({ details: _details, ...board }) => board) as MediaItem[]));
  }
  if (input.notes !== undefined) sub.notes = input.notes;
  if (input.installation) {
    const patch = Object.fromEntries(Object.entries(input.installation).filter(([, v]) => v !== undefined));
    const merged: Record<string, unknown> = { ...presentInstallation(sub.installation as never), ...patch };
    if (merged.installationHeightFt === null) delete merged.installationHeightFt;
    sub.set('installation', merged);
  }
  // Media vs shop refusal: while this save ADDS the first active media type, a short-lived marker is set, THEN a refusal being recorded
  // (or recorded) is looked for. submitRefusal claims only when no marker / media exists, so exactly one of the two wins. No history is kept.
  const hadActive = activeMediaCount(raw as never) > 0;
  const addsFirst = !hadActive && !!input.mediaItems?.some((i) => i.mediaType || (i as { mediaCode?: string }).mediaCode);
  if (addsFirst) {
    await RecceSubmission.updateOne({ _id: sub._id }, { $set: { mediaWritingAt: new Date() } });
    const fresh = await RecceSubmission.findById(sub._id).select('refusalClaimAt').lean();
    const claimed = fresh?.refusalClaimAt && Date.now() - +fresh.refusalClaimAt < GUARD_MS;
    if (claimed || (await ShopRefusal.exists({ site: site._id, active: true }))) {
      await RecceSubmission.updateOne({ _id: sub._id }, { $unset: { mediaWritingAt: 1 } });
      throw new AppError(409, 'SHOP_REFUSAL_ACTIVE', 'A shop refusal is being recorded for this shop, so media cannot be added now.');
    }
  }
  sub.rev = (sub.rev ?? 0) + 1;
  try {
    await sub.save();
  } finally {
    if (addsFirst) await RecceSubmission.updateOne({ _id: sub._id }, { $unset: { mediaWritingAt: 1 } }).catch(() => undefined);
  }  if (droppedPhotos.length) {
    // A stored file may serve several photos (one view for many angles): erase only files no remaining photo uses.
    const inUse = new Set(sub.photos.flatMap((p) => [(p.original as unknown as StoredFile | undefined)?.key, (p.edited as unknown as StoredFile | undefined)?.key]).filter(Boolean));
    for (const p of droppedPhotos) {
      for (const f of [p.original, p.edited] as unknown as (StoredFile | undefined)[]) if (f?.key && !inUse.has(f.key)) await eraseStoredFile(f, actor, { entity: 'RecceSubmission', id: sub._id });
      await logEvent(actor, { submission: sub._id, project: sub.project, site: site._id, type: 'PHOTO_DELETED', photo: p._id, mediaKey: p.mediaKey ?? undefined, reason: 'Media type removed', changes: [{ field: 'category', oldValue: p.category, newValue: null }] });
    }
  }
  const detailsNote = input.mediaItems ? await saveBoardDetails(sub, input.mediaItems, before.mediaItems.map((i) => i.key), actor) : null;
  // An older unit record (boards) is now part of mediaItems.
  if (input.mediaItems && (raw as { boards?: unknown[] } | null)?.boards) await RecceSubmission.updateOne({ _id: sub._id }, { $unset: { boards: 1 } }, { strict: false });
  // The audit entry never holds the phone-only `details` blob (its size is noted instead).
  const draftBoards = input.mediaItems ? input.mediaItems.map(({ details: _details, ...board }) => board) : before.mediaItems;
  if (input.mediaItems || input.notes !== undefined) await logEvent(actor, { submission: sub._id, project: sub.project, site: site._id, type: input.mediaItems ? 'MEASUREMENT_UPDATED' : 'DRAFT_SAVED', changes: [{ field: 'draft', oldValue: before, newValue: { mediaItems: draftBoards, notes: sub.notes } }, ...(detailsNote ? [{ field: 'boardDetails', oldValue: null, newValue: detailsNote }] : [])] });
  if (input.installation) {
    const after = presentInstallation(sub.installation as never) as Record<string, unknown>;
    const was = installBefore as Record<string, unknown>;
    const changes = Object.keys(after).filter((k) => JSON.stringify(after[k]) !== JSON.stringify(was[k])).map((k) => ({ field: `installation.${k}`, oldValue: was[k], newValue: after[k] }));
    if (changes.length) await logEvent(actor, { submission: sub._id, project: sub.project, site: site._id, type: 'INSTALLATION_UPDATED', changes });
  }
  return shopDetail(actor, siteId);
}

/**
 * The shop's GST number, typed by the recce person (empty clears it). Checked here as well (format and check character), kept with the
 * shop's recce record and asked once of the GST portal; a portal that cannot be reached never blocks: the check is then UNAVAILABLE.
 * Returns what is stored, so the phone shows the same on every device.
 */
export async function saveGst(actor: Actor, siteId: string, input: z.infer<typeof gstBody>) {
  const site = await mySiteWrite(actor, siteId);
  await assertProjectOpen(site.project);
  const sub = await ensureSubmission(actor, site);
  assertFullyEditable(sub);
  const number = input.gstNumber.replace(/\s+/g, '');
  if (number && !isValidGstin(number)) throw AppError.badRequest('Enter a valid GST number (15 characters, correct check character)');
  if (number === (sub.gstNumber ?? '') && (!number || sub.gstCheck?.gstin === number)) return { gstNumber: number, gstCheck: number ? sub.gstCheck ?? null : null };
  let check: Record<string, unknown> | null = null;
  if (number) check = (await checkGstForField(number).catch(() => ({ gstin: number, state: 'UNAVAILABLE', message: 'GST portal could not be reached.', checkedAt: new Date().toISOString() }))) as unknown as Record<string, unknown>;
  const res = await RecceSubmission.updateOne({ _id: sub._id, status: { $in: EDITABLE } }, check ? { $set: { gstNumber: number, gstCheck: check } } : { $set: { gstNumber: '' }, $unset: { gstCheck: 1 } });
  if (!res.matchedCount) throw AppError.conflict('This shop cannot be changed now');
  await logEvent(actor, { submission: sub._id, project: sub.project, site: site._id, type: 'DRAFT_SAVED', changes: [{ field: 'gstNumber', oldValue: sub.gstNumber ?? '', newValue: number }] });
  return { gstNumber: number, gstCheck: check };
}

export async function startVisit(actor: Actor, siteId: string) {
  const site = await mySiteWrite(actor, siteId);
  await assertProjectOpen(site.project);
  await ensureSubmission(actor, site);
  return shopDetail(actor, siteId);
}

/* ------------------------------------------------ photos ------------------------------------------------ */

const R = 6371000;
const metres = (a: { lat: number; lng: number }, b: { lat: number; lng: number }) => {
  const rad = (d: number) => (d * Math.PI) / 180;
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};

/** Device data is never trusted: it is checked here and suspicious values are flagged for the reviewer (the photo is still kept). */
/**
 * Hands out `count` new angle numbers for one (board, angle) scope. The counter only grows (a deleted photo's number is never reused) and is
 * raised to what the shop already holds (older photos have no stored number) before it is advanced, both as atomic updates, so two
 * requests at once can never receive the same number. A request that later fails leaves a gap, never a duplicate.
 */
async function reserveAngleNos(subId: Types.ObjectId, photos: Parameters<typeof angleNumbers>[0], scope: string, count: number): Promise<number[]> {
  const nums = angleNumbers(photos);
  const held = Math.max(0, ...photos.filter((p) => angleScope(p) === scope).map((p) => nums.get(String(p._id)) ?? 0));
  await RecceSubmission.updateOne({ _id: subId }, { $max: { [`angleSeq.${scope}`]: held } });
  const after = await RecceSubmission.findOneAndUpdate({ _id: subId }, { $inc: { [`angleSeq.${scope}`]: count } }, { new: true, projection: { angleSeq: 1 } }).lean();
  const end = Number((after?.angleSeq as Record<string, number> | undefined)?.[scope] ?? count);
  return Array.from({ length: count }, (_, i) => end - count + 1 + i);
}

function flagsFor(m: z.infer<typeof photoMeta>, site: { lat?: number | null; lng?: number | null }, cfg: Config, now: Date) {
  const flags: { code: string; message: string }[] = [];
  if (m.capturedAt) {
    if (m.capturedAt.getTime() > now.getTime() + 5 * 60_000) flags.push({ code: 'TIME_FUTURE', message: 'Capture time is in the future' });
    else if (now.getTime() - m.capturedAt.getTime() > 3 * 24 * 3600_000) flags.push({ code: 'TIME_OLD', message: 'Photo was captured more than 3 days before upload' });
  } else flags.push({ code: 'TIME_MISSING', message: 'No capture time reported by the device' });
  if (m.lat == null || m.lng == null) flags.push({ code: 'GPS_MISSING', message: cfg.requireGps ? 'GPS is required but missing' : 'No GPS location (permission denied or unavailable)' });
  else {
    if (m.lat === 0 && m.lng === 0) flags.push({ code: 'GPS_ZERO', message: 'GPS location is 0,0' });
    if (site.lat != null && site.lng != null && metres({ lat: m.lat, lng: m.lng }, { lat: site.lat, lng: site.lng }) > 1000) flags.push({ code: 'GPS_FAR', message: 'GPS is more than 1 km from the shop location' });
    if (m.gpsAccuracy != null && m.gpsAccuracy > 200) flags.push({ code: 'GPS_WEAK', message: 'GPS accuracy is worse than 200 m' });
  }
  if (m.width && m.height && Math.min(m.width, m.height) < 480) flags.push({ code: 'LOW_RESOLUTION', message: 'Image is very small' });
  return flags;
}

/**
 * Adds draft photos, one metadata object per file (same order). A retry of the same upload is stored once, by `clientId`
 * (a retry or a resumed upload returns the stored photo). The same picture sent for another angle (another `clientId`) is a new
 * photo of its own. All files are checked before any is stored, and stored files are removed again if saving fails.
 */
export async function uploadPhotos(actor: Actor, siteId: string, files: UploadedFile[], metas: z.infer<typeof photoMeta>[]) {
  if (!files.length) throw AppError.badRequest('Attach at least one photo');
  if (files.length !== metas.length) throw AppError.badRequest('Send one metadata object for each photo');
  const site = await mySiteWrite(actor, siteId, metas.map((m) => m.clientId ?? '').filter(Boolean).length === metas.length ? metas.map((m) => m.clientId as string) : undefined);
  await assertProjectOpen(site.project);
  const sub = await ensureSubmission(actor, site);
  // A locked shop accepts only photos that replace a photo a reviewer rejected (every photo of the request must).
  let statuses = EDITABLE as string[];
  let scoped = false;
  if (!(EDITABLE as string[]).includes(sub.status) || scopeLocksShop(sub as never)) {
    if (metas.some((m) => !m.replaces)) assertFullyEditable(sub);
    for (const m of metas) ({ statuses, scoped } = editGate(sub, m.replaces));
  }
  const cfg = await getConfig();
  validateFiles('RECCE_SHOP_PHOTO', files);
  // The photos are part of the shop's one document, so everything below is read from `sub` and written with one atomic update.
  const live = sub.photos.filter((p) => isLivePhoto(p) && !isRenderCategory(p.category)); // the 2D / 3D pictures are not site photos
  const lines = flatItems((await RecceSubmission.findById(sub._id).select('mediaItems').lean())?.mediaItems);
  const keys = new Set(lines.map((i) => i.key));
  /** The board (unit) keys of each line that carries units: a photo may only be tagged with a board of ITS OWN line. */
  const unitsOf = new Map(lines.filter((i) => i.units?.length).map((i) => [i.key, new Set(i.units!.map((u) => u.key))]));
  const known = new Set(sub.photos.map((p) => p.clientId).filter((c): c is string => !!c));
  const fresh = files.map((f, i) => ({ f, m: metas[i]! })).filter((x) => !(x.m.clientId && known.has(x.m.clientId)));
  if (fresh.some((x) => isRenderCategory(x.m.category))) throw AppError.badRequest('Send the 2D drawing and 3D preview through the board render endpoint');
  if (live.length + fresh.length > cfg.maxPhotos) throw AppError.badRequest(`A shop can hold ${cfg.maxPhotos} photos`);
  for (const x of fresh) {
    if (x.m.mediaKey && !keys.has(x.m.mediaKey)) throw AppError.badRequest('Unknown media type for a photo');
    // The shop overview belongs to the shop, never to one board.
    if (x.m.category === SHOP_OVERVIEW_CATEGORY && (x.m.mediaKey || x.m.unitKey)) throw AppError.badRequest('The shop overview photo belongs to the shop, not to a board');
    // Shop overview = location evidence: a real fresh fix within the accuracy policy, else nothing is stored.
    if (x.m.category === SHOP_OVERVIEW_CATEGORY) {
      const gps = shopOverviewGpsProblem(x.m, env.shopOverviewMaxAccuracyM);
      if (gps) throw new AppError(422, gps, gps === 'SHOP_OVERVIEW_LOCATION_MISSING' ? 'The shop overview photo needs its GPS location' : `The shop overview GPS accuracy must be within ${env.shopOverviewMaxAccuracyM} m`, [{ path: 'photos.SHOP_OVERVIEW', message: gps }]);
    }
  }
  // One shop overview per shop: a second one (another media type, two phones, two in one batch) is refused. A retry of the SAME
  // capture (same clientId) never reaches here (filtered above), so it is answered as before and stored once.
  const freshOverviews = fresh.filter((x) => x.m.category === SHOP_OVERVIEW_CATEGORY && !x.m.replaces).length;
  if (freshOverviews && (freshOverviews > 1 || live.some((p) => p.category === SHOP_OVERVIEW_CATEGORY && !p.mediaKey))) {
    throw AppError.conflict('This shop already has a Shop overview photo');
  }
  for (const x of fresh) {
    if (x.m.unitKey && (!x.m.mediaKey || (unitsOf.has(x.m.mediaKey) && !unitsOf.get(x.m.mediaKey)!.has(x.m.unitKey)))) throw AppError.badRequest('Unknown board for a photo');
    // The same picture may be stored for several angles (and boards) of one shop: one good view often serves more than one angle.
    // Only a RETRY of the same upload (same clientId) is stored once; that is handled above, not by comparing content.
    if (x.m.replaces && !sub.photos.some((p) => String(p._id) === String(x.m.replaces) && p.state === 'SUBMITTED')) throw AppError.badRequest('The photo to replace was not found');
    // Any replacement stays on the rejected photo's own board (never moves evidence to another board or unit).
    if (x.m.replaces) { const old = sub.photos.find((p) => String(p._id) === String(x.m.replaces))!; if ((old.mediaKey ?? '') !== (x.m.mediaKey ?? '') || (old.unitKey && x.m.unitKey && old.unitKey !== x.m.unitKey)) throw AppError.conflict('A replacement must stay on the same board as the rejected photo'); }
    if (scoped) {
      // A correction keeps the rejected photo's own place: same board, same angle. Nothing else can be added through this path.
      const old = sub.photos.find((p) => String(p._id) === String(x.m.replaces))!;
      if (old.category !== x.m.category || (old.mediaKey ?? '') !== (x.m.mediaKey ?? '') || (old.unitKey ?? '') !== (x.m.unitKey ?? '')) throw AppError.conflict('A correction must replace the rejected photo on the same board and angle');
    }
  }
  if (!fresh.length) return shopDetail(actor, siteId); // every photo was already stored (a retry): nothing to add
  const project = await projectOf(site.project);
  const clientName = (await clientNameFor(project)) ?? 'Client';
  const now = new Date();
  const base = sub.photos.length;
  // The number of each new photo ("Front view #2"): a replacement keeps the number of the photo it replaces (same slot), a new photo gets the next one.
  const allNums = angleNumbers(sub.photos as never);
  const given = new Map<number, number>();
  const wanted = new Map<string, number[]>();
  fresh.forEach((x, i) => {
    const old = x.m.replaces ? sub.photos.find((p) => String(p._id) === String(x.m.replaces)) : undefined;
    if (old && old.category === x.m.category && (old.mediaKey ?? '') === (x.m.mediaKey ?? '')) { given.set(i, allNums.get(String(old._id)) ?? 1); return; }
    const s = angleScope({ mediaKey: x.m.mediaKey, category: x.m.category });
    wanted.set(s, [...(wanted.get(s) ?? []), i]);
  });
  for (const [scope, idx] of wanted) {
    const nos = await reserveAngleNos(sub._id, sub.photos as never, scope, idx.length);
    idx.forEach((i, k) => given.set(i, nos[k]!));
  }
  const stored: StoredFile[] = [];
  const entries: Record<string, unknown>[] = [];
  try {
    for (const [i, x] of fresh.entries()) {
      const file = await storeEmbeddedFile({ category: 'RECCE_SHOP_PHOTO', clientName, folderKey: `${project.code}_${site.siteCode}`, file: x.f, actor, owner: { entity: 'RecceSubmission', id: sub._id } });
      stored.push(file);
      entries.push({
        _id: new Types.ObjectId(), mediaKey: x.m.mediaKey, ...(x.m.unitKey ? { unitKey: x.m.unitKey } : {}), category: x.m.category, caption: x.m.caption, angleNo: given.get(i), order: base + i, state: 'DRAFT', original: file,
        capturedAt: x.m.capturedAt, lat: x.m.lat, lng: x.m.lng, gpsAccuracy: x.m.gpsAccuracy, source: x.m.source, device: x.m.device, width: x.m.width, height: x.m.height, flags: flagsFor(x.m, site, cfg, now),
        uploadedBy: actor.id, clientId: x.m.clientId, replaces: x.m.replaces, createdAt: now,
      });
    }
    // One atomic push. It only lands while the shop is still open for edits and none of these clientIds was stored in the meantime
    // (the same photo sent twice at once): the second request finds nothing to match and is refused, so a photo is never stored twice.
    const sent = fresh.map((x) => x.m.clientId).filter((c): c is string => !!c);
    const pushed = await RecceSubmission.updateOne({ _id: sub._id, status: { $in: statuses as never }, 'photos.clientId': { $nin: sent } }, { $push: { photos: { $each: entries } } }, { runValidators: true });
    if (!pushed.modifiedCount) throw AppError.conflict('These photos could not be saved: the shop was just submitted, or the same photo arrived twice at once. Reload and try again.');
  } catch (e) {
    await discardStoredFiles(stored);
    throw e;
  }
  await consumeIntents(actor, site._id, metas.map((m) => m.clientId).filter((c): c is string => !!c));
  for (const d of entries) await logEvent(actor, { submission: sub._id, project: sub.project, site: site._id, type: d.replaces ? 'PHOTO_REPLACED' : 'PHOTO_CAPTURED', mediaKey: (d.mediaKey as string) || undefined, photo: d._id as Types.ObjectId, changes: [{ field: 'category', oldValue: null, newValue: d.category }, ...(d.replaces ? [{ field: 'replaces', oldValue: String(d.replaces), newValue: String(d._id) }, { field: 'angleNo', oldValue: null, newValue: d.angleNo ?? null }] : [])] });
  return shopDetail(actor, siteId);
}

export const renderParam = siteParam.extend({ mediaKey: z.string().trim().min(1).max(20).regex(/^[a-z0-9_-]+$/i), kind: z.enum(['2d', '3d']) });
/** `?unitKey=` : the unit of the board this picture is for. Absent = the board's own picture (older phones). */
export const renderQuery = z.object({ unitKey: unitKeyRule.optional() });
/** The same unit? A photo without a unitKey is the board's (first) unit's own, so it only matches a request without a unitKey. */
const sameUnit = (a?: string | null, b?: string | null) => (a || '') === (b || '');
const RENDER_OF = { '2d': 'DRAWING_2D', '3d': 'VIEW_3D' } as const;

/**
 * Stores (or replaces) the 2D drawing or the 3D preview picture of ONE board. It is saved inside the shop's own document, tagged with the
 * board's key, like the board's photos, so it is part of the version that is submitted and shows with the board in review. A newer picture
 * of the same kind replaces the draft one (its file is erased); a picture already submitted is kept as history and marked as replaced at the next submit.
 */
export async function saveBoardRender(actor: Actor, siteId: string, mediaKey: string, kind: '2d' | '3d', file: UploadedFile | undefined, unitKey?: string) {
  if (!file) throw AppError.badRequest('Attach the picture in the "file" field');
  const site = await mySiteWrite(actor, siteId);
  await assertProjectOpen(site.project);
  const sub = await ensureSubmission(actor, site);
  assertFullyEditable(sub);
  if (!flatItems((await RecceSubmission.findById(sub._id).select('mediaItems.mediaKey mediaItems.key').lean())?.mediaItems).some((i) => i.key === mediaKey)) throw AppError.badRequest('Unknown board');
  validateFiles('RECCE_SHOP_PHOTO', [file]);
  const category = RENDER_OF[kind];
  const project = await projectOf(site.project);
  const stored = await storeEmbeddedFile({ category: 'RECCE_SHOP_PHOTO', clientName: (await clientNameFor(project)) ?? 'Client', folderKey: `${project.code}_${site.siteCode}`, file, actor, owner: { entity: 'RecceSubmission', id: sub._id } });
  const now = new Date();
  const same = sub.photos.filter((p) => p.mediaKey === mediaKey && p.category === category && sameUnit(p.unitKey, unitKey));
  const drafts = same.filter((p) => p.state === 'DRAFT');
  const submitted = same.filter((p) => p.state === 'SUBMITTED').at(-1);
  const entry = {
    _id: new Types.ObjectId(), mediaKey, ...(unitKey ? { unitKey } : {}), category, caption: CATEGORY_LABEL[category], order: 900 + sub.photos.length, state: 'DRAFT', original: stored, source: undefined, device: 'APP_RENDER', flags: [],
    uploadedBy: actor.id, replaces: submitted?._id, createdAt: now,
  };
  try {
    // One atomic update: the older draft of this kind leaves and the new one comes in together.
    const r = await RecceSubmission.updateOne(
      { _id: sub._id, status: { $in: EDITABLE } },
      // Only this unit's draft picture leaves (a draft without unitKey for an older phone; the same unit's for a new one).
      { $pull: { photos: { mediaKey, category, state: 'DRAFT', unitKey: unitKey ? unitKey : { $in: [null, ''] } } } },
    );
    if (!r.matchedCount) throw AppError.conflict('The shop was just submitted. Reload and try again.');
    await RecceSubmission.updateOne({ _id: sub._id, status: { $in: EDITABLE } }, { $push: { photos: entry } }, { runValidators: true });
  } catch (e) {
    await discardStoredFiles([stored]);
    throw e;
  }
  for (const d of drafts) await eraseStoredFile(d.original as unknown as StoredFile, actor, { entity: 'RecceSubmission', id: sub._id });
  await logEvent(actor, { submission: sub._id, project: sub.project, site: site._id, type: 'PHOTO_CAPTURED', mediaKey, photo: entry._id, changes: [{ field: 'category', oldValue: null, newValue: category }] });
  return shopDetail(actor, siteId);
}

/** The shop's document and one photo of it (a photo id that is not in this shop is "not found", never another shop's photo). */
async function myPhoto(actor: Actor, siteId: string, photoId: string) {
  const site = await mySite(actor, siteId);
  const sub = await RecceSubmission.findOne({ site: site._id });
  const photo = sub?.photos.id(photoId);
  if (!sub || !photo) throw AppError.notFound('Photo not found');
  return { site, sub, photo };
}

/** Matches the shop while it is still open for edits and the photo is still a draft. */
const draftPhotoOf = (subId: Types.ObjectId, photoId: Types.ObjectId, statuses: string[] = EDITABLE as string[]) => ({ _id: subId, status: { $in: statuses as never }, photos: { $elemMatch: { _id: photoId, state: 'DRAFT' } } });

export async function patchPhoto(actor: Actor, siteId: string, photoId: string, input: z.infer<typeof photoPatch>) {
  const { site, sub, photo } = await myPhoto(actor, siteId, photoId);
  await assertSessionForWrite(actor, site);
  await assertRecceWritable(site);
  const gate = editGate(sub, photo.replaces);
  if (photo.state !== 'DRAFT') throw AppError.conflict('A submitted photo cannot be edited. Replace it with a new photo.');
  if (gate.scoped && (input.mediaKey !== undefined || input.unitKey !== undefined || input.category !== undefined)) throw AppError.conflict('A correction photo keeps its board and angle');
  const lines = flatItems((await RecceSubmission.findById(sub._id).select('mediaItems').lean())?.mediaItems);
  if (input.mediaKey && !lines.some((i) => i.key === input.mediaKey)) throw AppError.badRequest('Unknown media type');
  // A board (unit) key must belong to the line the photo ends up on.
  const line = lines.find((i) => i.key === (input.mediaKey ?? photo.mediaKey));
  if (input.unitKey && line?.units?.length && !line.units.some((u) => u.key === input.unitKey)) throw AppError.badRequest('Unknown board for this photo');
  const set = Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined).map(([k, v]) => [`photos.$.${k}`, v]));
  // A photo moved to another angle or board takes the next free number there (its old number is not reused); a client-sent number is never read.
  const toScope = angleScope({ mediaKey: input.mediaKey ?? photo.mediaKey, category: input.category ?? photo.category });
  if (toScope !== angleScope(photo)) set['photos.$.angleNo'] = (await reserveAngleNos(sub._id, sub.photos as never, toScope, 1))[0]!;
  if (Object.keys(set).length) {
    const r = await RecceSubmission.updateOne(draftPhotoOf(sub._id, photo._id, gate.statuses), { $set: set }, { runValidators: true });
    if (!r.matchedCount) throw AppError.conflict('This photo can no longer be edited. Reload and try again.');
  }
  await logEvent(actor, { submission: sub._id, project: sub.project, site: site._id, type: 'DRAFT_SAVED', photo: photo._id, mediaKey: (input.mediaKey ?? photo.mediaKey) || undefined });
  return shopDetail(actor, siteId);
}

export async function reorderPhotos(actor: Actor, siteId: string, ids: string[]) {
  const site = await mySiteWrite(actor, siteId);
  const sub = await RecceSubmission.findOne({ site: site._id });
  if (!sub) throw AppError.notFound('Photo not found');
  assertFullyEditable(sub);
  const drafts = new Set(sub.photos.filter((p) => p.state === 'DRAFT').map((p) => String(p._id)));
  if (new Set(ids).size !== ids.length || ids.some((id) => !drafts.has(String(id).toLowerCase()))) throw AppError.badRequest('Only draft photos of this shop can be reordered');
  await RecceSubmission.bulkWrite(ids.map((id, i) => ({ updateOne: { filter: { _id: sub._id, status: { $in: EDITABLE } }, update: { $set: { 'photos.$[p].order': i } }, arrayFilters: [{ 'p._id': oid(id), 'p.state': 'DRAFT' }] } })));
  return shopDetail(actor, siteId);
}

/** The marked copy (annotations burnt in by the phone) and the shapes. The original file is never touched. */
export async function annotatePhoto(actor: Actor, siteId: string, photoId: string, input: z.infer<typeof annotationBody>, edited?: UploadedFile) {
  const { site, sub, photo } = await myPhoto(actor, siteId, photoId);
  await assertSessionForWrite(actor, site);
  await assertRecceWritable(site);
  const gate = editGate(sub, photo.replaces);
  if (photo.state !== 'DRAFT') throw AppError.conflict('A submitted photo cannot be edited. Replace it with a new photo.');
  let file: StoredFile | undefined;
  if (edited) {
    const project = await projectOf(site.project);
    file = await storeEmbeddedFile({ category: 'RECCE_SHOP_PHOTO', clientName: (await clientNameFor(project)) ?? 'Client', folderKey: `${project.code}_${site.siteCode}`, file: edited, actor, owner: { entity: 'RecceSubmission', id: sub._id } });
  }
  // No marked picture and no marks left = the person removed every mark: the marked copy goes, the original stays as it was.
  const clear = !file && input.annotations.length === 0;
  let old: StoredFile | undefined;
  try {
    // The document as it was BEFORE this write tells which marked file this write replaced (two quick re-marks never leave an orphan).
    const before = await RecceSubmission.findOneAndUpdate(draftPhotoOf(sub._id, photo._id, gate.statuses), {
      $set: { 'photos.$.annotations': input.annotations, ...(file ? { 'photos.$.edited': file } : {}) },
      ...(clear ? { $unset: { 'photos.$.edited': '' } } : {}),
    }, { projection: { photos: { $elemMatch: { _id: photo._id } } } }).lean();
    if (!before) throw AppError.conflict('This photo can no longer be edited. Reload and try again.');
    old = (before.photos?.[0] as { edited?: StoredFile } | undefined)?.edited;
  } catch (e) {
    if (file) await discardStoredFiles([file]);
    throw e;
  }
  if ((file || clear) && old?.key) await eraseStoredFile(old, actor, { entity: 'RecceSubmission', id: sub._id });
  await logEvent(actor, { submission: sub._id, project: sub.project, site: site._id, type: 'PHOTO_ANNOTATED', photo: photo._id, mediaKey: photo.mediaKey ?? undefined });
  return shopDetail(actor, siteId);
}

/**
 * DRAFT photo: erased (record and stored files). SUBMITTED photo: never erased; while rework is open it is marked REMOVED with a
 * reason and dropped from the next version only. Not allowed while submitted, under review or approved.
 */
export async function deletePhoto(actor: Actor, siteId: string, photoId: string, reason?: string) {
  const { site, sub, photo } = await myPhoto(actor, siteId, photoId);
  await assertSessionForWrite(actor, site);
  await assertRecceWritable(site);
  const gate = editGate(sub, photo.state === 'DRAFT' ? photo.replaces : undefined); // a locked shop: only a draft that answers a rejected photo
  if (photo.state === 'DRAFT') {
    if (String(photo.uploadedBy) !== actor.id) throw AppError.forbidden('Only the person who uploaded a draft photo can delete it');
    const gone = await RecceSubmission.updateOne(draftPhotoOf(sub._id, photo._id, gate.statuses), { $pull: { photos: { _id: photo._id, state: 'DRAFT' } } });
    if (!gone.modifiedCount) throw AppError.conflict('This photo was already changed. Reload and try again.');
    for (const f of [photo.original, photo.edited] as unknown as (StoredFile | undefined)[]) if (f?.key) await eraseStoredFile(f, actor, { entity: 'RecceSubmission', id: sub._id });
    await logEvent(actor, { submission: sub._id, project: sub.project, site: site._id, type: 'PHOTO_DELETED', photo: photo._id, mediaKey: photo.mediaKey ?? undefined, reason, changes: [{ field: 'category', oldValue: photo.category, newValue: null }] });
    return shopDetail(actor, siteId);
  }
  if (photo.state !== 'SUBMITTED') throw AppError.conflict('This photo is already removed');
  if (sub.status !== 'REWORK_REQUIRED') throw AppError.conflict('A submitted photo can only be removed while rework is requested');
  if (!reason || reason.trim().length < 3) throw AppError.badRequest('Give a reason for removing a submitted photo');
  const r = await RecceSubmission.updateOne({ _id: sub._id, photos: { $elemMatch: { _id: photo._id, state: 'SUBMITTED' } } }, { $set: { 'photos.$.state': 'REMOVED', 'photos.$.removedAt': new Date(), 'photos.$.removedBy': actor.id, 'photos.$.removeReason': reason.trim() } });
  if (!r.modifiedCount) throw AppError.conflict('This photo was already removed');
  await logEvent(actor, { submission: sub._id, project: sub.project, site: site._id, type: 'PHOTO_REMOVED', photo: photo._id, mediaKey: photo.mediaKey ?? undefined, reason: reason.trim(), visibility: 'REVIEW', changes: [{ field: 'state', oldValue: 'SUBMITTED', newValue: 'REMOVED' }] });
  return shopDetail(actor, siteId);
}

/* ------------------------------------------------ submit ------------------------------------------------ */

/**
 * The first stage that has not decided yet (null when every stage has). There is no "turn" order: Recce Operations and Client Servicing
 * may each approve, reject or send rework first, in any order, so this is only a label for "someone still has to decide".
 */
export const OPEN_STAGE = (stages: ReviewStage[], decisions: Record<string, string>): ReviewStage | null => stages.find((s) => decisions[s] === 'PENDING') ?? null;

/**
 * Submits the shop for review as the next immutable version. Safe against double taps: the same idempotencyKey returns the
 * version already made, and a second concurrent submit loses the compare-and-set and gets a conflict. The version, its photos
 * and its pending reviews are all stored before the status changes to SUBMITTED, so a half-saved submission is never visible.
 */
export async function submit(actor: Actor, siteId: string, input: z.infer<typeof submitBody>) {
  const site = await mySiteWrite(actor, siteId);
  await assertProjectOpen(site.project);
  const sub = await ensureSubmission(actor, site);
  const again = sub.versions.find((v) => v.idempotencyKey === input.idempotencyKey);
  if (again) return { duplicate: true, version: again.version, detail: await shopDetail(actor, siteId) };
  assertFullyEditable(sub);
  const project = await projectOf(site.project);
  const cfg = await getConfig();
  const notes = input.notes ?? sub.notes;
  const photos = sub.photos.filter(isLivePhoto).sort(byPhotoOrder);
  const items: MediaItem[] = flatItems((await RecceSubmission.findById(sub._id).lean())?.mediaItems);
  const m = missingFor(cfg, items, photos.map((p) => ({ _id: p._id, category: p.category, mediaKey: p.mediaKey, state: p.state })), project.requirementType);
  if (!items.length) throw AppError.badRequest('Add at least one media type before submitting');
  if (!photos.length) throw AppError.badRequest('Add at least one photo before submitting');
  if (m.missing.length) throw new AppError(422, 'MISSING_EVIDENCE', 'Required photos or measurements are missing', m.missing.map((x) => ({ path: `${x.mediaName}.${x.category}`, message: x.category === 'DIMENSIONS' ? `${x.mediaName}: add width, height and quantity` : `${x.mediaName}: ${CATEGORY_LABEL[x.category as keyof typeof CATEGORY_LABEL]} is required` })));

  // Every physical board needs a photo of its own and a signage marking on it (the line-level check above is not enough for quantity > 1).
  const boardLacks = boardEvidenceProblems(boardEvidence(items, photos as never));
  if (boardLacks.length) throw new AppError(422, 'BOARD_EVIDENCE_MISSING', 'Every board needs its own photo and signage marking', boardLacks.map((b) => ({ path: `${b.mediaKey}.${b.unitKey}`, message: b.message })));

  // One shop overview photo per shop (behind REQUIRE_SHOP_OVERVIEW until every phone can capture it). Only a shop's FIRST submit needs it:
  // a rework / resubmit of an already submitted shop is never blocked by this newer rule.
  if (shopOverviewMissing(env.requireShopOverview, sub.currentVersion, photos, env.shopOverviewMaxAccuracyM)) {
    throw new AppError(422, 'SHOP_OVERVIEW_REQUIRED', 'Capture one Shop overview photo before submitting', [{ path: 'photos.SHOP_OVERVIEW', message: 'Shop overview photo is required' }]);
  }

  // Every live photo (every angle of every board) must carry a usable GPS location (latitude and longitude) before the recce can be submitted.
  const noGps = photos.filter((p) => !hasUsableGps(p));
  if (noGps.length) throw new AppError(422, 'GPS_REQUIRED', 'Every photo needs a usable GPS location (latitude and longitude)', noGps.map((p) => ({ path: `${p.mediaKey || 'photo'}.${p.category}`, message: `${CATEGORY_LABEL[p.category as keyof typeof CATEGORY_LABEL] ?? p.category}${p.mediaKey ? ` (${p.mediaKey})` : ''}: GPS location is missing or unusable. Retake the photo with location on` })));

  // Open rework must be answered: every replacement / extra photo it asked for needs a new draft photo.
  const reworks = sub.reworks.filter((r) => r.status === 'OPEN');
  const drafts = photos.filter((p) => p.state === 'DRAFT');
  const unresolved: string[] = [];
  for (const rw of reworks) {
    for (const it of rw.items) {
      if (it.type === 'ADDITIONAL_PHOTO' && !drafts.some((d) => d.category === it.category && (!it.mediaKey || d.mediaKey === it.mediaKey))) unresolved.push(`Add: ${CATEGORY_LABEL[it.category as keyof typeof CATEGORY_LABEL] ?? 'photo'}`);
      if (it.type === 'REPLACE_PHOTO' && !drafts.some((d) => d.replaces && String(d.replaces) === String(it.photo))) unresolved.push('Replace the photo the reviewer marked');
    }
  }
  if (unresolved.length) throw new AppError(422, 'REWORK_UNRESOLVED', 'The rework request is not answered yet', unresolved.map((message) => ({ path: 'rework', message })));

  // Installation feasibility: the five yes / no answers must be given. An unanswered field is never treated as NO.
  // A shop whose boards carry their own installation requirement (method + site questions, checked on the phone) does not also
  // need the old shop-level yes / no list.
  // A unit's own installation ("Different installations": the line itself holds none) counts as well.
  const perBoard = items.some((i) => hasBoardInstallation(i as never));
  const pending = perBoard ? [] : installationPending(sub.installation as never);
  if (pending.length) throw AppError.badRequest(`Installation feasibility is incomplete. Answer: ${pending.join(', ')}`, pending.map((f) => ({ path: `installation.${f}`, message: `${f} is not assessed` })));

  const prev = [...sub.versions].sort((a, b) => b.version - a.version)[0];
  const versionNo = (prev?.version ?? 0) + 1;
  const stages = (cfg.stages as ReviewStage[]).filter((s) => REVIEW_STAGES.includes(s));
  const now = new Date();
  const dueAt = new Date(now.getTime() + cfg.slaHours * 3600_000);
  const replacing = drafts.filter((d) => d.replaces);
  const replaced = replacing.map((d) => d.replaces!);
  const keep = photos.filter((p) => !replaced.some((r) => String(r) === String(p._id)));
  const gone = sub.photos.filter((p) => p.state === 'REMOVED' && (!prev || (p.removedAt && p.removedAt > prev.submittedAt)));
  const first = stages[0]!;

  // ONE atomic update: the version snapshot, its pending reviews, the photo states, the answered rework and the status change land
  // together or not at all, so a half-saved submission is never visible. It only applies if the shop is still open and unchanged
  // (compare-and-set on `rev` + status): a second tap, or a second device, finds nothing to match and gets a conflict.
  const versionEntry = {
    _id: new Types.ObjectId(), version: versionNo, submittedBy: actor.id, submittedAt: now, photos: keep.map((p) => p._id), added: drafts.map((p) => p._id),
    removed: [...gone.map((g) => g._id), ...replaced], mediaItems: items, notes, installation: presentInstallation(sub.installation as never), stages, sequential: false, dueAt, idempotencyKey: input.idempotencyKey,
  };
  const set: Record<string, unknown> = { status: 'SUBMITTED', currentVersion: versionNo, submittedAt: now, dueAt, pendingStage: first, notes };
  const arrayFilters: Record<string, unknown>[] = [];
  if (drafts.length) {
    arrayFilters.push({ 'd._id': { $in: drafts.map((d) => d._id) } });
    set['photos.$[d].state'] = 'SUBMITTED';
    set['photos.$[d].version'] = versionNo;
  }
  replacing.forEach((d, i) => {
    arrayFilters.push({ [`r${i}._id`]: d.replaces });
    set[`photos.$[r${i}].state`] = 'SUPERSEDED';
    set[`photos.$[r${i}].supersededBy`] = d._id;
  });
  if (reworks.length) {
    arrayFilters.push({ 'w.status': 'OPEN' });
    set['reworks.$[w].status'] = 'RESOLVED';
    set['reworks.$[w].resolvedAt'] = now;
    set['reworks.$[w].items.$[].resolved'] = true;
    set['reworks.$[w].items.$[].resolvedInVersion'] = versionNo;
  }
  const cas = await RecceSubmission.updateOne(
    { _id: sub._id, rev: sub.rev, status: { $in: EDITABLE } },
    { $set: set, $push: { versions: versionEntry, reviews: { $each: stages.map((stage) => ({ versionNo, stage })) } }, $inc: { rev: 1, attempts: 1 } },
    arrayFilters.length ? { arrayFilters } : {},
  );
  if (!cas.modifiedCount) throw AppError.conflict('This shop was changed or submitted at the same time. Reload and check its status.');
  // Unit-wise review: new and sent-back units get their own version waiting for both stages.
  await syncAfterSubmit(sub._id);
  await logEvent(actor, { submission: sub._id, project: sub.project, site: site._id, type: versionNo > 1 ? 'REWORK_SUBMITTED' : 'SUBMISSION_CREATED', version: versionNo, changes: [{ field: 'photos', oldValue: prev?.photos.length ?? 0, newValue: keep.length }] });
  // Every stage is told at once (nobody waits for the other); one card is posted.
  for (const stage of stages) {
    await announceSubmitted(actor, { submissionId: sub._id, projectId: sub.project, siteId: site._id, siteName: siteLabel(site), project, versionNo, photoCount: keep.length, mediaNames: items.map((i) => i.name), stage, resubmitted: versionNo > 1, card: stage === first ? 'submitted' : 'none' });
  }
  return { duplicate: false, version: versionNo, detail: await shopDetail(actor, siteId) };
}

/* ------------------------------------------------ version history (field user's own shops) ------------------------------------------------ */

/** Resubmits only the corrected (replaced) photos of units a reviewer sent back, while the rest of the shop stays under review. */
export async function submitCorrection(actor: Actor, siteId: string, unitKey?: string) {
  const site = await mySiteWrite(actor, siteId);
  await assertProjectOpen(site.project);
  const sub = await ensureSubmission(actor, site);
  if (!correctionScope(sub)) assertEditable(sub.status);
  const out = await resubmitCorrection(actor, sub._id, unitKey);
  for (const { m, u } of out.sentBack) await logEvent(actor, { submission: sub._id, project: sub.project, site: site._id, type: 'REWORK_SUBMITTED', mediaKey: m.mediaKey, version: u.currentVersion, changes: [{ field: 'unit', oldValue: null, newValue: u.unitId }] });
  return shopDetail(actor, siteId);
}

/** Saves the corrected measurement of a board whose rework asked for it (shop stays locked; only the named fields). */
export async function saveMeasurementCorrection(actor: Actor, siteId: string, body: unknown) {
  const site = await mySiteWrite(actor, siteId);
  await assertProjectOpen(site.project);
  const sub = await ensureSubmission(actor, site);
  await saveCorrectionMeasurement(actor, sub._id, correctionMeasurementBody.parse(body));
  return shopDetail(actor, siteId);
}

export async function myVersions(actor: Actor, siteId: string) {
  const site = await mySite(actor, siteId);
  const sub = await RecceSubmission.findOne({ site: site._id }).select('_id').lean();
  return sub ? versionHistory(sub._id) : [];
}
export async function myUnitVersions(actor: Actor, siteId: string) {
  const site = await mySite(actor, siteId);
  const sub = await RecceSubmission.findOne({ site: site._id }).select('_id').lean();
  return sub ? unitVersionHistory(sub._id) : { shopVersion: 0, units: [] };
}
export async function myCompare(actor: Actor, siteId: string, q: z.infer<typeof compareQuery>) {
  const site = await mySite(actor, siteId);
  const sub = await RecceSubmission.findOne({ site: site._id }).select('_id').lean();
  if (!sub) throw AppError.notFound('Version not found');
  return compareVersions(sub._id, q.from, q.to);
}
/** Revisions, timeline events and rework requests of one photo. The field person sees only events visible to them. */
export async function myPhotoHistory(actor: Actor, siteId: string, photoId: string) {
  const { sub } = await myPhoto(actor, siteId, photoId);
  return photoHistory(sub._id, photoId, ['ALL']);
}

export { reviewPath };

/** Tells the reviewers whose turn it is, and posts the structured card into the project channel (shop thread). */
export async function announceSubmitted(
  actor: Actor,
  i: { submissionId: Types.ObjectId; projectId: Types.ObjectId; siteId: Types.ObjectId; siteName: string; project: { code: string; client?: unknown }; versionNo: number; photoCount: number; mediaNames: string[]; stage: ReviewStage; resubmitted?: boolean; /** submitted = the version was just submitted; turn = a stage hands over to the next one; none = notify only */ card?: 'submitted' | 'turn' | 'none' },
) {
  const who = (await User.findById(actor.id).select('name').lean())?.name ?? 'Recce team';
  const sub = await RecceSubmission.findById(i.submissionId).select('reviewers').lean();
  const recipients = await stageRecipients(i.stage, i.projectId, sub?.reviewers?.[i.stage] ?? null);
  const clientName = await clientNameFor(i.project as never);
  await notify({
    recipients, kind: 'RECCE_SUBMITTED', path: reviewPath(i.submissionId), site: i.siteId, actorId: actor.id, project: { _id: i.projectId, code: i.project.code, clientName: clientName ?? undefined },
    title: i.resubmitted ? `Shop recce resubmitted (v${i.versionNo})` : 'Shop recce submitted',
    body: `${who} submitted ${i.siteName} (${i.photoCount} photos, version ${i.versionNo}) for ${STAGE_LABEL[i.stage]} review.`,
    dedupe: (r) => `recce-submit:${String(i.submissionId)}:${i.versionNo}:${i.stage}:${r}`,
  });
  if (i.card === 'none') return;
  const turn = i.card === 'turn';
  await postShopMessage(i.projectId, i.siteId, actor, {
    // One card per (version, stage): a retry or a second call for the same event never posts it again.
    eventKey: `${turn ? 'turn' : 'submit'}:${String(i.submissionId)}:${i.versionNo}:${i.stage}`, refs: [{ type: 'VERSION', id: String(i.versionNo) }],
    card: { title: turn ? `${STAGE_LABEL[i.stage]} Review Due` : i.resubmitted ? 'Shop Recce Resubmitted' : 'Shop Recce Submitted', tone: 'info', path: reviewPath(i.submissionId), lines: [
      { label: 'Project', value: i.project.code }, { label: 'Shop', value: i.siteName }, { label: 'Submitted By', value: who },
      { label: 'Media Types', value: i.mediaNames.join(', ') }, { label: 'Photos', value: String(i.photoCount) }, { label: 'Submission Version', value: `v${i.versionNo}` },
    ] },
  });
}
