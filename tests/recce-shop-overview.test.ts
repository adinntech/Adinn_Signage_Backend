import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Types } from 'mongoose';
import request from 'supertest';
import type { Express } from 'express';
// Loaded in beforeAll, AFTER the test database address is set (a static import would read the environment too early).
let ANGLE_CATEGORIES: string[];
let boardEvidence: typeof import('../src/modules/recce-review/recceReview.common').boardEvidence;
let missingFor: typeof import('../src/modules/recce-review/recceReview.common').missingFor;
let shopOverviewMissing: typeof import('../src/modules/recce-review/recceReview.common').shopOverviewMissing;
let CATEGORY_LABEL: Record<string, string>;
let PHOTO_CATEGORIES: readonly string[];

/**
 * Shop overview photo (2026-12-31): ONE shop-level photo (category SHOP_OVERVIEW, no board) per shop. It is never a board's own photo,
 * never an angle photo, and only a shop's FIRST submit needs it (behind REQUIRE_SHOP_OVERVIEW). Over HTTP, in-memory MongoDB.
 */
const oid = () => new Types.ObjectId();
const live = (category: string, mediaKey: string | null = null, state = 'DRAFT', gps: Record<string, number | undefined> = { lat: 9.9, lng: 78.1, gpsAccuracy: 12 }) => ({ _id: oid(), category, mediaKey, state, ...gps });

describe('shop overview rule (pure)', () => {
  it('is a known category with its own label, never an angle photo', () => {
    expect(PHOTO_CATEGORIES).toContain('SHOP_OVERVIEW');
    expect(CATEGORY_LABEL.SHOP_OVERVIEW).toBe('Shop overview');
    expect(ANGLE_CATEGORIES).not.toContain('SHOP_OVERVIEW');
  });

  it('switch off: never required', () => {
    expect(shopOverviewMissing(false, 0, [])).toBe(false);
  });

  it('an overview without valid GPS (missing, 0,0, no accuracy, above the policy) does not satisfy the rule', () => {
    expect(shopOverviewMissing(true, 0, [live('SHOP_OVERVIEW', null, 'DRAFT', {})], 50)).toBe(true);
    expect(shopOverviewMissing(true, 0, [live('SHOP_OVERVIEW', null, 'DRAFT', { lat: 0, lng: 0, gpsAccuracy: 5 })], 50)).toBe(true);
    expect(shopOverviewMissing(true, 0, [live('SHOP_OVERVIEW', null, 'DRAFT', { lat: 9.9, lng: 78.1, gpsAccuracy: 80 })], 50)).toBe(true);
    expect(shopOverviewMissing(true, 0, [live('SHOP_OVERVIEW', null, 'DRAFT', { lat: 9.9, lng: 78.1, gpsAccuracy: 50 })], 50)).toBe(false);
  });

  it('switch on, first submit: required until one live shop-level overview exists', () => {
    expect(shopOverviewMissing(true, 0, [])).toBe(true);
    expect(shopOverviewMissing(true, null, [live('SHOP_FRONT', 'm1')])).toBe(true);
    expect(shopOverviewMissing(true, 0, [live('SHOP_OVERVIEW')])).toBe(false);
    expect(shopOverviewMissing(true, 0, [live('SHOP_OVERVIEW', null, 'SUBMITTED')])).toBe(false);
  });

  it('a removed / superseded overview, or one tagged with a board, does not count', () => {
    expect(shopOverviewMissing(true, 0, [live('SHOP_OVERVIEW', null, 'REMOVED')])).toBe(true);
    expect(shopOverviewMissing(true, 0, [live('SHOP_OVERVIEW', null, 'SUPERSEDED')])).toBe(true);
    expect(shopOverviewMissing(true, 0, [live('SHOP_OVERVIEW', 'm1')])).toBe(true);
  });

  it('a rework / resubmit (version > 0) is never blocked by it', () => {
    expect(shopOverviewMissing(true, 1, [])).toBe(false);
    expect(shopOverviewMissing(true, 3, [])).toBe(false);
  });

  it('one overview covers a shop with five media types (never one per board)', () => {
    expect(shopOverviewMissing(true, 0, [live('SHOP_OVERVIEW')])).toBe(false);
  });

  it("is not a board's own photo and does not meet the angle rule", () => {
    const item = { key: 'm1', name: 'GSB', width: 6, height: 4, quantity: 1, units: [{ key: 'm1_u1', unitNo: 1 }] };
    const rows = boardEvidence([item], [live('SHOP_OVERVIEW') as never]);
    expect(rows[0]!.photos).toBe(0);
    const cfg = { requiredPhotos: { default: ['SHOP_FRONT'] } } as never;
    expect(missingFor(cfg, [item], [live('SHOP_OVERVIEW')]).missing.map((m) => m.category)).toEqual(['SHOP_FRONT']);
  });
});

