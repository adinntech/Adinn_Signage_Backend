import { env } from '../../config/env';
import type { Interval } from './timeline';

/**
 * Session Capture (Period View): the session split into chronological STATIONARY / MOVEMENT / UNKNOWN periods. Derived at read time,
 * never stored, and never a second movement algorithm:
 *
 *  - MOTION_STATE basis (the session has phone state notes): the phone's own state machine decides (stationary = 25 m held for 2 min,
 *    movement = validated 50 m departure). State evidence = the status-only state notes (sent at each confirmed change) and stationary
 *    heartbeats (no coordinate); GPS points only prove that tracking was alive (their own `motionState` is not a confirmed change: the
 *    phone also says MOVING right after a first fix). A period starts at the note of a new confirmed state; repeated states never open
 *    a new period. A STATIONARY period starts when the stop was CONFIRMED (the phone needs the confirmation time to know it).
 *  - GPS_TIMELINE basis (INTERVAL, ON_DEMAND-only, sessions recorded before state notes existed): the existing server timeline
 *    (`timelineOf`, the rules already shown in Route & Travel) is used as is: STATIONARY -> STATIONARY, TRAVEL -> MOVEMENT.
 *
 * Honesty rules: a gap longer than STATIONARY_MAX_GAP_MIN without any evidence is an UNKNOWN period (never stationary, never movement);
 * a period of an active session whose state is still current is `open` with `to: null` (no invented end); heartbeats are never GPS
 * points and their times are never point times; point counts are accepted GPS points only (the route's accepted set).
 */
export type PeriodKind = 'STATIONARY' | 'MOVEMENT' | 'UNKNOWN';
export type PeriodBasis = 'MOTION_STATE' | 'GPS_TIMELINE';
export type UnknownReason = 'GPS_GAP' | 'NO_GPS_AFTER_START' | 'NO_GPS_BEFORE_END' | 'NO_STATE_YET' | 'TRACKING_INTERRUPTED' | 'NO_DATA_SINCE';
export interface Period {
  seq: number;
  kind: PeriodKind;
  from: Date;
  /** null = still running (active session, state current). */
  to: Date | null;
  open: boolean;
  durationMs: number;
  /** Accepted GPS points captured inside [from, to) (the last period also includes `to`). */
  points: number;
  reason: UnknownReason | null;
  /** Timeline basis only: the stationary episode this period is (map highlight). */
  episodeId: string | null;
}

export interface StateEvidence { at: Date; state: string | null | undefined }

const CONFIRMED: Record<string, PeriodKind | undefined> = { STATIONARY: 'STATIONARY', MOVING: 'MOVEMENT', UNKNOWN: 'UNKNOWN' };
/** A state note / point state that is a confirmed state of the phone's machine (others keep the current period). */
export const confirmedKind = (state: string | null | undefined): PeriodKind | null => (state ? CONFIRMED[state] ?? null : null);

/** Gap shorter than this before the first state is not shown as its own Unknown row (start-up of the phone loop). */
const LEAD_IN_MS = 60_000;

function countPoints(points: { capturedAt: Date }[], from: Date, to: Date | null, last: boolean) {
  const a = +from;
  const b = to ? +to : Number.POSITIVE_INFINITY;
  let n = 0;
  for (const p of points) { const t = +p.capturedAt; if (t >= a && (t < b || (last && t === b))) n++; }
  return n;
}

function finish(raw: Omit<Period, 'seq' | 'points' | 'durationMs'>[], points: { capturedAt: Date }[], now: Date): Period[] {
  const list = raw.filter((p) => p.to === null || +p.to > +p.from || p.kind !== 'UNKNOWN');
  return list.map((p, i) => ({
    ...p, seq: i + 1,
    durationMs: Math.max(0, +(p.to ?? now) - +p.from),
    points: countPoints(points, p.from, p.to, i === list.length - 1),
  }));
}

