import { AppError } from '../../common/errors';
import { CodeRequest, type CodeKind } from '../codeRequests/codeRequest.model';
import { confirmCode } from '../codeRequests/codeRequest.service';
import { listEmails } from '../sales/salesMail.service';
import { routingOf } from '../mailSettings/mailRouting.service';
import { SalesOrder } from '../sales/sales.model';
import { notify } from '../notifications/notification.service';
import { User } from '../users/user.model';
import { Vendor } from '../vendors/vendor.model';
import { VendorRateApproval } from '../vendors/vendorRateApproval.model';
import { decideRateApproval } from '../vendors/vendorPrice.service';
import { requestKindOf } from '../mailSettings/requestIdTags';
import { allowanceReply, allowanceReplyTo, ownAllowanceMail } from '../inhouse-allowance/inhouseAllowance.reply';
import { ownVendorPaymentMail, vendorPaymentReply, vendorPaymentReplyTo } from '../vendor-payments/vendorPayment.reply';
import { extractAmounts, extractProjectCode, extractVendorId, findClientCode, findDecision, readDecision, findEstimates, freshText, requestIdsIn, rulesFromEnv, senderAllowed, snippetOf } from './replyParser';

/** The saved project code of a read: only a clear one (EXTRACTED) is offered, everything else is left for a person with the reason shown. */
const projectRead = (text: string) => { const r = extractProjectCode(text, rulesFromEnv()); return { code: r.status === 'EXTRACTED' ? r.normalized : null, status: r.status, reason: r.reason, candidates: r.candidates ?? [] }; };

/** One mail read from the reply mailbox (the mailbox reader hands over plain data, so this is testable without IMAP). */
export interface IncomingReply {
  messageId: string;
  from: string[];
  subject: string;
  text: string;
  receivedAt?: Date;
  /** The Message-ID this mail answers (In-Reply-To header). */
  inReplyTo?: string;
}

/**
 * What happened to a mail:
 * unknown   no request of ours is named in it (left alone in the mailbox)
 * rejected  it names a request but the sender is not one of the recipients (ignored, not saved)
 * saved     the reply and any code found are kept on the request for a person to verify
 * confirmed the code was confirmed automatically (auto-confirm is on for this mail type)
 * duplicate this exact mail was already read
 */
export type ReplyOutcome = 'unknown' | 'rejected' | 'saved' | 'confirmed' | 'duplicate';

export async function processReply(msg: IncomingReply): Promise<ReplyOutcome> {
  const ids = requestIdsIn(`${msg.subject}\n${msg.text}`);
  const fresh = freshText(msg.text);
  const from = msg.from.map((f) => f.toLowerCase());
  const receivedAt = msg.receivedAt ?? new Date();
  let best: ReplyOutcome = 'unknown';
  const rank: ReplyOutcome[] = ['unknown', 'duplicate', 'rejected', 'saved', 'confirmed'];
  const keep = (o: ReplyOutcome) => { if (rank.indexOf(o) > rank.indexOf(best)) best = o; };

  // 2026-12-28: an answer to an allowance mail (our own Message-ID in In-Reply-To) is matched to that exact mail first.
  // Our own release mail (sent in the CMD mail thread, so it looks like a reply) is never read as Accounts' answer.
  if (await ownAllowanceMail(msg.messageId)) return 'duplicate';
  if (await ownVendorPaymentMail(msg.messageId)) return 'duplicate';
  if (msg.inReplyTo) {
    const o = await allowanceReplyTo(msg.inReplyTo, msg, fresh, from, receivedAt);
    if (o !== 'unknown') return o;
    // 2026-12-30: an answer to a vendor payment mail.
    const v = await vendorPaymentReplyTo(msg.inReplyTo, msg, fresh, from, receivedAt);
    if (v !== 'unknown') return v;
  }
  for (const id of ids) {
    const kind = requestKindOf(id);
    if (kind === 'allowance') { keep(await allowanceReply(id, msg, fresh, from, receivedAt)); if (best !== 'unknown') break; continue; }
    if (kind === 'vendorpay') { keep(await vendorPaymentReply(id, msg, fresh, from, receivedAt)); if (best !== 'unknown') break; continue; }
    keep(kind === 'vendor' ? await vendorReply(id, msg, fresh, from, receivedAt) : kind === 'rate' ? await rateApprovalReply(id, msg, fresh, from, receivedAt) : await codeReply(id, msg, fresh, from, receivedAt));
    if (best !== 'unknown') break; // the first request ID that belongs to us is the one answered
  }
  return best;
}

