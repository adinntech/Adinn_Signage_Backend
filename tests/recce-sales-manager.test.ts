import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import type { Express } from 'express';

/**
 * Optional sales manager details of one shop of one project: persistence, independence per project + shop, partial updates, the visiting
 * card (real local disk; the Spaces adapter with an in-memory S3 client), reviewer read access, and that none of it touches readiness.
 * In-memory database and a temp folder only.
 */
let mongod: MongoMemoryServer;
let app: Express;
let disconnectDb: () => Promise<unknown>;
let root: string;
let tokens: Record<'va' | 'vb' | 'ops' | 'cs' | 'cs2' | 'fin', string> = { va: '', vb: '', ops: '', cs: '', cs2: '', fin: '' };
const sites: Record<'a1' | 'a2' | 'b1' | 'p2', string> = { a1: '', a2: '', b1: '', p2: '' };
const subs: Record<string, string> = {};
const api = () => request(app);
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
let n = 0;
const png = () => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(`sm-${++n}-${Math.random()}`)]);
const jpg = () => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(`sm-${++n}-${Math.random()}`)]);
const base = (s: string) => `/api/v1/recce/shops/${s}/sales-manager`;
const putText = (s: string, t: string, body: unknown) => api().put(base(s)).set(auth(t)).send(body as object);
const putCard = (s: string, t: string, buf: Buffer, name = 'card.png', type = 'image/png') => api().put(`${base(s)}/card`).set(auth(t)).attach('file', buf, { filename: name, contentType: type });
const bytesOf = (r: request.Test) => r.buffer(true).parse((res, cb) => { const c: Buffer[] = []; res.on('data', (x: Buffer) => c.push(x)); res.on('end', () => cb(null, Buffer.concat(c))); });
const detail = async (s: string, t = tokens.va) => (await api().get(`/api/v1/recce/shops/${s}`).set(auth(t))).body.data;
const filesIn = (dir: string, part: string) => {
  const out: string[] = [];
  const walk = (d: string) => fs.readdirSync(d, { withFileTypes: true }).forEach((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : out.push(path.join(d, e.name))));
  walk(dir);
  return out.filter((f) => f.includes(part));
};

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'recce-sm-'));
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
  const kyc = { pan: true, gst: true, bank: true, address: true };
  const va = await Vendor.create({ code: 'VND-SA', name: 'VND-SA', nameKey: 'VND-SA', type: 'ORGANIZATION', mobile: '9000000031', status: 'ACTIVE', kyc });
  const vb = await Vendor.create({ code: 'VND-SB', name: 'VND-SB', nameKey: 'VND-SB', type: 'ORGANIZATION', mobile: '9000000032', status: 'ACTIVE', kyc });
  const pw = await hashPassword('Passw0rd!x');
  const ops = await User.create({ name: 'OPS', email: 'ops-s@t.com', role: 'OPERATIONS', passwordHash: pw });
  const cs = (await User.create({ name: 'CS', email: 'cs-s@t.com', role: 'CLIENT_SERVICING', passwordHash: pw })) as unknown as { _id: import('mongoose').Types.ObjectId };
  await User.create({ name: 'CS2', email: 'cs2-s@t.com', role: 'CLIENT_SERVICING', passwordHash: pw });
  await User.create({ name: 'FIN', email: 'fin-s@t.com', role: 'FINANCE', passwordHash: pw });
  await User.create({ name: 'VA', email: 'va-s@t.com', role: 'VENDOR', vendorId: va._id, passwordHash: pw });
  await User.create({ name: 'VB', email: 'vb-s@t.com', role: 'VENDOR', vendorId: vb._id, passwordHash: pw });
  const login = async (email: string) => (await api().post('/api/v1/auth/login').send({ email, password: 'Passw0rd!x' })).body.data.accessToken as string;
  tokens = { va: await login('va-s@t.com'), vb: await login('vb-s@t.com'), ops: await login('ops-s@t.com'), cs: await login('cs-s@t.com'), cs2: await login('cs2-s@t.com'), fin: await login('fin-s@t.com') };
  const client = await Client.create({ name: 'Amul', code: 'AM' });
  const mkProject = (code: string) => Project.create({ code, name: code, client: client._id, status: 'IN_PROGRESS', assignedTo: ops._id, createdBy: cs._id as never, requirementType: 'SHOP_DETAILS' });
  const p1 = await mkProject('P-SM1');
  const p2 = await mkProject('P-SM2');
  const mk = (project: { _id: unknown }, seq: number, code: string, vendor: import('mongoose').Types.ObjectId) =>
    Site.create({ project: project._id as never, seq, siteCode: code, scenario: 'MEASUREMENT_REQUIRED', shopName: `Shop ${code}`, boardType: 'NLB Single Side', quantity: 1, district: 'Madurai', lat: 9.9, lng: 78.1, channel: 'VENDOR', vendor });
  sites.a1 = String((await mk(p1, 1, 'P-SM1-S1', va._id))._id);
  sites.a2 = String((await mk(p1, 2, 'P-SM1-S2', va._id))._id);
  sites.b1 = String((await mk(p1, 3, 'P-SM1-S3', vb._id))._id);
  sites.p2 = String((await mk(p2, 1, 'P-SM2-S1', va._id))._id); // the same shop of the same vendor, in another project
  for (const k of ['a1', 'a2', 'p2'] as const) await api().post(`/api/v1/recce/shops/${sites[k]}/start`).set(auth(tokens.va)).expect(200);
  await api().post(`/api/v1/recce/shops/${sites.b1}/start`).set(auth(tokens.vb)).expect(200);
  const { RecceSubmission } = await import('../src/modules/recce-review/recceReview.model');
  for (const k of ['a1', 'a2', 'b1', 'p2'] as const) subs[k] = String((await RecceSubmission.findOne({ site: sites[k] }).select('_id').lean())!._id);
});
afterAll(async () => {
  const { setStorageForTests } = await import('../src/modules/files/storage');
  setStorageForTests(undefined);
  await disconnectDb();
  await mongod.stop();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('optional by design', () => {
  it('an older shop with nothing saved reads as empty optional details and the shop answer carries them', async () => {
    const r = await api().get(base(sites.a1)).set(auth(tokens.va));
    expect(r.status).toBe(200);
    expect(r.body.data).toEqual({ name: '', email: '', phone: '', card: null, updatedAt: null });
    expect((await detail(sites.a1)).salesManager).toMatchObject({ name: '', card: null });
  });

  it('all 16 combinations of the four fields save, restore and never change readiness or the site-photo count', async () => {
    const before = await detail(sites.a1);
    for (let mask = 0; mask < 16; mask++) {
      // start from a clean record: clear text, drop the card
      await putText(sites.a1, tokens.va, { name: '', email: '', phone: '' }).expect(200);
      await api().delete(`${base(sites.a1)}/card`).set(auth(tokens.va)).expect(200);
      const body: Record<string, string> = {};
      if (mask & 1) body.name = 'Arun K';
      if (mask & 2) body.email = 'Arun@Example.com';
      if (mask & 4) body.phone = '0987654321';
      if (Object.keys(body).length) await putText(sites.a1, tokens.va, body).expect(200);
      if (mask & 8) await putCard(sites.a1, tokens.va, png()).expect(200);
      const got = (await api().get(base(sites.a1)).set(auth(tokens.va))).body.data;
      expect(got.name).toBe(mask & 1 ? 'Arun K' : '');
      expect(got.email).toBe(mask & 2 ? 'arun@example.com' : '');
      expect(got.phone).toBe(mask & 4 ? '0987654321' : '');
      expect(got.card !== null).toBe(!!(mask & 8));
      const now = await detail(sites.a1);
      expect(now.progress).toEqual(before.progress);
      expect(now.photos).toHaveLength(before.photos.length);
      expect(now.status).toBe(before.status);
    }
  });

  it('Tamil names and spaces are kept; surrounding blanks are trimmed', async () => {
    const r = await putText(sites.a1, tokens.va, { name: '  அருண் குமார்  ' });
    expect(r.body.data.name).toBe('அருண் குமார்');
  });
});

describe('partial update and explicit clear', () => {
  it('changing only the phone keeps the name, email and card; omitted fields never clear', async () => {
    await putText(sites.a1, tokens.va, { name: 'Arun', email: 'arun@example.com', phone: '9876543210' }).expect(200);
    await putCard(sites.a1, tokens.va, png()).expect(200);
    const r = await putText(sites.a1, tokens.va, { phone: '9123456780' });
    expect(r.body.data).toMatchObject({ name: 'Arun', email: 'arun@example.com', phone: '9123456780' });
    expect(r.body.data.card).not.toBeNull();
    expect((await putText(sites.a1, tokens.va, {})).body.data).toMatchObject({ name: 'Arun', phone: '9123456780' });
  });

  it('an empty string clears just that field', async () => {
    const r = await putText(sites.a1, tokens.va, { email: '' });
    expect(r.body.data).toMatchObject({ name: 'Arun', email: '', phone: '9123456780' });
  });

  it('removing the card keeps the other fields', async () => {
    const r = await api().delete(`${base(sites.a1)}/card`).set(auth(tokens.va));
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ name: 'Arun', phone: '9123456780', card: null });
    expect(filesIn(root, `${path.sep}Sales_Card${path.sep}`)).toHaveLength(0); // the stored picture is erased with it
  });
});

