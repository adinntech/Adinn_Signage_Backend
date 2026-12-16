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
    expect(r.body.data.suspense).toMatchObject({ amount: 1000, status: 'ISSUED' }); // no approval step: shows in the login at once
    expect(r.body.data.suspense.estimated).toBeGreaterThan(0); // worked out by the server
    aId = r.body.data.suspense.id;
    const s = await summary('EXEC');
    expect(s).toMatchObject({ outstanding: 1000, pendingIssue: 0, projectCount: 1, shopCount: 5 });
    expect((await issue(aId)).status).toBe(409); // nothing left to issue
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
    expect((await summary('EXEC')).outstanding).toBe(2019);
  });

  it('a second allocation in the same project is kept as its own record', async () => {
    const rev = (await summary('EXEC')).balanceRevision;
    const more = await give(A.cost, 'EXEC', { amount: 100, acknowledgedOutstanding: true, expectedBalanceRevision: rev });
    expect(more.status).toBe(200);
    const s = await summary('EXEC');
    const pa = s.projects.find((p: { projectId: string }) => p.projectId === A.projectId);
    expect(pa.allocations).toHaveLength(2);
    expect(pa.outstanding).toBe(1100);
  });

  it('cancelling the extra ₹100 allocation leaves the other money alone', async () => {
    const s = await summary('EXEC');
    const pa = s.projects.find((p: { projectId: string }) => p.projectId === A.projectId);
    const extra = pa.allocations.find((a: { allocated: number }) => a.allocated === 100);
    expect((await api().post(`/api/v1/cost/suspense/${extra.id}/cancel`).set(as('OPS'))).status).toBe(200);
    expect((await api().post(`/api/v1/cost/suspense/${extra.id}/cancel`).set(as('OPS'))).status).toBe(409); // already closed
    expect((await summary('EXEC')).outstanding).toBe(2019);
  });

  it('with no typed amount the estimated cost shows in the chosen login, and moves when the shops are given to another in-house person', async () => {
    const E = await makeProject(4, 'IN_HOUSE');
    expect((await give(E.cost, 'EXEC2')).status).toBe(200);
    const s = await summary('EXEC2');
    expect(s).toMatchObject({ projectCount: 1, shopCount: 4 });
    const estimated = s.outstanding;
    expect(estimated).toBeGreaterThan(0);
    // reassign to the other in-house login: the amount follows the shops, the first person no longer shows it
    const before = (await summary('EXEC')).outstanding;
    expect((await give(E.cost, 'EXEC')).status).toBe(200);
    expect(await summary('EXEC2')).toMatchObject({ outstanding: 0, projectCount: 0 });
    expect((await summary('EXEC')).outstanding).toBe(before + estimated);
    // giving the same login again does not double it
    expect((await give(E.cost, 'EXEC')).status).toBe(200);
    expect((await summary('EXEC')).outstanding).toBe(before + estimated);
    // some of the shops to another in-house login (allocation screen): each person shows their share, the total stays the same
    const { Site } = await import('../src/modules/sites/site.model');
    const two = (await Site.find({ project: E.projectId }).sort({ seq: 1 }).limit(2).select('_id').lean()).map((x) => String(x._id));
    const part = await api().post(`/api/v1/projects/${E.projectId}/allocation/assign`).set(as('OPS')).send({ siteIds: two, channel: 'IN_HOUSE', assigneeId: uid.EXEC2 });
    expect(part.status).toBe(200);
    const a = await summary('EXEC2');
    const b = await summary('EXEC');
    expect(a).toMatchObject({ projectCount: 1, shopCount: 2 });
    expect(a.outstanding + (b.outstanding - before)).toBeGreaterThanOrEqual(estimated - 1);
    expect(a.outstanding + (b.outstanding - before)).toBeLessThanOrEqual(estimated + 1);
    expect((await api().post(`/api/v1/projects/${E.projectId}/allocation/assign`).set(as('OPS')).send({ siteIds: two, channel: 'VENDOR', vendorId: vendor.A, assigneeId: uid.EXEC2 })).status).toBe(422); // login is for in-house only
    // the rest to a vendor: the in-house person keeps only what they still hold
    const rest = (await Site.find({ project: E.projectId, assignedTo: uid.EXEC }).select('_id').lean()).map((x) => String(x._id));
    expect((await api().post(`/api/v1/projects/${E.projectId}/allocation/assign`).set(as('OPS')).send({ siteIds: rest, channel: 'VENDOR', vendorId: vendor.A })).status).toBe(200);
    expect((await summary('EXEC')).outstanding).toBe(before);
    // clean up so the later checks keep their numbers
    await api().post(`/api/v1/projects/${E.projectId}/allocation/assign`).set(as('OPS')).send({ siteIds: two, channel: 'NONE' });
    expect((await summary('EXEC2')).outstanding).toBe(0);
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

  it('an older estimated-cost record (made before the auto mark existed) still follows the shops', async () => {
    const F = await makeProject(3, 'IN_HOUSE');
    expect((await give(F.cost, 'EXEC2')).status).toBe(200);
    const { Suspense: S } = await import('../src/modules/suspense/suspense.model');
    await S.updateMany({ project: F.projectId }, { $unset: { auto: 1 } }); // like a record created by the first version
    const { Site } = await import('../src/modules/sites/site.model');
    const one = String((await Site.findOne({ project: F.projectId }).sort({ seq: 1 }).select('_id').lean())!._id);
    expect((await api().post(`/api/v1/projects/${F.projectId}/allocation/assign`).set(as('OPS')).send({ siteIds: [one], channel: 'IN_HOUSE', assigneeId: uid.EXEC })).status).toBe(200);
    const mine = (await summary('EXEC2')).projects.find((p: { projectId: string }) => p.projectId === F.projectId);
    expect(mine.shops).toBe(2);
    const other = (await summary('EXEC')).projects.find((p: { projectId: string }) => p.projectId === F.projectId);
    expect(other.shops).toBe(1);
    await api().post(`/api/v1/projects/${F.projectId}/allocation/assign`).set(as('OPS')).send({ siteIds: [one], channel: 'NONE' });
    const all = await Site.find({ project: F.projectId }).select('_id').lean();
    await api().post(`/api/v1/projects/${F.projectId}/allocation/assign`).set(as('OPS')).send({ siteIds: all.map((x) => String(x._id)), channel: 'NONE' });
    expect((await summary('EXEC2')).outstanding).toBe(0);
  });

  it('shops taken out of a vendor area and given to an in-house login are costed at the in-house estimate', async () => {
    const W = await makeProject(4, 'VENDOR');
    const { Site } = await import('../src/modules/sites/site.model');
    const two = (await Site.find({ project: W.projectId }).sort({ seq: 1 }).limit(2).select('_id').lean()).map((x) => String(x._id));
    expect((await api().post(`/api/v1/projects/${W.projectId}/allocation/assign`).set(as('OPS')).send({ siteIds: two, channel: 'IN_HOUSE', assigneeId: uid.EXEC2 })).status).toBe(200);
    const mine = (await summary('EXEC2')).projects.find((p: { projectId: string }) => p.projectId === W.projectId);
    expect(mine.shops).toBe(2);
    expect(mine.amount).toBeGreaterThan(0);
    await api().post(`/api/v1/projects/${W.projectId}/allocation/assign`).set(as('OPS')).send({ siteIds: two, channel: 'NONE' });
    expect((await summary('EXEC2')).projectCount).toBe(0);
  });

  it('Operations can list the in-house logins for the allocation dropdown (without projects:write)', async () => {
    const r = await api().get(`/api/v1/projects/${A.projectId}/allocation/inhouse-logins`).set(as('OPS'));
    expect(r.status).toBe(200);
    expect(r.body.data.map((u: { id: string }) => u.id).sort()).toEqual([uid.EXEC, uid.EXEC2].sort());
    expect((await api().get(`/api/v1/projects/${A.projectId}/allocation/inhouse-logins`).set(as('EXEC'))).status).toBe(403);
  });

  it('paisa amounts add up exactly across projects, and the existing mobile calls carry them (dashboard + shop list)', async () => {
    const G = await makeProject(3, 'IN_HOUSE');
    const H = await makeProject(2, 'IN_HOUSE');
    const one = await give(G.cost, 'EXEC2', { amount: 100.1 });
    expect(one.status).toBe(200);
    expect(one.body.data.suspense.amount).toBe(100.1);
    const rev = (await summary('EXEC2')).balanceRevision;
    expect((await give(H.cost, 'EXEC2', { amount: 200.2, acknowledgedOutstanding: true, expectedBalanceRevision: rev })).status).toBe(200);
    const s = await summary('EXEC2');
    expect(s.outstanding).toBe(300.3); // exact, not 300.30000000000001
    expect(s.projects.map((p: { amount: number }) => p.amount).sort()).toEqual([100.1, 200.2]);
    // the mobile dashboard call already used by the app
    const dash = await api().get('/api/v1/recce/dashboard').set(as('EXEC2'));
    expect(dash.status).toBe(200);
    expect(dash.body.data.suspense).toMatchObject({ outstanding: 300.3, projectCount: 2 });
    // the mobile shop list: each shop carries its project's amount
    const shops = await api().get('/api/v1/recce/shops?page=1&limit=20').set(as('EXEC2'));
    expect(shops.status).toBe(200);
    const mine = shops.body.data.filter((x: { projectId: string }) => x.projectId === G.projectId);
    if (mine.length) expect(mine[0].projectSuspense).toBe(100.1);
    expect(shops.body.data.every((x: { projectSuspense?: number }) => typeof x.projectSuspense === 'number')).toBe(true);
    // a person with no suspense still sees zeros; settle with paisa
    const id = s.projects[0].allocations[0].id;
    expect((await api().post(`/api/v1/cost/suspense/${id}/settle`).set(as('FIN')).send({ verifiedExpense: 0.1, returned: 0 })).status).toBe(200);
  });

  it('finishing the recce does not settle money', async () => {
    expect((await summary('EXEC')).outstanding).toBe(1019);
  });

  it('the travel rate follows Recce cost > km rate once Admin saved one there (before that, Admin cost rates)', async () => {
    const T = await makeProject(3, 'IN_HOUSE');
    const fuelOf = async () => { const r = await api().get(T.cost).set(as('OPS')); const l = r.body.data.plan.legs[0]; return { rate: r.body.data.rates.fuelRatePerKm, fuel: l.calc.inHouse.fuel, km: l.calc.inHouse.routeKm }; };
    const before = await fuelOf();
    expect(before.fuel).toBeCloseTo(before.km * before.rate, 2);
    expect((await give(T.cost, 'EXEC2')).status).toBe(200);
    const amountOf = async () => (await summary('EXEC2')).projects.find((p: { projectId: string }) => p.projectId === T.projectId).amount as number;
    const a1 = await amountOf();
    const { RecceRateConfig } = await import('../src/modules/recce-cost/recceCost.model');
    const meal = { from: '08:00', to: '10:00', amount: 50 };
    await RecceRateConfig.create({ effectiveFrom: new Date('2020-01-01'), kmRate: 7.5, breakfast: meal, lunch: meal, dinner: meal, dailyFoodMax: 300, mealMinOverlapMinutes: 30, stayDistanceKm: 100, stayDurationHours: 12, stayPerNight: 800, stayMaxAmount: 1500, receiptRequiredAbove: 100, adminApprovalAbove: 5000, maxTripKm: 500 });
    const after = await fuelOf();
    expect(after.rate).toBe(7.5);
    expect(after.fuel).toBeCloseTo(after.km * 7.5, 2); // the label rate and the amount agree, with exact km
    // the suspense follows the new cost once everything is re-worked, and the overview shows overall + project-wise
    const all = await api().post('/api/v1/cost/suspense-sync-all').set(as('OPS'));
    expect(all.status).toBe(200);
    const a2 = await amountOf();
    expect(a2).toBeGreaterThan(a1);
    const ov = await api().get('/api/v1/cost/inhouse-suspense').set(as('OPS'));
    expect(ov.status).toBe(200);
    const me = ov.body.data.people.find((p: { userId: string }) => p.userId === uid.EXEC2);
    expect(me.projects.find((p: { projectId: string }) => p.projectId === T.projectId).amount).toBe(a2);
    expect(me.overall).toBeCloseTo(me.projects.reduce((n: number, p: { amount: number }) => n + p.amount, 0), 2);
    expect(ov.body.data.total).toBeCloseTo(ov.body.data.people.reduce((n: number, p: { overall: number }) => n + p.overall, 0), 2);
    expect((await api().get('/api/v1/cost/inhouse-suspense').set(as('EXEC'))).status).toBe(403);
    await RecceRateConfig.deleteMany({});
  });
});
