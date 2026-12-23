import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import type { Express } from 'express';

// LOGIN_LOCKOUT=off (local testing): many wrong MPINs neither lock the account nor hit the login rate limit.
// The default (on) is covered by the "lockout" test in auth-register.test.ts. In-memory database, never Atlas.
let mongod: MongoMemoryServer;
let app: Express;
let disconnectDb: () => Promise<unknown>;
const post = (path: string, body: object) => request(app).post(`/api/v1/auth/${path}`).send(body);

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  process.env.NODE_ENV = 'test';
  process.env.LOGIN_LOCKOUT = 'off';
  process.env.MONGODB_URI = mongod.getUri();
  process.env.JWT_ACCESS_SECRET = 'test-secret-test-secret-test-secret-123';
  const db = await import('../src/config/db');
  disconnectDb = db.disconnectDb;
  await db.connectDb();
  app = (await import('../src/app')).createApp();
  await (await import('../src/modules/users/user.model')).User.init();
});
afterAll(async () => {
  delete process.env.LOGIN_LOCKOUT;
  await disconnectDb();
  await mongod.stop();
});

describe('LOGIN_LOCKOUT=off', () => {
  it('never locks the account: 8 wrong MPINs, then the right one still signs in', async () => {
    const reg = await post('register', { name: 'Ops User', email: 'ops@adinn.test', phone: '9876543210', employeeId: 'emp100', role: 'OPERATIONS', platform: 'web', authMethod: 'MPIN', mpin: '2580' });
    expect(reg.status).toBe(201);
    for (let i = 0; i < 8; i++) expect((await post('login', { identifier: 'emp100', mpin: '9999' })).status).toBe(401);
    const ok = await post('login', { identifier: 'emp100', mpin: '2580' });
    expect(ok.status).toBe(200);
  });
});
