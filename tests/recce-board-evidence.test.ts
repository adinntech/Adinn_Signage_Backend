import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import type { Express } from 'express';

/**
 * One unit per quantity (2026-12-05): a board of quantity 2 holds two units, each with its OWN size, installation, answers, photos and
 * 2D / 3D pictures. Older phones (no units, no unitKey) must keep working: their photos belong to the board's first unit.
 * Runs on an in-memory database only; never touches Atlas.
 */
let mongod: MongoMemoryServer;
let app: Express;
let disconnectDb: () => Promise<unknown>;
let root: string;
let token = '';
let siteId = '';
const api = () => request(app);
const auth = () => ({ Authorization: `Bearer ${token}` });

let n = 0;
const png = () => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(`unit-${++n}-${Math.random()}`)]);
const meta = (category: string, mediaKey: string, unitKey?: string) =>
  JSON.stringify([{ category, mediaKey, ...(unitKey ? { unitKey } : {}), capturedAt: new Date().toISOString(), lat: 9.9, lng: 78.1, width: 1600, height: 1200, clientId: `cid-${Math.random().toString(36).slice(2)}-${n}` }]);
const upload = (category: string, mediaKey: string, unitKey?: string) => api().post(`/api/v1/recce/shops/${siteId}/photos`).set(auth()).attach('photos', png(), 'p.png').field('meta', meta(category, mediaKey, unitKey));
const render = (mediaKey: string, kind: '2d' | '3d', unitKey?: string) => api().put(`/api/v1/recce/shops/${siteId}/boards/${mediaKey}/renders/${kind}${unitKey ? `?unitKey=${unitKey}` : ''}`).set(auth()).attach('file', png(), 'r.png');
const saveBoards = (mediaItems: Record<string, unknown>[]) => api().put(`/api/v1/recce/shops/${siteId}/draft`).set(auth()).send({ mediaItems });
const detail = async () => (await api().get(`/api/v1/recce/shops/${siteId}`).set(auth())).body.data;
const boardOf = async (key: string) => (await detail()).boards.find((b: { key: string }) => b.key === key);

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'recce-bev-'));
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

  const vendor = await Vendor.create({ code: 'VND-B', name: 'VND-B', nameKey: 'VND-B', type: 'ORGANIZATION', mobile: '9000000004', status: 'ACTIVE', kyc: { pan: true, gst: true, bank: true, address: true } });
  const ops = await User.create({ name: 'OPS', email: 'ops@t.com', role: 'OPERATIONS', passwordHash: await hashPassword('Passw0rd!x') });
  await User.create({ name: 'VA', email: 'va@t.com', role: 'VENDOR', vendorId: vendor._id, passwordHash: await hashPassword('Passw0rd!x') });
  token = (await api().post('/api/v1/auth/login').send({ email: 'va@t.com', password: 'Passw0rd!x' })).body.data.accessToken;
  const client = await Client.create({ name: 'Amul', code: 'AM' });
  const project = await Project.create({ code: 'P-BEV', name: 'Units', client: client._id, status: 'IN_PROGRESS', assignedTo: ops._id, createdBy: ops._id, requirementType: 'SHOP_DETAILS' });
  siteId = String((await Site.create({ project: project._id, seq: 1, siteCode: 'P-BEV-S1', scenario: 'MEASUREMENT_REQUIRED', shopName: 'Shop U1', boardType: 'GSB Single Side', quantity: 2, district: 'Madurai', lat: 9.9, lng: 78.1, channel: 'VENDOR', vendor: vendor._id }))._id);
});
afterAll(async () => {
  await disconnectDb();
  await mongod.stop();
  fs.rmSync(root, { recursive: true, force: true });
});

