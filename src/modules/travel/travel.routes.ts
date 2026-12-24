import { Router, type Request, type Response } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { authenticate, requireAnyPermission, requireRole } from '../../common/auth.middleware';
import { asyncHandler, ok } from '../../common/http';
import { actorOf, objectId } from '../../common/query';
import { env } from '../../config/env';
import type { UploadedFile } from '../files/file.service';
import * as svc from './travel.service';

/**
 * In-house travel evidence. Field side (mobile): travel mode, odometer evidence, bike journeys, return travel.
 * Review side (web /recce-tracking > Petrol Claim): cross-verification by Recce Operations only. Nothing here moves money.
 */
export const travelRouter = Router();

const upload = multer({ storage: multer.memoryStorage(), defParamCharset: 'utf8', limits: { fileSize: env.MAX_IMAGE_SIZE ?? env.MAX_FILE_SIZE, files: 2 } });
const filesOf = (req: Request) => ((req.files as (UploadedFile & { fieldname: string })[] | undefined) ?? []);
const sendFile = (res: Response, out: { stream: NodeJS.ReadableStream; mimeType: string; size?: number | undefined; name: string }) => {
  res.setHeader('Content-Type', out.mimeType);
  res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(out.name)}`);
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (out.size) res.setHeader('Content-Length', String(out.size));
  // A storage error mid-stream must end the response instead of leaving it hanging with a wrong Content-Length.
  out.stream.on('error', () => { if (!res.headersSent) res.status(502).end(); else res.destroy(); });
  out.stream.pipe(res);
};
const A = actorOf;
const P = '/recce/travel/projects/:projectId';
const projectParam = z.object({ projectId: objectId });
const journeyParam = projectParam.extend({ journeyId: objectId });
const idParam = z.object({ id: objectId });

// In-house person only (a vendor token is refused; the service checks the role again, so Super Admin cannot submit either).
const inhouse = [authenticate, requireRole('RECCE_EXECUTIVE')];
travelRouter.get('/recce/travel/pending', ...inhouse, asyncHandler(async (req, res) => ok(res, await svc.myPending(A(req)))));
travelRouter.get(P, ...inhouse, asyncHandler(async (req, res) => ok(res, await svc.myTravel(A(req), projectParam.parse(req.params).projectId))));
travelRouter.post(`${P}/start`, ...inhouse, upload.any(), asyncHandler(async (req, res) => ok(res, await svc.startWithTravel(A(req), projectParam.parse(req.params).projectId, svc.parseMeta(svc.startMeta, req.body?.meta), filesOf(req)))));
travelRouter.post(`${P}/end`, ...inhouse, upload.any(), asyncHandler(async (req, res) => ok(res, await svc.endWithTravel(A(req), projectParam.parse(req.params).projectId, svc.parseMeta(svc.endMeta, req.body?.meta), filesOf(req), 'END'))));
travelRouter.post(`${P}/complete-end`, ...inhouse, upload.any(), asyncHandler(async (req, res) => ok(res, await svc.endWithTravel(A(req), projectParam.parse(req.params).projectId, svc.parseMeta(svc.endMeta, req.body?.meta), filesOf(req), 'COMPLETE_END'))));
travelRouter.post(`${P}/journeys/start`, ...inhouse, upload.any(), asyncHandler(async (req, res) => ok(res, await svc.startJourney(A(req), projectParam.parse(req.params).projectId, svc.parseMeta(svc.journeyStartMeta, req.body?.meta), filesOf(req)), undefined, 201)));
travelRouter.post(`${P}/journeys/:journeyId/end`, ...inhouse, upload.any(), asyncHandler(async (req, res) => { const p = journeyParam.parse(req.params); ok(res, await svc.endJourney(A(req), p.projectId, p.journeyId, svc.parseMeta(svc.journeyEndMeta, req.body?.meta), filesOf(req))); }));
travelRouter.post(`${P}/journeys/:journeyId/correction`, ...inhouse, upload.any(), asyncHandler(async (req, res) => { const p = journeyParam.parse(req.params); ok(res, await svc.submitCorrection(A(req), p.projectId, p.journeyId, svc.parseMeta(svc.correctionMeta, req.body?.meta), filesOf(req))); }));
travelRouter.post(`${P}/return-travel/declare`, ...inhouse, asyncHandler(async (req, res) => ok(res, await svc.declareReturn(A(req), projectParam.parse(req.params).projectId))));
travelRouter.post(`${P}/return-travel/finish`, ...inhouse, asyncHandler(async (req, res) => ok(res, await svc.finishTravel(A(req), projectParam.parse(req.params).projectId, svc.finishBody.parse(req.body ?? {})))));
travelRouter.get(`${P}/files/:fileId`, ...inhouse, asyncHandler(async (req, res) => { const p = projectParam.extend({ fileId: objectId }).parse(req.params); sendFile(res, await svc.myFile(A(req), p.projectId, p.fileId)); }));

// Recce Operations / Coordinator (Super Admin passes requireRole). Client Servicing, Finance, BD, Management: refused by the role gate.
const ops = [authenticate, requireRole('OPERATIONS', 'RECCE_COORDINATOR')];
// 2026-12-23: reading is also open to the Operation Head / CMD (the service checks who may read).
const viewers = [authenticate];
const approvers = [authenticate, requireAnyPermission('inhouse:approve-head', 'inhouse:approve-cmd')];
travelRouter.get('/cost/petrol-claims', ...viewers, asyncHandler(async (req, res) => ok(res, await svc.reviewList(A(req), svc.reviewQuery.parse(req.query)))));
// 2026-12-24: projects with petrol claims waiting for the Operation Head / CMD (before /:id).
travelRouter.get('/cost/petrol-claims/approvals', ...approvers, asyncHandler(async (req, res) => ok(res, await svc.approverPetrolProjects(A(req)))));
travelRouter.get('/cost/petrol-claims/:id', ...viewers, asyncHandler(async (req, res) => ok(res, await svc.reviewDetail(A(req), idParam.parse(req.params).id))));
travelRouter.get('/cost/petrol-claims/:id/files/:fileId', ...viewers, asyncHandler(async (req, res) => { const p = idParam.extend({ fileId: objectId }).parse(req.params); sendFile(res, await svc.reviewFile(A(req), p.id, p.fileId)); }));
travelRouter.post('/cost/petrol-claims/:id/verify', ...ops, asyncHandler(async (req, res) => ok(res, await svc.verifyEvidence(A(req), idParam.parse(req.params).id, svc.reviewBody.parse(req.body)))));
travelRouter.post('/cost/petrol-claims/:id/request-correction', ...ops, asyncHandler(async (req, res) => ok(res, await svc.requestCorrection(A(req), idParam.parse(req.params).id, svc.correctionRequestBody.parse(req.body)))));
travelRouter.post('/cost/petrol-claims/:id/reject', ...ops, asyncHandler(async (req, res) => ok(res, await svc.rejectEvidence(A(req), idParam.parse(req.params).id, svc.reasonBody.parse(req.body)))));
// 2026-12-23: Operation Head -> CMD approval of a verified petrol claim (stage from the approver's permission).
travelRouter.post('/cost/petrol-claims/:id/approver-approve', ...approvers, asyncHandler(async (req, res) => ok(res, await svc.approverApprove(A(req), idParam.parse(req.params).id, svc.approverApproveBody.parse(req.body)))));
travelRouter.post('/cost/petrol-claims/:id/approver-reject', ...approvers, asyncHandler(async (req, res) => ok(res, await svc.approverReject(A(req), idParam.parse(req.params).id, svc.reasonBody.parse(req.body)))));
