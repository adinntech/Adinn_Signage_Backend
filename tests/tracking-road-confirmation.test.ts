import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import type { Express } from 'express';

// Progressive road route confirmation ("Load Road Route"). The road service is MOCKED (setRoadProviderForTests, or the MOCK provider)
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
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'signage-confirm-'));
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
  clientId = (await api().post('/api/v1/clients').set(as('BD')).send({ name: 'Confirm Client', code: 'CNF' })).body.data._id;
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
const k = () => `cnf-key-${Date.now()}-${++seq}`;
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

describe('confirmation buffer (pure)', () => {
  const t = Date.UTC(2026, 11, 20, 4, 0, 0);
  const pts = (n: number) => Array.from({ length: n }, (_, i) => p(9.9 + i * 0.002, 78.1, t + i * 30_000));
  it('P4 newest: P1-P2 eligible, P2 onward provisional', () => {
    const c = rr.confirmationOf(pts(4), 2, false);
    expect(c.eligibleTo).toBe(t + 30_000); // P2
    expect(+c.confirmedTo!).toBe(t + 30_000);
    expect(+c.provisionalFrom!).toBe(t + 30_000);
  });
  it('P6 newest: P1-P4 eligible, P5-P6 provisional', () => {
    const c = rr.confirmationOf(pts(6), 2, false);
    expect(c.eligibleTo).toBe(t + 3 * 30_000); // P4
  });
  it('too few points: nothing eligible; an ended session makes every pair eligible', () => {
    expect(rr.confirmationOf(pts(3), 2, false).eligibleTo).toBeNull();
    expect(rr.confirmationOf(pts(3), 2, true).eligibleTo).toBe(t + 2 * 30_000);
    expect(rr.confirmationOf(pts(3), 2, true).provisionalFrom).toBeNull();
  });
  it('time alone never confirms: only a new accepted point moves the boundary', () => {
    const before = rr.confirmationOf(pts(5), 2, false);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 6 * 3_600_000);
    const later = rr.confirmationOf(pts(5), 2, false);
    vi.useRealTimers();
    expect(later).toEqual(before);
    expect(rr.confirmationOf(pts(6), 2, false).eligibleTo).toBeGreaterThan(before.eligibleTo!);
  });
  it('planRoad sends only eligible pairs, within the range, and never a gap over 30 minutes (also after End)', () => {
    const xs = [p(9.9, 78.1, t), p(9.902, 78.1, t + 30_000), p(9.904, 78.1, t + 60_000), p(9.95, 78.1, t + 60_000 + 45 * 60_000), p(9.952, 78.1, t + 90_000 + 45 * 60_000)];
    const all = rr.planRoad(xs, undefined, 'TWO_WHEELER', null, { eligibleTo: +xs[4]!.capturedAt });
    expect(all.pairs.map((x) => x.kind)).toEqual(['ROUTABLE', 'ROUTABLE', 'GAP', 'ROUTABLE']);
    expect(all.windows).toEqual([[0, 1, 2], [3, 4]]); // the gap is never inside a window
    const some = rr.planRoad(xs, undefined, 'TWO_WHEELER', null, { eligibleTo: +xs[1]!.capturedAt });
    expect(some.pairs).toHaveLength(1);
    const ranged = rr.planRoad(xs, undefined, 'TWO_WHEELER', null, { eligibleTo: +xs[4]!.capturedAt, fromAt: +xs[1]!.capturedAt, toAt: +xs[2]!.capturedAt });
    expect(ranged.pairs.map((x) => x.i)).toEqual([2]);
  });
});

