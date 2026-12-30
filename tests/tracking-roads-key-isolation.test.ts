import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import type { Express } from 'express';

/**
 * Phase 2E-B: Actual Roads matching uses ONLY GOOGLE_ROADS_API_KEY (no GOOGLE_MAPS_API_KEY fallback). Real HTTP + in-memory MongoDB
 * (harness copied from tracking-gps-phases.test.ts). Every network call goes to a stubbed fetch: no real Google request, no real key.
 * Key values below are fake strings used only to prove which one is (not) sent.
 */
const ROADS_KEY = 'fake-roads-key-2e-b';
const MAPS_KEY = 'fake-maps-key-2e-b';
const ROUTES_KEY = 'fake-routes-key-2e-b';

let mongod: MongoMemoryServer;
let app: Express;
let disconnectDb: () => Promise<unknown>;
let root: string;
let envRef: Record<string, unknown>;
const tokens: Record<string, string> = {};
const uid: Record<string, string> = {};
const as = (r: string) => ({ Authorization: `Bearer ${tokens[r]}` });
const api = () => request(app);
let clientId = '';
let counter = 0;
const contact = { name: 'Suresh Kumar', email: 'suresh@client.example', phone: '9876543210' };

type Call = { url: string; headers: Record<string, string> };
const calls: Call[] = [];
let respond: (url: string) => Response = () => new Response('{}', { status: 500 });
const realFetch = globalThis.fetch;
const logs: string[] = [];
const realConsole = { log: console.log, warn: console.warn, error: console.error, info: console.info };

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'signage-roadskey-'));
  process.env.NODE_ENV = 'test';
  process.env.SHOP_CONTACT_VERIFICATION = 'false';
  process.env.PROJECT_LIFECYCLE = 'true';
  process.env.TRACKING_DEVICE_BOUND = 'true';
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
  const { setTrackingNamespace } = await import('../src/modules/project-lifecycle/tracking.bus');
  setTrackingNamespace({ to: () => ({ emit: () => undefined }), in: () => ({ disconnectSockets: () => undefined }) } as never);
  const { User } = await import('../src/modules/users/user.model');
  const { hashPassword } = await import('../src/modules/auth/auth.service');
  app = (await import('../src/app')).createApp();
  for (const [key, role] of [['BD', 'BD'], ['OPS', 'OPERATIONS'], ['EXEC', 'RECCE_EXECUTIVE']] as const) {
    const u = await User.create({ name: key, email: `${key.toLowerCase()}@rk.com`, role, passwordHash: await hashPassword('Passw0rd!x') });
    uid[key] = String(u._id);
    tokens[key] = (await api().post('/api/v1/auth/login').send({ email: `${key.toLowerCase()}@rk.com`, password: 'Passw0rd!x' })).body.data.accessToken;
  }
  clientId = (await api().post('/api/v1/clients').set(as('BD')).send({ name: 'Key Client', code: 'RKC' })).body.data._id;
}, 120_000);
afterAll(async () => {
  globalThis.fetch = realFetch;
  await disconnectDb();
  await mongod.stop();
  fs.rmSync(root, { recursive: true, force: true });
});
beforeEach(async () => {
  Object.assign(envRef, {
    trackingDeviceBound: true, TRACKING_CAPTURE_MODE: 'INTERVAL', TRACKING_CONFIG_VERSION: '1', trackingMotionUsers: new Set(),
    GOOGLE_ROADS_MATCH: 'OFF', GOOGLE_ROADS_AUTO_MATCH: false, GOOGLE_ROADS_DAILY_REQUESTS: 200,
    GOOGLE_ROUTES_ESTIMATE: 'OFF', GOOGLE_ROUTES_ESTIMATE_DAILY_REQUESTS: 200,
    GOOGLE_ROADS_API_KEY: '', GOOGLE_MAPS_API_KEY: '', GOOGLE_ROUTES_API_KEY: '',
  });
  const m = await import('../src/modules/project-lifecycle/route-verify.service');
  m.resetVerifyBudgetForTests();
  m.setVerifyProvidersForTests({ roads: null, routes: null }); // exercise the real Google providers against the stubbed fetch
  calls.length = 0;
  logs.length = 0;
  respond = (url) => {
    if (url.startsWith('https://roads.googleapis.com/v1/snapToRoads?')) {
      const pts = decodeURIComponent(url.split('path=')[1]!).split('|').map((x) => x.split(',').map(Number));
      return new Response(JSON.stringify({ snappedPoints: pts.map(([latitude, longitude], i) => ({ location: { latitude, longitude }, originalIndex: i })) }), { status: 200 });
    }
    // encoded polyline for two points near the session readings
    if (url === 'https://routes.googleapis.com/directions/v2:computeRoutes') return new Response(JSON.stringify({ routes: [{ distanceMeters: 1200, duration: '300s', polyline: { encodedPolyline: '_p~iF~ps|U_ulLnnqC' } }] }), { status: 200 });
    return new Response('{}', { status: 404 });
  };
  globalThis.fetch = (async (input: unknown, init?: { headers?: Record<string, string> }) => {
    const url = String(input);
    if (!url.startsWith('https://roads.googleapis.com/') && !url.startsWith('https://routes.googleapis.com/')) throw new Error(`unexpected network call: ${url}`);
    calls.push({ url, headers: { ...(init?.headers ?? {}) } });
    return respond(url);
  }) as unknown as typeof fetch;
  for (const k of ['log', 'warn', 'error', 'info'] as const) console[k] = (...a: unknown[]) => { logs.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')); };
});
afterEach(() => {
  globalThis.fetch = realFetch;
  Object.assign(console, realConsole);
});

const GPS = { lat: 9.9, lng: 78.1, accuracy: 12 };
let seq = 0;
const k = () => `rk-key-${Date.now()}-${++seq}`;
let evn = 0;
const fix = (minsAgo: number, s: string, lat: number) => ({ eventId: `rk-${Date.now()}-${++evn}`, capturedAt: new Date(Date.now() - minsAgo * 60_000).toISOString(), lat, lng: 78.1, accuracy: 15, source: 'PERIODIC', sessionIds: [s] });
const base = (p: string, s: string) => `/api/v1/recce-review/tracking/projects/${p}/sessions/${s}`;
const roadCalls = () => calls.filter((c) => c.url.startsWith('https://roads.googleapis.com/'));
const routeCalls = () => calls.filter((c) => c.url.startsWith('https://routes.googleapis.com/'));
const noKeyIn = (text: string) => { for (const key of [ROADS_KEY, MAPS_KEY, ROUTES_KEY]) expect(text).not.toContain(key); };

async function movingSession() {
  counter++;
  const p = (await api().post('/api/v1/projects').set(as('BD')).send({ clientId, campaign: `RK ${counter}`, status: 'DRAFT', requirementType: 'SHOP_DETAILS', expectedShops: 1, startDate: '2026-11-01', targetDate: '2026-12-01', district: 'Madurai', contacts: [contact] })).body.data._id as string;
  await api().post(`/api/v1/projects/${p}/assign`).set(as('BD')).send({ assigneeId: uid.OPS });
  const { Site } = await import('../src/modules/sites/site.model');
  await Site.create([{ project: p, seq: 1, scenario: 'MEASUREMENT_REQUIRED', siteCode: `RK${counter}-S1`, shopName: `RK${counter}`, dealerName: `Dealer ${counter}`, district: 'Madurai', mobile: `9843${String(700000 + counter)}`, lat: 9.9, lng: 78.1, channel: 'IN_HOUSE', assignedTo: uid.EXEC, assignedToAt: new Date() }]);
  await api().post(`/api/v1/recce/projects/${p}/lifecycle/start`).set(as('EXEC')).send({ idempotencyKey: k(), gps: GPS, deviceId: 'phone-rk' });
  const s = (await api().get(`/api/v1/recce/projects/${p}/lifecycle`).set(as('EXEC'))).body.data.activeSession.id as string;
  const { ProjectWorkSession } = await import('../src/modules/project-lifecycle/lifecycle.model');
  const back = new Date(Date.now() - 60 * 60_000);
  await ProjectWorkSession.updateOne({ _id: s }, { $set: { startedAt: back, 'tracking.lastFixAt': back } });
  await api().post('/api/v1/recce/tracking/fixes').set(as('EXEC')).send({ deviceId: 'phone-rk', fixes: [fix(12, s, 9.90), fix(11, s, 9.902), fix(10, s, 9.904), fix(9, s, 9.906)] });
  return { p, s };
}
const match = (p: string, s: string) => api().post(`${base(p, s)}/road-match`).set(as('OPS')).send({});
const endOf = (p: string) => api().post(`/api/v1/recce/projects/${p}/lifecycle/end`).set(as('EXEC')).send({ idempotencyKey: k(), locationUnavailable: { reason: 'TIMEOUT', attemptedAt: new Date().toISOString() } });

describe('Phase 2E-B: Actual Roads uses only GOOGLE_ROADS_API_KEY', () => {
  it('T1: Roads key missing, Maps key present -> CONFIGURATION_REQUIRED, zero Google requests, Maps key never used', async () => {
    const { p, s } = await movingSession();
    Object.assign(envRef, { GOOGLE_ROADS_MATCH: 'GOOGLE', GOOGLE_MAPS_API_KEY: MAPS_KEY });
    const { verifyConfig } = await import('../src/modules/project-lifecycle/route-verify.service');
    expect(verifyConfig().roads.status).toBe('CONFIGURATION_REQUIRED'); // never a misleading READY
    const r = await match(p, s);
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ status: 'CONFIGURATION_REQUIRED', match: null });
    expect(r.body.data.setup).toContain('GOOGLE_ROADS_API_KEY');
    expect(r.body.data.setup).not.toContain('(or GOOGLE_MAPS_API_KEY)');
    expect(calls).toHaveLength(0);
    noKeyIn(JSON.stringify(r.body));
    const { RoadMatch } = await import('../src/modules/project-lifecycle/tracking-evidence.model');
    expect(await RoadMatch.countDocuments({ session: new Types.ObjectId(s) })).toBe(0);
    const v = await api().get(`${base(p, s)}/verification`).set(as('OPS'));
    expect(v.body.data.config.roads.status).toBe('CONFIGURATION_REQUIRED');
    noKeyIn(JSON.stringify(v.body));
  });

  it('T2: both keys present -> Roads key in the X-Goog-Api-Key header, Maps key never sent', async () => {
    const { p, s } = await movingSession();
    Object.assign(envRef, { GOOGLE_ROADS_MATCH: 'GOOGLE', GOOGLE_ROADS_API_KEY: ROADS_KEY, GOOGLE_MAPS_API_KEY: MAPS_KEY });
    const r = await match(p, s);
    expect(r.body.data.status).toBe('COMPLETED');
    expect(roadCalls().length).toBeGreaterThan(0);
    for (const c of roadCalls()) {
      expect(c.headers['X-Goog-Api-Key']).toBe(ROADS_KEY);
      expect(JSON.stringify(c)).not.toContain(MAPS_KEY);
      expect(c.url).not.toContain(ROADS_KEY); // header only, never in the URL
    }
    noKeyIn(JSON.stringify(r.body));
  });

  it('T3: both keys missing -> CONFIGURATION_REQUIRED, zero Google requests', async () => {
    const { p, s } = await movingSession();
    envRef.GOOGLE_ROADS_MATCH = 'GOOGLE';
    const r = await match(p, s);
    expect(r.body.data.status).toBe('CONFIGURATION_REQUIRED');
    expect(calls).toHaveLength(0);
  });

  it('T4: Google 403 -> existing safe SERVICE_REJECTED handling, no credential in any output', async () => {
    const { p, s } = await movingSession();
    Object.assign(envRef, { GOOGLE_ROADS_MATCH: 'GOOGLE', GOOGLE_ROADS_API_KEY: ROADS_KEY, GOOGLE_MAPS_API_KEY: MAPS_KEY });
    respond = () => new Response(JSON.stringify({ error: { status: 'PERMISSION_DENIED', message: `API key ${ROADS_KEY} not valid` } }), { status: 403 });
    const r = await match(p, s);
    expect(r.status).toBe(200);
    expect(r.body.data.status).toBe('FAILED');
    expect(roadCalls()).toHaveLength(r.body.data.match.segments.length); // 403 is never repeated
    const v = await api().get(`${base(p, s)}/verification`).set(as('OPS'));
    expect(v.body.data.lastAttempt).toMatchObject({ status: 'FAILED', error: 'SERVICE_REJECTED' });
    noKeyIn(JSON.stringify(r.body));
    noKeyIn(JSON.stringify(v.body));
    noKeyIn(logs.join('\n'));
  });

  it('T5: Roads matching OFF -> DISABLED, no Google request; auto matching off -> End queues nothing', async () => {
    const { p, s } = await movingSession();
    Object.assign(envRef, { GOOGLE_ROADS_API_KEY: ROADS_KEY, GOOGLE_MAPS_API_KEY: MAPS_KEY }); // OFF even with keys
    expect((await match(p, s)).body.data.status).toBe('DISABLED');
    envRef.GOOGLE_ROADS_MATCH = 'GOOGLE'; // configured, but GOOGLE_ROADS_AUTO_MATCH stays false
    const auto = await import('../src/modules/project-lifecycle/road-match.auto');
    expect((await endOf(p)).status).toBe(200);
    const { ProjectWorkSession } = await import('../src/modules/project-lifecycle/lifecycle.model');
    expect((await ProjectWorkSession.findById(s).lean())!.autoRoadMatch).toBeUndefined();
    expect(await auto.runAutoRoadMatch()).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it('T6: dedicated Roads key added after the missing-key state -> the next manual recompute proceeds with that key', async () => {
    const { p, s } = await movingSession();
    Object.assign(envRef, { GOOGLE_ROADS_MATCH: 'GOOGLE', GOOGLE_MAPS_API_KEY: MAPS_KEY });
    expect((await match(p, s)).body.data.status).toBe('CONFIGURATION_REQUIRED');
    expect(calls).toHaveLength(0);
    envRef.GOOGLE_ROADS_API_KEY = ROADS_KEY;
    const r = await match(p, s);
    expect(r.body.data).toMatchObject({ status: 'COMPLETED', cached: false });
    expect(roadCalls().every((c) => c.headers['X-Goog-Api-Key'] === ROADS_KEY)).toBe(true);
    // Note: this proves a NEW manual recompute works. A session ended while the key was missing was never queued
    // (autoRoadMatchOn() was false), so it does NOT recover automatically; see T9.
  });

  it('T7: Estimated Route independent -> Routes key used for computeRoutes; Maps-key fallback for the estimate is unchanged', async () => {
    const { p, s } = await movingSession();
    const { verifyConfig } = await import('../src/modules/project-lifecycle/route-verify.service');
    const { Site } = await import('../src/modules/sites/site.model');
    const shops = (await Site.find({ project: p }).select('_id').lean()).map((x) => String(x._id));
    // only the Maps key: estimate stays READY (its fallback is preserved), Roads becomes CONFIGURATION_REQUIRED
    Object.assign(envRef, { GOOGLE_ROUTES_ESTIMATE: 'GOOGLE', GOOGLE_ROADS_MATCH: 'GOOGLE', GOOGLE_MAPS_API_KEY: MAPS_KEY });
    expect(verifyConfig().estimate.status).toBe('READY');
    expect(verifyConfig().roads.status).toBe('CONFIGURATION_REQUIRED');
    const viaMaps = await api().post(`${base(p, s)}/estimated-route`).set(as('OPS')).send({ siteIds: shops });
    expect(viaMaps.body.data.status).toBe('COMPLETED');
    expect(routeCalls().at(-1)!.headers['X-Goog-Api-Key']).toBe(MAPS_KEY);
    expect(roadCalls()).toHaveLength(0);
    // dedicated Routes key wins when set (existing behaviour)
    calls.length = 0;
    envRef.GOOGLE_ROUTES_API_KEY = ROUTES_KEY;
    const { p: p2, s: s2 } = await movingSession();
    const shops2 = (await Site.find({ project: p2 }).select('_id').lean()).map((x) => String(x._id));
    const viaRoutes = await api().post(`${base(p2, s2)}/estimated-route`).set(as('OPS')).send({ siteIds: shops2 });
    expect(viaRoutes.body.data.status).toBe('COMPLETED');
    expect(routeCalls().at(-1)!.headers['X-Goog-Api-Key']).toBe(ROUTES_KEY);
    noKeyIn(JSON.stringify(viaMaps.body) + JSON.stringify(viaRoutes.body));
  });

  it('T8: no secret leakage in config, verification view, errors or logs', async () => {
    const { p, s } = await movingSession();
    Object.assign(envRef, { GOOGLE_ROADS_MATCH: 'GOOGLE', GOOGLE_ROUTES_ESTIMATE: 'GOOGLE', GOOGLE_ROADS_API_KEY: ROADS_KEY, GOOGLE_MAPS_API_KEY: MAPS_KEY, GOOGLE_ROUTES_API_KEY: ROUTES_KEY });
    const { verifyConfig } = await import('../src/modules/project-lifecycle/route-verify.service');
    noKeyIn(JSON.stringify(verifyConfig()));
    respond = () => new Response('{}', { status: 503 });
    const r = await match(p, s);
    const v = await api().get(`${base(p, s)}/verification`).set(as('OPS'));
    const all = [JSON.stringify(r.body), JSON.stringify(v.body), logs.join('\n')].join('\n');
    noKeyIn(all);
    expect(all).not.toMatch(/X-Goog-Api-Key/i);
  });

  it('T9: auto matching on with only the Maps key -> End queues nothing and no Google request', async () => {
    Object.assign(envRef, { GOOGLE_ROADS_MATCH: 'GOOGLE', GOOGLE_ROADS_AUTO_MATCH: true, GOOGLE_MAPS_API_KEY: MAPS_KEY });
    const auto = await import('../src/modules/project-lifecycle/road-match.auto');
    expect(auto.autoRoadMatchOn()).toBe(false);
    const { p, s } = await movingSession();
    expect((await endOf(p)).status).toBe(200);
    const { ProjectWorkSession } = await import('../src/modules/project-lifecycle/lifecycle.model');
    expect((await ProjectWorkSession.findById(s).lean())!.autoRoadMatch).toBeUndefined();
    expect(await auto.runAutoRoadMatch()).toBe(0);
    expect(calls).toHaveLength(0);
    envRef.GOOGLE_ROADS_API_KEY = ROADS_KEY;
    expect(auto.autoRoadMatchOn()).toBe(true); // later sessions queue normally once the dedicated key exists
  });
});
