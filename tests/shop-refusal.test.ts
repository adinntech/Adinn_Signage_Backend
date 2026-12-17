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

async function makeVendor(name: string, gstin: string, mobile: string) {
  const v = (await api().post('/api/v1/vendors').set(as('OPS')).send({ name, type: 'ORGANIZATION', contactPerson: 'Contact', gstin, mobile, district: 'Madurai' })).body.data._id as string;
  await api().put(`/api/v1/vendors/${v}/kyc`).set(as('OPS')).send({ pan: true, gst: true, bank: true, address: true });
  await api().post(`/api/v1/vendors/${v}/status`).set(as('OPS')).send({ status: 'ACTIVE' });
  return v;
}

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'signage-refusal-'));
  process.env.NODE_ENV = 'test';
  process.env.SHOP_CONTACT_VERIFICATION = 'true';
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
  const { User } = await import('../src/modules/users/user.model');
  const { hashPassword } = await import('../src/modules/auth/auth.service');
  app = (await import('../src/app')).createApp();
  for (const [key, role] of [['BD', 'BD'], ['OPS', 'OPERATIONS'], ['OPS2', 'OPERATIONS'], ['EXEC', 'RECCE_EXECUTIVE'], ['FIN', 'FINANCE'], ['COORD', 'RECCE_COORDINATOR'], ['CS', 'CLIENT_SERVICING'], ['VEND', 'VENDOR'], ['VENDB', 'VENDOR']] as const) {
    const u = await User.create({ name: key, email: `${key.toLowerCase()}@t.com`, role, passwordHash: await hashPassword('Passw0rd!x') });
    uid[key] = String(u._id);
    tokens[key] = (await api().post('/api/v1/auth/login').send({ email: `${key.toLowerCase()}@t.com`, password: 'Passw0rd!x' })).body.data.accessToken;
  }
  clientId = (await api().post('/api/v1/clients').set(as('BD')).send({ name: 'Refusal Client', code: 'RFS' })).body.data._id;
  vendor.A = await makeVendor('Friends Arts', '33ABCDE1234F1Z5', '9000000011');
  vendor.B = await makeVendor('Trichy Signs', '33ABCDE1234F2Z4', '9000000012');
  await User.updateOne({ _id: uid.VEND }, { vendorId: vendor.A });
  await User.updateOne({ _id: uid.VENDB }, { vendorId: vendor.B });
}, 120_000);
afterAll(async () => {
  await disconnectDb();
  await mongod.stop();
  fs.rmSync(root, { recursive: true, force: true });
});

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
const M4A = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypM4A '), Buffer.alloc(32, 0)]);
let seq = 0;
const k = () => `refusal-key-${Date.now()}-${++seq}`;

type Shop = { person: string; channel: 'IN_HOUSE' | 'VENDOR'; vendor?: string; district?: string };
/** A project whose shops are given to people / vendors, plus a cost plan with a vendor leg per district (vendor rate per shop). */
async function makeProject(shops: Shop[], legs: { district: string; vendor: string; rate: number }[] = []) {
  counter++;
  const projectId = (await api().post('/api/v1/projects').set(as('BD')).send({ clientId, campaign: `Refusal ${counter}`, status: 'DRAFT', requirementType: 'SHOP_DETAILS', expectedShops: shops.length, startDate: '2026-11-01', targetDate: '2026-12-01', district: 'Madurai', contacts: [contact] })).body.data._id as string;
  await api().post(`/api/v1/projects/${projectId}/assign`).set(as('BD')).send({ assigneeId: uid.OPS });
  // Client Servicing reviews the projects it owns (same rule as Recce Review): this test's CS owns every project.
  const { Project } = await import('../src/modules/projects/project.model');
  await Project.updateOne({ _id: projectId }, { $set: { createdBy: uid.CS } });
  const { Site } = await import('../src/modules/sites/site.model');
  const ids: string[] = [];
  for (const [i, s] of shops.entries()) {
    const base = { project: projectId, seq: i + 1, scenario: 'MEASUREMENT_REQUIRED' as const, siteCode: `RF${counter}-S${i + 1}`, shopName: `R${counter}-${i}`, district: s.district ?? 'Madurai', mobile: `9843${String(400000 + counter * 100 + i)}`, lat: 9.9, lng: 78.1 };
    const doc = s.channel === 'VENDOR' ? { ...base, channel: 'VENDOR' as const, vendor: vendor[s.vendor ?? 'A'], assignedTo: uid[s.person], assignedToAt: new Date() } : { ...base, channel: 'IN_HOUSE' as const, assignedTo: uid[s.person], assignedToAt: new Date() };
    const [created] = await Site.create([doc]);
    ids.push(String(created!._id));
  }
  if (legs.length) {
    const { CostPlan } = await import('../src/modules/costing/costing.model');
    await CostPlan.create({ project: projectId, status: 'ASSIGNED', legs: legs.map((l) => ({ key: l.district.toLowerCase(), name: l.district, district: l.district, shops: shops.filter((s) => (s.district ?? 'Madurai') === l.district).length || 1, channel: 'VENDOR', vendor: vendor[l.vendor], vendorRate: l.rate })) });
  }
  return { projectId, ids };
}

