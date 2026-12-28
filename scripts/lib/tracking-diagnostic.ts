import crypto from 'node:crypto';

/**
 * Pure analysis for the READ-ONLY tracking diagnostic (scripts/tracking-diagnostic.ts). No database, no network, no env access here.
 *
 * Source of truth (checked in src/modules/project-lifecycle/lifecycle.model.ts, 2026-12-25):
 *   - LocationFix.source          START | PERIODIC | END | ON_DEMAND
 *   - LocationFix.captureReason   SCHEDULED | REFINED | RESUMED | ON_DEMAND | AUTO_END_FINAL | STAY_UPDATE   (STAY_UPDATE is NOT a source:
 *     it is a PERIODIC fix with captureReason STAY_UPDATE)
 *   - LocationFix.captureMode     INTERVAL | MOTION | null (older app)
 *   - ProjectWorkSession.trackingConfigVersion  null/1 = v1, 2 = v2
 * Coordinates never enter this module's output: rows carry only `coordOk` (a boolean computed in the query).
 */

export type FixRow = {
  eventId: string;
  capturedAt: Date;
  receivedAt?: Date | null;
  source: string;
  captureReason?: string | null;
  captureMode?: string | null;
  motionState?: string | null;
  via?: string | null;
  verification?: string | null;
  accuracy?: number | null;
  coordOk: boolean;
  mock?: boolean | null;
};

export type SessionRow = {
  id: string;
  user: string;
  startedAt: Date;
  endedAt?: Date | null;
  endKind?: string | null;
  trackingConfigVersion?: number | null;
  captureMode?: string | null;
  grantCaptureMode?: string | null;
  heartbeats?: number;
};

export type FixClass = 'START' | 'END' | 'ON_DEMAND' | 'AUTO_END_FINAL' | 'STAY_UPDATE' | 'MOVING_PERIODIC';

/** STAY_UPDATE and ON_DEMAND / AUTO_END_FINAL readings are never ordinary moving points. */
export function classify(f: Pick<FixRow, 'source' | 'captureReason'>): FixClass {
  if (f.source === 'START') return 'START';
  if (f.source === 'END') return 'END';
  if (f.source === 'ON_DEMAND' || f.captureReason === 'ON_DEMAND') return 'ON_DEMAND';
  if (f.captureReason === 'STAY_UPDATE') return 'STAY_UPDATE';
  if (f.captureReason === 'AUTO_END_FINAL') return 'AUTO_END_FINAL';
  return 'MOVING_PERIODIC';
}

export const GAP_MS = 30 * 60_000; // same interruption rule as the road route / web map

/** Anonymised, stable-within-one-run reference. The salt is random per run unless the caller passes one; it is never printed. */
export function makeAnonymiser(salt = crypto.randomBytes(16).toString('hex')) {
  const ref = (prefix: string, id: string) => `${prefix}-${crypto.createHmac('sha256', salt).update(id).digest('hex').slice(0, 8)}`;
  return { session: (id: string) => ref('S', id), user: (id: string) => ref('U', id) };
}

const round = (n: number, d = 1) => Math.round(n * 10 ** d) / 10 ** d;

export function quantile(sorted: number[], q: number) {
  if (!sorted.length) return null;
  const i = (sorted.length - 1) * q;
  const lo = Math.floor(i), hi = Math.ceil(i);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (i - lo);
}

export const INTERVAL_BUCKETS = [
  ['<=45s', 45_000], ['<=2m', 120_000], ['<=5m', 300_000], ['<=15m', 900_000], ['<=30m', GAP_MS], ['>30m', Infinity],
] as const;

export function intervalStats(times: number[]) {
  const t = [...times].sort((a, b) => a - b);
  const deltas: number[] = [];
  for (let i = 1; i < t.length; i++) deltas.push((t[i]! - t[i - 1]!) / 1000);
  const sorted = [...deltas].sort((a, b) => a - b);
  const buckets: Record<string, number> = Object.fromEntries(INTERVAL_BUCKETS.map(([k]) => [k, 0]));
  for (const d of deltas) for (const [k, lim] of INTERVAL_BUCKETS) if (d * 1000 <= lim) { buckets[k]!++; break; }
  const avg = deltas.length ? deltas.reduce((a, b) => a + b, 0) / deltas.length : null;
  return {
    points: t.length,
    intervals: deltas.length,
    minS: sorted.length ? round(sorted[0]!) : null,
    medianS: sorted.length ? round(quantile(sorted, 0.5)!) : null,
    avgS: avg === null ? null : round(avg),
    p90S: sorted.length ? round(quantile(sorted, 0.9)!) : null,
    maxS: sorted.length ? round(sorted[sorted.length - 1]!) : null,
    gapsOver30m: deltas.filter((d) => d * 1000 > GAP_MS).length,
    buckets,
  };
}

