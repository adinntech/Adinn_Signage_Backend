import { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import type { Express } from 'express';

/**
 * Tracking config v2 (approved 2026-12-24; setup copied from tracking-motion-capture): grant version, STAY_UPDATE points, session
 * version stamped at Start, the per-session stationary radius (older sessions keep 50 m) and the place labels on stays (ADINN Factory /
 * Head Office / assigned shop / ambiguous). Real HTTP + in-memory MongoDB.
 *
 * Original header: Phase 3c (setup copied from tracking-device-binding): capture mode handed out with the tracking grant, MOTION stationary heartbeats
 * (status only), session health evidence and the additive captureMode field. Real HTTP + in-memory MongoDB.
 *
 * Original header of the copied setup: Phase 1: session-level device binding (TRACKING_DEVICE_BOUND), manual capture ownership, atomic last-fix ordering, the clock-check fix
 * and the additive socket fields. Real HTTP + in-memory MongoDB; the socket namespace is replaced by a recorder (room + event + payload)
 * so every `tracking:gps-persisted` emit can be checked. Socket authentication / room RBAC stay covered by tracking-socket.test.ts.
 */
let mongod: MongoMemoryServer;
let app: Express;
let disconnectDb: () => Promise<unknown>;
let root: string;
let envRef: { trackingDeviceBound: boolean; TRACKING_CAPTURE_MODE: string; trackingMotionUsers: Set<string>; TRACKING_CONFIG_VERSION: string };
const tokens: Record<string, string> = {};
const uid: Record<string, string> = {};
const as = (r: string) => ({ Authorization: `Bearer ${tokens[r]}` });
const api = () => request(app);
const vendor: Record<string, string> = {};
let clientId = '';
let counter = 0;
const contact = { name: 'Suresh Kumar', email: 'suresh@client.example', phone: '9876543210' };
type Emit = { room: string; event: string; payload: any };
const emits: Emit[] = [];

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'signage-v2-'));
  process.env.NODE_ENV = 'test';
  process.env.SHOP_CONTACT_VERIFICATION = 'false';
  process.env.PROJECT_LIFECYCLE = 'true';
  process.env.TRACKING_DEVICE_BOUND = 'true'; // explicitly on for this suite (default is off)
  process.env.MONGODB_URI = mongod.getUri();
  process.env.JWT_ACCESS_SECRET = 'test-secret-test-secret-test-secret-123';
  process.env.STORAGE_TYPE = 'local';
  process.env.LOCAL_UPLOAD_PATH = root;
  process.env.ROUTING_URL = '';
  process.env.GEOCODER_URL = '';
  const db = await import('../src/config/db');
  disconnectDb = db.disconnectDb;
  await db.connectDb();
  envRef = (await import('../src/config/env')).env as unknown as typeof envRef;
  const { setTrackingNamespace } = await import('../src/modules/project-lifecycle/tracking.bus');
  setTrackingNamespace({ to: (room: string) => ({ emit: (event: string, payload: unknown) => emits.push({ room, event, payload }) }), in: () => ({ disconnectSockets: () => undefined }) } as never);
  const { User } = await import('../src/modules/users/user.model');
  const { hashPassword } = await import('../src/modules/auth/auth.service');
  app = (await import('../src/app')).createApp();
  const v = await (async () => {
    for (const [key, role] of [['BD', 'BD'], ['OPS', 'OPERATIONS'], ['EXEC', 'RECCE_EXECUTIVE'], ['EXEC2', 'RECCE_EXECUTIVE'], ['FIN', 'FINANCE'], ['CS', 'CLIENT_SERVICING'], ['COORD', 'RECCE_COORDINATOR']] as const) {
      const u = await User.create({ name: key, email: `${key.toLowerCase()}@t.com`, role, passwordHash: await hashPassword('Passw0rd!x') });
      uid[key] = String(u._id);
      tokens[key] = (await api().post('/api/v1/auth/login').send({ email: `${key.toLowerCase()}@t.com`, password: 'Passw0rd!x' })).body.data.accessToken;
    }
    clientId = (await api().post('/api/v1/clients').set(as('BD')).send({ name: 'Bind Client', code: 'BND' })).body.data._id;
    const id = (await api().post('/api/v1/vendors').set(as('OPS')).send({ name: 'Madurai Signs', type: 'ORGANIZATION', contactPerson: 'Contact', gstin: '33ABCDE1234F1Z5', mobile: '9000000011', district: 'Madurai' })).body.data._id;
    await api().put(`/api/v1/vendors/${id}/kyc`).set(as('OPS')).send({ pan: true, gst: true, bank: true, address: true });
    await api().post(`/api/v1/vendors/${id}/status`).set(as('OPS')).send({ status: 'ACTIVE' });
    return id as string;
  })();
  vendor.A = v;
  const u = await User.create({ name: 'VEND', email: 'vend@t.com', role: 'VENDOR', vendorId: v, passwordHash: await hashPassword('Passw0rd!x') });
  uid.VEND = String(u._id);
  tokens.VEND = (await api().post('/api/v1/auth/login').send({ email: 'vend@t.com', password: 'Passw0rd!x' })).body.data.accessToken;
}, 120_000);
afterAll(async () => {
  await disconnectDb();
  await mongod.stop();
  fs.rmSync(root, { recursive: true, force: true });
});
beforeEach(() => { envRef.trackingDeviceBound = true; envRef.TRACKING_CAPTURE_MODE = 'INTERVAL'; envRef.trackingMotionUsers = new Set(); envRef.TRACKING_CONFIG_VERSION = '1'; emits.length = 0; });

