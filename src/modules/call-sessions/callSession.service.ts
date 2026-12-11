import { createHash } from 'node:crypto';
import path from 'node:path';
import { Types } from 'mongoose';
import { z } from 'zod';
import { AppError } from '../../common/errors';
import type { Actor } from '../../common/query';
import { env } from '../../config/env';
import { AuditLog } from '../audit/auditLog.model';
import { recordAudit } from '../audit/audit.service';
import { clientNameOf } from '../clients/clientDetails';
import { discardStoredFiles, storeEmbeddedFile, type UploadedFile } from '../files/file.service';
import { getStorageFor, type StorageType } from '../files/storage';
import type { StoredFile } from '../files/storedFile.schema';
import { Project } from '../projects/project.model';
import { assertCanSeeProject, assertProjectOpen, nameMap, oid, reviewProjectIds, shopDisplayName } from '../recce-review/recceReview.common';
import { mySite } from '../recce-review/recceReview.field';
import { Site } from '../sites/site.model';
import {
  CALL_OUTCOMES, CALL_STATES, CALL_TRANSITIONS, CallRecording, CallSession, DETAIL_OUTCOMES, RECORDING_TYPES,
  type CallState, type RecordingType,
} from './callSession.model';

/* ------------------------------------------------------------------ rules */

const DAY = 86_400_000;
const REUSE_WINDOW_MS = 2 * 60_000; // a repeated tap inside this window returns the open session instead of a second one
const MAX_PER_TYPE = 3;
const MIN_AUDIO_BYTES = 512;
const AUDIO_EXT = new Set(['.m4a', '.mp3', '.ogg', '.wav', '.webm']);
const IMAGE_BRANDS = /^(heic|heix|hevc|hevx|heim|heis|mif1|msf1|avif)$/;
const REVIEW_ROLES = ['OPERATIONS', 'RECCE_COORDINATOR', 'SUPER_ADMIN'];
/** Separate permissions: who may play, download and erase. Client Servicing plays only while the (default off) client-access flag is on. */
const CAN = {
  play: (role: string) => REVIEW_ROLES.includes(role) || (role === 'CLIENT_SERVICING' && env.callRecordingClientAccess),
  download: (role: string) => REVIEW_ROLES.includes(role),
  delete: (role: string) => role === 'SUPER_ADMIN',
  hold: (role: string) => role === 'SUPER_ADMIN',
};
export const LABELS: Record<RecordingType, string> = { native_call_recording: 'Actual Call Recording', voice_summary: 'Voice Summary' };

export const maskPhone = (p: string | null | undefined) => {
  const d = String(p ?? '').replace(/\D/g, '');
  return d.length < 6 ? (d ? 'X'.repeat(d.length) : '') : `${d.slice(0, 2)}${'X'.repeat(d.length - 4)}${d.slice(-2)}`;
};

const disabled = () => new AppError(403, 'CALL_RECORDING_DISABLED', 'Call recording is switched off.');
const gate = () => { if (!env.callRecordingEnabled) throw disabled(); };

/* ------------------------------------------------------------------ input schemas (strict: unknown keys refused) */

const key = z.string().trim().min(8).max(100);
export const createBody = z
  .object({
    siteId: z.string().regex(/^[a-f\d]{24}$/i, 'Invalid id'),
    idempotencyKey: key,
    /** The person's acknowledgement of the call notice. Phone number / user / role / project are NOT accepted: the server derives them. */
    consent: z.object({ acknowledged: z.literal(true, { error: 'Acknowledge the call notice first' }), version: z.string().trim().max(40).optional() }).strict(),
    callStartedAt: z.coerce.date().optional(),
  })
  .strict();