const count = <T>(xs: T[], key: (x: T) => string | null | undefined) => {
  const m: Record<string, number> = {};
  for (const x of xs) { const k = key(x) ?? 'null'; m[k] = (m[k] ?? 0) + 1; }
  return m;
};

export type CadenceVerdict = 'MOTION_30S' | 'INTERVAL_10MIN' | 'MIXED' | 'TOO_FEW_POINTS';

/** Cadence of the MOVING points only, judged from timestamps (median), never from the configured constants. */
export function cadenceOf(medianS: number | null, intervals: number): CadenceVerdict {
  if (medianS === null || intervals < 5) return 'TOO_FEW_POINTS';
  if (medianS <= 90) return 'MOTION_30S';
  if (medianS >= 480 && medianS <= 780) return 'INTERVAL_10MIN';
  return 'MIXED';
}

export function analyseSession(s: SessionRow, fixes: FixRow[], anon: ReturnType<typeof makeAnonymiser>) {
  const issues: string[] = [];
  const rows = [...fixes].sort((a, b) => +a.capturedAt - +b.capturedAt);

  const seen = new Set<string>();
  let duplicateEventIds = 0;
  for (const f of rows) { if (seen.has(f.eventId)) duplicateEventIds++; seen.add(f.eventId); }
  const sameTime = new Map<number, number>();
  for (const f of rows) sameTime.set(+f.capturedAt, (sameTime.get(+f.capturedAt) ?? 0) + 1);
  const duplicateTimestamps = [...sameTime.values()].filter((n) => n > 1).reduce((a, n) => a + n - 1, 0);

  const cls = rows.map((f) => ({ f, c: classify(f) }));
  const moving = cls.filter((x) => x.c === 'MOVING_PERIODIC').map((x) => x.f);
  const stay = cls.filter((x) => x.c === 'STAY_UPDATE').map((x) => x.f);
  // What the current backend would feed into routeOf: every accepted fix (STAY_UPDATE is NOT filtered there). Approximation: OTHER_DEVICE dropped.
  const routeInput = rows.filter((f) => f.verification !== 'OTHER_DEVICE');

  const movingStats = intervalStats(moving.map((f) => +f.capturedAt));
  const stayStats = intervalStats(stay.map((f) => +f.capturedAt));
  const routeInputStats = intervalStats(routeInput.map((f) => +f.capturedAt));
  const cadence = cadenceOf(movingStats.medianS, movingStats.intervals);

  const accs = rows.map((f) => f.accuracy).filter((a): a is number => typeof a === 'number' && Number.isFinite(a));
  const accSorted = [...accs].sort((a, b) => a - b);
  const accBuckets = { '<=10m': 0, '<=25m': 0, '<=50m': 0, '<=100m': 0, '<=200m': 0, '>200m': 0 };
  for (const a of accs) accBuckets[a <= 10 ? '<=10m' : a <= 25 ? '<=25m' : a <= 50 ? '<=50m' : a <= 100 ? '<=100m' : a <= 200 ? '<=200m' : '>200m']++;

  const latencies = rows.filter((f) => f.receivedAt).map((f) => (+f.receivedAt! - +f.capturedAt) / 1000).filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  let outOfOrderArrivals = 0;
  const byReceipt = rows.filter((f) => f.receivedAt).sort((a, b) => +a.receivedAt! - +b.receivedAt!);
  for (let i = 1; i < byReceipt.length; i++) if (+byReceipt[i]!.capturedAt < +byReceipt[i - 1]!.capturedAt) outOfOrderArrivals++;

  const invalidCoords = rows.filter((f) => !f.coordOk).length;
  const mockCount = rows.filter((f) => f.mock === true).length;
  const durationS = s.endedAt ? (+s.endedAt - +s.startedAt) / 1000 : null;
  // Informational only: what a perfect 30 s cadence would have given. Real expectation depends on stops and on the phone's mode.
  const expectedIf30s = durationS === null ? null : Math.floor(durationS / 30);

  const v = s.trackingConfigVersion === 2 ? 2 : 1;
  if (v === 2 && stay.length === 0 && (durationS ?? 0) > 20 * 60) issues.push('V2_NO_STAY_UPDATE_IN_LONG_SESSION');
  if (cadence === 'INTERVAL_10MIN') issues.push('MOVING_CADENCE_IS_10_MIN');
  if (movingStats.gapsOver30m) issues.push('MOVING_GAPS_OVER_30M');
  if (stay.length && routeInput.length > moving.length) issues.push('STAY_UPDATE_PRESENT_IN_ROUTE_INPUT');
  if (s.captureMode && s.grantCaptureMode && s.captureMode !== s.grantCaptureMode) issues.push('PHONE_MODE_DIFFERS_FROM_GRANT_MODE');
  if (s.grantCaptureMode === 'MOTION' && cadence === 'INTERVAL_10MIN') issues.push('GRANT_MOTION_BUT_CADENCE_10_MIN');
  if (v === 2 && s.grantCaptureMode !== 'MOTION') issues.push('V2_WITHOUT_MOTION_GRANT');
  if (duplicateEventIds) issues.push('DUPLICATE_EVENT_IDS');
  if (invalidCoords) issues.push('INVALID_COORDINATES');
  if (mockCount) issues.push('MOCK_LOCATION_FLAGGED');
  if (accs.length && (quantile(accSorted, 0.5) ?? 0) > 50) issues.push('MEDIAN_ACCURACY_OVER_50M');
  if (rows.length === 0) issues.push('NO_FIXES');

  return {
    session: anon.session(s.id),
    user: anon.user(s.user),
    startedAt: s.startedAt.toISOString(),
    endedAt: s.endedAt ? s.endedAt.toISOString() : null,
    durationMin: durationS === null ? null : round(durationS / 60),
    endKind: s.endKind ?? null,
    trackingConfigVersion: v,
    sessionCaptureMode: s.captureMode ?? null,
    grantCaptureMode: s.grantCaptureMode ?? null,
    fixesTotal: rows.length,
    bySource: count(rows, (f) => f.source),
    byClass: count(cls, (x) => x.c),
    byCaptureReason: count(rows, (f) => f.captureReason),
    byFixCaptureMode: count(rows, (f) => f.captureMode),
    byMotionState: count(rows, (f) => f.motionState),
    byVia: count(rows, (f) => f.via),
    byVerification: count(rows, (f) => f.verification),
    heartbeats: s.heartbeats ?? null,
    moving: movingStats,
    stayUpdate: stayStats,
    routeInputApprox: routeInputStats,
    cadence,
    expectedMovingIf30sCadence: expectedIf30s,
    accuracy: { count: accs.length, medianM: accs.length ? round(quantile(accSorted, 0.5)!) : null, p90M: accs.length ? round(quantile(accSorted, 0.9)!) : null, buckets: accBuckets },
    upload: { medianLatencyS: latencies.length ? round(quantile(latencies, 0.5)!) : null, p90LatencyS: latencies.length ? round(quantile(latencies, 0.9)!) : null, maxLatencyS: latencies.length ? round(latencies[latencies.length - 1]!) : null, outOfOrderArrivals },
    quality: { duplicateEventIds, duplicateTimestamps, invalidCoords, mockCount },
    issues,
  };
}

