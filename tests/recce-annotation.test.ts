import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import type { Express } from 'express';

/**
 * Phase D (2026-12-02): the marked-up copy of a photo is stored next to the untouched original.
 * PUT /recce/shops/:siteId/photos/:photoId/annotation = multipart 'edited' (the burned-in picture) + 'annotations' (JSON of the marks).
 * In-memory MongoDB and a temp folder as the file store: never the real database or the real bucket.
 */
let mongod: MongoMemoryServer;
let app: Express;
let disconnectDb: () => Promise<unknown>;
let root: string;
const tokens: Record<string, string> = {};
const ids: Record<string, string> = {};
const api = () => request(app);

const tail = (s: string) => Buffer.from(`${s}-${Math.random()}`);
const JPEG = (s: string) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), tail(s)]);
const PNG = (s: string) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), tail(s)]);
const bearer = (who: string) => ({ Authorization: `Bearer ${tokens[who]}` });
const shopUrl = (id: string) => `/api/v1/recce/shops/${id}`;
const metaOf = (category = 'SHOP_FRONT') => ({ category, mediaKey: 'm1', capturedAt: new Date().toISOString(), lat: 9.9, lng: 78.1, width: 1600, height: 1200, clientId: `cid-${Math.random().toString(36).slice(2)}` });
const ANSWERS = { ladderRequired: 'NO', scaffoldingRequired: 'NO', craneRequired: 'NO', hydraRequired: 'NO', manualInstallationPossible: 'YES' };

/** The phone's own mark shapes (not the older rect/line shape): int colour, points, rotation, itemId. */
const PHONE_MARKS = [
  { id: 'a1', type: 'rectangle', x: 10, y: 20, w: 300, h: 120, color: 4294901760, itemId: 'm1_u1', rotation: 0, thickness: 4 },
  { id: 'a2', type: 'freehand', color: 4278190335, points: [{ x: 1, y: 2 }, { x: 5, y: 9 }, { x: 8, y: 3 }] },
  { id: 'a3', type: 'text', x: 40, y: 50, text: 'Fix here', color: 4278255360 },
];
const LEGACY_MARKS = [{ type: 'rect', x: 1, y: 2, w: 3, h: 4, color: '#ff0000' }, { type: 'arrow', x: 1, y: 1, x2: 5, y2: 5 }, { type: 'text', x: 3, y: 3, text: 'hi' }];