async function codeReply(requestId: string, msg: IncomingReply, fresh: string, from: string[], receivedAt: Date): Promise<ReplyOutcome> {
  const rows = await CodeRequest.find({ requestId });
  if (!rows.length) return salesProjectReply(requestId, msg, fresh, from, receivedAt); // the project code request sent from the Recce / Project Assign screen
  const mail = (await listEmails(String(rows[0]!.order))).find((e) => String(e._id) === String(rows[0]!.mailRef));
  const recipients = [...(mail?.to ?? []), ...(mail?.cc ?? []), ...rows.flatMap((r) => r.bcc ?? [])];
  if (!recipients.length || !senderAllowed(from, recipients)) return 'rejected';
  if (rows.some((r) => r.reply?.messageId === msg.messageId || r.replyHistory?.some((h) => h.messageId === msg.messageId))) return 'duplicate';

  let outcome: ReplyOutcome = 'saved';
  for (const row of rows) {
    if (!row.active || row.status !== 'PENDING_CONFIRMATION') continue; // already answered, rejected or failed
    const kind = row.kind as CodeKind;
    const pr = kind === 'PROJECT_CODE' ? projectRead(fresh) : null;
    const found = pr ?? findClientCode(fresh);
    let autoConfirmError: string | undefined;
    const estimates = kind === 'PROJECT_CODE' ? findEstimates(fresh, rulesFromEnv()) : [];
    const base = { messageId: msg.messageId, from: from[0] ?? '', receivedAt, snippet: snippetOf(fresh), ...(found.code ? { detectedCode: found.code } : {}), ...(estimates.length ? { estimates } : {}), ...(pr ? { status: pr.status, reason: pr.reason } : {}) };
    // A later reply on the same thread overwrites the one shown (a corrected code); every reply stays in the history with its time.
    const newest = row.reply?.receivedAt;
    const isNewest = !newest || receivedAt >= newest;
    await CodeRequest.updateOne({ _id: row._id }, { ...(isNewest ? { $set: { reply: base } } : {}), $push: { replyHistory: { ...base, at: new Date() } } });
    if (found.code && (await routingOf(kind === 'PROJECT_CODE' ? 'PROJECT_CODE' : 'CLIENT_CODE')).autoConfirm && row.sentBy) {
      try {
        // Confirmed in the name of the person who sent the request; the evidence note says it came from the reply.
        await confirmCode(String(row.order), { kind, code: found.code, evidenceNote: `Automatically from the reply of ${base.from}${estimates.length ? `. Estimates: ${estimates.join(', ')}` : ''}` }, [], { id: String(row.sentBy), role: 'CLIENT_SERVICING' });
        outcome = 'confirmed';
      } catch (e) {
        autoConfirmError = e instanceof AppError ? e.message : 'Could not confirm automatically';
        await CodeRequest.updateOne({ _id: row._id }, { $set: { 'reply.autoConfirmError': autoConfirmError } });
      }
    }
  }
  return outcome;
}

/**
 * The project code request mail sent from Project Assign (Recce): its reply gives the project code and the estimate numbers,
 * saved on the order for the Codes step to fill in (a person still checks and saves them). A later reply overwrites the one
 * shown; every reply stays in the history. Nothing is saved as the project code on its own.
 */
