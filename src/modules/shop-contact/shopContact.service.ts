import path from 'node:path';
import { Types } from 'mongoose';
import { z } from 'zod';
import { AppError } from '../../common/errors';
import { env } from '../../config/env';
import type { Actor } from '../../common/query';
import { recordAudit } from '../audit/audit.service';
import { assertSessionForWrite } from '../project-lifecycle/lifecycle.gate';
import { clientNameOf } from '../clients/clientDetails';
import { discardStoredFiles, storeEmbeddedFile, type UploadedFile } from '../files/file.service';
import { getStorageFor, type StorageType } from '../files/storage';
import type { StoredFile } from '../files/storedFile.schema';
import { notify } from '../notifications/notification.service';
import { Project } from '../projects/project.model';
import { RecceSubmission } from '../recce-review/recceReview.model';
import { assertCanSeeProject, assertProjectOpen, nameMap, oid, shopDisplayName, siteLabel, stageRecipients } from '../recce-review/recceReview.common';
import { mySite } from '../recce-review/recceReview.field';
import { Site } from '../sites/site.model';
import { Vendor } from '../vendors/vendor.model';
import { ACTIVE_HOLD_REASONS, HOLD_REASON_CODES, ShopContact, ShopContactAttempt, type ContactStatus } from './shopContact.model';

/* ------------------------------------------------------------------ input rules */

export const MAX_VOICE = 3;
const VOICE_EXT = new Set(['.m4a', '.aac', '.mp3', '.ogg', '.wav', '.webm']);

/** The JSON part (`meta`) of `POST /recce/shops/:siteId/contact-attempts`. Unknown keys are refused (no mass assignment). */
export const attemptMeta = z
  .object({
    idempotencyKey: z.string().trim().min(8).max(100),
    attended: z.boolean({ error: 'Choose Yes or No' }),
    /** The number of attempts the phone saw; a different count on the server = someone else answered first (stale screen). */
    expectedAttemptCount: z.number().int().min(0).max(10_000),
    reasonCode: z.enum(HOLD_REASON_CODES).optional(),
    remarks: z.string().trim().max(1000, 'Remarks are too long').default(''),
  })
  .strict();
export type AttemptMeta = z.infer<typeof attemptMeta>;

export function parseMeta(raw: unknown): AttemptMeta {
  let v: unknown = raw;
  if (typeof raw === 'string') {
    try {
      v = JSON.parse(raw);
    } catch {
      throw AppError.badRequest('meta must be JSON');
    }
  }
  return attemptMeta.parse(v);
}

const requiredError = () => new AppError(409, 'SHOP_CONTACT_VERIFICATION_REQUIRED', 'Call the shop owner and confirm the contact before starting this shop.');
const staleError = () => new AppError(409, 'STALE_CONTACT_STATE', 'This shop contact was updated by another request. Reload the shop and try again.');

/* ------------------------------------------------------------------ state */

type SiteLike = { _id: Types.ObjectId; project: Types.ObjectId; channel?: string | null; vendor?: Types.ObjectId | null; assignedTo?: Types.ObjectId | null };
type StateLean = {
  status: ContactStatus; assignmentKey?: string | null; attemptCount: number; lastAttemptAt?: Date | null; heldAt?: Date | null; latestHoldReason?: { code?: string | null; label?: string | null } | null;
  confirmedAt?: Date | null; confirmedBy?: Types.ObjectId | null; lastAttempt?: Types.ObjectId | null; cycle?: number | null; reverify?: boolean | null; reopenedAt?: Date | null; reopenReason?: string | null;
};

/** Who the contact state belongs to: the in-house person, or the vendor company (vendor shops are shared by the vendor's logins). */
export const assignmentKeyOf = (s: SiteLike) => (s.channel === 'VENDOR' ? `VENDOR:${String(s.vendor ?? '')}` : `IN_HOUSE:${String(s.assignedTo ?? '')}`);

/** The status that counts for the current assignment: a state recorded for an earlier assignee starts again from CONTACT_PENDING. */
export function effectiveStatus(site: SiteLike, state: StateLean | null | undefined): ContactStatus {
  if (!state || state.assignmentKey !== assignmentKeyOf(site)) return 'CONTACT_PENDING';
  return state.status;
}

