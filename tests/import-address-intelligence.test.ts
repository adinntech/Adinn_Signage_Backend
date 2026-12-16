import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import ExcelJS from 'exceljs';
import mongoose from 'mongoose';
import type { Express } from 'express';

// The client sheet: the whole address is in the LOCATION column; no District, Pincode or Address column.
const FILE = 'Erode_Tiruppur_Recce.xlsx';
const HEAD = ['S.NO', 'CLINET NAME', 'DEALER NAME', 'LOCATION', 'RECCE DATE'];
const ROWS: [string, string, string, string][] = [
  ['SANGEETHA MOBILES', 'SANGEETHA MOBILES', '9, Rajalakshmi Complex Bhavani, near New Bus Stand,\nErode, Tamil Nadu 638301', '08.12.2026'],
  ['ICICI BANK', 'ICICI', '2/308, Durga Nagar,\nSiruvani Main Road, Kalampalayam,', '09.12.2026'],
  ['ICICI BANK', 'ICICI', '31 & 32 DESHABANDHU STREET, RAMNAGAR COIMBATORE - 641009', '09.12.2026'],
  ['SHYAM STEEL', 'KANDHAN STEEL', '374/1C AVINASI MAIN ROAD, NEAR PALANGARAI BYE PASS ROUNDANA, AVINASI', '10.12.2026'],
  ['PUPA', 'SIVA TILES', '5/282, VASAVI RICE MILL COMPOUND, UDUMALAI ROAD, KOMARALINGAM, MADATHU KULAM - TIRUPUR', '10.12.2026'],
  ['SHYAM STEEL', 'VELUMANI & SONS', '10 NALLI GOUNDAN NAGAR, NALLUR EAST, OPP TO KVB BANK, KANKEYAM MAIN ROAD, TIRUPUR', '10.12.2026'],
  ['SHYAM STEEL', 'VELU CEMENT', '165/9 ATTUR ROAD, PERMBALUR', '12.12.2026'],
  ['AGNI', 'SRI KRISHNA TRRADERS', 'MUSIRI ROAD, THOORAIYUR , TRICHJY', '12.12.2026'],
  ['AGNI', 'MARUTHI TRADERS', 'MAIROAD, VARICHETTI PALAYAM- 621012', '12.12.2026'],
];
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

const EXPECT = [
  { district: 'Erode', pincode: '638301', location: 'Bhavani' },
  { district: undefined, pincode: undefined, location: 'Kalampalayam' },
  { district: 'Coimbatore', pincode: '641009', location: 'Ramnagar' },
  { district: undefined, pincode: undefined, location: 'Avinasi' },
  { district: 'Tirupur', pincode: undefined, location: 'Madathu Kulam' },
  { district: 'Tirupur', pincode: undefined, location: 'Nallur East' },
  { district: 'Perambalur', pincode: undefined, location: 'Perambalur' },
  { district: 'Trichy', pincode: undefined, location: 'Thooraiyur' },
  { district: undefined, pincode: '621012', location: 'Varichetti Palayam' },
];

let mongod: MongoMemoryServer;
let app: Express;
let disconnectDb: () => Promise<unknown>;
const tokens: Record<string, string> = {};
const uid: Record<string, string> = {};
const as = (r: string) => ({ Authorization: `Bearer ${tokens[r]}` });
const api = () => request(app);
const geoCalls: string[] = [];
let uploadSheet: (p: string, f: { buffer: Buffer; originalname: string; size: number }, a: never, src?: string) => Promise<{ batch: { _id: string }; suggestedMapping: Record<string, string>; problems: string[] }>;

