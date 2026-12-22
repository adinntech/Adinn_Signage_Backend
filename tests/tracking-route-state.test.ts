import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import type { Express } from 'express';

// Phase 2: road-route generation state (metadata records + `tracking:route-state` events), retries, segment states, outstanding batches.
// The road service is MOCKED (setRoadProviderForTests) and the Socket.IO namespace is a FAKE that records emits: no Google request,
// no billing, no real socket. What is proven: ordering (record written before its event), trusted-input selection, isolation, dedupe,
// timeout / quota / retry handling, batching, session-end processing, REST recovery and access rules.

let mongod: MongoMemoryServer;
let app: Express;
let disconnectDb: () => Promise<unknown>;
let root: string;
const tokens: Record<string, string> = {};
const uid: Record<string, string> = {};
const as = (r: string) => ({ Authorization: `Bearer ${tokens[r]}` });
const api = () => request(app);
let clientId = '';
let counter = 0;
const contact = { name: 'Suresh Kumar', email: 'suresh@client.example', phone: '9876543210' };
let envRef: Record<string, unknown>;
let rr: typeof import('../src/modules/project-lifecycle/road-route');
let st: typeof import('../src/modules/project-lifecycle/road-route.state');

type Pt = { lat: number; lng: number; capturedAt: Date };
let inputs: Pt[][] = [];
let behaviour: (n: number) => 'ok' | 'timeout' | 'quota' | 'slow' = () => 'ok';
const events: { room: string; ev: string; p: Record<string, unknown> }[] = [];

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'signage-rstate-'));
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
  envRef = (await import('../src/config/env')).env as unknown as Record<string, unknown>;
  envRef.TRACKING_ROAD_ROUTE_RETRY_DELAY_MS = 0;
  rr = await import('../src/modules/project-lifecycle/road-route');
  st = await import('../src/modules/project-lifecycle/road-route.state');
  const bus = await import('../src/modules/project-lifecycle/tracking.bus');
  bus.setTrackingNamespace({ to: (room: string) => ({ emit: (ev: string, p: Record<string, unknown>) => { events.push({ room, ev, p }); return true; } }), in: () => ({ disconnectSockets: () => undefined }) } as never);
  let n = 0;
  rr.setRoadProviderForTests(async (w) => {
    inputs.push(w.map((p) => ({ lat: p.lat, lng: p.lng, capturedAt: p.capturedAt })));
    const b = behaviour(n++);
    if (b === 'timeout') throw new rr.RoadServiceError('Road service timed out', 'TIMEOUT', true);
    if (b === 'quota') throw new rr.RoadServiceError('Road service answered 429 RESOURCE_EXHAUSTED', 'QUOTA_EXCEEDED', false);
    if (b === 'slow') await new Promise((r) => setTimeout(r, 60));
    return w.slice(1).map((b2, i) => { const a = w[i]!; return { distanceM: 700, path: [[a.lat, a.lng], [(a.lat + b2.lat) / 2, a.lng + 0.0005], [b2.lat, b2.lng]] as [number, number][] }; });
  });
  const { User } = await import('../src/modules/users/user.model');
  const { hashPassword } = await import('../src/modules/auth/auth.service');
  app = (await import('../src/app')).createApp();
  for (const [key, role] of [['BD', 'BD'], ['OPS', 'OPERATIONS'], ['OPS2', 'OPERATIONS'], ['EXEC', 'RECCE_EXECUTIVE'], ['EXEC2', 'RECCE_EXECUTIVE'], ['FIN', 'FINANCE'], ['CS', 'CLIENT_SERVICING']] as const) {
    const u = await User.create({ name: key, email: `${key.toLowerCase()}@t.com`, role, passwordHash: await hashPassword('Passw0rd!x') });
    uid[key] = String(u._id);
    tokens[key] = (await api().post('/api/v1/auth/login').send({ email: `${key.toLowerCase()}@t.com`, password: 'Passw0rd!x' })).body.data.accessToken;
  }
  clientId = (await api().post('/api/v1/clients').set(as('BD')).send({ name: 'State Client', code: 'RST' })).body.data._id;
}, 120_000);
afterEach(() => {
  envRef.TRACKING_ROAD_ROUTE = 'GOOGLE'; envRef.GOOGLE_MAPS_API_KEY = 'test-key-not-real'; envRef.TRACKING_ROAD_ROUTE_RETRIES = 1;
  inputs = []; events.length = 0; behaviour = () => 'ok'; rr.resetRoadUsageForTests();
});
afterAll(async () => {
  rr.setRoadProviderForTests(null);
  (await import('../src/modules/project-lifecycle/tracking.bus')).setTrackingNamespace(null);
  await disconnectDb();
  await mongod.stop();
  fs.rmSync(root, { recursive: true, force: true });
});
const on = () => { envRef.TRACKING_ROAD_ROUTE = 'GOOGLE'; envRef.GOOGLE_MAPS_API_KEY = 'test-key-not-real'; };