describe('validation and mass assignment', () => {
  it('rejects bad email, bad phone, long name, wrong types, markup and unknown properties; nothing is stored', async () => {
    const was = (await api().get(base(sites.a1)).set(auth(tokens.va))).body.data;
    const bad: unknown[] = [{ email: 'not-an-email' }, { phone: '12345' }, { phone: 'abc' }, { name: 'x'.repeat(121) }, { name: 123 }, { email: ['a@b.co'] }, { name: { $gt: '' } }, { phone: { $ne: null } }, { name: 'a', status: 'APPROVED' }, { gstNumber: 'x' }, { assignee: 'x' }];
    for (const b of bad) expect((await putText(sites.a1, tokens.va, b)).status, JSON.stringify(b)).toBe(422);
    expect((await putText(sites.a1, tokens.va, { name: '<script>alert(1)</script>' })).status).toBe(400);
    expect((await api().get(base(sites.a1)).set(auth(tokens.va))).body.data).toEqual(was);
  });
});

describe('phone rule (2026-12-08): exactly ten ASCII digits, stored as typed', () => {
  it('accepts ten digits with leading zeros and blank; rejects every other form with a field error; nothing is stored or cut', async () => {
    await putText(sites.a1, tokens.va, { phone: '0012345678' }).expect(200);
    expect((await api().get(base(sites.a1)).set(auth(tokens.va))).body.data.phone).toBe('0012345678');
    const bad = ['+91 98765 43210', '+919876543210', '919876543210', '09876543210', '98765 43210', '98765-43210', '987654321', '98765432100', '98765abcde', ' 9876543210', '9876543210 ', '٩٨٧٦٥٤٣٢١٠', '９８７６５４３２１０', '(987)654321'];
    for (const phone of bad) {
      const r = await putText(sites.a1, tokens.va, { phone });
      expect(r.status, phone).toBe(422);
      expect(r.body.error.code).toBe('VALIDATION_ERROR');
      expect(JSON.stringify(r.body.error.details), phone).toContain('phone');
      expect(r.body.error.message + JSON.stringify(r.body.error.details)).toContain('Phone number must be exactly 10 digits (0-9)');
    }
    expect((await api().get(base(sites.a1)).set(auth(tokens.va))).body.data.phone).toBe('0012345678');
    await putText(sites.a1, tokens.va, { phone: '' }).expect(200);
    expect((await api().get(base(sites.a1)).set(auth(tokens.va))).body.data.phone).toBe('');
  });

  it('an older stored value is read unchanged and survives a save of another field', async () => {
    const { RecceSubmission } = await import('../src/modules/recce-review/recceReview.model');
    await RecceSubmission.updateOne({ site: sites.a1 }, { $set: { 'salesManager.phone': '+9198765' } });
    expect((await api().get(base(sites.a1)).set(auth(tokens.va))).body.data.phone).toBe('+9198765');
    await putText(sites.a1, tokens.va, { name: 'Arun' }).expect(200);
    expect((await api().get(base(sites.a1)).set(auth(tokens.va))).body.data).toMatchObject({ name: 'Arun', phone: '+9198765' });
    await putText(sites.a1, tokens.va, { phone: '' }).expect(200);
  });
});

