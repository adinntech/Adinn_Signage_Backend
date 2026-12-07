import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import type { Express } from 'express';

/**
 * Marks about ONE unit (2026-12-05): a reviewer marks the SIZE of Unit 2 only. It is its own mark (next to the board's size mark), keeps its own
 * history, and becomes a rework item that names the unit. Media type and quantity stay whole-board marks. Over HTTP, in-memory MongoDB only.
 */
let mongod: MongoMemoryServer;
let app: Express;
let disconnectDb: () => Promise<unknown>;
let root: string;
const tokens: Record<string, string> = {};
const ids: Record<string, string> = {};
const as = (k: string) => ({ Authorization: `Bearer ${tokens[k]}` });
const api = () => request(app);
const BASE = '/api/v1';

let n = 0;
const png = () => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(`unit-mark-${++n}-${Math.random()}`)]);
const SIX = [['SHOP_FRONT', 13.0412, 80.2345], ['SIDE_VIEW', 13.04122, 80.23455], ['LONG_SHOT', 13.04105, 80.2343], ['ANNOTATED_VIEW', 13.04121, 80.23448], ['LOCATION_VIEW', 13.04118, 80.23451], ['ACCESS_PATH', 13.0409, 80.2342]] as const;
const metas = () => SIX.map(([category, lat, lng]) => ({ clientId: `c-${Date.now()}-${++n}-${category}`, category, mediaKey: '', caption: category, capturedAt: new Date().toISOString(), lat, lng, gpsAccuracy: 8, width: 3000, height: 4000, source: 'LIVE_CAMERA', device: 'Test phone' }));
const shop = (siteId: string) => `${BASE}/recce/shops/${siteId}`;
const boards = [{
  key: 'b1', name: 'GSB', quantity: 2, width: 6, height: 4, unit: 'FT', sided: 'SINGLE', condition: 'PROPOSED', position: 'Shop fascia',
  units: [{ key: 'b1_u1', unitNo: 1, width: 6, height: 4, unit: 'FT' }, { key: 'b1_u2', unitNo: 2, width: 8, height: 3, unit: 'FT' }],
}];
const installation = { ladderRequired: 'YES', scaffoldingRequired: 'NO', craneRequired: 'NO', hydraRequired: 'NO', manualInstallationPossible: 'YES', electricalAccess: 'AVAILABLE', installationHeightFt: 12, notes: 'ok' };
const workspace = async (who: string, sub: string) => (await api().get(`${BASE}/recce-review/submissions/${sub}`).set(as(who))).body.data;
const marksUrl = (sub: string) => `${BASE}/recce-review/submissions/${sub}/marks`;
const mark = (who: string, sub: string, stage: string, decision: string, targets: unknown[], reason = '') =>
  api().post(marksUrl(sub)).set(as(who)).send({ stage, versionNo: 1, decision, reason, targets });

