import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import type { Express } from 'express';

/**
 * ZOHO_API_ENABLED=false (the default): Zoho keys are present, but not one request may leave the server. Customers, clients and
 * vendors are all answered from the copy saved in the database.
 */
let mongod: MongoMemoryServer;
let app: Express;
let disconnectDb: () => Promise<void>;
let root = '';
const tokens: Record<string, string> = {};
const as = (r: string) => ({ Authorization: `Bearer ${tokens[r]}` });
const api = () => request(app);
const fetchCalls: string[] = [];

const CUSTOMER = '700000000000001';
const VENDORS = { signageA: '800000000000001', signageB: '800000000000002', other: '800000000000003' };

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'zoho-switch-'));
  process.env.NODE_ENV = 'test';
  process.env.MONGODB_URI = mongod.getUri();
  process.env.JWT_ACCESS_SECRET = 'test-secret-test-secret-test-secret-123';
  process.env.STORAGE_TYPE = 'local';
  process.env.LOCAL_UPLOAD_PATH = root;
  // Keys are there (so "configured" is true) but the switch is off.
  process.env.ZOHO_API_ENABLED = 'false';
  process.env.ZOHO_ORGANIZATION_ID = '1';
  process.env.ZOHO_ACCESS_TOKEN = 'test-token';
  vi.stubGlobal('fetch', vi.fn(async (url: unknown) => { fetchCalls.push(String(url)); throw new Error('Zoho must not be called while it is switched off'); }));
  const db = await import('../src/config/db');
  disconnectDb = db.disconnectDb;
  await db.connectDb();
  const { User } = await import('../src/modules/users/user.model');
  const { hashPassword } = await import('../src/modules/auth/auth.service');
  app = (await import('../src/app')).createApp();
  for (const [key, role] of [['SA', 'SUPER_ADMIN'], ['OPS', 'OPERATIONS']] as const) {
    await User.create({ name: key, email: `${key.toLowerCase()}@t.com`, role, passwordHash: await hashPassword('Passw0rd!x') });
    tokens[key] = (await api().post('/api/v1/auth/login').send({ email: `${key.toLowerCase()}@t.com`, password: 'Passw0rd!x' })).body.data.accessToken;
  }
  const { ZohoCustomer } = await import('../src/modules/zoho/zohoCustomer.model');
  const { ZohoVendorCity } = await import('../src/modules/zoho/zohoVendorCity.model');
  await ZohoCustomer.create([
    { zohoContactId: CUSTOMER, customerNo: '30196', name: 'AGNI STEELS', contactName: 'Karthik R', email: 'accounts@agni.test', phone: '9876543210', gstin: '33AAACA3622K1ZN', industry: 'Steel', address: '12 Main Rd', city: 'Madurai', state: 'Tamil Nadu', pincode: '625001', contacts: [{ name: 'Karthik R', designation: 'Manager', phone: '9876543210', email: 'karthik@agni.test', isPrimary: true }], zohoStatus: 'active', detailAt: new Date() },
    { zohoContactId: '700000000000002', customerNo: '30200', name: 'OLD CLOSED TRADERS', zohoStatus: 'inactive', detailAt: new Date() },
  ]);
  await ZohoVendorCity.create([
    { zohoContactId: VENDORS.signageA, vendorNo: '12543', name: 'SRI MURUGAN SIGNS', mobile: '9876500001', gstin: '33ABCDE1234F1Z5', contactCode: 'Creditors - Signage', zohoStatus: 'active', city: 'Madurai', address: '1 Temple St, Madurai', state: 'Tamil Nadu', form: { name: 'SRI MURUGAN SIGNS', type: 'ORGANIZATION', contactPerson: 'Murugan', mobile: '9876500001', gstin: '33ABCDE1234F1Z5', pan: 'ABCDE1234F', district: 'Madurai', status: 'ACTIVE' } },
    { zohoContactId: VENDORS.signageB, vendorNo: '12544', name: 'THENI FLEX PRINTS', contactCode: 'Creditors - Signage', zohoStatus: 'inactive', city: 'Theni', checkedAt: new Date(0) },
    { zohoContactId: VENDORS.other, vendorNo: '30000', name: 'ROADSHOW ONLY', contactCode: 'Creditors - Roadshow', zohoStatus: 'active', city: 'Chennai' },
  ]);
});
afterAll(async () => {
  vi.unstubAllGlobals();
  await disconnectDb();
  await mongod.stop();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('Zoho switched off', () => {
  it('every Zoho Books call is refused before anything is sent', async () => {
    const { zohoGet } = await import('../src/modules/zoho/zoho.client');
    await expect(zohoGet('/contacts')).rejects.toMatchObject({ code: 'ZOHO_DISABLED', statusCode: 503 });
    const { zohoVendorContact } = await import('../src/modules/vendors/vendorPrice.service');
    await expect(zohoVendorContact(VENDORS.signageA)).rejects.toMatchObject({ code: 'ZOHO_DISABLED' });
  });

  it('the status screen says Zoho is not called and shows what is saved, without asking Zoho', async () => {
    const r = await api().get('/api/v1/zoho/status?access=true').set(as('SA'));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data.switch).toMatchObject({ ZOHO_API_ENABLED: false, keysConfigured: true, zohoIsCalled: false });
    expect(r.body.data.saved.customers).toMatchObject({ total: 2, active: 1 });
    expect(r.body.data.saved.vendors).toMatchObject({ total: 3, signage: 2 });
    expect(r.body.data.access).toBeNull();
    expect((await api().get('/api/v1/zoho/status').set(as('OPS'))).status).toBe(403);
  });

  it('the sync button does nothing', async () => {
    const r = await api().post('/api/v1/zoho/sync').set(as('SA'));
    expect(r.status).toBe(202);
    expect(r.body.data).toMatchObject({ started: false, disabled: true });
  });

  it('Admin > Zoho Import searches, previews and imports a customer from the saved copy', async () => {
    const list = await api().get('/api/v1/zoho/clients?q=agni').set(as('SA'));
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.data).toEqual([expect.objectContaining({ contactId: CUSTOMER, name: 'AGNI STEELS', gstin: '33AAACA3622K1ZN', imported: false })]);
    // Inactive customers are not offered; a customer number is found too.
    expect((await api().get('/api/v1/zoho/clients?q=old closed').set(as('SA'))).body.data).toEqual([]);
    expect((await api().get('/api/v1/zoho/clients?q=30196').set(as('SA'))).body.data).toHaveLength(1);

    const view = await api().get(`/api/v1/zoho/clients/${CUSTOMER}`).set(as('SA'));
    expect(view.status, JSON.stringify(view.body)).toBe(200);
    expect(view.body.data).toMatchObject({ zohoCustomerNo: '30196', source: 'database', payments: [], tasks: { available: false }, client: { name: 'AGNI STEELS', city: 'Madurai', contacts: [{ name: 'Karthik R', isPrimary: true }] } });

    const imp = await api().post(`/api/v1/zoho/clients/${CUSTOMER}/import`).set(as('SA'));
    expect(imp.status, JSON.stringify(imp.body)).toBe(201);
    expect((await api().get('/api/v1/zoho/clients?q=agni').set(as('SA'))).body.data[0]).toMatchObject({ imported: true });
  });

  it('Order / Lead Management read existing clients from the saved copy (mode "stored", not the sample list)', async () => {
    const { searchZohoClients, getZohoClient, findZohoByGstin, zohoMode } = await import('../src/modules/zoho/zoho.customers');
    expect(zohoMode()).toBe('stored');
    expect((await searchZohoClients('agni')).map((c) => c.name)).toEqual(['AGNI STEELS']);
    expect(await getZohoClient(CUSTOMER)).toMatchObject({ zohoId: CUSTOMER, zohoCustomerNo: '30196', city: 'Madurai', contacts: [{ name: 'Karthik R', isPrimary: true }] });
    expect(await getZohoClient('nope')).toBeNull();
    expect(await findZohoByGstin('33AAACA3622K1ZN')).toMatchObject({ checked: true, match: { name: 'AGNI STEELS' } });
    expect(await findZohoByGstin('29ABCDE1234F1Z5')).toMatchObject({ checked: true, match: null });
  });

  it('the Zoho vendor list, search, filters and counts come from the saved copy', async () => {
    const names = (r: { body: { data: { name: string }[] } }) => r.body.data.map((v) => v.name);
    const list = (qs = '') => api().get(`/api/v1/vendors/zoho-directory?${qs}`).set(as('OPS'));
    // Default: the Signage creditors only, A to Z.
    expect(names(await list())).toEqual(['SRI MURUGAN SIGNS', 'THENI FLEX PRINTS']);
    expect(names(await list('signageOnly=false'))).toEqual(['ROADSHOW ONLY', 'SRI MURUGAN SIGNS', 'THENI FLEX PRINTS']);
    expect(names(await list('status=inactive'))).toEqual(['THENI FLEX PRINTS']);
    // A typed search looks through every vendor (name, number, city, address ...).
    expect(names(await list('q=roadshow'))).toEqual(['ROADSHOW ONLY']);
    expect(names(await list('q=12543'))).toEqual(['SRI MURUGAN SIGNS']);
    expect(names(await list('q=chennai'))).toEqual(['ROADSHOW ONLY']);
    expect(names(await list('cities=Theni'))).toEqual(['THENI FLEX PRINTS']);
    const page = await list('limit=1&page=2');
    expect(names(page)).toEqual(['THENI FLEX PRINTS']);
    expect(page.body.meta).toMatchObject({ total: 2 });
    expect((await list('price=missing')).body.data).toHaveLength(2);

    const st = (await api().get('/api/v1/vendors/zoho-directory/status').set(as('OPS'))).body.data;
    expect(st).toMatchObject({ live: false, source: 'database', zoho: { ready: true, total: 2, active: 1, inactive: 1 } });
    expect((await api().get('/api/v1/vendors/zoho-directory/status?signageOnly=false').set(as('OPS'))).body.data.zoho).toMatchObject({ total: 3 });
    // Opening the cities filter must not start a read of Zoho either.
    expect((await api().get('/api/v1/vendors/zoho-directory/cities').set(as('OPS'))).body.data.sync.running).toBe(false);
  });

  it('the vendor registration form is filled from the saved copy by vendor number', async () => {
    const r = await api().get('/api/v1/vendors/zoho/12543').set(as('OPS'));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toMatchObject({ contactId: VENDORS.signageA, vendorNo: '12543', vendor: { name: 'SRI MURUGAN SIGNS', type: 'ORGANIZATION', contactPerson: 'Murugan', district: 'Madurai' }, existing: null });
    // A vendor whose details were not read yet still opens, from what the list gave.
    expect((await api().get('/api/v1/vendors/zoho/12544').set(as('OPS'))).body.data.vendor).toMatchObject({ name: 'THENI FLEX PRINTS', type: 'ONE_MAN', status: 'INACTIVE' });
    expect((await api().get('/api/v1/vendors/zoho/99999').set(as('OPS'))).status).toBe(404);
  });

  it('after all of that, nothing was sent to Zoho', () => {
    expect(fetchCalls).toEqual([]);
  });
});
