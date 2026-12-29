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
let envRef: { trackingDeviceBound: boolean; TRACKING_CAPTURE_MODE: string; trackingMotionUsers: Set<string>; TRACKING_CONFIG_VERSION: string; GOOGLE_ROADS_MATCH: string; GOOGLE_ROUTES_ESTIMATE: string; GOOGLE_MAPS_API_KEY: string; GOOGLE_ROADS_API_KEY: string; GOOGLE_ROADS_DAILY_REQUESTS: number; GOOGLE_ROADS_AUTO_MATCH: boolean };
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
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'signage-gpsphases-'));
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
beforeEach(() => { envRef.trackingDeviceBound = true; envRef.TRACKING_CAPTURE_MODE = 'INTERVAL'; envRef.TRACKING_CONFIG_VERSION = '1'; envRef.GOOGLE_ROADS_MATCH = 'OFF'; envRef.GOOGLE_ROUTES_ESTIMATE = 'OFF'; envRef.GOOGLE_MAPS_API_KEY = ''; envRef.GOOGLE_ROADS_API_KEY = ''; envRef.GOOGLE_ROADS_DAILY_REQUESTS = 200; envRef.GOOGLE_ROADS_AUTO_MATCH = false; envRef.trackingMotionUsers = new Set(); emits.length = 0; });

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


const ago = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
const W = 15 * 60_000;
const at = (m: number) => new Date(Date.now() - m * 60_000);

describe('tracking state (pure)', () => {
  const start = at(120);
  const st = (tracking: Record<string, unknown>, extra: Record<string, unknown> = {}) => trackingStateOf({ startedAt: start, tracking, ...extra } as never, new Date(), W);
  it('fresh GPS: moving / stationary / unknown motion', () => {
    expect(st({ lastFixAt: at(1), motionState: 'MOVING' }).state).toBe('ACTIVE_MOVING');
    expect(st({ lastFixAt: at(1), motionState: 'STATIONARY' }).state).toBe('STATIONARY_ACTIVE');
    expect(st({ lastFixAt: at(1) }).state).toBe('ACTIVE'); // INTERVAL: motion unknown
  });
  it('fresh heartbeat + stale GPS: stationary with fresh readings = STATIONARY_ACTIVE, otherwise GPS_WEAK', () => {
    const base = { lastFixAt: at(40), heartbeatGps: true, lastGpsAt: at(40), lastHeartbeatAt: at(2) };
    expect(st({ ...base, motionState: 'STATIONARY', lastReadingAt: at(1), lastReadingAccuracyM: 90 }).state).toBe('STATIONARY_ACTIVE');
    expect(st({ ...base, motionState: 'STATIONARY' })).toMatchObject({ state: 'GPS_WEAK', reason: 'NO_USABLE_FIX' }); // no proof of readings
    expect(st({ ...base, motionState: 'MOVING', lastReadingAt: at(1), lastReadingAccuracyM: 90 })).toMatchObject({ state: 'GPS_WEAK', reason: 'LOW_ACCURACY' });
  });
  it('stale heartbeat + stale GPS = INTERRUPTED; nothing yet in the first window = ACTIVE (starting)', () => {
    expect(st({ lastFixAt: at(40), heartbeatGps: true, lastGpsAt: at(40), lastHeartbeatAt: at(30) }).state).toBe('INTERRUPTED');
    expect(trackingStateOf({ startedAt: at(3), tracking: {} } as never, new Date(), W)).toMatchObject({ state: 'ACTIVE', reason: 'STARTING' });
  });
  it('blocked location and recovery win; a newer GPS reading clears a blocking fault', () => {
    expect(st({ lastFixAt: at(30), failure: { reason: 'PERMISSION_DENIED', at: at(5) } }).state).toBe('LOCATION_BLOCKED');
    expect(st({ lastFixAt: at(1), failure: { reason: 'PERMISSION_DENIED', at: at(5) } }).state).toBe('ACTIVE');
    expect(st({ lastFixAt: at(1), recovery: { required: true, reason: 'SERVICE_STOPPED', at: at(3) } }).state).toBe('RECOVERY_REQUIRED');
    expect(st({ lastFixAt: at(1) }, { endedAt: at(0) }).state).toBeNull();
  });
  it('older phones: a heartbeat without gpsAt keeps counting as liveness (earlier rule)', () => {
    expect(st({ lastFixAt: at(40), lastHeartbeatAt: at(2), motionState: 'STATIONARY' }).state).toBe('STATIONARY_ACTIVE');
  });
  it('sync dimension: pending / hole -> PENDING_SYNC, reported zero -> SYNCED, older phone -> UNKNOWN', () => {
    expect(st({ lastFixAt: at(1), sync: { pending: 3 } }).sync).toBe('PENDING_SYNC');
    expect(st({ lastFixAt: at(1), sync: { pending: 0 } }).sync).toBe('SYNCED');
    expect(trackingStateOf({ startedAt: start, tracking: { lastFixAt: at(1), sync: { pending: 0 } } } as never, new Date(), W, { missing: 2 }).sync).toBe('PENDING_SYNC');
    expect(st({ lastFixAt: at(1) }).sync).toBe('UNKNOWN');
  });
});

describe('sequence ranges (pure)', () => {
  it('merges and finds holes', () => {
    expect(mergeRanges([[1, 3]], [5, 4, 4, 9])).toEqual([[1, 5], [9, 9]]);
    expect(missingRanges([[1, 5], [9, 9]], 12)).toEqual({ ranges: [[6, 8], [10, 12]], count: 6 });
    expect(missingRanges([], 0)).toEqual({ ranges: [], count: 0 });
    expect(mergeRanges([], [0, -1, 1.5])).toEqual([]);
  });
});

describe('config versions (pure)', () => {
  it('v3 numbers and older versions unchanged', () => {
    expect(trackingConfigOf(3)).toMatchObject({ movingGpsIntervalS: 10, movementEvaluationS: 30, movementThresholdM: 25, departureMarginM: 10, stationaryRadiusM: 25, stationarySampleS: 30, stationaryReevaluationS: 120, heartbeatS: 300, heartbeatAllStates: true });
    expect(trackingConfigOf(2)).toMatchObject({ movementThresholdM: 25, stationarySampleS: 20, gapMinutes: 30 });
    expect(trackingConfigOf(null)).toMatchObject({ version: 1, movementThresholdM: 50, gapMinutes: 30 });
  });
});

