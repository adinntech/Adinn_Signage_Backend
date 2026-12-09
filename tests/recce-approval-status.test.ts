import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import type { Express } from 'express';

/**
 * Reported 2026-12-09: after the reviewers approved, the phone kept saying "Under review". The backend aggregation is proven here against a
 * real database: partial approval never completes a shop, the final approval does (status APPROVED, 100 %), a completed shop is read only,
 * the recce person cannot approve, and an incomplete shop cannot be submitted through the API (the button state is not the only guard).
 */
let mongod: MongoMemoryServer;
let app: Express;
let disconnectDb: () => Promise<unknown>;
let root: string;
let tokens = { va: '', ops: '', cs: '' };
let siteId = '';
let site2Id = '';
let emptySiteId = '';
let subId = '';
const api = () => request(app);
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
let n = 0;
const png = () => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(`as-${++n}-${Math.random()}`)]);
const meta = (category: string, unitKey: string) => JSON.stringify([{ category, mediaKey: 'b1', unitKey, capturedAt: new Date().toISOString(), lat: 9.9, lng: 78.1, width: 1600, height: 1200, clientId: `cid-${Math.random().toString(36).slice(2)}-${n}` }]);
const line = () => ({ key: 'b1', name: 'GSB SINGLE', mediaType: 'GSB', seq: 1, mediaCode: 'GSB', quantity: 2, sided: 'SINGLE', unit: 'FT', width: 6, height: 4, installationType: 'wall_mount', units: ['b1-u1', 'b1-u2'].map((k, i) => ({ key: k, unitNo: i + 1, width: 6, height: 4, unit: 'FT', installationType: 'wall_mount', answers: [] })) });
const rect = (uk: string) => JSON.stringify([{ id: 'r1', type: 'rectangle', x: 1, y: 2, w: 50, h: 30, color: 4294901760, itemId: uk }]);
const detail = async (s = siteId) => (await api().get(`/api/v1/recce/shops/${s}`).set(auth(tokens.va))).body.data;
const row = async (s: string) => ((await api().get('/api/v1/recce/shops').set(auth(tokens.va))).body.data as { siteId: string; status: string }[]).find((r) => r.siteId === s)!;
const approve = (t: string, unitKey: string, version = 1) => api().post(`/api/v1/recce-review/submissions/${subId}/units/decision`).set(auth(t)).send({ decision: 'APPROVE', units: [{ boardKey: 'b1', unitKey, versionNo: version }], comment: 'ok', checklist: ['correct_shop', 'shop_front', 'board_area', 'angles', 'measurements', 'media_type', 'quantity', 'quality', 'client_req'].map((key) => ({ key, passed: true })) });

