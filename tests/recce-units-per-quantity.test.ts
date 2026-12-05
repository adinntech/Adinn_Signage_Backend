import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import type { Express } from 'express';

/**
 * One unit per quantity (2026-12-05): a board of quantity 2 holds two units, each with its OWN size, installation, answers, photos and
 * 2D / 3D pictures. Older phones (no units, no unitKey) must keep working: their photos belong to the board's first unit.
 * Runs on an in-memory database only; never touches Atlas.
 */
let mongod: MongoMemoryServer;
let app: Express;
let disconnectDb: () => Promise<unknown>;
let root: string;
let token = '';
let siteId = '';
const api = () => request(app);
const auth = () => ({ Authorization: `Bearer ${token}` });

let n = 0;
const png = () => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(`unit-${++n}-${Math.random()}`)]);
const meta = (category: string, mediaKey: string, unitKey?: string) =>
  JSON.stringify([{ category, mediaKey, ...(unitKey ? { unitKey } : {}), capturedAt: new Date().toISOString(), lat: 9.9, lng: 78.1, width: 1600, height: 1200, clientId: `cid-${Math.random().toString(36).slice(2)}-${n}` }]);
const upload = (category: string, mediaKey: string, unitKey?: string) => api().post(`/api/v1/recce/shops/${siteId}/photos`).set(auth()).attach('photos', png(), 'p.png').field('meta', meta(category, mediaKey, unitKey));
const render = (mediaKey: string, kind: '2d' | '3d', unitKey?: string) => api().put(`/api/v1/recce/shops/${siteId}/boards/${mediaKey}/renders/${kind}${unitKey ? `?unitKey=${unitKey}` : ''}`).set(auth()).attach('file', png(), 'r.png');
const saveBoards = (mediaItems: Record<string, unknown>[]) => api().put(`/api/v1/recce/shops/${siteId}/draft`).set(auth()).send({ mediaItems });
const detail = async () => (await api().get(`/api/v1/recce/shops/${siteId}`).set(auth())).body.data;
const boardOf = async (key: string) => (await detail()).boards.find((b: { key: string }) => b.key === key);