const startProject = (u: string, p: string) => api().post(`/api/v1/recce/projects/${p}/lifecycle/start`).set(as(u)).send({ idempotencyKey: k(), gps: { lat: 9.9, lng: 78.1, accuracy: 10 } });
const endProject = (u: string, p: string) => api().post(`/api/v1/recce/projects/${p}/lifecycle/end`).set(as(u)).send({ idempotencyKey: k() });
const completeEnd = (u: string, p: string) => api().post(`/api/v1/recce/projects/${p}/lifecycle/complete-end`).set(as(u)).send({ idempotencyKey: k() });
const life = async (u: string, p: string) => (await api().get(`/api/v1/recce/projects/${p}/lifecycle`).set(as(u))).body.data;
const attempt = (u: string, siteId: string, attended: boolean, expectedAttemptCount: number, reasonCode?: string) =>
  api().post(`/api/v1/recce/shops/${siteId}/contact-attempts`).set(as(u)).field('meta', JSON.stringify({ idempotencyKey: k(), attended, expectedAttemptCount, ...(reasonCode ? { reasonCode } : {}) }));
const draft = (u: string, siteId: string) => api().put(`/api/v1/recce/shops/${siteId}/draft`).set(as(u)).send({ notes: 'n' });
const detail = async (u: string, siteId: string) => (await api().get(`/api/v1/recce/shops/${siteId}`).set(as(u))).body.data;
const goodPhoto = (over: Record<string, unknown> = {}) => ({ lat: 9.9004, lng: 78.1003, accuracy: 14, gpsAt: new Date().toISOString(), capturedAt: new Date().toISOString(), source: 'CAMERA', ...over });
function refuse(u: string, siteId: string, meta: Record<string, unknown> = {}, opts: { photo?: boolean; voice?: boolean } = { photo: true }) {
  let r = api().post(`/api/v1/recce/shops/${siteId}/refusal`).set(as(u)).field('meta', JSON.stringify({ idempotencyKey: k(), reasonCode: 'BOARD_NOT_NEEDED', remarks: 'Owner said no', photo: goodPhoto(), ...meta }));
  if (opts.photo !== false) r = r.attach('photo', PNG, 'shop.png');
  if (opts.voice) r = r.attach('voice', M4A, 'v.m4a');
  return r;
}
const review = (u: string, siteId: string) => api().get(`/api/v1/recce-review/shops/${siteId}/refusals`).set(as(u));
const decide = (u: string, id: string, action: 'approve' | 'reject' | 'revert', body: Record<string, unknown>) => api().post(`/api/v1/recce-review/refusals/${id}/${action}`).set(as(u)).send(body);
const summary = async (u: string, p: string) => api().get('/api/v1/cost/vendor-summary').set(as(u)).query({ projectId: p });
async function ready(u: string, p: string, siteId: string) {
  expect((await startProject(u, p)).status).toBe(200);
  expect((await attempt(u, siteId, true, 0)).status).toBe(201);
}