let sub = '';

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'recce-unit-marks-'));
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

  const vendor = await Vendor.create({ code: 'VND-0048', name: 'S R Glass', nameKey: 'S R Glass', type: 'ORGANIZATION', mobile: '9344124985', status: 'ACTIVE', kyc: { pan: true, gst: true, bank: true, address: true }, zohoVendorNo: '11121' } as never);
  const passwordHash = await hashPassword('Passw0rd!x');
  for (const [key, name, role] of [['VA', 'S R Glass', 'VENDOR'], ['OPS', 'Operations Arvind', 'OPERATIONS'], ['CS', 'Client Servicing Priya', 'CLIENT_SERVICING'], ['ADMIN', 'Admin', 'SUPER_ADMIN']] as const) {
    ids[key] = String(((await User.create({ name, email: `${key.toLowerCase()}@t.com`, role, passwordHash, ...(key === 'VA' ? { vendorId: vendor._id } : {}) } as never)) as unknown as { _id: unknown })._id);
  }
  const client = await Client.create({ name: 'DEMO', code: 'DM' });
  const p = await Project.create({ code: '20262026', name: 'DEMO - 2026-FIRST', client: client._id, status: 'IN_PROGRESS', assignedTo: ids.OPS, createdBy: ids.CS, requirementType: 'SHOP_DETAILS' });
  ids.S1 = String((await Site.create({ project: p._id, seq: 1, siteCode: '20262026-S001', scenario: 'MEASUREMENT_REQUIRED', dealerName: 'Dealer 1', boardType: 'Board', quantity: 2, district: 'CHENNAI', location: 'T. Nagar', lat: 13.041, lng: 80.234, channel: 'VENDOR', vendor: vendor._id }))._id);
  for (const k of ['OPS', 'CS', 'ADMIN']) tokens[k] = (await api().post(`${BASE}/auth/login`).send({ email: `${k.toLowerCase()}@t.com`, password: 'Passw0rd!x' })).body.data.accessToken;
  tokens.VA = (await api().post(`${BASE}/auth/vendor-login`).send({ vendorId: '1121' })).body.data.accessToken;
  await api().put(`${BASE}/recce-review/config`).set(as('ADMIN')).send({ sequential: false, requiredPhotos: { default: SIX.map((s) => s[0]) } }).expect(200);

  await api().put(`${shop(ids.S1!)}/draft`).set(as('VA')).send({ mediaItems: boards, installation }).expect(200);
  const m = metas();
  let r = api().post(`${shop(ids.S1!)}/photos`).set(as('VA'));
  m.forEach((_, i) => { r = r.attach('photos', png(), `p${i}.png`); });
  await r.field('meta', JSON.stringify(m)).expect(201);
  // Board-by-board evidence (2026-12-05): each of the two boards needs its own photo and a signage marking on it.
  const at = new Date().toISOString();
  for (const unit of ['b1_u1', 'b1_u2']) {
    await api().post(`${shop(ids.S1!)}/photos`).set(as('VA')).attach('photos', png(), `${unit}.png`).field('meta', JSON.stringify([{ category: 'SHOP_FRONT', mediaKey: 'b1', unitKey: unit, capturedAt: at, lat: 13.04, lng: 80.23, width: 1600, height: 1200, clientId: `cid-${unit}-photo` }])).expect(201);
  }
  const have = (await api().get(shop(ids.S1!)).set(as('VA'))).body.data.photos as { id: string; unitKey: string | null }[];
  for (const unit of ['b1_u1', 'b1_u2']) {
    const photo = have.find((x) => x.unitKey === unit)!;
    await api().put(`${shop(ids.S1!)}/photos/${photo.id}/annotation`).set(as('VA')).attach('edited', png(), 'm.png').field('annotations', JSON.stringify([{ id: `r-${unit}`, type: 'rectangle', x: 1, y: 2, w: 50, h: 30, color: 4294901760, itemId: unit }])).expect(200);
  }
  expect((await api().post(`${shop(ids.S1!)}/submit`).set(as('VA')).send({ idempotencyKey: 'submit-units-1', notes: 'done' })).status).toBe(200);
  sub = (await api().get(shop(ids.S1!)).set(as('VA'))).body.data.submissionId as string;
});
afterAll(async () => {
  await disconnectDb();
  await mongod.stop();
  fs.rmSync(root, { recursive: true, force: true });
});

type WsMark = { stage: string; kind: string; mediaKey: string; unitKey: string | null; field: string | null; decision: string; reason: string; sent: boolean; history: { decision: string }[] };

