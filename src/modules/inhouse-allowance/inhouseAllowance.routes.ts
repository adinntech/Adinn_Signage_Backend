import { Router } from 'express';
import { z } from 'zod';
import { authenticate, requirePermission, requireRole } from '../../common/auth.middleware';
import { routingBody } from '../mailSettings/mailRouting.validators';
import { routingOf, saveRouting } from '../mailSettings/mailRouting.service';
import { asyncHandler, ok } from '../../common/http';
import { actorOf, objectId } from '../../common/query';
import * as svc from './inhouseAllowance.service';

export const inhouseAllowanceRouter = Router();
// Recce Operations and Finance (and the Super Admin) manage the in-house payee details and send the allowance request.
inhouseAllowanceRouter.use('/inhouse-allowance', authenticate, requireRole('OPERATIONS', 'FINANCE'));
const P = '/inhouse-allowance';
// 2026-12-15: suspense released in two parts; the balance goes once the first release is cleared by approved bills.
inhouseAllowanceRouter.get(`${P}/balance-releases`, asyncHandler(async (_req, res) => ok(res, await svc.balanceReleases())));
inhouseAllowanceRouter.post(`${P}/balance-releases/:id/release`, asyncHandler(async (req, res) => ok(res, await svc.releaseBalance(objectId.parse(req.params.id), actorOf(req)))));
inhouseAllowanceRouter.post(`${P}/return-mail`, asyncHandler(async (req, res) => ok(res, await svc.mailExcessReturn(z.object({ projectId: objectId }).parse(req.body).projectId, actorOf(req)))));
inhouseAllowanceRouter.get(`${P}/people`, asyncHandler(async (_req, res) => ok(res, await svc.listInhouse())));
inhouseAllowanceRouter.get(`${P}/people/:userId`, asyncHandler(async (req, res) => ok(res, await svc.getProfile(svc.userParam.parse(req.params).userId))));
inhouseAllowanceRouter.put(`${P}/people/:userId`, asyncHandler(async (req, res) => ok(res, await svc.saveProfile(svc.userParam.parse(req.params).userId, svc.bankBody.parse(req.body), actorOf(req)))));
inhouseAllowanceRouter.get(`${P}/requests`, asyncHandler(async (req, res) => {
  const q = z.object({ projectId: objectId.optional(), userId: objectId.optional() }).parse(req.query);
  ok(res, await svc.listRequests(q));
}));
// 2026-12-24: the To / Cc / Bcc of the CMD approval and overflow mails (same as Admin > Mail settings: INHOUSE_ALLOWANCE).
inhouseAllowanceRouter.get(`${P}/recipients`, asyncHandler(async (_req, res) => ok(res, await routingOf('INHOUSE_ALLOWANCE'))));
inhouseAllowanceRouter.put(`${P}/recipients`, asyncHandler(async (req, res) => {
  const now = await routingOf('INHOUSE_ALLOWANCE');
  const body = routingBody.parse({ replyTo: now.isDefault ? null : now.replyTo ?? null, autoConfirm: now.autoConfirm ?? false, ...req.body });
  await saveRouting('INHOUSE_ALLOWANCE', body, actorOf(req));
  ok(res, await routingOf('INHOUSE_ALLOWANCE'));
}));
// 2026-12-24: CMD only: history of the CMD approval / overflow mails, and resend of a failed one.
inhouseAllowanceRouter.get('/inhouse-mails', authenticate, requirePermission('inhouse:approve-cmd'), asyncHandler(async (req, res) => ok(res, await svc.mailHistory(svc.mailHistoryQuery.parse(req.query)))));
inhouseAllowanceRouter.get('/inhouse-mails/:id', authenticate, requirePermission('inhouse:approve-cmd'), asyncHandler(async (req, res) => ok(res, await svc.mailDetail(z.string().trim().min(3).max(80).parse(req.params.id)))));
inhouseAllowanceRouter.post('/inhouse-mails/:id/resend', authenticate, requirePermission('inhouse:approve-cmd'), asyncHandler(async (req, res) => ok(res, await svc.resendMail(z.string().trim().min(3).max(80).parse(req.params.id), actorOf(req)))));
// 2026-12-24: the manual allowance mail is removed (CMD approval / overflow release mail by themselves).
