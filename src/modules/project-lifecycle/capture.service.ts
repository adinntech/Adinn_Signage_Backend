import { Types } from 'mongoose';
import { z } from 'zod';
import { AppError } from '../../common/errors';
import { objectId, type Actor } from '../../common/query';
import { env } from '../../config/env';
import { CAPTURE_FAILURES, CAPTURE_STATUSES, CaptureRequest, LocationFix, ProjectWorkSession } from './lifecycle.model';
import { sessionOf } from './sessions.service';
import { nextAutoEnd } from './end-location';
import { EVENTS, emitPersisted, emitToDevice, emitToProject } from './tracking.bus';

const oid = (v: string | Types.ObjectId) => new Types.ObjectId(String(v));
type Status = (typeof CAPTURE_STATUSES)[number];
type By = 'SERVER' | 'POLL' | 'SOCKET' | 'UPLOAD';
/** Not yet captured: these expire at `expiresAt` and block a second request of the same session. */
const BEFORE_CAPTURE: Status[] = ['PENDING', 'DELIVERED', 'RECEIVED', 'CAPTURING'];
const MAX_DELIVER = 5;

/**
 * The only allowed moves (server-validated). SYNCED (= PERSISTED) can follow any non-failed state because the stored reading is the proof;
 * EXPIRED -> SYNCED is the "taken in time, uploaded late" case (ingest checks the capture time against the request window).
 */
export const CAPTURE_MOVES: Record<Status, Status[]> = {
  PENDING: ['DELIVERED', 'RECEIVED', 'CAPTURING', 'FAILED', 'EXPIRED', 'SYNCED'],
  DELIVERED: ['RECEIVED', 'CAPTURING', 'FAILED', 'EXPIRED', 'SYNCED'],
  RECEIVED: ['CAPTURING', 'FAILED', 'EXPIRED', 'SYNCED'],
  CAPTURING: ['CAPTURED', 'UPLOADING', 'FAILED', 'EXPIRED', 'SYNCED'],
  CAPTURED: ['UPLOADING', 'FAILED', 'SYNCED'],
  UPLOADING: ['FAILED', 'SYNCED'],
  EXPIRED: ['SYNCED'],
  SYNCED: [],
  FAILED: [],
};
export const canMove = (from: string, to: string) => !!CAPTURE_MOVES[from as Status]?.includes(to as Status);
const fromsOf = (to: Status) => (Object.keys(CAPTURE_MOVES) as Status[]).filter((f) => CAPTURE_MOVES[f].includes(to));

export const captureParam = z.object({ projectId: objectId, sessionId: objectId });
/** Phone progress (REST poll path and socket). Older apps send only CAPTURING / FAILED with the first four reasons: still valid. */
export const ackBody = z.object({ state: z.enum(['RECEIVED', 'CAPTURING', 'CAPTURED', 'UPLOADING', 'FAILED']), reason: z.enum(CAPTURE_FAILURES).optional() }).strict();

type Doc = {
  _id: Types.ObjectId; project: Types.ObjectId; session: Types.ObjectId; user: Types.ObjectId; status: Status; requestedAt: Date; expiresAt: Date;
  deviceId?: string | null; deviceBound?: boolean; deliveredAt?: Date | null; receivedAt?: Date | null; failure?: string | null; capturedAt?: Date | null; syncedAt?: Date | null;
};

/**
 * One atomic move: applied only when the stored status still allows it (compare-and-set), with an audit entry. A repeated or late event
 * finds the status already moved and changes nothing (idempotent). Every accepted move is published to the project's office viewers.
 */
async function move(id: Types.ObjectId | string, to: Status, by: By, set: Record<string, unknown> = {}, extra: Record<string, unknown> = {}, reason: string | null = null) {
  const now = new Date();
  const prev = await CaptureRequest.findOne({ _id: id, status: { $in: fromsOf(to) }, ...extra }).select('status').lean();
  if (!prev) return null;
  const r = (await CaptureRequest.findOneAndUpdate(
    { _id: id, status: prev.status, ...extra },
    { $set: { status: to, ...set }, $push: { transitions: { at: now, from: prev.status, to, by, reason } } },
    { new: true },
  ).lean()) as Doc | null;
  if (r) await publish(r);
  return r;
}

