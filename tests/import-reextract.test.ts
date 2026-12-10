import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import ExcelJS from 'exceljs';
import type { Express } from 'express';

let mongod: MongoMemoryServer;
let app: Express;
let disconnectDb: () => Promise<unknown>;
let token = '';
let pid = '';
let actor: { id: string } = { id: '' };
let uploadSheet: (p: string, f: { buffer: Buffer; originalname: string; size: number }, a: never, src?: string) => Promise<{ batch: { _id: string }; suggestedMapping: Record<string, string> }>;
const auth = () => ({ Authorization: `Bearer ${token}` });
const api = () => request(app);
const base = () => `/api/v1/projects/${pid}/sites/imports`;

const HEAD = ['S.no', 'Shop Name', 'Owner Name', 'Address', 'Mobile no', 'Area', 'District'];
const SHEET = [
  HEAD,
  [1, 'Iruvar Paintings & Hardware', 'Iruvar', '2/869 Melur Road', '', 'Othakadai', 'Madurai'],
  [2, 'Mani Hardwares', 'Mani', '1/3 Narasingam Road', '', 'Othakadai', 'Madurai'],
  [3, 'All India Hardware', 'All India', 'Melur Road', '', 'Melur', 'Madurai'],
];
async function xlsx(rows: unknown[][]) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Shops');
  rows.forEach((r) => ws.addRow(r));
  return Buffer.from((await wb.xlsx.writeBuffer()) as ArrayBuffer);
}
/** "Extract shops" of the stored project file `f1`: the same call the endpoint makes. */
const extract = async () => {
  const buffer = await xlsx(SHEET);
  return uploadSheet(pid, { buffer, originalname: 'Madurai_Test.xlsx', size: buffer.length }, actor as never, 'f1');
};
const preview = (b: string, mapping: object, duplicatePolicy: string) => api().post(`${base()}/${b}/preview`).set(auth()).send({ mapping, duplicatePolicy });
const rowsOf = async (b: string) => (await api().get(`${base()}/${b}/rows?limit=50`).set(auth())).body.data as Record<string, any>[];
const sitesOf = async () => (await api().get(`/api/v1/projects/${pid}/sites?limit=100`).set(auth())).body.data as Record<string, any>[];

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
  const u = await User.create({ name: 'BD', email: 'bd@t.com', role: 'BD', passwordHash: await hashPassword('Passw0rd!x') });
  actor = { id: String(u._id) };
  token = (await api().post('/api/v1/auth/login').send({ email: 'bd@t.com', password: 'Passw0rd!x' })).body.data.accessToken;
  uploadSheet = (await import('../src/modules/sites/import.service')).uploadSheet as never;
  const c = await api().post('/api/v1/clients').set(auth()).send({ name: 'Reextract Client', code: 'REX' });
  const p = await api().post('/api/v1/projects').set(auth()).send({ clientId: c.body.data._id, campaign: 'rex', requirement: { source: 'EMAIL', siteDataScenario: 'MEASUREMENT_REQUIRED' } });
  pid = p.body.data._id;
});
afterAll(async () => {
  await disconnectDb();
  await mongod.stop();
});

describe('extract the same project file again', () => {
  it('first extract creates 3 shops', async () => {
    const up = await extract();
    const b = up.batch._id;
    expect((await preview(b, up.suggestedMapping, 'skip')).status).toBe(200);
    const done = await api().post(`${base()}/${b}/commit`).set(auth()).send({});
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body.data.result.created).toBe(3);
    expect(await sitesOf()).toHaveLength(3);
  });

  it('edits (mobile + renamed shop) overwrite the same shops on the next extract: nothing new is added', async () => {
    const up = await extract();
    const b = up.batch._id;
    expect((await preview(b, up.suggestedMapping, 'update')).status).toBe(200);
    let rows = await rowsOf(b);
    // every row is recognised as the shop it was imported as, with a message naming that shop
    expect(rows.every((r) => r.dup?.type === 'EXISTING')).toBe(true);
    expect(rows[0]!.warnings.map((w: { message: string }) => w.message).join(' | ')).toMatch(/already imported as .*S001/);

    // edit row 1: add the missing mobile and rename the shop (the name no longer matches the old one)
    const r1 = rows.find((r) => r.rowNumber === 2)!;
    const edit = await api().patch(`${base()}/${b}/rows/${r1._id}`).set(auth()).send({ mapped: { mobile: '9809809808', shopName: 'Iruvar Paintings & Hardwares' } });
    expect(edit.status, JSON.stringify(edit.body)).toBe(200);
    rows = await rowsOf(b);
    const after = rows.find((r) => r.rowNumber === 2)!;
    expect(after.edits.map((e: { field: string }) => e.field).sort()).toEqual(['mobile', 'shopName']);
    expect(after.dup?.type).toBe('EXISTING'); // still the same shop, not a new one

    const done = await api().post(`${base()}/${b}/commit`).set(auth()).send({ duplicatePolicy: 'update' });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body.data.result).toMatchObject({ created: 0, updated: 3 });
    const sites = await sitesOf();
    expect(sites).toHaveLength(3);
    const first = sites.find((s) => s.siteCode?.endsWith('S001'))!;
    expect(first.mobile).toBe('9809809808');
    expect(first.shopName).toBe('Iruvar Paintings & Hardwares');
  });

  it('a third extract starts from the corrections already made, and still adds nothing', async () => {
    const up = await extract();
    const b = up.batch._id;
    expect((await preview(b, up.suggestedMapping, 'update')).status).toBe(200);
    const rows = await rowsOf(b);
    const r = rows.find((x) => x.rowNumber === 2)!;
    expect(r.mapped.mobile).toBe('9809809808');
    expect(r.mapped.shopName).toBe('Iruvar Paintings & Hardwares');
    expect(r.edits).toHaveLength(2);
    const done = await api().post(`${base()}/${b}/commit`).set(auth()).send({ duplicatePolicy: 'update' });
    expect(done.body.data.result).toMatchObject({ created: 0 });
    expect(await sitesOf()).toHaveLength(3);
  });

  it('a mobile typed in review that matches another row of the file is flagged at once (review count = commit result)', async () => {
    const up = await extract();
    const b = up.batch._id;
    expect((await preview(b, up.suggestedMapping, 'skip')).status).toBe(200);
    let rows = await rowsOf(b);
    const r3 = rows.find((r) => r.rowNumber === 4)!;
    const res = await api().patch(`${base()}/${b}/rows/${r3._id}`).set(auth()).send({ mapped: { mobile: '9809809808' } });
    expect(res.status).toBe(200);
    rows = await rowsOf(b);
    expect(rows.find((r) => r.rowNumber === 4)!.dup).toBeTruthy();
    const info = await api().get(`${base()}/${b}`).set(auth());
    const importable = info.body.data.summary.importable as number;
    const done = await api().post(`${base()}/${b}/commit`).set(auth()).send({});
    const { created, updated } = done.body.data.result;
    expect(created + updated).toBe(importable);
  });
});