async function salesProjectReply(requestId: string, msg: IncomingReply, fresh: string, from: string[], receivedAt: Date): Promise<ReplyOutcome> {
  const o = await SalesOrder.findOne({ 'salesprofile.requestId': requestId, deletedAt: null }).select('salesprofile recce');
  if (!o) return 'unknown';
  const mail = o.salesprofile.find((e) => e.requestId === requestId);
  const recipients = [...(mail?.to ?? []), ...(mail?.cc ?? [])];
  if (!recipients.length || !senderAllowed(from, recipients)) return 'rejected';
  const seen = o.recce?.codeReply?.messageId === msg.messageId || o.recce?.codeReplyHistory?.some((h) => h.messageId === msg.messageId);
  if (seen) return 'duplicate';
  const found = projectRead(fresh);
  const estimates = findEstimates(fresh, rulesFromEnv());
  // No single code: the possible codes the parser found are kept, so the Codes step can match them with the Zoho estimates.
  const candidates = found.code ? [] : [...new Set(found.candidates)].slice(0, 20);
  const entry = { requestId, messageId: msg.messageId, from: from[0] ?? '', receivedAt, snippet: snippetOf(fresh), ...(found.code ? { detectedCode: found.code } : {}), ...(estimates.length ? { estimates } : {}), ...(candidates.length ? { candidates } : {}), status: found.status, reason: found.reason };
  const newest = o.recce?.codeReply?.receivedAt;
  const isNewest = !newest || receivedAt >= newest;
  const logged = { ...entry, at: new Date() };
  // An order without a recce section yet gets it created whole (a field cannot be set inside a null).
  if (!o.recce) await SalesOrder.updateOne({ _id: o._id }, { $set: { recce: { codeReply: entry, codeReplyHistory: [logged] } } });
  else await SalesOrder.updateOne({ _id: o._id }, { ...(isNewest ? { $set: { 'recce.codeReply': entry } } : {}), $push: { 'recce.codeReplyHistory': logged } });
  return 'saved';
}

/** A reply arrived: the login that sent the request is told, and every Super Admin gets the same in the app. One per mail (the key holds the message id). */
async function notifyReply(requester: unknown, kind: 'ACTIVITY' | 'COST_APPROVAL', title: string, body: string, key: string, path?: string) {
  const admins = await User.find({ role: 'SUPER_ADMIN', isActive: true, deletedAt: null }).select('_id').lean();
  await notify({ recipients: [requester as string], kind, title, body, path, dedupe: (r) => `${key}:${r}` });
  // An admin who is also the requester already got the message above: not told twice.
  await notify({ recipients: admins.map((x) => x._id).filter((x) => String(x) !== String(requester ?? '')), kind: 'ADMIN_ACTIVITY', title, body, path, dedupe: (r) => `admin-${key}:${r}` });
}

async function vendorReply(requestId: string, msg: IncomingReply, fresh: string, from: string[], receivedAt: Date): Promise<ReplyOutcome> {
  const v = await Vendor.findOne({ 'mails.requestId': requestId, deletedAt: null }).select('mails registration name code');
  if (!v) return 'unknown';
  const mail = v.mails.find((m) => m.requestId === requestId);
  const recipients = [...(mail?.to ?? []), ...(mail?.cc ?? []), ...(mail?.bcc ?? [])];
  if (!recipients.length || !senderAllowed(from, recipients)) return 'rejected';
  if (v.registration?.reply?.messageId === msg.messageId || v.registration?.replyHistory?.some((h) => h.messageId === msg.messageId)) return 'duplicate';
  const read = extractVendorId(fresh, rulesFromEnv());
  const found = { code: read.status === 'EXTRACTED' ? read.normalized : null };
  const entry = { messageId: msg.messageId, from: from[0] ?? '', receivedAt, snippet: snippetOf(fresh), ...(found.code ? { detectedVendorNo: found.code } : {}), status: read.status, reason: read.reason };
  // A later reply on the same thread overwrites the one shown (a corrected ID), but every reply stays in the history with its time.
  // An older mail read late never replaces a newer one. A saved vendor ID is only changed by a person (the screen shows the correction).
  const newest = v.registration?.reply?.receivedAt;
  const isNewest = !newest || receivedAt >= newest;
  const note = found.code ? (v.registration?.vendorIdAt ? 'Read after the ID was saved' : undefined) : read.reason;
  await Vendor.updateOne({ _id: v._id }, {
    ...(isNewest ? { $set: { 'registration.reply': entry } } : {}),
    $push: { 'registration.replyHistory': { ...entry, at: new Date(), ...(note ? { note } : {}) } },
  });
  // The login that sent the registration request is told a reply came (in the app, as push, never twice for one mail).
  await notifyReply(mail?.sentBy, 'ACTIVITY', `Vendor registration reply: ${v.name} (${v.code})`, found.code ? `${entry.from} replied with Vendor ID ${found.code}. Open the vendor to check and save it.` : `${entry.from} replied. ${note ?? 'Open the vendor to read it.'}`, `vendor-reg-reply:${msg.messageId}`, `/vendors/registration?idFor=${v._id}`);
  return 'saved';
}

