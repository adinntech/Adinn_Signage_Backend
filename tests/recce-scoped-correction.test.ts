import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import type { Express } from 'express';

/**
 * Reported 2026-12-07: a reviewer sent ONE board of a 4-board shop back, the other boards were still waiting, and the phone kept showing
 * "waiting for approval" with no rework and no notification (the shop only rolls to REWORK_REQUIRED when every board is decided).
 * Real in-memory MongoDB + the real routes. Shop locks and the review state machine are not changed by what is tested here.
 */
let mongod: MongoMemoryServer;
let app: Express;
let disconnectDb: () => Promise<unknown>;
let root: string;
let tokens: Record<'va' | 'vb' | 'ops' | 'cs', string> = { va: '', vb: '', ops: '', cs: '' };
let ids: Record<'va' | 'vb' | 'ops' | 'cs', string> = { va: '', vb: '', ops: '', cs: '' };
let siteId = '';
let site2Id = '';
let subId = '';
const photoOf: Record<string, string> = {};
const api = () => request(app);
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
let n = 0;
const png = () => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(`sc-${++n}-${Math.random()}`)]);
const meta = (category: string, mediaKey: string, unitKey: string) => JSON.stringify([{ category, mediaKey, unitKey, capturedAt: new Date().toISOString(), lat: 9.9, lng: 78.1, width: 1600, height: 1200, clientId: `cid-${Math.random().toString(36).slice(2)}-${n}` }]);
const line = (key: string, type: string, sided: string, units: string[]) => ({ key, name: `${type} ${sided}`, mediaType: type, seq: key === 'b1' ? 1 : 2, mediaCode: type, quantity: units.length, sided, unit: 'FT', width: 6, height: 4, installationType: 'wall_mount', units: units.map((u, i) => ({ key: u, unitNo: i + 1, width: 6, height: 4, unit: 'FT', installationType: 'wall_mount', answers: [] })) });

async function submitFourUnits(site: string, t: string, key: string) {
  const lines = [line('b1', 'GSB', 'SINGLE', ['b1-u1', 'b1-u2']), line('b2', 'NLB', 'DOUBLE', ['b2-u1', 'b2-u2'])];
  expect((await api().put(`/api/v1/recce/shops/${site}/draft`).set(auth(t)).send({ mediaItems: lines })).status).toBe(200);
  const mine: Record<string, string> = {};
  for (const [mk, uk] of [['b1', 'b1-u1'], ['b1', 'b1-u2'], ['b2', 'b2-u1'], ['b2', 'b2-u2']] as const) {
    expect((await api().post(`/api/v1/recce/shops/${site}/photos`).set(auth(t)).attach('photos', png(), 'p.png').field('meta', meta('NAME_BOARD', mk, uk))).status).toBe(201);
    const up = await api().post(`/api/v1/recce/shops/${site}/photos`).set(auth(t)).attach('photos', png(), 'p.png').field('meta', meta('SHOP_FRONT', mk, uk));
    const p = (up.body.data.photos as { id: string; unitKey: string | null; category: string }[]).find((x) => x.category === 'SHOP_FRONT' && x.unitKey === uk)!;
    mine[uk] = p.id;
    const rect = { id: 'r1', type: 'rectangle', x: 1, y: 2, w: 50, h: 30, color: 4294901760, itemId: uk };
    expect((await api().put(`/api/v1/recce/shops/${site}/photos/${p.id}/annotation`).set(auth(t)).attach('edited', png(), 'm.png').field('annotations', JSON.stringify([rect]))).status).toBe(200);
  }
  await api().put(`/api/v1/recce/shops/${site}/draft`).set(auth(t)).send({ installation: { ladderRequired: 'NO', scaffoldingRequired: 'NO', craneRequired: 'NO', hydraRequired: 'NO', manualInstallationPossible: 'YES' } }).expect(200);
  const r = await api().post(`/api/v1/recce/shops/${site}/submit`).set(auth(t)).send({ idempotencyKey: key });
  expect(r.status, JSON.stringify(r.body.error)).toBe(200);
  return mine;
}

const reject = (t: string, boardKey: string, unitKey: string, photo: string, reason: string, version = 1) =>
  api().post(`/api/v1/recce-review/submissions/${subId}/units/decision`).set(auth(t)).send({ decision: 'REJECT', units: [{ boardKey, unitKey, versionNo: version }], items: [{ boardKey, unitKey, kind: 'PHOTO', ref: photo, reason }], comment: reason });