describe('one record per project + shop', () => {
  it('two shops of one project, and the same vendor shop in another project, keep their own details', async () => {
    await putText(sites.a1, tokens.va, { name: 'Arun', email: 'arun@example.com' }).expect(200);
    await putText(sites.a2, tokens.va, { name: 'Kumar', email: 'kumar@example.com' }).expect(200);
    await putText(sites.p2, tokens.va, { name: 'Other project' }).expect(200);
    await putCard(sites.a2, tokens.va, jpg(), 'c.jpg', 'image/jpeg').expect(200);
    const get = async (s: string) => (await api().get(base(s)).set(auth(tokens.va))).body.data;
    expect(await get(sites.a1)).toMatchObject({ name: 'Arun', email: 'arun@example.com', card: null });
    expect(await get(sites.a2)).toMatchObject({ name: 'Kumar', email: 'kumar@example.com' });
    expect((await get(sites.a2)).card).not.toBeNull();
    expect(await get(sites.p2)).toMatchObject({ name: 'Other project', email: '', card: null });
  });

  it('the details are one shop-level record: every media line and board reads the same answer', async () => {
    const line = (key: string, q: number) => ({ key, name: `NLB ${key}`, mediaType: 'NLB', seq: 1, mediaCode: 'NLB', quantity: q, sided: 'SINGLE', unit: 'FT', width: 6, height: 4 });
    await api().put(`/api/v1/recce/shops/${sites.a1}/draft`).set(auth(tokens.va)).send({ mediaItems: [line('b1', 3), { ...line('b2', 1), mediaType: 'GSB', mediaCode: 'GSB', name: 'GSB' }] }).expect(200);
    const d = await detail(sites.a1);
    expect(d.mediaItems.length).toBe(2);
    expect(d.salesManager).toMatchObject({ name: 'Arun' }); // top level of the shop, never inside a media line or a unit
    expect(JSON.stringify(d.mediaItems)).not.toContain('arun@example.com');
    const { RecceSubmission } = await import('../src/modules/recce-review/recceReview.model');
    expect(await RecceSubmission.countDocuments({ site: sites.a1 })).toBe(1);
  });
});

