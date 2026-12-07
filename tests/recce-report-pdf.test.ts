import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import type { Express } from 'express';

/**
 * Final report PDF of a submitted version: stored through the server's storage (real local disk here; the Spaces adapter with an
 * in-memory S3 client), recorded on the submission, read by Operations and Client Servicing through the authenticated stream.
 * In-memory database and a temp folder only; never touches Atlas or a real bucket.
 */
let mongod: MongoMemoryServer;
let app: Express;
let disconnectDb: () => Promise<unknown>;
let root: string;
let tokens: Record<'va' | 'vb' | 'ops' | 'cs' | 'cs2' | 'fin', string> = { va: '', vb: '', ops: '', cs: '', cs2: '', fin: '' };
let siteA = '';
let siteB = '';
let subA = '';
const api = () => request(app);
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });

let n = 0;
const png = () => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(`rp-${++n}-${Math.random()}`)]);
const pdf = (tag = 'a') => Buffer.from(`%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\n% ${tag} ${'x'.repeat(80)}\ntrailer<<>>\n%%EOF\n`);
const meta = (category: string, unitKey: string) => JSON.stringify([{ category, mediaKey: 'b1', unitKey, capturedAt: new Date().toISOString(), lat: 9.9, lng: 78.1, width: 1600, height: 1200, clientId: `cid-${Math.random().toString(36).slice(2)}-${n}` }]);
const put = (site: string, t: string, buf: Buffer, fields: Record<string, string>, name = 'report.pdf', type = 'application/pdf') => {
  let r = api().put(`/api/v1/recce/shops/${site}/report`).set(auth(t));
  r = r.attach('file', buf, { filename: name, contentType: type });
  for (const [k, v] of Object.entries(fields)) r = r.field(k, v);
  return r;
};