/**
 * The contact block the phone (shop list / detail) and the web read. `required` is false for a shop whose recce was already started
 * (it has a submission: existing in-progress, submitted, approved or historical shops are never forced through verification).
 */
export function contactBlock(site: SiteLike, state: StateLean | null | undefined, started: boolean) {
  const status = effectiveStatus(site, state);
  const current = !!state && state.assignmentKey === assignmentKeyOf(site);
  // A shop reopened by a reverted refusal must be verified again even though its recce record exists (`reverify`, whatever the switch says).
  const reverify = !!state?.reverify;
  const required = (!started && env.shopContactVerification) || reverify;
  return {
    status,
    required,
    locked: required && status !== 'CONTACT_CONFIRMED',
    canRetry: required && status === 'ON_HOLD',
    attemptCount: state?.attemptCount ?? 0,
    lastAttemptAt: state?.lastAttemptAt ?? null,
    heldAt: current && status === 'ON_HOLD' ? (state?.heldAt ?? null) : null,
    latestHoldReason: current && status === 'ON_HOLD' && state?.latestHoldReason?.code ? { code: state.latestHoldReason.code, label: state.latestHoldReason.label ?? '' } : null,
    confirmedAt: current && status === 'CONTACT_CONFIRMED' ? (state?.confirmedAt ?? null) : null,
    /** Additive: the shop was reopened (refusal reverted) and still needs a fresh call; the reviewer's reason is shown with it. */
    reopened: reverify && status !== 'CONTACT_CONFIRMED',
    reopenedAt: reverify ? (state?.reopenedAt ?? null) : null,
    reopenReason: reverify ? (state?.reopenReason ?? null) : null,
    cycle: state?.cycle ?? 0,
  };
}
export type ContactBlock = ReturnType<typeof contactBlock>;

/** Contact blocks of many shops at once (shop lists). `startedIds` = sites that already have a recce submission. */
export async function contactBlocks(sites: SiteLike[], startedIds: Set<string>) {
  const states = sites.length ? await ShopContact.find({ site: { $in: sites.map((s) => s._id) } }).lean<(StateLean & { site: Types.ObjectId })[]>() : [];
  const by = new Map(states.map((s) => [String(s.site), s]));
  return new Map(sites.map((s) => [String(s._id), contactBlock(s, by.get(String(s._id)), startedIds.has(String(s._id)))]));
}

/**
 * Backend gate (called only when a shop's recce record would be created, i.e. before any recce data exists): the current assignee
 * must have confirmed the contact. Shops started before (they have a record) are never blocked, so existing work stays unlocked.
 */
export async function assertContactConfirmed(site: SiteLike) {
  if (!env.shopContactVerification) return;
  const state = await ShopContact.findOne({ site: site._id }).lean<StateLean>();
  if (effectiveStatus(site, state) !== 'CONTACT_CONFIRMED') throw requiredError();
}

/* ------------------------------------------------------------------ presenting */

type AttemptLean = {
  _id: Types.ObjectId; project: Types.ObjectId; site: Types.ObjectId; attemptNo: number; attended: boolean; reasonCode?: string | null; reasonLabel?: string | null; remarks?: string | null;
  voice?: StoredFile[] | null; previousStatus: ContactStatus; newStatus: ContactStatus; userType: string; createdBy: Types.ObjectId; createdAt: Date;
};

async function presentHistory(attempts: AttemptLean[]) {
  const names = await nameMap(attempts.map((a) => a.createdBy));
  return attempts.map((a) => ({
    id: String(a._id), attemptNo: a.attemptNo, attended: a.attended, reasonCode: a.reasonCode ?? null, reasonLabel: a.reasonLabel ?? null, remarks: a.remarks ?? '',
    // Metadata only: the audio is read through the authorised voice endpoint (never a storage key or link).
    voice: (a.voice ?? []).map((v) => ({ id: String(v.fileId), name: v.name ?? 'voice', size: v.size ?? 0, mimeType: v.mimeType ?? 'audio/mp4' })),
    previousStatus: a.previousStatus, newStatus: a.newStatus, userType: a.userType, by: names.get(String(a.createdBy)) ?? null, createdAt: a.createdAt,
  }));
}

const historyOf = (siteId: Types.ObjectId) => ShopContactAttempt.find({ site: siteId }).sort({ attemptNo: 1 }).lean<AttemptLean[]>();