export const outcomeBody = z
  .object({
    outcome: z.enum(CALL_OUTCOMES),
    callEndedAt: z.coerce.date().optional(),
    durationSeconds: z.number().int().min(0).max(86_400).optional(),
    ownerAvailability: z.string().trim().max(200).optional(),
    reccePermission: z.boolean().optional(),
    preferredVisitDate: z.coerce.date().optional(),
    preferredVisitTime: z.string().trim().max(40).optional(),
    notes: z.string().trim().max(1000).optional(),
    /** What the phone found after the call; moves `recordingStatus` through the allowed transitions only. */
    recordingAvailability: z.enum(['detected', 'pending', 'unavailable', 'inaccessible', 'review']).optional(),
  })
  .strict();

export const statusBody = z.object({ status: z.enum(CALL_STATES), note: z.string().trim().max(300).optional() }).strict();

export const recordingMeta = z
  .object({
    idempotencyKey: key,
    recordingType: z.enum(RECORDING_TYPES),
    durationSeconds: z.number().int().min(1).max(14_400),
    sha256: z.string().regex(/^[a-f\d]{64}$/i, 'Invalid checksum'),
    matchSignals: z.array(z.enum(['SESSION_WINDOW', 'CREATED_IN_CALL_RANGE', 'DURATION_MATCH', 'PHONE_IN_NAME', 'SELECTED_FOLDER'])).max(5).optional(),
  })
  .strict();

export const holdBody = z.object({ active: z.boolean(), reason: z.string().trim().min(5).max(300).optional(), extendUntil: z.coerce.date().optional() }).strict();

export function parseJson<T>(schema: z.ZodType<T>, raw: unknown): T {
  let v: unknown = raw;
  if (typeof raw === 'string') {
    try { v = JSON.parse(raw); } catch { throw AppError.badRequest('meta must be JSON'); }
  }
  return schema.parse(v);
}

/* ------------------------------------------------------------------ helpers */

type SessionDoc = InstanceType<typeof CallSession>;

async function transition(s: SessionDoc, to: CallState, by: string | null, note = '') {
  const from = s.recordingStatus as CallState;
  if (from === to) return;
  if (!CALL_TRANSITIONS[from].includes(to)) throw new AppError(409, 'INVALID_CALL_STATE', `Recording status cannot move from ${from} to ${to}.`);
  s.recordingStatus = to;
  s.history.push({ from, to, at: new Date(), by: by ? oid(by) : null, note } as never);
}

async function ownSession(actor: Actor, id: string) {
  const s = await CallSession.findOne({ _id: id, employee: oid(actor.id) });
  if (!s) throw AppError.notFound('Call session not found'); // another person's session looks exactly like a missing one
  await mySite(actor, String(s.site)); // assignment removed since the call: no more writes
  return s;
}

type RecLean = { _id: Types.ObjectId; session: Types.ObjectId; recordingType: RecordingType; file?: StoredFile | null; durationSeconds?: number | null; uploadStatus: string; uploadedAt: Date; expiresAt: Date; legalHold?: { active?: boolean } | null; retentionExtendedUntil?: Date | null; deletedAt?: Date | null; matchSignals?: string[] };
const presentRec = (r: RecLean) => ({
  id: String(r._id), recordingType: r.recordingType, label: LABELS[r.recordingType], durationSeconds: r.durationSeconds ?? null,
  size: r.file?.size ?? 0, mimeType: r.file?.mimeType ?? 'audio/mp4', uploadStatus: r.deletedAt ? 'deleted' : r.uploadStatus, uploadedAt: r.uploadedAt,
  expiresAt: r.expiresAt, legalHold: !!r.legalHold?.active, deleted: !!r.deletedAt,
}); // never the storage key, path or link

type SessLean = {
  _id: Types.ObjectId; project: Types.ObjectId; site: Types.ObjectId; employee: Types.ObjectId; employeeRole: string; userType: string; phone: string; callStartedAt: Date; callEndedAt?: Date | null;
  durationSeconds?: number | null; outcome?: string | null; ownerAvailability?: string | null; reccePermission?: boolean | null; preferredVisitDate?: Date | null; preferredVisitTime?: string | null;
  employeeNotes?: string; recordingStatus: string; contactAttempt?: Types.ObjectId | null; createdAt: Date; updatedAt: Date;
};

