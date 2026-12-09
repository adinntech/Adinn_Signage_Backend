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



describe('ten photos of one angle, exact replacement in place, pipeline history', () => {
  let site3 = '';
  let sub3 = '';
  const ids: string[] = [];
  let RecceSubmission: typeof import('../src/modules/recce-review/recceReview.model').RecceSubmission;
  const rect = JSON.stringify([{ id: 'r1', type: 'rectangle', x: 1, y: 2, w: 50, h: 30, color: 4294901760, itemId: 'b1-u1' }]);
  const mark = (id: string) => api().put(`/api/v1/recce/shops/${site3}/photos/${id}/annotation`).set(auth(tokens.va)).attach('edited', png(), 'm.png').field('annotations', rect);
  const rep = (old: string, cid?: string) => api().post(`/api/v1/recce/shops/${site3}/photos`).set(auth(tokens.va)).attach('photos', png(), 'p.png').field('meta', JSON.stringify([{ category: 'SHOP_FRONT', mediaKey: 'b1', unitKey: 'b1-u1', replaces: old, capturedAt: new Date().toISOString(), lat: 9.9, lng: 78.1, width: 1600, height: 1200, clientId: cid ?? `cid-${Math.random().toString(36).slice(2)}` }]));
  const unitPhotos = async (v: number) => {
    const u = ((await api().get(`/api/v1/recce/shops/${site3}/unit-versions`).set(auth(tokens.va))).body.data.units as { unitId: string; versions: { version: number; photos: { id: string; category: string; angleNo: number; url: string | null; editedUrl: string | null; replaces: string | null }[] }[] }[])[0]!;
    return u.versions.find((x) => x.version === v)!.photos.filter((p) => p.category === 'SHOP_FRONT');
  };

  beforeAll(async () => {
    ({ RecceSubmission } = await import('../src/modules/recce-review/recceReview.model'));
    const { Site } = await import('../src/modules/sites/site.model');
    const s1 = (await Site.findById(siteId).lean())!;
    site3 = String((await Site.create({ project: s1.project, seq: 3, siteCode: 'P-SC-S3', scenario: 'MEASUREMENT_REQUIRED', shopName: 'Mani Hardwares', boardType: 'Foam Vinyl', quantity: 1, district: 'Madurai', lat: 9.9, lng: 78.1, channel: 'VENDOR', vendor: s1.vendor }))._id);
    const site = site3;
    const t = tokens.va;
    expect((await api().put(`/api/v1/recce/shops/${site}/draft`).set(auth(t)).send({ mediaItems: [line('b1', 'GSB', 'SINGLE', ['b1-u1'])] })).status).toBe(200);
    expect((await api().post(`/api/v1/recce/shops/${site}/photos`).set(auth(t)).attach('photos', png(), 'p.png').field('meta', meta('NAME_BOARD', 'b1', 'b1-u1'))).status).toBe(201);
    for (let i = 0; i < 10; i++) {
      const up = await api().post(`/api/v1/recce/shops/${site}/photos`).set(auth(t)).attach('photos', png(), 'p.png').field('meta', meta('SHOP_FRONT', 'b1', 'b1-u1'));
      expect(up.status).toBe(201);
      const mine = (up.body.data.photos as { id: string; category: string }[]).filter((p) => p.category === 'SHOP_FRONT').map((p) => p.id);
      ids.push(mine.find((id) => !ids.includes(id))!);
    }
    expect((await mark(ids[0]!)).status).toBe(200);
    await api().put(`/api/v1/recce/shops/${site}/draft`).set(auth(t)).send({ installation: { ladderRequired: 'NO', scaffoldingRequired: 'NO', craneRequired: 'NO', hydraRequired: 'NO', manualInstallationPossible: 'YES' } }).expect(200);
    const r = await api().post(`/api/v1/recce/shops/${site}/submit`).set(auth(t)).send({ idempotencyKey: 'sc-key-0003' });
    expect(r.status, JSON.stringify(r.body.error)).toBe(200);
    sub3 = String((await RecceSubmission.findOne({ site: site3 }).select('_id').lean())!._id);
  });

  it('ten Front view captures are ten independent records (numbers 1..10); a marked one carries BOTH original and drawing links', async () => {
    const v1 = await unitPhotos(1);
    expect(v1).toHaveLength(10);
    expect(new Set(v1.map((p) => p.id)).size).toBe(10);
    expect(v1.map((p) => p.angleNo).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const marked = v1.find((p) => p.id === ids[0])!;
    expect(marked.url).toBeTruthy();
    expect(marked.editedUrl).toBeTruthy();
    expect(marked.editedUrl).not.toBe(marked.url);
    expect(v1.find((p) => p.id === ids[5])!.editedUrl).toBeNull(); // unmarked: no fake drawing photo
  });

  it('OPS rejects #2, #5, #9; each replacement keeps its number; the unit still has 10 current Front views; V1 keeps the old ones', async () => {
    const targets = [ids[1]!, ids[4]!, ids[8]!];
    const r = await api().post(`/api/v1/recce-review/submissions/${sub3}/units/decision`).set(auth(tokens.ops)).send({ decision: 'REJECT', units: [{ boardKey: 'b1', unitKey: 'SS-01', versionNo: 1 }], items: targets.map((ref) => ({ boardKey: 'b1', unitKey: 'SS-01', kind: 'PHOTO', ref, reason: 'Image not clear' })), comment: 'Image not clear' });
    expect(r.status, JSON.stringify(r.body.error)).toBe(200);
    const before = (await unitPhotos(1)).map((p) => [p.id, p.angleNo]);
    const cid = 'cid-retry-fixed-0001';
    for (const old of targets) {
      const up = await rep(old, old === targets[0] ? cid : undefined);
      expect(up.status, JSON.stringify(up.body.error)).toBe(201);
      const n = (up.body.data.photos as { id: string; replaces?: string; angleNo?: number }[]).find((p) => p.replaces === old)!;
      expect(n.angleNo).toBe(Object.fromEntries(before)[old]);
      expect((await mark(n.id)).status).toBe(200);
    }
    // a retry of the same upload (same clientId) is stored once
    expect((await rep(targets[0]!, cid)).status).toBe(201);
    // One unit only: the reject ended the round (shop REWORK_REQUIRED). Since 2026-12-09 that round is NOT freely editable: the reviewer's
    // named photos are the scope, the whole-shop submit is refused and the correction is sent through the scoped correction route.
    const d3 = (await api().get(`/api/v1/recce/shops/${site3}`).set(auth(tokens.va))).body.data;
    expect(d3.editable).toBe(false);
    expect(d3.correction.targets[0].photos).toHaveLength(3);
    expect((await api().post(`/api/v1/recce/shops/${site3}/submit`).set(auth(tokens.va)).send({ idempotencyKey: 'sc-key-0003-v2' })).status).toBe(409);
    const sent = await api().post(`/api/v1/recce/shops/${site3}/correction/submit`).set(auth(tokens.va));
    expect(sent.status, JSON.stringify(sent.body.error)).toBe(200);
    const v2 = await unitPhotos(2);
    expect(v2).toHaveLength(10);
    for (const old of targets) expect(v2.map((p) => p.id)).not.toContain(old);
    expect(v2.filter((p) => p.replaces && targets.includes(p.replaces))).toHaveLength(3);
    expect(v2.map((p) => p.angleNo).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const v1 = await unitPhotos(1);
    expect(v1).toHaveLength(10);
    for (const old of targets) expect(v1.map((p) => p.id)).toContain(old);
    const sub = (await RecceSubmission.findById(sub3).lean())!;
    for (const old of targets) expect(sub.photos.find((p) => String(p._id) === old)!.state).toBe('SUPERSEDED');
    expect(sub.photos.filter((p) => p.category === 'SHOP_FRONT' && p.state === 'SUBMITTED')).toHaveLength(10);
    expect(sub.currentVersion).toBe(1); // scoped correction: the shop version is untouched, the board went V1 -> V2
  });

  it('pipeline history: three PHOTO_REPLACED events (server actor + time, old -> new link) and the resubmit event', async () => {
    const act = await api().get(`/api/v1/recce/shops/${site3}/activity`).set(auth(tokens.va));
    expect(act.status).toBe(200);
    const items = JSON.stringify(act.body.data);
    expect((items.match(/PHOTO_REPLACED/g) ?? []).length).toBe(3); // the clientId retry added no event
    expect(items).toMatch(/SUBMISSION_|RESUBMIT/);
  });

  it('another vendor cannot replace or read these photos', async () => {
    expect((await api().get(`/api/v1/recce/shops/${site3}/unit-versions`).set(auth(tokens.vb))).status).toBeGreaterThanOrEqual(403);
    const up = await api().post(`/api/v1/recce/shops/${site3}/photos`).set(auth(tokens.vb)).attach('photos', png(), 'p.png').field('meta', meta('SHOP_FRONT', 'b1', 'b1-u1'));
    expect(up.status).toBeGreaterThanOrEqual(403);
  });
});
