import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import type { Express } from 'express';

/**
 * Board-wise review status on the phone (approved 2026-12-26): the unit review rows of `GET /recce/shops/:siteId/unit-versions` and of the
 * reviewer workspace (`unitBoards`) carry `reviewerRole`, the role of the person who actually decided (taken from the login, never from the
 * request). A revert row carries the reverter's role, the approval row keeps the approver's. Older rows without a role answer null.
 */
let mongod: MongoMemoryServer;
let app: Express;
let disconnectDb: () => Promise<unknown>;
let root: string;
let tokens = { va: '', ops: '', cs: '', admin: '' };
const sites: string[] = [];
const subs: string[] = [];
const api = () => request(app);
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
let n = 0;
const png = () => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(`ur-${++n}-${Math.random()}`)]);
const meta = (category: string, unitKey: string) => JSON.stringify([{ category, mediaKey: 'b1', unitKey, capturedAt: new Date().toISOString(), lat: 9.9, lng: 78.1, width: 1600, height: 1200, clientId: `cid-${Math.random().toString(36).slice(2)}-${n}` }]);
const line = () => ({ key: 'b1', name: 'GSB SINGLE', mediaType: 'GSB', seq: 1, mediaCode: 'GSB', quantity: 2, sided: 'SINGLE', unit: 'FT', width: 6, height: 4, installationType: 'wall_mount', units: ['b1-u1', 'b1-u2'].map((k, i) => ({ key: k, unitNo: i + 1, width: 6, height: 4, unit: 'FT', installationType: 'wall_mount', answers: [] })) });
const rect = (uk: string) => JSON.stringify([{ id: 'r1', type: 'rectangle', x: 1, y: 2, w: 50, h: 30, color: 4294901760, itemId: uk }]);
const checklist = ['correct_shop', 'shop_front', 'board_area', 'angles', 'measurements', 'media_type', 'quantity', 'quality', 'client_req'].map((key) => ({ key, passed: true }));
const decide = (t: string, i: number, unitKey: string, decision: 'APPROVE' | 'REJECT' | 'REVERT', extra: Record<string, unknown> = {}) =>
  api().post(`/api/v1/recce-review/submissions/${subs[i]}/units/decision`).set(auth(t)).send({ decision, units: [{ boardKey: 'b1', unitKey, versionNo: 1 }], comment: decision === 'APPROVE' ? 'ok' : 'Board photo is blurred', ...(decision === 'APPROVE' ? { checklist } : {}), ...(decision === 'REVERT' ? { revertReason: 'Wrong measurement' } : {}), ...extra });
type Rev = { stage: string; stageLabel: string; decision: string; reviewer: unknown; reviewerRole: string | null; decidedAt: unknown; comment: string };
type Unit = { mediaKey: string; unitId: string; status: string; currentVersion: number; versions: { version: number; reviews: Rev[] }[] };
const units = async (i: number) => (await api().get(`/api/v1/recce/shops/${sites[i]}/unit-versions`).set(auth(tokens.va))).body.data.units as Unit[];
const reviewsOf = async (i: number, unitKey: string) => (await units(i)).find((u) => u.unitId === unitKey)!.versions.at(-1)!.reviews;
const workspaceReviews = async (t: string, i: number, unitKey: string) => {
  const boards = (await api().get(`/api/v1/recce-review/submissions/${subs[i]}`).set(auth(t))).body.data.unitBoards as { units: { unitId: string; versions: { reviews: Rev[] }[] }[] }[];
  return boards[0]!.units.find((u) => u.unitId === unitKey)!.versions.at(-1)!.reviews;
};

