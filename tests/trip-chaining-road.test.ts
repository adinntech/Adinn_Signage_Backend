import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import type { Express } from 'express';


import { roadKm as straightKm } from '../src/modules/allocation/allocation.geo';
vi.mock('../src/modules/allocation/allocation.maps', async (orig) => ({
  ...(await orig<object>()),
  roadTripResult: async (points: { lat: number; lng: number }[], opts: { end?: { lat: number; lng: number } } = {}) => {
    const all = [...points, opts.end ?? points[0]!];
    const legs = all.slice(1).map((to, i) => ({ km: Math.round(straightKm(all[i]!, to) * 0.93 * 10) / 10, minutes: 60, from: all[i], to }));
    return { trip: { order: [], km: Math.round(legs.reduce((a, l) => a + l.km, 0) * 10) / 10, minutes: legs.length * 60, path: all.map((p) => [p.lat, p.lng] as [number, number]), legs, source: 'GOOGLE', mode: 'TWO_WHEELER' }, issue: null };
  },
}));

/**
 * The planner judges a shared trip on ROAD km (Google), like every area on its own. Real case, 2026-12-16 (project 89454355): start point Branch
 * Office, Madurai; Ariyalur 1 (2 shops), Ariyalur 2 (1 shop), Perambalur (2 shops); one vendor at ₹260 a shop. By the straight-line estimate the run
 * Perambalur + Ariyalur 2 is 462 km and 16.1 hours on duty, a little over the 16 hour limit, so it needed a night (₹2,012) and was never made; by road
 * it is about 430 km and fits one day (about ₹730 against ₹780 of the vendor). The map service is faked here: roads are 7 % shorter than the estimate.
 */
const FACTORY = { lat: 9.9948625, lng: 78.0393906 };
const ARIYALUR_1 = [{ lat: 11.269592, lng: 79.3865526 }, { lat: 11.3124738, lng: 79.4393068 }];
const ARIYALUR_2 = [{ lat: 11.1403677, lng: 79.07445 }];
const PERAMBALUR = [{ lat: 11.0529147, lng: 78.8808043 }, { lat: 11.235199, lng: 78.8645232 }];
let mongod: MongoMemoryServer;
let app: Express;
let disconnectDb: () => Promise<unknown>;
let root: string;
const tokens: Record<string, string> = {};
const as = (r: string) => ({ Authorization: `Bearer ${tokens[r]}` });
const api = () => request(app);
let clientId = '';
const contact = { name: 'Suresh Kumar', email: 'suresh@client.example', phone: '9876543210' };

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'signage-trip-'));
  process.env.NODE_ENV = 'test'; 
  process.env.MONGODB_URI = mongod.getUri();
  process.env.JWT_ACCESS_SECRET = 'test-secret-test-secret-test-secret-123';
  process.env.STORAGE_TYPE = 'local';
  process.env.LOCAL_UPLOAD_PATH = root;
  process.env.ROUTING_URL = '';
  process.env.GEOCODER_URL = '';
  const db = await import('../src/config/db');
  disconnectDb = db.disconnectDb;
  await db.connectDb();
  const { User } = await import('../src/modules/users/user.model');
  const { hashPassword } = await import('../src/modules/auth/auth.service');
  app = (await import('../src/app')).createApp();
  for (const [key, role] of [['BD', 'BD'], ['OPS', 'OPERATIONS'], ['FIN', 'FINANCE'], ['ADMIN', 'SUPER_ADMIN']] as const) {
    await User.create({ name: key, email: `${key.toLowerCase()}@t.com`, role, passwordHash: await hashPassword('Passw0rd!x') });
    tokens[key] = (await api().post('/api/v1/auth/login').send({ email: `${key.toLowerCase()}@t.com`, password: 'Passw0rd!x' })).body.data.accessToken;
  }
  clientId = (await api().post('/api/v1/clients').set(as('BD')).send({ name: 'Trip Client', code: 'TRP' })).body.data._id;
  const rates = await api().post('/api/v1/recce-cost/rates').set(as('FIN')).send({
    effectiveFrom: '2026-01-01T00:00:00+05:30', kmRate: 3, breakfast: { from: '07:00', to: '10:00', amount: 100 }, lunch: { from: '14:00', to: '16:00', amount: 100 }, dinner: { from: '20:00', to: '22:00', amount: 100 },
    dailyFoodMax: 300, mealMinOverlapMinutes: 60, stayDistanceKm: 200, stayDurationHours: 6, stayPerNight: 400, stayMaxAmount: 4000, receiptRequiredAbove: 100, adminApprovalAbove: 5000, maxTripKm: 1000, reason: 'Trip chaining rates',
  });
  expect(rates.status).toBe(201);
}, 120_000);
afterAll(async () => {
  await disconnectDb();
  await mongod.stop();
  fs.rmSync(root, { recursive: true, force: true });
});

