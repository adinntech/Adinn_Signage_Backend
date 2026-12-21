import { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import type { Express } from 'express';

/**
 * Phase 1: session-level device binding (TRACKING_DEVICE_BOUND), manual capture ownership, atomic last-fix ordering, the clock-check fix
 * and the additive socket fields. Real HTTP + in-memory MongoDB; the socket namespace is replaced by a recorder (room + event + payload)
 * so every `tracking:gps-persisted` emit can be checked. Socket authentication / room RBAC stay covered by tracking-socket.test.ts.
 */
let mongod: MongoMemoryServer;
let app: Express;
let disconnectDb: () => Promise<unknown>;
let root: string;
let envRef: { trackingDeviceBound: boolean };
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
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'signage-binding-'));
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
  envRef = (await import('../src/config/env')).env as unknown as { trackingDeviceBound: boolean };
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
beforeEach(() => { envRef.trackingDeviceBound = true; emits.length = 0; });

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
const startOn = (u: string, p: string, deviceId?: string, key = k()) => api().post(`/api/v1/recce/projects/${p}/lifecycle/start`).set(as(u)).send({ idempotencyKey: key, gps: GPS, ...(deviceId ? { deviceId } : {}) });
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

describe('Start binds the session to its phone', () => {
  it('binds once at Start; a replay or a second phone pressing Start never rebinds', async () => {
    const p = await makeProject(1, 'IN_HOUSE');
    const key = k();
    expect((await startOn('EXEC', p, 'phone-A', key)).status).toBe(200);
    const s = await sid('EXEC', p);
    expect((await sessionDoc(s)).tracking?.boundDeviceId).toBe('phone-A');
    expect((await startOn('EXEC', p, 'phone-B', key)).status).toBe(200); // same request replayed from another phone
    expect((await startOn('EXEC', p, 'phone-B')).status).toBe(200); // a second phone presses Start: returns the running session
    expect(await sid('EXEC', p)).toBe(s);
    expect((await sessionDoc(s)).tracking?.boundDeviceId).toBe('phone-A');
    // Start GPS / time behaviour unchanged.
    const d = await sessionDoc(s);
    expect(d.startGps).toMatchObject({ lat: GPS.lat, lng: GPS.lng, accuracy: GPS.accuracy });
    expect(d.tracking?.lastFix).toMatchObject({ lat: GPS.lat, lng: GPS.lng });
  });
});

describe('A. single device', () => {
  it('the bound phone feeds its session: stored, lastFix moves, route has it, one emit with the session id and additive fields (no device id)', async () => {
    const p = await makeProject(1, 'IN_HOUSE');
    await startOn('EXEC', p, 'phone-A');
    const s = await sid('EXEC', p);
    const tA = await grantOf('EXEC', 'phone-A');
    emits.length = 0;
    // Same place as the Start fix (a few ms later), so the unchanged route rule (speed / jump filter) keeps it.
    const f = fix(0, [s], { lat: GPS.lat, lng: GPS.lng, accuracy: 120, motionState: 'MOVING' });
    const r = await dev(tA, { fixes: [f] });
    expect(r.status).toBe(200);
    expect(r.body.data.accepted).toEqual([f.eventId]);
    expect(r.body.data.otherDevice).toEqual([]);
    expect(r.body.data.sessions).toEqual([{ id: s, projectId: p, active: true, otherDevice: false }]);
    const d = await fixDoc('EXEC', f.eventId);
    expect(d?.sessions.map(String)).toEqual([s]);
    expect(d?.verification).toBe('ACCEPTED');
    expect(d?.motionState).toBe('MOVING');
    expect(d?.deviceId).toBe('phone-A');
    const sd = await sessionDoc(s);
    expect(+sd.tracking!.lastFixAt!).toBe(+new Date(f.capturedAt));
    expect(sd.tracking?.lastFix).toMatchObject({ lat: f.lat, lng: f.lng, accuracy: 120 });
    expect((await routePoints(p, s)).some((x) => +new Date(x.at) === +new Date(f.capturedAt))).toBe(true);
    const e = gpsEmits(f.eventId);
    expect(e).toHaveLength(1);
    expect(e[0]!.room).toBe(`proj:${p}`);
    expect(e[0]!.payload).toMatchObject({ v: 1, sessionIds: [s], source: 'PERIODIC', motionState: 'MOVING', accuracyClass: 'LOW_ACCURACY' });
    expect(typeof e[0]!.payload.receivedAt).not.toBe('undefined');
    expect(e[0]!.payload.receivedAt).not.toBeNull();
    expect(JSON.stringify(e[0]!.payload)).not.toMatch(/deviceId|phone-A|trk_/);
  });

  it('accuracy classes on the socket: 50 m VALID, 50.1 m LOW_ACCURACY, 200 m LOW_ACCURACY, 200.1 m UNTRUSTED_FOR_ROUTE', async () => {
    const { accuracyClassOf } = await import('../src/modules/project-lifecycle/tracking.bus');
    expect([0, 50, 50.1, 200, 200.1].map(accuracyClassOf)).toEqual(['VALID', 'VALID', 'LOW_ACCURACY', 'LOW_ACCURACY', 'UNTRUSTED_FOR_ROUTE']);
  });
});

