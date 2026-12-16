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
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'signage-bills-'));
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

describe('in-house recce bills', () => {
  let A = { projectId: '', cost: '' };
  let b100 = '';
  let b250 = '';
  let b350 = '';

  it('₹1,000 issued: three bills (100 / 250 / 350) are pending, Submitted Bills shows ₹700 / 3, outstanding stays ₹1,000', async () => {
    A = await makeProject(4, 'IN_HOUSE');
    expect((await give(A.cost, 'EXEC', { amount: 1000 }, 'bills-a-1')).status).toBe(200);
    const r = await submit('EXEC', A.projectId, [
      { key: 'r1', amount: 100, description: 'Bus ticket', files: [[PNG, 'ticket.png'], [PDF, 'ticket.pdf']] },
      { key: 'r2', amount: 250, voice: [[M4A, 'note.m4a']] },
      { key: 'r3', amount: 350.5, description: 'Lunch', voice: [[M4A, 'lunch.m4a']] },
    ]);
    expect(r.status).toBe(201);
    const bills = r.body.data.bills;
    expect(bills).toHaveLength(3);
    expect(new Set(bills.map((b: { batchId: string }) => b.batchId)).size).toBe(1);
    expect(bills[0]).toMatchObject({ amount: 100, status: 'PENDING', currentVersion: 1, description: 'Bus ticket' });
    expect(bills[0].files).toHaveLength(2);
    expect(bills[1].voice).toHaveLength(1);
    expect(bills[2].amount).toBe(350.5);
    expect(JSON.stringify(r.body)).not.toMatch(/"key"|storage"|uploads/); // no storage keys / paths leak
    [b100, b250, b350] = bills.map((b: { id: string }) => b.id);
    const s = await projectSusp('EXEC', A.projectId);
    expect(s).toMatchObject({ issued: 1000, settled: 0, outstanding: 1000, submittedBillsAmount: 700.5, submittedBillsCount: 3 });
    const dash = (await api().get('/api/v1/recce/dashboard').set(as('EXEC'))).body.data;
    expect(dash.suspense).toMatchObject({ submittedBillsAmount: 700.5, submittedBillsCount: 3 });
    expect(dash.suspense.projects.find((p: { projectId: string }) => p.projectId === A.projectId)).toMatchObject({ submittedBillsAmount: 700.5, submittedBillsCount: 3 });
  });

  it('the same submit retried (network / double tap) creates no second batch', async () => {
    const k = key();
    const one = await submit('EXEC', A.projectId, [{ key: 'x', amount: 10 }], k);
    const two = await submit('EXEC', A.projectId, [{ key: 'x', amount: 10 }], k);
    expect(one.status).toBe(201);
    expect(two.body.data.bills[0].id).toBe(one.body.data.bills[0].id);
    const { RecceBill } = await import('../src/modules/recce-bills/recceBill.model');
    expect(await RecceBill.countDocuments({ submissionKey: k })).toBe(1);
    // tidy: reject it so it does not count further
    expect((await reject('OPS', one.body.data.bills[0].id, 'Test duplicate row')).status).toBe(200);
  });

  it('validation: amount, attachment, file type and content', async () => {
    for (const amount of [0, -5, 10.123, 'abc', '100', 1e12, null]) {
      expect((await submit('EXEC', A.projectId, [{ key: 'v', amount }])).status, String(amount)).toBe(422);
    }
    expect((await submit('EXEC', A.projectId, [{ key: 'v', amount: 10, files: [] }])).status).toBe(422); // no bill picture
    expect((await submit('EXEC', A.projectId, [{ key: 'v', amount: 10, files: [[EXE, 'virus.exe']] }])).status).toBe(400);
    expect((await submit('EXEC', A.projectId, [{ key: 'v', amount: 10, files: [[EXE, 'photo.png']] }])).status).toBe(400); // renamed exe
    expect((await submit('EXEC', A.projectId, [{ key: 'v', amount: 10, files: [[PDF, 'bill.docx']] }])).status).toBe(400);
    expect((await submit('EXEC', A.projectId, [{ key: '../x', amount: 10 }])).status).toBe(422);
    expect((await api().post(`/api/v1/recce/inhouse/projects/${A.projectId}/bills`).set(as('EXEC')).field('meta', '{bad')).status).toBe(400);
    const { RecceBill } = await import('../src/modules/recce-bills/recceBill.model');
    expect(await RecceBill.countDocuments({ project: A.projectId, status: 'PENDING' })).toBe(3); // nothing stored by bad calls
  });

  it('security: vendor, another in-house person, CS and Finance cannot use the bill endpoints', async () => {
    expect((await submit('VEND', A.projectId, [{ key: 'v', amount: 10 }])).status).toBe(403);
    expect((await api().get(`/api/v1/recce/inhouse/projects/${A.projectId}/bills`).set(as('VEND'))).status).toBe(403);
    expect((await submit('EXEC2', A.projectId, [{ key: 'v', amount: 10 }])).status).toBe(404); // not their project
    expect((await api().get(`/api/v1/recce/inhouse/projects/${A.projectId}/bills/${b100}`).set(as('EXEC2'))).status).toBe(404);
    expect((await submit('ADMIN', A.projectId, [{ key: 'v', amount: 10 }])).status).toBe(403);
    for (const u of ['CS', 'FIN', 'VEND', 'EXEC']) expect((await approve(u, b100)).status, u).toBe(403);
    expect((await api().get('/api/v1/cost/recce-bills').query({ projectId: A.projectId }).set(as('EXEC'))).status).toBe(403);
    expect((await api().get(`/api/v1/recce/inhouse/projects/${A.projectId}/bills`)).status).toBe(401);
  });

  it('files open only for the owner and reviewers', async () => {
    const bill = (await mine('EXEC', A.projectId)).bills.find((b: { id: string }) => b.id === b100);
    const fid = bill.files[1].id;
    const own = await api().get(`/api/v1/recce/inhouse/projects/${A.projectId}/bills/${b100}/files/${fid}`).set(as('EXEC')).buffer(true).parse((res, cb) => { const c: Buffer[] = []; res.on('data', (d: Buffer) => c.push(d)); res.on('end', () => cb(null, Buffer.concat(c))); });
    expect(own.status).toBe(200);
    expect(own.headers['content-type']).toContain('application/pdf');
    expect((await api().get(`/api/v1/cost/recce-bills/${b100}/files/${fid}`).set(as('OPS'))).status).toBe(200);
    expect((await api().get(`/api/v1/recce/inhouse/projects/${A.projectId}/bills/${b100}/files/${fid}`).set(as('EXEC2'))).status).toBe(404);
    expect((await api().get(`/api/v1/cost/recce-bills/${b100}/files/${fid}`).set(as('COORD'))).status).toBe(404); // project not in the coordinator's scope
  });

  it('Ops approves ₹100 (settled, outstanding ₹900), rejects ₹250 with a reason, ₹350.50 stays pending; nothing batch-wide', async () => {
    expect((await reject('OPS', b250, 'bad')).status).toBe(422); // reason too short
    const ap = await approve('OPS', b100);
    expect(ap.status).toBe(200);
    expect(ap.body.data).toMatchObject({ status: 'SETTLED', approval: { version: 1 }, settlementRef: expect.stringMatching(/-v1$/) });
    const rj = await reject('OPS', b250, 'Bill is not readable, upload a clear copy');
    expect(rj.status).toBe(200);
    expect(rj.body.data).toMatchObject({ status: 'REJECTED', amount: 250, rejection: { reason: 'Bill is not readable, upload a clear copy', version: 1 } });
    const list = (await mine('EXEC', A.projectId)).bills;
    expect(list.find((b: { id: string }) => b.id === b350).status).toBe('PENDING');
    const s = await projectSusp('EXEC', A.projectId);
    expect(s).toMatchObject({ issued: 1000, allocated: 1000, settled: 100, returned: 0, outstanding: 900, pendingIssue: 0, submittedBillsAmount: 350.5, submittedBillsCount: 1 });
  });

  it('approving twice / a rejected bill / a stale version is refused and settles nothing more', async () => {
    expect((await approve('OPS', b100)).status).toBe(409);
    expect((await approve('OPS', b250)).status).toBe(409);
    expect((await approve('OPS', b350, 2)).status).toBe(409);
    const [x, y] = await Promise.all([approve('OPS', b350), approve('OPS', b350)]); // concurrent approvals
    expect([x.status, y.status].sort()).toEqual([200, 409]);
    const s = await projectSusp('EXEC', A.projectId);
    expect(s).toMatchObject({ settled: 450.5, outstanding: 549.5, submittedBillsAmount: 0, submittedBillsCount: 0 });
  });

  it('a settled bill can never be edited; a rejected bill is corrected (v2, history kept) and resubmitted', async () => {
    expect((await edit('EXEC', A.projectId, b100, { expectedVersion: 1, amount: 50, keepFiles: [] }, [[PNG, 'x.png']])).status).toBe(409);
    expect((await edit('EXEC', A.projectId, b250, { expectedVersion: 2, amount: 240, keepFiles: [] }, [[PNG, 'x.png']])).status).toBe(409); // stale
    expect((await edit('EXEC', A.projectId, b250, { expectedVersion: 1, amount: 240, keepFiles: [] })).status).toBe(422); // no attachment left
    const old = (await mine('EXEC', A.projectId)).bills.find((b: { id: string }) => b.id === b250);
    const r = await edit('EXEC', A.projectId, b250, { expectedVersion: 1, amount: 240, description: 'Clear copy', keepFiles: [old.files[0].id] }, [[PDF, 'clear.pdf']]);
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ status: 'PENDING', resubmitted: true, currentVersion: 2, amount: 240, description: 'Clear copy', rejection: null });
    expect(r.body.data.files).toHaveLength(2);
    expect(r.body.data.versions.map((v: { version: number; amount: number }) => [v.version, v.amount])).toEqual([[1, 250], [2, 240]]);
    expect(r.body.data.events.map((e: { action: string }) => e.action)).toEqual(['SUBMITTED', 'REJECTED', 'RESUBMITTED']);
    expect(r.body.data.events[1].reason).toBe('Bill is not readable, upload a clear copy');
    expect((await approve('OPS', b250, 1)).status).toBe(409); // the old version cannot be approved
    expect((await projectSusp('EXEC', A.projectId))).toMatchObject({ submittedBillsAmount: 240, submittedBillsCount: 1 });
  });

  it('editing a pending bill makes a new version; an amount above the outstanding cannot be approved', async () => {
    const r = await edit('EXEC', A.projectId, b250, { expectedVersion: 2, amount: 600, keepFiles: [] }, [[PNG, 'big.png']]);
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ currentVersion: 3, resubmitted: false, amount: 600 });
    const big = await approve('OPS', b250, 3);
    expect(big.status).toBe(409);
    expect(big.body.error.code).toBe('BILL_EXCEEDS_OUTSTANDING');
    const s = await projectSusp('EXEC', A.projectId);
    expect(s).toMatchObject({ settled: 450.5, outstanding: 549.5, submittedBillsAmount: 600, submittedBillsCount: 1 }); // untouched
    expect((await mine('EXEC', A.projectId)).bills.find((b: { id: string }) => b.id === b250).status).toBe('PENDING');
  });

  it('review list: overview, filters, per-bill files; Coordinator outside scope gets 404', async () => {
    const all = (await api().get('/api/v1/cost/recce-bills').query({ projectId: A.projectId }).set(as('OPS'))).body.data;
    expect(all.summary.settled).toMatchObject({ count: 2, amount: 450.5 });
    expect(all.summary.pending).toMatchObject({ count: 1, amount: 600 });
    expect(all.summary.rejected.count).toBe(1); // the duplicate-test row
    const pend = (await api().get('/api/v1/cost/recce-bills').query({ projectId: A.projectId, status: 'PENDING' }).set(as('OPS'))).body.data;
    expect(pend.bills).toHaveLength(1);
    expect(pend.people[0].name).toBe('EXEC');
    expect((await api().get('/api/v1/cost/recce-bills').query({ projectId: A.projectId }).set(as('COORD'))).status).toBe(404);
    expect((await api().get('/api/v1/cost/recce-bills').query({ projectId: A.projectId, from: '2001-01-01', to: '2001-01-02' }).set(as('OPS'))).body.data.bills).toHaveLength(0);
  });

  it('₹1,000 issued, ₹250 bill approved: settled ₹250, outstanding ₹750, other figures unchanged', async () => {
    const B = await makeProject(2, 'IN_HOUSE');
    const rev = (await summary('EXEC')).balanceRevision;
    expect((await give(B.cost, 'EXEC', { amount: 1000, acknowledgedOutstanding: true, expectedBalanceRevision: rev })).status).toBe(200);
    const id = (await submit('EXEC', B.projectId, [{ key: 'a', amount: 250 }])).body.data.bills[0].id;
    expect(await projectSusp('EXEC', B.projectId)).toMatchObject({ issued: 1000, settled: 0, outstanding: 1000, submittedBillsAmount: 250, submittedBillsCount: 1 });
    expect((await approve('OPS', id)).status).toBe(200);
    expect(await projectSusp('EXEC', B.projectId)).toMatchObject({ estimated: expect.any(Number), allocated: 1000, issued: 1000, settled: 250, returned: 0, outstanding: 750, pendingIssue: 0, submittedBillsAmount: 0, submittedBillsCount: 0 });
    // the other project of the same person is not touched
    expect(await projectSusp('EXEC', A.projectId)).toMatchObject({ settled: 450.5, outstanding: 549.5 });
  });

  it('a bill bigger than one allocation is split over the oldest allocations first', async () => {
    const C = await makeProject(2, 'IN_HOUSE');
    let rev = (await summary('EXEC')).balanceRevision;
    await give(C.cost, 'EXEC', { amount: 300, acknowledgedOutstanding: true, expectedBalanceRevision: rev });
    rev = (await summary('EXEC')).balanceRevision;
    await give(C.cost, 'EXEC', { amount: 200, acknowledgedOutstanding: true, expectedBalanceRevision: rev });
    const id = (await submit('EXEC', C.projectId, [{ key: 'a', amount: 450 }])).body.data.bills[0].id;
    expect((await approve('OPS', id)).status).toBe(200);
    const s = await projectSusp('EXEC', C.projectId);
    expect(s).toMatchObject({ issued: 500, settled: 450, outstanding: 50 });
    const byAmount = Object.fromEntries(s.allocations.map((a: { allocated: number; settled: number; status: string }) => [a.allocated, [a.settled, a.status]]));
    expect(byAmount[300]).toEqual([300, 'SETTLED']);
    expect(byAmount[200]).toEqual([150, 'ISSUED']);
  });

  it('existing Finance settle and the vendor dashboard still work as before', async () => {
    const s = await projectSusp('EXEC', A.projectId);
    const open = s.allocations.find((a: { status: string }) => a.status === 'ISSUED');
    const fin = await api().post(`/api/v1/cost/suspense/${open.id}/settle`).set(as('FIN')).send({ verifiedExpense: 0, returned: 49.5 });
    expect(fin.status).toBe(200);
    expect(await projectSusp('EXEC', A.projectId)).toMatchObject({ returned: 49.5, outstanding: 500 });
    // Vendors never get suspense or bill figures (the dashboard adds suspense only when this returns something).
    const { fieldSuspense } = await import('../src/modules/suspense/suspense.service');
    expect(await fieldSuspense({ id: uid.VEND!, role: 'VENDOR' })).toBeNull();
  });
});