async function present(rows: SessLean[]) {
  const ids = rows.map((r) => r._id);
  const [recs, names, projects, sites] = await Promise.all([
    ids.length ? CallRecording.find({ session: { $in: ids } }).sort({ uploadedAt: 1 }).lean<RecLean[]>() : [],
    nameMap(rows.map((r) => r.employee)),
    Project.find({ _id: { $in: rows.map((r) => r.project) } }).select('code name').lean(),
    Site.find({ _id: { $in: rows.map((r) => r.site) } }).select('siteCode shopName dealerName').lean(),
  ]);
  const pBy = new Map(projects.map((p) => [String(p._id), p]));
  const sBy = new Map(sites.map((s) => [String(s._id), s]));
  return rows.map((r) => ({
    id: String(r._id),
    project: { id: String(r.project), code: pBy.get(String(r.project))?.code ?? '', name: pBy.get(String(r.project))?.name ?? '' },
    shop: { id: String(r.site), siteCode: sBy.get(String(r.site))?.siteCode ?? '', name: (sBy.get(String(r.site)) && shopDisplayName(sBy.get(String(r.site))!)) ?? null },
    employee: { id: String(r.employee), name: names.get(String(r.employee)) ?? null, role: r.employeeRole, userType: r.userType },
    phoneMasked: maskPhone(r.phone), callStartedAt: r.callStartedAt, callEndedAt: r.callEndedAt ?? null, durationSeconds: r.durationSeconds ?? null,
    outcome: r.outcome ?? null, ownerAvailability: r.ownerAvailability ?? null, reccePermission: r.reccePermission ?? null,
    preferredVisitDate: r.preferredVisitDate ?? null, preferredVisitTime: r.preferredVisitTime ?? null, notes: r.employeeNotes ?? '',
    recordingStatus: r.recordingStatus, contactAttemptId: r.contactAttempt ? String(r.contactAttempt) : null, createdAt: r.createdAt,
    recordings: recs.filter((x) => String(x.session) === String(r._id)).map(presentRec),
  }));
}
const presentOne = async (s: SessLean) => (await present([s]))[0]!;

/* ------------------------------------------------------------------ field: config, create, outcome, status */

export function config() {
  gate();
  return {
    enabled: true,
    consent: { version: env.CALL_CONSENT_VERSION, text: { en: env.CALL_CONSENT_TEXT_EN, ta: env.CALL_CONSENT_TEXT_TA } },
    maxVoiceSummarySeconds: env.CALL_VOICE_SUMMARY_MAX_SECONDS,
    nativeDetectionEnabled: env.callNativeDetection,
    retentionDays: env.CALL_RECORDING_RETENTION_DAYS,
  };
}

