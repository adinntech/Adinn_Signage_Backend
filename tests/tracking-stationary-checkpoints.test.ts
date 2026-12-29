import { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import type { Express } from 'express';
import { trackingStateOf } from '../src/modules/project-lifecycle/tracking-state';
import { mergeRanges, missingRanges } from '../src/modules/project-lifecycle/tracking-stream';
import { trackingConfigOf } from '../src/modules/project-lifecycle/tracking-config';

/**
 * GPS tracking implementation, Phases 2-6 (backend): tracking state kept apart from the lifecycle, v3 heartbeat fields, upload-stream
 * sequence holes, stationary summaries, visible recovery, offline End, session-ended events and config v3. Real HTTP + in-memory MongoDB
 * (setup copied from tracking-motion-capture.test.ts). No real phone, no real GPS.
 */
let mongod: MongoMemoryServer;
let app: Express;
let disconnectDb: () => Promise<unknown>;
let root: string;
let envRef: { trackingDeviceBound: boolean; TRACKING_CAPTURE_MODE: string; trackingMotionUsers: Set<string>; TRACKING_CONFIG_VERSION: string; GOOGLE_ROADS_MATCH: string; GOOGLE_ROUTES_ESTIMATE: string; GOOGLE_MAPS_API_KEY: string; GOOGLE_ROADS_API_KEY: string; GOOGLE_ROADS_DAILY_REQUESTS: number };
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
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'signage-checkpoint-'));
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
beforeEach(() => { envRef.trackingDeviceBound = true; envRef.TRACKING_CAPTURE_MODE = 'INTERVAL'; envRef.TRACKING_CONFIG_VERSION = '1'; envRef.GOOGLE_ROADS_MATCH = 'OFF'; envRef.GOOGLE_ROUTES_ESTIMATE = 'OFF'; envRef.GOOGLE_MAPS_API_KEY = ''; envRef.GOOGLE_ROADS_API_KEY = ''; envRef.GOOGLE_ROADS_DAILY_REQUESTS = 200; envRef.trackingMotionUsers = new Set(); emits.length = 0; });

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

const ago = (m: number) => new Date(Date.now() - m * 60_000);
const sessionDoc = async (id: string) => { const { ProjectWorkSession } = await import('../src/modules/project-lifecycle/lifecycle.model'); return (await ProjectWorkSession.findById(id).lean())!; };
const startV = (u: string, p: string, deviceId: string, v: number) => api().post(`/api/v1/recce/projects/${p}/lifecycle/start`).set(as(u)).send({ idempotencyKey: k(), gps: GPS, deviceId, trackingConfigVersion: v });
let cpn = 0;
/** One checkpoint: boundary `n` of an episode that started `epAgo` minutes ago; captured `afterS` seconds after the boundary. */
const cp = (ep: string, epAgo: number, n: number, sessionIds: string[], extra: Record<string, unknown> = {}) => {
  const scheduledAt = new Date(+ago(epAgo) + n * 600_000);
  return { eventId: `cp-${++cpn}-${ep}-${n}`, episodeId: ep, checkpointSeq: n, scheduledAt: scheduledAt.toISOString(), status: 'CAPTURED', capturedAt: new Date(+scheduledAt + 20_000).toISOString(), lat: 9.9, lng: 78.1, accuracy: 12, provider: 'gps', configVersion: 3, sessionIds, ...extra };
};
async function v3Session(device: string, person = 'EXEC') {
  envRef.TRACKING_CAPTURE_MODE = 'MOTION';
  envRef.TRACKING_CONFIG_VERSION = '3';
  const p = await makeProject(1, 'IN_HOUSE', person);
  await startV(person, p, device, 3);
  const s = await sid(person, p);
  return { p, s, t: await grantOf(person, device) };
}

