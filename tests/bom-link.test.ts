import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import type { Express } from 'express';

// The BOM Studio link: MPIN login of the BOM roles, the sign-in hand-over, and sending client-approved boards to a
// (stubbed) BOM Studio server. In-memory database, never Atlas; the BOM server is a local stub.
const SECRET = 'bom-shared-secret-bom-shared-secret-1234';
const approved = vi.hoisted(() => ({
  value: {
    project: { id: 'p1', code: 'ADN-26-0042', client: 'Mani Stores' },
    counts: {},
    shops: [
      { siteId: '507f1f77bcf86cd799439011', code: 'S12', name: 'Mani Stores Main Road', boards: [
        { key: 'gsb-1', label: 'GSB board', mediaType: 'GSB', side: 'Single side', measurement: { width: 12, height: 4, unit: 'FT' } },
        { key: 'nlb-1', label: 'NLB board', mediaType: 'NLB', side: '', measurement: { width: 96, height: 36, unit: 'IN' } },
      ] },
      { siteId: '507f1f77bcf86cd799439012', code: 'S13', name: 'Second shop', boards: [{ key: 'x-1', label: 'Other', mediaType: 'FLEX', side: '', measurement: null }] },
    ],
  },
}));
vi.mock('../src/modules/recce-review/recceReview.client', async () => ({
  INCH: { FT: 12, IN: 1, CM: 1 / 2.54, MM: 1 / 25.4, M: 39.3701 },
  clientApprovedBoards: async () => approved.value,
}));

let mongod: MongoMemoryServer;
let stub: http.Server;
let app: Express;
let disconnectDb: () => Promise<unknown>;
const tokens: Record<string, string> = {};
const ids: Record<string, string> = {};
const bomCalls: { path: string; auth?: string; body: Record<string, unknown> }[] = [];
let bomMode: 'ok' | 'conflict' = 'ok';
const PROJECT = '507f1f77bcf86cd799439099';

beforeAll(async () => {
  stub = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      bomCalls.push({ path: req.url ?? '', auth: req.headers.authorization, body });
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/auth/sso') return res.end(JSON.stringify({ token: 'bom-session-token' }));
      if (req.url === '/api/projects/import') {
        if (bomMode === 'conflict') { res.statusCode = 409; return res.end(JSON.stringify({ error: { message: 'Project ID already used' } })); }
        res.statusCode = 201;
        return res.end(JSON.stringify({ id: `bom-${bomCalls.length}` }));
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });
  await new Promise<void>((r) => stub.listen(0, '127.0.0.1', r));
  mongod = await MongoMemoryServer.create();
  process.env.NODE_ENV = 'test';
  process.env.MONGODB_URI = mongod.getUri();
  process.env.JWT_ACCESS_SECRET = 'test-secret-test-secret-test-secret-123';
  process.env.BOM_API_URL = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
  process.env.BOM_WEB_URL = 'http://bom.example.test:3100';
  process.env.BOM_SSO_SECRET = SECRET;
  const db = await import('../src/config/db');
  disconnectDb = db.disconnectDb;
  await db.connectDb();
  const { User } = await import('../src/modules/users/user.model');
  await User.init();
  app = (await import('../src/app')).createApp();
  const mpinHash = await bcrypt.hash('8563', 4);
  const accounts = [
    { key: 'ops', employeeId: 'BOMOPS', role: 'BOM_OPERATIONS', loginRole: 'BOM_OPERATIONS' },
    { key: 'admin', employeeId: 'BOMADMIN', role: 'BOM_ADMIN', loginRole: 'BOM_ADMIN' },
    { key: 'cs', employeeId: 'CS1', role: 'CLIENT_SERVICING', loginRole: 'CLIENT_SERVICING' },
    { key: 'bd', employeeId: 'BD1', role: 'BD', loginRole: 'BD' },
  ];
  for (const a of accounts) {
    const u = await User.create({ name: a.key, email: `${a.key}@t.local`, emailIsPlaceholder: true, employeeId: a.employeeId, role: a.role as never, authMethod: 'MPIN', mpinHash });
    ids[a.key] = String(u._id);
    const r = await request(app).post('/api/v1/auth/login').send({ identifier: a.employeeId, mpin: '8563', loginRole: a.loginRole, platform: 'web' });
    expect(r.status, `MPIN login ${a.key}`).toBe(200);
    tokens[a.key] = r.body.data.accessToken;
  }
});
afterAll(async () => {
  await disconnectDb();
  await mongod.stop();
  stub.close();
});