describe('B. two phones on one login', () => {
  it("phone B's readings stay raw history: not in the session, lastFix, route, socket or health", async () => {
    const p = await makeProject(1, 'IN_HOUSE');
    await startOn('EXEC', p, 'phone-A');
    const s = await sid('EXEC', p);
    const tA = await grantOf('EXEC', 'phone-A');
    const tB = await grantOf('EXEC', 'phone-B'); // B logs in too; A's grant keeps working (per-phone grants)
    const a = fix(3, [s]);
    expect((await dev(tA, { fixes: [a] })).body.data.accepted).toEqual([a.eventId]);
    const before = await sessionDoc(s);
    emits.length = 0;
    const b = fix(1, [s], { lat: 10.5, lng: 79.5 }); // newer and far away: must not move the marker
    const rb = await dev(tB, { fixes: [b], faults: [{ eventId: `flt-${Date.now()}`, at: new Date().toISOString(), reason: 'GPS_DISABLED', sessionIds: [s] }] });
    expect(rb.status).toBe(200);
    expect(rb.body.data.accepted).toEqual([b.eventId]); // stored (raw history), not lost
    expect(rb.body.data.otherDevice).toEqual([b.eventId]);
    expect(rb.body.data.sessions[0]).toMatchObject({ id: s, active: true, otherDevice: true });
    const d = await fixDoc('EXEC', b.eventId);
    expect(d?.sessions).toEqual([]);
    expect(d?.otherDeviceSessions?.map(String)).toEqual([s]);
    expect(d?.verification).toBe('OTHER_DEVICE');
    expect(d?.deviceId).toBe('phone-B');
    expect(d?.projects.map(String)).toEqual([p]); // project kept so a project deletion still removes it
    const after = await sessionDoc(s);
    expect(after.tracking?.lastFix).toEqual(before.tracking?.lastFix);
    expect(+after.tracking!.lastFixAt!).toBe(+before.tracking!.lastFixAt!);
    expect(after.tracking?.fixCount).toBe(before.tracking?.fixCount);
    expect(after.tracking?.failure?.reason ?? null).toBeNull(); // B's GPS fault says nothing about A
    expect(gpsEmits(b.eventId)).toHaveLength(0);
    expect((await routePoints(p, s)).some((x) => +new Date(x.at) === +new Date(b.capturedAt))).toBe(false);
    const ov = (await api().get(`/api/v1/recce-review/tracking/projects/${p}/overall-route`).set(as('OPS'))).body.data.sessions.find((x: { id: string }) => x.id === s);
    expect(ov.lastLocation).toMatchObject({ lat: a.lat, lng: a.lng });
    // A replay of B's batch writes nothing twice and still emits nothing.
    const again = await dev(tB, { fixes: [b] });
    expect(again.body.data.duplicate).toEqual([b.eventId]);
    expect(gpsEmits(b.eventId)).toHaveLength(0);
  });

  it('the app path (access token): a body without a phone id cannot feed a bound session; the bound phone id can', async () => {
    const p = await makeProject(1, 'IN_HOUSE');
    await startOn('EXEC', p, 'phone-A');
    const s = await sid('EXEC', p);
    const none = fix(1, [s]);
    expect((await post('EXEC', [none])).body.data.otherDevice).toEqual([none.eventId]);
    expect((await fixDoc('EXEC', none.eventId))?.sessions).toEqual([]);
    const own = fix(0, [s]);
    expect((await post('EXEC', [own], { deviceId: 'phone-A' })).body.data.otherDevice).toEqual([]);
    expect((await fixDoc('EXEC', own.eventId))?.sessions.map(String)).toEqual([s]);
  });

  it('vendor login: same rule', async () => {
    const p = await makeProject(1, 'VENDOR', 'VEND');
    const st = await startOn('VEND', p, 'v-phone-1');
    expect(st.status).toBe(200);
    const s = await sid('VEND', p);
    const t1 = await grantOf('VEND', 'v-phone-1');
    const t2 = await grantOf('VEND', 'v-phone-2');
    const f1 = fix(2, [s]), f2 = fix(1, [s], { lat: 11, lng: 77 });
    await dev(t1, { fixes: [f1] });
    expect((await dev(t2, { fixes: [f2] })).body.data.otherDevice).toEqual([f2.eventId]);
    expect((await sessionDoc(s)).tracking?.lastFix).toMatchObject({ lat: f1.lat, lng: f1.lng });
  });
});

