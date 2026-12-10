import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import type { Express } from 'express';

/**
 * Reported 2026-12-09: a single-board shop is rejected (photo only). The whole shop goes to REWORK_REQUIRED, which used to mean
 * "fully editable": media type, size, quantity and everything else could be changed on the phone and through the API. Now a rework that
 * names its items keeps the shop locked except for exactly those items. Real in-memory MongoDB + the real routes.
 */
let mongod: MongoMemoryServer;
let app: Express;
let disconnectDb: () => Promise<unknown>;
let root: string;
let tokens = { va: '', vb: '', cs: '' };
let siteId = '';
let subId = '';
let firstPhoto = '';
const api = () => request(app);
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
let n = 0;
const png = () => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(`rl-${++n}-${Math.random()}`)]);
const meta = (category: string, replaces?: string) => JSON.stringify([{ category, mediaKey: 'b1', unitKey: 'b1-u1', replaces, capturedAt: new Date().toISOString(), lat: 9.9, lng: 78.1, width: 1600, height: 1200, clientId: `cid-${Math.random().toString(36).slice(2)}-${n}` }]);
const line = (extra: Record<string, unknown> = {}) => ({ key: 'b1', name: 'GSB SINGLE', mediaType: 'GSB', seq: 1, mediaCode: 'GSB', quantity: 1, sided: 'SINGLE', unit: 'FT', width: 6, height: 4, installationType: 'wall_mount', units: [{ key: 'b1-u1', unitNo: 1, width: 6, height: 4, unit: 'FT', installationType: 'wall_mount', answers: [] }], ...extra });
const rect = JSON.stringify([{ id: 'r1', type: 'rectangle', x: 1, y: 2, w: 50, h: 30, color: 4294901760, itemId: 'b1-u1' }]);
const detail = async () => (await api().get(`/api/v1/recce/shops/${siteId}`).set(auth(tokens.va))).body.data;
const draft = (body: Record<string, unknown>, t = tokens.va) => api().put(`/api/v1/recce/shops/${siteId}/draft`).set(auth(t)).send(body);
const reviewDecision = (items: Record<string, unknown>[], version: number) =>
  api().post(`/api/v1/recce-review/submissions/${subId}/units/decision`).set(auth(tokens.cs)).send({ decision: 'REJECT', units: [{ boardKey: 'b1', unitKey: 'SS-01', versionNo: version }], items, comment: 'Please correct' });
