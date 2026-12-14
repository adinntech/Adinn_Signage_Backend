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
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'signage-contact-'));
  process.env.NODE_ENV = 'test';
  process.env.SHOP_CONTACT_VERIFICATION = 'true'; // the test config switches it off for the older suites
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


const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
const M4A = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypM4A '), Buffer.alloc(32, 0)]);
const EXE = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(64, 0)]);
let seq = 0;
const key = () => `contact-key-${Date.now()}-${++seq}`;

/** A project with `n` shops given straight to one in-house person or to the vendor (test data shaping only). */
async function makeShops(n: number, channel: 'IN_HOUSE' | 'VENDOR', person = 'EXEC') {
  counter++;
  const projectId = (await api().post('/api/v1/projects').set(as('BD')).send({ clientId, campaign: `Contact ${counter}`, status: 'DRAFT', requirementType: 'SHOP_DETAILS', expectedShops: n, startDate: '2026-11-01', targetDate: '2026-12-01', district: 'Madurai', contacts: [contact] })).body.data._id as string;
  await api().post(`/api/v1/projects/${projectId}/assign`).set(as('BD')).send({ assigneeId: uid.OPS });
  const { Site } = await import('../src/modules/sites/site.model');
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const base = { project: projectId, seq: i + 1, scenario: 'MEASUREMENT_REQUIRED', siteCode: `CT${counter}-S${i + 1}`, shopName: `C${counter}-${i}`, dealerName: `Dealer ${counter}-${i}`, district: 'Madurai', mobile: `9843${String(200000 + counter * 100 + i)}`, lat: 9.9, lng: 78.1 };
    const doc: Record<string, unknown> = channel === 'VENDOR' ? { ...base, channel, vendor: vendor.A } : { ...base, channel, assignedTo: uid[person], assignedToAt: new Date() };
    const [created] = await Site.create([doc]);
    ids.push(String(created!._id));
  }
  return { projectId, ids };
}
type Meta = { attended: boolean; reasonCode?: string; remarks?: string; expectedAttemptCount: number; idempotencyKey?: string };
function attempt(user: string, siteId: string, m: Meta, voice: [Buffer, string][] = []) {
  let r = api().post(`/api/v1/recce/shops/${siteId}/contact-attempts`).set(as(user)).field('meta', JSON.stringify({ idempotencyKey: m.idempotencyKey ?? key(), ...m }));
  for (const [b, n] of voice) r = r.attach('voice', b, n);
  return r;
}
const contactOf = async (user: string, siteId: string) => (await api().get(`/api/v1/recce/shops/${siteId}/contact`).set(as(user))).body.data;
const start = (user: string, siteId: string) => api().post(`/api/v1/recce/shops/${siteId}/start`).set(as(user)).send({});
const notes = async (user: string, title: string) => {
  const { Notification } = await import('../src/modules/notifications/notification.model');
  return Notification.countDocuments({ recipient: uid[user], title });
};

