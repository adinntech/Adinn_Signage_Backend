import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import type { Express } from 'express';
import { DEFAULT_RATES, calculateLeg } from '../src/modules/costing/costing.calc';

describe('leg calculation: stay amount and rate-setting food', () => {
  const leg = { shops: 5, distanceKm: 100, routeKm: 200, tripStart: '2026-12-08T07:00', tripEnd: '2026-12-09T18:00' };
  it('unchanged without the new inputs (old behaviour)', () => {
    const c = calculateLeg(leg, DEFAULT_RATES).inHouse;
    expect(c.nights).toBe(1);
    expect(c.stay).toBe(DEFAULT_RATES.stayPerNight);
    expect(c.food).toBe(DEFAULT_RATES.foodPerDay / 3 * c.meals);
  });
  it('a hand-fixed stay amount needs a reason and replaces nights x rate', () => {
    expect(calculateLeg({ ...leg, stayAmountOverride: 1500 }, DEFAULT_RATES).missing.join()).toMatch(/reason for changing the stay amount/);
    const ok = calculateLeg({ ...leg, stayAmountOverride: 1500, stayReason: 'Hotel only had a dearer room' }, DEFAULT_RATES);
    expect(ok.missing).toEqual([]);
    expect(ok.inHouse.stay).toBe(1500);
  });
  it('stay cap and night rate from the rate settings', () => {
    expect(calculateLeg({ ...leg, stayRate: 800, stayCap: 500 }, DEFAULT_RATES).inHouse.stay).toBe(500);
    expect(calculateLeg({ ...leg, stayRate: 800, stayCap: 4000 }, DEFAULT_RATES).inHouse.stay).toBe(800);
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
  app = (await import('../src/app')).createApp();
  for (const [key, role] of [['BD', 'BD'], ['FIN', 'FINANCE'], ['ADMIN', 'SUPER_ADMIN']] as const) {
    await User.create({ name: key, email: `${key.toLowerCase()}@t.com`, role, passwordHash: await hashPassword('Passw0rd!x') });
    tokens[key] = (await api().post('/api/v1/auth/login').send({ email: `${key.toLowerCase()}@t.com`, password: 'Passw0rd!x' })).body.data.accessToken;
  }
  const clientId = (await api().post('/api/v1/clients').set(as('BD')).send({ name: 'GM Modular', code: 'GMM' })).body.data._id;
  const pr = await api().post('/api/v1/projects').set(as('BD')).send({ clientId, campaign: 'Trip Lot', status: 'DRAFT', requirementType: 'SHOP_DETAILS', expectedShops: 5, startDate: '2026-11-01', targetDate: '2026-12-31', district: 'Salem', contacts: [{ name: 'Suresh Kumar', email: 'suresh@client.example', phone: '9876543210' }] });
  if (pr.status !== 201) throw new Error(JSON.stringify(pr.body));
  projectId = pr.body.data._id as string;
  const { CostPlan } = await import('../src/modules/costing/costing.model');
  await CostPlan.create({
    project: projectId, status: 'DRAFT',
    legs: [{ key: 'madurai', name: 'Madurai', district: 'Madurai', shops: 5, distanceKm: 100, routeKm: 200, channel: 'IN_HOUSE', tripStart: '2000-01-03T08:00', tripEnd: '2000-01-03T20:00', clientsShared: 1, otherAmount: 0 }],
  });
});
afterAll(async () => {
  await disconnectDb();
  await mongod.stop();
});

const url = (key = 'madurai') => `/api/v1/projects/${projectId}/cost/legs/${key}/trip`;
const put = (b: object, who = 'ADMIN', key?: string) => api().put(url(key)).set(as(who)).send(b);
const inHouse = async () => (await api().get(`/api/v1/projects/${projectId}/cost`).set(as('ADMIN'))).body.data.plan.legs[0].calc.inHouse;
const base = { tripStart: '2026-12-08T07:00', tripEnd: '2026-12-08T18:00', reason: 'Recce window fixed by Operations' };

describe('edit one area trip and stay', () => {
  it('validation and permissions', async () => {
    expect((await put(base, 'FIN')).status).toBe(403);
    expect((await put(base, 'ADMIN', 'nowhere')).status).toBe(404);
    expect((await put({ ...base, tripEnd: '2026-12-08T07:00' })).status).toBe(422);
    expect((await put({ ...base, tripEnd: '2026-12-07T18:00' })).status).toBe(422);
    expect((await put({ ...base, reason: 'abc' })).status).toBe(422);
    expect((await put({ ...base, tripStart: '08-12-2026' })).status).toBe(422);
  });

  it('same-day trip: food follows the Recce cost meal windows, no night', async () => {
    const r = await put(base);
    expect(r.status).toBe(200);
    const c = await inHouse();
    expect(c.nights).toBe(0);
    expect(c.meals).toBe(2); // breakfast 07-10 and lunch 14-16 overlap the trip; dinner 20-22 does not
    expect(c.food).toBe(200);
    expect(c.stay).toBe(0);
  });

  it('a later end date adds a night; stay uses the Recce cost night rate and the daily food maximum applies', async () => {
    expect((await put({ ...base, tripEnd: '2026-12-09T18:00', reason: 'Second day needed' })).status).toBe(200);
    const c = await inHouse();
    expect(c.days).toBe(2);
    expect(c.nights).toBe(1);
    expect(c.food).toBe(500); // day 1: 300 (capped), day 2: breakfast + lunch = 200
    expect(c.stay).toBe(800); // rate settings default night rate
  });

  it('stay refusal and a fixed stay amount both need a reason', async () => {
    const two = { ...base, tripEnd: '2026-12-09T18:00' };
    expect((await put({ ...two, stayOverride: false, reason: 'No hotel needed' })).status).toBe(400);
    expect((await put({ ...two, stayOverride: false, stayReason: 'Team returns the same night', reason: 'No hotel needed' })).status).toBe(200);
    expect((await inHouse()).stay).toBe(0);
    expect((await put({ ...two, stayOverride: null, stayAmountOverride: 1500, reason: 'Dearer hotel' })).status).toBe(400);
    expect((await put({ ...two, stayOverride: null, stayAmountOverride: 1500, stayReason: 'Only room available', reason: 'Dearer hotel' })).status).toBe(200);
    expect((await inHouse()).stay).toBe(1500);
  });

  it('an edit that changes nothing is refused', async () => {
    expect((await put({ ...base, tripEnd: '2026-12-09T18:00', stayOverride: null, stayAmountOverride: 1500, stayReason: 'Only room available', reason: 'Same again' })).status).toBe(409);
  });

  it('every edit is in the history with old and new values, the reason and who did it', async () => {
    const h = (await api().get(`/api/v1/projects/${projectId}/cost/history`).set(as('ADMIN'))).body.data as { action: string; reason: string; user?: { name: string }; changes: { field: string; oldValue: unknown; newValue: unknown }[] }[];
    const edits = h.filter((x) => x.action === 'PLAN_TRIP_EDIT');
    expect(edits).toHaveLength(4);
    const nights = edits.flatMap((e) => e.changes).find((c) => c.field === 'Madurai: Nights' && c.newValue === 1);
    expect(nights).toMatchObject({ oldValue: 0, newValue: 1 });
    const stay = edits.find((e) => e.reason.includes('Dearer hotel'))!;
    expect(stay.reason).toContain('Only room available');
    expect(stay.changes.find((c) => c.field === 'Madurai: Stay amount ₹')).toMatchObject({ oldValue: 0, newValue: 1500 });
    expect(stay.user?.name).toBe('ADMIN');
  });

  it('the recce window gives each area its own days, never past the window end', async () => {
    const { areaWindow } = await import('../src/modules/costing/costing.service');
    const w = { start: '2026-12-08T07:00', end: '2026-12-19T18:00' };
    expect(areaWindow(w, 1)).toMatchObject({ start: w.start, end: '2026-12-08T18:00', windowDays: 12, short: false });
    expect(areaWindow(w, 3).end).toBe('2026-12-10T18:00');
    const short = areaWindow({ start: '2026-12-08T07:00', end: '2026-12-09T18:00' }, 5);
    expect(short).toMatchObject({ end: '2026-12-09T18:00', short: true, windowDays: 2 });
    expect(areaWindow({ start: '2026-12-08T18:00', end: '2026-12-09T06:00' }, 1).end).toBe('2026-12-09T06:00');
  });
});
