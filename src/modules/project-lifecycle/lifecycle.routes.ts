import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { env } from '../../config/env';
import { z } from 'zod';
import { authenticate, requireRole } from '../../common/auth.middleware';
import { asyncHandler, ok } from '../../common/http';
import { actorOf, objectId } from '../../common/query';
import * as svc from './lifecycle.service';
import * as sess from './sessions.service';
import * as trk from './tracking.service';
import * as grant from './tracking.grant';
import * as cap from './capture.service';
import * as auto from './automation.service';
import * as travel from '../travel/travel.service';
import * as ev from './route-evidence';
import * as verify from './route-verify.service';
import * as raw from './stationary-raw.service';

/** Project Start / End work sessions: the field person's own state (mobile) and the read-only view for the office (web). */
export const projectLifecycleRouter = Router();

const field = [authenticate, requireRole('VENDOR', 'RECCE_EXECUTIVE')];
/**
 * Tracking ingest rate limit, counted per login (after authentication, so one person cannot use another's budget). Normal 30 s tracking
 * needs about 2 requests a minute; offline catch-up sends up to 100 fixes per request. Over the limit: 429, the phone keeps its queue.
 */
const ingestLimiter = rateLimit({
  windowMs: 60_000,
  limit: env.NODE_ENV === 'test' ? 10_000 : env.TRACKING_INGEST_RATE_PER_MIN,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `trk:${req.auth?.sub ?? 'anon'}`,
  message: { success: false, error: { code: 'RATE_LIMITED', message: 'Too many tracking uploads, retrying later' } },
});
const A = actorOf;
projectLifecycleRouter.get('/recce/projects/lifecycle', ...field, asyncHandler(async (req, res) => ok(res, await svc.myLifecycles(A(req)))));
projectLifecycleRouter.get('/recce/projects/:projectId/lifecycle', ...field, asyncHandler(async (req, res) => ok(res, await svc.myLifecycle(A(req), svc.projectParam.parse(req.params).projectId))));
projectLifecycleRouter.post('/recce/projects/:projectId/lifecycle/start', ...field, asyncHandler(async (req, res) => { await travel.assertTravelModeOnStart(A(req)); ok(res, await svc.startProject(A(req), svc.projectParam.parse(req.params).projectId, svc.startBody.parse(req.body))); }));
projectLifecycleRouter.post('/recce/projects/:projectId/lifecycle/end', ...field, asyncHandler(async (req, res) => { const pid = svc.projectParam.parse(req.params).projectId; await travel.assertNoOpenBikeJourney(A(req), pid); ok(res, await svc.endProject(A(req), pid, svc.endBody.parse(req.body))); }));
projectLifecycleRouter.post('/recce/projects/:projectId/lifecycle/complete-end', ...field, asyncHandler(async (req, res) => { const pid = svc.projectParam.parse(req.params).projectId; await travel.assertNoOpenBikeJourney(A(req), pid); ok(res, await svc.completeAndEnd(A(req), pid, svc.endBody.parse(req.body))); }));
projectLifecycleRouter.post('/recce/shops/:siteId/upload-intents', ...field, asyncHandler(async (req, res) => ok(res, await svc.createIntents(A(req), z.object({ siteId: objectId }).parse(req.params).siteId, svc.intentBody.parse(req.body).clientIds))));

// Recce Operations / Coordinator / Client Servicing / Super Admin (same roles as Recce Tracking). Read only.
const review = [authenticate, requireRole('OPERATIONS', 'RECCE_COORDINATOR', 'CLIENT_SERVICING')];
// Assignment Follow-up + automatic End history (cross project, read only): Recce Operations / Coordinator only (approved), inside the
// existing project scope. SUPER_ADMIN passes requireRole as everywhere.
const followUp = [authenticate, requireRole('OPERATIONS', 'RECCE_COORDINATOR')];
projectLifecycleRouter.get('/recce-review/tracking/assignment-follow-up', ...followUp, asyncHandler(async (req, res) => ok(res, await auto.assignmentFollowUp(A(req), auto.followUpQuery.parse(req.query)))));
projectLifecycleRouter.get('/recce-review/tracking/auto-end-history', ...followUp, asyncHandler(async (req, res) => ok(res, await auto.autoEndHistory(A(req), auto.autoEndHistoryQuery.parse(req.query)))));
projectLifecycleRouter.get('/recce-review/tracking/projects/:projectId/lifecycle', ...review, asyncHandler(async (req, res) => ok(res, await svc.reviewLifecycles(A(req), svc.projectParam.parse(req.params).projectId))));

