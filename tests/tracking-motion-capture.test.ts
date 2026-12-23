import { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import type { Express } from 'express';

/**
 * Phase 3c (setup copied from tracking-device-binding): capture mode handed out with the tracking grant, MOTION stationary heartbeats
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
let envRef: { trackingDeviceBound: boolean; TRACKING_CAPTURE_MODE: string; trackingMotionUsers: Set<string> };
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
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'signage-motion-'));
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
beforeEach(() => { envRef.trackingDeviceBound = true; envRef.TRACKING_CAPTURE_MODE = 'INTERVAL'; envRef.trackingMotionUsers = new Set(); emits.length = 0; });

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


let hbn = 0;
const hb = (minsAgo: number, sessionIds: string[], extra: Record<string, unknown> = {}) => ({ eventId: `hb-${Date.now()}-${++hbn}`, at: new Date(Date.now() - minsAgo * 60_000).toISOString(), motionState: 'STATIONARY', sessionIds, ...extra });
const grantBody = async (u: string, deviceId: string) => (await api().post('/api/v1/recce/tracking/grant').set(as(u)).send({ deviceId })).body.data;

describe('capture mode handed out with the tracking grant', () => {
  it('INTERVAL when the switch is unset (default), so existing phones keep the 10-minute capture', async () => {
    const g = await grantBody('EXEC', 'phone-m1');
    expect(g.token).toMatch(/^trk_/);
    expect(g.captureMode).toBe('INTERVAL');
  });
  it('MOTION only when switched on, and only for allow-listed logins when a list is set', async () => {
    envRef.TRACKING_CAPTURE_MODE = 'MOTION';
    expect((await grantBody('EXEC', 'phone-m2')).captureMode).toBe('MOTION'); // no list = every field login
    envRef.trackingMotionUsers = new Set([uid.EXEC!]);
    expect((await grantBody('EXEC', 'phone-m2')).captureMode).toBe('MOTION');
    expect((await grantBody('EXEC2', 'phone-m3')).captureMode).toBe('INTERVAL');
    expect((await grantBody('VEND', 'phone-m4')).captureMode).toBe('INTERVAL');
  });
  it('office roles still cannot ask for a tracking grant', async () => {
    expect((await api().post('/api/v1/recce/tracking/grant').set(as('OPS')).send({ deviceId: 'x' })).status).toBe(403);
    expect((await api().post('/api/v1/recce/tracking/grant').send({ deviceId: 'x' })).status).toBe(401);
  });
});

describe('captureMode on fixes (additive)', () => {
  it('stores the reported mode; an older app without it stores null; an unknown mode is refused as a whole batch (strict)', async () => {
    const p = await makeProject(1, 'IN_HOUSE');
    await startOn('EXEC', p, 'phone-c');
    const s = await sid('EXEC', p);
    const t = await grantOf('EXEC', 'phone-c');
    const a = fix(1, [s], { lat: GPS.lat, lng: GPS.lng, captureMode: 'MOTION', motionState: 'MOVING', captureReason: 'SCHEDULED' });
    const b = fix(0, [s], { lat: GPS.lat, lng: GPS.lng });
    expect((await dev(t, { fixes: [a, b] })).status).toBe(200);
    expect((await fixDoc('EXEC', a.eventId))?.captureMode).toBe('MOTION');
    expect((await fixDoc('EXEC', b.eventId))?.captureMode).toBeNull();
    expect((await dev(t, { fixes: [fix(0, [s], { captureMode: 'FAST' })] })).status).toBe(422);
  });
});

describe('MOTION stationary heartbeat (status only)', () => {
  it('is stored once, moves lastHeartbeatAt only: no LocationFix, no lastFix / fixCount / route change, no live GPS event', async () => {
    const p = await makeProject(1, 'IN_HOUSE');
    await startOn('EXEC', p, 'phone-h');
    const s = await sid('EXEC', p);
    const t = await grantOf('EXEC', 'phone-h');
    const before = await sessionDoc(s);
    const fixesBefore = await (await models()).LocationFix.countDocuments({ user: new Types.ObjectId(uid.EXEC) });
    const routeBefore = await routePoints(p, s);
    emits.length = 0;
    const h = hb(0, [s]);
    const r = await dev(t, { heartbeats: [h] });
    expect(r.status).toBe(200);
    expect(r.body.data.heartbeats).toEqual({ accepted: [h.eventId], duplicate: [], rejected: [] });
    expect(r.body.data.accepted).toEqual([]);
    const after = await sessionDoc(s);
    expect(+after.tracking!.lastHeartbeatAt!).toBe(+new Date(h.at));
    expect(after.tracking?.motionState).toBe('STATIONARY');
    expect(after.tracking?.captureMode).toBe('MOTION');
    expect(after.tracking?.lastFix).toEqual(before.tracking?.lastFix);
    expect(+after.tracking!.lastFixAt!).toBe(+before.tracking!.lastFixAt!);
    expect(after.tracking?.fixCount).toBe(before.tracking?.fixCount);
    expect(await (await models()).LocationFix.countDocuments({ user: new Types.ObjectId(uid.EXEC) })).toBe(fixesBefore);
    expect(await routePoints(p, s)).toEqual(routeBefore);
    expect(gpsEmits()).toHaveLength(0);
    const stored = await (await models()).TrackingHeartbeat.findOne({ eventId: h.eventId }).lean();
    expect(stored).toMatchObject({ deviceId: 'phone-h', motionState: 'STATIONARY' });
    expect(stored).not.toHaveProperty('lat');
    // Retry of the same heartbeat: a no-op.
    const again = await dev(t, { heartbeats: [h] });
    expect(again.body.data.heartbeats).toEqual({ accepted: [], duplicate: [h.eventId], rejected: [] });
    // An older heartbeat never moves lastHeartbeatAt back.
    await dev(t, { heartbeats: [hb(5, [s])] });
    expect(+(await sessionDoc(s)).tracking!.lastHeartbeatAt!).toBe(+new Date(h.at));
  });

  it('carries no coordinate: a heartbeat with lat / lng is refused (422) and nothing is written', async () => {
    const p = await makeProject(1, 'IN_HOUSE');
    await startOn('EXEC', p, 'phone-h2');
    const s = await sid('EXEC', p);
    const t = await grantOf('EXEC', 'phone-h2');
    const bad = hb(0, [s], { lat: 9.9, lng: 78.1 });
    expect((await dev(t, { heartbeats: [bad] })).status).toBe(422);
    expect(await (await models()).TrackingHeartbeat.countDocuments({ eventId: bad.eventId })).toBe(0);
    expect((await dev(t, { heartbeats: [hb(0, [s], { motionState: 'PARKED' })] })).status).toBe(422);
  });

  it('is refused for a session of another login, another bound phone, an ended session and an impossible time', async () => {
    const p = await makeProject(1, 'IN_HOUSE');
    await startOn('EXEC', p, 'phone-o');
    const s = await sid('EXEC', p);
    const other = await grantOf('EXEC2', 'phone-x');
    const r1 = await dev(other, { heartbeats: [hb(0, [s])] });
    expect(r1.body.data.heartbeats.rejected[0].reason).toBe('NO_VALID_SESSION');
    const second = await grantOf('EXEC', 'phone-second'); // same login, another phone: the session is bound to phone-o
    const r2 = await dev(second, { heartbeats: [hb(0, [s])] });
    expect(r2.body.data.heartbeats.rejected[0].reason).toBe('NO_VALID_SESSION');
    expect((await sessionDoc(s)).tracking?.lastHeartbeatAt ?? null).toBeNull();
    const own = await grantOf('EXEC', 'phone-o');
    const fut = await dev(own, { heartbeats: [{ ...hb(0, [s]), at: new Date(Date.now() + 10 * 60_000).toISOString() }] });
    expect(fut.body.data.heartbeats.rejected[0].reason).toBe('BAD_TIMESTAMP');
    await api().post(`/api/v1/recce/projects/${p}/lifecycle/end`).set(as('EXEC')).send({ idempotencyKey: k(), gps: GPS });
    const ended = await dev(own, { heartbeats: [hb(0, [s])] });
    expect(ended.body.data.heartbeats.rejected[0].reason).toBe('NO_VALID_SESSION');
  });
});

describe('tracking health with MOTION heartbeats', () => {
  it('a stationary person (old last point, recent heartbeat) is not interrupted; without a heartbeat the old rule still alerts', async () => {
    const p = await makeProject(1, 'IN_HOUSE');
    await startOn('EXEC', p, 'phone-s');
    const s = await sid('EXEC', p); // last fix one hour ago
    const { sweepTracking, trackingEvidenceAt } = await import('../src/modules/project-lifecycle/tracking.service');
    const { TrackingAlert } = await models();
    // Baseline (no heartbeat): interrupted, one alert.
    await sweepTracking(new Date());
    expect((await sessionDoc(s)).tracking?.health).toBe('INTERRUPTED');
    expect(await TrackingAlert.countDocuments({ session: s, type: 'TRACKING_INTERRUPTED', resolvedAt: null })).toBe(1);
    // An OLD heartbeat (offline batch, 20 min ago) neither resolves the alert nor makes the person "tracking".
    const t = await grantOf('EXEC', 'phone-s');
    await dev(t, { heartbeats: [hb(20, [s])] });
    expect(await TrackingAlert.countDocuments({ session: s, type: 'TRACKING_INTERRUPTED', resolvedAt: null })).toBe(1);
    await sweepTracking(new Date());
    expect((await sessionDoc(s)).tracking?.health).toBe('INTERRUPTED');
    // A recent heartbeat: tracking again, alert resolved, and the sweep keeps it (no new alert).
    await dev(t, { heartbeats: [hb(1, [s])] });
    expect((await sessionDoc(s)).tracking?.health).toBe('TRACKING');
    expect(await TrackingAlert.countDocuments({ session: s, type: 'TRACKING_INTERRUPTED', resolvedAt: null })).toBe(0);
    await sweepTracking(new Date());
    expect((await sessionDoc(s)).tracking?.health).toBe('TRACKING');
    expect(await TrackingAlert.countDocuments({ session: s, type: 'TRACKING_INTERRUPTED' })).toBe(1);
    // Evidence helper: exactly the old rule without a heartbeat.
    const started = new Date('2026-12-01T00:00:00Z');
    expect(+trackingEvidenceAt({ startedAt: started })).toBe(+started);
    expect(+trackingEvidenceAt({ startedAt: started, tracking: { lastFixAt: new Date('2026-12-01T01:00:00Z') } })).toBe(+new Date('2026-12-01T01:00:00Z'));
    expect(+trackingEvidenceAt({ startedAt: started, tracking: { lastFixAt: new Date('2026-12-01T01:00:00Z'), lastHeartbeatAt: new Date('2026-12-01T02:00:00Z') } })).toBe(+new Date('2026-12-01T02:00:00Z'));
  });
});

describe('Phase 3e: capture mode stored with the grant and on the session it feeds', () => {
  const grantDoc = async (u: string, deviceId: string) => (await models()).TrackingGrant.findOne({ user: new Types.ObjectId(uid[u]), deviceId, revokedAt: null }).lean();
  const overall = (u: string, p: string) => api().get(`/api/v1/recce-review/tracking/projects/${p}/overall-route`).set(as(u));

  it('each grant keeps the mode it was issued with; a renewal stores its own and revokes the old', async () => {
    const g1 = await grantBody('EXEC', 'phone-g1');
    expect(g1.captureMode).toBe('INTERVAL');
    expect((await grantDoc('EXEC', 'phone-g1'))!.captureMode).toBe('INTERVAL');
    envRef.TRACKING_CAPTURE_MODE = 'MOTION';
    envRef.trackingMotionUsers = new Set([uid.EXEC!]);
    const g2 = await grantBody('EXEC', 'phone-g1'); // renewal on the same phone
    expect(g2.captureMode).toBe('MOTION');
    const docs = await (await models()).TrackingGrant.find({ user: new Types.ObjectId(uid.EXEC!), deviceId: 'phone-g1' }).sort({ createdAt: 1 }).lean();
    expect(docs.map((d) => [d.captureMode, !!d.revokedAt])).toEqual([['INTERVAL', true], ['MOTION', false]]);
    expect((await dev(g1.token, { fixes: [] })).status).toBe(401); // the old grant no longer works
    // another phone of another login: its own mode, independent
    expect((await grantBody('EXEC2', 'phone-g2')).captureMode).toBe('INTERVAL');
  });

  it('INTERVAL grant labels the session once (phone reports no mode); a later MOTION setting never re-labels it', async () => {
    const p = await makeProject(1, 'IN_HOUSE');
    expect((await startOn('EXEC', p, 'phone-g3')).status).toBe(200);
    const s = await sid('EXEC', p);
    const t = await grantOf('EXEC', 'phone-g3'); // INTERVAL
    const f = fix(3, [s]);
    expect((await dev(t, { fixes: [f] })).body.data.accepted).toEqual([f.eventId]);
    let doc = await sessionDoc(s);
    expect(doc.tracking!.grantCaptureMode).toBe('INTERVAL');
    expect(doc.tracking!.captureMode ?? null).toBeNull(); // the INTERVAL phone itself reports nothing: kept apart
    // configuration changes to MOTION and the phone gets a new grant: the stored session label stays INTERVAL
    envRef.TRACKING_CAPTURE_MODE = 'MOTION';
    const t2 = await grantOf('EXEC', 'phone-g3');
    const m = fix(1, [s], { captureMode: 'MOTION', motionState: 'MOVING' });
    expect((await dev(t2, { fixes: [m] })).body.data.accepted).toEqual([m.eventId]);
    doc = await sessionDoc(s);
    expect(doc.tracking!.grantCaptureMode).toBe('INTERVAL');
    expect(doc.tracking!.captureMode).toBe('MOTION'); // what the phone now reports (existing behaviour)
    // duplicate eventId: stored once, nothing changes
    const dup = await dev(t2, { fixes: [m] });
    expect(dup.body.data.duplicate).toEqual([m.eventId]);
    expect((await (await models()).LocationFix.countDocuments({ eventId: m.eventId }))).toBe(1);
    // overall-route exposes both (additive) to review roles only
    const o = await overall('OPS', p);
    expect(o.status).toBe(200);
    const row = o.body.data.sessions.find((x: { id: string }) => x.id === s);
    expect(row.tracking.grantCaptureMode).toBe('INTERVAL');
    expect(row.tracking.captureMode).toBe('MOTION');
    expect((await overall('FIN', p)).status).toBe(403);
    expect((await overall('EXEC', p)).status).toBe(403);
  });

  it('MOTION grant: a heartbeat labels the session but never creates a GPS point', async () => {
    envRef.TRACKING_CAPTURE_MODE = 'MOTION';
    const p = await makeProject(1, 'IN_HOUSE');
    await startOn('EXEC', p, 'phone-g4');
    const s = await sid('EXEC', p);
    const t = await grantOf('EXEC', 'phone-g4');
    const before = await (await models()).LocationFix.countDocuments({ sessions: new Types.ObjectId(s) });
    const r = await dev(t, { heartbeats: [hb(1, [s])] });
    expect(r.status).toBe(200);
    expect(r.body.data.heartbeats.accepted.length).toBe(1);
    expect(await (await models()).LocationFix.countDocuments({ sessions: new Types.ObjectId(s) })).toBe(before);
    expect((await sessionDoc(s)).tracking!.grantCaptureMode).toBe('MOTION');
  });

  it('legacy grant (no stored mode), the app upload path and invalid payloads write no label; the old behaviour stays', async () => {
    const p = await makeProject(1, 'IN_HOUSE');
    await startOn('EXEC', p, 'phone-g5');
    const s = await sid('EXEC', p);
    const t = await grantOf('EXEC', 'phone-g5');
    await (await models()).TrackingGrant.updateOne({ user: new Types.ObjectId(uid.EXEC!), deviceId: 'phone-g5', revokedAt: null }, { $set: { captureMode: null } }); // grant from before Phase 3e
    const f = fix(2, [s]);
    expect((await dev(t, { fixes: [f] })).body.data.accepted).toEqual([f.eventId]);
    expect((await sessionDoc(s)).tracking!.grantCaptureMode ?? null).toBeNull(); // never guessed from today's setting
    const a = fix(1, [s]);
    expect((await post('EXEC', [a], { deviceId: 'phone-g5' })).body.data.accepted).toEqual([a.eventId]); // app path: no grant
    expect((await sessionDoc(s)).tracking!.grantCaptureMode ?? null).toBeNull();
    // invalid capture mode: whole batch refused (validation not weakened), nothing written
    const g = await grantOf('EXEC', 'phone-g5');
    const bad = fix(1, [s], { captureMode: 'FAST' });
    expect((await dev(g, { fixes: [bad] })).status).toBe(422);
    expect(await fixDoc('EXEC', bad.eventId)).toBeNull();
    expect((await sessionDoc(s)).tracking!.grantCaptureMode ?? null).toBeNull();
    // expired grant: refused, nothing written
    await (await models()).TrackingGrant.updateOne({ user: new Types.ObjectId(uid.EXEC!), deviceId: 'phone-g5', revokedAt: null }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    const late = fix(1, [s]);
    expect((await dev(g, { fixes: [late] })).status).toBe(401);
    expect(await fixDoc('EXEC', late.eventId)).toBeNull();
  });

  it('another phone of the same login never labels a session bound to the first phone; another login cannot touch it', async () => {
    envRef.TRACKING_CAPTURE_MODE = 'MOTION';
    const p = await makeProject(1, 'IN_HOUSE');
    await startOn('EXEC', p, 'phone-a6');
    const s = await sid('EXEC', p);
    const second = await grantOf('EXEC', 'phone-b6');
    const f = fix(1, [s], { captureMode: 'MOTION' });
    const r = await dev(second, { fixes: [f] });
    expect(r.status).toBe(200);
    expect(r.body.data.otherDevice).toEqual([f.eventId]);
    expect((await sessionDoc(s)).tracking!.grantCaptureMode ?? null).toBeNull();
    const stranger = await grantOf('EXEC2', 'phone-c6');
    const x = fix(1, [s]);
    const r2 = await dev(stranger, { fixes: [x] });
    expect(r2.body.data.accepted).toEqual([]);
    expect((await sessionDoc(s)).tracking!.grantCaptureMode ?? null).toBeNull();
    const own = await grantOf('EXEC', 'phone-a6');
    await dev(own, { fixes: [fix(0, [s], { captureMode: 'MOTION' })] });
    expect((await sessionDoc(s)).tracking!.grantCaptureMode).toBe('MOTION');
  });
});

describe('Phase 3e: a recent stationary heartbeat keeps the shown position from being "stale" (no GPS point invented)', () => {
  const base = (p: string) => `/api/v1/recce-review/tracking/projects/${p}`;
  const live = async (p: string) => (await api().get(`${base(p)}/live`).set(as('OPS'))).body.data.persons as any[];
  const overall = async (p: string) => (await api().get(`${base(p)}/overall-route`).set(as('OPS'))).body.data.sessions as any[];
  const route = async (p: string, s: string) => (await api().get(`${base(p)}/sessions/${s}/route`).set(as('OPS'))).body.data;

  it('live view, overall route and session route: stationary instead of stale; position and time stay the real last fix', async () => {
    const p = await makeProject(1, 'IN_HOUSE');
    await startOn('EXEC', p, 'phone-st1');
    const s = await sid('EXEC', p); // last fix one hour ago
    const before = await sessionDoc(s);
    // Baseline without a heartbeat: the old fix-only rule (stale, "Not recent").
    let person = (await live(p)).find((x) => x.sessionId === s);
    expect(person.lastLocation).toMatchObject({ stale: true, live: false, stationary: false, label: 'Last known location — Not recent' });
    expect((await overall(p)).find((x) => x.id === s).lastLocation).toMatchObject({ stale: true, stationary: false });
    expect((await route(p, s)).tracking.stale).toBe(true);
    // A heartbeat 2 minutes ago (status only).
    const t = await grantOf('EXEC', 'phone-st1');
    expect((await dev(t, { heartbeats: [hb(2, [s])] })).body.data.heartbeats.accepted).toHaveLength(1);
    person = (await live(p)).find((x) => x.sessionId === s);
    expect(person.lastLocation).toMatchObject({ stale: false, live: true, stationary: true, label: 'Current location — Stationary' });
    expect(person.lastLocation.lat).toBe(before.tracking!.lastFix!.lat); // the real last fix, not moved
    expect(+new Date(person.lastLocation.at)).toBe(+before.tracking!.lastFixAt!); // its real time, not the heartbeat time
    const o = (await overall(p)).find((x) => x.id === s);
    expect(o.lastLocation).toMatchObject({ stale: false, live: true, stationary: true });
    expect(+new Date(o.lastLocation.at)).toBe(+before.tracking!.lastFixAt!);
    const r = await route(p, s);
    expect(r.tracking.stale).toBe(false);
    expect(r.tracking.lastHeartbeatAt).not.toBeNull();
    expect(+new Date(r.tracking.lastFixAt)).toBe(+before.tracking!.lastFixAt!);
    // Still no LocationFix was created by the heartbeat.
    expect((await sessionDoc(s)).tracking?.fixCount).toBe(before.tracking?.fixCount);
  });

  it('stationary first point and stay point (0 m from START) are stored for in-house and vendor; an older one arriving later is ordered, never the last fix', async () => {
    for (const [u, channel] of [['EXEC2', 'IN_HOUSE'], ['VEND', 'VENDOR']] as const) {
      const p = await makeProject(1, channel, u);
      await startOn(u, p, `phone-stay-${u}`);
      const s = await sid(u, p);
      const { LocationFix } = await models();
      await LocationFix.updateOne({ sessions: new Types.ObjectId(s), source: 'START' }, { $set: { capturedAt: new Date(Date.now() - 59 * 60_000) } }); // test data only
      const t = await grantOf(u, `phone-stay-${u}`);
      const device = `phone-stay-${u}`;
      const still = { lat: GPS.lat, lng: GPS.lng };
      const first = fix(58, [s], still), stay = fix(30, [s], { ...still, motionState: 'STATIONARY' }), go = fix(28, [s], { lat: 9.904 });
      expect((await dev(t, { deviceId: device, fixes: [first] })).body.data.accepted).toEqual([first.eventId]); // no 50 m rule on the server
      expect((await dev(t, { deviceId: device, fixes: [go] })).body.data.accepted).toEqual([go.eventId]);
      expect((await dev(t, { deviceId: device, fixes: [stay] })).body.data.accepted).toEqual([stay.eventId]); // arrives after the newer one
      expect((await dev(t, { deviceId: device, fixes: [stay] })).body.data.duplicate).toEqual([stay.eventId]);
      expect(+(await sessionDoc(s)).tracking!.lastFixAt!).toBe(+new Date(go.capturedAt));
      const pts = await routePoints(p, s) as { at: string; source: string }[];
      expect(pts.map((x) => x.source)).toEqual(['START', 'PERIODIC', 'PERIODIC', 'PERIODIC']);
      expect(pts.slice(1).map((x) => +new Date(x.at))).toEqual([first, stay, go].map((x) => +new Date(x.capturedAt)));
    }
  });

  it('a late heartbeat older than the alert window neither clears "stale" nor closes the alert; a fresh fix is not "stationary"', async () => {
    const p = await makeProject(1, 'IN_HOUSE');
    await startOn('EXEC', p, 'phone-st2');
    const s = await sid('EXEC', p);
    const { sweepTracking } = await import('../src/modules/project-lifecycle/tracking.service');
    const { TrackingAlert } = await models();
    await sweepTracking(new Date());
    const t = await grantOf('EXEC', 'phone-st2');
    await dev(t, { heartbeats: [hb(20, [s])] }); // event time 20 min ago, arrives now
    expect((await live(p)).find((x) => x.sessionId === s).lastLocation).toMatchObject({ stale: true, stationary: false });
    expect((await route(p, s)).tracking.stale).toBe(true);
    expect(await TrackingAlert.countDocuments({ session: s, type: 'TRACKING_INTERRUPTED', resolvedAt: null })).toBe(1);
    // A fresh GPS point: current location, not "stationary".
    await dev(t, { fixes: [fix(1, [s])] });
    expect((await live(p)).find((x) => x.sessionId === s).lastLocation).toMatchObject({ stale: false, live: true, stationary: false, label: 'Current location' });
  });

  it('several users and sessions: only the sessions the heartbeat fed are fresh; the others still alert (one alert each)', async () => {
    const a1 = await makeProject(1, 'IN_HOUSE');
    const a2 = await makeProject(1, 'IN_HOUSE');
    const b = await makeProject(1, 'IN_HOUSE', 'EXEC2');
    await startOn('EXEC', a1, 'phone-mu1');
    await startOn('EXEC', a2, 'phone-mu1');
    await startOn('EXEC2', b, 'phone-mu2');
    const s1 = await sid('EXEC', a1);
    const s2 = await sid('EXEC', a2);
    const s3 = await sid('EXEC2', b);
    const t = await grantOf('EXEC', 'phone-mu1');
    expect((await dev(t, { heartbeats: [hb(1, [s1, s2])] })).body.data.heartbeats.accepted).toHaveLength(1);
    // Another login cannot feed EXEC2's session with its heartbeat.
    expect((await dev(t, { heartbeats: [hb(1, [s3])] })).body.data.heartbeats.rejected[0].reason).toBe('NO_VALID_SESSION');
    const { sweepTracking } = await import('../src/modules/project-lifecycle/tracking.service');
    const { TrackingAlert } = await models();
    await sweepTracking(new Date());
    await sweepTracking(new Date()); // idempotent: still one alert per interruption
    expect((await sessionDoc(s1)).tracking?.health).toBe('TRACKING');
    expect((await sessionDoc(s2)).tracking?.health).toBe('TRACKING');
    expect((await sessionDoc(s3)).tracking?.health).toBe('INTERRUPTED');
    expect(await TrackingAlert.countDocuments({ session: { $in: [s1, s2] }, type: 'TRACKING_INTERRUPTED' })).toBe(0);
    expect(await TrackingAlert.countDocuments({ session: s3, type: 'TRACKING_INTERRUPTED', resolvedAt: null })).toBe(1);
    expect((await live(a1)).find((x) => x.sessionId === s1).lastLocation.stationary).toBe(true);
    expect((await live(a2)).find((x) => x.sessionId === s2).lastLocation.stationary).toBe(true);
    expect((await live(b)).find((x) => x.sessionId === s3).lastLocation).toMatchObject({ stale: true, stationary: false });
  });

  it('an ended session is never shown as stationary or live, whatever heartbeat it had', async () => {
    const p = await makeProject(1, 'IN_HOUSE');
    await startOn('EXEC', p, 'phone-st4');
    const s = await sid('EXEC', p);
    const t = await grantOf('EXEC', 'phone-st4');
    await dev(t, { heartbeats: [hb(1, [s])] });
    expect((await api().post(`/api/v1/recce/projects/${p}/lifecycle/end`).set(as('EXEC')).send({ idempotencyKey: k(), gps: GPS })).status).toBe(200);
    const person = (await live(p)).find((x) => x.sessionId === s);
    expect(person.lastLocation).toMatchObject({ live: false, stationary: false, label: 'Last known location — Session ended' });
    expect((await overall(p)).find((x) => x.id === s).lastLocation).toMatchObject({ stale: false, live: false, stationary: false });
    expect((await route(p, s)).tracking.stale).toBe(false);
  });

  it('positionFreshness: without a heartbeat it is exactly the old fix-only rule', async () => {
    const { positionFreshness } = await import('../src/modules/project-lifecycle/sessions.service');
    const now = new Date('2026-12-22T12:00:00Z');
    const ago = (m: number) => new Date(+now - m * 60_000);
    expect(positionFreshness(ago(5), null, now)).toEqual({ stale: false, stationary: false });
    expect(positionFreshness(ago(16), null, now)).toEqual({ stale: true, stationary: false });
    expect(positionFreshness(null, null, now)).toEqual({ stale: true, stationary: false });
    expect(positionFreshness(ago(16), ago(3), now)).toEqual({ stale: false, stationary: true });
    expect(positionFreshness(ago(16), ago(16), now)).toEqual({ stale: true, stationary: false });
    expect(positionFreshness(ago(5), ago(3), now)).toEqual({ stale: false, stationary: false });
  });
});

describe('Session Capture Period View: periods (pure rules)', () => {
  const T0 = new Date('2026-12-22T11:30:00Z'); // 17:00 IST
  const at = (min: number) => new Date(+T0 + min * 60_000);
  const note = (min: number, state: string) => ({ at: at(min), state });
  const live = (min: number) => ({ at: at(min), state: null });
  const pts = (...mins: number[]) => mins.map((m) => ({ capturedAt: at(m) }));
  const mod = () => import('../src/modules/project-lifecycle/periods');

  it('Stationary -> Movement -> Stationary: one period per confirmed state, chronological, open while active, real point counts', async () => {
    const { motionPeriods } = await mod();
    // Stationary confirmed at 0, heartbeats every 5 min (no points), movement noted at 60 with points every minute, stationary at 75.
    const evidence = [note(0, 'STATIONARY'), ...[5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55].map((m) => note(m, 'STATIONARY')), note(60, 'MOVING'),
      ...[61, 63, 66, 70, 74].map(live), note(75, 'STATIONARY'), note(80, 'STATIONARY'), note(85, 'STATIONARY')];
    const p = motionPeriods({ startedAt: at(0), endedAt: null, now: at(92), evidence, points: pts(0, 60, 61, 63, 66, 70, 74, 76) });
    expect(p.map((x) => [x.kind, +x.from, x.to && +x.to, x.open, x.points])).toEqual([
      ['STATIONARY', +at(0), +at(60), false, 1],
      ['MOVEMENT', +at(60), +at(75), false, 6],
      ['STATIONARY', +at(75), null, true, 1],
    ]);
    expect(p[0]!.durationMs).toBe(60 * 60_000);
    expect(p[2]!.durationMs).toBe(17 * 60_000); // open: measured to now, never an invented end time
    expect(p.map((x) => x.seq)).toEqual([1, 2, 3]);
  });

  it('repeated identical states never open a new period; heartbeats are never counted as points', async () => {
    const { motionPeriods } = await mod();
    const evidence = [note(0, 'MOVING'), note(1, 'MOVING'), note(2, 'MOVING'), note(3, 'STATIONARY'), note(8, 'STATIONARY'), note(13, 'STATIONARY')];
    const p = motionPeriods({ startedAt: at(0), endedAt: at(15), now: at(20), evidence, points: [] });
    expect(p.map((x) => x.kind)).toEqual(['MOVEMENT', 'STATIONARY']);
    expect(p.map((x) => x.points)).toEqual([0, 0]); // empty periods are honest zeros
  });

  it('a gap longer than the limit is UNKNOWN (never stationary, never movement); silence at the end of an active session stays open Unknown', async () => {
    const { motionPeriods } = await mod();
    const evidence = [note(0, 'STATIONARY'), note(5, 'STATIONARY'), note(50, 'MOVING'), live(52)];
    const p = motionPeriods({ startedAt: at(0), endedAt: null, now: at(120), evidence, points: pts(50, 52) });
    expect(p.map((x) => [x.kind, x.reason, +x.from, x.to && +x.to, x.open])).toEqual([
      ['STATIONARY', null, +at(0), +at(5), false],
      ['UNKNOWN', 'GPS_GAP', +at(5), +at(50), false],
      ['MOVEMENT', null, +at(50), +at(52), false],
      ['UNKNOWN', 'NO_DATA_SINCE', +at(52), null, true],
    ]);
  });

  it('session ended while a period is open: it closes at End; a long silence before End is Unknown', async () => {
    const { motionPeriods } = await mod();
    const a = motionPeriods({ startedAt: at(0), endedAt: at(20), now: at(90), evidence: [note(0, 'MOVING'), live(10), live(18)], points: pts(10, 18) });
    expect(a.map((x) => [x.kind, x.to && +x.to, x.open])).toEqual([['MOVEMENT', +at(20), false]]);
    const b = motionPeriods({ startedAt: at(0), endedAt: at(90), now: at(95), evidence: [note(0, 'STATIONARY')], points: [] });
    expect(b.map((x) => [x.kind, x.reason, x.to && +x.to])).toEqual([['STATIONARY', null, +at(0)], ['UNKNOWN', 'NO_GPS_BEFORE_END', +at(90)]]); // confirmed, then silence: shown as it was
  });

  it('time before the first confirmed state is Unknown (no state assumed); no state at all = one Unknown span', async () => {
    const { motionPeriods } = await mod();
    const p = motionPeriods({ startedAt: at(0), endedAt: null, now: at(20), evidence: [live(1), live(3), note(6, 'STATIONARY')], points: pts(1, 3) });
    expect(p.map((x) => [x.kind, x.reason])).toEqual([['UNKNOWN', 'NO_STATE_YET'], ['STATIONARY', null]]);
    expect(p[0]!.points).toBe(2); // the real points of that time stay visible
    const none = motionPeriods({ startedAt: at(0), endedAt: null, now: at(9), evidence: [live(1)], points: pts(1) });
    expect(none.map((x) => [x.kind, x.open, x.to])).toEqual([['UNKNOWN', true, null]]);
  });

  it('a period crossing IST midnight stays one period (UTC instants, IST is presentation only)', async () => {
    const { motionPeriods } = await mod();
    const s = new Date('2026-12-22T18:00:00Z'); // 23:30 IST
    const m = (x: number) => new Date(+s + x * 60_000);
    const p = motionPeriods({ startedAt: s, endedAt: m(60), now: m(60), evidence: [{ at: s, state: 'STATIONARY' }, ...[5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55].map((x) => ({ at: m(x), state: 'STATIONARY' }))], points: [] });
    expect(p).toHaveLength(1);
    expect(+p[0]!.to!).toBe(+m(60));
  });

  it('historical / INTERVAL sessions use the existing GPS timeline unchanged (TRAVEL = Movement, Unknown kept)', async () => {
    const { sessionPeriods } = await mod();
    const intervals = [
      { kind: 'STATIONARY' as const, from: at(0), to: at(20), durationMs: 20 * 60_000, episodeId: 'e1' },
      { kind: 'TRAVEL' as const, from: at(20), to: at(30), durationMs: 10 * 60_000, startAt: { lat: 0, lng: 0 }, endAt: { lat: 0, lng: 0 }, distanceM: 900, points: 2, legs: [] },
      { kind: 'UNKNOWN' as const, from: at(30), to: at(80), durationMs: 50 * 60_000, reason: 'GPS_GAP' as const },
    ];
    // Heartbeats only (older phone, no state notes): still the GPS timeline.
    const r = sessionPeriods({ startedAt: at(0), endedAt: at(80), now: at(90), evidence: [note(5, 'STATIONARY')], points: pts(0, 10, 20, 30, 80), intervals, hasStateNotes: false });
    expect(r.basis).toBe('GPS_TIMELINE');
    expect(r.periods.map((x) => [x.kind, x.episodeId, x.reason, x.points])).toEqual([['STATIONARY', 'e1', null, 2], ['MOVEMENT', null, null, 1], ['UNKNOWN', null, 'GPS_GAP', 2]]);
    const { isStateNote } = await mod();
    expect(isStateNote('phone-st-1')).toBe(true);
    expect(isStateNote('phone-hb-1')).toBe(false);
  });
});

describe('Session Capture Period View: API (overall route + session route)', () => {
  const base = (p: string) => `/api/v1/recce-review/tracking/projects/${p}`;
  const sn = (minsAgo: number, sessionIds: string[], motionState: string) => ({ ...hb(minsAgo, sessionIds, { motionState }), eventId: `phone-st-${Date.now()}-${++hbn}` });

  it('MOTION session with state notes: periods from the phone states; same on both endpoints; heartbeats are not points', async () => {
    const p = await makeProject(1, 'IN_HOUSE');
    await startOn('EXEC', p, 'phone-pv1');
    const s = await sid('EXEC', p); // started one hour ago
    const t = await grantOf('EXEC', 'phone-pv1');
    expect((await dev(t, { heartbeats: [sn(50, [s], 'MOVING'), sn(30, [s], 'STATIONARY'), hb(25, [s]), hb(20, [s]), sn(10, [s], 'MOVING')] })).body.data.heartbeats.accepted).toHaveLength(5);
    expect((await dev(t, { fixes: [fix(48, [s]), fix(45, [s]), fix(8, [s]), fix(5, [s])] })).body.data.accepted).toHaveLength(4);
    const o = (await api().get(`${base(p)}/overall-route`).set(as('OPS'))).body.data.sessions.find((x: any) => x.id === s);
    expect(o.periodBasis).toBe('MOTION_STATE');
    const kinds = o.periods.map((x: any) => x.kind);
    expect(kinds).toEqual(['UNKNOWN', 'MOVEMENT', 'STATIONARY', 'MOVEMENT']);
    expect(o.periods[3]).toMatchObject({ open: true, to: null });
    // Point counts are accepted GPS points only (the Start fix + 4 fixes; heartbeats / notes never count).
    expect(o.periods.reduce((n: number, x: any) => n + x.points, 0)).toBe(o.totalPoints);
    expect(o.periods[2].points).toBe(0);
    const r = (await api().get(`${base(p)}/sessions/${s}/route`).set(as('OPS'))).body.data;
    expect(r.periodBasis).toBe('MOTION_STATE');
    expect(r.periods.map((x: any) => [x.kind, x.from, x.points])).toEqual(o.periods.map((x: any) => [x.kind, x.from, x.points]));
  });

  it('INTERVAL session (no state notes) keeps the GPS timeline; another user and session are never mixed in', async () => {
    const p = await makeProject(1, 'IN_HOUSE');
    const q = await makeProject(1, 'IN_HOUSE', 'EXEC2');
    await startOn('EXEC', p, 'phone-pv2');
    await startOn('EXEC2', q, 'phone-pv3');
    const s = await sid('EXEC', p);
    const s2 = await sid('EXEC2', q);
    const t2 = await grantOf('EXEC2', 'phone-pv3');
    await dev(t2, { heartbeats: [sn(5, [s2], 'MOVING')] });
    const t = await grantOf('EXEC', 'phone-pv2');
    await dev(t, { fixes: [fix(40, [s]), fix(30, [s]), fix(20, [s])] });
    // A state note of another login for this session is refused (ownership kept).
    expect((await dev(t2, { heartbeats: [sn(2, [s], 'STATIONARY')] })).body.data.heartbeats.rejected[0].reason).toBe('NO_VALID_SESSION');
    const o = (await api().get(`${base(p)}/overall-route`).set(as('OPS'))).body.data.sessions;
    expect(o.map((x: any) => x.id)).toEqual([s]);
    expect(o[0].periodBasis).toBe('GPS_TIMELINE');
    expect(o[0].periods.every((x: any) => ['STATIONARY', 'MOVEMENT', 'UNKNOWN'].includes(x.kind))).toBe(true);
    const o2 = (await api().get(`${base(q)}/overall-route`).set(as('OPS'))).body.data.sessions;
    expect(o2.map((x: any) => x.id)).toEqual([s2]);
    expect(o2[0].periodBasis).toBe('MOTION_STATE');
    // Roles without tracking access are refused (no period data leaks).
    expect((await api().get(`${base(p)}/overall-route`).set(as('FIN'))).status).toBe(403);
  });
});

describe('GPS recovery: a service heartbeat is not proof that GPS works (approved rule)', () => {
  const base = (p: string) => `/api/v1/recce-review/tracking/projects/${p}`;
  const live = async (p: string) => (await api().get(`${base(p)}/live`).set(as('OPS'))).body.data.persons as any[];
  const overall = async (p: string) => (await api().get(`${base(p)}/overall-route`).set(as('OPS'))).body.data.sessions as any[];
  const route = async (p: string, s: string) => (await api().get(`${base(p)}/sessions/${s}/route`).set(as('OPS'))).body.data;
  const ago = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

  it('the upload answer announces gpsAt support; an older body without gpsAt is accepted exactly as before', async () => {
    const p = await makeProject(1, 'IN_HOUSE');
    await startOn('EXEC', p, 'phone-gr0');
    const s = await sid('EXEC', p);
    const t = await grantOf('EXEC', 'phone-gr0');
    const r = await dev(t, { heartbeats: [hb(1, [s])] });
    expect(r.status).toBe(200);
    expect(r.body.data.heartbeatGps).toBe(true);
    const d = await sessionDoc(s);
    expect(d.tracking?.heartbeatGps ?? null).toBeNull(); // older phone: still the old heartbeat rule
    expect(d.tracking?.health).toBe('TRACKING');
    // gpsAt carries no coordinate either: a heartbeat with lat / lng is still refused.
    expect((await dev(t, { heartbeats: [hb(1, [s], { gpsAt: ago(1), lat: 9.9 })] })).status).toBe(422);
  });

  it('Karthi scenario: fresh heartbeats with a stale gpsAt still alert (MONITORING_STALLED) and never show "Stationary"', async () => {
    const p = await makeProject(1, 'IN_HOUSE');
    await startOn('EXEC', p, 'phone-gr1');
    const s = await sid('EXEC', p); // last fix one hour ago
    const { sweepTracking, monitoringStalled } = await import('../src/modules/project-lifecycle/tracking.service');
    const { TrackingAlert, TrackingHeartbeat, LocationFix } = await models();
    const fixesBefore = await LocationFix.countDocuments({ sessions: s });
    const t = await grantOf('EXEC', 'phone-gr1');
    // Service alive every 5 min, but the last usable GPS reading was 40 minutes ago.
    const r = await dev(t, { heartbeats: [hb(11, [s], { gpsAt: ago(40) }), hb(6, [s], { gpsAt: ago(40) }), hb(1, [s], { gpsAt: ago(40) })] });
    expect(r.body.data.heartbeats.accepted).toHaveLength(3);
    const d = await sessionDoc(s);
    expect(d.tracking?.heartbeatGps).toBe(true);
    expect(d.tracking?.lastHeartbeatAt).toBeTruthy();
    expect(+d.tracking!.lastGpsAt!).toBeLessThan(Date.now() - 39 * 60_000);
    expect(monitoringStalled(d as any, new Date())).toBe(true);
    await sweepTracking(new Date());
    expect((await sessionDoc(s)).tracking?.health).toBe('INTERRUPTED');
    const alert = await TrackingAlert.findOne({ session: s, type: 'TRACKING_INTERRUPTED', resolvedAt: null }).lean();
    expect(alert?.reason).toBe('MONITORING_STALLED');
    // More fresh heartbeats with the same stale gpsAt never close the alert.
    await dev(t, { heartbeats: [hb(0, [s], { gpsAt: ago(40) })] });
    expect(await TrackingAlert.countDocuments({ session: s, type: 'TRACKING_INTERRUPTED', resolvedAt: null })).toBe(1);
    // Views: not "Current location — Stationary"; the stall and the separate signals are visible.
    const person = (await live(p)).find((x) => x.sessionId === s);
    expect(person.lastLocation).toMatchObject({ stale: true, stationary: false });
    expect(person.tracking.monitoringStalled).toBe(true);
    expect(person.tracking.lastHeartbeatAt).toBeTruthy();
    const o = (await overall(p)).find((x) => x.id === s);
    expect(o.tracking).toMatchObject({ monitoringStalled: true });
    expect(o.tracking.lastGpsAt).toBeTruthy();
    const rt = await route(p, s);
    expect(rt.tracking).toMatchObject({ stale: true, monitoringStalled: true });
    // Nothing was invented: no GPS point, heartbeats stored with their gpsAt only.
    expect(await LocationFix.countDocuments({ sessions: s })).toBe(fixesBefore);
    const stored = await TrackingHeartbeat.findOne({ sessions: s }).lean();
    expect(stored?.gpsAt).toBeTruthy();
    expect(Object.keys(stored!).some((k) => ['lat', 'lng', 'accuracy'].includes(k))).toBe(false);
  });

  it('a fresh gpsAt is GPS evidence: resolves the alert, shows stationary, and the next sweep keeps TRACKING', async () => {
    const p = await makeProject(1, 'IN_HOUSE');
    await startOn('EXEC', p, 'phone-gr2');
    const s = await sid('EXEC', p);
    const { sweepTracking } = await import('../src/modules/project-lifecycle/tracking.service');
    const { TrackingAlert } = await models();
    await sweepTracking(new Date());
    expect(await TrackingAlert.countDocuments({ session: s, type: 'TRACKING_INTERRUPTED', resolvedAt: null })).toBe(1);
    const t = await grantOf('EXEC', 'phone-gr2');
    await dev(t, { heartbeats: [hb(1, [s], { gpsAt: ago(2) })] });
    expect(await TrackingAlert.countDocuments({ session: s, type: 'TRACKING_INTERRUPTED', resolvedAt: null })).toBe(0);
    await sweepTracking(new Date());
    expect((await sessionDoc(s)).tracking?.health).toBe('TRACKING');
    const person = (await live(p)).find((x) => x.sessionId === s);
    expect(person.lastLocation).toMatchObject({ stale: false, stationary: true, label: 'Current location — Stationary' });
    expect(person.tracking.monitoringStalled).toBe(false);
  });

  it('gpsAt null (no usable reading yet) or later than its heartbeat never counts; an old gpsAt never moves lastGpsAt back', async () => {
    const p = await makeProject(1, 'IN_HOUSE');
    await startOn('EXEC', p, 'phone-gr3');
    const s = await sid('EXEC', p);
    const t = await grantOf('EXEC', 'phone-gr3');
    await dev(t, { heartbeats: [hb(3, [s], { gpsAt: null }), hb(2, [s], { gpsAt: ago(-30) })] });
    let d = await sessionDoc(s);
    expect(d.tracking?.heartbeatGps).toBe(true);
    expect(d.tracking?.lastGpsAt ?? null).toBeNull();
    await dev(t, { heartbeats: [hb(1, [s], { gpsAt: ago(2) })] });
    const first = +(await sessionDoc(s)).tracking!.lastGpsAt!;
    await dev(t, { heartbeats: [hb(0.5, [s], { gpsAt: ago(30) })] }); // an older reading reported later
    d = await sessionDoc(s);
    expect(+d.tracking!.lastGpsAt!).toBe(first);
  });

  it('Period View: heartbeats during a GPS stall are not state evidence (Unknown after the gap), notes with fresh GPS still are', async () => {
    const p = await makeProject(1, 'IN_HOUSE');
    await startOn('EXEC', p, 'phone-gr4');
    const s = await sid('EXEC', p); // started one hour ago
    const t = await grantOf('EXEC', 'phone-gr4');
    const sn = (minsAgo: number, state: string, gpsAt: string | null) => ({ ...hb(minsAgo, [s], { motionState: state, gpsAt }), eventId: `phone-st-${Date.now()}-${++hbn}` });
    // Stationary confirmed 55 min ago with fresh GPS, then the GPS stalled: heartbeats keep saying STATIONARY with an old gpsAt.
    await dev(t, { heartbeats: [sn(55, 'STATIONARY', ago(55)), ...[50, 45, 40, 35, 30, 25, 20, 15, 10, 5, 1].map((m) => hb(m, [s], { gpsAt: ago(55) }))] });
    const o = (await overall(p)).find((x) => x.id === s);
    expect(o.periodBasis).toBe('MOTION_STATE');
    const last = o.periods[o.periods.length - 1];
    expect(last.kind).toBe('UNKNOWN'); // not "Stationary for an hour" while GPS was silent
    expect(o.periods.some((x: any) => x.kind === 'STATIONARY')).toBe(true);
  });

  it('older phones (no gpsAt): the earlier heartbeat rule is unchanged for liveness and stale', async () => {
    const { gpsLivenessAt, trackingEvidenceAt, monitoringStalled } = await import('../src/modules/project-lifecycle/tracking.service');
    const started = new Date('2026-12-01T00:00:00Z');
    const hbAt = new Date('2026-12-01T02:00:00Z');
    const gps = new Date('2026-12-01T01:30:00Z');
    expect(+gpsLivenessAt({ lastHeartbeatAt: hbAt })!).toBe(+hbAt);
    expect(+trackingEvidenceAt({ startedAt: started, tracking: { lastHeartbeatAt: hbAt } })).toBe(+hbAt);
    // Newer phone: the heartbeat time is ignored, the GPS time counts.
    expect(+gpsLivenessAt({ lastHeartbeatAt: hbAt, lastGpsAt: gps, heartbeatGps: true })!).toBe(+gps);
    expect(+trackingEvidenceAt({ startedAt: started, tracking: { lastHeartbeatAt: hbAt, lastGpsAt: gps, heartbeatGps: true } })).toBe(+gps);
    expect(gpsLivenessAt({ lastHeartbeatAt: hbAt, heartbeatGps: true })).toBeNull();
    expect(monitoringStalled({ startedAt: started, tracking: { lastHeartbeatAt: hbAt } }, new Date('2026-12-01T02:05:00Z'))).toBe(false);
    expect(monitoringStalled({ startedAt: started, tracking: { lastHeartbeatAt: hbAt, lastGpsAt: gps, heartbeatGps: true } }, new Date('2026-12-01T02:05:00Z'))).toBe(true);
    expect(monitoringStalled({ startedAt: started, endedAt: hbAt, tracking: { lastHeartbeatAt: hbAt, lastGpsAt: gps, heartbeatGps: true } }, new Date('2026-12-01T02:05:00Z'))).toBe(false);
  });
});
