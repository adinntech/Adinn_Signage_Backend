import { Router } from 'express';
import { authenticate, requireRole } from '../../common/auth.middleware';
import { AppError } from '../../common/errors';
import { asyncHandler, ok } from '../../common/http';
import { actorOf } from '../../common/query';
import * as pa from '../recce-review/recceReview.approval';
import * as s from './bomLink.service';
import * as feed from './bomLink.feed';

/**
 * Link to BOM Studio (the separate signage-bom app, /api/v1/bom-link):
 *  - POST /launch: a BOM login gets the address that opens BOM Studio already signed in.
 *  - POST /projects/:projectId/send: the client-approved boards go to BOM Studio as draft projects.
 *  - GET  /projects/:projectId/sent: what was sent already.
 *  - GET  /feed/projects and /feed/projects/:projectId/boards: BOM Studio PULLS the client-approved boards (read only;
 *         signed by the BOM Studio server with the shared secret, not with a CRM login).
 */
export const bomLinkRouter = Router();

// Pull feed first: it has its own (service token) authentication; the CRM login middleware below must not see it.
bomLinkRouter.get('/feed/projects', feed.feedAuth, asyncHandler(async (req, res) => ok(res, await feed.feedProjects(typeof req.query.q === 'string' ? req.query.q : undefined))));
bomLinkRouter.get('/feed/projects/:projectId/boards', feed.feedAuth, asyncHandler(async (req, res) => ok(res, await feed.feedBoards(pa.projectParam.parse(req.params).projectId))));

bomLinkRouter.use(authenticate);

bomLinkRouter.post('/launch', asyncHandler(async (req, res) => {
  if (!req.auth) throw AppError.unauthorized();
  ok(res, { url: await s.launchUrl(req.auth.role, req.auth.sub) });
}));

const senders = requireRole('OPERATIONS', 'RECCE_COORDINATOR', 'CLIENT_SERVICING', 'SUPER_ADMIN');
bomLinkRouter.post('/projects/:projectId/send', senders, asyncHandler(async (req, res) => ok(res, await s.sendApprovedBoards(actorOf(req), pa.projectParam.parse(req.params).projectId))));
bomLinkRouter.get('/projects/:projectId/sent', senders, asyncHandler(async (req, res) => ok(res, await s.sentBoards(pa.projectParam.parse(req.params).projectId))));
