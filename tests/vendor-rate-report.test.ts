import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import type { Express } from 'express';

/**
 * Vendor rate report PDF: the cost history up to the latest edit (a waiting amount shown as requested, the saved one as in
 * use), the area cost and the route with Google Maps links, kept privately in local storage or Spaces as STORAGE_TYPE says.
 */
let mongod: MongoMemoryServer;
let app: Express;
let disconnectDb: () => Promise<unknown>;
let root = '';
let projectId = '';
let siteIds: string[] = [];
const tokens: Record<string, string> = {};
const as = (r: string) => ({ Authorization: `Bearer ${tokens[r]}` });
const api = () => request(app);
const CONTACT = '555000000000042';
const price = (b: object) => api().put(`/api/v1/vendors/zoho-directory/${CONTACT}/price`).set(as('OPS')).send(b);
const report = (body: object = {}, who = 'OPS', contact = CONTACT) =>
  api().post(`/api/v1/vendors/zoho-directory/${contact}/rate-report`).set(as(who)).send(body).buffer(true).parse((res, done) => {
    const chunks: Buffer[] = [];
    res.on('data', (c: Buffer) => chunks.push(c));
    res.on('end', () => done(null, Buffer.concat(chunks)));
  });
const pdfText = async (buffer: Buffer) => {
  const { extractText, getDocumentProxy } = await import('unpdf');
  const doc = await getDocumentProxy(new Uint8Array(buffer));
  return ((await extractText(doc, { mergePages: true })).text as string).replace(/\s+/g, ' ');
};

