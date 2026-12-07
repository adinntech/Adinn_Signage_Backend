import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import type { Express } from 'express';

/** Angle numbering ("Front view #2"): server-allocated per (shop, board, angle), stable, never reused. In-memory MongoDB only. */
let mongod: MongoMemoryServer;
let app: Express;
let disconnectDb: () => Promise<unknown>;
let root: string;
let token = '';
let siteId = '';
const sites: Record<string, string> = {};
const tokens: Record<string, string> = {};
const api = () => request(app);

const tail = (s: string) => Buffer.from(`${s}-${Math.random()}`);
const BYTES = {
  jpeg: Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), tail('jpeg')]),
  png: Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), tail('png')]),
  webp: Buffer.concat([Buffer.from('RIFF'), Buffer.from([0, 0, 0, 0]), Buffer.from('WEBP'), tail('webp')]),
  gif: Buffer.concat([Buffer.from('GIF89a'), tail('gif')]),
  bmp: Buffer.concat([Buffer.from('BM'), Buffer.from([0, 0, 0, 0, 0, 0, 0, 0]), tail('bmp-body')]),
  heic: Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypheic'), tail('heic')]),
};
const NOT_A_PICTURE = Buffer.concat([Buffer.from('PK'), tail('zip')]);
const SCRIPT = Buffer.from('MZ-not-a-picture-' + 'x'.repeat(40));

const metaOf = (category: string, extra: Record<string, unknown> = {}) => ({ category, mediaKey: 'm1', capturedAt: new Date().toISOString(), lat: 9.9, lng: 78.1, width: 1600, height: 1200, clientId: `cid-${Math.random().toString(36).slice(2)}`, ...extra });
const meta = (category: string) => JSON.stringify([metaOf(category)]);
const send = (data: Buffer, name: string, category: string) =>
  api().post(`/api/v1/recce/shops/${siteId}/photos`).set({ Authorization: `Bearer ${token}` }).attach('photos', data, name).field('meta', meta(category));

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'recce-photo-numbering-'));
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

  const vendor = await Vendor.create({ code: 'VND-T', name: 'VND-T', nameKey: 'VND-T', type: 'ORGANIZATION', mobile: '9000000001', status: 'ACTIVE', kyc: { pan: true, gst: true, bank: true, address: true } });
  const ops = await User.create({ name: 'OPS', email: 'ops@t.com', role: 'OPERATIONS', passwordHash: await hashPassword('Passw0rd!x') });
  await User.create({ name: 'VA', email: 'va@t.com', role: 'VENDOR', vendorId: vendor._id, passwordHash: await hashPassword('Passw0rd!x') });
  const cs = await User.create({ name: 'CS', email: 'cs@t.com', role: 'CLIENT_SERVICING', passwordHash: await hashPassword('Passw0rd!x') });
  await User.create({ name: 'ADMIN', email: 'admin@t.com', role: 'SUPER_ADMIN', passwordHash: await hashPassword('Passw0rd!x') });
  for (const [key, email] of [['VA', 'va@t.com'], ['OPS', 'ops@t.com'], ['CS', 'cs@t.com'], ['ADMIN', 'admin@t.com']] as const) {
    tokens[key] = (await api().post('/api/v1/auth/login').send({ email, password: 'Passw0rd!x' })).body.data.accessToken;
  }
  token = tokens.VA!;
  const client = await Client.create({ name: 'Amul', code: 'AM' });
  const project = await Project.create({ code: 'P-NUM', name: 'Types', client: client._id, status: 'IN_PROGRESS', assignedTo: ops._id, createdBy: cs._id, requirementType: 'SHOP_DETAILS' });
  // S1 is the shop of the upload-format tests; S2..S6 are one shop each for the seven-photo tests below (each starts empty).
  const mkSite = async (seq: number) => String((await Site.create({ project: project._id, seq, siteCode: `P-NUM-S${seq}`, scenario: 'MEASUREMENT_REQUIRED', shopName: `Shop T${seq}`, boardType: 'GSB Single Side', quantity: 2, district: 'Madurai', lat: 9.9, lng: 78.1, channel: 'VENDOR', vendor: vendor._id }))._id);
  siteId = await mkSite(1);
  for (const seq of [2, 3]) sites[`S${seq}`] = await mkSite(seq);
});
afterAll(async () => {
  await disconnectDb();
  await mongod.stop();
  fs.rmSync(root, { recursive: true, force: true });
});