describe('route classification (pure)', () => {
  const c = (x: Partial<Parameters<typeof rr.classifyRoad>[0]>) => rr.classifyRoad({ dtMs: 30_000, straightM: 220, accA: 20, accB: 20, roadM: 250, confidence: 'HIGH', ...x });
  it('dense pair with a close road = Road-aligned (dense GPS)', () => expect(c({})).toEqual({ routeClass: 'ROAD_ALIGNED', reason: null, support: 'DENSE' }));
  it('sparse pair (10-minute interval) is never dense: Suggested road at best', () => {
    expect(c({ dtMs: 600_000, straightM: 300, roadM: 320 })).toMatchObject({ routeClass: 'SUGGESTED', support: 'SPARSE' });
    expect(c({ dtMs: 600_000, straightM: 3000, roadM: 3500 })).toMatchObject({ routeClass: 'SUGGESTED' });
    expect(c({ dtMs: 91_000 })).toMatchObject({ support: 'SPARSE' });
    expect(c({ straightM: 760, roadM: 800 })).toMatchObject({ support: 'SPARSE' });
    expect(c({ dtMs: 90_000, straightM: 750, roadM: 800 })).toMatchObject({ support: 'DENSE', routeClass: 'ROAD_ALIGNED' });
  });
  it('gap, poor accuracy, LOW / rejected snap and long detours are Uncertain', () => {
    expect(c({ dtMs: 31 * 60_000 })).toMatchObject({ routeClass: 'UNCERTAIN', reason: 'GAP' });
    expect(c({ accA: 60 })).toMatchObject({ routeClass: 'UNCERTAIN', reason: 'POOR_ACCURACY' });
    expect(c({ accB: null })).toMatchObject({ routeClass: 'UNCERTAIN', reason: 'POOR_ACCURACY' });
    expect(c({ confidence: 'LOW' })).toMatchObject({ routeClass: 'UNCERTAIN', reason: 'SNAP_LOW' });
    expect(c({ confidence: 'REJECTED' })).toMatchObject({ routeClass: 'UNCERTAIN', reason: 'SNAP_LOW' });
    expect(c({ roadM: 600 })).toMatchObject({ routeClass: 'UNCERTAIN', reason: 'DETOUR_TOO_LONG' }); // dense limit max(330, 520) = 520
    expect(c({ dtMs: 600_000, straightM: 3000, roadM: 4500 })).toMatchObject({ routeClass: 'UNCERTAIN', reason: 'DETOUR_TOO_LONG' }); // sparse limit 3900
  });
  it('MOCK provider: deterministic geometry, no network', async () => {
    const w = [p(9.9, 78.1, 0), p(9.91, 78.1, 30_000)];
    const a = await rr.mockLegs(w), b = await rr.mockLegs(w);
    expect(a).toEqual(b);
    expect(a[0]!.path).toHaveLength(5);
    expect(netCalls).toEqual([]);
  });
  it('MOCK is refused in production by the environment schema', async () => {
    const { envSchema } = await import('../src/config/env');
    const base = { ...process.env, NODE_ENV: 'production', STORAGE_TYPE: 'space', DO_SPACES_BUCKET: 'b', DO_SPACES_ENDPOINT: 'https://e.example', DO_SPACES_REGION: 'r', DO_SPACES_KEY: 'k', DO_SPACES_SECRET: 's', PUBLIC_BASE_URL: 'https://api.example', CORS_ORIGINS: 'https://web.example', WEB_BASE_URL: 'https://web.example' };
    const bad = envSchema.safeParse({ ...base, TRACKING_ROAD_ROUTE: 'MOCK' });
    expect(bad.success).toBe(false);
    expect(JSON.stringify(bad.error?.issues)).toContain('TRACKING_ROAD_ROUTE');
    const off = envSchema.safeParse({ ...base, TRACKING_ROAD_ROUTE: 'OFF' });
    expect(off.error?.issues.some((i) => i.path.includes('TRACKING_ROAD_ROUTE')) ?? false).toBe(false);
  });
});

