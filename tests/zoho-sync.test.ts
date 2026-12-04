import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import type { Express } from 'express';

/** ZOHO_API_ENABLED=true: the sync copies every customer and vendor into the database, and the status says who the login is. */
let mongod: MongoMemoryServer;
let app: Express;
let disconnectDb: () => Promise<void>;
let root = '';
let saToken = '';
const api = () => request(app);
const urls: URL[] = [];

const detail = (id: string) => {
  const all: Record<string, object> = {
    '700000000000001': { contact_id: '700000000000001', contact_type: 'customer', contact_name: '30196 - AGNI STEELS', company_name: 'AGNI STEELS', status: 'active', gst_no: '33AAACA3622K1ZN', email: 'accounts@agni.test', mobile: '9876543210', industry_type: 'Steel', billing_address: { address: '12 Main Rd', city: 'Madurai', state: 'Tamil Nadu', zip: '625001' }, contact_persons: [{ first_name: 'Karthik', last_name: 'R', mobile: '9876543210', email: 'karthik@agni.test', is_primary_contact: true }] },
    '800000000000001': { contact_id: '800000000000001', contact_type: 'vendor', contact_name: '12543 - SRI MURUGAN SIGNS', company_name: 'SRI MURUGAN SIGNS', status: 'active', cf_contact_code: 'Creditors - Signage', gst_no: '33ABCDE1234F1Z5', mobile: '9876500001', created_by_name: 'Accounts Manager', billing_address: { address: '1 Temple St', city: 'Madurai', state: 'Tamil Nadu', zip: '625001' }, contact_persons: [{ first_name: 'Murugan', is_primary_contact: true }] },
    '800000000000002': { contact_id: '800000000000002', contact_type: 'vendor', contact_name: '30000 - ROADSHOW ONLY', status: 'inactive', billing_address: { city: 'Chennai' } },
  };
  return all[id];
};

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'zoho-sync-'));
  process.env.NODE_ENV = 'test';
  process.env.MONGODB_URI = mongod.getUri();
  process.env.JWT_ACCESS_SECRET = 'test-secret-test-secret-test-secret-123';
  process.env.STORAGE_TYPE = 'local';
  process.env.LOCAL_UPLOAD_PATH = root;
  process.env.ZOHO_API_ENABLED = 'true';
  process.env.ZOHO_ORGANIZATION_ID = '1';
  process.env.ZOHO_ACCESS_TOKEN = 'test-token';
  vi.stubGlobal('fetch', vi.fn(async (input: unknown) => {
    // A developer's .env may hold a refresh token: answer that call too, so the test never reaches the real Zoho.
    if (String(input).includes('/oauth/v2/token')) return new Response(JSON.stringify({ access_token: 't', expires_in: 3600, scope: 'ZohoBooks.contacts.READ' }), { status: 200 });
    const u = new URL(String(input));
    urls.push(u);
    if (u.pathname.endsWith('/users/me')) return new Response(JSON.stringify({ code: 0, user: { name: 'Zoho Admin', email: 'admin@adinn.test', role_name: 'Admin', status: 'active' } }), { status: 200 });
    const one = /\/contacts\/(\d+)$/.exec(u.pathname);
    if (one) return new Response(JSON.stringify({ code: 0, contact: detail(one[1]!) }), { status: 200 });
    const type = u.searchParams.get('contact_type');
    if (type === 'customer') return new Response(JSON.stringify({ code: 0, contacts: [{ contact_id: '700000000000001', contact_type: 'customer', contact_name: '30196 - AGNI STEELS', company_name: 'AGNI STEELS', status: 'active', gst_no: '33AAACA3622K1ZN' }], page_context: { has_more_page: false } }), { status: 200 });
    const vendors = [{ contact_id: '800000000000001', contact_type: 'vendor', contact_name: '12543 - SRI MURUGAN SIGNS', status: 'active', cf_contact_code: 'Creditors - Signage' }, { contact_id: '800000000000002', contact_type: 'vendor', contact_name: '30000 - ROADSHOW ONLY', status: 'inactive' }];
    const only = u.searchParams.get('cf_contact_code');
    return new Response(JSON.stringify({ code: 0, contacts: only ? vendors.filter((v) => v.cf_contact_code === only) : vendors, page_context: { has_more_page: false } }), { status: 200 });
  }));
  const db = await import('../src/config/db');
  disconnectDb = db.disconnectDb;
  await db.connectDb();
  const { User } = await import('../src/modules/users/user.model');
  const { hashPassword } = await import('../src/modules/auth/auth.service');
  app = (await import('../src/app')).createApp();
  await User.create({ name: 'SA', email: 'sa@t.com', role: 'SUPER_ADMIN', passwordHash: await hashPassword('Passw0rd!x') });
  saToken = (await api().post('/api/v1/auth/login').send({ email: 'sa@t.com', password: 'Passw0rd!x' })).body.data.accessToken;
});
afterAll(async () => {
  vi.unstubAllGlobals();
  await disconnectDb();
  await mongod.stop();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('Zoho switched on', () => {
  it('the sync copies every customer and vendor, with their full details, into the database', async () => {
    const { runZohoSync } = await import('../src/modules/zoho/zoho.sync');
    await runZohoSync();
    const { ZohoCustomer } = await import('../src/modules/zoho/zohoCustomer.model');
    const { ZohoVendorCity } = await import('../src/modules/zoho/zohoVendorCity.model');

    const c = await ZohoCustomer.findOne({ zohoContactId: '700000000000001' }).lean();
    expect(c).toMatchObject({ customerNo: '30196', name: 'AGNI STEELS', gstin: '33AAACA3622K1ZN', city: 'Madurai', pincode: '625001', zohoStatus: 'active', contactName: 'Karthik R' });
    expect(c?.detailAt).toBeInstanceOf(Date);
    expect(c?.contacts).toHaveLength(1);

    const signage = await ZohoVendorCity.findOne({ zohoContactId: '800000000000001' }).lean();
    expect(signage).toMatchObject({ vendorNo: '12543', name: 'SRI MURUGAN SIGNS', contactCode: 'Creditors - Signage', city: 'Madurai', createdByName: 'Accounts Manager', zohoStatus: 'active' });
    expect(signage?.checkedAt.getTime()).toBeGreaterThan(1000);
    expect(signage?.form).toMatchObject({ type: 'ORGANIZATION', contactPerson: 'Murugan' });
    expect(await ZohoVendorCity.findOne({ zohoContactId: '800000000000002' }).lean()).toMatchObject({ name: 'ROADSHOW ONLY', zohoStatus: 'inactive', contactCode: null, city: 'Chennai' });
  }, 60_000);

  it('a second run does not read the details again (they are fresh for a week)', async () => {
    const before = urls.filter((u) => /\/contacts\/\d+$/.test(u.pathname)).length;
    const { runZohoSync } = await import('../src/modules/zoho/zoho.sync');
    await runZohoSync();
    expect(urls.filter((u) => /\/contacts\/\d+$/.test(u.pathname)).length).toBe(before);
  }, 60_000);

  it('the status screen shows the switch, what is saved, and (on request) which Zoho login and user the calls run as', async () => {
    const plain = await api().get('/api/v1/zoho/status').set({ Authorization: `Bearer ${saToken}` });
    expect(plain.body.data.switch).toMatchObject({ ZOHO_API_ENABLED: true, keysConfigured: true, zohoIsCalled: true });
    expect(plain.body.data.saved).toMatchObject({ customers: { total: 1, withFullDetails: 1 }, vendors: { total: 2, signage: 1 } });
    expect(plain.body.data.access).toBeNull();

    const r = await api().get('/api/v1/zoho/status?access=true').set({ Authorization: `Bearer ${saToken}` });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const [main] = r.body.data.access;
    expect(main).toMatchObject({ profile: 'default', user: { name: 'Zoho Admin', email: 'admin@adinn.test' }, error: null });
    expect(JSON.stringify(r.body)).not.toContain('test-token');
  });
});
