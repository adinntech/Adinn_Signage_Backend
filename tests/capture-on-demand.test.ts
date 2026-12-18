import { Types } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import type { Express } from 'express';

let mongod: MongoMemoryServer;
let app: Express;
let disconnectDb: () => Promise<unknown>;
let root: string;
const tokens: Record<string, string> = {};
const uid: Record<string, string> = {};
const as = (r: string) => ({ Authorization: `Bearer ${tokens[r]}` });
const api = () => request(app);
const vendor: Record<string, string> = {};
let clientId = '';
let counter = 0;
const contact = { name: 'Suresh Kumar', email: 'suresh@client.example', phone: '9876543210' };

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'signage-lifecycle-'));
  process.env.NODE_ENV = 'test';
  process.env.SHOP_CONTACT_VERIFICATION = 'false';
  process.env.PROJECT_LIFECYCLE = 'true'; // the test config switches it off for the older suites
  process.env.MONGODB_URI = mongod.getUri();
  process.env.JWT_ACCESS_SECRET = 'test-secret-test-secret-test-secret-123';
  process.env.STORAGE_TYPE = 'local';
  process.env.LOCAL_UPLOAD_PATH = root;
  process.env.ROUTING_URL = '';
  process.env.GEOCODER_URL = '';
  const db = await import('../src/config/db');
  disconnectDb = db.disconnectDb;
  await db.connectDb();
  const { User } = await import('../src/modules/users/user.model');
  const { hashPassword } = await import('../src/modules/auth/auth.service');
  app = (await import('../src/app')).createApp();
  for (const [key, role] of [['BD', 'BD'], ['OPS', 'OPERATIONS'], ['EXEC', 'RECCE_EXECUTIVE'], ['EXEC2', 'RECCE_EXECUTIVE'], ['FIN', 'FINANCE'], ['ADMIN', 'SUPER_ADMIN'], ['COORD', 'RECCE_COORDINATOR'], ['CS', 'CLIENT_SERVICING'], ['VEND', 'VENDOR']] as const) {
    const u = await User.create({ name: key, email: `${key.toLowerCase()}@t.com`, role, passwordHash: await hashPassword('Passw0rd!x') });
    uid[key] = String(u._id);
    tokens[key] = (await api().post('/api/v1/auth/login').send({ email: `${key.toLowerCase()}@t.com`, password: 'Passw0rd!x' })).body.data.accessToken;
  }
  clientId = (await api().post('/api/v1/clients').set(as('BD')).send({ name: 'Life Client', code: 'LIF' })).body.data._id;
  const v = (await api().post('/api/v1/vendors').set(as('OPS')).send({ name: 'Madurai Signs', type: 'ORGANIZATION', contactPerson: 'Contact', gstin: '33ABCDE1234F1Z5', mobile: '9000000011', district: 'Madurai' })).body.data._id;
  await api().put(`/api/v1/vendors/${v}/kyc`).set(as('OPS')).send({ pan: true, gst: true, bank: true, address: true });
  await api().post(`/api/v1/vendors/${v}/status`).set(as('OPS')).send({ status: 'ACTIVE' });
  vendor.A = v;
}, 120_000);
afterAll(async () => {
  await disconnectDb();
  await mongod.stop();
  fs.rmSync(root, { recursive: true, force: true });
});


const GPS = { lat: 9.9, lng: 78.1, accuracy: 12 };
let seq = 0;
const k = () => `lifecycle-key-${Date.now()}-${++seq}`;

