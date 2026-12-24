import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import type { Express } from 'express';
import { io as client, type Socket } from 'socket.io-client';

// Phase 3d: route-JOB events over a real Socket.IO connection with the paid road service OFF (route jobs on by themselves).
// Real Express app + `/tracking` namespace on a TCP port, socket.io-client, ISOLATED in-memory MongoDB, `fetch` replaced by a spy that
// throws (proves no road-service call). Proves: minimal payload (no coordinates / geometry / device id / person data), seq strictly
// increasing per job, project-room isolation + RBAC, REST recovery after reconnect, finalisation, several people in one project kept
// apart, duplicate batch creation and concurrent workers, and the additive overall-route fields.

let mongod: MongoMemoryServer;
let app: Express;
let disconnectDb: () => Promise<unknown>;
let root: string;
let server: ReturnType<Express['listen']>;
let closeAll = () => undefined as unknown;
const tokens: Record<string, string> = {};
const uid: Record<string, string> = {};
const as = (r: string) => ({ Authorization: `Bearer ${tokens[r]}` });
const api = () => request(app);
let clientId = '';
let vendorId = '';
let counter = 0;
const contact = { name: 'Suresh Kumar', email: 'suresh@client.example', phone: '9876543210' };
const fetchSpy = vi.fn(async () => { throw new Error('road service must not be called'); });

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'signage-rjob-'));
  process.env.NODE_ENV = 'test';
  process.env.SHOP_CONTACT_VERIFICATION = 'false';
  process.env.PROJECT_LIFECYCLE = 'true';
  process.env.MONGODB_URI = mongod.getUri();
  process.env.JWT_ACCESS_SECRET = 'test-secret-test-secret-test-secret-123';
  process.env.STORAGE_TYPE = 'local';
  process.env.LOCAL_UPLOAD_PATH = root;
  process.env.ROUTING_URL = '';
  process.env.GEOCODER_URL = '';
  const db = await import('../src/config/db');
  disconnectDb = db.disconnectDb;
  await db.connectDb();
  const envRef = (await import('../src/config/env')).env as unknown as Record<string, unknown>;
  envRef.TRACKING_ROAD_ROUTE = 'OFF';
  envRef.TRACKING_ROUTE_JOBS = 'true';
  const { User } = await import('../src/modules/users/user.model');
  const { hashPassword } = await import('../src/modules/auth/auth.service');
  app = (await import('../src/app')).createApp();
  for (const [key, role] of [['BD', 'BD'], ['OPS', 'OPERATIONS'], ['OPS2', 'OPERATIONS'], ['COORD', 'RECCE_COORDINATOR'], ['SA', 'SUPER_ADMIN'], ['EXEC', 'RECCE_EXECUTIVE'], ['EXEC2', 'RECCE_EXECUTIVE'], ['FIN', 'FINANCE'], ['CS', 'CLIENT_SERVICING']] as const) {
    const u = await User.create({ name: key, email: `${key.toLowerCase()}@t.com`, role, passwordHash: await hashPassword('Passw0rd!x') });
    uid[key] = String(u._id);
    tokens[key] = (await api().post('/api/v1/auth/login').send({ email: `${key.toLowerCase()}@t.com`, password: 'Passw0rd!x' })).body.data.accessToken;
  }
  const v = (await api().post('/api/v1/vendors').set(as('OPS')).send({ name: 'Job Signs', type: 'ORGANIZATION', contactPerson: 'Contact', gstin: '33ABCDE1234F1Z5', mobile: '9000000012', district: 'Madurai' })).body.data._id;
  await api().put(`/api/v1/vendors/${v}/kyc`).set(as('OPS')).send({ pan: true, gst: true, bank: true, address: true });
  await api().post(`/api/v1/vendors/${v}/status`).set(as('OPS')).send({ status: 'ACTIVE' });
  vendorId = v;
  for (const key of ['VEND1', 'VEND2']) {
    const u = await User.create({ name: key, email: `${key.toLowerCase()}@t.com`, role: 'VENDOR', vendorId: v, passwordHash: await hashPassword('Passw0rd!x') });
    uid[key] = String(u._id);
    tokens[key] = (await api().post('/api/v1/auth/login').send({ email: `${key.toLowerCase()}@t.com`, password: 'Passw0rd!x' })).body.data.accessToken;
  }
  clientId = (await api().post('/api/v1/clients').set(as('BD')).send({ name: 'Job Client', code: 'RJB' })).body.data._id;
  server = app.listen(0);
  const { initConnectSocket, closeConnectSocket } = await import('../src/modules/connect/connect.hub');
  const { initTrackingSocket } = await import('../src/modules/project-lifecycle/tracking.socket');
  initTrackingSocket(initConnectSocket(server));
  closeAll = () => { closeConnectSocket(); server.close(); };
  vi.stubGlobal('fetch', fetchSpy);
}, 120_000);
const opened: Socket[] = [];
afterAll(async () => {
  vi.unstubAllGlobals();
  for (const s of opened) s.close();
  closeAll();
  await disconnectDb();
  await mongod.stop();
  fs.rmSync(root, { recursive: true, force: true });
});