const GPS = { lat: 9.9, lng: 78.1, accuracy: 12 };
let seq = 0;
const k = () => `bind-key-${Date.now()}-${++seq}`;

async function makeProject(n: number, channel: 'IN_HOUSE' | 'VENDOR', person = 'EXEC') {
  counter++;
  const projectId = (await api().post('/api/v1/projects').set(as('BD')).send({ clientId, campaign: `Bind ${counter}`, status: 'DRAFT', requirementType: 'SHOP_DETAILS', expectedShops: Math.max(n, 1), startDate: '2026-11-01', targetDate: '2026-12-01', district: 'Madurai', contacts: [contact] })).body.data._id as string;
  await api().post(`/api/v1/projects/${projectId}/assign`).set(as('BD')).send({ assigneeId: uid.OPS });
  const { Site } = await import('../src/modules/sites/site.model');
  for (let i = 0; i < n; i++) {
    const base = { project: projectId, seq: i + 1, scenario: 'MEASUREMENT_REQUIRED', siteCode: `BD${counter}-S${i + 1}`, shopName: `B${counter}-${i}`, dealerName: `Dealer ${counter}-${i}`, district: 'Madurai', mobile: `9843${String(400000 + counter * 100 + i)}`, lat: 9.9, lng: 78.1 };
    const doc: Record<string, unknown> = { ...base, channel, ...(channel === 'VENDOR' ? { vendor: vendor.A } : {}), assignedTo: uid[person], assignedToAt: new Date() };
    await Site.create([doc]);
  }
  return projectId;
}
const life = (u: string, p: string) => api().get(`/api/v1/recce/projects/${p}/lifecycle`).set(as(u));
const startOn = (u: string, p: string, deviceId?: string, key = k(), extra: Record<string, unknown> = {}) => api().post(`/api/v1/recce/projects/${p}/lifecycle/start`).set(as(u)).send({ idempotencyKey: key, gps: GPS, ...(deviceId ? { deviceId } : {}), ...extra });
/** Active session id; its start (and Start fix time) is moved one hour back so readings "minutes ago" fall inside it (test data only). */
const sid = async (u: string, p: string) => {
  const id = (await life(u, p)).body.data.activeSession.id as string;
  const { ProjectWorkSession } = await import('../src/modules/project-lifecycle/lifecycle.model');
  const back = new Date(Date.now() - 60 * 60_000);
  await ProjectWorkSession.updateOne({ _id: id, startedAt: { $gt: back } }, { $set: { startedAt: back, 'tracking.lastFixAt': back } });
  return id;
};
let evn = 0;
const fix = (minsAgo: number, sessionIds: string[], extra: Record<string, unknown> = {}) => ({ eventId: `evb-${Date.now()}-${++evn}`, capturedAt: new Date(Date.now() - minsAgo * 60_000).toISOString(), lat: 9.9 + evn * 0.0001, lng: 78.1, accuracy: 15, source: 'PERIODIC', sessionIds, ...extra });
const post = (u: string, fixes: unknown[], extra: Record<string, unknown> = {}) => api().post('/api/v1/recce/tracking/fixes').set(as(u)).send({ fixes, ...extra });
const grantOf = async (u: string, deviceId: string) => (await api().post('/api/v1/recce/tracking/grant').set(as(u)).send({ deviceId })).body.data.token as string;
const dev = (t: string, body: object) => api().post('/api/v1/recce/tracking/device-fixes').set({ Authorization: `Bearer ${t}` }).send(body);
const ask = (u: string, p: string, s: string) => api().post(`/api/v1/recce-review/tracking/projects/${p}/sessions/${s}/capture-requests`).set(as(u));
const poll = (t: string) => api().get('/api/v1/recce/tracking/capture-requests').set({ Authorization: `Bearer ${t}` });
const ack = (t: string, id: string, body: object) => api().post(`/api/v1/recce/tracking/capture-requests/${id}/ack`).set({ Authorization: `Bearer ${t}` }).send(body);
const manual = (reqId: string, sessionId: string) => ({ eventId: `ondemand:${reqId}`, capturedAt: new Date().toISOString(), lat: 9.95, lng: 78.15, accuracy: 18, provider: 'gps', source: 'ON_DEMAND', captureRequestId: reqId, sessionIds: [sessionId], captureReason: 'ON_DEMAND' });
const models = () => import('../src/modules/project-lifecycle/lifecycle.model');
const sessionDoc = async (s: string) => (await (await models()).ProjectWorkSession.findById(s).lean())!;
const fixDoc = async (u: string, eventId: string) => (await models()).LocationFix.findOne({ user: new Types.ObjectId(uid[u]), eventId }).lean();
const gpsEmits = (eventId?: string) => emits.filter((e) => e.event === 'tracking:gps-persisted' && (!eventId || e.payload.eventId === eventId));
const routePoints = async (p: string, s: string) => ((await api().get(`/api/v1/recce-review/tracking/projects/${p}/sessions/${s}/route`).set(as('OPS'))).body.data.points ?? []) as { at: string }[];
const latestOf = async (p: string, s: string) => (await api().get(`/api/v1/recce-review/tracking/projects/${p}/sessions/${s}/capture-requests/latest`).set(as('OPS'))).body.data.request;
async function freshGap() { // the 30 s request rate limit is tested elsewhere; move earlier requests back in time
  const { CaptureRequest } = await models();
  await CaptureRequest.updateMany({}, { $set: { requestedAt: new Date(Date.now() - 120_000) } });
}