describe('shop contact verification: retired hold reasons', () => {
  it('offers six reasons; the two retired codes are refused for new attempts (direct API too) and nothing is written', async () => {
    const { ids } = await makeShops(1, 'IN_HOUSE');
    const view = await contactOf('EXEC', ids[0]!);
    expect(view.reasons.map((r: { code: string }) => r.code)).toEqual(['NO_ANSWER', 'OWNER_NOT_AVAILABLE', 'SHOP_CLOSED', 'UNREACHABLE', 'WRONG_NUMBER', 'OTHER']);
    for (const code of ['BOARD_NOT_NEEDED', 'LATER_VISIT']) {
      const r = await attempt('EXEC', ids[0]!, { attended: false, reasonCode: code, expectedAttemptCount: 0 });
      expect(r.status).toBe(422);
    }
    expect((await contactOf('EXEC', ids[0]!)).contact).toMatchObject({ status: 'CONTACT_PENDING', attemptCount: 0 });
    for (const code of ['NO_ANSWER', 'OWNER_NOT_AVAILABLE', 'SHOP_CLOSED', 'UNREACHABLE', 'WRONG_NUMBER']) {
      const s = await makeShops(1, 'IN_HOUSE');
      expect((await attempt('EXEC', s.ids[0]!, { attended: false, reasonCode: code, expectedAttemptCount: 0 })).status).toBe(201);
    }
  });

  it('an older attempt saved with a retired reason stays readable and on hold', async () => {
    const { ids } = await makeShops(1, 'IN_HOUSE');
    const { ShopContactAttempt, ShopContact } = await import('../src/modules/shop-contact/shopContact.model');
    const site = (await import('../src/modules/sites/site.model')).Site;
    const s = await site.findById(ids[0]!).lean();
    await ShopContactAttempt.collection.insertOne({ project: s!.project, site: s!._id, attemptNo: 1, attended: false, reasonCode: 'LATER_VISIT', reasonLabel: 'Shop owner requested a later visit', remarks: 'old', voice: [], userType: 'IN_HOUSE', assignmentKey: `IN_HOUSE:${uid.EXEC}`, assignment: new Types.ObjectId(uid.EXEC), createdBy: new Types.ObjectId(uid.EXEC), idempotencyKey: 'legacy-key-1', previousStatus: 'CONTACT_PENDING', newStatus: 'ON_HOLD', createdAt: new Date() });
    await ShopContact.collection.insertOne({ project: s!.project, site: s!._id, status: 'ON_HOLD', assignmentKey: `IN_HOUSE:${uid.EXEC}`, attemptCount: 1, heldAt: new Date(), latestHoldReason: { code: 'LATER_VISIT', label: 'Shop owner requested a later visit' } });
    const v = await contactOf('EXEC', ids[0]!);
    expect(v.contact).toMatchObject({ status: 'ON_HOLD', latestHoldReason: { code: 'LATER_VISIT' } });
    expect(v.history[0]).toMatchObject({ reasonCode: 'LATER_VISIT', reasonLabel: 'Shop owner requested a later visit' });
    expect(v.reasons.some((r: { code: string }) => r.code === 'LATER_VISIT')).toBe(false);
  });
});

describe('shop contact verification: gate', () => {
  it('a new shop is locked until the contact is confirmed; every shop-level write is refused by the server', async () => {
    const { ids } = await makeShops(2, 'IN_HOUSE');
    const d = (await api().get(`/api/v1/recce/shops/${ids[0]!}`).set(as('EXEC'))).body.data;
    expect(d.contact).toMatchObject({ status: 'CONTACT_PENDING', required: true, locked: true, attemptCount: 0, canRetry: false });
    expect(d.editable).toBe(true); // existing key keeps its meaning
    const list = (await api().get('/api/v1/recce/shops').set(as('EXEC'))).body.data;
    expect(list.find((r: { siteId: string }) => r.siteId === ids[0]!).contact.status).toBe('CONTACT_PENDING');

    for (const r of [
      await start('EXEC', ids[0]!),
      await api().put(`/api/v1/recce/shops/${ids[0]!}/draft`).set(as('EXEC')).send({ notes: 'x' }),
      await api().put(`/api/v1/recce/shops/${ids[0]!}/gst`).set(as('EXEC')).send({ gstNumber: '' }),
      await api().put(`/api/v1/recce/shops/${ids[0]!}/sales-manager`).set(as('EXEC')).send({ name: 'Ravi' }),
      await api().post(`/api/v1/recce/shops/${ids[0]!}/submit`).set(as('EXEC')).send({ idempotencyKey: 'submit-abcdefgh' }),
      await api().post(`/api/v1/recce/shops/${ids[0]!}/photos`).set(as('EXEC')).field('meta', JSON.stringify([{ category: 'SHOP_FRONT', lat: 9.9, lng: 78.1, gpsAccuracy: 5, capturedAt: new Date().toISOString(), source: 'LIVE_CAMERA', clientId: 'c-1-abcdefgh' }])).attach('photos', PNG, 'a.png'),
    ]) {
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe('SHOP_CONTACT_VERIFICATION_REQUIRED');
    }
    const { RecceSubmission } = await import('../src/modules/recce-review/recceReview.model');
    expect(await RecceSubmission.countDocuments({ site: { $in: ids } })).toBe(0);
  });

  it('Yes confirms the contact (server time), unlocks the shop and the recce starts as before', async () => {
    const { ids } = await makeShops(1, 'IN_HOUSE');
    const before = Date.now();
    const r = await attempt('EXEC', ids[0]!, { attended: true, expectedAttemptCount: 0 });
    expect(r.status).toBe(201);
    expect(r.body.data.contact).toMatchObject({ status: 'CONTACT_CONFIRMED', locked: false, attemptCount: 1 });
    const h = r.body.data.history[0];
    expect(h).toMatchObject({ attemptNo: 1, attended: true, previousStatus: 'CONTACT_PENDING', newStatus: 'CONTACT_CONFIRMED', userType: 'IN_HOUSE', by: 'EXEC', reasonCode: null });
    expect(new Date(h.createdAt).getTime()).toBeGreaterThanOrEqual(before - 1000);
    expect((await start('EXEC', ids[0]!)).status).toBe(200);
    expect((await api().put(`/api/v1/recce/shops/${ids[0]!}/draft`).set(as('EXEC')).send({ notes: 'started' })).status).toBe(200);
    // Started: verification no longer applies, and a stale "No" can never put it back on hold.
    expect((await contactOf('EXEC', ids[0]!)).contact).toMatchObject({ required: false, locked: false, status: 'CONTACT_CONFIRMED' });
    const late = await attempt('EXEC', ids[0]!, { attended: false, reasonCode: 'NO_ANSWER', expectedAttemptCount: 1 });
    expect(late.status).toBe(409);
    expect((await contactOf('EXEC', ids[0]!)).history).toHaveLength(1);
  });

  it('a shop already started before this feature (it has a recce record) is never locked', async () => {
    const { ids, projectId } = await makeShops(1, 'IN_HOUSE');
    const { RecceSubmission } = await import('../src/modules/recce-review/recceReview.model');
    await RecceSubmission.create({ project: projectId, site: ids[0]!, assignee: uid.EXEC, channel: 'IN_HOUSE', mediaItems: [], startedAt: new Date() });
    expect((await contactOf('EXEC', ids[0]!)).contact).toMatchObject({ required: false, locked: false });
    expect((await api().put(`/api/v1/recce/shops/${ids[0]!}/draft`).set(as('EXEC')).send({ notes: 'legacy work' })).status).toBe(200);
  });
});

