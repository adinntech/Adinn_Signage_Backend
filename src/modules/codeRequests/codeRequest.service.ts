import { Types } from 'mongoose';
import type { z } from 'zod';
import { env } from '../../config/env';
import { AppError } from '../../common/errors';
import { escapeHtml } from '../../common/html';
import type { Actor } from '../../common/query';
import type { AuditInput } from '../audit/auditLog.model';
import { recordAudit } from '../audit/audit.service';
import { Client } from '../clients/client.model';
import { discardStoredFiles, storeEmbeddedFile, type UploadedFile } from '../files/file.service';
import type { StoredFile } from '../files/storedFile.schema';
import { Project } from '../projects/project.model';
import { liveOrder } from '../sales/order.service';
import { SalesOrder } from '../sales/sales.model';
import { listEmails } from '../sales/salesMail.service';
import { User } from '../users/user.model';
import { CodeRequest, type CodeKind } from './codeRequest.model';
import { CODE_RULES, type confirmBody } from './codeRequest.validators';

/** A code is confirmed in the name of the person who sent the request. */
const ACTOR_ROLES = ['CLIENT_SERVICING', 'SUPER_ADMIN'];
const assertCodeActor = (a: Actor) => {
  if (!ACTOR_ROLES.includes(a.role)) throw AppError.forbidden();
};

const LABEL: Record<CodeKind, string> = { CLIENT_CODE: 'Client code', PROJECT_CODE: 'Project code' };
const MAX_EVIDENCE = 5;
const invalid = (path: string, message: string) => new AppError(422, 'VALIDATION_ERROR', message, [{ path, message }]);
const already = (message: string) => new AppError(409, 'ALREADY_REQUESTED', message);

/** Sender identities a mail screen may choose: MAIL_FROM plus the configured extras. */
export const senderIdentities = () => [...new Set([env.MAIL_FROM, ...(env.MAIL_FROM_IDENTITIES ?? '').split(';')].map((s) => s?.trim()).filter(Boolean) as string[])];

/** Adinn footer (added after sanitising, so the logo survives). */
export const footer = () =>
  `<hr style="border:0;border-top:1px solid #d6dff0;margin:18px 0 10px">` +
  (env.MAIL_LOGO_URL ? `<img src="${escapeHtml(env.MAIL_LOGO_URL)}" alt="Adinn" height="36" style="display:block;margin-bottom:6px">` : '') +
  `<div style="font-size:12px;color:#5b6b86">Adinn Advertising Services Ltd.</div>`;

/* ------------------------------ confirmation of a sent request ------------------------------ */

/** The BD team's own project code request emails for this order (sent before or instead of Client Servicing). */
async function bdMails(orderId: string) {
  const adopted = new Set((await CodeRequest.find({ order: orderId, source: 'BD' }).select('mailRef').lean()).map((r) => String(r.mailRef)));
  return (await listEmails(orderId, 'PROJECT_CODE_REQUEST')).filter((e) => e.status !== 'FAILED' && !e.resentFrom && !adopted.has(String(e._id)) && !(e as { sentBy?: { role?: string } }).sentBy?.role?.includes('CLIENT_SERVICING'));
}

type Doc = Awaited<ReturnType<typeof liveOrder>>;

const audit = (actor: Actor, id: Types.ObjectId, o: Doc, action: string, reason: string, changes?: AuditInput['changes']) =>
  recordAudit({ actor, action, entity: 'CodeRequest', entityId: id, reason: `${o.orderNo}: ${reason}`, ...(changes ? { changes } : {}) });

/** The request being confirmed. If the BD emailed the project code request, that mail is picked up as the request. */
async function liveRequest(o: Doc, kind: CodeKind, actor: Actor) {
  const live = await CodeRequest.findOne({ order: o._id, kind, active: true, status: 'PENDING_CONFIRMATION' });
  if (live) return live;
  if (await CodeRequest.exists({ order: o._id, kind, status: 'CONFIRMED' })) throw already(`${LABEL[kind]} is already confirmed.`);
  const bd = kind === 'PROJECT_CODE' ? (await bdMails(String(o._id)))[0] : undefined;
  if (!bd) throw AppError.conflict(`Request the ${LABEL[kind].toLowerCase()} first: there is no request waiting for confirmation.`);
  try {
    return await CodeRequest.create({ order: o._id, client: o.client ?? undefined, kind, status: 'PENDING_CONFIRMATION', active: true, source: 'BD', mode: 'BD', mailRef: bd._id, mailStatus: bd.status, sentAt: bd.sentAt, createdBy: actor.id });
  } catch (e) {
    if ((e as { code?: number }).code === 11000) throw already('This request was picked up at the same time. Reload the page.');
    throw e;
  }
}

