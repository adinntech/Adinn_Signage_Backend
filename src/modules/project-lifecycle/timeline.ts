import { env } from '../../config/env';
import { metres } from './tracking.service';

/**
 * Derived travel / stationary / unknown timeline of ONE session, from its ACCEPTED points (routeOf output). Never stored, never
 * an observation, reproducible from the fixes + configuration. Reuses STATIONARY_RADIUS_M, STATIONARY_MAX_ACCURACY_M and
 * STATIONARY_MAX_GAP_MIN (the same thresholds as `stationaryOf`).
 *
 * Rules:
 *  - A stationary episode needs >= 2 reliable points (accuracy <= STATIONARY_MAX_ACCURACY_M) within the radius of its ANCHOR (its
 *    first point; never the previous point, so slow drift cannot chain). A point whose accuracy circle overlaps the radius still counts
 *    as inside, but never beyond 2x the radius.
 *  - Departure needs confirmation: ONE point outside followed by a point back inside is an outlier (kept in the raw data, left out of
 *    the cleaned path); two consecutive points outside end the episode.
 *  - A gap longer than STATIONARY_MAX_GAP_MIN between consecutive points is UNKNOWN time (never stationary, never travel) and ends an
 *    episode. Episode time = first to last observed point (never extended to "now" or across a gap).
 *  - Travel = time between consecutive observations that are not both inside one episode and not a gap.
 *  - Intervals never overlap; their sum = first to last observed point.
 */

export type TPoint = { lat: number; lng: number; accuracy: number; capturedAt: Date };
export type Episode = {
  id: string; seq: number;
  center: { lat: number; lng: number }; anchor: { lat: number; lng: number };
  from: Date; to: Date; durationMs: number; points: number; outliers: number;
  accuracyM: { min: number; max: number }; radiusM: number; maxSpreadM: number;
};
export type Interval =
  | { kind: 'STATIONARY'; from: Date; to: Date; durationMs: number; episodeId: string }
  | { kind: 'TRAVEL'; from: Date; to: Date; durationMs: number; startAt: { lat: number; lng: number }; endAt: { lat: number; lng: number }; distanceM: number; points: number; legs: { toAt: Date; m: number }[] }
  | { kind: 'UNKNOWN'; from: Date; to: Date; durationMs: number; reason: 'GPS_GAP' | 'NO_GPS_AFTER_START' | 'NO_GPS_BEFORE_END' };

type Item = { kind: 'P'; p: TPoint } | { kind: 'E'; members: TPoint[]; anchor: TPoint; outliers: number };

