import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import type { Express } from 'express';
import { DEFAULT_RATES as C, calculateLeg, suggestTransport } from '../src/modules/costing/costing.calc';
import { chainRoute, mergeRuns } from '../src/modules/costing/costing.chain';
import { roadKm } from '../src/modules/allocation/allocation.geo';

/**
 * The real case (2026-11-18 / 19, project 22072803): shops in Ariyalur (3) and Perambalur (2), start point Adinn Factory, Madurai. The
 * planner made 3 areas (the 3rd Ariyalur shop is 44 km from the other two) and priced each as its own round trip of about 420 to 530 km:
 * 1,374 km in all, against the 1,030 km the in-house person really travelled. Areas on the same road are now done in ONE run when that is
 * cheaper: Ariyalur 1 + Ariyalur 2 are one trip of about 533 km, shared by shops.
 */
const FACTORY = { lat: 9.9948625, lng: 78.0393906 };
const ARIYALUR_1 = [{ lat: 11.269592, lng: 79.3865526 }, { lat: 11.3124738, lng: 79.4393068 }];
const ARIYALUR_2 = [{ lat: 11.1403677, lng: 79.07445 }];
const PERAMBALUR = [{ lat: 11.0529147, lng: 78.8808043 }, { lat: 11.235199, lng: 78.8645232 }];
const a1 = { key: 'a1', shops: 2, pts: ARIYALUR_1 };
const a2 = { key: 'a2', shops: 1, pts: ARIYALUR_2 };
const per = { key: 'per', shops: 2, pts: PERAMBALUR };
const solo = (a: { pts: { lat: number; lng: number }[] }) => chainRoute(FACTORY, [a as never]).km;

describe('the route of one run through several areas (pure)', () => {
  it('two neighbouring areas in one run are far shorter than two round trips', () => {
    const together = chainRoute(FACTORY, [a1, a2]).km;
    expect(together).toBeLessThan(solo(a1) + solo(a2) - 300);
    expect(together).toBeGreaterThanOrEqual(Math.max(solo(a1), solo(a2)));
  });
  it('visits every shop and comes back: the km are the road through the stops plus the way home', () => {
    const r = chainRoute(FACTORY, [a1, a2]);
    expect(r.stops).toHaveLength(3);
    let at = FACTORY, km = 0;
    for (const p of r.stops) { km += roadKm(at, p); at = p; }
    km += roadKm(at, FACTORY);
    expect(r.km).toBeCloseTo(km, 0);
  });
  it('the shortest order is chosen whatever order the areas are given in', () => {
    expect(chainRoute(FACTORY, [a1, a2, per]).km).toBe(chainRoute(FACTORY, [per, a2, a1]).km);
    expect(chainRoute(FACTORY, [a1, a2, per]).order).toHaveLength(3);
  });
  it('areas without a map position are left out of the route', () => {
    expect(chainRoute(FACTORY, [a1, { key: 'x', shops: 4, pts: [] }]).order).toEqual(['a1']);
  });
});