async function sheet() {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Sheet1');
  ws.addRow(HEAD);
  ROWS.forEach((r, i) => ws.addRow([i + 1, ...r]));
  return Buffer.from((await wb.xlsx.writeBuffer()) as ArrayBuffer);
}
const extract = async (projectId: string, source: string) => {
  const buffer = await sheet();
  return uploadSheet(projectId, { buffer, originalname: FILE, size: buffer.length }, { id: uid.OPS } as never, source);
};
const base = (p: string) => `/api/v1/projects/${p}/sites/imports`;
const preview = (p: string, b: string, mapping: object, duplicatePolicy: string) => api().post(`${base(p)}/${b}/preview`).set(as('OPS')).send({ mapping, duplicatePolicy, scenario: 'MEASUREMENT_REQUIRED' });
const rowsOf = async (p: string, b: string) => (await api().get(`${base(p)}/${b}/rows?limit=50`).set(as('OPS'))).body.data as Record<string, any>[];
const sitesOf = async (p: string) => (await api().get(`/api/v1/projects/${p}/sites?limit=100&sort=seq`).set(as('OPS'))).body.data as Record<string, any>[];

async function newProject(campaign: string, code: string) {
  const clientId = (await api().post('/api/v1/clients').set(as('BD')).send({ name: `${campaign} Client`, code })).body.data._id;
  const created = await api().post('/api/v1/projects').set(as('BD')).send({ clientId, campaign, status: 'DRAFT', requirementType: 'SHOP_MEASUREMENT', expectedShops: 9, startDate: '2026-12-01', targetDate: '2026-12-30', district: 'Erode', contacts: [{ name: 'Suresh Kumar', email: 'suresh@client.example', phone: '9876543210' }] });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const id = created.body.data._id as string;
  await api().post(`/api/v1/projects/${id}/assign`).set(as('BD')).send({ assigneeId: uid.OPS });
  return id;
}

