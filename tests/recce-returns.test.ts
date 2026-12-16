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
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'signage-returns-'));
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

/* ---------------------------------------------------------------- cash returns */

type RRow = { key: string; amount: unknown; description?: string; files?: [Buffer, string][]; voice?: [Buffer, string][] };
function submitReturn(user: string, projectId: string, rows: RRow[], idempotencyKey = key(), extraMeta: Record<string, unknown> = {}) {
  let r = api().post(`/api/v1/recce/inhouse/projects/${projectId}/returns`).set(as(user))
    .field('meta', JSON.stringify({ idempotencyKey, returns: rows.map(({ key: k, amount, description }) => ({ key: k, amount, ...(description !== undefined ? { description } : {}) })), ...extraMeta }));
  for (const row of rows) {
    for (const [b, n] of row.files ?? [[PNG, 'paid.png']]) r = r.attach(`file_${row.key}`, b, n);
    for (const [b, n] of row.voice ?? []) r = r.attach(`voice_${row.key}`, b, n);
  }
  return r;
}
const myReturns = async (user: string, projectId: string) => (await api().get(`/api/v1/recce/inhouse/projects/${projectId}/returns`).set(as(user))).body.data;
const approveR = (user: string, id: string, expectedVersion = 1) => api().post(`/api/v1/cost/recce-returns/${id}/approve`).set(as(user)).send({ expectedVersion });
const rejectR = (user: string, id: string, reason: string, expectedVersion = 1) => api().post(`/api/v1/cost/recce-returns/${id}/reject`).set(as(user)).send({ expectedVersion, reason });
const editR = (user: string, projectId: string, id: string, meta: Record<string, unknown>, files: [Buffer, string][] = []) => {
  let r = api().put(`/api/v1/recce/inhouse/projects/${projectId}/returns/${id}`).set(as(user)).field('meta', JSON.stringify(meta));
  for (const [b, n] of files) r = r.attach('file', b, n);
  return r;
};
const reviewR = async (user: string, projectId: string, q = '') => api().get(`/api/v1/cost/recce-returns?projectId=${projectId}${q}`).set(as(user));
const retIds = (r: { body: { data: { returns: { id: string }[] } } }) => r.body.data.returns.map((b) => b.id);

