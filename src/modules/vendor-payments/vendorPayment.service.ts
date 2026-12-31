import { z } from 'zod';
import { AppError } from '../../common/errors';
import { objectId, type Actor } from '../../common/query';
import { env } from '../../config/env';
import { recordAudit } from '../audit/audit.service';
import { clientNameOf } from '../clients/clientDetails';
import { postSignageMail } from '../codeRequests/signageCodeMail';
import { routingOf } from '../mailSettings/mailRouting.service';
import { newRequestId, subjectWithId } from '../mailSettings/requestId';
import { Project } from '../projects/project.model';
import { MONEY_ROLES, vendorSummary } from '../shop-refusal/shopRefusal.service';
import { User } from '../users/user.model';
import { VendorPaymentRequest } from './vendorPayment.model';

/**
 * 2026-12-30: Recce Bills -> Vendor -> "Release payment". Recce Operations mail Accounts (PHP mail API, mailtype vendor_payment) to
 * release a vendor's recce amount once every shop of that vendor is completed. FULL = eligible - already paid, PARTIAL = a part of it
 * (the template's "advance" layout). Accounts' reply (read by the reply mailbox) marks it PAID / REJECTED. Every amount is the backend's.
 */
export const sendBody = z
  .object({
    projectId: objectId,
    vendorId: objectId,
    kind: z.enum(['FULL', 'PARTIAL']),
    /** PARTIAL only: the amount to release now, in paise. */
    amountPaise: z.number().int().positive().optional(),
  })
  .strict();

const MAIL_DOMAIN = (env.IMAP_USER?.split('@')[1] ?? '').trim() || 'adinn.co.in';
const newMessageId = (requestId: string) => `<${requestId.replace(/[^A-Za-z0-9._-]/g, '')}.${Date.now().toString(36)}@${MAIL_DOMAIN}>`;
const rupees = (paise: number) => Math.round(paise) / 100;
const isDuplicate = (e: unknown) => (e as { code?: number })?.code === 11000;
const WAITING = 'A payment mail for this vendor is already waiting for the Accounts reply.';

