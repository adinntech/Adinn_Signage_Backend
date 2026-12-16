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
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'signage-excess-'));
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
  for (const [key, role] of [['BD', 'BD'], ['OPS', 'OPERATIONS'], ['EXEC', 'RECCE_EXECUTIVE'], ['EXEC2', 'RECCE_EXECUTIVE'], ['FIN', 'FINANCE'], ['ADMIN', 'SUPER_ADMIN'], ['COORD', 'RECCE_COORDINATOR'], ['CS', 'CLIENT_SERVICING'], ['VEND', 'VENDOR']] as const) {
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
  // 2026-12-09: plans go to the Operation Head (Admin acts as Head here; HEAD_ONLY so no CMD step).
  await api().put('/api/v1/inhouse-approval/policy').set(as('ADMIN')).send({ mode: 'HEAD_ONLY' });
  const sub = await api().post(`${cost}/submit`).set(as('OPS')).send({ justification: 'Test plan', ...(channel === 'IN_HOUSE' ? { inhouse: [{ legKey: 'madurai', userId: uid.EXEC }] } : {}) });
  expect(sub.status).toBe(200);
  const v = sub.body.data.versions[0];
  for (const it of v.items) expect((await api().post(`${cost}/approval/head`).set(as('ADMIN')).send({ itemKey: it.key, versionNo: v.versionNo, fingerprint: it.fingerprint, decision: 'APPROVE' })).status).toBe(200);
  expect((await api().post(`${cost}/assign`).set(as('OPS'))).status).toBe(200);
  // These checks are about the suspense, not the approval: treat the plan like one sent before the Head approval, so any in-house login may take it.
  const { CostPlan } = await import('../src/modules/costing/costing.model');
  await CostPlan.updateOne({ project: projectId }, { $unset: { approvalFlow: 1 } });
  // 2026-12-10: the final approval now gives the shops to the phone by itself; undo it so the test gives them by hand.
  await (await import('../src/modules/sites/site.model')).Site.updateMany({ project: projectId }, { $unset: { assignedTo: 1, assignedToAt: 1, assignedToBy: 1 }, $set: { status: 'PENDING' } });
  await (await import('../src/modules/suspense/suspense.model')).Suspense.deleteMany({ project: projectId });
  return { projectId, cost };
}

const give = (cost: string, user: string, suspense?: Record<string, unknown>, idempotencyKey?: string) =>
  api().post(`${cost}/assign-logins`).set(as('OPS')).send({ legs: [{ key: 'madurai', userId: uid[user] }], ...(suspense ? { suspense: { legKey: 'madurai', ...suspense } } : {}), ...(idempotencyKey ? { idempotencyKey } : {}) });
const summary = async (user: string) => (await api().get(`/api/v1/cost/inhouse/${uid[user]}/suspense-summary`).set(as('OPS'))).body.data;
const issue = (id: string) => api().post(`/api/v1/cost/suspense/${id}/issue`).set(as('FIN'));


const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
const PDF = Buffer.from('%PDF-1.4\n% test bill\n%%EOF\n');
const M4A = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypM4A '), Buffer.alloc(32, 0)]);
const EXE = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(64, 0)]);
let seq = 0;
const key = () => `idem-key-${Date.now()}-${++seq}`;
type Row = { key: string; amount: unknown; description?: string; files?: [Buffer, string][]; voice?: [Buffer, string][] };

function submit(user: string, projectId: string, rows: Row[], idempotencyKey = key()) {
  let r = api().post(`/api/v1/recce/inhouse/projects/${projectId}/bills`).set(as(user))
    .field('meta', JSON.stringify({ idempotencyKey, bills: rows.map(({ key: k, amount, description }) => ({ key: k, amount, ...(description !== undefined ? { description } : {}) })) }));
  for (const row of rows) {
    for (const [b, n] of row.files ?? [[PNG, 'bill.png']]) r = r.attach(`file_${row.key}`, b, n);
    for (const [b, n] of row.voice ?? []) r = r.attach(`voice_${row.key}`, b, n);
  }
  return r;
}
const mine = async (user: string, projectId: string) => (await api().get(`/api/v1/recce/inhouse/projects/${projectId}/bills`).set(as(user))).body.data;
const projectSusp = async (user: string, projectId: string) => (await api().get(`/api/v1/recce/inhouse/projects/${projectId}/suspense`).set(as(user))).body.data;
const approve = (user: string, id: string, expectedVersion = 1) => api().post(`/api/v1/cost/recce-bills/${id}/approve`).set(as(user)).send({ expectedVersion });
const reject = (user: string, id: string, reason: string, expectedVersion = 1) => api().post(`/api/v1/cost/recce-bills/${id}/reject`).set(as(user)).send({ expectedVersion, reason });
const edit = (user: string, projectId: string, id: string, meta: Record<string, unknown>, files: [Buffer, string][] = []) => {
  let r = api().put(`/api/v1/recce/inhouse/projects/${projectId}/bills/${id}`).set(as(user)).field('meta', JSON.stringify(meta));
  for (const [b, n] of files) r = r.attach('file', b, n);
  return r;
};

