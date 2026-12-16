import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import type { Express } from 'express';
import { DEFAULT_RATES as R, fieldDays, foodSuggestion } from '../src/modules/recce-cost/recceCost.calc';
import { DEFAULT_RATES as C, calculateLeg, estimateFieldTrip, suggestTransport } from '../src/modules/costing/costing.calc';

/**
 * The real case (2026-11-18 / 19): an in-house person from Madurai did Perambalur on one day and Ariyalur on the next, each a bus
 * trip back home the same day, and claimed Rs 1,630 (transport 1,030 + food 600). The engine used to plan two days and a night for
 * each area (Rs 3,620). A bus trip that fits one day within the duty hours is now a day trip: no stay, no local-travel add-ons.
 */
const live = { ...R, stayPerNight: 400 }; // Admin night rate 400
const wall = (s: string) => new Date(`${s}:00+05:30`);
const extras = (start: string, end: string) => {
  const f = foodSuggestion(wall(start), wall(end), live);
  return { foodAmount: f.suggested, foodMeals: f.days.length, stayRate: live.stayPerNight, stayCap: live.stayMaxAmount };
};
/** Road km from Madurai are approximate (the real claim: Perambalur side about 420 km round trip, Ariyalur side about 500). */
const PERAMBALUR = { shops: 2, dist: 205, first: 200, route: 420 };
const ARIYALUR = { shops: 3, dist: 240, first: 225, route: 500 };
function plan(a: { shops: number; dist: number; first: number; route: number }, rates = live, cost = C) {
  const bus = suggestTransport({ firstShopKm: a.first, distanceKm: a.dist, routeKm: a.route }, cost).transport === 'BUS';
  const est = estimateFieldTrip(a.shops, a.first, a.route, '2026-11-18', rates, { bus });
  const calc = calculateLeg({ shops: a.shops, distanceKm: a.dist, firstShopKm: a.first, routeKm: est.routeKm, tripStart: est.tripStart, tripEnd: est.tripEnd, ...extras(est.tripStart, est.tripEnd) }, cost);
  return { est, calc };
}

describe('bus day trip from the start point (pure)', () => {
  it('Perambalur side: 2 shops, 200 km away is ONE day, 05:00 to 22:00, no night', () => {
    const { est, calc } = plan(PERAMBALUR);
    expect(est.plan).toMatchObject({ days: 1, nights: 0, stay: false, dayTrip: true, startTime: '05:00', endTime: '22:00' });
    expect(est.tripStart).toBe('2026-11-18T05:00');
    expect(est.tripEnd).toBe('2026-11-18T22:00');
    expect(calc.inHouse).toMatchObject({ transport: 'BUS', days: 1, nights: 0, stay: 0, food: 300 });
    expect(calc.inHouse.lines.map((l) => l.key).sort()).toEqual(['busLocalKm', 'food']); // no stay, no local travel, no bus stand row
    expect(calc.inHouse.total).toBe(420 + 300);
  });

  it('Ariyalur side: 3 shops, 225 km away still fits the 16 hours; a 4th shop needs a night', () => {
    const three = plan(ARIYALUR);
    expect(three.est.plan).toMatchObject({ days: 1, nights: 0, dayTrip: true });
    expect(three.calc.inHouse.total).toBe(500 + 300);
    const four = plan({ ...ARIYALUR, shops: 4 });
    expect(four.est.plan).toMatchObject({ days: 2, nights: 1, stay: true, dayTrip: false });
    // The overnight trip keeps the local-travel add-ons and the stay.
    expect(four.calc.inHouse.lines.map((l) => l.key)).toEqual(expect.arrayContaining(['busLocalKm', 'local', 'busStand', 'food', 'stay']));
  });

  it('both areas together are close to the real claim (Rs 1,630), not the old Rs 3,620', () => {
    const total = plan(PERAMBALUR).calc.inHouse.total + plan(ARIYALUR).calc.inHouse.total;
    expect(total).toBe(1520);
    expect(Math.abs(total - 1630) / 1630).toBeLessThan(0.1);
  });

  it('Admin max duty hours decide: with 12 hours the 2-shop Perambalur trip needs a night; 1 shop fits the ordinary work window anyway', () => {
    const short = { ...live, maxDutyHours: 12 };
    expect(plan(PERAMBALUR, short).est.plan).toMatchObject({ days: 2, nights: 1, dayTrip: false });
    expect(plan(PERAMBALUR).est.plan).toMatchObject({ days: 1, nights: 0, dayTrip: true }); // the 16 hour default
    expect(plan({ ...PERAMBALUR, shops: 1 }, short).est.plan).toMatchObject({ days: 1, nights: 0, dayTrip: false, startTime: '06:00', endTime: '18:00' });
  });

  it('a bike trip is never a day trip beyond the work window (the long travel window is for the bus only)', () => {
    expect(fieldDays(2, 200, live)).toMatchObject({ days: 2, nights: 1, stay: true, dayTrip: false });
    expect(fieldDays(2, 200, live, { bus: false })).toMatchObject({ dayTrip: false, stay: true });
  });

  it('accommodation switched on forces the overnight trip even where a day trip would fit', () => {
    expect(fieldDays(2, 200, live, { bus: true, stay: true })).toMatchObject({ days: 2, nights: 1, stay: true, dayTrip: false });
  });

  it('a near area keeps the ordinary work window; a rate set without travel fields behaves as before', () => {
    expect(fieldDays(3, 10, live, { bus: true })).toMatchObject({ days: 1, dayTrip: false, startTime: '06:00', endTime: '18:00' });
    const old = { workStart: '06:00', workEnd: '18:00', minutesPerShop: 90, avgSpeedKmph: 40 };
    expect(fieldDays(2, 200, old, { bus: true })).toMatchObject({ days: 2, nights: 1, stay: true, dayTrip: false });
  });
});