describe('C/D. several sessions', () => {
  it('C: two projects on two phones of one login: each session takes only its own phone', async () => {
    const p1 = await makeProject(1, 'IN_HOUSE', 'EXEC2'), p2 = await makeProject(1, 'IN_HOUSE', 'EXEC2');
    await startOn('EXEC2', p1, 'phone-1');
    await startOn('EXEC2', p2, 'phone-2');
    const s1 = await sid('EXEC2', p1), s2 = await sid('EXEC2', p2);
    const t1 = await grantOf('EXEC2', 'phone-1'), t2 = await grantOf('EXEC2', 'phone-2');
    emits.length = 0;
    const a = fix(1, [s1, s2]), b = fix(1, [s1, s2], { lat: 12, lng: 80 });
    await dev(t1, { fixes: [a] });
    await dev(t2, { fixes: [b] });
    expect((await fixDoc('EXEC2', a.eventId))?.sessions.map(String)).toEqual([s1]);
    expect((await fixDoc('EXEC2', a.eventId))?.otherDeviceSessions?.map(String)).toEqual([s2]);
    expect((await fixDoc('EXEC2', a.eventId))?.verification).toBe('ACCEPTED'); // it does belong to s1
    expect((await fixDoc('EXEC2', b.eventId))?.sessions.map(String)).toEqual([s2]);
    expect((await sessionDoc(s1)).tracking?.lastFix).toMatchObject({ lat: a.lat });
    expect((await sessionDoc(s2)).tracking?.lastFix).toMatchObject({ lat: 12 });
    expect(gpsEmits(a.eventId).map((e) => [e.room, e.payload.sessionIds])).toEqual([[`proj:${p1}`, [s1]]]);
    expect(gpsEmits(b.eventId).map((e) => [e.room, e.payload.sessionIds])).toEqual([[`proj:${p2}`, [s2]]]);
  });

  it('D: one phone with two sessions: one stored reading joins both, one emit per project', async () => {
    const p1 = await makeProject(1, 'IN_HOUSE'), p2 = await makeProject(1, 'IN_HOUSE');
    await startOn('EXEC', p1, 'phone-D');
    await startOn('EXEC', p2, 'phone-D');
    const s1 = await sid('EXEC', p1), s2 = await sid('EXEC', p2);
    const t = await grantOf('EXEC', 'phone-D');
    emits.length = 0;
    const f = fix(0, [s1, s2]);
    await dev(t, { fixes: [f] });
    expect(await (await models()).LocationFix.countDocuments({ eventId: f.eventId })).toBe(1);
    expect((await fixDoc('EXEC', f.eventId))?.sessions.map(String).sort()).toEqual([s1, s2].sort());
    expect(gpsEmits(f.eventId).map((e) => e.room).sort()).toEqual([`proj:${p1}`, `proj:${p2}`].sort());
    for (const s of [s1, s2]) expect(+(await sessionDoc(s)).tracking!.lastFixAt!).toBe(+new Date(f.capturedAt));
  });
});