describe('shop refusal: visit proof and submission rules', () => {
  it('A/B/C: phone refusal (no confirmed call), missing photo and bad GPS are refused; nothing is stored', async () => {
    const p = await makeProject([{ person: 'VEND', channel: 'VENDOR' }], [{ district: 'Madurai', vendor: 'A', rate: 250 }]);
    const s = p.ids[0]!;
    expect((await startProject('VEND', p.projectId)).status).toBe(200);
    // A: owner refused during the call -> contact on hold; no refusal record is possible (so no entitlement).
    expect((await attempt('VEND', s, false, 0, 'NO_ANSWER')).status).toBe(201);
    const a = await refuse('VEND', s);
    expect(a.status).toBe(409);
    expect(a.body.error.code).toBe('SHOP_CONTACT_VERIFICATION_REQUIRED');
    expect((await attempt('VEND', s, true, 1)).status).toBe(201);
    // B: physical visit without a photo.
    const b = await refuse('VEND', s, {}, { photo: false });
    expect(b.status).toBe(422);
    expect(b.body.error.code).toBe('PHOTO_REQUIRED');
    // C: photo without valid GPS (0,0 / fix not read for the photo / old photo / before the call / missing fields).
    for (const bad of [
      goodPhoto({ lat: 0, lng: 0 }),
      goodPhoto({ gpsAt: new Date(Date.now() - 20 * 60_000).toISOString() }),
      goodPhoto({ capturedAt: new Date(Date.now() - 26 * 3600_000).toISOString(), gpsAt: new Date(Date.now() - 26 * 3600_000).toISOString() }),
      goodPhoto({ capturedAt: new Date(Date.now() - 3600_000).toISOString(), gpsAt: new Date(Date.now() - 3600_000).toISOString() }),
    ]) {
      const r = await refuse('VEND', s, { photo: bad });
      expect(r.status).toBe(422);
      expect(r.body.error.code).toBe('GPS_REQUIRED');
    }
    for (const bad of [{ ...goodPhoto(), accuracy: undefined }, { ...goodPhoto(), source: 'GALLERY' }, { ...goodPhoto(), extra: 1 }]) expect((await refuse('VEND', s, { photo: bad })).status).toBe(422);
    expect((await refuse('VEND', s, { reasonCode: 'NOT_A_REASON' })).status).toBe(422);
    expect((await refuse('VEND', s, { reasonCode: 'OTHER', remarks: '' })).status).toBe(400);
    const { ShopRefusal } = await import('../src/modules/shop-refusal/shopRefusal.model');
    expect(await ShopRefusal.countDocuments({ site: s })).toBe(0);
  });

  it('D + R: valid proof is pending (no entitlement), recce writes locked, End allowed, Complete & End blocked; retries never duplicate', async () => {
    const p = await makeProject([{ person: 'VEND', channel: 'VENDOR' }], [{ district: 'Madurai', vendor: 'A', rate: 250 }]);
    const s = p.ids[0]!;
    await ready('VEND', p.projectId, s);
    expect((await refuse('VEND', s, { photo: goodPhoto({ source: 'CAMERA' }) }, { photo: true, voice: true })).status).toBe(201);
    const key = k();
    const first = await refuse('VEND', s, { idempotencyKey: key });
    expect(first.status).toBe(409); // one active refusal per shop
    expect(first.body.error.code).toBe('REFUSAL_ALREADY_ACTIVE');

    const d = await detail('VEND', s);
    expect(d.refusal).toMatchObject({ status: 'PENDING_REVIEW', active: true, canRefuse: false, blockedReason: 'REFUSAL_ACTIVE' });
    expect(d.editable).toBe(false);
    const w = await draft('VEND', s);
    expect(w.status).toBe(409);
    expect(w.body.error.code).toBe('SHOP_REFUSAL_ACTIVE');
    const { history } = (await api().get(`/api/v1/recce/shops/${s}/refusal`).set(as('VEND'))).body.data;
    expect(history).toHaveLength(1);
    expect(history[0]).not.toHaveProperty('entitlement'); // the field never sees money
    expect(history[0].distanceM).toBeLessThan(100);
    expect(history[0].voice).toHaveLength(1);

    const sum = (await summary('OPS', p.projectId)).body.data;
    expect(sum.totals).toMatchObject({ refusalEligible: 0, refusalPending: 1, pendingShops: 1, pending: 25000, allocated: 25000 });

    expect((await completeEnd('VEND', p.projectId)).body.error.code).toBe('NOT_ELIGIBLE');
    expect((await endProject('VEND', p.projectId)).status).toBe(200);
  });

  it('R: the same idempotency key replays the first answer (offline retry), even after the shop is held', async () => {
    const p = await makeProject([{ person: 'EXEC', channel: 'IN_HOUSE' }]);
    const s = p.ids[0]!;
    await ready('EXEC', p.projectId, s);
    const key = k();
    expect((await refuse('EXEC', s, { idempotencyKey: key })).status).toBe(201);
    const again = await refuse('EXEC', s, { idempotencyKey: key });
    expect(again.status).toBe(200);
    expect(again.body.data.replayed).toBe(true);
    const { ShopRefusal } = await import('../src/modules/shop-refusal/shopRefusal.model');
    expect(await ShopRefusal.countDocuments({ site: s })).toBe(1);
  });

  it('a refusal is refused after the recce was submitted', async () => {
    const p = await makeProject([{ person: 'EXEC', channel: 'IN_HOUSE' }]);
    const s = p.ids[0]!;
    await ready('EXEC', p.projectId, s);
    const { RecceSubmission } = await import('../src/modules/recce-review/recceReview.model');
    await RecceSubmission.create({ project: p.projectId, site: s, assignee: uid.EXEC, channel: 'IN_HOUSE', status: 'SUBMITTED', currentVersion: 1 });
    const r = await refuse('EXEC', s);
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('RECCE_ALREADY_SUBMITTED');
  });
});