describe('suspense margin: the advance is the travel cost plus a % (pure)', () => {
  const sameDay = { tripStart: '2026-11-18T05:00', tripEnd: '2026-11-18T22:00' };
  it('a Rs 150 bus charge gets a Rs 10.50 margin at 7%: Rs 160.50 is advanced', () => {
    const r = calculateLeg({ shops: 1, distanceKm: 151, routeKm: 150, ...sameDay, foodAmount: 300, foodMeals: 3 }, C).inHouse;
    expect(r.local).toBe(150);
    expect(r.suspenseBuffer).toBe(10.5);
  });

  it('the plan total stays without the margin (it is what is compared with a vendor)', () => {
    const a = calculateLeg({ shops: 2, distanceKm: 205, routeKm: 420, ...sameDay, foodAmount: 300, foodMeals: 3 }, C).inHouse;
    const none = calculateLeg({ shops: 2, distanceKm: 205, routeKm: 420, ...sameDay, foodAmount: 300, foodMeals: 3 }, { ...C, suspenseBufferPercent: 0 }).inHouse;
    expect(a.total).toBe(none.total);
    expect(a.suspenseBuffer).toBe(29.4); // 7% of 420
    expect(none.suspenseBuffer).toBe(0);
  });

  it('food and stay get no margin; a trip with a night away adds the margin on the local add-ons too', () => {
    const r = calculateLeg({ shops: 5, distanceKm: 151, routeKm: 400, tripStart: '2026-11-05T08:00', tripEnd: '2026-11-06T21:00' }, C).inHouse;
    expect(r.local).toBe(400 + 2 * 250 + 150);
    expect(r.suspenseBuffer).toBe(73.5); // 7% of (400 + 500 + 150); the food and stay are left out
  });

  it('a bike trip: margin on the fuel only; a trip shared by two clients shares the margin too', () => {
    const bike = calculateLeg({ shops: 4, distanceKm: 40, routeKm: 90, tripStart: '2026-12-12T07:00', tripEnd: '2026-12-12T18:00' }, C).inHouse;
    expect(bike.transport).toBe('BIKE');
    expect(bike.suspenseBuffer).toBe(18.9); // 7% of 90 km x Rs 3
    const shared = calculateLeg({ shops: 4, distanceKm: 40, routeKm: 90, clientsShared: 2, tripStart: '2026-12-12T07:00', tripEnd: '2026-12-12T18:00' }, C).inHouse;
    expect(shared.suspenseBuffer).toBe(9.45);
  });
});

