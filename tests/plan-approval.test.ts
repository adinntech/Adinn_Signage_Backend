import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import type { Express } from 'express';

/** Recce plan approval by the Operation Head / CMD (2026-12-09): versions, split, stale and duplicate decisions, assignment gate. */
let mongod: MongoMemoryServer;
let app: Express;
let disconnectDb: () => Promise<unknown>;
let root: string;
const tokens: Record<string, string> = {};
const uid: Record<string, string> = {};
const vendor: Record<string, string> = {};
const as = (r: string) => ({ Authorization: `Bearer ${tokens[r]}` });
const api = () => request(app);
let projectId = '';
let cost = '';
const madurai: string[] = [];
const coimbatore: string[] = [];

type Item = { key: string; status: string; fingerprint: string; amount: number; change: string; needsCmd: boolean; vendorName?: string; siteIds: string[]; decisions: { stage: string; decision: string; suggestedVendorName?: string }[] };
const current = async () => (await api().get(`${cost}/approval`).set(as('OPS'))).body.data as { plan: { status: string }; versions: { versionNo: number; status: string; items: Item[]; removed: { key: string }[] }[] };
const line = async (key: string) => { const v = (await current()).versions[0]!; return { v, it: v.items.find((i) => i.key === key)! }; };
const decide = async (who: string, stage: 'head' | 'cmd', key: string, extra: Record<string, unknown> = {}) => {
  const { v, it } = await line(key);
  return api().post(`${cost}/approval/${stage}`).set(as(who)).send({ itemKey: key, versionNo: v.versionNo, fingerprint: it.fingerprint, decision: 'APPROVE', ...extra });
};

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'signage-plan-appr-'));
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
  for (const [key, role] of [['BD', 'BD'], ['OPS', 'OPERATIONS'], ['EXEC', 'RECCE_EXECUTIVE'], ['EXEC2', 'RECCE_EXECUTIVE'], ['HEAD', 'OPERATION_HEAD'], ['CMD', 'CMD'], ['ADMIN', 'SUPER_ADMIN'], ['FIN', 'FINANCE']] as const) {
    const u = await User.create({ name: key, email: `${key.toLowerCase()}@t.com`, role, passwordHash: await hashPassword('Passw0rd!x') });
    uid[key] = String(u._id);
    tokens[key] = (await api().post('/api/v1/auth/login').send({ email: `${key.toLowerCase()}@t.com`, password: 'Passw0rd!x' })).body.data.accessToken;
  }
  for (const [k, name, mobile, gstin] of [['A', 'Kovai Signs', '9000000021', '33ABCDE1234F1Z5'], ['B', 'Coimbatore Boards', '9000000022', '33ABCDE1234F2Z4']] as const) {
    const v = (await api().post('/api/v1/vendors').set(as('OPS')).send({ name, type: 'ORGANIZATION', contactPerson: 'Contact', gstin, mobile, district: 'Coimbatore' })).body.data._id;
    await api().put(`/api/v1/vendors/${v}/kyc`).set(as('OPS')).send({ pan: true, gst: true, bank: true, address: true });
    await api().post(`/api/v1/vendors/${v}/status`).set(as('OPS')).send({ status: 'ACTIVE' });
    vendor[k] = v;
  }
  const clientId = (await api().post('/api/v1/clients').set(as('BD')).send({ name: 'Approval Client', code: 'APR' })).body.data._id;
  projectId = (await api().post('/api/v1/projects').set(as('BD')).send({ clientId, campaign: 'Head approval', status: 'DRAFT', requirementType: 'SHOP_DETAILS', expectedShops: 7, startDate: '2026-11-01', targetDate: '2026-12-01', district: 'Madurai', contacts: [{ name: 'Suresh Kumar', email: 'suresh@client.example', phone: '9876543210' }] })).body.data._id;
  await api().post(`/api/v1/projects/${projectId}/assign`).set(as('BD')).send({ assigneeId: uid.OPS });
  for (let i = 0; i < 7; i++) {
    const district = i < 4 ? 'Madurai' : 'Coimbatore';
    const r = await api().post(`/api/v1/projects/${projectId}/sites`).set(as('OPS')).send({ shopName: `Shop ${i}`, dealerName: `Dealer ${i}`, district, mobile: `98431${String(10000 + i)}` });
    (district === 'Madurai' ? madurai : coimbatore).push(String(r.body.data.site._id));
  }
  cost = `/api/v1/projects/${projectId}/cost`;
  await api().post(`${cost}/sync`).set(as('OPS'));
  const legs = [
    { key: 'madurai', name: 'Madurai', district: 'Madurai', shops: 4, distanceKm: 140, routeKm: 280, channel: 'IN_HOUSE', tripStart: '2026-11-05T08:00', tripEnd: '2026-11-06T20:00' },
    { key: 'coimbatore', name: 'Coimbatore', district: 'Coimbatore', shops: 3, distanceKm: 200, channel: 'VENDOR', vendorId: vendor.A, vendorRate: 200 },
  ];
  expect((await api().put(cost).set(as('OPS')).send({ legs })).status).toBe(200);
  // Head + CMD: every line (in-house and vendor) needs CMD after the Head.
  expect((await api().put('/api/v1/inhouse-approval/policy').set(as('ADMIN')).send({ mode: 'HEAD_CMD' })).status).toBe(200);
}, 120_000);
afterAll(async () => {
  await disconnectDb();
  await mongod.stop();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('recce plan approval', () => {
  it('refuses a bad split: a shop left out, a shop twice, a non-recce login, an area that is not in-house', async () => {
    const send = (inhouse: unknown) => api().post(`${cost}/submit`).set(as('OPS')).send({ inhouse });
    expect((await send([])).status).toBe(422);
    expect((await send([{ legKey: 'madurai', userId: uid.EXEC, siteIds: madurai.slice(0, 2) }, { legKey: 'madurai', userId: uid.EXEC2, siteIds: madurai.slice(2, 3) }])).status).toBe(409);
    expect((await send([{ legKey: 'madurai', userId: uid.EXEC, siteIds: madurai.slice(0, 3) }, { legKey: 'madurai', userId: uid.EXEC2, siteIds: madurai.slice(2) }])).status).toBe(409);
    expect((await send([{ legKey: 'madurai', userId: uid.OPS }])).status).toBe(409);
    expect((await send([{ legKey: 'coimbatore', userId: uid.EXEC }, { legKey: 'madurai', userId: uid.EXEC }])).status).toBe(400);
    expect((await api().post(`${cost}/submit`).set(as('HEAD')).send({ inhouse: [{ legKey: 'madurai', userId: uid.EXEC }] })).status).toBe(403);
  });

  it('V1: one line per in-house person (shops split, amount shared by shop count) and one per vendor area', async () => {
    const r = await api().post(`${cost}/submit`).set(as('OPS')).send({ inhouse: [{ legKey: 'madurai', userId: uid.EXEC, siteIds: madurai.slice(0, 2) }, { legKey: 'madurai', userId: uid.EXEC2, siteIds: madurai.slice(2) }] });
    expect(r.status).toBe(200);
    const v = r.body.data.versions[0];
    expect(v.versionNo).toBe(1);
    expect(r.body.data.plan.status).toBe('APPROVAL_PENDING');
    expect(v.items.map((i: Item) => i.key).sort()).toEqual([`IN_HOUSE:madurai:${uid.EXEC}`, `IN_HOUSE:madurai:${uid.EXEC2}`, 'VENDOR:coimbatore']);
    expect(v.items.every((i: Item) => i.status === 'PENDING_HEAD')).toBe(true);
    const plan = (await api().get(cost).set(as('OPS'))).body.data;
    // Split: each person is costed on their own shops (own km, days, food, stay), never more days than the whole area.
    const legCalc = plan.plan.legs.find((l: { key: string }) => l.key === 'madurai').calc.inHouse;
    const ih = v.items.filter((i: Item) => i.key.startsWith('IN_HOUSE')) as (Item & { days: number })[];
    expect(ih.every((i) => i.amount > 0 && i.days >= 1 && i.days <= legCalc.days)).toBe(true);
    const prev = await api().post(`${cost}/legs/madurai/split-preview`).set(as('OPS')).send({ parts: [{ siteIds: madurai.slice(0, 2) }, { siteIds: madurai.slice(2) }] });
    expect(prev.status).toBe(200);
    expect(prev.body.data.parts.map((p: { total: number }) => p.total)).toEqual(ih.map((i) => i.amount));
    expect(v.items.every((i: Item) => i.needsCmd)).toBe(true); // HEAD_CMD: in-house and vendor
  });

  it('only the Operation Head decides at the Head stage; stale or changed lines and missing reasons are refused', async () => {
    const k = `IN_HOUSE:madurai:${uid.EXEC}`;
    for (const who of ['OPS', 'CMD', 'EXEC', 'FIN']) expect((await decide(who, 'head', k)).status).toBe(403);
    const { v, it: item } = await line(k);
    expect((await api().post(`${cost}/approval/head`).set(as('HEAD')).send({ itemKey: k, versionNo: v.versionNo + 5, fingerprint: item.fingerprint, decision: 'APPROVE' })).status).toBe(409);
    expect((await api().post(`${cost}/approval/head`).set(as('HEAD')).send({ itemKey: k, versionNo: v.versionNo, fingerprint: 'aaaaaaaaaaaa', decision: 'APPROVE' })).status).toBe(409);
    expect((await decide('HEAD', 'head', k, { decision: 'REJECT' })).status).toBe(422);
    expect((await decide('HEAD', 'cmd', k)).status).toBe(403);
    expect((await decide('CMD', 'cmd', k)).status).toBe(409); // not with CMD yet
  });

  it('Head decisions: approve (goes to CMD), reject with a suggested vendor, change a vendor (also goes to CMD)', async () => {
    // Admin acts as the Head here, so the CMD same-person rule can be checked next.
    expect((await decide('ADMIN', 'head', `IN_HOUSE:madurai:${uid.EXEC}`)).body.data.versions[0].items.find((i: Item) => i.key === `IN_HOUSE:madurai:${uid.EXEC}`).status).toBe('PENDING_CMD');
    expect((await decide('HEAD', 'head', `IN_HOUSE:madurai:${uid.EXEC}`)).status).toBe(409); // already decided
    const rej = await decide('HEAD', 'head', `IN_HOUSE:madurai:${uid.EXEC2}`, { decision: 'REJECT', comment: 'Too costly for 2 shops', suggestedVendorId: vendor.B });
    expect(rej.status).toBe(200);
    const r2 = rej.body.data.versions[0].items.find((i: Item) => i.key === `IN_HOUSE:madurai:${uid.EXEC2}`);
    expect(r2).toMatchObject({ status: 'REJECTED' });
    expect(r2.decisions[0]).toMatchObject({ stage: 'HEAD', decision: 'REJECTED', suggestedVendorName: 'Coimbatore Boards' });
    expect((await decide('HEAD', 'head', 'VENDOR:coimbatore', { decision: 'CHANGE_VENDOR', vendorId: vendor.A })).status).toBe(400); // same vendor
    const ch = await decide('HEAD', 'head', 'VENDOR:coimbatore', { decision: 'CHANGE_VENDOR', vendorId: vendor.B, comment: 'B already works there' });
    expect(ch.status).toBe(200);
    expect(ch.body.data.versions[0].items.find((i: Item) => i.key === 'VENDOR:coimbatore')).toMatchObject({ status: 'PENDING_CMD', vendorName: 'Coimbatore Boards' });
    expect((await decide('CMD', 'cmd', 'VENDOR:coimbatore')).body.data.versions[0].items.find((i: Item) => i.key === 'VENDOR:coimbatore').status).toBe('APPROVED');
    const plan = (await api().get(cost).set(as('OPS'))).body.data.plan;
    expect(plan.legs.find((l: { key: string }) => l.key === 'coimbatore').vendor).toBe(vendor.B);
  });

  it('CMD: a different person than the Head approval; then the line is approved', async () => {
    const k = `IN_HOUSE:madurai:${uid.EXEC}`;
    expect((await decide('ADMIN', 'cmd', k)).status).toBe(403); // approved as Head by the same person
    expect((await decide('CMD', 'cmd', k, { decision: 'REJECT' })).status).toBe(422);
    const ok = await decide('CMD', 'cmd', k, { comment: 'Fine' });
    expect(ok.status).toBe(200);
    expect(ok.body.data.versions[0].items.find((i: Item) => i.key === k).status).toBe('APPROVED');
    expect(ok.body.data.plan.status).toBe('REJECTED'); // one line is rejected
  });

  it('assign gives out only approved lines: a vendor area when approved, an in-house area person by person', async () => {
    const r = await api().post(`${cost}/assign`).set(as('OPS'));
    expect(r.status).toBe(200);
    expect(r.body.data.assigned).toBe(0); // the vendor area and EXEC's shops went out by themselves when CMD approved them
    expect(r.body.data.skipped.join(' ')).toMatch(/Madurai: 1 person/);
    const { Notification } = await import('../src/modules/notifications/notification.model');
    expect(await Notification.countDocuments({ project: projectId, recipient: uid.OPS, title: /Vendor has no mobile login/ })).toBeGreaterThan(0);
    const { Site } = await import('../src/modules/sites/site.model');
    expect(await Site.countDocuments({ _id: { $in: coimbatore }, channel: 'VENDOR', vendor: vendor.B })).toBe(3);
    // Madurai split: EXEC (approved) has their 2 shops on the phone; EXEC2 (rejected) keeps theirs off it.
    expect(await Site.countDocuments({ _id: { $in: madurai.slice(0, 2) }, channel: 'IN_HOUSE', assignedTo: uid.EXEC })).toBe(2);
    expect(await Site.countDocuments({ _id: { $in: madurai.slice(2) }, channel: { $ne: null } })).toBe(0);
    expect((await api().post(`/api/v1/projects/${projectId}/allocation/assign`).set(as('OPS')).send({ siteIds: madurai, channel: 'IN_HOUSE', assigneeId: uid.EXEC2 })).status).toBe(409);
    const logins = (await api().get(`${cost}/logins`).set(as('OPS'))).body.data;
    expect(logins.map((l: { key: string }) => l.key).sort()).toEqual(['coimbatore', 'madurai']);
    expect(logins.find((l: { key: string }) => l.key === 'madurai')).toMatchObject({ shops: 2, notReady: [{ status: 'REJECTED', shops: 2 }] });
    expect((await api().post(`${cost}/assign-logins`).set(as('OPS')).send({ legs: [{ key: 'madurai', userId: uid.EXEC2 }] })).status).toBe(409);
  });

  it('V2 after the rejection: unchanged approved lines are kept, changed lines need a fresh approval; the sender cannot approve', async () => {
    const r = await api().post(`${cost}/submit`).set(as('ADMIN')).send({ inhouse: [{ legKey: 'madurai', userId: uid.EXEC }] });
    expect(r.status).toBe(200);
    const [v2, v1] = r.body.data.versions;
    expect(v2.versionNo).toBe(2);
    expect(v1.status).toBe('SUPERSEDED');
    const by = (k: string) => v2.items.find((i: Item) => i.key === k);
    expect(by('VENDOR:coimbatore')).toMatchObject({ change: 'SAME', status: 'APPROVED', carriedFrom: 1 });
    expect(by(`IN_HOUSE:madurai:${uid.EXEC}`)).toMatchObject({ change: 'CHANGED', status: 'PENDING_HEAD' });
    expect(v2.removed.map((x: { key: string }) => x.key)).toEqual([`IN_HOUSE:madurai:${uid.EXEC2}`]);
    // The vendor area that was already given out stays given out.
    const { Site } = await import('../src/modules/sites/site.model');
    expect(await Site.countDocuments({ _id: { $in: coimbatore }, channel: 'VENDOR' })).toBe(3);
    expect((await decide('ADMIN', 'head', `IN_HOUSE:madurai:${uid.EXEC}`)).status).toBe(403); // ADMIN sent V2
    expect((await decide('HEAD', 'head', `IN_HOUSE:madurai:${uid.EXEC}`)).status).toBe(200);
    // Final approval: Madurai goes to the approved person's phone by itself.
    expect((await decide('CMD', 'cmd', `IN_HOUSE:madurai:${uid.EXEC}`)).body.data.plan.status).toBe('ASSIGNED');
    expect(await Site.countDocuments({ _id: { $in: madurai }, channel: 'IN_HOUSE', assignedTo: uid.EXEC, status: 'IN_PROGRESS' })).toBe(4);
    const { Notification } = await import('../src/modules/notifications/notification.model');
    expect(await Notification.countDocuments({ project: projectId, recipient: uid.EXEC, kind: 'SHOPS_ADDED' })).toBeGreaterThan(0);
    expect(await Notification.countDocuments({ project: projectId, recipient: uid.OPS, title: /Approved shops sent to the mobile app/ })).toBeGreaterThan(0);
  });

  it('after the final approval only the approved person can take the in-house shops on the phone', async () => {
    const r = await api().post(`${cost}/assign`).set(as('OPS'));
    expect(r.status).toBe(200);
    expect(r.body.data.plan.status).toBe('ASSIGNED');
    const { Site } = await import('../src/modules/sites/site.model');
    expect(await Site.countDocuments({ _id: { $in: coimbatore }, vendor: vendor.B })).toBe(3); // not reset by the second assign
    const logins = (await api().get(`${cost}/logins`).set(as('OPS'))).body.data;
    const m = logins.find((l: { key: string }) => l.key === 'madurai');
    expect(m.logins.map((u: { id: string }) => u.id)).toEqual([uid.EXEC]);
    expect((await api().post(`${cost}/assign-logins`).set(as('OPS')).send({ legs: [{ key: 'madurai', userId: uid.EXEC2 }] })).status).toBe(409);
    expect((await api().post(`${cost}/assign-logins`).set(as('OPS')).send({ legs: [{ key: 'madurai', userId: uid.EXEC }] })).status).toBe(200);
    expect(await Site.countDocuments({ _id: { $in: madurai }, assignedTo: uid.EXEC })).toBe(4);
    expect((await api().post(`${cost}/submit`).set(as('OPS')).send({ inhouse: [{ legKey: 'madurai', userId: uid.EXEC }] })).status).toBe(409); // nothing changed
  });

  it('vendor workload and the phone count help the next decision; Head can read, the field cannot', async () => {
    const w = await api().get(`${cost}/vendor-workload`).set(as('HEAD'));
    expect(w.status).toBe(200);
    const b = w.body.data.find((v: { id: string }) => v.id === vendor.B);
    expect(b).toMatchObject({ activeProjects: 1, shops: 3, workingHere: ['Coimbatore'] });
    expect(b.list[0]).toMatchObject({ thisProject: true, shops: 3 });
    expect((await api().get(`${cost}/vendor-workload`).set(as('EXEC'))).status).toBe(403);
    // In-house staff: EXEC holds the 4 Madurai shops (none submitted yet) and has worked in Madurai.
    const ih = await api().get(`${cost}/inhouse-workload`).set(as('OPS'));
    expect(ih.status).toBe(200);
    const e = ih.body.data.find((u: { id: string }) => u.id === uid.EXEC);
    expect(e).toMatchObject({ activeProjects: 1, openShops: 4, completed: 0, rework: 0, workedHere: ['Madurai'] });
    expect(e.list[0]).toMatchObject({ thisProject: true, shops: 4, open: 4 });
    expect(ih.body.data[0].id).toBe(uid.EXEC); // worked here first
    expect((await api().get(`${cost}/inhouse-workload`).set(as('EXEC'))).status).toBe(403);
    const m = (await current()).versions[0]!.items.find((i) => i.key === `IN_HOUSE:madurai:${uid.EXEC}`) as Item & { onPhone: number };
    expect(m.onPhone).toBe(4);
  });

  it('approver queues list every project by tab; only approvers can read them', async () => {
    const tab = async (t: string, who = 'HEAD') => (await api().get(`/api/v1/plan-approvals?tab=${t}`).set(as(who))).body.data as { projectId: string; versionNo: number; counts: Record<string, number> }[];
    expect((await tab('approved')).find((r) => r.projectId === projectId)).toMatchObject({ versionNo: 2, counts: { approved: 2, pendingHead: 0 } });
    expect((await tab('pending')).some((r) => r.projectId === projectId)).toBe(false);
    expect((await tab('approved', 'CMD')).length).toBeGreaterThan(0);
    expect((await api().get('/api/v1/plan-approvals').set(as('OPS'))).status).toBe(403);
    expect((await api().get('/api/v1/plan-approvals?tab=x').set(as('HEAD'))).status).toBe(422);
    // Filters: line type, district, staff / vendor name, date sent.
    const f = async (qs: string) => ((await api().get(`/api/v1/plan-approvals?tab=approved&${qs}`).set(as('HEAD'))).body.data as { projectId: string }[]).some((r) => r.projectId === projectId);
    expect(await f('type=IN_HOUSE')).toBe(true);
    expect(await f('district=madu')).toBe(true);
    expect(await f('district=chennai')).toBe(false);
    expect(await f('who=coimbatore%20boards')).toBe(true);
    expect(await f('who=nobody')).toBe(false);
    expect(await f('from=2099-01-01')).toBe(false);
    expect((await api().get('/api/v1/plan-approvals?tab=approved&from=12-12-2026').set(as('HEAD'))).status).toBe(422);
    const sm = (await api().get('/api/v1/plan-approvals/summary').set(as('HEAD'))).body.data;
    expect(sm.projects.approved).toBe(1);
    expect(sm.lines.pendingHead).toBe(0);
  });

  it('the CMD decision reaches Operations and the Operation Head who approved it', async () => {
    const { Notification } = await import('../src/modules/notifications/notification.model');
    for (const who of ['HEAD', 'OPS']) expect(await Notification.countDocuments({ project: projectId, recipient: uid[who], title: /approved by CMD/ })).toBeGreaterThan(0);
  });

  it('bulk approve: Head ticks several lines, then CMD; a line that cannot be approved is skipped, not the whole batch', async () => {
    const legs2 = [
      { key: 'madurai', name: 'Madurai', district: 'Madurai', shops: 4, distanceKm: 140, routeKm: 280, channel: 'IN_HOUSE', tripStart: '2026-11-05T08:00', tripEnd: '2026-11-06T20:00' },
      { key: 'coimbatore', name: 'Coimbatore', district: 'Coimbatore', shops: 3, distanceKm: 200, channel: 'VENDOR', vendorId: vendor.B, vendorRate: 210 },
    ];
    expect((await api().put(cost).set(as('OPS')).send({ legs: legs2 })).status).toBe(200);
    const sub = await api().post(`${cost}/submit`).set(as('OPS')).send({ inhouse: [{ legKey: 'madurai', userId: uid.EXEC2 }] });
    expect(sub.status).toBe(200);
    const v3 = sub.body.data.versions[0];
    const pend = v3.items.filter((i: Item) => i.status === 'PENDING_HEAD');
    expect(pend.length).toBe(2);
    const body = { versionNo: v3.versionNo, items: [...pend.map((i: Item) => ({ itemKey: i.key, fingerprint: i.fingerprint })), { itemKey: 'VENDOR:nope', fingerprint: 'abcdefgh' }], comment: 'All fine' };
    expect((await api().post(`${cost}/approval/head/bulk`).set(as('OPS')).send(body)).status).toBe(403);
    expect((await api().post(`${cost}/approval/head/bulk`).set(as('HEAD')).send({ versionNo: v3.versionNo, items: [] })).status).toBe(422);
    const h = await api().post(`${cost}/approval/head/bulk`).set(as('HEAD')).send(body);
    expect(h.status).toBe(200);
    expect(h.body.data).toMatchObject({ approved: 2, skipped: [{ itemKey: 'VENDOR:nope' }] });
    const after = h.body.data.view.versions[0].items as Item[];
    expect(after.filter((i) => i.status === 'PENDING_CMD').length).toBe(2);
    expect((await api().post(`${cost}/approval/head/bulk`).set(as('HEAD')).send(body)).body.data.approved).toBe(0); // already decided: all skipped
    const cmdItems = after.filter((i) => i.status === 'PENDING_CMD').map((i) => ({ itemKey: i.key, fingerprint: i.fingerprint }));
    expect((await api().post(`${cost}/approval/cmd/bulk`).set(as('HEAD')).send({ versionNo: v3.versionNo, items: cmdItems })).status).toBe(403);
    const c = await api().post(`${cost}/approval/cmd/bulk`).set(as('CMD')).send({ versionNo: v3.versionNo, items: cmdItems });
    expect(c.body.data.approved).toBe(2);
    expect(c.body.data.view.plan.status).toBe('ASSIGNED'); // final approval: on the phone by itself
    const { Site } = await import('../src/modules/sites/site.model');
    expect(await Site.countDocuments({ _id: { $in: madurai }, assignedTo: uid.EXEC2 })).toBe(4);
    const { Notification } = await import('../src/modules/notifications/notification.model');
    expect(await Notification.countDocuments({ project: projectId, recipient: uid.OPS, title: /2 approved by the Operation Head/ })).toBe(1);
    expect(await Notification.countDocuments({ project: projectId, recipient: uid.CMD, title: /Recce allocations to approve/ })).toBe(1);
  });

  it('reassign: only a rejected area changes, while the other lines still wait; approved / waiting areas are locked', async () => {
    // Head rejected Madurai while the vendor area still waits for CMD.
    const { PlanVersion } = await import('../src/modules/costing/planVersion.model');
    const { CostPlan } = await import('../src/modules/costing/costing.model');
    const last = await PlanVersion.findOne({ project: projectId }).sort({ versionNo: -1 });
    for (const i of last!.items) i.status = i.kind === 'VENDOR' ? 'PENDING_CMD' : 'REJECTED';
    await last!.save();
    await CostPlan.updateOne({ project: projectId }, { status: 'APPROVAL_PENDING' });
    const { lockedLines } = await import('../src/modules/costing/costing.service');
    expect([...(await lockedLines(projectId)).entries()]).toEqual([['coimbatore', 'waiting for approval']]);
    expect((await api().post(`${cost}/choose`).set(as('OPS')).send({ areaKey: 'coimbatore', channel: 'IN_HOUSE' })).status).toBe(409);
    const opt = await api().get(`${cost}/legs/madurai/options`).set(as('OPS'));
    expect(opt.status).toBe(200);
    expect(opt.body.data).toMatchObject({ key: 'madurai', channel: 'IN_HOUSE' });
    expect(opt.body.data.inHouse.total).toBeGreaterThan(0);
    // Another person for the rejected area, sent at once (the vendor line keeps waiting for CMD).
    const r = await api().post(`${cost}/submit`).set(as('OPS')).send({ inhouse: [{ legKey: 'madurai', userId: uid.EXEC }] });
    expect(r.status).toBe(200);
    const v = r.body.data.versions[0];
    expect(v.items.find((i: Item) => i.key === 'VENDOR:coimbatore')).toMatchObject({ status: 'PENDING_CMD', change: 'SAME' });
    expect(v.items.find((i: Item) => i.key === `IN_HOUSE:madurai:${uid.EXEC}`)).toMatchObject({ status: 'PENDING_HEAD', change: 'NEW' });
    // Nothing rejected now: sending again is refused until a decision comes.
    expect((await api().post(`${cost}/submit`).set(as('OPS')).send({ inhouse: [{ legKey: 'madurai', userId: uid.EXEC }] })).status).toBe(409);
  });
});
