import { Types } from 'mongoose';
import { z } from 'zod';
import { AppError } from '../../common/errors';
import type { Actor } from '../../common/query';
import { recordAudit } from '../audit/audit.service';
import { LocationFix, TrackingHeartbeat } from './lifecycle.model';
import { radiusFor } from './places';
import { timelineOf } from './timeline';
import { gapMsFor, trackingConfigOf } from './tracking-config';
import { EstimatedRoute, RoadMatch, RouteGapReview, StationarySummary } from './tracking-evidence.model';
import { streamsOfSession } from './tracking-stream';
import { metres, routeOf } from './tracking.service';
import { trustedFixes } from './trusted';

/*
 * Phase 7: route gaps and distances kept apart. Derived at read time from the immutable raw readings (never written back):
 *  - a GAP = two consecutive accepted readings further apart in time than the session's config gap limit (v1/v2 30 min, v3 5 min), plus
 *    the time from Start to the first reading and from the last reading to End / now when that is longer. The route is never drawn across a
 *    gap and its straight line is never counted as travelled distance unless Operations approves a distance for it.
 *  - distances: raw GPS (legs inside covered stretches only), road-matched (Google Roads, cached result), estimated (Google Routes,
 *    cached result), unverified gap distance (straight line, informational), Ops-approved (raw GPS + approved gap distances).
 *  - STAY_UPDATE readings (one stationary sample every few minutes) and heartbeats never add distance.
 * The existing `distanceM` of every older answer keeps its meaning; these figures are additive and versioned (`distanceVersion`).
 */

export const DISTANCE_VERSION = 2;
export type GapReason = 'STATIONARY' | 'GPS_UNAVAILABLE' | 'NO_EVIDENCE' | 'BEFORE_FIRST_READING' | 'AFTER_LAST_READING';
export type GapStatus = 'UNREVIEWED' | 'VERIFIED_TRAVEL' | 'NOT_TRAVEL' | 'UNRESOLVED';

type Sess = {
  _id: Types.ObjectId; project: Types.ObjectId; startedAt: Date; endedAt?: Date | null; trackingConfigVersion?: number | null;
  deviceId?: string | null; tracking?: { boundDeviceId?: string | null } | null;
};
type Fix = { eventId: string; lat: number; lng: number; accuracy: number; capturedAt: Date; receivedAt: Date; captureReason?: string | null; source?: string | null; deviceId?: string | null; verification?: string | null };

export const gapIdOf = (sessionId: string, from: Date, to: Date) => `${sessionId}:gap:${+from}:${+to}`;

