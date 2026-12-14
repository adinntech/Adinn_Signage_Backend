import { Types } from 'mongoose';
import { z } from 'zod';
import { AppError } from '../../common/errors';
import { objectId, type Actor } from '../../common/query';
import { getStorageFor, type StorageType } from '../files/storage';
import { discardStoredFiles, eraseStoredFile, storeEmbeddedFile, type UploadedFile } from '../files/file.service';
import { Project } from '../projects/project.model';
import { assertCanSeeProject, assertProjectOpen, clientNameFor, logEvent } from './recceReview.common';
import { assertFullyEditable, ensureSubmission, mySite, mySiteWrite, presentSalesManager } from './recceReview.field';
import { RecceSubmission } from './recceReview.model';

/**
 * Optional sales manager details of ONE shop of ONE project (the shop's recce record is 1:1 with the shop, so the owner is project + shop).
 * Every field is optional and independent; nothing here is read by readiness, submit, review or the PDF. Omitted fields keep their value;
 * an empty string clears one. Edits follow the shop's own lock (open or sent back for rework only). The visiting card is a supporting
 * document stored by the server's configured storage (never a client choice), not site evidence.
 */

const text = (max: number) => z.string().trim().max(max);
/**
 * The sales manager phone (2026-12-08): exactly ten ASCII digits 0-9, kept as typed (leading zeros stay; no country code, spaces or
 * symbols, nothing trimmed, rewritten or cut). Only this field: the shared `mobileRule` of clients / projects / sales is unchanged.
 * Older stored values are never rewritten; they are only checked again when the phone sends a new value.
 */
export const SALES_MANAGER_PHONE_MESSAGE = 'Phone number must be exactly 10 digits (0-9)';
const salesManagerPhone = z.string().regex(/^[0-9]{10}$/, SALES_MANAGER_PHONE_MESSAGE);
/** `strict()` rejects any other property (no mass assignment). Blank = clear; anything else must be valid. */
export const salesManagerBody = z
  .object({
    name: text(120).optional(),
    email: z.union([z.literal(''), z.string().trim().toLowerCase().max(254).email('Enter a valid email address')]).optional(),
    phone: z.union([z.literal(''), salesManagerPhone], { error: SALES_MANAGER_PHONE_MESSAGE }).optional(),
  })
  .strict();

const noMarkup = (s: string) => !/[<>]/.test(s);

type Card = { name?: string | null; size?: number | null; mimeType?: string | null; key?: string | null; storage?: string | null };

export async function mySalesManager(actor: Actor, siteId: string) {
  const site = await mySite(actor, siteId);
  const sub = await RecceSubmission.findOne({ site: site._id }).select('salesManager').lean();
  return presentSalesManager(sub?.salesManager as never);
}

/** Saves the given text fields only. Returns what is stored. */
export async function saveSalesManager(actor: Actor, siteId: string, input: z.infer<typeof salesManagerBody>) {
  const site = await mySiteWrite(actor, siteId);
  await assertProjectOpen(site.project);
  const sub = await ensureSubmission(actor, site);
  assertFullyEditable(sub);
  if (input.name !== undefined && !noMarkup(input.name)) throw AppError.badRequest('The name cannot contain < or >');
  const set: Record<string, unknown> = {};
  for (const k of ['name', 'email', 'phone'] as const) if (input[k] !== undefined) set[`salesManager.${k}`] = input[k];
  if (!Object.keys(set).length) return presentSalesManager(sub.salesManager as never);
  set['salesManager.updatedAt'] = new Date();
  set['salesManager.updatedBy'] = new Types.ObjectId(actor.id);
  const res = await RecceSubmission.updateOne({ _id: sub._id, status: { $in: ['IN_PROGRESS', 'REWORK_REQUIRED'] } }, { $set: set });
  if (!res.matchedCount) throw AppError.conflict('This shop cannot be changed now');
  // Field names only: the values are personal contact data and stay out of the log.
  await logEvent(actor, { submission: sub._id, project: sub.project, site: site._id, type: 'DRAFT_SAVED', changes: Object.keys(input).map((field) => ({ field: `salesManager.${field}`, oldValue: null, newValue: input[field as keyof typeof input] ? 'set' : 'cleared' })) });
  const now = await RecceSubmission.findById(sub._id).select('salesManager').lean();
  return presentSalesManager(now?.salesManager as never);
}

