import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import type { Express } from 'express';

// Saved Estimated Road Route (persistence + reuse of the progressive Load). The road service is MOCKED (setRoadProviderForTests, or the MOCK provider)
// and global fetch is replaced by a function that fails the test if anything tries the network: no real Google request is possible.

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
let mode: 'ok' | 'detour' | 'fail' | 'slow' = 'ok';
let envRef: Record<string, unknown>;
let rr: typeof import('../src/modules/project-lifecycle/road-route');
const netCalls: string[] = [];
let release: (() => void) | null = null;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'signage-estsave-'));
  process.env.NODE_ENV = 'test';
  process.env.SHOP_CONTACT_VERIFICATION = 'false';
  process.env.PROJECT_LIFECYCLE = 'true';
  process.env.MONGODB_URI = mongod.getUri();
  process.env.JWT_ACCESS_SECRET = 'test-secret-test-secret-test-secret-123';
  process.env.STORAGE_TYPE = 'local';
  process.env.LOCAL_UPLOAD_PATH = root;
  process.env.ROUTING_URL = '';
  process.env.GEOCODER_URL = '';
  // Any network call from the road code is a test failure (recorded, then refused).
  vi.stubGlobal('fetch', async (u: unknown) => { netCalls.push(String(u)); throw new Error('network is not allowed in this test'); });
  const db = await import('../src/config/db');
  disconnectDb = db.disconnectDb;
  await db.connectDb();
  envRef = (await import('../src/config/env')).env as unknown as Record<string, unknown>;
  rr = await import('../src/modules/project-lifecycle/road-route');
  const { metres } = await import('../src/modules/project-lifecycle/tracking.service');
  rr.setRoadProviderForTests(async (w) => {
    calls++;
    if (mode === 'slow') await new Promise<void>((r) => { release = r; });
    if (mode === 'fail') throw new Error('Road service answered 503 UNAVAILABLE');
    return w.slice(1).map((b, i): Leg => {
      const a = w[i]!;
      const s = metres(a, b);
      return { distanceM: mode === 'detour' ? s * 2.9 : s * 1.1, path: [[a.lat, a.lng], [(a.lat + b.lat) / 2, (a.lng + b.lng) / 2], [b.lat, b.lng]] };
    });
  });
  const { User } = await import('../src/modules/users/user.model');
  const { hashPassword } = await import('../src/modules/auth/auth.service');
  app = (await import('../src/app')).createApp();
  for (const [key, role] of [['BD', 'BD'], ['OPS', 'OPERATIONS'], ['COORD', 'RECCE_COORDINATOR'], ['EXEC', 'RECCE_EXECUTIVE'], ['FIN', 'FINANCE'], ['CS', 'CLIENT_SERVICING']] as const) {
    const u = await User.create({ name: key, email: `${key.toLowerCase()}@c.com`, role, passwordHash: await hashPassword('Passw0rd!x') });
    uid[key] = String(u._id);
    tokens[key] = (await api().post('/api/v1/auth/login').send({ email: `${key.toLowerCase()}@c.com`, password: 'Passw0rd!x' })).body.data.accessToken;
  }
  clientId = (await api().post('/api/v1/clients').set(as('BD')).send({ name: 'Saved Route Client', code: 'ESR' })).body.data._id;
}, 120_000);
afterAll(async () => {
  rr.setRoadProviderForTests(null);
  vi.unstubAllGlobals();
  await disconnectDb();
  await mongod.stop();
  fs.rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  calls = 0; mode = 'ok';
  envRef.TRACKING_ROAD_ROUTE = 'GOOGLE'; envRef.GOOGLE_MAPS_API_KEY = 'test-key-not-real';
  envRef.TRACKING_ROAD_ROUTE_DAILY_BUDGET = 300; envRef.TRACKING_ROAD_ROUTE_MAX_REQUESTS = 20; envRef.TRACKING_ROAD_ROUTE_RETRY_DELAY_MS = 0;
  rr.resetRoadUsageForTests();
});

