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

import type { AddressInfo } from 'node:net';
import { io as client, type Socket } from 'socket.io-client';

let server: ReturnType<Express['listen']>;
beforeAll(async () => {
  server = app.listen(0);
  const { initConnectSocket, closeConnectSocket } = await import('../src/modules/connect/connect.hub');
  const { initTrackingSocket } = await import('../src/modules/project-lifecycle/tracking.socket');
  initTrackingSocket(initConnectSocket(server));
  closeAll = () => { closeConnectSocket(); server.close(); };
});
let closeAll = () => undefined as unknown;
afterAll(() => { closeAll(); });

const url = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}/tracking`;
const opened: Socket[] = [];
function sock(token: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const s = client(url(), { auth: { token }, transports: ['websocket'], reconnection: false, forceNew: true });
    opened.push(s);
    s.on('connect', () => resolve(s));
    s.on('connect_error', (e) => reject(e));
  });
}
const refused = (token: string) => sock(token).then(() => 'CONNECTED', (e: Error) => e.message);
afterAll(() => { for (const s of opened) s.close(); });
/** Collects events of one name. */
function collect(s: Socket, ev: string) { const got: any[] = []; s.on(ev, (m) => got.push(m)); return got; }
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(fn: () => boolean, ms = 3000) { const t = Date.now(); while (!fn()) { if (Date.now() - t > ms) throw new Error('timeout'); await wait(20); } }
const ackOf = (s: Socket, requestId: string, state: string, reason?: string) => s.emitWithAck('capture:ack', { requestId, state, ...(reason ? { reason } : {}) });
const grantOf = async (u: string, deviceId = 'phone-A') => (await api().post('/api/v1/recce/tracking/grant').set(as(u)).send({ deviceId })).body.data.token as string;
const ask = (u: string, p: string, s: string) => api().post(`/api/v1/recce-review/tracking/projects/${p}/sessions/${s}/capture-requests`).set(as(u));
const latest = async (p: string, s: string) => (await api().get(`/api/v1/recce-review/tracking/projects/${p}/sessions/${s}/capture-requests/latest`).set(as('OPS'))).body.data.request;
const dev = (t: string, body: object) => api().post('/api/v1/recce/tracking/device-fixes').set({ Authorization: `Bearer ${t}` }).send(body);
const manual = (reqId: string, sessionId: string, extra: Record<string, unknown> = {}) => ({ eventId: `ondemand:${reqId}`, capturedAt: new Date().toISOString(), lat: 9.92, lng: 78.11, accuracy: 18, provider: 'gps', source: 'ON_DEMAND', captureRequestId: reqId, sessionIds: [sessionId], captureReason: 'ON_DEMAND', ...extra });
async function startOn(person: string, p: string, deviceId = 'phone-A') { return start(person, p, { idempotencyKey: k(), gps: GPS, deviceId }); }
async function freshGap() { // the 30 s rate limit is covered in capture-on-demand; move earlier requests back in time
  const { CaptureRequest } = await import('../src/modules/project-lifecycle/lifecycle.model');
  await CaptureRequest.updateMany({}, { $set: { requestedAt: new Date(Date.now() - 120_000) } });
}

describe('ON_DEMAND hotfix: captureReason schema', () => {
  it('every supported captureReason is accepted; an unknown one is still refused (422)', async () => {
    const { projectId } = await makeProject(1, 'IN_HOUSE');
    await start('EXEC', projectId);
    const s = await sid('EXEC', projectId);
    for (const reason of ['SCHEDULED', 'REFINED', 'RESUMED', 'ON_DEMAND']) {
      const r = await post('EXEC', [fix(1, 0, { sessionIds: [s], captureReason: reason })]);
      expect(r.status).toBe(200);
      expect(r.body.data.accepted).toHaveLength(1);
    }
    expect((await post('EXEC', [fix(1, 0, { sessionIds: [s], captureReason: 'OTHER' })])).status).toBe(422);
    expect((await post('EXEC', [fix(1, 0, { sessionIds: [s] })])).body.data.accepted).toHaveLength(1); // no reason at all: as before
  });

  it('the batch the installed app sends (periodic + ON_DEMAND with captureReason ON_DEMAND) is no longer 422; a replay of a held batch creates nothing twice', async () => {
    const { projectId } = await makeProject(1, 'IN_HOUSE');
    await startOn('EXEC', projectId);
    const s = await sid('EXEC', projectId);
    const t = await grantOf('EXEC');
    const id = (await ask('OPS', projectId, s)).body.data.id as string;
    const batch = { fixes: [fix(1, 0, { sessionIds: [s], captureReason: 'SCHEDULED', provider: 'gps' }), manual(id, s)], faults: [] };
    const first = await dev(t, batch);
    expect(first.status).toBe(200);
    expect(first.body.data.accepted).toHaveLength(2);
    const { LocationFix } = await import('../src/modules/project-lifecycle/lifecycle.model');
    const count = await LocationFix.countDocuments({ sessions: s });
    // held-batch recovery = the same lines sent again: idempotent by eventId
    const again = await dev(t, batch);
    expect(again.body.data.duplicate).toHaveLength(2);
    expect(again.body.data.accepted).toHaveLength(0);
    expect(await LocationFix.countDocuments({ sessions: s })).toBe(count);
    expect((await latest(projectId, s)).status).toBe('SYNCED');
  });

  it('a recovered batch with one bad row: the good rows are stored, the bad one is refused alone with its exact reason', async () => {
    const { projectId } = await makeProject(1, 'IN_HOUSE');
    await start('EXEC', projectId);
    const s = await sid('EXEC', projectId);
    const good = fix(1, 0, { sessionIds: [s], captureReason: 'SCHEDULED' });
    const bad = fix(2, 0, { sessionIds: [s], lat: 0, lng: 0 });
    const r = await post('EXEC', [good, bad]);
    expect(r.status).toBe(200);
    expect(r.body.data.accepted).toEqual([good.eventId]);
    expect(r.body.data.rejected).toEqual([{ eventId: bad.eventId, reason: 'INVALID_COORDINATES' }]);
  });
});

describe('/tracking socket: authentication', () => {
  it('phone: missing / wrong / revoked / expired grant and no active session are refused; a valid grant with an active session connects', async () => {
    expect(await refused('')).toBe('UNAUTHORIZED');
    expect(await refused('trk_' + 'x'.repeat(43))).toBe('GRANT_REVOKED');
    expect(await refused(tokens.EXEC!)).toBe('FORBIDDEN'); // a field JWT is not an office viewer
    const tNoSession = await grantOf('EXEC2', 'phone-Z');
    const { ProjectWorkSession, TrackingGrant } = await import('../src/modules/project-lifecycle/lifecycle.model');
    await ProjectWorkSession.updateMany({ assignee: uid.EXEC2, endedAt: null }, { $set: { endedAt: new Date() } });
    expect(await refused(tNoSession)).toBe('NO_ACTIVE_SESSION');
    const { projectId } = await makeProject(1, 'IN_HOUSE');
    await start('EXEC', projectId);
    const t = await grantOf('EXEC', 'phone-auth');
    const s = await sock(t);
    expect(s.connected).toBe(true);
    const te = await grantOf('EXEC', 'phone-exp');
    await TrackingGrant.updateOne({ deviceId: 'phone-exp', revokedAt: null }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    expect(await refused(te)).toBe('GRANT_EXPIRED');
  });

  it('office: only Ops / Coordinator / CS / Admin JWTs; invalid token refused; project rooms only after the scope check', async () => {
    expect(await refused('not-a-jwt')).toBe('UNAUTHORIZED');
    for (const u of ['BD', 'FIN', 'EXEC']) expect(await refused(tokens[u]!)).toBe('FORBIDDEN');
    const { projectId } = await makeProject(1, 'IN_HOUSE'); // assigned to OPS by makeProject
    const ops = await sock(tokens.OPS!);
    expect(await ops.emitWithAck('tracking:join', projectId)).toEqual({ ok: true });
    expect(await ops.emitWithAck('tracking:join', 'nope')).toEqual({ ok: false, code: 'VALIDATION_ERROR' });
    expect(await ops.emitWithAck('tracking:join', new Types.ObjectId().toString())).toEqual({ ok: false, code: 'NOT_FOUND' });
    const coord = await sock(tokens.COORD!); // coordinator not assigned to this project
    expect(await coord.emitWithAck('tracking:join', projectId)).toEqual({ ok: false, code: 'NOT_FOUND' });
    const admin = await sock(tokens.ADMIN!);
    expect(await admin.emitWithAck('tracking:join', projectId)).toEqual({ ok: true });
  });
});

describe('/tracking socket: Current Location delivery and state machine', () => {
  it('request reaches the phones of the person only; emit is not receipt; acks move RECEIVED -> CAPTURING; upload -> SYNCED; office sees status + stored GPS only after the write', async () => {
    const { projectId } = await makeProject(1, 'IN_HOUSE');
    await startOn('EXEC', projectId, 'phone-A');
    const s = await sid('EXEC', projectId);
    const tA = await grantOf('EXEC', 'phone-A');
    const tB = await grantOf('EXEC', 'phone-B'); // the same person's other phone
    const other = await makeProject(1, 'IN_HOUSE', 'EXEC2');
    await startOn('EXEC2', other.projectId, 'phone-X');
    const tX = await grantOf('EXEC2', 'phone-X');
    const [pA, pB, pX] = await Promise.all([sock(tA), sock(tB), sock(tX)]);
    const gotA = collect(pA, 'capture:request'), gotB = collect(pB, 'capture:request'), gotX = collect(pX, 'capture:request');
    const office = await sock(tokens.OPS!);
    expect(await office.emitWithAck('tracking:join', projectId)).toEqual({ ok: true });
    const statuses = collect(office, 'tracking:capture-status'), gps = collect(office, 'tracking:gps-persisted');
    const gpsOnPhone = collect(pA, 'tracking:gps-persisted');

    const id = (await ask('OPS', projectId, s)).body.data.id as string;
    await until(() => gotA.length === 1);
    await wait(150);
    expect(gotA[0]).toMatchObject({ v: 1, id, sessionId: s });
    expect(gotB).toHaveLength(1); // every phone of the person is offered it (a reinstall changes the device id); the first ack claims it
    expect(gotX).toHaveLength(0); // another person
    expect((await latest(projectId, s)).status).toBe('PENDING'); // the emit alone proves nothing

    expect(await ackOf(pA, id, 'RECEIVED')).toMatchObject({ ok: true, status: 'RECEIVED', execute: true });
    expect(await ackOf(pA, id, 'RECEIVED')).toMatchObject({ ok: true, status: 'RECEIVED' }); // duplicate ack: no-op
    const { CaptureRequest, LocationFix } = await import('../src/modules/project-lifecycle/lifecycle.model');
    expect((await CaptureRequest.findById(id).lean())!.transitions.filter((x) => x.to === 'RECEIVED')).toHaveLength(1);
    expect(await ackOf(pB, id, 'CAPTURING')).toMatchObject({ ok: false, code: 'DEVICE_MISMATCH' });
    expect(await ackOf(pX, id, 'CAPTURING')).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    expect(await ackOf(pA, id, 'CAPTURING')).toMatchObject({ ok: true, status: 'CAPTURING' });
    expect(await ackOf(pA, id, 'RECEIVED')).toMatchObject({ ok: true, status: 'CAPTURING', execute: true }); // never backwards
    expect(await ackOf(pA, id, 'BOGUS')).toEqual({ ok: false, code: 'VALIDATION_ERROR' });
    expect(gps).toHaveLength(0); // nothing stored yet, nothing published

    const up = await dev(tA, { fixes: [manual(id, s)] });
    expect(up.body.data.accepted).toEqual([`ondemand:${id}`]);
    await until(() => gps.some((g) => g.eventId === `ondemand:${id}`));
    expect(await LocationFix.exists({ eventId: `ondemand:${id}` })).toBeTruthy();
    const g = gps.find((x) => x.eventId === `ondemand:${id}`)!;
    expect(g).toMatchObject({ v: 1, projectId, sessionIds: [s], source: 'ON_DEMAND', person: { id: uid.EXEC }, accuracy: 18, sync: 'ON_TIME' });
    // Exact key set (Phase 1 added receivedAt, motionState, accuracyClass; still no device id, token or account data).
    expect(Object.keys(g).sort()).toEqual(['accuracy', 'accuracyClass', 'capturedAt', 'eventId', 'lat', 'lng', 'motionState', 'person', 'projectId', 'quality', 'receivedAt', 'sessionIds', 'source', 'sync', 'v']);
    expect(g).toMatchObject({ accuracyClass: 'VALID', motionState: null });
    await until(() => statuses.some((x) => x.request.status === 'SYNCED'));
    expect(statuses.map((x) => x.request.status)).toEqual(['PENDING', 'RECEIVED', 'CAPTURING', 'SYNCED']);
    expect(gpsOnPhone).toHaveLength(0); // a phone never receives GPS
    // duplicate upload: stored once, published once
    await dev(tA, { fixes: [manual(id, s)] });
    await wait(150);
    expect(gps.filter((x) => x.eventId === `ondemand:${id}`)).toHaveLength(1);
    // a phone cannot join a project room
    pA.emit('tracking:join', projectId);
    await post('EXEC', [fix(5, 0, { sessionIds: [s] })]);
    await wait(150);
    expect(gpsOnPhone).toHaveLength(0);
  });

  it('periodic points are published to that project only, after the write; another project room hears nothing', async () => {
    const A = await makeProject(1, 'IN_HOUSE');
    const B = await makeProject(1, 'IN_HOUSE');
    await start('EXEC', A.projectId);
    const sA = await sid('EXEC', A.projectId);
    const oa = await sock(tokens.OPS!), ob = await sock(tokens.ADMIN!);
    await oa.emitWithAck('tracking:join', A.projectId);
    await ob.emitWithAck('tracking:join', B.projectId);
    const ga = collect(oa, 'tracking:gps-persisted'), gb = collect(ob, 'tracking:gps-persisted');
    const f = fix(9, 0, { sessionIds: [sA] });
    await post('EXEC', [f]);
    await until(() => ga.some((x) => x.eventId === f.eventId));
    expect(ga.find((x) => x.eventId === f.eventId)).toMatchObject({ source: 'PERIODIC', projectId: A.projectId, sessionIds: [sA] });
    await post('EXEC', [f]); // duplicate: not published again
    await wait(150);
    expect(ga.filter((x) => x.eventId === f.eventId)).toHaveLength(1);
    expect(gb.filter((x) => x.eventId === f.eventId)).toHaveLength(0);
  });

  it('reconnect: a request made while the phone was away is sent again on connect; expired requests are never executed', async () => {
    const { projectId } = await makeProject(1, 'IN_HOUSE');
    await startOn('EXEC', projectId, 'phone-R');
    const s = await sid('EXEC', projectId);
    const t = await grantOf('EXEC', 'phone-R');
    const id = (await ask('OPS', projectId, s)).body.data.id as string; // phone offline now
    const p = client(url(), { auth: { token: t }, transports: ['websocket'], reconnection: false, forceNew: true });
    opened.push(p);
    const got = collect(p, 'capture:request');
    await until(() => got.some((x) => x.id === id));
    expect(await p.emitWithAck('capture:pending')).toMatchObject({ ok: true, requests: [expect.objectContaining({ id })] });
    const { CaptureRequest } = await import('../src/modules/project-lifecycle/lifecycle.model');
    await CaptureRequest.updateOne({ _id: id }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    expect(await ackOf(p, id, 'RECEIVED')).toMatchObject({ ok: true, status: 'EXPIRED', execute: false });
    expect(await ackOf(p, id, 'CAPTURING')).toMatchObject({ ok: true, status: 'EXPIRED', execute: false });
    expect((await latest(projectId, s))).toMatchObject({ status: 'EXPIRED', reason: 'DEVICE_DISCONNECTED' }); // never acknowledged
  });

  it('session ended / Force End while pending: the phone is told not to capture (SESSION_ENDED); a new request is refused', async () => {
    const { projectId } = await makeProject(1, 'IN_HOUSE');
    await startOn('EXEC', projectId, 'phone-E');
    const s = await sid('EXEC', projectId);
    const t = await grantOf('EXEC', 'phone-E');
    const p = await sock(t);
    await freshGap();
    const id = (await ask('OPS', projectId, s)).body.data.id as string;
    expect((await api().post(`/api/v1/recce-review/tracking/projects/${projectId}/sessions/${s}/force-end`).set(as('OPS')).send({ reason: 'stuck session', confirm: true })).status).toBe(200);
    expect(await ackOf(p, id, 'RECEIVED')).toMatchObject({ ok: true, status: 'FAILED', reason: 'SESSION_ENDED', execute: false });
    expect((await latest(projectId, s))).toMatchObject({ status: 'FAILED', reason: 'SESSION_ENDED' });
  });

  it('device failure reasons are stored; failed requests take no reading; a withdrawn grant closes its socket at once', async () => {
    const { projectId } = await makeProject(1, 'IN_HOUSE');
    await startOn('EXEC', projectId, 'phone-F');
    const s = await sid('EXEC', projectId);
    const t = await grantOf('EXEC', 'phone-F');
    const p = await sock(t);
    await freshGap();
    const id = (await ask('OPS', projectId, s)).body.data.id as string;
    expect(await ackOf(p, id, 'FAILED', 'GPS_DISABLED')).toMatchObject({ ok: true, status: 'FAILED', execute: false });
    expect((await latest(projectId, s))).toMatchObject({ status: 'FAILED', reason: 'GPS_DISABLED' });
    expect((await dev(t, { fixes: [manual(id, s)] })).body.data.rejected[0].reason).toBe('REQUEST_FAILED');
    const closed = new Promise<string>((r) => p.on('disconnect', (why) => r(why)));
    await grantOf('EXEC', 'phone-F'); // re-issued for this phone: the old permission is withdrawn
    expect(await closed).toBe('io server disconnect');
    expect(await refused(t)).toBe('GRANT_REVOKED');
  });
});

describe('device id changed after the session started (reinstall / cleared app data)', () => {
  it('the new phone still receives the request by REST poll and by socket, and its ack claims it', async () => {
    const { projectId } = await makeProject(1, 'IN_HOUSE');
    await startOn('EXEC', projectId, 'old-install-id'); // the session keeps this device id
    const s = await sid('EXEC', projectId);
    const t = await grantOf('EXEC', 'new-install-id'); // the same person, a new device id
    const id = (await ask('OPS', projectId, s)).body.data.id as string;
    const polled = await api().get('/api/v1/recce/tracking/capture-requests').set({ Authorization: `Bearer ${t}` });
    expect((polled.body.data.requests as { id: string }[]).map((r) => r.id)).toContain(id);
    expect((await latest(projectId, s)).status).toBe('DELIVERED');
    const p = await sock(t);
    const got = collect(p, 'capture:request');
    await until(() => got.some((x) => x.id === id));
    expect(await ackOf(p, id, 'CAPTURING')).toMatchObject({ ok: true, status: 'CAPTURING', execute: true });
    expect((await dev(t, { fixes: [manual(id, s)] })).body.data.accepted).toEqual([`ondemand:${id}`]);
    expect((await latest(projectId, s)).status).toBe('SYNCED');
  });
});
