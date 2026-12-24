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
import { CostPlan } from '../costing/costing.model';
import { PlanVersion, type PlanItem } from '../costing/planVersion.model';
import { notify } from '../notifications/notification.service';
import { Suspense } from '../suspense/suspense.model';
import { pendingReleases, settleAdjustments } from '../recce-bills/recceBill.overflow';
import { OPEN_BILL_STATUSES, RecceBill } from '../recce-bills/recceBill.model';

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
    Project.findById(projectId).select('code name assignedTo').lean(),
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
    const rows = linesOf(i);
    // 2026-12-15: a first release less than the amount: the balance row is taken off, so the total is what to pay now.
    const bal = i.releaseAmount != null && i.releaseAmount < i.amount ? r2(i.amount - i.releaseAmount) : 0;
    if (bal > 0) rows.push({ fromDate: ymdOf(i.tripStart), toDate: ymdOf(i.tripEnd ?? i.tripStart), description: `Less: balance, released after the bills of this first ${rupees(i.releaseAmount!)} are approved (approved total ${rupees(i.amount)})`, days: 1, perDay: -bal, amount: -bal });
    return {
      item: i, userId: i.employee!, name: u?.name ?? i.employeeName ?? 'Person', employeeId: u?.employeeId ?? null,
      account: (bank?.accountNumber ? bank : {}) as Record<string, string | undefined>, hasBank: !!bank?.accountNumber,
      rows, total: r2(rows.reduce((n, r) => n + r.amount, 0)), shops: i.shops ?? null,
    };
  });
  const grand = r2(people.reduce((n, p) => n + p.total, 0));
  const missingBank = people.filter((p) => !p.hasBank).map((p) => p.name);
  const requestId = await newRequestId('INHOUSE_ALLOWANCE');
  const subject = defaultSubject(project.code).slice(0, 200);
  const shopCount = people.reduce((n, p) => n + (p.shops ?? 0), 0) || null;
  // 2026-12-21: one block per person in the mail (same person on several lines, e.g. Slot 1 + Slot 4: rows and totals added).
  const groups = [...people.reduce((m, p) => {
    const g = m.get(String(p.userId));
    if (g) { g.rows.push(...p.rows); g.total = r2(g.total + p.total); g.shops = (g.shops ?? 0) + (p.shops ?? 0); }
    else m.set(String(p.userId), { ...p, rows: [...p.rows] });
    return m;
  }, new Map<string, (typeof people)[number]>()).values()];
  const who = groups.map((p) => escapeHtml(p.name)).join(', ');
  // 2026-12-15: an added share. Add-on (2026-12-16): only the added shops; merged: the parts.
  const notes = people.flatMap((p) => {
    const i = p.item;
    // 2026-12-16: an add-on is a separate mail: only these shops, their amount and the first release; never the earlier line.
    // 2026-12-20: Slot 2+ (extra shops sent after the first list): this mail is only these shops and their amount; earlier slots are not paid again.
    if (i.slot && i.slot > 1) return [`<li><strong>${escapeHtml(p.name)}</strong>: Slot ${i.slot} · added ${i.shops} shops · amount ${rupees(i.amount)}${i.releaseAmount != null && i.releaseAmount < i.amount ? ` · <strong>1st release now ${rupees(i.releaseAmount)}</strong>` : ""} (added to the earlier allocation of this project)</li>`];
    if (i.addOnTo) return [`<li><strong>${escapeHtml(p.name)}</strong>: added ${i.shops} shops${i.addOnFromName ? ` (of ${escapeHtml(i.addOnFromName)})` : ""} · amount ${rupees(i.amount)}${i.releaseAmount != null && i.releaseAmount < i.amount ? ` · <strong>1st release now ${rupees(i.releaseAmount)}</strong>` : ""}</li>`];
    if (i.parts?.length) return [`<li><strong>${escapeHtml(p.name)}</strong>: ${i.parts.map((x) => `${x.kind === 'EXTRA' ? `added ${x.shops} shops${x.fromName ? ` of ${escapeHtml(x.fromName)}` : ''}` : `own ${x.shops} shops`} ${rupees(x.amount)}`).join(' + ')} = ${rupees(i.amount)} (${i.shops} shops)</li>`];
    return [];
  });
  const releases = people.filter((p) => p.item.releaseAmount != null && p.item.releaseAmount < p.item.amount)
    .map((p) => `<li><strong>${escapeHtml(p.name)}</strong>: approved ${rupees(p.item.amount)} · <strong>1st release now ${rupees(p.item.releaseAmount!)}</strong> · balance ${rupees(r2(p.item.amount - p.item.releaseAmount!))} after the bills of the 1st release are approved</li>`);
  const body = `<p>Dear Finance Team,</p><p>CMD (${escapeHtml(cmdName)}) has approved the onsite Labour Food &amp; travel allowance for <strong>${escapeHtml(project.code)} - ${escapeHtml(project.name)}</strong>: <strong>${who}</strong>${shopCount ? ` = <strong>${shopCount} shop${shopCount === 1 ? '' : 's'}</strong>` : ''}, total <strong>${rupees(grand)}</strong>.</p><p>The allowance lines and the account details are given below.</p>${missingBank.length ? `<p><strong>Account details not saved yet for: ${missingBank.map(escapeHtml).join(', ')}.</strong> Operations will share them.</p>` : ''}${notes.length ? `<p>Added shops:</p><ul>${notes.join('')}</ul>` : ''}${releases.length ? `<p>Released in two parts:</p><ul>${releases.join('')}</ul>` : ''}`;
  const dataOf = (p: (typeof people)[number]) => mailData({ rows: p.rows, total: p.total, account: p.account, projectCode: project.code, projectName: project.name, shopCount: p.shops, employee: p.name, employeeId: p.employeeId, requestedBy: cmdName });
  // One person: the usual layout. Several: `people` (the PHP template draws a block per person and the grand total).
  // Project block: every line's shops and the whole recce period (not the first person's only).
  const projectBlock = mailData({ rows: people.flatMap((p) => p.rows), total: grand, account: {}, projectCode: project.code, projectName: project.name, shopCount, employee: '', employeeId: null, requestedBy: cmdName }).project;
  // Part release: the mail shows the approved amount and the release plan (approved / release now / on hold) per person, so the
  // negative "Less: balance" row (kept in the saved record) is not sent as an allowance line.
  const holds = new Map<string, number>();
  for (const p of people) if (p.item.releaseAmount != null && p.item.releaseAmount < p.item.amount) holds.set(String(p.userId), r2((holds.get(String(p.userId)) ?? 0) + p.item.amount - p.item.releaseAmount));
  const held = r2([...holds.values()].reduce((n, x) => n + x, 0));
  const mailOf = (p: (typeof people)[number]) => {
    const hold = holds.get(String(p.userId)) ?? 0;
    return { ...dataOf({ ...p, rows: p.rows.filter((r) => r.amount >= 0), total: r2(p.total + hold) }), ...(held ? { releaseNowValue: p.total } : {}) };
  };
  const release = held ? { release: { releaseNowValue: grand, holdValue: held } } : {};
  const allowance = groups.length === 1
    ? { ...mailOf(groups[0]!), project: projectBlock, ...release }
    : { project: projectBlock, requestedBy: cmdName, total: rupees(r2(grand + held)), totalValue: r2(grand + held), people: groups.map(mailOf), ...release };
  const record = (p: (typeof people)[number], n: number, status: 'SENT' | 'FAILED', error?: string) => ({
    requestId: people.length === 1 ? requestId : `${requestId}-${n + 1}`, mailRequestId: requestId, project: project._id, projectCode: project.code, projectName: project.name,
    ...(p.shops != null ? { shopCount: p.shops } : {}), user: p.userId, userName: p.name, ...(p.employeeId ? { employeeId: p.employeeId } : {}),
    rows: p.rows, totalAmount: p.total, account: p.account, to: routing.to, cc: routing.cc, bcc: routing.bcc, subject, body, attachmentNames: [], sentBy: actor.id,
    source: 'CMD_APPROVAL', lineKey: p.item.key, versionNo, status,
    ...(status === 'SENT' ? { sentAt: new Date(), idempotencyKey: cmdKey(projectId, p.item) } : { error }),
  });
  const tell = (title: string, text: string) => notify({
    kind: 'COST_APPROVAL', recipients: [plan?.requestedBy, project.assignedTo].filter(Boolean) as never[], actorId: actor.id,
    title, body: text, project: { _id: project._id, code: project.code }, dedupe: (r) => `allow-cmd:${projectId}:${requestId}:${r}`,
  }).catch(() => undefined);
  try {
    if (!routing.to.length) throw new Error('No recipient is set for INHOUSE_ALLOWANCE in Admin > Mail settings');
    await postSignageMail({
      mailtype: 'allowance', toEmail: routing.to, ccEmail: routing.cc, ...(routing.bcc.length ? { bccEmail: routing.bcc } : {}),
      subject, requestId, requestDate: new Date().toISOString(), source: 'CMD Approval', ...(routing.replyTo ? { replyTo: routing.replyTo } : {}),
      bodyHtml: sanitizeHtml(body), allowance, attachments: [],
    });
  } catch (e) {
    const error = e instanceof Error ? e.message.slice(0, 300) : 'Sending failed';
    await InhouseAllowanceRequest.insertMany(people.map((p, n) => record(p, n, 'FAILED', error))).catch((x) => console.error('allowance record failed', x));
    await tell(`Allowance mail not sent: ${project.code}`, `CMD approved ${people.map((p) => p.name).join(', ')}, but the allowance mail to Accounts failed: ${error}. Send it from In-house allowance.`);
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
 * mails Accounts. 2026-12-19: approved overflow above the first release is taken off: the person gets the balance less it.
 */
export async function releaseBalance(id: string, actor: Actor) {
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
    { $set: { issuedPaise: r.amountPaise, status: 'ISSUED', balanceReleasedAt: new Date(), balanceReleasedBy: actor.id }, $push: { history: { by: actor.id, action: 'BALANCE_RELEASED', note: `Balance ₹${bal / 100} released (first ₹${first / 100} cleared)${adjust ? `, overflow ₹${adjust / 100} taken off: ₹${(bal - adjust) / 100} to pay` : ''}` } } },
    { returnDocument: 'after' },
  );
  if (!done) throw AppError.conflict('This balance was just released');
  // The overflow already spent is settled against the released balance; the person's free cash is the rest.
  let adjusted = adjust ? await settleAdjustments(String(r.user), String(r.project), adjust, actor) : 0;
  // 2026-12-20: one retry (a bill changed meanwhile); the person is never paid for overflow already spent, so net = balance - adjust.
  if (adjusted < adjust) adjusted += await settleAdjustments(String(r.user), String(r.project), adjust - adjusted, actor);
  if (adjusted < adjust) console.error('overflow adjustment left over after release', { suspense: String(r._id), left: adjust - adjusted });
  const net = bal - adjust;
  await recordAudit({ actor, action: 'SUSPENSE_BALANCE_RELEASE', entity: 'Suspense', entityId: r._id, project: String(r.project), reason: `Balance ₹${bal / 100} released for ${r.legName ?? r.legKey}${adjust ? ` (overflow ₹${adjust / 100} taken off, ₹${net / 100} to pay)${adjusted < adjust ? `; ₹${(adjust - adjusted) / 100} of it still to settle against the bills` : ''}` : ''}` });
  const mail = net > 0
    ? await mailBalance(done, first / 100, net / 100, actor, adjust / 100).catch((e) => ({ sent: 0, error: e instanceof Error ? e.message : 'The mail could not be sent' }))
    : { sent: 0 };
  return { released: net / 100, balance: bal / 100, adjusted: adjust / 100, mail };
}