describe('access', () => {
  it('another vendor cannot read or change the shop; a reviewer role cannot use the field routes', async () => {
    expect((await api().get(base(sites.a1)).set(auth(tokens.vb))).status).toBe(404);
    expect((await putText(sites.a1, tokens.vb, { name: 'Hijack' })).status).toBe(404);
    expect((await putCard(sites.a1, tokens.vb, png())).status).toBe(404);
    expect((await api().delete(`${base(sites.a1)}/card`).set(auth(tokens.vb))).status).toBe(404);
    expect((await api().get(`${base(sites.a2)}/card`).set(auth(tokens.vb))).status).toBe(404);
    for (const t of [tokens.ops, tokens.cs, tokens.fin]) expect((await putText(sites.a1, t, { name: 'x' })).status).toBe(403);
    expect((await api().get(base(sites.a1))).status).toBe(401);
    expect((await detail(sites.a1)).salesManager.name).toBe('Arun');
  });

  it('Operations and Client Servicing read the details and the identical card bytes; others do not', async () => {
    const bytes = jpg();
    await putCard(sites.a2, tokens.va, bytes, 'c.jpg', 'image/jpeg').expect(200);
    for (const t of [tokens.ops, tokens.cs]) {
      const r = await api().get(`/api/v1/recce-review/submissions/${subs.a2}/sales-manager`).set(auth(t));
      expect(r.status).toBe(200);
      expect(r.body.data).toMatchObject({ name: 'Kumar', email: 'kumar@example.com' });
      expect(JSON.stringify(r.body)).not.toMatch(/Sales_Card|"key"|tmp/);
      const f = await bytesOf(api().get(`/api/v1/recce-review/submissions/${subs.a2}/sales-manager/card`).set(auth(t)));
      expect(f.status).toBe(200);
      expect(f.headers['content-type']).toMatch(/image\/jpeg/);
      expect(f.headers['cache-control']).toMatch(/no-store/);
      expect((f.body as Buffer).equals(bytes)).toBe(true);
    }
    expect((await api().get(`/api/v1/recce-review/submissions/${subs.a2}/sales-manager`).set(auth(tokens.cs2))).status).not.toBe(200); // a CS user outside that project
    for (const t of [tokens.va, tokens.vb]) expect((await api().get(`/api/v1/recce-review/submissions/${subs.a2}/sales-manager/card`).set(auth(t))).status).toBe(403);
  });

  it('a card is only ever read from the shop of the request: another shop\'s card is never reachable by id', async () => {
    const f = await api().get(`${base(sites.p2)}/card`).set(auth(tokens.va)); // p2 has no card even though a2 does
    expect(f.status).toBe(404);
  });
});

