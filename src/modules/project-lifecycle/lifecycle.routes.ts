import { Router } from 'express';
import { z } from 'zod';
import { authenticate, requireRole } from '../../common/auth.middleware';
import { asyncHandler, ok } from '../../common/http';
import { actorOf, objectId } from '../../common/query';
import * as svc from './lifecycle.service';

/** Project Start / End work sessions: the field person's own state (mobile) and the read-only view for the office (web). */
export const projectLifecycleRouter = Router();

const field = [authenticate, requireRole('VENDOR', 'RECCE_EXECUTIVE')];
const A = actorOf;
projectLifecycleRouter.get('/recce/projects/lifecycle', ...field, asyncHandler(async (req, res) => ok(res, await svc.myLifecycles(A(req)))));
projectLifecycleRouter.get('/recce/projects/:projectId/lifecycle', ...field, asyncHandler(async (req, res) => ok(res, await svc.myLifecycle(A(req), svc.projectParam.parse(req.params).projectId))));
projectLifecycleRouter.post('/recce/projects/:projectId/lifecycle/start', ...field, asyncHandler(async (req, res) => ok(res, await svc.startProject(A(req), svc.projectParam.parse(req.params).projectId, svc.startBody.parse(req.body)))));
projectLifecycleRouter.post('/recce/projects/:projectId/lifecycle/end', ...field, asyncHandler(async (req, res) => ok(res, await svc.endProject(A(req), svc.projectParam.parse(req.params).projectId, svc.endBody.parse(req.body)))));
projectLifecycleRouter.post('/recce/projects/:projectId/lifecycle/complete-end', ...field, asyncHandler(async (req, res) => ok(res, await svc.completeAndEnd(A(req), svc.projectParam.parse(req.params).projectId, svc.endBody.parse(req.body)))));
projectLifecycleRouter.post('/recce/shops/:siteId/upload-intents', ...field, asyncHandler(async (req, res) => ok(res, await svc.createIntents(A(req), z.object({ siteId: objectId }).parse(req.params).siteId, svc.intentBody.parse(req.body).clientIds))));

// Recce Operations / Coordinator / Client Servicing / Super Admin (same roles as Recce Tracking). Read only.
const review = [authenticate, requireRole('OPERATIONS', 'RECCE_COORDINATOR', 'CLIENT_SERVICING')];
projectLifecycleRouter.get('/recce-review/tracking/projects/:projectId/lifecycle', ...review, asyncHandler(async (req, res) => ok(res, await svc.reviewLifecycles(A(req), svc.projectParam.parse(req.params).projectId))));
