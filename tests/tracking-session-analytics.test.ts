import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import type { Express } from 'express';

// Project travel distance + session KPIs. Real HTTP + in-memory MongoDB; no road service involved (road route OFF).

let mongod: MongoMemoryServer;
let app: Express;
let disconnectDb: () => Promise<unknown>;
let root: string;
const tokens: Record<string, string> = {};
const uid: Record<string, string> = {};
const as = (r: string) => ({ Authorization: `Bearer ${tokens[r]}` });
const api = () => request(app);
let clientId = '';
let vendorA = '', vendorB = '';
let n = 0;
let an: typeof import('../src/modules/project-lifecycle/analytics.service');
const contact = { name: 'Suresh Kumar', email: 'suresh@client.example', phone: '9876543210' };

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'signage-analytics-'));
  Object.assign(process.env, { NODE_ENV: 'test', SHOP_CONTACT_VERIFICATION: 'false', PROJECT_LIFECYCLE: 'true', MONGODB_URI: mongod.getUri(), JWT_ACCESS_SECRET: 'test-secret-test-secret-test-secret-123', STORAGE_TYPE: 'local', LOCAL_UPLOAD_PATH: root, ROUTING_URL: '', GEOCODER_URL: '' });
  const db = await import('../src/config/db');
  disconnectDb = db.disconnectDb;
  await db.connectDb();
  an = await import('../src/modules/project-lifecycle/analytics.service');
  const { User } = await import('../src/modules/users/user.model');
  const { Vendor } = await import('../src/modules/vendors/vendor.model');
  const { hashPassword } = await import('../src/modules/auth/auth.service');
  app = (await import('../src/app')).createApp();
  vendorA = String((await Vendor.collection.insertOne({ name: 'Alpha Vendors', code: 'VND-9001' })).insertedId);
  vendorB = String((await Vendor.collection.insertOne({ name: 'Beta Vendors', code: 'VND-9002' })).insertedId);
  for (const [key, role, extra] of [['BD', 'BD', {}], ['OPS', 'OPERATIONS', {}], ['COORD', 'RECCE_COORDINATOR', {}], ['CS', 'CLIENT_SERVICING', {}], ['FIN', 'FINANCE', {}], ['EXEC1', 'RECCE_EXECUTIVE', {}], ['EXEC2', 'RECCE_EXECUTIVE', {}], ['VEN1', 'VENDOR', { vendorId: vendorA }], ['VEN2', 'VENDOR', { vendorId: vendorA }], ['VEN3', 'VENDOR', { vendorId: vendorB }]] as const) {
    const u = await User.create({ name: key, email: `${key.toLowerCase()}@an.com`, role, passwordHash: await hashPassword('Passw0rd!x'), ...extra });
    uid[key] = String(u._id);
    if (!key.startsWith('VEN')) tokens[key] = (await api().post('/api/v1/auth/login').send({ email: `${key.toLowerCase()}@an.com`, password: 'Passw0rd!x' })).body.data.accessToken;
  }
  clientId = (await api().post('/api/v1/clients').set(as('BD')).send({ name: 'Analytics Client', code: 'ANL' })).body.data._id;
}, 120_000);
afterAll(async () => { await disconnectDb(); await mongod.stop(); fs.rmSync(root, { recursive: true, force: true }); });

