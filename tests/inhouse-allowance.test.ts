import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import type { Express } from 'express';

let mongod: MongoMemoryServer;
let app: Express;
let disconnectDb: () => Promise<unknown>;
let root = '';
const tokens: Record<string, string> = {};
const as = (r: string) => ({ Authorization: `Bearer ${tokens[r]}` });
const api = () => request(app);
let projectId = '';
let userId = '';
const BANK = { name: 'Karuppasami', mobile: '8838000173', accountHolderName: 'Karuppasami', accountNumber: '612201504976', ifsc: 'icic0006122', bankName: 'ICICI' };
const plus = (n: number) => new Date(Date.now() + n * 86_400_000 + 5.5 * 3_600_000).toISOString().slice(0, 10);
const ROWS = [
  { fromDate: plus(2), toDate: plus(3), description: 'Karuppasami Food', days: 2, perDay: 300 },
  { fromDate: plus(2), toDate: plus(3), description: 'Bus fare from Madurai to Perambalur, Ariyalur to Madurai Up & Down', days: 1, perDay: 900 },
] as const;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'inhouse-allow-'));
  process.env.NODE_ENV = 'test';
  process.env.MONGODB_URI = mongod.getUri();
  process.env.JWT_ACCESS_SECRET = 'test-secret-test-secret-test-secret-123';
  process.env.STORAGE_TYPE = 'local';
  process.env.LOCAL_UPLOAD_PATH = root;
  const db = await import('../src/config/db');
  disconnectDb = db.disconnectDb;
  await db.connectDb();
  expect(process.env.MONGODB_URI).toContain('127.0.0.1'); // never the real database
  const { User } = await import('../src/modules/users/user.model');
  const { Project } = await import('../src/modules/projects/project.model');
  const { hashPassword } = await import('../src/modules/auth/auth.service');
  app = (await import('../src/app')).createApp();
  for (const [key, role] of [['ADMIN', 'SUPER_ADMIN'], ['OPS', 'OPERATIONS'], ['BD', 'BD']] as const) {
    await User.create({ name: key, email: `${key.toLowerCase()}@t.com`, role, passwordHash: await hashPassword('Passw0rd!x') });
    tokens[key] = (await api().post('/api/v1/auth/login').send({ email: `${key.toLowerCase()}@t.com`, password: 'Passw0rd!x' })).body.data.accessToken;
  }
  userId = String((await User.create({ name: 'Deva', email: 'deva@t.com', employeeId: 'EMP77', role: 'RECCE_EXECUTIVE', passwordHash: await hashPassword('Passw0rd!x') }))._id);
  projectId = String((await Project.create({ code: '22072803', name: 'DALMIA CEMENT (BHARAT) LIMITED', expectedShops: 5 }))._id);
});
afterAll(async () => {
  await disconnectDb();
  await mongod.stop();
  fs.rmSync(root, { recursive: true, force: true });
});

const send = (body: Record<string, unknown>) => api().post('/api/v1/inhouse-allowance/requests').set(as('OPS')).send({ projectId, userId, rows: ROWS, to: ['accounts@t.com'], cc: [], bcc: [], subject: 'Action Required - Allowance', body: '<p>Dear Sir</p>', requestKey: 'key-0001-aaaa', ...body });

describe('in-house account details', () => {
  it('lists in-house logins and saves bank details (IFSC upper-cased)', async () => {
    expect((await api().get('/api/v1/inhouse-allowance/people').set(as('OPS'))).body.data[0]).toMatchObject({ name: 'Deva', employeeId: 'EMP77', bank: null });
    const r = await api().put(`/api/v1/inhouse-allowance/people/${userId}`).set(as('OPS')).send(BANK);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data.bank).toMatchObject({ accountNumber: '612201504976', ifsc: 'ICIC0006122' });
    expect((await api().get('/api/v1/inhouse-allowance/people').set(as('OPS'))).body.data[0].bank.bankName).toBe('ICICI');
  });
  it('rejects a bad phone, account number and IFSC, and other roles', async () => {
    const bad = await api().put(`/api/v1/inhouse-allowance/people/${userId}`).set(as('OPS')).send({ ...BANK, mobile: '12345', accountNumber: 'abc', ifsc: 'XX' });
    expect(bad.status).toBe(422);
    expect(bad.body.error.details.map((d: { path: string }) => d.path).sort()).toEqual(['accountNumber', 'ifsc', 'mobile']);
    expect((await api().get('/api/v1/inhouse-allowance/people').set(as('BD'))).status).toBe(403);
  });
});