/** The approver answered a vendor amount approval request: APPROVED applies the typed cost, NOT APPROVED applies the company rate. */
async function rateApprovalReply(requestId: string, msg: IncomingReply, fresh: string, from: string[], receivedAt: Date): Promise<ReplyOutcome> {
  const a = await VendorRateApproval.findOne({ requestId }).lean();
  if (!a) return 'unknown';
  if (!senderAllowed(from, [...(a.to ?? []), ...(a.cc ?? []), ...(a.bcc ?? [])])) return 'rejected';
  if (a.reply?.messageId === msg.messageId || a.history?.some((h) => h.messageId === msg.messageId)) return 'duplicate';
  const reply = { messageId: msg.messageId, from: from[0] ?? '', receivedAt, snippet: snippetOf(fresh) };
  const log = async (outcome: string) => {
    await VendorRateApproval.updateOne({ _id: a._id }, { $push: { history: { ...reply, at: new Date(), outcome } } });
    // The login that asked for the approval is told what the reply did.
    await notifyReply(a.requestedBy, 'COST_APPROVAL', 'Vendor amount approval reply', `${reply.from}: ${outcome}`, `vendor-rate-reply:${msg.messageId}`, `/vendors/master?rateFor=${encodeURIComponent(a.zohoContactId)}&n=${encodeURIComponent(a.vendorName ?? '')}`);
  };
  // An approval that names a different amount than the one asked is not applied by itself: a person checks the mail.
  const asked = [a.requested?.ratePerShop, a.requested?.farRatePerShop].filter((x): x is number => typeof x === 'number');
  const mentioned = extractAmounts(fresh);
  const amountDiffers = asked.length > 0 && mentioned.some((m) => !asked.includes(m));
  // Already answered: the first clear answer stands. A later mail is only logged, so nobody is surprised by a changed cost.
  // Already answered: a clear answer in a NEWER mail than the one that decided (a corrected reply: "sorry, not approved") changes it; the history keeps both.
  if (a.status !== 'PENDING') {
    const found = findDecision(fresh);
    if (found === 'HOLD') { await log(`On hold (mail said wait), kept as ${a.status}`); return 'saved'; }
    const decided = found;
    if (decided === 'APPROVED' && amountDiffers) { await log(`Approved, but the amount in the reply (${mentioned.join(', ')}) differs from the one asked (${asked.join(', ')}): check the mail, kept as ${a.status}`); return 'saved'; }
    const base = a.decidedBy?.includes('(manual)') ? a.decidedAt : (a.reply?.receivedAt ?? a.decidedAt);
    if (!decided) { await log(`Not clear, kept as ${a.status}`); return 'saved'; }
    if (decided === a.status) { await log(`Same answer again (${a.status})`); return 'duplicate'; }
    if (base && receivedAt <= base) { await log(`Older mail, kept as ${a.status}`); return 'duplicate'; }
    const changed = await decideRateApproval(requestId, decided, reply.from, reply, { redo: true });
    await log(changed ? `Changed from ${a.status} to ${decided}` : `Ignored: a newer request took over (${a.status})`);
    return changed ? 'confirmed' : 'duplicate';
  }
  const decision = findDecision(fresh);
  if (decision === 'HOLD') {
    // Hold / wait / stop: not decided, the request stays "Waiting for approval" until a clear yes or no comes.
    await VendorRateApproval.updateOne({ _id: a._id }, { $set: { reply } });
    await log('On hold, waiting for the final answer');
    return 'saved';
  }
  if (!decision) {
    // Neither a clear yes nor a clear no: kept for a person, still waiting; a later clear reply decides.
    await VendorRateApproval.updateOne({ _id: a._id }, { $set: { reply } });
    await log(readDecision(fresh).flags.includes('QUESTION') ? 'Question, not an answer: on hold, waiting for the final answer' : 'Not clear, still waiting');
    return 'saved';
  }
  if (decision === 'APPROVED' && amountDiffers) {
    await VendorRateApproval.updateOne({ _id: a._id }, { $set: { reply } });
    await log(`Approved, but the amount in the reply (${mentioned.join(', ')}) differs from the one asked (${asked.join(', ')}): a person checks the mail, still waiting`);
    return 'saved';
  }
  const done = await decideRateApproval(requestId, decision, reply.from, reply);
  await log(done ? `Decided: ${decision}` : 'Ignored: already answered');
  return done ? 'confirmed' : 'duplicate';
}
