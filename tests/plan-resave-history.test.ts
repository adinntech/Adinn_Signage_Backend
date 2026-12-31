import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import type { Express } from 'express';

/**
 * Pre-setup: "Use this plan" saved, Next, Back, change something, "Use this plan" again.
 * Every save is one history row; a save over an earlier plan says what it changed (dates, cost, who does an area, shops).
 */
let mongod: MongoMemoryServer;
let app: Express;
let disconnectDb: () => Promise<unknown>;
const tokens: Record<string, string> = {};
const as = (r: string) => ({ Authorization: `Bearer ${tokens[r]}` });
const api = () => request(app);
let projectId = '';

type Row = { action: string; reason: string; changes: { field: string; oldValue: unknown; newValue: unknown }[] };
const suggest = (body: Record<string, unknown>) => api().post(`/api/v1/projects/${projectId}/cost/suggest`).set(as('ADMIN')).send(body);
const applyRows = async () => ((await api().get(`/api/v1/projects/${projectId}/cost/history`).set(as('ADMIN'))).body.data as Row[]).filter((r) => r.action === 'COST_SUGGEST_APPLY');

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
  const { Project } = await import('../src/modules/projects/project.model');
  const { Site } = await import('../src/modules/sites/site.model');
  const { Vendor } = await import('../src/modules/vendors/vendor.model');
  app = (await import('../src/app')).createApp();
  for (const [key, role] of [['BD', 'BD'], ['ADMIN', 'SUPER_ADMIN']] as const) {
    await User.create({ name: key, email: `${key.toLowerCase()}@t.com`, role, passwordHash: await hashPassword('Passw0rd!x') });
    tokens[key] = (await api().post('/api/v1/auth/login').send({ email: `${key.toLowerCase()}@t.com`, password: 'Passw0rd!x' })).body.data.accessToken;
  }
  const clientId = (await api().post('/api/v1/clients').set(as('BD')).send({ name: 'Resave Client', code: 'RSV' })).body.data._id;
  const pr = await api().post('/api/v1/projects').set(as('BD')).send({ clientId, campaign: 'Resave', status: 'DRAFT', requirementType: 'SHOP_DETAILS', expectedShops: 20, startDate: '2026-11-01', targetDate: '2027-02-01', district: 'Madurai', contacts: [{ name: 'Suresh Kumar', email: 'suresh@client.example', phone: '9876543210' }] });
  projectId = pr.body.data._id;
  await Project.updateOne({ _id: projectId }, { originName: 'Madurai office', originLat: 9.9252, originLng: 78.1198 });
  const shops = (district: string, n: number, lat: number, lng: number, from: number) =>
    Array.from({ length: n }, (_, i) => ({ project: projectId, siteCode: `RSV-${district}-${from + i}`, seq: from + i, scenario: 'MEASUREMENT_REQUIRED', shopName: `${district} shop ${i + 1}`, address1: '1 Main Road', opsApproval: 'APPROVED', district, lat: lat + i * 0.001, lng: lng + i * 0.001 }));
  await Site.insertMany([...shops('Madurai', 10, 9.93, 78.12, 1), ...shops('Coimbatore', 10, 11.0168, 76.9558, 100)]);
  await Vendor.insertMany([
    { code: 'VND-R1', name: 'Kovai Budget Crew', nameKey: 'kovai budget crew', type: 'ORGANIZATION', mobile: '9000000202', district: 'Tiruppur', serviceAreas: ['Coimbatore'], skills: ['Photos'], ratePerShop: 220, farRatePerShop: 250, status: 'ACTIVE', zohoContactId: 'z-VND-R1' },
  ]);
});
afterAll(async () => {
  await disconnectDb();
  await mongod.stop();
});

