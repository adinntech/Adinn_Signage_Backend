/*
 * Phase 3: tracking state, kept apart from the work-session lifecycle (NOT_STARTED / ACTIVE / ENDED / AUTO_ENDED / COMPLETED, Force End).
 * Derived at read time from stored timestamps only (never from a guess): the service heartbeat, the newest usable GPS evidence, the
 * motion state the phone reported, a reported fault and a recovery flag. Ending or completing a project is not a tracking state.
 *
 *   heartbeat fresh + GPS fresh                       -> ACTIVE_MOVING / STATIONARY_ACTIVE / ACTIVE (motion unknown, e.g. INTERVAL)
 *   heartbeat fresh + GPS stale + stationary confirmed -> STATIONARY_ACTIVE (confirmed = the phone still receives readings there,
 *                                                       of any accuracy: v3 heartbeat `lastReadingAt`)
 *   heartbeat fresh + GPS stale + no usable fix        -> GPS_WEAK
 *   heartbeat stale + GPS stale                        -> INTERRUPTED
 *   permission denied / location off (newest event)   -> LOCATION_BLOCKED
 *   service killed / phone restarted, not resumed      -> RECOVERY_REQUIRED
 *
 * Sync is a second, independent dimension: PENDING_SYNC (the phone said records are waiting, or the server sees a sequence hole) /
 * SYNCED (the phone said nothing is waiting and no hole exists) / UNKNOWN (older phone: it reports neither).
 */

export const TRACKING_STATES = ['ACTIVE', 'ACTIVE_MOVING', 'STATIONARY_ACTIVE', 'GPS_WEAK', 'LOCATION_BLOCKED', 'INTERRUPTED', 'RECOVERY_REQUIRED'] as const;
export type TrackingState = (typeof TRACKING_STATES)[number];
export const SYNC_STATES = ['PENDING_SYNC', 'SYNCED', 'UNKNOWN'] as const;
export type SyncState = (typeof SYNC_STATES)[number];

type Tracking = {
  lastFixAt?: Date | null;
  lastGpsAt?: Date | null;
  lastHeartbeatAt?: Date | null;
  heartbeatGps?: boolean | null;
  motionState?: string | null;
  failure?: { reason?: string | null; at?: Date | null } | null;
  lastReadingAt?: Date | null;
  lastReadingAccuracyM?: number | null;
  lastGpsAccuracyM?: number | null;
  sync?: { pending?: number | null; highestSeq?: number | null; reportedAt?: Date | null } | null;
  recovery?: { required?: boolean | null; reason?: string | null; at?: Date | null; resolvedAt?: Date | null } | null;
  lastFix?: { accuracy?: number | null } | null;
};
export type StateInput = { startedAt: Date; endedAt?: Date | null; tracking?: Tracking | null };

const BLOCKING = new Set(['PERMISSION_DENIED', 'GPS_DISABLED']);
const t = (d?: Date | null) => (d ? +new Date(d) : 0);

/** Newest usable GPS evidence: a stored accepted reading, or the time of the newest usable reading a heartbeat reported. */
export function lastGpsEvidenceAt(tr: Tracking | null | undefined): Date | null {
  // Older phones (heartbeats without `gpsAt`) keep the earlier rule: their heartbeat counted as liveness evidence.
  const best = Math.max(t(tr?.lastFixAt), tr?.heartbeatGps ? t(tr?.lastGpsAt) : t(tr?.lastHeartbeatAt));
  return best ? new Date(best) : null;
}

export type DerivedState = {
  state: TrackingState | null;
  reason: string;
  /** Last time the tracking service proved it was alive (heartbeat), and the last usable GPS evidence: shown separately. */
  lastHeartbeatAt: Date | null;
  lastGpsAt: Date | null;
  /** Newest reading of any quality the phone saw (may be too inaccurate to use) and its accuracy, when the phone reports it. */
  lastReadingAt: Date | null;
  lastReadingAccuracyM: number | null;
  lastGpsAccuracyM: number | null;
  sync: SyncState;
  pending: number | null;
  missing: number | null;
};