describe('manual Load Road Route (HTTP, mocked provider)', () => {
  it('Load routes only eligible pairs; the newest two points stay provisional; reads and refreshes never call the provider', async () => {
    const { projectId, sid } = await movingSession(6);
    // Every read the screen does on open / refresh / polling: none may call the road service.
    for (const u of [`/api/v1/recce-review/tracking/projects/${projectId}/overall-route`, `/api/v1/recce-review/tracking/projects/${projectId}/live`, `/api/v1/recce-review/tracking/projects/${projectId}/sessions/${sid}/route`, `/api/v1/recce-review/tracking/projects/${projectId}/sessions/${sid}/road-route/state`, `/api/v1/recce-review/tracking/projects/${projectId}/sessions/${sid}/road-route/plan`]) {
      expect((await api().get(u).set(as('OPS'))).status).toBe(200);
    }
    expect(calls).toBe(0);
    const r = await load('OPS', projectId, sid);
    expect(r.status).toBe(200);
    const d = r.body.data;
    expect(d.confirmed).toBe(true);
    expect(d.provider).toBe('GOOGLE_ROUTES');
    expect(d.mock).toBe(false);
    expect(calls).toBe(1);
    // Start + 6 moving points = 7 points; buffer 2 -> pairs ending at points 1..4 are eligible (4 pairs).
    expect(d.confirmation).toMatchObject({ buffer: 2, ended: false, points: 7, eligiblePairs: 4, remaining: 0 });
    const segs = d.segments as Seg[];
    expect(segs).toHaveLength(4);
    expect(segs.every((s) => +new Date(s.toAt) <= +new Date(d.confirmation.confirmedTo))).toBe(true);
    expect(segs.every((s) => s.routeClass === 'ROAD_ALIGNED' && s.support === 'DENSE' && s.kind === 'ROAD')).toBe(true);
    expect(d.confirmation.provisionalFrom).toBe(d.confirmation.confirmedTo);
    expect(JSON.stringify(d)).not.toContain('endpointHash');
    expect(netCalls).toEqual([]);
  });

  it('query validation: confirmed needs fromAt < toAt; a range without confirmed is refused; no provider call', async () => {
    const { projectId, sid } = await movingSession(4);
    const w = wide();
    expect((await load('OPS', projectId, sid, { confirmed: '1' })).status).toBe(422);
    expect((await load('OPS', projectId, sid, { confirmed: '1', fromAt: w.toAt, toAt: w.fromAt })).status).toBe(422);
    expect((await load('OPS', projectId, sid, { fromAt: w.fromAt, toAt: w.toAt })).status).toBe(422);
    expect((await load('OPS', projectId, sid, { confirmed: 'yes', ...w })).status).toBe(422);
    expect(calls).toBe(0);
  });

  it('new accepted points (socket/ingest path) never call the provider; Load again routes only the new eligible pairs', async () => {
    const { projectId, sid } = await movingSession(4);
    const first = (await load('OPS', projectId, sid)).body.data;
    expect(first.confirmation.eligiblePairs).toBe(2);
    const confirmedTo = first.confirmation.confirmedTo as string;
    calls = 0;
    // Two more accepted readings through the real ingest route (the same path that emits the socket events).
    const { LocationFix } = await import('../src/modules/project-lifecycle/lifecycle.model');
    const last = await LocationFix.findOne({ sessions: sid }).sort({ capturedAt: -1 }).lean();
    const base = +last!.capturedAt;
    const fixes = [1, 2].map((i) => ({ eventId: `cf-new-${counter}-${i}-${Date.now()}`, capturedAt: new Date(base + i * 30_000).toISOString(), lat: last!.lat + i * 0.002, lng: 78.1, accuracy: 12, source: 'PERIODIC', sessionIds: [sid] }));
    const ing = await api().post('/api/v1/recce/tracking/fixes').set(as('EXEC')).send({ fixes });
    expect(ing.status).toBe(200);
    expect(calls).toBe(0);
    const again = (await load('OPS', projectId, sid, { confirmed: '1', fromAt: confirmedTo, toAt: wide().toAt })).body.data;
    expect(calls).toBe(1);
    expect(again.confirmation.eligiblePairs).toBe(4);
    expect((again.segments as Seg[]).map((s) => s.toAt).every((x) => +new Date(x) > +new Date(confirmedTo))).toBe(true);
    expect(again.segments).toHaveLength(2);
  });

  it('duplicate concurrent Loads share one build; per-Load cap is 10 requests', async () => {
    const { projectId, sid } = await movingSession(8);
    mode = 'slow';
    const a = load('OPS', projectId, sid).then((x) => x);
    const b = load('OPS', projectId, sid).then((x) => x);
    await vi.waitFor(() => expect(release).not.toBeNull());
    await new Promise((r) => setTimeout(r, 200));
    release!(); release = null;
    const [ra, rb] = await Promise.all([a, b]);
    expect(ra.status).toBe(200); expect(rb.status).toBe(200);
    expect(calls).toBe(1);
    expect(ra.body.data.routeState.requestId).toBe(rb.body.data.routeState.requestId);
    mode = 'ok';
    // Every third point is poor (70 m): each good pair is its own window (2 points) -> ~13 windows; one Load sends at most 10.
    envRef.TRACKING_ROAD_ROUTE_MAX_REQUESTS = 100;
    const many = await movingSession(40, 30, 220, { accuracyOf: (i) => (i % 3 === 2 ? 70 : 15) });
    calls = 0;
    const big = (await load('OPS', many.projectId, many.sid)).body.data;
    expect(calls).toBe(10);
    expect(big.coverage.requests).toBe(10);
    expect(big.confirmation.remaining).toBeGreaterThan(0); // the rest stays Not loaded: "Load again"
  });

  it('poor accuracy, provider failure and a long detour are Uncertain without geometry; permanent outcomes are reused for the same endpoints only', async () => {
    const { projectId, sid } = await movingSession(5, 30, 220, { accuracy: 70 });
    const poor = (await load('OPS', projectId, sid)).body.data;
    expect(calls).toBe(0); // not worth a request
    expect((poor.segments as Seg[]).every((s) => s.routeClass === 'UNCERTAIN' && s.reason === 'POOR_ACCURACY' && s.path === null)).toBe(true);

    const d = await movingSession(5);
    mode = 'detour';
    const det = (await load('OPS', d.projectId, d.sid)).body.data;
    expect(calls).toBe(1);
    expect((det.segments as Seg[]).every((s) => s.routeClass === 'UNCERTAIN' && s.path === null && s.kind === 'UNRESOLVED')).toBe(true);
    const { RoadSegmentOutcome } = await import('../src/modules/project-lifecycle/road-route.outcome.model');
    const stored = await RoadSegmentOutcome.find({ session: d.sid }).lean();
    expect(stored.length).toBe(3);
    // Metadata only: no geometry, no coordinates.
    for (const o of stored) for (const key of ['path', 'from', 'to', 'lat', 'lng', 'geometry']) expect(o).not.toHaveProperty(key);
    calls = 0; mode = 'ok';
    const reuse = (await load('OPS', d.projectId, d.sid)).body.data;
    expect(calls).toBe(0); // same endpoints: known Uncertain, not asked again
    expect((reuse.segments as Seg[]).every((s) => s.cached === true && s.routeClass === 'UNCERTAIN')).toBe(true);

    const f = await movingSession(5);
    mode = 'fail';
    const fail = (await load('OPS', f.projectId, f.sid)).body.data;
    expect((fail.segments as Seg[]).every((s) => s.routeClass === 'UNCERTAIN' && s.path === null)).toBe(true);
    expect(fail.routeState.status).toBe('FAILED');
    mode = 'ok';
    calls = 0;
    const retry = (await load('OPS', f.projectId, f.sid)).body.data; // a service failure is not permanent: asked again
    expect(calls).toBe(1);
    expect((retry.segments as Seg[]).every((s) => s.routeClass === 'ROAD_ALIGNED')).toBe(true);
  });

  it('a late offline point changes the pair: the old outcome is not applied, the old pair disappears', async () => {
    const { projectId, sid } = await movingSession(5);
    mode = 'detour';
    const before = (await load('OPS', projectId, sid)).body.data;
    const oldIds = (before.segments as Seg[]).map((s) => s.segmentId);
    mode = 'ok';
    // A delayed reading between two loaded points arrives later (offline upload).
    const segs = before.segments as Seg[];
    const mid = +new Date(segs[1]!.fromAt) + 15_000;
    const { LocationFix } = await import('../src/modules/project-lifecycle/lifecycle.model');
    const a = await LocationFix.findOne({ sessions: sid, capturedAt: new Date(segs[1]!.fromAt) }).lean();
    await LocationFix.create({ eventId: `cf-late-${counter}`, user: uid.EXEC, capturedAt: new Date(mid), receivedAt: new Date(), lat: a!.lat + 0.001, lng: 78.1003, accuracy: 12, source: 'PERIODIC', sessions: [sid], projects: [projectId] });
    calls = 0;
    const after = (await load('OPS', projectId, sid)).body.data;
    const ids = (after.segments as Seg[]).map((s) => s.segmentId);
    expect(ids).not.toContain(oldIds[1]); // the pair that was split is gone
    expect(calls).toBe(1); // the new pairs are asked; unchanged pairs with a permanent outcome are reused
    expect((after.segments as Seg[]).filter((s) => s.cached).map((s) => s.segmentId).every((x) => oldIds.includes(x))).toBe(true);
  });

  it('an older build never overwrites a newer outcome', async () => {
    const { RoadSegmentOutcome } = await import('../src/modules/project-lifecycle/road-route.outcome.model');
    const { Types } = await import('mongoose');
    const id = `s-${Date.now()}:1:2`;
    const base = { project: new Types.ObjectId(), session: new Types.ObjectId(), fromAt: new Date(1), toAt: new Date(2), endpointHash: 'h', attempts: 1, requestId: 'r' };
    await RoadSegmentOutcome.create({ ...base, segmentId: id, routeClass: 'ROAD_ALIGNED', builtAt: new Date(2000), updatedAt: new Date() });
    let ignored = false;
    try {
      await RoadSegmentOutcome.updateOne({ segmentId: id, builtAt: { $lt: new Date(1000) } }, { $set: { routeClass: 'UNCERTAIN', builtAt: new Date(1000) } }, { upsert: true });
    } catch (e) { ignored = (e as { code?: number }).code === 11000; }
    expect(ignored).toBe(true);
    expect((await RoadSegmentOutcome.findOne({ segmentId: id }).lean())!.routeClass).toBe('ROAD_ALIGNED');
  });

  it('End and Force End never call the provider; an ended session makes every pair eligible', async () => {
    const { projectId, sid } = await movingSession(4);
    const end = await api().post(`/api/v1/recce/projects/${projectId}/lifecycle/end`).set(as('EXEC')).send({ idempotencyKey: k(), gps: { lat: 9.91, lng: 78.1, accuracy: 10 } });
    expect([200, 409]).toContain(end.status);
    const f = await movingSession(3);
    const fe = await api().post(`/api/v1/recce-review/tracking/projects/${f.projectId}/sessions/${f.sid}/force-end`).set(as('OPS')).send({ reason: 'Test force end', confirm: true });
    expect(fe.status).toBe(200);
    expect(calls).toBe(0);
    const ended = (await load('OPS', f.projectId, f.sid)).body.data;
    expect(ended.confirmation.ended).toBe(true);
    expect(ended.confirmation.provisionalFrom).toBeNull();
    expect(ended.confirmation.eligiblePairs).toBe(3); // Start + 3 points, all eligible
    void sid;
  });

  it('security: field, finance and other roles refused; wrong project / unassigned coordinator 404; another phone never shapes the route', async () => {
    const { projectId, sid } = await movingSession(4);
    expect((await load('EXEC', projectId, sid)).status).toBe(403);
    expect((await load('FIN', projectId, sid)).status).toBe(403);
    expect((await load('BD', projectId, sid)).status).toBe(403);
    expect((await api().get(`/api/v1/recce-review/tracking/projects/${projectId}/sessions/${sid}/road-route`).query({ confirmed: '1', ...wide() })).status).toBe(401);
    expect((await load('COORD', projectId, sid)).status).toBe(404);
    const other = await movingSession(2);
    expect((await load('OPS', other.projectId, sid)).status).toBe(404);
    expect(calls).toBe(0);
    // Readings of another phone on a bound session are raw history only: they never become route pairs.
    const { LocationFix, ProjectWorkSession } = await import('../src/modules/project-lifecycle/lifecycle.model');
    await ProjectWorkSession.updateOne({ _id: sid }, { $set: { 'tracking.boundDeviceId': 'phone-a' } });
    await LocationFix.updateMany({ sessions: sid, source: 'PERIODIC' }, { $set: { deviceId: 'phone-a' } });
    const before = (await load('OPS', projectId, sid)).body.data.confirmation.points;
    const last = await LocationFix.findOne({ sessions: sid }).sort({ capturedAt: -1 }).lean();
    await LocationFix.create({ eventId: `cf-other-${counter}`, user: uid.EXEC, deviceId: 'phone-b', capturedAt: new Date(+last!.capturedAt + 10_000), receivedAt: new Date(), lat: 9.5, lng: 78.5, accuracy: 10, source: 'PERIODIC', sessions: [sid], projects: [projectId], verification: 'OTHER_DEVICE' });
    expect((await load('OPS', projectId, sid)).body.data.confirmation.points).toBe(before);
  });

  it('MOCK provider through the API: labelled MOCK, no network request', async () => {
    const { projectId, sid } = await movingSession(4);
    rr.setRoadProviderForTests(null);
    envRef.TRACKING_ROAD_ROUTE = 'MOCK'; envRef.GOOGLE_MAPS_API_KEY = '';
    try {
      const d = (await load('OPS', projectId, sid)).body.data;
      expect(d.provider).toBe('MOCK');
      expect(d.mock).toBe(true);
      expect((d.segments as Seg[]).length).toBe(2);
      expect((d.segments as Seg[]).every((s) => s.routeClass === 'ROAD_ALIGNED')).toBe(true);
      expect(netCalls).toEqual([]);
    } finally {
      rr.setRoadProviderForTests(async (w) => { calls++; return w.slice(1).map((b, i) => ({ distanceM: 1, path: [[w[i]!.lat, w[i]!.lng], [b.lat, b.lng]] as [number, number][] })); });
    }
  });
});

