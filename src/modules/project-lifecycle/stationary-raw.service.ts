import { Types } from 'mongoose';
import { z } from 'zod';
import { env } from '../../config/env';
import { checkpointsOf, type CheckpointView } from './checkpoints.service';
import { radiusFor } from './places';
import { StationaryObservation, StationarySummary } from './tracking-evidence.model';

/**
 * Raw GPS evidence of config v4 sessions: the phone reads GPS every 10 s and keeps every usable reading that did not become a route point
 * (standing at a shop, or moving less than the threshold) in its encrypted store. They arrive here in batches once the stop is over (or the
 * session ended), possibly much later. Never a route point, never part of travelled distance, never sent to Google, never edited.
 */
export const RAW_MIN_CONFIG = 4;
export const RAW_BATCH_MAX = 100;
const FUTURE_TOLERANCE_MS = 2 * 60_000;
const MAX_AGE_MS = 30 * 24 * 3600_000;
const CHECKPOINT_STEP_MS = 600_000;

const objectId = z.string().regex(/^[a-f\d]{24}$/i);
export const observationBody = z.object({
  eventId: z.string().trim().min(8).max(80),
  /** The stop this reading belongs to, and its position in that stop (1, 2, 3 ...). Both absent for a reading outside a confirmed stop. */
  episodeId: z.string().trim().min(4).max(120).optional(),
  episodeSeq: z.number().int().min(1).max(1_000_000).optional(),
  state: z.enum(['STATIONARY', 'MOVING']),
  capturedAt: z.coerce.date(),
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  accuracy: z.number().min(0).max(100000),
  provider: z.string().trim().max(30).optional(),
  speed: z.number().min(0).max(300).optional(),
  bearing: z.number().min(0).max(360).optional(),
  configVersion: z.number().int().min(1).max(9).optional(),
  sessionIds: z.array(objectId).min(1).max(20),
}).strict().superRefine((o, ctx) => {
  if ((o.episodeId === undefined) !== (o.episodeSeq === undefined)) ctx.addIssue({ code: 'custom', message: 'episodeId and episodeSeq go together' });
});
export type ObservationInput = z.infer<typeof observationBody>;
type RawSess = { _id: Types.ObjectId; project: Types.ObjectId; trackingConfigVersion?: number | null };

/** Pure checks of one reading. The upload time is never compared with the capture time: a late batch is normal. */
export function observationProblem(o: ObservationInput, now: Date): string | null {
  if (o.lat === 0 && o.lng === 0) return 'INVALID_COORDINATES';
  if (o.accuracy > env.STATIONARY_MAX_ACCURACY_M) return 'POOR_ACCURACY';
  if (+o.capturedAt > +now + FUTURE_TOLERANCE_MS) return 'FUTURE_TIMESTAMP';
  if (+now - +o.capturedAt > MAX_AGE_MS) return 'TOO_OLD';
  return null;
}

