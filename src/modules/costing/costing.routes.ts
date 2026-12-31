import { Router } from 'express';
import { authenticate, requireAnyPermission, requirePermission } from '../../common/auth.middleware';
import { asyncHandler, ok } from '../../common/http';
import { assertProjectAccess } from '../../common/project-access';
import { actorOf } from '../../common/query';
import * as svc from './costing.service';
import * as approval from './planApproval.service';
import * as tracking from './approverTracking.service';
import { exportPdf } from '../recce-review/recceReview.export';
import { reportQuery } from '../recce-review/recceReview.report';

const pid = (r: { params: Record<string, unknown> }) => String(r.params.projectId);
const scopeProj = asyncHandler(async (req, _res, next) => {
  await assertProjectAccess({ id: req.auth!.sub, role: req.auth!.role }, pid(req));
  next();
});
const read = [authenticate, requireAnyPermission('projects:read', 'finance:manage'), scopeProj];
const write = [authenticate, requirePermission('sites:write'), scopeProj];
const P = '/projects/:projectId/cost';

export const costRouter = Router();
// Company rates: everyone who plans can read them, only admin changes them.
costRouter.get('/cost-policy', authenticate, requireAnyPermission('projects:read', 'finance:manage'), asyncHandler(async (_req, res) => ok(res, await svc.getPolicy())));
costRouter.put('/cost-policy', authenticate, requirePermission('finance:manage'), asyncHandler(async (req, res) => ok(res, await svc.updatePolicy(svc.policyBody.parse(req.body), actorOf(req)))));
costRouter.get('/base-locations', authenticate, requireAnyPermission('projects:read', 'finance:manage'), asyncHandler(async (_req, res) => ok(res, await svc.listBases())));
costRouter.post('/base-locations/find', authenticate, requirePermission('sites:write'), asyncHandler(async (req, res) => ok(res, await svc.findPlace(svc.findPlaceBody.parse(req.body)))));
costRouter.post('/base-locations', authenticate, requirePermission('sites:write'), asyncHandler(async (req, res) => ok(res, await svc.addBase(svc.baseBody.parse(req.body), actorOf(req)))));
costRouter.delete('/base-locations/:id', authenticate, requirePermission('finance:manage'), asyncHandler(async (req, res) => ok(res, await svc.removeBase(String(req.params.id), actorOf(req)))));
costRouter.get(P, ...read, asyncHandler(async (req, res) => ok(res, await svc.getPlan(pid(req)))));
costRouter.get(`${P}/readiness`, ...read, asyncHandler(async (req, res) => ok(res, await svc.planReadiness(pid(req)))));
costRouter.post(`${P}/sync`, ...write, asyncHandler(async (req, res) => ok(res, await svc.syncLegs(pid(req), actorOf(req)))));
costRouter.post(`${P}/suggest`, ...write, asyncHandler(async (req, res) => ok(res, await svc.suggestPlan(pid(req), svc.suggestBody.parse(req.body ?? {}), actorOf(req)))));
costRouter.get(`${P}/shops`, ...read, asyncHandler(async (req, res) => ok(res, await svc.planShops(pid(req)))));
costRouter.get(`${P}/history`, ...read, asyncHandler(async (req, res) => ok(res, await svc.planHistory(pid(req)))));
costRouter.post(`${P}/edit-shops`, ...write, asyncHandler(async (req, res) => ok(res, await svc.editPlanShops(pid(req), svc.editShopsBody.parse(req.body), actorOf(req)))));
// The vendor's price per shop, corrected from the route card (Vendor master permission as well as planning).
costRouter.put(`${P}/vendor-rate`, ...write, requirePermission('vendors:manage'), asyncHandler(async (req, res) => ok(res, await svc.editVendorRate(pid(req), svc.vendorRateBody.parse(req.body), actorOf(req)))));
costRouter.post(`${P}/choose`, ...write, asyncHandler(async (req, res) => ok(res, await svc.chooseArea(pid(req), svc.chooseBody.parse(req.body), actorOf(req)))));
costRouter.put(P, ...write, asyncHandler(async (req, res) => ok(res, await svc.saveLegs(pid(req), svc.legsBody.parse(req.body), actorOf(req)))));
costRouter.put(`${P}/legs/:key/far-price`, ...write, asyncHandler(async (req, res) => ok(res, await svc.setFarPrice(pid(req), String(req.params.key), svc.farPriceBody.parse(req.body), actorOf(req)))));
costRouter.put(`${P}/legs/:key/trip`, ...write, asyncHandler(async (req, res) => ok(res, await svc.editLegTrip(pid(req), String(req.params.key), svc.tripBody.parse(req.body), actorOf(req)))));
costRouter.post(`${P}/legs/:key/split-preview`, ...write, asyncHandler(async (req, res) => ok(res, await svc.splitPreview(pid(req), String(req.params.key), svc.splitPreviewBody.parse(req.body)))));
costRouter.get(`${P}/legs/:key/options`, ...read, asyncHandler(async (req, res) => ok(res, await svc.legOptions(pid(req), String(req.params.key), svc.legOptionsQuery.parse(req.query)))));
costRouter.post(`${P}/split-to-vendor`, ...write, asyncHandler(async (req, res) => ok(res, await svc.splitShareToVendor(pid(req), svc.splitShareBody.parse(req.body), actorOf(req)))));
costRouter.get(`${P}/legs/:key/map-links`, ...read, asyncHandler(async (req, res) => ok(res, await svc.legMapLinks(pid(req), String(req.params.key)))));
costRouter.post(`${P}/legs/:key/route`, ...write, asyncHandler(async (req, res) => ok(res, await svc.routeLeg(pid(req), String(req.params.key), actorOf(req)))));
// Send for Approval: every plan now goes to the Operation Head (CMD for in-house amounts above the limit), one version per send.
costRouter.post(`${P}/submit`, ...write, asyncHandler(async (req, res) => ok(res, await approval.submitForApproval(pid(req), approval.submitBody.parse(req.body ?? {}), actorOf(req)))));
// Approver queues across every project (Operation Head and CMD see all projects).
const approver = [authenticate, requireAnyPermission('inhouse:approve-head', 'inhouse:approve-cmd')];
costRouter.get('/plan-approvals', ...approver, asyncHandler(async (req, res) => ok(res, await approval.approvalQueue(approval.queueQuery.parse(req.query)))));
costRouter.get('/plan-approvals/summary', ...approver, asyncHandler(async (_req, res) => ok(res, await approval.approvalSummary())));
// Project Tracking (Operation Head / CMD, read only): every project's latest plan, money, bills and progress.
costRouter.get('/approver-tracking', ...approver, asyncHandler(async (_req, res) => ok(res, await tracking.trackingOverview())));
costRouter.get('/approver-tracking/projects/:projectId', ...approver, asyncHandler(async (req, res) => ok(res, await tracking.trackingProject(pid(req)))));
// Project Tracking files (read only, private streams): rate card PDF, the phone's report PDF of a shop version, the recce report.
const sendPdf = (res: import('express').Response, out: { stream: NodeJS.ReadableStream; header: string; size?: number | undefined }) => {
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', out.header);
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (out.size) res.setHeader('Content-Length', String(out.size));
  out.stream.pipe(res);
};
costRouter.get('/approver-tracking/projects/:projectId/rate-card', ...approver, asyncHandler(async (req, res) => ok(res, await tracking.trackingRateCard(pid(req)))));
costRouter.get('/approver-tracking/projects/:projectId/rate-card/:revision/pdf', ...approver, asyncHandler(async (req, res) => sendPdf(res, await tracking.trackingRateCardPdf(pid(req), Number(req.params.revision), reportQuery.parse(req.query).disposition))));
costRouter.get('/approver-tracking/projects/:projectId/reports/:submissionId/:reportId', ...approver, asyncHandler(async (req, res) => sendPdf(res, await tracking.trackingReportFile(pid(req), String(req.params.submissionId), String(req.params.reportId), reportQuery.parse(req.query).disposition))));
// The Recce Tracking PDF (all shops, front photo). Its reader allows the review roles only; the Signage Head / CMD read every
// project anyway, so it is built as the Management view (read only, nothing is changed).
costRouter.get('/approver-tracking/projects/:projectId/export/pdf', ...approver, asyncHandler(async (req, res) => {
  const file = await exportPdf({ ...actorOf(req), role: 'MANAGEMENT' }, pid(req));
  res.setHeader('Content-Type', file.contentType);
  res.setHeader('Content-Disposition', `attachment; filename="${file.name}"`);
  res.setHeader('Cache-Control', 'no-store');
  res.send(file.buffer);
}));
costRouter.get('/approver-tracking/projects/:projectId/flow', ...approver, asyncHandler(async (req, res) => ok(res, await tracking.trackingFlow(pid(req)))));
costRouter.get('/approver-tracking/projects/:projectId/records', ...approver, asyncHandler(async (req, res) => ok(res, await tracking.trackingRecords(pid(req)))));
costRouter.get(`${P}/vendor-workload`, ...read, asyncHandler(async (req, res) => ok(res, await approval.vendorWorkload(pid(req)))));
costRouter.get(`${P}/inhouse-workload`, ...read, asyncHandler(async (req, res) => ok(res, await approval.inhouseWorkload(pid(req)))));
costRouter.get(`${P}/approval`, ...read, asyncHandler(async (req, res) => ok(res, await approval.getApproval(pid(req)))));
costRouter.post(`${P}/approval/head`, authenticate, requirePermission('inhouse:approve-head'), scopeProj, asyncHandler(async (req, res) => ok(res, await approval.headDecision(pid(req), approval.headBody.parse(req.body ?? {}), actorOf(req)))));
costRouter.post(`${P}/approval/head/bulk`, authenticate, requirePermission('inhouse:approve-head'), scopeProj, asyncHandler(async (req, res) => ok(res, await approval.headBulk(pid(req), approval.bulkBody.parse(req.body ?? {}), actorOf(req)))));
costRouter.post(`${P}/approval/cmd/bulk`, authenticate, requirePermission('inhouse:approve-cmd'), scopeProj, asyncHandler(async (req, res) => ok(res, await approval.cmdBulk(pid(req), approval.bulkBody.parse(req.body ?? {}), actorOf(req)))));
costRouter.post(`${P}/approval/cmd`, authenticate, requirePermission('inhouse:approve-cmd'), scopeProj, asyncHandler(async (req, res) => ok(res, await approval.cmdDecision(pid(req), approval.cmdBody.parse(req.body ?? {}), actorOf(req)))));
costRouter.post(`${P}/road-path`, ...read, asyncHandler(async (req, res) => ok(res, await svc.roadPath(pid(req), svc.roadPathBody.parse(req.body)))));
costRouter.post(`${P}/submit`, ...write, asyncHandler(async (req, res) => ok(res, await svc.submitPlan(pid(req), svc.submitBody.parse(req.body ?? {}), actorOf(req)))));
costRouter.post(`${P}/decide`, authenticate, requirePermission('finance:manage'), scopeProj, asyncHandler(async (req, res) => ok(res, await svc.decideApproval(pid(req), svc.decideBody.parse(req.body), actorOf(req)))));
costRouter.post(`${P}/assign`, ...write, asyncHandler(async (req, res) => {
  const r = await svc.assignPlan(pid(req), actorOf(req));
  // Operation Head flow: the same click also puts the approved shops on the approved person's / vendor's phone.
  const auto = await svc.autoAssignApproved(pid(req), actorOf(req));
  ok(res, auto?.given ? { ...r, ...(await svc.getPlan(pid(req))) } : r);
}));
costRouter.get(`${P}/logins`, ...read, asyncHandler(async (req, res) => ok(res, await svc.legLogins(pid(req)))));
costRouter.post(`${P}/assign-logins`, ...write, asyncHandler(async (req, res) => ok(res, await svc.assignLogins(pid(req), svc.loginsBody.parse(req.body), actorOf(req)))));
// Re-works each in-house person's suspense from the shops they hold now (same thing that runs after every allocation).
costRouter.post(`${P}/suspense-sync`, ...write, asyncHandler(async (req, res) => { await svc.syncInhouseSuspense(pid(req), actorOf(req)); ok(res, { synced: true }); }));
costRouter.post(`${P}/client-decision`, ...write, asyncHandler(async (req, res) => ok(res, await svc.clientDecision(pid(req), svc.clientBody.parse(req.body), actorOf(req)))));