async function submitShop(site: string, key: string) {
  expect((await api().put(`/api/v1/recce/shops/${site}/draft`).set(auth(tokens.va)).send({ mediaItems: [line()] })).status).toBe(200);
  for (const uk of ['b1-u1', 'b1-u2']) {
    expect((await api().post(`/api/v1/recce/shops/${site}/photos`).set(auth(tokens.va)).attach('photos', png(), 'p.png').field('meta', meta('NAME_BOARD', uk))).status).toBe(201);
    const up = await api().post(`/api/v1/recce/shops/${site}/photos`).set(auth(tokens.va)).attach('photos', png(), 'p.png').field('meta', meta('SHOP_FRONT', uk));
    const p = (up.body.data.photos as { id: string; unitKey: string | null; category: string }[]).find((x) => x.category === 'SHOP_FRONT' && x.unitKey === uk)!;
    expect((await api().put(`/api/v1/recce/shops/${site}/photos/${p.id}/annotation`).set(auth(tokens.va)).attach('edited', png(), 'm.png').field('annotations', rect(uk))).status).toBe(200);
  }
  await api().put(`/api/v1/recce/shops/${site}/draft`).set(auth(tokens.va)).send({ installation: { ladderRequired: 'NO', scaffoldingRequired: 'NO', craneRequired: 'NO', hydraRequired: 'NO', manualInstallationPossible: 'YES' } }).expect(200);
  const r = await api().post(`/api/v1/recce/shops/${site}/submit`).set(auth(tokens.va)).send({ idempotencyKey: key });
  expect(r.status, JSON.stringify(r.body.error)).toBe(200);
}

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'recce-ur-'));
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
  const { RecceSubmission } = await import('../src/modules/recce-review/recceReview.model');
  app = (await import('../src/app')).createApp();
  const kyc = { pan: true, gst: true, bank: true, address: true };
  const va = await Vendor.create({ code: 'VND-UR', name: 'VND-UR', nameKey: 'VND-UR', type: 'ORGANIZATION', mobile: '9000000081', status: 'ACTIVE', kyc });
  const pw = await hashPassword('Passw0rd!x');
  const ops = await User.create({ name: 'OPS', email: 'ops-ur@t.com', role: 'OPERATIONS', passwordHash: pw });
  const cs = await User.create({ name: 'CS Rev', email: 'cs-ur@t.com', role: 'CLIENT_SERVICING', passwordHash: pw });
  await User.create({ name: 'Admin', email: 'ad-ur@t.com', role: 'SUPER_ADMIN', passwordHash: pw });
  await User.create({ name: 'VA', email: 'va-ur@t.com', role: 'VENDOR', vendorId: va._id, passwordHash: pw });
  const login = async (email: string) => (await api().post('/api/v1/auth/login').send({ email, password: 'Passw0rd!x' })).body.data.accessToken as string;
  tokens = { va: await login('va-ur@t.com'), ops: await login('ops-ur@t.com'), cs: await login('cs-ur@t.com'), admin: await login('ad-ur@t.com') };
  const client = await Client.create({ name: 'Novateur', code: 'NV' });
  const project = await Project.create({ code: 'P-UR', name: 'Roles', client: client._id, status: 'IN_PROGRESS', assignedTo: ops._id, createdBy: cs._id as never, requirementType: 'SHOP_DETAILS' });
  for (const seq of [1, 2, 3]) {
    const s = String((await Site.create({ project: project._id, seq, siteCode: `P-UR-S${seq}`, scenario: 'MEASUREMENT_REQUIRED', shopName: `Shop ${seq}`, boardType: 'GSB Single Side', quantity: 2, district: 'Madurai', lat: 9.9, lng: 78.1, channel: 'VENDOR', vendor: va._id }))._id);
    sites.push(s);
    await submitShop(s, `ur-key-000${seq}`);
    subs.push(String((await RecceSubmission.findOne({ site: s }).select('_id').lean())!._id));
  }
});
afterAll(async () => {
  await disconnectDb();
  await mongod.stop();
  fs.rmSync(root, { recursive: true, force: true });
});

/** The server numbers the physical units itself (media code + number); the draft keys b1-u1 / b1-u2 become these. */
const U1 = 'SS-01';
const U2 = 'SS-02';