/** Stores a batch. `sessionsFor` has already applied the owner / device / time-window rules. Idempotent per (user, eventId). */
export async function ingestObservations(userId: string, list: ObservationInput[], sessionsFor: (o: ObservationInput) => RawSess[], deviceId: string | undefined, now: Date) {
  const accepted: string[] = [], duplicate: string[] = [];
  const rejected: { eventId: string; reason: string }[] = [];
  if (!list.length) return { accepted, duplicate, rejected };
  const user = new Types.ObjectId(userId);
  const episodes = [...new Set(list.flatMap((o) => (o.episodeId ? [o.episodeId] : [])))];
  const held = await StationaryObservation.find({ user, $or: [{ eventId: { $in: list.map((o) => o.eventId) } }, ...(episodes.length ? [{ episodeId: { $in: episodes }, episodeSeq: { $in: list.flatMap((o) => (o.episodeSeq ? [o.episodeSeq] : [])) } }] : [])] })
    .select('eventId episodeId episodeSeq').lean();
  const known = new Set(held.map((h) => h.eventId));
  const slot = new Map(held.filter((h) => h.episodeId).map((h) => [`${h.episodeId}#${h.episodeSeq}`, h.eventId]));
  const docs: Record<string, unknown>[] = [];
  for (const o of list) {
    if (known.has(o.eventId)) { duplicate.push(o.eventId); continue; }
    const bad = observationProblem(o, now);
    if (bad) { rejected.push({ eventId: o.eventId, reason: bad }); continue; }
    const all = sessionsFor(o);
    if (!all.length) { rejected.push({ eventId: o.eventId, reason: 'NO_VALID_SESSION' }); continue; }
    const sessions = all.filter((s) => (s.trackingConfigVersion ?? 1) >= RAW_MIN_CONFIG);
    if (!sessions.length) { rejected.push({ eventId: o.eventId, reason: 'CONFIG_VERSION' }); continue; }
    const at = o.episodeId ? `${o.episodeId}#${o.episodeSeq}` : null;
    if (at && slot.has(at)) { rejected.push({ eventId: o.eventId, reason: 'BAD_SEQUENCE' }); continue; } // another reading already holds this position
    if (at) slot.set(at, o.eventId);
    known.add(o.eventId);
    docs.push({
      user, eventId: o.eventId, deviceId: deviceId ?? null, sessions: sessions.map((s) => s._id),
      projects: [...new Set(sessions.map((s) => String(s.project)))].map((p) => new Types.ObjectId(p)),
      episodeId: o.episodeId ?? null, episodeSeq: o.episodeSeq ?? null, state: o.state, capturedAt: o.capturedAt, lat: o.lat, lng: o.lng, accuracy: o.accuracy,
      provider: o.provider ?? null, speed: o.speed ?? null, bearing: o.bearing ?? null, configVersion: o.configVersion ?? null, receivedAt: now,
    });
  }
  if (docs.length) {
    // Upserts, not inserts: the same batch arriving twice at once can never store a reading twice.
    const r = await StationaryObservation.bulkWrite(docs.map((d) => ({ updateOne: { filter: { user, eventId: d.eventId as string }, update: { $setOnInsert: d }, upsert: true } })), { ordered: false });
    docs.forEach((d, i) => (r.upsertedIds[i] !== undefined ? accepted : duplicate).push(d.eventId as string));
  }
  return { accepted, duplicate, rejected };
}

export type EpisodeState = 'ACTIVE_STATIONARY' | 'GPS_WEAK' | 'LOCATION_BLOCKED' | 'ENDED';
export type EpisodeView = {
  episodeId: string; startedAt: Date; endedAt: Date | null; endReason: string | null; radiusM: number;
  /** Is the person still there (movement / GPS), kept apart from `sync` (did the raw readings arrive). */
  state: EpisodeState; sync: 'ON_PHONE' | 'PENDING_SYNC' | 'SYNCED';
  anchor: { at: Date; lat: number; lng: number; accuracy: number } | null;
  /** Readings the phone said it took, how many arrived, and the difference (still on the phone, or never kept). */
  rawReported: number; rawReceived: number; rawPending: number;
  checkpoints: number; checkpointsCaptured: number; lastCheckpointAt: Date | null; lastValidGpsAt: Date | null;
};
type EpisodeSess = { _id: Types.ObjectId; trackingConfigVersion?: number | null; endedAt?: Date | null; tracking?: { failure?: { reason?: string | null; at?: Date | null } | null } | null };

