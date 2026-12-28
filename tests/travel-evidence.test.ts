import { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import type { Express } from 'express';

let mongod: MongoMemoryServer;
let app: Express;
let disconnectDb: () => Promise<unknown>;
let root: string;
const tokens: Record<string, string> = {};
const uid: Record<string, string> = {};
const as = (r: string) => ({ Authorization: `Bearer ${tokens[r]}` });
const api = () => request(app);
const vendor: Record<string, string> = {};
let clientId = '';
let counter = 0;
const contact = { name: 'Suresh Kumar', email: 'suresh@client.example', phone: '9876543210' };

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'signage-travel-'));
  process.env.NODE_ENV = 'test';
  process.env.SHOP_CONTACT_VERIFICATION = 'false';
  process.env.PROJECT_LIFECYCLE = 'true'; // the test config switches it off for the older suites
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
  for (const [key, role] of [['BD', 'BD'], ['OPS', 'OPERATIONS'], ['EXEC', 'RECCE_EXECUTIVE'], ['EXEC2', 'RECCE_EXECUTIVE'], ['FIN', 'FINANCE'], ['ADMIN', 'SUPER_ADMIN'], ['COORD', 'RECCE_COORDINATOR'], ['CS', 'CLIENT_SERVICING'], ['VEND', 'VENDOR']] as const) {
    const u = await User.create({ name: key, email: `${key.toLowerCase()}@t.com`, role, passwordHash: await hashPassword('Passw0rd!x') });
    uid[key] = String(u._id);
    tokens[key] = (await api().post('/api/v1/auth/login').send({ email: `${key.toLowerCase()}@t.com`, password: 'Passw0rd!x' })).body.data.accessToken;
  }
  clientId = (await api().post('/api/v1/clients').set(as('BD')).send({ name: 'Travel Client', code: 'TRV' })).body.data._id;
  const v = (await api().post('/api/v1/vendors').set(as('OPS')).send({ name: 'Madurai Signs', type: 'ORGANIZATION', contactPerson: 'Contact', gstin: '33ABCDE1234F1Z5', mobile: '9000000011', district: 'Madurai' })).body.data._id;
  await api().put(`/api/v1/vendors/${v}/kyc`).set(as('OPS')).send({ pan: true, gst: true, bank: true, address: true });
  await api().post(`/api/v1/vendors/${v}/status`).set(as('OPS')).send({ status: 'ACTIVE' });
  vendor.A = v;
}, 120_000);
afterAll(async () => {
  await disconnectDb();
  await mongod.stop();
  fs.rmSync(root, { recursive: true, force: true });
});


const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);


const GPS = { lat: 9.9, lng: 78.1, accuracy: 12 };
let seq = 0;
const k = () => `travel-key-${Date.now()}-${++seq}`;

async function makeProject(n: number, person = 'EXEC') {
  counter++;
  const projectId = (await api().post('/api/v1/projects').set(as('BD')).send({ clientId, campaign: `Travel ${counter}`, status: 'DRAFT', requirementType: 'SHOP_DETAILS', expectedShops: Math.max(n, 1), startDate: '2026-11-01', targetDate: '2026-12-01', district: 'Madurai', contacts: [contact] })).body.data._id as string;
  await api().post(`/api/v1/projects/${projectId}/assign`).set(as('BD')).send({ assigneeId: uid.OPS });
  const { Site } = await import('../src/modules/sites/site.model');
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const [created] = await Site.create([{ project: projectId, seq: i + 1, scenario: 'MEASUREMENT_REQUIRED', siteCode: `TR${counter}-S${i + 1}`, shopName: `T${counter}-${i}`, dealerName: `Dealer ${counter}-${i}`, district: 'Madurai', mobile: `9843${String(500000 + counter * 100 + i)}`, lat: 9.9, lng: 78.1, channel: 'IN_HOUSE', assignedTo: uid[person], assignedToAt: new Date() }]);
    ids.push(String(created!._id));
  }
  return { projectId, ids };
}
async function submitAll(ids: string[], who = 'EXEC') {
  const { RecceSubmission } = await import('../src/modules/recce-review/recceReview.model');
  const { Site } = await import('../src/modules/sites/site.model');
  for (const id of ids) {
    const site = await Site.findById(id).lean();
    await RecceSubmission.updateOne({ site: id }, { $set: { project: site!.project, site: id, assignee: uid[who], channel: site!.channel, status: 'SUBMITTED' } }, { upsert: true });
  }
}
const odo = (km: number, over: Record<string, unknown> = {}) => {
  const at = new Date();
  return { km, capturedAt: at.toISOString(), gps: { lat: 9.91, lng: 78.11, accuracy: 10, fixAt: at.toISOString(), provider: 'gps', ...(over.gps as object ?? {}) }, ...Object.fromEntries(Object.entries(over).filter(([x]) => x !== 'gps')) };
};
const T = (p: string) => `/api/v1/recce/travel/projects/${p}`;
function post(u: string, url: string, meta: Record<string, unknown>, photo: boolean | Buffer = true) {
  const r = api().post(url).set(as(u)).field('meta', JSON.stringify(meta));
  return photo ? r.attach('odometer', photo === true ? PNG : photo, { filename: 'odo.png', contentType: 'image/png' }) : r;
}
const startT = (u: string, p: string, mode: string, odometer?: unknown, key = k(), photo = true) => post(u, `${T(p)}/start`, { idempotencyKey: key, mode, gps: GPS, ...(odometer ? { odometer } : {}) }, odometer ? photo : false);
const endT = (u: string, p: string, odometer?: unknown, extra: Record<string, unknown> = {}, key = k(), kind = 'end') => post(u, `${T(p)}/${kind}`, { idempotencyKey: key, gps: GPS, ...(odometer ? { odometer } : {}), ...extra }, !!odometer);
const jStart = (u: string, p: string, kind: string, km: number, key = k()) => post(u, `${T(p)}/journeys/start`, { idempotencyKey: key, kind, odometer: odo(km) });
const jEnd = (u: string, p: string, id: string, km: number, key = k()) => post(u, `${T(p)}/journeys/${id}/end`, { idempotencyKey: key, odometer: odo(km) });
const state = (u: string, p: string) => api().get(T(p)).set(as(u));
const claims = (u: string, p: string, q = '') => api().get(`/api/v1/cost/petrol-claims?projectId=${p}${q}`).set(as(u));
const sessionsOf = async (p: string) => (await import('../src/modules/project-lifecycle/lifecycle.model')).ProjectWorkSession.find({ project: p }).lean();

