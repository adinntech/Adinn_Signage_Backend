import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import type { Express } from 'express';

// Estimated road route between recorded tracking points. The road service is MOCKED here (setRoadProviderForTests): these tests
// prove the planning, plausibility, gap, cache, failure and access rules, not a real Google Routes answer.

let mongod: MongoMemoryServer;
let app: Express;
let disconnectDb: () => Promise<unknown>;
let root: string;
const tokens: Record<string, string> = {};
const uid: Record<string, string> = {};
const as = (r: string) => ({ Authorization: `Bearer ${tokens[r]}` });
const api = () => request(app);
let clientId = '';
let counter = 0;
const contact = { name: 'Suresh Kumar', email: 'suresh@client.example', phone: '9876543210' };
type Leg = { distanceM: number; path: [number, number][] } | null;
let calls = 0;
let modes: string[] = [];
let mode: 'ok' | 'far' | 'fail' = 'ok';
let envRef: Record<string, unknown>;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'signage-road-'));
  process.env.NODE_ENV = 'test';
  process.env.SHOP_CONTACT_VERIFICATION = 'false';
  process.env.PROJECT_LIFECYCLE = 'true';
  process.env.MONGODB_URI = mongod.getUri();
  process.env.JWT_ACCESS_SECRET = 'test-secret-test-secret-test-secret-123';
  process.env.STORAGE_TYPE = 'local';
  process.env.LOCAL_UPLOAD_PATH = root;
  process.env.ROUTING_URL = '';
  process.env.GEOCODER_URL = '';
  const db = await import('../src/config/db');
  disconnectDb = db.disconnectDb;
  await db.connectDb();
  envRef = (await import('../src/config/env')).env as unknown as Record<string, unknown>;
  const { setRoadProviderForTests } = await import('../src/modules/project-lifecycle/road-route');
  const { metres } = await import('../src/modules/project-lifecycle/tracking.service');
  setRoadProviderForTests(async (w, m) => {
    calls++; modes.push(m);
    if (mode === 'fail') throw new Error('Road service answered 429 RESOURCE_EXHAUSTED');
    return w.slice(1).map((b, i): Leg => {
      const a = w[i]!;
      const straight = metres(a, b);
      return { distanceM: mode === 'far' ? straight * 10 + 5000 : straight * 1.3, path: [[a.lat, a.lng], [(a.lat + b.lat) / 2, a.lng + 0.001], [b.lat, b.lng]] };
    });
  });
  const { User } = await import('../src/modules/users/user.model');
  const { hashPassword } = await import('../src/modules/auth/auth.service');
  app = (await import('../src/app')).createApp();
  for (const [key, role] of [['BD', 'BD'], ['OPS', 'OPERATIONS'], ['EXEC', 'RECCE_EXECUTIVE'], ['FIN', 'FINANCE'], ['CS', 'CLIENT_SERVICING']] as const) {
    const u = await User.create({ name: key, email: `${key.toLowerCase()}@t.com`, role, passwordHash: await hashPassword('Passw0rd!x') });
    uid[key] = String(u._id);
    tokens[key] = (await api().post('/api/v1/auth/login').send({ email: `${key.toLowerCase()}@t.com`, password: 'Passw0rd!x' })).body.data.accessToken;
  }
  clientId = (await api().post('/api/v1/clients').set(as('BD')).send({ name: 'Road Client', code: 'ROD' })).body.data._id;
}, 120_000);
afterAll(async () => {
  const { setRoadProviderForTests } = await import('../src/modules/project-lifecycle/road-route');
  setRoadProviderForTests(null);
  await disconnectDb();
  await mongod.stop();
  fs.rmSync(root, { recursive: true, force: true });
});