let seq = 0;
const k = () => `rs-key-${Date.now()}-${++seq}`;
/** A started session of `who`, assigned project of `ops`. Returns its start time. */
async function session(who: 'EXEC' | 'EXEC2' = 'EXEC', ops: 'OPS' | 'OPS2' = 'OPS') {
  counter++;
  const projectId = (await api().post('/api/v1/projects').set(as('BD')).send({ clientId, campaign: `State ${counter}`, status: 'DRAFT', requirementType: 'SHOP_DETAILS', expectedShops: 1, startDate: '2026-11-01', targetDate: '2026-12-01', district: 'Madurai', contacts: [contact] })).body.data._id as string;
  await api().post(`/api/v1/projects/${projectId}/assign`).set(as('BD')).send({ assigneeId: uid[ops] });
  const { Site } = await import('../src/modules/sites/site.model');
  await Site.create([{ project: projectId, seq: 1, scenario: 'MEASUREMENT_REQUIRED', siteCode: `RS${counter}-S1`, shopName: `R${counter}`, dealerName: 'D', district: 'Madurai', mobile: `98444${String(10000 + counter)}`, lat: 9.9, lng: 78.1, channel: 'IN_HOUSE', assignedTo: uid[who], assignedToAt: new Date() }]);
  expect((await api().post(`/api/v1/recce/projects/${projectId}/lifecycle/start`).set(as(who)).send({ idempotencyKey: k(), deviceId: `phone-${who}`, gps: { lat: 9.9, lng: 78.1, accuracy: 10 } })).status).toBe(200);
  const sid = (await api().get(`/api/v1/recce/projects/${projectId}/lifecycle`).set(as(who))).body.data.activeSession.id as string;
  const { ProjectWorkSession, LocationFix } = await import('../src/modules/project-lifecycle/lifecycle.model');
  // Test data shaping: the session started 3 h ago (with its START fix), so readings at minutes after Start lie in the past.
  const startedAt = new Date(Date.now() - 3 * 3_600_000);
  await ProjectWorkSession.updateOne({ _id: sid }, { $set: { startedAt } });
  await LocationFix.updateOne({ eventId: `lifecycle:${sid}:START` }, { $set: { capturedAt: startedAt } });
  return { projectId, sid, t0: +startedAt, who };
}
/** Test data shaping: recorded readings at minutes after Start, 600 m apart (moving). */
async function fixes(sid: string, projectId: string, who: string, mins: number[], extra: Record<string, unknown> = {}, latBase = 9.905) {
  const { LocationFix, ProjectWorkSession } = await import('../src/modules/project-lifecycle/lifecycle.model');
  const s = await ProjectWorkSession.findById(sid).lean();
  await LocationFix.insertMany(mins.map((m, i) => ({ eventId: `rs-${sid}-${m}-${Math.random().toString(36).slice(2, 7)}`, user: uid[who], deviceId: `phone-${who}`, capturedAt: new Date(+s!.startedAt + m * 60_000), receivedAt: new Date(), lat: latBase + i * 0.0054, lng: 78.1, accuracy: 12, source: 'PERIODIC', verification: 'ACCEPTED', sessions: [sid], projects: [projectId], ...extra })));
}
const base = (p: string, s: string) => `/api/v1/recce-review/tracking/projects/${p}/sessions/${s}`;
const road = (u: string, p: string, s: string, day?: string) => api().get(`${base(p, s)}/road-route${day ? `?day=${day}` : ''}`).set(as(u));
const state = (u: string, p: string, s: string) => api().get(`${base(p, s)}/road-route/state`).set(as(u));
const routeEvents = () => events.filter((e) => e.ev === 'tracking:route-state');
const FORBIDDEN_KEYS = ['lat', 'lng', 'path', 'polyline', 'encodedPolyline', 'deviceId', 'segments', 'roadM', 'distanceM', 'key'];