async function publish(r: Doc) {
  const s = await ProjectWorkSession.findById(r.session).select('endedAt').lean();
  emitToProject(String(r.project), EVENTS.captureStatus, { v: 1, projectId: String(r.project), sessionId: String(r.session), request: view(r, s ?? {}, null) });
}

/** Requests whose time is up and that were never captured are closed; the phone refuses to start them (ack answers EXPIRED). */
async function expireStale(filter: Record<string, unknown> = {}) {
  const due = await CaptureRequest.find({ ...filter, status: { $in: BEFORE_CAPTURE }, expiresAt: { $lte: new Date() } }).select('_id').lean();
  for (const d of due) await move(d._id, 'EXPIRED', 'SERVER', {}, { expiresAt: { $lte: new Date() } });
}

/**
 * A request of a device-bound session (TRACKING_DEVICE_BOUND) goes ONLY to the phone that started the session: it is the only phone that
 * may answer it (any other phone gets DEVICE_MISMATCH, nothing is claimed). A request of an older, unbound session keeps the earlier rule:
 * sent to EVERY phone of the person holding a tracking permission, and the first phone that acknowledges claims it (a reinstall gives the
 * person a new device id while such a session keeps the old one). Not proof of receipt.
 */
async function deliver(r: Doc) {
  emitToDevice(String(r.user), r.deviceBound ? r.deviceId ?? null : null, EVENTS.captureRequest, { v: 1, id: String(r._id), sessionId: String(r.session), requestedAt: r.requestedAt, expiresAt: r.expiresAt });
}
/** Is this phone allowed to see / answer this request? Bound: only its phone (a missing phone id proves nothing). Unbound: the earlier rule. */
export function phoneMayAnswer(r: Pick<Doc, 'deviceId' | 'deviceBound'>, deviceId: string | undefined) {
  if (r.deviceBound) return !!r.deviceId && r.deviceId === deviceId;
  return !r.deviceId || !deviceId || r.deviceId === deviceId;
}

/** Operations asks the phone of one ACTIVE session for an extra reading. Never touches the periodic schedule. */
export async function requestCapture(actor: Actor, projectId: string, sessionId: string) {
  const s = await sessionOf(actor, projectId, sessionId); // project scope + live project, 404 otherwise
  if (s.endedAt) throw new AppError(409, 'SESSION_ENDED', 'This session has ended. A location cannot be requested.');
  const now = new Date();
  await expireStale({ session: s._id });
  const open = await CaptureRequest.findOne({ session: s._id, status: { $in: BEFORE_CAPTURE } }).select('_id').lean();
  if (open) throw new AppError(409, 'CAPTURE_IN_PROGRESS', 'A location request is already in progress for this session.', { requestId: String(open._id) });
  const last = await CaptureRequest.findOne({ session: s._id }).sort({ requestedAt: -1 }).select('requestedAt').lean();
  const wait = last ? env.CAPTURE_REQUEST_MIN_GAP_SECONDS * 1000 - (+now - +last.requestedAt) : 0;
  if (wait > 0) throw new AppError(429, 'CAPTURE_RATE_LIMITED', `Please wait ${Math.ceil(wait / 1000)} s before requesting again.`, { retryAfterSeconds: Math.ceil(wait / 1000) });
  let doc: Doc;
  try {
    // The session's bound phone is the only owner of the request from the start (never "first phone that polls").
    const bound = env.trackingDeviceBound ? s.tracking?.boundDeviceId ?? null : null;
    doc = (await CaptureRequest.create({ project: s.project, session: s._id, user: s.assignee, requestedBy: oid(actor.id), requestedAt: now, ...(bound ? { deviceId: bound, deviceBound: true } : {}), expiresAt: new Date(+now + env.CAPTURE_REQUEST_EXPIRY_SECONDS * 1000), transitions: [{ at: now, from: null, to: 'PENDING', by: 'SERVER' }] })).toObject() as unknown as Doc;
  } catch (e) {
    if ((e as { code?: number }).code === 11000) throw new AppError(409, 'CAPTURE_IN_PROGRESS', 'A location request is already in progress for this session.');
    throw e;
  }
  await deliver(doc);
  await publish(doc);
  return view(doc, s, null);
}

type Fix = { lat: number; lng: number; accuracy: number; capturedAt: Date; receivedAt: Date; quality?: string | null; provider?: string | null } | null;