beforeAll(async () => {
  vi.stubGlobal('fetch', async (url: string) => {
    const u = String(url);
    if (u.includes('/search')) {
      geoCalls.push(decodeURIComponent(u.split('q=')[1] ?? ''));
      return { ok: true, status: 200, json: async () => [{ lat: '11.2', lon: '77.6' }] };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  });
  mongod = await MongoMemoryServer.create();
  process.env.NODE_ENV = 'test';
  process.env.MONGODB_URI = mongod.getUri();
  process.env.JWT_ACCESS_SECRET = 'test-secret-test-secret-test-secret-123';
  process.env.GEOCODER_URL = 'http://geo.test';
  const db = await import('../src/config/db');
  disconnectDb = db.disconnectDb;
  await db.connectDb();
  const { User } = await import('../src/modules/users/user.model');
  const { hashPassword } = await import('../src/modules/auth/auth.service');
  app = (await import('../src/app')).createApp();
  for (const [key, role] of [['BD', 'BD'], ['OPS', 'OPERATIONS']] as const) {
    const u = await User.create({ name: key, email: `${key.toLowerCase()}@t.com`, role, passwordHash: await hashPassword('Passw0rd!x') });
    uid[key] = String(u._id);
    tokens[key] = (await api().post('/api/v1/auth/login').send({ email: `${key.toLowerCase()}@t.com`, password: 'Passw0rd!x' })).body.data.accessToken;
  }
  uploadSheet = (await import('../src/modules/sites/import.service')).uploadSheet as never;
});
afterAll(async () => {
  vi.unstubAllGlobals();
  await disconnectDb();
  await mongod.stop();
});

describe('Extract shops from a sheet whose LOCATION column holds the full address', () => {
  let pid = '';

  it('maps LOCATION to the address by itself, and all 9 rows come in with district, pincode and area where the address has them', async () => {
    pid = await newProject('addr-fresh', 'AFR');
    const up = await extract(pid, 'file-fresh');
    expect(up.suggestedMapping).toMatchObject({ 'DEALER NAME': 'dealerName', LOCATION: 'address1' });
    // the only thing a sheet without sizes needs is the measurement scenario; nothing about name or address is missing
    expect(up.problems.filter((p) => !/Size/.test(p))).toEqual([]);
    const b = up.batch._id;
    expect((await preview(pid, b, up.suggestedMapping, 'skip')).status).toBe(200);

    const rows = await rowsOf(pid, b);
    expect(rows).toHaveLength(9);
    expect(rows.filter((r) => r.state === 'ERROR')).toHaveLength(0);
    expect(rows.filter((r) => r.dup)).toHaveLength(0); // the two ICICI shops are two shops
    expect(rows.every((r) => !r.warnings.some((w: { code: string }) => w.code === 'MISSING_ADDRESS'))).toBe(true);

    const done = await api().post(`${base(pid)}/${b}/commit`).set(as('OPS')).send({});
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body.data.result).toMatchObject({ created: 9, skippedRows: 0, errorRows: 0 });

    const sites = await sitesOf(pid);
    expect(sites).toHaveLength(9);
    sites.forEach((s, i) => {
      expect(s.address1, `row ${i + 1}`).toBe(oneLine(ROWS[i]![2]));
      expect(s.district, `row ${i + 1} district`).toBe(EXPECT[i]!.district);
      expect(s.pincode, `row ${i + 1} pincode`).toBe(EXPECT[i]!.pincode);
      expect(s.location, `row ${i + 1} area`).toBe(EXPECT[i]!.location);
    });
  });

  it('the shops can be located on the map from the address, pincode and district that were read', async () => {
    const r = await api().post(`/api/v1/projects/${pid}/allocation/geocode`).set(as('OPS')).send({ limit: 12 });
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ tried: 9, found: 9, remaining: 0 });
    const first = geoCalls[0]!;
    expect(first).toContain('Rajalakshmi Complex Bhavani');
    expect(first).toContain('Erode');
    expect(first).toContain('638301');
    // the shop whose district was typed TRICHJY is looked up as Trichy, not by the typo
    expect(geoCalls.some((q) => q.includes('MUSIRI ROAD') && q.includes('Thooraiyur, Trichy, India'))).toBe(true);
  });

  it('shops that were imported the old way (full address kept in Location, no district) are fixed by extracting the file again with "update"', async () => {
    const { Site, ImportBatch } = await import('../src/modules/sites/site.model');
    const { isFindable } = await import('../src/modules/sites/site.ready');
    const old = await newProject('addr-old', 'AOL');
    const oldBatch = await ImportBatch.create({ project: old, fileName: FILE, headers: HEAD, mapping: { LOCATION: 'location', 'DEALER NAME': 'dealerName' }, scenario: 'MEASUREMENT_REQUIRED', status: 'COMMITTED', totalRows: 9 });
    await Site.collection.insertMany(ROWS.map((r, i) => ({
      project: new mongoose.Types.ObjectId(old), siteCode: `OLD-S${String(i + 1).padStart(3, '0')}`, seq: i + 1, scenario: 'MEASUREMENT_REQUIRED',
      dealerName: r[1], location: oneLine(r[2]), importBatch: oldBatch._id, sourceRow: i + 2, deletedAt: null, createdAt: new Date(), updatedAt: new Date(),
    })) as never);
    const before = await sitesOf(old);
    expect(before).toHaveLength(9);
    expect(before.some((s) => isFindable(s))).toBe(false); // the problem: no address, no district -> not findable, cannot be verified

    const up = await extract(old, 'file-old');
    expect(up.suggestedMapping.LOCATION).toBe('address1');
    expect((await preview(old, up.batch._id, up.suggestedMapping, 'update')).status).toBe(200);
    const rows = await rowsOf(old, up.batch._id);
    expect(rows.every((r) => r.dup?.type === 'EXISTING')).toBe(true); // each row is recognised as the shop it already is
    const done = await api().post(`${base(old)}/${up.batch._id}/commit`).set(as('OPS')).send({ duplicatePolicy: 'update' });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body.data.result).toMatchObject({ created: 0, updated: 9 });

    const after = await sitesOf(old);
    expect(after).toHaveLength(9); // nothing new was added
    expect(after.every((s) => isFindable(s))).toBe(true);
    after.forEach((s, i) => {
      expect(s.address1, `row ${i + 1}`).toBe(oneLine(ROWS[i]![2]));
      expect(s.district).toBe(EXPECT[i]!.district);
      expect(s.pincode).toBe(EXPECT[i]!.pincode);
      expect(s.location, `row ${i + 1} area`).toBe(EXPECT[i]!.location); // the long address in Location is replaced by the town
    });
  });
});
