import { Router, type Request, type Response } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { authenticate, requireRole } from '../../common/auth.middleware';
import { asyncHandler, ok } from '../../common/http';
import { actorOf, objectId } from '../../common/query';
import { env } from '../../config/env';
import type { UploadedFile } from '../files/file.service';
import * as svc from './recceBill.service';

/** In-house recce daily bills: the person's own screens (mobile) and Recce Operations' review (web /recce-tracking). */
export const recceBillRouter = Router();

// Bills are pictures / PDFs (up to the general file limit; pictures are checked against the picture limit) and voice notes.
const upload = multer({ storage: multer.memoryStorage(), defParamCharset: 'utf8', limits: { fileSize: env.MAX_FILE_SIZE, files: 60 } });
const filesOf = (req: Request) => ((req.files as (UploadedFile & { fieldname: string })[] | undefined) ?? []);
const P = '/recce/inhouse/projects/:projectId/bills';
const projectParam = z.object({ projectId: objectId });
const billParam = projectParam.extend({ billId: objectId });
const fileParam = billParam.extend({ fileId: objectId });
const reviewParam = z.object({ id: objectId });

const sendFile = (res: Response, out: { stream: NodeJS.ReadableStream; mimeType: string; size?: number | undefined; name: string }) => {
  res.setHeader('Content-Type', out.mimeType);
  res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(out.name)}`);
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (out.size) res.setHeader('Content-Length', String(out.size));
  out.stream.pipe(res);
};

// In-house person only (a vendor token is refused here; the service checks the role again, so Super Admin cannot submit either).
const inhouse = [authenticate, requireRole('RECCE_EXECUTIVE')];
recceBillRouter.get(P, ...inhouse, asyncHandler(async (req, res) => ok(res, await svc.myBills(actorOf(req), projectParam.parse(req.params).projectId))));
recceBillRouter.post(P, ...inhouse, upload.any(), asyncHandler(async (req, res) => {
  const { projectId } = projectParam.parse(req.params);
  ok(res, await svc.submitBills(actorOf(req), projectId, svc.parseMeta(svc.submitMeta, req.body?.meta), filesOf(req)), undefined, 201);
}));
recceBillRouter.get(`${P}/:billId`, ...inhouse, asyncHandler(async (req, res) => { const p = billParam.parse(req.params); ok(res, await svc.myBillDetail(actorOf(req), p.projectId, p.billId)); }));
recceBillRouter.put(`${P}/:billId`, ...inhouse, upload.any(), asyncHandler(async (req, res) => {
  const p = billParam.parse(req.params);
  ok(res, await svc.editBill(actorOf(req), p.projectId, p.billId, svc.parseMeta(svc.editMeta, req.body?.meta), filesOf(req)));
}));
recceBillRouter.get(`${P}/:billId/files/:fileId`, ...inhouse, asyncHandler(async (req, res) => { const p = fileParam.parse(req.params); sendFile(res, await svc.myBillFile(actorOf(req), p.projectId, p.billId, p.fileId)); }));

// Recce Operations / Coordinator (Super Admin passes requireRole); projects limited to their existing scope inside the service.
const ops = [authenticate, requireRole('OPERATIONS', 'RECCE_COORDINATOR')];
recceBillRouter.get('/cost/recce-bills', ...ops, asyncHandler(async (req, res) => ok(res, await svc.reviewList(actorOf(req), svc.reviewListQuery.parse(req.query)))));
recceBillRouter.get('/cost/recce-bills/:id/files/:fileId', ...ops, asyncHandler(async (req, res) => { const p = reviewParam.extend({ fileId: objectId }).parse(req.params); sendFile(res, await svc.reviewBillFile(actorOf(req), p.id, p.fileId)); }));
recceBillRouter.post('/cost/recce-bills/:id/approve', ...ops, asyncHandler(async (req, res) => ok(res, await svc.approveBill(actorOf(req), reviewParam.parse(req.params).id, svc.reviewBody.parse(req.body)))));
recceBillRouter.post('/cost/recce-bills/:id/reject', ...ops, asyncHandler(async (req, res) => ok(res, await svc.rejectBill(actorOf(req), reviewParam.parse(req.params).id, svc.rejectBody.parse(req.body)))));