// Periodic GPS fixes from the phone (one device service for every active project).
projectLifecycleRouter.post('/recce/tracking/fixes', ...field, ingestLimiter, asyncHandler(async (req, res) => ok(res, await trk.ingestFixes(A(req), trk.fixesBody.parse(req.body)))));
// Android background service: a scoped, revocable permission (issued to the signed-in person for this phone) sends the same batches
// without the app screen. The device id always comes from the permission, never from the body.
projectLifecycleRouter.post('/recce/tracking/grant', ...field, asyncHandler(async (req, res) => ok(res, await grant.issueGrant(A(req), grant.grantBody.parse(req.body).deviceId))));
projectLifecycleRouter.post('/recce/tracking/device-fixes', grant.authenticateGrant, ingestLimiter, asyncHandler(async (req, res) => {
  const body = trk.fixesBody.parse(req.body);
  const r = req as typeof req & { trackingDeviceId?: string; trackingGrantMode?: 'INTERVAL' | 'MOTION' | null };
  ok(res, await trk.ingestFixes(A(req), { ...body, deviceId: r.trackingDeviceId }, { via: 'NATIVE', grantMode: r.trackingGrantMode ?? null }));
}));

// Operations asks the phone of an active session for an extra reading; the phone polls with its tracking grant and answers through the normal fix queue.
projectLifecycleRouter.get('/recce/tracking/capture-requests', grant.authenticateGrant, asyncHandler(async (req, res) => ok(res, await cap.pendingForDevice(A(req), (req as typeof req & { trackingDeviceId?: string }).trackingDeviceId))));
projectLifecycleRouter.post('/recce/tracking/capture-requests/:requestId/ack', grant.authenticateGrant, asyncHandler(async (req, res) => ok(res, await cap.ackCapture(A(req), z.object({ requestId: objectId }).parse(req.params).requestId, cap.ackBody.parse(req.body), (req as typeof req & { trackingDeviceId?: string }).trackingDeviceId, 'POLL'))));

