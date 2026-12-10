import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import type { Express } from 'express';

let mongod: MongoMemoryServer;
let app: Express;
let disconnectDb: () => Promise<unknown>;
const tokens: Record<string, string> = {};
const as = (r: string) => ({ Authorization: `Bearer ${tokens[r]}` });
const P = '/api/v1/inhouse-approval/policy';

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  process.env.NODE_ENV = 'test';
  process.env.MONGODB_URI = mongod.getUri();
  process.env.JWT_ACCESS_SECRET = 'test-secret-test-secret-test-secret-123';
  process.env.STORAGE_TYPE = 'local';
  const db = await import('../src/config/db');
  disconnectDb = db.disconnectDb;
  await db.connectDb();
  const { User } = await import('../src/modules/users/user.model');
  const { hashPassword } = await import('../src/modules/auth/auth.service');
  app = (await import('../src/app')).createApp();
  for (const [key, role] of [['ADMIN', 'SUPER_ADMIN'], ['HEAD', 'OPERATION_HEAD'], ['CMD', 'CMD'], ['OPS', 'OPERATIONS'], ['EXEC', 'RECCE_EXECUTIVE']] as const) {
    await User.create({ name: key, email: `${key.toLowerCase()}@t.com`, role, passwordHash: await hashPassword('Passw0rd!x') });
    tokens[key] = (await request(app).post('/api/v1/auth/login').send({ email: `${key.toLowerCase()}@t.com`, password: 'Passw0rd!x' })).body.data.accessToken;
  }
}, 120_000);
afterAll(async () => {
  await disconnectDb();
  await mongod.stop();
});

describe('in-house approval policy', () => {
  it('limit rule: CMD only above the limit and only in HEAD_CMD mode', async () => {
    const { needsCmd } = await import('../src/modules/inhouse-approval/inhouseApproval.service');
    const p = { limit: 5000, mode: 'HEAD_CMD' as const };
    expect(needsCmd(3000, p)).toBe(false);
    expect(needsCmd(5000, p)).toBe(false); // exactly the limit: Head only
    expect(needsCmd(6000, p)).toBe(true);
    expect(needsCmd(15000, { ...p, mode: 'HEAD_ONLY' })).toBe(false);
  });

  it('Head and CMD sign in on the web with their own login cards and land on their dashboards', async () => {
    const head = await request(app).post('/api/v1/auth/login').send({ email: 'head@t.com', password: 'Passw0rd!x', loginRole: 'OPERATION_HEAD', platform: 'web' });
    expect(head.status).toBe(200);
    expect(head.body.data.user.home).toBe('/operation-head/dashboard');
    const cmd = await request(app).post('/api/v1/auth/login').send({ email: 'cmd@t.com', password: 'Passw0rd!x', loginRole: 'CMD', platform: 'web' });
    expect(cmd.status).toBe(200);
    expect(cmd.body.data.user.home).toBe('/cmd/dashboard');
    // The wrong card is refused.
    expect((await request(app).post('/api/v1/auth/login').send({ email: 'head@t.com', password: 'Passw0rd!x', loginRole: 'CMD', platform: 'web' })).status).not.toBe(200);
  });

  it('default policy is ₹5000 / HEAD_CMD and the approvers and Operations can read it', async () => {
    for (const r of ['ADMIN', 'HEAD', 'CMD', 'OPS']) {
      const res = await request(app).get(P).set(as(r));
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ limit: 5000, mode: 'HEAD_CMD' });
    }
    expect((await request(app).get(P).set(as('EXEC'))).status).toBe(403);
    expect((await request(app).get(P)).status).toBe(401);
  });

  it('only Admin changes it; bad values are refused; every change is in the history', async () => {
    for (const r of ['HEAD', 'CMD', 'OPS']) expect((await request(app).put(P).set(as(r)).send({ limit: 1 })).status).toBe(403);
    expect((await request(app).get(`${P}/history`).set(as('HEAD'))).status).toBe(403);
    expect((await request(app).put(P).set(as('ADMIN')).send({ limit: -5 })).status).toBe(422);
    expect((await request(app).put(P).set(as('ADMIN')).send({ mode: 'ANY' })).status).toBe(422);
    expect((await request(app).put(P).set(as('ADMIN')).send({})).status).toBe(422);

    const res = await request(app).put(P).set(as('ADMIN')).send({ limit: 7500, mode: 'HEAD_ONLY' });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ limit: 7500, mode: 'HEAD_ONLY' });
    expect((await request(app).get(P).set(as('HEAD'))).body.data).toMatchObject({ limit: 7500, mode: 'HEAD_ONLY' });

    const h = (await request(app).get(`${P}/history`).set(as('ADMIN'))).body.data;
    expect(h).toHaveLength(1);
    expect(h[0].by).toBe('ADMIN');
    expect(h[0].changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ field: 'limit', oldValue: 5000, newValue: 7500 }),
      expect.objectContaining({ field: 'mode', oldValue: 'HEAD_CMD', newValue: 'HEAD_ONLY' }),
    ]));
  });
});
