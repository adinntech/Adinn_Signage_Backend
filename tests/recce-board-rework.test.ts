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



const rejectMeasure = (t: string, boardKey: string, unitKey: string, field: string, reason: string, version = 1) =>
  api().post(`/api/v1/recce-review/submissions/${subId}/units/decision`).set(auth(t)).send({ decision: 'REJECT', units: [{ boardKey, unitKey, versionNo: version }], items: [{ boardKey, unitKey, kind: 'MEASUREMENT', field, reason }], comment: reason });
const upRep = (t: string, replaces: string, mk: string, uk: string) => api().post(`/api/v1/recce/shops/${siteId}/photos`).set(auth(t)).attach('photos', png(), 'p.png').field('meta', JSON.stringify([{ category: 'SHOP_FRONT', mediaKey: mk, unitKey: uk, replaces, capturedAt: new Date().toISOString(), lat: 9.9, lng: 78.1, width: 1600, height: 1200, clientId: `cid-${Math.random().toString(36).slice(2)}` }]));
const measure = (t: string, body: Record<string, unknown>) => api().put(`/api/v1/recce/shops/${siteId}/correction/measurement`).set(auth(t)).send(body);
const send = (t: string, unitKey?: string) => api().post(`/api/v1/recce/shops/${siteId}/correction/submit`).set(auth(t)).send(unitKey ? { unitKey } : {});
type U = { unitId: string; currentVersion: number; status: string; measurement?: { width?: number; height?: number }; correctionDraft?: unknown };