describe('E/F. manual capture belongs to the bound phone', () => {
  it('E: request is bound at creation; phone B cannot see, claim or answer it; phone A completes it once; lastFix untouched', async () => {
    const p = await makeProject(1, 'IN_HOUSE');
    await startOn('EXEC', p, 'phone-A');
    const s = await sid('EXEC', p);
    const tA = await grantOf('EXEC', 'phone-A'), tB = await grantOf('EXEC', 'phone-B');
    await freshGap();
    emits.length = 0;
    const r = await ask('OPS', p, s);
    expect(r.status).toBe(200);
    const id = r.body.data.id as string;
    const { CaptureRequest, LocationFix } = await models();
    expect(await CaptureRequest.findById(id).lean()).toMatchObject({ deviceId: 'phone-A', deviceBound: true, status: 'PENDING' });
    // delivered only to the bound phone's room
    expect(emits.filter((e) => e.event === 'capture:request').map((e) => e.room)).toEqual([`dev:${uid.EXEC}:phone-A`]);
    const before = await sessionDoc(s);
    expect((await poll(tB)).body.data.requests.filter((x: { id: string }) => x.id === id)).toEqual([]);
    const bAck = await ack(tB, id, { state: 'CAPTURING' });
    expect(bAck.status).toBe(409);
    expect(bAck.body.error.code).toBe('DEVICE_MISMATCH');
    expect(await CaptureRequest.findById(id).lean()).toMatchObject({ deviceId: 'phone-A', status: 'PENDING' }); // kept for the right phone
    expect((await poll(tA)).body.data.requests.map((x: { id: string }) => x.id)).toContain(id);
    expect((await ack(tA, id, { state: 'CAPTURING' })).body.data).toMatchObject({ status: 'CAPTURING', execute: true });
    const fromB = await dev(tB, { fixes: [manual(id, s)] });
    expect(fromB.body.data.rejected).toEqual([{ eventId: `ondemand:${id}`, reason: 'DEVICE_MISMATCH' }]);
    const fromA = await dev(tA, { fixes: [manual(id, s)] });
    expect(fromA.body.data.accepted).toEqual([`ondemand:${id}`]);
    expect((await dev(tA, { fixes: [manual(id, s)] })).body.data.duplicate).toEqual([`ondemand:${id}`]);
    expect(await LocationFix.countDocuments({ captureRequest: new Types.ObjectId(id) })).toBe(1);
    expect((await latestOf(p, s)).status).toBe('SYNCED');
    const after = await sessionDoc(s);
    expect(after.tracking?.lastFix).toEqual(before.tracking?.lastFix); // manual never moves the live marker
    expect(+after.tracking!.lastFixAt!).toBe(+before.tracking!.lastFixAt!);
    expect(gpsEmits(`ondemand:${id}`).map((e) => e.payload.source)).toEqual(['ON_DEMAND']);
  });

  it('F: two phones poll / acknowledge at the same moment: only the bound phone gets it, one DELIVERED transition', async () => {
    const p = await makeProject(1, 'IN_HOUSE');
    await startOn('EXEC', p, 'phone-A');
    const s = await sid('EXEC', p);
    const tA = await grantOf('EXEC', 'phone-A'), tB = await grantOf('EXEC', 'phone-B');
    await freshGap();
    const id = (await ask('OPS', p, s)).body.data.id as string;
    const [pa, pb] = await Promise.all([poll(tA), poll(tB)]);
    expect(pa.body.data.requests.map((x: { id: string }) => x.id)).toContain(id);
    expect(pb.body.data.requests.map((x: { id: string }) => x.id)).not.toContain(id);
    const [aa, ab] = await Promise.all([ack(tA, id, { state: 'RECEIVED' }), ack(tB, id, { state: 'RECEIVED' })]);
    expect(aa.status).toBe(200);
    expect(ab.status).toBe(409);
    const { CaptureRequest } = await models();
    const doc = await CaptureRequest.findById(id).lean();
    expect(doc?.deviceId).toBe('phone-A');
    expect(doc?.transitions.filter((t) => t.to === 'DELIVERED')).toHaveLength(1);
    expect(ab.body.error.code).toBe('DEVICE_MISMATCH');
    expect(doc?.transitions.filter((t) => t.to === 'RECEIVED')).toHaveLength(1); // only phone A's acknowledgement moved it
  });
});