describe('stationary checkpoints (config v3)', () => {
  it('announces the capability and stores a captured checkpoint once (retry = duplicate)', async () => {
    const { p, s, t } = await v3Session('phone-cp1');
    expect((await sessionDoc(s)).trackingConfigVersion).toBe(3);
    const c = cp('ep-a', 40, 1, [s]);
    const r1 = await dev(t, { deviceId: 'phone-cp1', fixes: [], stationaryCheckpoints: [c] });
    expect(r1.status).toBe(200);
    expect(r1.body.data.stationaryCheckpointUpload).toBe(true);
    expect(r1.body.data.stationaryCheckpoints.accepted).toEqual([c.eventId]);
    const r2 = await dev(t, { deviceId: 'phone-cp1', fixes: [], stationaryCheckpoints: [c] });
    expect(r2.body.data.stationaryCheckpoints.duplicate).toEqual([c.eventId]);
    const ov = await api().get(`/api/v1/recce-review/tracking/projects/${p}/overall-route`).set(as('OPS'));
    expect(ov.status).toBe(200);
    const row = ov.body.data.sessions.find((x: { id: string }) => x.id === s);
    expect(row.stationaryCheckpoints).toHaveLength(1);
    expect(row.stationaryCheckpoints[0]).toMatchObject({ checkpointSeq: 1, status: 'CAPTURED', accuracy: 12 });
    // Never a route point and never distance.
    expect(row.acceptedPoints).toBe(1); // the Start fix only
    expect(row.distanceM).toBe(0);
  });

  it('pending without a location, later upgraded by a real reading; a captured one never changes', async () => {
    const { s, t } = await v3Session('phone-cp2');
    const pend = { eventId: `cp-pending-${++cpn}`, episodeId: 'ep-b', checkpointSeq: 1, scheduledAt: new Date(+ago(40) + 600_000).toISOString(), status: 'PENDING', reason: 'GPS_WEAK', configVersion: 3, sessionIds: [s] };
    expect((await dev(t, { deviceId: 'phone-cp2', fixes: [], stationaryCheckpoints: [pend] })).body.data.stationaryCheckpoints.accepted).toHaveLength(1);
    const withFix = { ...pend, lat: 9.9 };
    expect((await dev(t, { deviceId: 'phone-cp2', fixes: [], stationaryCheckpoints: [withFix] })).status).toBe(422);
    const cap = cp('ep-b', 40, 1, [s]);
    expect((await dev(t, { deviceId: 'phone-cp2', fixes: [], stationaryCheckpoints: [cap] })).body.data.stationaryCheckpoints.upgraded).toEqual([cap.eventId]);
    const again = cp('ep-b', 40, 1, [s], { lat: 9.95 });
    expect((await dev(t, { deviceId: 'phone-cp2', fixes: [], stationaryCheckpoints: [again] })).body.data.stationaryCheckpoints.duplicate).toHaveLength(1);
    const { StationaryCheckpoint } = await import('../src/modules/project-lifecycle/tracking-evidence.model');
    const doc = await StationaryCheckpoint.findOne({ episodeId: 'ep-b' }).lean();
    expect(doc).toMatchObject({ status: 'CAPTURED', reason: null, lat: 9.9 });
  });

  it('refuses poor accuracy, 0,0, outside window, bad sequence, future time and missing capture fields', async () => {
    const { s, t } = await v3Session('phone-cp3');
    const send = async (c: object) => (await dev(t, { deviceId: 'phone-cp3', fixes: [], stationaryCheckpoints: [c] }));
    const why = async (c: object) => (await send(c)).body.data.stationaryCheckpoints.rejected[0]?.reason;
    expect(await why(cp('ep-c', 50, 1, [s], { accuracy: 80 }))).toBe('POOR_ACCURACY');
    expect(await why(cp('ep-c', 50, 1, [s], { lat: 0, lng: 0 }))).toBe('INVALID_COORDINATES');
    const sch = new Date(+ago(50) + 600_000);
    expect(await why(cp('ep-c', 50, 1, [s], { capturedAt: new Date(+sch + 11 * 60_000).toISOString() }))).toBe('OUTSIDE_WINDOW');
    expect(await why(cp('ep-c', 50, 1, [s], { capturedAt: new Date(+sch - 60_000).toISOString() }))).toBe('OUTSIDE_WINDOW');
    expect((await send(cp('ep-c', 50, 1, [s]))).body.data.stationaryCheckpoints.accepted).toHaveLength(1);
    // seq 2 must be exactly one 10-minute step after seq 1.
    expect(await why({ ...cp('ep-c', 50, 2, [s]), scheduledAt: new Date(+sch + 7 * 60_000).toISOString(), capturedAt: new Date(+sch + 7 * 60_000 + 5000).toISOString() })).toBe('BAD_SEQUENCE');
    expect((await send(cp('ep-c', 50, 2, [s]))).body.data.stationaryCheckpoints.accepted).toHaveLength(1);
    const fut = new Date(Date.now() + 3600_000);
    expect(await why({ ...cp('ep-c', 0, 1, [s]), episodeId: 'ep-f', scheduledAt: fut.toISOString(), capturedAt: fut.toISOString() })).toBe('BAD_TIMESTAMP');
    const { lat: _lat, ...noLat } = cp('ep-g', 50, 1, [s]);
    expect((await send(noLat)).status).toBe(422);
  });

  it('distance from the episode anchor is recorded and a far reading is flagged, never refused', async () => {
    const { s, t } = await v3Session('phone-cp4');
    await dev(t, { deviceId: 'phone-cp4', fixes: [], stationaryCheckpoints: [cp('ep-d', 50, 1, [s]), cp('ep-d', 50, 2, [s], { lat: 9.9001 }), cp('ep-d', 50, 3, [s], { lat: 9.905 })] });
    const { StationaryCheckpoint } = await import('../src/modules/project-lifecycle/tracking-evidence.model');
    const rows = await StationaryCheckpoint.find({ episodeId: 'ep-d' }).sort({ checkpointSeq: 1 }).lean();
    expect(rows.map((r) => r.distanceFromAnchorM)).toEqual([null, 11, 556]);
    expect(rows.map((r) => r.outsideRadius)).toEqual([false, false, true]);
  });

  it('v1 / v2 sessions keep their rules: checkpoints refused with CONFIG_VERSION, nothing stored', async () => {
    for (const v of [1, 2]) {
      envRef.TRACKING_CAPTURE_MODE = 'MOTION';
      envRef.TRACKING_CONFIG_VERSION = String(v);
      const device = `phone-old${v}`;
      const p = await makeProject(1, 'IN_HOUSE', 'EXEC2');
      await startV('EXEC2', p, device, v);
      const s = await sid('EXEC2', p);
      expect((await sessionDoc(s)).trackingConfigVersion ?? 1).toBe(v);
      const t = await grantOf('EXEC2', device);
      const r = await dev(t, { deviceId: device, fixes: [], stationaryCheckpoints: [cp(`ep-v${v}`, 40, 1, [s])] });
      expect(r.body.data.stationaryCheckpoints.rejected[0].reason).toBe('CONFIG_VERSION');
      await api().post(`/api/v1/recce/projects/${p}/lifecycle/end`).set(as('EXEC2')).send({ idempotencyKey: k(), gps: GPS });
    }
    const { StationaryCheckpoint } = await import('../src/modules/project-lifecycle/tracking-evidence.model');
    expect(await StationaryCheckpoint.countDocuments({ episodeId: { $in: ['ep-v1', 'ep-v2'] } })).toBe(0);
  });

  it("another login's session and a boundary after End are refused", async () => {
    const { p, s } = await v3Session('phone-cp5');
    const other = await grantOf('EXEC2', 'phone-x');
    const r = await dev(other, { deviceId: 'phone-x', fixes: [], stationaryCheckpoints: [cp('ep-e', 40, 1, [s])] });
    expect(r.body.data.stationaryCheckpoints.rejected[0].reason).toBe('NO_VALID_SESSION');
    await api().post(`/api/v1/recce/projects/${p}/lifecycle/end`).set(as('EXEC')).send({ idempotencyKey: k(), gps: GPS });
    const t = await grantOf('EXEC', 'phone-cp5');
    const late = { ...cp('ep-e', 0, 1, [s]), scheduledAt: new Date(Date.now() + 60_000).toISOString(), capturedAt: new Date(Date.now() + 70_000).toISOString() };
    const r2 = await dev(t, { deviceId: 'phone-cp5', fixes: [], stationaryCheckpoints: [late] });
    expect(r2.body.data.stationaryCheckpoints.rejected[0].reason).toBe('NO_VALID_SESSION');
  });
});