describe('ingest: v3 heartbeat fields, stream holes, stationary summaries, recovery', () => {
  it('stationary indoor person (readings too inaccurate) stays tracking: no alert; capability flags answered', async () => {
    const p = await makeProject(1, 'IN_HOUSE');
    await startOn('EXEC', p, 'phone-v3a');
    const s = await sid('EXEC', p);
    const t = await grantOf('EXEC', 'phone-v3a');
    const r = await dev(t, { heartbeats: [hb(1, [s], { gpsAt: ago(40), lastReadingAt: ago(1), lastReadingAccuracyM: 120 })] });
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ heartbeatGps: true, heartbeatReading: true, streamSeq: true, stationarySummaryUpload: true, offlineEnd: true, recovery: true });
    const { sweepTracking } = await import('../src/modules/project-lifecycle/tracking.service');
    await sweepTracking(new Date());
    const d = await sessionDoc(s);
    expect(d.tracking).toMatchObject({ health: 'TRACKING', state: 'STATIONARY_ACTIVE', lastReadingAccuracyM: 120 });
    const { TrackingAlert } = await models();
    expect(await TrackingAlert.countDocuments({ session: s, resolvedAt: null, type: 'TRACKING_INTERRUPTED' })).toBe(0);
    const o = (await api().get(`/api/v1/recce-review/tracking/projects/${p}/overall-route`).set(as('OPS'))).body.data.sessions.find((x: { id: string }) => x.id === s);
    expect(o.tracking).toMatchObject({ state: 'STATIONARY_ACTIVE', lastReadingAccuracyM: 120 });
    expect(o.tracking.lastHeartbeatAt).toBeTruthy();
    expect(o.tracking.lastGpsEvidenceAt).toBeTruthy();
  });

  it('moving person with only inaccurate readings = GPS_WEAK with the existing stall alert', async () => {
    const p = await makeProject(1, 'IN_HOUSE');
    await startOn('EXEC', p, 'phone-v3b');
    const s = await sid('EXEC', p);
    const t = await grantOf('EXEC', 'phone-v3b');
    await dev(t, { heartbeats: [hb(1, [s], { motionState: 'MOVING', gpsAt: ago(40), lastReadingAt: ago(1), lastReadingAccuracyM: 300 })] });
    const { sweepTracking } = await import('../src/modules/project-lifecycle/tracking.service');
    await sweepTracking(new Date());
    expect((await sessionDoc(s)).tracking).toMatchObject({ health: 'INTERRUPTED', state: 'GPS_WEAK', stateReason: 'LOW_ACCURACY' });
    const { TrackingAlert } = await models();
    expect((await TrackingAlert.findOne({ session: s, resolvedAt: null }).lean())?.reason).toBe('MONITORING_STALLED');
  });

  it('sequence numbers: holes detected, resend idempotent, queue report stored on the session', async () => {
    const p = await makeProject(1, 'IN_HOUSE');
    await startOn('EXEC', p, 'phone-seq');
    const s = await sid('EXEC', p);
    const t = await grantOf('EXEC', 'phone-seq');
    const f1 = fix(5, [s], { seq: 1, streamId: 'stream-A1' });
    const f2 = fix(4, [s], { seq: 2, streamId: 'stream-A1' });
    const f4 = fix(2, [s], { seq: 4, streamId: 'stream-A1' });
    const r = await dev(t, { fixes: [f1, f2, f4], stream: { id: 'stream-A1', highestSeq: 5, pending: 1 } });
    expect(r.body.data.accepted).toHaveLength(3);
    const again = await dev(t, { fixes: [f1, f2, f4], stream: { id: 'stream-A1', highestSeq: 5, pending: 1 } });
    expect(again.body.data.duplicate).toHaveLength(3);
    const { streamsOfSession } = await import('../src/modules/project-lifecycle/tracking-stream');
    const [st] = await streamsOfSession(s);
    expect(st).toMatchObject({ received: 3, highestReported: 5, missing: 2, missingRanges: [[3, 3], [5, 5]], pendingReported: 1 });
    expect((await sessionDoc(s)).tracking?.sync).toMatchObject({ pending: 1, highestSeq: 5 });
    expect((await fixDoc('EXEC', f4.eventId))).toMatchObject({ seq: 4, streamId: 'stream-A1' });
    // The missing records arrive later: the holes close.
    await dev(t, { fixes: [fix(3, [s], { seq: 3, streamId: 'stream-A1' }), fix(1, [s], { seq: 5, streamId: 'stream-A1' })], stream: { id: 'stream-A1', highestSeq: 5, pending: 0 } });
    expect((await streamsOfSession(s))[0]).toMatchObject({ missing: 0, received: 5, pendingReported: 0 });
  });

  it('stationary summary: stored once, never a route point, wrong ranges refused', async () => {
    const p = await makeProject(1, 'IN_HOUSE');
    await startOn('EXEC', p, 'phone-sum');
    const s = await sid('EXEC', p);
    const t = await grantOf('EXEC', 'phone-sum');
    const sum = { eventId: `sum-${Date.now()}-a`, from: ago(30), to: ago(5), observations: 50, usableObservations: 12, anchor: { lat: 9.91, lng: 78.11, accuracy: 18, capturedAt: ago(20) }, accuracyP50M: 60, maxSpreadM: 22, endReason: 'DEPARTED', configVersion: 3, sessionIds: [s], seq: 7, streamId: 'stream-S1' };
    const { LocationFix } = await models();
    const before = await LocationFix.countDocuments({ sessions: s });
    const r = await dev(t, { stationarySummaries: [sum] });
    expect(r.body.data.stationarySummaries.accepted).toEqual([sum.eventId]);
    expect((await dev(t, { stationarySummaries: [sum] })).body.data.stationarySummaries.duplicate).toEqual([sum.eventId]);
    const bad = await dev(t, { stationarySummaries: [{ ...sum, eventId: `sum-${Date.now()}-b`, anchor: { ...sum.anchor, capturedAt: ago(60) } }] });
    expect(bad.body.data.stationarySummaries.rejected[0].reason).toBe('BAD_RANGE');
    expect(await LocationFix.countDocuments({ sessions: s })).toBe(before);
    const { StationarySummary } = await import('../src/modules/project-lifecycle/tracking-evidence.model');
    expect(await StationarySummary.countDocuments({ sessions: new Types.ObjectId(s) })).toBe(1);
    // Strict body: a coordinate on a heartbeat is still refused.
    expect((await dev(t, { heartbeats: [hb(0, [s], { lat: 9.9 })] })).status).toBe(422);
  });

  it('recovery is visible: RECOVERY_REQUIRED alert until the person resumes; blocked location state', async () => {
    const p = await makeProject(1, 'IN_HOUSE');
    await startOn('EXEC', p, 'phone-rec');
    const s = await sid('EXEC', p);
    const t = await grantOf('EXEC', 'phone-rec');
    await dev(t, { faults: [{ eventId: `flt-${Date.now()}-r1`, at: ago(1), reason: 'RECOVERY_REQUIRED', sessionIds: [s] }] });
    const { sweepTracking } = await import('../src/modules/project-lifecycle/tracking.service');
    await sweepTracking(new Date());
    expect((await sessionDoc(s)).tracking).toMatchObject({ state: 'RECOVERY_REQUIRED', health: 'INTERRUPTED' });
    const { TrackingAlert } = await models();
    expect((await TrackingAlert.findOne({ session: s, resolvedAt: null }).lean())?.reason).toBe('RECOVERY_REQUIRED');
    await dev(t, { faults: [{ eventId: `flt-${Date.now()}-r2`, at: new Date().toISOString(), reason: 'RECOVERY_RESUMED', sessionIds: [s] }], fixes: [fix(0, [s])] });
    await sweepTracking(new Date());
    const d = await sessionDoc(s);
    expect(d.tracking?.recovery?.required).toBe(false);
    expect(d.tracking?.state).not.toBe('RECOVERY_REQUIRED');
    await dev(t, { faults: [{ eventId: `flt-${Date.now()}-r3`, at: new Date(Date.now() + 1000).toISOString(), reason: 'PERMISSION_DENIED', sessionIds: [s] }] });
    await sweepTracking(new Date(Date.now() + 2000));
    expect((await sessionDoc(s)).tracking?.state).toBe('LOCATION_BLOCKED');
  });
});