beforeEach(async () => {
  // every test starts with nobody riding (a previous test may have left a journey open on purpose)
  const { BikeJourney } = await import('../src/modules/travel/travel.model');
  await BikeJourney.updateMany({ status: 'ACTIVE' }, { $set: { status: 'INCOMPLETE' } });
});

describe('in-house travel: Bike mode and odometer evidence', () => {
  it('refuses a Bike start without photo / reading / valid GPS and leaves no session', async () => {
    const p = await makeProject(1);
    expect((await startT('EXEC', p.projectId, 'BIKE')).body.error.code).toBe('ODOMETER_REQUIRED');
    expect((await startT('EXEC', p.projectId, 'BIKE', odo(10), k(), false)).body.error.code).toBe('ODOMETER_PHOTO_REQUIRED');
    for (const bad of [odo(-1), odo(1.234), { ...odo(5), km: 'abc' }]) expect((await startT('EXEC', p.projectId, 'BIKE', bad)).status).toBe(422);
    expect((await startT('EXEC', p.projectId, 'BIKE', odo(5, { gps: { lat: 0, lng: 0 } }))).body.error.code).toBe('GPS_REQUIRED');
    const stale = odo(5, { gps: { fixAt: new Date(Date.now() - 20 * 60000).toISOString() } });
    expect((await startT('EXEC', p.projectId, 'BIKE', stale)).body.error.code).toBe('GPS_STALE');
    expect((await post('EXEC', `${T(p.projectId)}/start`, { idempotencyKey: k(), mode: 'BIKE', gps: GPS, odometer: odo(5) }, Buffer.from('not an image'))).status).toBe(400);
    expect(await sessionsOf(p.projectId)).toHaveLength(0);
  });

  it('25 -> 52 km = INR 94.50 from the server; plain End needs the odometer; lower / equal readings', async () => {
    const p = await makeProject(1);
    const s = await startT('EXEC', p.projectId, 'BIKE', odo(25.5));
    expect(s.status).toBe(200);
    expect(s.body.data.travel.record).toMatchObject({ mode: 'BIKE', state: 'TRAVEL_IN_PROGRESS', status: 'INCOMPLETE_TRAVEL' });
    const plain = await api().post(`/api/v1/recce/projects/${p.projectId}/lifecycle/end`).set(as('EXEC')).send({ idempotencyKey: k() });
    expect(plain.body.error.code).toBe('ODOMETER_REQUIRED');
    expect((await endT('EXEC', p.projectId)).body.error.code).toBe('ODOMETER_REQUIRED');
    expect((await endT('EXEC', p.projectId, odo(20))).body.error.code).toBe('ODOMETER_LOWER_THAN_START');
    expect((await state('EXEC', p.projectId)).body.data.record.status).toBe('INCOMPLETE_TRAVEL');
    expect((await api().get(`/api/v1/recce/projects/${p.projectId}/lifecycle`).set(as('EXEC'))).body.data.sessionState).toBe('IN_PROGRESS');
    // a client-supplied amount / rate is not accepted at all
    expect((await endT('EXEC', p.projectId, { ...odo(52.5), amount: 1 })).status).toBe(422);
    const key = k();
    const e = await endT('EXEC', p.projectId, odo(52.5), {}, key);
    expect(e.status).toBe(200);
    expect(e.body.data.lifecycle.sessionState).toBe('ENDED');
    const j = e.body.data.travel.record.journeys[0];
    expect(j).toMatchObject({ distanceKm: 27, ratePerKm: 3.5, amount: 94.5, status: 'CLOSED' });
    // replay: same answer, no second journey, no second session
    const again = await endT('EXEC', p.projectId, odo(52.5), {}, key);
    expect(again.status).toBe(200);
    expect(again.body.data.travel.record.journeys).toHaveLength(1);
    expect(again.body.data.travel.record.totals.amount).toBe(94.5);
  });

  it('zero distance is valid with zero allowance; Public Transport needs no odometer and creates no claim amount', async () => {
    const a = await makeProject(1);
    await startT('EXEC', a.projectId, 'BIKE', odo(100));
    const e = await endT('EXEC', a.projectId, odo(100));
    expect(e.body.data.travel.record.journeys[0]).toMatchObject({ distanceKm: 0, amount: 0 });
    const b = await makeProject(1);
    expect((await startT('EXEC', b.projectId, 'PUBLIC_TRANSPORT', odo(5))).status).toBe(400);
    const s = await startT('EXEC', b.projectId, 'PUBLIC_TRANSPORT');
    expect(s.status).toBe(200);
    expect(s.body.data.travel.record).toMatchObject({ mode: 'PUBLIC_TRANSPORT', status: 'NOT_APPLICABLE', journeys: [] });
    expect((await endT('EXEC', b.projectId)).status).toBe(200);
    expect((await claims('OPS', b.projectId)).body.data.summary.odometerAmount).toBe(0);
  });

  it('concurrent / repeated Start makes one session; only one active journey per person across projects', async () => {
    const a = await makeProject(1);
    const key = k();
    const rs = await Promise.all([startT('EXEC', a.projectId, 'BIKE', odo(10), key), startT('EXEC', a.projectId, 'BIKE', odo(10), key)]);
    expect(rs.every((r) => r.status === 200)).toBe(true);
    expect(await sessionsOf(a.projectId)).toHaveLength(1);
    const b = await makeProject(1);
    expect((await startT('EXEC', b.projectId, 'BIKE', odo(300))).body.error.code).toBe('BIKE_JOURNEY_ACTIVE');
    expect((await api().get(`/api/v1/recce/projects/${b.projectId}/lifecycle`).set(as('EXEC'))).body.data.sessionState).toBe('NOT_STARTED');
  });
});

