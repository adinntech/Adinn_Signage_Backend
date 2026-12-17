import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import type { Express } from 'express';
import { fieldDays } from '../src/modules/recce-cost/recceCost.calc';
import { DEFAULT_RATES as COST_RATES, calculateLeg, estimateFieldTrip } from '../src/modules/costing/costing.calc';

const W = { workStart: '06:00', workEnd: '18:00', minutesPerShop: 90, avgSpeedKmph: 40 };

describe('field days: 6 am to 6 pm, 90 minutes per shop (pure)', () => {
  it('a full day holds 8 shops', () => {
    expect(fieldDays(1, 0, W).shopsPerFullDay).toBe(8);
  });
  it('a near area (10 km) returns the same day: 7 shops fit once the drive is taken off, 8 need a second day', () => {
    expect(fieldDays(7, 10, W)).toMatchObject({ days: 1, nights: 0, stay: false, perDay: [7] });
    expect(fieldDays(8, 10, W)).toMatchObject({ days: 2, nights: 1, stay: true, perDay: [7, 1] });
  });
  it('a far area (200 km, 5 h each way): one shop can be done and returned the same day, two shops need a night', () => {
    expect(fieldDays(1, 200, W)).toMatchObject({ days: 1, nights: 0 });
    expect(fieldDays(2, 200, W)).toMatchObject({ days: 2, nights: 1, stay: true, perDay: [2, 0] });
  });
  it('20 shops near the start: 7 + 8 + 5 over three days, two nights', () => {
    expect(fieldDays(20, 10, W)).toMatchObject({ days: 3, nights: 2, perDay: [7, 8, 5] });
  });
  it('"accommodation needed" turns a one-day plan into one night and two days', () => {
    expect(fieldDays(3, 10, W)).toMatchObject({ days: 1, nights: 0 });
    expect(fieldDays(3, 10, W, { stay: true })).toMatchObject({ days: 2, nights: 1 });
  });
  it('the trip runs from the work start on day 1 to the work end on the last day', () => {
    const t = estimateFieldTrip(20, 10, undefined, '2026-12-14', W);
    expect(t.tripStart).toBe('2026-12-14T06:00');
    expect(t.tripEnd).toBe('2026-12-16T18:00');
    expect(t.days).toBe(3);
  });
});

describe('bike rule on the FIRST shop, stay needs a night, edited stay shows the original (pure)', () => {
  const food = { foodAmount: 300, foodMeals: 3, stayRate: 800, stayCap: 4000 };
  it('first shop 160 km away: bus is suggested even if the area centre is 100 km away', () => {
    const r = calculateLeg({ shops: 4, distanceKm: 100, firstShopKm: 160, tripStart: '2026-12-14T06:00', tripEnd: '2026-12-14T18:00', ...food }, COST_RATES);
    expect(r.inHouse.transport).toBe('BUS');
    expect(r.reasons.join(' ')).toMatch(/bike is not allowed because the first shop is 160 km/);
    expect(r.inHouse.fuel).toBe(0);
    expect(r.inHouse.local).toBe(r.inHouse.routeKm * 1); // a one-day bus trip: public transport charges at Rs 1 a km only (the Rs 250 a day / Rs 150 a trip are for a trip with a night away)
    expect(r.inHouse.lines.find((l) => l.key === 'bus')).toBeUndefined(); // no ticket fare, only public transport charges per km
  });
  it('first shop 120 km away but the centre is 200 km: bike stays allowed', () => {
    const r = calculateLeg({ shops: 4, distanceKm: 200, firstShopKm: 120, tripStart: '2026-12-14T06:00', tripEnd: '2026-12-14T18:00', ...food }, COST_RATES);
    expect(r.inHouse.transport).toBe('BIKE');
  });
  it('the person can still choose bike, with a reason', () => {
    const base = { shops: 4, distanceKm: 100, firstShopKm: 160, tripStart: '2026-12-14T06:00', tripEnd: '2026-12-14T18:00', transport: 'BIKE' as const, ...food };
    expect(calculateLeg(base, COST_RATES).missing.join(' ')).toMatch(/reason for going by bike/);
    expect(calculateLeg({ ...base, transportReason: 'Dealer needs a bike visit' }, COST_RATES).missing).toEqual([]);
  });
  it('stay without a night is refused; with a night: nights x rate, food for two days', () => {
    const one = calculateLeg({ shops: 5, distanceKm: 10, stayOverride: true, stayReason: 'Late dealers', tripStart: '2026-12-14T06:00', tripEnd: '2026-12-14T18:00', ...food }, COST_RATES);
    expect(one.missing.join(' ')).toMatch(/at least one night/);
    const two = calculateLeg({ shops: 5, distanceKm: 10, stayOverride: true, stayReason: 'Late dealers', tripStart: '2026-12-14T06:00', tripEnd: '2026-12-15T18:00', foodAmount: 600, foodMeals: 6, stayRate: 800, stayCap: 4000 }, COST_RATES);
    expect(two.missing).toEqual([]);
    expect(two.inHouse).toMatchObject({ nights: 1, stay: 800, stayAuto: 800, food: 600 });
  });
  it('an edited stay amount keeps the rule amount beside it', () => {
    const r = calculateLeg({ shops: 5, distanceKm: 10, stayOverride: true, stayAmountOverride: 1000, stayReason: 'Hotel is costly here', tripStart: '2026-12-14T06:00', tripEnd: '2026-12-16T18:00', ...food }, COST_RATES);
    expect(r.inHouse).toMatchObject({ nights: 2, stay: 1000, stayAuto: 1600 });
  });
});