describe('allowance request mail', () => {
  it('opens the compose screen with the recipients from Mail settings, the subject, the message and the variables', async () => {
    const set = await api().put('/api/v1/mail-settings/routing/INHOUSE_ALLOWANCE').set(as('ADMIN')).send({ to: ['accounts@t.com'], cc: ['ops@t.com'] });
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    const r = await api().post('/api/v1/inhouse-allowance/mail-draft').set(as('OPS')).send({ projectId, userId, rows: ROWS });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toMatchObject({ to: ['accounts@t.com'], cc: ['ops@t.com'], total: 1500 });
    expect(r.body.data.subject).toContain('22072803');
    expect(r.body.data.body).toContain('5 shops');
    expect(r.body.data.variables).toContainEqual(['Total amount', '₹1,500']);
    expect(r.body.data.mail).toHaveProperty('identities');
  });

  it('needs at least one recipient and a subject', async () => {
    const r = await send({ to: [], subject: '' });
    expect(r.status).toBe(422);
    expect(r.body.error.details.map((d: { path: string }) => d.path).sort()).toEqual(['subject', 'to']);
  });

  it('sends once, computes the amounts itself and never sends twice for the same key', async () => {
    const r = await send({ rows: ROWS.map((x) => ({ ...x, amount: 1 })) });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data).toMatchObject({ status: 'SENT', totalAmount: 1500, projectCode: '22072803', shopCount: 5, to: ['accounts@t.com'], subject: 'Action Required - Allowance', body: '<p>Dear Sir</p>' });
    expect(r.body.data.requestId).toMatch(/^Adn-Signage-InhAllow-\d{6}\d{2,}$/);
    expect(r.body.data.rows.map((x: { amount: number }) => x.amount)).toEqual([600, 900]);
    expect(r.body.data.account).toMatchObject({ ifsc: 'ICIC0006122' });
    const again = await send({});
    expect(again.body.data.requestId).toBe(r.body.data.requestId);
    expect((await api().get(`/api/v1/inhouse-allowance/requests?projectId=${projectId}`).set(as('OPS'))).body.data).toHaveLength(1);
  });

  it('needs account details, either saved or typed in the request', async () => {
    const { InhouseProfile } = await import('../src/modules/inhouse-allowance/inhouseAllowance.model');
    await InhouseProfile.deleteMany({});
    const none = await send({ requestKey: 'key-0002-bbbb' });
    expect(none.status).toBe(400);
    const typed = await send({ requestKey: 'key-0003-cccc', account: BANK });
    expect(typed.status, JSON.stringify(typed.body)).toBe(201);
  });

  it('sends the edited mail with attached documents (multipart)', async () => {
    const r = await api().post('/api/v1/inhouse-allowance/requests').set(as('OPS'))
      .field('data', JSON.stringify({ projectId, userId, rows: ROWS, account: BANK, to: ['a@t.com'], cc: ['b@t.com'], bcc: [], subject: 'Edited subject', body: '<p>Edited <strong>text</strong></p><script>x</script>', requestKey: 'key-0006-ffff' }))
      .attach('files', Buffer.from('%PDF-1.4 bill'), 'bill.pdf');
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data).toMatchObject({ subject: 'Edited subject', cc: ['b@t.com'], attachmentNames: ['bill.pdf'] });
    expect(r.body.data.body).not.toContain('script');
  });

  it('takes PDF, Excel, PowerPoint, Word and WEBP files, and refuses a file over 8 MB or a 9th file', async () => {
    const data = (key: string) => JSON.stringify({ projectId, userId, rows: ROWS, account: BANK, to: ['a@t.com'], cc: [], bcc: [], subject: 'Files', body: '<p>x</p>', requestKey: key });
    const ok = await api().post('/api/v1/inhouse-allowance/requests').set(as('OPS')).field('data', data('key-0009-iiii'))
      .attach('files', Buffer.from('%PDF-1.4'), 'a.pdf').attach('files', Buffer.from('PK'), 'b.xlsx').attach('files', Buffer.from('PK'), 'c.pptx')
      .attach('files', Buffer.from('PK'), 'd.docx').attach('files', Buffer.from('RIFFxxxxWEBP'), 'e.webp');
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.data.attachmentNames).toEqual(['a.pdf', 'b.xlsx', 'c.pptx', 'd.docx', 'e.webp']);
    const big = await api().post('/api/v1/inhouse-allowance/requests').set(as('OPS')).field('data', data('key-0010-jjjj')).attach('files', Buffer.alloc(9 * 1024 * 1024, 1), 'big.pdf');
    expect(big.status).toBe(400);
    expect(big.body.error.message).toMatch(/over 8 MB/);
    let many = api().post('/api/v1/inhouse-allowance/requests').set(as('OPS')).field('data', data('key-0011-kkkk'));
    for (let i = 0; i < 9; i++) many = many.attach('files', Buffer.from('x'), `f${i}.csv`);
    expect((await many).status).toBe(400);
  });

  it('checks the lines and builds the mail data', async () => {
    expect((await send({ requestKey: 'key-0004-dddd', rows: [{ ...ROWS[0], toDate: plus(1) }] })).status).toBe(422);
    const past = await send({ requestKey: 'key-0007-gggg', rows: [{ ...ROWS[0], fromDate: plus(-1), toDate: plus(1) }] });
    expect(past.status).toBe(422);
    expect(past.body.error.details[0]).toMatchObject({ message: 'Past dates are not allowed' });
    expect((await send({ requestKey: 'key-0008-hhhh', account: BANK, rows: [{ ...ROWS[0], fromDate: plus(0), toDate: plus(0) }] })).status).toBe(201); // today is allowed
    expect((await send({ requestKey: 'key-0005-eeee', rows: [] })).status).toBe(422);
    const { mailData } = await import('../src/modules/inhouse-allowance/inhouseAllowance.service');
    const d = mailData({ rows: [{ ...ROWS[0], amount: 600 }], total: 600, account: BANK, projectCode: '22072803', projectName: 'X', shopCount: 1, employee: 'Deva', employeeId: 'EMP77', requestedBy: 'OPS', client: 'DEEPA SILKS', orderNo: '20261214ORD#1' });
    expect(d.project).toMatchObject({ client: 'DEEPA SILKS', orderNo: '20261214ORD#1', shopCount: 1 });
    expect(d.project.period).toBe(plus(2).split('-').reverse().join('-') + ' to ' + plus(3).split('-').reverse().join('-'));
    expect(d).toMatchObject({ totalValue: 600 });
    expect(d.rows[0]).toMatchObject({ amountValue: 600 });
    expect(d.rows[0]).toMatchObject({ from: plus(2).split('-').reverse().join('-'), perDay: '₹300', amount: '₹600' });
    expect(d.account.mobile).toBe('+91 8838000173');
    expect(d.project.shops).toBe('1 shop');
  });
});