export async function sendVendorPayment(actor: Actor, body: z.infer<typeof sendBody>) {
  if (!MONEY_ROLES.includes(actor.role)) throw AppError.forbidden();
  const money = await vendorSummary(actor, body.projectId); // project access checked here
  const v = money.vendors.find((x) => x.vendorId === body.vendorId);
  if (!v) throw AppError.notFound('Vendor not found in this project');
  if (v.locked) throw AppError.conflict('Every shop of this vendor must be completed (approved recce or approved refusal) before the payment is released.');
  if (v.requested > 0) throw AppError.conflict(WAITING);
  const available = v.payable;
  if (available <= 0) throw AppError.conflict('Nothing is left to pay for this vendor.');
  let amount = available;
  if (body.kind === 'PARTIAL') {
    if (!body.amountPaise) throw AppError.badRequest('Enter the amount to release');
    if (body.amountPaise >= available) throw AppError.badRequest('A partial payment must be less than the balance. Choose Full payment for the whole balance.');
    amount = body.amountPaise;
  }

  // 2026-12-30: the same Accounts recipients as the allowance mails (In-house Allowance > Mail recipients).
  const routing = await routingOf('INHOUSE_ALLOWANCE');
  if (!routing.to.length) throw AppError.conflict('No Accounts recipient is set. Add it in In-house Allowance > Mail recipients.');
  const [project, user] = await Promise.all([
    Project.findOne({ _id: body.projectId, deletedAt: null }).select('code name client clientDetails').lean(),
    User.findById(actor.id).select('name phone').lean(),
  ]);
  if (!project) throw AppError.notFound('Project not found');
  const client = await clientNameOf(project as never).catch(() => null);
  const requestId = await newRequestId('VENDOR_PAYMENT');
  const messageId = newMessageId(requestId);
  const subject = subjectWithId(`Vendor ${body.kind === 'FULL' ? 'Full' : 'Partial'} Payment Request - ${v.name} - ${project.code}`, requestId);
  const payment = {
    kind: body.kind === 'FULL' ? 'full' : 'advance',
    project: { code: project.code, client: client ?? '', name: project.name ?? '', shopCount: v.shops },
    vendor: { vendorName: v.name, ...(v.code ? { vendorNo: v.code } : {}) },
    billValue: rupees(v.allocated),
    approvedValue: rupees(v.totalEligible),
    releasedValue: rupees(v.paid),
    ...(body.kind === 'PARTIAL' ? { releaseNowValue: rupees(amount) } : {}),
    workName: 'Signage Recce Work',
    workPercent: 100,
    requestedBy: { name: user?.name ?? '', mobile: user?.phone ?? '' },
  };
  const payload = {
    mailtype: 'vendor_payment', source: 'Vendor payment', subject, requestId, requestDate: new Date().toISOString(), messageId,
    toEmail: routing.to, ccEmail: routing.cc, ...(routing.bcc.length ? { bccEmail: routing.bcc } : {}), ...(routing.replyTo ? { replyTo: routing.replyTo } : {}),
    payment, attachments: [] as unknown[],
  };

  let rec;
  try {
    rec = await VendorPaymentRequest.create({
      requestId, project: project._id, projectCode: project.code, projectName: project.name, vendor: body.vendorId, vendorName: v.name, vendorCode: v.code,
      kind: body.kind, amountPaise: amount, billPaise: v.allocated, approvedPaise: v.totalEligible, releasedPaise: v.paid, shops: v.shops,
      status: 'SENDING', to: routing.to, cc: routing.cc, bcc: routing.bcc, subject, messageId, payload, sentBy: actor.id, sentByName: user?.name ?? null,
      openKey: `${body.projectId}:${body.vendorId}`,
    });
  } catch (e) {
    if (isDuplicate(e)) throw AppError.conflict(WAITING); // a double click / two screens: only one mail
    throw e;
  }
  try {
    await postSignageMail(payload);
  } catch (e) {
    const error = e instanceof Error ? e.message.slice(0, 300) : 'Sending failed';
    // A failed mail never reached Accounts: it does not block a new one, and can be resent.
    await VendorPaymentRequest.updateOne({ _id: rec._id }, { $set: { status: 'FAILED', error }, $unset: { openKey: 1 } });
    throw new AppError(502, 'MAIL_FAILED', `The payment mail could not be sent: ${error}. Use Resend in Payment mails.`);
  }
  await VendorPaymentRequest.updateOne({ _id: rec._id }, { $set: { status: 'SENT', sentAt: new Date() } });
  await recordAudit({ actor, action: 'CREATE', entity: 'VendorPaymentRequest', entityId: requestId, project: body.projectId, reason: `Vendor payment mail ${requestId} (${body.kind}) for ${v.name}: ₹${rupees(amount)}`, changes: [] }).catch(() => undefined);
  return { requestId, amountPaise: amount, kind: body.kind };
}

/** Resend a FAILED payment mail (same request ID and amount), only when no other mail of the vendor is waiting. */
export async function resendVendorPayment(actor: Actor, id: string) {
  if (!MONEY_ROLES.includes(actor.role)) throw AppError.forbidden();
  const rec = await VendorPaymentRequest.findById(id).lean();
  if (!rec) throw AppError.notFound('Payment mail not found');
  await vendorSummary(actor, String(rec.project)); // project access
  if (rec.status !== 'FAILED') throw AppError.conflict('Only a failed mail can be resent.');
  try {
    const r = await VendorPaymentRequest.updateOne({ _id: rec._id, status: 'FAILED' }, { $set: { status: 'SENDING', openKey: `${String(rec.project)}:${String(rec.vendor)}` } });
    if (!r.modifiedCount) throw AppError.conflict('This mail is already being resent.');
  } catch (e) {
    if (isDuplicate(e)) throw AppError.conflict(WAITING);
    throw e;
  }
  try {
    await postSignageMail(rec.payload as Record<string, unknown>);
  } catch (e) {
    const error = e instanceof Error ? e.message.slice(0, 300) : 'Sending failed';
    await VendorPaymentRequest.updateOne({ _id: rec._id }, { $set: { status: 'FAILED', error }, $unset: { openKey: 1 }, $inc: { attempts: 1 } });
    throw new AppError(502, 'MAIL_FAILED', `The payment mail could not be sent: ${error}`);
  }
  await VendorPaymentRequest.updateOne({ _id: rec._id }, { $set: { status: 'SENT', sentAt: new Date(), resentAt: new Date() }, $unset: { error: 1 }, $inc: { attempts: 1 } });
  return { requestId: rec.requestId };
}