/**
 * What the office sees. Status is derived on read so an expired / ended request never looks alive. An expired request the phone never took
 * is DEVICE_DISCONNECTED (not delivered); one it took but did not answer is REQUEST_EXPIRED.
 */
export function view(r: Doc, s: { endedAt?: Date | null }, fix: Fix) {
  let status: string = r.status;
  let reason: string | null = r.failure ?? null;
  if (BEFORE_CAPTURE.includes(r.status)) {
    if (+r.expiresAt <= Date.now()) status = 'EXPIRED';
    else if (s.endedAt) { status = 'FAILED'; reason = 'SESSION_ENDED'; }
  }
  if (status === 'EXPIRED') reason = r.deliveredAt || r.receivedAt ? 'REQUEST_EXPIRED' : 'DEVICE_DISCONNECTED';
  return {
    id: String(r._id), status, reason, requestedAt: r.requestedAt, expiresAt: r.expiresAt, deliveredAt: r.deliveredAt ?? null, receivedAt: r.receivedAt ?? null,
    capturedAt: fix?.capturedAt ?? r.capturedAt ?? null, syncedAt: r.syncedAt ?? null, persistedAt: r.syncedAt ?? null, source: 'ON_DEMAND' as const,
    result: fix ? { lat: fix.lat, lng: fix.lng, accuracy: Math.round(fix.accuracy), quality: fix.quality ?? null, provider: fix.provider ?? null, syncStatus: +fix.receivedAt - +fix.capturedAt > 15 * 60_000 ? 'DELAYED' : 'ON_TIME' } : null,
  };
}

/** The latest request of a session for the Active Sessions panel. */
export async function latestCapture(actor: Actor, projectId: string, sessionId: string) {
  const s = await sessionOf(actor, projectId, sessionId);
  await expireStale({ session: s._id });
  const r = (await CaptureRequest.findOne({ session: s._id }).sort({ requestedAt: -1 }).lean()) as Doc | null;
  if (!r) return { request: null };
  const fix = r.status === 'SYNCED' ? ((await LocationFix.findOne({ captureRequest: r._id }).select('lat lng accuracy capturedAt receivedAt quality provider').lean()) as Fix) : null;
  return { request: view(r, s, fix) };
}

/** Open, unexpired requests of this person on still-active sessions. A request already claimed by another phone is not offered again. */
async function openFor(userId: string, deviceId: string | undefined) {
  await expireStale({ user: oid(userId) });
  const rows = (await CaptureRequest.find({ user: oid(userId), status: { $in: ['PENDING', 'DELIVERED', 'RECEIVED'] }, expiresAt: { $gt: new Date() } }).sort({ requestedAt: 1 }).limit(MAX_DELIVER).lean()) as Doc[];
  if (!rows.length) return [];
  const live = new Set((await ProjectWorkSession.find({ _id: { $in: rows.map((r) => r.session) }, assignee: oid(userId), endedAt: null }).select('_id').lean()).map((x) => String(x._id)));
  return rows.filter((r) => live.has(String(r.session)) && phoneMayAnswer(r, deviceId));
}

/**
 * Phone poll (tracking grant; fallback while the socket is down). The answer IS the delivery. Unbound request: the first poll stamps the
 * device (compare-and-set on `deviceId: null`). Bound request: only its own phone ever sees it, and the move is conditioned on that phone.
 */
export async function pendingForDevice(actor: Actor, deviceId: string | undefined) {
  const rows = await openFor(actor.id, deviceId);
  for (const r of rows) if (r.status === 'PENDING') await move(r._id, 'DELIVERED', 'POLL', { deliveredAt: new Date(), ...(r.deviceBound ? {} : { deviceId: deviceId ?? null }) }, r.deviceBound ? { deviceId: r.deviceId, deviceBound: true } : { deviceId: null });
  // `autoEnd` (additive, only while the automatic End is on): the next cutoff, so the phone can take ONE final reading just before it.
  const autoEnd = env.SESSION_AUTO_END_ENABLED === 'true' ? { at: nextAutoEnd(new Date()), leadSeconds: env.AUTO_END_FINAL_LEAD_SECONDS } : undefined;
  return { requests: rows.map((r) => ({ id: String(r._id), sessionId: String(r.session), requestedAt: r.requestedAt, expiresAt: r.expiresAt })), ...(autoEnd ? { autoEnd } : {}) };
}

