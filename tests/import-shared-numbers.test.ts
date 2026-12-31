import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import ExcelJS from 'exceljs';
import type { Express } from 'express';
import { gstCheckChar } from '../src/common/gst';

/**
 * A shared mobile or GST number is pointed out and counted, never stops the import. A missing or wrong GST number never stops the import either;
 * it is added later by uploading the sheet again. A file uploaded again with rows moved never overwrites a shop with another shop's row.
 */
let mongod: MongoMemoryServer;
let app: Express;
let disconnectDb: () => Promise<unknown>;
let token = '';
const auth = () => ({ Authorization: `Bearer ${token}` });
const api = () => request(app);

const HEAD = ['S.no', 'Shop Name', 'Owner Name', 'Address', 'Mobile no', 'GST', 'Area', 'District'];
const gstOf = (i: number) => { const f = `33BBBCB${String(i).padStart(4, '0')}M1Z`; return f + gstCheckChar(f + '0'); };
type Row = { rowNumber: number; state: string; mapped: Record<string, any>; dup?: { type?: string } | null; warnings: { code: string; message: string }[] };

async function xlsx(rows: unknown[][]) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Shops');
  rows.forEach((r) => ws.addRow(r));
  return Buffer.from((await wb.xlsx.writeBuffer()) as ArrayBuffer);
}
async function newProject(code: string) {
  const c = await api().post('/api/v1/clients').set(auth()).send({ name: `Client ${code}`, code });
  const p = await api().post('/api/v1/projects').set(auth()).send({ clientId: c.body.data._id, campaign: code, requirement: { source: 'EMAIL', siteDataScenario: 'MEASUREMENT_REQUIRED' } });
  return p.body.data._id as string;
}
const base = (pid: string) => `/api/v1/projects/${pid}/sites/imports`;
async function stage(pid: string, rows: unknown[][], file: string) {
  const up = await api().post(base(pid)).set(auth()).attach('file', await xlsx([HEAD, ...rows]), file);
  const b = up.body.data.batch._id as string;
  const pv = await api().post(`${base(pid)}/${b}/preview`).set(auth()).send({ mapping: up.body.data.suggestedMapping, duplicatePolicy: 'update' });
  expect(pv.status, JSON.stringify(pv.body)).toBe(200);
  return { b, summary: pv.body.data.summary };
}
const rowsOf = async (pid: string, b: string, query = '') => (await api().get(`${base(pid)}/${b}/rows?limit=50${query}`).set(auth())).body.data as Row[];
const commit = async (pid: string, b: string) => (await api().post(`${base(pid)}/${b}/commit`).set(auth()).send({ duplicatePolicy: 'update' })).body.data.result;
const sitesOf = async (pid: string) => (await api().get(`/api/v1/projects/${pid}/sites?limit=100&sort=seq`).set(auth())).body.data as Record<string, any>[];

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  process.env.NODE_ENV = 'test';
  process.env.MONGODB_URI = mongod.getUri();
  process.env.JWT_ACCESS_SECRET = 'test-secret-test-secret-test-secret-123';
  const db = await import('../src/config/db');
  disconnectDb = db.disconnectDb;
  await db.connectDb();
  const { User } = await import('../src/modules/users/user.model');
  const { hashPassword } = await import('../src/modules/auth/auth.service');
  app = (await import('../src/app')).createApp();
  await User.create({ name: 'BD', email: 'bd@t.com', role: 'BD', passwordHash: await hashPassword('Passw0rd!x') });
  token = (await api().post('/api/v1/auth/login').send({ email: 'bd@t.com', password: 'Passw0rd!x' })).body.data.accessToken;
});
afterAll(async () => {
  await disconnectDb();
  await mongod.stop();
});

const SHOPS = [
  [1, 'Adinn Office', 'Vignesh', '1 Kalavasal Road', 9345771779, '', 'Kalavasal', 'Madurai'],
  [2, 'Adinn Factory', 'Balu', '2 Thoppur Road', 9345771779, gstOf(2), 'Thoppur', 'Madurai'],
  [3, 'Karthi Stores', 'Vikram', '3 Colony Road', 7092558277, gstOf(2), 'Colony', 'Madurai'],
  [4, 'Nandhini Mart', 'Nandhini', '4 Temple Road', 9443741176, 'WRONGGST', 'Villapuram', 'Madurai'],
];