describe('in-house travel: Both mode and return travel', () => {
  it('parks the bike without ending the project; several journeys add up; overlaps refused', async () => {
    const p = await makeProject(2);
    const s = await startT('EXEC', p.projectId, 'BOTH', odo(25));
    expect(s.status).toBe(200);
    const j1 = s.body.data.travel.activeJourney.id;
    expect((await jStart('EXEC', p.projectId, 'PROJECT', 40)).body.error.code).toBe('BIKE_JOURNEY_ACTIVE');
    expect((await jEnd('EXEC', p.projectId, j1, 35)).status).toBe(200);
    const mid = await api().get(`/api/v1/recce/projects/${p.projectId}/lifecycle`).set(as('EXEC'));
    expect(mid.body.data).toMatchObject({ sessionState: 'IN_PROGRESS', editable: true }); // project and shop editing untouched
    const js2 = await jStart('EXEC', p.projectId, 'PROJECT', 35);
    expect(js2.body.error ?? null).toBeNull();
    const j2 = js2.body.data.activeJourney.id;
    expect((await jEnd('EXEC', p.projectId, j2, 45)).status).toBe(200);
    const last = (await jStart('EXEC', p.projectId, 'PROJECT', 45)).body.data.activeJourney.id;
    const e = await endT('EXEC', p.projectId, odo(50));
    expect(e.status).toBe(200);
    expect(last).toBeTruthy();
    const rec = e.body.data.travel.record;
    expect(rec.journeys.map((j: { amount: number }) => j.amount)).toEqual([35, 35, 17.5]);
    expect(rec.totals).toMatchObject({ distanceKm: 25, amount: 87.5, closedJourneys: 3 });
  });

  it('Bike-only mode cannot split journeys; a journey needs an active project', async () => {
    const p = await makeProject(1);
    await startT('EXEC', p.projectId, 'BIKE', odo(5));
    const j = (await state('EXEC', p.projectId)).body.data.activeJourney.id;
    expect((await jEnd('EXEC', p.projectId, j, 9)).body.error.code).toBe('TRAVEL_MODE_NOT_BOTH');
    await endT('EXEC', p.projectId, odo(9));
    expect((await jStart('EXEC', p.projectId, 'PROJECT', 9)).body.error.code).toBe('TRAVEL_MODE_NOT_BOTH');
  });

  it('Complete & End with return travel pending: project stays locked, return journey is separate, claim becomes reviewable', async () => {
    const p = await makeProject(1);
    await startT('EXEC', p.projectId, 'BOTH', odo(25));
    const j1 = (await state('EXEC', p.projectId)).body.data.activeJourney.id;
    await jEnd('EXEC', p.projectId, j1, 35);
    await submitAll(p.ids);
    const c = await endT('EXEC', p.projectId, undefined, { returnTravelPending: true }, k(), 'complete-end');
    expect(c.status).toBe(200);
    expect(c.body.data.lifecycle).toMatchObject({ lifecycle: 'COMPLETED', canStart: false, editable: false });
    expect(c.body.data.travel.record).toMatchObject({ state: 'RETURN_TRAVEL_PENDING', status: 'INCOMPLETE_TRAVEL' });
    const sessionsBefore = (await sessionsOf(p.projectId)).length;
    // Start stays refused, shops stay locked, no new session, no tracking restart
    expect((await api().post(`/api/v1/recce/projects/${p.projectId}/lifecycle/start`).set(as('EXEC')).send({ idempotencyKey: k(), gps: GPS })).body.error.code).toBe('PROJECT_COMPLETED');
    expect((await api().put(`/api/v1/recce/shops/${p.ids[0]}/draft`).set(as('EXEC')).send({ notes: 'x' })).status).toBe(409);
    expect((await claims('OPS', p.projectId)).body.data.rows[0].status).toBe('INCOMPLETE_TRAVEL');
    expect((await api().post(`/api/v1/cost/petrol-claims/${(await claims('OPS', p.projectId)).body.data.rows[0].id}/verify`).set(as('OPS')).send({ expectedRev: (await claims('OPS', p.projectId)).body.data.rows[0].rev })).body.error.code).toBe('TRAVEL_NOT_READY');
    // restored after "login": pending list
    expect((await api().get('/api/v1/recce/travel/pending').set(as('EXEC'))).body.data.items.map((i: { project: { id: string } }) => i.project.id)).toContain(p.projectId);
    expect((await api().post(`${T(p.projectId)}/return-travel/finish`).set(as('EXEC')).send({})).body.error.code).toBe('RETURN_EVIDENCE_OR_NO_FURTHER');
    const r1 = await jStart('EXEC', p.projectId, 'RETURN', 35);
    expect(r1.status).toBe(201);
    expect((await api().post(`${T(p.projectId)}/return-travel/finish`).set(as('EXEC')).send({ noFurtherReturnTravel: true })).body.error.code).toBe('BIKE_JOURNEY_ACTIVE');
    expect((await jEnd('EXEC', p.projectId, r1.body.data.activeJourney.id, 45)).status).toBe(200);
    const fin = await api().post(`${T(p.projectId)}/return-travel/finish`).set(as('EXEC')).send({});
    expect(fin.body.data.record).toMatchObject({ state: 'TRAVEL_COMPLETED', status: 'PENDING_VERIFICATION' });
    expect(fin.body.data.record.totals).toMatchObject({ distanceKm: 20, amount: 70 });
    expect((await sessionsOf(p.projectId)).length).toBe(sessionsBefore); // no new work session
    const { LocationFix } = await import('../src/modules/project-lifecycle/lifecycle.model');
    expect(await LocationFix.countDocuments({ user: uid.EXEC, projects: p.projectId, source: 'PERIODIC' })).toBe(0); // no tracking restarted
  });

  it('"No further return bike travel" closes without creating mileage; another employee cannot touch it', async () => {
    const p = await makeProject(1);
    await startT('EXEC', p.projectId, 'BIKE', odo(1));
    await submitAll(p.ids);
    await endT('EXEC', p.projectId, odo(11), { returnTravelPending: true }, k(), 'complete-end');
    expect((await api().post(`${T(p.projectId)}/return-travel/finish`).set(as('EXEC2')).send({ noFurtherReturnTravel: true })).status).toBe(404);
    const fin = await api().post(`${T(p.projectId)}/return-travel/finish`).set(as('EXEC')).send({ noFurtherReturnTravel: true });
    expect(fin.body.data.record.returnTravel).toMatchObject({ closed: true, noFurther: true });
    expect(fin.body.data.record.totals.amount).toBe(35);
  });
});

