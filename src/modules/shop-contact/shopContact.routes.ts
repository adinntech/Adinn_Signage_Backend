import { Router, type Request, type Response } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { authenticate, requireRole } from '../../common/auth.middleware';
import { asyncHandler, ok } from '../../common/http';
import { actorOf, objectId } from '../../common/query';
import { env } from '../../config/env';
import type { UploadedFile } from '../files/file.service';
import * as svc from './shopContact.service';

/** Shop contact verification: the field person's own shops (mobile) and the read-only view of Recce Operations / Client Servicing (web). */
export const shopContactRouter = Router();

const upload = multer({ storage: multer.memoryStorage(), defParamCharset: 'utf8', limits: { fileSize: env.MAX_FILE_SIZE, files: svc.MAX_VOICE + 1 } });
const filesOf = (req: Request) => ((req.files as (UploadedFile & { fieldname: string })[] | undefined) ?? []);
const siteParam = z.object({ siteId: objectId });
const voiceParam = siteParam.extend({ attemptId: objectId, fileId: objectId });

const sendFile = (res: Response, out: { stream: NodeJS.ReadableStream; mimeType: string; size?: number | undefined; name: string }) => {
  res.setHeader('Content-Type', out.mimeType);
  res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(out.name)}`);
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (out.size) res.setHeader('Content-Length', String(out.size));
  out.stream.pipe(res);
};

// Vendor and in-house recce logins, own shops only (checked again in the service through the shop assignment).
const field = [authenticate, requireRole('VENDOR', 'RECCE_EXECUTIVE')];
shopContactRouter.get('/recce/shops/:siteId/contact', ...field, asyncHandler(async (req, res) => ok(res, await svc.fieldContact(actorOf(req), siteParam.parse(req.params).siteId))));
shopContactRouter.post('/recce/shops/:siteId/contact-attempts', ...field, upload.any(), asyncHandler(async (req, res) => {
  const out = await svc.submitAttempt(actorOf(req), siteParam.parse(req.params).siteId, svc.parseMeta(req.body?.meta), filesOf(req));
  ok(res, out, undefined, out.replayed ? 200 : 201);
}));
shopContactRouter.get('/recce/shops/:siteId/contact-attempts/:attemptId/voice/:fileId', ...field, asyncHandler(async (req, res) => {
  const p = voiceParam.parse(req.params);
  sendFile(res, await svc.fieldVoice(actorOf(req), p.siteId, p.attemptId, p.fileId));
}));

// Recce Operations / Coordinator / Client Servicing (Super Admin passes requireRole); project visibility as in Recce Review.
const review = [authenticate, requireRole('OPERATIONS', 'RECCE_COORDINATOR', 'CLIENT_SERVICING')];
shopContactRouter.get('/recce-review/shops/:siteId/contact', ...review, asyncHandler(async (req, res) => ok(res, await svc.reviewContact(actorOf(req), siteParam.parse(req.params).siteId))));
shopContactRouter.get('/recce-review/shops/:siteId/contact-attempts/:attemptId/voice/:fileId', ...review, asyncHandler(async (req, res) => {
  const p = voiceParam.parse(req.params);
  sendFile(res, await svc.reviewVoice(actorOf(req), p.siteId, p.attemptId, p.fileId));
}));