describe('which areas share a run (pure savings merge)', () => {
  const area = (key: string, baseline: number) => ({ key, shops: 1, pts: [{ lat: 10, lng: 78 }], baseline });
  it('joins two areas only when the joint run is cheaper than the two apart', () => {
    const runs = mergeRuns([area('a', 500), area('b', 400), area('c', 900)], (m) => {
      const k = m.map((x) => x.key).sort().join('');
      return { cost: { ab: 600, ac: 1500, bc: 1400, abc: 1900 }[k] ?? 9999, days: 1, ok: true };
    }, 2);
    expect(runs.map((r) => r.members.map((x) => x.key).sort().join('')).sort()).toEqual(['ab', 'c']);
    expect(runs.find((r) => r.members.length === 2)).toMatchObject({ cost: 600, baseline: 900 });
  });
  it('can grow a run to three areas while each addition saves', () => {
    const runs = mergeRuns([area('a', 500), area('b', 500), area('c', 500)], (m) => ({ cost: 300 + 150 * m.length, days: 1, ok: true }), 2);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.members).toHaveLength(3);
  });
  it('a vendor area (its baseline is the vendor price) joins the team only for a real saving', () => {
    const joined = mergeRuns([area('team', 700), area('vendor', 250)], () => ({ cost: 900, days: 1, ok: true }), 2);
    expect(joined).toHaveLength(1); // 700 + 250 = 950; the joint run costs 900, saving 50: the vendor area joins the team's run
  });
  it('keeps a vendor area apart when the extra km cost more than the vendor', () => {
    const runs = mergeRuns([area('team', 700), area('vendor', 250)], () => ({ cost: 1100, days: 1, ok: true }), 2);
    expect(runs).toHaveLength(2);
  });
  it('prefers the join of one district when it saves about as much, but never a join that saves nothing', () => {
    const d = (key: string, district: string) => ({ ...area(key, 700), district });
    const areas = [d('a1', 'X'), d('a2', 'X'), d('p', 'Y')];
    const same = (m: { district: string }[]) => new Set(m.map((x) => x.district)).size === 1;
    // a1+a2 saves 640, a2+p saves 650: about the same, so the district wins; then p stays alone (a1+a2+p saves nothing more)
    const price = (m: { key: string }[]) => ({ cost: { a1a2: 760, a2p: 750 }[m.map((x) => x.key).sort().join('')] ?? 2100, days: 1, ok: true });
    const prefer = mergeRuns(areas, price, 2, 1, same);
    expect(prefer.map((r) => r.members.map((x) => x.key).sort().join('')).sort()).toEqual(['a1a2', 'p']);
    // without the preference the larger saving (a2+p) is taken
    expect(mergeRuns(areas, price, 2, 1).map((r) => r.members.map((x) => x.key).sort().join('')).sort()).toEqual(['a1', 'a2p']);
    // a district join that saves far less than the other one does not win
    const far = (m: { key: string }[]) => ({ cost: { a1a2: 1300, a2p: 750 }[m.map((x) => x.key).sort().join('')] ?? 2100, days: 1, ok: true });
    expect(mergeRuns(areas, far, 2, 1, same).map((r) => r.members.map((x) => x.key).sort().join('')).sort()).toEqual(['a1', 'a2p']);
    // and a district join that saves nothing is not made at all
    const none = (m: unknown[]) => ({ cost: 700 * m.length + 100, days: 1, ok: true }); // every join costs ₹100 more than its areas apart
    expect(mergeRuns(areas, none, 2, 1, same)).toHaveLength(3);
  });
  it('best fit: a run of three is made when no pair saves but the three together do, which a pair-by-pair merge would miss', () => {
    const areas = [area('a', 700), area('b', 700), area('c', 700)];
    // each pair costs more than apart (1500 against 1400), the three together cost 1900 against 2100
    const price = (m: { key: string }[]) => ({ cost: m.length === 3 ? 1900 : 1500, days: 1, ok: true });
    const runs = mergeRuns(areas, price, 2);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.members).toHaveLength(3);
  });
  it('best fit: the cheapest whole plan wins even when another join saves more on its own', () => {
    // a b c d in a row: b+c saves most (400) and a pair-by-pair merge would take it first, leaving a and d alone: 600 + 500 + 500 = 1600.
    // a+b and c+d save 300 each: 700 + 700 = 1400, the cheaper plan.
    const areas = ['a', 'b', 'c', 'd'].map((k) => area(k, 500));
    const cost: Record<string, number> = { ab: 700, bc: 600, cd: 700 };
    const runs = mergeRuns(areas, (m) => ({ cost: cost[m.map((x) => x.key).sort().join('')] ?? 9999, days: 1, ok: true }), 2);
    expect(runs.map((r) => r.members.map((x) => x.key).sort().join('')).sort()).toEqual(['ab', 'cd']);
    expect(runs.reduce((t, r) => t + r.cost, 0)).toBe(1400);
  });
  it('never joins runs that last longer than the Admin maximum, or that are not allowed', () => {
    expect(mergeRuns([area('a', 500), area('b', 500)], () => ({ cost: 100, days: 3, ok: true }), 2)).toHaveLength(2);
    expect(mergeRuns([area('a', 500), area('b', 500)], () => ({ cost: 100, days: 1, ok: false }), 2)).toHaveLength(2);
    expect(mergeRuns([area('a', 500), area('b', 500)], () => null, 2)).toHaveLength(2);
  });
});