describe('shop contact verification: hold and retry', () => {
  it('No needs a reason (and text or voice for Other); hold keeps the shop locked; other shops stay open', async () => {
    const { ids } = await makeShops(3, 'IN_HOUSE');
    expect((await attempt('EXEC', ids[0]!, { attended: false, expectedAttemptCount: 0 })).status).toBe(400);
    expect((await attempt('EXEC', ids[0]!, { attended: false, reasonCode: 'NOT_A_REASON', expectedAttemptCount: 0 })).status).toBe(422);
    expect((await attempt('EXEC', ids[0]!, { attended: false, reasonCode: 'OTHER', remarks: '', expectedAttemptCount: 0 })).status).toBe(400);
    expect((await attempt('EXEC', ids[0]!, { attended: true, reasonCode: 'NO_ANSWER', expectedAttemptCount: 0 })).status).toBe(400);
    // Unknown keys (mass assignment) are refused.
    const extra = await api().post(`/api/v1/recce/shops/${ids[0]!}/contact-attempts`).set(as('EXEC')).field('meta', JSON.stringify({ idempotencyKey: key(), attended: true, expectedAttemptCount: 0, newStatus: 'CONTACT_CONFIRMED', createdBy: uid.OPS }));
    expect(extra.status).toBe(422);
    expect((await contactOf('EXEC', ids[0]!)).history).toHaveLength(0);

    const r = await attempt('EXEC', ids[0]!, { attended: false, reasonCode: 'NO_ANSWER', remarks: 'Rang twice', expectedAttemptCount: 0 }, [[M4A, 'note.m4a']]);
    expect(r.status).toBe(201);
    expect(r.body.data.contact).toMatchObject({ status: 'ON_HOLD', locked: true, canRetry: true, attemptCount: 1, latestHoldReason: { code: 'NO_ANSWER', label: 'Shop owner did not attend the call' } });
    expect(r.body.data.contact.heldAt).toBeTruthy();
    expect(r.body.data.history[0].voice).toHaveLength(1);
    expect(JSON.stringify(r.body.data)).not.toMatch(/"key"|storage/); // no storage key or link
    expect((await start('EXEC', ids[0]!)).body.error.code).toBe('SHOP_CONTACT_VERIFICATION_REQUIRED');
    const list = (await api().get('/api/v1/recce/shops').set(as('EXEC'))).body.data;
    expect(list.find((x: { siteId: string }) => x.siteId === ids[0]!).contact.status).toBe('ON_HOLD');
    // Shops 2 and 3 are not affected.
    expect((await attempt('EXEC', ids[1]!, { attended: true, expectedAttemptCount: 0 })).status).toBe(201);
    expect((await start('EXEC', ids[1]!)).status).toBe(200);
    expect((await contactOf('EXEC', ids[2]!)).contact.status).toBe('CONTACT_PENDING');
    // Other with a voice note only is accepted.
    expect((await attempt('EXEC', ids[2]!, { attended: false, reasonCode: 'OTHER', expectedAttemptCount: 0 }, [[M4A, 'why.m4a']])).status).toBe(201);
  });

  it('retry: another No adds a new attempt, Yes later unlocks; every attempt stays in order', async () => {
    const { ids } = await makeShops(1, 'IN_HOUSE');
    await attempt('EXEC', ids[0]!, { attended: false, reasonCode: 'NO_ANSWER', expectedAttemptCount: 0 });
    // A stale screen (still thinks 0 attempts) is refused and changes nothing.
    const stale = await attempt('EXEC', ids[0]!, { attended: true, expectedAttemptCount: 0 });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('STALE_CONTACT_STATE');
    const second = await attempt('EXEC', ids[0]!, { attended: false, reasonCode: 'OWNER_NOT_AVAILABLE', remarks: 'Out of town', expectedAttemptCount: 1 });
    expect(second.body.data.contact).toMatchObject({ status: 'ON_HOLD', attemptCount: 2, latestHoldReason: { code: 'OWNER_NOT_AVAILABLE' } });
    const yes = await attempt('EXEC', ids[0]!, { attended: true, expectedAttemptCount: 2 });
    expect(yes.body.data.contact).toMatchObject({ status: 'CONTACT_CONFIRMED', locked: false, attemptCount: 3, latestHoldReason: null });
    const h = (await contactOf('EXEC', ids[0]!)).history;
    expect(h.map((a: { attemptNo: number; previousStatus: string; newStatus: string }) => [a.attemptNo, a.previousStatus, a.newStatus])).toEqual([
      [1, 'CONTACT_PENDING', 'ON_HOLD'], [2, 'ON_HOLD', 'ON_HOLD'], [3, 'ON_HOLD', 'CONTACT_CONFIRMED'],
    ]);
    expect(h[1]).toMatchObject({ reasonLabel: 'Shop owner not available', remarks: 'Out of town' });
    expect((await start('EXEC', ids[0]!)).status).toBe(200);
  });

  it('a repeated request (same key) is answered once; the key cannot be reused for another shop', async () => {
    const { ids } = await makeShops(2, 'IN_HOUSE');
    const k = key();
    const a = await attempt('EXEC', ids[0]!, { attended: false, reasonCode: 'SHOP_CLOSED', expectedAttemptCount: 0, idempotencyKey: k });
    const b = await attempt('EXEC', ids[0]!, { attended: false, reasonCode: 'SHOP_CLOSED', expectedAttemptCount: 0, idempotencyKey: k });
    expect(a.status).toBe(201);
    expect(b.status).toBe(200);
    expect(b.body.data.replayed).toBe(true);
    expect((await contactOf('EXEC', ids[0]!)).history).toHaveLength(1);
    expect((await attempt('EXEC', ids[1]!, { attended: true, expectedAttemptCount: 0, idempotencyKey: k })).status).toBe(409);
  });

  it('two attempts at the same moment: exactly one is recorded', async () => {
    const { ids } = await makeShops(1, 'IN_HOUSE');
    const res = await Promise.all([
      attempt('EXEC', ids[0]!, { attended: false, reasonCode: 'NO_ANSWER', expectedAttemptCount: 0 }),
      attempt('EXEC', ids[0]!, { attended: true, expectedAttemptCount: 0 }),
      attempt('EXEC', ids[0]!, { attended: false, reasonCode: 'UNREACHABLE', expectedAttemptCount: 0 }),
    ]);
    expect(res.filter((r) => r.status === 201)).toHaveLength(1);
    expect(res.filter((r) => r.status === 409)).toHaveLength(2);
    const c = await contactOf('EXEC', ids[0]!);
    expect(c.history).toHaveLength(1);
    expect(c.contact.attemptCount).toBe(1);
    expect(c.contact.status).toBe(c.history[0].newStatus);
  });

  it('invalid voice files are refused and nothing is recorded', async () => {
    const { ids } = await makeShops(1, 'IN_HOUSE');
    const fake = await attempt('EXEC', ids[0]!, { attended: false, reasonCode: 'NO_ANSWER', expectedAttemptCount: 0 }, [[EXE, 'note.m4a']]);
    expect(fake.status).toBeGreaterThanOrEqual(400);
    expect(fake.status).toBeLessThan(500);
    expect((await attempt('EXEC', ids[0]!, { attended: false, reasonCode: 'NO_ANSWER', expectedAttemptCount: 0 }, [[M4A, 'note.exe']])).status).toBe(400);
    const wrongField = await api().post(`/api/v1/recce/shops/${ids[0]!}/contact-attempts`).set(as('EXEC')).field('meta', JSON.stringify({ idempotencyKey: key(), attended: false, reasonCode: 'NO_ANSWER', expectedAttemptCount: 0 })).attach('file', PNG, 'a.png');
    expect(wrongField.status).toBe(400);
    expect((await contactOf('EXEC', ids[0]!)).history).toHaveLength(0);
  });
});

