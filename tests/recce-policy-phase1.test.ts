import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import type { Express } from 'express';
import { DEFAULT_RATES, DEFAULT_POLICY, bikeAllowed, bikeLimitKm, calcTrip, foodSuggestion, receiptNeeded } from '../src/modules/recce-cost/recceCost.calc';

const ist = (d: string, t: string) => new Date(`${d}T${t}:00+05:30`);

describe('Phase 1 policy rules (pure)', () => {
  it('defaults keep every old figure: meal windows, no extra receipt modes', () => {
    expect(DEFAULT_RATES.foodMode).toBe('MEAL_WINDOWS');
    expect(DEFAULT_POLICY.receiptRequiredModes).toEqual([]);
    const f = foodSuggestion(ist('2026-11-18', '07:00'), ist('2026-11-18', '21:00'), DEFAULT_RATES);
    expect(f.suggested).toBe(300);
  });
  it('bike limit: one-way 150 km means 300 km in one round trip; day-total counts the claim distance as is', () => {
    expect(bikeLimitKm(DEFAULT_RATES)).toBe(300);
    expect(bikeAllowed(300, DEFAULT_RATES)).toBe(true);
    expect(bikeAllowed(301, DEFAULT_RATES)).toBe(false);
    const total = { ...DEFAULT_RATES, bikeKmBasis: 'DAY_TOTAL' as const };
    expect(bikeLimitKm(total)).toBe(150);
    expect(bikeAllowed(151, total)).toBe(false);
  });
  it('a bike claim above the limit is flagged; a car or a short bike trip is not', () => {
    const trip = (vehicleType: string, end: number) => calcTrip({ transportType: 'PRIVATE', startAt: ist('2026-11-18', '07:00'), endAt: ist('2026-11-18', '21:00'), legs: [], misc: [], odoStart: { reading: 1000 }, odoEnd: { reading: end }, vehicleType }, DEFAULT_RATES);
    expect(trip('BIKE', 1400).flags).toContain('BIKE_ABOVE_LIMIT');
    expect(trip('BIKE', 1250).flags).not.toContain('BIKE_ABOVE_LIMIT');
    expect(trip('CAR', 1400).flags).not.toContain('BIKE_ABOVE_LIMIT');
  });
  it('flat food: one fixed amount for each calendar day, capped by the daily maximum', () => {
    const flat = { ...DEFAULT_RATES, foodMode: 'DAILY_FLAT' as const, foodFlatPerDay: 250 };
    expect(foodSuggestion(ist('2026-11-18', '09:00'), ist('2026-11-18', '11:00'), flat).suggested).toBe(250);
    expect(foodSuggestion(ist('2026-11-18', '09:00'), ist('2026-11-19', '11:00'), flat).suggested).toBe(500);
    expect(foodSuggestion(ist('2026-11-18', '09:00'), ist('2026-11-18', '11:00'), { ...flat, foodFlatPerDay: 900 }).suggested).toBe(300);
  });
  it('receipt: by amount, or always for the modes the Admin ticked', () => {
    const p = { ...DEFAULT_POLICY, receiptRequiredModes: ['BUS', 'AUTO'] };
    expect(receiptNeeded('BUS', 17, DEFAULT_RATES, p)).toBe(true);
    expect(receiptNeeded('TRAIN', 17, DEFAULT_RATES, p)).toBe(false);
    expect(receiptNeeded('TRAIN', 150, DEFAULT_RATES, p)).toBe(true);
    expect(receiptNeeded('BUS', 0, DEFAULT_RATES, p)).toBe(false);
    expect(receiptNeeded('BUS', 17, DEFAULT_RATES, DEFAULT_POLICY)).toBe(false);
  });
});

let mongod: MongoMemoryServer;
let app: Express;
let disconnectDb: () => Promise<unknown>;
const tokens: Record<string, string> = {};
const uid: Record<string, string> = {};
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
  for (const [key, role] of [['BD', 'BD'], ['REC', 'RECCE_EXECUTIVE'], ['FIN', 'FINANCE']] as const) {
    const u = await User.create({ name: key, email: `${key.toLowerCase()}@t.com`, role, passwordHash: await hashPassword('Passw0rd!x') });
    uid[key] = String(u._id);
    tokens[key] = (await api().post('/api/v1/auth/login').send({ email: `${key.toLowerCase()}@t.com`, password: 'Passw0rd!x' })).body.data.accessToken;
  }
  const clientId = (await api().post('/api/v1/clients').set(as('BD')).send({ name: 'GM Modular', code: 'GMM' })).body.data._id;
  const contact = { name: 'Suresh Kumar', email: 'suresh@client.example', phone: '9876543210' };
  const pr = await api().post('/api/v1/projects').set(as('BD')).send({ clientId, campaign: 'Policy Lot', status: 'DRAFT', requirementType: 'SHOP_DETAILS', expectedShops: 5, startDate: '2026-11-01', targetDate: '2026-12-01', district: 'Salem', contacts: [contact] });
  if (pr.status !== 201) throw new Error(JSON.stringify(pr.body));
  projectId = pr.body.data._id as string;
  const { Project } = await import('../src/modules/projects/project.model');
  await Project.updateOne({ _id: projectId }, { assignedTo: uid.REC });
});
afterAll(async () => {
  await disconnectDb();
  await mongod.stop();
});