describe('excess return mail', () => {
  const post = () => api().post('/api/v1/inhouse-allowance/return-mail').set(as('OPS')).send({ projectId });

  it('1000 released, 500 spent: asks that person only for 500, both persons listed', async () => {
    const { Suspense } = await import('../src/modules/suspense/suspense.model');
    const { User } = await import('../src/modules/users/user.model');
    expect((await post()).status).toBe(409); // nothing released yet
    const other = await User.create({ name: 'Suresh', email: 'suresh@t.com', role: 'RECCE_EXECUTIVE', passwordHash: 'x' });
    const base = { project: projectId, shopCount: 1, estimatedPaise: 100000, amountPaise: 100000, issuedPaise: 100000, status: 'ISSUED' as const };
    await Suspense.create([{ ...base, user: userId, legKey: 'a', settledPaise: 50000 }, { ...base, user: other._id, legKey: 'b', settledPaise: 100000 }]);
    const r = await post();
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toMatchObject({ totalToReturn: 500, people: 2 });
  });

  it('counts an amount already returned', async () => {
    const { Suspense } = await import('../src/modules/suspense/suspense.model');
    await Suspense.updateOne({ project: projectId, legKey: 'a' }, { $set: { returnedPaise: 50000 } });
    expect((await post()).status).toBe(409);
  });
});

describe('project delete', () => {
  it('removes the allowance requests with the project', async () => {
    const { PROJECT_OWNED } = await import('../src/modules/projects/project.cascade');
    expect(PROJECT_OWNED.some((p) => p.name === 'In-house allowance requests')).toBe(true);
  });
});