let mongod: MongoMemoryServer;
let app: Express;
let disconnectDb: () => Promise<unknown>;
let root: string;
const tokens: Record<string, string> = {};
const sites: Record<string, string> = {};
const api = () => request(app);
const jpeg = () => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(`ov-${Math.random()}`)]);
const metaOf = (extra: Record<string, unknown> = {}) => ({ category: 'SHOP_OVERVIEW', mediaKey: '', capturedAt: new Date().toISOString(), lat: 9.9, lng: 78.1, gpsAccuracy: 12, width: 1600, height: 1200, clientId: `cid-${Math.random().toString(36).slice(2)}`, ...extra });
const upload = (site: string, meta: Record<string, unknown>, who = 'VA') =>
  api().post(`/api/v1/recce/shops/${site}/photos`).set({ Authorization: `Bearer ${tokens[who]}` }).attach('photos', jpeg(), 'ov.jpg').field('meta', JSON.stringify([meta]));
const detail = async (site: string, who = 'VA') => (await api().get(`/api/v1/recce/shops/${site}`).set({ Authorization: `Bearer ${tokens[who]}` })).body.data;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'recce-shop-overview-'));
  process.env.NODE_ENV = 'test';
  process.env.MONGODB_URI = mongod.getUri();
  process.env.JWT_ACCESS_SECRET = 'test-secret-test-secret-test-secret-123';
  process.env.STORAGE_TYPE = 'local';
  process.env.LOCAL_UPLOAD_PATH = root;
  const db = await import('../src/config/db');
  disconnectDb = db.disconnectDb;
  await db.connectDb();
  ({ ANGLE_CATEGORIES, boardEvidence, missingFor, shopOverviewMissing } = await import('../src/modules/recce-review/recceReview.common'));
  ({ CATEGORY_LABEL, PHOTO_CATEGORIES } = await import('../src/modules/recce-review/recceReview.model'));
  const { hashPassword } = await import('../src/modules/auth/auth.service');
  const { User } = await import('../src/modules/users/user.model');
  const { Vendor } = await import('../src/modules/vendors/vendor.model');
  const { Client } = await import('../src/modules/clients/client.model');
  const { Project } = await import('../src/modules/projects/project.model');
  const { Site } = await import('../src/modules/sites/site.model');
  app = (await import('../src/app')).createApp();

  const vendor = await Vendor.create({ code: 'VND-OV', name: 'VND-OV', nameKey: 'VND-OV', type: 'ORGANIZATION', mobile: '9000000011', status: 'ACTIVE', kyc: { pan: true, gst: true, bank: true, address: true } });
  const other = await Vendor.create({ code: 'VND-OV2', name: 'VND-OV2', nameKey: 'VND-OV2', type: 'ORGANIZATION', mobile: '9000000012', status: 'ACTIVE', kyc: { pan: true, gst: true, bank: true, address: true } });
  const ops = await User.create({ name: 'OPS', email: 'ops@ov.com', role: 'OPERATIONS', passwordHash: await hashPassword('Passw0rd!x') });
  await User.create({ name: 'VA', email: 'va@ov.com', role: 'VENDOR', vendorId: vendor._id, passwordHash: await hashPassword('Passw0rd!x') });
  await User.create({ name: 'VB', email: 'vb@ov.com', role: 'VENDOR', vendorId: other._id, passwordHash: await hashPassword('Passw0rd!x') });
  const cs = await User.create({ name: 'CS', email: 'cs@ov.com', role: 'CLIENT_SERVICING', passwordHash: await hashPassword('Passw0rd!x') });
  for (const [key, email] of [['VA', 'va@ov.com'], ['VB', 'vb@ov.com']] as const) {
    tokens[key] = (await api().post('/api/v1/auth/login').send({ email, password: 'Passw0rd!x' })).body.data.accessToken;
  }
  const client = await Client.create({ name: 'Amul', code: 'AMOV' });
  const project = await Project.create({ code: 'P-OV', name: 'Overview', client: client._id, status: 'IN_PROGRESS', assignedTo: ops._id, createdBy: cs._id, requirementType: 'SHOP_DETAILS' });
  for (const seq of [1, 2, 3]) {
    sites[`S${seq}`] = String((await Site.create({ project: project._id, seq, siteCode: `P-OV-S${seq}`, scenario: 'MEASUREMENT_REQUIRED', shopName: `Shop OV${seq}`, boardType: 'GSB Single Side', quantity: 1, district: 'Madurai', lat: 9.9, lng: 78.1, channel: 'VENDOR', vendor: vendor._id }))._id);
  }
});
afterAll(async () => {
  await disconnectDb();
  await mongod.stop();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('shop overview upload (HTTP)', () => {
  it('stores a shop-level overview and labels it', async () => {
    const r = await upload(sites.S1!, metaOf());
    expect(r.status).toBe(201);
    const d = await detail(sites.S1!);
    const ov = d.photos.filter((p: { category: string }) => p.category === 'SHOP_OVERVIEW');
    expect(ov).toHaveLength(1);
    expect(ov[0].mediaKey ?? '').toBe('');
    expect(d.categories.find((c: { key: string }) => c.key === 'SHOP_OVERVIEW').label).toBe('Shop overview');
  });

  it('refuses an overview tagged with a board or a unit, and writes nothing', async () => {
    const before = (await detail(sites.S2!)).photos.length;
    expect((await upload(sites.S2!, metaOf({ mediaKey: 'm1' }))).status).toBe(400);
    expect((await upload(sites.S2!, metaOf({ unitKey: 'm1_u1' }))).status).toBe(400);
    expect((await detail(sites.S2!)).photos.length).toBe(before);
  });

  it('an upload retry with the same clientId is stored once', async () => {
    const m = metaOf({ clientId: 'cid-overview-retry-1' });
    expect((await upload(sites.S3!, m)).status).toBe(201);
    expect([200, 201]).toContain((await upload(sites.S3!, m)).status);
    const d = await detail(sites.S3!);
    expect(d.photos.filter((p: { category: string }) => p.category === 'SHOP_OVERVIEW')).toHaveLength(1);
  });

  it('a second overview with another clientId is refused (409), one is kept', async () => {
    const r = await upload(sites.S3!, metaOf({ clientId: 'cid-overview-second' }));
    expect(r.status).toBe(409);
    const d = await detail(sites.S3!);
    expect(d.photos.filter((p: { category: string }) => p.category === 'SHOP_OVERVIEW')).toHaveLength(1);
  });

  it('refuses an overview without GPS, at 0,0, without accuracy or above 50 m (422), and stores nothing', async () => {
    const before = (await detail(sites.S2!)).photos.length;
    const noGps = await upload(sites.S2!, metaOf({ lat: undefined, lng: undefined }));
    expect(noGps.status).toBe(422);
    expect(noGps.body.error.code).toBe('SHOP_OVERVIEW_LOCATION_MISSING');
    expect((await upload(sites.S2!, metaOf({ lat: 0, lng: 0 }))).body.error.code).toBe('SHOP_OVERVIEW_LOCATION_MISSING');
    expect((await upload(sites.S2!, metaOf({ gpsAccuracy: undefined }))).body.error.code).toBe('SHOP_OVERVIEW_LOCATION_INACCURATE');
    const far = await upload(sites.S2!, metaOf({ gpsAccuracy: 80 }));
    expect(far.status).toBe(422);
    expect(far.body.error.code).toBe('SHOP_OVERVIEW_LOCATION_INACCURATE');
    expect((await detail(sites.S2!)).photos.length).toBe(before);
    expect((await upload(sites.S2!, metaOf({ gpsAccuracy: 50 }))).status).toBe(201); // the limit itself is accepted
  });

  it("another vendor's login cannot add an overview to this shop", async () => {
    const r = await upload(sites.S1!, metaOf(), 'VB');
    expect([403, 404]).toContain(r.status);
  });
});