describe('the cost of an area that is one stop of a shared run (pure)', () => {
  const start = '2026-11-18T05:00';
  const end = '2026-11-19T22:00';
  const whole = (shops: number, km: number) => calculateLeg({ shops, distanceKm: 230, firstShopKm: 213, routeKm: km, tripStart: start, tripEnd: end }, C).inHouse;
  const stop = (shops: number, runShops: number, runKm: number) => calculateLeg({ shops, distanceKm: 230, firstShopKm: 213, routeKm: Math.round(runKm * (shops / runShops) * 100) / 100, tripStart: start, tripEnd: end, tripShare: shops / runShops, tripShops: runShops, tripKm: runKm }, C).inHouse;

  it('the areas of one run add up to the cost of the one run', () => {
    const run = whole(5, 564);
    const parts = [stop(2, 5, 564), stop(3, 5, 564)];
    expect(parts[0]!.total + parts[1]!.total).toBeCloseTo(run.total, 1);
    for (const k of ['food', 'stay', 'local', 'fuel'] as const) expect(parts[0]![k] + parts[1]![k]).toBeCloseTo(run[k], 1);
    expect(parts[0]!.routeKm + parts[1]!.routeKm).toBeCloseTo(564, 1);
    expect(parts[0]!.nights).toBe(run.nights); // each shows the whole trip's days and nights
  });
  it('the stay rule counts the shops of the whole run: a one-shop area of a 4-shop run still has the stay', () => {
    const lonely = calculateLeg({ shops: 1, distanceKm: 230, firstShopKm: 213, routeKm: 420, tripStart: start, tripEnd: end }, C).inHouse;
    expect(lonely.stay).toBe(0); // alone it has 1 shop (rule: 3+): no stay paid
    const inRun = stop(1, 4, 560);
    expect(inRun.stay).toBeGreaterThan(0);
    expect(inRun.stay).toBeCloseTo(whole(4, 560).stay / 4, 1);
  });
  it('the bike limit is judged on the whole run, not on the area share of its km', () => {
    const rates = { ...C, bikeLimitWholeTrip: 1, bikeMaxKm: 300 };
    expect(suggestTransport({ firstShopKm: 50, distanceKm: 50, routeKm: 120 }, rates).transport).toBe('BIKE');
    expect(suggestTransport({ firstShopKm: 50, distanceKm: 50, routeKm: 120, tripKm: 560 }, rates).transport).toBe('BUS');
  });
  it('a leg without trip fields is priced exactly as before', () => {
    const plain = calculateLeg({ shops: 5, distanceKm: 230, firstShopKm: 213, routeKm: 564, tripStart: start, tripEnd: end }, C).inHouse;
    const same = calculateLeg({ shops: 5, distanceKm: 230, firstShopKm: 213, routeKm: 564, tripStart: start, tripEnd: end, tripShare: 1, tripShops: 5, tripKm: 564 }, C).inHouse;
    expect(same.total).toBe(plain.total);
  });
});

// ---------------------------------------------------------------- through the API, on an in-memory database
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

describe('Admin rate: the longest shared run', () => {
  it('defaults to 2 field days; 0 and 8 are refused', async () => {
    const cur = (await api().get('/api/v1/recce-cost/rates').set(as('ADMIN'))).body.data.rates;
    expect(cur.maxTripDays).toBe(2);
    const body = (over: object) => ({ effectiveFrom: '2026-02-01T00:00:00+05:30', kmRate: 3, breakfast: { from: '07:00', to: '10:00', amount: 100 }, lunch: { from: '14:00', to: '16:00', amount: 100 }, dinner: { from: '20:00', to: '22:00', amount: 100 }, dailyFoodMax: 300, mealMinOverlapMinutes: 60, stayDistanceKm: 200, stayDurationHours: 6, stayPerNight: 400, stayMaxAmount: 4000, receiptRequiredAbove: 100, adminApprovalAbove: 5000, maxTripKm: 1000, reason: 'x', ...over });
    expect((await api().post('/api/v1/recce-cost/rates').set(as('FIN')).send(body({ maxTripDays: 0 }))).status).toBe(422);
    expect((await api().post('/api/v1/recce-cost/rates').set(as('FIN')).send(body({ maxTripDays: 8 }))).status).toBe(422);
  });
});