const ANSWERS = { ladderRequired: 'NO', scaffoldingRequired: 'NO', craneRequired: 'NO', hydraRequired: 'NO', manualInstallationPossible: 'YES' };
const NLB = (qty: number, sizes: [number, number][], inst: string[]) => ({
  key: 'b1', name: 'NLB Single Side', mediaType: 'NLB', seq: 1, quantity: qty, sided: 'SINGLE', unit: 'FT',
  units: sizes.map(([w, h], i) => ({ key: `b1-u${i + 1}`, unitNo: i + 1, width: w, height: h, unit: 'FT', installationType: inst[i], answers: [] })),
});
const RECT = (unit: string | null, extra: Record<string, unknown> = {}) => ({ id: `r-${Math.random().toString(36).slice(2)}`, type: 'rectangle', x: 1, y: 2, w: 50, h: 30, color: 4294901760, ...(unit ? { itemId: unit } : {}), ...extra });
const photoUp = async (unit: string | undefined, category = 'SHOP_FRONT') => {
  const r = await upload(category, 'b1', unit);
  expect(r.status).toBe(201);
  return (r.body.data.photos as { id: string; unitKey: string | null }[]).find((p) => p.unitKey === (unit ?? null) && true)!;
};
const mark = (photoId: string, marks: unknown[], withCopy = true) => {
  let r = api().put(`/api/v1/recce/shops/${siteId}/photos/${photoId}/annotation`).set(auth());
  if (withCopy) r = r.attach('edited', png(), 'm.png');
  return r.field('annotations', JSON.stringify(marks));
};
const submitNow = async (key: string) => {
  await api().put(`/api/v1/recce/shops/${siteId}/draft`).set(auth()).send({ installation: ANSWERS }).expect(200);
  return api().post(`/api/v1/recce/shops/${siteId}/submit`).set(auth()).send({ idempotencyKey: key });
};
const lines = (r: { body: { error?: { details?: { message: string }[] } } }) => (r.body.error?.details ?? []).map((d) => d.message);

describe('every physical board needs its own photo and marking', () => {
  it('quantity 2, different sizes and installations: Board 01 complete, Board 02 has nothing -> refused naming Board 02', async () => {
    expect((await saveBoards([NLB(2, [[6, 4], [3, 2]], ['wall_mount', 'shop_fascia'])])).status).toBe(200);
    expect((await upload('NAME_BOARD', 'b1', 'b1-u1')).status).toBe(201); // the office-required shop name board photo (an existing rule)
    const p1 = (await photoUp('b1-u1'));
    expect((await mark(p1.id, [RECT('b1-u1')])).status).toBe(200);
    const r = await submitNow('key-bev-1');
    expect(r.status).toBe(422);
    expect(r.body.error.code).toBe('BOARD_EVIDENCE_MISSING');
    expect(lines(r)).toEqual(['Capture at least one site photo for NLB Single Side 02']);
  });

  it('Board 01 with two more photos does not help Board 02; progress shows 1 of 2 boards', async () => {
    // a photo can only be tagged with a board of its own line
    expect((await upload('SHOP_FRONT', 'b1', 'b1-u9')).status).toBe(400);
    expect([400, 422]).toContain((await upload('SHOP_FRONT', 'b1', '../../etc')).status);
    expect((await upload('SHOP_FRONT', 'nope', 'b1-u1')).status).toBe(400);
    await photoUp('b1-u1', 'LEFT_SIDE');
    await photoUp('b1-u1', 'RIGHT_SIDE');
    const d = await detail();
    expect(d.progress.boards.map((b: { unitKey: string; photos: number; complete: boolean }) => [b.unitKey, b.photos, b.complete])).toEqual([['b1-u1', 4, true], ['b1-u2', 0, false]]);
    expect(d.status).not.toBe('READY_TO_SUBMIT');
    expect(lines(await submitNow('key-bev-2'))).toEqual(['Capture at least one site photo for NLB Single Side 02']);
  });

  it('a photo for Board 02 without its marking is still refused, with the marking message', async () => {
    const p2 = await photoUp('b1-u2');
    expect(lines(await submitNow('key-bev-3'))).toEqual(['Complete the signage marking for NLB Single Side 02']);
    // Board 01's rectangle, an arrow, or text on Board 02's photo never count for Board 02
    for (const marks of [[RECT('b1-u1')], [{ id: 'a', type: 'arrow', x: 1, y: 1, x2: 5, y2: 5, itemId: 'b1-u2' }], [{ id: 't', type: 'text', x: 1, y: 1, text: 'hi', itemId: 'b1-u2' }], [RECT('b1-u2', { w: 0, h: 0 })], [RECT(null)]]) {
      expect((await mark(p2.id, marks)).status).toBe(200);
      expect(lines(await submitNow(`key-bev-x-${Math.random()}`)), JSON.stringify(marks).slice(0, 40)).toEqual(['Complete the signage marking for NLB Single Side 02']);
    }
    expect((await mark(p2.id, [RECT('b1-u2')])).status).toBe(200);
  });

  it('both boards own a photo and a marking: the submit is accepted', async () => {
    const r = await submitNow('key-bev-ok');
    expect(r.status, JSON.stringify(r.body.error)).toBe(200);
    expect(r.body.data.version).toBe(1);
  });
});