describe('G/H. ordering of the live location', () => {
  it('G: an older delayed reading never replaces a newer one; equal time uses the event id', async () => {
    const p = await makeProject(1, 'IN_HOUSE');
    await startOn('EXEC', p, 'phone-G');
    const s = await sid('EXEC', p);
    const t = await grantOf('EXEC', 'phone-G');
    const newer = fix(1, [s]), older = fix(6, [s], { lat: 8.1 });
    await dev(t, { fixes: [newer] });
    await dev(t, { fixes: [older] });
    expect((await sessionDoc(s)).tracking?.lastFix).toMatchObject({ lat: newer.lat });
    expect(+(await sessionDoc(s)).tracking!.lastFixAt!).toBe(+new Date(newer.capturedAt));
    const at = new Date(Date.now() - 30_000).toISOString();
    await dev(t, { fixes: [{ ...fix(0, [s], { lat: 7.7 }), eventId: 'zz-tie-later', capturedAt: at }] });
    await dev(t, { fixes: [{ ...fix(0, [s], { lat: 7.1 }), eventId: 'aa-tie-earlier', capturedAt: at }] });
    expect((await sessionDoc(s)).tracking).toMatchObject({ lastFixEventId: 'zz-tie-later', lastFix: { lat: 7.7 } });
    expect((await sessionDoc(s)).tracking?.health).toBe('TRACKING');
  });

  it('H: concurrent batches in random order end on the newest reading', async () => {
    const p = await makeProject(1, 'IN_HOUSE');
    await startOn('EXEC', p, 'phone-H');
    const s = await sid('EXEC', p);
    const t = await grantOf('EXEC', 'phone-H');
    const list = Array.from({ length: 12 }, (_, i) => fix(12 - i, [s], { lat: 9 + i * 0.01 }));
    const shuffled = [...list].sort(() => Math.random() - 0.5);
    await Promise.all(shuffled.map((f) => dev(t, { fixes: [f] })));
    const newest = list[list.length - 1]!;
    const d = await sessionDoc(s);
    expect(+d.tracking!.lastFixAt!).toBe(+new Date(newest.capturedAt));
    expect(d.tracking?.lastFix).toMatchObject({ lat: newest.lat });
    expect(d.tracking?.fixCount).toBe(1 + list.length); // start fix + each reading once

    // Direct service calls racing an older write against a newer one, many times.
    const { touchSession } = await import('../src/modules/project-lifecycle/tracking.service');
    for (let i = 0; i < 10; i++) {
      const base = Date.now() + i * 1000;
      await Promise.all([
        touchSession(s, new Date(base - 500), `old-${i}`, { lat: 1, lng: 1, accuracy: 9 }, 1, new Date()),
        touchSession(s, new Date(base), `new-${i}`, { lat: 2, lng: 2, accuracy: 9 }, 1, new Date()),
      ]);
      expect((await sessionDoc(s)).tracking).toMatchObject({ lastFixEventId: `new-${i}`, lastFix: { lat: 2 } });
    }
  });
});