/** `POST /recce/call-sessions`: before the dialer opens. Repeated taps / retries return the same session. */
export async function createSession(actor: Actor, body: z.infer<typeof createBody>) {
  gate();
  const site = await mySite(actor, body.siteId);
  const replay = await CallSession.findOne({ employee: oid(actor.id), idempotencyKey: body.idempotencyKey }).lean<SessLean>();
  if (replay) {
    if (String(replay.site) !== String(site._id)) throw AppError.conflict('This request key was already used for another shop');
    return { session: await presentOne(replay), replayed: true };
  }
  const open = await CallSession.findOne({ employee: oid(actor.id), site: site._id, callEndedAt: null, createdAt: { $gt: new Date(Date.now() - REUSE_WINDOW_MS) } }).sort({ createdAt: -1 }).lean<SessLean>();
  if (open) return { session: await presentOne(open), replayed: true };
  await assertProjectOpen(site.project);
  const phone = String((site as { mobile?: string | null }).mobile ?? '').trim();
  if (!phone) throw AppError.badRequest('This shop has no phone number');
  const now = new Date();
  const started = body.callStartedAt && Math.abs(body.callStartedAt.getTime() - now.getTime()) < 10 * 60_000 ? body.callStartedAt : now;
  let doc;
  try {
    doc = await CallSession.create({
      project: site.project, site: site._id, employee: oid(actor.id), employeeRole: actor.role, userType: site.channel === 'VENDOR' ? 'VENDOR' : 'IN_HOUSE',
      vendor: site.channel === 'VENDOR' ? (site.vendor ?? null) : null, phone, callStartedAt: started, idempotencyKey: body.idempotencyKey,
      consent: { version: body.consent.version ?? env.CALL_CONSENT_VERSION, acknowledgedAt: now },
      history: [{ from: null, to: 'recording_pending', at: now, by: oid(actor.id), note: 'session created' }],
    });
  } catch (e) {
    if ((e as { code?: number }).code === 11000) {
      const again = await CallSession.findOne({ employee: oid(actor.id), idempotencyKey: body.idempotencyKey }).lean<SessLean>();
      if (again) return { session: await presentOne(again), replayed: true };
    }
    throw e;
  }
  await recordAudit({ actor, action: 'CALL_SESSION_CREATED', entity: 'CallSession', entityId: doc._id, project: site.project, meta: { site: String(site._id), consentVersion: doc.consent?.version } }).catch(() => undefined);
  return { session: await presentOne(doc.toObject() as unknown as SessLean), replayed: false };
}

export async function getOwn(actor: Actor, id: string) {
  gate();
  const s = await CallSession.findOne({ _id: id, employee: oid(actor.id) }).lean<SessLean>();
  if (!s) throw AppError.notFound('Call session not found');
  return presentOne(s);
}

export async function listOwn(actor: Actor, siteId: string | undefined, page: number, limit: number) {
  gate();
  const filter: Record<string, unknown> = { employee: oid(actor.id) };
  if (siteId) { await mySite(actor, siteId); filter.site = oid(siteId); }
  const [rows, total] = await Promise.all([CallSession.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean<SessLean[]>(), CallSession.countDocuments(filter)]);
  return { items: await present(rows), total };
}

const AVAILABILITY_STATE = { detected: 'recording_detected', pending: 'detection_pending', unavailable: 'recording_unavailable', inaccessible: 'recording_inaccessible', review: 'match_review_required' } as const;

/** `PATCH /recce/call-sessions/:id/outcome`: the post-call confirmation. May be repeated (it replaces the earlier answer; the audit keeps both). */
export async function saveOutcome(actor: Actor, id: string, b: z.infer<typeof outcomeBody>) {
  gate();
  const s = await ownSession(actor, id);
  const now = new Date();
  const ended = b.callEndedAt ?? s.callEndedAt ?? now;
  if (ended.getTime() < s.callStartedAt.getTime() - 1000) throw AppError.badRequest('The call cannot end before it started');
  if (ended.getTime() > now.getTime() + 5 * 60_000) throw AppError.badRequest('The call end time is in the future');
  const detailed = DETAIL_OUTCOMES.includes(b.outcome);
  if (!detailed && (b.ownerAvailability || b.reccePermission !== undefined || b.preferredVisitDate || b.preferredVisitTime)) throw AppError.badRequest('Availability and visit details are only for an answered call or a reschedule request');
  const before = { outcome: s.outcome, recordingStatus: s.recordingStatus };
  s.callEndedAt = ended;
  if (b.durationSeconds !== undefined) s.durationSeconds = b.durationSeconds;
  s.outcome = b.outcome;
  s.ownerAvailability = detailed ? (b.ownerAvailability ?? null) : null;
  s.reccePermission = detailed ? (b.reccePermission ?? null) : null;
  s.preferredVisitDate = detailed ? (b.preferredVisitDate ?? null) : null;
  s.preferredVisitTime = detailed ? (b.preferredVisitTime ?? null) : null;
  s.employeeNotes = b.notes ?? '';
  if (b.recordingAvailability) {
    const target = AVAILABILITY_STATE[b.recordingAvailability];
    await transition(s, target, actor.id, 'post-call confirmation');
    // No recording to wait for: an answered call (or a reschedule request) now needs the spoken summary.
    if ((target === 'recording_unavailable' || target === 'recording_inaccessible') && detailed) await transition(s, 'voice_summary_required', actor.id, 'recording unavailable');
  }
  await s.save();
  await recordAudit({ actor, action: 'CALL_OUTCOME_SAVED', entity: 'CallSession', entityId: s._id, project: s.project, changes: [{ field: 'outcome', oldValue: before.outcome ?? null, newValue: b.outcome }, { field: 'recordingStatus', oldValue: before.recordingStatus, newValue: s.recordingStatus }] }).catch(() => undefined);
  return presentOne(s.toObject() as unknown as SessLean);
}