const dashSusp = async (user: string) => (await api().get('/api/v1/recce/dashboard').set(as(user))).body.data.suspense;
const excessOf = (user: string) => api().get('/api/v1/recce/inhouse/suspense/excess').set(as(user));
/** Gives (more) cash to a person on the project's leg, acknowledging what they already hold. */
async function cash(cost: string, user: string, amount: number) {
  const rev = (await summary(user)).balanceRevision;
  const r = await give(cost, user, { amount, acknowledgedOutstanding: true, expectedBalanceRevision: rev });
  expect(r.status).toBe(200);
}
const billIds = (r: { body: { data: { bills: { id: string }[] } } }) => r.body.data.bills.map((b) => b.id);

describe('excess amount (expense above the issued suspense)', () => {
  it('₹500 issued, ₹700 of bills submitted (not blocked): excess ₹200, not ₹700; outstanding untouched', async () => {
    const P = await makeProject(2, 'IN_HOUSE');
    await cash(P.cost, 'EXEC', 500);
    const r = await submit('EXEC', P.projectId, [{ key: 'a', amount: 400 }, { key: 'b', amount: 300 }]);
    expect(r.status).toBe(201);
    const s = await projectSusp('EXEC', P.projectId);
    expect(s).toMatchObject({ issued: 500, settled: 0, returned: 0, outstanding: 500, submittedBillsAmount: 700, submittedBillsCount: 2, recognizedExpense: 700, excessAmount: 200 });
    // existing keys stay as before
    for (const k of ['estimated', 'allocated', 'pendingIssue', 'shops', 'allocations']) expect(s).toHaveProperty(k);
    const x = (await excessOf('EXEC')).body.data;
    const row = x.projects.find((p: { projectId: string }) => p.projectId === P.projectId);
    expect(row).toMatchObject({ issued: 500, outstanding: 500, settled: 0, returned: 0, submittedBillsAmount: 700, submittedBillsCount: 2, recognizedExpense: 700, excessAmount: 200, billStatus: { pending: 2, settling: 0 } });
    expect(row.code).toBeTruthy();
    expect(row.lastUpdatedAt).toBeTruthy();
  });

  it('₹500 issued, ₹300 settled + ₹300 pending: excess ₹100; approving within the outstanding never double counts', async () => {
    const P = await makeProject(2, 'IN_HOUSE');
    await cash(P.cost, 'EXEC', 500);
    const [a] = billIds(await submit('EXEC', P.projectId, [{ key: 'a', amount: 300 }]));
    expect((await approve('OPS', a!)).status).toBe(200);
    await submit('EXEC', P.projectId, [{ key: 'b', amount: 300 }]);
    expect(await projectSusp('EXEC', P.projectId)).toMatchObject({ settled: 300, outstanding: 200, submittedBillsAmount: 300, recognizedExpense: 600, excessAmount: 100 });
    // settling ₹150 of pending bills: settled +150, pending -150 -> excess unchanged
    const [c] = billIds(await submit('EXEC', P.projectId, [{ key: 'c', amount: 150 }]));
    const before = (await projectSusp('EXEC', P.projectId)).excessAmount;
    expect(before).toBe(250);
    expect((await approve('OPS', c!)).status).toBe(200);
    expect(await projectSusp('EXEC', P.projectId)).toMatchObject({ settled: 450, outstanding: 50, submittedBillsAmount: 300, excessAmount: 250 });
  });

  it('₹1,000 issued: ₹750 of bills -> ₹0; exactly ₹1,000 -> ₹0; decimals are exact', async () => {
    const P = await makeProject(2, 'IN_HOUSE');
    await cash(P.cost, 'EXEC', 1000);
    await submit('EXEC', P.projectId, [{ key: 'a', amount: 750 }]);
    expect((await projectSusp('EXEC', P.projectId)).excessAmount).toBe(0);
    await submit('EXEC', P.projectId, [{ key: 'b', amount: 249.9 }, { key: 'c', amount: 0.1 }]);
    expect(await projectSusp('EXEC', P.projectId)).toMatchObject({ submittedBillsAmount: 1000, excessAmount: 0 });
    await submit('EXEC', P.projectId, [{ key: 'd', amount: 0.01 }, { key: 'e', amount: 10.29 }]);
    expect((await projectSusp('EXEC', P.projectId)).excessAmount).toBe(10.3);
  });

  it('rejected bills are excluded; an edited / resubmitted bill counts only its latest version', async () => {
    const P = await makeProject(2, 'IN_HOUSE');
    await cash(P.cost, 'EXEC', 500);
    const [a, b] = billIds(await submit('EXEC', P.projectId, [{ key: 'a', amount: 400 }, { key: 'b', amount: 300 }]));
    expect((await projectSusp('EXEC', P.projectId)).excessAmount).toBe(200);
    expect((await reject('OPS', b!, 'Blurred bill copy')).status).toBe(200);
    expect(await projectSusp('EXEC', P.projectId)).toMatchObject({ submittedBillsAmount: 400, excessAmount: 0 });
    const old = (await mine('EXEC', P.projectId)).bills.find((x: { id: string }) => x.id === b);
    expect((await edit('EXEC', P.projectId, b!, { expectedVersion: 1, amount: 350, keepFiles: [old.files[0].id] })).status).toBe(200);
    expect(await projectSusp('EXEC', P.projectId)).toMatchObject({ submittedBillsAmount: 750, excessAmount: 250 });
    expect((await edit('EXEC', P.projectId, a!, { expectedVersion: 1, amount: 100, keepFiles: [(await mine('EXEC', P.projectId)).bills.find((x: { id: string }) => x.id === a).files[0].id] })).status).toBe(200);
    expect(await projectSusp('EXEC', P.projectId)).toMatchObject({ submittedBillsAmount: 450, excessAmount: 0 });
  });

  it('more cash issued lowers the excess; returned cash raises it once (no double deduction)', async () => {
    const P = await makeProject(2, 'IN_HOUSE');
    await cash(P.cost, 'EXEC', 1000);
    await submit('EXEC', P.projectId, [{ key: 'a', amount: 900 }]);
    expect((await projectSusp('EXEC', P.projectId)).excessAmount).toBe(0);
    const open = (await projectSusp('EXEC', P.projectId)).allocations.find((x: { status: string }) => x.status === 'ISSUED');
    expect((await api().post(`/api/v1/cost/suspense/${open.id}/settle`).set(as('FIN')).send({ verifiedExpense: 0, returned: 200 })).status).toBe(200);
    expect(await projectSusp('EXEC', P.projectId)).toMatchObject({ issued: 1000, returned: 200, outstanding: 800, excessAmount: 100 });
    await cash(P.cost, 'EXEC', 150);
    expect(await projectSusp('EXEC', P.projectId)).toMatchObject({ issued: 1150, outstanding: 950, excessAmount: 0 });
  });

  it('dashboard: per-project excess is summed, a surplus in one project never offsets another', async () => {
    const A = await makeProject(2, 'IN_HOUSE');
    const B = await makeProject(2, 'IN_HOUSE');
    await cash(A.cost, 'EXEC2', 500);
    await cash(B.cost, 'EXEC2', 1000);
    await submit('EXEC2', A.projectId, [{ key: 'a', amount: 700 }]);
    await submit('EXEC2', B.projectId, [{ key: 'b', amount: 500 }]);
    const d = await dashSusp('EXEC2');
    expect(d).toMatchObject({ excessAmount: 200, excessProjectCount: 1, outstanding: 1500, submittedBillsAmount: 1200, submittedBillsCount: 2 });
    const rowA = d.projects.find((p: { projectId: string }) => p.projectId === A.projectId);
    const rowB = d.projects.find((p: { projectId: string }) => p.projectId === B.projectId);
    expect(rowA.excessAmount).toBe(200);
    expect(rowB.excessAmount).toBe(0);
    const x = (await excessOf('EXEC2')).body.data;
    expect(x).toMatchObject({ excessAmount: 200, excessProjectCount: 1 });
    expect(x.projects.map((p: { projectId: string }) => p.projectId)).toEqual([A.projectId]); // only projects with an excess
  });

  it('security: only the in-house person sees their own excess; vendor / Ops / Finance / Admin are refused, no auth 401', async () => {
    expect((await excessOf('VEND')).status).toBe(403);
    expect((await excessOf('OPS')).status).toBe(403);
    expect((await excessOf('FIN')).status).toBe(403);
    expect((await excessOf('ADMIN')).status).toBe(403);
    expect((await api().get('/api/v1/recce/inhouse/suspense/excess')).status).toBe(401);
    // EXEC2 never sees EXEC's projects
    const mineX = (await excessOf('EXEC2')).body.data;
    const theirs = (await excessOf('EXEC')).body.data;
    const ids2 = new Set(mineX.projects.map((p: { projectId: string }) => p.projectId));
    expect(theirs.projects.some((p: { projectId: string }) => ids2.has(p.projectId))).toBe(false);
    const { fieldSuspense } = await import('../src/modules/suspense/suspense.service');
    expect(await fieldSuspense({ id: uid.VEND!, role: 'VENDOR' })).toBeNull();
  });

  it('web review list carries the project issued / outstanding from the ledger (person-scoped when filtered)', async () => {
    const P = await makeProject(2, 'IN_HOUSE');
    await cash(P.cost, 'EXEC', 600);
    const [a] = billIds(await submit('EXEC', P.projectId, [{ key: 'a', amount: 250 }]));
    let l = (await api().get(`/api/v1/cost/recce-bills?projectId=${P.projectId}`).set(as('OPS'))).body.data;
    expect(l.suspense).toMatchObject({ issued: 600, outstanding: 600, scope: 'PROJECT' });
    expect((await approve('OPS', a!)).status).toBe(200);
    l = (await api().get(`/api/v1/cost/recce-bills?projectId=${P.projectId}`).set(as('OPS'))).body.data;
    expect(l.suspense).toMatchObject({ issued: 600, outstanding: 350 });
    l = (await api().get(`/api/v1/cost/recce-bills?projectId=${P.projectId}&userId=${uid.EXEC2}`).set(as('OPS'))).body.data;
    expect(l.suspense).toMatchObject({ issued: 0, outstanding: 0, scope: 'PERSON' });
    // the existing summary keys are unchanged
    expect(l.summary).toHaveProperty('total');
    expect(l.summary).toHaveProperty('submittedBillsAmount');
  });

  it('web Recce Bills: the same excess as the phone; approved / rejected use the latest version only', async () => {
    const P = await makeProject(2, 'IN_HOUSE');
    await cash(P.cost, 'EXEC', 500);
    const [a, b] = billIds(await submit('EXEC', P.projectId, [{ key: 'a', amount: 300 }, { key: 'b', amount: 400 }]));
    const web = async (q = '') => (await api().get(`/api/v1/cost/recce-bills?projectId=${P.projectId}${q}`).set(as('OPS'))).body.data;
    let l = await web();
    expect(l.suspense.excess).toMatchObject({ excessAmount: 200, issued: 500, submittedBillsAmount: 700, submittedBillsCount: 2, recognizedExpense: 700 });
    expect(l.suspense.excess.people).toEqual([{ userId: uid.EXEC, name: 'EXEC', excessAmount: 200 }]);
    expect((await projectSusp('EXEC', P.projectId)).excessAmount).toBe(l.suspense.excess.excessAmount); // phone == web
    expect((await web(`&userId=${uid.EXEC}`)).suspense.excess.excessAmount).toBe(200);
    expect((await web(`&userId=${uid.EXEC2}`)).suspense.excess.excessAmount).toBe(0);

    expect((await approve('OPS', a!)).status).toBe(200);
    expect((await reject('OPS', b!, 'Blurred bill photo')).status).toBe(200);
    l = await web();
    expect(l.summary.approved).toEqual({ count: 1, amount: 300 });
    expect(l.summary.rejected).toEqual({ count: 1, amount: 400 });
    expect(l.suspense.excess).toMatchObject({ excessAmount: 0, settled: 300, outstanding: 200 });
    // Resubmitted with a new amount: no longer rejected; the excess counts the new version only.
    const old = (await mine('EXEC', P.projectId)).bills.find((x: { id: string }) => x.id === b);
    expect((await edit('EXEC', P.projectId, b!, { expectedVersion: 1, amount: 250, keepFiles: [old.files[0].id] })).status).toBe(200);
    l = await web();
    expect(l.summary.rejected).toEqual({ count: 0, amount: 0 });
    expect(l.summary.approved).toEqual({ count: 1, amount: 300 });
    expect(l.suspense.excess.excessAmount).toBe(50);
    expect((await projectSusp('EXEC', P.projectId)).excessAmount).toBe(50);
    // Vendor / Finance never reach the web list.
    for (const u of ['VEND', 'FIN', 'EXEC']) expect((await api().get(`/api/v1/cost/recce-bills?projectId=${P.projectId}`).set(as(u))).status).toBe(403);
  });
});