let hbn = 0;
const hb = (minsAgo: number, sessionIds: string[], extra: Record<string, unknown> = {}) => ({ eventId: `hb-${Date.now()}-${++hbn}`, at: new Date(Date.now() - minsAgo * 60_000).toISOString(), motionState: 'STATIONARY', sessionIds, ...extra });
const grantBody = async (u: string, deviceId: string) => (await api().post('/api/v1/recce/tracking/grant').set(as(u)).send({ deviceId })).body.data;


const FACTORY = { lat: 9.9948625, lng: 78.0393906 };
const off = (base: { lat: number; lng: number }, northM: number, eastM = 0) => ({ lat: base.lat + northM / 111_320, lng: base.lng + eastM / (111_320 * Math.cos((base.lat * Math.PI) / 180)) });
/** Four readings within a few metres over ~6 minutes: one stay for the timeline. */
const stay = (at: { lat: number; lng: number }, s: string, fromMinsAgo: number) => [0, 2, 4, 6].map((m, i) => fix(fromMinsAgo - m, [s], { ...off(at, i * 2), accuracy: 8 }));
const routeOf = async (p: string, s: string) => (await api().get(`/api/v1/recce-review/tracking/projects/${p}/sessions/${s}/route`).set(as('OPS'))).body.data;
async function shop(projectId: string, name: string, at: { lat: number; lng: number }, geoQuality: string | null, person = 'EXEC') {
  const { Site } = await import('../src/modules/sites/site.model');
  counter++;
  const [d] = await Site.create([{ project: projectId, seq: 90 + counter, scenario: 'MEASUREMENT_REQUIRED', siteCode: `V2-${counter}`, shopName: name, dealerName: name, district: 'Madurai', mobile: `9843${String(700000 + counter)}`, lat: at.lat, lng: at.lng, ...(geoQuality ? { geoQuality } : {}), channel: 'IN_HOUSE', assignedTo: uid[person], assignedToAt: new Date() }]);
  return String(d!._id);
}

