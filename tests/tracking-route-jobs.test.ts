import { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import type { Express } from 'express';

/**
 * Phase 3c Stage 4 (Option 1): route-job metadata queue. Batches of trusted readings are recorded and prepared in MongoDB with the road
 * service OFF; the worker never calls the road service and nothing stores geometry. `fetch` is replaced by a spy to prove no provider call. Real HTTP + in-memory MongoDB.
 *
 * Original header of the copied setup: Phase 1: session-level device binding (TRACKING_DEVICE_BOUND), manual capture ownership, atomic last-fix ordering, the clock-check fix
 * and the additive socket fields. Real HTTP + in-memory MongoDB; the socket namespace is replaced by a recorder (room + event + payload)
 * so every `tracking:gps-persisted` emit can be checked. Socket authentication / room RBAC stay covered by tracking-socket.test.ts.
 */
let mongod: MongoMemoryServer;
let app: Express;
let disconnectDb: () => Promise<unknown>;
let root: string;
let envRef: { trackingDeviceBound: boolean; TRACKING_CAPTURE_MODE: string; trackingMotionUsers: Set<string>; TRACKING_ROUTE_JOBS: string; TRACKING_ROAD_ROUTE: string };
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
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'signage-routejobs-'));
  process.env.NODE_ENV = 'test';
  process.env.SHOP_CONTACT_VERIFICATION = 'false';
  process.env.PROJECT_LIFECYCLE = 'true';
  process.env.TRACKING_DEVICE_BOUND = 'true'; // explicitly on for this suite (default is off)
  process.env.TRACKING_ROAD_ROUTE = 'OFF';
  process.env.TRACKING_ROUTE_JOBS = 'true';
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
const fetchSpy = vi.fn(async () => { throw new Error('road service must not be called'); });
beforeEach(() => { envRef.trackingDeviceBound = true; envRef.TRACKING_ROUTE_JOBS = 'true'; envRef.TRACKING_ROAD_ROUTE = 'OFF'; emits.length = 0; fetchSpy.mockClear(); vi.stubGlobal('fetch', fetchSpy); });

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



const jobsMod = () => import('../src/modules/project-lifecycle/road-route.jobs');
const stateMod = () => import('../src/modules/project-lifecycle/road-route.state');
const RRQ = async () => (await import('../src/modules/project-lifecycle/road-route.model')).RoadRouteRequest;
const batchesOf = async (s: string) => (await RRQ()).find({ session: s, trigger: { $in: ['BATCH', 'SESSION_END'] } }).sort({ createdAt: 1 }).lean();
let pe = 0;
/** n trusted readings, one per minute (newest last), walking north ~100 m a minute: inside the session and the route rules. */
const walk = (s: string, n: number, endMinsAgo = 1) => Array.from({ length: n }, (_, i) => ({ eventId: `rj-${Date.now()}-${++pe}`, capturedAt: new Date(Date.now() - (endMinsAgo + n - 1 - i) * 60_000).toISOString(), lat: GPS.lat + (i + 1) * 0.0009, lng: GPS.lng, accuracy: 12, source: 'PERIODIC', sessionIds: [s] }));
async function running(u = 'EXEC', phone = 'phone-rj') {
  const p = await makeProject(1, u === 'VEND' ? 'VENDOR' : 'IN_HOUSE', u);
  await startOn(u, p, phone);
  const s = await sid(u, p);
  // sid() moved the session start one hour back; its START reading moves with it (it is the session's first route point).
  const { LocationFix, ProjectWorkSession } = await models();
  const started = (await ProjectWorkSession.findById(s).select('startedAt').lean())!.startedAt;
  await LocationFix.updateMany({ sessions: new Types.ObjectId(s), source: 'START' }, { $set: { capturedAt: started } });
  const startEvent = String((await LocationFix.findOne({ sessions: new Types.ObjectId(s), source: 'START' }).select('eventId').lean())!.eventId);
  return { p, s, t: await grantOf(u, phone), startEvent };
}