async function view(site: SiteLike) {
  const [state, started, attempts] = await Promise.all([ShopContact.findOne({ site: site._id }).lean<StateLean>(), RecceSubmission.exists({ site: site._id }), historyOf(site._id)]);
  return { contact: contactBlock(site, state, !!started), reasons: ACTIVE_HOLD_REASONS, history: await presentHistory(attempts) };
}

/* ------------------------------------------------------------------ field (vendor / in-house) */

/** `GET /recce/shops/:siteId/contact`: the shop's contact state, the reasons to choose from and the full history. Own shops only. */
export async function fieldContact(actor: Actor, siteId: string) {
  return view(await mySite(actor, siteId));
}

/**
 * Records one contact attempt (Yes = confirmed, No = on hold with a reason). One attempt per request; a retry with the same
 * idempotency key returns the first result. The attempt is written first (unique per shop + number), then the shop state moves
 * with a compare-and-set on `attemptCount`; if that fails (another attempt won) the new attempt and its files are removed again.
 */
export async function submitAttempt(actor: Actor, siteId: string, meta: AttemptMeta, files: UploadedFile[]) {
  const site = await mySite(actor, siteId);
  await assertSessionForWrite(actor, site); // read only until the person presses Start on the project
  const voice = files.filter((f) => (f as { fieldname?: string }).fieldname === 'voice');
  if (files.length !== voice.length) throw AppError.badRequest('Only voice notes (field "voice") can be attached');

  const replay = await ShopContactAttempt.findOne({ createdBy: oid(actor.id), idempotencyKey: meta.idempotencyKey }).select('site').lean();
  if (replay) {
    if (String(replay.site) !== String(site._id)) throw AppError.conflict('This request key was already used for another shop');
    return { ...(await view(site)), replayed: true };
  }
  await assertProjectOpen(site.project);
  const reverify = !!(await ShopContact.exists({ site: site._id, reverify: true }));
  if (!reverify && (await RecceSubmission.exists({ site: site._id }))) throw AppError.conflict('This shop recce has already started; contact verification is not needed.');

  if (!meta.attended) {
    if (!meta.reasonCode) throw AppError.badRequest('Choose the reason');
    if (meta.reasonCode === 'OTHER' && meta.remarks.length < 3 && voice.length === 0) throw AppError.badRequest('For "Other", explain the reason in the remarks or add a voice note');
  } else if (meta.reasonCode) {
    throw AppError.badRequest('A reason is only given when the owner did not attend');
  }
  if (voice.length > MAX_VOICE) throw AppError.badRequest(`At most ${MAX_VOICE} voice notes`);
  for (const f of voice) if (!VOICE_EXT.has(path.extname(f.originalname).toLowerCase())) throw AppError.badRequest(`${f.originalname}: this voice note format is not accepted`);

  const state = await ShopContact.findOne({ site: site._id }).lean<StateLean>();
  const count = state?.attemptCount ?? 0;
  if (meta.expectedAttemptCount !== count) throw staleError();
  const previous = effectiveStatus(site, state);
  // A confirmed shop never goes back on hold (an old "No" screen must not overwrite a newer confirmation).
  if (previous === 'CONTACT_CONFIRMED') throw new AppError(409, 'CONTACT_ALREADY_CONFIRMED', 'The contact of this shop is already confirmed.');
  const next: ContactStatus = meta.attended ? 'CONTACT_CONFIRMED' : 'ON_HOLD';
  const reason = meta.attended ? null : ACTIVE_HOLD_REASONS.find((r) => r.code === meta.reasonCode)!;

  const project = await Project.findById(site.project).select('code name client clientDetails').lean();
  if (!project) throw AppError.notFound('Project not found');
  const attemptId = new Types.ObjectId();
  const stored: StoredFile[] = [];
  try {
    const clientName = (await clientNameOf(project as never)) ?? 'Client';
    for (const f of voice) stored.push(await storeEmbeddedFile({ category: 'RECCE_CONTACT_VOICE_NOTE', clientName, folderKey: project.code, file: f, actor, owner: { entity: 'ShopContactAttempt', id: attemptId } } as never));
  } catch (e) {
    await discardStoredFiles(stored);
    throw e;
  }

  const key = assignmentKeyOf(site);
  const now = new Date();
  try {
    await ShopContactAttempt.create({
      _id: attemptId, project: site.project, site: site._id, assignment: site.assignedTo ?? null, assignmentKey: key,
      userType: site.channel === 'VENDOR' ? 'VENDOR' : 'IN_HOUSE', vendor: site.channel === 'VENDOR' ? (site.vendor ?? null) : null,
      attemptNo: count + 1, attended: meta.attended, reasonCode: reason?.code ?? null, reasonLabel: reason?.label ?? null, remarks: meta.remarks, voice: stored,
      previousStatus: previous, newStatus: next, idempotencyKey: meta.idempotencyKey, createdBy: oid(actor.id), cycle: state?.cycle ?? 0,
    });
  } catch (e) {
    await discardStoredFiles(stored);
    if ((e as { code?: number; keyPattern?: Record<string, unknown> }).code === 11000) {
      if ((e as { keyPattern?: Record<string, unknown> }).keyPattern?.idempotencyKey) return { ...(await view(site)), replayed: true };
      throw staleError();
    }
    throw e;
  }

  const set: Record<string, unknown> = { status: next, assignmentKey: key, attemptCount: count + 1, lastAttemptAt: now, lastAttempt: attemptId, project: site.project };
  if (next === 'ON_HOLD') Object.assign(set, { heldAt: previous === 'ON_HOLD' && state?.assignmentKey === key ? (state?.heldAt ?? now) : now, latestHoldReason: { code: reason!.code, label: reason!.label }, confirmedAt: null, confirmedBy: null });
  else Object.assign(set, { confirmedAt: now, confirmedBy: oid(actor.id), heldAt: null, latestHoldReason: null });
  let moved: unknown = null;
  try {
    moved = await ShopContact.findOneAndUpdate({ site: site._id, attemptCount: count }, { $set: set }, { new: true, upsert: count === 0 }).lean();
  } catch (e) {
    if ((e as { code?: number }).code !== 11000) throw e;
  }
  if (!moved) {
    await ShopContactAttempt.deleteOne({ _id: attemptId });
    await discardStoredFiles(stored);
    throw staleError();
  }

  await recordAudit({ actor, action: next === 'ON_HOLD' ? 'SHOP_CONTACT_HOLD' : 'SHOP_CONTACT_CONFIRMED', entity: 'ShopContactAttempt', entityId: attemptId, project: site.project, reason: reason?.label ?? 'Owner attended the call' }).catch(() => undefined);
  await announce(actor, site, project, { attemptId, attemptNo: count + 1, previous, next, reason: reason?.label ?? null }).catch(() => undefined);
  return { ...(await view(site)), replayed: false };
}