describe('in-house travel: Force End, review and financial isolation', () => {
  it('Force End leaves an open journey INCOMPLETE (no invented end); verification stays blocked', async () => {
    const p = await makeProject(1);
    const s = await startT('EXEC', p.projectId, 'BIKE', odo(50));
    const sid = s.body.data.lifecycle.activeSession.id;
    const f = await api().post(`/api/v1/recce-review/tracking/projects/${p.projectId}/sessions/${sid}/force-end`).set(as('OPS')).send({ reason: 'Phone lost, ended by operations', confirm: true });
    expect(f.status).toBe(200);
    const rec = (await state('EXEC', p.projectId)).body.data.record;
    expect(rec.journeys[0]).toMatchObject({ status: 'INCOMPLETE', end: null, distanceKm: null, amount: null });
    expect(rec.totals).toMatchObject({ amount: 0, incompleteJourneys: 1, provisional: true });
    expect(rec.status).toBe('INCOMPLETE_TRAVEL');
    expect((await jStart('EXEC', p.projectId, 'RETURN', 60)).body.error.code).toBe('RETURN_TRAVEL_NOT_PENDING');
  });

  async function readyClaim(km = [100, 192]) {
    const p = await makeProject(1);
    await startT('EXEC', p.projectId, 'BIKE', odo(km[0]!));
    await submitAll(p.ids);
    await endT('EXEC', p.projectId, odo(km[1]!), {}, k(), 'complete-end');
    const row = (await claims('OPS', p.projectId)).body.data.rows[0];
    return { p, id: row.id as string };
  }

  it('engine amount comes from the plan, is never zero-filled, and the difference has the right sign', async () => {
    const { p, id } = await readyClaim();
    const none = (await claims('OPS', p.projectId)).body.data;
    expect(none.rows[0]).toMatchObject({ engine: null, difference: null });
    expect(none.summary).toMatchObject({ engineAmount: null, engineUnavailable: 1, odometerDistanceKm: 92, odometerAmount: 322, difference: null });
    const { PlanVersion } = await import('../src/modules/costing/planVersion.model');
    await PlanVersion.create({ project: p.projectId, plan: new Types.ObjectId(), versionNo: 1, submittedBy: uid.OPS, submittedAt: new Date(), items: [
      { key: `IN_HOUSE:a:${uid.EXEC}`, kind: 'IN_HOUSE', legKey: 'a', employee: uid.EXEC, travel: 350, routeKm: 100, amount: 500, status: 'APPROVED', fingerprint: 'x' },
      { key: `IN_HOUSE:a:${uid.EXEC2}`, kind: 'IN_HOUSE', legKey: 'a', employee: uid.EXEC2, travel: 999, routeKm: 100, amount: 999, status: 'APPROVED', fingerprint: 'y' },
    ] });
    const got = (await claims('OPS', p.projectId)).body.data;
    expect(got.rows[0].engine).toMatchObject({ amount: 350, versionNo: 1 });
    expect(got.rows[0].difference).toBe(-28); // 322 - 350
    expect(got.summary).toMatchObject({ engineAmount: 350, difference: -28 });
    expect((await api().get(`/api/v1/cost/petrol-claims/${id}`).set(as('OPS'))).body.data.engine.amount).toBe(350);
  });

  it('only Operations / Coordinator review; CS, Finance, BD, vendor, field users and other projects are refused', async () => {
    const { p, id } = await readyClaim([10, 20]);
    for (const u of ['CS', 'FIN', 'BD', 'VEND', 'EXEC']) {
      expect((await claims(u, p.projectId)).status).toBe(403);
      expect((await api().post(`/api/v1/cost/petrol-claims/${id}/verify`).set(as(u)).send({ expectedRev: 0 })).status).toBe(403);
      expect((await api().get(`/api/v1/cost/petrol-claims/${id}`).set(as(u))).status).toBe(403);
    }
    const detail = (await api().get(`/api/v1/cost/petrol-claims/${id}`).set(as('OPS'))).body.data;
    const fileId = detail.journeys[0].start.photo.id;
    expect((await api().get(`/api/v1/cost/petrol-claims/${id}/files/${fileId}`)).status).toBe(401);
    expect((await api().get(`/api/v1/cost/petrol-claims/${id}/files/${fileId}`).set(as('CS'))).status).toBe(403);
    const img = await api().get(`/api/v1/cost/petrol-claims/${id}/files/${fileId}`).set(as('OPS'));
    expect(img.status).toBe(200);
    expect(img.headers['content-type']).toContain('image/png');
    expect((await api().get(`${T(p.projectId)}/files/${fileId}`).set(as('EXEC2'))).status).toBeGreaterThanOrEqual(403);
    expect((await api().get(`${T(p.projectId)}/files/${fileId}`).set(as('EXEC'))).status).toBe(200);
    // a vendor cannot use the field travel API at all
    expect((await startT('VEND', p.projectId, 'BIKE', odo(5))).status).toBe(403);
  });

  it('verify / correction / reject: stale revisions, duplicates, history, and suspense / bills untouched', async () => {
    const { p, id } = await readyClaim([10, 20]);
    const { RecceBill } = await import('../src/modules/recce-bills/recceBill.model');
    const { Suspense } = await import('../src/modules/suspense/suspense.model');
    const money = async () => JSON.stringify({ susp: await Suspense.find({ project: p.projectId }).lean(), bills: await RecceBill.countDocuments({}), sus: (await api().get(`/api/v1/recce/dashboard`).set(as('EXEC'))).body.data?.suspense ?? null });
    const before = await money();
    const rev = (await api().get(`/api/v1/cost/petrol-claims/${id}`).set(as('OPS'))).body.data.rev;
    const jid = (await api().get(`/api/v1/cost/petrol-claims/${id}`).set(as('OPS'))).body.data.journeys[0].id;
    expect((await api().post(`/api/v1/cost/petrol-claims/${id}/reject`).set(as('OPS')).send({ expectedRev: rev, reason: 'no' })).status).toBe(422);
    expect((await api().post(`/api/v1/cost/petrol-claims/${id}/request-correction`).set(as('OPS')).send({ expectedRev: rev + 5, reason: 'Photo is blurry', journeyId: jid, side: 'END' })).body.error.code).toBe('STALE_TRAVEL_RECORD');
    const cr = await api().post(`/api/v1/cost/petrol-claims/${id}/request-correction`).set(as('OPS')).send({ expectedRev: rev, reason: 'End photo is blurry', journeyId: jid, side: 'END' });
    expect(cr.body.data.status).toBe('CORRECTION_REQUIRED');
    // the employee sees it and can correct ONLY the named side; the project stays locked
    expect((await state('EXEC', p.projectId)).body.data.can.correct).toBe(true);
    expect((await post('EXEC', `${T(p.projectId)}/journeys/${jid}/correction`, { idempotencyKey: k(), expectedRev: cr.body.data.rev, side: 'START', odometer: odo(10) })).body.error.code).toBe('CORRECTION_NOT_REQUESTED');
    const ck = k();
    const fixed = await post('EXEC', `${T(p.projectId)}/journeys/${jid}/correction`, { idempotencyKey: ck, expectedRev: cr.body.data.rev, side: 'END', odometer: odo(21) });
    expect(fixed.status).toBe(200);
    expect(fixed.body.data.record).toMatchObject({ status: 'PENDING_VERIFICATION' });
    expect(fixed.body.data.record.journeys[0]).toMatchObject({ distanceKm: 11, amount: 38.5 });
    expect(fixed.body.data.record.journeys[0].history).toHaveLength(1); // original end evidence kept
    expect((await api().put(`/api/v1/recce/shops/${p.ids[0]}/draft`).set(as('EXEC')).send({ notes: 'x' })).status).toBe(409);
    const r2 = (await api().get(`/api/v1/cost/petrol-claims/${id}`).set(as('OPS'))).body.data.rev;
    // two reviewers at once: exactly one verification is written
    const [v1, v2] = await Promise.all([api().post(`/api/v1/cost/petrol-claims/${id}/verify`).set(as('OPS')).send({ expectedRev: r2, remarks: 'ok' }), api().post(`/api/v1/cost/petrol-claims/${id}/verify`).set(as('OPS')).send({ expectedRev: r2 })]);
    expect([v1.status, v2.status].every((x) => x === 200 || x === 409)).toBe(true);
    expect([v1.status, v2.status]).toContain(200); // the loser gets the existing result or a stale answer, never a second verification
    const done = (await api().get(`/api/v1/cost/petrol-claims/${id}`).set(as('OPS'))).body.data;
    expect(done.status).toBe('VERIFIED');
    expect(done.review).toMatchObject({ status: 'VERIFIED', verifiedAmount: 38.5 });
    expect(done.history.filter((h: { action: string }) => h.action === 'EVIDENCE_VERIFIED')).toHaveLength(1);
    expect((await api().post(`/api/v1/cost/petrol-claims/${id}/reject`).set(as('OPS')).send({ expectedRev: done.rev, reason: 'Too late to reject' })).body.error.code).toBe('TRAVEL_ALREADY_VERIFIED');
    expect(await money()).toBe(before); // verification / correction changed no suspense, bill or return
    expect(await RecceBill.countDocuments({})).toBe(0);
  });

  it('Phase 9: a different approved distance needs a reason; odometer, approved and GPS figures are stored side by side; money unchanged', async () => {
    const { id } = await readyClaim([10, 20]);
    const d0 = (await api().get(`/api/v1/cost/petrol-claims/${id}`).set(as('OPS'))).body.data;
    expect(d0.gpsDistance).toMatchObject({ distanceVersion: 2 });
    expect(typeof d0.gpsDistance.rawGpsM).toBe('number');
    const bad = await api().post(`/api/v1/cost/petrol-claims/${id}/verify`).set(as('OPS')).send({ expectedRev: d0.rev, approvedDistanceKm: 8 });
    expect(bad.body.error.code).toBe('DISTANCE_REASON_REQUIRED');
    expect((await api().post(`/api/v1/cost/petrol-claims/${id}/verify`).set(as('OPS')).send({ expectedRev: d0.rev, approvedDistanceKm: 8.123, distanceReason: 'x' })).status).toBe(422);
    const ok = await api().post(`/api/v1/cost/petrol-claims/${id}/verify`).set(as('OPS')).send({ expectedRev: d0.rev, approvedDistanceKm: 8, distanceReason: 'Two km was a personal detour' });
    expect(ok.status).toBe(200);
    const d1 = (await api().get(`/api/v1/cost/petrol-claims/${id}`).set(as('OPS'))).body.data;
    expect(d1.review.distance).toMatchObject({ odometerKm: 10, approvedKm: 8, reason: 'Two km was a personal detour' });
    expect(d1.review.distance.gps).toMatchObject({ distanceVersion: 2 });
    expect(d1.review.verifiedAmount).toBe(35); // the amount follows `amount`, not the distance (billing unchanged)
    expect(d1.journeys[0]).toMatchObject({ distanceKm: 10 }); // evidence untouched
  });
});

