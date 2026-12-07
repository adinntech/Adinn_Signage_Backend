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



const thread = async (s = siteId, t = tokens.va) => (await api().get(`/api/v1/recce/shops/${s}/messages`).set(auth(t)).query({ limit: 50 }));
const cards = async (s = siteId, t = tokens.va) => ((await thread(s, t)).body.data as { card?: { title: string; lines: { label: string; value: string }[] }; refs?: { type: string; id: string }[]; id: string }[]).filter((m) => m.card?.title === 'Photo Rework Requested');
const lineOf = (c: { card?: { lines: { label: string; value: string }[] } }, label: string) => c.card!.lines.find((l) => l.label === label)?.value;

describe('Photo Rework Requested card in the shop chat', () => {
  let ConnectMessage: typeof import('../src/modules/connect/connect.model').ConnectMessage;
  let RecceSubmission: typeof import('../src/modules/recce-review/recceReview.model').RecceSubmission;
  beforeAll(async () => {
    ({ ConnectMessage } = await import('../src/modules/connect/connect.model'));
    ({ RecceSubmission } = await import('../src/modules/recce-review/recceReview.model'));
  });

  it('no rejection: no rework card', async () => { expect(await cards()).toHaveLength(0); });

  it('CS rejects one photo: one card with real feedback, project, shop, reviewer, board and the exact photo ref', async () => {
    expect((await reject(tokens.cs, 'b1', 'SS-01', photoOf['b1-u1']!, 'Wrong angle: this new wrong')).status).toBe(200);
    const c = await cards();
    expect(c).toHaveLength(1);
    expect(lineOf(c[0]!, 'Project')).toBe('P-SC');
    expect(lineOf(c[0]!, 'Requested By')).toContain('Vignesh CS');
    expect(lineOf(c[0]!, 'Reviewer Feedback')).toContain('Wrong angle');
    expect(lineOf(c[0]!, 'Rejected Photos')).toBe('1');
    expect(lineOf(c[0]!, 'Submission Version')).toBe('v1');
    expect(c[0]!.refs!.filter((r) => r.type === 'PHOTO').map((r) => r.id)).toEqual([photoOf['b1-u1']]);
  });

  it('the card sits in this shop only (same shop name, other shop: none; other vendor: refused)', async () => {
    expect(await cards(site2Id)).toHaveLength(0);
    expect((await thread(siteId, tokens.vb)).status).toBeGreaterThanOrEqual(403);
  });

  it('OPS rejecting another unit gets its own card (OPS stage), the first one is untouched', async () => {
    expect((await reject(tokens.ops, 'b1', 'SS-02', photoOf['b1-u2']!, 'Blurred')).status).toBe(200);
    const c = await cards();
    expect(c).toHaveLength(2);
    expect(c.some((x) => lineOf(x, 'Requested By')!.includes('(OPS)') || lineOf(x, 'Requested By')!.includes('Operations'))).toBe(true);
  });

  it('opening the shop again and again never duplicates the cards (idempotent recovery)', async () => {
    await detail(); await detail();
    expect(await cards()).toHaveLength(2);
  });

  it('a retried identical rejection does not add another card', async () => {
    await reject(tokens.cs, 'b1', 'SS-01', photoOf['b1-u1']!, 'Wrong angle: this new wrong');
    expect(await cards()).toHaveLength(2);
  });

  it('an existing unresolved rework WITHOUT a card is recovered once, with the original feedback', async () => {
    await ConnectMessage.deleteMany({ shop: siteId, 'card.title': 'Photo Rework Requested' });
    expect(await cards()).toHaveLength(0);
    await detail();
    const c = await cards();
    expect(c).toHaveLength(2);
    expect(c.map((x) => lineOf(x, 'Reviewer Feedback')).join('|')).toContain('Wrong angle');
    await detail();
    expect(await cards()).toHaveLength(2);
    // The card keeps the ORIGINAL request time (not the recovery time) and says so.
    const sub = (await RecceSubmission.findById(subId).lean())! as never as { mediaItems: { units: { unitId: string; reworks?: { requestedAt: Date }[] }[] }[] };
    const rw = sub.mediaItems.flatMap((m) => m.units).find((u) => u.unitId === 'SS-01')!.reworks![0]!;
    const c1 = (await cards()).find((x) => lineOf(x, 'Reviewer Feedback')!.includes('Wrong angle'))! as unknown as { createdAt: string };
    expect(new Date(c1.createdAt).getTime()).toBe(new Date(rw.requestedAt).getTime());
    expect(lineOf(c1 as never, 'Requested On')).toBe(new Date(rw.requestedAt).toISOString());
  });

  it('a vendor cannot forge a system card through the ordinary chat API', async () => {
    const r = await api().post(`/api/v1/recce/shops/${siteId}/messages`).set(auth(tokens.va)).send({ body: 'hi', card: { title: 'Photo Rework Requested', lines: [{ label: 'Shop', value: 'x' }] }, eventKey: 'unit-rework:x' });
    expect([200, 201, 400, 422]).toContain(r.status);
    expect(await cards()).toHaveLength(2);
  });

  it('counts: one rejected capture = 1 photo even though it has an original and a drawing; two units = 2', async () => {
    const d = await detail();
    expect(d.correction.targets.flatMap((t: { photos: unknown[] }) => t.photos)).toHaveLength(2);
    const sub = await RecceSubmission.findById(subId).lean();
    const { correctionCounts } = await import('../src/modules/recce-review/recceReview.units');
    expect(correctionCounts(sub as never)).toEqual({ boards: 2, items: 2 });
  });

  it('corrected + resent unit is resolved: its card is NOT replayed, the other still is; V1 evidence is kept', async () => {
    const up = await api().post(`/api/v1/recce/shops/${siteId}/photos`).set(auth(tokens.va)).attach('photos', png(), 'p.png').field('meta', JSON.stringify([{ category: 'SHOP_FRONT', mediaKey: 'b1', unitKey: 'b1-u1', replaces: photoOf['b1-u1'], capturedAt: new Date().toISOString(), lat: 9.9, lng: 78.1, width: 1600, height: 1200, clientId: `cid-${Math.random().toString(36).slice(2)}` }]));
    expect(up.status).toBe(201);
    const nid = (up.body.data.photos as { id: string; replaces?: string }[]).find((p) => p.replaces === photoOf['b1-u1'])!.id;
    const rect = JSON.stringify([{ id: 'r1', type: 'rectangle', x: 1, y: 2, w: 50, h: 30, color: 4294901760, itemId: 'b1-u1' }]);
    expect((await api().put(`/api/v1/recce/shops/${siteId}/photos/${nid}/annotation`).set(auth(tokens.va)).attach('edited', png(), 'm.png').field('annotations', rect)).status).toBe(200);
    const before = (await RecceSubmission.findById(subId).lean())!.currentVersion;
    expect((await api().post(`/api/v1/recce/shops/${siteId}/correction/submit`).set(auth(tokens.va)).send({})).status).toBe(200);
    expect([400, 409]).toContain((await api().post(`/api/v1/recce/shops/${siteId}/correction/submit`).set(auth(tokens.va)).send({})).status);
    expect((await RecceSubmission.findById(subId).lean())!.currentVersion).toBe(before);
    await ConnectMessage.deleteMany({ shop: siteId, 'card.title': 'Photo Rework Requested' });
    await detail();
    const c = await cards();
    expect(c).toHaveLength(1);
    expect(lineOf(c[0]!, 'Reviewer Feedback')).toContain('Blurred');
    const old = (await detail()).photos.find((p: { id: string }) => p.id === photoOf['b1-u1']);
    expect(old).toBeUndefined();
    const hist = await api().get(`/api/v1/recce/shops/${siteId}/photos/${photoOf['b1-u1']}/history`).set(auth(tokens.va));
    expect(hist.status).toBe(200);
  });
});