export function trackingStateOf(s: StateInput, now: Date, windowMs: number, opts: { missing?: number | null } = {}): DerivedState {
  const tr = s.tracking ?? {};
  const gpsAt = lastGpsEvidenceAt(tr);
  const hbAt = tr.lastHeartbeatAt ? new Date(tr.lastHeartbeatAt) : null;
  const pending = tr.sync?.pending ?? null;
  const missing = opts.missing ?? null;
  const sync: SyncState = (pending ?? 0) > 0 || (missing ?? 0) > 0 ? 'PENDING_SYNC' : pending === 0 ? 'SYNCED' : 'UNKNOWN';
  const base = {
    lastHeartbeatAt: hbAt, lastGpsAt: gpsAt,
    lastReadingAt: tr.lastReadingAt ? new Date(tr.lastReadingAt) : null, lastReadingAccuracyM: tr.lastReadingAccuracyM ?? null,
    lastGpsAccuracyM: tr.lastGpsAccuracyM ?? tr.lastFix?.accuracy ?? null,
    sync, pending, missing,
  };
  if (s.endedAt) return { ...base, state: null, reason: 'SESSION_ENDED' };
  const rec = tr.recovery;
  if (rec?.required && !rec.resolvedAt) return { ...base, state: 'RECOVERY_REQUIRED', reason: rec.reason ?? 'SERVICE_STOPPED' };
  const gpsFresh = !!gpsAt && +now - +gpsAt <= windowMs;
  const hbFresh = !!hbAt && +now - +hbAt <= windowMs;
  const newestEvidence = Math.max(t(gpsAt), t(hbAt));
  const f = tr.failure;
  // A blocking fault counts only while nothing newer proves GPS works again.
  if (f?.reason && BLOCKING.has(f.reason) && t(f.at) >= t(gpsAt) && t(f.at) > 0) return { ...base, state: 'LOCATION_BLOCKED', reason: f.reason };
  const stationary = tr.motionState === 'STATIONARY';
  if (gpsFresh) {
    if (stationary) return { ...base, state: 'STATIONARY_ACTIVE', reason: 'STATIONARY_CONFIRMED' };
    if (tr.motionState === 'MOVING') return { ...base, state: 'ACTIVE_MOVING', reason: 'MOVING' };
    return { ...base, state: 'ACTIVE', reason: tr.motionState ? `MOTION_${tr.motionState}` : 'GPS_FRESH' };
  }
  if (hbFresh) {
    // "Stationary confirmed" needs proof that the phone still receives readings at the stop (any accuracy, e.g. indoors): the newest
    // reading time a v3 heartbeat reports. Without that proof (older phones, or a GPS that gives nothing at all) the earlier approved
    // rule stays: a heartbeat is not GPS evidence, so it is GPS_WEAK and alerts (MONITORING_STALLED).
    const readingFresh = !!tr.lastReadingAt && +now - +new Date(tr.lastReadingAt) <= windowMs;
    if (stationary && readingFresh) return { ...base, state: 'STATIONARY_ACTIVE', reason: 'STATIONARY_LOW_ACCURACY' };
    const weak = readingFresh ? 'LOW_ACCURACY' : 'NO_USABLE_FIX';
    return { ...base, state: 'GPS_WEAK', reason: weak };
  }
  // Nothing yet in the first window after Start: still starting, not interrupted.
  if (!newestEvidence && +now - +new Date(s.startedAt) <= windowMs) return { ...base, state: 'ACTIVE', reason: 'STARTING' };
  return { ...base, state: 'INTERRUPTED', reason: f?.reason && t(f.at) >= newestEvidence ? f.reason : 'NO_EVIDENCE' };
}

/** Legacy health (TRACKING / DELAYED / INTERRUPTED) kept for older screens; STATIONARY_ACTIVE counts as tracking (no alert). */
export function healthOfState(d: DerivedState, s: StateInput, now: Date, windowMs: number): 'TRACKING' | 'DELAYED' | 'INTERRUPTED' {
  if (d.state === 'STATIONARY_ACTIVE') return 'TRACKING';
  if (d.state === 'INTERRUPTED' || d.state === 'GPS_WEAK' || d.state === 'LOCATION_BLOCKED' || d.state === 'RECOVERY_REQUIRED') return 'INTERRUPTED';
  const ref = Math.max(t(d.lastGpsAt), t(s.startedAt));
  return +now - ref > windowMs * 0.8 ? 'DELAYED' : 'TRACKING';
}