// ---------------------------------------------------------------- through the API, on an in-memory database
let mongod: MongoMemoryServer;
let app: Express;
let disconnectDb: () => Promise<unknown>;
let root: string;
const tokens: Record<string, string> = {};
const uid: Record<string, string> = {};
const as = (r: string) => ({ Authorization: `Bearer ${tokens[r]}` });
const api = () => request(app);
let clientId = '';
let counter = 0;
const contact = { name: 'Suresh Kumar', email: 'suresh@client.example', phone: '9876543210' };

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'signage-daytrip-'));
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
  for (const [key, role] of [['BD', 'BD'], ['OPS', 'OPERATIONS'], ['EXEC', 'RECCE_EXECUTIVE'], ['FIN', 'FINANCE'], ['ADMIN', 'SUPER_ADMIN']] as const) {
    const u = await User.create({ name: key, email: `${key.toLowerCase()}@t.com`, role, passwordHash: await hashPassword('Passw0rd!x') });
    uid[key] = String(u._id);
    tokens[key] = (await api().post('/api/v1/auth/login').send({ email: `${key.toLowerCase()}@t.com`, password: 'Passw0rd!x' })).body.data.accessToken;
  }
  clientId = (await api().post('/api/v1/clients').set(as('BD')).send({ name: 'Day Trip Client', code: 'DTR' })).body.data._id;
}, 120_000);
afterAll(async () => {
  await disconnectDb();
  await mongod.stop();
  fs.rmSync(root, { recursive: true, force: true });
});

const saveRates = (over: object = {}) => api().post('/api/v1/recce-cost/rates').set(as('FIN')).send({
  effectiveFrom: '2026-01-01T00:00:00+05:30', kmRate: 3, breakfast: { from: '07:00', to: '10:00', amount: 100 }, lunch: { from: '14:00', to: '16:00', amount: 100 }, dinner: { from: '20:00', to: '22:00', amount: 100 },
  dailyFoodMax: 300, mealMinOverlapMinutes: 60, stayDistanceKm: 200, stayDurationHours: 6, stayPerNight: 400, stayMaxAmount: 4000, receiptRequiredAbove: 100, adminApprovalAbove: 5000, maxTripKm: 1000, reason: 'Day trip rates', ...over,
});

describe('Admin rates: the travel window, duty hours and suspense margin', () => {
  it('rejects a start after the recce day start, a return before its end, 0 duty hours and a margin over 50%', async () => {
    expect((await saveRates({ travelStart: '07:00' })).status).toBe(422); // recce day starts 06:00
    expect((await saveRates({ travelEnd: '17:00' })).status).toBe(422); // recce day ends 18:00
    expect((await saveRates({ maxDutyHours: 0 })).status).toBe(422);
    expect((await saveRates({ suspenseBufferPercent: 60 })).status).toBe(422);
    expect((await saveRates({ travelStart: '5am' })).status).toBe(422);
  });

  it('a version saved without the new fields takes the company defaults (05:00, 22:00, 16 hours, 7%)', async () => {
    const r = await saveRates({ reason: 'First version, new fields left out' });
    expect(r.status).toBe(201);
    const cur = (await api().get('/api/v1/recce-cost/rates').set(as('ADMIN'))).body.data.rates;
    expect(cur).toMatchObject({ travelStart: '05:00', travelEnd: '22:00', maxDutyHours: 16, suspenseBufferPercent: 7 });
  });
});