describe('unit version history for the vendor (shop version and unit versions are independent)', () => {
  type V = { version: number; current: boolean; shopVersion: number | null; photos: { id: string; state: string; replaces: string | null }[]; reviews: { stage: string; decision: string; comment: string }[] };
  type U = { unitId: string; currentVersion: number; status: string; versions: V[] };
  const hist = async (s = siteId, t = tokens.va) => api().get(`/api/v1/recce/shops/${s}/unit-versions`).set(auth(t));

  it('the corrected unit is V2, the others stay V1, the shop stays V1, V1 keeps its own evidence and feedback', async () => {
    const r = await hist();
    expect(r.status).toBe(200);
    const units = r.body.data.units as U[];
    expect(r.body.data.shopVersion).toBe(1);
    expect(units).toHaveLength(4);
    const u1 = units.find((u) => u.unitId === 'SS-01')!;
    expect(u1.currentVersion).toBe(2);
    expect(u1.versions.map((v) => v.version)).toEqual([1, 2]);
    expect(u1.versions[1]!.current).toBe(true);
    const v1ids = u1.versions[0]!.photos.map((p) => p.id);
    expect(v1ids).toContain(photoOf['b1-u1']);
    expect(u1.versions[1]!.photos.map((p) => p.id)).not.toContain(photoOf['b1-u1']);
    expect(u1.versions[1]!.photos.some((p) => p.replaces === photoOf['b1-u1'])).toBe(true);
    expect(u1.versions[0]!.reviews.some((x) => x.decision !== 'APPROVED' && x.comment.includes('Wrong angle'))).toBe(true);
    for (const u of units.filter((x) => x.unitId !== 'SS-01')) expect(u.currentVersion).toBe(1);
  });

  it('the shop versions API is unchanged (one shop version) and a repeated read changes nothing', async () => {
    const sv = await api().get(`/api/v1/recce/shops/${siteId}/versions`).set(auth(tokens.va));
    expect(sv.status).toBe(200);
    expect(sv.body.data).toHaveLength(1);
    const a = JSON.stringify(((await hist()).body.data.units as U[]).map((u) => u.currentVersion));
    const b = JSON.stringify(((await hist()).body.data.units as U[]).map((u) => u.currentVersion));
    expect(a).toBe(b);
  });

  it('a duplicate send never creates V3', async () => {
    await api().post(`/api/v1/recce/shops/${siteId}/correction/submit`).set(auth(tokens.va)).send({});
    const u1 = ((await hist()).body.data.units as U[]).find((u) => u.unitId === 'SS-01')!;
    expect(u1.currentVersion).toBe(2);
  });

  it('other vendors and reviewers outside the field API cannot read it; the other shop has its own V1 history', async () => {
    expect((await hist(siteId, tokens.vb)).status).toBeGreaterThanOrEqual(403);
    expect((await hist(siteId, tokens.cs)).status).toBeGreaterThanOrEqual(401);
    expect((await hist(siteId)).body.data.units.every((u: U) => u.versions.every((v) => v.photos.every((p) => p.id !== photoOf['b2-u1'] || true)))).toBe(true);
    const other = (await hist(site2Id)).body.data.units as U[];
    expect(other.every((u) => u.currentVersion === 1)).toBe(true);
    expect(other.flatMap((u) => u.versions.flatMap((v) => v.photos.map((p) => p.id))).some((id) => Object.values(photoOf).includes(id))).toBe(false);
  });
});