// Recce Sessions + live tracking (read) and Force End (Operations only).
const P = (req: { params: unknown }) => svc.projectParam.parse(req.params).projectId;
const base = '/recce-review/tracking/projects/:projectId';
projectLifecycleRouter.get(`${base}/sessions`, ...review, asyncHandler(async (req, res) => ok(res, await sess.listSessions(A(req), P(req), sess.sessionsQuery.parse(req.query)))));
// Travel distance + session KPIs (summary cards / popups); same filters and guard as the list, no coordinates.
projectLifecycleRouter.get(`${base}/sessions/analytics`, ...review, asyncHandler(async (req, res) => ok(res, await sess.sessionAnalytics(A(req), P(req), sess.sessionsQuery.parse(req.query)))));
projectLifecycleRouter.get(`${base}/sessions/export`, ...review, asyncHandler(async (req, res) => {
  const f = await sess.exportSessions(A(req), P(req), sess.sessionsQuery.parse(req.query));
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${f.filename}"`);
  res.send(f.buffer);
}));
projectLifecycleRouter.get(`${base}/overall-route`, ...review, asyncHandler(async (req, res) => ok(res, await sess.overallRoute(A(req), P(req), sess.overallQuery.parse(req.query)))));
// Road route: only the explicit "Load Road Route" action of the web calls this with confirmed=1 (progressive, eligible pairs only).
projectLifecycleRouter.get(`${base}/sessions/:sessionId/road-route`, ...review, asyncHandler(async (req, res) => { const p = sess.sessionParam.parse(req.params); const q = sess.roadQuery.parse(req.query); const range = q.confirmed && q.fromAt && q.toAt ? { fromAt: new Date(q.fromAt), toAt: new Date(q.toAt) } : null; ok(res, await sess.sessionRoadRoute(A(req), p.projectId, p.sessionId, q.day ?? null, range)); }));
// Route generation state (metadata only, no geometry): REST recovery for the `tracking:route-state` socket events.
// Saved Estimated Road Route (database only: never calls the road service). Same review guard as the road route.
projectLifecycleRouter.get(`${base}/sessions/:sessionId/road-route/saved`, ...review, asyncHandler(async (req, res) => { const p = sess.sessionParam.parse(req.params); const { day } = sess.savedRoadQuery.parse(req.query); ok(res, await sess.sessionSavedRoadRoute(A(req), p.projectId, p.sessionId, day ?? null)); }));
projectLifecycleRouter.get(`${base}/sessions/:sessionId/road-route/state`, ...review, asyncHandler(async (req, res) => { const p = sess.sessionParam.parse(req.params); ok(res, await sess.sessionRoadState(A(req), p.projectId, p.sessionId)); }));
// Dry run of the same scope: upper bound of provider requests, never calls the road service.
projectLifecycleRouter.get(`${base}/sessions/:sessionId/road-route/plan`, ...review, asyncHandler(async (req, res) => { const p = sess.sessionParam.parse(req.params); const { day } = sess.roadQuery.parse(req.query); ok(res, await sess.sessionRoadPlan(A(req), p.projectId, p.sessionId, day ?? null)); }));
projectLifecycleRouter.get(`${base}/sessions/:sessionId/route`,...review, asyncHandler(async (req, res) => { const p = sess.sessionParam.parse(req.params); ok(res, await sess.sessionRoute(A(req), p.projectId, p.sessionId)); }));
projectLifecycleRouter.get(`${base}/sessions/:sessionId/visits`, ...review, asyncHandler(async (req, res) => { const p = sess.sessionParam.parse(req.params); ok(res, await sess.sessionVisits(A(req), p.projectId, p.sessionId)); }));
projectLifecycleRouter.get(`${base}/sessions/:sessionId/alerts`, ...review, asyncHandler(async (req, res) => { const p = sess.sessionParam.parse(req.params); ok(res, await sess.sessionAlerts(A(req), p.projectId, p.sessionId)); }));
projectLifecycleRouter.get(`${base}/start-monitor`, ...review, asyncHandler(async (req, res) => ok(res, await auto.startMonitor(A(req), P(req), auto.monitorQuery.parse(req.query)))));
projectLifecycleRouter.get(`${base}/alerts`, ...review, asyncHandler(async (req, res) => ok(res, await sess.sessionAlerts(A(req), P(req)))));
projectLifecycleRouter.get(`${base}/live`, ...review, asyncHandler(async (req, res) => ok(res, await sess.liveView(A(req), P(req), z.object({ shopId: objectId.optional() }).parse(req.query).shopId))));
projectLifecycleRouter.post(`${base}/sessions/:sessionId/force-end`, authenticate, requireRole('OPERATIONS', 'RECCE_COORDINATOR'), asyncHandler(async (req, res) => { const p = sess.sessionParam.parse(req.params); ok(res, await sess.forceEnd(A(req), p.projectId, p.sessionId, sess.forceEndBody.parse(req.body))); }));
// Phase 7 / 8 route verification. Evidence (gaps, distances, sync holes) is readable by the tracking roles; drawing the full verification
// view, paid Google requests and gap decisions are Recce Operations / Coordinator (+ Super Admin) only.
const opsOnly = [authenticate, requireRole('OPERATIONS', 'RECCE_COORDINATOR')];
const verifyLimiter = rateLimit({ windowMs: 60_000, limit: env.NODE_ENV === 'test' ? 10_000 : 10, standardHeaders: true, legacyHeaders: false, keyGenerator: (req) => `verify:${req.auth?.sub ?? 'anon'}`, message: { success: false, error: { code: 'RATE_LIMITED', message: 'Too many route verification requests, try again in a minute' } } });
projectLifecycleRouter.get(`${base}/sessions/:sessionId/evidence`, ...review, asyncHandler(async (req, res) => { const p = sess.sessionParam.parse(req.params); ok(res, await ev.sessionEvidence(await sess.sessionOf(A(req), p.projectId, p.sessionId))); }));
// Raw 10 s readings of ONE stop (config v4), paged. Same people as the verification view.
projectLifecycleRouter.get(`${base}/sessions/:sessionId/stationary-episodes/:episodeId/observations`, ...opsOnly, asyncHandler(async (req, res) => { const { episodeId, ...rest } = req.params as Record<string, string>; const p = sess.sessionParam.parse(rest); const s = await sess.sessionOf(A(req), p.projectId, p.sessionId); ok(res, await raw.observationsOf(s._id, raw.episodeParam.parse(episodeId), raw.observationsQuery.parse(req.query))); }));
projectLifecycleRouter.get(`${base}/sessions/:sessionId/verification`, ...review, asyncHandler(async (req, res) => { const p = sess.sessionParam.parse(req.params); ok(res, await verify.verificationView(await sess.sessionOf(A(req), p.projectId, p.sessionId) as never)); }));
projectLifecycleRouter.post(`${base}/sessions/:sessionId/road-match`, ...opsOnly, verifyLimiter, asyncHandler(async (req, res) => { const p = sess.sessionParam.parse(req.params); z.object({}).strict().parse(req.body ?? {}); ok(res, await verify.requestRoadMatch(A(req), await sess.sessionOf(A(req), p.projectId, p.sessionId) as never)); }));
projectLifecycleRouter.post(`${base}/sessions/:sessionId/estimated-route`, ...opsOnly, verifyLimiter, asyncHandler(async (req, res) => { const p = sess.sessionParam.parse(req.params); ok(res, await verify.requestEstimate(A(req), await sess.sessionOf(A(req), p.projectId, p.sessionId) as never, verify.estimateBody.parse(req.body ?? {}))); }));
projectLifecycleRouter.post(`${base}/sessions/:sessionId/gaps/:gapId/review`, ...opsOnly, asyncHandler(async (req, res) => { const p = sess.sessionParam.parse(req.params); const gapId = z.string().trim().min(10).max(120).parse(req.params.gapId); ok(res, await ev.reviewGap(A(req), await sess.sessionOf(A(req), p.projectId, p.sessionId) as never, gapId, ev.gapReviewBody.parse(req.body))); }));
projectLifecycleRouter.post(`${base}/sessions/:sessionId/capture-requests`, authenticate, requireRole('OPERATIONS', 'RECCE_COORDINATOR'), asyncHandler(async (req, res) => { const p = cap.captureParam.parse(req.params); ok(res, await cap.requestCapture(A(req), p.projectId, p.sessionId)); }));
projectLifecycleRouter.get(`${base}/sessions/:sessionId/capture-requests/latest`, ...review, asyncHandler(async (req, res) => { const p = cap.captureParam.parse(req.params); ok(res, await cap.latestCapture(A(req), p.projectId, p.sessionId)); }));
