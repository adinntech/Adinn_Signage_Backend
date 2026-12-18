import { Types } from 'mongoose';
import { z } from 'zod';
import { AppError } from '../../common/errors';
import { objectId, type Actor } from '../../common/query';
import { env } from '../../config/env';
import { CAPTURE_FAILURES, CaptureRequest, LocationFix, ProjectWorkSession } from './lifecycle.model';
import { sessionOf } from './sessions.service';

const oid = (v: string | Types.ObjectId) => new Types.ObjectId(String(v));
const OPEN = ['PENDING', 'DELIVERED', 'CAPTURING'] as const;
const MAX_DELIVER = 5;

export const captureParam = z.object({ projectId: objectId, sessionId: objectId });
export const ackBody = z.object({ state: z.enum(['CAPTURING', 'FAILED']), reason: z.enum(CAPTURE_FAILURES).optional() }).strict();

/** Open requests whose time is up are closed (the phone can no longer execute them). A late result of a reading already taken is still accepted by ingest. */
async function expireStale(filter: Record<string, unknown> = {}) {
  await CaptureRequest.updateMany({ ...filter, status: { $in: OPEN }, expiresAt: { $lte: new Date() } }, { $set: { status: 'EXPIRED' } });
}

/** Operations asks the phone of one ACTIVE session for an extra reading. Never touches the periodic schedule. */
export async function requestCapture(actor: Actor, projectId: string, sessionId: string) {
  const s = await sessionOf(actor, projectId, sessionId); // project scope + live project, 404 otherwise
  if (s.endedAt) throw new AppError(409, 'SESSION_ENDED', 'This session has ended. A location cannot be requested.');
  const now = new Date();
  await expireStale({ session: s._id });
  const open = await CaptureRequest.findOne({ session: s._id, status: { $in: OPEN } }).select('_id').lean();
  if (open) throw new AppError(409, 'CAPTURE_IN_PROGRESS', 'A location request is already in progress for this session.', { requestId: String(open._id) });
  const last = await CaptureRequest.findOne({ session: s._id }).sort({ requestedAt: -1 }).select('requestedAt').lean();
  const wait = last ? env.CAPTURE_REQUEST_MIN_GAP_SECONDS * 1000 - (+now - +last.requestedAt) : 0;
  if (wait > 0) throw new AppError(429, 'CAPTURE_RATE_LIMITED', `Please wait ${Math.ceil(wait / 1000)} s before requesting again.`, { retryAfterSeconds: Math.ceil(wait / 1000) });
  try {
    const doc = await CaptureRequest.create({ project: s.project, session: s._id, user: s.assignee, requestedBy: oid(actor.id), requestedAt: now, expiresAt: new Date(+now + env.CAPTURE_REQUEST_EXPIRY_SECONDS * 1000) });
    return view(doc.toObject(), s, null);
  } catch (e) {
    if ((e as { code?: number }).code === 11000) throw new AppError(409, 'CAPTURE_IN_PROGRESS', 'A location request is already in progress for this session.');
    throw e;
  }
}

type Req = { _id: Types.ObjectId; status: string; requestedAt: Date; expiresAt: Date; deliveredAt?: Date | null; failure?: string | null; capturedAt?: Date | null; syncedAt?: Date | null };
type Fix = { lat: number; lng: number; accuracy: number; capturedAt: Date; receivedAt: Date; quality?: string | null; provider?: string | null } | null;

/** What the office sees. Status is derived on read so an expired / ended request never looks alive. */
function view(r: Req, s: { endedAt?: Date | null }, fix: Fix) {
  let status = r.status;
  let reason: string | null = r.failure ?? null;
  if ((OPEN as readonly string[]).includes(status)) {
    if (+r.expiresAt <= Date.now()) { status = 'EXPIRED'; reason = 'REQUEST_EXPIRED'; }
    else if (s.endedAt) { status = 'FAILED'; reason = 'SESSION_ENDED'; }
    else if (status === 'PENDING') reason = null;
  }
  if (status === 'EXPIRED' && !reason) reason = 'REQUEST_EXPIRED';
  return {
    id: String(r._id), status, reason, requestedAt: r.requestedAt, expiresAt: r.expiresAt, deliveredAt: r.deliveredAt ?? null,
    capturedAt: fix?.capturedAt ?? r.capturedAt ?? null, syncedAt: r.syncedAt ?? null, source: 'ON_DEMAND' as const,
    result: fix ? { lat: fix.lat, lng: fix.lng, accuracy: Math.round(fix.accuracy), quality: fix.quality ?? null, provider: fix.provider ?? null, syncStatus: +fix.receivedAt - +fix.capturedAt > 15 * 60_000 ? 'DELAYED' : 'ON_TIME' } : null,
  };
}

/** The latest request of a session (or a given one) for the Active Sessions panel. */
export async function latestCapture(actor: Actor, projectId: string, sessionId: string) {
  const s = await sessionOf(actor, projectId, sessionId);
  await expireStale({ session: s._id });
  const r = await CaptureRequest.findOne({ session: s._id }).sort({ requestedAt: -1 }).lean();
  if (!r) return { request: null };
  const fix = r.status === 'SYNCED' ? ((await LocationFix.findOne({ captureRequest: r._id }).select('lat lng accuracy capturedAt receivedAt quality provider').lean()) as Fix) : null;
  return { request: view(r as unknown as Req, s, fix) };
}

