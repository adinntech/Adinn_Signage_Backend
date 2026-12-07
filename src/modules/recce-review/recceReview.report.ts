import path from 'node:path';
import { Types } from 'mongoose';
import { z } from 'zod';
import { AppError } from '../../common/errors';
import { objectId, type Actor } from '../../common/query';
import { contentDisposition, getStorageFor, type Disposition, type StorageType } from '../files/storage';
import { discardStoredFiles, storeEmbeddedFile, type UploadedFile } from '../files/file.service';
import { Project } from '../projects/project.model';
import { assertCanSeeProject, clientNameFor } from './recceReview.common';
import { mySite } from './recceReview.field';
import { RecceSubmission } from './recceReview.model';

/**
 * The final report PDF of one submitted version of a shop. The phone builds it (its existing report engine) and uploads it AFTER the
 * version was submitted; the file goes to the storage the server is configured for (STORAGE_TYPE: Spaces or the server's own disk, never
 * a client choice) and is recorded in `RecceSubmission.reports[]`. Reviewers read it through the authenticated stream below, whichever
 * storage the file went to (each file remembers its own storage, so a later STORAGE_TYPE change never strands an older PDF).
 */

export const reportBody = z.object({
  versionNo: z.coerce.number().int().min(1).max(9999),
  scope: z.string().trim().regex(/^[A-Z0-9_]{2,40}$/).default('SHOP'),
  lang: z.enum(['en', 'ta']).default('en'),
});
export const reportParam = z.object({ id: objectId, reportId: objectId });
export const reportQuery = z.object({ disposition: z.enum(['inline', 'attachment']).default('inline') });

type ReportRow = { _id: Types.ObjectId; versionNo: number; scope: string; lang?: string | null; createdAt?: Date | null; uploadedBy?: Types.ObjectId | null; file: { name?: string | null; size?: number | null; mimeType?: string | null; sha256?: string | null; storage?: string | null } };

/** Metadata only: never the storage key, a path or a link (the bytes come through the authenticated stream). */
const present = (r: ReportRow) => ({
  id: String(r._id), versionNo: r.versionNo, scope: r.scope, lang: r.lang ?? 'en', name: r.file.name ?? 'report.pdf', size: r.file.size ?? 0,
  mimeType: 'application/pdf', sha256: r.file.sha256 ?? null, storage: r.file.storage ?? null, uploadedAt: r.createdAt ?? null, uploadedBy: r.uploadedBy ? String(r.uploadedBy) : null,
});

/** A PDF starts with %PDF- and ends with %%EOF (trailing whitespace allowed). Cheap structure check; nothing is parsed or rendered. */
export function looksLikePdf(b: Buffer): boolean {
  if (b.length < 64 || b.subarray(0, 5).toString('latin1') !== '%PDF-') return false;
  return b.subarray(Math.max(0, b.length - 1024)).toString('latin1').includes('%%EOF');
}

const stable = (versionNo: number, scope: string, lang: string) => (r: { versionNo: number; scope: string; lang?: string | null }) => r.versionNo === versionNo && r.scope === scope && (r.lang ?? 'en') === lang;