describe('boardEvidence rule (pure)', () => {
  let boardEvidence: typeof import('../src/modules/recce-review/recceReview.common').boardEvidence;
  let boardEvidenceProblems: typeof import('../src/modules/recce-review/recceReview.common').boardEvidenceProblems;
  beforeAll(async () => {
    ({ boardEvidence, boardEvidenceProblems } = await import('../src/modules/recce-review/recceReview.common'));
  });
  const id = () => Math.random().toString(36).slice(2) as never;
  const line = (n: number) => ({ key: 'm1', name: 'NLB', units: Array.from({ length: n }, (_, i) => ({ key: `m1-u${i + 1}`, unitNo: i + 1 })) }) as never;
  const ph = (unitKey: string | null, o: Record<string, unknown> = {}) => ({ _id: id(), mediaKey: 'm1', unitKey, category: 'SHOP_FRONT', state: 'DRAFT', annotations: [], ...o }) as never;
  const rect = (u: string) => [{ type: 'rectangle', itemId: u, w: 5, h: 5 }];
  const done = (n: number, photos: unknown[]) => boardEvidence([line(n)], photos as never).map((r) => r.complete);

  it.each([1, 2, 3, 4])('quantity %i needs %i separate photos and markings, one per board', (n) => {
    const all = Array.from({ length: n }, (_, i) => ph(`m1-u${i + 1}`, { annotations: rect(`m1-u${i + 1}`) }));
    expect(done(n, all).every(Boolean)).toBe(true);
    expect(done(n, all.slice(1)).filter(Boolean)).toHaveLength(n - 1);
    expect(done(n, [])).toEqual(Array(n).fill(false));
  });

  it('the total count is never what is checked: 3 photos on Board 01, none on Board 02', () => {
    const three = [ph('m1-u1', { annotations: rect('m1-u1') }), ph('m1-u1'), ph('m1-u1')];
    expect(done(2, three)).toEqual([true, false]);
  });

  it('one capture cannot serve two boards even when both are drawn on it (it belongs to ONE board)', () => {
    const shared = ph('m1-u1', { annotations: [...rect('m1-u1'), ...rect('m1-u2')] });
    expect(done(2, [shared])).toEqual([true, false]);
  });

  it('a photo without a board belongs to the first board; one without a line to none; removed, superseded and render pictures never count', () => {
    expect(done(2, [ph(null, { annotations: rect('m1-u1') })])).toEqual([true, false]);
    expect(done(1, [ph('m1-u1', { mediaKey: null, annotations: rect('m1-u1') })])).toEqual([false]);
    for (const x of [{ state: 'REMOVED' }, { state: 'SUPERSEDED' }, { category: 'DRAWING_2D' }]) expect(done(1, [ph('m1-u1', { annotations: rect('m1-u1'), ...x })])).toEqual([false]);
  });

  it('a marked copy with no vector marks (a perspective placement) counts; an unlinked rectangle only on a single-board line', () => {
    expect(done(1, [ph('m1-u1', { edited: { key: 'k' } })])).toEqual([true]);
    expect(done(1, [ph('m1-u1', { annotations: [{ type: 'rectangle', w: 5, h: 5 }] })])).toEqual([true]);
    expect(done(2, [ph('m1-u1', { annotations: [{ type: 'rectangle', w: 5, h: 5 }] })])).toEqual([false, false]);
  });

  it('a line that sends no units (older phone) is not checked here, and the message names the board', () => {
    expect(boardEvidence([{ key: 'm1', name: 'NLB' } as never], [])).toEqual([]);
    expect(boardEvidenceProblems(boardEvidence([line(2)], [])).map((p) => p.message)).toEqual(['Capture at least one site photo for NLB 01', 'Capture at least one site photo for NLB 02']);
  });
});