describe('offline End and session-ended events', () => {
  const endOf = (u: string, p: string, body: object) => api().post(`/api/v1/recce/projects/${p}/lifecycle/end`).set(as(u)).send(body);
  it('keeps the time End was pressed, never ends twice, emits session-ended once per End', async () => {
    const p = await makeProject(2, 'IN_HOUSE');
    await startOn('EXEC', p, 'phone-off');
    const s = await sid('EXEC', p);
    const pressed = new Date(Date.now() - 10 * 60_000);
    const key = k();
    const r = await endOf('EXEC', p, { idempotencyKey: key, locationUnavailable: { reason: 'TIMEOUT', attemptedAt: pressed.toISOString() }, offline: { endedAt: pressed.toISOString(), sessionId: s } });
    expect(r.status).toBe(200);
    const d = await sessionDoc(s);
    expect(+d.endedAt!).toBe(+pressed);
    expect(d).toMatchObject({ endSource: 'OFFLINE', endKind: 'END' });
    expect(d.offlineEnd).toMatchObject({ result: 'APPLIED', requestedKind: 'END' });
    const ended = emits.filter((e) => e.event === 'tracking:session-ended' && e.payload.sessionId === s);
    expect(ended).toHaveLength(1);
    expect(ended[0]!.payload).not.toHaveProperty('lat');
    expect((await endOf('EXEC', p, { idempotencyKey: key, offline: { endedAt: pressed.toISOString(), sessionId: s } })).status).toBe(200);
    expect(+(await sessionDoc(s)).endedAt!).toBe(+pressed);
  });
  it('Force End first: the late offline End is kept as SUPERSEDED evidence and answers 200', async () => {
    const p = await makeProject(2, 'IN_HOUSE');
    await startOn('EXEC', p, 'phone-off2');
    const s = await sid('EXEC', p);
    const f = await api().post(`/api/v1/recce-review/tracking/projects/${p}/sessions/${s}/force-end`).set(as('OPS')).send({ reason: 'Stuck session test', confirm: true });
    expect(f.status).toBe(200);
    expect(emits.filter((e) => e.event === 'tracking:session-ended' && e.payload.sessionId === s && e.payload.endKind === 'FORCE_END')).toHaveLength(1);
    const r = await endOf('EXEC', p, { idempotencyKey: k(), offline: { endedAt: ago(1), sessionId: s } });
    expect(r.status).toBe(200);
    const d = await sessionDoc(s);
    expect(d.endKind).toBe('FORCE_END');
    expect(d.offlineEnd).toMatchObject({ result: 'SUPERSEDED' });
  });
  it('an impossible offline time is refused; the session stays active', async () => {
    const p = await makeProject(2, 'IN_HOUSE');
    await startOn('EXEC', p, 'phone-off3');
    const s = await sid('EXEC', p);
    const r = await endOf('EXEC', p, { idempotencyKey: k(), offline: { endedAt: new Date(Date.now() + 3600_000).toISOString(), sessionId: s } });
    expect(r.status).toBe(422);
    expect((await sessionDoc(s)).endedAt).toBeNull();
  });
});

describe('config v3 handed out with the grant and frozen at Start', () => {
  it('v3 only with MOTION + switch 3 + an app that runs v3; older apps keep their version', async () => {
    envRef.TRACKING_CAPTURE_MODE = 'MOTION';
    envRef.TRACKING_CONFIG_VERSION = '3';
    const g = await grantBody('EXEC2', 'phone-cfg');
    expect(g).toMatchObject({ captureMode: 'MOTION', trackingConfigVersion: 3 });
    expect(g.trackingConfig).toMatchObject({ movingGpsIntervalS: 10, heartbeatAllStates: true });
    const p1 = await makeProject(1, 'IN_HOUSE', 'EXEC2');
    await api().post(`/api/v1/recce/projects/${p1}/lifecycle/start`).set(as('EXEC2')).send({ idempotencyKey: k(), gps: GPS, deviceId: 'phone-cfg', trackingConfigVersion: 2 });
    const s1 = (await life('EXEC2', p1)).body.data.activeSession.id;
    expect((await sessionDoc(s1)).trackingConfigVersion).toBe(2); // an app that only knows v2 keeps v2
    await api().post(`/api/v1/recce/projects/${p1}/lifecycle/end`).set(as('EXEC2')).send({ idempotencyKey: k() });
    const p2 = await makeProject(1, 'IN_HOUSE', 'EXEC2');
    await api().post(`/api/v1/recce/projects/${p2}/lifecycle/start`).set(as('EXEC2')).send({ idempotencyKey: k(), gps: GPS, deviceId: 'phone-cfg', trackingConfigVersion: 3 });
    const s2 = (await life('EXEC2', p2)).body.data.activeSession.id;
    const d2 = await sessionDoc(s2);
    expect(d2.trackingConfigVersion).toBe(3);
    expect(d2.trackingConfig).toMatchObject({ version: 3, movingGpsIntervalS: 10 });
    // While a v3 session runs, the grant keeps v3 even if the switch goes back.
    envRef.TRACKING_CONFIG_VERSION = '1';
    expect((await grantBody('EXEC2', 'phone-cfg')).trackingConfigVersion).toBe(3);
    await api().post(`/api/v1/recce/projects/${p2}/lifecycle/end`).set(as('EXEC2')).send({ idempotencyKey: k() });
    expect((await grantBody('EXEC2', 'phone-cfg')).trackingConfigVersion).toBe(1);
  });
});