export function timelineOf(raw: TPoint[], opts: { sessionId: string; startedAt?: Date | null; endedAt?: Date | null; radiusM?: number }) {
  // The session's own radius (tracking config version); default = STATIONARY_RADIUS_M (unchanged for older sessions).
  const radius = opts.radiusM ?? env.STATIONARY_RADIUS_M;
  const maxAcc = env.STATIONARY_MAX_ACCURACY_M;
  const maxGap = env.STATIONARY_MAX_GAP_MIN * 60_000;
  const pts = [...raw].sort((a, b) => +a.capturedAt - +b.capturedAt);
  const reliable = (p: TPoint) => p.accuracy <= maxAcc;
  const inside = (anchor: TPoint, p: TPoint) => { const d = metres(anchor, p); return d <= radius || (d - Math.min(p.accuracy, radius) <= radius && d <= 2 * radius); };

  const items: Item[] = [];
  let ep: Extract<Item, { kind: 'E' }> | null = null;
  let pending: TPoint | null = null; // one point outside the open episode, waiting for confirmation
  let last: TPoint | null = null; // last point taken into account (for gaps)
  const closeEpisode = () => {
    if (ep) {
      if (ep.members.length < 2) { items.pop(); items.push({ kind: 'P', p: ep.members[0]! }); }
      ep = null;
    }
  };
  const flushPending = () => { if (pending) { items.push({ kind: 'P', p: pending }); pending = null; } };
  for (const p of pts) {
    if (last && +p.capturedAt - +last.capturedAt > maxGap) { closeEpisode(); flushPending(); }
    last = p;
    if (ep) {
      if (inside(ep.anchor, p)) {
        if (pending) { ep.outliers++; pending = null; } // the single outside point was noise
        if (reliable(p)) ep.members.push(p);
        continue;
      }
      if (!pending) { pending = p; continue; }
      // Second consecutive point outside: confirmed departure.
      closeEpisode();
      const first = pending; pending = null;
      items.push({ kind: 'P', p: first });
    }
    // No open episode: start one when this point and the previous travel point are reliable and within the radius.
    const prevItem = items[items.length - 1];
    const prev = prevItem?.kind === 'P' ? prevItem.p : null;
    if (prev && reliable(prev) && reliable(p) && +p.capturedAt - +prev.capturedAt <= maxGap && metres(prev, p) <= radius) {
      items.pop();
      ep = { kind: 'E', members: [prev, p], anchor: prev, outliers: 0 };
      items.push(ep);
    } else {
      items.push({ kind: 'P', p });
    }
  }
  closeEpisode();
  flushPending(); // an unconfirmed last point is kept as a travel point (it may be a real departure)

  // Episodes and the cleaned path (episode members drawn at the episode centre, with their real times).
  const episodes: Episode[] = [];
  const path: { at: Date; lat: number; lng: number; accuracy: number; episodeId: string | null }[] = [];
  for (const it of items) {
    if (it.kind === 'P') { path.push({ at: it.p.capturedAt, lat: it.p.lat, lng: it.p.lng, accuracy: it.p.accuracy, episodeId: null }); continue; }
    const m = it.members;
    const center = { lat: m.reduce((n, x) => n + x.lat, 0) / m.length, lng: m.reduce((n, x) => n + x.lng, 0) / m.length };
    const id = `${opts.sessionId}:st:${+m[0]!.capturedAt}`;
    episodes.push({
      id, seq: episodes.length + 1, center, anchor: { lat: it.anchor.lat, lng: it.anchor.lng },
      from: m[0]!.capturedAt, to: m[m.length - 1]!.capturedAt, durationMs: +m[m.length - 1]!.capturedAt - +m[0]!.capturedAt,
      points: m.length, outliers: it.outliers,
      accuracyM: { min: Math.min(...m.map((x) => x.accuracy)), max: Math.max(...m.map((x) => x.accuracy)) },
      radiusM: radius, maxSpreadM: Math.round(Math.max(...m.map((x) => metres(it.anchor, x)))),
    });
    for (const x of m) path.push({ at: x.capturedAt, lat: center.lat, lng: center.lng, accuracy: x.accuracy, episodeId: id });
  }

  // Intervals over the cleaned path: inside one episode = STATIONARY, gap = UNKNOWN, otherwise TRAVEL (merged into runs).
  const intervals: Interval[] = [];
  const firstAt = path[0]?.at ?? null;
  const lastAt = path[path.length - 1]?.at ?? null;
  if (opts.startedAt && firstAt && +firstAt - +opts.startedAt > maxGap) intervals.push({ kind: 'UNKNOWN', from: opts.startedAt, to: firstAt, durationMs: +firstAt - +opts.startedAt, reason: 'NO_GPS_AFTER_START' });
  let travel: Extract<Interval, { kind: 'TRAVEL' }> | null = null;
  const endTravel = () => { if (travel) { intervals.push(travel); travel = null; } };
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1]!, b = path[i]!;
    const dt = +b.at - +a.at;
    if (dt > maxGap) { endTravel(); intervals.push({ kind: 'UNKNOWN', from: a.at, to: b.at, durationMs: dt, reason: 'GPS_GAP' }); continue; }
    if (a.episodeId && a.episodeId === b.episodeId) {
      endTravel();
      const prev = intervals[intervals.length - 1];
      if (prev?.kind === 'STATIONARY' && prev.episodeId === a.episodeId) { prev.to = b.at; prev.durationMs = +prev.to - +prev.from; }
      else intervals.push({ kind: 'STATIONARY', from: a.at, to: b.at, durationMs: dt, episodeId: a.episodeId });
      continue;
    }
    const m = metres(a, b);
    if (!travel) travel = { kind: 'TRAVEL', from: a.at, to: b.at, durationMs: 0, startAt: { lat: a.lat, lng: a.lng }, endAt: { lat: b.lat, lng: b.lng }, distanceM: 0, points: 1, legs: [] };
    travel.to = b.at; travel.durationMs = +travel.to - +travel.from; travel.endAt = { lat: b.lat, lng: b.lng };
    travel.distanceM += m; travel.points++; travel.legs.push({ toAt: b.at, m: Math.round(m) });
  }
  endTravel();
  if (opts.endedAt && lastAt && +opts.endedAt - +lastAt > maxGap) intervals.push({ kind: 'UNKNOWN', from: lastAt, to: opts.endedAt, durationMs: +opts.endedAt - +lastAt, reason: 'NO_GPS_BEFORE_END' });
  for (const iv of intervals) if (iv.kind === 'TRAVEL') iv.distanceM = Math.round(iv.distanceM);

  const sum = (k: Interval['kind']) => intervals.filter((x) => x.kind === k).reduce((n, x) => n + x.durationMs, 0);
  return {
    rules: { radiusM: radius, maxAccuracyM: maxAcc, maxGapMin: env.STATIONARY_MAX_GAP_MIN, exitConfirmation: 2 },
    episodes, intervals,
    path: path.map((x) => ({ at: x.at, lat: x.lat, lng: x.lng, accuracy: x.accuracy, episodeId: x.episodeId })),
    summary: {
      travelMs: sum('TRAVEL'), stationaryMs: sum('STATIONARY'), unknownMs: sum('UNKNOWN'),
      travelDistanceM: intervals.reduce((n, x) => n + (x.kind === 'TRAVEL' ? x.distanceM : 0), 0),
      episodes: episodes.length, outliers: episodes.reduce((n, e) => n + e.outliers, 0),
      observedFrom: firstAt, observedTo: lastAt,
    },
    note: 'Derived from recorded GPS samples (every 10 minutes): arrival and departure happen somewhere between samples. Stationary is a location classification only; it does not mean the person was not working. Unknown time is never counted as stationary or travel.',
  };
}