async function project() {
  n++;
  const id = (await api().post('/api/v1/projects').set(as('BD')).send({ clientId, campaign: `Analytics ${n}`, status: 'DRAFT', requirementType: 'SHOP_DETAILS', expectedShops: 1, startDate: '2026-11-01', targetDate: '2026-12-01', district: 'Madurai', contacts: [contact] })).body.data._id as string;
  await api().post(`/api/v1/projects/${id}/assign`).set(as('BD')).send({ assigneeId: uid.OPS });
  return id;
}
/** Test data: a session row + its readings written directly (the lifecycle APIs are covered by their own suites). */
async function session(projectId: string, who: string, o: { channel?: 'IN_HOUSE' | 'VENDOR'; ended?: boolean; endKind?: string; fixes?: [number, number, number?][] } = {}) {
  const { ProjectWorkSession, LocationFix } = await import('../src/modules/project-lifecycle/lifecycle.model');
  const { Types } = await import('mongoose');
  const t0 = Date.now() - 6 * 3_600_000 + n * 1000;
  const sid = new Types.ObjectId();
  await ProjectWorkSession.collection.insertOne({ _id: sid, project: new Types.ObjectId(projectId), assignee: new Types.ObjectId(uid[who]), channel: o.channel ?? (who.startsWith('VEN') ? 'VENDOR' : 'IN_HOUSE'), startKey: `an-${String(sid)}`, startedAt: new Date(t0), endedAt: o.ended ? new Date(t0 + 3 * 3_600_000) : null, endKind: o.ended ? (o.endKind ?? 'END') : null, tracking: { health: 'TRACKING' } });
  // fixes: [seconds after start, metres north, accuracy]
  if (o.fixes?.length) await LocationFix.insertMany(o.fixes.map(([sec, north, acc], i) => ({ eventId: `an-${String(sid)}-${i}`, user: uid[who], capturedAt: new Date(t0 + sec * 1000), receivedAt: new Date(), lat: 9.9 + north / 111_320, lng: 78.1, accuracy: acc ?? 15, source: 'PERIODIC', sessions: [sid], projects: [projectId] })));
  return String(sid);
}
const get = (u: string, p: string, q: Record<string, string> = {}) => api().get(`/api/v1/recce-review/tracking/projects/${p}/sessions/analytics`).query(q).set(as(u));

describe('distance rules (pure)', () => {
  const t = Date.UTC(2026, 11, 20, 4);
  const p = (sec: number, north: number, acc = 15) => ({ lat: 9.9 + north / 111_320, lng: 78.1, accuracy: acc, capturedAt: new Date(t + sec * 1000) });
  it('dense consecutive points: measured, DENSE', () => {
    const m = an.measure([p(0, 0), p(30, 200), p(60, 400)]);
    expect(m.recordedM).toBeGreaterThan(395); expect(m.recordedM).toBeLessThan(405);
    expect(m).toMatchObject({ availability: 'MEASURED', confidence: 'DENSE', sparseLegs: 0, gaps: 0 });
  });
  it('10-minute interval: counted as recorded straight distance, SPARSE, nothing multiplied', () => {
    const m = an.measure([p(0, 0), p(600, 1000)]);
    expect(Math.abs(m.recordedM! - 1000)).toBeLessThan(5);
    expect(m.confidence).toBe('SPARSE');
  });
  it('gap over 30 minutes is not counted and not joined', () => {
    const m = an.measure([p(0, 0), p(30, 200), p(30 + 31 * 60, 5000)]);
    expect(m.recordedM).toBeLessThan(205); expect(m.gaps).toBe(1); expect(m.availability).toBe('PARTIAL');
  });
  it('missing GPS is unavailable, never 0; a stationary pair is a real 0', () => {
    expect(an.measure([]).recordedM).toBeNull();
    expect(an.measure([p(0, 0)]).availability).toBe('SINGLE_POINT');
    expect(an.measure([p(0, 0), p(30, 0)]).recordedM).toBe(0);
  });
  it('accuracy bands: <=20 m high, <=50 m accepted, 51-200 m excluded + counted, partial; nothing is bridged', () => {
    const hi = an.measure([p(0, 0, 20), p(30, 200, 20)]);
    expect(hi).toMatchObject({ highAccuracyLegs: 1, lowAccuracyLegs: 0, availability: 'MEASURED' });
    const ok = an.measure([p(0, 0, 21), p(30, 200, 50)]);
    expect(ok).toMatchObject({ highAccuracyLegs: 0, lowAccuracyLegs: 0, availability: 'MEASURED' });
    expect(ok.recordedM).toBeGreaterThan(195);
    const low = an.measure([p(0, 0, 51), p(30, 200, 15)]);
    expect(low).toMatchObject({ recordedM: null, lowAccuracyLegs: 1, availability: 'PARTIAL' }); // unavailable, not 0
    // A -> B(poor) -> C: both legs touch B and are excluded; A -> C is NOT drawn as one long leg.
    const mid = an.measure([p(0, 0), p(30, 300, 120), p(60, 600)]);
    expect(mid).toMatchObject({ recordedM: null, legs: 0, lowAccuracyLegs: 2, availability: 'PARTIAL' });
    // A -> B -> C(poor) -> D: only A-B and the never-joined C leg are excluded.
    const some = an.measure([p(0, 0), p(30, 200), p(60, 400, 90), p(90, 600)]);
    expect(some.lowAccuracyLegs).toBe(2);
    expect(Math.abs(some.recordedM! - 200)).toBeLessThan(3);
    expect(some.availability).toBe('PARTIAL');
  });
});