describe('Phase 7 gaps and distances (pure)', () => {
  let routeEvidenceOf: typeof import('../src/modules/project-lifecycle/route-evidence').routeEvidenceOf;
  beforeAll(async () => { routeEvidenceOf = (await import('../src/modules/project-lifecycle/route-evidence')).routeEvidenceOf; });
  const sess = { _id: new Types.ObjectId(), project: new Types.ObjectId(), startedAt: at(120), endedAt: at(0), trackingConfigVersion: null };
  const f = (m: number, lat: number, extra: Record<string, unknown> = {}) => ({ eventId: `e-${m}-${lat}`, lat, lng: 78.1, accuracy: 10, capturedAt: at(m), receivedAt: at(m), ...extra });
  it('a gap is never counted as travelled distance; reasons follow the evidence; STAY_UPDATE adds nothing', () => {
    const fixes = [f(110, 9.90), f(105, 9.901), f(100, 9.902), f(60, 9.95), f(55, 9.951), f(50, 9.951, { captureReason: 'STAY_UPDATE' }), f(5, 9.952)];
    const r = routeEvidenceOf({ session: sess as never, fixes: fixes as never, heartbeats: [{ at: at(80), motionState: 'MOVING' }], summaries: [], reviews: new Map(), now: at(0) });
    const travel = r.gaps.filter((g) => g.straightM != null);
    expect(travel.map((g) => g.reason)).toEqual(['GPS_UNAVAILABLE', 'NO_EVIDENCE']); // 100->60 had a heartbeat; 55->5 nothing
    expect(r.distances.rawGpsM).toBeLessThan(400); // only the short legs inside covered stretches
    expect(r.distances.unverifiedGapM).toBeGreaterThan(5000);
    expect(r.distances.opsApprovedM).toBe(r.distances.rawGpsM);
    expect(r.distances.excludedStayUpdates).toBe(1);
    expect(r.counts.unresolved).toBe(2);
  });
  it('same place on both sides with a stop summary = STATIONARY (not missing travel); approved distance is added', () => {
    const fixes = [f(110, 9.90), f(70, 9.90005), f(60, 9.91)];
    const base = { session: sess as never, fixes: fixes as never, heartbeats: [], now: at(0) };
    expect(routeEvidenceOf({ ...base, summaries: [{ from: at(110), to: at(70) }], reviews: new Map() }).gaps[0]!.reason).toBe('STATIONARY');
    const id = routeEvidenceOf({ ...base, summaries: [], reviews: new Map() }).gaps[0]!.id;
    const r = routeEvidenceOf({ ...base, summaries: [], reviews: new Map([[id, { status: 'VERIFIED_TRAVEL' as const, distanceM: 1200, note: 'Checked with the person', by: 'u', role: 'OPERATIONS', at: at(1) }]]) });
    expect(r.distances.opsApprovedM).toBe(r.distances.rawGpsM + 1200);
    expect(r.gaps[0]!.status).toBe('VERIFIED_TRAVEL');
  });
  it('v3 sessions use the 5-minute gap rule; older sessions keep 30 minutes', () => {
    const fixes = [f(110, 9.90), f(100, 9.901)];
    expect(routeEvidenceOf({ session: { ...sess, trackingConfigVersion: 3 } as never, fixes: fixes as never, heartbeats: [], summaries: [], reviews: new Map(), now: at(0) }).gaps.some((g) => g.prevEventId && g.nextEventId)).toBe(true);
    expect(routeEvidenceOf({ session: sess as never, fixes: fixes as never, heartbeats: [], summaries: [], reviews: new Map(), now: at(0) }).gaps.some((g) => g.prevEventId && g.nextEventId)).toBe(false);
  });
});

describe('Phase 8 batching (pure)', () => {
  it('<= 100 points per request with overlap, stitched without duplicates', async () => {
    const { roadsBatches, stitch } = await import('../src/modules/project-lifecycle/route-verify.service');
    const pts = Array.from({ length: 230 }, (_, i) => i);
    const b = roadsBatches(pts, 100, 5);
    expect(b.map((x) => [x.start, x.items.length])).toEqual([[0, 100], [95, 100], [190, 40]]);
    const windows = b.map((w) => ({ start: w.start, snapped: w.items.map((_, i) => ({ lat: w.start + i, lng: 0, originalIndex: i })) }));
    const out = stitch(windows, 5);
    expect(out.map((p) => p[2])).toEqual(pts);
    expect(roadsBatches([1, 2, 3])).toEqual([{ start: 0, items: [1, 2, 3] }]);
  });
});

