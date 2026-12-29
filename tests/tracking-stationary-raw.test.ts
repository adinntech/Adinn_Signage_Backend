import { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import type { Express } from 'express';
import { trackingConfigOf } from '../src/modules/project-lifecycle/tracking-config';

/**
 * Config v4: raw 10-second stationary readings, stop episodes and the exact 25 m rule. Real HTTP + in-memory MongoDB (setup copied from
 * tracking-stationary-checkpoints.test.ts). Simulated readings: no real phone, no real GPS.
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
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'signage-raw-'));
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

/** Config v4 session of [person] that began [hours] ago (test data only). */
async function v4Session(device: string, person = 'EXEC', hours = 3, client = 4) {
  envRef.TRACKING_CAPTURE_MODE = 'MOTION';
  envRef.TRACKING_CONFIG_VERSION = '4';
  const p = await makeProject(1, 'IN_HOUSE', person);
  await startV(person, p, device, client);
  const s = (await life(person, p)).body.data.activeSession.id as string;
  const { ProjectWorkSession } = await import('../src/modules/project-lifecycle/lifecycle.model');
  const back = ago(hours * 60);
  await ProjectWorkSession.updateOne({ _id: s }, { $set: { startedAt: back, 'tracking.lastFixAt': back } });
  return { p, s, t: await grantOf(person, device) };
}
/** Reading [n] of a stop that began [epAgo] minutes ago: one every 10 s, a few metres of drift. */
const obs = (ep: string, epAgo: number, n: number, sessionIds: string[], extra: Record<string, unknown> = {}) => ({
  eventId: `raw-${ep}-${n}`, episodeId: ep, episodeSeq: n, state: 'STATIONARY', capturedAt: new Date(+ago(epAgo) + n * 10_000).toISOString(),
  lat: 9.9 + (n % 5) * 0.00002, lng: 78.1, accuracy: 12, provider: 'gps', configVersion: 4, sessionIds, ...extra,
});
const cp = (ep: string, epAgo: number, n: number, sessionIds: string[], extra: Record<string, unknown> = {}) => {
  const at = new Date(+ago(epAgo) + n * 600_000);
  return { eventId: `cp-${ep}-${n}`, episodeId: ep, checkpointSeq: n, scheduledAt: at.toISOString(), status: 'CAPTURED', capturedAt: new Date(+at + 5000).toISOString(), lat: 9.9, lng: 78.1, accuracy: 12, provider: 'gps', configVersion: 4, rawCount: n * 60, sessionIds, ...extra };
};
const send = (t: string, device: string, body: object) => dev(t, { deviceId: device, fixes: [], ...body });
const overall = async (p: string, s: string) => (await api().get(`/api/v1/recce-review/tracking/projects/${p}/overall-route`).set(as('OPS'))).body.data.sessions.find((x: { id: string }) => x.id === s);
const end = (u: string, p: string) => api().post(`/api/v1/recce/projects/${p}/lifecycle/end`).set(as(u)).send({ idempotencyKey: k(), gps: GPS });

describe('config v4', () => {
  it('is exactly 25 m with 10 s readings; v3 keeps its 10 m margin', () => {
    expect(trackingConfigOf(4)).toMatchObject({ version: 4, movingGpsIntervalS: 10, stationarySampleS: 10, movementThresholdM: 25, departureMarginM: 0, stationaryRadiusM: 25, stationaryReevaluationS: 120, heartbeatS: 300, gapMinutes: 5 });
    expect(trackingConfigOf(3)).toMatchObject({ version: 3, stationarySampleS: 30, departureMarginM: 10, movementEvaluationS: 30 });
  });

  it('an app that only knows v3 gets v3 from a v4 server, and a running session keeps its version', async () => {
    const { p, s, t } = await v4Session('raw-old', 'EXEC2', 1, 3);
    expect((await sessionDoc(s)).trackingConfigVersion).toBe(3);
    const g = await api().post('/api/v1/recce/tracking/grant').set(as('EXEC2')).send({ deviceId: 'raw-old' });
    expect(g.body.data.trackingConfigVersion).toBe(3);
    const t2 = g.body.data.token as string;
    expect(t).not.toBe(t2);
    const r = await send(t2, 'raw-old', { stationaryObservations: [obs('ep-old', 30, 1, [s])] });
    expect(r.body.data.stationaryObservations.rejected[0].reason).toBe('CONFIG_VERSION');
    expect((await overall(p, s)).stationaryEpisodes).toEqual([]);
    await end('EXEC2', p);
  });
});

describe('raw stationary readings (config v4)', () => {
  it('two hours at a shop: 12 checkpoints first, 720 readings after leaving, no travel distance', async () => {
    const { p, s, t } = await v4Session('raw-2h');
    const cps = Array.from({ length: 12 }, (_, i) => cp('ep-2h', 125, i + 1, [s]));
    const r1 = await send(t, 'raw-2h', { stationaryCheckpoints: cps });
    expect(r1.body.data.stationaryRawUpload).toBe(true);
    expect(r1.body.data.stationaryCheckpoints.accepted).toHaveLength(12);
    let row = await overall(p, s);
    expect(row.stationaryEpisodes).toHaveLength(1);
    expect(row.stationaryEpisodes[0]).toMatchObject({ state: 'ACTIVE_STATIONARY', sync: 'ON_PHONE', rawReported: 720, rawReceived: 0, rawPending: 720, checkpoints: 12, checkpointsCaptured: 12, endedAt: null, radiusM: 25 });

    // The person leaves: the summary arrives first, half of the readings are still on the phone.
    const to = new Date(+ago(125) + 7_200_000);
    await send(t, 'raw-2h', { stationarySummaries: [{ eventId: 'sum-ep-2h', from: ago(125).toISOString(), to: to.toISOString(), observations: 720, usableObservations: 720, anchor: { lat: 9.9, lng: 78.1, accuracy: 12, capturedAt: new Date(+ago(125) + 10_000).toISOString() }, endReason: 'DEPARTED', configVersion: 4, episodeId: 'ep-2h', rawCount: 720, sessionIds: [s] }] });
    const all = Array.from({ length: 720 }, (_, i) => obs('ep-2h', 125, i + 1, [s]));
    for (let i = 0; i < 360; i += 90) expect((await send(t, 'raw-2h', { stationaryObservations: all.slice(i, i + 90) })).body.data.stationaryObservations.accepted).toHaveLength(90);
    row = await overall(p, s);
    expect(row.stationaryEpisodes[0]).toMatchObject({ state: 'ENDED', sync: 'PENDING_SYNC', rawReceived: 360, rawPending: 360, endReason: 'DEPARTED' });
    for (let i = 360; i < 720; i += 90) await send(t, 'raw-2h', { stationaryObservations: all.slice(i, i + 90) });
    row = await overall(p, s);
    expect(row.stationaryEpisodes[0]).toMatchObject({ state: 'ENDED', sync: 'SYNCED', rawReceived: 720, rawPending: 0 });
    // Evidence only: no route point, no distance.
    expect(row.acceptedPoints).toBe(1);
    expect(row.distanceM).toBe(0);

    const url = `/api/v1/recce-review/tracking/projects/${p}/sessions/${s}/stationary-episodes/ep-2h/observations`;
    const page = await api().get(`${url}?page=8&limit=100`).set(as('OPS'));
    expect(page.body.data).toMatchObject({ total: 720, page: 8 });
    expect(page.body.data.items.map((x: { seq: number }) => x.seq)).toEqual(Array.from({ length: 20 }, (_, i) => 701 + i));
    expect((await api().get(url).set(as('CS'))).status).toBe(403);
    expect((await api().get(url).set(as('EXEC'))).status).toBe(403);
    expect((await api().get(url)).status).toBe(401);
    await end('EXEC', p);
  });

  it('a service restart inside a stop is not an end: one episode, earliest start, the last summary closes it', async () => {
    const { p, s, t } = await v4Session('raw-restart', 'EXEC', 2);
    const sum = (n: number, from: number, to: number, endReason: string, rawCount: number) => ({ eventId: `sum-ep-r-${n}`, from: ago(from).toISOString(), to: ago(to).toISOString(), observations: 6, usableObservations: 6, anchor: { lat: 9.9, lng: 78.1, accuracy: 12, capturedAt: ago(from).toISOString() }, endReason, configVersion: 4, episodeId: 'ep-r', rawCount, sessionIds: [s] });
    await send(t, 'raw-restart', { stationarySummaries: [sum(1, 60, 40, 'SERVICE_STOPPED', 6)] });
    let row = await overall(p, s);
    expect(row.stationaryEpisodes).toHaveLength(1);
    expect(row.stationaryEpisodes[0]).toMatchObject({ endedAt: null, rawReported: 6 });
    expect(row.stationaryEpisodes[0].state).not.toBe('ENDED');
    await send(t, 'raw-restart', { stationarySummaries: [sum(2, 38, 20, 'DEPARTED', 12)] });
    row = await overall(p, s);
    expect(row.stationaryEpisodes).toHaveLength(1);
    expect(row.stationaryEpisodes[0]).toMatchObject({ state: 'ENDED', endReason: 'DEPARTED', rawReported: 12, rawPending: 12, sync: 'PENDING_SYNC' });
    expect(Math.abs(Date.parse(row.stationaryEpisodes[0].startedAt) - +ago(60))).toBeLessThan(60_000);
    await end('EXEC', p);
  });

  it('a batch that arrives after End is accepted by capture time; a repeat stores nothing twice', async () => {
    const { p, s, t } = await v4Session('raw-late', 'EXEC', 2);
    await end('EXEC', p);
    const list = [1, 2, 3].map((n) => obs('ep-late', 60, n, [s]));
    expect((await send(t, 'raw-late', { stationaryObservations: list })).body.data.stationaryObservations.accepted).toHaveLength(3);
    const both = await Promise.all([send(t, 'raw-late', { stationaryObservations: list }), send(t, 'raw-late', { stationaryObservations: list })]);
    for (const b of both) expect(b.body.data.stationaryObservations.duplicate).toHaveLength(3);
    const { StationaryObservation } = await import('../src/modules/project-lifecycle/tracking-evidence.model');
    expect(await StationaryObservation.countDocuments({ episodeId: 'ep-late' })).toBe(3);
  });

  it('refuses wrong session, reading before Start, future time, poor accuracy, 0,0 and a taken position', async () => {
    const { p, s, t } = await v4Session('raw-bad', 'EXEC', 1);
    const why = async (o: object, token = t, device = 'raw-bad') => (await send(token, device, { stationaryObservations: [o] })).body.data.stationaryObservations.rejected[0]?.reason;
    expect(await why(obs('ep-x', 30, 1, [s]), await grantOf('EXEC2', 'raw-other'), 'raw-other')).toBe('NO_VALID_SESSION');
    expect(await why(obs('ep-x', 90, 1, [s]))).toBe('NO_VALID_SESSION');
    expect(await why(obs('ep-x', 30, 1, [s], { capturedAt: new Date(Date.now() + 3_600_000).toISOString() }))).toBe('FUTURE_TIMESTAMP');
    expect(await why(obs('ep-x', 30, 1, [s], { accuracy: 80 }))).toBe('POOR_ACCURACY');
    expect(await why(obs('ep-x', 30, 1, [s], { lat: 0, lng: 0 }))).toBe('INVALID_COORDINATES');
    expect(await why(obs('ep-x', 30, 1, [s]))).toBeUndefined();
    expect(await why(obs('ep-x', 30, 1, [s], { eventId: 'raw-ep-x-other' }))).toBe('BAD_SEQUENCE');
    expect((await send(t, 'raw-bad', { stationaryObservations: [{ ...obs('ep-x', 30, 2, [s]), episodeSeq: undefined }] })).status).toBe(422);
    // A missing number stays visible as pending / not received (position 3 arrived, 2 did not).
    await send(t, 'raw-bad', { stationaryObservations: [obs('ep-x', 30, 3, [s])], stationaryCheckpoints: [cp('ep-x', 30, 1, [s], { rawCount: 3 })] });
    expect((await overall(p, s)).stationaryEpisodes[0]).toMatchObject({ rawReported: 3, rawReceived: 2, rawPending: 1 });
    await end('EXEC', p);
  });

  it('weak GPS and location off are shown apart from the sync state; STAY_UPDATE adds no distance', async () => {
    const { p, s, t } = await v4Session('raw-state', 'EXEC', 1);
    const pend = { eventId: 'cp-ep-w-1p', episodeId: 'ep-w', checkpointSeq: 1, scheduledAt: new Date(+ago(30) + 600_000).toISOString(), status: 'PENDING', reason: 'GPS_WEAK', configVersion: 4, rawCount: 5, sessionIds: [s] };
    await send(t, 'raw-state', { stationaryCheckpoints: [pend] });
    expect((await overall(p, s)).stationaryEpisodes[0]).toMatchObject({ state: 'GPS_WEAK', sync: 'ON_PHONE', rawPending: 5, checkpoints: 1, checkpointsCaptured: 0 });
    await send(t, 'raw-state', { faults: [{ eventId: 'fault-gps-off-1', at: ago(5).toISOString(), reason: 'GPS_DISABLED', sessionIds: [s] }] });
    expect((await overall(p, s)).stationaryEpisodes[0].state).toBe('LOCATION_BLOCKED');
    const before = (await overall(p, s)).distanceM;
    await dev(t, { deviceId: 'raw-state', fixes: [{ ...fix(20, [s]), lat: 9.9002, lng: 78.1, captureReason: 'STAY_UPDATE' }, { ...fix(18, [s]), lat: 9.9, lng: 78.1002, captureReason: 'STAY_UPDATE' }] });
    expect((await overall(p, s)).distanceM).toBe(before);
    await end('EXEC', p);
  });
});