/** Stops of the given v4 sessions, built from their checkpoints, stop summaries and raw readings. Older sessions: nothing. */
export async function episodesOf(sessions: EpisodeSess[], now = new Date()) {
  const out = new Map<string, EpisodeView[]>();
  const v4 = sessions.filter((s) => (s.trackingConfigVersion ?? 1) >= RAW_MIN_CONFIG);
  if (!v4.length) return out;
  const ids = v4.map((s) => s._id);
  const [cps, sums, raw] = await Promise.all([
    checkpointsOf(ids, now),
    StationarySummary.find({ sessions: { $in: ids }, episodeId: { $ne: null } }).select('sessions episodeId from to endReason rawCount').lean(),
    StationaryObservation.aggregate<{ _id: { s: Types.ObjectId; e: string }; n: number; first: { at: Date; lat: number; lng: number; accuracy: number }; last: Date }>([
      { $match: { sessions: { $in: ids }, episodeId: { $ne: null } } },
      { $sort: { capturedAt: 1 } },
      { $unwind: '$sessions' },
      { $match: { sessions: { $in: ids } } },
      { $group: { _id: { s: '$sessions', e: '$episodeId' }, n: { $sum: 1 }, first: { $first: { at: '$capturedAt', lat: '$lat', lng: '$lng', accuracy: '$accuracy' } }, last: { $last: '$capturedAt' } } },
    ]).allowDiskUse(true),
  ]);
  for (const s of v4) {
    const sid = String(s._id);
    const mine = cps.get(sid) ?? [];
    const mySums = sums.filter((m) => m.sessions.some((x) => String(x) === sid));
    const myRaw = raw.filter((r) => String(r._id.s) === sid);
    const keys = [...new Set([...mine.map((c) => c.episodeId), ...mySums.map((m) => String(m.episodeId)), ...myRaw.map((r) => r._id.e)])];
    const list = keys.map((episodeId): EpisodeView => {
      const c = mine.filter((x) => x.episodeId === episodeId);
      // A service restart in the middle of a stop leaves one summary per run: the newest decides the end, SERVICE_STOPPED is not an end.
      const sums4 = mySums.filter((m) => m.episodeId === episodeId).sort((x, y) => +x.to - +y.to);
      const last = sums4.at(-1);
      const sum = last && last.endReason !== 'SERVICE_STOPPED' ? last : undefined;
      const r = myRaw.find((x) => x._id.e === episodeId);
      const captured = c.filter((x) => x.status === 'CAPTURED');
      const firstCp = c[0];
      const starts = [sums4[0]?.from, firstCp && new Date(+firstCp.scheduledAt - firstCp.checkpointSeq * CHECKPOINT_STEP_MS), r?.first.at].filter((d): d is Date => !!d).map(Number);
      const startedAt = new Date(Math.min(...starts));
      const rawReceived = r?.n ?? 0;
      const rawReported = Math.max(rawReceived, ...sums4.map((m) => m.rawCount ?? 0), ...c.map((x) => x.rawCount ?? 0));
      const times = [r?.last, captured.at(-1)?.capturedAt].filter((d): d is Date => !!d).map(Number);
      const a = captured[0];
      return {
        episodeId, startedAt, endedAt: sum?.to ?? null, endReason: sum?.endReason ?? null, radiusM: radiusFor(s), state: 'ENDED', sync: 'SYNCED',
        anchor: r?.first ?? (a ? { at: a.capturedAt!, lat: a.lat!, lng: a.lng!, accuracy: a.accuracy! } : null),
        rawReported, rawReceived, rawPending: rawReported - rawReceived,
        checkpoints: c.length, checkpointsCaptured: captured.length, lastCheckpointAt: captured.at(-1)?.capturedAt ?? null, lastValidGpsAt: times.length ? new Date(Math.max(...times)) : null,
      };
    }).sort((x, y) => +x.startedAt - +y.startedAt);
    list.forEach((e, i) => {
      // Still running only when nothing says otherwise: no summary, session active, and no later stop.
      const running = !e.endedAt && !s.endedAt && i === list.length - 1;
      e.state = running ? runningState(mine.filter((c) => c.episodeId === e.episodeId), s, e.lastValidGpsAt) : 'ENDED';
      e.sync = e.rawPending <= 0 ? 'SYNCED' : running ? 'ON_PHONE' : 'PENDING_SYNC';
    });
    if (list.length) out.set(sid, list);
  }
  return out;
}

function runningState(cps: CheckpointView[], s: EpisodeSess, lastGps: Date | null): EpisodeState {
  const f = s.tracking?.failure;
  if (f?.at && (f.reason === 'GPS_DISABLED' || f.reason === 'PERMISSION_DENIED') && (!lastGps || +f.at > +lastGps)) return 'LOCATION_BLOCKED';
  return cps.at(-1)?.status === 'PENDING' ? 'GPS_WEAK' : 'ACTIVE_STATIONARY';
}

export const observationsQuery = z.object({ page: z.coerce.number().int().min(1).max(10_000).default(1), limit: z.coerce.number().int().min(1).max(200).default(100) }).strict();
export const episodeParam = z.string().trim().min(4).max(120).regex(/^[\w-]+$/);

/** One page of a stop's raw readings in capture order (Operations / Coordinator only, see the route). */
export async function observationsOf(sessionId: Types.ObjectId, episodeId: string, q: z.infer<typeof observationsQuery>) {
  const filter = { sessions: sessionId, episodeId };
  const [total, rows] = await Promise.all([
    StationaryObservation.countDocuments(filter),
    StationaryObservation.find(filter).select('episodeSeq capturedAt receivedAt lat lng accuracy provider').sort({ episodeSeq: 1 }).skip((q.page - 1) * q.limit).limit(q.limit).lean(),
  ]);
  return {
    episodeId, total, page: q.page, limit: q.limit,
    items: rows.map((r) => ({ seq: r.episodeSeq ?? 0, at: r.capturedAt, receivedAt: r.receivedAt, lat: r.lat, lng: r.lng, accuracy: r.accuracy, provider: r.provider ?? null })),
  };
}