describe('Phase 7/8 API: evidence, gap review, Roads match and Routes estimate', () => {
  const base = (p: string, s: string) => `/api/v1/recce-review/tracking/projects/${p}/sessions/${s}`;
  async function sessionWithGap() {
    const p = await makeProject(2, 'IN_HOUSE');
    await startOn('EXEC', p, 'phone-ver');
    const s = await sid('EXEC', p);
    await post('EXEC', [fix(50, [s], { lat: 9.90 }), fix(48, [s], { lat: 9.905 }), fix(46, [s], { lat: 9.91 }), fix(10, [s], { lat: 9.93 }), fix(8, [s], { lat: 9.935 }), fix(6, [s], { lat: 9.94 })], { deviceId: 'phone-ver' });
    return { p, s };
  }
  it('evidence: readable by tracking roles; gap review only by Ops with a reason; stale / stationary ids refused', async () => {
    const { p, s } = await sessionWithGap();
    const e = await api().get(`${base(p, s)}/evidence`).set(as('CS'));
    expect(e.status).toBe(200);
    const gap = e.body.data.gaps.find((g: { prevEventId: string | null; nextEventId: string | null }) => g.prevEventId && g.nextEventId);
    expect(gap).toMatchObject({ reason: 'NO_EVIDENCE', status: 'UNREVIEWED' });
    expect((await api().get(`${base(p, s)}/evidence`).set(as('EXEC'))).status).toBe(403);
    expect((await api().post(`${base(p, s)}/gaps/${gap.id}/review`).set(as('CS')).send({ status: 'NOT_TRAVEL', note: 'stayed in office' })).status).toBe(403);
    expect((await api().post(`${base(p, s)}/gaps/${gap.id}/review`).set(as('OPS')).send({ status: 'VERIFIED_TRAVEL', note: 'ok' })).status).toBe(422);
    const r = await api().post(`${base(p, s)}/gaps/${gap.id}/review`).set(as('OPS')).send({ status: 'VERIFIED_TRAVEL', distanceM: 900, note: 'Confirmed by phone call' });
    expect(r.status).toBe(200);
    expect(r.body.data.distances.opsApprovedM).toBe(r.body.data.distances.rawGpsM + 900);
    expect((await api().post(`${base(p, s)}/gaps/${s}:gap:1:2/review`).set(as('OPS')).send({ status: 'NOT_TRAVEL', note: 'stale id test' })).status).toBe(409);
    const { RouteGapReview } = await import('../src/modules/project-lifecycle/tracking-evidence.model');
    await api().post(`${base(p, s)}/gaps/${gap.id}/review`).set(as('OPS')).send({ status: 'UNRESOLVED', note: 'Changed my mind' });
    expect((await RouteGapReview.findOne({ gapId: gap.id }).lean())!.decisions).toHaveLength(2); // appended, never overwritten
  });
  it('Roads: DISABLED by default and CONFIGURATION_REQUIRED without a key (no record, no request)', async () => {
    const { p, s } = await sessionWithGap();
    expect((await api().post(`${base(p, s)}/road-match`).set(as('OPS')).send({})).body.data.status).toBe('DISABLED');
    envRef.GOOGLE_ROADS_MATCH = 'GOOGLE';
    const r = await api().post(`${base(p, s)}/road-match`).set(as('OPS')).send({});
    expect(r.body.data.status).toBe('CONFIGURATION_REQUIRED');
    expect(r.body.data.setup).toContain('GOOGLE_ROADS_API_KEY');
    const { RoadMatch } = await import('../src/modules/project-lifecycle/tracking-evidence.model');
    expect(await RoadMatch.countDocuments({ session: new Types.ObjectId(s) })).toBe(0);
  });
  it('Roads (MOCK): split at the gap, stored with a 30-day expiry, repeat = cached (no second call), RBAC', async () => {
    const { p, s } = await sessionWithGap();
    envRef.GOOGLE_ROADS_MATCH = 'MOCK';
    const calls: number[] = [];
    const { setVerifyProvidersForTests, resetVerifyBudgetForTests } = await import('../src/modules/project-lifecycle/route-verify.service');
    resetVerifyBudgetForTests();
    setVerifyProvidersForTests({ roads: async (pts) => { calls.push(pts.length); return pts.map((x, i) => ({ lat: x.lat, lng: x.lng, originalIndex: i })); } });
    expect((await api().post(`${base(p, s)}/road-match`).set(as('CS')).send({})).status).toBe(403);
    expect((await api().post(`${base(p, s)}/road-match`).set(as('EXEC')).send({})).status).toBe(403);
    const r = await api().post(`${base(p, s)}/road-match`).set(as('OPS')).send({});
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ status: 'COMPLETED', cached: false });
    expect(r.body.data.match.segments.length).toBeGreaterThanOrEqual(2); // never snapped across the 36-minute gap
    expect(calls.length).toBe(r.body.data.match.segments.length);
    expect(new Date(r.body.data.match.expiresAt).getTime() - Date.now()).toBeGreaterThan(29 * 24 * 3600_000);
    const again = await api().post(`${base(p, s)}/road-match`).set(as('OPS')).send({});
    expect(again.body.data).toMatchObject({ status: 'COMPLETED', cached: true });
    expect(calls.length).toBe(r.body.data.match.segments.length); // no new provider call
    const v = await api().get(`${base(p, s)}/verification`).set(as('OPS'));
    expect(v.status).toBe(200);
    expect(v.body.data.roadMatch.status).toBe('COMPLETED');
    expect(v.body.data.distances.roadMatchedM).not.toBeNull();
    expect(JSON.stringify(v.body.data)).not.toMatch(/key=|AIza/);
    expect((await api().get(`${base(p, s)}/verification`).set(as('CS'))).status).toBe(200); // CS: read-only view (approved 2026-12-29)
    expect((await api().get(`${base(p, s)}/verification`).set(as('EXEC'))).status).toBe(403);
    setVerifyProvidersForTests({ roads: null });
  });
  it('Roads (GOOGLE, mocked fetch): one repeat for 503, none for 429; uncertain pieces answer raw readings; a failed attempt never hides the good result', async () => {
    const { p, s } = await sessionWithGap();
    const { setVerifyProvidersForTests } = await import('../src/modules/project-lifecycle/route-verify.service');
    const { LocationFix } = await models();
    setVerifyProvidersForTests({ roads: null });
    envRef.GOOGLE_ROADS_MATCH = 'GOOGLE';
    envRef.GOOGLE_ROADS_API_KEY = 'test-key-not-real';
    const realFetch = globalThis.fetch;
    const urls: string[] = [];
    let mode: 'FLAKY' | 'QUOTA' = 'FLAKY';
    globalThis.fetch = (async (url: string, init: { headers: Record<string, string> }) => {
      if (!String(url).startsWith('https://roads.googleapis.com/v1/snapToRoads?interpolate=true&path=')) throw new Error('unexpected host');
      expect(init.headers['X-Goog-Api-Key']).toBe('test-key-not-real');
      urls.push(String(url));
      if (mode === 'QUOTA') return new Response(JSON.stringify({ error: { status: 'RESOURCE_EXHAUSTED' } }), { status: 429 });
      if (urls.length === 1) return new Response('{}', { status: 503 });
      const pts = decodeURIComponent(String(url).split('path=')[1]!).split('|').map((x) => x.split(',').map(Number));
      const shift = urls.length > 2 ? 0.002 : 0; // the second stretch comes back about 220 m away: another road
      return new Response(JSON.stringify({ snappedPoints: pts.map(([latitude, longitude], i) => ({ location: { latitude, longitude: longitude! + shift }, originalIndex: i, placeId: `p${i}` })) }), { status: 200 });
    }) as unknown as typeof fetch;
    try {
      const before = JSON.stringify(await LocationFix.find({ sessions: s }).sort({ _id: 1 }).lean());
      const r = await api().post(`${base(p, s)}/road-match`).set(as('OPS')).send({});
      const m = r.body.data.match;
      expect(m.requests).toBe(urls.length);
      expect(m.requests).toBe(m.segments.length + 1); // the one repeat is counted
      expect(urls.every((u) => !u.includes('test-key-not-real'))).toBe(true);
      expect(m).toMatchObject({ graded: true, outdated: false, unmatchedPoints: 0, coverage: 1 });
      const low = m.segments.flatMap((x: { runs: { confidence: string }[] }) => x.runs).filter((x: { confidence: string }) => x.confidence === 'LOW');
      expect(low.length).toBeGreaterThan(0);
      expect(low[0].reasons).toContain('OFFSET_ABOVE_ACCURACY');
      expect(low[0].path[0][1]).toBeCloseTo(78.1, 6); // raw reading, not the far road
      expect(m.distanceM).toBe(m.segments.reduce((n: number, x: { distanceM: number }) => n + x.distanceM, 0));
      expect(m.lowConfidenceM).toBeGreaterThan(0);
      expect(JSON.stringify(await LocationFix.find({ sessions: s }).sort({ _id: 1 }).lean())).toBe(before); // raw readings untouched
      // A new reading makes the result outdated; the next attempt fails on quota without a repeat.
      await post('EXEC', [fix(4, [s], { lat: 9.945 })], { deviceId: 'phone-ver' });
      mode = 'QUOTA'; urls.length = 0;
      const f = await api().post(`${base(p, s)}/road-match`).set(as('OPS')).send({});
      expect(f.body.data.status).toBe('FAILED');
      expect(urls.length).toBe(f.body.data.match.segments.length); // one request per stretch, never repeated
      const view = (await api().get(`${base(p, s)}/verification`).set(as('OPS'))).body.data;
      expect(view.roadMatch).toMatchObject({ status: m.status, outdated: true });
      expect(view.lastAttempt).toMatchObject({ status: 'FAILED', error: 'QUOTA_EXCEEDED' });
      expect(view.stationaryCheckpoints).toEqual([]);
    } finally { globalThis.fetch = realFetch; }
  });
  it('Roads: daily budget reached = BUDGET_EXCEEDED, nothing sent', async () => {
    const { p, s } = await sessionWithGap();
    envRef.GOOGLE_ROADS_MATCH = 'MOCK';
    envRef.GOOGLE_ROADS_DAILY_REQUESTS = 0;
    const r = await api().post(`${base(p, s)}/road-match`).set(as('OPS')).send({});
    expect(r.body.data.status).toBe('BUDGET_EXCEEDED');
  });
  it('Routes estimate (MOCK): through the chosen shops; Google distance only in the live answer; shops of another project refused', async () => {
    const { p, s } = await sessionWithGap();
    envRef.GOOGLE_ROUTES_ESTIMATE = 'MOCK';
    const { Site } = await import('../src/modules/sites/site.model');
    const shops = (await Site.find({ project: p }).select('_id').lean()).map((x) => String(x._id));
    const r = await api().post(`${base(p, s)}/estimated-route`).set(as('OPS')).send({ siteIds: shops });
    expect(r.status).toBe(200);
    expect(r.body.data.status).toBe('COMPLETED');
    expect(r.body.data.estimate.points.map((x: { kind: string }) => x.kind)).toEqual(['SESSION_START', 'SHOP', 'SHOP']);
    expect(r.body.data.estimate.google).not.toBeNull();
    const again = await api().post(`${base(p, s)}/estimated-route`).set(as('OPS')).send({ siteIds: shops });
    expect(again.body.data).toMatchObject({ cached: true });
    expect(again.body.data.estimate.google).toBeNull();
    const other = await makeProject(1, 'IN_HOUSE');
    const foreign = String((await Site.findOne({ project: other }).lean())!._id);
    expect((await api().post(`${base(p, s)}/estimated-route`).set(as('OPS')).send({ siteIds: [foreign] })).status).toBe(422);
  });
});