export async function confirmCode(orderId: string, input: z.infer<typeof confirmBody>, uploads: UploadedFile[], actor: Actor) {
  assertCodeActor(actor);
  const { kind, code } = input;
  if (uploads.length > MAX_EVIDENCE) throw invalid('files', `Attach at most ${MAX_EVIDENCE} evidence files`);
  const rule = CODE_RULES[kind];
  if (!rule.regex.test(code)) throw invalid('code', rule.message);
  const o = await liveOrder(orderId);
  const client = await Client.findById(o.client).select('approvedCode').lean();
  if (!client) throw AppError.notFound('Client not found');

  // The code must be new: not on another client / order / project.
  if (kind === 'CLIENT_CODE') {
    if (client.approvedCode && client.approvedCode !== code) throw AppError.conflict(`This client already has the confirmed code ${client.approvedCode}. It is never overwritten here.`);
    const other = await Client.findOne({ _id: { $ne: o.client }, approvedCode: code, deletedAt: null }).select('name').lean();
    if (other) throw invalid('code', `Client code ${code} already belongs to ${other.name}`);
  } else {
    if (await Project.exists({ code })) throw invalid('code', `Project code ${code} already exists on a project`);
    const used = await SalesOrder.findOne({ _id: { $ne: o._id }, deletedAt: null, 'recce.projectCode': code }).select('orderNo').lean();
    if (used) throw invalid('code', `Project code ${code} is already used by order ${used.orderNo}`);
    if (o.recce?.projectCode && o.recce.projectCode !== code) throw AppError.conflict(`This order already has the project code ${o.recce.projectCode}.`);
  }
  if (await CodeRequest.exists({ kind, confirmedCode: code, order: { $ne: o._id } })) throw invalid('code', `${LABEL[kind]} ${code} is already confirmed on another order`);

  const req = await liveRequest(o, kind, actor);
  // What the person changed from what the reply gave (code, estimates) is kept with who and when.
  const fetched = { code: req.reply?.detectedCode ?? '', estimates: [...(req.reply?.estimates ?? [])] };
  const finalEstimates = kind === 'PROJECT_CODE' ? [...new Set(input.estimates ?? fetched.estimates)] : [];
  const edits: { at: Date; by: string; byName: string; field: string; from: string; to: string }[] = [];
  if (req.reply) {
    const byName = (await User.findById(actor.id).select('name').lean())?.name ?? '';
    const at = new Date();
    if (code !== fetched.code) edits.push({ at, by: actor.id, byName, field: 'code', from: fetched.code, to: code });
    if (kind === 'PROJECT_CODE' && finalEstimates.join(',') !== fetched.estimates.join(',')) edits.push({ at, by: actor.id, byName, field: 'estimates', from: fetched.estimates.join(', '), to: finalEstimates.join(', ') });
  }
  const stored: StoredFile[] = [];
  try {
    for (const f of uploads) stored.push(await storeEmbeddedFile({ category: 'CODE_CONFIRMATION_EVIDENCE', clientName: client.name ?? 'Client', folderKey: o.orderNo, file: f, actor, owner: { entity: 'SalesOrder', id: o._id } }));
  } catch (e) {
    await discardStoredFiles(stored);
    throw e;
  }
  try {
    const r = await CodeRequest.updateOne(
      { _id: req._id, status: 'PENDING_CONFIRMATION' },
      { $set: { status: 'CONFIRMED', confirmedCode: code, confirmedAt: new Date(), confirmedBy: actor.id, evidenceNote: input.evidenceNote, evidence: stored, ...(kind === 'PROJECT_CODE' ? { estimates: finalEstimates } : {}), ...(edits.length ? { editHistory: edits } : {}) } },
    );
    if (!r.matchedCount) throw AppError.conflict('This request was already handled. Reload the page.');
    if (kind === 'CLIENT_CODE') {
      const c = await Client.updateOne({ _id: o.client, $or: [{ approvedCode: null }, { approvedCode: { $exists: false } }, { approvedCode: code }] }, { $set: { approvedCode: code, approvedCodeAt: new Date(), approvedCodeBy: actor.id } });
      if (!c.matchedCount) throw AppError.conflict('This client was given a different code meanwhile. Reload the page.');
    }
  } catch (e) {
    await discardStoredFiles(stored);
    if ((e as { code?: number }).code === 11000) throw invalid('code', `${LABEL[kind]} ${code} was just used elsewhere`);
    throw e;
  }
  await audit(actor, req._id, o, 'CODE_CONFIRMED', `${LABEL[kind]} confirmed: ${code}${input.evidenceNote ? ` (${input.evidenceNote})` : ''}${stored.length ? ` with ${stored.length} evidence file${stored.length > 1 ? 's' : ''}` : ''}`, [{ field: 'confirmedCode', oldValue: null, newValue: code }]);
}