/** The 2nd allowance mail: only the balance, with the approved total and the first release shown. */
async function mailBalance(s: { _id: unknown; project: unknown; user: import('mongoose').Types.ObjectId; legName?: string | null; legKey: string; shopCount: number; amountPaise: number }, first: number, bal: number, actor: Actor, adjusted = 0) {
  const key = `bal:${String(s._id)}`;
  if (await InhouseAllowanceRequest.exists({ idempotencyKey: key })) return { sent: 0 };
  const [project, user, profile, by, routing] = await Promise.all([
    Project.findById(s.project).select('code name').lean(), User.findById(s.user).select('name employeeId').lean(), InhouseProfile.findOne({ user: s.user }).lean(),
    User.findById(actor.id).select('name').lean(), routingOf('INHOUSE_ALLOWANCE'),
  ]);
  if (!project) return { sent: 0 };
  const name = user?.name ?? 'Person';
  const total = s.amountPaise / 100;
  const account = (profile?.bank?.accountNumber ? profile.bank : {}) as Record<string, string | undefined>;
  const today = todayIst();
  const rows = [{ fromDate: today, toDate: today, description: `Balance release · ${s.legName ?? s.legKey} (approved ${rupees(total)}, 1st release ${rupees(first)} cleared${adjusted ? `, overflow ${rupees(adjusted)} already spent taken off` : ''})`, days: 1, perDay: bal, amount: bal }];
  const requestId = await newRequestId('INHOUSE_ALLOWANCE');
  const subject = `${defaultSubject(project.code)} · balance`.slice(0, 200);
  const body = `<p>Dear Finance Team,</p><p>The bills of the 1st release are approved for <strong>${escapeHtml(name)}</strong> on <strong>${escapeHtml(project.code)} - ${escapeHtml(project.name)}</strong>. Please release the <strong>balance ${rupees(bal)}</strong>.</p><ul><li>Approved total: ${rupees(total)}</li><li>1st release (paid, cleared by approved bills): ${rupees(first)}</li>${adjusted ? `<li>Overflow already spent above the 1st release (approved by CMD), taken off: ${rupees(adjusted)}</li>` : ''}<li><strong>2nd release (balance) now: ${rupees(bal)}</strong></li><li>Total released: 1st ${rupees(first)} + 2nd ${rupees(bal)}${adjusted ? ` + overflow ${rupees(adjusted)}` : ''} = ${rupees(total)}</li></ul>${account.accountNumber ? '' : '<p><strong>Account details not saved yet.</strong> Operations will share them.</p>'}`;
  const allowance = mailData({ rows, total: bal, account, projectCode: project.code, projectName: project.name, shopCount: s.shopCount, employee: name, employeeId: user?.employeeId ?? null, requestedBy: by?.name ?? 'Operations' });
  const base = {
    requestId, mailRequestId: requestId, project: project._id, projectCode: project.code, projectName: project.name, shopCount: s.shopCount, user: s.user, userName: name, ...(user?.employeeId ? { employeeId: user.employeeId } : {}),
    rows, totalAmount: bal, account, to: routing.to, cc: routing.cc, bcc: routing.bcc, subject, body, attachmentNames: [], sentBy: actor.id, source: 'CMD_APPROVAL' as const,
  };
  try {
    if (!routing.to.length) throw new Error('No recipient is set for INHOUSE_ALLOWANCE in Admin > Mail settings');
    await postSignageMail({ mailtype: 'allowance', toEmail: routing.to, ccEmail: routing.cc, ...(routing.bcc.length ? { bccEmail: routing.bcc } : {}), subject, requestId, requestDate: new Date().toISOString(), source: 'Balance release', ...(routing.replyTo ? { replyTo: routing.replyTo } : {}), bodyHtml: sanitizeHtml(body), allowance, attachments: [] });
  } catch (e) {
    const error = e instanceof Error ? e.message.slice(0, 300) : 'Sending failed';
    await InhouseAllowanceRequest.create({ ...base, status: 'FAILED', error }).catch(() => undefined);
    return { sent: 0, error };
  }
  await InhouseAllowanceRequest.create({ ...base, status: 'SENT', sentAt: new Date(), idempotencyKey: key }).catch((x) => console.error('allowance record failed', x));
  return { sent: 1 };
}