describe('in-house travel: two-option selector (Start with Bike / Start without Bike)', () => {
  it('Start with Bike needs the odometer and opens a journey that can be parked and restarted', async () => {
    const p = await makeProject(1);
    expect((await startT('EXEC', p.projectId, 'WITH_BIKE')).body.error.code).toBe('ODOMETER_REQUIRED');
    const s = await startT('EXEC', p.projectId, 'WITH_BIKE', odo(10));
    expect(s.status).toBe(200);
    expect(s.body.data.travel).toMatchObject({ currentSessionMode: 'WITH_BIKE', can: { endProjectJourney: true } });
    const j = s.body.data.travel.activeJourney.id;
    expect((await jEnd('EXEC', p.projectId, j, 14)).status).toBe(200);
    expect((await api().get(`/api/v1/recce/projects/${p.projectId}/lifecycle`).set(as('EXEC'))).body.data.sessionState).toBe('IN_PROGRESS');
    const again = await jStart('EXEC', p.projectId, 'PROJECT', 14);
    expect(again.status).toBe(201);
    const e = await endT('EXEC', p.projectId, odo(20));
    expect(e.body.data.travel.record.totals).toMatchObject({ distanceKm: 10, amount: 35, closedJourneys: 2 });
  });

  it('Public Transport (new app) and older Without Bike: no odometer, no new bike journey, no claim; plain End works', async () => {
    for (const mode of ['PUBLIC_TRANSPORT', 'WITHOUT_BIKE']) {
      const p = await makeProject(1);
      expect((await startT('EXEC', p.projectId, mode, odo(5))).status).toBe(400);
      const s = await startT('EXEC', p.projectId, mode);
      expect(s.status).toBe(200);
      expect(s.body.data.travel.record).toMatchObject({ mode, status: 'NOT_APPLICABLE', journeys: [] });
      expect(s.body.data.travel.can).toMatchObject({ startProjectJourney: false, endProjectJourney: false, declareReturn: false });
      // a direct API call cannot add a bike journey (the hidden app button is not the only guard)
      const js = await jStart('EXEC', p.projectId, 'PROJECT', 40);
      expect(js.status).toBe(409);
      expect(js.body.error.code).toBe('TRAVEL_MODE_NOT_BOTH');
      const { BikeJourney } = await import('../src/modules/travel/travel.model');
      expect(await BikeJourney.countDocuments({ project: p.projectId })).toBe(0);
      // no return travel either
      expect((await api().post(`${T(p.projectId)}/return-travel/declare`).set(as('EXEC'))).status).toBe(409);
      expect((await api().post(`/api/v1/recce/projects/${p.projectId}/lifecycle/end`).set(as('EXEC')).send({ idempotencyKey: k() })).status).toBe(200);
      expect((await claims('OPS', p.projectId)).body.data.summary.odometerAmount).toBe(0);
    }
  });

  it('older Without Bike session with a legitimate open journey: it can still be ended and stays a bike claim', async () => {
    const p = await makeProject(1);
    await startT('EXEC', p.projectId, 'WITHOUT_BIKE');
    // a journey opened by the previous app version (when Without Bike allowed it): history is kept as it is
    const { BikeJourney, TravelRecord } = await import('../src/modules/travel/travel.model');
    const rec = await TravelRecord.findOne({ project: p.projectId }).lean();
    const session = rec!.sessions[0]!.session;
    const at = new Date();
    const j = await BikeJourney.create({ record: rec!._id, project: p.projectId, user: uid.EXEC, session, kind: 'PROJECT', seq: 1, status: 'ACTIVE', startKey: k(), start: { photo: { fileId: new (await import('mongoose')).Types.ObjectId(), key: 'k', storage: 'local', name: 'odo.png', size: 1, mimeType: 'image/png', kind: 'image', sha256: 'x' }, kmHundredths: 4000, capturedAt: at, receivedAt: at, gps: { lat: 9.91, lng: 78.11, accuracy: 10, fixAt: at } } } as never);
    const st = (await state('EXEC', p.projectId)).body.data;
    expect(st.can).toMatchObject({ startProjectJourney: false, endProjectJourney: true });
    const e = await jEnd('EXEC', p.projectId, String(j._id), 52);
    expect(e.status).toBe(200);
    expect(e.body.data.record.journeys[0]).toMatchObject({ status: 'CLOSED', distanceKm: 12, amount: 42 });
    expect(e.body.data.record.status).not.toBe('NOT_APPLICABLE');
    // but a NEW journey is refused in this older session
    expect((await jStart('EXEC', p.projectId, 'PROJECT', 52)).body.error.code).toBe('TRAVEL_MODE_NOT_BOTH');
  });

  it('Both: start on public transport (no odometer) then separate bike journeys; start on the bike carries the odometer', async () => {
    const p = await makeProject(1);
    const s = await startT('EXEC', p.projectId, 'BOTH');
    expect(s.status).toBe(200);
    expect(s.body.data.travel).toMatchObject({ currentSessionMode: 'BOTH', activeJourney: null });
    expect(s.body.data.travel.record).toMatchObject({ mode: 'BOTH', status: 'NOT_APPLICABLE', journeys: [] }); // no bike used yet = no claim
    expect(s.body.data.travel.can.startProjectJourney).toBe(true);
    // home -> bus stand, bus stand -> bike again: each journey has its own start and end evidence
    const a = await jStart('EXEC', p.projectId, 'PROJECT', 100);
    expect(a.status).toBe(201);
    expect((await jStart('EXEC', p.projectId, 'PROJECT', 101)).body.error.code).toBe('BIKE_JOURNEY_ACTIVE'); // no overlap
    await jEnd('EXEC', p.projectId, a.body.data.activeJourney.id, 104);
    const b = await jStart('EXEC', p.projectId, 'PROJECT', 104);
    const e = await endT('EXEC', p.projectId, odo(110));
    expect(e.status).toBe(200);
    expect(b.status).toBe(201);
    expect(e.body.data.travel.record.totals).toMatchObject({ distanceKm: 10, amount: 35, closedJourneys: 2 });
    // Both + photo without a reading (or a reading without a photo) is refused, nothing started
    const q = await makeProject(1);
    expect((await post('EXEC', `${T(q.projectId)}/start`, { idempotencyKey: k(), mode: 'BOTH', gps: GPS })).status).toBe(400);
    expect((await startT('EXEC', q.projectId, 'BOTH', odo(10), k(), false)).body.error.code).toBe('ODOMETER_PHOTO_REQUIRED');
    expect(await sessionsOf(q.projectId)).toHaveLength(0);
    // With Bike still needs the odometer
    expect((await startT('EXEC', q.projectId, 'WITH_BIKE')).body.error.code).toBe('ODOMETER_REQUIRED');
    const w = await startT('EXEC', q.projectId, 'BOTH', odo(200));
    expect(w.body.data.travel.activeJourney).toMatchObject({ status: 'ACTIVE' });
  });

  it('a vendor cannot use any travel mode route', async () => {
    const p = await makeProject(1);
    expect((await startT('VEND', p.projectId, 'PUBLIC_TRANSPORT')).status).toBe(403);
    expect((await jStart('VEND', p.projectId, 'PROJECT', 5)).status).toBe(403);
    expect((await startT('EXEC', p.projectId, 'CAR')).status).toBe(422); // unknown mode
  });
  it('shop detail gives the saved shop coordinates and their quality (for Get Directions); other people cannot read it', async () => {
    const p = await makeProject(1);
    const { Site } = await import('../src/modules/sites/site.model');
    await Site.updateOne({ _id: p.ids[0] }, { $set: { geoQuality: 'ADDRESS' } });
    const d = await api().get(`/api/v1/recce/shops/${p.ids[0]}`).set(as('EXEC'));
    expect(d.body.data).toMatchObject({ lat: 9.9, lng: 78.1, geoQuality: 'ADDRESS' });
    expect((await api().get(`/api/v1/recce/shops/${p.ids[0]}`).set(as('EXEC2'))).status).toBe(404);
  });
  it('a travel Start passes the app tracking config version (v3 only when the app runs it); older apps keep v1', async () => {
    const env = (await import('../src/config/env')).env as unknown as { TRACKING_CAPTURE_MODE: string; TRACKING_CONFIG_VERSION: string };
    const before = { mode: env.TRACKING_CAPTURE_MODE, version: env.TRACKING_CONFIG_VERSION };
    const { ProjectWorkSession } = await import('../src/modules/project-lifecycle/lifecycle.model');
    try {
      env.TRACKING_CAPTURE_MODE = 'MOTION';
      env.TRACKING_CONFIG_VERSION = '3';
      const a = await makeProject(1, 'EXEC2');
      const s = await post('EXEC2', `${T(a.projectId)}/start`, { idempotencyKey: k(), mode: 'PUBLIC_TRANSPORT', gps: GPS, trackingConfigVersion: 3 }, false);
      expect(s.status).toBe(200);
      expect((await ProjectWorkSession.findOne({ project: a.projectId }).lean())?.trackingConfigVersion).toBe(3);
      expect((await endT('EXEC2', a.projectId)).status).toBe(200);
      const b = await makeProject(1, 'EXEC2');
      expect((await startT('EXEC2', b.projectId, 'PUBLIC_TRANSPORT')).status).toBe(200);
      expect((await ProjectWorkSession.findOne({ project: b.projectId }).lean())?.trackingConfigVersion ?? null).toBeNull();
      expect((await endT('EXEC2', b.projectId)).status).toBe(200);
      const c = await makeProject(1, 'EXEC2');
      expect((await post('EXEC2', `${T(c.projectId)}/start`, { idempotencyKey: k(), mode: 'PUBLIC_TRANSPORT', gps: GPS, trackingConfigVersion: 0 }, false)).status).toBe(422);
    } finally {
      env.TRACKING_CAPTURE_MODE = before.mode;
      env.TRACKING_CONFIG_VERSION = before.version;
    }
  });
});