/** Phone poll (tracking grant). Only this person's open, unexpired requests on still-active sessions; first delivery stamps the device. */
export async function pendingForDevice(actor: Actor, deviceId: string | undefined) {
  await expireStale({ user: oid(actor.id) });
  const rows = await CaptureRequest.find({ user: oid(actor.id), status: { $in: ['PENDING', 'DELIVERED'] }, expiresAt: { $gt: new Date() } }).sort({ requestedAt: 1 }).limit(MAX_DELIVER).lean();
  if (!rows.length) return { requests: [] };
  const live = new Set((await ProjectWorkSession.find({ _id: { $in: rows.map((r) => r.session) }, assignee: oid(actor.id), endedAt: null }).select('_id').lean()).map((x) => String(x._id)));
  const out: { id: string; sessionId: string; expiresAt: Date }[] = [];
  for (const r of rows) {
    if (!live.has(String(r.session))) continue;
    if (r.status === 'PENDING') await CaptureRequest.updateOne({ _id: r._id, status: 'PENDING' }, { $set: { status: 'DELIVERED', deliveredAt: new Date(), deviceId: deviceId ?? null } });
    out.push({ id: String(r._id), sessionId: String(r.session), expiresAt: r.expiresAt });
  }
  return { requests: out };
}

/** The phone reports progress or a failure. Only the request's own person; terminal states never move back. */
export async function ackCapture(actor: Actor, requestId: string, input: z.infer<typeof ackBody>) {
  const r = await CaptureRequest.findOne({ _id: requestId, user: oid(actor.id) });
  if (!r) throw AppError.notFound('Capture request not found');
  if (!(OPEN as readonly string[]).includes(r.status) || +r.expiresAt <= Date.now()) return { status: +r.expiresAt <= Date.now() && (OPEN as readonly string[]).includes(r.status) ? 'EXPIRED' : r.status };
  if (input.state === 'CAPTURING') { await CaptureRequest.updateOne({ _id: r._id, status: { $in: ['PENDING', 'DELIVERED'] } }, { $set: { status: 'CAPTURING' } }); return { status: 'CAPTURING' }; }
  await CaptureRequest.updateOne({ _id: r._id, status: { $in: OPEN } }, { $set: { status: 'FAILED', failure: input.reason ?? 'UNKNOWN', failedAt: new Date() } });
  return { status: 'FAILED' };
}

type OnDemandFix = { eventId: string; capturedAt: Date; lat: number; lng: number; accuracy: number; provider?: string; captureRequestId?: string; elapsedMs?: number; mock?: boolean; fixAgeMs?: number };
const FUTURE_MS = 2 * 60_000;
/** Phone and server clocks may differ a little; the request window is judged with this tolerance on both sides. */
const SKEW_MS = 60_000;

/**
 * An ON_DEMAND reading from the phone queue. It belongs ONLY to the session its request names (client session ids are ignored), must be
 * taken inside the request window and by that person, and is stored once per request. It never updates session health / last fix.
 */
export async function acceptOnDemand(actor: Actor, f: OnDemandFix, deviceId: string | undefined, now: Date, quality: (a: number) => 'PREFERRED' | 'ACCEPTABLE' | 'LOW', via: 'APP' | 'NATIVE') {
  if (!f.captureRequestId || !Types.ObjectId.isValid(f.captureRequestId)) return { ok: false as const, reason: 'CAPTURE_REQUEST_REQUIRED' };
  if (f.eventId !== `ondemand:${f.captureRequestId}`) return { ok: false as const, reason: 'EVENT_ID_MISMATCH' };
  if (f.lat === 0 && f.lng === 0) return { ok: false as const, reason: 'INVALID_COORDINATES' };
  const r = await CaptureRequest.findOne({ _id: f.captureRequestId, user: oid(actor.id) }).lean();
  if (!r) return { ok: false as const, reason: 'UNKNOWN_CAPTURE_REQUEST' };
  if (r.status === 'FAILED') return { ok: false as const, reason: 'REQUEST_FAILED' };
  if (r.deviceId && deviceId && r.deviceId !== deviceId) return { ok: false as const, reason: 'DEVICE_MISMATCH' };
  if (+f.capturedAt < +r.requestedAt - SKEW_MS || +f.capturedAt > +r.expiresAt + SKEW_MS || +f.capturedAt > +now + FUTURE_MS) return { ok: false as const, reason: 'OUTSIDE_REQUEST_WINDOW' };
  const s = await ProjectWorkSession.findOne({ _id: r.session, assignee: oid(actor.id) }).select('project startedAt endedAt').lean();
  if (!s || +f.capturedAt < +s.startedAt || (s.endedAt && +f.capturedAt > +s.endedAt + 60_000)) return { ok: false as const, reason: 'SESSION_NOT_ACTIVE_AT_CAPTURE' };
  const res = await LocationFix.updateOne(
    { user: oid(actor.id), eventId: f.eventId },
    { $setOnInsert: { user: oid(actor.id), eventId: f.eventId, deviceId: deviceId ?? r.deviceId ?? null, capturedAt: f.capturedAt, receivedAt: now, lat: f.lat, lng: f.lng, accuracy: f.accuracy, provider: f.provider ?? null, source: 'ON_DEMAND', sessions: [r.session], projects: [r.project], verification: +now - +f.capturedAt > 15 * 60_000 ? 'ACCEPTED_LATE' : 'ACCEPTED', elapsedMs: f.elapsedMs ?? null, mock: f.mock ?? null, fixAgeMs: f.fixAgeMs ?? null, quality: quality(f.accuracy), captureReason: 'ON_DEMAND', via, captureRequest: r._id } },
    { upsert: true },
  );
  await CaptureRequest.updateOne({ _id: r._id, status: { $ne: 'FAILED' } }, { $set: { status: 'SYNCED', capturedAt: f.capturedAt, syncedAt: now } });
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