describe('the planner: the Ariyalur and Perambalur case', () => {
  let projectId = '';
  const cost = () => `/api/v1/projects/${projectId}/cost`;
  const schedule = { start: '2026-11-18T06:00', end: '2026-11-19T18:00' };
  const suggest = (body: object = {}) => api().post(`${cost()}/suggest`).set(as('ADMIN')).send({ schedule, ...body });
  type Prop = { key: string; name: string; district: string; shops: number; routeKm: number; inHouse: { total: number; nights: number; days: number }; recommended: { channel: string; total: number }; reasons: string[]; trip: null | { key: string; number: number; shops: number; routeKm: number; share: number; tripCost: number; separateCost: number; saving: number; areas: { key: string }[] } };
  const props = (r: { body: { data: { proposals: Prop[] } } }) => r.body.data.proposals;
  const apart = async () => props(await suggest({ separateAreas: Object.fromEntries(props(await suggest()).map((p) => [p.key, true])) }));
  const sum = (list: Prop[], f: (p: Prop) => number) => list.reduce((a, p) => a + f(p), 0);
  /** The 1-shop Ariyalur area (the shop 44 km from the other two) and the Perambalur area: the two that end up in one run. */
  const runMembers = (list: Prop[]) => list.filter((p) => p.trip);

  beforeAll(async () => {
    const { Project } = await import('../src/modules/projects/project.model');
    const { Site } = await import('../src/modules/sites/site.model');
    projectId = (await api().post('/api/v1/projects').set(as('BD')).send({ clientId, campaign: 'Dalmia recce', status: 'DRAFT', requirementType: 'SHOP_DETAILS', expectedShops: 5, startDate: '2026-11-01', targetDate: '2026-12-01', district: 'Ariyalur', contacts: [contact] })).body.data._id;
    await Project.updateOne({ _id: projectId }, { originName: 'Adinn Factory', originLat: FACTORY.lat, originLng: FACTORY.lng });
    const shops = [...ARIYALUR_1.map((p) => ['Ariyalur', p]), ...ARIYALUR_2.map((p) => ['Ariyalur', p]), ...PERAMBALUR.map((p) => ['Perambalur', p])] as [string, { lat: number; lng: number }][];
    await Site.insertMany(shops.map(([district, p], i) => ({ project: projectId, siteCode: `DAL-${i + 1}`, seq: i + 1, scenario: 'MEASUREMENT_REQUIRED', shopName: `${district} shop ${i + 1}`, address1: '1 Main Road', opsApproval: 'APPROVED', district, lat: p.lat, lng: p.lng })));
  });

  it('on their own round trips the 5 shops are 3 areas of about 420 to 530 km each (the old plan: 1,374 km)', async () => {
    const alone = await apart();
    expect(alone).toHaveLength(3);
    expect(alone.every((p) => p.trip === null)).toBe(true);
    expect(sum(alone, (p) => p.routeKm)).toBeGreaterThan(1300);
    expect(sum(alone, (p) => p.routeKm)).toBeLessThan(1450);
  });

  it('chained, a far area is done in one run with the area beside it, even across a district border, and the plan costs less', async () => {
    const r = await suggest();
    expect(r.status, JSON.stringify(r.body).slice(0, 300)).toBe(200);
    const list = props(r);
    const alone = await apart();
    const run = runMembers(list);
    expect(run).toHaveLength(2);
    // Ariyalur's single shop and the two Perambalur shops lie on the same road: one run, two districts.
    expect(new Set(run.map((p) => p.district))).toEqual(new Set(['Ariyalur', 'Perambalur']));
    expect(run.map((p) => p.shops).sort()).toEqual([1, 2]);
    expect(run[0]!.trip!.key).toBe(run[1]!.trip!.key);
    expect(run[0]!.trip).toMatchObject({ number: 1, shops: 3 });
    // The areas of the run are listed in the order the team visits them (Perambalur is on the way to Ariyalur), each with its own round trip km and price.
    const visit = run[0]!.trip!.areas as unknown as { key: string; name: string; shops: number; soloKm: number; soloTotal: number }[];
    expect(visit.map((a) => a.name.split(' ')[0])).toEqual(['Perambalur', 'Ariyalur']);
    expect(visit.map((a) => a.shops)).toEqual([2, 1]);
    for (const a of visit) { expect(a.soloKm).toBeGreaterThan(400); expect(a.soloTotal).toBeGreaterThan(700); }
    expect(visit.reduce((s, a) => s + a.soloTotal, 0)).toBeGreaterThan(run[0]!.trip!.tripCost + 500);
    // The run's km are split by shops and add up to the run (about 457 km instead of 426 + 418).
    expect(sum(run, (p) => p.routeKm)).toBeCloseTo(run[0]!.trip!.routeKm, 1);
    expect(run[0]!.trip!.routeKm).toBeGreaterThan(420);
    expect(run[0]!.trip!.routeKm).toBeLessThan(500);
    // The areas of the run add up to the cost of the run, which is far under the two round trips.
    expect(sum(run, (p) => p.inHouse.total)).toBeCloseTo(run[0]!.trip!.tripCost, 0);
    expect(run[0]!.trip!.saving).toBeGreaterThan(500);
    expect(run[0]!.trip!.tripCost).toBeLessThan(run[0]!.trip!.separateCost - 500);
    // The other Ariyalur area keeps its own round trip (the 533 km run with it would not fit one day's duty hours).
    expect(list.filter((p) => !p.trip)).toHaveLength(1);
    expect(list.find((p) => !p.trip)!.shops).toBe(2);
    expect(r.body.data.totals.trips).toBe(1);
    expect(r.body.data.totals.suggested).toBeLessThan(sum(alone, (p) => p.recommended.total) - 500);
    // In plain words, and every area of the run is in-house.
    expect(run[0]!.reasons.join(' ')).toMatch(/Trip 1: .* \+ .* are done in one run \(3 shops, about 4\d\d km/);
    expect(run.every((p) => p.recommended.channel === 'IN_HOUSE')).toBe(true);
  });

  it('the whole plan is about what the in-house person really travelled (1,030 km), not the old 1,374 km', async () => {
    expect(sum(props(await suggest()), (p) => p.routeKm)).toBeLessThan(1050);
  });

  it('"do separately" keeps an area on its own round trip', async () => {
    const run = runMembers(props(await suggest()));
    const r = props(await suggest({ separateAreas: { [run[0]!.key]: true } }));
    expect(r.find((p) => p.key === run[0]!.key)!.trip).toBeNull();
  });

  it('an area handed to a vendor by Operations is left out of the run', async () => {
    const run = runMembers(props(await suggest()));
    const r = props(await suggest({ overrides: { [run[0]!.key]: '64b7f0f0f0f0f0f0f0f0f0f0' } }));
    expect(r.find((p) => p.key === run[0]!.key)!.trip).toBeNull();
    expect(r.find((p) => p.key === run[1]!.key)!.trip).toBeNull(); // nobody left to share with
  });

  it('vendors only: no shared runs at all', async () => {
    const r = await suggest({ mode: 'VENDOR' });
    expect(props(r).every((p) => p.trip === null)).toBe(true);
    expect(r.body.data.totals.trips).toBe(0);
  });

  it('Admin allows a run of one field day only: a run that needs a night is not made, a day-trip run still is', async () => {
    let ver = 0;
    const save = (over: object) => api().post('/api/v1/recce-cost/rates').set(as('FIN')).send({
      effectiveFrom: `2026-03-${String(++ver).padStart(2, '0')}T00:00:00+05:30`, kmRate: 3, breakfast: { from: '07:00', to: '10:00', amount: 100 }, lunch: { from: '14:00', to: '16:00', amount: 100 }, dinner: { from: '20:00', to: '22:00', amount: 100 },
      dailyFoodMax: 300, mealMinOverlapMinutes: 60, stayDistanceKm: 200, stayDurationHours: 6, stayPerNight: 400, stayMaxAmount: 4000, receiptRequiredAbove: 100, adminApprovalAbove: 5000, maxTripKm: 1000, reason: 'Run length', ...over,
    });
    expect((await save({ maxTripDays: 1 })).status).toBe(201);
    expect(runMembers(props(await suggest())).length).toBe(2); // the 457 km run is one day (05:00 to 22:00)
    expect((await save({ maxTripDays: 1, maxDutyHours: 12 })).status).toBe(201); // a 12 hour duty day: the far run needs a night, and only one day is allowed
    expect(runMembers(props(await suggest()))).toHaveLength(0);
    expect((await save({})).status).toBe(201); // back to the company defaults for the tests below
  });

  it('the two Ariyalur areas are not one run at the company speed, and the card says why in hours and rupees', async () => {
    const list = props(await suggest());
    const ariyalur = list.filter((p) => p.district === 'Ariyalur');
    expect(ariyalur).toHaveLength(2);
    const lone = ariyalur.find((p) => !p.trip)!; // the 2-shop area; the 1-shop area went with Perambalur
    const why = lone.reasons.find((r) => /^Not one run with/.test(r));
    expect(why, lone.reasons.join(' | ')).toBeTruthy();
    expect(why).toMatch(/same district\): together 3 shops, about 5\d\d km, one day would need about 1[78]\.\d hours on duty \(the limit is 16\); with a night it costs ₹2\d{3} against ₹1[45]\d\d apart/);
    // the other Ariyalur area, which did join Perambalur, says the same about its neighbour
    expect(ariyalur.find((p) => p.trip)!.reasons.some((r) => /^Not one run with .* \(same district\)/.test(r))).toBe(true);
    // the Perambalur area has no neighbour of its own district, so no such line
    expect(list.find((p) => p.district === 'Perambalur')!.reasons.some((r) => /^Not one run with/.test(r))).toBe(false);
  });

  it('when Ariyalur 1 + 2 fit one day (a faster bus day), the district is ONE run and Perambalur is its own day trip', async () => {
    let ver = 0;
    const save = (over: object) => api().post('/api/v1/recce-cost/rates').set(as('FIN')).send({
      effectiveFrom: `2026-04-${String(++ver).padStart(2, '0')}T00:00:00+05:30`, kmRate: 3, breakfast: { from: '07:00', to: '10:00', amount: 100 }, lunch: { from: '14:00', to: '16:00', amount: 100 }, dinner: { from: '20:00', to: '22:00', amount: 100 },
      dailyFoodMax: 300, mealMinOverlapMinutes: 60, stayDistanceKm: 200, stayDurationHours: 6, stayPerNight: 400, stayMaxAmount: 4000, receiptRequiredAbove: 100, adminApprovalAbove: 5000, maxTripKm: 1000, reason: 'Faster bus day', ...over,
    });
    expect((await save({ avgSpeedKmph: 50 })).status).toBe(201);
    const list = props(await suggest());
    const ariyalur = list.filter((p) => p.district === 'Ariyalur');
    const perambalur = list.find((p) => p.district === 'Perambalur')!;
    // Ariyalur's two areas (3 shops, one road, about 533 km) are ONE trip
    expect(ariyalur.every((p) => p.trip)).toBe(true);
    expect(ariyalur[0]!.trip!.key).toBe(ariyalur[1]!.trip!.key);
    expect(ariyalur[0]!.trip).toMatchObject({ shops: 3, number: 1 });
    expect(ariyalur[0]!.trip!.routeKm).toBeGreaterThan(500);
    expect(ariyalur[0]!.trip!.routeKm).toBeLessThan(560);
    expect(ariyalur.reduce((a, p) => a + p.inHouse.nights, 0)).toBe(0); // one day trip, no night
    // Perambalur goes on its own day, on its own round trip, as on the paper bill
    expect(perambalur.trip).toBeNull();
    expect(perambalur.routeKm).toBeGreaterThan(400);
    expect(perambalur.routeKm).toBeLessThan(440);
    // about the real 1,030 km of the two days, and the plan costs about what it did before
    expect(sum(list, (p) => p.routeKm)).toBeLessThan(1000);
    expect(list.every((p) => p.reasons.every((r) => !/^Not one run with/.test(r)))).toBe(true); // nothing to explain
    expect((await save({})).status).toBe(201); // back to the company speed for the tests below
  });

  it('applied to the plan: each area keeps its share, the run is listed, and the saved numbers equal the suggestion', async () => {
    const proposals = props(await suggest());
    const run = runMembers(proposals);
    const ap = await suggest({ apply: true });
    expect(ap.status).toBe(200);
    expect(ap.body.data.totals.trips).toBe(1);
    const view = (await api().get(cost()).set(as('ADMIN'))).body.data;
    type Leg = { key: string; district: string; shops: number; routeKm: number; channel: string; trip?: { key: string; shops: number; km: number; solo: { routeKm: number } }; calc: { inHouse: { total: number; nights: number } } };
    const legs = view.plan.legs as Leg[];
    const mine = legs.filter((l) => l.trip);
    expect(mine).toHaveLength(2);
    expect(mine.every((l) => l.channel === 'IN_HOUSE' && l.trip!.shops === 3)).toBe(true);
    for (const l of mine) {
      const p = run.find((x) => x.key === l.key)!;
      expect(l.calc.inHouse.total).toBeCloseTo(p.inHouse.total, 1);
      expect(l.routeKm).toBeCloseTo(p.routeKm, 1);
      expect(l.trip!.solo.routeKm).toBeGreaterThan(l.routeKm); // what it was on its own round trip
    }
    expect(view.trips).toHaveLength(1);
    expect(view.trips[0]).toMatchObject({ shops: 3 });
    expect(view.trips[0].areas).toHaveLength(2);
    // saved plan: the same visiting order (Perambalur first), each area with its share of km and rupees and its own round trip km
    expect((view.trips[0].areas as { name: string; km: number; total: number; soloKm: number }[]).map((a) => a.name.split(' ')[0])).toEqual(['Perambalur', 'Ariyalur']);
    expect((view.trips[0].areas as { km: number }[]).reduce((s, a) => s + a.km, 0)).toBeCloseTo(view.trips[0].km, 1);
    expect((view.trips[0].areas as { soloKm: number }[]).every((a) => a.soloKm > 400)).toBe(true);
    expect(view.trips[0].total).toBeCloseTo(sum(mine as unknown as Prop[], (l) => (l as unknown as Leg).calc.inHouse.total), 1);
    // the total of the plan is the cheaper one
    expect(view.totals.chosenTotal).toBeLessThan(2000);
  });

  it('changing the dates of one area of a run changes the whole run (same dates, same stay), and its areas still add up', async () => {
    const before = (await api().get(cost()).set(as('ADMIN'))).body.data;
    const mine = (before.plan.legs as { key: string; trip?: unknown; tripStart: string; tripEnd: string }[]).filter((l) => l.trip);
    const first = mine[0]!;
    expect(first.tripEnd.slice(11)).toBe('22:00'); // the day trip
    const later = `${first.tripEnd.slice(0, 8)}${String(Number(first.tripEnd.slice(8, 10)) + 1).padStart(2, '0')}${first.tripEnd.slice(10)}`;
    const r = await api().put(`${cost()}/legs/${encodeURIComponent(first.key)}/trip`).set(as('ADMIN')).send({ tripStart: first.tripStart, tripEnd: later, stayOverride: null, stayAmountOverride: null, reason: 'Client asked for one more day' });
    expect(r.status, JSON.stringify(r.body).slice(0, 300)).toBe(200);
    type Leg = { key: string; trip?: unknown; tripEnd: string; calc: { inHouse: { total: number; nights: number; stay: number } } };
    const legs = (r.body.data.plan.legs as Leg[]).filter((l) => l.trip);
    expect(new Set(legs.map((l) => l.tripEnd))).toEqual(new Set([later]));
    expect(legs.map((l) => l.calc.inHouse.nights)).toEqual([1, 1]);
    // the 3 shops of the run allow the stay although one area has a single shop; it is split by shops
    expect(legs.every((l) => l.calc.inHouse.stay > 0)).toBe(true);
    expect(r.body.data.trips[0].total).toBeCloseTo(legs.reduce((a, l) => a + l.calc.inHouse.total, 0), 1);
    expect(r.body.data.trips[0]).toMatchObject({ days: 2, nights: 1 });
  });

  it('giving one area of a run to a vendor undoes the run: the other area is priced on its own round trip again', async () => {
    const { Vendor } = await import('../src/modules/vendors/vendor.model');
    await Vendor.create({ code: 'VND-TRP1', name: 'Ariyalur Recce Works', nameKey: 'ariyalur recce works', type: 'ORGANIZATION', zohoContactId: 'z-VND-TRP1', mobile: '9000000411', district: 'Ariyalur', skills: [], ratePerShop: 250, farRatePerShop: 300, status: 'ACTIVE', availability: 'BUSY' }); // busy: never suggested by the planner, but Operations can still pick this vendor
    const v = await Vendor.findOne({ code: 'VND-TRP1' }).lean();
    const alone = await apart();
    expect((await suggest({ apply: true })).status).toBe(200); // a fresh plan: the planner's dates again
    const view0 = (await api().get(cost()).set(as('ADMIN'))).body.data;
    const run = (view0.plan.legs as { key: string; district: string; shops: number; trip?: unknown }[]).filter((l) => l.trip);
    const toVendor = run.find((l) => l.district === 'Ariyalur')!;
    const stays = run.find((l) => l.district === 'Perambalur')!;
    const r = await api().post(`${cost()}/choose`).set(as('ADMIN')).send({ areaKey: toVendor.key, channel: 'VENDOR', vendorId: String(v!._id) });
    expect(r.status, JSON.stringify(r.body).slice(0, 300)).toBe(200);
    const legs = r.body.data.plan.legs as { key: string; trip?: unknown; routeKm: number; calc: { inHouse: { total: number } } }[];
    expect(legs.every((l) => !l.trip)).toBe(true);
    expect(r.body.data.trips).toHaveLength(0);
    const was = alone.find((p) => p.key === stays.key)!;
    const now = legs.find((l) => l.key === stays.key)!;
    expect(now.routeKm).toBeCloseTo(was.routeKm, 1);
    expect(now.calc.inHouse.total).toBeCloseTo(was.inHouse.total, 1);
    const history = (await api().get(`${cost()}/history`).set(as('ADMIN'))).body.data;
    expect(JSON.stringify(history)).toMatch(/Shared trip/);
  });

  it('editing the shops of an area undoes its run', async () => {
    expect((await suggest({ apply: true })).status).toBe(200);
    const view = (await api().get(cost()).set(as('ADMIN'))).body.data;
    expect(view.trips).toHaveLength(1);
    const legs = view.plan.legs as { key: string; district: string; shops: number; trip?: unknown }[];
    const perambalur = legs.find((l) => l.district === 'Perambalur')!;
    const shops = (await api().get(`${cost()}/shops`).set(as('ADMIN'))).body.data as { id: string; planArea: string | null }[];
    const moving = shops.find((s) => s.planArea === perambalur.key)!;
    const r = await api().post(`${cost()}/edit-shops`).set(as('ADMIN')).send({ areaKey: perambalur.key, remove: [moving.id], reason: 'Shop closed' });
    expect(r.status, JSON.stringify(r.body).slice(0, 300)).toBe(200);
    expect(r.body.data.trips).toHaveLength(0);
    expect((r.body.data.plan.legs as { trip?: unknown }[]).every((l) => !l.trip)).toBe(true);
  });

  it('a plan saved before this change (no run on any area) is read and priced as it always was', async () => {
    expect((await suggest({ apply: true, separateAreas: Object.fromEntries(props(await suggest()).map((p) => [p.key, true])) })).status).toBe(200);
    const view = (await api().get(cost()).set(as('ADMIN'))).body.data;
    expect(view.trips).toEqual([]);
    expect((view.plan.legs as { trip?: unknown }[]).every((l) => !l.trip)).toBe(true);
    expect(view.totals.chosenTotal).toBeGreaterThan(2000);
  });
});