const bearer = (who: string) => ({ Authorization: `Bearer ${tokens[who]}` });
const shopUrl = (id: string) => `/api/v1/recce/shops/${id}`;
type Row = { id: string; category: string; angleNo: number | null; url: string | null; editedUrl: string | null };
const detailOf = async (id: string) => (await api().get(shopUrl(id)).set(bearer('VA'))).body.data;
const photosOf = async (id: string) => (await detailOf(id)).photos as Row[];
const up = (id: string, category: string, extra: Record<string, unknown> = {}) =>
  api().post(`${shopUrl(id)}/photos`).set(bearer('VA')).attach('photos', Buffer.concat([BYTES.png, tail('n')]), 'p.png').field('meta', JSON.stringify([metaOf(category, extra)]));
const noOf = (rows: Row[], clientless: string) => rows.filter((p) => p.category === clientless).map((p) => p.angleNo);

describe('angle numbering', () => {
  it('each angle has its own sequence: F, L, F, R, L, F gives F#1 L#1 F#2 R#1 L#2 F#3', async () => {
    const S = sites.S2!;
    const order = ['SHOP_FRONT', 'LEFT_SIDE', 'SHOP_FRONT', 'RIGHT_SIDE', 'LEFT_SIDE', 'SHOP_FRONT'];
    const got: number[] = [];
    for (const c of order) {
      const r = await up(S, c);
      expect(r.status).toBe(201);
      const rows = (r.body.data.photos as Row[]).filter((p) => p.category === c);
      got.push(Math.max(...rows.map((p) => p.angleNo ?? 0)));
    }
    expect(got).toEqual([1, 1, 2, 1, 2, 3]);
  });

  it('a retry of the same upload (same clientId) stores one photo with one number', async () => {
    const S = sites.S3!;
    const m = metaOf('BACK_VIEW', { clientId: 'cid-retry-1' });
    const send = () => api().post(`${shopUrl(S)}/photos`).set(bearer('VA')).attach('photos', BYTES.jpeg, 'p.jpg').field('meta', JSON.stringify([m]));
    expect((await send()).status).toBe(201);
    expect((await send()).status).toBe(201);
    expect(noOf(await photosOf(S), 'BACK_VIEW')).toEqual([1]);
  });

  it('a number sent by the client is ignored; the server allocates', async () => {
    const S = sites.S3!;
    const r = await up(S, 'CLOSE_UP', { angleNo: 99, seq: 99 });
    expect(r.status).toBe(201);
    expect(noOf(r.body.data.photos as Row[], 'CLOSE_UP')).toEqual([1]);
  });

  it('numbers are independent per shop', async () => {
    expect(noOf(await photosOf(sites.S3!), 'SHOP_FRONT')).toEqual([]);
    const r = await up(sites.S3!, 'SHOP_FRONT');
    expect(noOf(r.body.data.photos as Row[], 'SHOP_FRONT')).toEqual([1]);
  });

  it('concurrent uploads of one angle never get the same number', async () => {
    const S = siteId;
    const res = await Promise.all(Array.from({ length: 6 }, () => up(S, 'LONG_SHOT')));
    expect(res.every((r) => r.status === 201)).toBe(true);
    const nos = noOf(await photosOf(S), 'LONG_SHOT');
    expect(nos).toHaveLength(6);
    expect(new Set(nos).size).toBe(6);
    expect([...nos].sort()).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('delete #2: #1 and #3 keep their numbers and the next photo is #4 (a number is never reused)', async () => {
    const S = sites.S2!;
    const fronts = (await photosOf(S)).filter((p) => p.category === 'SHOP_FRONT');
    expect(fronts.map((p) => p.angleNo).sort()).toEqual([1, 2, 3]);
    const second = fronts.find((p) => p.angleNo === 2)!;
    expect((await api().delete(`${shopUrl(S)}/photos/${second.id}`).set(bearer('VA'))).status).toBe(200);
    expect(noOf(await photosOf(S), 'SHOP_FRONT').sort()).toEqual([1, 3]);
    const r = await up(S, 'SHOP_FRONT');
    expect(noOf(r.body.data.photos as Row[], 'SHOP_FRONT').sort()).toEqual([1, 3, 4]);
  });

  it('annotating keeps the number and the original file, and a second marked copy replaces the first', async () => {
    const S = sites.S2!;
    const { Types } = await import('mongoose');
    void Types;
    const { RecceSubmission } = await import('../src/modules/recce-review/recceReview.model');
    const target = (await photosOf(S)).find((p) => p.category === 'LEFT_SIDE' && p.angleNo === 2)!;
    const keyOf = async () => {
      const sub = await RecceSubmission.findOne({ site: S }).lean();
      const ph = sub!.photos.find((p) => String(p._id) === target.id)! as unknown as { original: { key: string; sha256?: string }; edited?: { key: string } };
      return { original: ph.original.key, sha: ph.original.sha256, edited: ph.edited?.key };
    };
    const before = await keyOf();
    const mark = (n: number) => api().put(`${shopUrl(S)}/photos/${target.id}/annotation`).set(bearer('VA'))
      .attach('edited', Buffer.concat([BYTES.png, tail(`marked-${n}`)]), 'marked.png')
      .field('annotations', JSON.stringify([{ id: `a${n}`, type: 'rectangle', x: 1, y: 2, w: 30, h: 40, color: 4294901760, itemId: 'm1_u1' }]));
    expect((await mark(1)).status).toBe(200);
    const one = await keyOf();
    expect((await mark(2)).status).toBe(200);
    const two = await keyOf();
    expect(one.original).toBe(before.original);
    expect(two.original).toBe(before.original);
    expect(two.sha).toBe(before.sha);
    expect(two.edited).toBeTruthy();
    expect(two.edited).not.toBe(one.edited); // one active drawing photo, replaced
    const now = (await photosOf(S)).find((p) => p.id === target.id)!;
    expect(now.angleNo).toBe(2);
    expect(now.editedUrl).toBeTruthy();
    // removing every mark removes the drawing photo; the original and the number stay
    const clear = await api().put(`${shopUrl(S)}/photos/${target.id}/annotation`).set(bearer('VA')).field('annotations', '[]');
    expect(clear.status).toBe(200);
    const cleared = (await photosOf(S)).find((p) => p.id === target.id)!;
    expect(cleared).toMatchObject({ angleNo: 2, editedUrl: null });
    expect(cleared.url).toBeTruthy();
    expect((await keyOf()).original).toBe(before.original);
  });

  it('moving a photo to another angle takes the next number there and leaves the others alone', async () => {
    const S = sites.S3!;
    const rows = await photosOf(S);
    const mover = rows.find((p) => p.category === 'CLOSE_UP')!;
    const r = await api().patch(`${shopUrl(S)}/photos/${mover.id}`).set(bearer('VA')).send({ category: 'SHOP_FRONT', angleNo: 7 });
    expect(r.status).toBe(200);
    const after = r.body.data.photos as Row[];
    const moved = after.find((p) => p.id === mover.id)!;
    expect(moved.category).toBe('SHOP_FRONT');
    expect(moved.angleNo).toBe(2); // S3 already held Front view #1; the client-sent 7 is ignored
    expect(noOf(after, 'BACK_VIEW')).toEqual([1]);
  });

  it('security: another role cannot upload, another shop\'s photo id is not found, a malformed file is refused', async () => {
    expect((await api().post(`${shopUrl(sites.S2!)}/photos`).set(bearer('OPS')).attach('photos', BYTES.png, 'p.png').field('meta', JSON.stringify([metaOf('SHOP_FRONT')]))).status).toBe(403);
    const other = (await photosOf(sites.S3!))[0]!;
    expect((await api().patch(`${shopUrl(sites.S2!)}/photos/${other.id}`).set(bearer('VA')).send({ category: 'LEFT_SIDE' })).status).toBe(404);
    expect((await api().put(`${shopUrl(sites.S2!)}/photos/${other.id}/annotation`).set(bearer('VA')).field('annotations', '[]')).status).toBe(404);
    const bad = await api().post(`${shopUrl(sites.S2!)}/photos`).set(bearer('VA')).attach('photos', NOT_A_PICTURE, '../../evil.jpg').field('meta', JSON.stringify([metaOf('SHOP_FRONT')]));
    expect(bad.status).toBe(400);
    expect((await api().post(`${shopUrl(sites.S2!)}/photos`).attach('photos', BYTES.png, 'p.png').field('meta', JSON.stringify([metaOf('SHOP_FRONT')]))).status).toBe(401);
  });
});

describe('older photos without a stored number', () => {
  it('get a deterministic number in capture order per (board, angle); stored numbers win; removed photos keep their place', async () => {
    const { angleNumbers } = await import('../src/modules/recce-review/recceReview.common');
    const { Types } = await import('mongoose');
    const id = () => new Types.ObjectId();
    const t = (n: number) => new Date(2026, 0, 1, 0, n);
    const a = { _id: id(), category: 'SHOP_FRONT', mediaKey: 'm1', createdAt: t(1) };
    const l = { _id: id(), category: 'LEFT_SIDE', mediaKey: 'm1', createdAt: t(2) };
    const b = { _id: id(), category: 'SHOP_FRONT', mediaKey: 'm1', createdAt: t(3) };
    const c = { _id: id(), category: 'SHOP_FRONT', mediaKey: 'm2', createdAt: t(4) };
    const d = { _id: id(), category: 'SHOP_FRONT', mediaKey: 'm1', createdAt: t(5), angleNo: 3 };
    const n1 = angleNumbers([b, a, l, c, d]);
    expect([a, b, l, c, d].map((p) => n1.get(String(p._id)))).toEqual([1, 2, 1, 1, 3]);
    expect([...angleNumbers([b, a, l, c, d])]).toEqual([...n1]); // same answer every time
  });
});
