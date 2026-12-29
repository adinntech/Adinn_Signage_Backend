// BOM Admin / BOM Operations / BOM Inventory: create account, sign in by MPIN or password, forgot, and the BOM Studio
// hand-over of a CRM-registered account. In-memory database, never Atlas.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import type { Express } from 'express';

const mails: { to: string; code: string }[] = [];
vi.mock('../src/modules/auth/authMail', () => ({ sendAuthMail: async (m: { to: string; code: string }) => void mails.push(m) }));

let mongod: MongoMemoryServer;
let app: Express;
let User: typeof import('../src/modules/users/user.model').User;
let disconnectDb: () => Promise<unknown>;
const API = '/api/v1';
const bom = () => mongoose.connection.db!.collection('bom_users');
const person = (role: string, n: number, extra: object = {}) => ({ name: `Person ${n}`, email: `p${n}@adinn.test`, phone: `987650000${n}`, employeeId: `EMP${n}00`, role, platform: 'web', authMethod: 'MPIN', mpin: '2580', ...extra });
const register = (body: object) => request(app).post(`${API}/auth/register`).send(body);
const login = (body: object) => request(app).post(`${API}/auth/login`).send({ platform: 'web', ...body });
const openRoles = async () => (await request(app).get(`${API}/auth/register-options`)).body.data.openRoles as string[];
const launch = (token: string) => request(app).post(`${API}/bom-link/launch`).set('Authorization', `Bearer ${token}`);

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  process.env.NODE_ENV = 'test';
  process.env.MONGODB_URI = mongod.getUri();
  process.env.JWT_ACCESS_SECRET = 'test-secret-test-secret-test-secret-123';
  process.env.BOM_API_URL = 'http://127.0.0.1:1';
  process.env.BOM_WEB_URL = 'http://bom.example.test:3100';
  process.env.BOM_SSO_SECRET = 'bom-secret-bom-secret-bom-secret-123456';
  const db = await import('../src/config/db');
  disconnectDb = db.disconnectDb;
  await db.connectDb();
  ({ User } = await import('../src/modules/users/user.model'));
  app = (await import('../src/app')).createApp();
  await User.init();
  // The demo BOM Admin as create-bom-users.ts makes it, plus an account that exists only in BOM Studio.
  const demo = await User.create({ name: 'BOM Admin', email: 'bom.admin@bom.local', emailIsPlaceholder: true, employeeId: 'BOMADMIN', role: 'BOM_ADMIN', authMethod: 'MPIN', mpinHash: await bcrypt.hash('1234', 4) });
  await bom().insertMany([
    { _id: demo._id, employeeCode: 'ADM001', email: 'bom.admin@bom.local', name: 'Admin', role: 'admin', pinHash: 'keep' },
    { employeeCode: 'PRD001', email: 'studio@adinn.test', name: 'Studio only', role: 'production', pinHash: 'keep' },
  ]);
});
afterAll(async () => {
  await disconnectDb();
  await mongod.stop();
});

describe('BOM accounts work like the other CRM logins', () => {
  const cases = [['BOM_ADMIN', 1, 'admin'], ['BOM_OPERATIONS', 2, 'production'], ['BOM_INVENTORY', 3, 'inventory']] as const;

  it.each(cases)('%s: create account, open BOM Studio, forgot, sign in by MPIN and password', async (role, n, studioRole) => {
    const made = await register(person(role, n));
    expect(made.status).toBe(201);
    expect(made.body.data.user.home).toBe('/bom/dashboard');
    expect((await login({ identifier: `p${n}@adinn.test`, mpin: '2580', loginRole: role })).status).toBe(200);

    const url = await launch(made.body.data.accessToken);
    expect(url.status).toBe(200);
    expect(url.body.data.url).toContain('/sso#token=');
    const studio = await bom().findOne({ _id: new mongoose.Types.ObjectId(made.body.data.user.id as string) });
    expect(studio).toMatchObject({ employeeCode: `EMP${n}00`, role: studioRole, active: true, activated: true, pinHash: null });
    await launch(made.body.data.accessToken);
    expect(await bom().countDocuments({ email: `p${n}@adinn.test` })).toBe(1);

    await request(app).post(`${API}/auth/forgot`).send({ identifier: `EMP${n}00` });
    const code = mails.find((m) => m.to === `p${n}@adinn.test`)!.code;
    const reset = await request(app).post(`${API}/auth/forgot/confirm`).send({ identifier: `EMP${n}00`, code, authMethod: 'PASSWORD', newSecret: 'Passw0rd!x' });
    expect(reset.status).toBe(200);
    expect((await login({ identifier: `EMP${n}00`, password: 'Passw0rd!x', loginRole: role })).status).toBe(200);
  });

  it('BOM Admin sign-up closes after the first real account; Operations and Inventory stay open', async () => {
    expect(await openRoles()).not.toContain('BOM_ADMIN');
    expect((await register(person('BOM_ADMIN', 4))).body.error.code).toBe('ROLE_EXISTS');
    expect((await register(person('BOM_OPERATIONS', 5))).status).toBe(201);
  });

  it('cannot take over an account that exists only in BOM Studio', async () => {
    const r = await register(person('BOM_OPERATIONS', 6, { email: 'studio@adinn.test' }));
    expect(r.status).toBe(409);
    expect(await User.countDocuments({ email: 'studio@adinn.test' })).toBe(0);
  });

  it('the demo login keeps its MPIN and its BOM Studio record is not changed', async () => {
    const r = await login({ identifier: 'BOMADMIN', mpin: '1234', loginRole: 'BOM_ADMIN' });
    expect(r.status).toBe(200);
    expect((await launch(r.body.data.accessToken)).status).toBe(200);
    expect(await bom().findOne({ employeeCode: 'ADM001' })).toMatchObject({ pinHash: 'keep', name: 'Admin' });
  });
});
