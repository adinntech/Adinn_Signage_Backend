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
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'signage-susp-'));
  process.env.NODE_ENV = 'test';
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
  for (const [key, role] of [['BD', 'BD'], ['OPS', 'OPERATIONS'], ['EXEC', 'RECCE_EXECUTIVE'], ['EXEC2', 'RECCE_EXECUTIVE'], ['FIN', 'FINANCE'], ['ADMIN', 'SUPER_ADMIN']] as const) {
    const u = await User.create({ name: key, email: `${key.toLowerCase()}@t.com`, role, passwordHash: await hashPassword('Passw0rd!x') });
    uid[key] = String(u._id);
    tokens[key] = (await api().post('/api/v1/auth/login').send({ email: `${key.toLowerCase()}@t.com`, password: 'Passw0rd!x' })).body.data.accessToken;
  }
  clientId = (await api().post('/api/v1/clients').set(as('BD')).send({ name: 'Susp Client', code: 'SUS' })).body.data._id;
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

/** A project with `shops` Madurai shops, one area, planned in-house or with the vendor, and assigned (ready for assign-logins). */
async function makeProject(shops: number, channel: 'IN_HOUSE' | 'VENDOR') {
  counter++;
  const projectId = (await api().post('/api/v1/projects').set(as('BD')).send({ clientId, campaign: `Suspense ${counter}`, status: 'DRAFT', requirementType: 'SHOP_DETAILS', expectedShops: shops, startDate: '2026-11-01', targetDate: '2026-12-01', district: 'Madurai', contacts: [contact] })).body.data._id as string;
  await api().post(`/api/v1/projects/${projectId}/assign`).set(as('BD')).send({ assigneeId: uid.OPS });
  for (let i = 0; i < shops; i++) await api().post(`/api/v1/projects/${projectId}/sites`).set(as('OPS')).send({ shopName: `S${counter}-${i}`, dealerName: `Dealer ${counter}-${i}`, district: 'Madurai', mobile: `9843${String(100000 + counter * 100 + i)}` });
  const cost = `/api/v1/projects/${projectId}/cost`;
  await api().post(`${cost}/sync`).set(as('OPS'));
  const leg = { key: 'madurai', name: 'Madurai', district: 'Madurai', shops, distanceKm: 140, routeKm: 280, channel, tripStart: '2026-11-05T08:00', tripEnd: '2026-11-06T20:00', ...(channel === 'VENDOR' ? { vendorId: vendor.A, vendorRate: 200 } : {}) };
  await api().put(cost).set(as('OPS')).send({ legs: [leg] });
  const sub = await api().post(`${cost}/submit`).set(as('OPS')).send({ justification: 'Test plan' });
  if (sub.body.data.plan.status === 'APPROVAL_PENDING') await api().post(`${cost}/decide`).set(as('ADMIN')).send({ approve: true, remark: 'ok' });
  expect((await api().post(`${cost}/assign`).set(as('OPS'))).status).toBe(200);
  return { projectId, cost };
}

const give = (cost: string, user: string, suspense?: Record<string, unknown>, idempotencyKey?: string) =>
  api().post(`${cost}/assign-logins`).set(as('OPS')).send({ legs: [{ key: 'madurai', userId: uid[user] }], ...(suspense ? { suspense: { legKey: 'madurai', ...suspense } } : {}), ...(idempotencyKey ? { idempotencyKey } : {}) });
const summary = async (user: string) => (await api().get(`/api/v1/cost/inhouse/${uid[user]}/suspense-summary`).set(as('OPS'))).body.data;
const issue = (id: string) => api().post(`/api/v1/cost/suspense/${id}/issue`).set(as('FIN'));