const as = (who: string) => ({ Authorization: `Bearer ${tokens[who]}` });

describe('BOM logins use ID + MPIN on their own BOM card (BOM Admin / BOM Operations / BOM Inventory)', () => {
  it('lands on /bom/dashboard with the BOM permissions; a wrong MPIN is refused', async () => {
    const ok = await request(app).post('/api/v1/auth/login').send({ identifier: 'BOMADMIN', mpin: '8563', loginRole: 'BOM_ADMIN', platform: 'web' });
    expect(ok.body.data.user.role).toBe('BOM_ADMIN');
    expect(ok.body.data.user.home).toBe('/bom/dashboard');
    // each login works only on its own card
    expect((await request(app).post('/api/v1/auth/login').send({ identifier: 'BOMOPS', mpin: '8563', loginRole: 'BOM_ADMIN', platform: 'web' })).status).toBe(404);
    expect((await request(app).post('/api/v1/auth/login').send({ identifier: 'BOMADMIN', mpin: '8564', loginRole: 'BOM_ADMIN', platform: 'web' })).status).toBe(401);
  });

  it('accepts the demo MPINs of the old BOM Studio (admin 1234, production 4321, inventory 0000) that create-bom-users.ts sets', async () => {
    const { User } = await import('../src/modules/users/user.model');
    for (const [employeeId, mpin, card] of [['BOMADMIN', '1234', 'BOM_ADMIN'], ['BOMOPS', '4321', 'BOM_OPERATIONS']] as const) {
      await User.updateOne({ employeeId }, { $set: { mpinHash: await bcrypt.hash(mpin, 4) } });
      const r = await request(app).post('/api/v1/auth/login').send({ identifier: employeeId, mpin, loginRole: card, platform: 'web' });
      expect(r.status).toBe(200);
    }
  });
});

describe('POST /bom-link/launch', () => {
  it('gives a BOM login the BOM Studio address with a short-lived token for their own account', async () => {
    const r = await request(app).post('/api/v1/bom-link/launch').set(as('ops'));
    expect(r.status).toBe(200);
    const m = /^http:\/\/bom\.example\.test:3100\/sso#token=(.+)$/.exec(r.body.data.url);
    expect(m).toBeTruthy();
    const c = jwt.verify(decodeURIComponent(m![1]!), SECRET, { algorithms: ['HS256'], audience: 'signage-bom', issuer: 'signage-recce' }) as jwt.JwtPayload;
    expect(c.sub).toBe(ids.ops);
    expect(c.jti).toBeTruthy();
    expect(c.exp! - c.iat!).toBeLessThanOrEqual(120);
  });
  it('is refused for non-BOM logins and without a login', async () => {
    expect((await request(app).post('/api/v1/bom-link/launch').set(as('cs'))).status).toBe(403);
    expect((await request(app).post('/api/v1/bom-link/launch')).status).toBe(401);
  });
});