describe('tracking config version on the grant', () => {
  it('2 only for a MOTION grant while TRACKING_CONFIG_VERSION=2; everything else stays 1', async () => {
    expect((await grantBody('EXEC', 'v2-a')).trackingConfigVersion).toBe(1); // defaults
    envRef.TRACKING_CONFIG_VERSION = '2';
    expect((await grantBody('EXEC', 'v2-a')).trackingConfigVersion).toBe(1); // INTERVAL never gets v2
    envRef.TRACKING_CAPTURE_MODE = 'MOTION';
    const g = await grantBody('EXEC', 'v2-a');
    expect(g.captureMode).toBe('MOTION');
    expect(g.trackingConfigVersion).toBe(2);
    envRef.TRACKING_CONFIG_VERSION = '1';
    expect((await grantBody('EXEC', 'v2-a')).trackingConfigVersion).toBe(1);
  });
});

describe('STAY_UPDATE points', () => {
  it('are stored as normal accepted points with their capture reason; an unknown reason still refuses the batch', async () => {
    const p = await makeProject(1, 'IN_HOUSE');
    await startOn('EXEC', p, 'v2-s');
    const s = await sid('EXEC', p);
    const t = await grantOf('EXEC', 'v2-s');
    const a = fix(1, [s], { lat: GPS.lat, lng: GPS.lng, captureReason: 'STAY_UPDATE', captureMode: 'MOTION', motionState: 'STATIONARY' });
    expect((await dev(t, { fixes: [a] })).status).toBe(200);
    const doc = await fixDoc('EXEC', a.eventId);
    expect(doc?.captureReason).toBe('STAY_UPDATE');
    expect(doc?.source).toBe('PERIODIC');
    // replay of the same eventId does not store a second point
    expect((await dev(t, { fixes: [a] })).status).toBe(200);
    expect(await (await models()).LocationFix.countDocuments({ user: new Types.ObjectId(uid.EXEC), eventId: a.eventId })).toBe(1);
    expect((await dev(t, { fixes: [fix(0, [s], { captureReason: 'EVERY_20S' })] })).status).toBe(422);
  });
});

describe('session tracking config version and stationary radius', () => {
  it('Start stamps version 2 only for an eligible MOTION person on a v2 app; older/new v1 sessions keep 50 m, v2 sessions use 25 m', async () => {
    const p1 = await makeProject(1, 'IN_HOUSE');
    await startOn('EXEC', p1, 'v2-r1');
    const s1 = await sid('EXEC', p1);
    expect((await sessionDoc(s1)).trackingConfigVersion).toBeNull();
    const r1 = await routeOf(p1, s1);
    expect(r1.trackingConfigVersion).toBe(1);
    expect(r1.stationaryRadiusM).toBe(50);
    expect(r1.analysis.rules.radiusM ?? 50).toBe(50);

    envRef.TRACKING_CONFIG_VERSION = '2';
    envRef.TRACKING_CAPTURE_MODE = 'MOTION';
    const p2 = await makeProject(1, 'IN_HOUSE', 'EXEC2');
    await startOn('EXEC2', p2, 'v2-r2', k(), { trackingConfigVersion: 2 });
    const s2 = await sid('EXEC2', p2);
    expect((await sessionDoc(s2)).trackingConfigVersion).toBe(2);
    const r2 = await routeOf(p2, s2);
    expect(r2.trackingConfigVersion).toBe(2);
    expect(r2.stationaryRadiusM).toBe(25);
    // the older session is NOT re-labelled when the switch changes
    expect((await routeOf(p1, s1)).stationaryRadiusM).toBe(50);
  });
  it('a 40 m apart pair is one stay under 50 m (v1) but not under 25 m (v2)', async () => {
    const { timelineOf } = await import('../src/modules/project-lifecycle/timeline');
    const at = (m: number) => new Date(Date.UTC(2026, 11, 24, 4, m));
    const pts = [0, 2, 4, 6].map((m, i) => ({ ...off(FACTORY, i % 2 ? 40 : 0), accuracy: 5, capturedAt: at(m), receivedAt: at(m) }));
    expect(timelineOf(pts as never, { sessionId: 'x' }).episodes.length).toBe(1);
    expect(timelineOf(pts as never, { sessionId: 'x', radiusM: 25 }).episodes.length).toBe(0);
  });
});

