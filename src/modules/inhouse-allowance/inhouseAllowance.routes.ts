import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { authenticate, requirePermission, requireRole } from '../../common/auth.middleware';
import { routingBody } from '../mailSettings/mailRouting.validators';
import { routingOf, saveRouting } from '../mailSettings/mailRouting.service';
import { asyncHandler, ok } from '../../common/http';
import { actorOf, objectId } from '../../common/query';
import * as svc from './inhouseAllowance.service';
import { checkRequestReplies } from '../mailReplies/replyMailbox';
import { permissionsFor } from '../roles/roles';
import { assertProjectAccess } from '../../common/project-access';

export const inhouseAllowanceRouter = Router();
// Recce Operations and Finance (and the Super Admin) manage the in-house payee details and send the allowance request.
inhouseAllowanceRouter.use('/inhouse-allowance', authenticate, requireRole('OPERATIONS', 'FINANCE'));
const P = '/inhouse-allowance';
// 2026-12-15: suspense released in two parts; the balance goes once the first release is cleared by approved bills.
inhouseAllowanceRouter.get(`${P}/balance-releases`, asyncHandler(async (_req, res) => ok(res, await svc.balanceReleases())));
inhouseAllowanceRouter.post(`${P}/balance-releases/:id/release`, asyncHandler(async (req, res) => ok(res, await svc.releaseBalance(objectId.parse(req.params.id), actorOf(req), svc.releaseBody.parse(req.body ?? {}).message))));
// 2026-12-28: the reply box of a balance release (default text, recipients, CMD mail thread). Nothing is sent.
inhouseAllowanceRouter.get(`${P}/balance-releases/:id/reply-draft`, asyncHandler(async (req, res) => ok(res, await svc.balanceReplyDraft(objectId.parse(req.params.id), actorOf(req)))));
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
// 2026-12-28: the mail history, Accounts' answer and Check replies are also for Recce Operations (Recce Tracking); resend stays CMD only.
const opsOrCmd = (req: Request, res: Response, next: NextFunction) =>
  requireRole('OPERATIONS', 'RECCE_COORDINATOR', 'FINANCE')(req, res, (e?: unknown) => (e ? requirePermission('inhouse:approve-cmd')(req, res, next) : next()));
const mailsRead = [authenticate, opsOrCmd];
const mailId = z.string().trim().min(3).max(80);
inhouseAllowanceRouter.post('/inhouse-mails/check-replies', ...mailsRead, asyncHandler(async (req, res) => ok(res, await checkRequestReplies(z.object({ ids: z.array(mailId).min(1).max(20) }).parse(req.body ?? {}).ids))));
inhouseAllowanceRouter.post('/inhouse-mails/:id/payment', ...mailsRead, asyncHandler(async (req, res) => ok(res, await svc.markPayment(mailId.parse(req.params.id), svc.paymentMarkBody.parse(req.body ?? {}), actorOf(req)))));
// 2026-12-24: history of the CMD approval / overflow mails, and resend of a failed one (CMD).
inhouseAllowanceRouter.get('/inhouse-mails', ...mailsRead, asyncHandler(async (req, res) => ok(res, await svc.mailHistory(svc.mailHistoryQuery.parse(req.query)))));
inhouseAllowanceRouter.get('/inhouse-mails/:id', ...mailsRead, asyncHandler(async (req, res) => ok(res, await svc.mailDetail(z.string().trim().min(3).max(80).parse(req.params.id)))));
// 2026-12-28: Operations may resend a failed balance release mail; every other mail stays CMD only.
inhouseAllowanceRouter.post('/inhouse-mails/:id/resend', ...mailsRead, asyncHandler(async (req, res) => {
  const cmd = req.auth?.role === 'SUPER_ADMIN' || permissionsFor(req.auth!.role).includes('inhouse:approve-cmd');
  ok(res, await svc.resendMail(mailId.parse(req.params.id), actorOf(req), cmd ? undefined : ['BALANCE_RELEASE', 'EXCESS_RETURN']));
}));
// 2027-01-01: excess return mail of one in-house person (Recce Operations, Recce Tracking > Recce Bills): the model data, then Send.
const excessRoles = [authenticate, requireRole('OPERATIONS', 'RECCE_COORDINATOR')];
inhouseAllowanceRouter.get('/excess-returns', ...excessRoles, asyncHandler(async (req, res) => {
  const q = svc.excessQuery.parse(req.query);
  await assertProjectAccess(actorOf(req), q.projectId);
  ok(res, await svc.excessReturns(q.projectId));
}));
inhouseAllowanceRouter.post('/excess-returns/send', ...excessRoles, asyncHandler(async (req, res) => {
  const body = svc.excessBody.parse(req.body ?? {});
  await assertProjectAccess(actorOf(req), body.projectId);
  ok(res, await svc.sendExcessReturn(body, actorOf(req)));
}));
// 2026-12-24: the manual allowance mail is removed (CMD approval / overflow release mail by themselves).
