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
const png = () => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(`pr-${++n}-${Math.random()}`)]);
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
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'recce-pr-'));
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
  const va = await Vendor.create({ code: 'VND-PA', name: 'VND-PA', nameKey: 'VND-PA', type: 'ORGANIZATION', mobile: '9000000041', status: 'ACTIVE', kyc });
  const vb = await Vendor.create({ code: 'VND-PB', name: 'VND-PB', nameKey: 'VND-PB', type: 'ORGANIZATION', mobile: '9000000042', status: 'ACTIVE', kyc });
  const pw = await hashPassword('Passw0rd!x');
  const ops = await User.create({ name: 'OPS', email: 'ops-p@t.com', role: 'OPERATIONS', passwordHash: pw });
  const cs = await User.create({ name: 'Vignesh CS', email: 'cs-p@t.com', role: 'CLIENT_SERVICING', passwordHash: pw });
  const uva = await User.create({ name: 'VA', email: 'va-p@t.com', role: 'VENDOR', vendorId: va._id, passwordHash: pw });
  const uvb = await User.create({ name: 'VB', email: 'vb-p@t.com', role: 'VENDOR', vendorId: vb._id, passwordHash: pw });
  const login = async (email: string) => (await api().post('/api/v1/auth/login').send({ email, password: 'Passw0rd!x' })).body.data.accessToken as string;
  tokens = { va: await login('va-p@t.com'), vb: await login('vb-p@t.com'), ops: await login('ops-p@t.com'), cs: await login('cs-p@t.com') };
  ids = { va: String(uva._id), vb: String(uvb._id), ops: String(ops._id), cs: String(cs._id) };
  const client = await Client.create({ name: 'Novateur', code: 'NV' });
  const project = await Project.create({ code: 'P-PR', name: 'Partial', client: client._id, status: 'IN_PROGRESS', assignedTo: ops._id, createdBy: cs._id as never, requirementType: 'SHOP_DETAILS' });
  const mk = (seq: number, vendor: import('mongoose').Types.ObjectId) => Site.create({ project: project._id, seq, siteCode: `P-PR-S${seq}`, scenario: 'MEASUREMENT_REQUIRED', shopName: 'Iruvar Paintings & Hardware', boardType: 'GSB Single Side', quantity: 2, district: 'Madurai', lat: 9.9, lng: 78.1, channel: 'VENDOR', vendor });
  siteId = String((await mk(1, va._id))._id);
  site2Id = String((await mk(2, va._id))._id); // same shop name, same project: must stay untouched
  Object.assign(photoOf, await submitFourUnits(siteId, tokens.va, 'pr-key-0001'));
  await submitFourUnits(site2Id, tokens.va, 'pr-key-0002');
  const { RecceSubmission } = await import('../src/modules/recce-review/recceReview.model');
  subId = String((await RecceSubmission.findOne({ site: siteId }).select('_id').lean())!._id);
});
afterAll(async () => {
  await disconnectDb();
  await mongod.stop();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('one board sent back while the others still wait', () => {
  let Notification: typeof import('../src/modules/notifications/notification.model').Notification;
  let RecceSubmission: typeof import('../src/modules/recce-review/recceReview.model').RecceSubmission;
  type OpenRework = { id: string; status: string; instructions: string; items: { photo: string; type: string }[] };
  const rework = (d: { reworks: OpenRework[] }) => d.reworks.filter((r) => r.status === 'OPEN');
  /** The first request; fails clearly when there is none (the length is asserted just before). */
  const firstOf = (list: OpenRework[]) => {
    const r = list[0];
    if (!r) throw new Error('Expected an open rework request');
    return r;
  };
  beforeAll(async () => {
    ({ Notification } = await import('../src/modules/notifications/notification.model'));
    ({ RecceSubmission } = await import('../src/modules/recce-review/recceReview.model'));
  });

  it('before any review: waiting for review, no rework shown', async () => {
    const d = await detail();
    expect(d.rawStatus).toBe('SUBMITTED');
    expect(rework(d)).toHaveLength(0);
  });

  it('Client Servicing sends SS-01 back: the shop stays open and locked, but the phone sees the rework, the exact photo and the reason, and is notified', async () => {
    const r = await reject(tokens.cs, 'b1', 'SS-01', photoOf['b1-u1']!, 'Wrong angle: this new wrong');
    expect(r.status, JSON.stringify(r.body.error)).toBe(200);
    const sub = await RecceSubmission.findOne({ site: siteId }).select('status reworks').lean();
    expect(['SUBMITTED', 'UNDER_REVIEW']).toContain(sub!.status);
    expect(sub!.reworks ?? []).toHaveLength(0); // nothing stored on the shop: the state machine is unchanged

    const d = await detail();
    expect(['SUBMITTED', 'UNDER_REVIEW']).toContain(d.rawStatus);
    expect(d.editable).toBe(false); // no lock was opened
    const open = rework(d);
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ versionNo: 1, stage: 'CS', status: 'OPEN' });
    expect(firstOf(open).instructions).toContain('Wrong angle: this new wrong');
    expect(firstOf(open).items).toHaveLength(1);
    expect(firstOf(open).items[0]).toMatchObject({ photo: photoOf['b1-u1'], type: 'REPLACE_PHOTO' });
    const flagged = (d.photos as { id: string; review: { status: string; openRework: { note: string } | null } }[]).filter((p) => p.review.status === 'REWORK_REQUIRED');
    expect(flagged.map((p) => p.id)).toEqual([photoOf['b1-u1']]); // only the exact rejected photo
    expect(flagged[0]!.review.openRework!.note).toContain('Wrong angle');
    // the id is stable: another refresh is the same request, never a "new" one
    expect(firstOf(rework(await detail())).id).toBe(firstOf(open).id);

    const notes = await Notification.find({ recipient: ids.va, title: 'Rework required' }).lean();
    expect(notes).toHaveLength(1);
    expect(notes[0]!.body).toContain('Iruvar Paintings');
    expect(notes[0]!.body).toContain('SS-01');
    expect(await Notification.countDocuments({ recipient: ids.vb })).toBe(0); // never another vendor login
    expect(await Notification.countDocuments({ recipient: ids.cs, title: 'Rework required' })).toBe(0); // never the reviewer
  });

  it('only the vendor of the shop sees it; another vendor and the same-named shop next to it do not', async () => {
    expect((await api().get(`/api/v1/recce/shops/${siteId}`).set(auth(tokens.vb))).status).toBe(404);
    const other = await detail(site2Id);
    expect(rework(other)).toHaveLength(0);
    expect((other.photos as { review: { status: string } }[]).every((p) => p.review.status !== 'REWORK_REQUIRED')).toBe(true);
  });

  it('the shop stays locked for the vendor: edits, new photos and annotation changes are still refused', async () => {
    expect((await api().put(`/api/v1/recce/shops/${siteId}/draft`).set(auth(tokens.va)).send({ notes: 'x' })).status).toBe(409);
    expect((await api().post(`/api/v1/recce/shops/${siteId}/photos`).set(auth(tokens.va)).attach('photos', png(), 'p.png').field('meta', meta('SHOP_FRONT', 'b1', 'b1-u1'))).status).toBeGreaterThanOrEqual(400);
    expect((await api().post(`/api/v1/recce/shops/${siteId}/submit`).set(auth(tokens.va)).send({ idempotencyKey: 'pr-key-locked-1' })).status).toBeGreaterThanOrEqual(400);
  });

  it('Recce Operations sends DS-01 back: a second notification, one combined open request naming both boards', async () => {
    const r = await reject(tokens.ops, 'b2', 'DS-01', photoOf['b2-u1']!, 'Blurry photo');
    expect(r.status, JSON.stringify(r.body.error)).toBe(200);
    const d = await detail();
    expect(['SUBMITTED', 'UNDER_REVIEW']).toContain(d.rawStatus);
    const open = rework(d);
    expect(open).toHaveLength(1);
    expect(firstOf(open).items.map((i) => i.photo).sort()).toEqual([photoOf['b1-u1']!, photoOf['b2-u1']!].sort());
    const flagged = (d.photos as { id: string; review: { status: string } }[]).filter((p) => p.review.status === 'REWORK_REQUIRED').map((p) => p.id).sort();
    expect(flagged).toEqual([photoOf['b1-u1']!, photoOf['b2-u1']!].sort());
    expect(await Notification.countDocuments({ recipient: ids.va, title: 'Rework required' })).toBe(2);
  });

  it('when every board is decided the normal rework round takes over: shop in rework (locked to the rejected items), one real request, no advisory copy', async () => {
    expect((await reject(tokens.cs, 'b1', 'SS-02', photoOf['b1-u2']!, 'Too dark')).status).toBe(200);
    expect((await reject(tokens.cs, 'b2', 'DS-02', photoOf['b2-u2']!, 'Cut off')).status).toBe(200);
    const sub = await RecceSubmission.findOne({ site: siteId }).select('status reworks').lean();
    expect(sub!.status).toBe('REWORK_REQUIRED');
    expect(sub!.reworks).toHaveLength(1);
    const d = await detail();
    expect(d.editable).toBe(false); // named photo rework: only the rejected items may be corrected (2026-12-09)
    expect(d.correction.targets.length).toBeGreaterThan(0);
    expect(rework(d)).toHaveLength(1);
    expect(firstOf(rework(d)).id).toBe(String(sub!.reworks![0]!._id));
    expect(await Notification.countDocuments({ recipient: ids.va, kind: 'RECCE_REVIEWED' })).toBeGreaterThanOrEqual(3);
  });

  it('a shop with no rejected board never gets an advisory request (second shop, untouched)', async () => {
    expect(rework(await detail(site2Id))).toHaveLength(0);
    expect((await detail(site2Id)).rawStatus).toBe('SUBMITTED');
  });
});