export type SessionReport = ReturnType<typeof analyseSession>;

export function summarise(reports: SessionReport[]) {
  const tally = (key: (r: SessionReport) => string) => count(reports, key);
  const issueCounts: Record<string, number> = {};
  for (const r of reports) for (const i of r.issues) issueCounts[i] = (issueCounts[i] ?? 0) + 1;
  return {
    sessions: reports.length,
    byConfigVersion: tally((r) => `v${r.trackingConfigVersion}`),
    byGrantCaptureMode: tally((r) => r.grantCaptureMode ?? 'null'),
    bySessionCaptureMode: tally((r) => r.sessionCaptureMode ?? 'null'),
    byCadence: tally((r) => r.cadence),
    fixesTotal: reports.reduce((a, r) => a + r.fixesTotal, 0),
    movingTotal: reports.reduce((a, r) => a + (r.byClass.MOVING_PERIODIC ?? 0), 0),
    stayUpdateTotal: reports.reduce((a, r) => a + (r.byClass.STAY_UPDATE ?? 0), 0),
    issueCounts,
  };
}

/* ------------------------------------------------ read-only guard ------------------------------------------------ */

export const ALLOWED_COLLECTIONS = new Set(['locationfixes', 'projectworksessions', 'trackingheartbeats']);
const WRITE_STAGES = new Set(['$out', '$merge']);
const WRITE_ACTIONS = new Set(['insert', 'update', 'remove', 'createCollection', 'dropCollection', 'dropDatabase', 'createIndex', 'dropIndex', 'renameCollectionSameDB', 'collMod', 'anyAction']);

/** Throws if the pipeline could write (an $out / $merge stage anywhere, including nested pipelines). */
export function assertReadOnlyPipeline(p: unknown): void {
  const walk = (x: unknown) => {
    if (Array.isArray(x)) return x.forEach(walk);
    if (x && typeof x === 'object') for (const [k, v] of Object.entries(x)) { if (WRITE_STAGES.has(k)) throw new Error(`Refusing pipeline stage ${k}`); walk(v); }
  };
  walk(p);
}