const GSB = {
  key: 'b1', name: 'GSB Board (Glow Sign Board)', mediaType: 'GSB', seq: 1, quantity: 2, sided: 'SINGLE', unit: 'FT',
  units: [
    { key: 'b1-u1', unitNo: 1, width: 6, height: 4, unit: 'FT', installationType: 'wall_mount', answers: [{ key: 'power_available', question: 'Power within 5 ft?', answer: 'Yes' }] },
    { key: 'b1-u2', unitNo: 2, width: 8, height: 3, unit: 'FT', installationType: 'roof_top', answers: [{ key: 'power_available', question: 'Power within 5 ft?', answer: 'No' }] },
  ],
};
const ACR = { key: 'b2', name: 'Clear Acrylic', mediaType: 'Acrylic', seq: 1, quantity: 1, width: 3, height: 2, unit: 'FT' }; // an older phone: no units

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'recce-units-'));
  process.env.NODE_ENV = 'test';
  process.env.MONGODB_URI = mongod.getUri();
  process.env.JWT_ACCESS_SECRET = 'test-secret-test-secret-test-secret-123';
  process.env.STORAGE_TYPE = 'local';
  process.env.LOCAL_UPLOAD_PATH = root;
  const db = await import('../src/config/db');
  disconnectDb = db.disconnectDb;
  await db.connectDb();
  const { hashPassword } = await import('../src/modules/auth/auth.service');
  const { User } = await import('../src/modules/users/user.model');
  const { Vendor } = await import('../src/modules/vendors/vendor.model');
  const { Client } = await import('../src/modules/clients/client.model');
  const { Project } = await import('../src/modules/projects/project.model');
  const { Site } = await import('../src/modules/sites/site.model');
  app = (await import('../src/app')).createApp();

  const vendor = await Vendor.create({ code: 'VND-U', name: 'VND-U', nameKey: 'VND-U', type: 'ORGANIZATION', mobile: '9000000003', status: 'ACTIVE', kyc: { pan: true, gst: true, bank: true, address: true } });
  const ops = await User.create({ name: 'OPS', email: 'ops@t.com', role: 'OPERATIONS', passwordHash: await hashPassword('Passw0rd!x') });
  await User.create({ name: 'VA', email: 'va@t.com', role: 'VENDOR', vendorId: vendor._id, passwordHash: await hashPassword('Passw0rd!x') });
  token = (await api().post('/api/v1/auth/login').send({ email: 'va@t.com', password: 'Passw0rd!x' })).body.data.accessToken;
  const client = await Client.create({ name: 'Amul', code: 'AM' });
  const project = await Project.create({ code: 'P-UNITS', name: 'Units', client: client._id, status: 'IN_PROGRESS', assignedTo: ops._id, createdBy: ops._id, requirementType: 'SHOP_DETAILS' });
  siteId = String((await Site.create({ project: project._id, seq: 1, siteCode: 'P-UNITS-S1', scenario: 'MEASUREMENT_REQUIRED', shopName: 'Shop U1', boardType: 'GSB Single Side', quantity: 2, district: 'Madurai', lat: 9.9, lng: 78.1, channel: 'VENDOR', vendor: vendor._id }))._id);
});
afterAll(async () => {
  await disconnectDb();
  await mongod.stop();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('one unit per quantity', () => {
  it('stores each unit of a board with its own size, installation and answers', async () => {
    const res = await saveBoards([GSB, ACR]);
    expect(res.status).toBe(200);
    const b = await boardOf('b1');
    expect(b.units).toHaveLength(2);
    expect(b.units[0]).toMatchObject({ key: 'b1-u1', unitNo: 1, width: 6, height: 4, installationType: 'wall_mount' });
    expect(b.units[1]).toMatchObject({ key: 'b1-u2', unitNo: 2, width: 8, height: 3, installationType: 'roof_top' });
    expect(b.units[0].answers[0]).toMatchObject({ key: 'power_available', answer: 'Yes' });
    expect(b.units[1].answers[0]).toMatchObject({ key: 'power_available', answer: 'No' });
  });

  it('keeps a board an older phone sent (no units) as ONE unit made of the board size', async () => {
    const b = await boardOf('b2');
    expect(b.units).toHaveLength(1);
    expect(b.units[0]).toMatchObject({ unitNo: 1, width: 3, height: 2 });
  });

  it('puts each photo with the unit whose key it carries', async () => {
    expect((await upload('SHOP_FRONT', 'b1', 'b1-u1')).status).toBe(201);
    expect((await upload('CLOSE_UP', 'b1', 'b1-u2')).status).toBe(201);
    expect((await upload('LEFT_SIDE', 'b1', 'b1-u2')).status).toBe(201);
    const b = await boardOf('b1');
    expect(b.units[0].photos.map((p: { category: string }) => p.category)).toEqual(['SHOP_FRONT']);
    expect(b.units[1].photos.map((p: { category: string }) => p.category).sort()).toEqual(['CLOSE_UP', 'LEFT_SIDE']);
    expect(b.units[1].photos[0].unitKey).toBe('b1-u2');
    expect(b.photoCount).toBe(3); // the board still lists every unit's photos together (older screens)
  });

  it('gives a photo with no unitKey (older phone) to the first unit', async () => {
    expect((await upload('SURROUNDINGS', 'b1')).status).toBe(201);
    const b = await boardOf('b1');
    expect(b.units[0].photos.map((p: { category: string }) => p.category).sort()).toEqual(['SHOP_FRONT', 'SURROUNDINGS']);
    expect(b.units[1].photos).toHaveLength(2);
  });

  it('gives each unit its own 2D and 3D picture, and a new one replaces only that unit\'s', async () => {
    expect((await render('b1', '2d', 'b1-u1')).status).toBe(200);
    expect((await render('b1', '2d', 'b1-u2')).status).toBe(200);
    expect((await render('b1', '3d', 'b1-u2')).status).toBe(200);
    let b = await boardOf('b1');
    const first2d = b.units[0].drawing2d.id;
    expect(b.units[0].drawing2d).toBeTruthy();
    expect(b.units[1].drawing2d).toBeTruthy();
    expect(b.units[0].view3d).toBeNull();
    expect(b.units[1].view3d).toBeTruthy();
    expect(b.units[1].drawing2d.id).not.toBe(first2d);
    // Unit 2 draws again: its older draft leaves, unit 1's picture stays.
    expect((await render('b1', '2d', 'b1-u2')).status).toBe(200);
    b = await boardOf('b1');
    expect(b.units[0].drawing2d.id).toBe(first2d);
    expect(b.units[1].photos.every((p: { category: string }) => !p.category.startsWith('DRAWING'))).toBe(true);
    const all = (await detail()).boards.find((x: { key: string }) => x.key === 'b1');
    expect(all.units[1].drawing2d).toBeTruthy();
  });

  it('refuses a unit key with bad characters', async () => {
    expect((await upload('SHOP_FRONT', 'b1', 'bad key!')).status).toBe(422);
  });
});

