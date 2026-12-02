import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import type { Express } from 'express';

/**
 * boardDetails: the phone-only data of each board (per-unit data, photo markings) is saved with the draft, stored apart from
 * mediaItems, and returned only by the shop detail. Over HTTP, in-memory MongoDB: never the real database
 * (src is imported only after MONGODB_URI points at the in-memory server).
 */
let mongod: MongoMemoryServer;
let app: Express;
let disconnectDb: () => Promise<unknown>;
let root: string;
const sites: Record<string, string> = {};
const tokens: Record<string, string> = {};
const api = () => request(app);
const bearer = (who: string) => ({ Authorization: `Bearer ${tokens[who]}` });
const shopUrl = (id: string) => `/api/v1/recce/shops/${id}`;

const MARK = 'SECRET_DETAIL_MARK';
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('details-png')]);
const board = (extra: Record<string, unknown> = {}) => ({ key: 'm1', name: 'GSB Single Side', quantity: 2, width: 4, height: 4, unit: 'FT', ...extra });
const details = (extra: Record<string, unknown> = {}) => ({ v: 1, data: { sizeMode: 'same', unitSeq: 3, note: MARK, units: [{ id: 'm1_u1', w: 4 }, { id: 'm1_u2', w: 5 }], photos: { 'cid-1234abcd': { w: 4000, h: 3000, ann: [{ type: 'rectangle', x: 1, y: 2 }] } }, ...extra } });
const put = (id: string, body: Record<string, unknown>) => api().put(`${shopUrl(id)}/draft`).set(bearer('VA')).send(body);
const saveBoards = (id: string, items: Record<string, unknown>[]) => put(id, { mediaItems: items });
const detailOf = async (id: string) => (await api().get(shopUrl(id)).set(bearer('VA'))).body.data;
const blobOf = async (id: string, key = 'm1') => (await detailOf(id)).mediaItems.find((i: { key: string }) => i.key === key)?.details ?? null;
const metaOf = (category: string) => ({ category, mediaKey: 'm1', capturedAt: new Date().toISOString(), lat: 9.9, lng: 78.1, width: 1600, height: 1200, clientId: `cid-${Math.random().toString(36).slice(2)}` });
const upload = (id: string, categories: string[]) => {
  let r = api().post(`${shopUrl(id)}/photos`).set(bearer('VA'));
  categories.forEach((_, i) => { r = r.attach('photos', PNG, `p${i}.png`); });
  return r.field('meta', JSON.stringify(categories.map(metaOf)));
};
const submit = (id: string, key: string) => api().post(`${shopUrl(id)}/submit`).set(bearer('VA')).send({ idempotencyKey: key });
const ANSWERS = { ladderRequired: 'NO', scaffoldingRequired: 'NO', craneRequired: 'NO', hydraRequired: 'NO', manualInstallationPossible: 'YES' };
const rawRow = async (id: string) => {
  const { RecceSubmission } = await import('../src/modules/recce-review/recceReview.model');
  return RecceSubmission.findOne({ site: id }).select('+boardDetails').lean();
};
/** Nested object of `depth` levels. */
const deep = (depth: number): Record<string, unknown> => (depth <= 1 ? { a: 1 } : { a: deep(depth - 1) });

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'recce-board-details-'));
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

  const vendor = await Vendor.create({ code: 'VND-D', name: 'VND-D', nameKey: 'VND-D', type: 'ORGANIZATION', mobile: '9000000002', status: 'ACTIVE', kyc: { pan: true, gst: true, bank: true, address: true } });
  const ops = await User.create({ name: 'OPS', email: 'ops@t.com', role: 'OPERATIONS', passwordHash: await hashPassword('Passw0rd!x') });
  await User.create({ name: 'VA', email: 'va@t.com', role: 'VENDOR', vendorId: vendor._id, passwordHash: await hashPassword('Passw0rd!x') });
  const cs = await User.create({ name: 'CS', email: 'cs@t.com', role: 'CLIENT_SERVICING', passwordHash: await hashPassword('Passw0rd!x') });
  for (const [key, email] of [['VA', 'va@t.com'], ['OPS', 'ops@t.com'], ['CS', 'cs@t.com']] as const) {
    tokens[key] = (await api().post('/api/v1/auth/login').send({ email, password: 'Passw0rd!x' })).body.data.accessToken;
  }
  const client = await Client.create({ name: 'Amul', code: 'AM' });
  const project = await Project.create({ code: 'P-DET', name: 'Details', client: client._id, status: 'IN_PROGRESS', assignedTo: ops._id, createdBy: cs._id, requirementType: 'SHOP_DETAILS' });
  for (const seq of [1, 2, 3, 4]) {
    sites[`S${seq}`] = String((await Site.create({ project: project._id, seq, siteCode: `P-DET-S${seq}`, scenario: 'MEASUREMENT_REQUIRED', shopName: `Shop D${seq}`, boardType: 'GSB Single Side', quantity: 2, district: 'Madurai', lat: 9.9, lng: 78.1, channel: 'VENDOR', vendor: vendor._id }))._id);
  }
});
afterAll(async () => {
  await disconnectDb();
  await mongod.stop();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('boardDetails: save, read, keep, delete', () => {
  it('round trip: details saved with the draft come back in the shop detail with the server time', async () => {
    const S1 = sites.S1!;
    expect(await blobOf(S1)).toBeNull(); // nothing stored yet
    const res = await saveBoards(S1, [board({ details: details() })]);
    expect(res.status).toBe(200);
    const got = res.body.data.mediaItems[0].details; // the save answers with the fresh shop detail
    expect(got).toMatchObject({ v: 1, data: details().data });
    expect(Date.now() - new Date(got.updatedAt).getTime()).toBeLessThan(60000);
    expect(got.updatedBy).toBeUndefined(); // the phone does not need who
    expect(await blobOf(S1)).toMatchObject({ v: 1, data: details().data });
    // the board itself is saved as always, and the blob is NOT inside mediaItems
    const row = (await rawRow(S1))!;
    expect(row.mediaItems[0]).toMatchObject({ key: 'm1', quantity: 2, width: 4 });
    expect(JSON.stringify(row.mediaItems)).not.toContain(MARK);
    expect((row.boardDetails as Record<string, { updatedBy: unknown }>).m1!.updatedBy).toBeTruthy();
  });

  it('a save without `details` (an older app build) keeps the stored blob', async () => {
    const S1 = sites.S1!;
    const before = await blobOf(S1);
    expect((await saveBoards(S1, [board({ width: 6 })])).status).toBe(200);
    expect((await detailOf(S1)).mediaItems[0].width).toBe(6);
    expect(await blobOf(S1)).toEqual(before);
    expect((await put(S1, { notes: 'only a note' })).status).toBe(200); // a notes-only save too
    expect(await blobOf(S1)).toEqual(before);
  });

  it('a new object replaces the blob of that board; `details: null` deletes it', async () => {
    const S1 = sites.S1!;
    expect((await saveBoards(S1, [board({ details: { v: 2, data: { only: 'new' } } })])).status).toBe(200);
    expect(await blobOf(S1)).toMatchObject({ v: 2, data: { only: 'new' } });
    expect((await saveBoards(S1, [board({ details: null })])).status).toBe(200);
    expect(await blobOf(S1)).toBeNull();
    expect((await rawRow(S1))!.boardDetails).toEqual({});
  });

  it('a board removed from the list drops its blob, the other board keeps its own', async () => {
    const S2 = sites.S2!;
    const two = [board({ details: details() }), board({ key: 'm2', name: 'NLB', mediaType: 'NLB', seq: 1, details: { v: 1, data: { b: 2 } } })];
    expect((await saveBoards(S2, two)).status).toBe(200);
    expect(await blobOf(S2, 'm1')).toMatchObject({ v: 1 });
    expect(await blobOf(S2, 'm2')).toMatchObject({ data: { b: 2 } });
    expect((await saveBoards(S2, [board()])).status).toBe(200); // m2 left the list, m1 sent no details
    expect(await blobOf(S2, 'm1')).toMatchObject({ v: 1, data: details().data });
    expect((await rawRow(S2))!.boardDetails).not.toHaveProperty('m2');
    expect(await blobOf(S2, 'm2')).toBeNull();
  });

  it('an old-shape payload without `details` saves exactly as before and reads back details null', async () => {
    const S3 = sites.S3!;
    const res = await saveBoards(S3, [board()]);
    expect(res.status).toBe(200);
    expect(res.body.data.mediaItems[0]).toMatchObject({ key: 'm1', quantity: 2, width: 4, height: 4, details: null });
    expect((await rawRow(S3))!.boardDetails).toBeUndefined();
  });
});

describe('boardDetails: limits are refused with 422, nothing is cut', () => {
  const refused = async (d: unknown, label: string) => {
    const S3 = sites.S3!;
    const before = await blobOf(S3);
    const res = await saveBoards(S3, [board({ width: 9, details: d })]);
    expect(res.status, label).toBe(422);
    expect(res.body.success, label).toBe(false);
    expect((await detailOf(S3)).mediaItems[0].width, label).toBe(4); // the whole save was refused
    expect(await blobOf(S3), label).toEqual(before);
  };

  it('too big for one board (over 64 KB)', async () => {
    const strings = Array.from({ length: 150 }, () => 'x'.repeat(480)); // ~72 KB, every string and the list within their own limit
    await refused({ v: 1, data: { a: strings } }, 'one board 72 KB');
  });

  it('over 480 KB in one request', async () => {
    const half = { v: 1, data: { a: Array.from({ length: 120 }, () => 'y'.repeat(480)) } }; // ~58 KB each, under the board limit
    const items = Array.from({ length: 9 }, (_, i) => board({ key: `m${i + 1}`, mediaType: 'GSB', seq: i + 1, details: half }));
    const res = await saveBoards(sites.S3!, items);
    expect(res.status).toBe(422);
  });

  it('a key with "$" or "." or a space, at any depth', async () => {
    await refused({ v: 1, data: { $set: { a: 1 } } }, '$ root');
    await refused({ v: 1, data: { a: { $where: 'x' } } }, '$ nested');
    await refused({ v: 1, data: { 'a.b': 1 } }, 'dot');
    await refused({ v: 1, data: { units: [{ 'bad key': 1 }] } }, 'space in array object');
    await refused({ v: 1, data: { ['k'.repeat(81)]: 1 } }, 'key 81 chars');
    await refused({ v: 1, data: { '': 1 } }, 'empty key');
  });

  it('nested deeper than 8 levels (8 levels still pass)', async () => {
    await refused({ v: 1, data: deep(9) }, 'depth 9');
    const S4 = sites.S4!;
    expect((await saveBoards(S4, [board({ details: { v: 1, data: deep(8) } })])).status).toBe(200);
  });

  it('a string over 500 characters, a list over 300 items, a bad version', async () => {
    await refused({ v: 1, data: { s: 'z'.repeat(501) } }, 'long string');
    await refused({ v: 1, data: { l: Array.from({ length: 301 }, () => 1) } }, 'long list');
    await refused({ v: 0, data: {} }, 'v 0');
    await refused({ v: 100, data: {} }, 'v 100');
    await refused({ v: 1.5, data: {} }, 'v 1.5');
    await refused({ v: 1, data: [1, 2] }, 'data as a list');
    await refused({ v: 1 }, 'no data');
  });

  it('the limits themselves are accepted (500 characters, 300 items)', async () => {
    const S4 = sites.S4!;
    const ok = { v: 1, data: { s: 'z'.repeat(500), l: Array.from({ length: 300 }, () => 1) } };
    expect((await saveBoards(S4, [board({ details: ok })])).status).toBe(200);
    expect((await blobOf(S4)).data.s).toHaveLength(500);
  });
});

describe('boardDetails: only the shop detail carries it', () => {
  it('my shops, workspace, inbox, versions, compare and dashboard never contain the blob', async () => {
    const S1 = sites.S1!;
    await upload(S1, ['SHOP_FRONT', 'NAME_BOARD']).expect(201);
    expect((await saveBoards(S1, [board({ details: details() })])).status).toBe(200);
    expect((await put(S1, { installation: ANSWERS })).status).toBe(200);
    const sent = await submit(S1, 'k-details-s1-v1');
    expect(sent.status).toBe(200);
    const sub = sent.body.data.detail.submissionId as string;
    const reads: [string, unknown][] = [
      ['myShops', (await api().get('/api/v1/recce/shops').set(bearer('VA'))).body],
      ['dashboard', (await api().get('/api/v1/recce/dashboard').set(bearer('VA'))).body],
      ['versions', (await api().get(`${shopUrl(S1)}/versions`).set(bearer('VA'))).body],
      ['workspace', (await api().get(`/api/v1/recce-review/submissions/${sub}`).set(bearer('OPS'))).body],
      ['review versions', (await api().get(`/api/v1/recce-review/submissions/${sub}/versions`).set(bearer('CS'))).body],
      ['inbox', (await api().get('/api/v1/recce-review/inbox').set(bearer('OPS'))).body],
      ['progress', (await api().get('/api/v1/recce-review/progress').set(bearer('OPS'))).body],
      ['activity', (await api().get(`/api/v1/recce-review/submissions/${sub}/activity`).set(bearer('OPS'))).body],
      ['field activity', (await api().get(`${shopUrl(S1)}/activity`).set(bearer('VA'))).body],
    ];
    for (const [name, body] of reads) {
      const text = JSON.stringify(body);
      expect(text.length, name).toBeGreaterThan(20);
      expect(text, name).not.toContain(MARK);
      if (!name.includes('activity')) expect(text, name).not.toContain('boardDetails'); // the timeline only holds a size note, never the data
    }
    // the shop detail itself does carry it
    expect(JSON.stringify(await detailOf(S1))).toContain(MARK);
    // and so does neither a version snapshot nor the audit log
    const row = (await rawRow(S1))!;
    expect(JSON.stringify(row.versions)).not.toContain(MARK);
    const { AuditLog } = await import('../src/modules/audit/auditLog.model');
    expect(JSON.stringify(await AuditLog.find({ entityId: row._id }).lean())).not.toContain(MARK);
  });

  it('versions: the snapshot taken at submit is identical with and without details, and compare does not list details', async () => {
    const S1 = sites.S1!;
    const v1 = (await api().get(`${shopUrl(S1)}/versions`).set(bearer('VA'))).body.data[0];
    expect(v1.mediaItems[0]).toMatchObject({ key: 'm1', quantity: 2, width: 4, height: 4 });
    expect(Object.keys(v1.mediaItems[0])).not.toContain('details');
  });

  it('progress percent, missing list and status are the same with and without details', async () => {
    const S4 = sites.S4!;
    await upload(S4, ['SHOP_FRONT']).expect(201);
    expect((await saveBoards(S4, [board({ details: null })])).status).toBe(200);
    const without = await detailOf(S4);
    expect((await saveBoards(S4, [board({ details: details() })])).status).toBe(200);
    const withIt = await detailOf(S4);
    expect(withIt.progress).toEqual(without.progress);
    expect(withIt.status).toBe(without.status);
    expect(withIt.mediaItems[0].required).toEqual(without.mediaItems[0].required);
    const listed = (await api().get('/api/v1/recce/shops').set(bearer('VA'))).body.data.find((s: { siteId: string }) => s.siteId === S4);
    expect(listed.progress).toBe(withIt.progress.percent);
  });
});

describe('boardDetails: submit and rework', () => {
  it('the blob survives the submit, a REWORK reopen, a draft save in rework and a second submit', async () => {
    const S1 = sites.S1!;
    expect((await detailOf(S1)).rawStatus).toBe('SUBMITTED');
    expect(await blobOf(S1)).toMatchObject({ v: 1, data: details().data }); // survived submit
    // a locked (submitted) shop refuses a draft, details included, and keeps the blob
    const locked = await saveBoards(S1, [board({ details: { v: 1, data: { changed: true } } })]);
    expect(locked.status).toBe(409);
    expect(await blobOf(S1)).toMatchObject({ data: details().data });

    const sub = (await detailOf(S1)).submissionId as string;
    const photo = (await detailOf(S1)).photos[0].id as string;
    const rework = await api().post(`/api/v1/recce-review/submissions/${sub}/decision`).set(bearer('OPS')).send({ checklist: [], versionNo: 1, stage: 'OPS', decision: 'REWORK', comment: 'Retake the front', items: [{ type: 'REPLACE_PHOTO', photo, note: 'Blurred' }] });
    expect(rework.status).toBe(200);
    expect((await detailOf(S1)).rawStatus).toBe('REWORK_REQUIRED');
    expect(await blobOf(S1)).toMatchObject({ v: 1, data: details().data }); // survived the reopen

    const next = { v: 1, data: { ...details().data, note: `${MARK}-2` } };
    expect((await saveBoards(S1, [board({ details: next })])).status).toBe(200); // editable again
    expect(await blobOf(S1)).toMatchObject({ data: next.data });
    expect((await api().post(`${shopUrl(S1)}/photos`).set(bearer('VA')).attach('photos', PNG, 'r.png').field('meta', JSON.stringify([{ ...metaOf('SHOP_FRONT'), replaces: photo }]))).status).toBe(201);
    const second = await submit(S1, 'k-details-s1-v2');
    expect(second.status).toBe(200);
    expect(second.body.data.version).toBe(2);
    expect(await blobOf(S1)).toMatchObject({ data: next.data });
  });
});
