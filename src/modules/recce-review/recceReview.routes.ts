import { Router, type Request } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { env } from '../../config/env';
import { authenticate, requireRole } from '../../common/auth.middleware';
import { AppError } from '../../common/errors';
import { asyncHandler, ok } from '../../common/http';
import { actorOf, objectId } from '../../common/query';
import { GST_RE } from '../sites/site.fields';
import { checkGstForField } from '../vendors/gstPortal.service';
import * as f from './recceReview.field';
import * as r from './recceReview.review';
import { fieldDashboard, performance, performanceQuery } from './recceReview.dashboard';
import { fieldSuspense } from '../suspense/suspense.service';
import { marksBody } from './recceReview.marks';
import { threadQuery } from './recceReview.thread';
import { compareQuery } from './recceReview.versions';
import * as pa from './recceReview.approval';
import * as pt from './recceReview.tracking';
import * as ex from './recceReview.export';
import * as cl from './recceReview.client';
import * as un from './recceReview.units';
import * as rp from './recceReview.report';
import * as sm from './recceReview.salesManager';
import type { Response } from 'express';

const upload = multer({ storage: multer.memoryStorage(), defParamCharset: 'utf8', limits: { fileSize: env.MAX_IMAGE_SIZE, files: 10 } });
const one = (req: Request) => (req.file ? { originalname: req.file.originalname, mimetype: req.file.mimetype, size: req.file.size, buffer: req.file.buffer } : undefined);
const files = (req: Request) => ((req.files as Express.Multer.File[] | undefined) ?? []).map((x) => ({ originalname: x.originalname, mimetype: x.mimetype, size: x.size, buffer: x.buffer }));

/** `meta` is a JSON array in a form-data text field: one object per photo, same order as the files. */
function parseMetas(raw: unknown) {
  let json: unknown;
  try { json = JSON.parse(String(raw ?? '[]')); } catch { throw AppError.badRequest('meta must be a JSON array'); }
  return z.array(f.photoMeta).max(10).parse(json);
}

// Report PDFs are bigger than photos: their own upload limit (the document limit), one file.
const uploadPdf = multer({ storage: multer.memoryStorage(), defParamCharset: 'utf8', limits: { fileSize: env.MAX_FILE_SIZE, files: 1 } });
const sendPdf = (res: Response, out: { stream: NodeJS.ReadableStream; header: string; size?: number | undefined }) => {
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', out.header);
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (out.size) res.setHeader('Content-Length', String(out.size));
  out.stream.pipe(res);
};

const sendCard = (res: Response, out: { stream: NodeJS.ReadableStream; mimeType: string; size?: number | undefined }) => {
  res.setHeader('Content-Type', out.mimeType);
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (out.size) res.setHeader('Content-Length', String(out.size));
  out.stream.pipe(res);
};

/**
 * Field app (vendor and in-house recce mobile logins): only the shops given to this login. A vendor never reaches another
 * vendor's shop: such a shop is reported as not found.
 */