let seq = 0;
const k = () => `est-key-${Date.now()}-${++seq}`;
const p = (lat: number, lng: number, at: number, accuracy = 15) => ({ lat, lng, capturedAt: new Date(at), accuracy });

/**
 * Test data: an active session with `n` moving points after the Start fix, `stepS` seconds apart, ~`stepM` metres north each.
 * Point times lie in the past so a range up to "now" covers them.
 */
async function movingSession(n: number, stepS = 30, stepM = 220, opts: { accuracy?: number; accuracyOf?: (i: number) => number; ended?: boolean; extra?: Record<string, unknown> } = {}) {
  counter++;
  const projectId = (await api().post('/api/v1/projects').set(as('BD')).send({ clientId, campaign: `Confirm ${counter}`, status: 'DRAFT', requirementType: 'SHOP_DETAILS', expectedShops: 1, startDate: '2026-11-01', targetDate: '2026-12-01', district: 'Madurai', contacts: [contact] })).body.data._id as string;
  await api().post(`/api/v1/projects/${projectId}/assign`).set(as('BD')).send({ assigneeId: uid.OPS });
  const { Site } = await import('../src/modules/sites/site.model');
  await Site.create([{ project: projectId, seq: 1, scenario: 'MEASUREMENT_REQUIRED', siteCode: `CF${counter}-S1`, shopName: `C${counter}`, dealerName: 'D', district: 'Madurai', mobile: `98444${String(10000 + counter)}`, lat: 9.9, lng: 78.1, channel: 'IN_HOUSE', assignedTo: uid.EXEC, assignedToAt: new Date() }]);
  expect((await api().post(`/api/v1/recce/projects/${projectId}/lifecycle/start`).set(as('EXEC')).send({ idempotencyKey: k(), gps: { lat: 9.9, lng: 78.1, accuracy: 10 } })).status).toBe(200);
  const sid = (await api().get(`/api/v1/recce/projects/${projectId}/lifecycle`).set(as('EXEC'))).body.data.activeSession.id as string;
  const { LocationFix, ProjectWorkSession } = await import('../src/modules/project-lifecycle/lifecycle.model');
  // Test data shaping: move the session start (and its Start fix) back in time so every shaped point is in the past.
  const t0 = Date.now() - (n + 2) * stepS * 1000 - 60_000;
  await ProjectWorkSession.updateOne({ _id: sid }, { $set: { startedAt: new Date(t0) } });
  await LocationFix.updateMany({ sessions: sid, source: 'START' }, { $set: { capturedAt: new Date(t0), receivedAt: new Date(t0) } });
  const deg = stepM / 111_320;
  const rows = Array.from({ length: n }, (_, i) => ({ eventId: `cf-${counter}-${i}`, user: uid.EXEC, capturedAt: new Date(t0 + (i + 1) * stepS * 1000), receivedAt: new Date(t0 + (i + 1) * stepS * 1000), lat: 9.9 + (i + 1) * deg, lng: 78.1, accuracy: opts.accuracyOf ? opts.accuracyOf(i) : opts.accuracy ?? 15, source: 'PERIODIC', sessions: [sid], projects: [projectId], ...(opts.extra ?? {}) }));
  await LocationFix.insertMany(rows);
  if (opts.ended) await ProjectWorkSession.updateOne({ _id: sid }, { $set: { endedAt: new Date(Date.now() + 60_000) } });
  return { projectId, sid, t0 };
}
const wide = () => ({ fromAt: new Date(Date.now() - 24 * 3_600_000).toISOString(), toAt: new Date(Date.now() + 3_600_000).toISOString() });
const load = (u: string, projectId: string, sid: string, q: Record<string, string> = { confirmed: '1', ...wide() }) =>
  api().get(`/api/v1/recce-review/tracking/projects/${projectId}/sessions/${sid}/road-route`).query(q).set(as(u));
type Seg = { segmentId: string; fromAt: string; toAt: string; kind: string; routeClass: string | null; support: string | null; reason: string | null; path: unknown; cached?: boolean };