/** Socket reconnect: the same open requests, re-sent to this phone (delivery is still proven only by its ack). */
export async function resendOpen(userId: string, deviceId: string) {
  const rows = await openFor(userId, deviceId);
  return rows.map((r) => ({ v: 1, id: String(r._id), sessionId: String(r.session), requestedAt: r.requestedAt, expiresAt: r.expiresAt }));
}

/**
 * The phone reports progress or a failure (REST or socket). Only the request's own person and phone (the first phone that acknowledges
 * claims it); never an expired request (it must not run later), never after the session ended, never backwards. A repeated ack is a no-op.
 */
export async function ackCapture(actor: Actor, requestId: string, input: z.infer<typeof ackBody>, deviceId?: string, by: By = 'POLL') {
  const r = (await CaptureRequest.findOne({ _id: requestId, user: oid(actor.id) }).lean()) as Doc | null;
  if (!r) throw AppError.notFound('Capture request not found');
  if (!phoneMayAnswer(r, deviceId)) throw new AppError(409, 'DEVICE_MISMATCH', 'This request belongs to another phone.');
  const now = new Date();
  if (BEFORE_CAPTURE.includes(r.status) && +r.expiresAt <= +now) {
    await move(r._id, 'EXPIRED', 'SERVER');
    return { status: 'EXPIRED' as const, execute: false };
  }
  if (input.state !== 'FAILED' && BEFORE_CAPTURE.includes(r.status)) {
    const s = await ProjectWorkSession.findById(r.session).select('endedAt').lean();
    if (!s || s.endedAt) {
      await move(r._id, 'FAILED', 'SERVER', { failure: 'SESSION_ENDED', failedAt: now }, {}, 'SESSION_ENDED');
      return { status: 'FAILED' as const, reason: 'SESSION_ENDED', execute: false };
    }
  }
  const claim = deviceId ? { $or: [{ deviceId: null }, { deviceId }] } : {};
  const claimSet = deviceId ? { deviceId } : {};
  let moved: Doc | null = null;
  if (input.state === 'RECEIVED') moved = await move(r._id, 'RECEIVED', by, { receivedAt: now, ...(r.deliveredAt ? {} : { deliveredAt: now }), ...claimSet }, claim);
  else if (input.state === 'CAPTURING') moved = await move(r._id, 'CAPTURING', by, { ...(r.receivedAt ? {} : { receivedAt: now }), ...(r.deliveredAt ? {} : { deliveredAt: now }), ...claimSet }, claim);
  else if (input.state === 'CAPTURED') moved = await move(r._id, 'CAPTURED', by, {}, claim);
  else if (input.state === 'UPLOADING') moved = await move(r._id, 'UPLOADING', by, {}, claim);
  else moved = await move(r._id, 'FAILED', by, { failure: input.reason ?? 'UNKNOWN', failedAt: now }, claim, input.reason ?? 'UNKNOWN');
  const cur = moved ?? ((await CaptureRequest.findById(r._id).select('status').lean()) as Doc | null);
  const status = cur?.status ?? r.status;
  // `execute`: may the phone (still) take the reading? Only while it is not captured, failed or expired.
  return { status, execute: input.state !== 'FAILED' && (status === 'RECEIVED' || status === 'CAPTURING' || status === 'DELIVERED') };
}

type OnDemandFix = { eventId: string; capturedAt: Date; lat: number; lng: number; accuracy: number; provider?: string; captureRequestId?: string; elapsedMs?: number; mock?: boolean; fixAgeMs?: number };
const FUTURE_MS = 2 * 60_000;
/** Phone and server clocks may differ a little; the request window is judged with this tolerance on both sides. */
const SKEW_MS = 60_000;

/**
 * An ON_DEMAND reading from the phone queue. It belongs ONLY to the session its request names (client session ids are ignored), must be
 * taken inside the request window and by that person, and is stored once per request. It never updates session health / last fix.
 * Published to the office only after the database write.
 */