async function makeProject(n: number, channel: 'IN_HOUSE' | 'VENDOR', person = 'EXEC', unassigned = 0) {
  counter++;
  const projectId = (await api().post('/api/v1/projects').set(as('BD')).send({ clientId, campaign: `Life ${counter}`, status: 'DRAFT', requirementType: 'SHOP_DETAILS', expectedShops: Math.max(n, 1), startDate: '2026-11-01', targetDate: '2026-12-01', district: 'Madurai', contacts: [contact] })).body.data._id as string;
  await api().post(`/api/v1/projects/${projectId}/assign`).set(as('BD')).send({ assigneeId: uid.OPS });
  const { Site } = await import('../src/modules/sites/site.model');
  const ids: string[] = [];
  for (let i = 0; i < n + unassigned; i++) {
    const base = { project: projectId, seq: i + 1, scenario: 'MEASUREMENT_REQUIRED', siteCode: `LC${counter}-S${i + 1}`, shopName: `L${counter}-${i}`, dealerName: `Dealer ${counter}-${i}`, district: 'Madurai', mobile: `9843${String(300000 + counter * 100 + i)}`, lat: 9.9, lng: 78.1 };
    const free = i >= n;
    const doc: Record<string, unknown> = channel === 'VENDOR' ? { ...base, channel, vendor: vendor.A, ...(free ? {} : { assignedTo: uid[person], assignedToAt: new Date() }) } : { ...base, channel, assignedTo: uid[person], assignedToAt: new Date() };
    const [created] = await Site.create([doc]);
    ids.push(String(created!._id));
  }
  return { projectId, ids };
}
const life = (u: string, p: string) => api().get(`/api/v1/recce/projects/${p}/lifecycle`).set(as(u));
const start = (u: string, p: string, body: Record<string, unknown> = { idempotencyKey: k(), gps: GPS }) => api().post(`/api/v1/recce/projects/${p}/lifecycle/start`).set(as(u)).send(body);
const end = (u: string, p: string, key = k()) => api().post(`/api/v1/recce/projects/${p}/lifecycle/end`).set(as(u)).send({ idempotencyKey: key });
const done = (u: string, p: string, key = k()) => api().post(`/api/v1/recce/projects/${p}/lifecycle/complete-end`).set(as(u)).send({ idempotencyKey: key });
const draft = (u: string, siteId: string) => api().put(`/api/v1/recce/shops/${siteId}/draft`).set(as(u)).send({ notes: 'note' });
/** Puts a shop straight into a recce status (test data shaping only). */

const fix = (n: number, minsAgo: number, extra: Record<string, unknown> = {}) => ({ eventId: `ev-${Date.now()}-${n}-${Math.random().toString(36).slice(2, 8)}`, capturedAt: new Date(Date.now() - minsAgo * 60_000).toISOString(), lat: 9.9 + n * 0.001, lng: 78.1, accuracy: 15, source: 'PERIODIC', sessionIds: [] as string[], ...extra });
const post = (u: string, fixes: unknown[], faults: unknown[] = []) => api().post('/api/v1/recce/tracking/fixes').set(as(u)).send({ fixes, faults });
const sid = async (u: string, p: string) => (await life(u, p)).body.data.activeSession.id as string;

const base = (p: string, s: string) => `/api/v1/recce-review/tracking/projects/${p}/sessions/${s}/capture-requests`;
const ask = (u: string, p: string, s: string) => api().post(base(p, s)).set(as(u));
const latest = (u: string, p: string, s: string) => api().get(`${base(p, s)}/latest`).set(as(u));
async function grantOf(u: string, deviceId = 'phone-A') {
  return (await api().post('/api/v1/recce/tracking/grant').set(as(u)).send({ deviceId })).body.data.token as string;
}
const poll = (t: string) => api().get('/api/v1/recce/tracking/capture-requests').set({ Authorization: `Bearer ${t}` });
/** Requests of one session only (the shared test user may still hold other active sessions). */
const mine = async (t: string, session: string) => ((await poll(t)).body.data.requests as { sessionId: string }[]).filter((x) => x.sessionId === session);
const ack = (t: string, id: string, body: object) => api().post(`/api/v1/recce/tracking/capture-requests/${id}/ack`).set({ Authorization: `Bearer ${t}` }).send(body);
const dev = (t: string, body: object) => api().post('/api/v1/recce/tracking/device-fixes').set({ Authorization: `Bearer ${t}` }).send(body);
const manual = (reqId: string, sessionId: string, at = new Date(), extra: Record<string, unknown> = {}) => ({ eventId: `ondemand:${reqId}`, capturedAt: at.toISOString(), lat: 9.92, lng: 78.11, accuracy: 18, provider: 'gps', source: 'ON_DEMAND', captureRequestId: reqId, sessionIds: [sessionId], ...extra });
async function gap() { // the 30 s rate limit is the rule under test elsewhere; move the previous request back in time
  const { CaptureRequest } = await import('../src/modules/project-lifecycle/lifecycle.model');
  await CaptureRequest.updateMany({}, { $set: { requestedAt: new Date(Date.now() - 120_000), expiresAt: new Date(Date.now() - 60_000) } });
}