/** Stores (or replaces) the visiting card. The previous card is erased only after the record points at the new one. */
export async function saveCard(actor: Actor, siteId: string, file: UploadedFile | undefined) {
  const site = await mySiteWrite(actor, siteId);
  await assertProjectOpen(site.project);
  const sub = await ensureSubmission(actor, site);
  assertFullyEditable(sub);
  if (!file) throw AppError.badRequest('Attach the picture in the "file" field');
  const project = await Project.findOne({ _id: site.project, deletedAt: null }).select('code client clientDetails').lean();
  if (!project) throw AppError.notFound('Project not found');
  const ext = file.mimetype === 'image/png' ? 'png' : 'jpg';
  const named = { ...file, originalname: `${String(site.siteCode ?? 'shop').replace(/[^\w.-]+/g, '_').slice(0, 50) || 'shop'}_visiting_card.${ext}` };
  // validateFiles inside: image type, real image content, size limit.
  const stored = await storeEmbeddedFile({ category: 'RECCE_SALES_CARD', clientName: (await clientNameFor(project)) ?? 'Client', folderKey: `${project.code}_${site.siteCode}`, file: named, actor, owner: { entity: 'RecceSubmission', id: sub._id } });
  const old = (sub.salesManager?.card ?? null) as Card | null;
  try {
    const res = await RecceSubmission.updateOne(
      { _id: sub._id, status: { $in: ['IN_PROGRESS', 'REWORK_REQUIRED'] } },
      { $set: { 'salesManager.card': stored, 'salesManager.updatedAt': new Date(), 'salesManager.updatedBy': new Types.ObjectId(actor.id) } },
    );
    if (!res.matchedCount) throw AppError.conflict('This shop cannot be changed now');
  } catch (e) {
    await discardStoredFiles([stored]); // the previous card stays as it was
    throw e;
  }
  if (old?.key) await eraseStoredFile(old as never, actor, { entity: 'RecceSubmission', id: sub._id });
  await logEvent(actor, { submission: sub._id, project: sub.project, site: site._id, type: 'DRAFT_SAVED', changes: [{ field: 'salesManager.card', oldValue: old ? 'set' : null, newValue: 'set' }] });
  const now = await RecceSubmission.findById(sub._id).select('salesManager').lean();
  return presentSalesManager(now?.salesManager as never);
}

/** Removes the card only; name, email and phone stay. */
export async function removeCard(actor: Actor, siteId: string) {
  const site = await mySiteWrite(actor, siteId);
  await assertProjectOpen(site.project);
  const sub = await ensureSubmission(actor, site);
  assertFullyEditable(sub);
  const old = (sub.salesManager?.card ?? null) as Card | null;
  if (!old) return presentSalesManager(sub.salesManager as never);
  const res = await RecceSubmission.updateOne(
    { _id: sub._id, status: { $in: ['IN_PROGRESS', 'REWORK_REQUIRED'] } },
    { $unset: { 'salesManager.card': 1 }, $set: { 'salesManager.updatedAt': new Date(), 'salesManager.updatedBy': new Types.ObjectId(actor.id) } },
  );
  if (!res.matchedCount) throw AppError.conflict('This shop cannot be changed now');
  if (old.key) await eraseStoredFile(old as never, actor, { entity: 'RecceSubmission', id: sub._id });
  await logEvent(actor, { submission: sub._id, project: sub.project, site: site._id, type: 'DRAFT_SAVED', changes: [{ field: 'salesManager.card', oldValue: 'set', newValue: 'cleared' }] });
  const now = await RecceSubmission.findById(sub._id).select('salesManager').lean();
  return presentSalesManager(now?.salesManager as never);
}

async function stream(card: Card | null | undefined) {
  if (!card?.key || !card.storage) throw AppError.notFound('Visiting card not found');
  return { stream: await getStorageFor(card.storage as StorageType).stream(card.key), mimeType: card.mimeType === 'image/png' ? 'image/png' : 'image/jpeg', size: card.size ?? undefined };
}

export async function myCardFile(actor: Actor, siteId: string) {
  const site = await mySite(actor, siteId);
  const sub = await RecceSubmission.findOne({ site: site._id }).select('salesManager').lean();
  return stream(sub?.salesManager?.card as never);
}

async function reviewerSubmission(actor: Actor, id: string) {
  if (actor.role === 'VENDOR' || actor.role === 'RECCE_EXECUTIVE') throw AppError.forbidden();
  const sub = await RecceSubmission.findById(id).select('project salesManager').lean();
  if (!sub) throw AppError.notFound('Submission not found');
  await assertCanSeeProject(actor, sub.project);
  return sub;
}

/** Review side (Operations, Client Servicing, Admin, Management): read only. */
export async function reviewSalesManager(actor: Actor, id: string) {
  return presentSalesManager((await reviewerSubmission(actor, id)).salesManager as never);
}
export async function reviewCardFile(actor: Actor, id: string) {
  return stream((await reviewerSubmission(actor, id)).salesManager?.card as never);
}
export const reviewParam = z.object({ id: objectId });