export const recceFieldRouter = Router();
recceFieldRouter.use(authenticate, requireRole('VENDOR', 'RECCE_EXECUTIVE'));
const A = actorOf;
recceFieldRouter.get('/gst/:gstin', asyncHandler(async (req, res) => {
  const gstin = String(req.params.gstin ?? '').trim().toUpperCase();
  if (!GST_RE.test(gstin)) throw AppError.badRequest('Enter a valid 15-character GST number');
  ok(res, await checkGstForField(gstin));
}));
recceFieldRouter.get('/shops', asyncHandler(async (req, res) => {
  const out = await f.myShops(A(req), f.myShopsQuery.parse(req.query));
  // In-house logins also get their suspense on each shop (the project's amount); vendors get nothing extra.
  const s = await fieldSuspense(A(req));
  const by = new Map((s?.projects ?? []).map((p) => [p.projectId, p.amount]));
  ok(res, s ? out.items.map((i: { projectId: string }) => ({ ...i, projectSuspense: by.get(i.projectId) ?? 0 })) : out.items, out.meta);
}));
recceFieldRouter.get('/shops/:siteId', asyncHandler(async (req, res) => ok(res, await f.shopDetail(A(req), f.siteParam.parse(req.params).siteId))));
recceFieldRouter.post('/shops/:siteId/start', asyncHandler(async (req, res) => ok(res, await f.startVisit(A(req), f.siteParam.parse(req.params).siteId))));
recceFieldRouter.put('/shops/:siteId/gst', asyncHandler(async (req, res) => ok(res, await f.saveGst(A(req), f.siteParam.parse(req.params).siteId, f.gstBody.parse(req.body)))));
recceFieldRouter.put('/shops/:siteId/draft', asyncHandler(async (req, res) => ok(res, await f.saveDraft(A(req), f.siteParam.parse(req.params).siteId, f.draftBody.parse(req.body)))));
recceFieldRouter.post('/shops/:siteId/photos', upload.array('photos', 10), asyncHandler(async (req, res) => ok(res, await f.uploadPhotos(A(req), f.siteParam.parse(req.params).siteId, files(req), parseMetas(req.body?.meta)), undefined, 201)));
// The 2D drawing / 3D preview picture of ONE board (multipart, field "file"): stored inside the shop's document with that board.
recceFieldRouter.put('/shops/:siteId/boards/:mediaKey/renders/:kind', upload.single('file'), asyncHandler(async (req, res) => { const p = f.renderParam.parse(req.params); const q = f.renderQuery.parse(req.query); ok(res, await f.saveBoardRender(A(req), p.siteId, p.mediaKey, p.kind, one(req), q.unitKey)); }));
recceFieldRouter.put('/shops/:siteId/photos/order', asyncHandler(async (req, res) => ok(res, await f.reorderPhotos(A(req), f.siteParam.parse(req.params).siteId, f.reorderBody.parse(req.body).ids))));
recceFieldRouter.patch('/shops/:siteId/photos/:photoId', asyncHandler(async (req, res) => { const p = f.photoParam.parse(req.params); ok(res, await f.patchPhoto(A(req), p.siteId, p.photoId, f.photoPatch.parse(req.body))); }));
recceFieldRouter.put('/shops/:siteId/photos/:photoId/annotation', upload.single('edited'), asyncHandler(async (req, res) => {
  const p = f.photoParam.parse(req.params);
  let json: unknown; try { json = JSON.parse(String(req.body?.annotations ?? '[]')); } catch { throw AppError.badRequest('annotations must be a JSON array'); }
  const edited = req.file ? { originalname: req.file.originalname, mimetype: req.file.mimetype, size: req.file.size, buffer: req.file.buffer } : undefined;
  ok(res, await f.annotatePhoto(A(req), p.siteId, p.photoId, f.annotationBody.parse({ annotations: json }), edited));
}));
recceFieldRouter.delete('/shops/:siteId/photos/:photoId', asyncHandler(async (req, res) => { const p = f.photoParam.parse(req.params); ok(res, await f.deletePhoto(A(req), p.siteId, p.photoId, typeof req.query.reason === 'string' ? req.query.reason : undefined)); }));
recceFieldRouter.get('/shops/:siteId/versions/compare', asyncHandler(async (req, res) => ok(res, await f.myCompare(A(req), f.siteParam.parse(req.params).siteId, compareQuery.parse(req.query)))));
recceFieldRouter.get('/shops/:siteId/unit-versions', asyncHandler(async (req, res) => ok(res, await f.myUnitVersions(A(req), f.siteParam.parse(req.params).siteId))));
recceFieldRouter.get('/shops/:siteId/versions', asyncHandler(async (req, res) => ok(res, await f.myVersions(A(req), f.siteParam.parse(req.params).siteId))));
recceFieldRouter.get('/shops/:siteId/photos/:photoId/history', asyncHandler(async (req, res) => { const p = f.photoParam.parse(req.params); ok(res, await f.myPhotoHistory(A(req), p.siteId, p.photoId)); }));
recceFieldRouter.post('/shops/:siteId/correction/submit', asyncHandler(async (req, res) => ok(res, await f.submitCorrection(A(req), f.siteParam.parse(req.params).siteId, z.object({ unitKey: z.string().min(1).max(40).optional() }).parse(req.body ?? {}).unitKey))));
recceFieldRouter.put('/shops/:siteId/correction/measurement', asyncHandler(async (req, res) => ok(res, await f.saveMeasurementCorrection(A(req), f.siteParam.parse(req.params).siteId, req.body))));
recceFieldRouter.post('/shops/:siteId/submit', asyncHandler(async (req, res) => ok(res, await f.submit(A(req), f.siteParam.parse(req.params).siteId, f.submitBody.parse(req.body)))));
// Final report PDF of a submitted version (multipart: file + versionNo, optional scope / lang). Stored where the SERVER's STORAGE_TYPE says.
recceFieldRouter.put('/shops/:siteId/report', uploadPdf.single('file'), asyncHandler(async (req, res) => ok(res, await rp.saveReport(A(req), f.siteParam.parse(req.params).siteId, one(req), rp.reportBody.parse(req.body)))));
recceFieldRouter.get('/shops/:siteId/reports', asyncHandler(async (req, res) => ok(res, await rp.myReports(A(req), f.siteParam.parse(req.params).siteId))));
recceFieldRouter.get('/shops/:siteId/reports/:reportId/file', asyncHandler(async (req, res) => { const p = z.object({ siteId: objectId, reportId: objectId }).parse(req.params); sendPdf(res, await rp.myReportFile(A(req), p.siteId, p.reportId, rp.reportQuery.parse(req.query).disposition)); }));
// Sales manager details of the shop (all optional): JSON for the text fields, multipart "file" for the visiting card.
recceFieldRouter.get('/shops/:siteId/sales-manager', asyncHandler(async (req, res) => ok(res, await sm.mySalesManager(A(req), f.siteParam.parse(req.params).siteId))));
recceFieldRouter.put('/shops/:siteId/sales-manager', asyncHandler(async (req, res) => ok(res, await sm.saveSalesManager(A(req), f.siteParam.parse(req.params).siteId, sm.salesManagerBody.parse(req.body)))));
recceFieldRouter.put('/shops/:siteId/sales-manager/card', upload.single('file'), asyncHandler(async (req, res) => ok(res, await sm.saveCard(A(req), f.siteParam.parse(req.params).siteId, one(req)))));
recceFieldRouter.delete('/shops/:siteId/sales-manager/card', asyncHandler(async (req, res) => ok(res, await sm.removeCard(A(req), f.siteParam.parse(req.params).siteId))));
recceFieldRouter.get('/shops/:siteId/sales-manager/card', asyncHandler(async (req, res) => sendCard(res, await sm.myCardFile(A(req), f.siteParam.parse(req.params).siteId))));
recceFieldRouter.get('/dashboard', asyncHandler(async (req, res) => {
  const dash = await fieldDashboard(A(req));
  const suspense = await fieldSuspense(A(req)); // null for vendors, so their dashboard is unchanged
  ok(res, suspense ? { ...dash, suspense } : dash);
}));
// Thread: no query = last 100 oldest first (original reply); ?limit= and / or ?before= = newest-first page with meta.nextBefore.
recceFieldRouter.get('/shops/:siteId/messages/unread', asyncHandler(async (req, res) => ok(res, await f.shopUnread(A(req), f.siteParam.parse(req.params).siteId))));
recceFieldRouter.post('/shops/:siteId/messages/read', asyncHandler(async (req, res) => ok(res, await f.shopMarkRead(A(req), f.siteParam.parse(req.params).siteId))));
recceFieldRouter.get('/shops/:siteId/messages', asyncHandler(async (req, res) => { const out = await f.shopThread(A(req), f.siteParam.parse(req.params).siteId, threadQuery.parse(req.query)); ok(res, out.items, out.meta); }));
// JSON { body, refs } or multipart (body, refs as a JSON string, one image in `file`).
recceFieldRouter.post('/shops/:siteId/messages', upload.single('file'), asyncHandler(async (req, res) => ok(res, await f.sendShopMessage(A(req), f.siteParam.parse(req.params).siteId, req.body, one(req)), undefined, 201)));
recceFieldRouter.get('/shops/:siteId/activity', asyncHandler(async (req, res) => {
  const site = f.siteParam.parse(req.params).siteId;
  const d = await f.shopDetail(A(req), site); // also proves the shop is this login's
  ok(res, d.submissionId ? await r.timeline(A(req), d.submissionId, r.activityQuery.parse(req.query), true) : []);
}));