describe('board-wise rework: photo-only and measurement-only corrections', () => {
  let RecceSubmission: typeof import('../src/modules/recce-review/recceReview.model').RecceSubmission;
  const units = async () => ((await RecceSubmission.findById(subId).lean())!.mediaItems as never as { units: U[] }[]).flatMap((m) => m.units);
  const unit = async (id: string) => (await units()).find((u) => u.unitId === id)!;
  let newId = '';
  beforeAll(async () => { ({ RecceSubmission } = await import('../src/modules/recce-review/recceReview.model')); });

  it('CS rejects a PHOTO of SS-01 and OPS rejects the WIDTH of SS-02: two targets, each with only its own kind', async () => {
    expect((await reject(tokens.cs, 'b1', 'SS-01', photoOf['b1-u1']!, 'Wrong angle')).status).toBe(200);
    expect((await rejectMeasure(tokens.ops, 'b1', 'SS-02', 'width', 'Width is wrong')).status).toBe(200);
    const d = await detail();
    expect(d.editable).toBe(false);
    const t1 = d.correction.targets.find((t: { unitId: string }) => t.unitId === 'SS-01');
    const t2 = d.correction.targets.find((t: { unitId: string }) => t.unitId === 'SS-02');
    expect(t1.photos).toHaveLength(1); expect(t1.fields).toHaveLength(0);
    expect(t2.photos).toHaveLength(0); expect(t2.fields).toEqual([{ field: 'width', reason: 'Width is wrong' }]);
  });

  it('photo rework cannot touch measurement; measurement rework cannot touch photos or other fields', async () => {
    expect((await measure(tokens.va, { unitKey: 'b1-u1', width: 9 })).status).toBe(409);
    expect((await upRep(tokens.va, photoOf['b1-u2']!, 'b1', 'b1-u2')).status).toBe(409);
    expect((await measure(tokens.va, { unitKey: 'b1-u2', height: 9 })).status).toBe(403);
    expect((await measure(tokens.va, { unitKey: 'b1-u2', width: 9, notes: 'x' })).status).toBe(422);
    expect((await measure(tokens.va, { unitKey: 'b2-u1', width: 9 })).status).toBe(409);
    expect((await measure(tokens.vb, { unitKey: 'b1-u2', width: 9 })).status).toBeGreaterThanOrEqual(403);
    expect((await api().put(`/api/v1/recce/shops/${siteId}/draft`).set(auth(tokens.va)).send({ notes: 'x' })).status).toBe(409);
  });

  it('measurement saved: stored as a draft only, unit version unchanged; sending SS-02 alone makes SS-02 V2 with the new width', async () => {
    const before = (await unit('SS-02')).measurement;
    const r = await measure(tokens.va, { unitKey: 'b1-u2', width: 7.5 });
    expect(r.status).toBe(200);
    expect(r.body.data.correction.targets.find((t: { unitId: string }) => t.unitId === 'SS-02').draftMeasurement.width).toBe(7.5);
    expect((await unit('SS-02')).currentVersion).toBe(1);
    expect((await unit('SS-02')).measurement).toEqual(before);
    expect((await send(tokens.va, 'b1-u1')).status).toBe(400); // SS-01 photo not replaced yet
    expect((await send(tokens.va, 'b1-u2')).status).toBe(200);
    const u2 = await unit('SS-02');
    expect(u2.currentVersion).toBe(2); expect(u2.status).toBe('SUBMITTED'); expect(u2.measurement!.width).toBe(7.5); expect(u2.correctionDraft).toBeUndefined();
    expect((await unit('SS-01')).currentVersion).toBe(1); expect((await unit('SS-01')).status).toBe('REWORK');
    expect((await RecceSubmission.findById(subId).lean())!.currentVersion).toBe(1);
    expect((await send(tokens.va, 'b1-u2')).status).toBe(409);
  });

  it('SS-01: unmarked replacement is refused, marked one is sent alone (V2); V1 photo kept as SUPERSEDED; duplicate refused', async () => {
    const up = await upRep(tokens.va, photoOf['b1-u1']!, 'b1', 'b1-u1');
    expect(up.status).toBe(201);
    newId = (up.body.data.photos as { id: string; replaces?: string }[]).find((p) => p.replaces === photoOf['b1-u1'])!.id;
    expect((await send(tokens.va, 'b1-u1')).status).toBe(400);
    const rect = JSON.stringify([{ id: 'r1', type: 'rectangle', x: 1, y: 2, w: 50, h: 30, color: 4294901760, itemId: 'b1-u1' }]);
    expect((await api().put(`/api/v1/recce/shops/${siteId}/photos/${newId}/annotation`).set(auth(tokens.va)).attach('edited', png(), 'm.png').field('annotations', rect)).status).toBe(200);
    expect((await send(tokens.vb, 'b1-u1')).status).toBeGreaterThanOrEqual(403);
    expect((await send(tokens.va, 'b1-u1')).status).toBe(200);
    expect((await unit('SS-01')).currentVersion).toBe(2);
    const sub = (await RecceSubmission.findById(subId).lean())!;
    expect(sub.photos.find((p) => String(p._id) === photoOf['b1-u1'])!.state).toBe('SUPERSEDED');
    expect((await send(tokens.va, 'b1-u1')).status).toBe(409);
    for (const u of (await units()).filter((x) => !['SS-01', 'SS-02'].includes(x.unitId))) expect(u.currentVersion).toBe(1);
  });

  it('a second rejection of SS-01 (on V2) opens a new cycle and ends as V3', async () => {
    expect((await reject(tokens.cs, 'b1', 'SS-01', newId, 'Still blurred', 2)).status).toBe(200);
    const up = await upRep(tokens.va, newId, 'b1', 'b1-u1');
    expect(up.status).toBe(201);
    const id3 = (up.body.data.photos as { id: string; replaces?: string }[]).find((p) => p.replaces === newId)!.id;
    const rect = JSON.stringify([{ id: 'r1', type: 'rectangle', x: 1, y: 2, w: 50, h: 30, color: 4294901760, itemId: 'b1-u1' }]);
    expect((await api().put(`/api/v1/recce/shops/${siteId}/photos/${id3}/annotation`).set(auth(tokens.va)).attach('edited', png(), 'm.png').field('annotations', rect)).status).toBe(200);
    expect((await send(tokens.va, 'b1-u1')).status).toBe(200);
    expect((await unit('SS-01')).currentVersion).toBe(3);
    expect((await RecceSubmission.findById(subId).lean())!.currentVersion).toBe(1);
  });
});