describe('Automatic Roads match after End', () => {
  const base = (p: string, s: string) => `/api/v1/recce-review/tracking/projects/${p}/sessions/${s}`;
  const endOf = (u: string, p: string) => api().post(`/api/v1/recce/projects/${p}/lifecycle/end`).set(as(u)).send({ idempotencyKey: k(), locationUnavailable: { reason: 'TIMEOUT', attemptedAt: new Date().toISOString() } });
  async function moving() {
    const p = await makeProject(2, 'IN_HOUSE');
    await startOn('EXEC', p, 'phone-auto');
    const s = await sid('EXEC', p);
    await post('EXEC', [fix(12, [s], { lat: 9.90 }), fix(11, [s], { lat: 9.902 }), fix(10, [s], { lat: 9.904 }), fix(9, [s], { lat: 9.906 })], { deviceId: 'phone-auto' });
    return { p, s };
  }
  async function setup(calls: number[], provider?: (pts: { lat: number; lng: number }[]) => Promise<unknown>) {
    const m = await import('../src/modules/project-lifecycle/route-verify.service');
    m.resetVerifyBudgetForTests();
    m.setVerifyProvidersForTests({ roads: (provider as never) ?? (async (pts: { lat: number; lng: number }[]) => { calls.push(pts.length); return pts.flatMap((x, i) => [{ lat: x.lat, lng: x.lng, originalIndex: i }, { lat: x.lat + 0.0001, lng: x.lng, originalIndex: null }]); }) });
    return (await import('../src/modules/project-lifecycle/road-match.auto'));
  }
  it('off by default: End queues nothing and no Google call', async () => {
    envRef.GOOGLE_ROADS_MATCH = 'MOCK';
    const calls: number[] = [];
    const auto = await setup(calls);
    const { p, s } = await moving();
    expect((await endOf('EXEC', p)).status).toBe(200);
    expect((await sessionDoc(s)).autoRoadMatch).toBeUndefined();
    expect(await auto.runAutoRoadMatch()).toBe(0);
    expect(calls).toHaveLength(0);
  });
  it('End -> QUEUED (End does not wait) -> worker matches once with interpolated geometry; repeat End / repeat run = no duplicate', async () => {
    envRef.GOOGLE_ROADS_MATCH = 'MOCK'; envRef.GOOGLE_ROADS_AUTO_MATCH = true;
    const calls: number[] = [];
    const auto = await setup(calls);
    const { p, s } = await moving();
    expect((await endOf('EXEC', p)).status).toBe(200);
    expect((await sessionDoc(s)).autoRoadMatch).toMatchObject({ state: 'QUEUED', trigger: 'END' });
    expect(calls).toHaveLength(0); // the End answer never waited for the provider
    expect(await auto.queueAutoRoadMatch(s)).toBe(false); // already queued
    expect(await auto.runAutoRoadMatch()).toBe(1);
    expect(calls).toHaveLength(1);
    const d = (await sessionDoc(s)).autoRoadMatch!;
    expect(d).toMatchObject({ state: 'COMPLETED', attempts: 0, requests: 1 });
    expect(+d.nextAt!).toBeGreaterThan(Date.now()); // re-check later for late offline readings
    expect(await auto.runAutoRoadMatch()).toBe(0);
    const v = await api().get(`${base(p, s)}/verification`).set(as('CS'));
    expect(v.status).toBe(200);
    expect(v.body.data.autoMatch.state).toBe('COMPLETED');
    expect(v.body.data.roadMatch.segments[0].interpolated).toBeGreaterThan(0);
    // re-check with the same input = stored answer, no new request
    const { ProjectWorkSession } = await models();
    await ProjectWorkSession.updateOne({ _id: s }, { $set: { 'autoRoadMatch.nextAt': new Date(Date.now() - 1000) } });
    expect(await auto.runAutoRoadMatch()).toBe(1);
    expect(calls).toHaveLength(1);
    const { RoadMatch } = await import('../src/modules/project-lifecycle/tracking-evidence.model');
    expect(await RoadMatch.countDocuments({ session: new Types.ObjectId(s) })).toBe(1);
  });
  it('Force End also queues; CS cannot recompute; OPS can', async () => {
    envRef.GOOGLE_ROADS_MATCH = 'MOCK'; envRef.GOOGLE_ROADS_AUTO_MATCH = true;
    await setup([]);
    const { p, s } = await moving();
    expect((await api().post(`${base(p, s)}/force-end`).set(as('OPS')).send({ reason: 'left phone at office', confirm: true })).status).toBe(200);
    expect((await sessionDoc(s)).autoRoadMatch).toMatchObject({ state: 'QUEUED', trigger: 'FORCE_END' });
    expect((await api().post(`${base(p, s)}/road-match`).set(as('CS')).send({})).status).toBe(403);
    expect((await api().post(`${base(p, s)}/road-match`).set(as('OPS')).send({})).status).toBe(200);
  });
  it('budget reached -> BUDGET_DEFERRED to the next UTC day; provider failure -> RETRY_PENDING with backoff', async () => {
    envRef.GOOGLE_ROADS_MATCH = 'MOCK'; envRef.GOOGLE_ROADS_AUTO_MATCH = true; envRef.GOOGLE_ROADS_DAILY_REQUESTS = 0;
    const auto = await setup([]);
    const a = await moving();
    await endOf('EXEC', a.p);
    await auto.runAutoRoadMatch();
    const d = (await sessionDoc(a.s)).autoRoadMatch!;
    expect(d.state).toBe('BUDGET_DEFERRED');
    expect(new Date(d.nextAt!).getUTCHours()).toBe(0);
    envRef.GOOGLE_ROADS_DAILY_REQUESTS = 200;
    const { VerifyServiceError } = await import('../src/modules/project-lifecycle/route-verify.service');
    await setup([], async () => { throw new VerifyServiceError('x', 'SERVICE_REJECTED'); });
    const b = await moving();
    await endOf('EXEC', b.p);
    await auto.runAutoRoadMatch();
    expect((await sessionDoc(b.s)).autoRoadMatch).toMatchObject({ state: 'RETRY_PENDING', attempts: 1 });
    (await import('../src/modules/project-lifecycle/route-verify.service')).setVerifyProvidersForTests({ roads: null });
  });
  async function twoSegments() {
    const p = await makeProject(2, 'IN_HOUSE');
    await startOn('EXEC', p, 'phone-auto');
    const s = await sid('EXEC', p);
    // two moving stretches separated by a 34-minute gap (> 30 min v1 gap rule) = two Roads segments
    await post('EXEC', [fix(58, [s], { lat: 9.90 }), fix(57, [s], { lat: 9.902 }), fix(56, [s], { lat: 9.904 }), fix(22, [s], { lat: 9.92 }), fix(21, [s], { lat: 9.922 }), fix(20, [s], { lat: 9.924 })], { deviceId: 'phone-auto' });
    return { p, s };
  }
  it('Fix 1: PARTIAL after the daily limit -> next UTC day re-sends ONLY the failed segment; matched ones never re-sent; then cached', async () => {
    envRef.GOOGLE_ROADS_MATCH = 'MOCK'; envRef.GOOGLE_ROADS_AUTO_MATCH = true; envRef.GOOGLE_ROADS_DAILY_REQUESTS = 1;
    const calls: number[] = [];
    const auto = await setup(calls);
    const { p, s } = await twoSegments();
    await endOf('EXEC', p);
    await auto.runAutoRoadMatch();
    expect(calls).toHaveLength(1); // budget 1: first segment only
    const d1 = (await sessionDoc(s)).autoRoadMatch!;
    expect(d1).toMatchObject({ state: 'BUDGET_DEFERRED', lastStatus: 'PARTIAL', lastError: 'DAILY_BUDGET_REACHED' });
    const { RoadMatch } = await import('../src/modules/project-lifecycle/tracking-evidence.model');
    const m1 = (await RoadMatch.findOne({ session: new Types.ObjectId(s) }).lean())!;
    expect(m1.status).toBe('PARTIAL');
    expect(m1.segments.map((x) => x.error)).toEqual([null, 'DAILY_BUDGET_REACHED']);
    // next UTC day: new budget counter
    const m = await import('../src/modules/project-lifecycle/route-verify.service');
    m.resetVerifyBudgetForTests(); envRef.GOOGLE_ROADS_DAILY_REQUESTS = 200;
    const { ProjectWorkSession } = await models();
    await ProjectWorkSession.updateOne({ _id: s }, { $set: { 'autoRoadMatch.nextAt': new Date(Date.now() - 1000) } });
    await auto.runAutoRoadMatch();
    expect(calls).toHaveLength(2); // exactly ONE more provider request: only the failed segment
    expect((await sessionDoc(s)).autoRoadMatch!.state).toBe('COMPLETED');
    const m2 = (await RoadMatch.findOne({ session: new Types.ObjectId(s) }).lean())!;
    expect(m2.status).toBe('COMPLETED');
    expect(String(m2._id)).toBe(String(m1._id)); // same record, same input / version
    expect(m2.requests).toBe(2);
    expect(JSON.stringify(m2.segments[0]!.points)).toBe(JSON.stringify(m1.segments[0]!.points)); // matched segment untouched
    expect(await RoadMatch.countDocuments({ session: new Types.ObjectId(s) })).toBe(1);
    // OPS Recompute on a complete record = cached, no request
    const r = await api().post(`${base(p, s)}/road-match`).set(as('OPS')).send({});
    expect(r.body.data.cached).toBe(true);
    expect(calls).toHaveLength(2);
  });
  it('Fix 1: OPS Recompute retries only the recoverable failed segment; a refused (non-recoverable) failure stays cached', async () => {
    envRef.GOOGLE_ROADS_MATCH = 'MOCK';
    const m = await import('../src/modules/project-lifecycle/route-verify.service');
    m.resetVerifyBudgetForTests();
    let n = 0; const calls: number[] = [];
    m.setVerifyProvidersForTests({ roads: async (pts) => { calls.push(pts.length); if (++n === 2 || n === 3) throw new m.VerifyServiceError('down', 'SERVICE_UNAVAILABLE'); return pts.map((x, i) => ({ lat: x.lat, lng: x.lng, originalIndex: i })); } });
    const { p, s } = await twoSegments();
    await endOf('EXEC', p);
    const first = await api().post(`${base(p, s)}/road-match`).set(as('OPS')).send({});
    expect(first.body.data).toMatchObject({ status: 'PARTIAL', retry: 'TRANSIENT' });
    const before = calls.length; // 1 ok + 2 tries of the failing segment (one repeat for 503)
    expect((await api().post(`${base(p, s)}/road-match`).set(as('CS')).send({})).status).toBe(403);
    const again = await api().post(`${base(p, s)}/road-match`).set(as('OPS')).send({});
    expect(again.body.data).toMatchObject({ status: 'COMPLETED', cached: false });
    expect(calls.length - before).toBe(1); // only the failed segment was sent
    // non-recoverable failure: PARTIAL stays cached
    m.resetVerifyBudgetForTests();
    m.setVerifyProvidersForTests({ roads: async (pts) => { calls.push(pts.length); if (calls.length % 2 === 0) throw new m.VerifyServiceError('no', 'SERVICE_REJECTED'); return pts.map((x, i) => ({ lat: x.lat, lng: x.lng, originalIndex: i })); } });
    const b = await twoSegments();
    await endOf('EXEC', b.p);
    calls.length = 0;
    const r1 = await api().post(`${base(b.p, b.s)}/road-match`).set(as('OPS')).send({});
    expect(r1.body.data).toMatchObject({ status: 'PARTIAL', retry: null });
    const c = calls.length;
    expect((await api().post(`${base(b.p, b.s)}/road-match`).set(as('OPS')).send({})).body.data.cached).toBe(true);
    expect(calls.length).toBe(c);
    m.setVerifyProvidersForTests({ roads: null });
  });
  it('Fix 2: Complete & End and Auto End queue; repeated End and End + Force End together = one queue, one RoadMatch', async () => {
    envRef.GOOGLE_ROADS_MATCH = 'MOCK'; envRef.GOOGLE_ROADS_AUTO_MATCH = true;
    const calls: number[] = [];
    const auto = await setup(calls);
    const { RecceSubmission } = await import('../src/modules/recce-review/recceReview.model');
    const { Site } = await import('../src/modules/sites/site.model');
    // Complete & End (all assigned shops submitted; the server's own completion check runs)
    const a = await moving();
    for (const site of await Site.find({ project: a.p }).lean()) await RecceSubmission.updateOne({ site: site._id }, { $set: { project: site.project, site: site._id, assignee: uid.EXEC, channel: site.channel, status: 'SUBMITTED' } }, { upsert: true });
    const ce = await api().post(`/api/v1/recce/projects/${a.p}/lifecycle/complete-end`).set(as('EXEC')).send({ idempotencyKey: k(), locationUnavailable: { reason: 'TIMEOUT', attemptedAt: new Date().toISOString() } });
    expect(ce.status).toBe(200);
    expect((await sessionDoc(a.s)).autoRoadMatch).toMatchObject({ state: 'QUEUED', trigger: 'COMPLETE_END' });
    // Auto End (same service the 21:30 automation uses)
    const b = await moving();
    const { autoEndSession } = await import('../src/modules/project-lifecycle/automation.service');
    await autoEndSession(new Types.ObjectId(b.s), new Date(Date.now() - 60_000), new Date(), 'exec-test', new Date().toISOString().slice(0, 10));
    expect((await sessionDoc(b.s)).autoRoadMatch).toMatchObject({ state: 'QUEUED', trigger: 'AUTO_END' });
    // repeated End (same key) and End + Force End at the same moment
    const c = await moving();
    const key = k();
    const body = { idempotencyKey: key, locationUnavailable: { reason: 'TIMEOUT', attemptedAt: new Date().toISOString() } };
    const [e1, f1] = await Promise.all([
      api().post(`/api/v1/recce/projects/${c.p}/lifecycle/end`).set(as('EXEC')).send(body),
      api().post(`${base(c.p, c.s)}/force-end`).set(as('OPS')).send({ reason: 'same moment test', confirm: true }),
    ]);
    expect([e1.status, f1.status].filter((x) => x === 200).length).toBeGreaterThanOrEqual(1);
    await api().post(`/api/v1/recce/projects/${c.p}/lifecycle/end`).set(as('EXEC')).send(body);
    const q = (await sessionDoc(c.s)).autoRoadMatch!;
    expect(q.state).toBe('QUEUED');
    expect(['END', 'FORCE_END']).toContain(q.trigger);
    const { queueAutoRoadMatch } = auto;
    expect(await queueAutoRoadMatch(c.s)).toBe(false);
    await Promise.all([auto.runAutoRoadMatch(), auto.runAutoRoadMatch(), auto.runAutoRoadMatch()]);
    const { RoadMatch } = await import('../src/modules/project-lifecycle/tracking-evidence.model');
    for (const x of [a.s, b.s, c.s]) expect(await RoadMatch.countDocuments({ session: new Types.ObjectId(x) })).toBe(1);
    expect(calls).toHaveLength(3); // one request per session, never twice
  });
  it('Fix 3: route-match events carry ids + state + time only', async () => {
    envRef.GOOGLE_ROADS_MATCH = 'MOCK'; envRef.GOOGLE_ROADS_AUTO_MATCH = true;
    const auto = await setup([]);
    const { p, s } = await moving();
    await endOf('EXEC', p);
    await auto.runAutoRoadMatch();
    const ev = emits.filter((e) => e.event === 'tracking:route-match' && e.payload.sessionId === s);
    expect(ev.map((e) => e.payload.state)).toEqual(['QUEUED', 'PROCESSING', 'COMPLETED']);
    for (const e of ev) {
      expect(e.room).toContain(p);
      expect(Object.keys(e.payload).sort()).toEqual(['at', 'projectId', 'sessionId', 'state', 'v']);
    }
  });
  it('Fix 4: a completed match whose record expired answers expired:true; recorded GPS still answered; no automatic rematch', async () => {
    envRef.GOOGLE_ROADS_MATCH = 'MOCK'; envRef.GOOGLE_ROADS_AUTO_MATCH = true;
    const calls: number[] = [];
    const auto = await setup(calls);
    const { p, s } = await moving();
    await endOf('EXEC', p);
    await auto.runAutoRoadMatch();
    const { RoadMatch } = await import('../src/modules/project-lifecycle/tracking-evidence.model');
    await RoadMatch.deleteMany({ session: new Types.ObjectId(s) }); // what the 30-day TTL index does
    const v = (await api().get(`${base(p, s)}/verification`).set(as('CS'))).body.data;
    expect(v.roadMatch).toBeNull();
    expect(v.autoMatch).toMatchObject({ state: 'COMPLETED', expired: true });
    expect(v.raw.total).toBeGreaterThan(0);
    expect(await auto.runAutoRoadMatch()).toBe(0);
    expect(calls).toHaveLength(1);
  });
  it('next state rules (pure)', async () => {
    const { nextAfter } = await import('../src/modules/project-lifecycle/road-match.auto');
    const now = new Date('2026-12-29T10:00:00Z'); const endedAt = new Date('2026-12-29T09:00:00Z');
    expect(nextAfter({ error: 'NOT_ENOUGH_POINTS' }, { attempts: 0, endedAt, now }).state).toBe('NO_MOVEMENT');
    expect(nextAfter({ error: 'TIMEOUT' }, { attempts: 4, endedAt, now })).toMatchObject({ state: 'FAILED', nextAt: null });
    expect(nextAfter({ status: 'PARTIAL' }, { attempts: 0, endedAt: new Date('2026-12-20T00:00:00Z'), now })).toMatchObject({ state: 'PARTIAL', nextAt: null });
    expect(nextAfter({ status: 'DISABLED' }, { attempts: 0, endedAt, now }).state).toBe('DISABLED');
  });
});

