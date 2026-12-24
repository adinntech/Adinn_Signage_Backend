import type { Types } from 'mongoose';
import { env } from '../../config/env';
import { User } from '../users/user.model';
import { Vendor } from '../vendors/vendor.model';
import { LocationFix } from './lifecycle.model';
import { ROAD_GAP_MS, SUPPORT_MAX_ACCURACY_M } from './road-route';
import { metres, routeOf } from './tracking.service';
import { trustedFixes, type TrustSession } from './trusted';

/**
 * Project-level recce travel distance + session analytics (read only; derived on every request from the stored readings, never stored).
 *
 * Recorded GPS distance of a session = sum of straight legs between CONSECUTIVE accepted points of that session only:
 *  - accepted = the existing rules, unchanged: trusted phone only (`trustedFixes`), then `routeOf` (invalid / accuracy over
 *    ROUTE_MAX_ACCURACY_M / duplicate time / speed jump are dropped), always in capture order (late offline readings fall into place);
 *  - a leg longer in time than 30 minutes (the same GPS-gap rule as the map) is a GAP: not counted, never joined;
 *  - a leg is SPARSE when it is longer than TRACKING_ROAD_SPARSE_GAP_SECONDS or TRACKING_ROAD_SPARSE_STRAIGHT_M (the road-route rule): it is
 *    counted as recorded (straight-line) distance but makes the figure LOW confidence; nothing is multiplied or inferred;
 *  - accuracy (user decision 2026-12-23): both ends <= 20 m = high-confidence leg; <= 50 m = accepted leg; an end over 50 m (and up to the
 *    existing 200 m accept limit) = LOW-ACCURACY leg: NOT counted, counted separately, the figure becomes PARTIAL. Points over 200 m are
 *    already dropped by `routeOf` (existing rule). Excluding a leg never joins its neighbours: only CONSECUTIVE accepted points form a leg.
 * Because it is recomputed from the stored readings each time, a late offline upload, a duplicate or a reading of another phone can
 * never be counted twice and needs no invalidation. Road-estimated distance is NOT available here: road answers are not stored
 * (they exist only on the map after an explicit "Load Road Route"), so it is reported as unavailable, never as 0.
 */
/** Both ends at most this accurate = high-confidence leg (user decision 2026-12-23). */
export const HIGH_ACCURACY_M = 20;
export type Availability = 'MEASURED' | 'PARTIAL' | 'SINGLE_POINT' | 'NO_GPS';
export type Confidence = 'DENSE' | 'MIXED' | 'SPARSE' | 'NONE';
type Fix = { lat: number; lng: number; accuracy: number; capturedAt: Date; sessions: Types.ObjectId[]; deviceId?: string | null; verification?: string | null; source?: string; eventId?: string };

export function measure(points: { lat: number; lng: number; accuracy: number; capturedAt: Date }[]) {
  let recordedM = 0, legs = 0, sparseLegs = 0, gaps = 0, lowAccuracyLegs = 0, highAccuracyLegs = 0;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!, b = points[i]!;
    const dt = +b.capturedAt - +a.capturedAt;
    if (dt > ROAD_GAP_MS) { gaps++; continue; }
    if (!(a.accuracy <= SUPPORT_MAX_ACCURACY_M) || !(b.accuracy <= SUPPORT_MAX_ACCURACY_M)) { lowAccuracyLegs++; continue; } // excluded, never bridged
    const m = metres(a, b);
    legs++;
    recordedM += m;
    if (a.accuracy <= HIGH_ACCURACY_M && b.accuracy <= HIGH_ACCURACY_M) highAccuracyLegs++;
    if (dt > env.TRACKING_ROAD_SPARSE_GAP_SECONDS * 1000 || m > env.TRACKING_ROAD_SPARSE_STRAIGHT_M) sparseLegs++;
  }
  const availability: Availability = points.length === 0 ? 'NO_GPS' : points.length === 1 ? 'SINGLE_POINT' : gaps > 0 || lowAccuracyLegs > 0 || legs === 0 ? 'PARTIAL' : 'MEASURED';
  const confidence: Confidence = legs === 0 ? 'NONE' : sparseLegs === 0 ? 'DENSE' : sparseLegs === legs ? 'SPARSE' : 'MIXED';
  // Unavailable (null) is never shown as 0 km: a distance exists only with at least one measured leg.
  return { recordedM: legs ? Math.round(recordedM) : null, legs, sparseLegs, gaps, lowAccuracyLegs, highAccuracyLegs, availability, confidence };
}