/** MOTION basis. `evidence` = GPS points and status notes with the phone's state; `points` = accepted GPS points (counts only). */
export function motionPeriods(opts: { startedAt: Date; endedAt: Date | null; now: Date; evidence: StateEvidence[]; points: { capturedAt: Date }[] }): Period[] {
  const maxGap = env.STATIONARY_MAX_GAP_MIN * 60_000;
  const ev = [...opts.evidence].filter((e) => +e.at >= +opts.startedAt && (!opts.endedAt || +e.at <= +opts.endedAt)).sort((a, b) => +a.at - +b.at);
  const out: Omit<Period, 'seq' | 'points' | 'durationMs'>[] = [];
  let cur: { kind: PeriodKind; from: Date } | null = null;
  let lastAt: Date | null = null;
  const close = (to: Date) => { if (cur) out.push({ kind: cur.kind, from: cur.from, to, open: false, reason: cur.kind === 'UNKNOWN' ? 'TRACKING_INTERRUPTED' : null, episodeId: null }); cur = null; };
  for (const e of ev) {
    if (lastAt && +e.at - +lastAt > maxGap) {
      // Nothing at all was heard for longer than the gap limit: the previous state ends at its last evidence; the gap is Unknown.
      close(lastAt);
      out.push({ kind: 'UNKNOWN', from: lastAt, to: e.at, open: false, reason: 'GPS_GAP', episodeId: null });
    }
    const k = confirmedKind(e.state);
    if (k && (!cur || cur.kind !== k)) {
      if (!cur && !out.length && +e.at - +opts.startedAt > LEAD_IN_MS) out.push({ kind: 'UNKNOWN', from: opts.startedAt, to: e.at, open: false, reason: 'NO_STATE_YET', episodeId: null });
      close(e.at);
      cur = { kind: k, from: e.at };
    }
    lastAt = e.at;
  }
  if (!cur) {
    if (!out.length) {
      // No confirmed state at all yet: one honest Unknown span (open while the session runs).
      if (opts.endedAt) return finish([{ kind: 'UNKNOWN', from: opts.startedAt, to: opts.endedAt, open: false, reason: 'NO_STATE_YET', episodeId: null }], opts.points, opts.now);
      return finish([{ kind: 'UNKNOWN', from: opts.startedAt, to: null, open: true, reason: 'NO_STATE_YET', episodeId: null }], opts.points, opts.now);
    }
    return finish(out, opts.points, opts.now);
  }
  const end = opts.endedAt ?? opts.now;
  const c = cur as { kind: PeriodKind; from: Date };
  if (lastAt && +end - +lastAt > maxGap) {
    // The state was last proven long ago: it ends at its last evidence, the rest is Unknown (open while the session runs).
    out.push({ kind: c.kind, from: c.from, to: lastAt, open: false, reason: c.kind === 'UNKNOWN' ? 'TRACKING_INTERRUPTED' : null, episodeId: null });
    out.push(opts.endedAt
      ? { kind: 'UNKNOWN', from: lastAt, to: opts.endedAt, open: false, reason: 'NO_GPS_BEFORE_END', episodeId: null }
      : { kind: 'UNKNOWN', from: lastAt, to: null, open: true, reason: 'NO_DATA_SINCE', episodeId: null });
  } else if (opts.endedAt) {
    out.push({ kind: c.kind, from: c.from, to: opts.endedAt, open: false, reason: c.kind === 'UNKNOWN' ? 'TRACKING_INTERRUPTED' : null, episodeId: null });
  } else {
    out.push({ kind: c.kind, from: c.from, to: null, open: true, reason: c.kind === 'UNKNOWN' ? 'TRACKING_INTERRUPTED' : null, episodeId: null });
  }
  return finish(out, opts.points, opts.now);
}

/** GPS_TIMELINE basis: the existing timeline intervals, renamed (TRAVEL = Movement), nothing re-classified. */
export function timelinePeriods(intervals: Interval[], points: { capturedAt: Date }[], now: Date): Period[] {
  return finish(intervals.map((iv) => ({
    kind: iv.kind === 'TRAVEL' ? 'MOVEMENT' as const : iv.kind,
    from: iv.from, to: iv.to, open: false,
    reason: iv.kind === 'UNKNOWN' ? iv.reason : null,
    episodeId: iv.kind === 'STATIONARY' ? iv.episodeId : null,
  })), points, now);
}

/** State notes carry this marker in their eventId (`<deviceId>-st-<uuid>`); stationary heartbeats use `-hb-`. */
export const isStateNote = (eventId: string | null | undefined) => !!eventId && eventId.includes('-st-');

/** Picks the basis: phone state notes when the session has any (newer phones), else the existing GPS timeline. */
export function sessionPeriods(opts: { startedAt: Date; endedAt: Date | null; now: Date; evidence: StateEvidence[]; points: { capturedAt: Date }[]; intervals: Interval[]; hasStateNotes: boolean }): { basis: PeriodBasis; periods: Period[] } {
  return opts.hasStateNotes
    ? { basis: 'MOTION_STATE', periods: motionPeriods(opts) }
    : { basis: 'GPS_TIMELINE', periods: timelinePeriods(opts.intervals, opts.points, opts.now) };
}