describe('visiting card upload', () => {
  it('rejects a PDF, text posing as an image, an oversized picture and nothing attached; the saved card is untouched', async () => {
    const had = (await api().get(base(sites.a2)).set(auth(tokens.va))).body.data.card;
    expect((await putCard(sites.a2, tokens.va, Buffer.from('%PDF-1.4 ' + 'x'.repeat(100)), 'c.pdf', 'application/pdf')).status).toBe(400);
    expect((await putCard(sites.a2, tokens.va, Buffer.from('<html>not an image</html>'), 'c.png', 'image/png')).status).toBe(400);
    expect((await putCard(sites.a2, tokens.va, Buffer.from('plain text'), 'c.jpg', 'image/jpeg')).status).toBe(400);
    expect((await putCard(sites.a2, tokens.va, Buffer.concat([png(), Buffer.alloc(4 * 1024 * 1024)]))).status).toBe(413);
    expect((await api().put(`${base(sites.a2)}/card`).set(auth(tokens.va))).status).toBe(400);
    expect((await api().get(base(sites.a2)).set(auth(tokens.va))).body.data.card).toEqual(had);
  });

  it('a hostile file name never reaches storage: the server names the file and it stays inside the upload folder', async () => {
    const r = await putCard(sites.a2, tokens.va, png(), '../../../etc/passwd.png');
    expect(r.status).toBe(200);
    expect(r.body.data.card.name).toBe('P-SM1-S2_visiting_card.png');
    for (const f of filesIn(root, `${path.sep}Sales_Card${path.sep}`)) expect(path.resolve(f).startsWith(path.resolve(root))).toBe(true);
  });

  it('replacing keeps exactly one stored picture; a failed replacement keeps the previous card readable', async () => {
    const first = png();
    await putCard(sites.a2, tokens.va, first).expect(200);
    const second = png();
    await putCard(sites.a2, tokens.va, second).expect(200);
    const mine = filesIn(root, `P-SM1_P-SM1-S2${path.sep}`).filter((f) => f.includes('Sales_Card'));
    expect(mine).toHaveLength(1);
    expect(fs.readFileSync(mine[0]!).equals(second)).toBe(true);
    const { setStorageForTests, getStorageFor } = await import('../src/modules/files/storage');
    const real = getStorageFor('local');
    setStorageForTests({ ...real, type: 'local', put: async () => { throw new Error('disk full'); }, remove: real.remove.bind(real), stream: real.stream.bind(real), get: real.get.bind(real), signedUrl: real.signedUrl.bind(real) } as never);
    try {
      expect((await putCard(sites.a2, tokens.va, png())).status).toBe(500);
    } finally {
      setStorageForTests(undefined);
    }
    const f = await bytesOf(api().get(`${base(sites.a2)}/card`).set(auth(tokens.va)));
    expect(f.status).toBe(200);
    expect((f.body as Buffer).equals(second)).toBe(true);
  });

  it('the card is a supporting document: it is not a site photo and does not change the evidence count or progress', async () => {
    const d = await detail(sites.a2);
    expect(d.photos).toHaveLength(0);
    expect(d.progress.done).toBe(0);
    const { RecceSubmission } = await import('../src/modules/recce-review/recceReview.model');
    expect((await RecceSubmission.findOne({ site: sites.a2 }).lean())!.photos).toHaveLength(0);
  });
});