/** `POST /recce/call-sessions/:id/status`: the phone reports its own upload / detection progress (validated transitions only). */
export async function setStatus(actor: Actor, id: string, b: z.infer<typeof statusBody>) {
  gate();
  const s = await ownSession(actor, id);
  if (b.status === 'uploaded') throw AppError.badRequest('"uploaded" is set by the server when the file arrives');
  if (b.status === 'recording_detected' && !env.callNativeDetection) throw new AppError(409, 'NATIVE_DETECTION_DISABLED', 'Native recording detection is switched off.');
  if (b.status === 'voice_summary_recorded' && !s.callEndedAt) throw new AppError(409, 'CALL_NOT_ENDED', 'Save the call outcome first.');
  await transition(s, b.status, actor.id, b.note ?? '');
  await s.save();
  await recordAudit({ actor, action: 'CALL_STATUS', entity: 'CallSession', entityId: s._id, project: s.project, changes: [{ field: 'recordingStatus', oldValue: null, newValue: b.status }] }).catch(() => undefined);
  return presentOne(s.toObject() as unknown as SessLean);
}

/* ------------------------------------------------------------------ field: upload */

function assertAudio(f: UploadedFile) {
  const ext = path.extname(f.originalname).toLowerCase();
  if (!AUDIO_EXT.has(ext)) throw AppError.badRequest('This audio format is not accepted');
  if (f.size < MIN_AUDIO_BYTES || f.buffer.length < MIN_AUDIO_BYTES) throw AppError.badRequest('The audio file is empty or too short');
  if (ext === '.m4a' && IMAGE_BRANDS.test(f.buffer.subarray(8, 12).toString('latin1'))) throw AppError.badRequest('The file content does not match its type');
  return ext;
}