export async function acceptOnDemand(actor: Actor, f: OnDemandFix, deviceId: string | undefined, now: Date, quality: (a: number) => 'PREFERRED' | 'ACCEPTABLE' | 'LOW', via: 'APP' | 'NATIVE') {
  if (!f.captureRequestId || !Types.ObjectId.isValid(f.captureRequestId)) return { ok: false as const, reason: 'CAPTURE_REQUEST_REQUIRED' };
  if (f.eventId !== `ondemand:${f.captureRequestId}`) return { ok: false as const, reason: 'EVENT_ID_MISMATCH' };
  if (f.lat === 0 && f.lng === 0) return { ok: false as const, reason: 'INVALID_COORDINATES' };
  const r = (await CaptureRequest.findOne({ _id: f.captureRequestId, user: oid(actor.id) }).lean()) as Doc | null;
  if (!r) return { ok: false as const, reason: 'UNKNOWN_CAPTURE_REQUEST' };
  if (r.status === 'FAILED') return { ok: false as const, reason: 'REQUEST_FAILED' };
  if (!phoneMayAnswer(r, deviceId)) return { ok: false as const, reason: 'DEVICE_MISMATCH' };
  if (+f.capturedAt < +r.requestedAt - SKEW_MS || +f.capturedAt > +r.expiresAt + SKEW_MS || +f.capturedAt > +now + FUTURE_MS) return { ok: false as const, reason: 'OUTSIDE_REQUEST_WINDOW' };
  const s = await ProjectWorkSession.findOne({ _id: r.session, assignee: oid(actor.id) }).select('project startedAt endedAt').lean();
  if (!s || +f.capturedAt < +s.startedAt || (s.endedAt && +f.capturedAt > +s.endedAt + 60_000)) return { ok: false as const, reason: 'SESSION_NOT_ACTIVE_AT_CAPTURE' };
  const late = +now - +f.capturedAt > 15 * 60_000;
  const res = await LocationFix.updateOne(
    { user: oid(actor.id), eventId: f.eventId },
    { $setOnInsert: { user: oid(actor.id), eventId: f.eventId, deviceId: deviceId ?? r.deviceId ?? null, capturedAt: f.capturedAt, receivedAt: now, lat: f.lat, lng: f.lng, accuracy: f.accuracy, provider: f.provider ?? null, source: 'ON_DEMAND', sessions: [r.session], projects: [r.project], verification: late ? 'ACCEPTED_LATE' : 'ACCEPTED', elapsedMs: f.elapsedMs ?? null, mock: f.mock ?? null, fixAgeMs: f.fixAgeMs ?? null, quality: quality(f.accuracy), captureReason: 'ON_DEMAND', via, captureRequest: r._id } },
    { upsert: true },
  );
  await move(r._id, 'SYNCED', 'UPLOAD', { capturedAt: f.capturedAt, syncedAt: now });
  if (res.upsertedCount) emitPersisted({ eventId: f.eventId, projectId: String(r.project), sessionIds: [String(r.session)], userId: actor.id, source: 'ON_DEMAND', capturedAt: f.capturedAt, lat: f.lat, lng: f.lng, accuracy: f.accuracy, quality: quality(f.accuracy), late, receivedAt: now });
  return { ok: true as const, duplicate: !res.upsertedCount };
}

/** Manual points of the given sessions, for the map and history only (never part of a route calculation). */
export async function manualPoints(sessionIds: Types.ObjectId[]) {
  if (!sessionIds.length) return new Map<string, { id: string; at: Date; lat: number; lng: number; accuracy: number; quality: string | null; syncStatus: string; requestId: string | null }[]>();
  const rows = await LocationFix.find({ source: 'ON_DEMAND', sessions: { $in: sessionIds } }).select('lat lng accuracy capturedAt receivedAt quality sessions captureRequest').sort({ capturedAt: 1 }).limit(2000).lean();
  const out = new Map<string, { id: string; at: Date; lat: number; lng: number; accuracy: number; quality: string | null; syncStatus: string; requestId: string | null }[]>();
  for (const f of rows) for (const sid of f.sessions) {
    const k = String(sid);
    if (!out.has(k)) out.set(k, []);
    out.get(k)!.push({ id: String(f._id), at: f.capturedAt, lat: f.lat, lng: f.lng, accuracy: Math.round(f.accuracy), quality: f.quality ?? null, syncStatus: +f.receivedAt - +f.capturedAt > 15 * 60_000 ? 'DELAYED' : 'ON_TIME', requestId: f.captureRequest ? String(f.captureRequest) : null });
  }
  return out;
}