describe('place labels on stays', () => {
  it('a stay at the Factory is ADINN FACTORY (not a shop)', async () => {
    const p = await makeProject(0, 'IN_HOUSE');
    await shop(p, 'Near Factory Shop', off(FACTORY, 30), 'GPS');
    await startOn('EXEC', p, 'v2-f');
    const s = await sid('EXEC', p);
    expect((await post('EXEC', stay(FACTORY, s, 30), { deviceId: 'v2-f' })).status).toBe(200);
    const ep = (await routeOf(p, s)).analysis.episodes;
    expect(ep.length).toBe(1);
    expect(ep[0].place.kind).toBe('FACTORY');
    expect(ep[0].place.name).toBe('ADINN FACTORY');
  });
  it('assigned shop with GPS/MANUAL coordinates is named; ADDRESS-quality shops and other people\'s shops are never used', async () => {
    const p = await makeProject(0, 'IN_HOUSE');
    const A = { lat: 9.93, lng: 78.12 };
    const B = { lat: 9.94, lng: 78.13 };
    const C = { lat: 9.95, lng: 78.14 };
    await shop(p, 'Ravi Stores', A, 'MANUAL');
    await shop(p, 'Pincode Shop', B, 'PINCODE');
    await shop(p, 'Someone Else', C, 'GPS', 'EXEC2');
    await startOn('EXEC', p, 'v2-sh');
    const s = await sid('EXEC', p);
    expect((await post('EXEC', [...stay(A, s, 50), ...stay(B, s, 35), ...stay(C, s, 20)], { deviceId: 'v2-sh' })).status).toBe(200);
    const ep = (await routeOf(p, s)).analysis.episodes;
    expect(ep.length).toBe(3);
    expect(ep[0].place).toMatchObject({ kind: 'SHOP', name: 'Ravi Stores', basis: 'GEOFENCE' });
    expect(ep[1].place).toBeNull();
    expect(ep[2].place).toBeNull();
  });
  it('two shops in range: AMBIGUOUS, unless the person had exactly one of them open in the app during the stay', async () => {
    const p = await makeProject(0, 'IN_HOUSE');
    const A = { lat: 9.96, lng: 78.15 };
    const one = await shop(p, 'Shop One', off(A, 10), 'GPS');
    await shop(p, 'Shop Two', off(A, -12), 'GPS');
    await startOn('EXEC', p, 'v2-amb');
    const s = await sid('EXEC', p);
    expect((await post('EXEC', stay(A, s, 30), { deviceId: 'v2-amb' })).status).toBe(200);
    expect((await routeOf(p, s)).analysis.episodes[0].place).toEqual({ kind: 'AMBIGUOUS', candidates: 2 });
    const { ShopInteraction } = await models();
    await ShopInteraction.create({ eventId: `ev-open-${Date.now()}`, user: uid.EXEC, project: p, session: s, site: one, kind: 'OPEN', reason: 'OPENED', at: new Date(Date.now() - 31 * 60_000) });
    expect((await routeOf(p, s)).analysis.episodes[0].place).toMatchObject({ kind: 'SHOP', name: 'Shop One', basis: 'APP_OPEN' });
  });
  it('labels are additive on Track (overall-route) too, and office roles only', async () => {
    const p = await makeProject(1, 'IN_HOUSE');
    await startOn('EXEC', p, 'v2-o');
    const s = await sid('EXEC', p);
    expect((await post('EXEC', stay(FACTORY, s, 30), { deviceId: 'v2-o' })).status).toBe(200);
    const o = await api().get(`/api/v1/recce-review/tracking/projects/${p}/overall-route`).set(as('OPS'));
    expect(o.status).toBe(200);
    const mine = o.body.data.sessions.find((x: { id: string }) => x.id === s);
    expect(mine.analysis.episodes[0].place.kind).toBe('FACTORY');
    expect(mine.stationaryRadiusM).toBe(50);
    expect((await api().get(`/api/v1/recce-review/tracking/projects/${p}/sessions/${s}/route`).set(as('EXEC'))).status).toBe(403);
    expect((await api().get(`/api/v1/recce-review/tracking/projects/${p}/sessions/${s}/route`).set(as('FIN'))).status).toBe(403);
  });
});