/** `POST /recce/call-sessions/:id/recordings`: one audio file for this call. Idempotent per key and per (type, checksum). */
export async function uploadRecording(actor: Actor, id: string, meta: z.infer<typeof recordingMeta>, file: UploadedFile | undefined) {
  gate();
  const s = await ownSession(actor, id);
  const replay = await CallRecording.findOne({ session: s._id, idempotencyKey: meta.idempotencyKey }).lean<RecLean>();
  if (replay) return { recording: presentRec(replay), replayed: true };
  if (!file) throw AppError.badRequest('Attach the audio file');
  if (meta.recordingType === 'native_call_recording') {
    if (!env.callNativeDetection) throw new AppError(409, 'NATIVE_DETECTION_DISABLED', 'Native call recording upload is switched off.');
    if ((meta.matchSignals ?? []).length < 3) { throw new AppError(409, 'MATCH_REVIEW_REQUIRED', 'The recording could not be matched to this call with enough confidence.'); }
  } else {
    if (!s.callEndedAt) throw new AppError(409, 'CALL_NOT_ENDED', 'A voice summary can only be recorded after the call has ended.');
    if (meta.durationSeconds > env.CALL_VOICE_SUMMARY_MAX_SECONDS + 5) throw AppError.badRequest(`A voice summary can be at most ${env.CALL_VOICE_SUMMARY_MAX_SECONDS} seconds`);
  }
  const ext = assertAudio(file);
  const sha = createHash('sha256').update(file.buffer).digest('hex');
  if (sha !== meta.sha256.toLowerCase()) throw new AppError(422, 'CHECKSUM_MISMATCH', 'The file was damaged during upload. Please retry.');
  const same = await CallRecording.findOne({ session: s._id, recordingType: meta.recordingType, checksum: sha }).lean<RecLean>();
  if (same) return { recording: presentRec(same), replayed: true };
  if ((await CallRecording.countDocuments({ session: s._id, recordingType: meta.recordingType, deletedAt: null })) >= MAX_PER_TYPE) throw AppError.conflict('Too many recordings for this call');

  const project = await Project.findById(s.project).select('code name client clientDetails').lean();
  if (!project) throw AppError.notFound('Project not found');
  const category = meta.recordingType === 'native_call_recording' ? 'RECCE_CALL_RECORDING' : 'RECCE_CALL_VOICE_SUMMARY';
  const name = `${meta.recordingType === 'native_call_recording' ? 'native-call' : 'voice-summary'}-${Date.now()}${ext}`; // the client's file name is never used
  const recId = new Types.ObjectId();
  const clientName = (await clientNameOf(project as never)) ?? 'Client';
  const stored = await storeEmbeddedFile({ category, clientName, folderKey: project.code, file: { ...file, originalname: name }, actor, owner: { entity: 'CallRecording', id: recId } } as never);
  const now = new Date();
  try {
    await CallRecording.create({
      _id: recId, session: s._id, project: s.project, site: s.site, employee: s.employee, recordingType: meta.recordingType, file: stored as never, originalFileName: name,
      durationSeconds: meta.durationSeconds, checksum: sha, uploadedAt: now, matchSignals: meta.matchSignals ?? [], idempotencyKey: meta.idempotencyKey,
      expiresAt: new Date(now.getTime() + env.CALL_RECORDING_RETENTION_DAYS * DAY),
    });
  } catch (e) {
    await discardStoredFiles([stored]);
    if ((e as { code?: number }).code === 11000) {
      const again = await CallRecording.findOne({ session: s._id, $or: [{ idempotencyKey: meta.idempotencyKey }, { recordingType: meta.recordingType, checksum: sha }] }).lean<RecLean>();
      if (again) return { recording: presentRec(again), replayed: true };
    }
    throw e;
  }
  const fresh = await CallSession.findById(s._id);
  if (fresh) {
    // Both a native recording and a voice summary may exist: the status only records that something arrived; each file keeps its own type.
    await transition(fresh, 'uploaded', actor.id, meta.recordingType).catch(() => undefined);
    await fresh.save();
  }
  await recordAudit({ actor, action: 'CALL_RECORDING_UPLOADED', entity: 'CallRecording', entityId: recId, project: s.project, meta: { session: String(s._id), recordingType: meta.recordingType, size: file.size } }).catch(() => undefined);
  const saved = await CallRecording.findById(recId).lean<RecLean>();
  return { recording: presentRec(saved!), replayed: false };
}

/* ------------------------------------------------------------------ streaming, review, deletion, retention */

async function stream(r: { file?: StoredFile | null; deletedAt?: Date | null }) {
  const f = r.file;
  if (r.deletedAt || !f?.key || !f.storage) throw AppError.notFound('Recording not found');
  try {
    return { stream: await getStorageFor(f.storage as StorageType).stream(f.key), mimeType: f.mimeType ?? 'audio/mp4', size: f.size ?? undefined, name: f.name ?? 'recording' };
  } catch {
    throw AppError.notFound('Recording not found');
  }
}