describe('POST /bom-link/projects/:projectId/send', () => {
  it('sends each approved board once with its size in inches; repeating adds nothing; a board without a size is reported', async () => {
    const first = await request(app).post(`/api/v1/bom-link/projects/${PROJECT}/send`).set(as('cs'));
    expect(first.status).toBe(200);
    expect(first.body.data.counts).toMatchObject({ boards: 3, sent: 2, noSize: 1, failed: 0 });
    const signIn = bomCalls.find((c) => c.path === '/api/auth/sso')!;
    const claims = jwt.verify(String(signIn.body.token), SECRET, { algorithms: ['HS256'] }) as jwt.JwtPayload;
    expect(claims.sub).toBe(ids.ops); // BOM Operations owns the created projects
    const imports = bomCalls.filter((c) => c.path === '/api/projects/import');
    expect(imports).toHaveLength(2);
    expect(imports[0]!.auth).toBe('Bearer bom-session-token');
    expect(imports[0]!.body).toMatchObject({ projectCode: 'ADN-26-0042-S12-1', clientName: 'Mani Stores', boardType: 'gsb_single', widthInches: 144, heightInches: 48 });
    expect(imports[1]!.body).toMatchObject({ projectCode: 'ADN-26-0042-S12-2', boardType: 'non_lit', widthInches: 96, heightInches: 36 });

    const before = bomCalls.length;
    const again = await request(app).post(`/api/v1/bom-link/projects/${PROJECT}/send`).set(as('cs'));
    expect(again.body.data.counts).toMatchObject({ sent: 0, alreadySent: 2, noSize: 1 });
    expect(bomCalls.length).toBe(before); // nothing was sent to BOM Studio the second time

    const listed = await request(app).get(`/api/v1/bom-link/projects/${PROJECT}/sent`).set(as('cs'));
    expect(listed.body.data).toHaveLength(2);
  });
  it('reports a board whose approved size changed after sending, without overwriting it', async () => {
    approved.value.shops[0]!.boards[0]!.measurement = { width: 14, height: 4, unit: 'FT' };
    const r = await request(app).post(`/api/v1/bom-link/projects/${PROJECT}/send`).set(as('cs'));
    expect(r.body.data.counts).toMatchObject({ sent: 0, alreadySent: 1, sizeChanged: 1 });
    expect(r.body.data.results.find((x: { outcome: string }) => x.outcome === 'SIZE_CHANGED').message).toMatch(/144 x 48/);
  });
  it('shows BOM Studio\'s refusal for a new board (Project ID already there)', async () => {
    approved.value.shops[1]!.boards[0]!.measurement = { width: 5, height: 3, unit: 'FT' };
    bomMode = 'conflict';
    const r = await request(app).post(`/api/v1/bom-link/projects/${PROJECT}/send`).set(as('cs'));
    expect(r.body.data.counts).toMatchObject({ failed: 1 });
    expect(r.body.data.results.find((x: { outcome: string }) => x.outcome === 'FAILED').message).toMatch(/already exists in BOM Studio/);
    bomMode = 'ok';
  });
  it('only Operations / Client Servicing / Admin may send', async () => {
    expect((await request(app).post(`/api/v1/bom-link/projects/${PROJECT}/send`).set(as('bd'))).status).toBe(403);
    expect((await request(app).post(`/api/v1/bom-link/projects/${PROJECT}/send`).set(as('ops'))).status).toBe(403);
  });
});

describe('mapping helpers', () => {
  it('maps CRM media codes to BOM board types and builds BOM Project IDs within 40 characters', async () => {
    const { boardTypeOf, bomCodeOf } = await import('../src/modules/bom-link/bomLink.service');
    expect(boardTypeOf('GSB', 'Double side')).toBe('gsb_double');
    expect(boardTypeOf('MDF_GSB_DS', '')).toBe('gsb_double');
    expect(boardTypeOf('GSB', '')).toBe('gsb_single');
    expect(boardTypeOf('NLB', '')).toBe('non_lit');
    expect(boardTypeOf('FLEX', '')).toBeUndefined();
    expect(bomCodeOf('ADN-26-0042', 'S12', 3)).toBe('ADN-26-0042-S12-3');
    const long = bomCodeOf('A'.repeat(60), 'SHOP/12 A', 12);
    expect(long.length).toBeLessThanOrEqual(40);
    expect(long).toMatch(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/);
    expect(long.endsWith('-12')).toBe(true);
  });
});