const url = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
function sock(token: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const s = client(`${url()}/tracking`, { auth: { token }, transports: ['websocket'], reconnection: false, forceNew: true });
    opened.push(s);
    s.on('connect', () => resolve(s));
    s.on('connect_error', (e) => reject(e));
  });
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(fn: () => boolean, ms = 4000) { const t = Date.now(); while (!fn()) { if (Date.now() - t > ms) throw new Error('timeout'); await wait(20); } }
type Ev = Record<string, unknown>;
let n = 0;
const k = () => `rj-${Date.now()}-${++n}`;

async function project(ops: 'OPS' | 'OPS2' = 'OPS') {
  counter++;
  const projectId = (await api().post('/api/v1/projects').set(as('BD')).send({ clientId, campaign: `Job ${counter}`, status: 'DRAFT', requirementType: 'SHOP_DETAILS', expectedShops: 2, startDate: '2026-11-01', targetDate: '2026-12-01', district: 'Madurai', contacts: [contact] })).body.data._id as string;
  await api().post(`/api/v1/projects/${projectId}/assign`).set(as('BD')).send({ assigneeId: uid[ops] });
  return projectId;
}
/** One person's session with `count` trusted readings on their own phone (start shifted 3 h back so the readings lie in the past). */
async function session(projectId: string, who: 'EXEC' | 'EXEC2' | 'VEND1' | 'VEND2', lat0: number, count = 7) {
  const vendorShop = who.startsWith('VEND');
  counter++;
  const { Site } = await import('../src/modules/sites/site.model');
  await Site.create([{ project: projectId, seq: counter, scenario: 'MEASUREMENT_REQUIRED', siteCode: `RJ${counter}-S1`, shopName: `J${counter}`, dealerName: 'D', district: 'Madurai', mobile: `98466${String(10000 + counter)}`, lat: 9.9, lng: 78.1, channel: vendorShop ? 'VENDOR' : 'IN_HOUSE', ...(vendorShop ? { vendor: vendorId } : {}), assignedTo: uid[who], assignedToAt: new Date() }]);
  expect((await api().post(`/api/v1/recce/projects/${projectId}/lifecycle/start`).set(as(who)).send({ idempotencyKey: k(), deviceId: `phone-${who}`, gps: { lat: lat0, lng: 78.1, accuracy: 10 } })).status).toBe(200);
  const sid = (await api().get(`/api/v1/recce/projects/${projectId}/lifecycle`).set(as(who))).body.data.activeSession.id as string;
  const { ProjectWorkSession, LocationFix } = await import('../src/modules/project-lifecycle/lifecycle.model');
  const startedAt = new Date(Date.now() - 3 * 3_600_000);
  await ProjectWorkSession.updateOne({ _id: sid }, { $set: { startedAt } });
  await LocationFix.updateOne({ eventId: `lifecycle:${sid}:START` }, { $set: { capturedAt: startedAt } });
  await LocationFix.insertMany(Array.from({ length: count }, (_, i) => ({ eventId: `rj-${sid}-${i}`, user: uid[who], deviceId: `phone-${who}`, capturedAt: new Date(+startedAt + (i + 1) * 10 * 60_000), receivedAt: new Date(), lat: lat0 + (i + 1) * 0.005, lng: 78.1, accuracy: 12, source: 'PERIODIC', verification: 'ACCEPTED', sessions: [sid], projects: [projectId] })));
  return sid;
}
const base = (p: string) => `/api/v1/recce-review/tracking/projects/${p}`;
const ALLOWED = ['v', 'projectId', 'sessionId', 'requestId', 'jobStatus', 'seq', 'at'].sort();

