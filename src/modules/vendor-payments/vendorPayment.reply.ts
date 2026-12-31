import { notify } from '../notifications/notification.service';
import type { IncomingReply, ReplyOutcome } from '../mailReplies/mailReply.service';
import { extractAmounts, readPayment, senderAllowed, snippetOf } from '../mailReplies/replyParser';
import { VendorPaymentRequest } from './vendorPayment.model';

/**
 * 2026-12-30: Accounts answered a vendor payment mail. "Payment uploaded" / "Paid, UTR ..." = PAID, "Rejected" / "Hold" = REJECTED,
 * anything unclear = REVIEW (stays waiting; a later clear reply decides). PAID counts as "previously paid" for the vendor.
 */
type Rec = { _id: unknown; to?: string[] | null; cc?: string[] | null; bcc?: string[] | null; amountPaise: number; status: string; sentBy?: unknown; project: unknown; projectCode?: string | null; vendorName?: string | null; requestId: string; paymentStatus?: string | null; paymentReply?: { messageId?: string | null; receivedAt?: Date | null } | null; paymentHistory?: { messageId?: string | null }[] | null };

/** One of our own vendor payment mails (its Message-ID was made by us): not an answer. */
export const ownVendorPaymentMail = async (messageId: string) => !!messageId && !!(await VendorPaymentRequest.exists({ messageId: messageId.trim() }));

/** Matched by the reply's In-Reply-To (our own Message-ID of the mail). */
export async function vendorPaymentReplyTo(inReplyTo: string, msg: IncomingReply, fresh: string, from: string[], receivedAt: Date): Promise<ReplyOutcome> {
  const id = inReplyTo.trim();
  if (!/^<[^<>\s]+@[^<>\s]+>$/.test(id)) return 'unknown';
  const rec = (await VendorPaymentRequest.findOne({ messageId: id }).select('-payload').lean()) as unknown as Rec | null;
  return rec ? apply(rec, msg, fresh, from, receivedAt) : 'unknown';
}

/** Matched by the Request ID printed in the mail (the reply quotes it). */
export async function vendorPaymentReply(requestId: string, msg: IncomingReply, fresh: string, from: string[], receivedAt: Date): Promise<ReplyOutcome> {
  const rec = (await VendorPaymentRequest.findOne({ requestId }).select('-payload').lean()) as unknown as Rec | null;
  return rec ? apply(rec, msg, fresh, from, receivedAt) : 'unknown';
}

async function apply(r: Rec, msg: IncomingReply, fresh: string, from: string[], receivedAt: Date): Promise<ReplyOutcome> {
  if (r.status !== 'SENT') return 'unknown'; // a failed mail never reached Accounts
  if (!senderAllowed(from, [...(r.to ?? []), ...(r.cc ?? []), ...(r.bcc ?? [])])) return 'rejected';
  if (r.paymentReply?.messageId === msg.messageId || r.paymentHistory?.some((h) => h.messageId === msg.messageId)) return 'duplicate';
  const read = readPayment(fresh);
  let status: 'PAID' | 'REJECTED' | 'REVIEW' = read.status ?? 'REVIEW';
  let reason = read.reason;
  // "Paid ₹4,550" when the mail asked another amount: a person checks it.
  if (status === 'PAID') {
    const said = extractAmounts(fresh).map((x) => Math.round(x * 100));
    if (said.length && !said.includes(Math.round(r.amountPaise))) { status = 'REVIEW'; reason = `Paid, but the amount in the reply (${said.map((x) => x / 100).join(', ')}) differs from the mail: a person checks it`; }
  }
  const entry = { status, messageId: msg.messageId, from: from[0] ?? '', receivedAt, snippet: snippetOf(fresh), reason, at: new Date() };
  const last = r.paymentReply;
  const decided = r.paymentStatus === 'PAID' || r.paymentStatus === 'REJECTED';
  // The newest reply sets the status. Once PAID / REJECTED, an unclear later reply is only kept in the history.
  const current = (!last?.receivedAt || receivedAt >= last.receivedAt) && !(decided && status === 'REVIEW');
  const done = status === 'PAID' || status === 'REJECTED';
  await VendorPaymentRequest.updateOne({ _id: r._id }, {
    ...(current ? { $set: { paymentStatus: status, paymentReply: entry, ...(status === 'PAID' ? { paidAt: receivedAt } : {}) }, ...(done ? { $unset: { openKey: 1 } } : {}) } : {}),
    $push: { paymentHistory: entry },
  });
  const word = status === 'PAID' ? 'Paid' : status === 'REJECTED' ? 'Rejected' : 'Check the reply';
  if (r.sentBy) {
    await notify({
      kind: 'COST_APPROVAL', recipients: [String(r.sentBy)] as never[],
      title: `Accounts reply: ${word} · ${r.vendorName ?? 'Vendor'} · ${r.projectCode ?? ''}`, body: `${entry.from} answered the vendor payment mail ${r.requestId}: ${entry.snippet.slice(0, 160)}`,
      project: { _id: r.project, code: r.projectCode ?? '' } as never, dedupe: (u) => `vendor-pay-reply:${msg.messageId}:${u}`,
    }).catch(() => undefined);
  }
  return 'saved';
}