describe('shops that are not on the map', () => {
  it('are never put in a shared run (their km are unknown)', async () => {
    const { Project } = await import('../src/modules/projects/project.model');
    const { Site } = await import('../src/modules/sites/site.model');
    const id = (await api().post('/api/v1/projects').set(as('BD')).send({ clientId, campaign: 'No pins', status: 'DRAFT', requirementType: 'SHOP_DETAILS', expectedShops: 4, startDate: '2026-11-01', targetDate: '2026-12-01', district: 'Theni', contacts: [contact] })).body.data._id;
    await Project.updateOne({ _id: id }, { originName: 'Adinn Factory', originLat: FACTORY.lat, originLng: FACTORY.lng });
    await Site.insertMany(['Theni', 'Karur', 'Salem', 'Erode'].map((district, i) => ({ project: id, siteCode: `NP-${i + 1}`, seq: i + 1, scenario: 'MEASUREMENT_REQUIRED', shopName: `${district} shop`, address1: '1 Main Road', opsApproval: 'APPROVED', district })));
    const r = await api().post(`/api/v1/projects/${id}/cost/suggest`).set(as('ADMIN')).send({ schedule: { start: '2026-11-18T06:00', end: '2026-11-19T18:00' } });
    expect(r.status, JSON.stringify(r.body).slice(0, 300)).toBe(200);
    expect(r.body.data.totals.trips).toBe(0);
    expect((r.body.data.proposals as { trip: unknown }[]).every((p) => p.trip === null)).toBe(true);
  });
});