async function submitShop(site: string, t: string, key: string) {
  const line = { key: 'b1', name: 'NLB Single Side', mediaType: 'NLB', seq: 1, mediaCode: 'NLB', quantity: 1, sided: 'SINGLE', unit: 'FT', width: 6, height: 4, installationType: 'wall_mount', units: [{ key: 'b1-u1', unitNo: 1, width: 6, height: 4, unit: 'FT', installationType: 'wall_mount', answers: [] }] };
  expect((await api().put(`/api/v1/recce/shops/${site}/draft`).set(auth(t)).send({ mediaItems: [line] })).status).toBe(200);
  expect((await api().post(`/api/v1/recce/shops/${site}/photos`).set(auth(t)).attach('photos', png(), 'p.png').field('meta', meta('NAME_BOARD', 'b1-u1'))).status).toBe(201);
  const up = await api().post(`/api/v1/recce/shops/${site}/photos`).set(auth(t)).attach('photos', png(), 'p.png').field('meta', meta('SHOP_FRONT', 'b1-u1'));
  const p = (up.body.data.photos as { id: string; unitKey: string | null; category: string }[]).find((x) => x.category === 'SHOP_FRONT')!;
  const rect = { id: 'r1', type: 'rectangle', x: 1, y: 2, w: 50, h: 30, color: 4294901760, itemId: 'b1-u1' };
  expect((await api().put(`/api/v1/recce/shops/${site}/photos/${p.id}/annotation`).set(auth(t)).attach('edited', png(), 'm.png').field('annotations', JSON.stringify([rect]))).status).toBe(200);
  await api().put(`/api/v1/recce/shops/${site}/draft`).set(auth(t)).send({ installation: { ladderRequired: 'NO', scaffoldingRequired: 'NO', craneRequired: 'NO', hydraRequired: 'NO', manualInstallationPossible: 'YES' } }).expect(200);
  const r = await api().post(`/api/v1/recce/shops/${site}/submit`).set(auth(t)).send({ idempotencyKey: key });
  expect(r.status, JSON.stringify(r.body.error)).toBe(200);
}

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'recce-rpt-'));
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
  const va = await Vendor.create({ code: 'VND-RA', name: 'VND-RA', nameKey: 'VND-RA', type: 'ORGANIZATION', mobile: '9000000021', status: 'ACTIVE', kyc });
  const vb = await Vendor.create({ code: 'VND-RB', name: 'VND-RB', nameKey: 'VND-RB', type: 'ORGANIZATION', mobile: '9000000022', status: 'ACTIVE', kyc });
  const pw = await hashPassword('Passw0rd!x');
  const ops = await User.create({ name: 'OPS', email: 'ops-r@t.com', role: 'OPERATIONS', passwordHash: pw });
  const csUser = (await User.create({ name: 'CS', email: 'cs-r@t.com', role: 'CLIENT_SERVICING', passwordHash: pw })) as unknown as { _id: import('mongoose').Types.ObjectId };
  await User.create({ name: 'CS2', email: 'cs2-r@t.com', role: 'CLIENT_SERVICING', passwordHash: pw });
  await User.create({ name: 'FIN', email: 'fin-r@t.com', role: 'FINANCE', passwordHash: pw });
  await User.create({ name: 'VA', email: 'va-r@t.com', role: 'VENDOR', vendorId: va._id, passwordHash: pw });
  await User.create({ name: 'VB', email: 'vb-r@t.com', role: 'VENDOR', vendorId: vb._id, passwordHash: pw });
  const login = async (email: string) => (await api().post('/api/v1/auth/login').send({ email, password: 'Passw0rd!x' })).body.data.accessToken as string;
  tokens = { va: await login('va-r@t.com'), vb: await login('vb-r@t.com'), ops: await login('ops-r@t.com'), cs: await login('cs-r@t.com'), cs2: await login('cs2-r@t.com'), fin: await login('fin-r@t.com') };
  const client = await Client.create({ name: 'Amul', code: 'AM' });
  const project = await Project.create({ code: 'P-RPT', name: 'Reports', client: client._id, status: 'IN_PROGRESS', assignedTo: ops._id, createdBy: csUser._id as never, requirementType: 'SHOP_DETAILS' });
  const mk = (seq: number, vendor: import("mongoose").Types.ObjectId) => Site.create({ project: project._id, seq, siteCode: `P-RPT-S${seq}`, scenario: 'MEASUREMENT_REQUIRED', shopName: `Shop ${seq}`, boardType: 'NLB Single Side', quantity: 1, district: 'Madurai', lat: 9.9, lng: 78.1, channel: 'VENDOR', vendor });
  siteA = String((await mk(1, va._id))._id);
  siteB = String((await mk(2, vb._id))._id);
  await submitShop(siteA, tokens.va, 'rpt-key-a-0001');
  await submitShop(siteB, tokens.vb, 'rpt-key-b-0001');
  const { RecceSubmission } = await import('../src/modules/recce-review/recceReview.model');
  subA = String((await RecceSubmission.findOne({ site: siteA }).select('_id').lean())!._id);
});
afterAll(async () => {
  const { setStorageForTests } = await import('../src/modules/files/storage');
  setStorageForTests(undefined);
  await disconnectDb();
  await mongod.stop();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('local storage (real disk)', () => {
  let reportId = '';
  const bytes = pdf('v1');

  it('stores the PDF on the server disk, records it against the shop and version, and exposes no path', async () => {
    const r = await put(siteA, tokens.va, bytes, { versionNo: '1' });
    expect(r.status, JSON.stringify(r.body.error)).toBe(200);
    const d = r.body.data;
    expect(d).toMatchObject({ versionNo: 1, scope: 'SHOP', lang: 'en', mimeType: 'application/pdf', storage: 'local', duplicate: false, size: bytes.length });
    expect(d.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(JSON.stringify(r.body)).not.toMatch(/key|path|Recce_Review|tmp|\/uploads/i);
    reportId = d.id;
    const files: string[] = [];
    const walk = (dir: string) => fs.readdirSync(dir, { withFileTypes: true }).forEach((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : files.push(path.join(dir, e.name))));
    walk(root);
    const mine = files.filter((f) => f.includes(`${path.sep}Reports${path.sep}`));
    expect(mine).toHaveLength(1);
    expect(fs.readFileSync(mine[0]!).equals(bytes)).toBe(true);
    expect(mine[0]).toContain('P-RPT_P-RPT-S1'.replace(/[^\w.-]/g, '_'));
  });

  it('Operations and Client Servicing read the same record and the identical bytes', async () => {
    for (const t of [tokens.ops, tokens.cs]) {
      const list = await api().get(`/api/v1/recce-review/submissions/${subA}/reports`).set(auth(t));
      expect(list.status).toBe(200);
      expect(list.body.data).toHaveLength(1);
      expect(list.body.data[0].id).toBe(reportId);
      const file = await api().get(`/api/v1/recce-review/submissions/${subA}/reports/${reportId}/file`).set(auth(t)).buffer(true).parse((res, cb) => { const c: Buffer[] = []; res.on('data', (x: Buffer) => c.push(x)); res.on('end', () => cb(null, Buffer.concat(c))); });
      expect(file.status).toBe(200);
      expect(file.headers['content-type']).toMatch(/application\/pdf/);
      expect(file.headers['content-disposition']).toMatch(/^inline;/);
      expect(file.headers['cache-control']).toMatch(/no-store/);
      expect((file.body as Buffer).equals(bytes)).toBe(true);
    }
    const dl = await api().get(`/api/v1/recce-review/submissions/${subA}/reports/${reportId}/file?disposition=attachment`).set(auth(tokens.cs));
    expect(dl.headers['content-disposition']).toMatch(/^attachment;/);
  });

  it('a repeat (retry, double tap, lost answer) returns the stored record and writes no second file', async () => {
    const again = await put(siteA, tokens.va, pdf('different bytes'), { versionNo: '1' });
    expect(again.status).toBe(200);
    expect(again.body.data).toMatchObject({ id: reportId, duplicate: true });
    const both = await Promise.all([put(siteA, tokens.va, pdf('p1'), { versionNo: '1', lang: 'ta' }), put(siteA, tokens.va, pdf('p2'), { versionNo: '1', lang: 'ta' })]);
    expect(both.map((x) => x.status)).toEqual([200, 200]);
    expect(both[0]!.body.data.id).toBe(both[1]!.body.data.id);
    const list = await api().get(`/api/v1/recce/shops/${siteA}/reports`).set(auth(tokens.va));
    expect(list.body.data.map((x: { lang: string }) => x.lang).sort()).toEqual(['en', 'ta']);
    const stored: string[] = [];
    const walk = (dir: string) => fs.readdirSync(dir, { withFileTypes: true }).forEach((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : stored.push(e.name)));
    walk(root);
    expect(stored.filter((f) => f.endsWith('.pdf'))).toHaveLength(2); // no orphan from the lost race
  });

  it('a version that was never submitted, and bad payloads, are refused', async () => {
    expect((await put(siteA, tokens.va, pdf(), { versionNo: '2' })).status).toBe(400);
    expect((await put(siteA, tokens.va, pdf(), { versionNo: '0' })).status).toBe(422);
    expect((await put(siteA, tokens.va, pdf(), { versionNo: '1', scope: '../x' })).status).toBe(422);
    expect((await put(siteA, tokens.va, pdf(), { versionNo: '1', lang: 'fr' })).status).toBe(422);
    expect((await api().put(`/api/v1/recce/shops/${siteA}/report`).set(auth(tokens.va)).field('versionNo', '1')).status).toBe(400); // no file
  });

  it('non-PDF content (even named .pdf), a truncated PDF and a path-like name are refused', async () => {
    expect((await put(siteA, tokens.va, png(), { versionNo: '1', scope: 'MEDIA_1' }, 'x.pdf')).status).toBe(400);
    expect((await put(siteA, tokens.va, Buffer.from('%PDF-1.4 ' + 'y'.repeat(200)), { versionNo: '1', scope: 'MEDIA_1' })).status).toBe(400); // no %%EOF
    expect((await put(siteA, tokens.va, pdf(), { versionNo: '1', scope: 'MEDIA_1' }, 'x.exe', 'application/x-msdownload')).status).toBe(400);
    const ok = await put(siteA, tokens.va, pdf('named'), { versionNo: '1', scope: 'MEDIA_2' }, '../../../etc/passwd.pdf');
    expect(ok.status).toBe(200);
    expect(ok.body.data.name).toBe('P-RPT-S1_V1_MEDIA_2_en.pdf'); // the server names the file; nothing from the client reaches storage
  });

  it('oversized files are refused by the upload limit', async () => {
    const { env } = await import('../src/config/env');
    const big = Buffer.concat([pdf(), Buffer.alloc(env.MAX_FILE_SIZE + 10, 0x20), Buffer.from('\n%%EOF')]);
    const r = await put(siteA, tokens.va, big, { versionNo: '1', scope: 'BIG' });
    expect([400, 413]).toContain(r.status);
  });

  it('another vendor cannot attach to, list or read this shop\'s report; unrelated roles cannot read it', async () => {
    expect((await put(siteA, tokens.vb, pdf('evil'), { versionNo: '1', scope: 'EVIL' })).status).toBe(404);
    expect((await api().get(`/api/v1/recce/shops/${siteA}/reports`).set(auth(tokens.vb))).status).toBe(404);
    expect((await api().get(`/api/v1/recce/shops/${siteA}/reports/${reportId}/file`).set(auth(tokens.vb))).status).toBe(404);
    expect((await api().get(`/api/v1/recce-review/submissions/${subA}/reports`).set(auth(tokens.va))).status).toBe(403); // a vendor uses its own route
    expect((await api().get(`/api/v1/recce-review/submissions/${subA}/reports`).set(auth(tokens.fin))).status).toBe(404);
    expect((await api().get(`/api/v1/recce-review/submissions/${subA}/reports`).set(auth(tokens.cs2))).status).toBe(404); // a Client Servicing user of another project
    expect((await api().get(`/api/v1/recce-review/submissions/${subA}/reports/${reportId}/file`)).status).toBe(401);
    expect((await api().get(`/api/v1/recce-review/submissions/${subA}/reports/000000000000000000000000/file`).set(auth(tokens.ops))).status).toBe(404);
    expect((await api().put(`/api/v1/recce/shops/${siteA}/report`).set(auth(tokens.ops)).field('versionNo', '1')).status).toBe(403); // reviewers cannot upload
  });

  it('two shops with the same version and scope never share or overwrite a file', async () => {
    const rb = await put(siteB, tokens.vb, pdf('shop B'), { versionNo: '1' });
    expect(rb.status).toBe(200);
    expect(rb.body.data.id).not.toBe(reportId);
    const { RecceSubmission } = await import('../src/modules/recce-review/recceReview.model');
    const subB = String((await RecceSubmission.findOne({ site: siteB }).select('_id').lean())!._id);
    const a = await api().get(`/api/v1/recce-review/submissions/${subA}/reports/${reportId}/file`).set(auth(tokens.ops));
    expect(a.status).toBe(200);
    expect(a.body.toString?.() ?? '').not.toContain('shop B');
    // a report id of shop B cannot be read through shop A's submission
    expect((await api().get(`/api/v1/recce-review/submissions/${subA}/reports/${rb.body.data.id}/file`).set(auth(tokens.ops))).status).toBe(404);
    expect((await api().get(`/api/v1/recce-review/submissions/${subB}/reports/${rb.body.data.id}/file`).set(auth(tokens.ops))).status).toBe(200);
  });

  it('a storage write failure leaves no report record', async () => {
    const { setStorageForTests, getStorageFor } = await import('../src/modules/files/storage');
    const real = getStorageFor('local');
    setStorageForTests({ ...real, type: 'local', put: async () => { throw new Error('disk full'); }, remove: async () => undefined, stream: real.stream.bind(real), get: real.get.bind(real), signedUrl: real.signedUrl.bind(real) } as never);
    try {
      const r = await put(siteA, tokens.va, pdf('fail'), { versionNo: '1', scope: 'FAILS' });
      expect(r.status).toBe(500);
    } finally {
      setStorageForTests(undefined);
    }
    const list = await api().get(`/api/v1/recce/shops/${siteA}/reports`).set(auth(tokens.va));
    expect(list.body.data.some((x: { scope: string }) => x.scope === 'FAILS')).toBe(false);
  });
});

describe('Spaces adapter (mocked S3 client) and storage change', () => {
  it('with STORAGE_TYPE=space the file goes to the bucket as application/pdf, private, under the app prefix; old local files stay readable', async () => {
    const { SpacesStorage, setStorageForTests, getStorageFor } = await import('../src/modules/files/storage');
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
    const spaces = new SpacesStorage({ bucket: 'test-bucket', prefix: 'adinn-test', client: client as never, baseUrl: 'https://example.invalid' });
    const local = getStorageFor('local');
    // new uploads follow the server's storage; the file keeps the provider it was saved in (type 'space')
    setStorageForTests(spaces);
    try {
      const v1 = pdf('spaces v1');
      // version 1 already holds the local report; a different scope is a new record that goes to Spaces
      const r = await put(siteA, tokens.va, v1, { versionNo: '1', scope: 'SPACES_ONE' });
      expect(r.status, JSON.stringify(r.body.error)).toBe(200);
      expect(r.body.data.storage).toBe('space');
      const [key, obj] = [...objects.entries()][0]!;
      expect(key.startsWith('adinn-test/Recce_Review/')).toBe(true);
      expect(obj.type).toBe('application/pdf');
      expect(obj.acl).toBe('private');
      const rs = await api().get(`/api/v1/recce-review/submissions/${subA}/reports/${r.body.data.id}/file`).set(auth(tokens.cs)).buffer(true).parse((res, cb) => { const c: Buffer[] = []; res.on('data', (x: Buffer) => c.push(x)); res.on('end', () => cb(null, Buffer.concat(c))); });
      expect(rs.status).toBe(200);
      expect((rs.body as Buffer).equals(v1)).toBe(true);
      // a Spaces failure is an error, never a silent local save
      const before = fs.readdirSync(root).length;
      setStorageForTests({ ...spaces, type: 'space', put: async () => { throw new Error('SignatureDoesNotMatch'); } } as never);
      expect((await put(siteA, tokens.va, pdf('x'), { versionNo: '1', scope: 'SPACES_TWO' })).status).toBe(500);
      expect(fs.readdirSync(root).length).toBe(before);
    } finally {
      setStorageForTests(undefined);
    }
    void local;
    // storage back to local: the Spaces record is still listed (its provider is remembered per file)
    const list = await api().get(`/api/v1/recce-review/submissions/${subA}/reports`).set(auth(tokens.ops));
    expect(list.body.data.map((x: { storage: string }) => x.storage)).toEqual(expect.arrayContaining(['local', 'space']));
  });
});
