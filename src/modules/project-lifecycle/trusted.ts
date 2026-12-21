/**
 * Trusted GPS route eligibility of ONE session (read side only; nothing stored is changed or deleted).
 *
 * A session's route, distance, stationary time, timeline and live location must come from ONE phone: the phone that owns the session.
 * Owner, strongest evidence first:
 *  1. `tracking.boundDeviceId` (device binding, set at Start when TRACKING_DEVICE_BOUND is on);
 *  2. `deviceId` stored on the session at Start (older, unbound sessions);
 *  3. the device id of the session's own START fix (`lifecycle:<sessionId>:START`).
 * With an owner: a reading from another phone is raw history only (kept, never deleted); a reading without a device id is trusted unless
 * the ingest already marked it OTHER_DEVICE. Without an owner nothing is guessed: only readings the ingest marked OTHER_DEVICE are left
 * out (= the earlier behaviour) and, when more than one phone sent readings, `ownershipReview` tells the screen to warn.
 * Accuracy, repeat and jump rules stay in `routeOf`; ON_DEMAND readings are already excluded by every query that calls this.
 */
export type OwnerBasis = 'BOUND' | 'SESSION_START' | 'START_FIX';
export interface TrustSession { _id: unknown; deviceId?: string | null; tracking?: { boundDeviceId?: string | null } | null }
export interface TrustFix { deviceId?: string | null; verification?: string | null; source?: string | null; eventId?: string | null }

export function routeOwner(s: TrustSession, fixes: TrustFix[]): { owner: string | null; basis: OwnerBasis | null } {
  const bound = s.tracking?.boundDeviceId;
  if (bound) return { owner: bound, basis: 'BOUND' };
  if (s.deviceId) return { owner: s.deviceId, basis: 'SESSION_START' };
  const start = fixes.find((f) => f.source === 'START' && f.eventId === `lifecycle:${String(s._id)}:START` && !!f.deviceId);
  return start ? { owner: start.deviceId!, basis: 'START_FIX' } : { owner: null, basis: null };
}

export interface Trusted<T> { fixes: T[]; excluded: number; owner: { known: boolean; basis: OwnerBasis | null }; ownershipReview: boolean }

/** Splits a session's fixes into trusted (route / analytics) and raw-only. Order and objects are kept as given. */
export function trustedFixes<T extends TrustFix>(s: TrustSession, fixes: T[]): Trusted<T> {
  const { owner, basis } = routeOwner(s, fixes);
  const keep = (f: T) => (owner ? (f.deviceId ? f.deviceId === owner : f.verification !== 'OTHER_DEVICE') : f.verification !== 'OTHER_DEVICE');
  const out = fixes.filter(keep);
  const devices = new Set(fixes.map((f) => f.deviceId).filter((d): d is string => !!d));
  return { fixes: out, excluded: fixes.length - out.length, owner: { known: !!owner, basis }, ownershipReview: !owner && devices.size > 1 };
}

/**
 * The stored "last fix" of an unbound session may come from another phone (it was written before this rule). When the newest stored
 * reading is NOT a trusted one, the newest trusted reading is shown instead (null = none). Otherwise `undefined` = keep the stored value.
 */
export function trustedLast<T extends TrustFix & { lat: number; lng: number; accuracy: number; capturedAt: Date }>(lastFixAt: Date | null | undefined, all: T[], trusted: T[]) {
  if (!lastFixAt || all.length === trusted.length) return undefined;
  const t = +new Date(lastFixAt);
  if (trusted.some((f) => +f.capturedAt === t)) return undefined;
  if (!all.some((f) => +f.capturedAt === t)) return undefined; // the stored value is not one of these readings: leave it
  const newest = trusted.reduce<T | null>((m, f) => (!m || +f.capturedAt > +m.capturedAt ? f : m), null);
  return newest ? { lat: newest.lat, lng: newest.lng, accuracy: newest.accuracy, at: newest.capturedAt } : null;
}
