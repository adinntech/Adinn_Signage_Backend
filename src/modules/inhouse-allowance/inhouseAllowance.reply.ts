import { InhouseAllowanceRequest } from './inhouseAllowance.model';
import { notify } from '../notifications/notification.service';
import type { IncomingReply, ReplyOutcome } from '../mailReplies/mailReply.service';
import { extractAmounts, readPayment, senderAllowed, snippetOf } from '../mailReplies/replyParser';

/**
 * 2026-12-28: Accounts answered an in-house allowance mail (CMD first release, balance or overflow release).
 * "Payment uploaded" / "Approved thro axis bank" = PAID, "Rejected" / "Hold" = REJECTED, anything unclear = REVIEW (a person marks it).
 * Only the status changes: no money, release or suspense row is touched. A person's manual mark is never overwritten by a reply.
 */
type Rec = { _id: unknown; to?: string[] | null; cc?: string[] | null; bcc?: string[] | null; totalAmount: number; status: string; sentBy?: unknown; project: unknown; projectCode?: string | null; userName?: string | null; mailRequestId?: string | null; requestId: string; paymentReply?: { messageId?: string | null; receivedAt?: Date | null; markedBy?: unknown } | null; paymentHistory?: { messageId?: string | null }[] | null };

/** One of our own allowance mails (its Message-ID was made by us): not an answer. */
export const ownAllowanceMail = async (messageId: string) => !!messageId && !!(await InhouseAllowanceRequest.exists({ messageId: messageId.trim() }));

/** Matched by the reply's In-Reply-To (our own Message-ID of the mail). */
export async function allowanceReplyTo(inReplyTo: string, msg: IncomingReply, fresh: string, from: string[], receivedAt: Date): Promise<ReplyOutcome> {
  const id = inReplyTo.trim();
  if (!/^<[^<>\s]+@[^<>\s]+>$/.test(id)) return 'unknown';
  const recs = (await InhouseAllowanceRequest.find({ messageId: id }).lean()) as unknown as Rec[];
  return recs.length ? apply(recs, msg, fresh, from, receivedAt) : 'unknown';
}

/** Matched by the Request ID printed in the mail (the reply quotes it). */
export async function allowanceReply(requestId: string, msg: IncomingReply, fresh: string, from: string[], receivedAt: Date): Promise<ReplyOutcome> {
  const recs = (await InhouseAllowanceRequest.find({ $or: [{ mailRequestId: requestId }, { requestId }] }).lean()) as unknown as Rec[];
  return recs.length ? apply(recs, msg, fresh, from, receivedAt) : 'unknown';
}

async function apply(all: Rec[], msg: IncomingReply, fresh: string, from: string[], receivedAt: Date): Promise<ReplyOutcome> {
  const recs = all.filter((r) => r.status === 'SENT');
  if (!recs.length) return 'unknown'; // a failed mail never reached Accounts
  if (!senderAllowed(from, recs.flatMap((r) => [...(r.to ?? []), ...(r.cc ?? []), ...(r.bcc ?? [])]))) return 'rejected';
  if (recs.some((r) => r.paymentReply?.messageId === msg.messageId || r.paymentHistory?.some((h) => h.messageId === msg.messageId))) return 'duplicate';
  const read = readPayment(fresh);
  let status: 'PAID' | 'REJECTED' | 'REVIEW' = read.status ?? 'REVIEW';
  let reason = read.reason;
  // "Paid ₹4,550" when the mail asked another amount: a person checks it. (One mail of several people: their total or any one amount.)
  if (status === 'PAID') {
    const asked = [...recs.map((r) => r.totalAmount), recs.reduce((n, r) => n + r.totalAmount, 0)].map((x) => Math.round(x * 100));
    const said = extractAmounts(fresh).map((x) => Math.round(x * 100));
    if (said.length && !said.some((x) => asked.includes(x))) { status = 'REVIEW'; reason = `Paid, but the amount in the reply (${said.map((x) => x / 100).join(', ')}) differs from the mail: a person checks it`; }
  }
  const entry = { status, messageId: msg.messageId, from: from[0] ?? '', receivedAt, snippet: snippetOf(fresh), reason, at: new Date() };
  for (const r of recs) {
    const last = r.paymentReply;
    // A manual mark stands; an older mail than the one shown is only kept in the history.
    const current = !last || (!last.markedBy && (!last.receivedAt || receivedAt >= last.receivedAt));
    await InhouseAllowanceRequest.updateOne({ _id: r._id }, { ...(current ? { $set: { paymentStatus: status, paymentReply: entry } } : {}), $push: { paymentHistory: entry } });
  }
  const r0 = recs[0]!;
  const who = [...new Set(recs.map((r) => r.userName).filter(Boolean))].join(', ') || 'the person';
  const word = status === 'PAID' ? 'Paid' : status === 'REJECTED' ? 'Rejected' : 'Check the reply';
  await notify({
    kind: 'COST_APPROVAL', recipients: [...new Set(recs.map((r) => r.sentBy).filter(Boolean).map(String))] as never[],
    title: `Accounts reply: ${word} · ${r0.projectCode ?? ''}`, body: `${entry.from} answered the allowance mail of ${who}: ${entry.snippet.slice(0, 160)}`,
    project: { _id: r0.project, code: r0.projectCode ?? '' } as never, dedupe: (u) => `allow-pay-reply:${msg.messageId}:${u}`,
  }).catch(() => undefined);
  return 'saved';
}
