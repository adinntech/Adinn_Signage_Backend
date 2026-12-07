import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import type { Express } from 'express';

/**
 * Per-board installation (2026-12-07). "Same installation" stores the code on the board line; "Different installations" stores each
 * physical board's own code on its unit (units[].installationType) and leaves the line's code empty. Both are a per-board installation:
 * the submit must not then ask for the old shop-level yes / no feasibility list. Every unit code is checked against the catalog and the
 * line's media like the line code. Runs on an in-memory database only; never touches Atlas.
 */
let mongod: MongoMemoryServer;
let app: Express;
let disconnectDb: () => Promise<unknown>;
let root: string;
let token = '';
let otherToken = '';
let makeSite: (code: string) => Promise<string>;
const api = () => request(app);
const auth = (t = token) => ({ Authorization: `Bearer ${t}` });

let n = 0;
const png = () => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(`inst-${++n}-${Math.random()}`)]);
const meta = (category: string, mediaKey: string, unitKey?: string) =>
  JSON.stringify([{ category, mediaKey, ...(unitKey ? { unitKey } : {}), capturedAt: new Date().toISOString(), lat: 9.9, lng: 78.1, width: 1600, height: 1200, clientId: `cid-${Math.random().toString(36).slice(2)}-${n}` }]);
const save = (siteId: string, body: Record<string, unknown>, t = token) => api().put(`/api/v1/recce/shops/${siteId}/draft`).set(auth(t)).send(body);
const submit = (siteId: string, key: string) => api().post(`/api/v1/recce/shops/${siteId}/submit`).set(auth()).send({ idempotencyKey: key });
const RECT = (unit: string) => ({ id: `r-${Math.random().toString(36).slice(2)}`, type: 'rectangle', x: 1, y: 2, w: 50, h: 30, color: 4294901760, itemId: unit });

/** NLB line b1 with one unit per entry of [inst] (undefined = that unit has no own code); [line] = the line's own code. */
const NLB = (inst: (string | undefined)[], line?: string, sizes?: [number, number][]) => ({
  key: 'b1', name: 'NLB Single Side', mediaType: 'NLB', seq: 1, mediaCode: 'NLB', quantity: inst.length, sided: 'SINGLE', unit: 'FT', width: 6, height: 4,
  ...(line ? { installationType: line } : {}),
  units: inst.map((c, i) => ({ key: `b1-u${i + 1}`, unitNo: i + 1, width: sizes?.[i]?.[0] ?? 6, height: sizes?.[i]?.[1] ?? 4, unit: 'FT', ...(c ? { installationType: c } : {}), answers: [] })),
});