/** Per-session measurement for a list of sessions: ONE readings query for all of them (no N+1). */
export async function sessionDistances(list: (TrustSession & { _id: Types.ObjectId })[]) {
  const out = new Map<string, ReturnType<typeof measure> & { points: number; excluded: number }>();
  if (!list.length) return out;
  const fixes = (await LocationFix.find({ sessions: { $in: list.map((s) => s._id) }, source: { $ne: 'ON_DEMAND' } })
    .select('lat lng accuracy capturedAt sessions deviceId verification source eventId').sort({ capturedAt: 1 }).lean()) as unknown as Fix[];
  const bySession = new Map<string, Fix[]>();
  for (const f of fixes) for (const sid of f.sessions) { const k = String(sid); (bySession.get(k) ?? bySession.set(k, []).get(k)!).push(f); }
  for (const s of list) {
    const own = bySession.get(String(s._id)) ?? [];
    const trusted = trustedFixes(s, own as never).fixes as unknown as Fix[];
    const r = routeOf(trusted);
    out.set(String(s._id), { ...measure(r.points), points: r.points.length, excluded: own.length - r.points.length });
  }
  return out;
}

type Sess = TrustSession & { _id: Types.ObjectId; assignee: Types.ObjectId; channel: string; startedAt: Date; endedAt?: Date | null; endKind?: string | null; tracking?: { health?: string; lastFixAt?: Date | null } | null };
export const MAX_ANALYTICS_SESSIONS = 1000;
/** Existing endKind values, each shown on its own: END = Manual, COMPLETE_END = Complete & End, AUTO_END = Auto, FORCE_END = Force. */
const endGroup = (k: string | null | undefined) => (k === 'AUTO_END' ? 'AUTO' : k === 'FORCE_END' ? 'FORCE' : k === 'COMPLETE_END' ? 'COMPLETE' : 'MANUAL');