describe('project analytics API', () => {
  it('zero sessions: counts 0, distance unavailable', async () => {
    const p = await project();
    const r = await get('OPS', p);
    expect(r.status).toBe(200);
    expect(r.body.data.summary).toMatchObject({ recordedM: null, activePersons: 0, ended: 0, total: 0 });
  });

  it('mixed in-house / vendor, multiple sessions and vendors; Active Persons counts people once; manual / auto / force end apart', async () => {
    const p = await project();
    await session(p, 'EXEC1', { fixes: [[0, 0], [30, 200], [60, 400]] });
    await session(p, 'EXEC1', { fixes: [[0, 0], [30, 100]] }); // second ACTIVE session of the same person
    await session(p, 'EXEC2', { ended: true, endKind: 'AUTO_END', fixes: [[0, 0], [600, 1000]] });
    await session(p, 'VEN1', { ended: true, endKind: 'END', fixes: [[0, 0], [30, 300], [30 + 40 * 60, 9000]] });
    await session(p, 'VEN2', { ended: true, endKind: 'FORCE_END' });
    await session(p, 'EXEC2', { ended: true, endKind: 'COMPLETE_END', fixes: [[0, 0], [30, 100]] });
    await session(p, 'VEN3', { fixes: [[0, 0], [30, 150]] });
    const d = (await get('OPS', p)).body.data;
    expect(d.summary).toMatchObject({ activePersons: 2, activeSessions: 3, activeInHouse: 1, activeVendor: 1, ended: 4, endedManual: 1, endedComplete: 1, endedAuto: 1, endedForce: 1, total: 7, totalInHouse: 4, totalVendor: 3, sessionsWithoutDistance: 1, gaps: 1 });
    expect(d.inHouse.map((x: { name: string }) => x.name)).toEqual(['EXEC1', 'EXEC2']);
    expect(d.inHouse[0].sessions).toBe(2);
    expect(d.inHouse[1].sessions).toBe(2); // EXEC2: auto + complete end
    expect(d.inHouse[1].sessionsList.map((r: { endGroup: string }) => r.endGroup).sort()).toEqual(['AUTO', 'COMPLETE']);
    expect(d.vendors.map((v: { name: string; logins: unknown[] }) => [v.name, v.logins.length])).toEqual([['Alpha Vendors', 2], ['Beta Vendors', 1]]);
    const ven2 = d.vendors[0].logins.find((l: { id: string }) => l.id === uid.VEN2);
    expect(ven2.recordedM).toBeNull();
    expect(ven2.sessionsList[0].availability).toBe('NO_GPS');
    // Totals add up; the 40-minute gap of VEN1 is not counted.
    const sum = [...d.inHouse, ...d.vendors.flatMap((v: { logins: unknown[] }) => v.logins)].reduce((n: number, x: { recordedM: number | null }) => n + (x.recordedM ?? 0), 0);
    expect(d.summary.recordedM).toBe(sum);
    expect(d.summary.recordedM).toBeLessThan(2400);
    expect(d.summary.inHouseM + d.summary.vendorM).toBe(d.summary.recordedM);
    // No coordinates in the KPI answer.
    expect(JSON.stringify(d)).not.toMatch(/"lat"|"lng"/);
  });

  it('late offline point, duplicate and another phone: recomputed, never double counted; filters and project scope respected', async () => {
    const p = await project();
    const sid = await session(p, 'EXEC1', { fixes: [[0, 0], [60, 400]] });
    const before = (await get('OPS', p)).body.data.summary.recordedM;
    const { LocationFix } = await import('../src/modules/project-lifecycle/lifecycle.model');
    const first = await LocationFix.findOne({ sessions: sid }).sort({ capturedAt: 1 }).lean();
    const t0 = +first!.capturedAt;
    // late offline point in the middle, off the line, and an exact duplicate of it
    for (const e of ['late', 'dup']) await LocationFix.create({ eventId: `an-${e}-${sid}`, user: uid.EXEC1, capturedAt: new Date(t0 + 30_000), receivedAt: new Date(), lat: 9.9 + 200 / 111_320, lng: 78.1 + 150 / 109_600, accuracy: 15, source: 'PERIODIC', sessions: [sid], projects: [p] });
    const after = (await get('OPS', p)).body.data;
    expect(after.summary.recordedM).toBeGreaterThan(before);
    expect(after.inHouse[0].sessionsList[0].points).toBe(3);
    const again = (await get('OPS', p)).body.data.summary.recordedM;
    expect(again).toBe(after.summary.recordedM); // recomputed, not incremented
    const other = await project();
    await session(other, 'EXEC2', { fixes: [[0, 0], [30, 5000]] });
    expect((await get('OPS', p)).body.data.summary.total).toBe(1);
    expect((await get('OPS', p, { type: 'VENDOR' })).body.data.summary.total).toBe(0);
    expect((await get('OPS', p, { status: 'ENDED' })).body.data.summary.total).toBe(0);
  });

  it('low-accuracy legs: excluded from person and project totals, shown separately and as partial; original readings kept', async () => {
    const p = await project();
    const sid = await session(p, 'EXEC1', { fixes: [[0, 0, 10], [30, 200, 10], [60, 400, 90], [90, 600, 10], [120, 800, 10]] });
    const d = (await get('OPS', p)).body.data;
    const r = d.inHouse[0].sessionsList[0];
    expect(r).toMatchObject({ lowAccuracyLegs: 2, legs: 2, availability: 'PARTIAL', points: 5 });
    expect(Math.abs(r.recordedM - 400)).toBeLessThan(6); // 0->200 and 600->800 only
    expect(d.summary).toMatchObject({ lowAccuracyLegs: 2, partialSessions: 1 });
    expect(d.summary.recordedM).toBe(d.inHouse[0].recordedM);
    const { LocationFix } = await import('../src/modules/project-lifecycle/lifecycle.model');
    expect(await LocationFix.countDocuments({ sessions: sid })).toBe(5); // nothing deleted
    // Only low-accuracy points: distance unavailable, not 0.
    const q = await project();
    await session(q, 'EXEC2', { fixes: [[0, 0, 100], [30, 200, 100]] });
    const e = (await get('OPS', q)).body.data;
    expect(e.summary.recordedM).toBeNull();
    expect(e.inHouse[0].sessionsList[0]).toMatchObject({ recordedM: null, lowAccuracyLegs: 1, availability: 'PARTIAL' });
  });

  it('security: field / finance / BD refused, unassigned coordinator and wrong project 404, bad query 422, no token 401', async () => {
    const p = await project();
    for (const u of ['EXEC1', 'FIN', 'BD']) expect((await get(u, p)).status).toBe(403);
    expect((await get('COORD', p)).status).toBe(404);
    expect((await get('CS', p)).status).toBe(200);
    expect((await get('OPS', '0123456789abcdef01234567')).status).toBe(404);
    expect((await get('OPS', p, { personId: 'nope' })).status).toBe(422);
    expect((await api().get(`/api/v1/recce-review/tracking/projects/${p}/sessions/analytics`)).status).toBe(401);
  });

  it('Excel export keeps its first sheet and adds the distance sheets', async () => {
    const p = await project();
    await session(p, 'EXEC1', { fixes: [[0, 0], [30, 200]] });
    const r = await api().get(`/api/v1/recce-review/tracking/projects/${p}/sessions/export`).set(as('OPS')).buffer(true).parse((res, cb) => { const c: Buffer[] = []; res.on('data', (x: Buffer) => c.push(x)); res.on('end', () => cb(null, Buffer.concat(c))); });
    expect(r.status).toBe(200);
    const ExcelJS = (await import('exceljs')).default;
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(r.body as never);
    expect(wb.worksheets.map((w) => w.name)).toEqual(['Recce Sessions', 'Project Summary', 'Session Distance']);
    const labels = wb.getWorksheet('Project Summary')!.getColumn(1).values as unknown[];
    for (const l of ['Low-accuracy legs over 50 m (not counted)', 'Complete & End', 'Force ended', 'Road-estimated distance']) expect(labels).toContain(l);
    expect(wb.getWorksheet('Session Distance')!.getRow(1).values as unknown[]).toContain('Low-accuracy legs (not counted)');
  });
});