describe('shop contact verification: vendors, reassignment, security', () => {
  it('a vendor login verifies its own vendor shops; nobody reaches another person\'s shop', async () => {
    const { User } = await import('../src/modules/users/user.model');
    await User.updateOne({ _id: uid.VEND }, { vendorId: vendor.A });
    const v = await makeShops(1, 'VENDOR');
    const mine = await makeShops(1, 'IN_HOUSE');
    const r = await attempt('VEND', v.ids[0]!, { attended: false, reasonCode: 'WRONG_NUMBER', expectedAttemptCount: 0 }, [[M4A, 'v.m4a']]);
    expect(r.status).toBe(201);
    expect(r.body.data.history[0].userType).toBe('VENDOR');
    expect((await api().get(`/api/v1/recce/shops/${v.ids[0]!}/contact`).set(as('EXEC'))).status).toBe(404);
    expect((await api().get(`/api/v1/recce/shops/${mine.ids[0]!}/contact`).set(as('VEND'))).status).toBe(404);
    expect((await attempt('VEND', mine.ids[0]!, { attended: true, expectedAttemptCount: 0 })).status).toBe(404);
    expect((await attempt('EXEC2', mine.ids[0]!, { attended: true, expectedAttemptCount: 0 })).status).toBe(404);
    for (const u of ['OPS', 'CS', 'FIN', 'BD']) expect((await attempt(u, mine.ids[0]!, { attended: true, expectedAttemptCount: 0 })).status).toBe(403);
    expect((await api().get(`/api/v1/recce/shops/${mine.ids[0]!}/contact`)).status).toBe(401);
    // Vendors still never reach money endpoints.
    expect((await api().get('/api/v1/recce/inhouse/suspense/excess').set(as('VEND'))).status).toBe(403);
    // Own voice note plays; another login's voice is not reachable.
    const voiceId = r.body.data.history[0].voice[0].id;
    const attemptId = r.body.data.history[0].id;
    const play = await api().get(`/api/v1/recce/shops/${v.ids[0]!}/contact-attempts/${attemptId}/voice/${voiceId}`).set(as('VEND'));
    expect(play.status).toBe(200);
    expect(play.headers['cache-control']).toContain('no-store');
    expect((await api().get(`/api/v1/recce/shops/${v.ids[0]!}/contact-attempts/${attemptId}/voice/${voiceId}`).set(as('EXEC'))).status).toBe(404);
    expect((await api().get(`/api/v1/recce/shops/${mine.ids[0]!}/contact-attempts/${attemptId}/voice/${voiceId}`).set(as('EXEC'))).status).toBe(404);
  });

  it('a shop given to another person starts again from CONTACT_PENDING for them; the history is kept', async () => {
    const { ids } = await makeShops(1, 'IN_HOUSE');
    await attempt('EXEC', ids[0]!, { attended: true, expectedAttemptCount: 0 });
    const { Site } = await import('../src/modules/sites/site.model');
    await Site.updateOne({ _id: ids[0]! }, { assignedTo: uid.EXEC2 });
    const c = await contactOf('EXEC2', ids[0]!);
    expect(c.contact).toMatchObject({ status: 'CONTACT_PENDING', locked: true, attemptCount: 1 });
    expect(c.history).toHaveLength(1);
    expect((await start('EXEC2', ids[0]!)).body.error.code).toBe('SHOP_CONTACT_VERIFICATION_REQUIRED');
    expect((await contactOf('EXEC', ids[0]!))).toBeUndefined(); // 404 for the earlier assignee
    expect((await attempt('EXEC2', ids[0]!, { attended: true, expectedAttemptCount: 1 })).body.data.contact.status).toBe('CONTACT_CONFIRMED');
    expect((await start('EXEC2', ids[0]!)).status).toBe(200);
  });

  it('Recce Operations and Client Servicing read the details (own projects), get notified once per attempt; others are refused', async () => {
    const { ids, projectId } = await makeShops(2, 'IN_HOUSE');
    const { Project } = await import('../src/modules/projects/project.model');
    await Project.updateOne({ _id: projectId }, { createdBy: uid.CS }); // this CS person's project
    const other = await makeShops(1, 'IN_HOUSE');
    const holdBefore = await notes('OPS', 'Shop placed on hold');
    const k = key();
    await attempt('EXEC', ids[0]!, { attended: false, reasonCode: 'OWNER_NOT_AVAILABLE', remarks: 'Come on Monday', expectedAttemptCount: 0, idempotencyKey: k }, [[M4A, 'n.m4a']]);
    await attempt('EXEC', ids[0]!, { attended: false, reasonCode: 'OWNER_NOT_AVAILABLE', remarks: 'Come on Monday', expectedAttemptCount: 0, idempotencyKey: k }, [[M4A, 'n.m4a']]); // retry
    expect(await notes('OPS', 'Shop placed on hold')).toBe(holdBefore + 1);
    expect(await notes('CS', 'Shop placed on hold')).toBeGreaterThanOrEqual(1);
    expect(await notes('EXEC', 'Shop placed on hold')).toBe(0); // never the person who did it
    await attempt('EXEC', ids[0]!, { attended: false, reasonCode: 'NO_ANSWER', expectedAttemptCount: 1 });
    expect(await notes('OPS', 'Shop still on hold')).toBeGreaterThanOrEqual(1);
    await attempt('EXEC', ids[0]!, { attended: true, expectedAttemptCount: 2 });
    expect(await notes('OPS', 'Held shop contact confirmed')).toBeGreaterThanOrEqual(1);
    const confirmedBefore = await notes('OPS', 'Held shop contact confirmed');
    await attempt('EXEC', ids[1]!, { attended: true, expectedAttemptCount: 0 }); // a first-call confirmation is routine
    expect(await notes('OPS', 'Held shop contact confirmed')).toBe(confirmedBefore);

    for (const u of ['OPS', 'CS', 'COORD', 'ADMIN']) {
      const r = await api().get(`/api/v1/recce-review/shops/${ids[0]!}/contact`).set(as(u));
      expect(r.status).toBe(200);
      expect(r.body.data).toMatchObject({ project: { id: projectId }, shop: { id: ids[0]! }, assigned: { name: 'EXEC', userType: 'IN_HOUSE' }, contact: { status: 'CONTACT_CONFIRMED', attemptCount: 3 } });
      expect(r.body.data.history[0]).toMatchObject({ reasonCode: 'OWNER_NOT_AVAILABLE', remarks: 'Come on Monday', by: 'EXEC' });
    }
    const h0 = (await api().get(`/api/v1/recce-review/shops/${ids[0]!}/contact`).set(as('OPS'))).body.data.history[0];
    const voiceUrl = `/api/v1/recce-review/shops/${ids[0]!}/contact-attempts/${h0.id}/voice/${h0.voice[0].id}`;
    expect((await api().get(voiceUrl).set(as('OPS'))).status).toBe(200);
    expect((await api().get(voiceUrl).set(as('CS'))).status).toBe(200);
    for (const u of ['VEND', 'EXEC', 'FIN', 'BD']) {
      expect((await api().get(`/api/v1/recce-review/shops/${ids[0]!}/contact`).set(as(u))).status).toBe(403);
      expect((await api().get(voiceUrl).set(as(u))).status).toBe(403);
    }
    // CS sees only their own projects (same rule as Recce Review).
    expect((await api().get(`/api/v1/recce-review/shops/${other.ids[0]!}/contact`).set(as('CS'))).status).toBe(404);
    // Wrong attempt / shop pairing is refused.
    expect((await api().get(`/api/v1/recce-review/shops/${ids[1]!}/contact-attempts/${h0.id}/voice/${h0.voice[0].id}`).set(as('OPS'))).status).toBe(404);

    // Recce Tracking shop rows carry the contact state.
    const rows = (await api().get(`/api/v1/recce-review/tracking/projects/${projectId}/shops`).set(as('OPS'))).body.data.items;
    expect(rows.find((x: { siteId: string }) => x.siteId === ids[0]!).contact).toMatchObject({ status: 'CONTACT_CONFIRMED', attemptCount: 3 });
  });
});