async function submitShop(site: string, key: string) {
  expect((await api().put(`/api/v1/recce/shops/${site}/draft`).set(auth(tokens.va)).send({ mediaItems: [line()] })).status).toBe(200);
  for (const uk of ['b1-u1', 'b1-u2']) {
    expect((await api().post(`/api/v1/recce/shops/${site}/photos`).set(auth(tokens.va)).attach('photos', png(), 'p.png').field('meta', meta('NAME_BOARD', uk))).status).toBe(201);
    const up = await api().post(`/api/v1/recce/shops/${site}/photos`).set(auth(tokens.va)).attach('photos', png(), 'p.png').field('meta', meta('SHOP_FRONT', uk));
    const p = (up.body.data.photos as { id: string; unitKey: string | null; category: string }[]).find((x) => x.category === 'SHOP_FRONT' && x.unitKey === uk)!;
    expect((await api().put(`/api/v1/recce/shops/${site}/photos/${p.id}/annotation`).set(auth(tokens.va)).attach('edited', png(), 'm.png').field('annotations', rect(uk))).status).toBe(200);
  }
  await api().put(`/api/v1/recce/shops/${site}/draft`).set(auth(tokens.va)).send({ installation: { ladderRequired: 'NO', scaffoldingRequired: 'NO', craneRequired: 'NO', hydraRequired: 'NO', manualInstallationPossible: 'YES' } }).expect(200);
  const r = await api().post(`/api/v1/recce/shops/${site}/submit`).set(auth(tokens.va)).send({ idempotencyKey: key });
  expect(r.status, JSON.stringify(r.body.error)).toBe(200);
}

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'recce-as-'));
  process.env.NODE_ENV = 'test';
  process.env.MONGODB_URI = mongod.getUri();
  process.env.JWT_ACCESS_SECRET = 'test-secret-test-secret-test-secret-123';
  process.env.STORAGE_TYPE = 'local';
  process.env.LOCAL_UPLOAD_PATH = root;
  const db = await import('../src/config/db');
  disconnectDb = db.disconnectDb;
  await db.connectDb();
  const { hashPassword } = await import('../src/modules/auth/auth.service');
  const { User } = await import('../src/modules/users/user.model');
  const { Vendor } = await import('../src/modules/vendors/vendor.model');
  const { Client } = await import('../src/modules/clients/client.model');
  const { Project } = await import('../src/modules/projects/project.model');
  const { Site } = await import('../src/modules/sites/site.model');
  app = (await import('../src/app')).createApp();
  const kyc = { pan: true, gst: true, bank: true, address: true };
  const va = await Vendor.create({ code: 'VND-AS', name: 'VND-AS', nameKey: 'VND-AS', type: 'ORGANIZATION', mobile: '9000000071', status: 'ACTIVE', kyc });
  const pw = await hashPassword('Passw0rd!x');
  const ops = await User.create({ name: 'OPS', email: 'ops-a@t.com', role: 'OPERATIONS', passwordHash: pw });
  const cs = await User.create({ name: 'CS Rev', email: 'cs-a@t.com', role: 'CLIENT_SERVICING', passwordHash: pw });
  await User.create({ name: 'VA', email: 'va-a@t.com', role: 'VENDOR', vendorId: va._id, passwordHash: pw });
  const login = async (email: string) => (await api().post('/api/v1/auth/login').send({ email, password: 'Passw0rd!x' })).body.data.accessToken as string;
  tokens = { va: await login('va-a@t.com'), ops: await login('ops-a@t.com'), cs: await login('cs-a@t.com') };
  const client = await Client.create({ name: 'Novateur', code: 'NV' });
  const project = await Project.create({ code: 'P-AS', name: 'Approval', client: client._id, status: 'IN_PROGRESS', assignedTo: ops._id, createdBy: cs._id as never, requirementType: 'SHOP_DETAILS' });
  const mk = async (seq: number) => String((await Site.create({ project: project._id, seq, siteCode: `P-AS-S${seq}`, scenario: 'MEASUREMENT_REQUIRED', shopName: `Shop ${seq}`, boardType: 'GSB Single Side', quantity: 2, district: 'Madurai', lat: 9.9, lng: 78.1, channel: 'VENDOR', vendor: va._id }))._id);
  siteId = await mk(1);
  site2Id = await mk(2); // same project, must keep its own status
  emptySiteId = await mk(3);
  await submitShop(siteId, 'as-key-0001');
  await submitShop(site2Id, 'as-key-0002');
  const { RecceSubmission } = await import('../src/modules/recce-review/recceReview.model');
  subId = String((await RecceSubmission.findOne({ site: siteId }).select('_id').lean())!._id);
});
afterAll(async () => {
  await disconnectDb();
  await mongod.stop();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('approval -> status the phone shows', () => {
  it('after submit the shop is under review, not completed', async () => {
    expect((await row(siteId)).status).toBe('SUBMITTED');
    expect((await detail()).editable).toBe(false);
  });

  it('one board approved: the shop is NOT completed (partial approval); the other shop is untouched', async () => {
    const a1 = await approve(tokens.ops, 'SS-01');
    expect(a1.status, JSON.stringify(a1.body.error)).toBe(200);
    const r = await row(siteId);
    expect(r.status).not.toBe('APPROVED');
    expect(['SUBMITTED', 'UNDER_REVIEW']).toContain(r.status);
    expect((await row(site2Id)).status).toBe('SUBMITTED');
  });

  it('the recce person cannot approve or complete anything', async () => {
    expect((await approve(tokens.va, 'SS-02')).status).toBeGreaterThanOrEqual(403);
    expect((await row(siteId)).status).not.toBe('APPROVED');
  });

  it('every board approved: the shop is APPROVED (the phone shows Completed), 100 %, read only', async () => {
    const a2 = await approve(tokens.cs, 'SS-02');
    expect(a2.status, JSON.stringify(a2.body.error)).toBe(200);
    const r = await row(siteId);
    expect(r.status).toBe('APPROVED');
    const d = await detail();
    expect(d.status).toBe('APPROVED');
    expect(d.editable).toBe(false);
    expect(d.progress.percent).toBe(100);
    expect(d.correction).toBeNull();
    expect((await api().put(`/api/v1/recce/shops/${siteId}/draft`).set(auth(tokens.va)).send({ notes: 'x' })).status).toBe(409);
    expect((await api().post(`/api/v1/recce/shops/${siteId}/submit`).set(auth(tokens.va)).send({ idempotencyKey: 'as-key-again' })).status).toBeGreaterThanOrEqual(400);
    expect((await row(site2Id)).status).toBe('SUBMITTED'); // independent shop statuses
  });

  it('the dashboard counts the approved shop (same backend status)', async () => {
    const dash = (await api().get('/api/v1/recce/dashboard').set(auth(tokens.va))).body.data;
    expect(JSON.stringify(dash)).toMatch(/approved/i);
    const list = await api().get('/api/v1/recce/shops').set(auth(tokens.va));
    expect(list.body.meta.summary.APPROVED).toBe(1);
  });
});

describe('incomplete shop cannot be submitted through the API', () => {
  it('no boards / no photos: rejected, shop stays in progress', async () => {
    const r = await api().post(`/api/v1/recce/shops/${emptySiteId}/submit`).set(auth(tokens.va)).send({ idempotencyKey: 'as-key-empty' });
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(r.status).toBeLessThan(500);
    const d = await detail(emptySiteId);
    expect(['NOT_STARTED', 'IN_PROGRESS', 'DRAFT']).toContain(d.rawStatus === 'NOT_STARTED' ? 'NOT_STARTED' : d.status);
  });

  it('a board without its own photo and marking is rejected (second board missing)', async () => {
    expect((await api().put(`/api/v1/recce/shops/${emptySiteId}/draft`).set(auth(tokens.va)).send({ mediaItems: [line()] })).status).toBe(200);
    expect((await api().post(`/api/v1/recce/shops/${emptySiteId}/photos`).set(auth(tokens.va)).attach('photos', png(), 'p.png').field('meta', meta('SHOP_FRONT', 'b1-u1'))).status).toBe(201);
    const r = await api().post(`/api/v1/recce/shops/${emptySiteId}/submit`).set(auth(tokens.va)).send({ idempotencyKey: 'as-key-half' });
    expect(r.status).toBe(422);
    expect((await detail(emptySiteId)).editable).toBe(true);
  });
});