describe('shared daily budget (MongoDB)', () => {
  it('concurrent takers never exceed the budget; a second instance (fresh memory) shares the counter; restart keeps it; midnight rolls over', async () => {
    envRef.TRACKING_ROAD_ROUTE_DAILY_BUDGET = 5;
    const now = new Date(Date.UTC(2026, 11, 22, 23, 59, 0));
    const results = await Promise.all(Array.from({ length: 12 }, () => rr.takeRoadBudget(now)));
    expect(results.filter(Boolean)).toHaveLength(5);
    rr.forgetLocalRoadUsageForTests(); // restart / another instance: memory is empty, MongoDB still holds the day
    expect(await rr.takeRoadBudget(now)).toBe(false);
    expect((await rr.roadUsageShared(now)).requests).toBe(5);
    const next = new Date(Date.UTC(2026, 11, 23, 0, 0, 30));
    expect(await rr.takeRoadBudget(next)).toBe(true);
    expect((await rr.roadUsageShared(next)).requests).toBe(1);
  });
  it('a Load over the shared budget stops: pairs not sent stay Not loaded, never Uncertain', async () => {
    const { projectId, sid } = await movingSession(4);
    envRef.TRACKING_ROAD_ROUTE_DAILY_BUDGET = 1;
    await rr.takeRoadBudget();
    const d = (await load('OPS', projectId, sid)).body.data;
    expect(calls).toBe(0);
    expect(d.issue).toBe('DAILY_BUDGET_REACHED');
    expect((d.segments as Seg[]).every((s) => s.routeClass === 'NOT_LOADED')).toBe(true);
    expect(d.confirmation.remaining).toBe(2);
    const { RoadSegmentOutcome } = await import('../src/modules/project-lifecycle/road-route.outcome.model');
    expect(await RoadSegmentOutcome.countDocuments({ session: sid })).toBe(0);
  });
});
