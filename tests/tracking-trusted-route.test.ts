import { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import type { Express } from 'express';

/**
 * Trusted GPS route integrity (Phase 1 of the tracking enhancement): a session's route, distance, stationary time, timeline, live location
 * and live map events come only from the phone that owns the session. Raw readings of another phone stay stored (never deleted).
 * Real HTTP + in-memory MongoDB; socket namespace replaced by a recorder.
 */
let mongod: MongoMemoryServer;
let app: Express;
let disconnectDb: () => Promise<unknown>;
let root: string;
let envRef: { trackingDeviceBound: boolean };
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
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'signage-trusted-'));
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
  envRef = (await import('../src/config/env')).env as unknown as { trackingDeviceBound: boolean };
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
    clientId = (await api().post('/api/v1/clients').set(as('BD')).send({ name: 'Trust Client', code: 'TRS' })).body.data._id;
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
beforeEach(() => { envRef.trackingDeviceBound = true; emits.length = 0; });

const GPS = { lat: 9.9, lng: 78.1, accuracy: 12 };
let seq = 0;
const k = () => `bind-key-${Date.now()}-${++seq}`;

async function makeProject(n: number, channel: 'IN_HOUSE' | 'VENDOR', person = 'EXEC') {
  counter++;
  const projectId = (await api().post('/api/v1/projects').set(as('BD')).send({ clientId, campaign: `Trust ${counter}`, status: 'DRAFT', requirementType: 'SHOP_DETAILS', expectedShops: Math.max(n, 1), startDate: '2026-11-01', targetDate: '2026-12-01', district: 'Madurai', contacts: [contact] })).body.data._id as string;
  await api().post(`/api/v1/projects/${projectId}/assign`).set(as('BD')).send({ assigneeId: uid.OPS });
  const { Site } = await import('../src/modules/sites/site.model');
  for (let i = 0; i < n; i++) {
    const base = { project: projectId, seq: i + 1, scenario: 'MEASUREMENT_REQUIRED', siteCode: `TR${counter}-S${i + 1}`, shopName: `B${counter}-${i}`, dealerName: `Dealer ${counter}-${i}`, district: 'Madurai', mobile: `9843${String(400000 + counter * 100 + i)}`, lat: 9.9, lng: 78.1 };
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

const R = '/api/v1/recce-review/tracking/projects';
const overall = (p: string, q = '') => api().get(`${R}/${p}/overall-route${q}`).set(as('OPS'));
const route = (p: string, s: string) => api().get(`${R}/${p}/sessions/${s}/route`).set(as('OPS'));
const liveV = (p: string) => api().get(`${R}/${p}/live`).set(as('OPS'));
const list = (p: string) => api().get(`${R}/${p}/sessions`).set(as('OPS'));
/** Moving phone A: about 1.1 km further every reading; stationary phone B: always at the start place. Interleaved in time. */
const at = (minsAgo: number, lat: number, sessionIds: string[]) => fix(minsAgo, sessionIds, { lat, lng: 78.1, accuracy: 10 });
async function twoPhones(s: string) {
  // Test data only: the START reading is moved to the (already moved) session start, so the journey starts there.
  const { LocationFix, ProjectWorkSession } = await import('../src/modules/project-lifecycle/lifecycle.model');
  const st = (await ProjectWorkSession.findById(s).lean())!.startedAt;
  await LocationFix.updateOne({ eventId: `lifecycle:${s}:START` }, { $set: { capturedAt: st } });
  const a = [at(50, 9.91, [s]), at(40, 9.92, [s]), at(30, 9.93, [s]), at(20, 9.94, [s])];
  const b = [at(48, 9.9, [s]), at(38, 9.9, [s]), at(28, 9.9, [s]), at(18, 9.9, [s])];
  expect((await post('EXEC', a, { deviceId: 'phone-A' })).status).toBe(200);
  expect((await post('EXEC', b, { deviceId: 'phone-B' })).status).toBe(200);
  return { a, b };
}

describe('trusted route: older unbound session (owner = the Start phone)', () => {
  let p = '', s = '';
  let ab: Awaited<ReturnType<typeof twoPhones>>;
  const sent: Emit[] = [];
  beforeAll(async () => {
    envRef.trackingDeviceBound = false; // an older session: no binding
    p = await makeProject(1, 'IN_HOUSE');
    expect((await startOn('EXEC', p, 'phone-A')).status).toBe(200);
    s = await sid('EXEC', p);
    emits.length = 0;
    ab = await twoPhones(s);
    sent.push(...emits);
  });

  it('keeps every raw reading stored (attached + OTHER_DEVICE for the second phone), nothing deleted', async () => {
    const { LocationFix } = await import('../src/modules/project-lifecycle/lifecycle.model');
    const b = await LocationFix.find({ eventId: { $in: ab.b.map((x) => x.eventId) } }).lean();
    expect(b).toHaveLength(4);
    expect(b.every((f) => f.verification === 'OTHER_DEVICE' && f.deviceId === 'phone-B' && f.sessions.map(String).includes(s))).toBe(true);
    const a = await LocationFix.find({ eventId: { $in: ab.a.map((x) => x.eventId) } }).lean();
    expect(a.every((f) => f.verification !== 'OTHER_DEVICE' && f.deviceId === 'phone-A')).toBe(true);
  });

  it('overall route, session route, distance, stationary and timeline use the Start phone only', async () => {
    const o = (await overall(p)).body.data.sessions.find((x: { id: string }) => x.id === s);
    expect(o.points.every((x: { lat: number; source: string }) => x.source === 'START' || x.lat > 9.905)).toBe(true);
    expect(o.otherDevicePoints).toBe(4);
    expect(o.ownershipReview).toBe(false);
    // A-only path: start -> 9.91 -> 9.92 -> 9.93 -> 9.94 (~4.4 km). With B mixed in it would zig-zag back to 9.9 each time (> 10 km).
    expect(o.distanceM).toBeGreaterThan(4000);
    expect(o.distanceM).toBeLessThan(5000);
    expect(o.analysis.path.every((x: { lat: number }, i: number) => i === 0 || x.lat > 9.905)).toBe(true);
    const r = (await route(p, s)).body.data;
    expect(r.distanceM).toBe(o.distanceM);
    expect(r.totalPoints).toBe(o.acceptedPoints);
    expect(r.otherDevicePoints).toBe(4);
    expect(r.points.some((x: { at: string }) => ab.b.some((b) => new Date(b.capturedAt).getTime() === new Date(x.at).getTime()))).toBe(false);
    const row = (await list(p)).body.data.items.find((x: { id?: string; sessionId?: string }) => (x.id ?? x.sessionId) === s);
    expect(Math.round(row.distanceM)).toBe(o.distanceM); // the list keeps its unrounded value (unchanged); same trusted points
  });

  it('live location and live view never show the second phone', async () => {
    const o = (await overall(p)).body.data.sessions.find((x: { id: string }) => x.id === s);
    expect(o.lastLocation.lat).toBeCloseTo(9.94, 5);
    const lv = (await liveV(p)).body.data.persons.find((x: { sessionId: string }) => x.sessionId === s);
    expect(lv.lastLocation.lat).toBeCloseTo(9.94, 5);
    expect(lv.distanceTravelledM).toBe(o.distanceM);
    expect(lv.otherDevicePoints).toBe(4);
    const { ProjectWorkSession } = await import('../src/modules/project-lifecycle/lifecycle.model');
    const doc = await ProjectWorkSession.findById(s).lean();
    expect(doc!.tracking!.lastFix!.lat).toBeCloseTo(9.94, 5); // the stored live location was never moved by phone B
  });

  it('socket: no live update for the second phone, normal updates for the Start phone', async () => {
    const gps = sent.filter((e) => e.event === 'tracking:gps-persisted');
    expect(gps.map((e) => e.payload.eventId).sort()).toEqual(ab.a.map((x) => x.eventId).sort());
    expect(gps.every((e) => !('deviceId' in e.payload))).toBe(true);
  });

  it('a repeated upload (offline retry) is idempotent and adds no route point', async () => {
    const before = (await route(p, s)).body.data;
    const again = await post('EXEC', [ab.a[1]], { deviceId: 'phone-A' });
    expect(again.body.data.duplicate).toEqual([ab.a[1]!.eventId]);
    const after = (await route(p, s)).body.data;
    expect(after.totalPoints).toBe(before.totalPoints);
    expect(after.distanceM).toBe(before.distanceM);
  });

  it('a late offline reading of the Start phone is placed by capture time', async () => {
    const late = at(45, 9.915, [s]);
    expect((await post('EXEC', [late], { deviceId: 'phone-A' })).body.data.accepted).toEqual([late.eventId]);
    const r = (await route(p, s)).body.data;
    const times = r.points.map((x: { at: string }) => +new Date(x.at));
    expect([...times].sort((x, y) => x - y)).toEqual(times);
    expect(r.points.some((x: { lat: number }) => Math.abs(x.lat - 9.915) < 1e-9)).toBe(true);
  });
});

describe('trusted route: older session whose owner comes from the START reading', () => {
  it('uses the START reading phone when the session has no stored device', async () => {
    envRef.trackingDeviceBound = false;
    const p = await makeProject(1, 'IN_HOUSE');
    expect((await startOn('EXEC', p, 'phone-A')).status).toBe(200);
    const s = await sid('EXEC', p);
    const { ProjectWorkSession } = await import('../src/modules/project-lifecycle/lifecycle.model');
    await ProjectWorkSession.updateOne({ _id: s }, { $set: { deviceId: null } }); // test data only: an older record without the field
    await twoPhones(s);
    const o = (await overall(p)).body.data.sessions.find((x: { id: string }) => x.id === s);
    expect(o.otherDevicePoints).toBe(4);
    expect(o.ownershipReview).toBe(false);
    expect(o.points.every((x: { lat: number; source: string }) => x.source === 'START' || x.lat > 9.905)).toBe(true);
  });
});

describe('trusted route: owner unknown', () => {
  it('flags ownershipReview, guesses nothing and keeps the earlier behaviour', async () => {
    envRef.trackingDeviceBound = false;
    const p = await makeProject(1, 'IN_HOUSE');
    expect((await startOn('EXEC', p)).status).toBe(200); // no device id at Start
    const s = await sid('EXEC', p);
    await twoPhones(s);
    const { LocationFix, ProjectWorkSession } = await import('../src/modules/project-lifecycle/lifecycle.model');
    const doc = await ProjectWorkSession.findById(s).lean();
    expect(doc!.deviceId ?? null).toBeNull();
    expect(doc!.tracking!.boundDeviceId ?? null).toBeNull(); // never bound or rebound by a read
    const o = (await overall(p)).body.data.sessions.find((x: { id: string }) => x.id === s);
    expect(o.ownershipReview).toBe(true);
    expect(o.otherDevicePoints).toBe(0); // nothing silently excluded
    expect((await route(p, s)).body.data.ownershipReview).toBe(true);
    const n = await LocationFix.countDocuments({ sessions: s });
    expect(n).toBe(9); // START + 4 + 4, all kept
  });
  it('a single phone without a Start device is not flagged', async () => {
    envRef.trackingDeviceBound = false;
    const p = await makeProject(1, 'IN_HOUSE');
    await startOn('EXEC', p);
    const s = await sid('EXEC', p);
    await post('EXEC', [at(30, 9.91, [s])], { deviceId: 'phone-A' });
    const o = (await overall(p)).body.data.sessions.find((x: { id: string }) => x.id === s);
    expect(o.ownershipReview).toBe(false);
    expect(o.otherDevicePoints).toBe(0);
  });
});

describe('trusted route: bound session (Phase 1 binding unchanged)', () => {
  it('the second phone never reaches the route; nothing is rebound', async () => {
    envRef.trackingDeviceBound = true;
    const p = await makeProject(1, 'IN_HOUSE');
    expect((await startOn('EXEC', p, 'phone-A')).status).toBe(200);
    const s = await sid('EXEC', p);
    const r = await post('EXEC', [at(30, 9.9, [s])], { deviceId: 'phone-B' });
    expect(r.body.data.otherDevice).toHaveLength(1);
    const o = (await overall(p)).body.data.sessions.find((x: { id: string }) => x.id === s);
    expect(o.otherDevicePoints).toBe(0); // not even attached: raw history only (`otherDeviceSessions`)
    expect(o.ownershipReview).toBe(false);
    const { ProjectWorkSession } = await import('../src/modules/project-lifecycle/lifecycle.model');
    expect((await ProjectWorkSession.findById(s).lean())!.tracking!.boundDeviceId).toBe('phone-A');
  });
});

describe('isolation', () => {
  it('two projects and two people stay separate', async () => {
    envRef.trackingDeviceBound = false;
    const p1 = await makeProject(1, 'IN_HOUSE');
    const p2 = await makeProject(1, 'IN_HOUSE', 'EXEC2');
    await startOn('EXEC', p1, 'phone-A');
    await startOn('EXEC2', p2, 'phone-C');
    const s1 = await sid('EXEC', p1), s2 = await sid('EXEC2', p2);
    await post('EXEC', [at(30, 9.95, [s1])], { deviceId: 'phone-A' });
    await post('EXEC2', [at(30, 9.96, [s2])], { deviceId: 'phone-C' });
    const o1 = (await overall(p1)).body.data.sessions;
    const o2 = (await overall(p2)).body.data.sessions;
    expect(o1.map((x: { id: string }) => x.id)).toEqual([s1]);
    expect(o2.map((x: { id: string }) => x.id)).toEqual([s2]);
    expect(o1[0].points.some((x: { lat: number }) => Math.abs(x.lat - 9.96) < 1e-9)).toBe(false);
    expect(o2[0].points.some((x: { lat: number }) => Math.abs(x.lat - 9.95) < 1e-9)).toBe(false);
    // Another person's session id is refused at ingest (unchanged rule): nothing reaches s2.
    const bad = await post('EXEC', [at(25, 9.97, [s2])], { deviceId: 'phone-A' });
    expect(bad.body.data.rejected[0].reason).toBe('NO_VALID_SESSION');
  });
  it('a field user cannot read the office route API (RBAC unchanged)', async () => {
    const p = await makeProject(1, 'IN_HOUSE');
    expect((await api().get(`${R}/${p}/overall-route`).set(as('EXEC'))).status).toBe(403);
    expect((await api().get(`${R}/${p}/overall-route`)).status).toBe(401);
  });
});

describe('trusted.ts rules (pure)', () => {
  it('owner precedence, null device ids, unknown owner, last location', async () => {
    const { routeOwner, trustedFixes, trustedLast } = await import('../src/modules/project-lifecycle/trusted');
    const id = new Types.ObjectId();
    const startFix = { source: 'START', eventId: `lifecycle:${id}:START`, deviceId: 'X' };
    expect(routeOwner({ _id: id, deviceId: 'S', tracking: { boundDeviceId: 'B' } }, [startFix])).toEqual({ owner: 'B', basis: 'BOUND' });
    expect(routeOwner({ _id: id, deviceId: 'S' }, [startFix])).toEqual({ owner: 'S', basis: 'SESSION_START' });
    expect(routeOwner({ _id: id }, [startFix])).toEqual({ owner: 'X', basis: 'START_FIX' });
    expect(routeOwner({ _id: id }, [{ ...startFix, eventId: `lifecycle:${new Types.ObjectId()}:START` }])).toEqual({ owner: null, basis: null });
    const t = trustedFixes({ _id: id, deviceId: 'S' }, [{ deviceId: 'S' }, { deviceId: 'Q' }, { deviceId: null, verification: 'ACCEPTED' }, { deviceId: null, verification: 'OTHER_DEVICE' }]);
    expect(t.fixes).toHaveLength(2);
    expect(t.excluded).toBe(2);
    const u = trustedFixes({ _id: id }, [{ deviceId: 'S' }, { deviceId: 'Q', verification: 'OTHER_DEVICE' }]);
    expect(u.ownershipReview).toBe(true);
    expect(u.fixes).toHaveLength(1);
    const d = (m: number) => new Date(Date.UTC(2026, 11, 21, 10, m));
    const all = [{ deviceId: 'S', lat: 1, lng: 1, accuracy: 5, capturedAt: d(1) }, { deviceId: 'Q', lat: 2, lng: 2, accuracy: 5, capturedAt: d(2) }];
    expect(trustedLast(d(2), all, [all[0]!])).toEqual({ lat: 1, lng: 1, accuracy: 5, at: d(1) });
    expect(trustedLast(d(1), all, [all[0]!])).toBeUndefined();
    expect(trustedLast(d(9), all, [all[0]!])).toBeUndefined();
    expect(trustedLast(d(2), all, [])).toBeNull();
  });
});