/** Review side: Recce Operations, Client Servicing (their projects), Admin and Management (everything, read-only for Management). */
export const recceReviewRouter = Router();
recceReviewRouter.use(authenticate);
recceReviewRouter.get('/inbox', asyncHandler(async (req, res) => { const out = await r.inbox(A(req), r.inboxQuery.parse(req.query)); ok(res, out.items, out.meta); }));
recceReviewRouter.get('/progress', asyncHandler(async (req, res) => ok(res, await r.progress(A(req), r.progressQuery.parse(req.query)))));
recceReviewRouter.get('/performance', asyncHandler(async (req, res) => ok(res, await performance(A(req), performanceQuery.parse(req.query)))));
recceReviewRouter.get('/monitor', asyncHandler(async (req, res) => ok(res, await r.monitorWithNames(A(req)))));
recceReviewRouter.get('/reviewers', asyncHandler(async (req, res) => ok(res, await r.reviewerChoices(A(req)))));
recceReviewRouter.get('/config', asyncHandler(async (req, res) => { if (req.auth!.role === 'VENDOR' || req.auth!.role === 'RECCE_EXECUTIVE') throw AppError.forbidden(); ok(res, await r.readConfig()); }));
recceReviewRouter.put('/config', asyncHandler(async (req, res) => ok(res, await r.saveConfig(A(req), r.configBody.parse(req.body)))));
// Project Approval (Client Servicing / Recce Operations): project-wise and shop-wise views, and photo / measurement decisions.
recceReviewRouter.get('/approval/projects', asyncHandler(async (req, res) => { const out = await pa.approvalProjects(A(req), pa.projectsQuery.parse(req.query)); ok(res, out.items, out.meta); }));
recceReviewRouter.get('/approval/projects/:projectId', asyncHandler(async (req, res) => ok(res, await pa.approvalOverview(A(req), pa.projectParam.parse(req.params).projectId))));
recceReviewRouter.get('/approval/projects/:projectId/shops', asyncHandler(async (req, res) => { const out = await pa.approvalShops(A(req), pa.projectParam.parse(req.params).projectId, pa.shopsQuery.parse(req.query)); ok(res, out); }));
recceReviewRouter.get('/approval/shops/:siteId', asyncHandler(async (req, res) => ok(res, await pa.approvalShopRef(A(req), pa.siteParam.parse(req.params).siteId))));
// Project Tracking (Client Servicing): allocation mind map, shop-wise progress and activity of one project (read-only).
// Operations see every project (visibleProject → reviewProjectFilter).
const trackers = requireRole('OPERATIONS', 'RECCE_COORDINATOR', 'CLIENT_SERVICING', 'SUPER_ADMIN');
recceReviewRouter.get('/tracking/projects/:projectId', trackers, asyncHandler(async (req, res) => ok(res, await pt.trackingOverview(A(req), pa.projectParam.parse(req.params).projectId, pt.trackingShopsQuery.pick({ view: true }).parse(req.query).view))));
recceReviewRouter.get('/tracking/projects/:projectId/shops', trackers, asyncHandler(async (req, res) => { const out = await pt.trackingShops(A(req), pa.projectParam.parse(req.params).projectId, pt.trackingShopsQuery.parse(req.query)); ok(res, out); }));
recceReviewRouter.get('/tracking/projects/:projectId/activity', trackers, asyncHandler(async (req, res) => { const out = await pt.trackingActivity(A(req), pa.projectParam.parse(req.params).projectId, pt.activityQuery.parse(req.query)); ok(res, out.items, out.meta); }));
// Exports (CS / OPS): PDF of every shop, Excel and PPT (Adinn / Lisha template) of fully approved shops.
const sendFile = (res: import('express').Response, file: { buffer: Buffer; name: string; contentType: string }) => {
  res.setHeader('Content-Type', file.contentType);
  res.setHeader('Content-Disposition', `attachment; filename="${file.name}"`);
  res.setHeader('Cache-Control', 'no-store');
  res.send(file.buffer);
};
recceReviewRouter.get('/tracking/projects/:projectId/export/pdf', trackers, asyncHandler(async (req, res) => sendFile(res, await ex.exportPdf(A(req), pa.projectParam.parse(req.params).projectId))));
recceReviewRouter.get('/tracking/projects/:projectId/export/unit-pdf', trackers, asyncHandler(async (req, res) => sendFile(res, await ex.exportPdf(A(req), pa.projectParam.parse(req.params).projectId, ex.unitPdfQuery.parse(req.query)))));
recceReviewRouter.get('/tracking/projects/:projectId/export/excel', trackers, asyncHandler(async (req, res) => sendFile(res, await ex.exportExcel(A(req), pa.projectParam.parse(req.params).projectId, ex.scopeQuery.parse(req.query).scope))));
recceReviewRouter.get('/tracking/projects/:projectId/export/ppt', trackers, asyncHandler(async (req, res) => sendFile(res, await ex.exportPpt(A(req), pa.projectParam.parse(req.params).projectId, ex.pptQuery.parse(req.query).template, ex.scopeQuery.parse(req.query).scope))));
// Client approval (Operations / Client Servicing): board-wise client answer on team-approved boards, size change and revert.
const clientDeciders = requireRole('OPERATIONS', 'CLIENT_SERVICING', 'SUPER_ADMIN');
recceReviewRouter.get('/tracking/projects/:projectId/client', trackers, asyncHandler(async (req, res) => ok(res, await cl.clientBoards(A(req), pa.projectParam.parse(req.params).projectId))));
recceReviewRouter.get('/tracking/projects/:projectId/client/approved', trackers, asyncHandler(async (req, res) => ok(res, await cl.clientApprovedBoards(A(req), pa.projectParam.parse(req.params).projectId))));
recceReviewRouter.post('/tracking/projects/:projectId/client/decide', clientDeciders, asyncHandler(async (req, res) => ok(res, await cl.clientDecide(A(req), pa.projectParam.parse(req.params).projectId, cl.clientDecideBody.parse(req.body)))));
recceReviewRouter.post('/tracking/projects/:projectId/client/revert', clientDeciders, asyncHandler(async (req, res) => ok(res, await cl.clientRevert(A(req), pa.projectParam.parse(req.params).projectId, cl.clientRevertBody.parse(req.body)))));
// Unit-wise review: approve / reject units for the reviewer's own stage, and the voice note on their unit rejection (multipart: file, boardKey, unitKey, versionNo).
recceReviewRouter.post('/submissions/:id/units/decision', asyncHandler(async (req, res) => ok(res, await un.decideUnits(A(req), un.submissionParam.parse(req.params).id, un.unitDecisionBody.parse(req.body)))));
recceReviewRouter.post('/submissions/:id/units/voice-note', upload.single('file'), asyncHandler(async (req, res) => ok(res, await un.addUnitVoiceNote(A(req), un.submissionParam.parse(req.params).id, un.voiceBody.parse(req.body), one(req)), undefined, 201)));
recceReviewRouter.post('/submissions/:id/voice-note', upload.single('file'), asyncHandler(async (req, res) => ok(res, await un.addReviewVoiceNote(A(req), un.submissionParam.parse(req.params).id, un.reviewVoiceBody.parse(req.body), one(req)), undefined, 201)));
recceReviewRouter.post('/submissions/:id/items', asyncHandler(async (req, res) => ok(res, await pa.decideItem(A(req), r.idParam.parse(req.params).id, pa.itemBody.parse(req.body)))));
recceReviewRouter.get('/submissions/:id', asyncHandler(async (req, res) => ok(res, await r.workspace(A(req), r.idParam.parse(req.params).id))));
recceReviewRouter.get('/submissions/:id/versions/compare', asyncHandler(async (req, res) => ok(res, await r.reviewCompare(A(req), r.idParam.parse(req.params).id, compareQuery.parse(req.query)))));
// Final report PDFs of a submission (Recce Operations, Client Servicing, Admin, Management): list, and the bytes through this API.
recceReviewRouter.get('/submissions/:id/sales-manager', asyncHandler(async (req, res) => ok(res, await sm.reviewSalesManager(A(req), z.object({ id: objectId }).parse(req.params).id))));
recceReviewRouter.get('/submissions/:id/sales-manager/card', asyncHandler(async (req, res) => sendCard(res, await sm.reviewCardFile(A(req), z.object({ id: objectId }).parse(req.params).id))));
recceReviewRouter.get('/submissions/:id/reports', asyncHandler(async (req, res) => ok(res, await rp.reviewReports(A(req), r.idParam.parse(req.params).id))));
recceReviewRouter.get('/submissions/:id/reports/:reportId/file', asyncHandler(async (req, res) => { const p = rp.reportParam.parse(req.params); sendPdf(res, await rp.reviewReportFile(A(req), p.id, p.reportId, rp.reportQuery.parse(req.query).disposition)); }));
recceReviewRouter.get('/submissions/:id/versions',asyncHandler(async (req, res) => ok(res, await r.reviewVersions(A(req), r.idParam.parse(req.params).id))));
recceReviewRouter.post('/submissions/:id/start', asyncHandler(async (req, res) => ok(res, await r.markReviewStarted(A(req), r.idParam.parse(req.params).id))));
recceReviewRouter.post('/submissions/:id/decision', asyncHandler(async (req, res) => ok(res, await r.decide(A(req), r.idParam.parse(req.params).id, r.decideBody.parse(req.body)))));
recceReviewRouter.post('/submissions/:id/marks', asyncHandler(async (req, res) => ok(res, await r.applyMarks(A(req), r.idParam.parse(req.params).id, marksBody.parse(req.body)))));
recceReviewRouter.post('/submissions/:id/change-decision', asyncHandler(async (req, res) => ok(res, await r.changeDecision(A(req), r.idParam.parse(req.params).id, r.changeDecisionBody.parse(req.body)))));
recceReviewRouter.post('/submissions/:id/override', asyncHandler(async (req, res) => ok(res, await r.override(A(req), r.idParam.parse(req.params).id, r.overrideBody.parse(req.body)))));
recceReviewRouter.post('/submissions/:id/reopen', asyncHandler(async (req, res) => ok(res, await r.reopen(A(req), r.idParam.parse(req.params).id, r.reopenBody.parse(req.body)))));
recceReviewRouter.put('/submissions/:id/reviewer', asyncHandler(async (req, res) => ok(res, await r.assignReviewer(A(req), r.idParam.parse(req.params).id, r.reviewerBody.parse(req.body)))));
recceReviewRouter.post('/submissions/:id/photos/:photoId/restore', asyncHandler(async (req, res) => { const p = z.object({ id: objectId, photoId: objectId }).parse(req.params); ok(res, await r.restorePhoto(A(req), p.id, p.photoId)); }));
recceReviewRouter.get('/submissions/:id/activity', asyncHandler(async (req, res) => ok(res, await r.reviewTimeline(A(req), r.idParam.parse(req.params).id, r.activityQuery.parse(req.query)))));
recceReviewRouter.get('/submissions/:id/messages/unread', asyncHandler(async (req, res) => ok(res, await r.reviewUnread(A(req), r.idParam.parse(req.params).id))));
recceReviewRouter.post('/submissions/:id/messages/read', asyncHandler(async (req, res) => ok(res, await r.reviewMarkRead(A(req), r.idParam.parse(req.params).id))));
recceReviewRouter.get('/submissions/:id/messages', asyncHandler(async (req, res) => { const out = await r.reviewThread(A(req), r.idParam.parse(req.params).id, threadQuery.parse(req.query)); ok(res, out.items, out.meta); }));
recceReviewRouter.post('/submissions/:id/messages', upload.single('file'), asyncHandler(async (req, res) => ok(res, await r.reviewSendMessage(A(req), r.idParam.parse(req.params).id, req.body, one(req)), undefined, 201)));