const base = {
  effectiveFrom: '2026-01-01T00:00:00+05:30', kmRate: 3, breakfast: { from: '07:00', to: '10:00', amount: 100 }, lunch: { from: '14:00', to: '16:00', amount: 100 }, dinner: { from: '20:00', to: '22:00', amount: 100 },
  dailyFoodMax: 300, mealMinOverlapMinutes: 60, stayDistanceKm: 200, stayDurationHours: 6, stayPerNight: 800, stayMaxAmount: 4000, receiptRequiredAbove: 100, adminApprovalAbove: 5000, maxTripKm: 1000, reason: 'Phase 1 policy',
};
const rates = () => api().post('/api/v1/recce-cost/rates');

describe('Phase 1 policy through the API', () => {
  it('validation: flat food above the daily maximum, unknown receipt mode, bike limit 0', async () => {
    expect((await rates().set(as('FIN')).send({ ...base, foodMode: 'DAILY_FLAT', foodFlatPerDay: 400 })).status).toBe(422);
    expect((await rates().set(as('FIN')).send({ ...base, receiptRequiredModes: ['HELICOPTER'] })).status).toBe(422);
    expect((await rates().set(as('FIN')).send({ ...base, bikeMaxKm: 0 })).status).toBe(422);
    expect((await rates().set(as('REC')).send({ ...base, bikeMaxKm: 120 })).status).toBe(403);
  });

  it('saves the new fields as a version with field-level history, and reads them back', async () => {
    const r = await rates().set(as('FIN')).send({ ...base, bikeMaxKm: 120, bikeKmBasis: 'ONE_WAY', foodMode: 'DAILY_FLAT', foodFlatPerDay: 300, receiptRequiredModes: ['BUS', 'TRAIN', 'AUTO'] });
    expect(r.status).toBe(201);
    const field = (f: string) => r.body.data.changes.find((c: { field: string }) => c.field === f);
    expect(field('bikeMaxKm')).toMatchObject({ oldValue: 150, newValue: 120 });
    expect(field('foodMode')).toMatchObject({ oldValue: 'MEAL_WINDOWS', newValue: 'DAILY_FLAT' });
    expect(field('receiptRequiredModes')).toMatchObject({ newValue: 'AUTO, BUS, TRAIN' });
    const cur = (await api().get('/api/v1/recce-cost/rates').set(as('REC'))).body.data;
    expect(cur.rates).toMatchObject({ bikeMaxKm: 120, bikeKmBasis: 'ONE_WAY', foodMode: 'DAILY_FLAT', foodFlatPerDay: 300 });
    expect(cur.policy.receiptRequiredModes).toEqual(['BUS', 'TRAIN', 'AUTO']);
  });

  it("the sheet's day: bus legs of ₹17 need a bill now, and food is a flat ₹300 for the day", async () => {
    const trip = { projectId, transportType: 'PUBLIC', startAt: '2026-11-18T01:30:00.000Z', endAt: '2026-11-18T15:30:00.000Z', legs: [{ from: 'Trichy', to: 'Bus stand', mode: 'BUS', at: '2026-11-18T05:00:00.000Z', amount: 17 }] };
    const d = await api().post('/api/v1/recce-cost/trips').set(as('REC')).send(trip);
    expect(d.status).toBe(201);
    expect(d.body.data.calc.food.suggested).toBe(300);
    const sub = await api().post(`/api/v1/recce-cost/trips/${d.body.data._id}/submit`).set(as('REC'));
    expect(sub.status).toBe(422);
    expect(JSON.stringify(sub.body)).toContain('always required for bus');
  });

  it('a bike claim above 2 × 120 km cannot be submitted; the message says use Bus / Train', async () => {
    const trip = { projectId, transportType: 'PRIVATE', startAt: '2026-11-19T01:30:00.000Z', endAt: '2026-11-19T15:30:00.000Z', vehicle: { type: 'BIKE' }, odoStart: { reading: 1000 }, odoEnd: { reading: 1300 } };
    const d = await api().post('/api/v1/recce-cost/trips').set(as('REC')).send(trip);
    expect(d.status).toBe(201);
    expect(d.body.data.flags).toContain('BIKE_ABOVE_LIMIT');
    const sub = await api().post(`/api/v1/recce-cost/trips/${d.body.data._id}/submit`).set(as('REC'));
    expect(sub.status).toBe(422);
    expect(JSON.stringify(sub.body)).toContain('only up to 240 km');
  });
});
