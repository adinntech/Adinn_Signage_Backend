import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import type { Express } from 'express';
import { io as client, type Socket } from 'socket.io-client';

// Phase 2.1 integration over the wire: the real Express app + the real `/tracking` Socket.IO namespace listening on a TCP port, a real
// socket.io-client, an ISOLATED in-memory MongoDB (never the shared Atlas data) and a MOCKED road provider (no Google request).
// Proves: health, namespace auth, project-room authorisation, route-state lifecycle PENDING / COMPLETED / FAILED / UNAVAILABLE as received
// by a browser-like client, the record is in the DB when its event arrives, no geometry / device id on the wire, cross-project isolation,
// REST recovery after a reconnect, and session-end processing.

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
let counter = 0;
let rr: typeof import('../src/modules/project-lifecycle/road-route');
let mode: 'ok' | 'quota' | 'noroad' = 'ok';
let calls = 0;
const contact = { name: 'Suresh Kumar', email: 'suresh@client.example', phone: '9876543210' };

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'signage-rsock-'));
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
  envRef.TRACKING_ROAD_ROUTE = 'GOOGLE'; envRef.GOOGLE_MAPS_API_KEY = 'test-key-not-real'; envRef.TRACKING_ROAD_ROUTE_RETRY_DELAY_MS = 0;
  rr = await import('../src/modules/project-lifecycle/road-route');
  rr.setRoadProviderForTests(async (w) => {
    calls++;
    if (mode === 'quota') throw new rr.RoadServiceError('Road service answered 429 RESOURCE_EXHAUSTED', 'QUOTA_EXCEEDED', false);
    return w.slice(1).map((b, i) => (mode === 'noroad' ? null : { distanceM: 700, path: [[w[i]!.lat, w[i]!.lng], [(w[i]!.lat + b.lat) / 2, 78.1005], [b.lat, b.lng]] as [number, number][] }));
  });
  const { User } = await import('../src/modules/users/user.model');
  const { hashPassword } = await import('../src/modules/auth/auth.service');
  app = (await import('../src/app')).createApp();
  for (const [key, role] of [['BD', 'BD'], ['OPS', 'OPERATIONS'], ['OPS2', 'OPERATIONS'], ['EXEC', 'RECCE_EXECUTIVE'], ['FIN', 'FINANCE'], ['CS', 'CLIENT_SERVICING']] as const) {
    const u = await User.create({ name: key, email: `${key.toLowerCase()}@t.com`, role, passwordHash: await hashPassword('Passw0rd!x') });
    uid[key] = String(u._id);
    tokens[key] = (await api().post('/api/v1/auth/login').send({ email: `${key.toLowerCase()}@t.com`, password: 'Passw0rd!x' })).body.data.accessToken;
  }
  clientId = (await api().post('/api/v1/clients').set(as('BD')).send({ name: 'Wire Client', code: 'WIR' })).body.data._id;
  server = app.listen(0);
  const { initConnectSocket, closeConnectSocket } = await import('../src/modules/connect/connect.hub');
  const { initTrackingSocket } = await import('../src/modules/project-lifecycle/tracking.socket');
  initTrackingSocket(initConnectSocket(server));
  closeAll = () => { closeConnectSocket(); server.close(); };
}, 120_000);
const opened: Socket[] = [];
afterAll(async () => {
  for (const s of opened) s.close();
  closeAll();
  rr.setRoadProviderForTests(null);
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
let seq = 0;
const k = () => `wire-${Date.now()}-${++seq}`;

async function session(ops: 'OPS' | 'OPS2' = 'OPS') {
  counter++;
  const projectId = (await api().post('/api/v1/projects').set(as('BD')).send({ clientId, campaign: `Wire ${counter}`, status: 'DRAFT', requirementType: 'SHOP_DETAILS', expectedShops: 1, startDate: '2026-11-01', targetDate: '2026-12-01', district: 'Madurai', contacts: [contact] })).body.data._id as string;
  await api().post(`/api/v1/projects/${projectId}/assign`).set(as('BD')).send({ assigneeId: uid[ops] });
  const { Site } = await import('../src/modules/sites/site.model');
  await Site.create([{ project: projectId, seq: 1, scenario: 'MEASUREMENT_REQUIRED', siteCode: `WR${counter}-S1`, shopName: `W${counter}`, dealerName: 'D', district: 'Madurai', mobile: `98455${String(10000 + counter)}`, lat: 9.9, lng: 78.1, channel: 'IN_HOUSE', assignedTo: uid.EXEC, assignedToAt: new Date() }]);
  expect((await api().post(`/api/v1/recce/projects/${projectId}/lifecycle/start`).set(as('EXEC')).send({ idempotencyKey: k(), deviceId: 'phone-EXEC', gps: { lat: 9.9, lng: 78.1, accuracy: 10 } })).status).toBe(200);
  const sid = (await api().get(`/api/v1/recce/projects/${projectId}/lifecycle`).set(as('EXEC'))).body.data.activeSession.id as string;
  const { ProjectWorkSession, LocationFix } = await import('../src/modules/project-lifecycle/lifecycle.model');
  const startedAt = new Date(Date.now() - 3 * 3_600_000); // test data shaping: started 3 h ago, so readings below lie in the past
  await ProjectWorkSession.updateOne({ _id: sid }, { $set: { startedAt } });
  await LocationFix.updateOne({ eventId: `lifecycle:${sid}:START` }, { $set: { capturedAt: startedAt } });
  await LocationFix.insertMany([10, 20, 30].map((m, i) => ({ eventId: `w-${sid}-${m}`, user: uid.EXEC, deviceId: 'phone-EXEC', capturedAt: new Date(+startedAt + m * 60_000), receivedAt: new Date(), lat: 9.905 + i * 0.0054, lng: 78.1, accuracy: 12, source: 'PERIODIC', verification: 'ACCEPTED', sessions: [sid], projects: [projectId] })));
  return { projectId, sid };
}
const base = (p: string, s: string) => `/api/v1/recce-review/tracking/projects/${p}/sessions/${s}`;
const road = (p: string, s: string) => api().get(`${base(p, s)}/road-route`).set(as('OPS'));

describe('route state over a real Socket.IO connection (isolated DB, mocked road service)', () => {
  it('health + namespace auth: anonymous / field / finance refused, office roles connect, another project\'s room is refused', async () => {
    const h = await request(url()).get('/api/v1/health');
    expect(h.status).toBe(200);
    expect(await sock('').then(() => 'OK', (e: Error) => e.message)).toBe('UNAUTHORIZED');
    expect(await sock(tokens.FIN!).then(() => 'OK', (e: Error) => e.message)).toBe('FORBIDDEN');
    expect(await sock(tokens.EXEC!).then(() => 'OK', (e: Error) => e.message)).toBe('FORBIDDEN');
    const { projectId } = await session('OPS');
    const other = await sock(tokens.OPS2!);
    expect(await other.emitWithAck('tracking:join', projectId)).toEqual({ ok: false, code: 'NOT_FOUND' });
    const cs = await sock(tokens.CS!);
    expect((await cs.emitWithAck('tracking:join', projectId)).ok).toBe(true);
  });

  it('PENDING -> COMPLETED reach the joined viewer only; the record is already stored when each event arrives; no geometry / device id', async () => {
    mode = 'ok';
    const { projectId, sid } = await session('OPS');
    const b = await session('OPS2'); // another project of another viewer
    const viewer = await sock(tokens.OPS!);
    expect((await viewer.emitWithAck('tracking:join', projectId)).ok).toBe(true);
    const outsider = await sock(tokens.OPS2!);
    expect((await outsider.emitWithAck('tracking:join', b.projectId)).ok).toBe(true);
    const got: Ev[] = [], leaked: Ev[] = [], storedAtArrival: string[] = [];
    const { RoadRouteRequest } = await import('../src/modules/project-lifecycle/road-route.model');
    viewer.on('tracking:route-state', (m: Ev) => { got.push(m); void RoadRouteRequest.findOne({ requestId: m.requestId as string }).lean().then((d) => storedAtArrival.push(`${m.status}:${d?.status ?? 'MISSING'}`)); });
    outsider.on('tracking:route-state', (m: Ev) => leaked.push(m));
    const r = await road(projectId, sid);
    expect(r.status).toBe(200);
    await until(() => storedAtArrival.length >= 2);
    expect(got.map((e) => e.status)).toEqual(['PENDING', 'COMPLETED']);
    expect(storedAtArrival[0]).toMatch(/^PENDING:(PENDING|COMPLETED)$/); // stored before the event (may already be COMPLETED when read back)
    expect(storedAtArrival[1]).toBe('COMPLETED:COMPLETED');
    for (const e of got) for (const key of ['lat', 'lng', 'path', 'polyline', 'encodedPolyline', 'deviceId', 'segments']) expect(e).not.toHaveProperty(key);
    expect(JSON.stringify(got)).not.toContain('phone-EXEC');
    expect(leaked).toHaveLength(0);
    expect(r.body.data.segments.filter((s: { kind: string }) => s.kind === 'ROAD').every((s: { state: string }) => s.state === 'CONFIRMED')).toBe(true);
  });

  it('FAILED (quota) and UNAVAILABLE (no road found) as received over the wire', async () => {
    const { projectId, sid } = await session('OPS');
    const viewer = await sock(tokens.OPS!);
    await viewer.emitWithAck('tracking:join', projectId);
    const got: Ev[] = [];
    viewer.on('tracking:route-state', (m: Ev) => got.push(m));
    mode = 'quota';
    const q = (await road(projectId, sid)).body.data;
    await until(() => got.length >= 2);
    expect([got[1]!.status, got[1]!.failureReason]).toEqual(['FAILED', 'QUOTA_EXCEEDED']);
    expect(q.segments.filter((s: { kind: string }) => s.kind !== 'STATIONARY').every((s: { state: string }) => s.state === 'FAILED')).toBe(true);
    mode = 'noroad';
    const n = (await road(projectId, sid)).body.data;
    await until(() => got.length >= 4);
    expect(got[3]!.status).toBe('COMPLETED'); // the service answered; it just has no road for these pairs
    expect(n.segments.filter((s: { kind: string }) => s.kind !== 'STATIONARY').every((s: { state: string; reason: string }) => s.state === 'UNAVAILABLE' && s.reason === 'NO_ROAD_FOUND')).toBe(true);
    mode = 'ok';
  });

  it('reconnect: what happened while disconnected is recovered through REST; session end opens the last batch over the wire', async () => {
    mode = 'ok';
    const { projectId, sid } = await session('OPS');
    const first = await sock(tokens.OPS!);
    await first.emitWithAck('tracking:join', projectId);
    first.close(); // offline
    const missed = (await road(projectId, sid)).body.data.routeState.requestId as string;
    const again = await sock(tokens.OPS!);
    expect((await again.emitWithAck('tracking:join', projectId)).ok).toBe(true);
    const got: Ev[] = [];
    again.on('tracking:route-state', (m: Ev) => got.push(m));
    const rest = (await api().get(`${base(projectId, sid)}/road-route/state`).set(as('OPS'))).body.data;
    expect(rest.latest.requestId).toBe(missed);
    expect(rest.latest.status).toBe('COMPLETED');
    expect(rest.lastCompletedAt).toBeTruthy();
    expect(got).toHaveLength(0); // nothing is replayed by the socket; REST is the recovery path
    const fe = await api().post(`${base(projectId, sid)}/force-end`).set(as('OPS')).send({ reason: 'Wire test end', confirm: true });
    expect(fe.status).toBe(200);
    await until(() => got.some((e) => e.trigger === 'SESSION_END'));
    const end = got.find((e) => e.trigger === 'SESSION_END')!;
    expect([end.status, end.sessionId, end.projectId]).toEqual(['PENDING', sid, projectId]);
    expect(calls).toBeGreaterThan(0);
  });
});
