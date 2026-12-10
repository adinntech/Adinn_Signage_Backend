import { Router } from 'express';
import { authenticate, requireAnyPermission, requirePermission } from '../../common/auth.middleware';
import { asyncHandler, ok } from '../../common/http';
import { actorOf } from '../../common/query';
import * as svc from './inhouseApproval.service';

export const inhouseApprovalRouter = Router();
const P = '/inhouse-approval/policy';

// Read: Admin, the approvers and the planners (Operations shows the limit next to each employee's amount).
inhouseApprovalRouter.get(P, authenticate, requireAnyPermission('inhouse:policy', 'inhouse:approve-head', 'inhouse:approve-cmd', 'sites:write'), asyncHandler(async (_req, res) => ok(res, await svc.getPolicy())));
// Change and history: Admin only.
inhouseApprovalRouter.put(P, authenticate, requirePermission('inhouse:policy'), asyncHandler(async (req, res) => ok(res, await svc.updatePolicy(svc.policyBody.parse(req.body ?? {}), actorOf(req)))));
inhouseApprovalRouter.get(`${P}/history`, authenticate, requirePermission('inhouse:policy'), asyncHandler(async (_req, res) => ok(res, await svc.policyHistory())));