/** Pure: gaps + distances from trusted readings (sorted or not), heartbeat times, stop summaries and gap reviews. */
export function routeEvidenceOf(input: {
  session: Sess; fixes: Fix[]; heartbeats: { at: Date; motionState?: string | null }[]; summaries: { from: Date; to: Date }[];
  reviews: Map<string, { status: Exclude<GapStatus, 'UNREVIEWED'>; distanceM: number | null; note: string; by: string; role: string | null; at: Date }>;
  now: Date;
}) {
  const s = input.session;
  const sid = String(s._id);
  const gapMs = gapMsFor(s);
  const cfg = trackingConfigOf(s.trackingConfigVersion);
  // Distance never uses a stationary STAY_UPDATE reading (it is the same place sampled again).
  const moving = input.fixes.filter((f) => f.captureReason !== 'STAY_UPDATE');
  const r = routeOf(moving);
  const pts = r.points;
  const hb = [...input.heartbeats].sort((a, b) => +a.at - +b.at);
  const within = (a: Date, b: Date) => hb.filter((h) => +h.at > +a && +h.at < +b);
  const covered = (a: Date, b: Date) => input.summaries.some((m) => +m.from <= +a + 60_000 && +m.to >= +b - 60_000);
  const radius = radiusFor(s);
  const gaps: {
    id: string; from: Date; to: Date; durationMs: number; reason: GapReason; prevEventId: string | null; nextEventId: string | null;
    straightM: number | null; heartbeats: number; status: GapStatus; review: { distanceM: number | null; note: string; by: string; role: string | null; at: Date } | null;
  }[] = [];
  const pushGap = (from: Date, to: Date, reason: GapReason, prev: (typeof pts)[number] | null, next: (typeof pts)[number] | null) => {
    const id = gapIdOf(sid, from, to);
    const rv = input.reviews.get(id) ?? null;
    gaps.push({
      id, from, to, durationMs: +to - +from, reason, prevEventId: prev?.eventId ?? null, nextEventId: next?.eventId ?? null,
      straightM: prev && next ? Math.round(metres(prev, next)) : null, heartbeats: within(from, to).length,
      status: rv?.status ?? 'UNREVIEWED', review: rv ? { distanceM: rv.distanceM, note: rv.note, by: rv.by, role: rv.role, at: rv.at } : null,
    });
  };
  const end = s.endedAt ? new Date(s.endedAt) : input.now;
  if (pts.length && +pts[0]!.capturedAt - +s.startedAt > gapMs) pushGap(new Date(s.startedAt), pts[0]!.capturedAt, 'BEFORE_FIRST_READING', null, pts[0]!);
  let rawM = 0;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]!, b = pts[i]!;
    if (+b.capturedAt - +a.capturedAt <= gapMs) { rawM += b.legM; continue; }
    const beats = within(a.capturedAt, b.capturedAt);
    // Same place on both sides and the phone said it was stopped (summary or stationary heartbeats): a stop, not missing travel.
    const samePlace = metres(a, b) <= radius + Math.max(a.accuracy, b.accuracy, 0);
    const stationary = samePlace && (covered(a.capturedAt, b.capturedAt) || (beats.length > 0 && beats.every((h) => h.motionState === 'STATIONARY')));
    pushGap(a.capturedAt, b.capturedAt, stationary ? 'STATIONARY' : beats.length ? 'GPS_UNAVAILABLE' : 'NO_EVIDENCE', a, b);
  }
  const last = pts[pts.length - 1];
  if (last && +end - +last.capturedAt > gapMs) pushGap(last.capturedAt, end, 'AFTER_LAST_READING', last, null);
  if (!pts.length && +end - +s.startedAt > gapMs) pushGap(new Date(s.startedAt), end, 'NO_EVIDENCE', null, null);

  const travelGaps = gaps.filter((g) => g.reason !== 'STATIONARY' && g.straightM != null);
  const unverifiedGapM = travelGaps.filter((g) => g.status !== 'VERIFIED_TRAVEL' && g.status !== 'NOT_TRAVEL').reduce((n, g) => n + (g.straightM ?? 0), 0);
  const approvedGapM = gaps.filter((g) => g.status === 'VERIFIED_TRAVEL').reduce((n, g) => n + (g.review?.distanceM ?? 0), 0);
  const tl = timelineOf(pts, { sessionId: sid, startedAt: s.startedAt, endedAt: s.endedAt ?? null, radiusM: radius });
  const stopMs = input.summaries.reduce((n, m) => n + Math.max(0, +m.to - +m.from), 0);
  return {
    distanceVersion: DISTANCE_VERSION,
    config: { version: cfg.version, gapMinutes: cfg.gapMinutes },
    gaps,
    counts: { gaps: gaps.length, unresolved: gaps.filter((g) => g.reason !== 'STATIONARY' && (g.status === 'UNREVIEWED' || g.status === 'UNRESOLVED')).length },
    distances: {
      rawGpsM: Math.round(rawM),
      unverifiedGapM: Math.round(unverifiedGapM),
      opsApprovedM: Math.round(rawM + approvedGapM),
      approvedGapM: Math.round(approvedGapM),
      stationaryMs: Math.max(tl.summary.stationaryMs, stopMs),
      excludedStayUpdates: input.fixes.length - moving.length,
    },
    note: `Route gaps: no accepted GPS reading for more than ${cfg.gapMinutes} minutes. The route is never drawn across a gap and its straight line is not travelled distance unless Operations approves a distance for it.`,
  };
}