const saved = (u: string, projectId: string, sid: string, day?: string) =>
  api().get(`/api/v1/recce-review/tracking/projects/${projectId}/sessions/${sid}/road-route/saved`).query(day ? { day } : {}).set(as(u));
const db = async () => (await import('../src/modules/project-lifecycle/estimated-route.model')).EstimatedRouteSegment;

describe('saved estimated road route', () => {
  it('first Load generates + saves; second Load and the saved read make zero provider calls', async () => {
    const { projectId, sid } = await movingSession(6, 30, 220, { ended: true });
    const first = await load('OPS', projectId, sid);
    expect(first.status).toBe(200);
    const firstCalls = calls;
    expect(firstCalls).toBeGreaterThan(0);
    expect(first.body.data.persistence.status).toBe('GENERATED');
    expect(first.body.data.persistence.newlySaved).toBeGreaterThan(0);
    const M = await db();
    const docs = await M.find({ session: sid }).lean();
    expect(docs.length).toBe(first.body.data.persistence.newlySaved);
    for (const d of docs) {
      expect(Array.isArray(d.path) && d.path.every((p: unknown) => Array.isArray(p) && (p as number[]).length === 2)).toBe(true);
      expect(typeof (d as Record<string, unknown>).polyline).toBe('undefined');
      expect(+d.expiresAt - +d.generatedAt).toBe(30 * 24 * 3600_000);
      expect(d.routeType).toBe('ESTIMATED');
      expect(String(d.person)).toBe(uid.EXEC);
    }
    calls = 0;
    const second = await load('CS', projectId, sid);
    expect(calls).toBe(0);
    expect(second.body.data.persistence).toMatchObject({ status: 'SAVED', loadedFromCache: true });
    expect(second.body.data.segments.filter((x: { saved?: boolean }) => x.saved).length).toBe(docs.length);
    const r = await saved('OPS', projectId, sid);
    expect(r.status).toBe(200);
    expect(calls).toBe(0);
    expect(r.body.data.persistence.status).toBe('SAVED');
    expect(r.body.data.segments.length).toBe(docs.length);
    expect(r.body.data.segments[0].path.length).toBeGreaterThan(1);
    expect(netCalls).toEqual([]);
  });

  it('two concurrent Loads make one provider call set (database claim)', async () => {
    const { projectId, sid } = await movingSession(6, 30, 220, { ended: true });
    mode = 'slow';
    const a = load('OPS', projectId, sid).then((x) => x); // supertest starts only when then() is called
    const b = load('CS', projectId, sid).then((x) => x);
    for (let i = 0; i < 500 && !release; i++) await new Promise((r) => setTimeout(r, 20));
    const firstCall = calls;
    expect(firstCall).toBe(1);
    mode = 'ok';
    release!(); release = null;
    const [ra, rb] = await Promise.all([a, b]);
    expect(ra.status).toBe(200); expect(rb.status).toBe(200);
    const total = calls;
    // A single uncontended load of the same shape for comparison.
    const { projectId: p2, sid: s2 } = await movingSession(6, 30, 220, { ended: true });
    calls = 0;
    await load('OPS', p2, s2);
    expect(total).toBe(calls);
    const roads = (x: { body: { data: { segments: { kind: string }[] } } }) => x.body.data.segments.filter((s) => s.kind === 'ROAD').length;
    expect(roads(rb)).toBe(roads(ra));
  });

  it('claim is exclusive across workers; an expired lease is taken over', async () => {
    const svc = await import('../src/modules/project-lifecycle/estimated-route.service');
    const key = `test-claim-${Date.now()}`;
    const o1 = await svc.claimBuild(key);
    expect(o1).toBeTruthy();
    expect(await svc.claimBuild(key)).toBeNull();
    const later = new Date(Date.now() + svc.CLAIM_LEASE_MS + 1000);
    const o2 = await svc.claimBuild(key, later);
    expect(o2).toBeTruthy();
    expect(o2).not.toBe(o1);
    await svc.releaseBuild(key, o1!); // stale owner cannot release the new lease
    expect(await svc.claimBuild(key, later)).toBeNull();
    await svc.releaseBuild(key, o2!);
    expect(await svc.claimBuild(key)).toBeTruthy();
  });

  it('different sessions and different IST days never share a saved route', async () => {
    const a = await movingSession(6, 30, 220, { ended: true });
    await load('OPS', a.projectId, a.sid);
    const b = await movingSession(6, 30, 220, { ended: true });
    calls = 0;
    const rb = await saved('OPS', b.projectId, b.sid);
    expect(rb.body.data.persistence.status).toBe('NONE');
    expect(rb.body.data.segments).toEqual([]);
    await load('OPS', b.projectId, b.sid);
    expect(calls).toBeGreaterThan(0);
    // Another IST day of session A has no saved pairs.
    const other = new Date(Date.now() + 3 * 24 * 3600_000 + 5.5 * 3600_000).toISOString().slice(0, 10);
    const rd = await saved('OPS', a.projectId, a.sid, other);
    expect(rd.body.data.day).toBe(other);
    expect(rd.body.data.segments).toEqual([]);
    expect(rd.body.data.persistence.status).toBe('NONE');
  });

  it('new GPS marks the saved route STALE without a provider call; only a new Load routes the new pairs', async () => {
    const { projectId, sid, t0 } = await movingSession(6, 30, 220, { ended: true });
    await load('OPS', projectId, sid);
    const M = await db();
    const before = await M.countDocuments({ session: sid });
    const { LocationFix } = await import('../src/modules/project-lifecycle/lifecycle.model');
    const deg = 220 / 111_320;
    await LocationFix.insertMany([7, 8, 9].map((i) => ({ eventId: `late-${sid}-${i}`, user: uid.EXEC, capturedAt: new Date(t0 + i * 30_000), receivedAt: new Date(), lat: 9.9 + i * deg, lng: 78.1, accuracy: 15, source: 'PERIODIC', sessions: [sid], projects: [projectId] })));
    calls = 0;
    const r = await saved('OPS', projectId, sid);
    expect(calls).toBe(0);
    expect(r.body.data.persistence).toMatchObject({ status: 'STALE', isStale: true });
    expect(r.body.data.segments.length).toBe(before);
    expect(await M.countDocuments({ session: sid })).toBe(before);
    const again = await load('OPS', projectId, sid);
    expect(calls).toBeGreaterThan(0);
    expect(again.body.data.persistence.status).toBe('GENERATED');
    expect(await M.countDocuments({ session: sid })).toBeGreaterThan(before);
  });

  it('a failed regeneration keeps the previous saved route', async () => {
    const { projectId, sid, t0 } = await movingSession(6, 30, 220, { ended: true });
    await load('OPS', projectId, sid);
    const M = await db();
    const before = await M.find({ session: sid }).lean();
    const { LocationFix } = await import('../src/modules/project-lifecycle/lifecycle.model');
    await LocationFix.insertMany([{ eventId: `f-${sid}`, user: uid.EXEC, capturedAt: new Date(t0 + 7 * 30_000), receivedAt: new Date(), lat: 9.9 + 7 * 220 / 111_320, lng: 78.1, accuracy: 15, source: 'PERIODIC', sessions: [sid], projects: [projectId] }]);
    mode = 'fail';
    const r = await load('OPS', projectId, sid);
    expect(r.status).toBe(200);
    const after = await M.find({ session: sid }).lean();
    expect(after.length).toBe(before.length);
    expect(after.map((d) => String(d.generatedAt)).sort()).toEqual(before.map((d) => String(d.generatedAt)).sort());
    expect(r.body.data.segments.filter((x: { saved?: boolean }) => x.saved).length).toBe(before.length);
  });

  it('expired records are never served (application check before TTL deletion)', async () => {
    const { projectId, sid } = await movingSession(6, 30, 220, { ended: true });
    await load('OPS', projectId, sid);
    const M = await db();
    await M.updateMany({ session: sid }, { $set: { expiresAt: new Date(Date.now() - 1000) } }); // test data: simulate day 31
    calls = 0;
    const r = await saved('OPS', projectId, sid);
    expect(r.body.data.persistence.status).toBe('EXPIRED');
    expect(r.body.data.segments).toEqual([]);
    const l = await load('OPS', projectId, sid);
    expect(calls).toBeGreaterThan(0);
    expect(l.body.data.persistence.status).toBe('GENERATED');
  });

  it('RoadMatch and the Verify-route EstimatedRoute stay untouched', async () => {
    const ev = await import('../src/modules/project-lifecycle/tracking-evidence.model');
    const rm = await ev.RoadMatch.countDocuments({});
    const er = await ev.EstimatedRoute.countDocuments({});
    const { projectId, sid } = await movingSession(6, 30, 220, { ended: true });
    await load('OPS', projectId, sid);
    await saved('OPS', projectId, sid);
    expect(await ev.RoadMatch.countDocuments({})).toBe(rm);
    expect(await ev.EstimatedRoute.countDocuments({})).toBe(er);
  });

  it('gaps carry start, end, duration and "Reason unavailable"; late arrivals are counted', async () => {
    const { projectId, sid, t0 } = await movingSession(4, 30, 220, { ended: true });
    const { LocationFix } = await import('../src/modules/project-lifecycle/lifecycle.model');
    const deg = 220 / 111_320;
    const at = t0 + 4 * 30_000 + 45 * 60_000; // 45 minutes after the last point
    await LocationFix.insertMany([{ eventId: `g-${sid}`, user: uid.EXEC, capturedAt: new Date(at), receivedAt: new Date(at + 25 * 60_000), lat: 9.9 + 8 * deg, lng: 78.1, accuracy: 15, source: 'PERIODIC', sessions: [sid], projects: [projectId] }]);
    const r = await saved('OPS', projectId, sid);
    const g = r.body.data.gapDetails;
    expect(g.length).toBe(1);
    expect(g[0].durationMs).toBe(45 * 60_000);
    expect(g[0].reason).toBe('Reason unavailable');
    expect(g[0].reasonCode).toBeNull();
    expect(r.body.data.diagnostics.lateArrivals.late).toBe(1);
    // A gap is never routed and never joined.
    calls = 0;
    const l = await load('OPS', projectId, sid);
    expect(l.body.data.segments.some((s: Seg) => +new Date(s.toAt) === at)).toBe(false);
    expect(l.body.data.gapDetails.length).toBe(1);
  });

  it('RBAC unchanged: CS can read the saved route; field / finance / BD cannot; no token = 401', async () => {
    const { projectId, sid } = await movingSession(4, 30, 220, { ended: true });
    expect((await saved('CS', projectId, sid)).status).toBe(200);
    for (const u of ['EXEC', 'FIN', 'BD']) expect((await saved(u, projectId, sid)).status).toBe(403);
    expect((await api().get(`/api/v1/recce-review/tracking/projects/${projectId}/sessions/${sid}/road-route/saved`)).status).toBe(401);
    expect((await api().get(`/api/v1/recce-review/tracking/projects/${projectId}/sessions/${sid}/road-route/saved`).query({ day: '2026-13-40' }).set(as('OPS'))).status).toBe(422);
  });

  it('logs no coordinates while generating and reusing', async () => {
    const lines: string[] = [];
    const spies = (['log', 'info', 'warn', 'error'] as const).map((m) => vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(' ')); }));
    const { projectId, sid } = await movingSession(6, 30, 220, { ended: true });
    await load('OPS', projectId, sid);
    await saved('OPS', projectId, sid);
    spies.forEach((s) => s.mockRestore());
    expect(lines.join('\n')).not.toMatch(/9\.9\d{3}|78\.1\d{3}/);
  });
});
