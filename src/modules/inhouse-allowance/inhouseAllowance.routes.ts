import { Router } from 'express';
import { z } from 'zod';
import { authenticate, requireRole } from '../../common/auth.middleware';
import { asyncHandler, ok } from '../../common/http';
import { actorOf, objectId } from '../../common/query';
import { receive } from '../files/file.controller';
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
inhouseAllowanceRouter.post(`${P}/mail-draft`, asyncHandler(async (req, res) => ok(res, await svc.mailDraft(svc.draftBody.parse(req.body), actorOf(req)))));
// multipart: the mail as JSON in the "data" field, the documents as "files"
inhouseAllowanceRouter.post(`${P}/requests`, receive, asyncHandler(async (req, res) => {
  const files = ((req.files as Express.Multer.File[] | undefined) ?? []).map((f) => ({ originalname: f.originalname, mimetype: f.mimetype, size: f.size, buffer: f.buffer }));
  const raw = typeof req.body?.data === 'string' ? JSON.parse(req.body.data) : req.body;
  ok(res, await svc.sendRequest(svc.requestBody.parse(raw), files, actorOf(req)), undefined, 201);
}));