describe('I/J. legacy sessions and the flag', () => {
  it('I: a session without a binding keeps the older behaviour while the flag is on (other phone attached, labelled; capture claimable as before)', async () => {
    envRef.trackingDeviceBound = false;
    const p = await makeProject(1, 'IN_HOUSE');
    await startOn('EXEC', p, 'phone-OLD'); // started before binding existed: deviceId stored, no binding
    const s = await sid('EXEC', p);
    expect((await sessionDoc(s)).tracking?.boundDeviceId ?? null).toBeNull();
    envRef.trackingDeviceBound = true;
    const tX = await grantOf('EXEC', 'phone-X');
    const f = fix(0, [s], { lat: 10.1 });
    expect((await dev(tX, { fixes: [f] })).body.data.otherDevice).toEqual([]);
    const d = await fixDoc('EXEC', f.eventId);
    expect(d?.sessions.map(String)).toEqual([s]);
    expect(d?.verification).toBe('OTHER_DEVICE'); // the earlier label, still attached
    // Trusted route integrity (2026-12-21, approved): another phone's reading is raw history only; it no longer becomes the live location.
    expect((await sessionDoc(s)).tracking?.lastFix).not.toMatchObject({ lat: 10.1 });
    await freshGap();
    const id = (await ask('OPS', p, s)).body.data.id as string;
    const { CaptureRequest } = await models();
    expect(await CaptureRequest.findById(id).lean()).toMatchObject({ deviceId: null, deviceBound: false });
    expect((await poll(tX)).body.data.requests.map((x: { id: string }) => x.id)).toContain(id); // first phone claims, as before
    expect((await CaptureRequest.findById(id).lean())?.deviceId).toBe('phone-X');
    const tY = await grantOf('EXEC', 'phone-Y');
    expect((await ack(tY, id, { state: 'CAPTURING' })).status).toBe(409);
    // A session started without any phone id (older app) is never bound, flag on or off.
    const p2 = await makeProject(1, 'IN_HOUSE');
    await startOn('EXEC', p2);
    expect((await sessionDoc(await sid('EXEC', p2))).tracking?.boundDeviceId ?? null).toBeNull();
  });

  it('J: flag off = earlier behaviour everywhere, even for a session bound while it was on; nothing is rewritten', async () => {
    const p = await makeProject(1, 'IN_HOUSE');
    await startOn('EXEC', p, 'phone-J');
    const s = await sid('EXEC', p);
    envRef.trackingDeviceBound = false;
    const p2 = await makeProject(1, 'IN_HOUSE');
    await startOn('EXEC', p2, 'phone-J2');
    expect((await sessionDoc(await sid('EXEC', p2))).tracking?.boundDeviceId ?? null).toBeNull(); // off: never bound
    const tK = await grantOf('EXEC', 'phone-K');
    emits.length = 0;
    const f = fix(0, [s], { lat: 10.3 });
    const r = await dev(tK, { fixes: [f] });
    expect(r.body.data.otherDevice).toEqual([]);
    expect((await fixDoc('EXEC', f.eventId))?.sessions.map(String)).toEqual([s]);
    expect((await fixDoc('EXEC', f.eventId))?.verification).toBe('OTHER_DEVICE');
    // Trusted route integrity (2026-12-21, approved): the session was started on phone-J, so phone-K's reading is not published live.
    expect(gpsEmits(f.eventId)).toHaveLength(0);
    expect((await sessionDoc(s)).tracking?.boundDeviceId).toBe('phone-J'); // stored binding untouched
    await freshGap();
    const id = (await ask('OPS', p, s)).body.data.id as string;
    expect((await (await models()).CaptureRequest.findById(id).lean())).toMatchObject({ deviceId: null, deviceBound: false });
  });
});

describe('Clock check (former self-comparison)', () => {
  it('monotonic clock agreeing = accepted; a changed wall clock = CLOCK_SUSPECT; a phone restart (clock reset) is not judged', async () => {
    const p = await makeProject(1, 'IN_HOUSE');
    await startOn('EXEC', p, 'phone-C');
    const s = await sid('EXEC', p);
    const t = await grantOf('EXEC', 'phone-C');
    const base = Date.now() - 40 * 60_000;
    const at = (m: number) => new Date(base + m * 60_000).toISOString();
    const ok1 = { ...fix(0, [s]), capturedAt: at(0), elapsedMs: 1_000_000 };
    const ok2 = { ...fix(0, [s]), capturedAt: at(10), elapsedMs: 1_000_000 + 10 * 60_000 };
    const jump = { ...fix(0, [s]), capturedAt: at(30), elapsedMs: 1_000_000 + 11 * 60_000 }; // wall +20 min, mono +1 min
    const reboot = { ...fix(0, [s]), capturedAt: at(35), elapsedMs: 5_000 }; // clock reset after a restart
    await dev(t, { fixes: [ok1, ok2, jump, reboot] });
    expect((await fixDoc('EXEC', ok1.eventId))?.verification).toBe('ACCEPTED_LATE');
    expect((await fixDoc('EXEC', ok2.eventId))?.verification).toBe('ACCEPTED_LATE');
    expect((await fixDoc('EXEC', jump.eventId))?.verification).toBe('CLOCK_SUSPECT');
    expect((await fixDoc('EXEC', reboot.eventId))?.verification).toBe('ACCEPTED'); // 5 min old: not late, not judged
    const fresh = { ...fix(0, [s]), elapsedMs: 9_000_000 }; // alone in its batch: nothing to compare, accepted
    await dev(t, { fixes: [fresh] });
    expect((await fixDoc('EXEC', fresh.eventId))?.verification).toBe('ACCEPTED');
  });
});

