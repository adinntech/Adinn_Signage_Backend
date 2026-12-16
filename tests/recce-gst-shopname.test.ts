import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import type { Express } from 'express';

/**
 * The shop's GST number is kept on the server (checked again there), and a shop with no shop name shows its dealer name.
 * Over HTTP, in-memory MongoDB: never the real database (src is imported only after MONGODB_URI points at the in-memory server).
 */
let mongod: MongoMemoryServer;
let app: Express;
let disconnectDb: () => Promise<unknown>;
let root: string;
const sites: Record<string, string> = {};
let token = '';
const api = () => request(app);
const auth = () => ({ Authorization: `Bearer ${token}` });
const shopUrl = (id: string) => `/api/v1/recce/shops/${id}`;
const GOOD = '33AFOPU0177R1ZL';
const putGst = (id: string, gstNumber: string) => api().put(`${shopUrl(id)}/gst`).set(auth()).send({ gstNumber });

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'recce-gst-'));
  process.env.NODE_ENV = 'test';
  process.env.MONGODB_URI = mongod.getUri();
  process.env.JWT_ACCESS_SECRET = 'test-secret-test-secret-test-secret-123';
  process.env.STORAGE_TYPE = 'local';
  process.env.LOCAL_UPLOAD_PATH = root;
  process.env.GST_VERIFY_KEY = ''; // no portal in a test: the check is UNAVAILABLE and never blocks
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

  const vendor = await Vendor.create({ code: 'VND-G', name: 'VND-G', nameKey: 'VND-G', type: 'ORGANIZATION', mobile: '9000000003', status: 'ACTIVE', kyc: { pan: true, gst: true, bank: true, address: true } });
  const ops = await User.create({ name: 'OPS', email: 'ops@t.com', role: 'OPERATIONS', passwordHash: await hashPassword('Passw0rd!x') });
  await User.create({ name: 'VA', email: 'va@t.com', role: 'VENDOR', vendorId: vendor._id, passwordHash: await hashPassword('Passw0rd!x') });
  const cs = await User.create({ name: 'CS', email: 'cs@t.com', role: 'CLIENT_SERVICING', passwordHash: await hashPassword('Passw0rd!x') });
  token = (await api().post('/api/v1/auth/login').send({ email: 'va@t.com', password: 'Passw0rd!x' })).body.data.accessToken;
  const client = await Client.create({ name: 'Amul', code: 'AM' });
  const project = await Project.create({ code: 'P-GST', name: 'Gst', client: client._id, status: 'IN_PROGRESS', assignedTo: ops._id, createdBy: cs._id, requirementType: 'SHOP_DETAILS' });
  const base = { project: project._id, scenario: 'MEASUREMENT_REQUIRED' as const, boardType: 'GSB Single Side', quantity: 1, district: 'Madurai', lat: 9.9, lng: 78.1, channel: 'VENDOR' as const, vendor: vendor._id };
  sites.NAMED = String((await Site.create({ ...base, seq: 1, siteCode: 'P-GST-S1', shopName: 'Iruvar paintings', dealerName: 'Some dealer' }))._id);
  sites.DEALER = String((await Site.create({ ...base, seq: 2, siteCode: 'P-GST-S2', dealerName: 'Vinayaka Traders - Musiri' }))._id);
  sites.NONE = String((await Site.create({ ...base, seq: 3, siteCode: 'P-GST-S3' }))._id);
});
afterAll(async () => {
  await disconnectDb();
  await mongod.stop();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('shop name shown on the phone', () => {
  it('shop name first, else the dealer name, else nothing (the phone then shows the code)', async () => {
    const list = (await api().get('/api/v1/recce/shops').set(auth())).body.data as { siteCode: string; shopName: string | null }[];
    const by = (c: string) => list.find((s) => s.siteCode === c)!;
    expect(by('P-GST-S1').shopName).toBe('Iruvar paintings');
    expect(by('P-GST-S2').shopName).toBe('Vinayaka Traders - Musiri');
    expect(by('P-GST-S3').shopName).toBeNull();
    expect((await api().get(shopUrl(sites.DEALER!)).set(auth())).body.data.shopName).toBe('Vinayaka Traders - Musiri');
  });
});

describe('shop GST number', () => {
  it('a valid number is stored with its check and comes back in the shop detail', async () => {
    const S = sites.NAMED!;
    expect((await api().get(shopUrl(S)).set(auth())).body.data.gstNumber).toBe('');
    const res = await putGst(S, ` ${GOOD.toLowerCase()} `);
    expect(res.status).toBe(200);
    expect(res.body.data.gstNumber).toBe(GOOD);
    expect(res.body.data.gstCheck).toMatchObject({ gstin: GOOD, state: 'UNAVAILABLE' });
    const detail = (await api().get(shopUrl(S)).set(auth())).body.data;
    expect(detail.gstNumber).toBe(GOOD);
    expect(detail.gstCheck).toMatchObject({ gstin: GOOD });
  });

  it('a number in the company GST records is verified without any provider key, with its business details', async () => {
    const { GstDetail } = await import('../src/modules/vendors/gstDetail.model');
    await GstDetail.create({ gst_number: '33AAGCA2094M1ZK', business_name: 'ADINN ADVERTISING SERVICES LIMITED', business_pan: 'AAGCA2094M', business_address: 'TAMIL NADU, 625010', business_entity_type: 'Public Limited Company', business_registration_date: new Date('2017-06-30T18:30:00.000Z'), nature_of_business: 'Service Provision', status: 'Active' });
    await GstDetail.create({ gst_number: '33AACTA7917N1ZH', business_name: 'SOME CANCELLED TRUST', status: 'Cancelled' });
    const ok = await putGst(sites.NONE!, '33AAGCA2094M1ZK');
    expect(ok.status).toBe(200);
    expect(ok.body.data.gstCheck).toMatchObject({ gstin: '33AAGCA2094M1ZK', state: 'VERIFIED', legalName: 'ADINN ADVERTISING SERVICES LIMITED', pan: 'AAGCA2094M', entityType: 'Public Limited Company', address: 'TAMIL NADU, 625010', status: 'Active', stateName: 'Tamil Nadu', source: 'LOCAL' });
    const detail = (await api().get(shopUrl(sites.NONE!)).set(auth())).body.data;
    expect(detail.gstCheck).toMatchObject({ state: 'VERIFIED', legalName: 'ADINN ADVERTISING SERVICES LIMITED' });
    // found, but not Active: INACTIVE (the phone shows the status)
    const dead = await putGst(sites.DEALER!, '33AACTA7917N1ZH');
    expect(dead.body.data.gstCheck).toMatchObject({ state: 'INACTIVE', status: 'Cancelled' });
  });

  it('a wrong check character, wrong length or unknown text is refused and the stored number stays', async () => {
    const S = sites.NAMED!;
    for (const bad of ['33AFOPU0177R1ZK', '33AFOPU0177R1Z', 'HELLO', '33AFOPU0178R1ZL']) {
      const res = await putGst(S, bad);
      expect(res.status, bad).toBe(400);
    }
    expect((await api().get(shopUrl(S)).set(auth())).body.data.gstNumber).toBe(GOOD);
  });

  it('empty clears the number and its check; saving the same number again changes nothing', async () => {
    const S = sites.DEALER!;
    await putGst(S, GOOD);
    const again = await putGst(S, GOOD);
    expect(again.status).toBe(200);
    expect(again.body.data.gstNumber).toBe(GOOD);
    const cleared = await putGst(S, '');
    expect(cleared.status).toBe(200);
    expect(cleared.body.data).toMatchObject({ gstNumber: '', gstCheck: null });
    const detail = (await api().get(shopUrl(S)).set(auth())).body.data;
    expect(detail.gstNumber).toBe('');
    expect(detail.gstCheck).toBeNull();
  });

  it('another vendor or a shop that is not theirs: not found', async () => {
    const res = await api().put(`${shopUrl('64b000000000000000000000')}/gst`).set(auth()).send({ gstNumber: GOOD });
    expect(res.status).toBe(404);
  });
});