let seq = 0;
const k = () => `road-key-${Date.now()}-${++seq}`;
async function sessionWithFixes(bike: [number, number] | null = [-1, 90]) {
  counter++;
  const projectId = (await api().post('/api/v1/projects').set(as('BD')).send({ clientId, campaign: `Road ${counter}`, status: 'DRAFT', requirementType: 'SHOP_DETAILS', expectedShops: 1, startDate: '2026-11-01', targetDate: '2026-12-01', district: 'Madurai', contacts: [contact] })).body.data._id as string;
  await api().post(`/api/v1/projects/${projectId}/assign`).set(as('BD')).send({ assigneeId: uid.OPS });
  const { Site } = await import('../src/modules/sites/site.model');
  await Site.create([{ project: projectId, seq: 1, scenario: 'MEASUREMENT_REQUIRED', siteCode: `RD${counter}-S1`, shopName: `R${counter}`, dealerName: 'D', district: 'Madurai', mobile: `98433${String(10000 + counter)}`, lat: 9.9, lng: 78.1, channel: 'IN_HOUSE', assignedTo: uid.EXEC, assignedToAt: new Date() }]);
  expect((await api().post(`/api/v1/recce/projects/${projectId}/lifecycle/start`).set(as('EXEC')).send({ idempotencyKey: k(), gps: { lat: 9.9, lng: 78.1, accuracy: 10 } })).status).toBe(200);
  const sid = (await api().get(`/api/v1/recce/projects/${projectId}/lifecycle`).set(as('EXEC'))).body.data.activeSession.id as string;
  const { LocationFix, ProjectWorkSession } = await import('../src/modules/project-lifecycle/lifecycle.model');
  const s = await ProjectWorkSession.findById(sid).lean();
  const t0 = +s!.startedAt;
  // The same rider is used for every test session at the same real time: forget earlier journeys so each case is independent.
  await (await import('../src/modules/travel/travel.model')).BikeJourney.collection.deleteMany({});
  // Test data shaping: recorded points after the Start fix. B -> C is GPS jitter (stationary), C -> D is a 45 min gap.
  const pts = [[10, 9.905], [20, 9.90501], [65, 9.92], [75, 9.925]] as const;
  await LocationFix.insertMany(pts.map(([m, lat], i) => ({ eventId: `rr-${counter}-${i}`, user: uid.EXEC, capturedAt: new Date(t0 + m * 60_000), receivedAt: new Date(t0 + m * 60_000), lat, lng: 78.1, accuracy: 12, source: 'PERIODIC', sessions: [sid], projects: [projectId] })));
  // Confirmed bike journey (odometer evidence), minutes relative to Start. Raw insert: the evidence files are not what is under test.
  if (bike) {
    const { BikeJourney } = await import('../src/modules/travel/travel.model');
    const { Types } = await import('mongoose');
    const ev = (m: number) => ({ kmHundredths: 1000, capturedAt: new Date(t0 + m * 60_000), receivedAt: new Date(t0 + m * 60_000), gps: { lat: 9.9, lng: 78.1, accuracy: 10, fixAt: new Date(t0 + m * 60_000) }, flags: [] });
    await BikeJourney.collection.insertOne({ record: new Types.ObjectId(), project: new Types.ObjectId(projectId), user: new Types.ObjectId(uid.EXEC), session: new Types.ObjectId(sid), kind: 'PROJECT', seq: counter, status: 'CLOSED', start: ev(bike[0]), end: ev(bike[1]), startKey: `jk-${counter}`, endKey: `je-${counter}`, flags: [], superseded: [], rev: 0 });
  }
  return { projectId, sid };
}
/** Test data only: the shaped fixes lie after a just-started session, so end the session after them. */
async function endLater(sid: string) {
  const { ProjectWorkSession } = await import('../src/modules/project-lifecycle/lifecycle.model');
  await ProjectWorkSession.updateOne({ _id: sid }, { $set: { endedAt: new Date(Date.now() + 3 * 3_600_000) } });
}
async function declare(projectId: string, sid: string, m: string) {
  const { TravelRecord } = await import('../src/modules/travel/travel.model');
  const { Types } = await import('mongoose');
  await TravelRecord.collection.insertOne({ project: new Types.ObjectId(projectId), user: new Types.ObjectId(uid.EXEC), mode: m, sessions: [{ session: new Types.ObjectId(sid), mode: m }] });
}
const road = (u: string, p: string, s: string) => api().get(`/api/v1/recce-review/tracking/projects/${p}/sessions/${s}/road-route`).set(as(u));