describe('shop refusal: media-added lock', () => {
  const board = (key = 'b1') => ({ key, name: 'GSB SINGLE', mediaType: 'GSB', seq: 1, mediaCode: 'GSB', quantity: 1, sided: 'SINGLE', unit: 'FT', width: 6, height: 4, installationType: 'wall_mount', units: [{ key: `${key}-u1`, unitNo: 1, width: 6, height: 4, unit: 'FT', installationType: 'wall_mount', answers: [] }] });
  const saveMedia = (u: string, siteId: string, items: unknown[]) => api().put(`/api/v1/recce/shops/${siteId}/draft`).set(as(u)).send({ mediaItems: items });
  const refusalsOf = async (siteId: string) => (await import('../src/modules/shop-refusal/shopRefusal.model')).ShopRefusal.countDocuments({ site: siteId });

  it('refusal is offered before media; after media is saved canRefuse is false and the API answers 409 with nothing written', async () => {
    const p = await makeProject([{ person: 'EXEC', channel: 'IN_HOUSE' }, { person: 'EXEC', channel: 'IN_HOUSE' }]);
    const [a, b] = p.ids as [string, string];
    await ready('EXEC', p.projectId, a);
    expect((await attempt('EXEC', b, true, 0)).status).toBe(201);
    expect((await detail('EXEC', a)).refusal.canRefuse).toBe(true);
    expect((await saveMedia('EXEC', a, [board()])).status).toBe(200);
    const d = await detail('EXEC', a);
    expect(d.refusal.canRefuse).toBe(false);
    expect(d.refusal.blockedReason).toBe('MEDIA_ADDED');
    const r = await refuse('EXEC', a);
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('SHOP_REFUSAL_BLOCKED_MEDIA_EXISTS');
    expect(await refusalsOf(a)).toBe(0);
    // Shop B of the same project is not affected.
    expect((await detail('EXEC', b)).refusal.canRefuse).toBe(true);
  });

  it('partial deletion keeps refusal hidden; deleting every media type makes refusal available again (count is current, not historical)', async () => {
    const p = await makeProject([{ person: 'EXEC', channel: 'IN_HOUSE' }]);
    const s = p.ids[0]!;
    await ready('EXEC', p.projectId, s);
    expect((await detail('EXEC', s)).refusal.activeMediaCount).toBe(0);
    expect((await saveMedia('EXEC', s, [board('b1'), { ...board('b2'), seq: 2 }])).status).toBe(200);
    expect((await detail('EXEC', s)).refusal.activeMediaCount).toBe(2);
    expect((await saveMedia('EXEC', s, [board('b1')])).status).toBe(200);
    const one = await detail('EXEC', s);
    expect(one.refusal.activeMediaCount).toBe(1);
    expect(one.refusal.canRefuse).toBe(false);
    expect((await refuse('EXEC', s)).status).toBe(409);
    expect((await saveMedia('EXEC', s, [])).status).toBe(200);
    const none = await detail('EXEC', s);
    expect(none.refusal.activeMediaCount).toBe(0);
    expect(none.refusal.canRefuse).toBe(true);
    expect((await refuse('EXEC', s)).status).toBe(201);
  });

  it('an active refusal still blocks media; a draft without media (notes only) does not lock refusal', async () => {
    const p = await makeProject([{ person: 'EXEC', channel: 'IN_HOUSE' }]);
    const s = p.ids[0]!;
    await ready('EXEC', p.projectId, s);
    expect((await draft('EXEC', s)).status).toBe(200);
    expect((await detail('EXEC', s)).refusal.blockedReason).toBeNull();
    expect((await refuse('EXEC', s)).status).toBe(201);
    expect((await saveMedia('EXEC', s, [board()])).status).toBe(409);
  });

  it('concurrent media save and refusal: exactly one wins, never both', async () => {
    for (let i = 0; i < 3; i++) {
      const p = await makeProject([{ person: 'EXEC', channel: 'IN_HOUSE' }]);
      const s = p.ids[0]!;
      await ready('EXEC', p.projectId, s);
      await draft('EXEC', s);
      const [m, r] = await Promise.all([saveMedia('EXEC', s, [board()]), refuse('EXEC', s)]);
      const mediaOk = m.status === 200;
      const refuseOk = r.status === 201;
      expect(mediaOk && refuseOk).toBe(false);
      expect(mediaOk || refuseOk).toBe(true);
      expect(await refusalsOf(s)).toBe(refuseOk ? 1 : 0);
    }
  });
});