/**
 * Starts a new verification cycle for a shop (called when a reviewer reverts an approved refusal): CONTACT_PENDING, `reverify` on, the
 * previous confirmation cleared. The attempt counter and every earlier attempt are kept (history); other shops are never touched.
 */
export async function reopenContact(site: SiteLike, reason: string, at = new Date(), ref?: string) {
  const set = { status: 'CONTACT_PENDING' as const, reverify: true, reopenedAt: at, reopenReason: reason, reopenRef: ref ?? null, confirmedAt: null, confirmedBy: null, heldAt: null, latestHoldReason: null, project: site.project };
  const existing = await ShopContact.findOne({ site: site._id }).select('reopenRef').lean<{ reopenRef?: string | null }>();
  if (existing) {
    // Matching on the reference keeps a repeated request (or a retry after a crash) from opening a second cycle.
    await ShopContact.updateOne({ site: site._id, ...(ref ? { reopenRef: { $ne: ref } } : {}) }, { $set: set, $inc: { cycle: 1 } });
    return;
  }
  try {
    await ShopContact.create({ ...set, site: site._id, assignmentKey: assignmentKeyOf(site), attemptCount: 0, cycle: 1 });
  } catch (e) {
    if ((e as { code?: number }).code !== 11000) throw e; // created by a parallel request
  }
}

/** The contact state of one shop as stored (refusal checks). */
export const contactStateOf = (siteId: Types.ObjectId | string) => ShopContact.findOne({ site: siteId }).lean<StateLean>();

