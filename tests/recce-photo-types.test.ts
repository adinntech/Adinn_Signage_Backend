import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import type { Express } from 'express';

/**
 * Recce photo types: a picture is accepted whatever picture format it is and whatever picture extension it carries
 * (a PNG screenshot saved as photo.jpg), a non-picture is still refused, and one picture can be stored for every photo type
 * of a shop (the person may use one good view for several angles).
 *
 * The seven photos of one board (2026-12-02): Front view, Left angle, Right angle, Back view, Close-up, Long shot, Surroundings.
 * BACK_VIEW, CLOSE_UP and SURROUNDINGS are new categories; the other four keep their keys. Every older category stays valid with its
 * own label, so stored photos, versions and rework items keep working. Over HTTP, in-memory MongoDB: never the real database.
 */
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
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'recce-photo-types-'));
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
  const project = await Project.create({ code: 'P-TYPES', name: 'Types', client: client._id, status: 'IN_PROGRESS', assignedTo: ops._id, createdBy: cs._id, requirementType: 'SHOP_DETAILS' });
  // S1 is the shop of the upload-format tests; S2..S6 are one shop each for the seven-photo tests below (each starts empty).
  const mkSite = async (seq: number) => String((await Site.create({ project: project._id, seq, siteCode: `P-TYPES-S${seq}`, scenario: 'MEASUREMENT_REQUIRED', shopName: `Shop T${seq}`, boardType: 'GSB Single Side', quantity: 2, district: 'Madurai', lat: 9.9, lng: 78.1, channel: 'VENDOR', vendor: vendor._id }))._id);
  siteId = await mkSite(1);
  for (const seq of [2, 3, 4, 5, 6]) sites[`S${seq}`] = await mkSite(seq);
});
afterAll(async () => {
  await disconnectDb();
  await mongod.stop();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('recce photo types', () => {
  it('accepts a picture under any picture extension, e.g. a PNG screenshot saved as .jpg', async () => {
    expect((await send(BYTES.png, 'photo_1.jpg', 'SHOP_FRONT')).status).toBe(201);
    expect((await send(BYTES.jpeg, 'photo_2.png', 'NAME_BOARD')).status).toBe(201);
  });

  it('accepts JPEG, PNG, WebP, GIF, BMP and HEIC pictures', async () => {
    const cases: [string, Buffer][] = [['a.jpg', BYTES.jpeg], ['b.png', BYTES.png], ['c.webp', BYTES.webp], ['d.gif', BYTES.gif], ['e.bmp', BYTES.bmp], ['f.heic', BYTES.heic]];
    for (const [name, data] of cases) {
      const res = await send(data, name, 'ADDITIONAL');
      expect(res.status, name).toBe(201);
    }
  });

  it('still refuses a file that is not a picture, whatever its name says', async () => {
    for (const [name, data] of [['fake.jpg', NOT_A_PICTURE], ['fake.png', SCRIPT], ['fake.heic', SCRIPT]] as [string, Buffer][]) {
      const res = await send(data, name, 'ADDITIONAL');
      expect(res.status, name).toBe(400);
      expect(res.body.error.message).toMatch(/does not match its type/);
    }
    expect((await send(SCRIPT, 'run.exe', 'ADDITIONAL')).status).toBe(400);
  });

  it('stores one picture for every photo type, with no switch or setting needed', async () => {
    const same = Buffer.concat([BYTES.png, Buffer.from('one-picture-for-all')]);
    for (const category of ['SIDE_VIEW', 'LONG_SHOT', 'ANNOTATED_VIEW', 'LOCATION_VIEW']) {
      const res = await send(same, 'photo_same.jpg', category);
      expect(res.status, category).toBe(201);
    }
    const detail = (await api().get(`/api/v1/recce/shops/${siteId}`).set({ Authorization: `Bearer ${token}` })).body.data;
    const stored = detail.photos.filter((p: { category: string }) => ['SIDE_VIEW', 'LONG_SHOT', 'ANNOTATED_VIEW', 'LOCATION_VIEW'].includes(p.category));
    expect(stored).toHaveLength(4);
  });
});

/* ------------------------------------------------ the seven photos of one board ------------------------------------------------ */

const SEVEN = [['SHOP_FRONT', 'Front view'], ['LEFT_SIDE', 'Left angle'], ['RIGHT_SIDE', 'Right angle'], ['BACK_VIEW', 'Back view'], ['CLOSE_UP', 'Close-up'], ['LONG_SHOT', 'Long shot'], ['SURROUNDINGS', 'Surroundings']] as const;
const SEVEN_KEYS: string[] = SEVEN.map((s) => s[0]);
const NEW_THREE = ['BACK_VIEW', 'CLOSE_UP', 'SURROUNDINGS'];
/** Every other category: unchanged key AND unchanged label, because stored photos, versions and rework items refer to them. */
const OLDER_LABELS: Record<string, string> = {
  NAME_BOARD: 'Shop Name Board', MEASUREMENT: 'Measurement View', MOUNTING_AREA: 'Mounting Area', ELECTRICAL: 'Electrical Connection', EXISTING_BOARD: 'Existing Board',
  OBSTRUCTION: 'Obstruction / Site Issue', ADDITIONAL: 'Additional Photo', SIDE_VIEW: 'Side View', ANNOTATED_VIEW: 'Annotated View', LOCATION_VIEW: 'Location View',
  ACCESS_PATH: 'Access Path', DRAWING_2D: '2D Drawing', VIEW_3D: '3D Preview',
};
/** The photo set a board was taken with before 2026-12-02. */
const OLD_SIX = ['SHOP_FRONT', 'SIDE_VIEW', 'LONG_SHOT', 'ANNOTATED_VIEW', 'LOCATION_VIEW', 'ACCESS_PATH'];
const ANSWERS = { ladderRequired: 'NO', scaffoldingRequired: 'NO', craneRequired: 'NO', hydraRequired: 'NO', manualInstallationPossible: 'YES' };
type P = { id: string; category: string; mediaKey: string; state: string; lat: number | null; lng: number | null; review: { status: string; openRework: { note: string } | null } };

const bearer = (who: string) => ({ Authorization: `Bearer ${tokens[who]}` });
const shopUrl = (id: string) => `/api/v1/recce/shops/${id}`;
const detailOf = async (id: string) => (await api().get(shopUrl(id)).set(bearer('VA'))).body.data;
const photoOf = (d: { photos: P[] }, category: string) => d.photos.find((p) => p.category === category)!;
/** Uploads one picture per meta object, all to board m1 of the shop, as the recce person. */
const uploadTo = (id: string, metas: Record<string, unknown>[]) => {
  let r = api().post(`${shopUrl(id)}/photos`).set(bearer('VA'));
  metas.forEach((_, i) => { r = r.attach('photos', BYTES.png, `p${i}.png`); });
  return r.field('meta', JSON.stringify(metas));
};
const putConfig = (body: Record<string, unknown>) => api().put('/api/v1/recce-review/config').set(bearer('ADMIN')).send(body);
const submitShop = async (id: string, key: string) => {
  await api().put(`${shopUrl(id)}/draft`).set(bearer('VA')).send({ installation: ANSWERS }).expect(200);
  return api().post(`${shopUrl(id)}/submit`).set(bearer('VA')).send({ idempotencyKey: key });
};
/** A shop with one photo of each given category (with GPS), submitted as version 1. Returns the submission id. */
const submittedWith = async (id: string, categories: string[], key: string) => {
  await uploadTo(id, categories.map((c) => metaOf(c))).expect(201);
  const s = await submitShop(id, key);
  expect(s.status).toBe(200);
  return s.body.data.detail.submissionId as string;
};
const decide = (who: string, sub: string, body: Record<string, unknown>) =>
  api().post(`/api/v1/recce-review/submissions/${sub}/decision`).set(bearer(who)).send({ checklist: [], versionNo: 1, ...body });

describe('the seven photos of a board: Front view, Left angle, Right angle, Back view, Close-up, Long shot, Surroundings', () => {
  afterAll(async () => {
    // leave the in-memory config as a new database has it
    await putConfig({ requiredPhotos: { default: ['SHOP_FRONT', 'NAME_BOARD'], measurement: ['SHOP_FRONT', 'NAME_BOARD', 'MEASUREMENT'] } });
  });

  it('stores a Back view, a Close-up and a Surroundings photo with GPS under their own category and board', async () => {
    const S2 = sites.S2!;
    const res = await uploadTo(S2, NEW_THREE.map((c) => metaOf(c)));
    expect(res.status).toBe(201);
    const d = await detailOf(S2);
    for (const c of NEW_THREE) {
      expect(photoOf(d, c), c).toMatchObject({ category: c, mediaKey: 'm1', state: 'DRAFT', lat: 9.9, lng: 78.1 });
    }
    // grouped under the board it belongs to
    expect(d.boards[0].photos.map((p: P) => p.category).sort()).toEqual([...NEW_THREE].sort());
    // and stored in the shop's document under exactly that category and board key
    const { RecceSubmission } = await import('../src/modules/recce-review/recceReview.model');
    const row = await RecceSubmission.findOne({ site: S2 }).lean();
    expect(row!.photos.map((p) => [p.category, p.mediaKey]).sort()).toEqual(NEW_THREE.map((c) => [c, 'm1']).sort());
  });

  it('reports the seven labels exactly, and every older category still with its older label', async () => {
    const d = await detailOf(sites.S2!);
    const label: Record<string, string> = Object.fromEntries(d.categories.map((c: { key: string; label: string }) => [c.key, c.label]));
    for (const [key, text] of SEVEN) expect(label[key], key).toBe(text);
    for (const [key, text] of Object.entries(OLDER_LABELS)) expect(label[key], key).toBe(text);
    // the earlier names of the renamed keys are gone
    expect(Object.values(label)).not.toContain('Full Shop Front View');
    expect(Object.values(label)).not.toContain('Left Side View');
    expect(Object.values(label)).not.toContain('Right Side View');
  });

  it('still accepts every older category (Side view, Annotated view, Location view, Access path, Shop name board)', async () => {
    const S2 = sites.S2!;
    const older = ['SIDE_VIEW', 'ANNOTATED_VIEW', 'LOCATION_VIEW', 'ACCESS_PATH', 'NAME_BOARD'];
    expect((await uploadTo(S2, older.map((c) => metaOf(c)))).status).toBe(201);
    const d = await detailOf(S2);
    for (const c of older) expect(photoOf(d, c), c).toMatchObject({ category: c, mediaKey: 'm1' });
  });

  it('still refuses a category that does not exist', async () => {
    const S2 = sites.S2!;
    const before = (await detailOf(S2)).photos.length;
    for (const category of ['FRONT_VIEW', 'back_view', 'BACK-VIEW', 'SURROUND', 'CLOSEUP', '']) {
      expect((await uploadTo(S2, [metaOf(category)])).status, category || '(empty)').toBe(422);
    }
    expect((await detailOf(S2)).photos).toHaveLength(before);
  });

  it('config: the admin can require the seven and a measurement set, an unknown key is refused and the config stays as it was', async () => {
    const ok = await putConfig({ requiredPhotos: { default: SEVEN_KEYS, measurement: [...SEVEN_KEYS, 'MEASUREMENT'] } });
    expect(ok.status).toBe(200);
    expect(ok.body.data.requiredPhotos.default).toEqual(SEVEN_KEYS);
    expect(ok.body.data.requiredPhotos.measurement).toEqual([...SEVEN_KEYS, 'MEASUREMENT']);
    expect((await putConfig({ requiredPhotos: { default: [...SEVEN_KEYS, 'FRONT_VIEW'] } })).status).toBe(422);
    expect((await putConfig({ requiredPhotos: { default: ['BACK-VIEW'] } })).status).toBe(422);
    const now = (await api().get('/api/v1/recce-review/config').set(bearer('ADMIN'))).body.data;
    expect(now.requiredPhotos.default).toEqual(SEVEN_KEYS);
  });

  it('with the seven required, a submit names each missing place by its label and passes once all seven exist with GPS', async () => {
    const S3 = sites.S3!;
    expect((await putConfig({ requiredPhotos: { default: SEVEN_KEYS } })).status).toBe(200);
    await uploadTo(S3, ['SHOP_FRONT', 'LEFT_SIDE', 'RIGHT_SIDE', 'LONG_SHOT'].map((c) => metaOf(c))).expect(201);
    const d = await detailOf(S3);
    expect(d.mediaItems[0].required).toEqual(SEVEN_KEYS); // the board's required places, in the configured order
    expect(d.progress.missing.map((x: { label: string }) => x.label)).toEqual(['Back view', 'Close-up', 'Surroundings']);
    const refused = await submitShop(S3, 'k-seven-s3-first');
    expect(refused.status).toBe(422);
    expect(refused.body.error.code).toBe('MISSING_EVIDENCE');
    expect(refused.body.error.details.map((x: { message: string }) => x.message)).toEqual([
      'GSB Single Side: Back view is required', 'GSB Single Side: Close-up is required', 'GSB Single Side: Surroundings is required',
    ]);
    await uploadTo(S3, NEW_THREE.map((c) => metaOf(c))).expect(201);
    expect((await detailOf(S3)).progress.missing).toEqual([]);
    const done = await submitShop(S3, 'k-seven-s3-second');
    expect(done.status).toBe(200);
    expect(done.body.data.version).toBe(1);
    const sent = (await detailOf(S3)).photos as P[];
    expect(sent.map((p) => p.category).sort()).toEqual([...SEVEN_KEYS].sort());
    expect(sent.every((p) => p.state === 'SUBMITTED' && p.lat != null && p.lng != null)).toBe(true);
  });

  it('a shop submitted with the older photo set (Annotated, Location, Access path) still reads back, takes a replacement and compares', async () => {
    const S4 = sites.S4!;
    expect((await putConfig({ requiredPhotos: { default: OLD_SIX } })).status).toBe(200);
    const sub = await submittedWith(S4, OLD_SIX, 'k-old-s4-v1');
    const d1 = await detailOf(S4);
    expect(d1.photos.map((p: P) => p.category).sort()).toEqual([...OLD_SIX].sort());
    const annotated = photoOf(d1, 'ANNOTATED_VIEW').id;
    const rework = await decide('OPS', sub, { stage: 'OPS', decision: 'REWORK', comment: 'The annotated view is blurred', items: [{ type: 'REPLACE_PHOTO', photo: annotated, note: 'Blurred' }] });
    expect(rework.status).toBe(200);
    expect(rework.body.data.categories.find((c: { key: string }) => c.key === 'ANNOTATED_VIEW').label).toBe('Annotated View');
    await uploadTo(S4, [metaOf('ANNOTATED_VIEW', { replaces: annotated })]).expect(201);
    const second = await submitShop(S4, 'k-old-s4-v2');
    expect(second.status).toBe(200);
    expect(second.body.data.version).toBe(2);

    const versions = (await api().get(`${shopUrl(S4)}/versions`).set(bearer('VA'))).body.data as { version: number; photos: P[] }[];
    expect(versions.map((v) => v.version)).toEqual([1, 2]);
    expect(versions[0]!.photos.map((p) => p.category).sort()).toEqual([...OLD_SIX].sort());
    expect(versions[0]!.photos.find((p) => p.id === annotated)).toMatchObject({ category: 'ANNOTATED_VIEW', state: 'SUPERSEDED' });
    expect(versions[1]!.photos.map((p) => p.category).sort()).toEqual([...OLD_SIX].sort());

    const cmp = await api().get(`${shopUrl(S4)}/versions/compare`).query({ from: 1, to: 2 }).set(bearer('VA'));
    expect(cmp.status).toBe(200);
    expect(cmp.body.data.photos.replaced).toHaveLength(1);
    expect(cmp.body.data.photos.replaced[0].from.category).toBe('ANNOTATED_VIEW');
    expect(cmp.body.data.photos.replaced[0].to.category).toBe('ANNOTATED_VIEW');
    expect(cmp.body.data.photos.unchanged.map((p: P) => p.category).sort()).toEqual(OLD_SIX.filter((c) => c !== 'ANNOTATED_VIEW').sort());
    // the review side reads the same history
    expect((await api().get(`/api/v1/recce-review/submissions/${sub}/versions/compare`).query({ from: 1, to: 2 }).set(bearer('CS'))).status).toBe(200);
  });

  it('a rework item that names an older category (no photo id) still finds its photo and shows the older label', async () => {
    const S5 = sites.S5!;
    expect((await putConfig({ requiredPhotos: { default: OLD_SIX } })).status).toBe(200);
    const sub = await submittedWith(S5, OLD_SIX, 'k-old-s5-v1');
    const r = await decide('CS', sub, { stage: 'CS', decision: 'REWORK', comment: 'Retake the annotated view', items: [{ type: 'REPLACE_PHOTO', category: 'ANNOTATED_VIEW', mediaKey: 'm1', note: 'Retake' }] });
    expect(r.status).toBe(200);
    expect(r.body.data.status).toBe('REWORK_REQUIRED');
    const d = await detailOf(S5);
    expect(photoOf(d, 'ANNOTATED_VIEW').review).toMatchObject({ status: 'REWORK_REQUIRED', openRework: { note: 'Retake' } });
    expect(photoOf(d, 'LOCATION_VIEW').review).toEqual({ status: 'PENDING', openRework: null });
    expect(d.reworks[0].items[0]).toMatchObject({ type: 'REPLACE_PHOTO', category: 'ANNOTATED_VIEW', categoryLabel: 'Annotated View' });
    const v1 = (await api().get(`${shopUrl(S5)}/versions`).set(bearer('VA'))).body.data[0];
    expect(v1.reworks[0].items[0]).toMatchObject({ category: 'ANNOTATED_VIEW', categoryLabel: 'Annotated View' });
  });

  it('a reviewer can ask for one more Back view; it is shown with its label and answered by a Back view photo', async () => {
    const S6 = sites.S6!;
    expect((await putConfig({ requiredPhotos: { default: SEVEN_KEYS } })).status).toBe(200);
    const sub = await submittedWith(S6, SEVEN_KEYS, 'k-seven-s6-v1');
    const r = await decide('OPS', sub, { stage: 'OPS', decision: 'ADDITIONAL', comment: 'A photo of the back of the board, please', items: [{ type: 'ADDITIONAL_PHOTO', category: 'BACK_VIEW', mediaKey: 'm1', note: 'Back wall' }] });
    expect(r.status).toBe(200);
    expect(r.body.data.status).toBe('REWORK_REQUIRED');
    expect(r.body.data.categories.find((c: { key: string }) => c.key === 'BACK_VIEW').label).toBe('Back view');
    const d = await detailOf(S6);
    expect(d.reworks[0]).toMatchObject({ kind: 'ADDITIONAL', status: 'OPEN' });
    expect(d.reworks[0].items[0]).toMatchObject({ type: 'ADDITIONAL_PHOTO', category: 'BACK_VIEW', categoryLabel: 'Back view', mediaKey: 'm1' });

    const early = await submitShop(S6, 'k-seven-s6-early');
    expect(early.status).toBe(422);
    expect(early.body.error.code).toBe('REWORK_UNRESOLVED');
    expect(early.body.error.details.map((x: { message: string }) => x.message)).toEqual(['Add: Back view']);

    await uploadTo(S6, [metaOf('BACK_VIEW')]).expect(201);
    const second = await submitShop(S6, 'k-seven-s6-v2');
    expect(second.status).toBe(200);
    expect(second.body.data.version).toBe(2);
    const after = await detailOf(S6);
    expect(after.reworks[0].status).toBe('RESOLVED');
    expect((after.photos as P[]).filter((p) => p.category === 'BACK_VIEW')).toHaveLength(2);
  });

  it('every category has exactly one label, and the list only ever grows', async () => {
    const { CATEGORY_LABEL, PHOTO_CATEGORIES } = await import('../src/modules/recce-review/recceReview.model');
    expect(Object.keys(CATEGORY_LABEL).sort()).toEqual([...PHOTO_CATEGORIES].sort());
    expect(new Set(PHOTO_CATEGORIES).size).toBe(PHOTO_CATEGORIES.length);
    expect(new Set(Object.values(CATEGORY_LABEL)).size).toBe(PHOTO_CATEGORIES.length); // no two categories read the same
    // the keys that existed before 2026-12-02 are all still there (stored data points at them) ...
    for (const key of [...OLD_SIX, 'NAME_BOARD', 'LEFT_SIDE', 'RIGHT_SIDE', 'MEASUREMENT', 'MOUNTING_AREA', 'ELECTRICAL', 'EXISTING_BOARD', 'OBSTRUCTION', 'ADDITIONAL', 'SIDE_VIEW', 'DRAWING_2D', 'VIEW_3D']) {
      expect(PHOTO_CATEGORIES as readonly string[], key).toContain(key);
    }
    // ... and the seven carry their words
    for (const [key, text] of SEVEN) expect(CATEGORY_LABEL[key], key).toBe(text);
  });
});