const markedPhoto = async (replaces?: string) => {
  const cat = replaces ? 'SHOP_FRONT' : 'SHOP_FRONT';
  const up = await api().post(`/api/v1/recce/shops/${siteId}/photos`).set(auth(tokens.va)).attach('photos', png(), 'p.png').field('meta', meta(cat, replaces));
  expect(up.status, JSON.stringify(up.body)).toBe(201);
  const p = (up.body.data.photos as { id: string; state: string; category: string }[]).filter((x) => x.category === 'SHOP_FRONT' && x.state === 'DRAFT').at(-1)!;
  expect((await api().put(`/api/v1/recce/shops/${siteId}/photos/${p.id}/annotation`).set(auth(tokens.va)).attach('edited', png(), 'm.png').field('annotations', rect)).status).toBe(200);
  return p.id;
};

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'recce-rl-'));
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
  const va = await Vendor.create({ code: 'VND-RA', name: 'VND-RA', nameKey: 'VND-RA', type: 'ORGANIZATION', mobile: '9000000061', status: 'ACTIVE', kyc });
  const vb = await Vendor.create({ code: 'VND-RB', name: 'VND-RB', nameKey: 'VND-RB', type: 'ORGANIZATION', mobile: '9000000062', status: 'ACTIVE', kyc });
  const pw = await hashPassword('Passw0rd!x');
  const ops = await User.create({ name: 'OPS', email: 'ops-r@t.com', role: 'OPERATIONS', passwordHash: pw });
  const cs = await User.create({ name: 'CS Rev', email: 'cs-r@t.com', role: 'CLIENT_SERVICING', passwordHash: pw });
  await User.create({ name: 'VA', email: 'va-r@t.com', role: 'VENDOR', vendorId: va._id, passwordHash: pw });
  await User.create({ name: 'VB', email: 'vb-r@t.com', role: 'VENDOR', vendorId: vb._id, passwordHash: pw });
  const login = async (email: string) => (await api().post('/api/v1/auth/login').send({ email, password: 'Passw0rd!x' })).body.data.accessToken as string;
  tokens = { va: await login('va-r@t.com'), vb: await login('vb-r@t.com'), cs: await login('cs-r@t.com') };
  const client = await Client.create({ name: 'Novateur', code: 'NV' });
  const project = await Project.create({ code: 'P-RL', name: 'Round lock', client: client._id, status: 'IN_PROGRESS', assignedTo: ops._id, createdBy: cs._id as never, requirementType: 'SHOP_DETAILS' });
  siteId = String((await Site.create({ project: project._id, seq: 1, siteCode: 'P-RL-S1', scenario: 'MEASUREMENT_REQUIRED', shopName: 'Single Board Shop', boardType: 'GSB Single Side', quantity: 1, district: 'Madurai', lat: 9.9, lng: 78.1, channel: 'VENDOR', vendor: va._id }))._id);
  // Normal recce, untouched by the lock: start, draft, photos, submit V1.
  expect((await draft({ mediaItems: [line()] })).status).toBe(200);
  expect((await api().post(`/api/v1/recce/shops/${siteId}/photos`).set(auth(tokens.va)).attach('photos', png(), 'p.png').field('meta', JSON.stringify([{ category: 'NAME_BOARD', mediaKey: 'b1', unitKey: 'b1-u1', capturedAt: new Date().toISOString(), lat: 9.9, lng: 78.1, width: 1600, height: 1200, clientId: `cid-nb-${n}-aaaa` }]))).status).toBe(201);
  firstPhoto = await markedPhoto();
  await draft({ installation: { ladderRequired: 'NO', scaffoldingRequired: 'NO', craneRequired: 'NO', hydraRequired: 'NO', manualInstallationPossible: 'YES' } }).expect(200);
  const r = await api().post(`/api/v1/recce/shops/${siteId}/submit`).set(auth(tokens.va)).send({ idempotencyKey: 'rl-key-0001' });
  expect(r.status, JSON.stringify(r.body.error)).toBe(200);
  const { RecceSubmission } = await import('../src/modules/recce-review/recceReview.model');
  subId = String((await RecceSubmission.findOne({ site: siteId }).select('_id').lean())!._id);
});
afterAll(async () => {
  await disconnectDb();
  await mongod.stop();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('Case 1: photo-only rework of a single-board shop (shop goes to REWORK_REQUIRED)', () => {
  it('a rejected photo ends the round: the shop is in rework but NOT freely editable', async () => {
    expect((await reviewDecision([{ boardKey: 'b1', unitKey: 'SS-01', kind: 'PHOTO', ref: firstPhoto, reason: 'Blurred' }], 1)).status).toBe(200);
    const d = await detail();
    expect(d.rawStatus).toBe('REWORK_REQUIRED');
    expect(d.editable).toBe(false);
    expect(d.correction.targets).toHaveLength(1);
    expect(d.correction.targets[0].photos.map((x: { photoId: string }) => x.photoId)).toEqual([firstPhoto]);
  });

  it('API attacks on non-rework fields are refused (media type, size, quantity, notes, installation, extra / unrelated photos)', async () => {
    expect((await draft({ mediaItems: [line({ mediaType: 'NLB', mediaCode: 'NLB_SINGLE_FRAME', name: 'NLB SINGLE' })] })).status).toBe(409);
    expect((await draft({ mediaItems: [line({ width: 9 })] })).status).toBe(409);
    expect((await draft({ mediaItems: [line({ quantity: 3 })] })).status).toBe(409);
    expect((await draft({ notes: 'changed' })).status).toBe(409);
    expect((await draft({ installation: { ladderRequired: 'YES' } })).status).toBe(409);
    expect((await api().put(`/api/v1/recce/shops/${siteId}/gst`).set(auth(tokens.va)).send({ gstNumber: '' })).status).toBe(409);
    const extra = await api().post(`/api/v1/recce/shops/${siteId}/photos`).set(auth(tokens.va)).attach('photos', png(), 'p.png').field('meta', meta('LEFT_SIDE'));
    expect(extra.status).toBe(409);
    const wrong = await api().post(`/api/v1/recce/shops/${siteId}/photos`).set(auth(tokens.va)).attach('photos', png(), 'p.png').field('meta', meta('SHOP_FRONT', '64b64b64b64b64b64b64b64b'));
    expect(wrong.status).toBeGreaterThanOrEqual(400);
    expect((await api().post(`/api/v1/recce/shops/${siteId}/submit`).set(auth(tokens.va)).send({ idempotencyKey: 'rl-key-attack' })).status).toBe(409);
    // another vendor cannot reach the shop at all
    expect((await draft({ notes: 'x' }, tokens.vb)).status).toBe(404);
    expect((await detail()).rawStatus).toBe('REWORK_REQUIRED');
  });

  it('the rejected photo can be replaced and the correction sent: shop goes back to review, rework closed, history kept', async () => {
    const replacement = await markedPhoto(firstPhoto);
    const sent = await api().post(`/api/v1/recce/shops/${siteId}/correction/submit`).set(auth(tokens.va));
    expect(sent.status, JSON.stringify(sent.body.error)).toBe(200);
    const d = await detail();
    expect(['SUBMITTED', 'UNDER_REVIEW']).toContain(d.rawStatus);
    expect(d.correction).toBeNull();
    expect(d.reworks.filter((r: { status: string }) => r.status === 'OPEN')).toHaveLength(0);
    expect(d.photos.some((p: { id: string }) => p.id === replacement)).toBe(true);
    expect(d.photos.some((p: { id: string }) => p.id === firstPhoto)).toBe(false); // superseded, kept on the server
    const { RecceSubmission } = await import('../src/modules/recce-review/recceReview.model');
    const sub = await RecceSubmission.findById(subId).lean();
    expect(sub!.photos.find((p) => String(p._id) === firstPhoto)!.state).toBe('SUPERSEDED');
    expect(sub!.currentVersion).toBe(1); // shop version untouched; the board went V1 -> V2
    // a repeated send finds nothing to correct
    expect((await api().post(`/api/v1/recce/shops/${siteId}/correction/submit`).set(auth(tokens.va))).status).toBe(409);
  });
});

describe('Case 2: measurement-only rework after the photo rework', () => {
  it('width-only rework: only width is named, everything else stays locked', async () => {
    const { RecceSubmission } = await import('../src/modules/recce-review/recceReview.model');
    const before = await RecceSubmission.findById(subId).lean();
    const unit = (before!.mediaItems as unknown as { units: { currentVersion: number }[] }[])[0]!.units[0]!;
    expect((await reviewDecision([{ boardKey: 'b1', unitKey: 'SS-01', kind: 'MEASUREMENT', field: 'width', reason: 'Width is wrong' }], unit.currentVersion)).status).toBe(200);
    const d = await detail();
    expect(d.rawStatus).toBe('REWORK_REQUIRED');
    expect(d.editable).toBe(false);
    expect(d.correction.targets).toHaveLength(1);
    expect(d.correction.targets[0].fields).toEqual([{ field: 'width', reason: 'Width is wrong' }]);
    expect(d.correction.targets[0].photos).toHaveLength(0); // the earlier photo rework no longer grants anything
    // the previously corrected photo, other fields and the full draft path are locked
    const replacementId = (d.photos as { id: string; category: string }[]).find((p) => p.category === 'SHOP_FRONT')!.id;
    const again = await api().post(`/api/v1/recce/shops/${siteId}/photos`).set(auth(tokens.va)).attach('photos', png(), 'p.png').field('meta', meta('SHOP_FRONT', replacementId));
    expect(again.status).toBe(409);
    expect((await draft({ mediaItems: [line({ height: 9 })] })).status).toBe(409);
    expect((await draft({ mediaItems: [line({ width: 9 })] })).status).toBe(409);
    const meas = (body: Record<string, unknown>) => api().put(`/api/v1/recce/shops/${siteId}/correction/measurement`).set(auth(tokens.va)).send(body);
    expect((await meas({ unitKey: d.correction.targets[0].unitKey, height: 5 })).status).toBe(403); // height was not rejected
    expect((await meas({ unitKey: d.correction.targets[0].unitKey, width: 7 })).status).toBe(200);
  });

  it('sending the correction closes the rework and the shop waits for review again', async () => {
    const sent = await api().post(`/api/v1/recce/shops/${siteId}/correction/submit`).set(auth(tokens.va));
    expect(sent.status, JSON.stringify(sent.body.error)).toBe(200);
    const d = await detail();
    expect(['SUBMITTED', 'UNDER_REVIEW']).toContain(d.rawStatus);
    expect(d.correction).toBeNull();
    expect(d.reworks.filter((r: { status: string }) => r.status === 'OPEN')).toHaveLength(0);
    const { RecceSubmission } = await import('../src/modules/recce-review/recceReview.model');
    const unit = ((await RecceSubmission.findById(subId).lean())!.mediaItems as unknown as { units: { currentVersion: number; measurement: { width: number } }[] }[])[0]!.units[0]!;
    expect(unit.currentVersion).toBe(3);
    expect(unit.measurement.width).toBe(7);
  });
});

describe('a rework with no named item keeps the older behaviour (nobody gets stuck)', () => {
  it('comment-only rejection leaves the shop editable', async () => {
    const { RecceSubmission } = await import('../src/modules/recce-review/recceReview.model');
    const unit = ((await RecceSubmission.findById(subId).lean())!.mediaItems as unknown as { units: { currentVersion: number }[] }[])[0]!.units[0]!;
    expect((await reviewDecision([], unit.currentVersion)).status).toBe(200);
    const d = await detail();
    expect(d.rawStatus).toBe('REWORK_REQUIRED');
    expect(d.correction).toBeNull();
    expect(d.editable).toBe(true);
    expect((await draft({ notes: 'ok' })).status).toBe(200);
  });
});
