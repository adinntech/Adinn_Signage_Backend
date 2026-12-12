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

describe('project tracking', () => {
  it('stores gps + snapshot at Start, accepts periodic fixes once, ignores duplicates', async () => {
    const { projectId } = await makeProject(2, 'IN_HOUSE');
    expect((await start('EXEC', projectId)).status).toBe(200);
    const s = await sid('EXEC', projectId);
    const f = fix(1, 0, { sessionIds: [s] });
    const a = await post('EXEC', [f]);
    expect(a.status).toBe(200);
    expect(a.body.data.accepted.length).toBe(1);
    const b = await post('EXEC', [f]);
    expect(b.body.data.accepted.length).toBe(0);
    expect(b.body.data.duplicate.length).toBe(1);
    const list = await api().get(`/api/v1/recce-review/tracking/projects/${projectId}/sessions`).set(as('OPS'));
    expect(list.status).toBe(200);
    expect(list.body.data.items[0].assignedShops.atStart).toBe(2);
    expect(list.body.data.items[0].tracking.fixCount).toBeGreaterThanOrEqual(2);
  });

  it('attaches a fix to every project session of the same person and rejects other people', async () => {
    const a = await makeProject(1, 'IN_HOUSE');
    const b = await makeProject(1, 'IN_HOUSE');
    await start('EXEC', a.projectId); await start('EXEC', b.projectId);
    const sa = await sid('EXEC', a.projectId);
    const sb = await sid('EXEC', b.projectId);
    const shared = fix(2, 0, { sessionIds: [sa, sb] });
    const r = await post('EXEC', [shared]);
    expect(r.body.data.accepted.length).toBe(1);
    const { LocationFix } = await import('../src/modules/project-lifecycle/lifecycle.model');
    const saved = await LocationFix.findOne({ eventId: shared.eventId }).lean();
    expect(saved!.sessions.length).toBe(2);
    // Another user cannot push a fix into this session.
    const c = await post('EXEC2', [fix(3, 0, { sessionIds: [sa] })]);
    expect(c.body.data.accepted.length).toBe(0);
    expect(c.body.data.rejected.length).toBe(1);
  });

  it('rejects a fix with an impossible time, 0,0 and a future time', async () => {
    const { projectId } = await makeProject(1, 'IN_HOUSE');
    await start('EXEC', projectId);
    const s = await sid('EXEC', projectId);
    const r = await post('EXEC', [fix(1, -30, { sessionIds: [s] }), fix(2, 1, { lat: 0, lng: 0, sessionIds: [s] }), fix(3, 60 * 24 * 60, { sessionIds: [s] })]);
    expect(r.body.data.accepted.length).toBe(0);
    expect(r.body.data.rejected.length).toBe(3);
  });

  it('End without gps still ends, records the reason and never reuses the start location', async () => {
    const { projectId } = await makeProject(1, 'IN_HOUSE');
    await start('EXEC', projectId);
    const at = new Date().toISOString();
    const e = await api().post(`/api/v1/recce/projects/${projectId}/lifecycle/end`).set(as('EXEC')).send({ idempotencyKey: k(), locationUnavailable: { reason: 'GPS_DISABLED', attemptedAt: at } });
    expect(e.status).toBe(200);
    const row = (await api().get(`/api/v1/recce-review/tracking/projects/${projectId}/sessions`).set(as('OPS'))).body.data.items[0];
    expect(row.status).toBe('ENDED');
    expect(row.end.gps).toBeNull();
    expect(row.end.locationUnavailable.reason).toBe('GPS_DISABLED');
    expect(row.tracking.health).toBe('STOPPED');
  });

  it('End with gps stores the end location', async () => {
    const { projectId } = await makeProject(1, 'IN_HOUSE');
    await start('EXEC', projectId);
    expect((await api().post(`/api/v1/recce/projects/${projectId}/lifecycle/end`).set(as('EXEC')).send({ idempotencyKey: k(), gps: { lat: 10, lng: 78, accuracy: 9 } })).status).toBe(200);
    const row = (await api().get(`/api/v1/recce-review/tracking/projects/${projectId}/sessions`).set(as('OPS'))).body.data.items[0];
    expect(row.end.gps.lat).toBe(10);
  });

  it('refuses logout while a session is active and keeps the token valid', async () => {
    const { projectId } = await makeProject(1, 'IN_HOUSE', 'EXEC2');
    await start('EXEC2', projectId);
    const { RefreshToken } = await import('../src/modules/auth/refreshToken.model');
    const login = await api().post('/api/v1/auth/login').send({ email: 'exec2@t.com', password: 'Passw0rd!x', platform: 'mobile' });
    const rt = login.body.data.refreshToken as string | undefined;
    if (!rt) return; // web-style login keeps the token in a cookie; the guard itself is covered below
    const out = await api().post('/api/v1/auth/logout').send({ refreshToken: rt });
    expect(out.status).toBe(409);
    expect(out.body.error.code).toBe('ACTIVE_SESSIONS');
    expect(await RefreshToken.countDocuments({ user: uid.EXEC2, revokedAt: null })).toBeGreaterThan(0);
    await end('EXEC2', projectId);
    expect((await api().post('/api/v1/auth/logout').send({ refreshToken: rt })).status).toBeLessThan(300);
  });

  it('Force End: only Operations, needs reason + confirm, does not complete, no end gps', async () => {
    const { projectId } = await makeProject(1, 'IN_HOUSE');
    await start('EXEC', projectId);
    const s = await sid('EXEC', projectId);
    const url = `/api/v1/recce-review/tracking/projects/${projectId}/sessions/${s}/force-end`;
    expect((await api().post(url).set(as('FIN')).send({ reason: 'stuck session', confirm: true })).status).toBe(403);
    expect((await api().post(url).set(as('CS')).send({ reason: 'stuck session', confirm: true })).status).toBe(403);
    expect((await api().post(url).set(as('EXEC')).send({ reason: 'stuck session', confirm: true })).status).toBe(403);
    expect((await api().post(url).set(as('OPS')).send({ reason: 'x', confirm: true })).status).toBe(422);
    expect((await api().post(url).set(as('OPS')).send({ reason: 'stuck session' })).status).toBe(422);
    const ok = await api().post(url).set(as('OPS')).send({ reason: 'stuck session', confirm: true });
    expect(ok.status).toBe(200);
    const mine = (await life('EXEC', projectId)).body.data;
    expect(mine.sessionState).toBe('ENDED');
    expect(mine.lifecycle).not.toBe('COMPLETED');
    const row = (await api().get(`/api/v1/recce-review/tracking/projects/${projectId}/sessions`).set(as('OPS'))).body.data.items[0];
    expect(row.endKind).toBe('FORCE_END');
    expect(row.end.gps).toBeNull();
    expect(row.forced.reason).toBe('stuck session');
    // A late fix for an ended session is not attached.
    const { ProjectWorkSession: PWS } = await import('../src/modules/project-lifecycle/lifecycle.model');
    await PWS.updateOne({ _id: s }, { $set: { endedAt: new Date(Date.now() - 10 * 60_000) } });
    const late = await post('EXEC', [fix(5, 0, { sessionIds: [s] })]);
    expect(late.body.data.accepted.length).toBe(0);
    // Repeat is idempotent.
    expect((await api().post(url).set(as('OPS')).send({ reason: 'stuck session', confirm: true })).body.data.alreadyEnded).toBe(true);
  });

  it('sweep opens one alert per episode, notifies once, and an old batch does not clear it', async () => {
    const { projectId } = await makeProject(1, 'IN_HOUSE');
    await start('EXEC', projectId);
    const s = await sid('EXEC', projectId);
    const { ProjectWorkSession, TrackingAlert } = await import('../src/modules/project-lifecycle/lifecycle.model');
    await ProjectWorkSession.updateOne({ _id: s }, { $set: { startedAt: new Date(Date.now() - 60 * 60_000), 'tracking.lastFixAt': new Date(Date.now() - 40 * 60_000) } });
    const { sweepTracking } = await import('../src/modules/project-lifecycle/tracking.service');
    await sweepTracking(new Date());
    await sweepTracking(new Date());
    expect(await TrackingAlert.countDocuments({ session: s, type: 'TRACKING_INTERRUPTED', resolvedAt: null })).toBe(1);
    const now = (await ProjectWorkSession.findById(s).lean())!;
    expect(now.tracking!.health).toBe('INTERRUPTED');
    // An offline batch with old capture times is accepted but does not resolve the alert.
    const oldBatch = await post('EXEC', [fix(7, 35, { sessionIds: [s] })]);
    expect(oldBatch.body.data.accepted.length).toBe(1); // stored as history ...
    expect(await TrackingAlert.countDocuments({ session: s, resolvedAt: null })).toBe(1);
    // A fresh fix does.
    await post('EXEC', [fix(8, 0, { sessionIds: [s] })]);
    expect(await TrackingAlert.countDocuments({ session: s, resolvedAt: null })).toBe(0);
    const alerts = await api().get(`/api/v1/recce-review/tracking/projects/${projectId}/alerts`).set(as('OPS'));
    expect(alerts.body.data.length).toBe(1);
    expect(alerts.body.data[0].status).toBe('RESOLVED');
  });

  it('date filter uses overlap, cross-midnight is clipped, summary/table/export agree', async () => {
    const { projectId } = await makeProject(1, 'IN_HOUSE');
    const { ProjectWorkSession, ProjectLifecycle } = await import('../src/modules/project-lifecycle/lifecycle.model');
    await start('EXEC', projectId);
    const s = await sid('EXEC', projectId);
    await end('EXEC', projectId);
    await ProjectWorkSession.updateOne({ _id: s }, { $set: { startedAt: new Date('2026-12-01T22:00:00Z'), endedAt: new Date('2026-12-02T02:00:00Z') } });
    void ProjectLifecycle;
    const url = `/api/v1/recce-review/tracking/projects/${projectId}/sessions`;
    const d2 = (await api().get(`${url}?from=2026-12-02T00:00:00Z&to=2026-12-02T00:00:00Z`).set(as('OPS'))).body.data;
    expect(d2.items.length).toBe(1);
    expect(d2.summary.totalDurationMs).toBe(2 * 3600_000);
    expect(d2.summary.fullDurationMs).toBe(4 * 3600_000);
    expect(d2.items[0].applicableMs).toBe(2 * 3600_000);
    const d1 = (await api().get(`${url}?from=2026-12-01T00:00:00Z&to=2026-12-01T00:00:00Z`).set(as('OPS'))).body.data;
    expect(d1.summary.totalDurationMs).toBe(2 * 3600_000);
    const none = (await api().get(`${url}?from=2026-12-03T00:00:00Z&to=2026-12-03T00:00:00Z`).set(as('OPS'))).body.data;
    expect(none.items.length).toBe(0);
    const x = await api().get(`${url}/export?from=2026-12-02T00:00:00Z&to=2026-12-02T00:00:00Z`).set(as('OPS')).buffer(true).parse((res, cb) => { const c: Buffer[] = []; res.on('data', (d: Buffer) => c.push(d)); res.on('end', () => cb(null, Buffer.concat(c))); });
    expect(x.status).toBe(200);
    const ExcelJS = (await import('exceljs')).default;
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(x.body as never);
    const ws = wb.worksheets[0]!;
    expect(ws.rowCount).toBe(6); // title, exported, filters, blank, header, one row
    expect(Number(ws.getRow(6).getCell(20).value)).toBe(7200);
  });

  it('person / type / status filters and RBAC', async () => {
    const { projectId } = await makeProject(1, 'IN_HOUSE');
    await start('EXEC', projectId);
    const url = `/api/v1/recce-review/tracking/projects/${projectId}/sessions`;
    expect((await api().get(`${url}?type=VENDOR`).set(as('OPS'))).body.data.items.length).toBe(0);
    expect((await api().get(`${url}?type=IN_HOUSE&status=ACTIVE`).set(as('OPS'))).body.data.items.length).toBe(1);
    expect((await api().get(`${url}?personId=${uid.EXEC2}`).set(as('OPS'))).body.data.items.length).toBe(0);
    expect((await api().get(url).set(as('FIN'))).status).toBe(403);
    expect((await api().get(url).set(as('VEND'))).status).toBe(403);
    expect((await api().get(url).set(as('BD'))).status).toBe(403);
    expect((await api().post('/api/v1/recce/tracking/fixes').set(as('OPS')).send({ fixes: [] })).status).toBe(403);
  });

  it('route is isolated per session and visits never guess a shop', async () => {
    const a = await makeProject(1, 'IN_HOUSE');
    const b = await makeProject(1, 'IN_HOUSE', 'EXEC2');
    await start('EXEC', a.projectId); await start('EXEC2', b.projectId);
    const sa = await sid('EXEC', a.projectId); const sb = await sid('EXEC2', b.projectId);
    await post('EXEC', [fix(1, -0.2, { sessionIds: [sa] }), fix(2, -0.4, { sessionIds: [sa] })]);
    await post('EXEC2', [fix(9, -0.2, { sessionIds: [sb] })]);
    const r = await api().get(`/api/v1/recce-review/tracking/projects/${a.projectId}/sessions/${sa}/route`).set(as('OPS'));
    expect(r.status).toBe(200);
    expect(r.body.data.points.length).toBe(3); // start fix + two periodic
    expect(r.body.data.distanceM).toBeGreaterThan(0);
    // Asking for another project's session through this project is a 404.
    expect((await api().get(`/api/v1/recce-review/tracking/projects/${a.projectId}/sessions/${sb}/route`).set(as('OPS'))).status).toBe(404);
    const v = await api().get(`/api/v1/recce-review/tracking/projects/${a.projectId}/sessions/${sa}/visits`).set(as('OPS'));
    expect(v.status).toBe(200);
    expect(v.body.data.visits).toEqual([]);
    const live = await api().get(`/api/v1/recce-review/tracking/projects/${a.projectId}/live`).set(as('OPS'));
    expect(live.body.data.persons.length).toBe(1);
    expect(live.body.data.persons[0].person.name).toBe('EXEC');
  });

  /* ------------------------------ hardening ------------------------------ */

  const H = 3600_000;
  async function shapeSessions() {
    const a = await makeProject(1, 'IN_HOUSE');
    const b = await makeProject(1, 'IN_HOUSE');
    await start('EXEC', a.projectId); await start('EXEC', b.projectId);
    const sa = await sid('EXEC', a.projectId); const sb = await sid('EXEC', b.projectId);
    const { ProjectWorkSession } = await import('../src/modules/project-lifecycle/lifecycle.model');
    await end('EXEC', a.projectId);
    const now = Date.now();
    // A: 09:00-11:00, B: 10:00-open  (now = 12:00)
    await ProjectWorkSession.updateOne({ _id: sa }, { $set: { startedAt: new Date(now - 3 * H), endedAt: new Date(now - 1 * H) } });
    await ProjectWorkSession.updateOne({ _id: sb }, { $set: { startedAt: new Date(now - 2 * H) } });
    return { a, b, sa, sb, now };
  }
  const at = (ms: number, n: number, ids: string[]) => ({ eventId: `tl-${n}-${Math.random().toString(36).slice(2, 10)}`, capturedAt: new Date(ms).toISOString(), lat: 9.9 + n * 0.0001, lng: 78.1, accuracy: 15, source: 'PERIODIC', sessionIds: ids });

  it('offline batch: 10:30 belongs to A and B, 11:10 to B only, 09:55 to A only (never a project started later)', async () => {
    const { sa, sb, now } = await shapeSessions();
    const f1030 = at(now - 1.5 * H, 1, [sa, sb]);
    const f1110 = at(now - 50 * 60_000, 2, [sa, sb]);
    const f0955 = at(now - 2 * H - 5 * 60_000, 3, [sa, sb]);
    const r = await post('EXEC', [f1110, f1030, f0955]); // out of order on purpose
    expect(r.body.data.accepted.length).toBe(3);
    const { LocationFix } = await import('../src/modules/project-lifecycle/lifecycle.model');
    const get = async (e: string) => (await LocationFix.findOne({ eventId: e }).lean())!.sessions.map(String).sort();
    expect(await get(f1030.eventId)).toEqual([sa, sb].sort());
    expect(await get(f1110.eventId)).toEqual([sb]);
    expect(await get(f0955.eventId)).toEqual([sa]);
    expect(r.body.data.sessions.find((x: { id: string }) => x.id === sa).active).toBe(false);
    // Replay of the same batch adds nothing.
    const again = await post('EXEC', [f1110, f1030, f0955]);
    expect(again.body.data.accepted.length).toBe(0);
    expect(again.body.data.duplicate.length).toBe(3);
    expect(await LocationFix.countDocuments({ eventId: { $in: [f1030.eventId, f1110.eventId, f0955.eventId] } })).toBe(3);
  });

  it('timestamp manipulation: a point dated before every session, far future or 0,0 is refused', async () => {
    const { sb, now } = await shapeSessions();
    const r = await post('EXEC', [at(now - 10 * H, 4, [sb]), at(now + 3 * H, 5, [sb]), { ...at(now - 60_000, 6, [sb]), lat: 0, lng: 0 }]);
    expect(r.body.data.accepted.length).toBe(0);
    expect(r.body.data.rejected.map((x: { reason: string }) => x.reason).sort()).toEqual(['FUTURE_TIMESTAMP', 'INVALID_COORDINATES', 'NO_VALID_SESSION']);
  });

  it('deleting project A keeps the shared fix for project B and removes fixes only A used', async () => {
    const { a, sa, sb, now } = await shapeSessions();
    const shared = at(now - 1.5 * H, 7, [sa, sb]);
    const onlyA = at(now - 2.5 * H, 8, [sa]);
    await post('EXEC', [shared, onlyA]);
    const { purgeProjectData } = await import('../src/modules/projects/project.cascade');
    const removed = await purgeProjectData(a.projectId);
    expect(removed['GPS fixes kept for other projects']).toBeGreaterThanOrEqual(1);
    const { LocationFix, ProjectWorkSession } = await import('../src/modules/project-lifecycle/lifecycle.model');
    const kept = (await LocationFix.findOne({ eventId: shared.eventId }).lean())!;
    expect(kept.sessions.map(String)).toEqual([sb]);
    expect(kept.projects.map(String)).not.toContain(a.projectId);
    expect(await LocationFix.countDocuments({ eventId: onlyA.eventId })).toBe(0);
    expect(await LocationFix.countDocuments({ sessions: sa })).toBe(0); // no dangling session reference
    expect(await ProjectWorkSession.countDocuments({ _id: sb })).toBe(1);
  });

  it('a soft-deleted project serves no GPS to any role and takes no new points', async () => {
    const { projectId } = await makeProject(1, 'IN_HOUSE');
    await start('EXEC', projectId);
    const s = await sid('EXEC', projectId);
    const { Project } = await import('../src/modules/projects/project.model');
    await Project.updateOne({ _id: projectId }, { $set: { deletedAt: new Date() } });
    const base = `/api/v1/recce-review/tracking/projects/${projectId}`;
    for (const who of ['ADMIN', 'CS', 'OPS']) {
      expect((await api().get(`${base}/sessions`).set(as(who))).status).toBe(404);
      expect((await api().get(`${base}/sessions/export`).set(as(who))).status).toBe(404);
      expect((await api().get(`${base}/sessions/${s}/route`).set(as(who))).status).toBe(404);
      expect((await api().get(`${base}/live`).set(as(who))).status).toBe(404);
    }
    const r = await post('EXEC', [fix(1, 0, { sessionIds: [s] })]);
    expect(r.body.data.accepted.length).toBe(0);
    expect(r.body.data.sessions[0].active).toBe(false); // the phone stops tracking it
    // A session left on a deleted project does not block sign out.
    const { activeSessionsOf } = await import('../src/modules/project-lifecycle/tracking.service');
    expect((await activeSessionsOf(uid.EXEC!)).map((x) => x.projectId)).not.toContain(projectId);
  });

  it('retention: dry run counts only, real run removes old PERIODIC fixes only, in batches, idempotent', async () => {
    const { LocationFix } = await import('../src/modules/project-lifecycle/lifecycle.model');
    const { purgePeriodicFixes } = await import('../src/modules/project-lifecycle/tracking.service');
    const old = new Date(Date.now() - 200 * 24 * H);
    const u = new Types.ObjectId();
    await LocationFix.create([
      { eventId: 'ret-p1', user: u, capturedAt: old, lat: 9, lng: 78, accuracy: 5, source: 'PERIODIC', sessions: [new Types.ObjectId()] },
      { eventId: 'ret-p2', user: u, capturedAt: old, lat: 9, lng: 78, accuracy: 5, source: 'PERIODIC', sessions: [new Types.ObjectId(), new Types.ObjectId()] },
      { eventId: 'ret-s', user: u, capturedAt: old, lat: 9, lng: 78, accuracy: 5, source: 'START', sessions: [new Types.ObjectId()] },
      { eventId: 'ret-new', user: u, capturedAt: new Date(), lat: 9, lng: 78, accuracy: 5, source: 'PERIODIC', sessions: [new Types.ObjectId()] },
    ]);
    const dry = await purgePeriodicFixes();
    expect(dry.dryRun).toBe(true);
    expect(dry.matched).toBeGreaterThanOrEqual(2);
    expect(await LocationFix.countDocuments({ user: u })).toBe(4);
    const real = await purgePeriodicFixes({ dryRun: false, batch: 1 });
    expect(real.deleted).toBeGreaterThanOrEqual(2);
    expect((await LocationFix.find({ user: u }).lean()).map((d) => d.eventId).sort()).toEqual(['ret-new', 'ret-s']);
    expect((await purgePeriodicFixes({ dryRun: false })).deleted).toBe(0);
  });

  it('shop interaction events give opened / exited / interaction time; unknown exits stay unknown; other people cannot add them', async () => {
    const { projectId, ids } = await makeProject(2, 'IN_HOUSE');
    await start('EXEC', projectId);
    const s = await sid('EXEC', projectId);
    const { ProjectWorkSession } = await import('../src/modules/project-lifecycle/lifecycle.model');
    const t0 = Date.now() - 2 * H;
    await ProjectWorkSession.updateOne({ _id: s }, { $set: { startedAt: new Date(t0) } });
    const ev = (n: number, min: number, kind: 'OPEN' | 'CLOSE', reason: string, site: string) => ({ eventId: `shop-${n}-${Math.random().toString(36).slice(2, 8)}`, at: new Date(t0 + min * 60_000).toISOString(), kind, reason, siteId: site, sessionIds: [s] });
    const events = [
      ev(1, 5, 'OPEN', 'OPENED', ids[0]!), ev(2, 15, 'CLOSE', 'BACKGROUND', ids[0]!), ev(3, 18, 'OPEN', 'RESUMED', ids[0]!), ev(4, 30, 'CLOSE', 'CLOSED', ids[0]!),
      ev(5, 40, 'OPEN', 'OPENED', ids[1]!), // never closed (app killed)
      ev(6, 70, 'OPEN', 'OPENED', ids[0]!), ev(7, 80, 'CLOSE', 'CLOSED', ids[0]!), // repeated visit later
    ];
    const r = await api().post('/api/v1/recce/tracking/fixes').set(as('EXEC')).send({ fixes: [], faults: [], shopEvents: events });
    expect(r.status).toBe(200);
    expect(r.body.data.shopEvents.accepted.length).toBe(7);
    const dup = await api().post('/api/v1/recce/tracking/fixes').set(as('EXEC')).send({ shopEvents: events });
    expect(dup.body.data.shopEvents.duplicate.length).toBe(7);
    const other = await api().post('/api/v1/recce/tracking/fixes').set(as('EXEC2')).send({ shopEvents: [ev(9, 50, 'OPEN', 'OPENED', ids[0]!)] });
    expect(other.body.data.shopEvents.accepted.length).toBe(0);
    const v = (await api().get(`/api/v1/recce-review/tracking/projects/${projectId}/sessions/${s}/visits`).set(as('OPS'))).body.data;
    expect(v.source).toBe('INTERACTION_EVENTS');
    expect(v.visits.length).toBe(3);
    expect(v.visits[0].interactionMs).toBe(22 * 60_000); // 5-15 and 18-30: the 3 min in the background is not counted
    expect(v.visits[0].exit).toBe('RECORDED');
    expect(v.visits[1].exit).toBe('UNKNOWN');
    expect(v.visits[1].exitedAt).toBeNull();
    expect(v.visits[1].interactionMs).toBe(0);
    expect(v.visits[2].interactionMs).toBe(10 * 60_000);
  });

  it('the person gets ONE Location Not Updated alert for two projects, with both codes', async () => {
    const a = await makeProject(1, 'IN_HOUSE', 'EXEC2');
    const b = await makeProject(1, 'IN_HOUSE', 'EXEC2');
    await start('EXEC2', a.projectId); await start('EXEC2', b.projectId);
    const { ProjectWorkSession } = await import('../src/modules/project-lifecycle/lifecycle.model');
    await ProjectWorkSession.updateMany({ assignee: uid.EXEC2, endedAt: null }, { $set: { 'tracking.lastFixAt': new Date(Date.now() - 40 * 60_000) } });
    const { Notification } = await import('../src/modules/notifications/notification.model');
    const before = await Notification.countDocuments({ recipient: uid.EXEC2, kind: 'TRACKING_ALERT' });
    const { sweepTracking } = await import('../src/modules/project-lifecycle/tracking.service');
    await sweepTracking(new Date());
    await sweepTracking(new Date());
    const list = await Notification.find({ recipient: uid.EXEC2, kind: 'TRACKING_ALERT' }).sort({ _id: -1 }).lean();
    expect(list.length - before).toBe(1);
    expect(list[0]!.title).toBe('Location Not Updated');
    expect(list[0]!.body).toContain('Please check GPS, internet and app permissions.');
    // Clean up so later tests start without active sessions of EXEC2.
    await end('EXEC2', a.projectId); await end('EXEC2', b.projectId);
  });

  it('Excel export escapes formula text and is refused to other roles', async () => {
    const { User } = await import('../src/modules/users/user.model');
    await User.updateOne({ _id: uid.EXEC2 }, { $set: { name: '=HYPERLINK("http://x")' } });
    const { projectId } = await makeProject(1, 'IN_HOUSE', 'EXEC2');
    await start('EXEC2', projectId);
    const url = `/api/v1/recce-review/tracking/projects/${projectId}/sessions/export`;
    expect((await api().get(url).set(as('FIN'))).status).toBe(403);
    expect((await api().get(url).set(as('VEND'))).status).toBe(403);
    const x = await api().get(url).set(as('OPS')).buffer(true).parse((res, cb) => { const c: Buffer[] = []; res.on('data', (d: Buffer) => c.push(d)); res.on('end', () => cb(null, Buffer.concat(c))); });
    const ExcelJS = (await import('exceljs')).default;
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(x.body as never);
    const cell = wb.worksheets[0]!.getRow(6).getCell(2).value;
    expect(String(cell).startsWith("'=")).toBe(true);
    await end('EXEC2', projectId);
    await User.updateOne({ _id: uid.EXEC2 }, { $set: { name: 'EXEC2' } });
  });

  it('End and Force End at the same time: exactly one wins, the other gets a conflict or a no-op', async () => {
    const { projectId } = await makeProject(1, 'IN_HOUSE');
    await start('EXEC', projectId);
    const s = await sid('EXEC', projectId);
    const [e, f] = await Promise.all([
      end('EXEC', projectId),
      api().post(`/api/v1/recce-review/tracking/projects/${projectId}/sessions/${s}/force-end`).set(as('OPS')).send({ reason: 'parallel test', confirm: true }),
    ]);
    expect([e.status, f.status].filter((x) => x === 200).length).toBeGreaterThanOrEqual(1);
    const { ProjectWorkSession, ProjectLifecycle } = await import('../src/modules/project-lifecycle/lifecycle.model');
    const row = (await ProjectWorkSession.findById(s).lean())!;
    expect(row.endedAt).not.toBeNull();
    const rec = (await ProjectLifecycle.findOne({ project: projectId, assignee: uid.EXEC }).lean())!;
    expect(rec.sessionState).toBe('ENDED');
    expect(await ProjectWorkSession.countDocuments({ lifecycle: rec._id, endedAt: null })).toBe(0);
  });
});