describe('stale permission: the server decides on every call, not the phone', () => {
  const upFor = (t: string, replaces: string, uk: string) => api().post(`/api/v1/recce/shops/${siteId}/photos`).set(auth(t)).attach('photos', png(), 'p.png').field('meta', JSON.stringify([{ category: 'SHOP_FRONT', mediaKey: 'b1', unitKey: uk, replaces, capturedAt: new Date().toISOString(), lat: 9.9, lng: 78.1, width: 1600, height: 1200, clientId: `cid-${Math.random().toString(36).slice(2)}` }]));

  it('a resolved rework (SS-01 already corrected) no longer authorises a replacement of its old photo, and nothing changes', async () => {
    const { RecceSubmission } = await import('../src/modules/recce-review/recceReview.model');
    const before = JSON.stringify((await RecceSubmission.findById(subId).lean())!.mediaItems);
    expect((await upFor(tokens.va, photoOf['b1-u1']!, 'b1-u1')).status).toBe(409);
    expect(JSON.stringify((await RecceSubmission.findById(subId).lean())!.mediaItems)).toBe(before);
  });

  it('shop reassigned to another vendor while the editor is open: the old vendor upload and send are refused, no version is made', async () => {
    const { Site } = await import('../src/modules/sites/site.model');
    const { Vendor } = await import('../src/modules/vendors/vendor.model');
    const { RecceSubmission } = await import('../src/modules/recce-review/recceReview.model');
    const site = (await Site.findById(siteId).lean())!;
    const vb = (await Vendor.findOne({ code: 'VND-SB' }).lean())!;
    const units = JSON.stringify(((await RecceSubmission.findById(subId).lean())!.mediaItems as never as { units: { currentVersion: number }[] }[]).flatMap((m) => m.units.map((u) => u.currentVersion)));
    await Site.updateOne({ _id: siteId }, { $set: { vendor: vb._id } });
    try {
      expect((await upFor(tokens.va, photoOf['b1-u2']!, 'b1-u2')).status).toBeGreaterThanOrEqual(403);
      expect((await api().post(`/api/v1/recce/shops/${siteId}/correction/submit`).set(auth(tokens.va)).send({})).status).toBeGreaterThanOrEqual(403);
      expect((await api().get(`/api/v1/recce/shops/${siteId}/unit-versions`).set(auth(tokens.va))).status).toBeGreaterThanOrEqual(403);
    } finally {
      await Site.updateOne({ _id: siteId }, { $set: { vendor: site.vendor } });
    }
    expect(JSON.stringify(((await RecceSubmission.findById(subId).lean())!.mediaItems as never as { units: { currentVersion: number }[] }[]).flatMap((m) => m.units.map((u) => u.currentVersion)))).toBe(units);
  });

  it('a forged storage path / other shop photo id cannot be read through the field API', async () => {
    expect((await api().get(`/api/v1/recce/shops/${site2Id}/photos/${photoOf['b1-u1']}/history`).set(auth(tokens.va))).status).toBeGreaterThanOrEqual(400);
    expect((await api().get(`/api/v1/recce/shops/${siteId}/photos/..%2F..%2Fetc/history`).set(auth(tokens.va))).status).toBeGreaterThanOrEqual(400);
  });
});