/** F3 (2026-12-24): the session version follows the effective grant and the app, never the env switch alone; fixed for the session. */
describe('F3 session version consistency', () => {
  const endAll = async () => { const { ProjectWorkSession } = await models(); await ProjectWorkSession.updateMany({ endedAt: null }, { $set: { endedAt: new Date() } }); };
  const startNew = async (u: string, extra: Record<string, unknown>, deviceId = `f3-${++seq}`) => {
    const p = await makeProject(1, 'IN_HOUSE', u);
    const r = await startOn(u, p, deviceId, k(), extra);
    return { p, r, s: (await life(u, p)).body.data.activeSession?.id as string, deviceId };
  };

  it('v2 needs switch 2 + MOTION grant + a v2 app; each missing part keeps v1 (null)', async () => {
    await endAll();
    envRef.TRACKING_CONFIG_VERSION = '2'; // INTERVAL grant (the env switch alone)
    let x = await startNew('EXEC', { trackingConfigVersion: 2 });
    expect((await sessionDoc(x.s)).trackingConfigVersion).toBeNull();
    await endAll();
    envRef.TRACKING_CAPTURE_MODE = 'MOTION'; // older app: sends no version
    x = await startNew('EXEC', {});
    expect((await sessionDoc(x.s)).trackingConfigVersion).toBeNull();
    await endAll();
    envRef.TRACKING_CONFIG_VERSION = '1'; // switch off, v2 app
    x = await startNew('EXEC', { trackingConfigVersion: 2 });
    expect((await sessionDoc(x.s)).trackingConfigVersion).toBeNull();
    await endAll();
    envRef.TRACKING_CONFIG_VERSION = '2'; // everything present
    x = await startNew('EXEC', { trackingConfigVersion: 2 });
    expect((await sessionDoc(x.s)).trackingConfigVersion).toBe(2);
    expect((await grantBody('EXEC', x.deviceId)).trackingConfigVersion).toBe(2);
    await endAll();
  });

  it('the allow-list decides MOTION: a person outside it gets v1 even with switch 2', async () => {
    await endAll();
    envRef.TRACKING_CONFIG_VERSION = '2';
    envRef.TRACKING_CAPTURE_MODE = 'MOTION';
    envRef.trackingMotionUsers = new Set([uid.EXEC2]);
    const x = await startNew('EXEC', { trackingConfigVersion: 2 });
    expect((await sessionDoc(x.s)).trackingConfigVersion).toBeNull();
    expect((await grantBody('EXEC', x.deviceId)).trackingConfigVersion).toBe(1);
    await endAll();
  });

  it('a running session keeps its version: a setting change mid-session does not change the grant the phone gets', async () => {
    await endAll();
    envRef.TRACKING_CONFIG_VERSION = '2';
    envRef.TRACKING_CAPTURE_MODE = 'MOTION';
    const v2 = await startNew('EXEC', { trackingConfigVersion: 2 });
    envRef.TRACKING_CONFIG_VERSION = '1'; // switched off while the session runs
    expect((await grantBody('EXEC', v2.deviceId)).trackingConfigVersion).toBe(2);
    expect((await sessionDoc(v2.s)).trackingConfigVersion).toBe(2);
    await endAll();

    const v1 = await startNew('EXEC', { trackingConfigVersion: 2 }); // started while off
    envRef.TRACKING_CONFIG_VERSION = '2'; // switched on while the v1 session runs
    expect((await grantBody('EXEC', v1.deviceId)).trackingConfigVersion).toBe(1);
    expect((await sessionDoc(v1.s)).trackingConfigVersion).toBeNull();
    await endAll();
  });

  it('a second project started while one runs shares its version (one capture engine per phone)', async () => {
    await endAll();
    envRef.TRACKING_CONFIG_VERSION = '1';
    envRef.TRACKING_CAPTURE_MODE = 'MOTION';
    const a = await startNew('EXEC', { trackingConfigVersion: 2 }); // v1
    envRef.TRACKING_CONFIG_VERSION = '2';
    const b = await startNew('EXEC', { trackingConfigVersion: 2 });
    expect((await sessionDoc(a.s)).trackingConfigVersion).toBeNull();
    expect((await sessionDoc(b.s)).trackingConfigVersion).toBeNull(); // not 2: the phone still runs v1 for project a
    await endAll();
  });

  it('a replayed Start keeps the stored version; invalid client values are refused before anything is written', async () => {
    await endAll();
    envRef.TRACKING_CONFIG_VERSION = '2';
    envRef.TRACKING_CAPTURE_MODE = 'MOTION';
    const p = await makeProject(1, 'IN_HOUSE');
    const key = k();
    expect((await startOn('EXEC', p, 'f3-rp', key, { trackingConfigVersion: 2 })).status).toBe(200);
    const s = (await life('EXEC', p)).body.data.activeSession.id as string;
    envRef.TRACKING_CONFIG_VERSION = '1';
    expect((await startOn('EXEC', p, 'f3-rp', key, { trackingConfigVersion: 2 })).status).toBe(200);
    expect((await sessionDoc(s)).trackingConfigVersion).toBe(2);
    await endAll();
    const q = await makeProject(1, 'IN_HOUSE');
    for (const bad of ['2', 0, 2.5, -1, null]) expect((await startOn('EXEC', q, 'f3-bad', k(), { trackingConfigVersion: bad })).status).toBe(422);
    expect((await life('EXEC', q)).body.data.activeSession).toBeFalsy();
  });

  it('historical sessions (no version stored) stay v1 / 50 m whatever the setting', async () => {
    envRef.TRACKING_CONFIG_VERSION = '2';
    envRef.TRACKING_CAPTURE_MODE = 'MOTION';
    const p = await makeProject(1, 'IN_HOUSE');
    await startOn('EXEC', p, 'f3-h', k(), { trackingConfigVersion: 2 });
    const s = (await life('EXEC', p)).body.data.activeSession.id as string;
    const { ProjectWorkSession } = await models();
    await ProjectWorkSession.updateOne({ _id: s }, { $unset: { trackingConfigVersion: 1 } }); // a record from before the field existed
    expect((await routeOf(p, s)).stationaryRadiusM).toBe(50);
    await endAll();
  });
});