/** Every unit gets its own marked photo (the board-evidence rule) plus the office's name-board photo. */
const evidence = async (siteId: string, units: number) => {
  expect((await api().post(`/api/v1/recce/shops/${siteId}/photos`).set(auth()).attach('photos', png(), 'p.png').field('meta', meta('NAME_BOARD', 'b1', 'b1-u1'))).status).toBe(201);
  for (let i = 1; i <= units; i++) {
    const unit = `b1-u${i}`;
    const r = await api().post(`/api/v1/recce/shops/${siteId}/photos`).set(auth()).attach('photos', png(), 'p.png').field('meta', meta('SHOP_FRONT', 'b1', unit));
    expect(r.status).toBe(201);
    const p = (r.body.data.photos as { id: string; unitKey: string | null; category: string }[]).find((x) => x.unitKey === unit && x.category === 'SHOP_FRONT')!;
    const m = await api().put(`/api/v1/recce/shops/${siteId}/photos/${p.id}/annotation`).set(auth()).attach('edited', png(), 'm.png').field('annotations', JSON.stringify([RECT(unit)]));
    expect(m.status).toBe(200);
  }
};

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'recce-inst-'));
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

  const kyc = { pan: true, gst: true, bank: true, address: true };
  const vendor = await Vendor.create({ code: 'VND-I', name: 'VND-I', nameKey: 'VND-I', type: 'ORGANIZATION', mobile: '9000000011', status: 'ACTIVE', kyc });
  const other = await Vendor.create({ code: 'VND-J', name: 'VND-J', nameKey: 'VND-J', type: 'ORGANIZATION', mobile: '9000000012', status: 'ACTIVE', kyc });
  const ops = await User.create({ name: 'OPS', email: 'ops-i@t.com', role: 'OPERATIONS', passwordHash: await hashPassword('Passw0rd!x') });
  await User.create({ name: 'VI', email: 'vi@t.com', role: 'VENDOR', vendorId: vendor._id, passwordHash: await hashPassword('Passw0rd!x') });
  await User.create({ name: 'VJ', email: 'vj@t.com', role: 'VENDOR', vendorId: other._id, passwordHash: await hashPassword('Passw0rd!x') });
  token = (await api().post('/api/v1/auth/login').send({ email: 'vi@t.com', password: 'Passw0rd!x' })).body.data.accessToken;
  otherToken = (await api().post('/api/v1/auth/login').send({ email: 'vj@t.com', password: 'Passw0rd!x' })).body.data.accessToken;
  const client = await Client.create({ name: 'Amul', code: 'AM' });
  const project = await Project.create({ code: 'P-INS', name: 'Installations', client: client._id, status: 'IN_PROGRESS', assignedTo: ops._id, createdBy: ops._id, requirementType: 'SHOP_DETAILS' });
  let seq = 0;
  makeSite = async (code: string) =>
    String((await Site.create({ project: project._id, seq: ++seq, siteCode: `P-INS-${code}`, scenario: 'MEASUREMENT_REQUIRED', shopName: `Shop ${code}`, boardType: 'NLB Single Side', quantity: 2, district: 'Madurai', lat: 9.9, lng: 78.1, channel: 'VENDOR', vendor: vendor._id }))._id);
});
afterAll(async () => {
  await disconnectDb();
  await mongod.stop();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('a per-board installation satisfies the submit (no shop-level feasibility list asked)', () => {
  it.each([
    ['quantity 1, own code', [['wall_mount']], undefined, undefined],
    ['same size, same installation (line code, units carry it too)', [['wall_mount', 'wall_mount']], 'wall_mount', undefined],
    ['different sizes, same installation', [['wall_mount', 'wall_mount']], 'wall_mount', [[6, 4], [3, 2]]],
    ['same size, different installations (units only, line empty)', [['wall_mount', 'shop_fascia']], undefined, undefined],
    ['different sizes, different installations (units only, line empty)', [['wall_mount', 'shop_fascia']], undefined, [[6, 4], [3, 2]]],
  ] as [string, [string[]], string | undefined, [number, number][] | undefined][])('%s', async (label, [inst], line, sizes) => {
    const siteId = await makeSite(label.replace(/[^a-z]/gi, '').slice(0, 20) + n);
    expect((await save(siteId, { mediaItems: [NLB(inst, line, sizes)] })).status).toBe(200);
    await evidence(siteId, inst.length);
    const r = await submit(siteId, `key-inst-${n}-${Date.now()}`);
    expect(r.status, JSON.stringify(r.body.error)).toBe(200);
    expect(r.body.data.version).toBe(1);
    const d = (await api().get(`/api/v1/recce/shops/${siteId}`).set(auth())).body.data;
    const units = d.boards[0].units.map((u: { installationType: string | null }) => u.installationType);
    expect(units).toEqual(inst);
  });
});

describe('a genuinely missing installation is still refused', () => {
  it('no code on the line nor on any unit, and no feasibility answers: refused', async () => {
    const siteId = await makeSite('none');
    expect((await save(siteId, { mediaItems: [NLB([undefined, undefined])] })).status).toBe(200);
    await evidence(siteId, 2);
    const r = await submit(siteId, 'key-inst-none');
    expect(r.status).toBe(400);
    expect(r.body.error.message).toMatch(/Installation feasibility is incomplete/);
  });

  it('a client-sent completion flag or status is ignored (unknown fields are stripped)', async () => {
    const siteId = await makeSite('forged');
    const forged = { ...NLB([undefined, undefined]), complete: true, installationDone: true, status: 'APPROVED' };
    expect((await save(siteId, { mediaItems: [forged], ready: true })).status).toBe(200);
    await evidence(siteId, 2);
    expect((await submit(siteId, 'key-inst-forged')).status).toBe(400);
  });
});

describe('every unit code is checked like the line code', () => {
  let siteId = '';
  beforeAll(async () => {
    siteId = await makeSite('refs');
  });

  it('an unknown unit installation is refused', async () => {
    const r = await save(siteId, { mediaItems: [NLB(['wall_mount', 'no_such_mount'])] });
    expect(r.status).toBe(400);
    expect(r.body.error.message).toMatch(/Unknown installation type no_such_mount/);
  });

  it('an inactive (switched off) unit installation is refused when newly chosen', async () => {
    const { CatalogInstallation } = await import('../src/modules/catalog/catalog.model');
    await CatalogInstallation.updateOne({ code: 'support_pipe' }, { $set: { active: false } });
    try {
      const r = await save(siteId, { mediaItems: [NLB(['wall_mount', 'support_pipe'])] });
      expect(r.status).toBe(400);
      expect(r.body.error.message).toMatch(/Unknown installation type support_pipe/);
    } finally {
      await CatalogInstallation.updateOne({ code: 'support_pipe' }, { $set: { active: true } });
    }
  });

  it('a phone subtype choice the per-media list does not hold (Projecting Mount on a Double Side board) still saves per unit', async () => {
    const other = await makeSite('projecting');
    const line = { ...NLB(['flange_bracket', 'double_pole']), sided: 'DOUBLE' };
    expect((await save(other, { mediaItems: [line] })).status).toBe(200);
  });

  it('a wrong type or an operator object is refused by the validator, nothing is stored', async () => {
    for (const bad of [{ $ne: null }, 12, 'Wall Mount', '../x']) {
      const line = NLB(['wall_mount', 'wall_mount']);
      (line.units[1] as Record<string, unknown>).installationType = bad;
      expect((await save(siteId, { mediaItems: [line] })).status, JSON.stringify(bad)).toBe(422);
    }
    const d = (await api().get(`/api/v1/recce/shops/${siteId}`).set(auth())).body.data;
    const units = (d.boards ?? []).flatMap((b: { units?: { installationType?: string | null }[] }) => b.units ?? []);
    expect(units.filter((u: { installationType?: string | null }) => u.installationType)).toEqual([]);
  });

  it('valid unit codes save and are returned per unit', async () => {
    expect((await save(siteId, { mediaItems: [NLB(['wall_mount', 'shop_fascia'])] })).status).toBe(200);
    const d = (await api().get(`/api/v1/recce/shops/${siteId}`).set(auth())).body.data;
    expect(d.boards[0].installationType ?? null).toBeNull();
    // the flat `mediaItems` the phone re-adopts after every save carries each board's own installation too (the reported bug: it did not)
    expect(d.mediaItems[0].units.map((u: { key: string; installationType: string }) => [u.key, u.installationType])).toEqual([['b1-u1', 'wall_mount'], ['b1-u2', 'shop_fascia']]);
    expect(d.boards[0].units.map((u: { key: string; installationType: string }) => [u.key, u.installationType])).toEqual([['b1-u1', 'wall_mount'], ['b1-u2', 'shop_fascia']]);
  });

  it('another vendor cannot read or change this shop', async () => {
    expect((await save(siteId, { mediaItems: [NLB(['rooftop', 'rooftop'])] }, otherToken)).status).toBe(404);
    expect((await api().get(`/api/v1/recce/shops/${siteId}`).set(auth(otherToken))).status).toBe(404);
    const d = (await api().get(`/api/v1/recce/shops/${siteId}`).set(auth())).body.data;
    expect(d.boards[0].units.map((u: { installationType: string }) => u.installationType)).toEqual(['wall_mount', 'shop_fascia']);
  });
});