/** Tells the project's Recce Operations and Client Servicing people: shop put on hold, held again, or a held shop confirmed. */
async function announce(actor: Actor, site: SiteLike, project: { _id: Types.ObjectId; code: string }, a: { attemptId: Types.ObjectId; attemptNo: number; previous: ContactStatus; next: ContactStatus; reason: string | null }) {
  if (a.next === 'CONTACT_CONFIRMED' && a.previous !== 'ON_HOLD') return; // a first-call confirmation is routine
  const full = await Site.findById(site._id).select('shopName dealerName siteCode').lean();
  const name = full ? siteLabel(full) : 'Shop';
  const [ops, cs, who] = await Promise.all([stageRecipients('OPS', project._id), stageRecipients('CS', project._id), nameMap([actor.id])]);
  const recipients = [...new Map([...ops, ...cs].map((id) => [String(id), id])).values()].filter((id) => String(id) !== actor.id);
  if (!recipients.length) return;
  const by = who.get(actor.id) ?? 'Recce person';
  const title = a.next === 'CONTACT_CONFIRMED' ? 'Held shop contact confirmed' : a.previous === 'ON_HOLD' ? 'Shop still on hold' : 'Shop placed on hold';
  const body = a.next === 'CONTACT_CONFIRMED' ? `${by} reached the owner of ${name}; the recce can continue.` : `${by} could not proceed with ${name} (attempt ${a.attemptNo}): ${a.reason ?? ''}`;
  await notify({
    recipients, kind: 'ACTIVITY', path: '/recce-tracking', site: site._id, actorId: actor.id, project: { _id: project._id, code: project.code },
    title, body, dedupe: (r) => `shop-contact:${String(a.attemptId)}:${String(r)}`,
  });
}

/** Streams one voice note of an attempt of this login's own shop. */
export async function fieldVoice(actor: Actor, siteId: string, attemptId: string, fileId: string) {
  const site = await mySite(actor, siteId);
  return voiceOf(site._id, attemptId, fileId);
}

async function voiceOf(siteId: Types.ObjectId, attemptId: string, fileId: string) {
  const a = await ShopContactAttempt.findOne({ _id: attemptId, site: siteId }).select('voice').lean<{ voice?: StoredFile[] }>();
  const f = (a?.voice ?? []).find((v) => String(v.fileId) === fileId);
  if (!f?.key || !f.storage) throw AppError.notFound('File not found');
  return { stream: await getStorageFor(f.storage as StorageType).stream(f.key), mimeType: f.mimeType ?? 'audio/mp4', size: f.size ?? undefined, name: f.name ?? 'voice' };
}

/* ------------------------------------------------------------------ reviewers (Recce Operations / Client Servicing, read only) */

const REVIEW_ROLES = ['OPERATIONS', 'RECCE_COORDINATOR', 'CLIENT_SERVICING', 'SUPER_ADMIN'];

async function reviewSite(actor: Actor, siteId: string) {
  if (!REVIEW_ROLES.includes(actor.role)) throw AppError.forbidden();
  const site = await Site.findOne({ _id: siteId, deletedAt: null }).lean();
  if (!site) throw AppError.notFound('Shop not found');
  await assertCanSeeProject(actor, site.project); // same project visibility as the recce review screens
  return site;
}

/** `GET /recce-review/shops/:siteId/contact`: project, shop, assigned person, current contact state and the complete history. */
export async function reviewContact(actor: Actor, siteId: string) {
  const site = await reviewSite(actor, siteId);
  const [project, v, person] = await Promise.all([
    Project.findById(site.project).select('code name').lean(),
    view(site),
    site.assignedTo ? nameMap([site.assignedTo]) : Promise.resolve(new Map<string, string>()),
  ]);
  const vendorName = site.channel === 'VENDOR' && site.vendor ? ((await Vendor.findById(site.vendor).select('name').lean()) as { name?: string } | null)?.name ?? null : null;
  return {
    project: { id: String(site.project), code: project?.code ?? '', name: project?.name ?? '' },
    shop: { id: String(site._id), siteCode: site.siteCode, name: shopDisplayName(site) },
    assigned: { name: (site.assignedTo ? person.get(String(site.assignedTo)) : null) ?? vendorName ?? null, userType: site.channel === 'VENDOR' ? 'VENDOR' : site.channel === 'IN_HOUSE' ? 'IN_HOUSE' : null },
    ...v,
  };
}

export async function reviewVoice(actor: Actor, siteId: string, attemptId: string, fileId: string) {
  const site = await reviewSite(actor, siteId);
  return voiceOf(site._id, attemptId, fileId);
}