const upload = async (siteId: string, category = 'SHOP_FRONT') => {
  const r = await api().post(`${shopUrl(siteId)}/photos`).set(bearer('VA')).attach('photos', PNG('original'), 'front.png').field('meta', JSON.stringify([metaOf(category)]));
  expect(r.status).toBe(201);
  return (r.body.data.photos as { id: string }[]).at(-1)!.id;
};
const annotate = (siteId: string, photoId: string, marks: unknown, edited?: { data: Buffer; name: string }) => {
  let r = api().put(`${shopUrl(siteId)}/photos/${photoId}/annotation`).set(bearer('VA'));
  if (edited) r = r.attach('edited', edited.data, edited.name);
  return r.field('annotations', typeof marks === 'string' ? marks : JSON.stringify(marks));
};
const detailOf = async (siteId: string) => (await api().get(shopUrl(siteId)).set(bearer('VA'))).body.data;
const photoRow = async (siteId: string, photoId: string) => ((await detailOf(siteId)).photos as { id: string; url: string | null; editedUrl: string | null; hasEdited: boolean; annotations: unknown }[]).find((p) => p.id === photoId)!;
/** Every file below the store folder (the local stand-in of the Spaces bucket). */
const filesOnDisk = (): string[] => {
  const out: string[] = [];
  const walk = (d: string) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else out.push(p); } };
  walk(root);
  return out;
};
const storedOf = async (siteId: string, photoId: string) => {
  const { RecceSubmission } = await import('../src/modules/recce-review/recceReview.model');
  const sub = await RecceSubmission.findOne({ site: siteId }).lean();
  const p = sub!.photos.find((x) => String(x._id) === photoId)!;
  return p as unknown as { original: { key: string }; edited?: { key: string }; annotations?: unknown[] };
};
const onDisk = (key: string) => filesOnDisk().some((f) => f.replace(/\\/g, '/').endsWith(key.replace(/\\/g, '/')));
const mkSite = async (seq: number) => {
  const { Site } = await import('../src/modules/sites/site.model');
  return String((await Site.create({ project: ids.P, seq, siteCode: `P-ANN-S${seq}`, scenario: 'MEASUREMENT_REQUIRED', shopName: `Shop A${seq}`, boardType: 'GSB Single Side', quantity: 1, district: 'Madurai', lat: 9.9, lng: 78.1, channel: 'VENDOR', vendor: ids.V }))._id);
};

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'recce-annotation-'));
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
  app = (await import('../src/app')).createApp();

  const vendor = await Vendor.create({ code: 'VND-A', name: 'VND-A', nameKey: 'VND-A', type: 'ORGANIZATION', mobile: '9000000002', status: 'ACTIVE', kyc: { pan: true, gst: true, bank: true, address: true } });
  const ops = await User.create({ name: 'OPS', email: 'ops@t.com', role: 'OPERATIONS', passwordHash: await hashPassword('Passw0rd!x') });
  await User.create({ name: 'VA', email: 'va@t.com', role: 'VENDOR', vendorId: vendor._id, passwordHash: await hashPassword('Passw0rd!x') });
  await User.create({ name: 'VB', email: 'vb@t.com', role: 'VENDOR', vendorId: (await Vendor.create({ code: 'VND-B', name: 'VND-B', nameKey: 'VND-B', type: 'ORGANIZATION', mobile: '9000000003', status: 'ACTIVE', kyc: { pan: true, gst: true, bank: true, address: true } }))._id, passwordHash: await hashPassword('Passw0rd!x') });
  const cs = await User.create({ name: 'CS', email: 'cs@t.com', role: 'CLIENT_SERVICING', passwordHash: await hashPassword('Passw0rd!x') });
  await User.create({ name: 'ADMIN', email: 'admin@t.com', role: 'SUPER_ADMIN', passwordHash: await hashPassword('Passw0rd!x') });
  for (const [key, email] of [['VA', 'va@t.com'], ['VB', 'vb@t.com'], ['OPS', 'ops@t.com'], ['ADMIN', 'admin@t.com']] as const) {
    tokens[key] = (await api().post('/api/v1/auth/login').send({ email, password: 'Passw0rd!x' })).body.data.accessToken;
  }
  const client = await Client.create({ name: 'Amul', code: 'AM' });
  const project = await Project.create({ code: 'P-ANN', name: 'Annotation', client: client._id, status: 'IN_PROGRESS', assignedTo: ops._id, createdBy: cs._id, requirementType: 'SHOP_DETAILS' });
  ids.P = String(project._id);
  ids.V = String(vendor._id);
  for (const seq of [1, 2, 3, 4, 5, 6]) ids[`S${seq}`] = await mkSite(seq);
});
afterAll(async () => {
  await disconnectDb();
  await mongod.stop();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('marked copy of a photo (Phase D)', () => {
  it('stores the marked picture and the phone marks next to the untouched original', async () => {
    const S = ids.S1!;
    const photoId = await upload(S);
    const before = await photoRow(S, photoId);
    expect(before).toMatchObject({ hasEdited: false, editedUrl: null, annotations: null });
    const r = await annotate(S, photoId, PHONE_MARKS, { data: JPEG('marked'), name: 'front_marked.jpg' });
    expect(r.status).toBe(200);
    const after = await photoRow(S, photoId);
    expect(after.hasEdited).toBe(true);
    expect(after.editedUrl).toBeTruthy();
    expect(after.editedUrl).not.toBe(after.url);
    expect(after.annotations).toEqual(PHONE_MARKS); // every field of the phone's shape survives, colour stays a number
    const row = await storedOf(S, photoId);
    expect(row.edited!.key).not.toBe(row.original.key);
    expect(onDisk(row.original.key)).toBe(true);
    expect(onDisk(row.edited!.key)).toBe(true);
    expect(row.edited!.key).toMatch(/Photos\//); // the same Recce_Review/<project>/<site>/Photos folder as the original
  });

  it('keeps the older shape valid (rect / line / arrow / text with a string colour)', async () => {
    const S = ids.S2!;
    const photoId = await upload(S);
    expect((await annotate(S, photoId, LEGACY_MARKS, { data: JPEG('legacy'), name: 'm.jpg' })).status).toBe(200);
    expect((await photoRow(S, photoId)).annotations).toEqual(LEGACY_MARKS);
    expect((await annotate(S, photoId, [{ type: 'measure', x: 1, y: 2, text: '4 ft' }])).status).toBe(200); // marks only, no picture: the picture stays
    expect((await photoRow(S, photoId)).hasEdited).toBe(true);
  });

  it('a re-mark replaces the marked file: the old one is erased, no orphan is left, the original stays', async () => {
    const S = ids.S3!;
    const photoId = await upload(S);
    await annotate(S, photoId, PHONE_MARKS, { data: JPEG('one'), name: 'v1.jpg' }).expect(200);
    const first = await storedOf(S, photoId);
    const countAfterFirst = filesOnDisk().length;
    await annotate(S, photoId, PHONE_MARKS.slice(0, 2), { data: PNG('two'), name: 'v2.png' }).expect(200);
    const second = await storedOf(S, photoId);
    expect(second.edited!.key).not.toBe(first.edited!.key);
    expect(onDisk(first.edited!.key)).toBe(false);
    expect(onDisk(second.edited!.key)).toBe(true);
    expect(onDisk(second.original.key)).toBe(true);
    expect(second.original.key).toBe(first.original.key);
    expect(filesOnDisk().length).toBe(countAfterFirst); // one marked file replaced by one
    expect((await photoRow(S, photoId)).annotations).toEqual(PHONE_MARKS.slice(0, 2));
  });

  it('two quick re-marks at once leave exactly one marked file', async () => {
    const S = ids.S3!;
    const photoId = await upload(S);
    await annotate(S, photoId, PHONE_MARKS, { data: JPEG('seed'), name: 's.jpg' }).expect(200);
    const base = filesOnDisk().length;
    const [a, b] = await Promise.all([
      annotate(S, photoId, PHONE_MARKS, { data: JPEG('race-a'), name: 'a.jpg' }),
      annotate(S, photoId, PHONE_MARKS, { data: JPEG('race-b'), name: 'b.jpg' }),
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(filesOnDisk().length).toBe(base);
    expect(onDisk((await storedOf(S, photoId)).edited!.key)).toBe(true);
  });

  it('removing every mark deletes the marked copy and leaves the original', async () => {
    const S = ids.S4!;
    const photoId = await upload(S);
    await annotate(S, photoId, PHONE_MARKS, { data: JPEG('to-clear'), name: 'c.jpg' }).expect(200);
    const row = await storedOf(S, photoId);
    expect((await annotate(S, photoId, [])).status).toBe(200);
    const after = await photoRow(S, photoId);
    expect(after).toMatchObject({ hasEdited: false, editedUrl: null });
    expect(after.url).toBeTruthy();
    expect(after.annotations).toEqual([]);
    expect(onDisk(row.edited!.key)).toBe(false);
    expect(onDisk(row.original.key)).toBe(true);
    // clearing again (nothing stored) is harmless
    expect((await annotate(S, photoId, [])).status).toBe(200);
  });

  it('refuses bad marks: too many, too big, an unsafe field name, no type', async () => {
    const S = ids.S4!;
    const photoId = await upload(S);
    const many = Array.from({ length: 201 }, (_, i) => ({ type: 'text', x: i, y: i }));
    expect((await annotate(S, photoId, many)).status).toBe(422);
    const big = [{ type: 'freehand', points: Array.from({ length: 20000 }, (_, i) => ({ x: i * 1.123456, y: i * 2.654321 })) }];
    expect((await annotate(S, photoId, big)).status).toBe(422);
    expect((await annotate(S, photoId, [{ type: 'text', $where: '1' }])).status).toBe(422);
    expect((await annotate(S, photoId, [{ type: 'text', 'a.b': 1 }])).status).toBe(422);
    expect((await annotate(S, photoId, [{ x: 1, y: 2 }])).status).toBe(422);
    expect((await annotate(S, photoId, [{ type: 'x'.repeat(31) }])).status).toBe(422);
    expect((await annotate(S, photoId, '{not json')).status).toBe(400);
    expect((await photoRow(S, photoId)).annotations).toBe(null); // nothing was stored
  });

  it('accepts any picture format, refuses a non-picture and a picture over 3 MB; nothing is stored on refusal', async () => {
    const S = ids.S5!;
    const photoId = await upload(S);
    const base = filesOnDisk().length;
    expect((await annotate(S, photoId, PHONE_MARKS, { data: Buffer.concat([Buffer.from('MZ'), tail('exe')]), name: 'x.jpg' })).status).toBe(400);
    expect((await annotate(S, photoId, PHONE_MARKS, { data: JPEG('x'), name: 'x.exe' })).status).toBe(400);
    const tooBig = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(3 * 1024 * 1024 + 10, 1)]);
    const big = await annotate(S, photoId, PHONE_MARKS, { data: tooBig, name: 'big.jpg' });
    expect([413, 400]).toContain(big.status);
    expect(filesOnDisk().length).toBe(base);
    expect((await photoRow(S, photoId)).hasEdited).toBe(false);
    const nearLimit = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(3 * 1024 * 1024 - 1024, 1)]);
    expect((await annotate(S, photoId, PHONE_MARKS, { data: nearLimit, name: 'ok.jpg' })).status).toBe(200);
    expect((await annotate(S, photoId, PHONE_MARKS, { data: Buffer.concat([Buffer.from('RIFF'), Buffer.from([0, 0, 0, 0]), Buffer.from('WEBP'), tail('w')]), name: 'w.webp' })).status).toBe(200);
  });

  it('only the login the shop belongs to can mark; an unknown photo is not found', async () => {
    const S = ids.S5!;
    const photoId = await upload(S);
    const other = await api().put(`${shopUrl(S)}/photos/${photoId}/annotation`).set(bearer('VB')).attach('edited', JPEG('o'), 'o.jpg').field('annotations', '[]');
    expect(other.status).toBe(404);
    expect((await annotate(S, '64b64b64b64b64b64b64b64b', [], undefined)).status).toBe(404);
  });

  it('a submitted photo is refused (409) and its marked copy is not changed', async () => {
    const S = ids.S6!;
    const photoId = await upload(S);
    await upload(S, 'NAME_BOARD');
    await annotate(S, photoId, PHONE_MARKS, { data: JPEG('before-submit'), name: 'b.jpg' }).expect(200);
    await api().put(`${shopUrl(S)}/draft`).set(bearer('VA')).send({ installation: ANSWERS }).expect(200);
    const sent = await api().post(`${shopUrl(S)}/submit`).set(bearer('VA')).send({ idempotencyKey: 'k-annotation-s6' });
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    const row = await storedOf(S, photoId);
    const r = await annotate(S, photoId, [], undefined);
    expect(r.status).toBe(409);
    const r2 = await annotate(S, photoId, PHONE_MARKS, { data: JPEG('after-submit'), name: 'a.jpg' });
    expect(r2.status).toBe(409);
    expect((await storedOf(S, photoId)).edited!.key).toBe(row.edited!.key);
    expect(onDisk(row.edited!.key)).toBe(true);
  });

  it('web reviewer reads editedUrl and the marks of a photo', async () => {
    const S = ids.S6!;
    const d = (await api().get(`/api/v1/recce-review/submissions/${(await detailOf(S)).submissionId}`).set(bearer('OPS')));
    expect(d.status).toBe(200);
    const marked = (d.body.data.photos as { id: string; url: string; editedUrl: string | null; hasEdited: boolean; annotations: unknown }[]).filter((p) => p.hasEdited);
    expect(marked).toHaveLength(1);
    expect(marked[0]!.editedUrl).toBeTruthy();
    expect(marked[0]!.editedUrl).not.toBe(marked[0]!.url);
    expect(marked[0]!.annotations).toEqual(PHONE_MARKS);
  });

  it('deleting a draft photo erases both files; deleting the project erases every marked file', async () => {
    const S = ids.S1!;
    const extra = await upload(S);
    await annotate(S, extra, PHONE_MARKS, { data: JPEG('gone'), name: 'g.jpg' }).expect(200);
    const row = await storedOf(S, extra);
    await api().delete(`${shopUrl(S)}/photos/${extra}`).set(bearer('VA')).expect(200);
    expect(onDisk(row.original.key)).toBe(false);
    expect(onDisk(row.edited!.key)).toBe(false);

    // project delete (Super Admin): the cascade removes photos[].original and photos[].edited
    const { RecceSubmission } = await import('../src/modules/recce-review/recceReview.model');
    expect(filesOnDisk().length).toBeGreaterThan(0);
    const marked = (await RecceSubmission.find({ project: ids.P }).lean()).flatMap((s) => s.photos).filter((p) => (p as { edited?: { key: string } }).edited).map((p) => (p as unknown as { edited: { key: string } }).edited.key);
    expect(marked.length).toBeGreaterThan(0);
    const del = await api().delete(`/api/v1/projects/${ids.P}`).set(bearer('ADMIN'));
    expect(del.status, JSON.stringify(del.body)).toBe(200);
    for (const k of marked) expect(onDisk(k), k).toBe(false);
    expect(filesOnDisk()).toEqual([]);
    expect(await RecceSubmission.countDocuments({ project: ids.P })).toBe(0);
  });
});