describe('the planner: a far bus area is a day trip when it fits, an overnight trip when it does not', () => {
  let projectId = '';
  const suggest = (body: object) => api().post(`/api/v1/projects/${projectId}/cost/suggest`).set(as('ADMIN')).send(body);
  const schedule = { start: '2026-11-18T06:00', end: '2026-11-19T18:00' };

  beforeAll(async () => {
    const { Project } = await import('../src/modules/projects/project.model');
    const { Site } = await import('../src/modules/sites/site.model');
    projectId = (await api().post('/api/v1/projects').set(as('BD')).send({ clientId, campaign: 'Perambalur day trip', status: 'DRAFT', requirementType: 'SHOP_DETAILS', expectedShops: 5, startDate: '2026-11-01', targetDate: '2026-12-01', district: 'Perambalur', contacts: [contact] })).body.data._id;
    await Project.updateOne({ _id: projectId }, { originName: 'Madurai office', originLat: 9.9252, originLng: 78.1198 });
    // Two shops around Perambalur, about 200 km by road from Madurai.
    await Site.insertMany([0, 1].map((i) => ({ project: projectId, siteCode: `PER-${i + 1}`, seq: i + 1, scenario: 'MEASUREMENT_REQUIRED', shopName: `Perambalur ${i + 1}`, address1: '1 Main Road', opsApproval: 'APPROVED', district: 'Perambalur', lat: 11.23 + i * 0.01, lng: 78.88 + i * 0.01 })));
  });

  it('2 shops: one day, no night, 05:00 to 22:00, travel + food only', async () => {
    const r = await suggest({ schedule });
    expect(r.status).toBe(200);
    const p = r.body.data.proposals[0];
    expect(p.firstKm).toBeGreaterThan(150); // the bike limit: so it goes by bus
    expect(p.inHouse.transport).toBe('BUS');
    expect(p.fieldPlan).toMatchObject({ days: 1, nights: 0, dayTrip: true, startTime: '05:00', endTime: '22:00', stayNeeded: false });
    expect(p.inHouse).toMatchObject({ days: 1, nights: 0, stay: 0, food: 300 });
    expect(p.inHouse.lines.map((l: { key: string }) => l.key).sort()).toEqual(['busLocalKm', 'food']);
    expect(p.reasons.join(' ')).toMatch(/Day trip by bus: leaves 05:00, back the same day by 22:00/);
  });

  it('applied to the plan, the saved area keeps the day trip times and prices the same', async () => {
    const p = (await suggest({ schedule })).body.data.proposals[0];
    expect((await suggest({ schedule, apply: true, overrides: { [p.key]: 'IN_HOUSE' } })).status).toBe(200);
    const leg = (await api().get(`/api/v1/projects/${projectId}/cost`).set(as('ADMIN'))).body.data.plan.legs[0];
    expect(leg).toMatchObject({ tripStart: '2026-11-18T05:00', tripEnd: '2026-11-18T22:00', channel: 'IN_HOUSE' });
    expect(leg.calc.inHouse).toMatchObject({ days: 1, nights: 0, stay: 0, total: p.inHouse.total });
  });

  it('accommodation switched on turns it into the overnight trip with the local-travel add-ons and the stay', async () => {
    const base = (await suggest({ schedule })).body.data.proposals[0];
    const on = (await suggest({ schedule, stayAreas: { [base.key]: true } })).body.data.proposals[0];
    expect(on.fieldPlan).toMatchObject({ days: 2, nights: 1, dayTrip: false });
    expect(on.inHouse.lines.map((l: { key: string }) => l.key)).toEqual(expect.arrayContaining(['busLocalKm', 'local', 'busStand', 'food', 'stay']));
    expect(on.inHouse.total).toBeGreaterThan(base.inHouse.total);
  });

  it('5 shops at that distance do not fit one day (duty hours): two days and a night, as before', async () => {
    const { Site } = await import('../src/modules/sites/site.model');
    await Site.insertMany([2, 3, 4].map((i) => ({ project: projectId, siteCode: `PER-${i + 1}`, seq: i + 1, scenario: 'MEASUREMENT_REQUIRED', shopName: `Perambalur ${i + 1}`, address1: '1 Main Road', opsApproval: 'APPROVED', district: 'Perambalur', lat: 11.23 + i * 0.01, lng: 78.88 + i * 0.01 })));
    const p = (await suggest({ schedule })).body.data.proposals[0];
    expect(p.shops).toBe(5);
    expect(p.fieldPlan).toMatchObject({ dayTrip: false, stayNeeded: true });
    expect(p.inHouse.nights).toBeGreaterThanOrEqual(1);
  });
});