describe('F3 prerequisite: a running v2 session vs a grant change', () => {
  it('person removed from the MOTION allow-list mid-session: the phone keeps MOTION + v2 until the session ends', async () => {
    const { ProjectWorkSession } = await models();
    await ProjectWorkSession.updateMany({ endedAt: null }, { $set: { endedAt: new Date() } });
    envRef.TRACKING_CONFIG_VERSION = '2';
    envRef.TRACKING_CAPTURE_MODE = 'MOTION';
    const p = await makeProject(1, 'IN_HOUSE');
    await startOn('EXEC', p, 'f3-pre', k(), { trackingConfigVersion: 2 });
    envRef.trackingMotionUsers = new Set([uid.EXEC2]); // EXEC no longer eligible
    const g = await grantBody('EXEC', 'f3-pre');
    expect(g.captureMode).toBe('MOTION');
    expect(g.trackingConfigVersion).toBe(2);
    await ProjectWorkSession.updateMany({ endedAt: null }, { $set: { endedAt: new Date() } });
    const after = await grantBody('EXEC', 'f3-pre'); // after End the current setting applies again
    expect(after.captureMode).toBe('INTERVAL');
    expect(after.trackingConfigVersion).toBe(1);
  });
});

describe('F3 Start-to-grant race (setting changes after Start, before the first grant)', () => {
  it('the first grant after Start always carries the stored session version, never the current setting', async () => {
    const { ProjectWorkSession } = await models();
    const endAll = () => ProjectWorkSession.updateMany({ endedAt: null }, { $set: { endedAt: new Date() } });
    await endAll();
    envRef.TRACKING_CONFIG_VERSION = '2'; envRef.TRACKING_CAPTURE_MODE = 'MOTION';
    const p1 = await makeProject(1, 'IN_HOUSE');
    await startOn('EXEC', p1, 'race-a', k(), { trackingConfigVersion: 2 });
    envRef.TRACKING_CONFIG_VERSION = '1'; envRef.TRACKING_CAPTURE_MODE = 'INTERVAL'; // flipped before the phone asked for its grant
    const g1 = await grantBody('EXEC', 'race-a');
    expect(g1.trackingConfigVersion).toBe(2);
    expect(g1.captureMode).toBe('MOTION');
    await endAll();

    envRef.TRACKING_CONFIG_VERSION = '1'; envRef.TRACKING_CAPTURE_MODE = 'MOTION';
    const p2 = await makeProject(1, 'IN_HOUSE');
    await startOn('EXEC', p2, 'race-b', k(), { trackingConfigVersion: 2 }); // stored as v1 (null)
    envRef.TRACKING_CONFIG_VERSION = '2';
    expect((await grantBody('EXEC', 'race-b')).trackingConfigVersion).toBe(1);
    await endAll();
  });
});