/** The analytics answer for sessions already matched (project scope + page filters) by the caller. No coordinates are returned. */
export async function analyticsOf(sessions: Sess[], now: Date) {
  const truncated = sessions.length > MAX_ANALYTICS_SESSIONS;
  const list = sessions.slice(0, MAX_ANALYTICS_SESSIONS);
  const dist = await sessionDistances(list);
  const users = await User.find({ _id: { $in: [...new Set(list.map((s) => String(s.assignee)))] } }).select('name role vendorId email emailIsPlaceholder').lean();
  const userById = new Map(users.map((u) => [String(u._id), u]));
  const vendorIds = [...new Set(users.map((u) => (u.vendorId ? String(u.vendorId) : null)).filter((x): x is string => !!x))];
  const vendorName = new Map((await Vendor.find({ _id: { $in: vendorIds } }).select('name').lean()).map((v) => [String(v._id), v.name as string]));

  const row = (s: Sess) => {
    const d = dist.get(String(s._id))!;
    return {
      id: String(s._id), ref: String(s._id).slice(-6).toUpperCase(), status: s.endedAt ? 'ENDED' : 'ACTIVE', endKind: s.endKind ?? null, endGroup: s.endedAt ? endGroup(s.endKind) : null,
      startedAt: s.startedAt, endedAt: s.endedAt ?? null, durationMs: Math.max(0, (s.endedAt ? +s.endedAt : +now) - +s.startedAt),
      recordedM: d.recordedM, roadEstimatedM: null as number | null, points: d.points, excluded: d.excluded, legs: d.legs, sparseLegs: d.sparseLegs, gaps: d.gaps,
      lowAccuracyLegs: d.lowAccuracyLegs, highAccuracyLegs: d.highAccuracyLegs, confidence: d.confidence, availability: d.availability,
      health: s.endedAt ? 'STOPPED' : (s.tracking?.health ?? 'UNKNOWN'), lastFixAt: s.tracking?.lastFixAt ?? null,
    };
  };
  type Row = ReturnType<typeof row>;
  const totals = (rows: Row[]) => ({
    recordedM: rows.some((r) => r.recordedM !== null) ? rows.reduce((n, r) => n + (r.recordedM ?? 0), 0) : null,
    sessions: rows.length, active: rows.filter((r) => r.status === 'ACTIVE').length, ended: rows.filter((r) => r.status === 'ENDED').length,
    withoutDistance: rows.filter((r) => r.recordedM === null).length, sparseLegs: rows.reduce((n, r) => n + r.sparseLegs, 0), gaps: rows.reduce((n, r) => n + r.gaps, 0), lowAccuracyLegs: rows.reduce((n, r) => n + r.lowAccuracyLegs, 0),
  });
  // Person = the login (stable user id), never a display name.
  const persons = new Map<string, { id: string; name: string; type: 'IN_HOUSE' | 'VENDOR'; login: string | null; vendorId: string | null; vendorName: string | null; rows: Row[] }>();
  for (const s of list) {
    const id = String(s.assignee);
    const u = userById.get(id);
    const p = persons.get(id) ?? { id, name: u?.name ?? 'Unknown', type: s.channel === 'VENDOR' ? 'VENDOR' : 'IN_HOUSE', login: u && !u.emailIsPlaceholder ? u.email : null,
      vendorId: u?.vendorId ? String(u.vendorId) : null, vendorName: u?.vendorId ? (vendorName.get(String(u.vendorId)) ?? null) : null, rows: [] };
    p.rows.push(row(s));
    persons.set(id, p);
  }
  const personOut = (p: typeof persons extends Map<string, infer V> ? V : never) => ({ id: p.id, name: p.name, type: p.type, login: p.login, vendorId: p.vendorId, vendorName: p.vendorName, ...totals(p.rows), sessionsList: p.rows });
  const all = [...persons.values()];
  const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);
  const inHouse = all.filter((p) => p.type === 'IN_HOUSE').sort(byName).map(personOut);
  const vendorPeople = all.filter((p) => p.type === 'VENDOR').sort(byName).map(personOut);
  const vendors = new Map<string, { vendorId: string | null; name: string; logins: typeof vendorPeople }>();
  for (const p of vendorPeople) {
    const k = p.vendorId ?? 'none';
    const v = vendors.get(k) ?? { vendorId: p.vendorId, name: p.vendorName ?? 'Vendor not recorded', logins: [] };
    v.logins.push(p);
    vendors.set(k, v);
  }
  const vendorOut = [...vendors.values()].sort(byName).map((v) => ({ ...v, ...totals(v.logins.flatMap((l) => l.sessionsList)) }));
  const rows = all.flatMap((p) => p.rows);
  const ended = rows.filter((r) => r.status === 'ENDED');
  const activePersons = all.filter((p) => p.rows.some((r) => r.status === 'ACTIVE'));
  return {
    generatedAt: now, truncated, maxSessions: MAX_ANALYTICS_SESSIONS,
    rules: { gapMinutes: ROAD_GAP_MS / 60_000, sparseSeconds: env.TRACKING_ROAD_SPARSE_GAP_SECONDS, sparseMetres: env.TRACKING_ROAD_SPARSE_STRAIGHT_M, maxAccuracyM: env.ROUTE_MAX_ACCURACY_M, lowAccuracyM: SUPPORT_MAX_ACCURACY_M, highAccuracyM: HIGH_ACCURACY_M,
      roadEstimate: 'Road-estimated distance is not stored; it is shown only on the map after Load Road Route.' },
    summary: {
      recordedM: totals(rows).recordedM, inHouseM: totals(rows.filter((r) => inHouse.some((p) => p.sessionsList.includes(r)))).recordedM, vendorM: totals(vendorPeople.flatMap((p) => p.sessionsList)).recordedM,
      sessionsWithoutDistance: rows.filter((r) => r.recordedM === null).length, sparseLegs: totals(rows).sparseLegs, gaps: totals(rows).gaps, lowAccuracyLegs: totals(rows).lowAccuracyLegs, partialSessions: rows.filter((r) => r.availability === 'PARTIAL').length,
      activePersons: activePersons.length, activeInHouse: activePersons.filter((p) => p.type === 'IN_HOUSE').length, activeVendor: activePersons.filter((p) => p.type === 'VENDOR').length,
      activeSessions: rows.filter((r) => r.status === 'ACTIVE').length,
      ended: ended.length, endedManual: ended.filter((r) => r.endGroup === 'MANUAL').length, endedAuto: ended.filter((r) => r.endGroup === 'AUTO').length, endedForce: ended.filter((r) => r.endGroup === 'FORCE').length, endedComplete: ended.filter((r) => r.endGroup === 'COMPLETE').length,
      endedInHouse: ended.filter((r) => inHouse.some((p) => p.sessionsList.includes(r))).length, endedVendor: ended.filter((r) => vendorPeople.some((p) => p.sessionsList.includes(r))).length,
      total: sessions.length, totalInHouse: inHouse.reduce((n, p) => n + p.sessions, 0), totalVendor: vendorPeople.reduce((n, p) => n + p.sessions, 0),
    },
    inHouse, vendors: vendorOut,
  };
}