describe('excess amount — the user\'s 10 cases (formula kept: settled + open bills - (issued - returned))', () => {
  it('case 1: issued 463.20, settled 100, open bills 650 (500 + 50 + 100 v2), rejected 300 -> excess 286.80 (user-confirmed)', async () => {
    const P = await makeProject(2, 'IN_HOUSE');
    await cash(P.cost, 'EXEC', 463.2);
    const [s1] = billIds(await submit('EXEC', P.projectId, [{ key: 'a', amount: 100 }]));
    expect((await approve('OPS', s1!)).status).toBe(200);
    const [r2] = billIds(await submit('EXEC', P.projectId, [{ key: 'a', amount: 300 }]));
    expect((await reject('OPS', r2!, 'Not a project expense')).status).toBe(200);
    const [, , b3] = billIds(await submit('EXEC', P.projectId, [{ key: 'a', amount: 500 }, { key: 'b', amount: 50 }, { key: 'c', amount: 80 }]));
    const cur = (await mine('EXEC', P.projectId)).bills.find((b: { id: string }) => b.id === b3);
    expect((await edit('EXEC', P.projectId, b3!, { expectedVersion: 1, amount: 100, keepFiles: cur.files.map((f: { id: string }) => f.id) })).status).toBe(200);
    expect(await projectSusp('EXEC', P.projectId)).toMatchObject({ issued: 463.2, settled: 100, outstanding: 363.2, submittedBillsAmount: 650, submittedBillsCount: 3, recognizedExpense: 750, excessAmount: 286.8 });
  });

  const simple: [string, number, number, number[], number][] = [
    ['case 2', 500, 0, [700], 200],
    ['case 4', 500, 0, [500], 0],
    ['case 5', 1000, 0, [750], 0],
    ['case 8', 463.2, 0, [650.75], 187.55],
    ['case 9', 500, 0, [600], 100],
  ];
  for (const [name, issued, , bills, expected] of simple) {
    it(`${name}: issued ${issued}, open bills ${bills.join('+')} -> excess ${expected}`, async () => {
      const P = await makeProject(1, 'IN_HOUSE');
      await cash(P.cost, 'EXEC', issued);
      expect((await submit('EXEC', P.projectId, bills.map((amount, i) => ({ key: `k${i}`, amount })))).status).toBe(201);
      expect((await projectSusp('EXEC', P.projectId)).excessAmount).toBe(expected);
    });
  }

  it('case 3: issued 500, settled 300, open bills 300 -> excess 100', async () => {
    const P = await makeProject(1, 'IN_HOUSE');
    await cash(P.cost, 'EXEC', 500);
    const [a] = billIds(await submit('EXEC', P.projectId, [{ key: 'a', amount: 300 }]));
    expect((await approve('OPS', a!)).status).toBe(200);
    await submit('EXEC', P.projectId, [{ key: 'b', amount: 300 }]);
    expect(await projectSusp('EXEC', P.projectId)).toMatchObject({ issued: 500, settled: 300, submittedBillsAmount: 300, excessAmount: 100 });
  });

  it('case 6: nothing issued, open bills 250 -> excess 250', async () => {
    const P = await makeProject(1, 'IN_HOUSE');
    expect((await give(P.cost, 'EXEC2')).status).toBe(200);
    // giving the shops creates the estimated-cost suspense; cancel it (allowed while nothing is settled) so nothing is issued
    for (const al of (await projectSusp('EXEC2', P.projectId)).allocations) expect((await api().post(`/api/v1/cost/suspense/${al.id}/cancel`).set(as('OPS'))).status).toBe(200);
    expect((await submit('EXEC2', P.projectId, [{ key: 'a', amount: 250 }])).status).toBe(201);
    expect(await projectSusp('EXEC2', P.projectId)).toMatchObject({ issued: 0, settled: 0, submittedBillsAmount: 250, excessAmount: 250 });
  });

  it('case 7: settled 700 against issued 500 is refused by the ledger; a stored record of that shape still gives excess 200', async () => {
    const P = await makeProject(1, 'IN_HOUSE');
    await cash(P.cost, 'EXEC', 500);
    const [a] = billIds(await submit('EXEC', P.projectId, [{ key: 'a', amount: 700 }]));
    const refused = await approve('OPS', a!);
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('BILL_EXCEEDS_OUTSTANDING');
    // Not reachable through the API (settle / bill approval refuse it); written directly to prove the formula only.
    const { Suspense } = await import('../src/modules/suspense/suspense.model');
    const { RecceBill } = await import('../src/modules/recce-bills/recceBill.model');
    await RecceBill.updateOne({ _id: a }, { $set: { status: 'REJECTED' } });
    await Suspense.updateOne({ project: P.projectId, user: uid.EXEC }, { $set: { settledPaise: 70000 } });
    expect(await projectSusp('EXEC', P.projectId)).toMatchObject({ issued: 500, settled: 700, outstanding: 0, submittedBillsAmount: 0, excessAmount: 200 });
  });

  it('case 10: issued 500, bills 400 + 300 -> 200; approving 400 keeps 200; approving 300 more is refused and 200 stays', async () => {
    const P = await makeProject(1, 'IN_HOUSE');
    await cash(P.cost, 'EXEC', 500);
    const [a, b] = billIds(await submit('EXEC', P.projectId, [{ key: 'a', amount: 400 }, { key: 'b', amount: 300 }]));
    expect((await projectSusp('EXEC', P.projectId)).excessAmount).toBe(200);
    expect((await approve('OPS', a!)).status).toBe(200);
    expect(await projectSusp('EXEC', P.projectId)).toMatchObject({ settled: 400, outstanding: 100, submittedBillsAmount: 300, excessAmount: 200 });
    expect((await approve('OPS', b!)).status).toBe(409);
    expect((await projectSusp('EXEC', P.projectId)).excessAmount).toBe(200);
  });
});

