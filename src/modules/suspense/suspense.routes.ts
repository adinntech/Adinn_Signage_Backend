import { Router } from 'express';
import { authenticate, requirePermission } from '../../common/auth.middleware';
import { asyncHandler, ok } from '../../common/http';
import { actorOf, objectId } from '../../common/query';
import * as svc from './suspense.service';

export const suspenseRouter = Router();
const A = (r: { params: Record<string, unknown> }) => svc.assigneeParam.parse(r.params).assigneeId;
const I = (r: { params: Record<string, unknown> }) => svc.idParam.parse(r.params).id;

// Operations: what a chosen in-house person already holds (shown in the allocation warning).
suspenseRouter.get('/cost/inhouse/:assigneeId/suspense-summary', authenticate, requirePermission('sites:write'), asyncHandler(async (req, res) => ok(res, await svc.summaryForAssignee(A(req)))));
// Finance: hand over / settle. Operations: cancel before issue.
suspenseRouter.post('/cost/suspense/:id/issue', authenticate, requirePermission('finance:manage'), asyncHandler(async (req, res) => ok(res, await svc.issue(I(req), actorOf(req)))));
suspenseRouter.post('/cost/suspense/:id/settle', authenticate, requirePermission('finance:manage'), asyncHandler(async (req, res) => ok(res, await svc.settle(I(req), svc.settleBody.parse(req.body), actorOf(req)))));
suspenseRouter.post('/cost/suspense/:id/cancel', authenticate, requirePermission('sites:write'), asyncHandler(async (req, res) => ok(res, await svc.cancel(I(req), actorOf(req)))));
// The in-house login itself: the person is always the token owner.
suspenseRouter.get('/recce/inhouse/suspense-summary', authenticate, asyncHandler(async (req, res) => ok(res, await svc.mySummary(actorOf(req)))));
suspenseRouter.get('/recce/inhouse/projects/:projectId/suspense', authenticate, asyncHandler(async (req, res) => ok(res, await svc.myProject(actorOf(req), objectId.parse(req.params.projectId)))));