describe('Phase 2: credential change while a session runs', () => {
  it('logout with the revoked refresh token after a credential change keeps the tracking grant of the running session', async () => {
    const { User } = await import('../src/modules/users/user.model');
    const { hashPassword } = await import('../src/modules/auth/auth.service');
    const u = await User.create({ name: 'EXEC3', email: 'exec3@t.com', role: 'RECCE_EXECUTIVE', passwordHash: await hashPassword('Passw0rd!x') });
    uid.EXEC3 = String(u._id);
    const login = await api().post('/api/v1/auth/login').send({ email: 'exec3@t.com', password: 'Passw0rd!x', platform: 'mobile' });
    tokens.EXEC3 = login.body.data.accessToken;
    const refresh = login.body.data.refreshToken as string;
    expect(refresh).toBeTruthy();
    const p = await makeProject(1, 'IN_HOUSE', 'EXEC3');
    await startOn('EXEC3', p, 'phone-mpin');
    const s = await sid('EXEC3', p);
    const t = await grantOf('EXEC3', 'phone-mpin');
    expect((await api().post('/api/v1/users/me/change-credential').set(as('EXEC3')).send({ currentSecret: 'Passw0rd!x', authMethod: 'PASSWORD', password: 'N3wPassw0rd!y' })).status).toBe(200);
    // The old app logged out right after the change with its (now revoked) refresh token.
    await api().post('/api/v1/auth/logout').set(as('EXEC3')).send({ refreshToken: refresh });
    expect((await dev(t, { fixes: [fix(1, [s])] })).status).toBe(200); // still uploading
    // A normal sign out with a valid token is still refused while the session runs (guard unchanged).
    const again = await api().post('/api/v1/auth/login').send({ email: 'exec3@t.com', password: 'N3wPassw0rd!y', platform: 'mobile' });
    const out = await api().post('/api/v1/auth/logout').set({ Authorization: `Bearer ${again.body.data.accessToken}` }).send({ refreshToken: again.body.data.refreshToken });
    expect(out.status).toBe(409);
  });
});