describe('suspense: the advance is the estimate plus the margin, and follows the Admin %', () => {
  let projectId = '';
  let cost = '';

  async function assignedProject() {
    counter++;
    const pid = (await api().post('/api/v1/projects').set(as('BD')).send({ clientId, campaign: `Suspense margin ${counter}`, status: 'DRAFT', requirementType: 'SHOP_DETAILS', expectedShops: 4, startDate: '2026-11-01', targetDate: '2026-12-01', district: 'Madurai', contacts: [contact] })).body.data._id as string;
    await api().post(`/api/v1/projects/${pid}/assign`).set(as('BD')).send({ assigneeId: uid.OPS });
    for (let i = 0; i < 4; i++) await api().post(`/api/v1/projects/${pid}/sites`).set(as('OPS')).send({ shopName: `M${counter}-${i}`, dealerName: `Dealer ${counter}-${i}`, district: 'Madurai', mobile: `9843${String(200000 + counter * 100 + i)}` });
    const c = `/api/v1/projects/${pid}/cost`;
    await api().post(`${c}/sync`).set(as('OPS'));
    const leg = { key: 'madurai', name: 'Madurai', district: 'Madurai', shops: 4, distanceKm: 140, routeKm: 280, channel: 'IN_HOUSE', tripStart: '2026-11-05T08:00', tripEnd: '2026-11-06T20:00' };
    await api().put(c).set(as('OPS')).send({ legs: [leg] });
    await api().put('/api/v1/inhouse-approval/policy').set(as('ADMIN')).send({ mode: 'HEAD_ONLY' });
    const sub = await api().post(`${c}/submit`).set(as('OPS')).send({ justification: 'Test plan', inhouse: [{ legKey: 'madurai', userId: uid.EXEC }] });
    expect(sub.status).toBe(200);
    const v = sub.body.data.versions[0];
    for (const it of v.items) expect((await api().post(`${c}/approval/head`).set(as('ADMIN')).send({ itemKey: it.key, versionNo: v.versionNo, fingerprint: it.fingerprint, decision: 'APPROVE' })).status).toBe(200);
    expect((await api().post(`${c}/assign`).set(as('OPS'))).status).toBe(200);
    // This check is about the amount, not the approval: undo what the final approval did by itself and give the shops by hand.
    const { CostPlan } = await import('../src/modules/costing/costing.model');
    await CostPlan.updateOne({ project: pid }, { $unset: { approvalFlow: 1 } });
    await (await import('../src/modules/sites/site.model')).Site.updateMany({ project: pid }, { $unset: { assignedTo: 1, assignedToAt: 1, assignedToBy: 1 }, $set: { status: 'PENDING' } });
    await (await import('../src/modules/suspense/suspense.model')).Suspense.deleteMany({ project: pid });
    return { pid, c };
  }
  const held = async () => {
    const s = (await api().get(`/api/v1/cost/inhouse/${uid.EXEC}/suspense-summary`).set(as('OPS'))).body.data;
    return (s.projects as { projectId: string; allocations: { estimated: number; allocated: number; legName: string }[] }[]).find((p) => p.projectId === projectId)?.allocations[0];
  };
  const area = async () => (await api().get(`${cost}`).set(as('OPS'))).body.data.plan.legs[0].calc.inHouse as { total: number; suspenseBuffer: number; fuel: number; local: number };

  it('with no typed amount the person holds estimate + margin; the plan total has no margin', async () => {
    ({ pid: projectId, c: cost } = await assignedProject());
    expect((await api().post(`${cost}/assign-logins`).set(as('OPS')).send({ legs: [{ key: 'madurai', userId: uid.EXEC }] })).status).toBe(200);
    const a = await area();
    const mine = (await held())!;
    expect(a.suspenseBuffer).toBeGreaterThan(0);
    expect(a.suspenseBuffer).toBeCloseTo(((a.fuel + a.local) * 7) / 100, 2);
    expect(mine.estimated).toBeCloseTo(a.total, 2);
    expect(mine.allocated).toBeCloseTo(a.total + a.suspenseBuffer, 2);
  });

  it('changing the margin in Admin re-works the advance at once (and 0% gives exactly the estimate)', async () => {
    expect((await saveRates({ effectiveFrom: '2026-02-01T00:00:00+05:30', suspenseBufferPercent: 12, reason: 'Margin 12 percent' })).status).toBe(201);
    let a = await area();
    let mine = (await held())!;
    expect(a.suspenseBuffer).toBeCloseTo(((a.fuel + a.local) * 12) / 100, 2);
    expect(mine.allocated).toBeCloseTo(a.total + a.suspenseBuffer, 2);
    expect((await saveRates({ effectiveFrom: '2026-03-01T00:00:00+05:30', suspenseBufferPercent: 0, reason: 'No margin' })).status).toBe(201);
    a = await area();
    mine = (await held())!;
    expect(a.suspenseBuffer).toBe(0);
    expect(mine.allocated).toBeCloseTo(mine.estimated, 2);
    expect(mine.allocated).toBeCloseTo(a.total, 2);
  });

  it('the history of the record says what the margin was', async () => {
    const { Suspense } = await import('../src/modules/suspense/suspense.model');
    const row = await Suspense.findOne({ project: projectId }).lean();
    const notes = (row?.history ?? []).map((h) => h.note).join(' | ');
    expect(notes).toMatch(/margin/);
  });
});