/** Reads everything for one session and adds the cached Google results and the stream holes. */
export async function sessionEvidence(s: Sess, now = new Date()) {
  const raw = (await LocationFix.find({ sessions: s._id, source: { $ne: 'ON_DEMAND' } }).select('eventId lat lng accuracy capturedAt receivedAt captureReason source deviceId verification').sort({ capturedAt: 1 }).lean()) as unknown as Fix[];
  const trust = trustedFixes(s, raw);
  const heartbeats = await TrackingHeartbeat.find({ sessions: s._id }).select('at motionState').lean();
  const summaries = await StationarySummary.find({ sessions: s._id }).select('from to').lean();
  const reviews = new Map<string, { status: Exclude<GapStatus, 'UNREVIEWED'>; distanceM: number | null; note: string; by: string; role: string | null; at: Date }>();
  for (const g of await RouteGapReview.find({ session: s._id }).lean()) {
    const d = g.decisions[g.decisions.length - 1];
    if (d) reviews.set(g.gapId, { status: d.status as Exclude<GapStatus, 'UNREVIEWED'>, distanceM: d.distanceM ?? null, note: d.note, by: String(d.by), role: d.role ?? null, at: d.at });
  }
  const ev = routeEvidenceOf({ session: s, fixes: trust.fixes, heartbeats, summaries, reviews, now });
  const match = await RoadMatch.findOne({ session: s._id, status: { $in: ['COMPLETED', 'PARTIAL'] } }).sort({ startedAt: -1 }).select('distanceM processingVersion startedAt status').lean();
  const est = await EstimatedRoute.findOne({ session: s._id, status: 'COMPLETED' }).sort({ startedAt: -1 }).select('pathLengthM startedAt').lean();
  const streams = await streamsOfSession(s._id);
  return {
    ...ev,
    distances: {
      ...ev.distances,
      // Cached Google-derived lengths (computed here from cached lat/lng; null when never requested or expired after 30 days).
      roadMatchedM: match?.distanceM != null ? Math.round(match.distanceM) : null,
      roadMatchedAt: match?.startedAt ?? null,
      estimatedM: est?.pathLengthM != null ? Math.round(est.pathLengthM) : null,
      estimatedAt: est?.startedAt ?? null,
    },
    sync: {
      missingSequence: streams.reduce((n, x) => n + x.missing, 0),
      streams: streams.map((x) => ({ received: x.received, highestReported: x.highestReported, missing: x.missing, missingRanges: x.missingRanges, pendingReported: x.pendingReported, reportedAt: x.reportedAt, lastSeenAt: x.lastSeenAt })),
    },
  };
}

export const gapReviewBody = z.object({
  status: z.enum(['VERIFIED_TRAVEL', 'NOT_TRAVEL', 'UNRESOLVED']),
  distanceM: z.number().min(0).max(500_000).optional(),
  note: z.string().trim().min(5).max(500),
}).strict().superRefine((b, ctx) => {
  if (b.status === 'VERIFIED_TRAVEL' && b.distanceM == null) ctx.addIssue({ code: 'custom', path: ['distanceM'], message: 'Enter the distance you accept for this gap' });
  if (b.status !== 'VERIFIED_TRAVEL' && b.distanceM != null) ctx.addIssue({ code: 'custom', path: ['distanceM'], message: 'A distance is only kept for verified travel' });
});

/** Operations review of one gap. The gap must exist in the current derived list (a stale id is refused). Decisions are appended. */
export async function reviewGap(actor: Actor, s: Sess, gapId: string, body: z.infer<typeof gapReviewBody>) {
  const ev = await sessionEvidence(s);
  const gap = ev.gaps.find((g) => g.id === gapId);
  if (!gap) throw new AppError(409, 'GAP_CHANGED', 'This gap no longer exists (new readings arrived). Refresh and review again.');
  if (gap.reason === 'STATIONARY') throw new AppError(409, 'GAP_IS_STATIONARY', 'This interval is a confirmed stop, not missing travel.');
  const decision = { status: body.status, distanceM: body.distanceM ?? null, note: body.note, by: new Types.ObjectId(actor.id), role: actor.role, at: new Date() };
  await RouteGapReview.updateOne(
    { session: s._id, gapId },
    { $setOnInsert: { project: s.project, session: s._id, gapId, from: gap.from, to: gap.to, reason: gap.reason }, $push: { decisions: decision } },
    { upsert: true },
  );
  await recordAudit({ actor, action: 'ROUTE_GAP_REVIEWED', entity: 'ProjectWorkSession', entityId: String(s._id), project: s.project, reason: `${body.status}: ${body.note}` }).catch(() => undefined);
  return sessionEvidence(s);
}