describe('shop refusal: review, entitlement and revert', () => {
  it('E + security: CS approves -> 50% of the plan rate; field / vendor / finance / other-project users cannot review; stale and duplicate requests are safe', async () => {
    const p = await makeProject([{ person: 'VEND', channel: 'VENDOR' }], [{ district: 'Madurai', vendor: 'A', rate: 250 }]);
    const s = p.ids[0]!;
    await ready('VEND', p.projectId, s);
    expect((await refuse('VEND', s)).status).toBe(201);
    const item = (await review('CS', s)).body.data.items[0];
    expect(item).toMatchObject({ status: 'PENDING_REVIEW', rev: 0, entitlement: { status: 'NONE', amountPaise: null } });

    for (const u of ['VEND', 'EXEC', 'FIN', 'BD']) expect((await decide(u, item.id, 'approve', { expectedRev: 0 })).status).toBe(403);
    expect((await decide('OPS2', item.id, 'approve', { expectedRev: 0 })).status).toBe(404); // project not visible
    expect((await review('OPS2', s)).status).toBe(404);
    expect((await api().get(`/api/v1/recce/shops/${s}/refusal`).set(as('VENDB'))).status).toBe(404); // another vendor
    expect((await decide('CS', item.id, 'approve', { expectedRev: 5 })).body.error.code).toBe('STALE_REFUSAL');

    const ok = await decide('CS', item.id, 'approve', { expectedRev: 0, comment: 'Photo verified' });
    expect(ok.status).toBe(200);
    expect(ok.body.data).toMatchObject({ status: 'APPROVED', rev: 1, approval: { role: 'CLIENT_SERVICING' }, entitlement: { status: 'ELIGIBLE', percent: 50, ratePaise: 25000, amountPaise: 12500 } });
    const dup = await decide('OPS', item.id, 'approve', { expectedRev: 0 });
    expect(dup.body.data.replayed).toBe(true);
    expect(dup.body.data.rev).toBe(1);

    const sum = (await summary('OPS', p.projectId)).body.data;
    expect(sum.totals).toMatchObject({ refusalEligible: 12500, refusalDeduction: 12500, refusalShops: 1, totalEligible: 12500, paid: 0, payable: 0, pendingShops: 0 });
    expect(sum).toMatchObject({ paymentLocked: true, paidSource: 'NO_LEDGER' });
    for (const u of ['CS', 'VEND', 'EXEC', 'FIN']) expect((await summary(u, p.projectId)).status).toBe(403);

    // The approved refusal resolves the shop: Complete & End is now allowed.
    expect((await completeEnd('VEND', p.projectId)).status).toBe(200);
    expect((await life('VEND', p.projectId)).lifecycle).toBe('COMPLETED');
  });

  it('F + G: Operations approves an in-house refusal (no vendor money, suspense untouched); a rejected refusal gives nothing and reopens normal recce', async () => {
    const p = await makeProject([{ person: 'EXEC', channel: 'IN_HOUSE' }, { person: 'EXEC', channel: 'IN_HOUSE' }]);
    const { Suspense } = await import('../src/modules/suspense/suspense.model');
    const suspenseBefore = await Suspense.countDocuments({ project: p.projectId });
    await ready('EXEC', p.projectId, p.ids[0]!);
    expect((await attempt('EXEC', p.ids[1]!, true, 0)).status).toBe(201);
    expect((await refuse('EXEC', p.ids[0]!)).status).toBe(201);
    expect((await refuse('EXEC', p.ids[1]!)).status).toBe(201);
    const [a] = (await review('OPS', p.ids[0]!)).body.data.items;
    const [b] = (await review('CS', p.ids[1]!)).body.data.items;
    expect((await review('COORD', p.ids[1]!)).status).toBe(404); // a coordinator not assigned to the project
    expect((await decide('OPS', a.id, 'approve', { expectedRev: 0 })).body.data.entitlement).toMatchObject({ status: 'NOT_APPLICABLE', amountPaise: null });
    expect((await decide('CS', b.id, 'reject', { expectedRev: 0, reason: 'x' })).status).toBe(422);
    const rj = await decide('CS', b.id, 'reject', { expectedRev: 0, reason: 'Photo is not of this shop' });
    expect(rj.body.data).toMatchObject({ status: 'REJECTED', entitlement: { status: 'NONE' } });
    expect((await decide('CS', b.id, 'approve', { expectedRev: 1 })).body.error.code).toBe('REFUSAL_NOT_PENDING');
    expect((await decide('CS', b.id, 'revert', { expectedRev: 1, reason: 'reopen it', confirm: true })).body.error.code).toBe('REFUSAL_NOT_APPROVED');
    expect((await draft('EXEC', p.ids[1]!)).status).toBe(200); // normal recce again (contact stays confirmed)
    expect((await detail('EXEC', p.ids[1]!)).refusal).toMatchObject({ status: 'REJECTED', canRefuse: true, current: { rejectionReason: 'Photo is not of this shop' } });
    expect(await Suspense.countDocuments({ project: p.projectId })).toBe(suspenseBefore);
    expect((await summary('OPS', p.projectId)).body.data.vendors).toHaveLength(0);
  });

  it('H/I/J/K/N/L: revert withdraws the entitlement, reopens a completed project, needs a fresh call; normal recce caps at 100%', async () => {
    const p = await makeProject([{ person: 'VEND', channel: 'VENDOR' }], [{ district: 'Madurai', vendor: 'A', rate: 250 }]);
    const s = p.ids[0]!;
    await ready('VEND', p.projectId, s);
    expect((await refuse('VEND', s)).status).toBe(201);
    const [item] = (await review('OPS', s)).body.data.items;
    expect((await decide('OPS', item.id, 'approve', { expectedRev: 0 })).status).toBe(200);
    expect((await completeEnd('VEND', p.projectId)).status).toBe(200);
    expect((await startProject('VEND', p.projectId)).body.error.code).toBe('PROJECT_COMPLETED');

    // Revert needs a reason and a confirmation; the field cannot revert.
    expect((await decide('VEND', item.id, 'revert', { expectedRev: 1, reason: 'Owner wants it now', confirm: true })).status).toBe(403);
    expect((await decide('CS', item.id, 'revert', { expectedRev: 1, confirm: true })).status).toBe(422);
    expect((await decide('CS', item.id, 'revert', { expectedRev: 1, reason: 'Owner wants it now' })).status).toBe(422);
    const rv = await decide('CS', item.id, 'revert', { expectedRev: 1, reason: 'Owner wants it now', confirm: true });
    expect(rv.status).toBe(200);
    expect(rv.body.data).toMatchObject({ status: 'REVERTED', rev: 2, entitlement: { status: 'WITHDRAWN', amountPaise: 12500 }, revert: { role: 'CLIENT_SERVICING', reason: 'Owner wants it now', previousStatus: 'APPROVED', previousEntitlement: { status: 'ELIGIBLE', amountPaise: 12500 } } });
    expect(rv.body.data.approval.role).toBe('OPERATIONS'); // approval history kept
    // Duplicate revert: same answer, no second contact cycle; a stale approval cannot restore it.
    const dup = await decide('OPS', item.id, 'revert', { expectedRev: 1, reason: 'again please', confirm: true });
    expect(dup.body.data).toMatchObject({ replayed: true, status: 'REVERTED' });
    expect((await decide('OPS', item.id, 'approve', { expectedRev: 1 })).body.error.code).toBe('REFUSAL_NOT_PENDING');
    const { ShopContact, ShopContactAttempt } = await import('../src/modules/shop-contact/shopContact.model');
    expect(await ShopContact.findOne({ site: s }).lean()).toMatchObject({ cycle: 1, reverify: true, status: 'CONTACT_PENDING', reopenReason: 'Owner wants it now' });

    // N: completed project reopened (Start enabled again), reason recorded, no session invented.
    const l = await life('VEND', p.projectId);
    expect(l).toMatchObject({ lifecycle: 'ACTIVE', sessionState: 'ENDED', canStart: true });
    const { ProjectLifecycle, ProjectWorkSession } = await import('../src/modules/project-lifecycle/lifecycle.model');
    const rec = await ProjectLifecycle.findOne({ project: p.projectId, assignee: uid.VEND }).lean();
    expect(rec!.transitions.some((t) => t.kind === 'REOPENED_REFUSAL_REVERTED' && t.note === 'Owner wants it now')).toBe(true);
    const sessionsBefore = await ProjectWorkSession.countDocuments({ project: p.projectId });

    // Money: the reverted refusal is out of the active totals and listed as history; the shop is pending work again.
    let sum = (await summary('OPS', p.projectId)).body.data;
    expect(sum.totals).toMatchObject({ refusalEligible: 0, refusalShops: 0, pendingShops: 1, pending: 25000, totalEligible: 0 });
    expect(sum.revertedHistory).toHaveLength(1);
    expect(sum.revertedHistory[0]).toMatchObject({ revertReason: 'Owner wants it now', previousEntitlementPaise: 12500 });

    // I: the old confirmation does not unlock the reopened shop.
    expect((await startProject('VEND', p.projectId)).status).toBe(200);
    expect(await ProjectWorkSession.countDocuments({ project: p.projectId })).toBe(sessionsBefore + 1);
    const d = await detail('VEND', s);
    expect(d.contact).toMatchObject({ required: true, locked: true, reopened: true, reopenReason: 'Owner wants it now', status: 'CONTACT_PENDING' });
    expect(d.refusal).toMatchObject({ status: 'REVERTED', reopened: { reason: 'Owner wants it now' }, canRefuse: false, blockedReason: 'CONTACT_NOT_CONFIRMED' });
    const blocked = await draft('VEND', s);
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe('SHOP_CONTACT_VERIFICATION_REQUIRED');
    expect((await api().post(`/api/v1/recce/shops/${s}/start`).set(as('VEND'))).status).toBe(409);

    // K: the owner does not attend -> the existing On Hold flow; J: attends -> normal recce unlocked; history kept.
    expect((await attempt('VEND', s, false, 1, 'NO_ANSWER')).status).toBe(201);
    expect((await draft('VEND', s)).status).toBe(409);
    expect((await attempt('VEND', s, true, 2)).status).toBe(201);
    expect((await draft('VEND', s)).status).toBe(200);
    const attempts = await ShopContactAttempt.find({ site: s }).sort({ attemptNo: 1 }).lean();
    expect(attempts.map((a) => [a.attemptNo, a.cycle, a.attended])).toEqual([[1, 0, true], [2, 1, false], [3, 1, true]]);
    expect((await completeEnd('VEND', p.projectId)).body.error.code).toBe('NOT_ELIGIBLE');

    // L: the normal recce gets approved -> 100% once, never 150%.
    const { RecceSubmission } = await import('../src/modules/recce-review/recceReview.model');
    await RecceSubmission.updateOne({ site: s }, { $set: { status: 'APPROVED', currentVersion: 1 } }, { upsert: true });
    sum = (await summary('OPS', p.projectId)).body.data;
    expect(sum.totals).toMatchObject({ normalEligible: 25000, refusalEligible: 0, totalEligible: 25000, pending: 0 });
    // Payment stays locked until the project is completed; then only the eligible amount (no ledger = nothing paid before).
    const { Project } = await import('../src/modules/projects/project.model');
    await Project.updateOne({ _id: p.projectId }, { $set: { status: 'COMPLETED' } });
    sum = (await summary('OPS', p.projectId)).body.data;
    expect(sum).toMatchObject({ paymentLocked: false, totals: { payable: 25000, paid: 0 } });
  });

  it('O: a revert while the session is active keeps the same session and does not touch other shops', async () => {
    const p = await makeProject([{ person: 'EXEC', channel: 'IN_HOUSE' }, { person: 'EXEC', channel: 'IN_HOUSE' }]);
    await ready('EXEC', p.projectId, p.ids[0]!);
    expect((await attempt('EXEC', p.ids[1]!, true, 0)).status).toBe(201);
    expect((await refuse('EXEC', p.ids[0]!)).status).toBe(201);
    const [item] = (await review('CS', p.ids[0]!)).body.data.items;
    await decide('CS', item.id, 'approve', { expectedRev: 0 });
    const before = (await life('EXEC', p.projectId)).activeSession.id;
    expect((await decide('OPS', item.id, 'revert', { expectedRev: 1, reason: 'Reopen this shop', confirm: true })).status).toBe(200);
    const after = await life('EXEC', p.projectId);
    expect(after).toMatchObject({ sessionState: 'IN_PROGRESS', lifecycle: 'ACTIVE' });
    expect(after.activeSession.id).toBe(before);
    expect((await draft('EXEC', p.ids[1]!)).status).toBe(200); // the other shop keeps its confirmation
    expect((await detail('EXEC', p.ids[1]!)).contact).toMatchObject({ reopened: false, status: 'CONTACT_CONFIRMED' });
  });

  it('P: several vendors are consolidated; a shop without an authoritative rate is reported, never guessed', async () => {
    const p = await makeProject(
      [{ person: 'VEND', channel: 'VENDOR', vendor: 'A' }, { person: 'VEND', channel: 'VENDOR', vendor: 'A' }, { person: 'VENDB', channel: 'VENDOR', vendor: 'B', district: 'Trichy' }, { person: 'VENDB', channel: 'VENDOR', vendor: 'B', district: 'Karur' }],
      [{ district: 'Madurai', vendor: 'A', rate: 250 }, { district: 'Trichy', vendor: 'B', rate: 301 }],
    );
    await ready('VENDB', p.projectId, p.ids[2]!);
    expect((await refuse('VENDB', p.ids[2]!)).status).toBe(201);
    const [item] = (await review('OPS', p.ids[2]!)).body.data.items;
    expect((await decide('OPS', item.id, 'approve', { expectedRev: 0 })).body.data.entitlement).toMatchObject({ ratePaise: 30100, amountPaise: 15050 });
    const { RecceSubmission } = await import('../src/modules/recce-review/recceReview.model');
    await RecceSubmission.create({ project: p.projectId, site: p.ids[0]!, assignee: uid.VEND, channel: 'VENDOR', status: 'APPROVED', currentVersion: 1 });
    expect((await summary('COORD', p.projectId)).status).toBe(404);
    const sum = (await summary('OPS', p.projectId)).body.data;
    expect(sum.vendors.map((v: { name: string }) => v.name)).toEqual(['Friends Arts', 'Trichy Signs']);
    const [a, b] = sum.vendors;
    expect(a).toMatchObject({ shops: 2, allocated: 50000, normalEligible: 25000, pending: 25000, totalEligible: 25000, rateMissing: 0 });
    expect(b).toMatchObject({ shops: 2, allocated: 30100, refusalEligible: 15050, refusalDeduction: 15050, rateMissing: 1, pendingShops: 1, pending: 0 });
    expect(sum.totals).toMatchObject({ vendors: 2, shops: 4, allocated: 80100, totalEligible: 40050, rateMissing: 1 });
  });

  it('a refusal of a shop without any rate is approved with RATE_UNAVAILABLE (visit accepted, no amount)', async () => {
    const p = await makeProject([{ person: 'VEND', channel: 'VENDOR' }]);
    await ready('VEND', p.projectId, p.ids[0]!);
    expect((await refuse('VEND', p.ids[0]!)).status).toBe(201);
    const [item] = (await review('CS', p.ids[0]!)).body.data.items;
    expect((await decide('CS', item.id, 'approve', { expectedRev: 0 })).body.data.entitlement).toMatchObject({ status: 'RATE_UNAVAILABLE', amountPaise: null });
  });

  it('concurrent approve and reject: exactly one decision wins', async () => {
    const p = await makeProject([{ person: 'EXEC', channel: 'IN_HOUSE' }]);
    await ready('EXEC', p.projectId, p.ids[0]!);
    expect((await refuse('EXEC', p.ids[0]!)).status).toBe(201);
    const [item] = (await review('CS', p.ids[0]!)).body.data.items;
    const [x, y] = await Promise.all([decide('CS', item.id, 'approve', { expectedRev: 0 }), decide('OPS', item.id, 'reject', { expectedRev: 0, reason: 'Not the right shop' })]);
    const okCount = [x, y].filter((r) => r.status === 200 && !r.body.data.replayed).length;
    expect(okCount).toBe(1);
    const { ShopRefusal } = await import('../src/modules/shop-refusal/shopRefusal.model');
    const doc = await ShopRefusal.findById(item.id).lean();
    expect(doc!.rev).toBe(1);
    expect(doc!.events).toHaveLength(2);
  });

  it('S: reopened state and the fresh-verification requirement survive a new login', async () => {
    const p = await makeProject([{ person: 'EXEC', channel: 'IN_HOUSE' }]);
    const s = p.ids[0]!;
    await ready('EXEC', p.projectId, s);
    expect((await refuse('EXEC', s)).status).toBe(201);
    const [item] = (await review('CS', s)).body.data.items;
    await decide('CS', item.id, 'approve', { expectedRev: 0 });
    await decide('CS', item.id, 'revert', { expectedRev: 1, reason: 'Reopen after call', confirm: true });
    tokens.EXEC = (await api().post('/api/v1/auth/login').send({ email: 'exec@t.com', password: 'Passw0rd!x' })).body.data.accessToken;
    const list = (await api().get('/api/v1/recce/shops').set(as('EXEC')).query({ projectId: p.projectId })).body.data;
    const row = list.find((r: { siteId: string }) => r.siteId === s);
    expect(row.refusal).toMatchObject({ status: 'REVERTED' });
    expect(row.contact).toMatchObject({ reopened: true, locked: true });
    const { Notification } = await import('../src/modules/notifications/notification.model');
    expect(await Notification.countDocuments({ recipient: uid.EXEC, title: 'Shop Reopened for Recce', site: s })).toBe(1);
    // Tracking rows on the web carry the badge too.
    const rows = (await api().get(`/api/v1/recce-review/tracking/projects/${p.projectId}/shops`).set(as('OPS'))).body.data;
    expect((rows.items ?? rows).find((r: { siteId: string }) => r.siteId === s)?.refusal).toMatchObject({ status: 'REVERTED' });
  });

  it('tracking status: an approved latest refusal is its own state (not In Progress); pending / reverted keep the recce status', async () => {
    const p = await makeProject([{ person: 'EXEC', channel: 'IN_HOUSE' }, { person: 'EXEC', channel: 'IN_HOUSE' }]);
    const [a, b] = p.ids as [string, string];
    await ready('EXEC', p.projectId, a);
    expect((await attempt('EXEC', b, true, 0)).status).toBe(201);
    expect((await refuse('EXEC', a)).status).toBe(201);
    expect((await refuse('EXEC', b)).status).toBe(201);
    const [ra] = (await review('OPS', a)).body.data.items;
    await decide('OPS', ra.id, 'approve', { expectedRev: 0 }); // b stays PENDING_REVIEW
    const shops = async (status?: string) => {
      const r = await api().get(`/api/v1/recce-review/tracking/projects/${p.projectId}/shops`).set(as('OPS')).query(status ? { status } : {});
      expect(r.status).toBe(200);
      return r.body.data.items as { siteId: string; status: string; refusalApproved: boolean; refusal: { status: string } | null }[];
    };
    const all = await shops();
    const rowA = all.find((r) => r.siteId === a)!;
    const rowB = all.find((r) => r.siteId === b)!;
    expect(rowA).toMatchObject({ refusalApproved: true, refusal: { status: 'APPROVED' } });
    expect(rowB).toMatchObject({ refusalApproved: false, refusal: { status: 'PENDING_REVIEW' } });
    // The recce status filter never returns the approved-refusal shop; the pending one keeps its own status.
    expect((await shops(rowA.status)).some((r) => r.siteId === a)).toBe(false);
    expect((await shops(rowB.status)).some((r) => r.siteId === b)).toBe(true);
    expect((await shops('REFUSAL_APPROVED')).map((r) => r.siteId)).toEqual([a]);
    // Revert: back to the recce status, no longer counted as refused.
    await decide('OPS', ra.id, 'revert', { expectedRev: 1, reason: 'Owner agreed later', confirm: true });
    expect((await shops('REFUSAL_APPROVED')).length).toBe(0);
    expect((await shops()).find((r) => r.siteId === a)).toMatchObject({ refusalApproved: false, refusal: { status: 'REVERTED' } });
    expect((await api().get(`/api/v1/recce-review/tracking/projects/${p.projectId}/shops`).set(as('OPS')).query({ status: 'SHOP_REFUSED' })).status).toBe(422);
  });

  it('files: reviewers stream the visit photo; other users and unknown ids get nothing', async () => {
    const p = await makeProject([{ person: 'EXEC', channel: 'IN_HOUSE' }]);
    await ready('EXEC', p.projectId, p.ids[0]!);
    expect((await refuse('EXEC', p.ids[0]!)).status).toBe(201);
    const [item] = (await review('OPS', p.ids[0]!)).body.data.items;
    const f = await api().get(`/api/v1/recce-review/refusals/${item.id}/files/${item.photo.id}`).set(as('OPS'));
    expect(f.status).toBe(200);
    expect(f.headers['cache-control']).toContain('no-store');
    expect((await api().get(`/api/v1/recce-review/refusals/${item.id}/files/${item.photo.id}`).set(as('OPS2'))).status).toBe(404);
    expect((await api().get(`/api/v1/recce-review/refusals/${item.id}/files/${item.id}`).set(as('OPS'))).status).toBe(404);
    expect((await api().get(`/api/v1/recce/shops/${p.ids[0]}/refusal/${item.id}/files/${item.photo.id}`).set(as('EXEC'))).status).toBe(200);
  });
});