/** True when a connectionStatus privilege list grants any write action on the database. */
export function hasWritePrivileges(privileges: { actions?: string[] }[] | undefined): boolean {
  return (privileges ?? []).some((p) => (p.actions ?? []).some((a) => WRITE_ACTIONS.has(a)));
}

/** The ONLY database handle the script uses: find + aggregate on three allow-listed collections. No insert/update/delete/drop exist on it. */
export type RawCollection = { find(q: object, o?: object): { toArray(): Promise<unknown[]> }; aggregate(p: object[]): { toArray(): Promise<unknown[]> } };
export function readOnlyDb(raw: { collection(name: string): RawCollection }) {
  const get = (name: string) => {
    if (!ALLOWED_COLLECTIONS.has(name)) throw new Error(`Collection ${name} is not allowed`);
    return raw.collection(name);
  };
  return Object.freeze({
    find: (name: string, q: object, o?: object) => get(name).find(q, o).toArray(),
    aggregate: (name: string, p: object[]) => { assertReadOnlyPipeline(p); return get(name).aggregate(p).toArray(); },
  });
}
export type ReadOnlyDb = ReturnType<typeof readOnlyDb>;

/* ------------------------------------------------ run ------------------------------------------------ */

export type DiagOptions = { from: Date; to: Date; sessionId?: string; userId?: string; maxSessions?: number; salt?: string };

/** Reads sessions started in [from, to) and their fixes through a read-only handle. Output is aggregate + anonymised only. */
export async function runDiagnostic(db: ReadOnlyDb, o: DiagOptions, oidOf: (s: string) => unknown) {
  const max = o.maxSessions ?? 200;
  const q: Record<string, unknown> = { startedAt: { $gte: o.from, $lt: o.to } };
  if (o.sessionId) q._id = oidOf(o.sessionId);
  if (o.userId) q.assignee = oidOf(o.userId);
  const raw = (await db.aggregate('projectworksessions', [
    { $match: q }, { $sort: { startedAt: 1 } }, { $limit: max },
    { $project: { assignee: 1, startedAt: 1, endedAt: 1, endKind: 1, trackingConfigVersion: 1, 'tracking.captureMode': 1, 'tracking.grantCaptureMode': 1 } },
  ])) as { _id: unknown; assignee: unknown; startedAt: Date; endedAt?: Date | null; endKind?: string | null; trackingConfigVersion?: number | null; tracking?: { captureMode?: string; grantCaptureMode?: string } }[];
  const anon = makeAnonymiser(o.salt);
  const ids = raw.map((s) => s._id);
  const reports: SessionReport[] = [];
  if (ids.length) {
    // Coordinates are reduced to a boolean inside the query: they never reach this process.
    const fixes = (await db.aggregate('locationfixes', [
      { $match: { sessions: { $in: ids } } },
      { $project: { sessions: 1, eventId: 1, capturedAt: 1, receivedAt: 1, source: 1, captureReason: 1, captureMode: 1, motionState: 1, via: 1, verification: 1, accuracy: 1, mock: 1,
        coordOk: { $and: [{ $isNumber: '$lat' }, { $isNumber: '$lng' }, { $lte: [{ $abs: '$lat' }, 90] }, { $lte: [{ $abs: '$lng' }, 180] }, { $not: [{ $and: [{ $eq: ['$lat', 0] }, { $eq: ['$lng', 0] }] }] }] } } },
    ])) as (FixRow & { sessions: unknown[] })[];
    const hb = (await db.aggregate('trackingheartbeats', [{ $match: { sessions: { $in: ids } } }, { $unwind: '$sessions' }, { $match: { sessions: { $in: ids } } }, { $group: { _id: '$sessions', n: { $sum: 1 } } }])) as { _id: unknown; n: number }[];
    const hbOf = new Map(hb.map((h) => [String(h._id), h.n]));
    const bySession = new Map<string, FixRow[]>();
    for (const f of fixes) for (const sid of f.sessions) { const k = String(sid); if (ids.some((i) => String(i) === k)) (bySession.get(k) ?? bySession.set(k, []).get(k)!).push(f); }
    for (const s of raw) {
      const sid = String(s._id);
      reports.push(analyseSession({ id: sid, user: String(s.assignee), startedAt: s.startedAt, endedAt: s.endedAt ?? null, endKind: s.endKind ?? null, trackingConfigVersion: s.trackingConfigVersion ?? null, captureMode: s.tracking?.captureMode ?? null, grantCaptureMode: s.tracking?.grantCaptureMode ?? null, heartbeats: hbOf.get(sid) ?? 0 }, bySession.get(sid) ?? [], anon));
    }
  }
  return { range: { from: o.from.toISOString(), to: o.to.toISOString() }, truncatedAtMaxSessions: raw.length >= max, summary: summarise(reports), sessions: reports };
}