describe('K. security', () => {
  it('grants, people, projects and sessions stay separated', async () => {
    const p = await makeProject(1, 'IN_HOUSE');
    await startOn('EXEC', p, 'phone-S');
    const s = await sid('EXEC', p);
    const t = await grantOf('EXEC', 'phone-S');
    // No / wrong / revoked / expired grant.
    expect((await api().post('/api/v1/recce/tracking/device-fixes').send({ fixes: [fix(0, [s])] })).status).toBe(401);
    expect((await dev('trk_not-a-real-grant', { fixes: [fix(0, [s])] })).status).toBe(401);
    const old = t;
    const t2 = await grantOf('EXEC', 'phone-S'); // re-issue revokes the previous one
    expect((await dev(old, { fixes: [fix(0, [s])] })).status).toBe(401);
    const { TrackingGrant, ProjectWorkSession } = await models();
    const exp = await grantOf('EXEC', 'phone-exp');
    await TrackingGrant.updateOne({ user: new Types.ObjectId(uid.EXEC), deviceId: 'phone-exp', revokedAt: null }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    const e = await dev(exp, { fixes: [fix(0, [s])] });
    expect([e.status, e.body.error.code]).toEqual([401, 'GRANT_EXPIRED']);
    // An access token is not a grant.
    expect((await api().post('/api/v1/recce/tracking/device-fixes').set(as('EXEC')).send({ fixes: [fix(0, [s])] })).status).toBe(401);
    // The body cannot choose another phone: the grant's phone is used.
    const bodyPick = fix(0, [s]);
    expect((await dev(await grantOf('EXEC', 'phone-other'), { deviceId: 'phone-S', fixes: [bodyPick] })).body.data.otherDevice).toEqual([bodyPick.eventId]);
    // Another person, even with the same phone id, cannot feed this session (not theirs).
    const foreign = await grantOf('EXEC2', 'phone-S');
    const ff = fix(0, [s]);
    expect((await dev(foreign, { fixes: [ff] })).body.data.rejected).toEqual([{ eventId: ff.eventId, reason: 'NO_VALID_SESSION' }]);
    expect((await sessionDoc(s)).tracking?.fixCount).toBe(1);
    // Capture: other person cannot see / ack; field and finance roles cannot request; wrong project = 404; ended session refused.
    await freshGap();
    const id = (await ask('OPS', p, s)).body.data.id as string;
    expect((await poll(foreign)).body.data.requests).toEqual([]);
    expect((await ack(foreign, id, { state: 'CAPTURING' })).status).toBe(404);
    for (const u of ['EXEC', 'FIN', 'BD', 'VEND']) expect((await ask(u, p, s)).status).toBe(403);
    const other = await makeProject(1, 'IN_HOUSE', 'EXEC2');
    expect((await ask('OPS', other, s)).status).toBe(404);
    expect((await api().get(`/api/v1/recce-review/tracking/projects/${other}/sessions/${s}/route`).set(as('OPS'))).status).toBe(404);
    expect((await ack(t2, id, { state: 'CAPTURING' })).status).toBe(200); // the bound phone with its current grant
    // Socket payloads in this suite never carried a device id or a token.
    expect(emits.some((x) => /deviceId|trk_/.test(JSON.stringify(x.payload)) && x.event === 'tracking:gps-persisted')).toBe(false);
    expect(await ProjectWorkSession.countDocuments({ _id: s, 'tracking.boundDeviceId': 'phone-S' })).toBe(1);
  });
});