describe('batch creation (road service OFF, route jobs ON)', () => {
  it('trusted readings open ONE batch with PENDING job metadata; duplicates and replays open nothing more; no provider call', async () => {
    const { s, t } = await running();
    const fx = walk(s, 8);
    expect((await dev(t, { fixes: [...fx].reverse() })).status).toBe(200); // sent out of order: capture order still decides
    const b = await batchesOf(s);
    expect(b).toHaveLength(1);
    expect(b[0]).toMatchObject({ trigger: 'BATCH', status: 'PENDING', inputPoints: 9 }); // 8 + the START reading
    expect(b[0]!.job).toMatchObject({ status: 'PENDING', attempts: 0, batchSequence: 1, deviceId: 'phone-rj' });
    await dev(t, { fixes: fx }); // the same readings again: duplicates
    const { noteTrustedPoints } = await stateMod();
    await Promise.all([noteTrustedPoints([s]), noteTrustedPoints([s])]); // concurrent ingests: deterministic id, one record
    expect(await batchesOf(s)).toHaveLength(1);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('heartbeats and another phone (bound session) never open or feed a batch', async () => {
    envRef.TRACKING_CAPTURE_MODE = 'MOTION';
    const { s, t } = await running('EXEC2', 'phone-own');
    for (let i = 0; i < 5; i++) await dev(t, { heartbeats: [{ eventId: `rjhb-${Date.now()}-${i}`, at: new Date(Date.now() - i * 60_000).toISOString(), motionState: 'STATIONARY', sessionIds: [s] }] });
    expect(await batchesOf(s)).toHaveLength(0);
    const other = await grantOf('EXEC2', 'phone-other');
    await dev(other, { fixes: walk(s, 8) }); // raw history only (bound to phone-own)
    expect(await batchesOf(s)).toHaveLength(0);
    envRef.TRACKING_CAPTURE_MODE = 'INTERVAL';
  });

  it('with both switches off nothing is recorded and the worker does nothing (previous behaviour)', async () => {
    envRef.TRACKING_ROUTE_JOBS = 'false';
    const { s, t } = await running('EXEC', 'phone-off');
    await dev(t, { fixes: walk(s, 8) });
    expect(await batchesOf(s)).toHaveLength(0);
    expect(await (await jobsMod()).runRouteJobs()).toBe(0);
  });
});

describe('worker: prepare, claim, recover, retry', () => {
  it('prepares a batch: READY with chronological event-id range, point count and request estimate; no geometry anywhere', async () => {
    const { p, s, t, startEvent } = await running('EXEC', 'phone-prep');
    const fx = walk(s, 30, 2);
    await dev(t, { fixes: [...fx].reverse() });
    const { runRouteJobs, requestsFor } = await jobsMod();
    await runRouteJobs({ concurrency: 3 });
    const [b] = await batchesOf(s);
    expect(b!.job).toMatchObject({ status: 'READY', attempts: 1, firstEventId: startEvent, lastEventId: fx[29]!.eventId, pointCount: 31, estimatedRequests: 2 });
    expect(b!.status).toBe('PENDING'); // geometry outcome untouched: READY is not a road route
    expect(requestsFor(1)).toBe(0);
    expect(requestsFor(25)).toBe(1);
    expect(requestsFor(26)).toBe(2);
    expect(JSON.stringify(b)).not.toMatch(/"(lat|lng|path|polyline|encodedPolyline|geometry)"/);
    expect(fetchSpy).not.toHaveBeenCalled();
    const st = (await api().get(`/api/v1/recce-review/tracking/projects/${p}/sessions/${s}/road-route/state`).set(as('OPS'))).body.data;
    expect(st.jobs).toMatchObject({ ready: 1, pending: 0, failed: 0, finalization: 'SESSION_ACTIVE' });
    expect(st.jobsEnabled).toBe(true);
    expect(st.enabled).toBe(false);
  });

  it('two workers never take the same job; concurrency 3 settles every job exactly once', async () => {
    const { claimJob, runRouteJobs } = await jobsMod();
    const R = await RRQ();
    await runRouteJobs(); // drain jobs of earlier tests
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const { s, t } = await running('EXEC', `phone-cc${i}`);
      await dev(t, { fixes: walk(s, 7) });
      ids.push(s);
    }
    const [a, b] = await Promise.all([claimJob('wA'), claimJob('wB')]);
    expect(a && b && a.requestId !== b.requestId).toBe(true); // each claim got a different job
    await R.updateMany({ 'job.claimedBy': { $in: ['wA', 'wB'] } }, { $set: { 'job.status': 'PENDING', 'job.claimedBy': null, 'job.attempts': 0 } });
    await runRouteJobs({ concurrency: 3 });
    for (const s of ids) {
      const [x] = await batchesOf(s);
      expect(x!.job).toMatchObject({ status: 'READY', attempts: 1 });
    }
  });

  it('a crashed worker: its claim is taken over only after it went stale, and its late answer is ignored', async () => {
    const { claimJob, processJob, STALE_MS } = await jobsMod();
    const { s, t } = await running('EXEC', 'phone-crash');
    await dev(t, { fixes: walk(s, 6) });
    const t0 = new Date();
    const mine = await claimJob('w-dead', t0);
    expect(mine).not.toBeNull();
    expect(await claimJob('w-new', new Date(+t0 + 60_000))).toBeNull(); // still owned
    const taken = await claimJob('w-new', new Date(+t0 + STALE_MS + 1_000));
    expect(taken?.requestId).toBe(mine!.requestId);
    expect(taken?.job?.attempts).toBe(2);
    expect(await processJob(mine!, 'w-dead')).toBe(false); // the dead worker woke up: ignored
    expect(await processJob(taken!, 'w-new')).toBe(true);
    expect((await batchesOf(s))[0]!.job).toMatchObject({ status: 'READY', claimedBy: null });
  });

  it('transient failures retry with exponential backoff and stop at the attempt limit; permanent errors stop at once', async () => {
    const { claimJob, processJob, backoffMs } = await jobsMod();
    const { s, t } = await running('EXEC', 'phone-retry');
    await dev(t, { fixes: walk(s, 6) });
    const boom = { beforeSettle: async () => { throw new Error('db hiccup'); } };
    let now = new Date();
    for (let attempt = 1; attempt <= 5; attempt++) {
      const j = await claimJob('w-r', now);
      expect(j?.job?.attempts).toBe(attempt);
      await processJob(j!, 'w-r', now, boom);
      const job = (await batchesOf(s))[0]!.job!;
      if (attempt < 5) {
        expect(job.status).toBe('RETRY_PENDING');
        expect(+job.nextRetryAt!).toBe(+now + backoffMs(attempt));
        expect(await claimJob('w-r', new Date(+job.nextRetryAt! - 1))).toBeNull(); // not before its time
        now = new Date(+job.nextRetryAt!);
      } else {
        expect(job).toMatchObject({ status: 'FAILED', failureCode: 'MAX_ATTEMPTS' });
      }
    }
    expect(backoffMs(1)).toBe(30_000);
    expect(backoffMs(20)).toBe(15 * 60_000);
    // Permanent: the project was deleted -> FAILED at the first attempt, never retried.
    const r2 = await running('EXEC', 'phone-perm');
    await dev(r2.t, { fixes: walk(r2.s, 6) });
    const { Project } = await import('../src/modules/projects/project.model');
    await Project.updateOne({ _id: r2.p }, { $set: { deletedAt: new Date() } });
    const j = await claimJob('w-p', new Date(Date.now() + 3_600_000));
    // claim order is by creation; skip anything older that is still due
    let job = j;
    while (job && String(job.session) !== r2.s) { await processJob(job, 'w-p'); job = await claimJob('w-p', new Date(Date.now() + 3_600_000)); }
    await processJob(job!, 'w-p');
    expect((await batchesOf(r2.s))[0]!.job).toMatchObject({ status: 'FAILED', failureCode: 'PROJECT_NOT_FOUND', attempts: 1 });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('restart recovery re-opens a missing batch from the stored readings (idempotent)', async () => {
    const { recoverRouteJobs } = await jobsMod();
    const { s, t } = await running('EXEC', 'phone-recover');
    await dev(t, { fixes: walk(s, 7) });
    const R = await RRQ();
    await R.deleteMany({ session: s }); // as if the process died after storing the readings, before the batch record
    await recoverRouteJobs();
    await recoverRouteJobs();
    const b = await batchesOf(s);
    expect(b).toHaveLength(1);
    expect(b[0]!.inputPoints).toBe(8); // 7 + the START reading
  });
});

describe('session End finalisation', () => {
  it('End opens the last batch; prepared batches become FINALIZED; the geometry outcome stays PENDING (no road route claimed)', async () => {
    const { runRouteJobs } = await jobsMod();
    const { p, s, t } = await running('EXEC', 'phone-end');
    await dev(t, { fixes: walk(s, 6, 10) });
    await runRouteJobs();
    expect((await batchesOf(s))[0]!.job!.status).toBe('READY');
    await dev(t, { fixes: walk(s, 3, 2) }); // fewer than the batch size: no batch yet
    expect(await batchesOf(s)).toHaveLength(1);
    const st0 = (await api().get(`/api/v1/recce-review/tracking/projects/${p}/sessions/${s}/road-route/state`).set(as('OPS'))).body.data;
    expect(st0.jobs.finalization).toBe('SESSION_ACTIVE');
    expect((await api().post(`/api/v1/recce/projects/${p}/lifecycle/end`).set(as('EXEC')).send({ idempotencyKey: k(), gps: GPS })).status).toBe(200);
    const b = await batchesOf(s);
    expect(b).toHaveLength(2);
    expect(b[0]!.job!.status).toBe('FINALIZED');
    expect(b[1]).toMatchObject({ trigger: 'SESSION_END', inputPoints: 4 }); // 3 + the END reading
    const mid = (await api().get(`/api/v1/recce-review/tracking/projects/${p}/sessions/${s}/road-route/state`).set(as('OPS'))).body.data;
    expect(mid.jobs.finalization).toBe('FINALIZING');
    await runRouteJobs();
    const after = await batchesOf(s);
    expect(after.every((x) => x.job!.status === 'FINALIZED' && x.status === 'PENDING')).toBe(true);
    const st = (await api().get(`/api/v1/recce-review/tracking/projects/${p}/sessions/${s}/road-route/state`).set(as('OPS'))).body.data;
    expect(st.jobs).toMatchObject({ finalized: 2, finalization: 'FINALIZED' });
    expect(fetchSpy).not.toHaveBeenCalled();
    // the job events went to this project's room only, with no coordinates
    const ev = emits.filter((e) => e.event === 'tracking:route-state' && e.payload.sessionId === s);
    expect(ev.some((e) => e.payload.jobStatus === 'FINALIZED')).toBe(true);
    expect(ev.every((e) => e.room === `proj:${p}` && !/"(lat|lng|path|polyline)"/.test(JSON.stringify(e.payload)))).toBe(true);
  });
});

describe('isolation: several people, vendor and in-house, project access', () => {
  it('each session gets only its own readings; other projects / roles cannot read the state', async () => {
    const { runRouteJobs } = await jobsMod();
    const a = await running('EXEC', 'phone-ia');
    const b = await running('EXEC2', 'phone-ib');
    const v = await running('VEND', 'phone-iv');
    const fa = walk(a.s, 6), fb = walk(b.s, 6), fv = walk(v.s, 6);
    await Promise.all([dev(a.t, { fixes: fa }), dev(b.t, { fixes: fb }), dev(v.t, { fixes: fv })]);
    // another person's session id in my upload is not mine: no batch for it from me
    await dev(a.t, { fixes: walk(b.s, 6) });
    await runRouteJobs({ concurrency: 3 });
    for (const [x, f] of [[a, fa], [b, fb], [v, fv]] as const) {
      const rows = await batchesOf(x.s);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.job).toMatchObject({ status: 'READY', pointCount: 7, firstEventId: x.startEvent, lastEventId: f[5]!.eventId });
    }
    const url = (p: string, s: string) => `/api/v1/recce-review/tracking/projects/${p}/sessions/${s}/road-route/state`;
    expect((await api().get(url(a.p, a.s)).set(as('OPS'))).status).toBe(200);
    expect((await api().get(url(b.p, a.s)).set(as('OPS'))).status).toBe(404); // session of another project
    expect((await api().get(url(a.p, a.s)).set(as('FIN'))).status).toBe(403);
    expect((await api().get(url(a.p, a.s)).set(as('EXEC'))).status).toBe(403);
    expect((await api().get(url(a.p, a.s)).set(as('VEND'))).status).toBe(403);
    expect((await api().get(url(a.p, a.s)))).toHaveProperty('status', 401);
  });
});
