import { Router, type Request, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import multer from 'multer';
import { z } from 'zod';
import { authenticate, requireRole } from '../../common/auth.middleware';
import { asyncHandler, ok } from '../../common/http';
import { actorOf, objectId } from '../../common/query';
import { env } from '../../config/env';
import type { UploadedFile } from '../files/file.service';
import * as svc from './callSession.service';

/** Shop call sessions + call recordings / voice summaries: the caller's own calls (mobile) and the authorised review side (web). */
export const callSessionRouter = Router();

// Per login (the routes below are authenticated first). Looser in tests.
const limiter = (perMinute: number) =>
  rateLimit({
    windowMs: 60_000,
    limit: env.NODE_ENV === 'test' ? 10_000 : perMinute,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => `call:${req.auth?.sub ?? 'anon'}`,
    validate: false,
    message: { success: false, error: { code: 'RATE_LIMITED', message: 'Too many requests, try again shortly' } },
  });
const createLimit = limiter(30);
const uploadLimit = limiter(20);
const playLimit = limiter(120);

const upload = multer({ storage: multer.memoryStorage(), defParamCharset: 'utf8', limits: { fileSize: env.MAX_FILE_SIZE, files: 1 } });
const idParam = z.object({ id: objectId });
const recParam = z.object({ id: objectId, rid: objectId });
const page = z.object({ page: z.coerce.number().int().min(1).default(1), limit: z.coerce.number().int().min(1).max(100).default(20) });

const sendAudio = (res: Response, out: { stream: NodeJS.ReadableStream; mimeType: string; size?: number | undefined; name: string }, download: boolean) => {
  res.setHeader('Content-Type', out.mimeType);
  res.setHeader('Content-Disposition', `${download ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(out.name)}`);
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (out.size) res.setHeader('Content-Length', String(out.size));
  out.stream.pipe(res);
};
const oneFile = (req: Request) => ((req.files as (UploadedFile & { fieldname: string })[] | undefined) ?? []).find((f) => f.fieldname === 'file');

// Field: vendor and in-house recce logins (own calls, own assigned shops).
const field = [authenticate, requireRole('VENDOR', 'RECCE_EXECUTIVE')];
callSessionRouter.get('/recce/call-sessions/config', ...field, asyncHandler(async (_req, res) => ok(res, svc.config())));
callSessionRouter.post('/recce/call-sessions', ...field, createLimit, asyncHandler(async (req, res) => {
  const out = await svc.createSession(actorOf(req), svc.createBody.parse(req.body));
  ok(res, out, undefined, out.replayed ? 200 : 201);
}));
callSessionRouter.get('/recce/call-sessions', ...field, asyncHandler(async (req, res) => {
  const q = page.extend({ siteId: objectId.optional() }).parse(req.query);
  const out = await svc.listOwn(actorOf(req), q.siteId, q.page, q.limit);
  ok(res, out.items, { page: q.page, limit: q.limit, total: out.total });
}));
callSessionRouter.get('/recce/call-sessions/:id', ...field, asyncHandler(async (req, res) => ok(res, await svc.getOwn(actorOf(req), idParam.parse(req.params).id))));
callSessionRouter.patch('/recce/call-sessions/:id/outcome', ...field, createLimit, asyncHandler(async (req, res) => ok(res, await svc.saveOutcome(actorOf(req), idParam.parse(req.params).id, svc.outcomeBody.parse(req.body)))));
callSessionRouter.post('/recce/call-sessions/:id/status', ...field, createLimit, asyncHandler(async (req, res) => ok(res, await svc.setStatus(actorOf(req), idParam.parse(req.params).id, svc.statusBody.parse(req.body)))));
callSessionRouter.post('/recce/call-sessions/:id/recordings', ...field, uploadLimit, upload.any(), asyncHandler(async (req, res) => {
  const out = await svc.uploadRecording(actorOf(req), idParam.parse(req.params).id, svc.parseJson(svc.recordingMeta, req.body?.meta), oneFile(req));
  ok(res, out, undefined, out.replayed ? 200 : 201);
}));
callSessionRouter.get('/recce/call-sessions/:id/recordings/:rid/stream', ...field, playLimit, asyncHandler(async (req, res) => {
  const p = recParam.parse(req.params);
  sendAudio(res, await svc.streamOwn(actorOf(req), p.id, p.rid), false);
}));

// Review: Admin / Recce Operations / Coordinator (+ Client Servicing only with CALL_RECORDING_CLIENT_ACCESS). Rights are checked per action in the service.
const review = [authenticate];
callSessionRouter.get('/recce-review/call-sessions', ...review, asyncHandler(async (req, res) => {
  const q = page.extend({ projectId: objectId.optional(), siteId: objectId.optional(), employeeId: objectId.optional() }).parse(req.query);
  const out = await svc.reviewList(actorOf(req), q);
  ok(res, out.items, { page: q.page, limit: q.limit, total: out.total });
}));
callSessionRouter.get('/recce-review/call-sessions/:id/audit', ...review, asyncHandler(async (req, res) => ok(res, await svc.reviewAudit(actorOf(req), idParam.parse(req.params).id))));
callSessionRouter.get('/recce-review/call-recordings/:id/stream', ...review, playLimit, asyncHandler(async (req, res) => {
  const download = z.object({ download: z.enum(['1', 'true']).optional() }).parse(req.query).download !== undefined;
  sendAudio(res, await svc.reviewStream(actorOf(req), idParam.parse(req.params).id, download), download);
}));
callSessionRouter.delete('/recce-review/call-recordings/:id', ...review, createLimit, asyncHandler(async (req, res) => {
  const b = z.object({ reason: z.string().trim().min(5).max(300) }).strict().parse(req.body);
  ok(res, await svc.reviewDelete(actorOf(req), idParam.parse(req.params).id, b.reason));
}));
callSessionRouter.put('/recce-review/call-recordings/:id/hold', ...review, createLimit, asyncHandler(async (req, res) => ok(res, await svc.reviewHold(actorOf(req), idParam.parse(req.params).id, svc.holdBody.parse(req.body)))));
