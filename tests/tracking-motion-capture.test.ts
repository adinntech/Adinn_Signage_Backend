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