/** The caller's own recording (the person who made the call). */
export async function streamOwn(actor: Actor, sessionId: string, recId: string) {
  gate();
  const s = await ownSession(actor, sessionId);
  const r = await CallRecording.findOne({ _id: recId, session: s._id }).lean<RecLean & { project: Types.ObjectId }>();
  if (!r) throw AppError.notFound('Recording not found');
  const out = await stream(r);
  await recordAudit({ actor, action: 'CALL_RECORDING_PLAYED', entity: 'CallRecording', entityId: r._id, project: r.project, meta: { own: true } }).catch(() => undefined);
  return out;
}

/** `GET /recce-review/call-sessions`: Admin / Operations (and Client Servicing only with the flag), inside the projects the person may see. */
export async function reviewList(actor: Actor, q: { projectId?: string | undefined; siteId?: string | undefined; employeeId?: string | undefined; page: number; limit: number }) {
  gate();
  if (!CAN.play(actor.role)) throw AppError.forbidden();
  const filter: Record<string, unknown> = {};
  const scope = await reviewProjectIds(actor);
  if (q.projectId) {
    await assertCanSeeProject(actor, q.projectId);
    filter.project = oid(q.projectId);
  } else if (scope) filter.project = { $in: scope };
  if (q.siteId) filter.site = oid(q.siteId);
  if (q.employeeId) filter.employee = oid(q.employeeId);
  const [rows, total] = await Promise.all([CallSession.find(filter).sort({ createdAt: -1 }).skip((q.page - 1) * q.limit).limit(q.limit).lean<SessLean[]>(), CallSession.countDocuments(filter)]);
  const items = await present(rows);
  return { items: items.map((i) => ({ ...i, can: { play: CAN.play(actor.role), download: CAN.download(actor.role), delete: CAN.delete(actor.role), hold: CAN.hold(actor.role) } })), total };
}

async function reviewRecording(actor: Actor, recId: string, action: keyof typeof CAN) {
  gate();
  if (!CAN[action](actor.role)) throw AppError.forbidden();
  const r = await CallRecording.findById(recId);
  if (!r) throw AppError.notFound('Recording not found');
  await assertCanSeeProject(actor, r.project);
  return r;
}

export async function reviewStream(actor: Actor, recId: string, download: boolean) {
  const r = await reviewRecording(actor, recId, download ? 'download' : 'play');
  const out = await stream(r.toObject() as never);
  await recordAudit({ actor, action: download ? 'CALL_RECORDING_DOWNLOADED' : 'CALL_RECORDING_PLAYED', entity: 'CallRecording', entityId: r._id, project: r.project }).catch(() => undefined);
  return out;
}

export async function reviewAudit(actor: Actor, sessionId: string) {
  gate();
  if (!CAN.play(actor.role)) throw AppError.forbidden();
  const s = await CallSession.findById(sessionId).lean<SessLean & { history?: { from?: string; to: string; at: Date; by?: Types.ObjectId; note?: string }[] }>();
  if (!s) throw AppError.notFound('Call session not found');
  await assertCanSeeProject(actor, s.project);
  const recIds = (await CallRecording.find({ session: s._id }).select('_id').lean()).map((r) => r._id);
  const logs = await AuditLog.find({ $or: [{ entity: 'CallSession', entityId: s._id }, { entity: 'CallRecording', entityId: { $in: recIds } }] }).sort({ at: 1 }).limit(300).lean();
  const names = await nameMap([...(s.history ?? []).map((h) => h.by), ...logs.map((l) => l.user)]);
  return {
    sessionId: String(s._id),
    transitions: (s.history ?? []).map((h) => ({ from: h.from ?? null, to: h.to, at: h.at, by: h.by ? (names.get(String(h.by)) ?? null) : null, note: h.note ?? '' })),
    events: logs.map((l) => ({ action: l.action, entity: l.entity, at: l.at, by: names.get(String(l.user)) ?? null, role: l.role ?? null, reason: l.reason ?? null })),
  };
}