let mongod: MongoMemoryServer;
let app: Express;
let disconnectDb: () => Promise<unknown>;
const tokens: Record<string, string> = {};
const as = (r: string) => ({ Authorization: `Bearer ${tokens[r]}` });
const api = () => request(app);
let projectId = '';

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
  app = (await import('../src/app')).createApp();
  for (const [key, role] of [['BD', 'BD'], ['ADMIN', 'SUPER_ADMIN'], ['FIN', 'FINANCE']] as const) {
    await User.create({ name: key, email: `${key.toLowerCase()}@t.com`, role, passwordHash: await hashPassword('Passw0rd!x') });
    tokens[key] = (await api().post('/api/v1/auth/login').send({ email: `${key.toLowerCase()}@t.com`, password: 'Passw0rd!x' })).body.data.accessToken;
  }
  const clientId = (await api().post('/api/v1/clients').set(as('BD')).send({ name: 'Engine Client', code: 'ENG' })).body.data._id;
  const pr = await api().post('/api/v1/projects').set(as('BD')).send({ clientId, campaign: 'Engine', status: 'DRAFT', requirementType: 'SHOP_DETAILS', expectedShops: 20, startDate: '2026-11-01', targetDate: '2026-12-01', district: 'Madurai', contacts: [{ name: 'Suresh Kumar', email: 'suresh@client.example', phone: '9876543210' }] });
  projectId = pr.body.data._id;
  await Project.updateOne({ _id: projectId }, { originName: 'Madurai office', originLat: 9.9252, originLng: 78.1198 });
  // 20 shops around Madurai (inside one cluster).
  await Site.insertMany(Array.from({ length: 20 }, (_, i) => ({ project: projectId, siteCode: `ENG-${i + 1}`, seq: i + 1, scenario: 'MEASUREMENT_REQUIRED', shopName: `Shop ${i + 1}`, address1: '1 Main Road', opsApproval: 'APPROVED', district: 'Madurai', lat: 9.93 + i * 0.001, lng: 78.12 + i * 0.001 })));
});
afterAll(async () => {
  await disconnectDb();
  await mongod.stop();
});

const suggest = (body: object) => api().post(`/api/v1/projects/${projectId}/cost/suggest`).set(as('ADMIN')).send(body);
const rates = (over: object = {}) => api().post('/api/v1/recce-cost/rates').set(as('FIN')).send({
  effectiveFrom: '2026-01-01T00:00:00+05:30', kmRate: 3, breakfast: { from: '07:00', to: '10:00', amount: 100 }, lunch: { from: '14:00', to: '16:00', amount: 100 }, dinner: { from: '20:00', to: '22:00', amount: 100 },
  dailyFoodMax: 300, mealMinOverlapMinutes: 60, stayDistanceKm: 200, stayDurationHours: 6, stayPerNight: 800, stayMaxAmount: 4000, receiptRequiredAbove: 100, adminApprovalAbove: 5000, maxTripKm: 1000, reason: 'Recce engine timing', ...over,
});