const detail = async (s = siteId, t = tokens.va) => (await api().get(`/api/v1/recce/shops/${s}`).set(auth(t))).body.data;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'recce-sc-'));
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
  const va = await Vendor.create({ code: 'VND-SA', name: 'VND-SA', nameKey: 'VND-SA', type: 'ORGANIZATION', mobile: '9000000051', status: 'ACTIVE', kyc });
  const vb = await Vendor.create({ code: 'VND-SB', name: 'VND-SB', nameKey: 'VND-SB', type: 'ORGANIZATION', mobile: '9000000052', status: 'ACTIVE', kyc });
  const pw = await hashPassword('Passw0rd!x');
  const ops = await User.create({ name: 'OPS', email: 'ops-s@t.com', role: 'OPERATIONS', passwordHash: pw });
  const cs = await User.create({ name: 'Vignesh CS', email: 'cs-s@t.com', role: 'CLIENT_SERVICING', passwordHash: pw });
  const uva = await User.create({ name: 'VA', email: 'va-s@t.com', role: 'VENDOR', vendorId: va._id, passwordHash: pw });
  const uvb = await User.create({ name: 'VB', email: 'vb-s@t.com', role: 'VENDOR', vendorId: vb._id, passwordHash: pw });
  const login = async (email: string) => (await api().post('/api/v1/auth/login').send({ email, password: 'Passw0rd!x' })).body.data.accessToken as string;
  tokens = { va: await login('va-s@t.com'), vb: await login('vb-s@t.com'), ops: await login('ops-s@t.com'), cs: await login('cs-s@t.com') };
  ids = { va: String(uva._id), vb: String(uvb._id), ops: String(ops._id), cs: String(cs._id) };
  const client = await Client.create({ name: 'Novateur', code: 'NV' });
  const project = await Project.create({ code: 'P-SC', name: 'Partial', client: client._id, status: 'IN_PROGRESS', assignedTo: ops._id, createdBy: cs._id as never, requirementType: 'SHOP_DETAILS' });
  const mk = (seq: number, vendor: import('mongoose').Types.ObjectId) => Site.create({ project: project._id, seq, siteCode: `P-SC-S${seq}`, scenario: 'MEASUREMENT_REQUIRED', shopName: 'Iruvar Paintings & Hardware', boardType: 'GSB Single Side', quantity: 2, district: 'Madurai', lat: 9.9, lng: 78.1, channel: 'VENDOR', vendor });
  siteId = String((await mk(1, va._id))._id);
  site2Id = String((await mk(2, va._id))._id); // same shop name, same project: must stay untouched
  Object.assign(photoOf, await submitFourUnits(siteId, tokens.va, 'sc-key-0001'));
  await submitFourUnits(site2Id, tokens.va, 'sc-key-0002');
  const { RecceSubmission } = await import('../src/modules/recce-review/recceReview.model');
  subId = String((await RecceSubmission.findOne({ site: siteId }).select('_id').lean())!._id);
});
afterAll(async () => {
  await disconnectDb();
  await mongod.stop();
  fs.rmSync(root, { recursive: true, force: true });
});


