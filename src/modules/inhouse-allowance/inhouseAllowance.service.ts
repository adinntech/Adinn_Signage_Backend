import { z } from 'zod';
import { AppError } from '../../common/errors';
import { objectId, type Actor } from '../../common/query';
import { mobileRule, showMobile } from '../../common/validators/contact';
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

const IFSC_RE = /^[A-Z]{4}0[A-Z0-9]{6}$/;
const text = (min: number, max: number, what: string) => z.string().trim().min(min, `Enter ${what}`).max(max, `${what} is too long`);
/** Today in India (YYYY-MM-DD), not UTC. */
export const todayIst = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a valid date');

export const bankBody = z.object({
  name: text(2, 80, 'the name'),
  mobile: mobileRule,
  accountHolderName: text(2, 80, 'the account holder name'),
  accountNumber: z.string().trim().regex(/^\d{9,18}$/, 'Account number must be 9 to 18 digits'),
  ifsc: z.string().trim().toUpperCase().regex(IFSC_RE, 'Enter a valid IFSC code (for example ICIC0006122)'),
  bankName: text(2, 80, 'the bank name'),
});
export type Bank = z.infer<typeof bankBody>;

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
    rows: i.rows.map((r, n) => ({ no: n + 1, from: day(r.fromDate), to: day(r.toDate), description: r.description, days: r.days, perDay: rupees(r.perDay), amount: rupees(r.amount), amountValue: r.amount })),
    total: rupees(i.total),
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
    if (env.isProd && files.reduce((n, f) => n + f.size, 0) > INLINE_BYTES) attachments = await stageAttachments(files.map((f) => ({ filename: f.originalname, content: f.buffer })));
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

export async function listRequests(filter: { projectId?: string; userId?: string }) {
  return InhouseAllowanceRequest.find({ ...(filter.projectId ? { project: filter.projectId } : {}), ...(filter.userId ? { user: filter.userId } : {}) }).sort({ createdAt: -1, _id: -1 }).limit(200).lean();
}