describe('Recce engine through the API', () => {
  it('Admin validation: the working day must hold one shop; bad time; speed too low', async () => {
    expect((await rates({ workStart: '10:00', workEnd: '10:30' })).status).toBe(422);
    expect((await rates({ workStart: '6am' })).status).toBe(422);
    expect((await rates({ avgSpeedKmph: 1 })).status).toBe(422);
    expect((await rates({ minutesPerShop: 5 })).status).toBe(422);
  });

  it('before any Recce cost version, the earlier estimate is kept (no field plan)', async () => {
    const r = await suggest({});
    expect(r.status).toBe(200);
    expect(r.body.data.proposals[0].fieldPlan).toBeNull();
  });

  it('the accommodation switch: switching it on adds the night and the stay row, and "Use this plan" keeps it', async () => {
    const base = (await suggest({})).body.data.proposals[0];
    expect(base.stayForced).toBe(false);
    const on = (await suggest({ stayAreas: { [base.key]: true } })).body.data.proposals[0];
    expect(on.stayForced).toBe(true);
    expect(on.fieldPlan.stay).toBe(true);
    expect(on.inHouse.nights).toBeGreaterThanOrEqual(1);
    const stayRow = on.inHouse.lines.find((l: { key: string }) => l.key === 'stay');
    expect(stayRow.amount).toBeGreaterThan(0);
    expect(stayRow.how).toMatch(/night/);
    expect(on.inHouse.lines.reduce((a: number, l: { amount: number }) => a + l.amount, 0)).toBeCloseTo(on.inHouse.total, 1);
    expect((await suggest({ stayAreas: { [base.key]: true }, apply: true })).status).toBe(200);
    const saved = (await api().get(`/api/v1/projects/${projectId}/cost`).set(as('ADMIN'))).body.data.plan.legs[0];
    expect(saved.stayOverride).toBe(true);
    expect(saved.calc.inHouse.nights).toBeGreaterThanOrEqual(1);
    expect(saved.calc.inHouse.lines.some((l: { key: string }) => l.key === 'stay')).toBe(true);
  });

  it('with the saved timing, 20 shops are planned as 7 + 8 + 5 over 3 days with 2 nights', async () => {
    const v = await rates({ workStart: '06:00', workEnd: '18:00', minutesPerShop: 90, foodMode: 'DAILY_FLAT', foodFlatPerDay: 300 });
    expect(v.status).toBe(201);
    const r = await suggest({ schedule: { start: '2026-12-14T06:00', end: '2026-12-20T18:00' } });
    expect(r.status).toBe(200);
    const p = r.body.data.proposals[0];
    expect(p.fieldPlan).toMatchObject({ minutesPerShop: 90, workStart: '06:00', workEnd: '18:00', shopsPerFullDay: 8 });
    expect(p.fieldPlan.perDay.reduce((a: number, b: number) => a + b, 0)).toBe(20);
    expect(p.inHouse.days).toBe(p.fieldPlan.days);
    expect(p.inHouse.nights).toBe(p.fieldPlan.days - 1);
    expect(p.inHouse.food).toBe(300 * p.inHouse.days); // food 3 times a day = Rs 300 a day
    expect(p.firstKm).toBeGreaterThan(0);
  });

  it('local bus and auto cost follow the Admin value when the trip goes by bus', async () => {
    expect((await rates({ effectiveFrom: '2026-02-01T00:00:00+05:30', localBusPerDay: 400, busHomeLocalPerTrip: 200, reason: 'Local travel costs more now' })).status).toBe(201);
    const cur = (await api().get('/api/v1/recce-cost/rates').set(as('ADMIN'))).body.data.rates;
    expect(cur).toMatchObject({ localBusPerDay: 400, busHomeLocalPerTrip: 200, workStart: '06:00', minutesPerShop: 90 });
  });
});

