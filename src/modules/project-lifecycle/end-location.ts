import { Types } from 'mongoose';
import { env } from '../../config/env';
import { AuditLog } from '../audit/auditLog.model';
import { LocationFix, ProjectWorkSession } from './lifecycle.model';
import { trustedFixes } from './trusted';
import { emitSessionEnded } from './tracking.bus';

/**
 * Location of an AUTOMATIC End. The server cannot read a phone's GPS, so it only ever COPIES one real, already validated reading the
 * phone itself sent for this session (never invented, never the Start point). Its own capture time is kept and shown; the End time
 * (`endedAt`) is the cutoff and is never touched here.
 *  - CAPTURED   : a trusted reading taken at most AUTO_END_FRESH_SECONDS before the cutoff (source AUTO_END_FRESH_GPS);
 *  - LAST_KNOWN : an older trusted reading, at most AUTO_END_LAST_KNOWN_MINUTES before (source AUTO_END_LAST_KNOWN_GPS);
 *  - PENDING_SYNC: none yet and the phone looks offline: a late offline sync may still deliver one (AUTO_END_LOCATION_SYNC_HOURS);
 *  - UNAVAILABLE: none, with the reason.
 * Readings captured after the cutoff never count (a session's own window already refuses most of them).
 */
export type EndStatus = 'CAPTURED' | 'LAST_KNOWN' | 'PENDING_SYNC' | 'UNAVAILABLE';
export type EndSource = 'AUTO_END_FRESH_GPS' | 'AUTO_END_LAST_KNOWN_GPS';
export interface EndLocation { status: EndStatus; source?: EndSource; capturedAt?: Date; receivedAt?: Date; fixEventId?: string; gps?: { lat: number; lng: number; accuracy: number; deviceTime: Date; flags: string[] }; reason?: string }

const RANK: Record<EndStatus, number> = { UNAVAILABLE: 0, PENDING_SYNC: 0, LAST_KNOWN: 1, CAPTURED: 2 };
const valid = (f: { lat: number; lng: number; accuracy: number }) => Number.isFinite(f.lat) && Number.isFinite(f.lng) && Math.abs(f.lat) <= 90 && Math.abs(f.lng) <= 180 && !(f.lat === 0 && f.lng === 0) && Number.isFinite(f.accuracy) && f.accuracy >= 0 && f.accuracy <= env.ROUTE_MAX_ACCURACY_M;

interface SessionLike { _id: Types.ObjectId; assignee: Types.ObjectId; startedAt: Date; deviceId?: string | null; tracking?: { boundDeviceId?: string | null; failure?: { reason?: string | null } | null; lastSyncAt?: Date | null; lastHeartbeatAt?: Date | null } | null }

/** Best real reading of the session at or before the cutoff, or the reason there is none. Pure read. */
export async function resolveEndLocation(s: SessionLike, cutoff: Date): Promise<EndLocation> {
  const from = new Date(Math.max(+s.startedAt, +cutoff - env.AUTO_END_LAST_KNOWN_MINUTES * 60_000));
  const rows = await LocationFix.find({ user: s.assignee, sessions: s._id, source: 'PERIODIC', capturedAt: { $gte: from, $lte: cutoff }, mock: { $ne: true } })
    .sort({ capturedAt: -1 }).limit(30).select('eventId deviceId verification source lat lng accuracy capturedAt receivedAt').lean();
  const ok = trustedFixes(s, rows).fixes.filter((f) => valid(f));
  const f = ok[0];
  if (f) {
    const fresh = +cutoff - +f.capturedAt <= env.AUTO_END_FRESH_SECONDS * 1000;
    return {
      status: fresh ? 'CAPTURED' : 'LAST_KNOWN', source: fresh ? 'AUTO_END_FRESH_GPS' : 'AUTO_END_LAST_KNOWN_GPS', capturedAt: f.capturedAt, receivedAt: f.receivedAt, fixEventId: f.eventId,
      gps: { lat: f.lat, lng: f.lng, accuracy: f.accuracy, deviceTime: f.capturedAt, flags: [...(f.accuracy > 50 ? ['UNVERIFIED'] : []), ...(f.accuracy > 200 ? ['WEAK'] : [])] },
    };
  }
  const fault = s.tracking?.failure?.reason ?? null;
  if (fault === 'PERMISSION_DENIED' || fault === 'GPS_DISABLED') return { status: 'UNAVAILABLE', reason: fault };
  const seen = Math.max(+(s.tracking?.lastSyncAt ?? 0), +(s.tracking?.lastHeartbeatAt ?? 0));
  const offline = !seen || +cutoff - seen > env.TRACKING_ALERT_MINUTES * 60_000;
  return offline ? { status: 'PENDING_SYNC', reason: 'DEVICE_OFFLINE' } : { status: 'UNAVAILABLE', reason: 'NO_GPS_FIX' };
}

