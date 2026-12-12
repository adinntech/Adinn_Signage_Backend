import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { Types } from 'mongoose';
import { z } from 'zod';
import { AppError } from '../../common/errors';
import type { Actor } from '../../common/query';
import { env } from '../../config/env';
import { User } from '../users/user.model';
import type { Role } from '../roles/roles';
import { TrackingGrant } from './lifecycle.model';

const FIELD_ROLES = ['VENDOR', 'RECCE_EXECUTIVE'];
const sha = (t: string) => crypto.createHash('sha256').update(t).digest('hex');
export const grantBody = z.object({ deviceId: z.string().trim().min(1).max(80) }).strict();

/** Issues a new background-upload permission for this person on this phone; older ones of the same phone stop working. */
export async function issueGrant(actor: Actor, deviceId: string) {
  const token = `trk_${crypto.randomBytes(32).toString('base64url')}`;
  const expiresAt = new Date(Date.now() + env.TRACKING_GRANT_DAYS * 24 * 3600_000);
  await TrackingGrant.updateMany({ user: new Types.ObjectId(actor.id), deviceId, revokedAt: null }, { $set: { revokedAt: new Date(), revokedReason: 'REISSUED' } });
  await TrackingGrant.create({ tokenHash: sha(token), user: new Types.ObjectId(actor.id), deviceId, expiresAt });
  return { token, expiresAt };
}

/** Sign out (and any other security event): every background-upload permission of the person stops at once. */
export async function revokeUserGrants(userId: string, reason = 'SIGNED_OUT') {
  await TrackingGrant.updateMany({ user: new Types.ObjectId(userId), revokedAt: null }, { $set: { revokedAt: new Date(), revokedReason: reason } });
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
    const g = await TrackingGrant.findOne({ tokenHash: sha(token) }).lean();
    if (!g || g.revokedAt) throw AppError.unauthorized('Tracking permission was withdrawn. Open the app.', 'GRANT_REVOKED');
    if (+g.expiresAt <= Date.now()) throw AppError.unauthorized('Tracking permission expired. Open the app.', 'GRANT_EXPIRED');
    const u = await User.findOne({ _id: g.user, isActive: true, deletedAt: null }).select('role').lean();
    if (!u || !FIELD_ROLES.includes(String(u.role))) {
      await TrackingGrant.updateOne({ _id: g._id }, { $set: { revokedAt: new Date(), revokedReason: 'ACCOUNT_INACTIVE' } });
      throw new AppError(403, 'ACCOUNT_INACTIVE', 'This account can no longer send tracking data.');
    }
    req.auth = { sub: String(g.user), role: u.role as Role };
    (req as Request & { trackingDeviceId?: string }).trackingDeviceId = g.deviceId;
    void TrackingGrant.updateOne({ _id: g._id }, { $set: { lastUsedAt: new Date() } }).catch(() => undefined);
    next();
  } catch (e) {
    next(e);
  }
}