describe('saving the plan again from Pre-setup', () => {
  it('the first save is one history row with no "changed" lines; a save over it says what changed', async () => {
    expect((await suggest({ apply: true })).status).toBe(200);
    const first = await applyRows();
    expect(first).toHaveLength(1);
    expect(first[0]!.reason).not.toMatch(/Plan saved again/);
    expect(first[0]!.changes.some((c) => c.field === 'Recce dates' || c.field === 'Plan cost')).toBe(false);

    // Back from Allocate: Operations sets the recce dates and saves again.
    const schedule = { start: '2027-01-05T06:00', end: '2027-01-12T18:00' };
    expect((await suggest({ apply: true, schedule })).status).toBe(200);
    const second = await applyRows();
    expect(second).toHaveLength(2);
    const row = second[0]!; // newest first
    expect(row.reason).toMatch(/^Plan saved again\./);
    const dates = row.changes.find((c) => c.field === 'Recce dates');
    expect(dates).toMatchObject({ oldValue: 'Not set', newValue: '2027-01-05 06:00 to 2027-01-12 18:00' });
  });

  it('changing who does the recce lists the area that moved and the cost before and after', async () => {
    const schedule = { start: '2027-01-05T06:00', end: '2027-01-12T18:00' };
    const before = ((await api().get(`/api/v1/projects/${projectId}/cost`).set(as('ADMIN'))).body.data.totals.chosenTotal) as number;
    expect((await suggest({ apply: true, schedule, mode: 'IN_HOUSE' })).status).toBe(200);
    const row = (await applyRows())[0]!;
    expect(row.reason).toMatch(/^Plan saved again\./);
    const who = row.changes.filter((c) => c.field.endsWith(': Who does it'));
    expect(who.length).toBeGreaterThan(0);
    expect(who.every((c) => c.newValue === 'In-house team')).toBe(true);
    const after = ((await api().get(`/api/v1/projects/${projectId}/cost`).set(as('ADMIN'))).body.data.totals.chosenTotal) as number;
    const cost = row.changes.find((c) => c.field === 'Plan cost');
    if (Math.abs(before - after) > 0.005) expect(cost).toBeTruthy();
    else expect(cost).toBeUndefined();
  });

  it('saving the very same plan again adds a row but no change lines', async () => {
    const schedule = { start: '2027-01-05T06:00', end: '2027-01-12T18:00' };
    const n = (await applyRows()).length;
    expect((await suggest({ apply: true, schedule, mode: 'IN_HOUSE' })).status).toBe(200);
    const rows = await applyRows();
    expect(rows).toHaveLength(n + 1);
    expect(rows[0]!.changes.filter((c) => c.field === 'Plan cost' || c.field === 'Recce dates' || c.field.endsWith(': Who does it') || c.field.endsWith(': Shops'))).toEqual([]);
    // the "engine suggestion" lines belong to the first save only: a re-save lists what differs from the saved plan, nothing else
    expect(rows[0]!.changes).toEqual([]);
    expect(rows[0]!.reason).toMatch(/shops in-house, 0 to vendors.*plan cost ₹/);
  });
});

describe('changing a vendor price from the route card', () => {
  const rate = async (body: Record<string, unknown>, who = 'ADMIN') => {
    const { Vendor } = await import('../src/modules/vendors/vendor.model');
    const v = await Vendor.findOne({ code: 'VND-R1' }).lean();
    return api().put(`/api/v1/projects/${projectId}/cost/vendor-rate`).set(as(who)).send({ vendorId: String(v!._id), areaName: 'Coimbatore', farRatePerShop: 250, ...body });
  };
  const history = async () => ((await api().get(`/api/v1/projects/${projectId}/cost/history`).set(as('ADMIN'))).body.data as (Row & { at: string; user?: { name: string } })[]).filter((r) => r.action === 'PLAN_VENDOR_RATE');
  const vendorNow = async () => (await (await import('../src/modules/vendors/vendor.model')).Vendor.findOne({ code: 'VND-R1' }).lean())!;

  it('saves the new price in Vendor master and writes who, when, old and new to the planning history', async () => {
    const r = await rate({ ratePerShop: 200 });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect((await vendorNow()).ratePerShop).toBe(200);
    const [row] = await history();
    expect(row!.changes).toEqual([{ field: 'Coimbatore: Kovai Budget Crew price per shop', oldValue: '₹220', newValue: '₹200' }]);
    expect(row!.user?.name).toBe('ADMIN');
    expect(Number.isNaN(Date.parse(row!.at))).toBe(false);
    // the engine works with the new price straight away
    const s = await suggest({ apply: false });
    const offered = (s.body.data.proposals as { name: string; vendors: { name: string; perShopRate: number }[] }[]).flatMap((p) => p.vendors).filter((v) => v.name === 'Kovai Budget Crew');
    expect(offered.length).toBeGreaterThan(0);
    expect(offered.every((v) => v.perShopRate === 200)).toBe(true);
  });

  it('a price above the company rate waits for approval: the old price stays and the history says so', async () => {
    const route = await api().put('/api/v1/mail-settings/routing/VENDOR_RATE_APPROVAL').set(as('ADMIN')).send({ to: ['boss@t.com'], cc: [] });
    expect(route.status, JSON.stringify(route.body)).toBe(200);
    const r = await rate({ ratePerShop: 5000, farRatePerShop: 6000 });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data.pending).toBeTruthy();
    expect((await vendorNow()).ratePerShop).toBe(200);
    const [row] = await history();
    expect(row!.reason).toMatch(/sent for approval/);
    expect(row!.changes[0]).toMatchObject({ oldValue: '₹200', newValue: '₹5000 (waiting for approval)' });
  });

  it('is refused without Vendor master permission or with a bad amount', async () => {
    expect((await rate({ ratePerShop: 100 }, 'BD')).status).toBe(403);
    expect((await rate({ ratePerShop: -1 })).status).toBe(422);
    expect((await vendorNow()).ratePerShop).toBe(200);
  });
});
