import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import type { Express } from 'express';
import { DEFAULT_RATES, calcTrip, stayEligibility } from '../src/modules/recce-cost/recceCost.calc';

const ist = (d: string, t: string) => new Date(`${d}T${t}:00+05:30`);

describe('stay eligibility rule (default keeps the old behaviour)', () => {
  it('default rule is distance OR duration, exactly as before', () => {
    expect(DEFAULT_RATES.stayRule).toBe('DISTANCE_OR_DURATION');
    expect(stayEligibility({ distanceKm: 250, hours: 1 }, DEFAULT_RATES).eligible).toBe(true);
    expect(stayEligibility({ distanceKm: 10, hours: 7 }, DEFAULT_RATES).eligible).toBe(true);
    expect(stayEligibility({ distanceKm: 10, hours: 1 }, DEFAULT_RATES).eligible).toBe(false);
  });
  it('a legacy rate object without stayRule still works', () => {
    const { stayRule: _x, ...legacy } = DEFAULT_RATES;
    expect(stayEligibility({ distanceKm: 250 }, legacy as never).eligible).toBe(true);
  });
  it('AND / distance-only / duration-only rules', () => {
    const r = (stayRule: any) => ({ ...DEFAULT_RATES, stayRule });
    expect(stayEligibility({ distanceKm: 250, hours: 1 }, r('DISTANCE_AND_DURATION')).eligible).toBe(false);
    expect(stayEligibility({ distanceKm: 250, hours: 7 }, r('DISTANCE_AND_DURATION')).eligible).toBe(true);
    expect(stayEligibility({ distanceKm: 250, hours: 1 }, r('DISTANCE_ONLY')).eligible).toBe(true);
    expect(stayEligibility({ distanceKm: 250, hours: 1 }, r('DURATION_ONLY')).eligible).toBe(false);
  });
  it('claim totals are unchanged by the new fields', () => {
    const c = calcTrip({ transportType: 'PRIVATE', startAt: ist('2026-11-10', '08:00'), endAt: ist('2026-11-10', '14:00'), legs: [], odoStart: { reading: 1000 }, odoEnd: { reading: 1150 }, misc: [{ amount: 60 }] }, DEFAULT_RATES);
    expect(c.total).toBe(610);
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
  for (const [key, role] of [['BD', 'BD'], ['REC', 'RECCE_EXECUTIVE'], ['FIN', 'FINANCE'], ['ADMIN', 'SUPER_ADMIN']] as const) {
    const u = await User.create({ name: key, email: `${key.toLowerCase()}@t.com`, role, passwordHash: await hashPassword('Passw0rd!x') });
    uid[key] = String(u._id);
    tokens[key] = (await api().post('/api/v1/auth/login').send({ email: `${key.toLowerCase()}@t.com`, password: 'Passw0rd!x' })).body.data.accessToken;
  }
  const clientId = (await api().post('/api/v1/clients').set(as('BD')).send({ name: 'GM Modular', code: 'GMM' })).body.data._id;
  const contact = { name: 'Suresh Kumar', email: 'suresh@client.example', phone: '9876543210' };
  const pr = await api().post('/api/v1/projects').set(as('BD')).send({ clientId, campaign: 'Rate Lot', status: 'DRAFT', requirementType: 'SHOP_DETAILS', expectedShops: 5, startDate: '2026-11-01', targetDate: '2026-12-01', district: 'Salem', contacts: [contact] });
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
  dailyFoodMax: 300, mealMinOverlapMinutes: 60, stayDistanceKm: 200, stayDurationHours: 6, stayPerNight: 800, stayMaxAmount: 4000, receiptRequiredAbove: 1000, adminApprovalAbove: 5000, maxTripKm: 1000, reason: 'Initial policy',
};
const rates = () => api().post('/api/v1/recce-cost/rates');

describe('rate versions', () => {
  it('server-side validation: reason, overlapping meal windows, stay maximum, empty transport modes', async () => {
    const { reason: _r, ...noReason } = base;
    expect((await rates().set(as('FIN')).send(noReason)).status).toBe(422);
    const blank = await rates().set(as('FIN')).send({ ...base, reason: '   ' });
    expect(blank.status).toBe(422);
    expect(JSON.stringify(blank.body)).toContain('Please enter a reason for this change');
    // A short reason is fine: only an empty one is refused (checked on the preview so nothing is saved).
    expect((await api().post('/api/v1/recce-cost/rates/preview').set(as('FIN')).send({ ...base, kmRate: 7, reason: 'GST' })).status).toBe(200);
    const overlap = await rates().set(as('FIN')).send({ ...base, lunch: { from: '09:00', to: '12:00', amount: 100 } });
    expect(overlap.status).toBe(422);
    expect(JSON.stringify(overlap.body)).toContain('overlaps');
    expect((await rates().set(as('FIN')).send({ ...base, stayMaxAmount: 500 })).status).toBe(422);
    expect((await rates().set(as('FIN')).send({ ...base, transportModes: [] })).status).toBe(422);
    expect((await rates().set(as('FIN')).send({ ...base, localAllowance: { amount: 50, unit: 'PER_MONTH' } })).status).toBe(422);
    expect((await rates().set(as('REC')).send(base)).status).toBe(403);
  });

  it('saves a version with reason, creator, previous/new values; defaults fill the new policy', async () => {
    const r = await rates().set(as('FIN')).send({ ...base, stayRule: 'DISTANCE_AND_DURATION', localAllowance: { amount: 150, unit: 'PER_PERSON' }, longDistanceWarnKm: 400 });
    expect(r.status).toBe(201);
    const v = r.body.data;
    expect(v.reason).toBe('Initial policy');
    expect(String(v.createdBy)).toBe(uid.FIN);
    const field = (f: string) => v.changes.find((c: { field: string }) => c.field === f);
    expect(field('stayRule')).toMatchObject({ oldValue: 'DISTANCE_OR_DURATION', newValue: 'DISTANCE_AND_DURATION' });
    expect(field('localAllowance.unit')).toMatchObject({ oldValue: 'PER_DAY', newValue: 'PER_PERSON' });
    expect(field('receiptRequiredAbove')).toMatchObject({ oldValue: 100, newValue: 1000 });
    const cur = (await api().get('/api/v1/recce-cost/rates').set(as('REC'))).body.data;
    expect(cur.rates.stayRule).toBe('DISTANCE_AND_DURATION');
    expect(cur.policy.localAllowance).toEqual({ amount: 150, unit: 'PER_PERSON' });
    expect(cur.policy.transportModes.length).toBeGreaterThan(3);
  });

  it('refuses a save that changes nothing', async () => {
    const r = await rates().set(as('FIN')).send({ ...base, stayRule: 'DISTANCE_AND_DURATION', localAllowance: { amount: 150, unit: 'PER_PERSON' }, longDistanceWarnKm: 400, reason: 'Same again' });
    expect(r.status).toBe(422);
  });

  it('effective date AND time decide the version; a scheduled version does not apply yet', async () => {
    const day = { ...base, stayRule: 'DISTANCE_AND_DURATION', localAllowance: { amount: 150, unit: 'PER_PERSON' }, longDistanceWarnKm: 400 };
    expect((await rates().set(as('ADMIN')).send({ ...day, effectiveFrom: '2026-03-01T14:00:00+05:30', kmRate: 4, reason: 'Fuel up' })).status).toBe(201);
    const at = async (iso: string) => (await api().get('/api/v1/recce-cost/rates').query({ at: iso }).set(as('REC'))).body.data.rates.kmRate;
    expect(await at('2026-03-01T13:59:00+05:30')).toBe(3);
    expect(await at('2026-03-01T14:00:00+05:30')).toBe(4);
    expect((await rates().set(as('ADMIN')).send({ ...day, effectiveFrom: '2099-01-01T00:00:00+05:30', kmRate: 9, reason: 'Future revision' })).status).toBe(201);
    expect(await at(new Date().toISOString())).toBe(4);
    const hist = (await api().get('/api/v1/recce-cost/rates/history').set(as('FIN'))).body.data as { state: string; kmRate: number }[];
    expect(hist.map((h) => h.state)).toEqual(['SCHEDULED', 'CURRENT', 'HISTORICAL']);
    expect((await api().get('/api/v1/recce-cost/rates/history').set(as('REC'))).status).toBe(403);
  });

  it('versions are immutable', async () => {
    const { RecceRateConfig } = await import('../src/modules/recce-cost/recceCost.model');
    await expect(RecceRateConfig.updateOne({}, { kmRate: 1 })).rejects.toThrow(/cannot be changed/);
    await expect(RecceRateConfig.findOneAndUpdate({}, { kmRate: 1 })).rejects.toThrow(/cannot be changed/);
    await expect(RecceRateConfig.deleteOne({})).rejects.toThrow(/cannot be changed/);
    const doc = await RecceRateConfig.findOne();
    doc!.kmRate = 99;
    await expect(doc!.save()).rejects.toThrow(/cannot be changed/);
    expect((await RecceRateConfig.findOne({ kmRate: 99 }))).toBeNull();
  });

  it('a submitted claim keeps its snapshot; a draft is re-priced only in the preview', async () => {
    const trip = (over = {}) => ({ projectId, transportType: 'PRIVATE', startAt: '2026-05-10T02:30:00.000Z', endAt: '2026-05-10T08:30:00.000Z', vehicle: { type: 'CAR' }, odoStart: { reading: 1000 }, odoEnd: { reading: 1100 }, ...over });
    const draft = await api().post('/api/v1/recce-cost/trips').set(as('REC')).send(trip());
    expect(draft.status).toBe(201);
    const km = draft.body.data.calc.transport;
    expect(km).toBe(400); // 100 km x 4 (the version in force on that date)
    const prev = await api().post('/api/v1/recce-cost/rates/preview').set(as('FIN')).send({
      ...base, stayRule: 'DISTANCE_AND_DURATION', localAllowance: { amount: 150, unit: 'PER_PERSON' }, longDistanceWarnKm: 400, effectiveFrom: '2026-04-01T00:00:00+05:30', kmRate: 5, reason: 'Preview only',
    });
    expect(prev.status).toBe(200);
    expect(prev.body.data.claims.openAffected).toBe(1);
    expect(prev.body.data.claims.totalChange).toBe(100);
    expect(prev.body.data.changes.some((c: { field: string }) => c.field === 'kmRate')).toBe(true);
    // preview never saved anything
    expect((await api().get('/api/v1/recce-cost/rates/history').set(as('FIN'))).body.data).toHaveLength(3);
    expect((await api().post('/api/v1/recce-cost/rates/preview').set(as('REC')).send(base)).status).toBe(403);
  });
});

describe('bus fare master', () => {
  const fare = { fromCity: 'Chennai', toCity: 'Madurai', category: 'EXPRESS', oneWayFare: 540, effectiveFrom: '2026-02-01T00:00:00+05:30', source: 'Counter enquiry 1 Feb 2026', lastVerifiedOn: '2026-02-01' };
  const post = (b: object, who = 'FIN') => api().post('/api/v1/recce-cost/bus-fares').set(as(who)).send(b);
  const look = async (q: Record<string, string>) => (await api().get('/api/v1/recce-cost/bus-fares/lookup').query(q).set(as('REC'))).body.data;

  it('a missing fare says "Fare not configured" and is never guessed', async () => {
    const r = await look({ from: 'Chennai', to: 'Madurai', category: 'EXPRESS' });
    expect(r).toMatchObject({ configured: false, message: 'Fare not configured' });
  });

  it('validation and permissions', async () => {
    expect((await post(fare, 'REC')).status).toBe(403);
    expect((await post({ ...fare, toCity: 'chennai' })).status).toBe(422);
    expect((await post({ ...fare, oneWayFare: -5 })).status).toBe(422);
    expect((await post({ ...fare, source: '' })).status).toBe(422);
    expect((await post({ ...fare, lastVerifiedOn: '2099-01-01' })).status).toBe(422);
    expect((await post({ ...fare, category: 'LUXURY' })).status).toBe(422);
  });

  it('first fare, then revisions need a reason and keep the older rows', async () => {
    expect((await post(fare)).status).toBe(201);
    expect(await look({ from: ' chennai ', to: 'MADURAI', category: 'express' })).toMatchObject({ configured: true, oneWayFare: 540 });
    const noReason = await post({ ...fare, oneWayFare: 580, effectiveFrom: '2026-06-01T00:00:00+05:30' });
    expect(noReason.status).toBe(422);
    expect((await post({ ...fare, oneWayFare: 580, effectiveFrom: '2026-06-01T00:00:00+05:30', reason: 'Fare revision' })).status).toBe(201);
    expect((await post({ ...fare, oneWayFare: 600, reason: 'Same instant' })).status).toBe(409);
    expect((await look({ from: 'Chennai', to: 'Madurai', category: 'EXPRESS', at: '2026-05-01' })).oneWayFare).toBe(540);
    expect((await look({ from: 'Chennai', to: 'Madurai', category: 'EXPRESS', at: '2026-07-01' })).oneWayFare).toBe(580);
    const key = 'chennai|madurai|EXPRESS';
    const h = (await api().get('/api/v1/recce-cost/bus-fares/history').query({ routeKey: key }).set(as('FIN'))).body.data;
    expect(h.map((x: { oneWayFare: number }) => x.oneWayFare)).toEqual([580, 540]);
    expect(h[0]).toMatchObject({ previousFare: 540, reason: 'Fare revision', createdBy: 'FIN', state: 'CURRENT' });
    const list = (await api().get('/api/v1/recce-cost/bus-fares').set(as('FIN'))).body.data;
    expect(list.filter((x: { routeKey: string }) => x.routeKey === key)).toHaveLength(1);
  });

  it('deactivating a fare makes the route "Fare not configured" again', async () => {
    expect((await post({ ...fare, oneWayFare: 580, active: false, effectiveFrom: '2026-08-01T00:00:00+05:30', reason: 'Service withdrawn' })).status).toBe(201);
    expect(await look({ from: 'Chennai', to: 'Madurai', category: 'EXPRESS', at: '2026-09-01' })).toMatchObject({ configured: false, message: 'Fare not configured' });
    expect((await look({ from: 'Chennai', to: 'Madurai', category: 'EXPRESS', at: '2026-07-01' })).configured).toBe(true);
  });

  it('bus fare rows are immutable', async () => {
    const { BusFare } = await import('../src/modules/recce-cost/recceCost.model');
    await expect(BusFare.updateOne({}, { oneWayFare: 1 })).rejects.toThrow(/cannot be changed/);
    await expect(BusFare.deleteOne({})).rejects.toThrow(/cannot be changed/);
  });

  it('Excel/CSV import: new, revised, unchanged and bad rows are reported; empty fare is never guessed', async () => {
    const csv = [
      'From City,To City,Category,One Way Fare,Effective From,Source,Last Verified,Active',
      'Salem,Coimbatore,ORDINARY,120,2026-02-01,Depot sheet,2026-02-01,Yes',
      'Chennai,Madurai,EXPRESS,580,2026-06-01,Same as stored,2026-06-01,Yes',
      'Salem,Trichy,ORDINARY,,2026-02-01,Depot sheet,2026-02-01,Yes',
      'Erode,Erode,ORDINARY,50,2026-02-01,Depot sheet,2026-02-01,Yes',
      'Theni,Madurai,DELUXE,95,01-02-2026,Depot sheet,01-02-2026,Yes',
    ].join('\n');
    expect((await api().post('/api/v1/recce-cost/bus-fares/import').set(as('REC')).attach('file', Buffer.from(csv), 'f.csv')).status).toBe(403);
    expect((await api().post('/api/v1/recce-cost/bus-fares/import').set(as('FIN')).attach('file', Buffer.from('x'), 'f.txt')).status).toBe(400);
    const r = await api().post('/api/v1/recce-cost/bus-fares/import').set(as('FIN')).attach('file', Buffer.from(csv), 'f.csv');
    expect(r.status).toBe(200);
    expect(r.body.data.created).toBe(2);
    expect(r.body.data.skipped.map((s: { row: number }) => s.row)).toEqual([3, 4, 5]);
    expect((await look({ from: 'Theni', to: 'Madurai', category: 'DELUXE' })).oneWayFare).toBe(95);
    expect((await look({ from: 'Salem', to: 'Trichy', category: 'ORDINARY' })).configured).toBe(false);
    const again = await api().post('/api/v1/recce-cost/bus-fares/import').set(as('FIN')).attach('file', Buffer.from(csv), 'f.csv');
    expect(again.body.data.created + again.body.data.revised).toBe(0);
    expect((await api().get('/api/v1/recce-cost/bus-fares/sample').set(as('FIN'))).status).toBe(200);
  });
});