/**
 * Excess return mail: released 1,000, approved bills 500 -> the person returns 500. One mail per project with each in-house
 * person worked out separately and an overall summary. Only approved bills and recorded returns count, so it is refused
 * while a bill of the project is still waiting.
 */
export async function mailExcessReturn(projectId: string, actor: Actor) {
  const [project, rows, waiting, routing] = await Promise.all([
    Project.findById(projectId).select('code name').lean(),
    Suspense.find({ project: projectId, status: { $in: ['ISSUED', 'SETTLED'] } }).lean(),
    RecceBill.countDocuments({ project: projectId, status: { $in: OPEN_BILL_STATUSES } }),
    routingOf('INHOUSE_ALLOWANCE'),
  ]);
  if (!project) throw AppError.notFound('Project not found');
  if (waiting) throw AppError.conflict(`${waiting} bill(s) of this project are still waiting for approval. Send the return mail after they are decided`);
  const sums = new Map<string, { approved: number; released: number; bills: number; returned: number }>();
  for (const r of rows) {
    const t = sums.get(String(r.user)) ?? { approved: 0, released: 0, bills: 0, returned: 0 };
    t.approved += r.amountPaise; t.released += r.issuedPaise; t.bills += r.settledPaise; t.returned += r.returnedPaise;
    sums.set(String(r.user), t);
  }
  const backOf = (t: { released: number; bills: number; returned: number }) => Math.max(0, t.released - t.bills - t.returned);
  const totalBack = [...sums.values()].reduce((n, t) => n + backOf(t), 0) / 100;
  if (!totalBack) throw AppError.conflict('Nothing has to be returned on this project');
  if (!routing.to.length) throw AppError.badRequest('No recipient is set for INHOUSE_ALLOWANCE in Admin > Mail settings');
  const users = await User.find({ _id: { $in: [...sums.keys()] } }).select('name employeeId').lean();
  const userOf = new Map(users.map((u) => [String(u._id), u]));
  const people = [...sums].map(([id, t]) => ({
    employee: { name: userOf.get(id)?.name ?? 'Person', employeeId: userOf.get(id)?.employeeId ?? '' },
    approvedValue: t.approved / 100, releasedValue: t.released / 100, billsValue: t.bills / 100, returnedValue: t.returned / 100,
  }));
  const requestId = await newRequestId('INHOUSE_ALLOWANCE');
  try {
    await postSignageMail({
      mailtype: 'allowance_balance', toEmail: routing.to, ccEmail: routing.cc, ...(routing.bcc.length ? { bccEmail: routing.bcc } : {}),
      subject: `Action Required - Inhouse Allowance Excess Amount Return - ${project.code} - ${requestId}`.slice(0, 200),
      requestId, requestDate: new Date().toISOString(), source: 'Recce Operations', ...(routing.replyTo ? { replyTo: routing.replyTo } : {}),
      settlement: { kind: 'recover', project: { code: project.code, name: project.name }, people }, attachments: [],
    });
  } catch (e) {
    throw new AppError(502, 'MAIL_FAILED', `The return mail could not be sent: ${e instanceof Error ? e.message.slice(0, 300) : 'Sending failed'}`);
  }
  await recordAudit({ actor, action: 'CREATE', entity: 'InhouseAllowanceRequest', entityId: projectId, project: projectId, reason: `Excess return mail ${requestId} sent for ${project.code}: ${rupees(totalBack)} to be returned`, changes: [] });
  return { requestId, totalToReturn: totalBack, people: people.length };
}

/** Same, never throwing: the approval is already saved. */
export const mailCmdApprovedSafe = (projectId: string, versionNo: number, itemKeys: string[], actor: Actor) =>
  mailCmdApproved(projectId, versionNo, itemKeys, actor).catch((e) => { console.error('allowance mail after CMD approval failed', e); return { sent: 0, people: [] as string[], missingBank: [] as string[], error: 'The allowance mail could not be prepared' }; });

export async function listRequests(filter: { projectId?: string; userId?: string }) {
  return InhouseAllowanceRequest.find({ ...(filter.projectId ? { project: filter.projectId } : {}), ...(filter.userId ? { user: filter.userId } : {}) }).sort({ createdAt: -1, _id: -1 }).limit(200).lean();
}
