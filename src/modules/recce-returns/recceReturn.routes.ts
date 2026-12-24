import { Router, type Request, type Response } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { authenticate, requireRole } from '../../common/auth.middleware';
import { asyncHandler, ok } from '../../common/http';
import { actorOf, objectId } from '../../common/query';
import { env } from '../../config/env';
import type { UploadedFile } from '../files/file.service';
import * as svc from './recceReturn.service';

/** In-house recce cash returns: the person's own screens (mobile) and Recce Operations' review (web /recce-tracking). */
export const recceReturnRouter = Router();

const upload = multer({ storage: multer.memoryStorage(), defParamCharset: 'utf8', limits: { fileSize: env.MAX_FILE_SIZE, files: 60 } });
const filesOf = (req: Request) => ((req.files as (UploadedFile & { fieldname: string })[] | undefined) ?? []);
const P = '/recce/inhouse/projects/:projectId/returns';
const projectParam = z.object({ projectId: objectId });
const returnParam = projectParam.extend({ returnId: objectId });
const fileParam = returnParam.extend({ fileId: objectId });
const reviewParam = z.object({ id: objectId });

const sendFile = (res: Response, out: { stream: NodeJS.ReadableStream; mimeType: string; size?: number | undefined; name: string }) => {
  res.setHeader('Content-Type', out.mimeType);
  res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(out.name)}`);
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (out.size) res.setHeader('Content-Length', String(out.size));
  out.stream.pipe(res);
};

// In-house person only: a vendor token is refused here (403), and the service checks the role again.
const inhouse = [authenticate, requireRole('RECCE_EXECUTIVE')];
recceReturnRouter.get(P, ...inhouse, asyncHandler(async (req, res) => ok(res, await svc.myReturns(actorOf(req), projectParam.parse(req.params).projectId))));
recceReturnRouter.post(P, ...inhouse, upload.any(), asyncHandler(async (req, res) => {
  const { projectId } = projectParam.parse(req.params);
  ok(res, await svc.submitReturns(actorOf(req), projectId, svc.parseMeta(svc.submitMeta, req.body?.meta), filesOf(req)), undefined, 201);
}));
recceReturnRouter.get(`${P}/:returnId`, ...inhouse, asyncHandler(async (req, res) => { const p = returnParam.parse(req.params); ok(res, await svc.myReturnDetail(actorOf(req), p.projectId, p.returnId)); }));
recceReturnRouter.put(`${P}/:returnId`, ...inhouse, upload.any(), asyncHandler(async (req, res) => {
  const p = returnParam.parse(req.params);
  ok(res, await svc.editReturn(actorOf(req), p.projectId, p.returnId, svc.parseMeta(svc.editMeta, req.body?.meta), filesOf(req)));
}));
recceReturnRouter.get(`${P}/:returnId/files/:fileId`, ...inhouse, asyncHandler(async (req, res) => { const p = fileParam.parse(req.params); sendFile(res, await svc.myReturnFile(actorOf(req), p.projectId, p.returnId, p.fileId)); }));

// Recce Operations / Coordinator (Super Admin passes requireRole); projects limited to their existing scope inside the service.
const ops = [authenticate, requireRole('OPERATIONS', 'RECCE_COORDINATOR')];
// 2026-12-23: reading is also open to the Operation Head / CMD (view only); the service checks who may read. Approve / reject stay Operations only.
const viewers = [authenticate];
recceReturnRouter.get('/cost/recce-returns', ...viewers, asyncHandler(async (req, res) => ok(res, await svc.reviewList(actorOf(req), svc.reviewListQuery.parse(req.query)))));
recceReturnRouter.get('/cost/recce-returns/:id/files/:fileId', ...viewers, asyncHandler(async (req, res) => { const p = reviewParam.extend({ fileId: objectId }).parse(req.params); sendFile(res, await svc.reviewReturnFile(actorOf(req), p.id, p.fileId)); }));
recceReturnRouter.post('/cost/recce-returns/:id/approve', ...ops, asyncHandler(async (req, res) => ok(res, await svc.approveReturn(actorOf(req), reviewParam.parse(req.params).id, svc.reviewBody.parse(req.body)))));
recceReturnRouter.post('/cost/recce-returns/:id/reject', ...ops, asyncHandler(async (req, res) => ok(res, await svc.rejectReturn(actorOf(req), reviewParam.parse(req.params).id, svc.rejectBody.parse(req.body)))));
