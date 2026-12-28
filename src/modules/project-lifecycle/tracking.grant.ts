import { trackingConfigOf, type TrackingConfigVersion } from './tracking-config';
import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { Types } from 'mongoose';
import { z } from 'zod';
import { AppError } from '../../common/errors';
import type { Actor } from '../../common/query';
import { env } from '../../config/env';
import { User } from '../users/user.model';
import type { Role } from '../roles/roles';
import { ProjectWorkSession, TrackingGrant } from './lifecycle.model';
import { dropGrantSockets } from './tracking.bus';

const FIELD_ROLES = ['VENDOR', 'RECCE_EXECUTIVE'];
const sha = (t: string) => crypto.createHash('sha256').update(t).digest('hex');
export const grantBody = z.object({ deviceId: z.string().trim().min(1).max(80) }).strict();

/** Issues a new background-upload permission for this person on this phone; older ones of the same phone stop working. */
export async function issueGrant(actor: Actor, deviceId: string) {
  const token = `trk_${crypto.randomBytes(32).toString('base64url')}`;
  const expiresAt = new Date(Date.now() + env.TRACKING_GRANT_DAYS * 24 * 3600_000);
  const old = await TrackingGrant.find({ user: new Types.ObjectId(actor.id), deviceId, revokedAt: null }).select('_id').lean();
  await TrackingGrant.updateMany({ user: new Types.ObjectId(actor.id), deviceId, revokedAt: null }, { $set: { revokedAt: new Date(), revokedReason: 'REISSUED' } });
  dropGrantSockets(old.map((g) => String(g._id)));
  // The mode is decided ONCE here and stored with the grant (Phase 3e), so a later setting change never re-labels it.
  // F3: while the person has a running session, the phone gets THAT session's rules (fixed at Start), never today's setting, so a
  // setting change in the middle of a session cannot make the phone and the server use different rules. A v2 session needs MOTION,
  // so it keeps MOTION even if the person left the allow-list meanwhile; the new setting applies from the next session.
  const active = await activeConfigVersion(actor.id);
  const captureMode = active !== undefined && active >= 2 ? 'MOTION' : captureModeFor(actor.id);
  await TrackingGrant.create({ tokenHash: sha(token), user: new Types.ObjectId(actor.id), deviceId, expiresAt, captureMode });
  // Additive: older apps ignore captureMode and keep the 10-minute capture; older apps also ignore trackingConfigVersion.
  const trackingConfigVersion = active === undefined ? trackingConfigFor(captureMode) : active;
  // `trackingConfig` (additive): the numbers of that version, so a phone never needs to hard-code them.
  return { token, expiresAt, captureMode, trackingConfigVersion, trackingConfig: trackingConfigOf(trackingConfigVersion) };
}

/**
 * Version of the person's running session(s): undefined = none running; null/1 = original rules; 2 = v2. One phone runs ONE capture
 * engine for all of the person's sessions, so the newest running session decides (all running sessions share it, see startVersion).
 */
export async function activeConfigVersion(userId: string): Promise<TrackingConfigVersion | undefined> {
  const s = await ProjectWorkSession.findOne({ assignee: new Types.ObjectId(userId), endedAt: null }).sort({ startedAt: -1, _id: -1 }).select('trackingConfigVersion').lean();
  if (!s) return undefined;
  return s.trackingConfigVersion === 4 ? 4 : s.trackingConfigVersion === 3 ? 3 : s.trackingConfigVersion === 2 ? 2 : 1;
}

/**
 * F3: the version stamped on a NEW session (stored once, never changed). 2 only when ALL hold:
 * - the server switch is '2' and this person's phone gets a MOTION grant (the v2 rules need MOTION: same rule as the grant);
 * - the app said it runs the v2 rules (`clientVersion` >= 2; an older app sends nothing and keeps v1);
 * - no other session of the person is already running with v1 (one engine per phone: a running session keeps its rules).
 * Everything else is null (= v1, the historical 50 m rules). The env switch alone never makes a session v2.
 */
export function startVersion(userId: string, clientVersion: number | undefined, active: TrackingConfigVersion | undefined): 2 | 3 | 4 | null {
  // A running session keeps its rules; a new one joins them only when the app runs at least that version (else v1, as before).
  if (active !== undefined) return active >= 2 && (clientVersion ?? 1) >= active ? (active as 2 | 3 | 4) : null;
  const target = trackingConfigFor(captureModeFor(userId));
  if (target === 1) return null;
  // An app that only knows v2 while the server offers v3 keeps v2 (both are MOTION); older apps keep v1.
  const client = clientVersion ?? 1;
  // The newest version both sides know (an app without v4 keeps v3 when the server offers v4).
  const common = Math.min(client, target);
  return common >= 2 ? (common as 2 | 3 | 4) : null;
}