describe('unit review rows carry the deciding role', () => {
  it('before any decision: the field is present and null (no team is guessed)', async () => {
    const rs = await reviewsOf(0, U1);
    expect(rs.length).toBeGreaterThan(0);
    for (const r of rs) {
      expect(r).toHaveProperty('reviewerRole', null);
      expect(r.decision).toBe('PENDING');
    }
  });

  it('Operations approval -> OPERATIONS; Client Servicing rejection -> CLIENT_SERVICING (phone and reviewer views)', async () => {
    expect((await decide(tokens.ops, 0, U1, 'APPROVE')).status).toBe(200);
    expect((await decide(tokens.cs, 0, U2, 'REJECT')).status).toBe(200);
    const u1 = await reviewsOf(0, U1);
    expect(u1.find((r) => r.decision === 'APPROVED')).toMatchObject({ stage: 'OPS', reviewerRole: 'OPERATIONS' });
    const u2 = await reviewsOf(0, U2);
    expect(u2.find((r) => r.decision === 'REJECTED')).toMatchObject({ stage: 'CS', reviewerRole: 'CLIENT_SERVICING' });
    const w = await workspaceReviews(tokens.ops, 0, U2);
    expect(w.find((r) => r.decision === 'REJECTED')).toMatchObject({ reviewerRole: 'CLIENT_SERVICING' });
  });

  it('a reviewerRole sent in the request is ignored: the login decides', async () => {
    expect((await decide(tokens.ops, 1, U2, 'APPROVE', { reviewerRole: 'SUPER_ADMIN' })).status).toBe(200);
    expect((await reviewsOf(1, U2)).find((r) => r.decision === 'APPROVED')).toMatchObject({ reviewerRole: 'OPERATIONS' });
  });

  it('Client Servicing reverts an Operations approval: the revert row is CLIENT_SERVICING, the approval row stays OPERATIONS', async () => {
    expect((await decide(tokens.cs, 0, U1, 'REVERT')).status).toBe(200);
    const rs = await reviewsOf(0, U1);
    expect(rs.find((r) => r.decision === 'REVERTED')).toMatchObject({ stage: 'CS', reviewerRole: 'CLIENT_SERVICING' });
    expect(rs.find((r) => r.decision === 'APPROVED')).toMatchObject({ reviewerRole: 'OPERATIONS' });
    expect((await units(0)).find((u) => u.unitId === U1)!.status).toBe('REWORK');
  });

  it('Operations reverts a Client Servicing approval: the revert row is OPERATIONS', async () => {
    expect((await decide(tokens.cs, 1, U1, 'APPROVE')).status).toBe(200);
    expect((await decide(tokens.ops, 1, U1, 'REVERT')).status).toBe(200);
    const rs = await reviewsOf(1, U1);
    expect(rs.find((r) => r.decision === 'REVERTED')).toMatchObject({ stage: 'OPS', reviewerRole: 'OPERATIONS' });
    expect(rs.find((r) => r.decision === 'APPROVED')).toMatchObject({ reviewerRole: 'CLIENT_SERVICING' });
  });

  it('Admin override rejection: the decided rows are SUPER_ADMIN, even on the OPS / CS stages', async () => {
    const r = await api().post(`/api/v1/recce-review/submissions/${subs[2]}/override`).set(auth(tokens.admin)).send({ action: 'REJECT', reason: 'Wrong shop surveyed' });
    expect(r.status, JSON.stringify(r.body.error)).toBe(200);
    for (const u of await units(2)) {
      expect(u.status).toBe('REJECTED');
      const decided = u.versions.at(-1)!.reviews.filter((x) => x.decision === 'REJECTED');
      expect(decided.length).toBeGreaterThan(0);
      for (const x of decided) expect(x.reviewerRole).toBe('SUPER_ADMIN');
    }
  });

  it('an older row without a stored role answers null, and every existing field is still there', async () => {
    const { RecceSubmission } = await import('../src/modules/recce-review/recceReview.model');
    await RecceSubmission.collection.updateOne({ _id: new (await import('mongoose')).Types.ObjectId(subs[2]) }, { $unset: { 'mediaItems.$[].units.$[].reviews.$[].reviewerRole': '' } });
    const list = await units(2);
    for (const u of list) {
      expect(Object.keys(u)).toEqual(expect.arrayContaining(['mediaKey', 'boardName', 'mediaType', 'unitId', 'unitNo', 'status', 'currentVersion', 'versions', 'reworks']));
      for (const x of u.versions.at(-1)!.reviews) {
        expect(Object.keys(x)).toEqual(expect.arrayContaining(['stage', 'stageLabel', 'decision', 'reviewer', 'decidedAt', 'comment', 'reworkId', 'items', 'reviewerRole']));
        expect(x.reviewerRole).toBeNull();
      }
    }
  });
});