describe('road-route state (mocked road service, fake socket)', () => {
  it('flag OFF: no record, no event, no provider call, no batch', async () => {
    envRef.TRACKING_ROAD_ROUTE = 'OFF';
    const { projectId, sid } = await session();
    await fixes(sid, projectId, 'EXEC', [10, 20, 30, 40, 50, 60, 70]);
    expect(await st.noteTrustedPoints([sid])).toEqual([]);
    const r = await road('OPS', projectId, sid);
    expect(r.body.data.enabled).toBe(false);
    expect(inputs).toHaveLength(0);
    expect(routeEvents()).toHaveLength(0);
    const { RoadRouteRequest } = await import('../src/modules/project-lifecycle/road-route.model');
    expect(await RoadRouteRequest.countDocuments({ session: sid })).toBe(0);
    const s = await state('OPS', projectId, sid);
    expect(s.status).toBe(200);
    expect(s.body.data.enabled).toBe(false);
    expect(s.body.data.latest).toBeNull();
  });

  it('flag ON: PENDING record + event before the call, COMPLETED after it; events hold ids/times only; segments carry state + id', async () => {
    on();
    const { projectId, sid } = await session();
    await fixes(sid, projectId, 'EXEC', [10, 20, 30, 80, 90]); // 30 -> 80 = 50 min GPS gap
    const { RoadRouteRequest } = await import('../src/modules/project-lifecycle/road-route.model');
    behaviour = () => { // at call time the PENDING record and its event already exist
      expect(routeEvents().map((e) => e.p.status)).toEqual(['PENDING']);
      return 'ok';
    };
    const r = await road('OPS', projectId, sid);
    expect(r.status).toBe(200);
    const d = r.body.data;
    expect(d.routeState.status).toBe('COMPLETED');
    const ev = routeEvents();
    expect(ev.map((e) => e.p.status)).toEqual(['PENDING', 'COMPLETED']);
    expect(ev.every((e) => e.room === `proj:${projectId}` && e.p.sessionId === sid && e.p.projectId === projectId && e.p.requestId === d.routeState.requestId && e.p.v === 1)).toBe(true);
    for (const e of ev) for (const key of FORBIDDEN_KEYS) expect(e.p).not.toHaveProperty(key);
    const rec = await RoadRouteRequest.findOne({ requestId: d.routeState.requestId }).lean();
    expect(rec!.status).toBe('COMPLETED');
    expect(rec!.transitions.map((t) => t.status)).toEqual(['PENDING', 'COMPLETED']);
    expect(JSON.stringify(rec)).not.toMatch(/"(path|polyline|encodedPolyline|lat|lng|deviceId)"/); // metadata only: no geometry, no coordinates
    // Gap: never a segment and never inside a request window; the two runs are separate windows in time order.
    expect(d.gaps).toHaveLength(1);
    for (const w of inputs) for (let i = 1; i < w.length; i++) expect(+w[i]!.capturedAt - +w[i - 1]!.capturedAt).toBeLessThanOrEqual(30 * 60_000);
    for (const w of inputs) for (let i = 1; i < w.length; i++) expect(+w[i]!.capturedAt).toBeGreaterThan(+w[i - 1]!.capturedAt);
    const states = d.segments.map((x: { state: string }) => x.state);
    expect(states.every((x: string) => x === 'CONFIRMED')).toBe(true);
    expect(d.segments.every((x: { segmentId: string; fromAt: string; toAt: string }) => x.segmentId === `${sid}:${Date.parse(x.fromAt)}:${Date.parse(x.toAt)}`)).toBe(true);
  });

  it('OTHER_DEVICE and ON_DEMAND readings never reach the road service; another session / person / project never mixes', async () => {
    on();
    const a = await session('EXEC', 'OPS');
    const b = await session('EXEC2', 'OPS2');
    await fixes(a.sid, a.projectId, 'EXEC', [10, 20, 30]);
    await fixes(a.sid, a.projectId, 'EXEC', [15], { deviceId: 'someone-else', verification: 'OTHER_DEVICE' }, 12.5);
    await fixes(a.sid, a.projectId, 'EXEC', [25], { source: 'ON_DEMAND', verification: 'ACCEPTED' }, 13.5);
    await fixes(b.sid, b.projectId, 'EXEC2', [12, 22, 32], {}, 11.0);
    await road('OPS', a.projectId, a.sid);
    const lats = inputs.flat().map((p) => p.lat);
    expect(lats.length).toBeGreaterThan(0);
    expect(lats.some((x) => x >= 11)).toBe(false); // nothing from the other phone, the manual reading or the other session
    const ev = routeEvents();
    expect(ev.every((e) => e.room === `proj:${a.projectId}` && e.p.sessionId === a.sid && e.p.personId === uid.EXEC)).toBe(true);
    // The other project's viewer cannot read this session (project scope) and gets no event for it.
    expect((await state('OPS2', a.projectId, a.sid)).status).toBe(404);
  });

  it('duplicate concurrent loads share one build: one record, one provider call', async () => {
    on();
    const { projectId, sid } = await session();
    await fixes(sid, projectId, 'EXEC', [10, 20, 30]);
    behaviour = () => 'slow';
    const [x, y] = await Promise.all([road('OPS', projectId, sid), road('OPS', projectId, sid)]);
    expect(x.body.data.routeState.requestId).toBe(y.body.data.routeState.requestId);
    expect(inputs).toHaveLength(1);
    const { RoadRouteRequest } = await import('../src/modules/project-lifecycle/road-route.model');
    expect(await RoadRouteRequest.countDocuments({ session: sid, trigger: 'VIEW' })).toBe(1);
  });

  it('timeout: one bounded retry then COMPLETED; always-timeout stops after 1 + RETRIES calls as FAILED (no road drawn)', async () => {
    on();
    const { projectId, sid } = await session();
    await fixes(sid, projectId, 'EXEC', [10, 20, 30]);
    let c = 0;
    behaviour = () => (c++ === 0 ? 'timeout' : 'ok'); // first call times out, the retry answers
    const ok = (await road('OPS', projectId, sid)).body.data;
    expect(ok.routeState.status).toBe('COMPLETED');
    expect(ok.routeState.retryCount).toBe(1);
    expect(inputs).toHaveLength(2);
    inputs = []; events.length = 0;
    behaviour = () => 'timeout';
    envRef.TRACKING_ROAD_ROUTE_RETRIES = 2;
    const bad = (await road('OPS', projectId, sid)).body.data;
    expect(inputs).toHaveLength(3);
    expect(bad.routeState.status).toBe('FAILED');
    expect(bad.routeState.failureReason).toBe('TIMEOUT');
    expect(bad.segments.filter((s: { kind: string }) => s.kind !== 'STATIONARY').every((s: { state: string; kind: string; path: unknown }) => s.state === 'FAILED' && s.kind === 'UNRESOLVED' && s.path === null)).toBe(true);
    expect(routeEvents().map((e) => [e.p.status, e.p.failureReason])).toEqual([['PENDING', null], ['FAILED', 'TIMEOUT']]);
  });

  it('quota exceeded: no retry, FAILED with QUOTA_EXCEEDED; daily budget: pairs stay PENDING (never drawn as road)', async () => {
    on();
    const { projectId, sid } = await session();
    await fixes(sid, projectId, 'EXEC', [10, 20, 30]);
    behaviour = () => 'quota';
    const q = (await road('OPS', projectId, sid)).body.data;
    expect(inputs).toHaveLength(1);
    expect(q.routeState.failureReason).toBe('QUOTA_EXCEEDED');
    expect(q.routeState.status).toBe('FAILED');
    envRef.TRACKING_ROAD_ROUTE_DAILY_BUDGET = 1;
    inputs = []; behaviour = () => 'ok';
    await road('OPS', projectId, sid); // takes the only request of the day
    const b = (await road('OPS', projectId, sid)).body.data;
    expect(b.routeState.failureReason).toBe('DAILY_BUDGET_REACHED');
    expect(b.segments.filter((s: { kind: string }) => s.kind !== 'STATIONARY').every((s: { state: string }) => s.state === 'PENDING')).toBe(true);
    envRef.TRACKING_ROAD_ROUTE_DAILY_BUDGET = 300;
  });

  it('batches: one PENDING batch per BATCH_POINTS new readings (idempotent), session end closes the rest, a view build settles them', async () => {
    on();
    const { projectId, sid } = await session();
    const { RoadRouteRequest } = await import('../src/modules/project-lifecycle/road-route.model');
    await fixes(sid, projectId, 'EXEC', [10, 20, 30]);
    expect(await st.noteTrustedPoints([sid])).toEqual([]); // START + 3 = 4 < 6: no batch yet, no provider call
    await fixes(sid, projectId, 'EXEC', [40, 50, 60], {}, 9.93);
    const [one, two] = await Promise.all([st.noteTrustedPoints([sid]), st.noteTrustedPoints([sid])]);
    expect([...one, ...two]).toHaveLength(1); // concurrent ingests open ONE batch
    expect(inputs).toHaveLength(0); // a batch never calls the road service on its own
    const batch = await RoadRouteRequest.findOne({ session: sid, trigger: 'BATCH' }).lean();
    expect(batch!.status).toBe('PENDING');
    expect(batch!.inputPoints).toBe(7);
    expect(routeEvents().filter((e) => e.p.trigger === 'BATCH').map((e) => e.p.status)).toEqual(['PENDING']);
    await fixes(sid, projectId, 'EXEC', [70, 80], {}, 9.97);
    // Session end (Operations Force End path) closes the remainder as a SESSION_END batch.
    const fe = await api().post(`${base(projectId, sid)}/force-end`).set(as('OPS')).send({ reason: 'Test end of session', confirm: true });
    expect(fe.status).toBe(200);
    const end = await RoadRouteRequest.findOne({ session: sid, trigger: 'SESSION_END' }).lean();
    expect(end!.status).toBe('PENDING');
    expect(end!.inputPoints).toBe(2);
    expect(+end!.fromAt!).toBe(+batch!.toAt!);
    const outstanding = (await state('OPS', projectId, sid)).body.data.outstanding;
    expect(outstanding.map((o: { trigger: string }) => o.trigger).sort()).toEqual(['BATCH', 'SESSION_END']);
    events.length = 0;
    const v = (await road('OPS', projectId, sid)).body.data;
    const settled = await RoadRouteRequest.find({ session: sid, trigger: { $in: ['BATCH', 'SESSION_END'] } }).lean();
    expect(settled.every((x) => x.status === 'COMPLETED' && x.resolvedBy === v.routeState.requestId)).toBe(true);
    const seen = routeEvents().map((e) => `${e.p.trigger}:${e.p.status}`);
    expect(seen).toEqual(['VIEW:PENDING', 'VIEW:COMPLETED', 'BATCH:COMPLETED', 'SESSION_END:COMPLETED']);
    const after = (await state('OPS', projectId, sid)).body.data;
    expect(after.outstanding).toHaveLength(0);
    expect(after.latest.status).toBe('COMPLETED');
    expect(after.lastCompletedAt).toBeTruthy();
  });

  it('real ingest path opens a batch after trusted readings; a view left PENDING by a restart reads FAILED / INTERRUPTED', async () => {
    on();
    const { projectId, sid } = await session();
    const { ProjectWorkSession } = await import('../src/modules/project-lifecycle/lifecycle.model');
    const s = await ProjectWorkSession.findById(sid).lean();
    const fx = Array.from({ length: 6 }, (_, i) => ({ eventId: `ing-${sid}-${i}`, capturedAt: new Date(+s!.startedAt + (i + 1) * 10 * 60_000).toISOString(), lat: 9.91 + i * 0.0054, lng: 78.1, accuracy: 12, source: 'PERIODIC', sessionIds: [sid] }));
    const r = await api().post('/api/v1/recce/tracking/fixes').set(as('EXEC')).send({ deviceId: 'phone-EXEC', fixes: fx, faults: [] });
    expect(r.status).toBe(200);
    expect(r.body.data.accepted).toHaveLength(6);
    const { RoadRouteRequest } = await import('../src/modules/project-lifecycle/road-route.model');
    expect(await RoadRouteRequest.countDocuments({ session: sid, trigger: 'BATCH', status: 'PENDING' })).toBe(1);
    // Same batch again (phone retry): duplicates are not new readings, no second batch.
    await api().post('/api/v1/recce/tracking/fixes').set(as('EXEC')).send({ deviceId: 'phone-EXEC', fixes: fx, faults: [] });
    expect(await RoadRouteRequest.countDocuments({ session: sid, trigger: 'BATCH' })).toBe(1);
    const { Types } = await import('mongoose');
    await RoadRouteRequest.create({ requestId: 'rv_stale_test', project: projectId, session: sid, person: new Types.ObjectId(uid.EXEC), trigger: 'VIEW', status: 'PENDING', createdAt: new Date(Date.now() - 10 * 60_000) });
    const latest = (await state('OPS', projectId, sid)).body.data.latest;
    expect(latest.requestId).toBe('rv_stale_test');
    expect([latest.status, latest.failureReason]).toEqual(['FAILED', 'INTERRUPTED']);
  });

  it('state endpoint access: OPS / CS read; field, finance and anonymous are refused', async () => {
    on();
    const { projectId, sid } = await session();
    expect((await state('OPS', projectId, sid)).status).toBe(200);
    expect((await state('EXEC', projectId, sid)).status).toBe(403);
    expect((await state('FIN', projectId, sid)).status).toBe(403);
    expect((await api().get(`${base(projectId, sid)}/road-route/state`)).status).toBe(401);
  });
});