/**
 * The capture mode a login's phone should use. MOTION only when the server switch says MOTION and (if an allow-list is set) the login is
 * on it; everything else, including an unset switch, is INTERVAL (the existing behaviour). Never enabled for everyone by accident.
 */
export function captureModeFor(userId: string): 'INTERVAL' | 'MOTION' {
  if (env.TRACKING_CAPTURE_MODE !== 'MOTION') return 'INTERVAL';
  return env.trackingMotionUsers.size === 0 || env.trackingMotionUsers.has(userId) ? 'MOTION' : 'INTERVAL';
}

/** Tracking config version for a grant: 2 only for a MOTION grant while TRACKING_CONFIG_VERSION=2 (the v2 rules need MOTION). */
export function trackingConfigFor(captureMode: 'INTERVAL' | 'MOTION'): TrackingConfigVersion {
  if (captureMode !== 'MOTION') return 1;
  return env.TRACKING_CONFIG_VERSION === '4' ? 4 : env.TRACKING_CONFIG_VERSION === '3' ? 3 : env.TRACKING_CONFIG_VERSION === '2' ? 2 : 1;
}

/** Sign out (and any other security event): every background-upload permission of the person stops at once. */
export async function revokeUserGrants(userId: string, reason = 'SIGNED_OUT') {
  const live = await TrackingGrant.find({ user: new Types.ObjectId(userId), revokedAt: null }).select('_id').lean();
  dropGrantSockets(live.map((g) => String(g._id)));
  await TrackingGrant.updateMany({ user: new Types.ObjectId(userId), revokedAt: null }, { $set: { revokedAt: new Date(), revokedReason: reason } });
}

/** Checks a tracking permission (HTTP and the `/tracking` socket): live, unexpired, account active, field role. */
export async function verifyGrant(token: string) {
  if (!token.startsWith('trk_')) throw AppError.unauthorized('Tracking permission missing', 'GRANT_MISSING');
  const g = await TrackingGrant.findOne({ tokenHash: sha(token) }).lean();
  if (!g || g.revokedAt) throw AppError.unauthorized('Tracking permission was withdrawn. Open the app.', 'GRANT_REVOKED');
  if (+g.expiresAt <= Date.now()) throw AppError.unauthorized('Tracking permission expired. Open the app.', 'GRANT_EXPIRED');
  const u = await User.findOne({ _id: g.user, isActive: true, deletedAt: null }).select('role').lean();
  if (!u || !FIELD_ROLES.includes(String(u.role))) {
    await TrackingGrant.updateOne({ _id: g._id }, { $set: { revokedAt: new Date(), revokedReason: 'ACCOUNT_INACTIVE' } });
    dropGrantSockets([String(g._id)]);
    throw new AppError(403, 'ACCOUNT_INACTIVE', 'This account can no longer send tracking data.');
  }
  void TrackingGrant.updateOne({ _id: g._id }, { $set: { lastUsedAt: new Date() } }).catch(() => undefined);
  // captureMode: stored mode of THIS grant; null for a grant issued before Phase 3e (never inferred from today's setting).
  const captureMode = g.captureMode === 'MOTION' || g.captureMode === 'INTERVAL' ? g.captureMode : null;
  return { grantId: String(g._id), userId: String(g.user), role: u.role as Role, deviceId: g.deviceId as string, captureMode };
}

/**
 * Authenticates the Android background service. Only for the tracking upload route: sets req.auth like a normal login (so the same
 * ownership rules apply) and req.trackingDeviceId (the phone the permission was issued to; the body cannot choose another one).
 * The account must still be active and a field role on EVERY request, so a deactivated account stops at once.
 */
export async function authenticateGrant(req: Request, _res: Response, next: NextFunction) {
  try {
    const header = req.get('authorization') ?? '';
    const token = header.startsWith('Bearer trk_') ? header.slice(7) : '';
    if (!token) throw AppError.unauthorized('Tracking permission missing', 'GRANT_MISSING');
    const g = await verifyGrant(token);
    req.auth = { sub: g.userId, role: g.role };
    (req as Request & { trackingDeviceId?: string }).trackingDeviceId = g.deviceId;
    (req as Request & { trackingGrantMode?: 'INTERVAL' | 'MOTION' | null }).trackingGrantMode = g.captureMode;
    next();
  } catch (e) {
    next(e);
  }
}