describe('route-job events with the road service OFF (isolated DB, no provider call)', () => {
  it('batch -> PROCESSING -> READY -> FINALIZED reach the joined viewer only, minimal payload, seq strictly increasing; REST recovers the counts', async () => {
    const st = await import('../src/modules/project-lifecycle/road-route.state');
    const jobs = await import('../src/modules/project-lifecycle/road-route.jobs');
    const projectId = await project('OPS');
    const other = await project('OPS2');
    const sid = await session(projectId, 'EXEC', 9.9);
    const viewer = await sock(tokens.OPS!);
    expect((await viewer.emitWithAck('tracking:join', projectId)).ok).toBe(true);
    const outsider = await sock(tokens.OPS2!);
    expect((await outsider.emitWithAck('tracking:join', other)).ok).toBe(true);
    expect(await outsider.emitWithAck('tracking:join', projectId)).toEqual({ ok: false, code: 'NOT_FOUND' }); // cross-project refused
    const got: Ev[] = [], leaked: Ev[] = [];
    viewer.on('tracking:route-job', (m: Ev) => got.push(m));
    outsider.on('tracking:route-job', (m: Ev) => leaked.push(m));

    expect(await st.noteTrustedPoints([sid])).toHaveLength(1);
    expect(await st.noteTrustedPoints([sid])).toHaveLength(0); // duplicate creation: nothing new
    await until(() => got.length >= 1);
    expect(got[0]).toMatchObject({ v: 1, projectId, sessionId: sid, jobStatus: 'PENDING', seq: 1 });
    expect(Object.keys(got[0]!).sort()).toEqual(ALLOWED); // no lat/lng, geometry, device id, person, counts or failure text

    expect(await jobs.runRouteJobs({ worker: 'wA', concurrency: 3 })).toBe(1);
    await until(() => got.length >= 3);
    expect(got.slice(1, 3).map((e) => [e.jobStatus, e.seq])).toEqual([['PROCESSING', 2], ['READY', 3]]);

    // Reconnect: an event missed while disconnected is recovered through REST (the socket replays nothing).
    viewer.close();
    expect((await api().post(`${base(projectId)}/sessions/${sid}/force-end`).set(as('OPS')).send({ reason: 'Job event test end', confirm: true })).status).toBe(200);
    await jobs.runRouteJobs({ worker: 'wB' });
    const again = await sock(tokens.OPS!);
    expect((await again.emitWithAck('tracking:join', projectId)).ok).toBe(true);
    const rest = await api().get(`${base(projectId)}/sessions/${sid}/road-route/state`).set(as('OPS'));
    expect(rest.status).toBe(200);
    expect(rest.body.data).toMatchObject({ enabled: false, jobsEnabled: true, jobs: { pending: 0, processing: 0, retryPending: 0, failed: 0, finalization: 'FINALIZED' } });
    expect(rest.body.data.jobs.finalized).toBe(1); // the READY batch; force end invents no END reading, so no extra SESSION_END batch
    const seqs = (rest.body.data.recent as { job: { seq: number } | null }[]).filter((r) => r.job).map((r) => r.job!.seq);
    expect(seqs.every((x) => x >= 3)).toBe(true);

    await wait(150);
    expect(leaked).toHaveLength(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('several people in one project: separate sessions, separate jobs, separate trails; overall-route carries additive routing + job fields', async () => {
    const st = await import('../src/modules/project-lifecycle/road-route.state');
    const jobs = await import('../src/modules/project-lifecycle/road-route.jobs');
    const projectId = await project('OPS');
    const a = await session(projectId, 'EXEC', 9.9);
    const b = await session(projectId, 'EXEC2', 10.5);
    await st.noteTrustedPoints([a, b, a, b]);
    // Two workers race (two lanes each): every job is prepared exactly once.
    const [x, y] = await Promise.all([jobs.runRouteJobs({ worker: 'wX', concurrency: 2 }), jobs.runRouteJobs({ worker: 'wY', concurrency: 2 })]);
    expect(x + y).toBe(2);
    const { RoadRouteRequest } = await import('../src/modules/project-lifecycle/road-route.model');
    const docs = await RoadRouteRequest.find({ project: projectId }).lean();
    expect(docs).toHaveLength(2);
    expect(docs.every((d) => d.job?.status === 'READY' && d.job?.seq === 3)).toBe(true);

    const r = await api().get(`${base(projectId)}/overall-route`).set(as('OPS'));
    expect(r.status).toBe(200);
    expect(r.body.data.routing).toEqual({ roadRouteEnabled: false, routeJobsEnabled: true, roadProvider: null, confirmBuffer: 2 }); // roadProvider + confirmBuffer: additive (progressive road route)
    const byId = new Map((r.body.data.sessions as { id: string; person: { id: string }; points: { lat: number }[]; routeJobs: Record<string, number>; tracking: Record<string, unknown> }[]).map((s) => [s.id, s]));
    expect(byId.get(a)!.person.id).toBe(uid.EXEC);
    expect(byId.get(b)!.person.id).toBe(uid.EXEC2);
    // Never combined: every point of a lies near its own start (lat < 10.2), every point of b near its own (lat > 10.2).
    expect(byId.get(a)!.points.every((p) => p.lat < 10.2)).toBe(true);
    expect(byId.get(b)!.points.every((p) => p.lat > 10.2)).toBe(true);
    expect(byId.get(a)!.routeJobs).toMatchObject({ ready: 1, pending: 0, failed: 0 });
    expect(Object.keys(byId.get(a)!.tracking)).toEqual(expect.arrayContaining(['captureMode', 'lastHeartbeatAt', 'motionState', 'lastSyncAt']));
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('RBAC: OPS / COORD / CS / SA read the job state; FIN / field / anonymous refused; another project\'s OPS gets 404', async () => {
    const projectId = await project('OPS');
    const sid = await session(projectId, 'EXEC', 9.9, 2);
    const p = `${base(projectId)}/sessions/${sid}/road-route/state`;
    for (const r of ['OPS', 'CS', 'SA']) expect((await api().get(p).set(as(r))).status, r).toBe(200);
    expect((await api().get(p).set(as('COORD'))).status).toBe(404); // coordinator not assigned: outside their scope
    await api().post(`/api/v1/projects/${projectId}/assign`).set(as('BD')).send({ assigneeId: uid.COORD });
    expect((await api().get(p).set(as('COORD'))).status).toBe(200);
    expect((await api().get(p).set(as('OPS2'))).status).toBe(404);
    for (const r of ['FIN', 'EXEC']) expect((await api().get(p).set(as(r))).status, r).toBe(403);
    expect((await api().get(p)).status).toBe(401);
    expect((await api().get(`${base(projectId)}/overall-route`).set(as('EXEC'))).status).toBe(403);
    expect(await sock('').then(() => 'OK', (e: Error) => e.message)).toBe('UNAUTHORIZED');
    expect(await sock(tokens.FIN!).then(() => 'OK', (e: Error) => e.message)).toBe('FORBIDDEN');
    expect(await sock(tokens.EXEC!).then(() => 'OK', (e: Error) => e.message)).toBe('FORBIDDEN');
  });

  it('two vendors + one in-house person at the same time: type filter, separate trails and jobs, no mixing', async () => {
    const st = await import('../src/modules/project-lifecycle/road-route.state');
    const projectId = await project('OPS');
    const v1 = await session(projectId, 'VEND1', 11.0);
    const v2 = await session(projectId, 'VEND2', 11.6);
    const ih = await session(projectId, 'EXEC', 9.9);
    await st.noteTrustedPoints([v1, v2, ih]);
    const all = (await api().get(`${base(projectId)}/overall-route`).set(as('OPS'))).body.data;
    type S = { id: string; person: { id: string; type: string }; status: string; points: { lat: number }[]; routeJobs: { pending: number } };
    const byId = new Map((all.sessions as S[]).map((s) => [s.id, s]));
    expect([...byId.keys()].sort()).toEqual([v1, v2, ih].sort());
    expect(byId.get(v1)!.person).toMatchObject({ id: uid.VEND1, type: 'VENDOR' });
    expect(byId.get(v2)!.person).toMatchObject({ id: uid.VEND2, type: 'VENDOR' });
    expect(byId.get(ih)!.person).toMatchObject({ id: uid.EXEC, type: 'IN_HOUSE' });
    expect(byId.get(v1)!.points.every((p) => p.lat >= 11.0 && p.lat < 11.5)).toBe(true);
    expect(byId.get(v2)!.points.every((p) => p.lat >= 11.6)).toBe(true);
    expect(byId.get(ih)!.points.every((p) => p.lat < 10.2)).toBe(true);
    for (const id of [v1, v2, ih]) expect(byId.get(id)!.routeJobs.pending).toBe(1); // one job each, never shared
    const vend = (await api().get(`${base(projectId)}/overall-route?type=VENDOR`).set(as('OPS'))).body.data.sessions as S[];
    expect(vend.map((s) => s.id).sort()).toEqual([v1, v2].sort());
    expect(all.totals.persons).toBe(3);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