const BRANCH = { lat: 9.925042949838726, lng: 78.09584075953354 };
describe('a shared trip is judged on road km (Branch Office case)', () => {
  let projectId = '';
  const suggest = (body: object = {}) => api().post('/api/v1/projects/' + projectId + '/cost/suggest').set(as('ADMIN')).send({ schedule: { start: '2026-11-18T06:00', end: '2026-11-19T18:00' }, ...body });
  type P = { key: string; name: string; shops: number; routeKm: number; trip: null | { key: string; number: number; routeKm: number; shops: number; tripCost: number; separateCost: number; saving: number; areas: { name: string; soloKm: number }[] }; inHouse: { total: number; nights: number }; recommended: { channel: string; total: number }; vendors: { total: number }[]; reasons: string[] };
  const props = (r: { body: { data: { proposals: P[] } } }) => r.body.data.proposals;
  beforeAll(async () => {
    const { Project } = await import('../src/modules/projects/project.model');
    const { Site } = await import('../src/modules/sites/site.model');
    const { Vendor } = await import('../src/modules/vendors/vendor.model');
    projectId = (await api().post('/api/v1/projects').set(as('BD')).send({ clientId, campaign: 'Kannan recce', status: 'DRAFT', requirementType: 'SHOP_DETAILS', expectedShops: 5, startDate: '2026-11-01', targetDate: '2026-12-01', district: 'Ariyalur', contacts: [contact] })).body.data._id;
    await Project.updateOne({ _id: projectId }, { originName: 'Branch Office', originLat: BRANCH.lat, originLng: BRANCH.lng });
    const shops = [...ARIYALUR_1.map((p) => ['Ariyalur', p]), ...ARIYALUR_2.map((p) => ['Ariyalur', p]), ...PERAMBALUR.map((p) => ['Perambalur', p])] as [string, { lat: number; lng: number }][];
    await Site.insertMany(shops.map(([district, p], i) => ({ project: projectId, siteCode: 'K-' + (i + 1), seq: i + 1, scenario: 'MEASUREMENT_REQUIRED', shopName: district + ' shop ' + (i + 1), address1: '1 Main Road', opsApproval: 'APPROVED', district, lat: p.lat, lng: p.lng })));
    await Vendor.create({ code: 'VND-PRN', name: 'PRANATHI ENTERPRISES', nameKey: 'pranathi enterprises', type: 'ORGANIZATION', zohoContactId: 'z-PRN', mobile: '9000000412', district: 'Madurai', lat: 9.93, lng: 78.12, skills: [], ratePerShop: 260, farRatePerShop: 350, status: 'ACTIVE', availability: 'AVAILABLE' });
  });

  it('Perambalur + Ariyalur 2 are one in-house day trip that costs less than the vendor for those 3 shops; Ariyalur 1 stays with the vendor', async () => {
    const r = await suggest();
    expect(r.status, JSON.stringify(r.body).slice(0, 300)).toBe(200);
    const list = props(r);
    const run = list.filter((p) => p.trip);
    expect(run.map((p) => p.name.split(' ')[0]).sort()).toEqual(['Ariyalur', 'Perambalur']);
    expect(run.map((p) => p.shops).sort()).toEqual([1, 2]);
    const trip = run[0]!.trip!;
    expect(trip.shops).toBe(3);
    expect(trip.routeKm).toBeGreaterThan(400);
    expect(trip.routeKm).toBeLessThan(445); // by road, not the 462 km estimate
    expect(run.every((p) => p.inHouse.nights === 0 && p.recommended.channel === 'IN_HOUSE')).toBe(true); // a day trip, no night
    expect(trip.tripCost).toBeLessThan(780); // the vendor for the same 3 shops (₹260 each)
    expect(trip.separateCost).toBe(780);
    expect(trip.saving).toBeGreaterThan(20);
    // the other Ariyalur area (2 shops) keeps its vendor
    const rest = list.filter((p) => !p.trip);
    expect(rest).toHaveLength(1);
    expect(rest[0]!.recommended).toMatchObject({ channel: 'VENDOR', total: 520 });
    // the whole plan is cheaper than every shop with the vendor (₹1,300)
    expect(r.body.data.totals.suggested).toBeLessThan(1300);
    expect(r.body.data.totals.trips).toBe(1);
  });

  it('each area of the trip says what it would cost on its own round trip, by road', async () => {
    const run = props(await suggest()).filter((p) => p.trip);
    const areas = run[0]!.trip!.areas;
    expect(areas.map((a) => a.name.split(' ')[0])).toEqual(['Perambalur', 'Ariyalur']);
    for (const a of areas) expect(a.soloKm).toBeGreaterThan(370);
    expect(areas.every((a) => a.soloKm < 420)).toBe(true); // road km (7 % under the 425 and 431 km estimates)
  });

  it('when Operations gives Ariyalur 2 to the vendor by hand, there is no trip (their pick stands)', async () => {
    const list = props(await suggest());
    const a2 = list.find((p) => p.shops === 1)!;
    const vendorId = (await (await import('../src/modules/vendors/vendor.model')).Vendor.findOne({ code: 'VND-PRN' }).lean())!._id;
    const r = props(await suggest({ overrides: { [a2.key]: String(vendorId) } }));
    expect(r.every((p) => p.trip === null)).toBe(true);
  });
});