describe('marks about one unit', () => {
  it('the version keeps the units, so a reviewer can see each size', async () => {
    const ws = await workspace('OPS', sub);
    const v = ws.versions[0].mediaItems[0];
    expect(v.units.map((u: { key: string; width: number }) => [u.key, u.width])).toEqual([['b1_u1', 6], ['b1_u2', 8]]);
  });

  it('marks the SIZE of Unit 2 only: its own mark, next to the whole-board size mark', async () => {
    const r = await mark('OPS', sub, 'OPS', 'REWORK', [{ kind: 'BOARD', mediaKey: 'b1', unitKey: 'b1_u2', field: 'SIZE', reason: 'Measure again, the height looks wrong' }]);
    expect(r.status).toBe(200);
    expect((await mark('OPS', sub, 'OPS', 'APPROVED', [{ kind: 'BOARD', mediaKey: 'b1', field: 'SIZE' }])).status).toBe(200); // the board-level size mark is a different mark
    const marks = ((await workspace('OPS', sub)).marks as WsMark[]).filter((m) => m.stage === 'OPS' && m.kind === 'BOARD');
    expect(marks).toHaveLength(2);
    expect(marks.find((m) => m.unitKey === 'b1_u2')).toMatchObject({ decision: 'REWORK', field: 'SIZE', sent: false });
    expect(marks.find((m) => !m.unitKey)).toMatchObject({ decision: 'APPROVED', field: 'SIZE' });
  });

  it('changing the unit mark keeps the earlier answer in its history and does not touch the board mark', async () => {
    expect((await mark('OPS', sub, 'OPS', 'REJECTED', [{ kind: 'BOARD', mediaKey: 'b1', unitKey: 'b1_u2', field: 'SIZE', reason: 'Wrong, measure the full board' }])).status).toBe(200);
    const marks = ((await workspace('OPS', sub)).marks as WsMark[]).filter((m) => m.stage === 'OPS' && m.kind === 'BOARD');
    expect(marks).toHaveLength(2);
    const u2 = marks.find((m) => m.unitKey === 'b1_u2')!;
    expect(u2.decision).toBe('REJECTED');
    expect(u2.history.map((h) => h.decision)).toEqual(['REWORK']);
    expect(marks.find((m) => !m.unitKey)!.decision).toBe('APPROVED');
  });

  it('refuses a unit that is not in the board, and a unit mark for quantity or media type', async () => {
    expect((await mark('OPS', sub, 'OPS', 'REWORK', [{ kind: 'BOARD', mediaKey: 'b1', unitKey: 'b1_u9', field: 'SIZE', reason: 'No such unit' }])).status).toBe(400);
    expect((await mark('OPS', sub, 'OPS', 'REWORK', [{ kind: 'BOARD', mediaKey: 'b1', unitKey: 'b1_u1', field: 'QUANTITY', reason: 'Quantity is wrong' }])).status).toBe(400);
  });

  it('sending the rework turns the unit mark into an item that names the unit', async () => {
    const r = await api().post(`${BASE}/recce-review/submissions/${sub}/decision`).set(as('OPS')).send({ stage: 'OPS', decision: 'REWORK', versionNo: 1, comment: 'Please correct', checklist: [], items: [] });
    expect(r.status).toBe(200);
    const ws = await workspace('OPS', sub);
    const item = ws.reworks[0].items.find((i: { type: string }) => i.type === 'FIX_MEASUREMENT');
    expect(item).toMatchObject({ mediaKey: 'b1', unitKey: 'b1_u2' });
    expect(item.note).toMatch(/^Unit 2: /);
    expect(((ws.marks as WsMark[]).find((m) => m.unitKey === 'b1_u2'))!.sent).toBe(true);
  });
});

describe('report PDF of one unit', () => {
  const pdf = (project: string, q: string) => api().get(`${BASE}/recce-review/tracking/projects/${project}/export/unit-pdf?${q}`).set(as('OPS')).buffer(true).parse((res, cb) => { const c: Buffer[] = []; res.on('data', (d: Buffer) => c.push(d)); res.on('end', () => cb(null, Buffer.concat(c))); });

  it('gives a PDF for Unit 2 alone, named after the unit', async () => {
    const project = (await api().get(shop(ids.S1!)).set(as('VA'))).body.data.project.id as string;
    const r = await pdf(project, `siteId=${ids.S1}&boardKey=b1&unitKey=b1_u2`);
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toContain('application/pdf');
    expect(String(r.headers['content-disposition'])).toContain('Unit_2');
    expect((r.body as Buffer).subarray(0, 4).toString()).toBe('%PDF');
  });

  it('answers 404 for a unit that does not exist', async () => {
    const project = (await api().get(shop(ids.S1!)).set(as('VA'))).body.data.project.id as string;
    expect((await pdf(project, `siteId=${ids.S1}&boardKey=b1&unitKey=b1_u9`)).status).toBe(404);
  });
});
