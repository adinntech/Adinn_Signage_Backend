import { z } from 'zod';
import { AppError } from '../../common/errors';
import { objectId, type Actor } from '../../common/query';
import { showMobile } from '../../common/validators/contact';
import { bankBody, type Bank } from '../../common/validators/bank';
import { recordAudit } from '../audit/audit.service';
import { senderIdentities } from '../codeRequests/codeRequest.service';
import { postSignageMail, signageMailAvailable } from '../codeRequests/signageCodeMail';
import { escapeHtml, sanitizeHtml } from '../../common/html';
import { INLINE_BYTES, safeFileName, signageAttachmentProblem, stageAttachments } from '../vendors/signageVendorMail';
import { env } from '../../config/env';
import { mailAvailable } from '../notifications/mail.service';
import { routingOf } from '../mailSettings/mailRouting.service';
import { newRequestId } from '../mailSettings/requestId';
import { Project } from '../projects/project.model';
import { Site } from '../sites/site.model';
import { User } from '../users/user.model';
import { InhouseAllowanceRequest, InhouseProfile } from './inhouseAllowance.model';
import { CostPlan } from '../costing/costing.model';
import { PlanVersion, type PlanItem } from '../costing/planVersion.model';
import { notify } from '../notifications/notification.service';
import { Suspense } from '../suspense/suspense.model';
import { overflowMoney, pendingReleases, settleAdjustments, type OverflowItem } from '../recce-bills/recceBill.overflow';
import { OPEN_BILL_STATUSES, RecceBill } from '../recce-bills/recceBill.model';
import { RecceReturn } from '../recce-returns/recceReturn.model';

const text = (min: number, max: number, what: string) => z.string().trim().min(min, `Enter ${what}`).max(max, `${what} is too long`);
/** Today in India (YYYY-MM-DD), not UTC. */
export const todayIst = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a valid date');

// ---------- 2026-12-28: mail threads (Node makes the Message-ID and saves it; the mail API only sets the header) ----------
const MAIL_DOMAIN = (env.IMAP_USER?.split('@')[1] ?? '').trim() || 'adinn.co.in';
/** A new Message-ID: the request ID + time, on our domain. */
const newMessageId = (requestId: string) => `<${requestId.replace(/[^A-Za-z0-9._-]/g, '')}.${Date.now().toString(36)}@${MAIL_DOMAIN}>`;
/** The subject as the mail API delivers it (it adds "Action Required - " unless the subject starts with it or with "Re:"). */
const deliveredSubject = (s: string) => (/^\s*(action required\s*[-:]|re\s*:)/i.test(s) ? s : `Action Required - ${s}`);
/** The CMD approval mail of this person on this project (latest sent, with a Message-ID): a release mail replies in its thread. */
async function cmdThreadOf(projectId: unknown, userId: unknown) {
  const r = await InhouseAllowanceRequest.findOne({ project: projectId as never, user: userId as never, source: 'CMD_APPROVAL', status: 'SENT', messageId: { $type: 'string' } })
    .sort({ sentAt: -1, createdAt: -1 }).select('messageId threadSubject subject requestId mailRequestId sentAt').lean();
  if (!r?.messageId) return null;
  return { messageId: r.messageId, subject: `Re: ${r.threadSubject ?? deliveredSubject(r.subject ?? '')}`.slice(0, 200), requestId: r.mailRequestId ?? r.requestId, sentAt: r.sentAt ?? null };
}

export { bankBody };
export type { Bank };

export const rowBody = z
  .object({ fromDate: ymd, toDate: ymd, description: text(2, 200, 'what the amount is for'), days: z.coerce.number().int().min(1, 'Days must be at least 1').max(60), perDay: z.coerce.number().min(0).max(100_000) })
  .refine((r) => r.fromDate <= r.toDate, { path: ['toDate'], message: 'To date must be on or after the From date' })
  .refine((r) => r.fromDate >= todayIst(), { path: ['fromDate'], message: 'Past dates are not allowed' });

const EMAIL = z.string().trim().toLowerCase().max(200).email('Enter a valid email address');
const lineFields = {
  projectId: objectId,
  userId: objectId,
  rows: z.array(rowBody).min(1, 'Add at least one line').max(20),
  /** Typed for this request only (used when the person has no saved details, or the money goes to someone else). */
  account: bankBody.optional(),
};
/** What the compose screen needs: the lines and the person, nothing else. */
export const draftBody = z.object(lineFields);
export const requestBody = z.object({
  ...lineFields,
  to: z.array(EMAIL).min(1, 'Enter at least one recipient').max(20),
  cc: z.array(EMAIL).max(20).default([]),
  bcc: z.array(EMAIL).max(20).default([]),
  from: z.string().trim().max(200).optional(),
  subject: z.string().trim().min(1, 'Enter the email subject').max(250),
  body: z.string().min(1, 'Enter the email content').max(50000),
  requestKey: z.string().trim().min(8).max(80),
});

export const userParam = z.object({ userId: objectId });

/** Amount of a line is always days x per day; the typed total is never trusted. */
export const lineAmount = (r: { days: number; perDay: number }) => Math.round(r.days * r.perDay * 100) / 100;
export const totalOf = (rows: { days: number; perDay: number }[]) => Math.round(rows.reduce((n, r) => n + lineAmount(r), 0) * 100) / 100;

