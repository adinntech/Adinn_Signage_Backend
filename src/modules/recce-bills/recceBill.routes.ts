import { Router, type Request, type Response } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { authenticate, requireAnyPermission, requirePermission, requireRole } from '../../common/auth.middleware';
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
// 2026-12-16: approve = verify; verified bills go to the Operation Head together.
recceBillRouter.post('/cost/recce-bills/verify-bulk', ...ops, asyncHandler(async (req, res) => ok(res, await svc.verifyBulk(actorOf(req), svc.verifyBulkBody.parse(req.body ?? {})))));
recceBillRouter.post('/cost/recce-bills/move-to-head', ...ops, asyncHandler(async (req, res) => ok(res, await svc.moveToHead(actorOf(req), svc.moveBody.parse(req.body ?? {})))));
// 2026-12-21: release the CMD-approved overflow above the allocation of one person: CMD only, from the CMD Recce Bills page.
recceBillRouter.post('/cost/recce-bills/overflow/release', authenticate, requirePermission('inhouse:approve-cmd'), asyncHandler(async (req, res) => ok(res, await svc.releaseOverflowOf(actorOf(req), svc.overflowReleaseBody.parse(req.body ?? {})))));
recceBillRouter.post('/cost/recce-bills/:id/unverify', ...ops, asyncHandler(async (req, res) => ok(res, await svc.unverifyBill(actorOf(req), reviewParam.parse(req.params).id))));
recceBillRouter.post('/cost/recce-bills/:id/approve', ...ops, asyncHandler(async (req, res) => ok(res, await svc.approveBill(actorOf(req), reviewParam.parse(req.params).id, svc.reviewBody.parse(req.body)))));
recceBillRouter.post('/cost/recce-bills/:id/reject', ...ops, asyncHandler(async (req, res) => ok(res, await svc.rejectBill(actorOf(req), reviewParam.parse(req.params).id, svc.rejectBody.parse(req.body)))));

// 2026-12-15: Operation Head, then CMD approve the bills Operations approved; CMD's approval settles them.
const approvers = [authenticate, requireAnyPermission('inhouse:approve-head', 'inhouse:approve-cmd')];
const stagePerm = { HEAD: 'inhouse:approve-head', CMD: 'inhouse:approve-cmd' } as const;
recceBillRouter.get('/cost/recce-bills/approvals/counts', ...approvers, asyncHandler(async (req, res) => ok(res, await svc.approverCounts(svc.approverCountsQuery.parse(req.query)))));
recceBillRouter.get('/cost/recce-bills/approvals/projects/:id', ...approvers, asyncHandler(async (req, res) => ok(res, await svc.approverProject(reviewParam.parse(req.params).id))));
recceBillRouter.get('/cost/recce-bills/approvals', ...approvers, asyncHandler(async (req, res) => ok(res, await svc.approverList(svc.approverListQuery.parse(req.query)))));
recceBillRouter.get('/cost/recce-bills/:id/approver-files/:fileId', ...approvers, asyncHandler(async (req, res) => { const p = reviewParam.extend({ fileId: objectId }).parse(req.params); sendFile(res, await svc.approverBillFile(p.id, p.fileId)); }));
for (const stage of ['HEAD', 'CMD'] as const) {
  const path = stage.toLowerCase();
  recceBillRouter.post(`/cost/recce-bills/${path}/bulk`, authenticate, requirePermission(stagePerm[stage]), asyncHandler(async (req, res) => ok(res, await svc.approverBulkApprove(actorOf(req), stage, svc.approverBulk.parse(req.body ?? {})))));
  recceBillRouter.post(`/cost/recce-bills/:id/${path}`, authenticate, requirePermission(stagePerm[stage]), asyncHandler(async (req, res) => ok(res, await svc.approverDecide(actorOf(req), stage, reviewParam.parse(req.params).id, svc.approverDecision.parse(req.body ?? {})))));
}