describe('scoped correction of a rejected photo while the shop is still under review', () => {
  let RecceSubmission: typeof import('../src/modules/recce-review/recceReview.model').RecceSubmission;
  const up = (s: string, t: string, replaces: string | undefined, cat: string, mk: string, uk: string) =>
    api().post(`/api/v1/recce/shops/${s}/photos`).set(auth(t)).attach('photos', png(), 'p.png').field('meta', JSON.stringify([{ category: cat, mediaKey: mk, unitKey: uk, replaces, capturedAt: new Date().toISOString(), lat: 9.9, lng: 78.1, width: 1600, height: 1200, clientId: `cid-${Math.random().toString(36).slice(2)}` }]));
  const rect = (uk: string) => JSON.stringify([{ id: 'r1', type: 'rectangle', x: 1, y: 2, w: 50, h: 30, color: 4294901760, itemId: uk }]);
  let draftId = '';
  beforeAll(async () => { ({ RecceSubmission } = await import('../src/modules/recce-review/recceReview.model')); });

  it('no rejection yet: no correction scope, replacing a photo is refused', async () => {
    expect((await detail()).correction).toBeNull();
    expect((await up(siteId, tokens.va, photoOf['b1-u1'], 'SHOP_FRONT', 'b1', 'b1-u1')).status).toBe(409);
  });

  it('CS rejects SS-01 only: the scope names exactly that photo, the shop stays locked', async () => {
    expect((await reject(tokens.cs, 'b1', 'SS-01', photoOf['b1-u1']!, 'Wrong angle')).status).toBe(200);
    const d = await detail();
    expect(d.editable).toBe(false);
    expect(d.correction.targets).toHaveLength(1);
    expect(d.correction.targets[0]).toMatchObject({ mediaKey: 'b1', unitKey: 'b1-u1', stage: 'CS' });
    expect(d.correction.targets[0].photos.map((x: { photoId: string }) => x.photoId)).toEqual([photoOf['b1-u1']]);
  });

  it('direct API attacks are refused: other boards, approved/unrelated photos, other vendors, whole-shop edits', async () => {
    // unrelated (not rejected) photo of another board / of the same line
    expect((await up(siteId, tokens.va, photoOf['b1-u2'], 'SHOP_FRONT', 'b1', 'b1-u2')).status).toBe(409);
    expect((await up(siteId, tokens.va, photoOf['b2-u1'], 'SHOP_FRONT', 'b2', 'b2-u1')).status).toBe(409);
    // the rejected photo, but aimed at another board / another angle
    expect((await up(siteId, tokens.va, photoOf['b1-u1'], 'SHOP_FRONT', 'b1', 'b1-u2')).status).toBe(409);
    expect((await up(siteId, tokens.va, photoOf['b1-u1'], 'LEFT_SIDE', 'b1', 'b1-u1')).status).toBe(409);
    // forged replaces id; a brand new photo; whole-shop actions
    expect((await up(siteId, tokens.va, '64b64b64b64b64b64b64b64b', 'SHOP_FRONT', 'b1', 'b1-u1')).status).toBeGreaterThanOrEqual(400);
    expect((await up(siteId, tokens.va, undefined, 'SHOP_FRONT', 'b1', 'b1-u1')).status).toBe(409);
    expect((await api().put(`/api/v1/recce/shops/${siteId}/draft`).set(auth(tokens.va)).send({ notes: 'x' })).status).toBe(409);
    expect((await api().post(`/api/v1/recce/shops/${siteId}/submit`).set(auth(tokens.va)).send({ idempotencyKey: 'sc-key-x1' })).status).toBeGreaterThanOrEqual(400);
    expect((await api().patch(`/api/v1/recce/shops/${siteId}/photos/${photoOf['b1-u2']}`).set(auth(tokens.va)).send({ caption: 'x' })).status).toBe(409);
    expect((await api().put(`/api/v1/recce/shops/${siteId}/photos/${photoOf['b1-u2']}/annotation`).set(auth(tokens.va)).field('annotations', '[]')).status).toBe(409);
    expect((await api().delete(`/api/v1/recce/shops/${siteId}/photos/${photoOf['b1-u1']}`).query({ reason: 'remove it' }).set(auth(tokens.va))).status).toBe(409);
    // another vendor / reviewers cannot use the vendor endpoints
    expect((await up(siteId, tokens.vb, photoOf['b1-u1'], 'SHOP_FRONT', 'b1', 'b1-u1')).status).toBe(404);
    expect((await api().post(`/api/v1/recce/shops/${siteId}/correction/submit`).set(auth(tokens.vb))).status).toBe(404);
    expect((await api().post(`/api/v1/recce/shops/${siteId}/correction/submit`).set(auth(tokens.cs))).status).toBe(403);
    expect((await api().post(`/api/v1/recce/shops/${siteId}/correction/submit`)).status).toBe(401);
    // the second shop (same project) has no scope at all
    expect((await up(site2Id, tokens.va, photoOf['b1-u1'], 'SHOP_FRONT', 'b1', 'b1-u1')).status).toBeGreaterThanOrEqual(400);
    expect((await RecceSubmission.findOne({ site: siteId }).select('status').lean())!.status).toMatch(/SUBMITTED|UNDER_REVIEW/);
  });

  it('nothing answered yet: sending the correction is refused', async () => {
    expect((await api().post(`/api/v1/recce/shops/${siteId}/correction/submit`).set(auth(tokens.va))).status).toBe(400);
  });

  it('the vendor replaces the rejected photo: allowed, but it keeps its board/angle and cannot be sent unmarked', async () => {
    const r = await up(siteId, tokens.va, photoOf['b1-u1'], 'SHOP_FRONT', 'b1', 'b1-u1');
    expect(r.status, JSON.stringify(r.body.error)).toBe(201);
    draftId = (r.body.data.photos as { id: string; state: string; unitKey: string }[]).find((p) => p.state === 'DRAFT')!.id;
    expect((await api().patch(`/api/v1/recce/shops/${siteId}/photos/${draftId}`).set(auth(tokens.va)).send({ unitKey: 'b1-u2' })).status).toBe(409);
    expect((await api().post(`/api/v1/recce/shops/${siteId}/correction/submit`).set(auth(tokens.va))).status).toBe(400); // marking missing
    const a = await api().put(`/api/v1/recce/shops/${siteId}/photos/${draftId}/annotation`).set(auth(tokens.va)).attach('edited', png(), 'm.png').field('annotations', rect('b1-u1'));
    expect(a.status, JSON.stringify(a.body.error)).toBe(200);
  });

  it('correction sent: only SS-01 returns to review (V2), the other units and the shop version are untouched, the old photo is kept as history', async () => {
    const r = await api().post(`/api/v1/recce/shops/${siteId}/correction/submit`).set(auth(tokens.va));
    expect(r.status, JSON.stringify(r.body.error)).toBe(200);
    expect(r.body.data.correction).toBeNull();
    const sub = await RecceSubmission.findOne({ site: siteId }).lean<any>();
    expect(sub.currentVersion).toBe(1); // no new shop-level version
    expect(sub.status).toMatch(/SUBMITTED|UNDER_REVIEW/);
    const units = Object.fromEntries((sub.mediaItems as any[]).flatMap((m) => m.units.map((u: any) => [u.fieldKey ?? `${m.mediaKey}-${u.unitId}`, u])));
    const u1 = (sub.mediaItems as any[]).flatMap((m) => m.units).find((u: any) => u.unitId === 'SS-01');
    expect(u1.currentVersion).toBe(2);
    expect(u1.status).toBe('SUBMITTED');
    expect(u1.reviews.filter((x: any) => x.version === 2).every((x: any) => x.decision === 'PENDING')).toBe(true);
    expect(u1.reworks[0].status).toBe('RESUBMITTED');
    for (const u of (sub.mediaItems as any[]).flatMap((m) => m.units).filter((x: any) => x.unitId !== 'SS-01')) { expect(u.currentVersion).toBe(1); expect(u.status).toBe('SUBMITTED'); }
    void units;
    const old = sub.photos.find((p: any) => String(p._id) === photoOf['b1-u1']);
    const neu = sub.photos.find((p: any) => String(p._id) === draftId);
    expect(old.state).toBe('SUPERSEDED');
    expect(String(old.supersededBy)).toBe(draftId);
    expect(neu.state).toBe('SUBMITTED');
    // a repeated tap / retry finds nothing to send
    expect((await api().post(`/api/v1/recce/shops/${siteId}/correction/submit`).set(auth(tokens.va))).status).toBe(409);
    // and the corrected photo is locked again
    expect((await api().put(`/api/v1/recce/shops/${siteId}/photos/${draftId}/annotation`).set(auth(tokens.va)).field('annotations', '[]')).status).toBe(409);
  });

  it('the web review can decide the corrected unit again (V2), and a second rejection opens a new correction cycle', async () => {
    const r = await reject(tokens.ops, 'b1', 'SS-01', draftId, 'Still wrong', 2);
    expect(r.status, JSON.stringify(r.body.error)).toBe(200);
    const d = await detail();
    expect(d.correction.targets).toHaveLength(1);
    expect(d.correction.targets[0].photos[0].photoId).toBe(draftId);
    expect(d.correction.targets[0].stage).toBe('OPS');
    // the superseded V1 photo is no longer a target
    expect((await up(siteId, tokens.va, photoOf['b1-u1'], 'SHOP_FRONT', 'b1', 'b1-u1')).status).toBeGreaterThanOrEqual(400);
  });

  it('counts are derived and kept apart: 1 shop, 1 board, 1 photo; the untouched shop has none; another vendor sees nothing', async () => {
    const dash = (await api().get('/api/v1/recce/dashboard').set(auth(tokens.va))).body.data;
    const p = dash.projects[0];
    expect(p).toMatchObject({ correctionShops: 1, correctionBoards: 1, correctionItems: 1 });
    expect(dash.correctionShops).toBe(1);
    const list = (await api().get('/api/v1/recce/shops').set(auth(tokens.va))).body.data as { siteId: string; correction: { boards: number; items: number } }[];
    expect(list.find((r) => r.siteId === siteId)!.correction).toEqual({ boards: 1, items: 1 });
    expect(list.find((r) => r.siteId === site2Id)!.correction).toEqual({ boards: 0, items: 0 });
    expect((await api().get('/api/v1/recce/dashboard').set(auth(tokens.vb))).body.data.correctionShops).toBe(0);
  });
});