describe('on-demand current location', () => {
  it('request -> phone poll -> manual fix -> SYNCED; periodic data and session health untouched', async () => {
    const { projectId } = await makeProject(1, 'IN_HOUSE');
    await start('EXEC', projectId);
    const s = await sid('EXEC', projectId);
    expect((await post('EXEC', [fix(1, 0, { sessionIds: [s] })])).body.data.accepted.length).toBe(1);
    const { ProjectWorkSession, LocationFix } = await import('../src/modules/project-lifecycle/lifecycle.model');
    const before = await ProjectWorkSession.findById(s).select('tracking').lean();
    const t = await grantOf('EXEC');
    const route0 = (await api().get(`/api/v1/recce-review/tracking/projects/${projectId}/overall-route`).set(as('OPS'))).body.data.sessions[0].acceptedPoints as number;
    expect(await mine(t, s)).toEqual([]);
    const r = await ask('OPS', projectId, s);
    expect(r.status).toBe(200);
    expect(r.body.data.status).toBe('PENDING');
    const id = r.body.data.id as string;
    expect(await mine(t, s)).toHaveLength(1);
    expect((await latest('OPS', projectId, s)).body.data.request.status).toBe('DELIVERED');
    expect((await ack(t, id, { state: 'CAPTURING' })).body.data.status).toBe('CAPTURING');
    const up = await dev(t, { fixes: [manual(id, s)] });
    expect(up.body.data.accepted).toEqual([`ondemand:${id}`]);
    const l = (await latest('OPS', projectId, s)).body.data.request;
    expect(l.status).toBe('SYNCED');
    expect(l.result.accuracy).toBe(18);
    // retry = duplicate, never a second point
    expect((await dev(t, { fixes: [manual(id, s)] })).body.data.duplicate).toHaveLength(1);
    expect(await LocationFix.countDocuments({ source: 'ON_DEMAND', sessions: s })).toBe(1);
    // periodic bookkeeping unchanged: health / lastFixAt / count are exactly as before
    const after = await ProjectWorkSession.findById(s).select('tracking').lean();
    expect(JSON.stringify(after?.tracking)).toBe(JSON.stringify(before?.tracking));
    // route calculations ignore it; the map data carries it separately
    const over = (await api().get(`/api/v1/recce-review/tracking/projects/${projectId}/overall-route`).set(as('OPS'))).body.data.sessions[0];
    expect(over.acceptedPoints).toBe(route0);
    expect(over.points.every((x: { source: string }) => x.source !== 'ON_DEMAND')).toBe(true);
    expect(over.manualPoints).toHaveLength(1);
    expect(over.manualPoints[0].requestId).toBe(id);
  });

  it('rate limit, one open request, duplicate click and two Operations users', async () => {
    const { projectId } = await makeProject(1, 'IN_HOUSE');
    await start('EXEC', projectId);
    const s = await sid('EXEC', projectId);
    const [a, b] = await Promise.all([ask('OPS', projectId, s), ask('ADMIN', projectId, s)]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect((await ask('OPS', projectId, s)).body.error.code).toBe('CAPTURE_IN_PROGRESS');
    const { CaptureRequest } = await import('../src/modules/project-lifecycle/lifecycle.model');
    await CaptureRequest.updateMany({ session: s }, { $set: { status: 'FAILED', failure: 'UNKNOWN' } }); // closed, but still inside 30 s
    const limited = await ask('OPS', projectId, s);
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe('CAPTURE_RATE_LIMITED');
    await gap();
    expect((await ask('OPS', projectId, s)).status).toBe(200);
  });

  it('authorization: only Operations / Coordinator ask; field and others refused; cross-project and spoofed ids', async () => {
    const A = await makeProject(1, 'IN_HOUSE');
    const B = await makeProject(1, 'IN_HOUSE', 'EXEC2');
    await start('EXEC', A.projectId);
    await start('EXEC2', B.projectId);
    const sA = await sid('EXEC', A.projectId);
    const sB = await sid('EXEC2', B.projectId);
    for (const u of ['EXEC', 'EXEC2', 'BD', 'FIN', 'CS']) expect((await ask(u, A.projectId, sA)).status).toBe(403);
    expect((await ask('OPS', B.projectId, sA)).status).toBe(404); // session of another project
    expect((await ask('OPS', A.projectId, sB)).status).toBe(404);
    expect((await ask('OPS', A.projectId, sA)).status).toBe(200);
    expect((await api().post(base(A.projectId, sA))).status).toBe(401);
    expect((await api().get(`${base(A.projectId, sA)}/latest`).set(as('BD'))).status).toBe(403);
  });

  it('phone side: only the owner sees / answers it; foreign person, spoofed session and replays are rejected', async () => {
    const { projectId } = await makeProject(1, 'IN_HOUSE');
    const other = await makeProject(1, 'IN_HOUSE', 'EXEC2');
    await start('EXEC', projectId);
    await start('EXEC2', other.projectId);
    const s = await sid('EXEC', projectId);
    const s2 = await sid('EXEC2', other.projectId);
    const t = await grantOf('EXEC');
    const t2 = await grantOf('EXEC2', 'phone-B');
    const id = (await ask('OPS', projectId, s)).body.data.id as string;
    expect((await poll(t2)).body.data.requests).toEqual([]); // another person never receives it
    expect((await ack(t2, id, { state: 'FAILED', reason: 'UNKNOWN' })).status).toBe(404);
    const foreign = await dev(t2, { fixes: [manual(id, s2)] });
    expect(foreign.body.data.rejected[0].reason).toBe('UNKNOWN_CAPTURE_REQUEST');
    // client session id never decides: a fix naming another session is still stored on the request's own session only
    await poll(t);
    expect((await dev(t, { fixes: [manual(id, s2)] })).body.data.accepted).toHaveLength(1);
    const { LocationFix } = await import('../src/modules/project-lifecycle/lifecycle.model');
    const row = await LocationFix.findOne({ eventId: `ondemand:${id}` }).lean();
    expect(row?.sessions.map(String)).toEqual([s]);
    expect(row?.projects.map(String)).toEqual([projectId]);
    // no request id / wrong event id / invalid values
    expect((await dev(t, { fixes: [{ ...manual(id, s), captureRequestId: undefined }] })).body.data.rejected[0].reason).toBe('CAPTURE_REQUEST_REQUIRED');
    expect((await dev(t, { fixes: [manual(id, s, new Date(), { eventId: 'ondemand:zzzzzzzzzzzz' })] })).body.data.rejected[0].reason).toBe('EVENT_ID_MISMATCH');
    expect((await dev(t, { fixes: [manual(id, s, new Date(), { lat: 0, lng: 0 })] })).body.data.rejected[0].reason).toBe('INVALID_COORDINATES');
    expect((await dev(t, { fixes: [manual(id, s, new Date(), { lat: 99 })] })).status).toBe(422);
  });

  it('expiry: an expired request is never delivered; a reading taken in time but synced late is accepted; one taken after expiry is not', async () => {
    const { projectId } = await makeProject(1, 'IN_HOUSE');
    await start('EXEC', projectId);
    const s = await sid('EXEC', projectId);
    const t = await grantOf('EXEC');
    const { CaptureRequest, ProjectWorkSession } = await import('../src/modules/project-lifecycle/lifecycle.model');
    await ProjectWorkSession.updateOne({ _id: s }, { $set: { startedAt: new Date(Date.now() - 600_000) } }); // the reading below was taken while the session was running
    const id = (await ask('OPS', projectId, s)).body.data.id as string;
    const taken = new Date(Date.now() + 30_000);
    await CaptureRequest.updateOne({ _id: id }, { $set: { requestedAt: new Date(Date.now() - 200_000), expiresAt: new Date(Date.now() - 80_000) } });
    expect(await mine(t, s)).toEqual([]);
    expect((await latest('OPS', projectId, s)).body.data.request.status).toBe('EXPIRED');
    expect((await ack(t, id, { state: 'CAPTURING' })).body.data.status).toBe('EXPIRED');
    expect((await dev(t, { fixes: [manual(id, s, taken)] })).body.data.rejected[0].reason).toBe('OUTSIDE_REQUEST_WINDOW');
    // taken inside the window (3 min ago), reaches the server only now: stored with its own capture time
    const early = new Date(Date.now() - 150_000);
    expect((await dev(t, { fixes: [manual(id, s, early)] })).body.data.accepted).toHaveLength(1);
    const l = (await latest('OPS', projectId, s)).body.data.request;
    expect(l.status).toBe('SYNCED');
    expect(new Date(l.capturedAt).toISOString()).toBe(early.toISOString());
  });

  it('session ended / Force End: no new request, pending one fails with SESSION_ENDED and is not delivered', async () => {
    const { projectId } = await makeProject(1, 'IN_HOUSE');
    await start('EXEC', projectId);
    const s = await sid('EXEC', projectId);
    const t = await grantOf('EXEC');
    const id = (await ask('OPS', projectId, s)).body.data.id as string;
    const fe = await api().post(`/api/v1/recce-review/tracking/projects/${projectId}/sessions/${s}/force-end`).set(as('OPS')).send({ reason: 'stuck session', confirm: true });
    expect(fe.status).toBe(200);
    expect(await mine(t, s)).toEqual([]);
    const l = (await latest('OPS', projectId, s)).body.data.request;
    expect(l.status).toBe('FAILED');
    expect(l.reason).toBe('SESSION_ENDED');
    await gap();
    const again = await ask('OPS', projectId, s);
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('SESSION_ENDED');
    void id;
  });

  it('device failures are reported with the real reason; a failed request takes no reading; multi-project stays isolated', async () => {
    const A = await makeProject(1, 'IN_HOUSE');
    const B = await makeProject(1, 'IN_HOUSE');
    await start('EXEC', A.projectId);
    await start('EXEC', B.projectId);
    const sA = await sid('EXEC', A.projectId);
    const sB = await sid('EXEC', B.projectId);
    const t = await grantOf('EXEC');
    const id = (await ask('OPS', A.projectId, sA)).body.data.id as string;
    expect((await ack(t, id, { state: 'FAILED', reason: 'LOCATION_DISABLED' })).body.data.status).toBe('FAILED');
    const l = (await latest('OPS', A.projectId, sA)).body.data.request;
    expect([l.status, l.reason]).toEqual(['FAILED', 'LOCATION_DISABLED']);
    expect((await dev(t, { fixes: [manual(id, sA)] })).body.data.rejected[0].reason).toBe('REQUEST_FAILED');
    // project B never sees a request for A and has no manual point
    expect((await latest('OPS', B.projectId, sB)).body.data.request).toBeNull();
    await gap();
    const id2 = (await ask('OPS', A.projectId, sA)).body.data.id as string;
    await poll(t);
    await dev(t, { fixes: [manual(id2, sA)] });
    const o = (await api().get(`/api/v1/recce-review/tracking/projects/${B.projectId}/overall-route`).set(as('OPS'))).body.data.sessions[0];
    expect(o.manualPoints).toEqual([]);
    expect((await ack(t, id, { state: 'FAILED', reason: 'BOGUS' })).status).toBe(422);
  });
});