describe('far vendor price follows the vendor own distance to the shops', () => {
  it('only a vendor based more than 150 km from the shops gets the far price; an unknown place never does; a saved choice keeps it', async () => {
    const { Vendor } = await import('../src/modules/vendors/vendor.model');
    const mk = (n: number, name: string, district: string, at: { lat: number; lng: number } | null) => ({ code: `VND-F${n}`, name, nameKey: name.toLowerCase(), type: 'ORGANIZATION', zohoContactId: `z-far-${n}`, mobile: `90000099${n}0`.slice(0, 10), district, skills: [], ratePerShop: 300, farRatePerShop: 450, status: 'ACTIVE', ...(at ?? {}) });
    await Vendor.insertMany([
      mk(1, 'Dindigul Crew', 'Dindigul', { lat: 10.36, lng: 77.98 }), // about 70 km from the shops
      mk(2, 'Chennai Crew', 'Chennai', { lat: 13.08, lng: 80.27 }), // far
      mk(3, 'Unplaced Crew', 'Nowhere', null), // place unknown: the start point must not decide
    ]);
    const p = (await suggest({})).body.data.proposals[0];
    const by = Object.fromEntries(p.vendors.map((v: { name: string }) => [v.name, v]));
    // Without the "Travelling cost" switch nobody gets the far price, even a vendor that really is far.
    expect(by['Dindigul Crew']).toMatchObject({ far: false, farAvailable: false, perShopRate: 300 });
    expect(by['Chennai Crew']).toMatchObject({ far: false, farAvailable: true, perShopRate: 300 });
    expect(by['Chennai Crew'].awayKm).toBeGreaterThan(150);
    expect(by['Unplaced Crew']).toMatchObject({ far: false, farAvailable: false, perShopRate: 300 });
    // Switched on for the area: only the far vendor changes.
    const on = (await suggest({ farAreas: { [p.key]: true } })).body.data.proposals[0];
    const byOn = Object.fromEntries(on.vendors.map((v: { name: string }) => [v.name, v]));
    expect(on.farOn).toBe(true);
    expect(byOn['Chennai Crew']).toMatchObject({ far: true, perShopRate: 450 });
    expect(byOn['Dindigul Crew']).toMatchObject({ far: false, perShopRate: 300 });
    expect(byOn['Unplaced Crew']).toMatchObject({ far: false, perShopRate: 300 });
    const chennai = await Vendor.findOne({ code: 'VND-F2' }).lean();
    expect((await suggest({ apply: true, overrides: { [p.key]: String(chennai!._id) }, farAreas: { [p.key]: true }, stayAreas: { [p.key]: true } })).status).toBe(200);
    const plan = () => api().get(`/api/v1/projects/${projectId}/cost`).set(as('ADMIN'));
    let leg = (await plan()).body.data.plan.legs[0];
    expect(leg.vendorKm).toBeGreaterThan(150);
    expect(leg.farPrice).toBe(true);
    expect(leg.calc.vendor.far).toBe(true);
    expect(leg.calc.vendor.perShopRate).toBe(450);
    // The history keeps what the person changed against the engine: accommodation, travelling cost and the vendor.
    const history = JSON.stringify((await api().get(`/api/v1/projects/${projectId}/cost/history`).set(as('ADMIN'))).body.data);
    expect(history).toMatch(/Accommodation/);
    expect(history).toMatch(/Travelling cost \(far price\)/);
    // Switching it off later is a recorded change and brings the normal price back.
    expect((await api().put(`/api/v1/projects/${projectId}/cost/legs/${leg.key}/far-price`).set(as('ADMIN')).send({ on: false })).status).toBe(422); // a reason is mandatory
    const off = await api().put(`/api/v1/projects/${projectId}/cost/legs/${leg.key}/far-price`).set(as('ADMIN')).send({ on: false, reason: 'Vendor agreed the normal price' });
    expect(off.status).toBe(200);
    leg = (await plan()).body.data.plan.legs[0];
    expect(leg).toMatchObject({ farPrice: false });
    expect(leg.calc.vendor).toMatchObject({ far: false, farAvailable: true, perShopRate: 300 });
    expect(JSON.stringify((await api().get(`/api/v1/projects/${projectId}/cost/history`).set(as('ADMIN'))).body.data)).toMatch(/Vendor agreed the normal price/);
  });
});