describe('storage follows the server (Spaces adapter with a mocked S3 client)', () => {
  it('with STORAGE_TYPE=space the card goes to the private bucket; an earlier local card stays readable', async () => {
    const { SpacesStorage, setStorageForTests } = await import('../src/modules/files/storage');
    const objects = new Map<string, { body: Buffer; type?: string; acl?: string }>();
    const client = {
      send: async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
        const k = String(cmd.input.Key);
        if (cmd.constructor.name === 'PutObjectCommand') { objects.set(k, { body: cmd.input.Body as Buffer, type: cmd.input.ContentType as string, acl: cmd.input.ACL as string }); return {}; }
        if (cmd.constructor.name === 'GetObjectCommand') { const o = objects.get(k); if (!o) throw new Error('NoSuchKey'); const { Readable } = await import('node:stream'); return { Body: Object.assign(Readable.from([o.body]), { transformToByteArray: async () => new Uint8Array(o.body) }) }; }
        if (cmd.constructor.name === 'DeleteObjectCommand') { objects.delete(k); return {}; }
        return {};
      },
    };
    const localBytes = png();
    await putCard(sites.p2, tokens.va, localBytes).expect(200); // saved on local disk first
    setStorageForTests(new SpacesStorage({ bucket: 'test-bucket', prefix: 'adinn-test', client: client as never, baseUrl: 'https://example.invalid' }));
    try {
      const spaceBytes = png();
      expect((await putCard(sites.a1, tokens.va, spaceBytes)).status).toBe(200);
      const [key, obj] = [...objects.entries()][0]!;
      expect(key.startsWith('adinn-test/Recce_Review/')).toBe(true);
      expect(key).toContain('/Sales_Card/');
      expect(obj.acl).toBe('private');
      const s = await bytesOf(api().get(`/api/v1/recce-review/submissions/${subs.a1}/sales-manager/card`).set(auth(tokens.cs)));
      expect((s.body as Buffer).equals(spaceBytes)).toBe(true);
    } finally {
      setStorageForTests(undefined);
    }
    // the server is back on local storage; the card saved earlier on disk (and the one in the bucket's record) are still served per their own provider
    const l = await bytesOf(api().get(`${base(sites.p2)}/card`).set(auth(tokens.va)));
    expect((l.body as Buffer).equals(localBytes)).toBe(true);
  });
});

describe('locked records and the review workflow', () => {
  it('a submitted / approved shop refuses changes; reviewers still read; the details never decide approval or status', async () => {
    const { RecceSubmission } = await import('../src/modules/recce-review/recceReview.model');
    const before = await RecceSubmission.findOne({ site: sites.b1 }).select('status rev').lean();
    await putText(sites.b1, tokens.vb, { name: 'Before lock' }).expect(200);
    expect(((await RecceSubmission.findOne({ site: sites.b1 }).select('status rev').lean()) as { status: string; rev: number }).status).toBe(before!.status);
    expect((await RecceSubmission.findOne({ site: sites.b1 }).select('rev').lean())!.rev).toBe(before!.rev);
    for (const status of ['SUBMITTED', 'UNDER_REVIEW', 'APPROVED']) {
      await RecceSubmission.updateOne({ site: sites.b1 }, { $set: { status } });
      expect((await putText(sites.b1, tokens.vb, { name: 'After lock' })).status, status).toBe(409);
      expect((await putCard(sites.b1, tokens.vb, png())).status, status).toBe(409);
      expect((await api().delete(`${base(sites.b1)}/card`).set(auth(tokens.vb))).status, status).toBe(409);
      const r = await api().get(`/api/v1/recce-review/submissions/${subs.b1}/sales-manager`).set(auth(tokens.ops));
      expect(r.body.data.name).toBe('Before lock');
    }
    await RecceSubmission.updateOne({ site: sites.b1 }, { $set: { status: 'REWORK_REQUIRED' } });
    expect((await putText(sites.b1, tokens.vb, { name: 'Rework edit' })).status).toBe(200); // a sent-back shop can still be edited
  });
});