describe('cash returns (in-house only, Recce Operations approval posts to the suspense)', () => {
  it('vendor, Finance, CS and an unassigned in-house login are refused; one person never sees another\'s return', async () => {
    const P = await makeProject(1, 'IN_HOUSE');
    await cash(P.cost, 'EXEC', 500);
    const [id] = retIds(await submitReturn('EXEC', P.projectId, [{ key: 'a', amount: 50 }]));
    for (const u of ['VEND', 'FIN', 'CS', 'OPS']) {
      expect((await api().get(`/api/v1/recce/inhouse/projects/${P.projectId}/returns`).set(as(u))).status).toBe(403);
      expect((await submitReturn(u, P.projectId, [{ key: 'a', amount: 10 }])).status).toBe(403);
    }
    for (const u of ['VEND', 'FIN', 'CS', 'EXEC']) {
      expect((await reviewR(u, P.projectId)).status).toBe(403);
      expect((await approveR(u, id!)).status).toBe(403);
      expect((await rejectR(u, id!, 'not allowed here')).status).toBe(403);
    }
    // EXEC2 is not on the project
    expect((await api().get(`/api/v1/recce/inhouse/projects/${P.projectId}/returns`).set(as('EXEC2'))).status).toBe(404);
    expect((await api().get(`/api/v1/recce/inhouse/projects/${P.projectId}/returns/${id}`).set(as('EXEC2'))).status).toBe(404);
    // vendor dashboard has no return keys at all (suspense is null for a vendor)
    const vd = await api().get('/api/v1/recce/dashboard').set(as('VEND'));
    expect(vd.body.data?.suspense ?? null).toBeNull();
  });

  it('validation: screenshot required, pictures only (signature checked), amount rules, strict meta', async () => {
    const P = await makeProject(1, 'IN_HOUSE');
    await cash(P.cost, 'EXEC', 500);
    expect((await submitReturn('EXEC', P.projectId, [{ key: 'a', amount: 10, files: [] }])).status).toBe(422);
    expect((await submitReturn('EXEC', P.projectId, [{ key: 'a', amount: 10, files: [[PDF, 'paid.pdf']] }])).status).toBe(400);
    expect((await submitReturn('EXEC', P.projectId, [{ key: 'a', amount: 10, files: [[EXE, 'paid.png']] }])).status).toBe(400);
    for (const amount of [0, -5, 10.555, '10', 2_000_000]) expect((await submitReturn('EXEC', P.projectId, [{ key: 'a', amount }])).status).toBe(422);
    expect((await submitReturn('EXEC', P.projectId, [{ key: 'a', amount: 10 }], key(), { total: 1 })).status).toBe(422);
    expect((await submitReturn('EXEC', P.projectId, [{ key: 'a', amount: 10 }, { key: 'a', amount: 20 }])).status).toBe(400);
    expect((await myReturns('EXEC', P.projectId)).returns).toHaveLength(0);
  });

  it('available = outstanding - open returns - open bills; the total of all rows must fit; retry is idempotent', async () => {
    const P = await makeProject(1, 'IN_HOUSE');
    await cash(P.cost, 'EXEC', 500);
    await submit('EXEC', P.projectId, [{ key: 'b', amount: 100 }]);
    expect((await myReturns('EXEC', P.projectId)).availability).toMatchObject({ outstanding: 500, pendingBills: 100, pendingReturns: 0, available: 400 });
    const over = await submitReturn('EXEC', P.projectId, [{ key: 'a', amount: 300 }, { key: 'b', amount: 100.01 }]);
    expect(over.status).toBe(409);
    expect(over.body.error.code).toBe('RETURN_EXCEEDS_AVAILABLE');
    const k = key();
    const first = await submitReturn('EXEC', P.projectId, [{ key: 'a', amount: 150.25, description: 'GPay to office', voice: [[M4A, 'note.m4a']] }, { key: 'b', amount: 49.75 }], k);
    expect(first.status).toBe(201);
    const again = await submitReturn('EXEC', P.projectId, [{ key: 'a', amount: 150.25 }, { key: 'b', amount: 49.75 }], k);
    expect(retIds(again)).toEqual(retIds(first));
    const m = await myReturns('EXEC', P.projectId);
    expect(m.returns).toHaveLength(2);
    expect(m.summary).toMatchObject({ pendingReturnAmount: 200, pendingReturnCount: 2 });
    expect(m.availability).toMatchObject({ outstanding: 500, pendingBills: 100, pendingReturns: 200, available: 200 });
    expect(m.returns[0].returnNo).toMatch(/^RR-\d{6}$/);
    // pending returns are NOT returned money yet
    expect(await projectSusp('EXEC', P.projectId)).toMatchObject({ issued: 500, settled: 0, returned: 0, outstanding: 500, pendingReturnAmount: 200, pendingReturnCount: 2, availableReturnAmount: 200 });
    // the files open for the owner only
    const ret = m.returns.find((r: { voice: unknown[] }) => r.voice.length);
    expect((await api().get(`/api/v1/recce/inhouse/projects/${P.projectId}/returns/${ret.id}/files/${ret.files[0].id}`).set(as('EXEC'))).status).toBe(200);
    expect((await api().get(`/api/v1/recce/inhouse/projects/${P.projectId}/returns/${ret.id}/files/${ret.files[0].id}`).set(as('EXEC2'))).status).toBe(404);
  });

  it('approve posts: returned +amount, outstanding -amount, issued/settled unchanged; once only; stale version refused', async () => {
    const P = await makeProject(1, 'IN_HOUSE');
    await cash(P.cost, 'EXEC', 500);
    const [id] = retIds(await submitReturn('EXEC', P.projectId, [{ key: 'a', amount: 120.5 }]));
    expect((await approveR('OPS', id!, 2)).status).toBe(409);
    const list = (await reviewR('OPS', P.projectId)).body.data;
    expect(list.returns[0].balance).toMatchObject({ outstanding: 500, outstandingAfter: 379.5, fits: true });
    expect(list.suspense).toMatchObject({ issued: 500, outstanding: 500, settled: 0, returned: 0 });
    const ok = await approveR('OPS', id!);
    expect(ok.status).toBe(200);
    expect(ok.body.data).toMatchObject({ status: 'RETURNED', settlementRef: expect.stringMatching(/^RR-\d{6}-v1$/) });
    expect(await projectSusp('EXEC', P.projectId)).toMatchObject({ issued: 500, settled: 0, returned: 120.5, outstanding: 379.5, pendingReturnAmount: 0, approvedReturnCount: 1, excessAmount: 0 });
    expect((await approveR('OPS', id!)).status).toBe(409);
    expect((await rejectR('OPS', id!, 'too late now')).status).toBe(409);
    expect((await editR('EXEC', P.projectId, id!, { expectedVersion: 1, amount: 10 }, [[PNG, 'p.png']])).status).toBe(409);
    const d = await dashSusp('EXEC');
    const row = d.projects.find((p: { projectId: string }) => p.projectId === P.projectId);
    expect(row).toMatchObject({ outstanding: 379.5, approvedReturnCount: 1, pendingReturnAmount: 0 });
    expect(d.outstanding).toBeGreaterThanOrEqual(379.5);
  });

  it('reject keeps balances; resubmit appends v2 and keeps v1 + the rejection in history', async () => {
    const P = await makeProject(1, 'IN_HOUSE');
    await cash(P.cost, 'EXEC', 500);
    const [id] = retIds(await submitReturn('EXEC', P.projectId, [{ key: 'a', amount: 80 }]));
    expect((await rejectR('OPS', id!, 'bad')).status).toBe(422);
    expect((await rejectR('OPS', id!, 'Screenshot does not show the UTR')).status).toBe(200);
    expect(await projectSusp('EXEC', P.projectId)).toMatchObject({ returned: 0, outstanding: 500, pendingReturnAmount: 0, rejectedReturnAmount: 80, rejectedReturnCount: 1 });
    expect((await approveR('OPS', id!)).status).toBe(409);
    const cur = (await myReturns('EXEC', P.projectId)).returns[0];
    const re = await editR('EXEC', P.projectId, id!, { expectedVersion: 1, amount: 75, description: 'UTR visible', keepFiles: cur.files.map((f: { id: string }) => f.id) }, [[PNG, 'utr.png']]);
    expect(re.status).toBe(200);
    expect(re.body.data).toMatchObject({ status: 'PENDING', currentVersion: 2, resubmitted: true, amount: 75, rejection: null });
    expect(re.body.data.versions.map((v: { amount: number }) => v.amount)).toEqual([80, 75]);
    expect(re.body.data.events.map((e: { action: string }) => e.action)).toEqual(['SUBMITTED', 'REJECTED', 'RESUBMITTED']);
    expect(re.body.data.files).toHaveLength(2);
    expect((await approveR('OPS', id!, 1)).status).toBe(409);
    expect((await approveR('OPS', id!, 2)).status).toBe(200);
    expect(await projectSusp('EXEC', P.projectId)).toMatchObject({ returned: 75, outstanding: 425, rejectedReturnCount: 0, approvedReturnCount: 1 });
  });

  it('approval re-checks the available amount: a bill submitted later wins; the return stays pending and nothing moves', async () => {
    const P = await makeProject(1, 'IN_HOUSE');
    await cash(P.cost, 'EXEC', 500);
    const [id] = retIds(await submitReturn('EXEC', P.projectId, [{ key: 'a', amount: 300 }]));
    await submit('EXEC', P.projectId, [{ key: 'b', amount: 300 }]);
    const r = await approveR('OPS', id!);
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('RETURN_EXCEEDS_AVAILABLE');
    const m = await myReturns('EXEC', P.projectId);
    expect(m.returns[0]).toMatchObject({ status: 'PENDING', currentVersion: 1 });
    expect(await projectSusp('EXEC', P.projectId)).toMatchObject({ returned: 0, outstanding: 500 });
    expect((await reviewR('OPS', P.projectId)).body.data.returns[0].balance).toMatchObject({ fits: false, available: 200 });
    // an edit down to what fits is accepted and then approved
    expect((await editR('EXEC', P.projectId, id!, { expectedVersion: 1, amount: 250, keepFiles: m.returns[0].files.map((f: { id: string }) => f.id) })).status).toBe(409);
    expect((await editR('EXEC', P.projectId, id!, { expectedVersion: 1, amount: 200, keepFiles: m.returns[0].files.map((f: { id: string }) => f.id) })).status).toBe(200);
    expect((await approveR('OPS', id!, 2)).status).toBe(200);
    expect(await projectSusp('EXEC', P.projectId)).toMatchObject({ returned: 200, outstanding: 300, submittedBillsAmount: 300 });
  });

  it('posts oldest allocation first and splits; compensation leaves no partial posting', async () => {
    const P = await makeProject(1, 'IN_HOUSE');
    await cash(P.cost, 'EXEC', 100);
    await cash(P.cost, 'EXEC', 200);
    const [id] = retIds(await submitReturn('EXEC', P.projectId, [{ key: 'a', amount: 150 }]));
    expect((await approveR('OPS', id!)).status).toBe(200);
    const s = await projectSusp('EXEC', P.projectId);
    expect(s).toMatchObject({ issued: 300, returned: 150, outstanding: 150 });
    const legs = [...s.allocations].sort((a: { allocatedAt: string }, b: { allocatedAt: string }) => a.allocatedAt.localeCompare(b.allocatedAt));
    expect(legs.map((a: { returned: number; settled: number }) => [a.returned, a.settled])).toEqual([[100, 0], [50, 0]]);
    expect(legs[0].status).toBe('SETTLED');
    // concurrent approvals of the same request: exactly one posts
    const [id2] = retIds(await submitReturn('EXEC', P.projectId, [{ key: 'a', amount: 50 }]));
    const both = await Promise.all([approveR('OPS', id2!), approveR('OPS', id2!)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await projectSusp('EXEC', P.projectId)).returned).toBe(200);
  });

  it('Recce Operations list: tiles data, filters (status / person / date), per-person scope', async () => {
    const P = await makeProject(1, 'IN_HOUSE');
    await cash(P.cost, 'EXEC', 500);
    const [a, b, c] = retIds(await submitReturn('EXEC', P.projectId, [{ key: 'a', amount: 10 }, { key: 'b', amount: 20 }, { key: 'c', amount: 30 }]));
    await approveR('OPS', a!);
    await rejectR('OPS', b!, 'wrong account');
    const all = (await reviewR('OPS', P.projectId)).body.data;
    expect(all.summary).toMatchObject({ pending: { count: 1, amount: 30 }, returned: { count: 1, amount: 10 }, rejected: { count: 1, amount: 20 } });
    expect(all.suspense).toMatchObject({ issued: 500, returned: 10, outstanding: 490, settled: 0 });
    expect(all.people).toEqual([{ id: uid.EXEC, name: 'EXEC' }]);
    expect((await reviewR('OPS', P.projectId, '&status=PENDING')).body.data.returns.map((r: { id: string }) => r.id)).toEqual([c]);
    expect((await reviewR('OPS', P.projectId, `&userId=${uid.EXEC2}`)).body.data.returns).toHaveLength(0);
    expect((await reviewR('OPS', P.projectId, '&from=2000-01-01&to=2000-01-02')).body.data.returns).toHaveLength(0);
    expect((await reviewR('OPS', P.projectId, '&status=BOGUS')).status).toBe(422);
    const f = all.returns.find((r: { id: string }) => r.id === c);
    expect((await api().get(`/api/v1/cost/recce-returns/${c}/files/${f.files[0].id}`).set(as('OPS'))).status).toBe(200);
  });
});