/** `$set` fragment for the session document. `attemptedAt` = when the server decided. */
export function endLocationSet(r: EndLocation, now: Date): Record<string, unknown> {
  return {
    ...(r.gps ? { endGps: r.gps } : {}),
    endLocation: { unavailable: !r.gps, reason: r.gps ? undefined : r.reason ?? 'NO_GPS_FIX', attemptedAt: now, status: r.status, source: r.source, capturedAt: r.capturedAt, receivedAt: r.receivedAt, fixEventId: r.fixEventId, updatedAt: now },
  };
}

/**
 * A late (offline) reading may improve the stored End location of a session the server already ended automatically, for a bounded
 * window: only to a better status, or to a reading closer to the cutoff. One compare-and-set per change (a repeat changes nothing).
 * Called after new readings were stored for those sessions. Never throws into the ingest.
 */
export async function reconcileAutoEndLocations(sessionIds: string[], now: Date) {
  if (!sessionIds.length) return;
  try {
    const since = new Date(+now - env.AUTO_END_LOCATION_SYNC_HOURS * 3600_000);
    const list = await ProjectWorkSession.find({ _id: { $in: sessionIds.map((i) => new Types.ObjectId(i)) }, endKind: 'AUTO_END', endedAt: { $ne: null }, endProcessedAt: { $gte: since } })
      .select('project assignee startedAt endedAt deviceId tracking.boundDeviceId tracking.failure tracking.lastSyncAt tracking.lastHeartbeatAt endLocation channel').lean();
    for (const s of list) {
      const cur = s.endLocation?.status as EndStatus | undefined;
      const next = await resolveEndLocation(s as unknown as SessionLike, s.endedAt!);
      const better = !next.gps ? false : !cur || RANK[next.status] > RANK[cur] || (RANK[next.status] === RANK[cur] && +(next.capturedAt ?? 0) > +(s.endLocation?.capturedAt ?? 0));
      if (!better) continue;
      const won = await ProjectWorkSession.updateOne({ _id: s._id, endKind: 'AUTO_END', 'endLocation.fixEventId': s.endLocation?.fixEventId ?? null }, { $set: endLocationSet(next, now) });
      if (!won.modifiedCount) continue;
      await AuditLog.create({ user: s.assignee, role: 'SYSTEM', action: 'SESSION_AUTO_END_LOCATION_UPDATED', entity: 'ProjectWorkSession', entityId: s._id, project: s.project, reason: 'Late sync of the final location', meta: { actor: 'SYSTEM', from: cur ?? null, to: next.status, source: next.source, capturedAt: next.capturedAt } }).catch((e) => console.error('end-location audit failed', e));
      emitSessionEnded({ projectId: String(s.project), sessionId: String(s._id), personId: String(s.assignee), endKind: 'AUTO_END', endedAt: s.endedAt!, processedAt: new Date(now), endLocationStatus: next.status });
    }
  } catch (e) { console.error('auto-end location reconcile failed', e); }
}

/** PENDING_SYNC past its window is final: UNAVAILABLE (device offline). Called by the scheduler tick. */
export async function closePendingEndLocations(now: Date) {
  const before = new Date(+now - env.AUTO_END_LOCATION_SYNC_HOURS * 3600_000);
  const due = await ProjectWorkSession.find({ endKind: 'AUTO_END', 'endLocation.status': 'PENDING_SYNC', endProcessedAt: { $lt: before } }).select('_id project assignee endedAt').limit(500).lean();
  for (const s of due) {
    const r = await ProjectWorkSession.updateOne({ _id: s._id, 'endLocation.status': 'PENDING_SYNC' }, { $set: { 'endLocation.status': 'UNAVAILABLE', 'endLocation.reason': 'DEVICE_OFFLINE', 'endLocation.updatedAt': now } });
    if (r.modifiedCount) emitSessionEnded({ projectId: String(s.project), sessionId: String(s._id), personId: String(s.assignee), endKind: 'AUTO_END', endedAt: s.endedAt!, processedAt: now, endLocationStatus: 'UNAVAILABLE' });
  }
  return due.length;
}

const IST_MS = 330 * 60_000;
/** The next automatic End instant at or after `now` (UTC), for the phone's final reading. */
export function nextAutoEnd(now: Date) {
  const [h, m] = env.SESSION_AUTO_END_TIME.split(':').map(Number);
  const day0 = Date.parse(new Date(+now + IST_MS).toISOString().slice(0, 10) + 'T00:00:00.000Z');
  let at = day0 + ((h ?? 0) * 60 + (m ?? 0)) * 60_000 - IST_MS;
  if (at <= +now) at += 24 * 3600_000;
  return new Date(at);
}