const encode = (points: [number, number][]) => {
  let out = '', lat = 0, lng = 0;
  const put = (v: number) => { let n = v < 0 ? ~(v << 1) : v << 1; while (n >= 0x20) { out += String.fromCharCode((0x20 | (n & 0x1f)) + 63); n >>= 5; } out += String.fromCharCode(n + 63); };
  for (const [a, b] of points) { put(Math.round(a * 1e5) - lat); put(Math.round(b * 1e5) - lng); lat = Math.round(a * 1e5); lng = Math.round(b * 1e5); }
  return out;
};
const OFFICE: [number, number] = [9.9252, 78.1198];
const SHOPS: [number, number][] = Array.from({ length: 12 }, (_, i) => [9.93 + 0.01 * Math.sin(i), 78.12 + i * 0.006]);
const google = vi.fn(async (input: string | URL | Request) => {
  const url = String(input instanceof Request ? input.url : input);
  const json = (b: unknown) => new Response(JSON.stringify(b), { headers: { 'content-type': 'application/json' } });
  if (url.includes('computeRoutes')) return json({ routes: [{ distanceMeters: 123900, duration: '16080s', polyline: { encodedPolyline: encode([OFFICE, ...SHOPS, OFFICE]) }, legs: [] }] });
  if (url.includes('staticmap')) return new Response('This API project is not authorized', { status: 403 }); // Maps Static API off: the road line is drawn
  if (url.includes('geocode')) return json({ status: 'OK', results: [{ formatted_address: '12 West Perumal Maistry Street, Madurai' }] });
  throw new Error(`unexpected call ${url}`);
});

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'rate-report-'));
  process.env.NODE_ENV = 'test';
  process.env.MONGODB_URI = mongod.getUri();
  process.env.JWT_ACCESS_SECRET = 'test-secret-test-secret-test-secret-123';
  process.env.STORAGE_TYPE = 'local';
  process.env.LOCAL_UPLOAD_PATH = root;
  process.env.GOOGLE_MAPS_API_KEY = 'test-key';
  process.env.ROUTING_URL = '';
  vi.stubGlobal('fetch', google);
  const db = await import('../src/config/db');
  disconnectDb = db.disconnectDb;
  await db.connectDb();
  expect(process.env.MONGODB_URI).toContain('127.0.0.1'); // never the real database
  const { User } = await import('../src/modules/users/user.model');
  const { hashPassword } = await import('../src/modules/auth/auth.service');
  const { Project } = await import('../src/modules/projects/project.model');
  const { Site } = await import('../src/modules/sites/site.model');
  app = (await import('../src/app')).createApp();
  for (const [key, role] of [['ADMIN', 'SUPER_ADMIN'], ['OPS', 'OPERATIONS'], ['BD', 'BD']] as const) {
    await User.create({ name: key === 'OPS' ? 'Divya Ops' : key, email: `${key.toLowerCase()}@t.com`, role, passwordHash: await hashPassword('Passw0rd!x') });
    tokens[key] = (await api().post('/api/v1/auth/login').send({ email: `${key.toLowerCase()}@t.com`, password: 'Passw0rd!x' })).body.data.accessToken;
  }
  const clientId = (await api().post('/api/v1/clients').set(as('BD')).send({ name: 'Report Client', code: 'RPT' })).body.data._id;
  const pr = await api().post('/api/v1/projects').set(as('BD')).send({ clientId, campaign: 'Rates', status: 'DRAFT', requirementType: 'SHOP_DETAILS', expectedShops: 12, startDate: '2027-01-01', targetDate: '2027-03-01', district: 'Madurai', contacts: [{ name: 'Suresh Kumar', email: 'suresh@client.example', phone: '9876543210' }] });
  projectId = pr.body.data._id;
  const ops = (await User.findOne({ email: 'ops@t.com' }).select('_id').lean())!;
  await Project.updateOne({ _id: projectId }, { originName: 'Madurai office', originLat: OFFICE[0], originLng: OFFICE[1], assignedTo: ops._id }); // Operations works on its own projects
  const made = await Site.insertMany(SHOPS.map(([lat, lng], i) => ({ project: projectId, siteCode: `RPT-${i + 1}`, seq: i + 1, scenario: 'MEASUREMENT_REQUIRED', shopName: `Murugan Stores ${i + 1}`, address1: `${i + 1} Main Road`, district: 'Madurai', lat, lng })));
  siteIds = made.map((s) => String(s._id));
  const reg = await api().post('/api/v1/vendors').set(as('OPS')).send({ type: 'ONE_MAN', typeName: 'One-man / Freelancer', name: 'G K Digital', mobile: '9876500042', zohoContactId: CONTACT, zohoVendorNo: '13142' });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  expect((await api().put('/api/v1/mail-settings/routing/VENDOR_RATE_APPROVAL').set(as('ADMIN')).send({ to: ['approver@t.com'], replyTo: 'inbox@t.com' })).status).toBe(200);
});
afterAll(async () => {
  vi.unstubAllGlobals();
  await disconnectDb();
  await mongod.stop();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('vendor rate report PDF', () => {
  it('says so when the vendor has no cost yet, and is refused to a role that cannot manage vendors', async () => {
    const none = await report({}, 'OPS', '555000000000099');
    expect(none.status).toBe(409);
    expect((await report({}, 'BD')).status).toBe(403);
  });

  it('from Vendor master: history up to the latest edit, kept on a report record, nothing else changed', async () => {
    expect((await price({ ratePerShop: 250, farRatePerShop: 340 })).body.data).toMatchObject({ ratePerShop: 250 });
    expect((await price({ ratePerShop: 251, farRatePerShop: 340 })).body.data).toMatchObject({ ratePerShop: 251 });
    const res = await report();
    expect(res.status, String(res.body)).toBe(200);
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(res.headers['content-disposition']).toMatch(/attachment; filename="Rate_Report_G_K_Digital_RR-[0-9A-F]{8}\.pdf"/);
    const text = await pdfText(res.body as Buffer);
    for (const s of ['Rate History & Analysis', 'G K Digital', 'In use now', '₹251', 'Company rate (set by Admin)', 'Revision history', 'Revision #1', '₹250 → ₹251', 'Initial amount', 'By Divya Ops']) expect(text).toContain(s);
    expect(text).not.toContain('waiting for approval');
    const { VendorRateReport } = await import('../src/modules/vendors/vendorRateReport.model');
    const row = (await VendorRateReport.findOne({ zohoContactId: CONTACT }).lean())!;
    expect(row.file).toMatchObject({ storage: 'local', mimeType: 'application/pdf' });
    expect(row.file.key).toMatch(/^Vendors\/G_K_Digital\/555000000000042\/Rate_Reports\//);
    expect(fs.readFileSync(path.join(root, row.file.key!)).equals(res.body as Buffer)).toBe(true);
  });

  it('a waiting amount shows as requested, the approved one stays in use; the project keeps the PDF with the route and links', async () => {
    const asked = await price({ ratePerShop: 350, farRatePerShop: 360 });
    expect(asked.status, JSON.stringify(asked.body)).toBe(200);
    expect(asked.body.data).toMatchObject({ ratePerShop: 251, pending: { ratePerShop: 350 } });
    const { VendorRateApproval } = await import('../src/modules/vendors/vendorRateApproval.model');
    const before = await VendorRateApproval.find({ zohoContactId: CONTACT }).lean();

    const res = await report({ project: { id: projectId, areaName: 'Madurai & Vadipatti', siteIds, routeSiteIds: siteIds, origin: { lat: OFFICE[0], lng: OFFICE[1], name: 'Madurai office' } } });
    expect(res.status, String(res.body)).toBe(200);
    const buffer = res.body as Buffer;
    const text = await pdfText(buffer);
    for (const s of ['Requested – waiting for approval', '₹350', '₹251 per shop stays in use until ₹350 is approved', 'Madurai & Vadipatti', 'In use now: 12 shops × ₹251', '₹3,012', 'If approved: 12 shops × ₹350', '₹4,200', '123.9 km, about 4 h 28 min', '12 West Perumal Maistry Street', 'Murugan Stores 1 – 1 Main Road', 'Murugan Stores 12', 'part 1 of 2', 'part 2 of 2', 'Approval requests (1)', 'Waiting for approval']) expect(text).toContain(s);

    // the links are real PDF links to Google Maps
    const raw = buffer.toString('latin1');
    expect(raw).toContain('https://www.google.com/maps/dir/9.925200,78.119800/');

    // approval is not touched, and the price in use is the same
    expect(await VendorRateApproval.find({ zohoContactId: CONTACT }).lean()).toEqual(before);
    const { Project } = await import('../src/modules/projects/project.model');
    const files = ((await Project.findById(projectId).select('files').lean())!.files ?? []) as unknown as { category: string; key: string; url?: string }[];
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ category: 'OPS_VENDOR_RATE_REPORT' });
    expect(files[0]!.key).toMatch(/^Operations\/Report_Client\/.+\/Vendor_Rate_Reports\//);
    expect(fs.readFileSync(path.join(root, files[0]!.key)).equals(buffer)).toBe(true);
  });

  it('with Spaces switched on, the PDF goes to Spaces as a private object even when the bucket default is public', async () => {
    const { SpacesStorage, setStorageForTests } = await import('../src/modules/files/storage');
    const sent: { Key?: string; ACL?: string }[] = [];
    setStorageForTests(new SpacesStorage({ bucket: 'b', prefix: 'signage', acl: 'public-read', baseUrl: 'https://b.example', client: { send: async (c: { input: { Key?: string; ACL?: string } }) => { sent.push(c.input); return {}; } } } as never));
    try {
      expect((await report()).status).toBe(200);
      expect(sent).toHaveLength(1);
      expect(sent[0]!.ACL).toBe('private');
      expect(sent[0]!.Key).toMatch(/^signage\/Vendors\/G_K_Digital\/.+\.pdf$/);
    } finally {
      setStorageForTests(undefined as never);
    }
  });

  it('deleting the project erases its report file', async () => {
    const { Project } = await import('../src/modules/projects/project.model');
    const key = ((await Project.findById(projectId).select('files').lean())!.files as unknown as { key: string }[])[0]!.key;
    expect(fs.existsSync(path.join(root, key))).toBe(true);
    const del = await api().delete(`/api/v1/projects/${projectId}`).set(as('ADMIN'));
    expect(del.status, JSON.stringify(del.body)).toBe(200);
    expect(fs.existsSync(path.join(root, key))).toBe(false);
  });
});