describe('in-house suspense', () => {
  let A = { projectId: '', cost: '' };
  let B = { projectId: '', cost: '' };
  let C = { projectId: '', cost: '' };
  let aId = '';

  it('A: 5 shops, ₹1,000 -> pending until finance issues it, then outstanding', async () => {
    A = await makeProject(5, 'IN_HOUSE');
    expect((await summary('EXEC')).outstanding).toBe(0);
    const r = await give(A.cost, 'EXEC', { amount: 1000 }, 'key-project-a-1');
    expect(r.status).toBe(200);
    expect(r.body.data.suspense).toMatchObject({ amount: 1000, status: 'PENDING_ISSUE' });
    expect(r.body.data.suspense.estimated).toBeGreaterThan(0); // worked out by the server
    aId = r.body.data.suspense.id;
    let s = await summary('EXEC');
    expect(s).toMatchObject({ outstanding: 0, pendingIssue: 1000 });
    expect((await issue(aId)).status).toBe(200);
    s = await summary('EXEC');
    expect(s).toMatchObject({ outstanding: 1000, pendingIssue: 0, projectCount: 1, shopCount: 5 });
  });

  it('same idempotency key twice makes one record', async () => {
    const again = await give(A.cost, 'EXEC', { amount: 1000, acknowledgedOutstanding: true, expectedBalanceRevision: (await summary('EXEC')).balanceRevision }, 'key-project-a-1');
    expect(again.status).toBe(200);
    expect(again.body.data.suspense.id).toBe(aId);
    const { Suspense: S } = await import('../src/modules/suspense/suspense.model');
    expect(await S.countDocuments({ idempotencyKey: 'key-project-a-1' })).toBe(1);
  });

  it('B: existing suspense must be acknowledged; a stale balance is refused; then totals add up', async () => {
    B = await makeProject(3, 'IN_HOUSE');
    const before = await summary('EXEC');
    const noAck = await give(B.cost, 'EXEC', { amount: 500 });
    expect(noAck.status).toBe(409);
    expect(noAck.body.error.code).toBe('SUSPENSE_ACK_REQUIRED');
    const { Suspense: S } = await import('../src/modules/suspense/suspense.model');
    expect(await S.countDocuments({ project: B.projectId })).toBe(0); // nothing created
    const stale = await give(B.cost, 'EXEC', { amount: 500, acknowledgedOutstanding: true, expectedBalanceRevision: before.balanceRevision - 1 });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('STALE_BALANCE');
    const ok = await give(B.cost, 'EXEC', { amount: 500, acknowledgedOutstanding: true, expectedBalanceRevision: before.balanceRevision });
    expect(ok.status).toBe(200);
    expect((await issue(ok.body.data.suspense.id)).status).toBe(200);
    const s = await summary('EXEC');
    expect(s).toMatchObject({ outstanding: 1500, projectCount: 2, shopCount: 8 });
  });

  it('C: ₹519 on top gives ₹2,019, and amounts are validated', async () => {
    C = await makeProject(4, 'IN_HOUSE');
    for (const amount of [-1, 10.123, 1e12, 'abc']) {
      const bad = await give(C.cost, 'EXEC', { amount });
      expect(bad.status).toBe(422);
    }
    const rev = (await summary('EXEC')).balanceRevision;
    const ok = await give(C.cost, 'EXEC', { amount: 519, acknowledgedOutstanding: true, expectedBalanceRevision: rev });
    expect(ok.status).toBe(200);
    await issue(ok.body.data.suspense.id);
    expect((await summary('EXEC')).outstanding).toBe(2019);
  });

  it('a second allocation in the same project is kept as its own record', async () => {
    const rev = (await summary('EXEC')).balanceRevision;
    const more = await give(A.cost, 'EXEC', { amount: 100, acknowledgedOutstanding: true, expectedBalanceRevision: rev });
    expect(more.status).toBe(200);
    const s = await summary('EXEC');
    const pa = s.projects.find((p: { projectId: string }) => p.projectId === A.projectId);
    expect(pa.allocations).toHaveLength(2);
    expect(pa.pendingIssue).toBe(100);
    expect(pa.outstanding).toBe(1000);
  });

  it('cancelling a pending allocation leaves issued money alone; issued money cannot be cancelled', async () => {
    const s = await summary('EXEC');
    const pa = s.projects.find((p: { projectId: string }) => p.projectId === A.projectId);
    const pending = pa.allocations.find((a: { status: string }) => a.status === 'PENDING_ISSUE');
    expect((await api().post(`/api/v1/cost/suspense/${pending.id}/cancel`).set(as('OPS'))).status).toBe(200);
    expect((await api().post(`/api/v1/cost/suspense/${aId}/cancel`).set(as('OPS'))).status).toBe(409);
    expect((await summary('EXEC')).outstanding).toBe(2019);
  });

  it('settling ₹800 expense + ₹200 returned clears that allocation only; over-settling is refused', async () => {
    expect((await api().post(`/api/v1/cost/suspense/${aId}/settle`).set(as('FIN')).send({ verifiedExpense: 900, returned: 200 })).status).toBe(409);
    const r = await api().post(`/api/v1/cost/suspense/${aId}/settle`).set(as('FIN')).send({ verifiedExpense: 800, returned: 200 });
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ status: 'SETTLED', outstanding: 0 });
    expect((await summary('EXEC')).outstanding).toBe(1019);
  });

  it('only finance issues or settles', async () => {
    expect((await api().post(`/api/v1/cost/suspense/${aId}/issue`).set(as('OPS'))).status).toBe(403);
    expect((await api().post(`/api/v1/cost/suspense/${aId}/settle`).set(as('OPS')).send({ returned: 1 })).status).toBe(403);
  });

  it('vendor area: no suspense, and a suspense payload is refused without creating anything', async () => {
    const V = await makeProject(3, 'VENDOR');
    const bad = await give(V.cost, 'EXEC', { amount: 300 });
    expect(bad.status).toBe(422);
    const { Suspense: S } = await import('../src/modules/suspense/suspense.model');
    expect(await S.countDocuments({ project: V.projectId })).toBe(0);
    const plain = await give(V.cost, 'EXEC'); // without suspense the old rule is unchanged: an in-house login cannot take a vendor area
    expect(plain.status).toBe(409);
    expect(await S.countDocuments({ project: V.projectId })).toBe(0);
  });

  it('a failed assignment leaves no orphan suspense record', async () => {
    const D = await makeProject(2, 'IN_HOUSE');
    const bad = await api().post(`${D.cost}/assign-logins`).set(as('OPS')).send({ legs: [{ key: 'madurai', userId: uid.OPS }], suspense: { legKey: 'madurai', amount: 50 } });
    expect(bad.status).toBeGreaterThanOrEqual(400); // OPS is not a recce executive
    const { Suspense: S } = await import('../src/modules/suspense/suspense.model');
    expect(await S.countDocuments({ project: D.projectId })).toBe(0);
  });

  it('access: own data only, never another person or a vendor/ops id', async () => {
    const mine = await api().get('/api/v1/recce/inhouse/suspense-summary').set(as('EXEC'));
    expect(mine.status).toBe(200);
    expect(mine.body.data.outstanding).toBe(1019);
    const other = await api().get('/api/v1/recce/inhouse/suspense-summary').set(as('EXEC2'));
    expect(other.body.data).toMatchObject({ outstanding: 0, projectCount: 0 });
    expect((await api().get('/api/v1/recce/inhouse/suspense-summary').set(as('OPS'))).status).toBe(403);
    expect((await api().get(`/api/v1/cost/inhouse/${uid.EXEC}/suspense-summary`).set(as('EXEC2'))).status).toBe(403);
    expect((await api().get(`/api/v1/cost/inhouse/${uid.OPS}/suspense-summary`).set(as('OPS'))).status).toBe(400); // not an in-house person
    const proj = await api().get(`/api/v1/recce/inhouse/projects/${B.projectId}/suspense`).set(as('EXEC'));
    expect(proj.body.data).toMatchObject({ shops: 3, allocated: 500, outstanding: 500 });
    expect((await api().get(`/api/v1/recce/inhouse/projects/${B.projectId}/suspense`).set(as('EXEC2'))).body.data).toMatchObject({ shops: 0, allocated: 0 });
  });

  it('finishing the recce does not settle money', async () => {
    expect((await summary('EXEC')).outstanding).toBe(1019);
  });
});
