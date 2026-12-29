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


const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);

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
async function setStatus(siteId: string, assignee: string, status: string, extra: Record<string, unknown> = {}) {
  const { RecceSubmission } = await import('../src/modules/recce-review/recceReview.model');
  const { Site } = await import('../src/modules/sites/site.model');
  const site = await Site.findById(siteId).lean();
  await RecceSubmission.updateOne({ site: siteId }, { $set: { project: site!.project, site: siteId, assignee: uid[assignee], channel: site!.channel, status, ...extra } }, { upsert: true });
}

describe('project Start / End / Complete & End', () => {
  it('shops are read-only until Start; reads still work; Start, edit, End, read-only again', async () => {
    const p = await makeProject(2, 'IN_HOUSE');
    const before = await life('EXEC', p.projectId);
    expect(before.status).toBe(200);
    expect(before.body.data).toMatchObject({ lifecycle: 'ACTIVE', sessionState: 'NOT_STARTED', canStart: true, canEnd: false, bottomAction: null, editable: false });
    expect((await api().get(`/api/v1/recce/shops/${p.ids[0]}`).set(as('EXEC'))).body.data).toMatchObject({ editable: false, session: { active: false, reason: 'PROJECT_NOT_STARTED' } });
    const blocked = await draft('EXEC', p.ids[0]!);
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe('PROJECT_NOT_STARTED');
    expect((await api().post(`/api/v1/recce/shops/${p.ids[0]}/start`).set(as('EXEC'))).status).toBe(409);
    expect((await api().get('/api/v1/recce/shops').set(as('EXEC')).query({ projectId: p.projectId })).status).toBe(200);

    const s = await start('EXEC', p.projectId);
    expect(s.status).toBe(200);
    expect(s.body.data).toMatchObject({ sessionState: 'IN_PROGRESS', canStart: false, canEnd: true, bottomAction: 'END', editable: true });
    expect((await draft('EXEC', p.ids[0]!)).status).toBe(200);

    const e = await end('EXEC', p.projectId);
    expect(e.body.data).toMatchObject({ lifecycle: 'ACTIVE', sessionState: 'ENDED', canStart: true, editable: false });
    expect((await draft('EXEC', p.ids[0]!)).status).toBe(409);
    expect((await start('EXEC', p.projectId)).body.data.sessionState).toBe('IN_PROGRESS'); // second cycle
    const { ProjectWorkSession } = await import('../src/modules/project-lifecycle/lifecycle.model');
    const sessions = await ProjectWorkSession.find({ project: p.projectId, assignee: uid.EXEC }).sort({ startedAt: 1 }).lean();
    expect(sessions).toHaveLength(2);
    expect(sessions[0]!.endedAt).toBeTruthy();
    expect(sessions[0]!.startGps).toMatchObject({ lat: 9.9, lng: 78.1, accuracy: 12 });
  });

  it('End accepts an optional endSource for audit; omitted works; unknown value and other people are refused', async () => {
    const { ProjectWorkSession } = await import('../src/modules/project-lifecycle/lifecycle.model');
    const post = (u: string, p: string, body: Record<string, unknown>) => api().post(`/api/v1/recce/projects/${p}/lifecycle/end`).set(as(u)).send(body);
    const a = await makeProject(1, 'IN_HOUSE');
    await start('EXEC', a.projectId);
    expect((await post('EXEC', a.projectId, { idempotencyKey: k(), gps: GPS, endSource: 'BOGUS' })).status).toBe(422);
    expect((await post('EXEC2', a.projectId, { idempotencyKey: k(), gps: GPS, endSource: 'END_LOGOUT' })).status).toBeGreaterThanOrEqual(400);
    expect((await post('EXEC', a.projectId, { idempotencyKey: k(), gps: GPS, endSource: 'END_LOGOUT' })).status).toBe(200);
    expect((await ProjectWorkSession.findOne({ project: a.projectId, assignee: uid.EXEC }).lean())!.endRequestSource).toBe('END_LOGOUT');
    const b = await makeProject(1, 'IN_HOUSE');
    await start('EXEC', b.projectId);
    expect((await end('EXEC', b.projectId)).status).toBe(200);
    expect((await ProjectWorkSession.findOne({ project: b.projectId, assignee: uid.EXEC }).lean())!.endRequestSource ?? null).toBeNull();
  });

  it('Start needs a valid GPS fix; accuracy worse than 50 m is kept as UNVERIFIED', async () => {
    const p = await makeProject(1, 'IN_HOUSE');
    expect((await start('EXEC', p.projectId, { idempotencyKey: k() })).status).toBe(422);
    expect((await start('EXEC', p.projectId, { idempotencyKey: k(), gps: { lat: 95, lng: 78, accuracy: 5 } })).status).toBe(422);
    expect((await start('EXEC', p.projectId, { idempotencyKey: k(), gps: { lat: 0, lng: 0, accuracy: 5 } })).status).toBe(422);
    expect((await life('EXEC', p.projectId)).body.data.sessionState).toBe('NOT_STARTED');
    const r = await start('EXEC', p.projectId, { idempotencyKey: k(), gps: { ...GPS, accuracy: 80 } });
    expect(r.status).toBe(200);
    expect(r.body.data.activeSession.startFlags).toEqual(['UNVERIFIED']);
  });

  it('duplicate and concurrent Start / End make one session; End without Start is refused', async () => {
    const p = await makeProject(1, 'IN_HOUSE');
    expect((await end('EXEC', p.projectId)).body.error.code).toBe('NO_ACTIVE_SESSION');
    const key = k();
    const both = await Promise.all([start('EXEC', p.projectId, { idempotencyKey: key, gps: GPS }), start('EXEC', p.projectId, { idempotencyKey: key, gps: GPS }), start('EXEC', p.projectId, { idempotencyKey: k(), gps: GPS })]);
    expect(both.map((r) => r.status)).toEqual([200, 200, 200]);
    const { ProjectWorkSession } = await import('../src/modules/project-lifecycle/lifecycle.model');
    expect(await ProjectWorkSession.countDocuments({ project: p.projectId, assignee: uid.EXEC })).toBeLessThanOrEqual(2);
    expect((await ProjectWorkSession.find({ project: p.projectId, endedAt: null }).lean()).length).toBe(1);
    const ek = k();
    const ends = await Promise.all([end('EXEC', p.projectId, ek), end('EXEC', p.projectId, ek)]);
    expect(ends.every((r) => r.status === 200 || r.status === 409)).toBe(true);
    expect((await life('EXEC', p.projectId)).body.data.sessionState).toBe('ENDED');
    expect((await end('EXEC', p.projectId, ek)).status).toBe(200); // the retry of the same End
    const { ProjectLifecycle } = await import('../src/modules/project-lifecycle/lifecycle.model');
    expect(await ProjectLifecycle.countDocuments({ project: p.projectId, assignee: uid.EXEC })).toBe(1);
  });

  it('each person and each project has its own state', async () => {
    const a = await makeProject(1, 'IN_HOUSE', 'EXEC');
    const b = await makeProject(1, 'IN_HOUSE', 'EXEC');
    const { Site } = await import('../src/modules/sites/site.model');
    await Site.create({ project: a.projectId, seq: 9, scenario: 'MEASUREMENT_REQUIRED', siteCode: `LC-X${counter}`, shopName: 'other', channel: 'IN_HOUSE', assignedTo: uid.EXEC2 });
    await start('EXEC', a.projectId);
    expect((await life('EXEC', b.projectId)).body.data.sessionState).toBe('NOT_STARTED');
    expect((await draft('EXEC', b.ids[0]!)).status).toBe(409);
    expect((await life('EXEC2', a.projectId)).body.data.sessionState).toBe('NOT_STARTED'); // another person, same project
    expect((await life('EXEC2', b.projectId)).status).toBe(404); // not their project
    expect((await start('EXEC2', b.projectId)).status).toBe(404);
    expect((await end('EXEC2', a.projectId)).status).toBe(409);
    expect((await life('ADMIN', a.projectId)).status).toBe(403); // field endpoints only
    expect((await api().get(`/api/v1/recce/projects/${a.projectId}/lifecycle`)).status).toBe(401);
  });

  it('Complete & End: only when every shop is submitted, never from the client, never with open rework', async () => {
    const p = await makeProject(2, 'IN_HOUSE');
    await start('EXEC', p.projectId);
    expect((await life('EXEC', p.projectId)).body.data.bottomAction).toBe('END');
    const early = await done('EXEC', p.projectId);
    expect(early.status).toBe(409);
    expect(early.body.error.code).toBe('NOT_ELIGIBLE');
    expect((await api().post(`/api/v1/recce/projects/${p.projectId}/lifecycle/complete-end`).set(as('EXEC')).send({ idempotencyKey: k(), allShopsComplete: true })).status).toBe(422);
    await setStatus(p.ids[0]!, 'EXEC', 'UNDER_REVIEW');
    await setStatus(p.ids[1]!, 'EXEC', 'IN_PROGRESS');
    expect((await life('EXEC', p.projectId)).body.data).toMatchObject({ bottomAction: 'END', counts: { assigned: 2, submitted: 1, pending: 1 } });
    await setStatus(p.ids[1]!, 'EXEC', 'SUBMITTED', { photos: [{ category: 'SHOP_FRONT', state: 'DRAFT', original: { fileId: new Types.ObjectId(), key: 'k', storage: 'local', name: 'n', size: 1, mimeType: 'image/jpeg', kind: 'image' }, uploadedBy: uid.EXEC }] });
    expect((await done('EXEC', p.projectId)).status).toBe(409); // a draft photo is still pending
    await setStatus(p.ids[1]!, 'EXEC', 'SUBMITTED', { photos: [] });
    expect((await life('EXEC', p.projectId)).body.data.bottomAction).toBe('COMPLETE_END');
    const ok = await done('EXEC', p.projectId);
    expect(ok.status).toBe(200);
    expect(ok.body.data).toMatchObject({ lifecycle: 'COMPLETED', sessionState: 'ENDED', canStart: false, editable: false });
    expect(ok.body.data.completedAt).toBeTruthy();
    expect((await start('EXEC', p.projectId)).body.error.code).toBe('PROJECT_COMPLETED');
    expect((await draft('EXEC', p.ids[0]!)).body.error.code).toBe('PROJECT_COMPLETED');
  });

  it('completion lock: a plain End cannot bypass Complete & End; Start stays locked until rework or a new shop, then locks again', async () => {
    const p = await makeProject(2, 'IN_HOUSE');
    await start('EXEC', p.projectId);
    await setStatus(p.ids[0]!, 'EXEC', 'SUBMITTED');
    await setStatus(p.ids[1]!, 'EXEC', 'APPROVED'); // reviewer approval is not needed, but it also qualifies
    expect((await life('EXEC', p.projectId)).body.data).toMatchObject({ bottomAction: 'COMPLETE_END', canEnd: false, canCompleteEnd: true });
    const plain = await end('EXEC', p.projectId);
    expect(plain.status).toBe(409);
    expect(plain.body.error.code).toBe('COMPLETE_END_REQUIRED');
    expect((await life('EXEC', p.projectId)).body.data.sessionState).toBe('IN_PROGRESS'); // nothing changed
    const key = k();
    const twice = await Promise.all([done('EXEC', p.projectId, key), done('EXEC', p.projectId, key)]);
    expect(twice.some((r) => r.status === 200)).toBe(true);
    expect((await done('EXEC', p.projectId, key)).status).toBe(200); // the retry of the same Complete & End
    const { ProjectWorkSession, ProjectLifecycle } = await import('../src/modules/project-lifecycle/lifecycle.model');
    expect(await ProjectWorkSession.countDocuments({ project: p.projectId, assignee: uid.EXEC, endKind: 'COMPLETE_END' })).toBe(1);
    // refresh, a new token (logout/login or another phone) and a stale client all see the same server state
    for (let i = 0; i < 2; i++) expect((await life('EXEC', p.projectId)).body.data).toMatchObject({ lifecycle: 'COMPLETED', canStart: false });
    const relogin = (await api().post('/api/v1/auth/login').send({ email: 'exec@t.com', password: 'Passw0rd!x' })).body.data.accessToken;
    const direct = await api().post(`/api/v1/recce/projects/${p.projectId}/lifecycle/start`).set({ Authorization: `Bearer ${relogin}` }).send({ idempotencyKey: k(), gps: GPS, deviceId: 'another-phone' });
    expect(direct.body.error.code).toBe('PROJECT_COMPLETED');
    expect((await Promise.all([start('EXEC', p.projectId), start('EXEC', p.projectId)])).every((r) => r.body.error?.code === 'PROJECT_COMPLETED')).toBe(true);
    // removing a shop from the person, or a reviewer status change that keeps it submitted, does not reopen it
    const { Site } = await import('../src/modules/sites/site.model');
    await Site.updateOne({ _id: p.ids[1] }, { $set: { assignedTo: uid.EXEC2 } });
    await setStatus(p.ids[0]!, 'EXEC', 'UNDER_REVIEW');
    expect((await life('EXEC', p.projectId)).body.data).toMatchObject({ lifecycle: 'COMPLETED', canStart: false });
    // rework reopens Start; after the corrected shop is submitted again, Complete & End locks it again
    await setStatus(p.ids[0]!, 'EXEC', 'REWORK_REQUIRED');
    expect((await life('EXEC', p.projectId)).body.data).toMatchObject({ lifecycle: 'REWORK_REQUIRED', canStart: true });
    await start('EXEC', p.projectId);
    await setStatus(p.ids[0]!, 'EXEC', 'SUBMITTED');
    expect((await end('EXEC', p.projectId)).body.error.code).toBe('COMPLETE_END_REQUIRED');
    expect((await done('EXEC', p.projectId)).body.data).toMatchObject({ lifecycle: 'COMPLETED', canStart: false });
    // a newly assigned shop reopens it; the earlier submitted shop stays read-only (shop editing is checked by the recce rules)
    await Site.create({ project: p.projectId, seq: 8, scenario: 'MEASUREMENT_REQUIRED', siteCode: `LC-L${counter}`, shopName: 'added', channel: 'IN_HOUSE', assignedTo: uid.EXEC });
    expect((await life('EXEC', p.projectId)).body.data).toMatchObject({ lifecycle: 'ACTIVE', canStart: true });
    const rec = await ProjectLifecycle.findOne({ project: p.projectId, assignee: uid.EXEC }).lean();
    expect(rec!.transitions.map((t: { kind: string }) => t.kind)).toEqual(expect.arrayContaining(['COMPLETED', 'REOPENED_REWORK', 'REOPENED_NEW_SHOP']));
    expect(await ProjectWorkSession.countDocuments({ project: p.projectId, assignee: uid.EXEC, endKind: 'COMPLETE_END' })).toBe(2); // history kept
  });

  it('legacy: every shop already submitted with no completion record is never marked completed by itself', async () => {
    const p = await makeProject(1, 'IN_HOUSE');
    await setStatus(p.ids[0]!, 'EXEC', 'SUBMITTED');
    const v = await life('EXEC', p.projectId);
    expect(v.body.data).toMatchObject({ lifecycle: 'ACTIVE', sessionState: 'NOT_STARTED', completedAt: null, canStart: true });
    const { ProjectWorkSession } = await import('../src/modules/project-lifecycle/lifecycle.model');
    expect(await ProjectWorkSession.countDocuments({ project: p.projectId })).toBe(0); // no invented session
    await start('EXEC', p.projectId);
    expect((await life('EXEC', p.projectId)).body.data.bottomAction).toBe('COMPLETE_END');
    expect((await done('EXEC', p.projectId)).body.data.lifecycle).toBe('COMPLETED');
  });

  it('a new shop reopens a completed project (Start again); rework flips it to REWORK_REQUIRED', async () => {
    const p = await makeProject(1, 'IN_HOUSE');
    await start('EXEC', p.projectId);
    await setStatus(p.ids[0]!, 'EXEC', 'APPROVED');
    expect((await done('EXEC', p.projectId)).body.data.lifecycle).toBe('COMPLETED');
    const { Site } = await import('../src/modules/sites/site.model');
    await Site.create({ project: p.projectId, seq: 5, scenario: 'MEASUREMENT_REQUIRED', siteCode: `LC-N${counter}`, shopName: 'new', channel: 'IN_HOUSE', assignedTo: uid.EXEC });
    const re = await life('EXEC', p.projectId);
    expect(re.body.data).toMatchObject({ lifecycle: 'ACTIVE', sessionState: 'NOT_STARTED', canStart: true, counts: { assigned: 2 } });
    const { ProjectLifecycle } = await import('../src/modules/project-lifecycle/lifecycle.model');
    expect(await ProjectLifecycle.countDocuments({ project: p.projectId, assignee: uid.EXEC })).toBe(1); // one continuous progress
    // rework on the first shop
    await start('EXEC', p.projectId);
    await setStatus(p.ids[0]!, 'EXEC', 'REWORK_REQUIRED');
    expect((await life('EXEC', p.projectId)).body.data).toMatchObject({ lifecycle: 'REWORK_REQUIRED', sessionState: 'IN_PROGRESS', counts: { rework: 1 } }); // active session is kept
  });

  it('rework after Complete & End shows REWORK_REQUIRED, enables Start and stays read-only until then', async () => {
    const p = await makeProject(1, 'IN_HOUSE');
    await start('EXEC', p.projectId);
    await setStatus(p.ids[0]!, 'EXEC', 'SUBMITTED');
    await done('EXEC', p.projectId);
    await setStatus(p.ids[0]!, 'EXEC', 'REWORK_REQUIRED');
    const v = await life('EXEC', p.projectId);
    expect(v.body.data).toMatchObject({ lifecycle: 'REWORK_REQUIRED', sessionState: 'ENDED', canStart: true, editable: false });
    expect((await draft('EXEC', p.ids[0]!)).status).toBe(409);
    expect((await start('EXEC', p.projectId)).body.data).toMatchObject({ sessionState: 'IN_PROGRESS', lifecycle: 'REWORK_REQUIRED', editable: true });
  });

  it('zero assigned shops: no Start and no Complete & End (in-house); vendor with free company shops may Start but not complete', async () => {
    const p = await makeProject(0, 'VENDOR', 'VEND', 2);
    const { User } = await import('../src/modules/users/user.model');
    await User.updateOne({ _id: uid.VEND }, { vendorId: vendor.A });
    const v = await life('VEND', p.projectId);
    expect(v.body.data).toMatchObject({ canStart: true, counts: { assigned: 0, unclaimed: 2 } });
    await start('VEND', p.projectId);
    expect((await life('VEND', p.projectId)).body.data).toMatchObject({ bottomAction: 'END', canCompleteEnd: false });
    expect((await done('VEND', p.projectId)).status).toBe(409);
    // the first write claims one shop atomically
    expect((await draft('VEND', p.ids[0]!)).status).toBe(200);
    const { Site } = await import('../src/modules/sites/site.model');
    expect(String((await Site.findById(p.ids[0]).lean())!.assignedTo)).toBe(uid.VEND);
    expect((await life('VEND', p.projectId)).body.data.counts).toMatchObject({ assigned: 1, unclaimed: 1 });
    // a shop given to somebody else is never overwritten
    await Site.updateOne({ _id: p.ids[1] }, { $set: { assignedTo: uid.EXEC2 } });
    expect((await draft('VEND', p.ids[1]!)).status).toBe(404);
    expect(String((await Site.findById(p.ids[1]).lean())!.assignedTo)).toBe(uid.EXEC2);
  });

  it('two vendor logins claim the same free shop: exactly one wins', async () => {
    const { User } = await import('../src/modules/users/user.model');
    const { hashPassword } = await import('../src/modules/auth/auth.service');
    const u2 = await User.create({ name: 'VEND2', email: 'vend2@t.com', role: 'VENDOR', vendorId: vendor.A, passwordHash: await hashPassword('Passw0rd!x') });
    uid.VEND2 = String(u2._id);
    tokens.VEND2 = (await api().post('/api/v1/auth/login').send({ email: 'vend2@t.com', password: 'Passw0rd!x' })).body.data.accessToken;
    await User.updateOne({ _id: uid.VEND }, { vendorId: vendor.A });
    const p = await makeProject(0, 'VENDOR', 'VEND', 1);
    await Promise.all([start('VEND', p.projectId), start('VEND2', p.projectId)]);
    const r = await Promise.all([draft('VEND', p.ids[0]!), draft('VEND2', p.ids[0]!)]);
    expect(r.map((x) => x.status).sort()).toEqual([200, 404]);
  });

  it('upload intents: a photo with a server-issued intent may still arrive after End; nothing else', async () => {
    const p = await makeProject(1, 'IN_HOUSE');
    const siteId = p.ids[0]!;
    expect((await api().post(`/api/v1/recce/shops/${siteId}/upload-intents`).set(as('EXEC')).send({ clientIds: ['photo-client-0001'] })).status).toBe(409); // not started
    await start('EXEC', p.projectId);
    expect((await api().post(`/api/v1/recce/shops/${siteId}/upload-intents`).set(as('EXEC')).send({ clientIds: ['photo-client-0001', 'photo-client-0001'] })).status).toBe(200);
    await end('EXEC', p.projectId);
    const up = (clientId: string) => api().post(`/api/v1/recce/shops/${siteId}/photos`).set(as('EXEC')).attach('photos', PNG, { filename: 'a.png', contentType: 'image/png' }).field('meta', JSON.stringify([{ clientId, category: 'SHOP_FRONT', lat: 9.9, lng: 78.1, gpsAccuracy: 10 }]));
    expect((await up('photo-client-0002')).body.error?.code).toBe('PROJECT_NOT_STARTED'); // no intent
    expect((await up('photo-client-0001')).status).toBe(201);
    expect((await up('photo-client-0001')).status).toBeLessThan(300); // the retry of the same photo
    expect((await draft('EXEC', siteId)).status).toBe(409); // everything else stays locked
  });

  it('office view lists each person separately and is read only', async () => {
    const p = await makeProject(1, 'IN_HOUSE', 'EXEC');
    const { Site } = await import('../src/modules/sites/site.model');
    await Site.create({ project: p.projectId, seq: 7, scenario: 'MEASUREMENT_REQUIRED', siteCode: `LC-V${counter}`, shopName: 'second', channel: 'IN_HOUSE', assignedTo: uid.EXEC2 });
    await start('EXEC', p.projectId);
    const r = await api().get(`/api/v1/recce-review/tracking/projects/${p.projectId}/lifecycle`).set(as('OPS'));
    expect(r.status).toBe(200);
    const by = Object.fromEntries(r.body.data.items.map((x: { assignee: { name: string } }) => [x.assignee.name, x]));
    expect(by.EXEC.sessionState).toBe('IN_PROGRESS');
    expect(by.EXEC.sessions[0].startGps).toMatchObject({ lat: 9.9, lng: 78.1 });
    expect(by.EXEC2.sessionState).toBe('NOT_STARTED');
    for (const u of ['EXEC', 'VEND', 'FIN', 'BD']) expect((await api().get(`/api/v1/recce-review/tracking/projects/${p.projectId}/lifecycle`).set(as(u))).status).toBe(403);
    expect((await api().post(`/api/v1/recce-review/tracking/projects/${p.projectId}/lifecycle`).set(as('OPS')).send({})).status).toBe(404); // no mutation on the web side
  });
});