describe('shared mobile / GST numbers in an import', () => {
  let pid = '';
  it('counts and names them, and still imports every row (also without a GST number or with a wrong one)', async () => {
    pid = await newProject('SHN');
    const { b, summary } = await stage(pid, SHOPS, 'shops.xlsx');
    expect(summary).toMatchObject({ sameMobile: 2, sameGst: 2, error: 0, duplicates: 0, importable: 4, updates: 0 });
    const mobile = await rowsOf(pid, b, '&state=SAME_MOBILE');
    expect(mobile.map((r) => r.rowNumber)).toEqual([2, 3]);
    expect(mobile[0]!.warnings.find((w) => w.code === 'SAME_MOBILE')!.message).toBe('Same mobile number as row 3 of this file');
    const gst = await rowsOf(pid, b, '&state=SAME_GST');
    expect(gst.map((r) => r.rowNumber)).toEqual([3, 4]);
    const wrong = (await rowsOf(pid, b)).find((r) => r.rowNumber === 5)!;
    expect(wrong.state).toBe('WARNING');
    expect(wrong.warnings.map((w) => w.code)).toContain('BAD_GST');
    expect(await commit(pid, b)).toMatchObject({ created: 4, errorRows: 0, skippedRows: 0 });
    expect((await sitesOf(pid)).map((s) => s.gstin ?? '')).toEqual(['', gstOf(2), gstOf(2), '']);
  });

  it('a number already on a project shop is pointed out; the row\'s own shop does not count; a typed number is counted at once', async () => {
    const { b, summary } = await stage(pid, [[1, 'New Shop', 'Someone', '9 New Road', 7092558277, gstOf(9), 'Anna Nagar', 'Madurai']], 'more.xlsx');
    expect(summary).toMatchObject({ sameMobile: 1, sameGst: 0, duplicates: 0, importable: 1 });
    const [row] = await rowsOf(pid, b);
    expect(row!.warnings.find((w) => w.code === 'SAME_MOBILE')!.message).toMatch(/^Same mobile number as .*-S003 Karthi Stores in this project$/);
    const typed = await api().patch(`${base(pid)}/${b}/rows/${(row as any)._id}`).set(auth()).send({ mapped: { gstin: gstOf(2) } });
    expect(typed.body.data.summary).toMatchObject({ sameGst: 1, sameMobile: 1 });
  });

  it('the same sheet uploaded again with the GST number filled in updates that shop, adds nothing', async () => {
    const filled = SHOPS.map((r) => (r[0] === 1 ? [r[0], r[1], r[2], r[3], r[4], gstOf(1), r[6], r[7]] : r));
    const { b, summary } = await stage(pid, filled, 'shops.xlsx');
    expect(summary).toMatchObject({ duplicates: 4, importable: 4, updates: 4 });
    expect(await commit(pid, b)).toMatchObject({ created: 0, updated: 4 });
    const sites = await sitesOf(pid);
    expect(sites).toHaveLength(4);
    expect(sites[0]!.gstin).toBe(gstOf(1));
  });

  it('a file uploaded again with a new row on top does not overwrite shops by row number', async () => {
    const shifted = [[0, 'Brand New Traders', 'Anand', '7 Lake Road', 9111111111, '', 'K Pudur', 'Madurai'], ...SHOPS];
    const { b, summary } = await stage(pid, shifted, 'shops.xlsx');
    expect(summary).toMatchObject({ importable: 5, updates: 4 });
    expect(await commit(pid, b)).toMatchObject({ created: 1, updated: 4 });
    const sites = await sitesOf(pid);
    expect(sites.map((s) => s.shopName)).toEqual(['Adinn Office', 'Adinn Factory', 'Karthi Stores', 'Nandhini Mart', 'Brand New Traders']);
  });

  it('a repeated row inside one file is counted once in "will import"', async () => {
    const p = await newProject('REP');
    const { b, summary } = await stage(p, [SHOPS[0]!, SHOPS[0]!], 'twice.xlsx');
    expect(summary).toMatchObject({ duplicates: 1, importable: 1, updates: 0 });
    expect(await commit(p, b)).toMatchObject({ created: 1, skippedRows: 1 });
  });
});
