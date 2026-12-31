import { Router, type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { authenticate, requireAnyPermission, requireRole } from '../../common/auth.middleware';
import { asyncHandler, ok } from '../../common/http';
import { actorOf, objectId } from '../../common/query';
import { env } from '../../config/env';
import type { UploadedFile } from '../files/file.service';
import * as svc from './shopRefusal.service';
import * as pay from '../vendor-payments/vendorPayment.service';

/** Shop refusal with visit proof: the field person's own shops (mobile) and the review / revert / vendor money of Recce Tracking (web). */
export const shopRefusalRouter = Router();

const upload = multer({ storage: multer.memoryStorage(), defParamCharset: 'utf8', limits: { fileSize: env.MAX_FILE_SIZE, files: svc.MAX_VOICE + 2 } });
const filesOf = (req: Request) => ((req.files as (UploadedFile & { fieldname: string })[] | undefined) ?? []);
const siteParam = z.object({ siteId: objectId });
const idParam = z.object({ id: objectId });

const sendFile = (res: Response, out: { stream: NodeJS.ReadableStream; mimeType: string; size?: number | undefined; name: string }) => {
  res.setHeader('Content-Type', out.mimeType);
  res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(out.name)}`);
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (out.size) res.setHeader('Content-Length', String(out.size));
  out.stream.pipe(res);
};

// Vendor and in-house recce logins, own shops only (checked again in the service through the shop assignment).
const field = [authenticate, requireRole('VENDOR', 'RECCE_EXECUTIVE')];
shopRefusalRouter.get('/recce/shops/:siteId/refusal', ...field, asyncHandler(async (req, res) => ok(res, await svc.fieldRefusal(actorOf(req), siteParam.parse(req.params).siteId))));
shopRefusalRouter.post('/recce/shops/:siteId/refusal', ...field, upload.any(), asyncHandler(async (req, res) => {
  const out = await svc.submitRefusal(actorOf(req), siteParam.parse(req.params).siteId, svc.parseMeta(req.body?.meta), filesOf(req));
  ok(res, out, undefined, out.replayed ? 200 : 201);
}));
shopRefusalRouter.get('/recce/shops/:siteId/refusal/:refusalId/files/:fileId', ...field, asyncHandler(async (req, res) => {
  const p = siteParam.extend({ refusalId: objectId, fileId: objectId }).parse(req.params);
  sendFile(res, await svc.fieldFile(actorOf(req), p.siteId, p.refusalId, p.fileId));
}));

// Client Servicing OR Recce Operations / Coordinator (Super Admin passes requireRole); project visibility as in Recce Review.
const review = [authenticate, requireRole('OPERATIONS', 'RECCE_COORDINATOR', 'CLIENT_SERVICING')];
shopRefusalRouter.get('/recce-review/projects/:projectId/refusals', ...review, asyncHandler(async (req, res) => {
  ok(res, await svc.projectRefusals(actorOf(req), z.object({ projectId: objectId }).parse(req.params).projectId, svc.listQuery.parse(req.query)));
}));
shopRefusalRouter.get('/recce-review/shops/:siteId/refusals', ...review, asyncHandler(async (req, res) => ok(res, await svc.shopRefusals(actorOf(req), siteParam.parse(req.params).siteId))));
shopRefusalRouter.get('/recce-review/refusals/:id/files/:fileId', ...review, asyncHandler(async (req, res) => {
  const p = idParam.extend({ fileId: objectId }).parse(req.params);
  sendFile(res, await svc.reviewFile(actorOf(req), p.id, p.fileId));
}));
shopRefusalRouter.post('/recce-review/refusals/:id/approve', ...review, asyncHandler(async (req, res) => ok(res, await svc.approveRefusal(actorOf(req), idParam.parse(req.params).id, svc.decisionBody.parse(req.body ?? {})))));
shopRefusalRouter.post('/recce-review/refusals/:id/reject', ...review, asyncHandler(async (req, res) => ok(res, await svc.rejectRefusal(actorOf(req), idParam.parse(req.params).id, svc.rejectBody.parse(req.body ?? {})))));
shopRefusalRouter.post('/recce-review/refusals/:id/revert', ...review, asyncHandler(async (req, res) => ok(res, await svc.revertRefusal(actorOf(req), idParam.parse(req.params).id, svc.revertBody.parse(req.body ?? {})))));

// Recce Tracking -> Recce Bills -> Vendor: consolidated vendor amounts (Recce Operations / Coordinator / Super Admin).
// 2026-12-29: Operation Head / CMD read the same vendor money (permission inhouse:approve-head / -cmd), every project, read only.
const OPS_ROLES = ['OPERATIONS', 'RECCE_COORDINATOR', 'SUPER_ADMIN'];
const opsOrApprover = (req: Request, res: Response, next: NextFunction) =>
  requireRole('OPERATIONS', 'RECCE_COORDINATOR')(req, res, (e?: unknown) => (e ? requireAnyPermission('inhouse:approve-head', 'inhouse:approve-cmd')(req, res, next) : next()));
const isApprover = (req: Request) => !OPS_ROLES.includes(String(req.auth?.role));
shopRefusalRouter.get('/cost/vendor-summary', authenticate, opsOrApprover, asyncHandler(async (req, res) => {
  ok(res, await svc.vendorSummary(actorOf(req), z.object({ projectId: objectId }).strict().parse(req.query).projectId, isApprover(req)));
}));
shopRefusalRouter.get('/cost/vendor-projects', authenticate, requireAnyPermission('inhouse:approve-head', 'inhouse:approve-cmd'), asyncHandler(async (_req, res) => ok(res, await svc.vendorProjects())));
// One vendor shop of that summary: boards + recce / refusal history (read only).
shopRefusalRouter.get('/cost/vendor-summary/shops/:siteId', authenticate, opsOrApprover, asyncHandler(async (req, res) => {
  const q = z.object({ projectId: objectId }).strict().parse(req.query);
  ok(res, await svc.vendorShopDetail(actorOf(req), q.projectId, siteParam.parse(req.params).siteId, isApprover(req)));
}));
// 2026-12-30: vendor payment release mail to Accounts. Recce Operations / Coordinator only (Head / CMD only read the summary).
const opsOnly = [authenticate, requireRole('OPERATIONS', 'RECCE_COORDINATOR')];
shopRefusalRouter.post('/cost/vendor-payments', ...opsOnly, asyncHandler(async (req, res) => ok(res, await pay.sendVendorPayment(actorOf(req), pay.sendBody.parse(req.body ?? {})), undefined, 201)));
shopRefusalRouter.post('/cost/vendor-payments/:id/resend', ...opsOnly, asyncHandler(async (req, res) => ok(res, await pay.resendVendorPayment(actorOf(req), idParam.parse(req.params).id))));