/** Field app: stores the final report PDF of a submitted version of one of this login's shops. Repeating it returns the stored record. */
export async function saveReport(actor: Actor, siteId: string, file: UploadedFile | undefined, input: z.infer<typeof reportBody>) {
  const site = await mySite(actor, siteId);
  if (!file) throw AppError.badRequest('Attach the PDF in the "file" field');
  if (file.mimetype !== 'application/pdf' && file.mimetype !== 'application/octet-stream') throw AppError.badRequest('Only a PDF file is accepted');
  if (!looksLikePdf(file.buffer)) throw AppError.badRequest('The file is not a valid PDF');
  const sub = await RecceSubmission.findOne({ site: site._id }).select('_id project reports currentVersion').lean();
  if (!sub) throw AppError.notFound('Submission not found');
  // Only a version that was really submitted has an official report.
  if (input.versionNo > (sub.currentVersion ?? 0)) throw AppError.badRequest('That version has not been submitted');
  const match = stable(input.versionNo, input.scope, input.lang);
  const held = (sub.reports ?? []).find(match);
  if (held) return { ...present(held as never), duplicate: true };

  const project = await Project.findOne({ _id: site.project, deletedAt: null }).select('code client clientDetails').lean();
  if (!project) throw AppError.notFound('Project not found');
  // The stored name is built by the server; the phone's own name only decides nothing (no path or odd characters reach storage).
  const named = { ...file, originalname: `${String(site.siteCode ?? 'shop').replace(/[^\w.-]+/g, '_').slice(0, 50) || 'shop'}_V${input.versionNo}_${input.scope}_${input.lang}.pdf`, mimetype: 'application/pdf' };
  const stored = await storeEmbeddedFile({
    category: 'RECCE_REPORT_PDF', clientName: (await clientNameFor(project)) ?? 'Client', folderKey: `${project.code}_${site.siteCode}`, file: named, actor,
    owner: { entity: 'RecceSubmission', id: sub._id },
  });
  try {
    const entry = { _id: new Types.ObjectId(), versionNo: input.versionNo, scope: input.scope, lang: input.lang, file: stored, uploadedBy: new Types.ObjectId(actor.id), createdAt: new Date() };
    // Atomic: only when no report of this version / scope / language exists yet (a concurrent retry loses and returns the winner).
    const res = await RecceSubmission.updateOne(
      { _id: sub._id, reports: { $not: { $elemMatch: { versionNo: input.versionNo, scope: input.scope, lang: input.lang } } }, 'reports.199': { $exists: false } },
      { $push: { reports: entry } },
    );
    if (res.matchedCount) return { ...present(entry as never), duplicate: false };
  } catch (e) {
    await discardStoredFiles([stored]);
    throw e;
  }
  await discardStoredFiles([stored]); // lost the race: the other request's file is the record
  const now = await RecceSubmission.findById(sub._id).select('reports').lean();
  const winner = (now?.reports ?? []).find(match);
  if (!winner) throw AppError.conflict('The report could not be saved. Try again.');
  return { ...present(winner as never), duplicate: true };
}

/** Field app: the reports already stored for this login's shop (the phone checks it before uploading again after a lost answer). */
export async function myReports(actor: Actor, siteId: string) {
  const site = await mySite(actor, siteId);
  const sub = await RecceSubmission.findOne({ site: site._id }).select('reports').lean();
  return (sub?.reports ?? []).map((r) => present(r as never));
}

async function reviewerSubmission(actor: Actor, id: string) {
  if (actor.role === 'VENDOR' || actor.role === 'RECCE_EXECUTIVE') throw AppError.forbidden();
  const sub = await RecceSubmission.findById(id).select('project site reports').lean();
  if (!sub) throw AppError.notFound('Submission not found');
  await assertCanSeeProject(actor, sub.project);
  return sub;
}

/** Review side (Operations, Client Servicing, Admin, Management): every report of the submission, newest version first. */
export async function reviewReports(actor: Actor, id: string) {
  const sub = await reviewerSubmission(actor, id);
  return [...(sub.reports ?? [])].sort((a, b) => b.versionNo - a.versionNo || +new Date(b.createdAt ?? 0) - +new Date(a.createdAt ?? 0)).map((r) => present(r as never));
}

/** Review side: the PDF bytes, read from the storage the file was saved in. The caller streams them (private: no public link is ever made). */
export async function reviewReportFile(actor: Actor, id: string, reportId: string, disposition: Disposition) {
  const sub = await reviewerSubmission(actor, id);
  const r = (sub.reports ?? []).find((x) => String(x._id) === reportId);
  if (!r?.file?.key || !r.file.storage) throw AppError.notFound('Report not found');
  const stream = await getStorageFor(r.file.storage as StorageType).stream(r.file.key);
  const name = path.basename(r.file.name ?? 'report.pdf');
  return { stream, header: contentDisposition(disposition, name), size: r.file.size ?? undefined };
}

/** Field app: the same read for the assigned login's own shop (to re-open its own submitted report). */
export async function myReportFile(actor: Actor, siteId: string, reportId: string, disposition: Disposition) {
  const site = await mySite(actor, siteId);
  const sub = await RecceSubmission.findOne({ site: site._id }).select('reports').lean();
  const r = (sub?.reports ?? []).find((x) => String(x._id) === reportId);
  if (!r?.file?.key || !r.file.storage) throw AppError.notFound('Report not found');
  const stream = await getStorageFor(r.file.storage as StorageType).stream(r.file.key);
  return { stream, header: contentDisposition(disposition, path.basename(r.file.name ?? 'report.pdf')), size: r.file.size ?? undefined };
}