describe('estimated road route (mocked road service)', () => {
  it('is OFF by default: no request is sent and the web keeps the raw GPS view', async () => {
    const { projectId, sid } = await sessionWithFixes();
    calls = 0;
    const r = await road('OPS', projectId, sid);
    expect(r.status).toBe(200);
    expect(r.body.data.enabled).toBe(false);
    expect(r.body.data.segments).toEqual([]);
    expect(calls).toBe(0);
  });

  it('ON: road legs between recorded points inside a bike journey, stationary jitter and gaps never routed, fixes unchanged, nothing cached', async () => {
    envRef.TRACKING_ROAD_ROUTE = 'GOOGLE';
    envRef.GOOGLE_MAPS_API_KEY = 'test-key-not-real';
    mode = 'ok';
    try {
      const { projectId, sid } = await sessionWithFixes();
      const { LocationFix } = await import('../src/modules/project-lifecycle/lifecycle.model');
      const before = JSON.stringify(await LocationFix.find({ sessions: sid }).sort({ capturedAt: 1 }).select('lat lng capturedAt').lean());
      calls = 0;
      const r = await road('OPS', projectId, sid);
      expect(r.status).toBe(200);
      const d = r.body.data;
      expect(d.enabled).toBe(true);
      expect(d.modeAssumed).toBe(false);
      expect(d.travelMode).toBe('PER_SEGMENT');
      expect(modes.every((m) => m === 'TWO_WHEELER')).toBe(true);
      expect(d.bikeJourneys).toBe(1);
      expect(JSON.stringify(d)).not.toContain('test-key-not-real');
      expect(d.segments.map((x: { kind: string }) => x.kind)).toEqual(['ROAD', 'STATIONARY', 'ROAD']);
      expect(d.gaps.length).toBe(1);
      expect(calls).toBe(2); // two windows: Start -> B, and D -> E (the gap and the jitter cut the run)
      const roads = d.segments.filter((x: { kind: string }) => x.kind === 'ROAD');
      expect(roads.every((x: { path: unknown[] }) => x.path.length === 3)).toBe(true);
      expect(d.roadDistanceM).toBe(roads.reduce((n: number, x: { roadM: number }) => n + x.roadM, 0));
      expect(d.coverage).toMatchObject({ road: 2, unresolved: 0, stationary: 1 });
      // Recorded evidence untouched, no fix added.
      expect(JSON.stringify(await LocationFix.find({ sessions: sid }).sort({ capturedAt: 1 }).select('lat lng capturedAt').lean())).toBe(before);
      // Same data again: route geometry is NOT cached by the server (Google terms), the request is sent again and counted.
      await road('OPS', projectId, sid);
      expect(calls).toBe(4);
      expect(d.usage.requests).toBeGreaterThanOrEqual(2);
    } finally { envRef.TRACKING_ROAD_ROUTE = 'OFF'; envRef.GOOGLE_MAPS_API_KEY = ''; }
  });

  it('an implausible road leg stays UNRESOLVED (straight line, labelled), never counted as road distance', async () => {
    envRef.TRACKING_ROAD_ROUTE = 'GOOGLE'; envRef.GOOGLE_MAPS_API_KEY = 'test-key-not-real'; mode = 'far';
    try {
      const { projectId, sid } = await sessionWithFixes();
      const d = (await road('OPS', projectId, sid)).body.data;
      expect(d.segments.filter((x: { kind: string }) => x.kind === 'UNRESOLVED').every((x: { reason: string }) => x.reason === 'IMPLAUSIBLE')).toBe(true);
      expect(d.coverage.road).toBe(0);
      expect(d.roadDistanceM).toBe(0);
    } finally { envRef.TRACKING_ROAD_ROUTE = 'OFF'; envRef.GOOGLE_MAPS_API_KEY = ''; mode = 'ok'; }
  });

  it('a service failure (quota) is reported, stops further requests and is not cached', async () => {
    envRef.TRACKING_ROAD_ROUTE = 'GOOGLE'; envRef.GOOGLE_MAPS_API_KEY = 'test-key-not-real'; mode = 'fail';
    try {
      const { projectId, sid } = await sessionWithFixes();
      calls = 0;
      const d = (await road('OPS', projectId, sid)).body.data;
      expect(d.issue).toContain('429');
      expect(calls).toBe(1); // stopped after the first failure
      expect(d.segments.filter((x: { kind: string }) => x.kind !== 'STATIONARY').every((x: { kind: string; reason: string }) => x.kind === 'UNRESOLVED' && x.reason === 'SERVICE_FAILED')).toBe(true);
      await road('OPS', projectId, sid);
      expect(calls).toBe(2); // not cached: the next open tries again
    } finally { envRef.TRACKING_ROAD_ROUTE = 'OFF'; envRef.GOOGLE_MAPS_API_KEY = ''; mode = 'ok'; }
  });

  it('explicit public transport and the historical Without Bike: DRIVE road estimate, basis PUBLIC_TRANSPORT_ESTIMATE, never bike evidence', async () => {
    envRef.TRACKING_ROAD_ROUTE = 'GOOGLE'; envRef.GOOGLE_MAPS_API_KEY = 'test-key-not-real'; mode = 'ok';
    try {
      for (const m of ['PUBLIC_TRANSPORT', 'WITHOUT_BIKE']) {
        const { projectId, sid } = await sessionWithFixes(null);
        await endLater(sid); await declare(projectId, sid, m); // a completed (historical) session
        calls = 0; modes = [];
        const d = (await road('OPS', projectId, sid)).body.data;
        expect(calls).toBe(2);
        expect(modes.every((x) => x === 'DRIVE')).toBe(true);
        expect(d.bikeBasis).toBe('PUBLIC_TRANSPORT_ESTIMATE');
        expect(d.coverage.roadByBasis).toMatchObject({ PUBLIC_TRANSPORT_ESTIMATE: 2, JOURNEY: 0, ASSUMED: 0 });
        expect(d.segments.filter((x: { kind: string }) => x.kind === 'ROAD').every((x: { basis: string; mode: string }) => x.basis === 'PUBLIC_TRANSPORT_ESTIMATE' && x.mode === 'DRIVE')).toBe(true);
        expect(d.coverage.roadSharePercent).toBe(100);
        const { BikeJourney } = await import('../src/modules/travel/travel.model');
        expect(await BikeJourney.countDocuments({})).toBe(0);
      }
    } finally { envRef.TRACKING_ROAD_ROUTE = 'OFF'; envRef.GOOGLE_MAPS_API_KEY = ''; }
  });

  it('travel mode genuinely unknown (legacy / vendor: no record, no journey): routed as TWO_WHEELER, every road segment labelled ASSUMED', async () => {
    envRef.TRACKING_ROAD_ROUTE = 'GOOGLE'; envRef.GOOGLE_MAPS_API_KEY = 'test-key-not-real'; mode = 'ok';
    try {
      const { projectId, sid } = await sessionWithFixes(null);
      await endLater(sid);
      calls = 0; modes = [];
      const d = (await road('OPS', projectId, sid)).body.data;
      expect(d.bikeBasis).toBe('ASSUMED');
      expect(calls).toBe(2);
      expect(modes.every((m) => m === 'TWO_WHEELER')).toBe(true);
      expect(d.coverage.roadByBasis).toEqual({ JOURNEY: 0, DECLARED_MODE: 0, ASSUMED: 2, PUBLIC_TRANSPORT_ESTIMATE: 0 });
      expect(d.segments.filter((x: { kind: string }) => x.kind === 'ROAD').every((x: { basis: string }) => x.basis === 'ASSUMED')).toBe(true);
      const { BikeJourney } = await import('../src/modules/travel/travel.model');
      expect(await BikeJourney.countDocuments({})).toBe(0); // no fake journey was created
    } finally { envRef.TRACKING_ROAD_ROUTE = 'OFF'; envRef.GOOGLE_MAPS_API_KEY = ''; }
  });

  it('declared bike mode without journey evidence (older session): routed as TWO_WHEELER, labelled DECLARED_MODE, odometer data untouched', async () => {
    envRef.TRACKING_ROAD_ROUTE = 'GOOGLE'; envRef.GOOGLE_MAPS_API_KEY = 'test-key-not-real'; mode = 'ok';
    try {
      const { projectId, sid } = await sessionWithFixes(null);
      const { BikeJourney } = await import('../src/modules/travel/travel.model');
      await declare(projectId, sid, 'WITH_BIKE'); await endLater(sid);
      calls = 0; modes = [];
      const d = (await road('OPS', projectId, sid)).body.data;
      expect(d.bikeBasis).toBe('DECLARED_MODE');
      expect(calls).toBe(2);
      expect(modes.every((m) => m === 'TWO_WHEELER')).toBe(true);
      expect(await BikeJourney.countDocuments({})).toBe(0); // no travel evidence was created or changed
    } finally { envRef.TRACKING_ROAD_ROUTE = 'OFF'; envRef.GOOGLE_MAPS_API_KEY = ''; }
  });

  it('Both mode split by interval: the bike journey is TWO_WHEELER, the other road interval is DRIVE', async () => {
    envRef.TRACKING_ROAD_ROUTE = 'GOOGLE'; envRef.GOOGLE_MAPS_API_KEY = 'test-key-not-real'; mode = 'ok';
    try {
      const { projectId, sid } = await sessionWithFixes([-1, 30]); // journey ends before the 65 -> 75 min pair
      await endLater(sid); await declare(projectId, sid, 'BOTH');
      calls = 0; modes = [];
      const d = (await road('OPS', projectId, sid)).body.data;
      expect(calls).toBe(2);
      expect(modes).toEqual(['TWO_WHEELER', 'DRIVE']);
      expect(d.segments.map((x: { kind: string; basis: string | null }) => `${x.kind}:${x.basis ?? ''}`)).toEqual(['ROAD:JOURNEY', 'STATIONARY:', 'ROAD:PUBLIC_TRANSPORT_ESTIMATE']);
      expect(d.gaps.length).toBe(1); // the 45 minute gap is never routed
    } finally { envRef.TRACKING_ROAD_ROUTE = 'OFF'; envRef.GOOGLE_MAPS_API_KEY = ''; }
  });

  it('daily request budget: once reached no further request is sent and the GPS stays as recorded', async () => {
    envRef.TRACKING_ROAD_ROUTE = 'GOOGLE'; envRef.GOOGLE_MAPS_API_KEY = 'test-key-not-real'; mode = 'ok';
    const before = envRef.TRACKING_ROAD_ROUTE_DAILY_BUDGET;
    const { resetRoadUsageForTests } = await import('../src/modules/project-lifecycle/road-route');
    try {
      resetRoadUsageForTests();
      envRef.TRACKING_ROAD_ROUTE_DAILY_BUDGET = 1;
      const { projectId, sid } = await sessionWithFixes();
      calls = 0;
      const d = (await road('OPS', projectId, sid)).body.data;
      expect(calls).toBe(1);
      expect(d.issue).toBe('DAILY_BUDGET_REACHED');
      expect(d.segments.filter((x: { kind: string }) => x.kind === 'ROAD').length).toBe(1);
    } finally { envRef.TRACKING_ROAD_ROUTE_DAILY_BUDGET = before; resetRoadUsageForTests(); envRef.TRACKING_ROAD_ROUTE = 'OFF'; envRef.GOOGLE_MAPS_API_KEY = ''; }
  });

  it('route API carries the derived timeline (additive): jitter = one stay, the gap = unknown, raw points unchanged', async () => {
    const { projectId, sid } = await sessionWithFixes();
    const r = await api().get(`/api/v1/recce-review/tracking/projects/${projectId}/sessions/${sid}/route`).set(as('OPS'));
    expect(r.status).toBe(200);
    const a = r.body.data.analysis;
    expect(r.body.data.points.length).toBe(5); // raw accepted points still served as before
    expect(a.episodes).toHaveLength(1); // B + C (jitter) = one stay
    expect(a.intervals.map((i: { kind: string }) => i.kind)).toEqual(['TRAVEL', 'STATIONARY', 'UNKNOWN', 'TRAVEL']);
    expect(a.summary.travelMs + a.summary.stationaryMs + a.summary.unknownMs).toBe(+new Date(a.summary.observedTo) - +new Date(a.summary.observedFrom));
    expect((await api().get(`/api/v1/recce-review/tracking/projects/${projectId}/overall-route`).set(as('OPS'))).body.data.sessions[0].analysis.episodes).toHaveLength(1);
  });

  it('day scope over the API: only that IST day is routed, the plan is a dry run, no day = whole session, recorded fixes unchanged', async () => {
    envRef.TRACKING_ROAD_ROUTE = 'GOOGLE'; envRef.GOOGLE_MAPS_API_KEY = 'test-key-not-real'; mode = 'ok';
    try {
      const { projectId, sid } = await sessionWithFixes(null);
      const { LocationFix, ProjectWorkSession } = await import('../src/modules/project-lifecycle/lifecycle.model');
      // Test data only: the same 5 recorded points placed around IST midnight (Start 23:40, then 23:50, 00:00, 00:45, 00:55).
      const t0 = Date.parse('2026-12-10T23:40:00+05:30');
      const ids = (await LocationFix.find({ sessions: sid }).sort({ capturedAt: 1 }).select('_id').lean()).map((x) => x._id);
      for (const [i, m] of [0, 10, 20, 65, 75].entries()) await LocationFix.collection.updateOne({ _id: ids[i]! }, { $set: { capturedAt: new Date(t0 + m * 60_000) } });
      await ProjectWorkSession.collection.updateOne({ _id: (await ProjectWorkSession.findById(sid).select('_id').lean())!._id }, { $set: { startedAt: new Date(t0), endedAt: new Date(t0 + 2 * 3_600_000) } });
      const before = JSON.stringify(await LocationFix.find({ sessions: sid }).sort({ capturedAt: 1 }).lean());
      const url = `/api/v1/recce-review/tracking/projects/${projectId}/sessions/${sid}/road-route`;
      calls = 0;
      const plan = (await api().get(`${url}/plan?day=2026-12-11`).set(as('OPS'))).body.data;
      expect(plan).toMatchObject({ enabled: true, day: '2026-12-11', eligible: 1, stationary: 1, gaps: 1, windows: 1, upperBound: 1 });
      expect(calls).toBe(0);
      const d11 = (await api().get(`${url}?day=2026-12-11`).set(as('OPS'))).body.data;
      expect(calls).toBe(1);
      expect(d11.day).toBe('2026-12-11');
      expect(d11.segments.map((x: { kind: string }) => x.kind)).toEqual(['STATIONARY', 'ROAD']); // idle pair ending 00:00 + the last ride
      expect(d11.gaps).toHaveLength(1);
      expect(d11.coverage).toMatchObject({ road: 1, unresolved: 0, stationary: 1, requests: 1, notRequested: 0 });
      const d10 = (await api().get(`${url}?day=2026-12-10`).set(as('OPS'))).body.data;
      const all = (await api().get(url).set(as('OPS'))).body.data;
      expect(all.day).toBeNull();
      expect(all.segments).toEqual([...d10.segments, ...d11.segments]);
      calls = 0;
      expect((await api().get(`${url}?day=2026-12-01`).set(as('OPS'))).body.data.segments).toEqual([]);
      expect(calls).toBe(0);
      expect(JSON.stringify(await LocationFix.find({ sessions: sid }).sort({ capturedAt: 1 }).lean())).toBe(before);
    } finally { envRef.TRACKING_ROAD_ROUTE = 'OFF'; envRef.GOOGLE_MAPS_API_KEY = ''; }
  });

  it('malformed or unauthorized day requests never reach the road service', async () => {
    envRef.TRACKING_ROAD_ROUTE = 'GOOGLE'; envRef.GOOGLE_MAPS_API_KEY = 'test-key-not-real'; mode = 'ok';
    try {
      const { projectId, sid } = await sessionWithFixes();
      const other = await sessionWithFixes();
      calls = 0;
      for (const suffix of ['', '/plan']) {
        const url = (p: string) => `/api/v1/recce-review/tracking/projects/${p}/sessions/${sid}/road-route${suffix}`;
        for (const q of ['day=2026-02-30', 'day=15-12-2026', 'day=2026-12-15T00:00:00Z', 'day=', 'day=2026-12-15&day=2026-12-14', 'date=2026-12-15']) expect((await api().get(`${url(projectId)}?${q}`).set(as('OPS'))).status).toBe(422);
        for (const u of ['EXEC', 'FIN']) expect((await api().get(`${url(projectId)}?day=2026-12-15`).set(as(u))).status).toBe(403);
        expect((await api().get(`${url(projectId)}?day=2026-12-15`)).status).toBe(401);
        expect((await api().get(`${url(other.projectId)}?day=2026-12-15`).set(as('OPS'))).status).toBe(404);
      }
      expect(calls).toBe(0);
    } finally { envRef.TRACKING_ROAD_ROUTE = 'OFF'; envRef.GOOGLE_MAPS_API_KEY = ''; }
  });

  it('access: field and finance users refused, another project id refused, no key in the answer', async () => {
    const a = await sessionWithFixes();
    const b = await sessionWithFixes();
    expect((await road('EXEC', a.projectId, a.sid)).status).toBe(403);
    expect((await road('FIN', a.projectId, a.sid)).status).toBe(403);
    expect((await api().get(`/api/v1/recce-review/tracking/projects/${a.projectId}/sessions/${a.sid}/road-route`)).status).toBe(401);
    expect((await road('OPS', b.projectId, a.sid)).status).toBe(404);
    const ok = await road('CS', a.projectId, a.sid);
    expect(ok.status).toBe(200);
    expect(JSON.stringify(ok.body)).not.toContain('test-key');
  });
});