describe('combined photo + measurement rework on ONE board (2026-12-08, Case B)', () => {
  let RecceSubmission: typeof import('../src/modules/recce-review/recceReview.model').RecceSubmission;
  type Unit = U & { fieldKey?: string; reworks?: { status: string }[] };
  const b2u1 = async () => ((await RecceSubmission.findById(subId).lean())!.mediaItems as never as { mediaKey: string; units: Unit[] }[]).find((m) => m.mediaKey === 'b2')!.units[0]!;
  beforeAll(async () => { ({ RecceSubmission } = await import('../src/modules/recce-review/recceReview.model')); });

  it('one target carries both kinds; nothing is sent until the photo is replaced AND the measurement saved; drafts make no version', async () => {
    const u = await b2u1();
    const r = await api().post(`/api/v1/recce-review/submissions/${subId}/units/decision`).set(auth(tokens.ops)).send({
      decision: 'REJECT', units: [{ boardKey: 'b2', unitKey: u.unitId, versionNo: 1 }],
      items: [{ boardKey: 'b2', unitKey: u.unitId, kind: 'PHOTO', ref: photoOf['b2-u1'], reason: 'Blurred' }, { boardKey: 'b2', unitKey: u.unitId, kind: 'MEASUREMENT', field: 'height', reason: 'Height is wrong' }],
      comment: 'Fix photo and height',
    });
    expect(r.status, JSON.stringify(r.body.error)).toBe(200);
    const t = (await detail()).correction.targets.filter((x: { unitKey: string }) => x.unitKey === 'b2-u1');
    expect(t).toHaveLength(1);
    expect(t[0].photos).toHaveLength(1);
    expect(t[0].fields).toEqual([{ field: 'height', reason: 'Height is wrong' }]);
    expect((await send(tokens.va, 'b2-u1')).status).toBe(400); // nothing answered yet
    expect((await measure(tokens.va, { unitKey: 'b2-u1', width: 5 })).status).toBe(403); // only the named field
    expect((await measure(tokens.va, { unitKey: 'b2-u1', height: 3.5 })).status).toBe(200);
    expect((await measure(tokens.va, { unitKey: 'b2-u1', height: 3.5 })).status).toBe(200); // a repeated save is harmless
    expect((await b2u1()).currentVersion).toBe(1); // a draft is never a version
    const s1 = await send(tokens.va, 'b2-u1');
    expect(s1.status).toBe(400);
    expect(s1.body.error.message).toContain('Replace every rejected photo');
    expect((await detail()).correction.targets.some((x: { unitKey: string }) => x.unitKey === 'b2-u1')).toBe(true); // still in rework
  });

  it('after the marked replacement the board is sent alone (V2, new height); a repeat and a late save are refused', async () => {
    const up = await upRep(tokens.va, photoOf['b2-u1']!, 'b2', 'b2-u1');
    expect(up.status).toBe(201);
    const id = (up.body.data.photos as { id: string; replaces?: string }[]).find((p) => p.replaces === photoOf['b2-u1'])!.id;
    const rect = JSON.stringify([{ id: 'r1', type: 'rectangle', x: 1, y: 2, w: 50, h: 30, color: 4294901760, itemId: 'b2-u1' }]);
    expect((await api().put(`/api/v1/recce/shops/${siteId}/photos/${id}/annotation`).set(auth(tokens.va)).attach('edited', png(), 'm.png').field('annotations', rect)).status).toBe(200);
    const s = await send(tokens.va, 'b2-u1');
    expect(s.status, JSON.stringify(s.body.error)).toBe(200);
    const u = await b2u1();
    expect(u.currentVersion).toBe(2);
    expect(u.measurement?.height).toBe(3.5);
    expect(u.correctionDraft).toBeUndefined();
    expect((await send(tokens.va, 'b2-u1')).status).toBe(409);
    expect((await measure(tokens.va, { unitKey: 'b2-u1', height: 4 })).status).toBe(409); // the scope closed with the send
    expect((await b2u1()).measurement?.height).toBe(3.5);
  });
});