async function erase(r: InstanceType<typeof CallRecording>, by: Types.ObjectId | null, reason: string) {
  const f = r.file as StoredFile | undefined;
  if (f?.key && f.storage) await getStorageFor(f.storage as StorageType).remove(f.key).catch(() => undefined);
  r.deletedAt = new Date();
  r.deletedBy = by as never;
  r.deletedReason = reason;
  r.uploadStatus = 'deleted';
  await r.save();
}

const held = (r: { legalHold?: { active?: boolean } | null; retentionExtendedUntil?: Date | null }, now = new Date()) => !!r.legalHold?.active || (!!r.retentionExtendedUntil && r.retentionExtendedUntil > now);

/** `DELETE /recce-review/call-recordings/:id`: idempotent; a legal hold or an extension blocks it. */
export async function reviewDelete(actor: Actor, recId: string, reason: string) {
  const r = await reviewRecording(actor, recId, 'delete');
  if (r.deletedAt) return { deleted: true, replayed: true };
  if (held(r as never)) throw new AppError(409, 'LEGAL_HOLD', 'This recording is on hold or its retention was extended.');
  await erase(r, oid(actor.id), reason);
  await recordAudit({ actor, action: 'CALL_RECORDING_DELETED', entity: 'CallRecording', entityId: r._id, project: r.project, reason }).catch(() => undefined);
  return { deleted: true, replayed: false };
}

export async function reviewHold(actor: Actor, recId: string, b: z.infer<typeof holdBody>) {
  const r = await reviewRecording(actor, recId, 'hold');
  if (r.deletedAt) throw AppError.conflict('This recording was already erased');
  if (b.active && !b.reason) throw AppError.badRequest('Give the reason for the hold');
  r.legalHold = b.active ? ({ active: true, reason: b.reason, by: oid(actor.id), at: new Date() } as never) : null;
  if (b.extendUntil) r.retentionExtendedUntil = b.extendUntil;
  await r.save();
  await recordAudit({ actor, action: b.active ? 'CALL_RECORDING_HOLD' : 'CALL_RECORDING_HOLD_RELEASED', entity: 'CallRecording', entityId: r._id, project: r.project, reason: b.reason }).catch(() => undefined);
  return presentRec(r.toObject() as unknown as RecLean);
}

/** Erases expired recordings that are not on hold / extended. Every erase is audited (system action). Safe to run twice. */
export async function purgeExpiredRecordings(now = new Date()) {
  const due = await CallRecording.find({ deletedAt: null, expiresAt: { $lte: now } });
  let n = 0;
  for (const r of due) {
    if (held(r as never, now)) continue;
    await erase(r, null, 'RETENTION_EXPIRED');
    await recordAudit({ actor: { id: String(r.employee), role: 'SYSTEM' }, action: 'CALL_RECORDING_RETENTION_PURGE', entity: 'CallRecording', entityId: r._id, project: r.project, reason: 'RETENTION_EXPIRED', meta: { system: true } }).catch(() => undefined);
    n++;
  }
  return n;
}

export function startCallRecordingCleanup(everyHours = env.CALL_RECORDING_CLEANUP_INTERVAL_HOURS) {
  if (!env.callRecordingEnabled) return undefined;
  const run = () => void purgeExpiredRecordings().then((n) => n && console.log(`Erased ${n} expired call recording(s)`)).catch((e) => console.error('call recording clean-up failed', e));
  run();
  const t = setInterval(run, everyHours * 3_600_000);
  t.unref();
  return t;
}

/** Links a shop contact attempt to the call it was made from (both directions). Silent no-op when the session is not the caller's own for this shop. */
export async function linkContactAttempt(actor: Actor, sessionId: string, siteId: Types.ObjectId, attemptId: Types.ObjectId) {
  const r = await CallSession.updateOne({ _id: sessionId, employee: oid(actor.id), site: siteId, contactAttempt: null }, { $set: { contactAttempt: attemptId } });
  return r.modifiedCount > 0;
}