const rupees = (n: number) => `₹${n.toLocaleString('en-IN')}`;
/** 2026-12-24: mail money always with paise (₹200.00), as the Accounts template shows it. */
export const inr = (n: number) => `₹${n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const shopsText = (n: number | null) => (n == null ? '' : `${n} shop${n === 1 ? '' : 's'}`);
/** dd-mm-yyyy (and "04:40 pm") in India. */
const istParts = (d: Date) => Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true }).formatToParts(d).map((p) => [p.type, p.value]));
const dmy = (d: Date) => { const p = istParts(d); return `${p.day}-${p.month}-${p.year}`; };
const dmyTime = (d: Date) => { const p = istParts(d); return `${dmy(d)} ${p.hour}:${p.minute} ${String(p.dayPeriod ?? '').toLowerCase()}`; };
const ymdIst = (d: Date) => { const p = istParts(d); return `${p.year}-${p.month}-${p.day}`; };
const day = (s: string) => { const [y, m, d] = s.split('-'); return `${d}-${m}-${y}`; };

/** Every in-house recce login with whether bank details are saved. */
export async function listInhouse() {
  const users = await User.find({ role: 'RECCE_EXECUTIVE', deletedAt: null }).select('name email employeeId phone isActive emailIsPlaceholder').sort({ createdAt: -1, _id: -1 }).lean();
  const profiles = await InhouseProfile.find({ user: { $in: users.map((u) => u._id) } }).lean();
  const by = new Map(profiles.map((p) => [String(p.user), p]));
  return users.map((u) => {
    const b = by.get(String(u._id))?.bank;
    return { id: String(u._id), name: u.name, email: u.emailIsPlaceholder ? null : u.email, employeeId: u.employeeId ?? null, phone: u.phone ?? null, isActive: u.isActive, bank: b?.accountNumber ? { ...b, mobile: b.mobile ?? null } : null };
  });
}

async function inhouseUser(userId: string) {
  const u = await User.findOne({ _id: userId, role: 'RECCE_EXECUTIVE', deletedAt: null }).select('name email employeeId').lean();
  if (!u) throw AppError.notFound('In-house recce login not found');
  return u;
}

export async function getProfile(userId: string) {
  const u = await inhouseUser(userId);
  const p = await InhouseProfile.findOne({ user: userId }).lean();
  return { id: String(u._id), name: u.name, email: u.email, employeeId: u.employeeId ?? null, bank: p?.bank?.accountNumber ? p.bank : null };
}

export async function saveProfile(userId: string, bank: Bank, actor: Actor) {
  await inhouseUser(userId);
  const before = await InhouseProfile.findOne({ user: userId }).lean();
  await InhouseProfile.updateOne({ user: userId }, { $set: { bank, updatedBy: actor.id } }, { upsert: true });
  await recordAudit({ actor, action: 'UPDATE', entity: 'InhouseProfile', entityId: userId, reason: 'In-house account details saved', changes: [{ field: 'accountNumber', oldValue: before?.bank?.accountNumber ? 'set' : '-', newValue: 'set' }] });
  return getProfile(userId);
}

/** What goes into the mail: the PHP template lays it out from this data only (own template, no other mail uses it). */
export function mailData(i: { rows: { fromDate: string; toDate: string; description: string; days: number; perDay: number; amount: number }[]; total: number; account: Bank | Record<string, string | undefined>; projectCode: string; projectName: string; shopCount: number | null; employee: string; employeeId: string | null; requestedBy: string; client?: string | null; orderNo?: string | null }) {
  const a = i.account as Record<string, string | undefined>;
  const from = i.rows.map((r) => r.fromDate).sort()[0];
  const to = i.rows.map((r) => r.toDate).sort().at(-1);
  return {
    employee: { name: i.employee, employeeId: i.employeeId ?? '' },
    project: { code: i.projectCode, name: i.projectName, shops: i.shopCount == null ? '' : `${i.shopCount} shop${i.shopCount === 1 ? '' : 's'}`, shopCount: i.shopCount ?? '', client: i.client ?? '', orderNo: i.orderNo ?? '', period: from && to ? (from === to ? day(from) : `${day(from)} to ${day(to)}`) : '' },
    rows: i.rows.map((r, n) => ({ no: n + 1, from: day(r.fromDate), to: day(r.toDate), description: r.description, days: r.days, perDay: inr(r.perDay), amount: inr(r.amount), amountValue: r.amount })),
    total: inr(i.total),
    totalValue: i.total,
    account: { name: a.name ?? '', mobile: showMobile(a.mobile), holder: a.accountHolderName ?? '', number: a.accountNumber ?? '', ifsc: a.ifsc ?? '', bank: a.bankName ?? '' },
    requestedBy: i.requestedBy,
  };
}

export interface UploadedFile { originalname: string; mimetype: string; size: number; buffer: Buffer }
const MAX_FILES = 8;

/** Everything both the compose screen and the send need: the person, the project, the account and the computed lines. */
async function resolve(input: z.infer<typeof draftBody>, actorId: string) {
  const [user, project, saved, by] = await Promise.all([
    inhouseUser(input.userId),
    Project.findById(input.projectId).select('code name expectedShops client salesOrder').populate('client', 'name').populate('salesOrder', 'orderNo').lean(),
    InhouseProfile.findOne({ user: input.userId }).lean(),
    User.findById(actorId).select('name').lean(),
  ]);
  if (!project) throw AppError.notFound('Project not found');
  const account = input.account ?? (saved?.bank?.accountNumber ? bankBody.parse({ ...saved.bank, mobile: saved.bank.mobile }) : null);
  if (!account) throw AppError.badRequest('Account details are missing. Save them for this person first, or type them in the request.');
  const rows = input.rows.map((r) => ({ ...r, amount: lineAmount(r) }));
  const shops = await Site.countDocuments({ project: project._id }).catch(() => 0);
  const client = (project.client as unknown as { name?: string } | null)?.name ?? null;
  const orderNo = (project.salesOrder as unknown as { orderNo?: string } | null)?.orderNo ?? null;
  return { user, project, account, rows, total: totalOf(rows), shopCount: shops || project.expectedShops || null, by: by?.name ?? '', client, orderNo };
}

const defaultSubject = (code: string) => `Action Required - Labour Food Allowance & Transport Expenses Request - ${code}`;
const defaultBody = (r: { project: { code: string; name: string }; shopCount: number | null; total: number }) =>
  `<p>Dear Finance Team,</p><p>CMD has approved the recce travel, food and accommodation allowance for <strong>${escapeHtml(r.project.code)} - ${escapeHtml(r.project.name)}</strong>${r.shopCount != null ? ` = <strong>${r.shopCount} shop${r.shopCount === 1 ? '' : 's'}</strong>` : ''}, total <strong>${rupees(r.total)}</strong>.</p><p><strong>Approved for payment under Suspense Account.</strong></p>`;

/** The compose screen: who it goes to (from Admin > Mail settings, still editable), the subject, the message and the Variables. */
export async function mailDraft(input: z.infer<typeof draftBody>, actor: Actor) {
  const r = await resolve(input, actor.id);
  const routing = await routingOf('INHOUSE_ALLOWANCE');
  return {
    to: routing.to, cc: routing.cc, bcc: routing.bcc,
    subject: defaultSubject(r.project.code),
    body: defaultBody(r),
    total: r.total,
    variables: [['Project code', r.project.code], ['Project name', r.project.name], ['Shops', r.shopCount == null ? null : String(r.shopCount)], ['Employee', r.user.name], ['Employee ID', r.user.employeeId ?? null], ['Total amount', rupees(r.total)], ['Account holder', r.account.accountHolderName], ['Account number', r.account.accountNumber], ['IFSC', r.account.ifsc], ['Bank', r.account.bankName]] as [string, string | null][],
    mail: { enabled: mailAvailable() || signageMailAvailable(), identities: senderIdentities() },
  };
}

export async function sendRequest(input: z.infer<typeof requestBody>, files: UploadedFile[], actor: Actor) {
  const already = await InhouseAllowanceRequest.findOne({ idempotencyKey: input.requestKey }).lean();
  if (already) return already; // a double click or a retry never sends the mail twice
  if (input.from && !senderIdentities().includes(input.from)) throw new AppError(422, 'VALIDATION_ERROR', 'Choose one of the configured sender identities', [{ path: 'from', message: 'Choose one of the configured sender identities' }]);
  if (files.length > MAX_FILES) throw AppError.badRequest(`At most ${MAX_FILES} documents can be attached`);
  const problem = signageAttachmentProblem(files.map((f) => ({ name: f.originalname, size: f.size })));
  if (problem) throw AppError.badRequest(problem);
  const r = await resolve(input, actor.id);
  const routing = await routingOf('INHOUSE_ALLOWANCE');
  const requestId = await newRequestId('INHOUSE_ALLOWANCE');
  const body = sanitizeHtml(input.body);
  const subject = input.subject.slice(0, 200);
  const base = { requestId, project: r.project._id, projectCode: r.project.code, projectName: r.project.name, ...(r.shopCount != null ? { shopCount: r.shopCount } : {}), user: r.user._id, userName: r.user.name, ...(r.user.employeeId ? { employeeId: r.user.employeeId } : {}), rows: r.rows, totalAmount: r.total, account: r.account, to: input.to, cc: input.cc, bcc: input.bcc, subject, body, attachmentNames: files.map((f) => f.originalname), sentBy: actor.id, idempotencyKey: input.requestKey };
  try {
    let attachments: Record<string, unknown>[] = files.map((f) => ({ filename: safeFileName(f.originalname), size: f.size, base64: f.buffer.toString('base64') }));
    // Small mails (and every mail outside production, which only logs) go in one request; bigger ones are staged piece by piece.
    if (env.mailLive && files.reduce((n, f) => n + f.size, 0) > INLINE_BYTES) attachments = await stageAttachments(files.map((f) => ({ filename: f.originalname, content: f.buffer })));
    await postSignageMail({
      mailtype: 'allowance',
      toEmail: input.to,
      ccEmail: input.cc,
      ...(input.bcc.length ? { bccEmail: input.bcc } : {}),
      subject,
      requestId,
      requestDate: new Date().toISOString(),
      source: r.by || 'Recce Operations',
      ...(routing.replyTo ? { replyTo: routing.replyTo } : {}),
      bodyHtml: body,
      allowance: mailData({ rows: r.rows, total: r.total, account: r.account, projectCode: r.project.code, projectName: r.project.name, shopCount: r.shopCount, employee: r.user.name, employeeId: r.user.employeeId ?? null, requestedBy: r.by, client: r.client, orderNo: r.orderNo }),
      attachments,
    });
  } catch (e) {
    const message = e instanceof Error ? e.message.slice(0, 300) : 'Sending failed';
    await InhouseAllowanceRequest.create({ ...base, status: 'FAILED', error: message, idempotencyKey: undefined });
    throw new AppError(502, 'MAIL_FAILED', `The allowance mail could not be sent: ${message}`);
  }
  const row = await InhouseAllowanceRequest.create({ ...base, status: 'SENT', sentAt: new Date() });
  await recordAudit({ actor, action: 'CREATE', entity: 'InhouseAllowanceRequest', entityId: row._id, reason: `Allowance request ${requestId} sent for ${r.project.code}: ${rupees(r.total)}`, changes: [] });
  return row.toObject();
}

// ---------- 2026-12-12: CMD's final approval of in-house lines mails Accounts by itself ----------

const r2 = (n: number) => Math.round(n * 100) / 100;
const ymdOf = (s?: string | null) => (s && /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : todayIst());
/** One approved line, once: a line carried into a later version unchanged keeps its fingerprint, so it is never mailed again. */
const cmdKey = (projectId: string, i: PlanItem) => `cmd:${projectId}:${i.key}:${i.fingerprint}`;

/** The approved line's own trip, head by head (Travel / Labour Food / Accommodation / Local / Other); a zero head is left out. */
function linesOf(i: PlanItem) {
  const from = ymdOf(i.tripStart);
  const to = ymdOf(i.tripEnd ?? i.tripStart);
  const days = Math.max(1, Math.round(i.days ?? 1));
  const nights = Math.max(1, Math.round(i.nights || days));
  const heads: [string, number, number][] = [
    ['Travel', i.travel ?? 0, days], ['Labour Food', i.food ?? 0, days], ['Accommodation (Stay)', i.stay ?? 0, nights], ['Local conveyance', i.local ?? 0, days], ['Other expenses', i.other ?? 0, 1],
  ];
  return heads.filter(([, amt]) => amt > 0).map(([description, amount, d]) => ({ fromDate: from, toDate: to, description: `${description} · ${i.legName ?? i.legKey}`, days: d, perDay: r2(amount / d), amount: r2(amount) }));
}

/**
 * After CMD approves in-house lines: one mail to Accounts (Admin > Mail settings: INHOUSE_ALLOWANCE) for all the people
 * approved together, each with their trip lines and their saved bank details. Never fails the approval: a problem is
 * saved as a FAILED request and told to Operations. Returns what happened for the CMD's toast.
 */
export async function mailCmdApproved(projectId: string, versionNo: number, itemKeys: string[], actor: Actor): Promise<{ sent: number; people: string[]; missingBank: string[]; error?: string } | null> {
  const v = await PlanVersion.findOne({ project: projectId, versionNo }).lean();
  const items = ((v?.items ?? []) as PlanItem[]).filter((i) => itemKeys.includes(i.key) && i.kind === 'IN_HOUSE' && i.status === 'APPROVED' && i.employee);
  const todo: PlanItem[] = [];
  for (const i of items) if (!(await InhouseAllowanceRequest.exists({ idempotencyKey: cmdKey(projectId, i) }))) todo.push(i);
  if (!todo.length) return null;
  // Every line here has a person (filtered above); the list keeps only real ids for the queries.
  const employees = todo.flatMap((i) => (i.employee ? [i.employee] : []));
  const [project, plan, by, users, profiles, routing] = await Promise.all([
    Project.findById(projectId).select('code name assignedTo client salesOrder').populate('client', 'name').populate('salesOrder', 'orderNo').lean(),
    CostPlan.findOne({ project: projectId }).select('requestedBy').lean(),
    User.findById(actor.id).select('name').lean(),
    User.find({ _id: { $in: employees } }).select('name employeeId').lean(),
    InhouseProfile.find({ user: { $in: employees } }).lean(),
    routingOf('INHOUSE_ALLOWANCE'),
  ]);
  if (!project) return null;
  const userOf = new Map(users.map((u) => [String(u._id), u]));
  const bankOf = new Map(profiles.map((p) => [String(p.user), p.bank]));
  const cmdName = by?.name ?? 'CMD';
  const people = todo.map((i) => {
    const u = userOf.get(String(i.employee));
    const bank = bankOf.get(String(i.employee));
    // 2026-12-24: Slot 2+ lines say so; the balance is shown in the amounts block (no "Less" row): the rows are the approved total.
    const rows = linesOf(i).map((r) => (i.slot && i.slot > 1 ? { ...r, description: `${r.description} · Slot ${i.slot}` } : r));
    const approved = r2(i.amount);
    const first = i.releaseAmount != null && i.releaseAmount < i.amount ? r2(i.releaseAmount) : approved;
    return {
      item: i, userId: i.employee!, name: u?.name ?? i.employeeName ?? 'Person', employeeId: u?.employeeId ?? null,
      account: (bank?.accountNumber ? bank : {}) as Record<string, string | undefined>, hasBank: !!bank?.accountNumber,
      rows, total: r2(rows.reduce((n, r) => n + r.amount, 0)), approved, first, shops: i.shops ?? null,
    };
  });
  const grand = r2(people.reduce((n, p) => n + p.approved, 0));
  const firstTotal = r2(people.reduce((n, p) => n + p.first, 0));
  const missingBank = people.filter((p) => !p.hasBank).map((p) => p.name);
  const requestId = await newRequestId('INHOUSE_ALLOWANCE');
  const subject = `In-house recce allowance · ${project.code}`.slice(0, 200);
  const messageId = newMessageId(requestId);
  const shopCount = people.reduce((n, p) => n + (p.shops ?? 0), 0) || null;
  // 2026-12-21: one block per person in the mail (same person on several lines, e.g. Slot 1 + Slot 4: rows and totals added).
  const groups = [...people.reduce((m, p) => {
    const g = m.get(String(p.userId));
    if (g) { g.rows.push(...p.rows); g.total = r2(g.total + p.total); g.approved = r2(g.approved + p.approved); g.first = r2(g.first + p.first); g.shops = (g.shops ?? 0) + (p.shops ?? 0); }
    else m.set(String(p.userId), { ...p, rows: [...p.rows] });
    return m;
  }, new Map<string, (typeof people)[number]>()).values()];
  const missing = [...new Set(missingBank)];
  const body = `<p>Dear Finance Team,</p><p>The recce allowance has been approved by CMD. The payment details are furnished below for your processing.</p>${missing.length ? `<p><strong>Account details not saved yet for: ${missing.map(escapeHtml).join(', ')}.</strong> Operations will share them.</p>` : ''}`;
  const client = (project.client as unknown as { name?: string } | null)?.name ?? null;
  const orderNo = (project.salesOrder as unknown as { orderNo?: string } | null)?.orderNo ?? null;
  const requestedBy = `${cmdName} (CMD)`;
  // 2026-12-24: always `people` (one person too), each with the approved total, the first release and the balance paid later.
  const personOf = (p: (typeof people)[number]) => {
    const d = mailData({ rows: p.rows, total: p.total, account: p.account, projectCode: project.code, projectName: project.name, shopCount: p.shops, employee: p.name, employeeId: p.employeeId, requestedBy });
    return { employee: d.employee, shops: shopsText(p.shops), shopCount: p.shops ?? '', amounts: { approvedTotal: inr(p.approved), firstRelease: inr(p.first), balanceLater: inr(r2(p.approved - p.first)) }, rows: d.rows, total: d.total, account: d.account };
  };
  const projectBlock = mailData({ rows: people.flatMap((p) => p.rows), total: grand, account: {}, projectCode: project.code, projectName: project.name, shopCount, employee: '', employeeId: null, requestedBy, client, orderNo }).project;
  const later = r2(grand - firstTotal);
  const allowance = { project: projectBlock, amounts: { approvedTotal: inr(grand), firstReleaseTotal: inr(firstTotal), balanceLaterTotal: inr(later), balanceLaterTotalValue: later, persons: groups.length }, requestedBy, people: groups.map(personOf) };
  const payload = {
    mailtype: 'allowance', source: 'CMD Approval', subject, requestId, requestDate: new Date().toISOString(), messageId,
    toEmail: routing.to, ccEmail: routing.cc, ...(routing.bcc.length ? { bccEmail: routing.bcc } : {}), ...(routing.replyTo ? { replyTo: routing.replyTo } : {}),
    bodyHtml: sanitizeHtml(body), allowance, attachments: [] as unknown[],
  };
  const record = (p: (typeof people)[number], n: number, status: 'SENT' | 'FAILED', error?: string) => ({
    requestId: people.length === 1 ? requestId : `${requestId}-${n + 1}`, mailRequestId: requestId, project: project._id, projectCode: project.code, projectName: project.name,
    ...(p.shops != null ? { shopCount: p.shops } : {}), user: p.userId, userName: p.name, ...(p.employeeId ? { employeeId: p.employeeId } : {}),
    rows: p.rows, totalAmount: p.first, account: p.account, to: routing.to, cc: routing.cc, bcc: routing.bcc, subject, body, attachmentNames: [], sentBy: actor.id,
    source: 'CMD_APPROVAL', lineKey: p.item.key, versionNo, status, messageId, threadSubject: deliveredSubject(subject),
    ...(status === 'SENT' ? { sentAt: new Date(), idempotencyKey: cmdKey(projectId, p.item) } : { error, payload, retryKey: cmdKey(projectId, p.item) }),
  });
  const tell = (title: string, text: string) => notify({
    kind: 'COST_APPROVAL', recipients: [plan?.requestedBy, project.assignedTo].filter(Boolean) as never[], actorId: actor.id,
    title, body: text, project: { _id: project._id, code: project.code }, dedupe: (r) => `allow-cmd:${projectId}:${requestId}:${r}`,
  }).catch(() => undefined);
  try {
    if (!routing.to.length) throw new Error('No recipient is set for INHOUSE_ALLOWANCE in Admin > Mail settings');
    await postSignageMail(payload);
  } catch (e) {
    const error = e instanceof Error ? e.message.slice(0, 300) : 'Sending failed';
    await InhouseAllowanceRequest.insertMany(people.map((p, n) => record(p, n, 'FAILED', error))).catch((x) => console.error('allowance record failed', x));
    await tell(`Allowance mail not sent: ${project.code}`, `CMD approved ${people.map((p) => p.name).join(', ')}, but the allowance mail to Accounts failed: ${error}. CMD can resend it from Approvals > Mail history.`);
    return { sent: 0, people: people.map((p) => p.name), missingBank, error };
  }
  await InhouseAllowanceRequest.insertMany(people.map((p, n) => record(p, n, 'SENT'))).catch((x) => console.error('allowance record failed', x));
  await recordAudit({ actor, action: 'CREATE', entity: 'InhouseAllowanceRequest', entityId: requestId, project: projectId, reason: `Allowance mail ${requestId} sent on CMD approval for ${people.map((p) => p.name).join(', ')}: ${rupees(grand)}`, changes: [] }).catch(() => undefined);
  if (missingBank.length) await tell(`Save bank details: ${project.code}`, `The allowance mail went to Accounts without account details for ${missingBank.join(', ')}. Save them in In-house allowance and share them with Accounts.`);
  return { sent: people.length, people: people.map((p) => p.name), missingBank };
}

// ---------- 2026-12-15: balance release (2nd part) after the bills of the first release are approved ----------

/** In-house suspense released in part: approved total, released, used by approved bills / returns, and whether it is clear. */
export async function balanceReleases() {
  // 2026-12-19: a first release fully used by bills may be marked SETTLED by older code; it still has a balance to release.
  const rows = await Suspense.find({ auto: true, status: { $in: ['ISSUED', 'SETTLED'] }, $expr: { $lt: ['$issuedPaise', '$amountPaise'] } }).sort({ createdAt: -1 }).limit(500).lean();
  const [users, projects] = await Promise.all([
    User.find({ _id: { $in: rows.map((r) => r.user) } }).select('name employeeId').lean(),
    Project.find({ _id: { $in: rows.map((r) => r.project) } }).select('code name').lean(),
  ]);
  const u = new Map(users.map((x) => [String(x._id), x]));
  const p = new Map(projects.map((x) => [String(x._id), x]));
  return rows.map((r) => {
    const used = r.settledPaise + r.returnedPaise;
    return {
      id: String(r._id), projectId: String(r.project), projectCode: p.get(String(r.project))?.code ?? null, projectName: p.get(String(r.project))?.name ?? null,
      userId: String(r.user), name: u.get(String(r.user))?.name ?? null, employeeId: u.get(String(r.user))?.employeeId ?? null, area: r.legName ?? r.legKey, shops: r.shopCount,
      approved: r.amountPaise / 100, released: r.issuedPaise / 100, used: used / 100, balance: (r.amountPaise - r.issuedPaise) / 100,
      /** The first release is fully covered by approved bills and returns. */
      cleared: used >= r.issuedPaise,
    };
  });
}

/**
 * Releases the balance of one in-house suspense (only once the first release is cleared and no bill of the person is waiting) and
 * mails Accounts. 2026-12-24: the whole balance is paid; approved overflow above the first release (inside the allocation) is
 * the person's own money already spent, reimbursed in it and settled against those bills.
 */
/** 2026-12-28: the text Operations typed in the reply box (empty = the default text). */
export const releaseBody = z.object({ message: z.string().max(5000).optional() });
export async function releaseBalance(id: string, actor: Actor, message?: string) {
  const r = await Suspense.findById(id);
  if (!r || !r.auto || !['ISSUED', 'SETTLED'].includes(r.status)) throw AppError.notFound('That suspense is not open');
  if (r.issuedPaise >= r.amountPaise) throw AppError.conflict('The whole amount is already released');
  // 2026-12-21: this location on its own: its first release must be cleared by approved bills / returns (other locations do not block it).
  const cash = r.issuedPaise - (r.settledPaise ?? 0) - (r.returnedPaise ?? 0);
  if (cash > 0) throw AppError.conflict(`The first release of ${r.legName ?? 'this area'} is not cleared yet: ₹${cash / 100} still needs approved bills or returns`);
  const waiting = await RecceBill.countDocuments({ user: r.user, project: r.project, status: { $in: OPEN_BILL_STATUSES } });
  if (waiting) throw AppError.conflict(`${waiting} bill(s) of this person are still waiting for Operations / Operation Head / CMD. Release after they are decided`);
  const first = r.issuedPaise;
  const bal = r.amountPaise - r.issuedPaise;
  const info = (await pendingReleases(String(r.project), String(r.user))).find((x) => x.id === String(r._id));
  const adjust = Math.round((info?.adjust ?? 0) * 100);
  const done = await Suspense.findOneAndUpdate(
    { _id: r._id, issuedPaise: first, status: r.status },
    { $set: { issuedPaise: r.amountPaise, status: 'ISSUED', balanceReleasedAt: new Date(), balanceReleasedBy: actor.id }, $push: { history: { by: actor.id, action: 'BALANCE_RELEASED', note: `Balance ₹${bal / 100} released (first ₹${first / 100} cleared)${adjust ? `, of it ₹${adjust / 100} pays back the overflow the person already spent` : ''}` } } },
    { returnDocument: 'after' },
  );
  if (!done) throw AppError.conflict('This balance was just released');
  // The overflow already spent is settled against the released balance; the person's free cash is the rest.
  let adjusted = adjust ? await settleAdjustments(String(r.user), String(r.project), adjust, actor) : 0;
  // 2026-12-20: one retry (a bill changed meanwhile).
  if (adjusted < adjust) adjusted += await settleAdjustments(String(r.user), String(r.project), adjust - adjusted, actor);
  if (adjusted < adjust) console.error('overflow adjustment left over after release', { suspense: String(r._id), left: adjust - adjusted });
  // 2026-12-24: the whole balance is paid to the person; the overflow they already spent (own money) is reimbursed in it, not cut.
  const net = bal;
  await recordAudit({ actor, action: 'SUSPENSE_BALANCE_RELEASE', entity: 'Suspense', entityId: r._id, project: String(r.project), reason: `Balance ₹${bal / 100} released for ${r.legName ?? r.legKey}${adjust ? ` (₹${net / 100} to pay, of it ₹${adjust / 100} reimburses overflow already spent)${adjusted < adjust ? `; ₹${(adjust - adjusted) / 100} of it still to settle against the bills` : ''}` : ''}` });
  const mail = net > 0
    ? await mailBalance(done, first / 100, net / 100, actor, adjust / 100, message).catch((e) => ({ sent: 0, error: e instanceof Error ? e.message : 'The mail could not be sent' }))
    : { sent: 0 };
  return { released: net / 100, balance: bal / 100, adjusted: adjust / 100, mail };
}

/**
 * 2026-12-28: the mail server's PHP may not know the plain reply (allowance_reply) yet, when its new index_signage.php and
 * templates/signage_inhouse_release_reply.php are not deployed ("Invalid mailtype"). Then the same mail goes in the allowance
 * layout with the typed text as its message, so the release mail is never lost.
 */
async function postReply(payload: Record<string, unknown>, fallback: () => Record<string, unknown>) {
  try {
    return await postSignageMail(payload);
  } catch (e) {
    if (payload.mailtype !== 'allowance_reply' || !(e instanceof Error && /invalid mailtype/i.test(e.message))) throw e;
    console.warn('Mail server does not know allowance_reply yet (deploy index_signage.php + the reply template): sent in the allowance layout');
    return postSignageMail({ ...payload, mailtype: 'allowance', ...fallback() });
  }
}
const rs = (n: number) => `Rs.${n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}/-`;
/** 2026-12-28: the default reply to Accounts on a balance release (Operations can change it before sending). */
function balanceReplyText(t: { name: string; employeeId?: string | null; code: string; projectName: string; area: string; bal: number; first: number; total: number; adjusted: number; by: string }) {
  return [
    'Dear Sir,', '',
    `Please release the balance amount of ${rs(t.bal)} to ${t.name}${t.employeeId ? ` (Emp ID ${t.employeeId})` : ''} for the project ${t.code} - ${t.projectName} (${t.area}).`,
    `The 1st release of ${rs(t.first)} is cleared with approved bills. Total approved by CMD: ${rs(t.total)}`,
    ...(t.adjusted ? [`Of it, ${rs(t.adjusted)} pays back the amount the person already spent above the 1st release (approved bills).`] : []),
    '', 'Kindly process the payment.', '', 'Thanks & Regards,', t.by, 'Recce Operations',
  ].join('\n');
}

/** 2026-12-28: the reply box of a balance release: recipients, the thread it goes in, the default text. Nothing is saved or sent. */
export async function balanceReplyDraft(id: string, actor: Actor) {
  const r = await Suspense.findById(id).lean();
  if (!r || !r.auto) throw AppError.notFound('That suspense is not open');
  const [project, user, by, routing, thread, info] = await Promise.all([
    Project.findById(r.project).select('code name').lean(), User.findById(r.user).select('name employeeId').lean(), User.findById(actor.id).select('name').lean(),
    routingOf('INHOUSE_ALLOWANCE'), cmdThreadOf(r.project, r.user),
    pendingReleases(String(r.project), String(r.user)).then((l) => l.find((x) => x.id === String(r._id))).catch(() => undefined),
  ]);
  if (!project) throw AppError.notFound('Project not found');
  const bal = (r.amountPaise - r.issuedPaise) / 100;
  return {
    to: routing.to, cc: routing.cc,
    subject: thread?.subject ?? deliveredSubject(`In-house recce allowance · ${project.code} · balance`),
    thread: thread ? { requestId: thread.requestId, sentAt: thread.sentAt } : null,
    message: balanceReplyText({ name: user?.name ?? 'the person', employeeId: user?.employeeId ?? null, code: project.code, projectName: project.name, area: r.legName ?? r.legKey, bal, first: r.issuedPaise / 100, total: r.amountPaise / 100, adjusted: info?.adjust ?? 0, by: by?.name ?? 'Operations' }),
    amount: bal,
  };
}

/**
 * The 2nd allowance mail. 2026-12-28: a plain text reply in the person's CMD approval mail thread (mailtype allowance_reply):
 * the text Operations typed in the reply box, or the default text. No thread found (older CMD mail) = the same text as a new mail.
 */
async function mailBalance(s: { _id: unknown; project: unknown; user: import('mongoose').Types.ObjectId; legName?: string | null; legKey: string; shopCount: number; amountPaise: number }, first: number, bal: number, actor: Actor, adjusted = 0, message?: string) {
  const key = `bal:${String(s._id)}`;
  if (await InhouseAllowanceRequest.exists({ idempotencyKey: key })) return { sent: 0 };
  const [project, user, profile, by, routing, thread] = await Promise.all([
    Project.findById(s.project).select('code name').lean(), User.findById(s.user).select('name employeeId').lean(), InhouseProfile.findOne({ user: s.user }).lean(),
    User.findById(actor.id).select('name').lean(), routingOf('INHOUSE_ALLOWANCE'), cmdThreadOf(s.project, s.user),
  ]);
  if (!project) return { sent: 0 };
  const name = user?.name ?? 'Person';
  const total = s.amountPaise / 100;
  const account = (profile?.bank?.accountNumber ? profile.bank : {}) as Record<string, string | undefined>;
  const today = todayIst();
  const area = s.legName ?? s.legKey;
  const rows = [{ fromDate: today, toDate: today, description: `Balance release · ${area} (approved ${rupees(total)}, 1st release ${rupees(first)} cleared${adjusted ? `, includes ${rupees(adjusted)} the person already spent above the 1st release` : ''})`, days: 1, perDay: bal, amount: bal }];
  const requestId = await newRequestId('INHOUSE_ALLOWANCE');
  const subject = thread?.subject ?? `In-house recce allowance · ${project.code} · balance`.slice(0, 200);
  const messageId = newMessageId(requestId);
  const typed = (message ?? '').trim() || balanceReplyText({ name, employeeId: user?.employeeId ?? null, code: project.code, projectName: project.name, area, bal, first, total, adjusted, by: by?.name ?? 'Operations' });
  // The Request ID always stays in the mail: Accounts' reply quotes it and is matched by it.
  const text = typed.includes(requestId) ? typed : `${typed}\n\nRequest ID: ${requestId}`;
  const body = escapeHtml(text).replace(/\n/g, '<br>');
  const payload = {
    mailtype: 'allowance_reply', source: 'Balance release', subject, requestId, requestDate: new Date().toISOString(), messageId,
    ...(thread ? { inReplyTo: thread.messageId, references: thread.messageId } : {}),
    toEmail: routing.to, ccEmail: routing.cc, ...(routing.bcc.length ? { bccEmail: routing.bcc } : {}), ...(routing.replyTo ? { replyTo: routing.replyTo } : {}),
    message: text, attachments: [] as unknown[],
  };
  const base = {
    requestId, mailRequestId: requestId, project: project._id, projectCode: project.code, projectName: project.name, shopCount: s.shopCount, user: s.user, userName: name, ...(user?.employeeId ? { employeeId: user.employeeId } : {}),
    rows, totalAmount: bal, account, to: routing.to, cc: routing.cc, bcc: routing.bcc, subject, body, attachmentNames: [], sentBy: actor.id, source: 'BALANCE_RELEASE' as const,
    messageId, threadSubject: deliveredSubject(subject), ...(thread ? { inReplyTo: thread.messageId } : {}),
  };
  try {
    if (!routing.to.length) throw new Error('No recipient is set for INHOUSE_ALLOWANCE in Admin > Mail settings');
    await postReply(payload, () => ({ bodyHtml: sanitizeHtml(body), allowance: mailData({ rows, total: bal, account, projectCode: project.code, projectName: project.name, shopCount: s.shopCount, employee: name, employeeId: user?.employeeId ?? null, requestedBy: by?.name ?? 'Operations' }) }));
  } catch (e) {
    const error = e instanceof Error ? e.message.slice(0, 300) : 'Sending failed';
    // Kept with the mail so Operations can resend it from Recce Tracking > Accounts Payment.
    await InhouseAllowanceRequest.create({ ...base, status: 'FAILED', error, payload, retryKey: key }).catch(() => undefined);
    return { sent: 0, error };
  }
  await InhouseAllowanceRequest.create({ ...base, status: 'SENT', sentAt: new Date(), idempotencyKey: key }).catch((x) => console.error('allowance record failed', x));
  return { sent: 1, requestId, threaded: !!thread };
}

// ---------- 2027-01-01: excess return mail (Operations, one person, after the bills and the return are verified) ----------

export const excessQuery = z.object({ projectId: objectId });
export const excessBody = z.object({ projectId: objectId, userId: objectId });

/** A bill Operations verified (or that already went on to the Head / CMD, or is settled). Rejected bills never count. */
const billVerified = (b: { status: string; stage?: string | null; opsVerifiedAt?: Date | null }) =>
  b.status === 'SETTLED' || b.status === 'SETTLING' || (b.status === 'PENDING' && (!!b.opsVerifiedAt || (b.stage != null && b.stage !== 'OPS')));

/**
 * What the excess return mail of one person on one project would carry now. Only verified bills count; the returns are the person's
 * verified (RETURNED) returns not in an earlier excess mail. returnedValue is set so the template's "Amount to be returned"
 * (released - bills - returned) shows exactly the verified return amount.
 */
async function excessOf(projectId: string, userId: string) {
  const [user, sus, bills, returns, mailed] = await Promise.all([
    User.findById(userId).select('name employeeId').lean(),
    Suspense.find({ project: projectId, user: userId, status: { $ne: 'CANCELLED' } }).select('amountPaise issuedPaise').lean(),
    RecceBill.find({ project: projectId, user: userId, status: { $ne: 'REJECTED' } }).select('billNo status stage opsVerifiedAt amountPaise').lean(),
    RecceReturn.find({ project: projectId, user: userId, status: 'RETURNED' }).select('returnNo amountPaise').sort({ createdAt: 1 }).lean(),
    InhouseAllowanceRequest.find({ project: projectId, user: userId, source: 'EXCESS_RETURN' }).select('requestId status sentAt createdAt excess totalAmount').sort({ createdAt: -1 }).lean(),
  ]);
  const taken = new Set(mailed.flatMap((m) => (m.excess?.returnIds ?? []).map(String)));
  const fresh = returns.filter((r) => !taken.has(String(r._id)));
  const verified = bills.filter(billVerified);
  const pending = bills.filter((b) => b.status === 'PENDING' && !billVerified(b));
  const approved = sus.reduce((n, r) => n + r.amountPaise, 0);
  const released = sus.reduce((n, r) => n + r.issuedPaise, 0);
  const billsPaise = verified.reduce((n, b) => n + b.amountPaise, 0);
  const returnPaise = fresh.reduce((n, r) => n + r.amountPaise, 0);
  const returnedPaise = Math.max(0, released - billsPaise - returnPaise);
  const blocked = !verified.length ? 'No verified bill for this person yet'
    : !fresh.length ? 'No verified excess return to mail'
    : pending.length ? `Verify or reject the pending bills first (${pending.length} waiting)`
    : null;
  const last = mailed[0];
  return {
    userId, name: user?.name ?? 'Person', employeeId: user?.employeeId ?? null,
    approved: approved / 100, released: released / 100, bills: billsPaise / 100, billCount: verified.length, pendingBills: pending.length,
    returnAmount: returnPaise / 100, returnedValue: returnedPaise / 100,
    returns: fresh.map((r) => ({ id: String(r._id), returnNo: r.returnNo, amount: r.amountPaise / 100 })),
    billIds: verified.map((b) => b._id), returnIds: fresh.map((r) => r._id),
    // The button shows only for a person with a verified bill and a verified return that is not mailed yet.
    show: verified.length > 0 && fresh.length > 0, canSend: !blocked, blocked,
    lastMail: last ? { requestId: last.requestId, status: last.status, sentAt: last.sentAt ?? null, amount: last.totalAmount } : null,
  };
}

/** The in-house people of a project with their excess return state (the Recce Bills button and its model). Nothing is sent. */
export async function excessReturns(projectId: string) {
  const [project, routing, users, mails] = await Promise.all([
    Project.findById(projectId).select('code name').lean(),
    routingOf('INHOUSE_ALLOWANCE'),
    Suspense.distinct('user', { project: projectId, status: { $ne: 'CANCELLED' } }),
    InhouseAllowanceRequest.find({ project: projectId, source: 'EXCESS_RETURN' }).select('excess.billIds').lean(),
  ]);
  if (!project) throw AppError.notFound('Project not found');
  const people = await Promise.all(users.map((u) => excessOf(projectId, String(u))));
  return {
    project: { id: String(project._id), code: project.code, name: project.name },
    to: routing.to, cc: routing.cc, bcc: routing.bcc,
    subject: `Action Required - Inhouse Allowance Excess Amount Return - ${project.code}`,
    people: people.map(({ billIds: _b, returnIds: _r, ...p }) => p),
    // The bills in an excess return mail (locked: no reject / undo verify / amount change).
    lockedBillIds: [...new Set(mails.flatMap((m) => (m.excess?.billIds ?? []).map(String)))],
  };
}

/**
 * Operations' "Send excess return mail" of one person: mailtype allowance_balance, kind recover, to Accounts (INHOUSE_ALLOWANCE).
 * Saved in the mail history (source EXCESS_RETURN); a failed mail is kept for resend. Those bills are locked from then on.
 */
export async function sendExcessReturn(body: z.infer<typeof excessBody>, actor: Actor) {
  const [project, routing, x] = await Promise.all([Project.findById(body.projectId).select('code name').lean(), routingOf('INHOUSE_ALLOWANCE'), excessOf(body.projectId, body.userId)]);
  if (!project) throw AppError.notFound('Project not found');
  if (x.blocked) throw AppError.conflict(x.blocked);
  if (!routing.to.length) throw AppError.badRequest('No recipient is set for INHOUSE_ALLOWANCE in Admin > Mail settings');
  const key = `ret:${x.returnIds.map(String).sort().join(',')}`;
  if (await InhouseAllowanceRequest.exists({ $or: [{ idempotencyKey: key }, { retryKey: key }] })) throw AppError.conflict('The excess return mail of these returns is already sent');
  const requestId = await newRequestId('INHOUSE_ALLOWANCE');
  const subject = `Action Required - Inhouse Allowance Excess Amount Return - ${project.code} - ${requestId}`.slice(0, 200);
  const payload = {
    mailtype: 'allowance_balance', toEmail: routing.to, ccEmail: routing.cc, ...(routing.bcc.length ? { bccEmail: routing.bcc } : {}), ...(routing.replyTo ? { replyTo: routing.replyTo } : {}),
    subject, requestId, requestDate: new Date().toISOString(), source: 'Recce Operations',
    settlement: {
      kind: 'recover', project: { code: project.code, name: project.name },
      people: [{ employee: { name: x.name, employeeId: x.employeeId ?? '' }, approvedValue: x.approved, releasedValue: x.released, billsValue: x.bills, returnedValue: x.returnedValue }],
    },
    attachments: [] as unknown[],
  };
  const rows = x.returns.map((r) => ({ fromDate: todayIst(), toDate: todayIst(), description: `Excess return ${r.returnNo} (released ${rupees(x.released)}, verified bills ${rupees(x.bills)})`, days: 1, perDay: r.amount, amount: r.amount }));
  const base = {
    requestId, mailRequestId: requestId, project: project._id, projectCode: project.code, projectName: project.name, user: body.userId, userName: x.name, ...(x.employeeId ? { employeeId: x.employeeId } : {}),
    rows, totalAmount: x.returnAmount, to: routing.to, cc: routing.cc, bcc: routing.bcc, subject,
    body: escapeHtml(`Excess amount return of ${x.name}: approved ${rupees(x.approved)}, released ${rupees(x.released)}, verified bills ${rupees(x.bills)}, amount to return ${rupees(x.returnAmount)}.`),
    attachmentNames: [], sentBy: actor.id, source: 'EXCESS_RETURN' as const,
    excess: { billIds: x.billIds, returnIds: x.returnIds, approved: x.approved, released: x.released, bills: x.bills, returnAmount: x.returnAmount },
  };
  try {
    await postSignageMail(payload);
  } catch (e) {
    const error = e instanceof Error ? e.message.slice(0, 300) : 'Sending failed';
    // Kept (and the bills locked) so Operations can resend the same mail from Recce Tracking > Accounts Payment.
    await InhouseAllowanceRequest.create({ ...base, status: 'FAILED', error, payload, retryKey: key }).catch(() => undefined);
    throw new AppError(502, 'MAIL_FAILED', `The excess return mail could not be sent (saved, resend it from Accounts Payment): ${error}`);
  }
  await InhouseAllowanceRequest.create({ ...base, status: 'SENT', sentAt: new Date(), idempotencyKey: key });
  await recordAudit({ actor, action: 'CREATE', entity: 'InhouseAllowanceRequest', entityId: requestId, project: body.projectId, reason: `Excess return mail ${requestId} sent for ${x.name} on ${project.code}: ${rupees(x.returnAmount)} to be returned`, changes: [] }).catch(() => undefined);
  return { requestId, name: x.name, returnAmount: x.returnAmount };
}

/** Same, never throwing: the approval is already saved. */
export const mailCmdApprovedSafe = (projectId: string, versionNo: number, itemKeys: string[], actor: Actor) =>
  mailCmdApproved(projectId, versionNo, itemKeys, actor).catch((e) => { console.error('allowance mail after CMD approval failed', e); return { sent: 0, people: [] as string[], missingBank: [] as string[], error: 'The allowance mail could not be prepared' }; });

export async function listRequests(filter: { projectId?: string; userId?: string }) {
  return InhouseAllowanceRequest.find({ ...(filter.projectId ? { project: filter.projectId } : {}), ...(filter.userId ? { user: filter.userId } : {}) }).sort({ createdAt: -1, _id: -1 }).limit(200).lean();
}

// ---------- 2026-12-24: overflow release mail (CMD "Approve & release"), mail history and resend (CMD) ----------

interface Payout { allocation: number; issued: number; approvedBills: number; approvedCount: number; overflow: number }

/**
 * One mail per person when CMD releases the approved overflow above the allocation: the bills (and petrol batches) carrying it,
 * the person's allocation / releases and the account. Never fails the release: a problem is saved as FAILED (CMD can resend).
 */
export async function mailOverflow(projectId: string, userId: string, before: Payout | null, released: { items: OverflowItem[]; at: Date; released: number }, actor: Actor) {
  const sus = await Suspense.find({ project: projectId, auto: true }).select('user amountPaise issuedPaise balanceReleasedAt history legName legKey').lean();
  const ids = [...new Set(released.items.flatMap((x) => [x.opsBy, x.headBy, x.cmdBy]).filter(Boolean).map(String))];
  const [project, user, profile, by, routing, names, money] = await Promise.all([
    Project.findById(projectId).select('code name expectedShops client salesOrder').populate('client', 'name').populate('salesOrder', 'orderNo').lean(),
    User.findById(userId).select('name employeeId').lean(), InhouseProfile.findOne({ user: userId }).lean(),
    User.findById(actor.id).select('name').lean(), routingOf('INHOUSE_ALLOWANCE'),
    User.find({ _id: { $in: ids } }).select('name').lean(), overflowMoney(projectId, userId).catch(() => null),
  ]);
  if (!project) return { sent: 0, error: 'Project not found' };
  const nameOf = new Map(names.map((u) => [String(u._id), u.name]));
  const who = (pick: (x: OverflowItem) => unknown, fallback: string) => [...new Set(released.items.map((x) => nameOf.get(String(pick(x) ?? ''))).filter(Boolean))].join(', ') || fallback;
  const name = user?.name ?? 'Person';
  const cmdName = by?.name ?? 'CMD';
  const mine = sus.filter((r) => String(r.user) === userId);
  const areaOf = new Map(sus.map((r) => [String(r._id), r.legName ?? r.legKey]));
  // First release of each row: the issued amount, or for a row whose balance went later, the first part noted on it.
  const firstOf = (r: (typeof mine)[number]) => {
    if (!r.balanceReleasedAt) return r.issuedPaise;
    const m = ((r.history ?? []) as { note?: string | null }[]).map((h) => /first ₹([\d.]+)/.exec(h.note ?? '')).find(Boolean);
    return m ? Math.round(Number(m[1]) * 100) : r.issuedPaise;
  };
  const allocation = before?.allocation ?? mine.reduce((n, r) => n + r.amountPaise, 0) / 100;
  const issued = before?.issued ?? mine.reduce((n, r) => n + r.issuedPaise, 0) / 100;
  const first = mine.reduce((n, r) => n + firstOf(r), 0) / 100;
  const projectAllocation = sus.reduce((n, r) => n + r.amountPaise, 0) / 100;
  const pay = released.released;
  const rows = released.items.map((x) => {
    const area = x.suspense ? areaOf.get(String(x.suspense)) : null;
    const amt = x.payPaise / 100;
    return { fromDate: ymdIst(x.date), toDate: ymdIst(x.date), description: `Overflow · ${x.ref} (${x.petrol ? 'approved' : 'bill'} ${inr(x.billPaise / 100)})${area ? ` · ${area}` : ''}`, days: 1, perDay: amt, amount: amt };
  });
  const account = (profile?.bank?.accountNumber ? profile.bank : {}) as Record<string, string | undefined>;
  const shopCount = (await Site.countDocuments({ project: projectId }).catch(() => 0)) || project.expectedShops || null;
  const client = (project.client as unknown as { name?: string } | null)?.name ?? null;
  const orderNo = (project.salesOrder as unknown as { orderNo?: string } | null)?.orderNo ?? null;
  const requestedBy = `${cmdName} (CMD)`;
  const d = mailData({ rows, total: pay, account, projectCode: project.code, projectName: project.name, shopCount, employee: name, employeeId: user?.employeeId ?? null, requestedBy, client, orderNo });
  const requestId = await newRequestId('INHOUSE_ALLOWANCE');
  // 2026-12-28: a reply in the person's CMD approval mail thread (a new thread when that mail has no Message-ID: sent before this).
  const thread = await cmdThreadOf(projectId, userId);
  const subject = thread?.subject ?? `In-house recce overflow · ${project.code} · ${name}`.slice(0, 200);
  const messageId = newMessageId(requestId);
  const body = `<p>Dear Finance Team,</p><p>CMD (${escapeHtml(cmdName)}) has approved the overflow amount of <strong>${escapeHtml(name)}</strong> on <strong>${escapeHtml(project.code)} - ${escapeHtml(project.name)}</strong>. The approved bills exceed the allocation. Kindly process the <strong>overflow payment of ${inr(pay)}</strong> to the account below.</p>${account.accountNumber ? '' : '<p><strong>Account details not saved yet.</strong> Operations will share them.</p>'}`;
  const allowance = {
    kind: 'OVERFLOW',
    project: { ...d.project, projectAllocation: inr(projectAllocation), projectAllocationValue: projectAllocation },
    employee: d.employee,
    amounts: {
      allocation: inr(allocation), firstRelease: inr(first), balanceRelease: inr(r2(allocation - first)), issued: inr(issued),
      approvedBills: inr(before?.approvedBills ?? 0), approvedBillsCount: before?.approvedCount ?? 0, overflow: inr(before?.overflow ?? pay), payableNow: inr(pay),
      totalPaid: inr(r2(issued + (money?.overflow.paid ?? pay))),
    },
    rows: d.rows, total: d.total, totalValue: pay,
    approval: { operations: who((x) => x.opsBy, 'Recce Operations'), operationHead: who((x) => x.headBy, '-'), cmd: who((x) => x.cmdBy, cmdName), releasedBy: requestedBy, releasedAt: dmyTime(released.at) },
    account: d.account, requestedBy,
  };
  const payload = {
    mailtype: 'allowance', source: 'Overflow release', subject, requestId, requestDate: new Date().toISOString(), messageId,
    ...(thread ? { inReplyTo: thread.messageId, references: thread.messageId } : {}),
    toEmail: routing.to, ccEmail: routing.cc, ...(routing.bcc.length ? { bccEmail: routing.bcc } : {}), ...(routing.replyTo ? { replyTo: routing.replyTo } : {}),
    bodyHtml: sanitizeHtml(body), allowance, attachments: [] as unknown[],
  };
  const base = {
    requestId, mailRequestId: requestId, project: project._id, projectCode: project.code, projectName: project.name, ...(shopCount != null ? { shopCount } : {}),
    user: userId, userName: name, ...(user?.employeeId ? { employeeId: user.employeeId } : {}), rows, totalAmount: pay, account, to: routing.to, cc: routing.cc, bcc: routing.bcc,
    subject, body, attachmentNames: [], sentBy: actor.id, source: 'OVERFLOW_RELEASE' as const,
    messageId, threadSubject: deliveredSubject(subject), ...(thread ? { inReplyTo: thread.messageId } : {}),
  };
  try {
    if (!routing.to.length) throw new Error('No recipient is set for INHOUSE_ALLOWANCE (In-house allowance > Mail recipients)');
    await postSignageMail(payload);
  } catch (e) {
    const error = e instanceof Error ? e.message.slice(0, 300) : 'Sending failed';
    await InhouseAllowanceRequest.create({ ...base, status: 'FAILED', error, payload }).catch((x) => console.error('overflow mail record failed', x));
    return { sent: 0, requestId, error };
  }
  await InhouseAllowanceRequest.create({ ...base, status: 'SENT', sentAt: new Date() }).catch((x) => console.error('overflow mail record failed', x));
  await recordAudit({ actor, action: 'CREATE', entity: 'InhouseAllowanceRequest', entityId: requestId, project: projectId, reason: `Overflow mail ${requestId} sent for ${name}: ${inr(pay)}`, changes: [] }).catch(() => undefined);
  return { sent: 1, requestId };
}

export const mailOverflowSafe = (...a: Parameters<typeof mailOverflow>) =>
  mailOverflow(...a).catch((e) => { console.error('overflow mail failed', e); return { sent: 0, error: 'The overflow mail could not be prepared' }; });

export const MAIL_SOURCES = ['CMD_APPROVAL', 'OVERFLOW_RELEASE', 'BALANCE_RELEASE', 'EXCESS_RETURN'] as const;
// 2026-12-28: no source = every allowance mail (Operations' Recce Tracking); userId = one person's lines.
export const mailHistoryQuery = z.object({ source: z.enum(MAIL_SOURCES).optional(), projectId: objectId.optional(), userId: objectId.optional() });

type PayReply = { status?: string | null; from?: string | null; receivedAt?: Date | null; snippet?: string | null; reason?: string | null; markedBy?: unknown; at?: Date | null };
const replyOut = (p: PayReply) => ({ status: p.status ?? null, from: p.from ?? null, receivedAt: p.receivedAt ?? null, snippet: p.snippet ?? null, reason: p.reason ?? null, manual: !!p.markedBy, at: p.at ?? null });
/** 2026-12-28: what Accounts answered on a mail (its sent lines): AWAITING until a reply; MIXED when the people of one mail differ. Failed mail = null. */
function paymentOf(list: { status: string; paymentStatus?: string | null; paymentReply?: PayReply | null }[]) {
  const sent = list.filter((x) => x.status === 'SENT');
  if (!sent.length) return null;
  const st = [...new Set(sent.map((x) => x.paymentStatus ?? 'AWAITING'))];
  const latest = sent.map((x) => x.paymentReply).filter((x): x is PayReply => !!x).sort((a, b) => new Date(b.at ?? 0).getTime() - new Date(a.at ?? 0).getTime())[0];
  return { status: st.length === 1 ? st[0]! : 'MIXED', reply: latest ? replyOut(latest) : null };
}

/** CMD: the mails sent (or failed) on CMD approval / overflow release, one row per mail (a bulk approval mail carries several people). */
export async function mailHistory(q: z.infer<typeof mailHistoryQuery>) {
  const recs = await InhouseAllowanceRequest.find({ source: q.source ?? { $in: [...MAIL_SOURCES] }, ...(q.projectId ? { project: q.projectId } : {}), ...(q.userId ? { user: q.userId } : {}) })
    .select('requestId mailRequestId source project projectCode projectName user userName totalAmount to cc subject versionNo status error sentAt createdAt attempts resentAt payload paymentStatus paymentReply')
    .sort({ createdAt: -1, _id: -1 }).limit(600).lean();
  const by = new Map<string, typeof recs>();
  for (const r of recs) { const k = r.mailRequestId ?? r.requestId; by.set(k, [...(by.get(k) ?? []), r]); }
  return [...by.entries()].slice(0, 300).map(([id, list]) => {
    const r = list[0]!;
    const failed = list.filter((x) => x.status === 'FAILED');
    // 2026-12-31: client / order no as printed in the mail (for the CMD Mail history search).
    const mailProject = ((r.payload as { allowance?: { project?: { client?: string; orderNo?: string } } } | null)?.allowance?.project) ?? {};
    return {
      id, projectId: String(r.project), projectCode: r.projectCode ?? null, projectName: r.projectName ?? null,
      client: mailProject.client || null, orderNo: mailProject.orderNo || null,
      people: [...new Set(list.map((x) => x.userName).filter(Boolean))] as string[],
      userIds: [...new Set(list.map((x) => String(x.user)))],
      subject: r.subject ?? null,
      versions: [...new Set(list.map((x) => x.versionNo).filter((v): v is number => typeof v === 'number'))].sort((a, b) => a - b),
      amount: r2(list.reduce((n, x) => n + (x.totalAmount ?? 0), 0)),
      to: r.to ?? [], cc: r.cc ?? [], status: failed.length ? 'FAILED' : 'SENT', error: failed[0]?.error ?? null,
      sentAt: r.sentAt ?? null, createdAt: (r as { createdAt?: Date }).createdAt ?? null, attempts: Math.max(...list.map((x) => x.attempts ?? 1)), resentAt: r.resentAt ?? null,
      canResend: failed.length > 0 && failed.some((x) => x.payload),
      source: r.source ?? null, payment: paymentOf(list as never),
    };
  });
}

/** 2026-12-26 (CMD): one mail as it was saved: recipients, subject, message, the people with their lines, status. Read only. */
export async function mailDetail(id: string) {
  const recs = await InhouseAllowanceRequest.find({ $or: [{ mailRequestId: id }, { requestId: id }] }).sort({ requestId: 1 }).lean();
  if (!recs.length) throw AppError.notFound('Mail not found');
  const r = recs[0]!;
  const failed = recs.find((x) => x.status === 'FAILED');
  return {
    id, source: r.source ?? null, projectId: String(r.project), projectCode: r.projectCode ?? null, projectName: r.projectName ?? null,
    to: r.to ?? [], cc: r.cc ?? [], bcc: r.bcc ?? [], subject: r.subject ?? null, body: r.body ?? '', attachments: r.attachmentNames ?? [],
    status: failed ? 'FAILED' : 'SENT', error: failed?.error ?? null, sentAt: r.sentAt ?? null, createdAt: (r as { createdAt?: Date }).createdAt ?? null,
    attempts: Math.max(...recs.map((x) => x.attempts ?? 1)), resentAt: r.resentAt ?? null,
    versions: [...new Set(recs.map((x) => x.versionNo).filter((v): v is number => typeof v === 'number'))],
    people: recs.map((x) => ({
      userId: String(x.user), name: x.userName ?? null, employeeId: x.employeeId ?? null, version: x.versionNo ?? null, total: x.totalAmount, rows: x.rows ?? [],
      payment: paymentOf([x] as never), history: ((x.paymentHistory ?? []) as PayReply[]).map(replyOut),
    })),
    payment: paymentOf(recs as never),
  };
}

/** 2026-12-28: a person marks Accounts' answer by hand (an unclear reply, or a reply that never came). Status only: no money moves. */
export const paymentMarkBody = z.object({ status: z.enum(['PAID', 'REJECTED']), note: z.string().trim().max(300).optional(), userId: objectId.optional() });
export async function markPayment(id: string, b: z.infer<typeof paymentMarkBody>, actor: Actor) {
  const recs = await InhouseAllowanceRequest.find({ $or: [{ mailRequestId: id }, { requestId: id }], status: 'SENT', ...(b.userId ? { user: b.userId } : {}) }).select('_id project').lean();
  if (!recs.length) throw AppError.conflict('Only a sent mail can be marked');
  const entry = { status: b.status, reason: b.note || `Marked ${b.status === 'PAID' ? 'paid' : 'rejected'} by hand`, markedBy: actor.id, at: new Date() };
  await InhouseAllowanceRequest.updateMany({ _id: { $in: recs.map((r) => r._id) } }, { $set: { paymentStatus: b.status, paymentReply: entry }, $push: { paymentHistory: entry } });
  await recordAudit({ actor, action: 'UPDATE', entity: 'InhouseAllowanceRequest', entityId: id, project: String(recs[0]!.project), reason: `Allowance mail ${id} marked ${b.status}${b.note ? `: ${b.note}` : ''}`, changes: [] }).catch(() => undefined);
  return { id, status: b.status, count: recs.length };
}

/** CMD: send a failed mail again, to the recipients saved now (In-house allowance > Mail recipients). */
export async function resendMail(id: string, actor: Actor, only?: string[]) {
  const recs = await InhouseAllowanceRequest.find({ $or: [{ mailRequestId: id }, { requestId: id }], status: 'FAILED' });
  // 2026-12-28: Operations may resend only the balance release mails (the rest is CMD's).
  if (only && recs.some((r) => !only.includes(r.source ?? ''))) throw AppError.forbidden('Only CMD can resend this mail');
  const payload = recs.find((r) => r.get('payload'))?.get('payload') as Record<string, unknown> | undefined;
  if (!recs.length) throw AppError.conflict('This mail is not waiting to be resent');
  if (!payload) throw AppError.conflict('This mail was saved before resend was added; it cannot be resent from here');
  const routing = await routingOf('INHOUSE_ALLOWANCE');
  if (!routing.to.length) throw AppError.badRequest('Set the recipients first in In-house allowance > Mail recipients');
  const { bccEmail: _b, replyTo: _r, ...rest } = payload;
  const mail = { ...rest, toEmail: routing.to, ccEmail: routing.cc, ...(routing.bcc.length ? { bccEmail: routing.bcc } : {}), ...(routing.replyTo ? { replyTo: routing.replyTo } : {}), requestDate: new Date().toISOString() };
  const now = new Date();
  try {
    // A balance release reply saved before the mail server knew allowance_reply goes in the allowance layout (see postReply).
    const r0 = recs[0]!.toObject();
    await postReply(mail, () => ({
      bodyHtml: sanitizeHtml(r0.body ?? ''),
      allowance: mailData({ rows: r0.rows ?? [], total: r0.totalAmount, account: (r0.account ?? {}) as Record<string, string | undefined>, projectCode: r0.projectCode ?? '', projectName: r0.projectName ?? '', shopCount: r0.shopCount ?? null, employee: r0.userName ?? '', employeeId: r0.employeeId ?? null, requestedBy: 'Recce Operations' }),
    }));
  } catch (e) {
    const error = e instanceof Error ? e.message.slice(0, 300) : 'Sending failed';
    await InhouseAllowanceRequest.updateMany({ _id: { $in: recs.map((r) => r._id) } }, { $set: { error, to: routing.to, cc: routing.cc, bcc: routing.bcc }, $inc: { attempts: 1 } });
    throw new AppError(502, 'MAIL_FAILED', `The mail could not be sent: ${error}`);
  }
  for (const r of recs) {
    const set = { status: 'SENT', sentAt: now, resentAt: now, resentBy: actor.id, to: routing.to, cc: routing.cc, bcc: routing.bcc };
    // A CMD approval line is marked mailed (never mailed twice); if it was mailed meanwhile, only the status changes.
    const key = r.get('retryKey') as string | undefined;
    await InhouseAllowanceRequest.updateOne({ _id: r._id }, { $set: { ...set, ...(key ? { idempotencyKey: key } : {}) }, $unset: { error: 1, payload: 1 }, $inc: { attempts: 1 } })
      .catch(() => InhouseAllowanceRequest.updateOne({ _id: r._id }, { $set: set, $unset: { error: 1, payload: 1 }, $inc: { attempts: 1 } }));
  }
  await recordAudit({ actor, action: 'UPDATE', entity: 'InhouseAllowanceRequest', entityId: id, project: String(recs[0]!.project), reason: `Allowance mail ${id} resent`, changes: [] }).catch(() => undefined);
  return { sent: true, id };
}
