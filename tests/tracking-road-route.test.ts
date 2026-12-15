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
  setRoadProviderForTests(async (w) => {
    calls++;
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
async function sessionWithFixes() {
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
  // Test data shaping: recorded points after the Start fix. B -> C is GPS jitter (stationary), C -> D is a 45 min gap.
  const pts = [[10, 9.905], [20, 9.90501], [65, 9.92], [75, 9.925]] as const;
  await LocationFix.insertMany(pts.map(([m, lat], i) => ({ eventId: `rr-${counter}-${i}`, user: uid.EXEC, capturedAt: new Date(t0 + m * 60_000), receivedAt: new Date(t0 + m * 60_000), lat, lng: 78.1, accuracy: 12, source: 'PERIODIC', sessions: [sid], projects: [projectId] })));
  return { projectId, sid };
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

  it('ON: road legs between recorded points, stationary jitter and gaps never routed, fixes unchanged, answer cached', async () => {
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
      expect(d.modeAssumed).toBe(true);
      expect(d.segments.map((x: { kind: string }) => x.kind)).toEqual(['ROAD', 'STATIONARY', 'ROAD']);
      expect(d.gaps.length).toBe(1);
      expect(calls).toBe(2); // two windows: Start -> B, and D -> E (the gap and the jitter cut the run)
      const roads = d.segments.filter((x: { kind: string }) => x.kind === 'ROAD');
      expect(roads.every((x: { path: unknown[] }) => x.path.length === 3)).toBe(true);
      expect(d.roadDistanceM).toBe(roads.reduce((n: number, x: { roadM: number }) => n + x.roadM, 0));
      expect(d.coverage).toMatchObject({ road: 2, unresolved: 0, stationary: 1 });
      // Recorded evidence untouched, no fix added.
      expect(JSON.stringify(await LocationFix.find({ sessions: sid }).sort({ capturedAt: 1 }).select('lat lng capturedAt').lean())).toBe(before);
      // Same data again: served from the cache, no new request.
      await road('OPS', projectId, sid);
      expect(calls).toBe(2);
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