describe('Phase 2.1: one trusted eligibility rule for batches, road input, route and distance', () => {
  const routeView = (p: string, s: string) => api().get(`${base(p, s)}/route`).set(as('OPS'));
  async function shape(sid: string, set: Record<string, unknown>, unset: Record<string, 1> = {}) {
    const { ProjectWorkSession } = await import('../src/modules/project-lifecycle/lifecycle.model');
    await ProjectWorkSession.updateOne({ _id: sid }, { ...(Object.keys(set).length ? { $set: set } : {}), ...(Object.keys(unset).length ? { $unset: unset } : {}) });
  }
  const batchOf = async (sid: string) => (await import('../src/modules/project-lifecycle/road-route.model')).RoadRouteRequest.findOne({ session: sid, trigger: { $in: ['BATCH', 'SESSION_END'] } }).sort({ createdAt: -1 }).lean();

  it('legacy unbound: batch count = route total points = road input; other phone excluded everywhere', async () => {
    on();
    const { projectId, sid } = await session();
    await shape(sid, {}, { deviceId: 1 });
    await fixes(sid, projectId, 'EXEC', [10, 20, 30, 40, 50, 60]);
    await fixes(sid, projectId, 'EXEC', [12, 22, 32, 42], { deviceId: 'second-phone', verification: 'ACCEPTED' }, 12.5);
    const [id] = await st.noteTrustedPoints([sid]);
    expect(id).toBeTruthy();
    const b = await batchOf(sid);
    const r = (await routeView(projectId, sid)).body.data;
    expect(b!.inputPoints).toBe(r.totalPoints); // START + 6 own readings, the same set the route counts
    expect(r.totalPoints).toBe(7);
    expect(r.otherDevicePoints).toBe(4);
    await road('OPS', projectId, sid);
    expect(inputs.flat().some((p) => p.lat >= 12)).toBe(false);
  });

  it('bound session: only the bound phone counts (the Start phone id on the session does not override the binding)', async () => {
    on();
    const { projectId, sid } = await session();
    await shape(sid, { 'tracking.boundDeviceId': 'bound-phone' });
    await fixes(sid, projectId, 'EXEC', [10, 20, 30, 40, 50, 60]); // phone-EXEC, not the bound phone
    await fixes(sid, projectId, 'EXEC', [15, 25], { deviceId: 'bound-phone' }, 11.0);
    expect(await st.noteTrustedPoints([sid])).toEqual([]); // 2 bound readings < 6
    const r = (await routeView(projectId, sid)).body.data;
    expect(r.totalPoints).toBe(2);
  });

  it('unknown owner (no phone id anywhere): only OTHER_DEVICE is dropped, ownership flagged for review, batch and route agree', async () => {
    on();
    const { projectId, sid } = await session();
    await shape(sid, {}, { deviceId: 1 });
    const { LocationFix } = await import('../src/modules/project-lifecycle/lifecycle.model');
    await LocationFix.updateOne({ eventId: `lifecycle:${sid}:START` }, { $set: { deviceId: null } });
    await fixes(sid, projectId, 'EXEC', [10, 20, 30], { deviceId: 'phone-a' });
    await fixes(sid, projectId, 'EXEC', [40, 50], { deviceId: 'phone-b' }, 9.92);
    await fixes(sid, projectId, 'EXEC', [45], { deviceId: 'phone-c', verification: 'OTHER_DEVICE' }, 13.0);
    const [id] = await st.noteTrustedPoints([sid]);
    expect(id).toBeTruthy();
    const r = (await routeView(projectId, sid)).body.data;
    expect(r.ownershipReview).toBe(true);
    expect((await batchOf(sid))!.inputPoints).toBe(r.totalPoints);
    expect(r.totalPoints).toBe(6);
  });

  it('ON_DEMAND and low-accuracy readings never count toward a batch (same route rules)', async () => {
    on();
    const { projectId, sid } = await session();
    await fixes(sid, projectId, 'EXEC', [10, 20, 30, 40]);
    await fixes(sid, projectId, 'EXEC', [15, 25], { source: 'ON_DEMAND' }, 12.0);
    await fixes(sid, projectId, 'EXEC', [35], { accuracy: 900 }, 9.98);
    expect(await st.noteTrustedPoints([sid])).toEqual([]); // START + 4 = 5 < 6
  });

  it('late offline reading: real ingest -> one LATE batch (no duplicate), one fresh route in capture order, late batch settled', async () => {
    on();
    const { projectId, sid, t0 } = await session();
    await fixes(sid, projectId, 'EXEC', [10, 20, 30, 40, 50]);
    const [first] = await st.noteTrustedPoints([sid]);
    expect(first).toBeTruthy(); // START + 5
    events.length = 0;
    // A valid reading captured at minute 25 (inside the batched range) arrives now from the owning phone.
    const late = { eventId: `late-${sid}`, capturedAt: new Date(t0 + 25 * 60_000).toISOString(), lat: 9.9125, lng: 78.1003, accuracy: 12, source: 'PERIODIC', sessionIds: [sid] };
    const up = await api().post('/api/v1/recce/tracking/fixes').set(as('EXEC')).send({ deviceId: 'phone-EXEC', fixes: [late], faults: [] });
    expect(up.body.data.accepted).toEqual([late.eventId]);
    const { RoadRouteRequest } = await import('../src/modules/project-lifecycle/road-route.model');
    const lateRecs = await RoadRouteRequest.find({ session: sid, late: true }).lean();
    expect(lateRecs).toHaveLength(1);
    expect(+lateRecs[0]!.toAt!).toBe(t0 + 25 * 60_000);
    const ev = routeEvents().find((e) => e.p.late === true);
    expect(ev?.p.status).toBe('PENDING');
    // Phone retry of the same reading and a second trigger: no second late batch.
    await api().post('/api/v1/recce/tracking/fixes').set(as('EXEC')).send({ deviceId: 'phone-EXEC', fixes: [late], faults: [] });
    await st.noteTrustedPoints([sid]);
    expect(await RoadRouteRequest.countDocuments({ session: sid, late: true })).toBe(1);
    // Two screens refresh at once: one build, one provider call set; the late point is inside, in capture order.
    behaviour = () => 'slow';
    const [x, y] = await Promise.all([road('OPS', projectId, sid), road('OPS', projectId, sid)]);
    expect(x.body.data.routeState.requestId).toBe(y.body.data.routeState.requestId);
    expect(x.body.data.routeState.builtAt).toBeTruthy();
    const sent = inputs.flat();
    expect(sent.some((p) => +p.capturedAt === t0 + 25 * 60_000)).toBe(true);
    for (const w of inputs) for (let i = 1; i < w.length; i++) expect(+w[i]!.capturedAt).toBeGreaterThan(+w[i - 1]!.capturedAt);
    expect((await RoadRouteRequest.findOne({ session: sid, late: true }).lean())!.status).toBe('COMPLETED');
  });
});
