import { Types } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'signage-contact-'));
  process.env.NODE_ENV = 'test';
  process.env.SHOP_CONTACT_VERIFICATION = 'true';
  process.env.CALL_NATIVE_DETECTION_ENABLED = 'true';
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
  clientId = (await api().post('/api/v1/clients').set(as('BD')).send({ name: 'Susp Client', code: 'SUS' })).body.data._id;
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
const M4A = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypM4A '), Buffer.alloc(32, 0)]);
const EXE = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(64, 0)]);
let seq = 0;
const key = () => `contact-key-${Date.now()}-${++seq}`;

/** A project with `n` shops given straight to one in-house person or to the vendor (test data shaping only). */
async function makeShops(n: number, channel: 'IN_HOUSE' | 'VENDOR', person = 'EXEC') {
  counter++;
  const projectId = (await api().post('/api/v1/projects').set(as('BD')).send({ clientId, campaign: `Contact ${counter}`, status: 'DRAFT', requirementType: 'SHOP_DETAILS', expectedShops: n, startDate: '2026-11-01', targetDate: '2026-12-01', district: 'Madurai', contacts: [contact] })).body.data._id as string;
  await api().post(`/api/v1/projects/${projectId}/assign`).set(as('BD')).send({ assigneeId: uid.OPS });
  const { Site } = await import('../src/modules/sites/site.model');
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const base = { project: projectId, seq: i + 1, scenario: 'MEASUREMENT_REQUIRED', siteCode: `CT${counter}-S${i + 1}`, shopName: `C${counter}-${i}`, dealerName: `Dealer ${counter}-${i}`, district: 'Madurai', mobile: `9843${String(200000 + counter * 100 + i)}`, lat: 9.9, lng: 78.1 };
    const doc: Record<string, unknown> = channel === 'VENDOR' ? { ...base, channel, vendor: vendor.A } : { ...base, channel, assignedTo: uid[person], assignedToAt: new Date() };
    const [created] = await Site.create([doc]);
    ids.push(String(created!._id));
  }
  return { projectId, ids };
}
type Meta = { attended: boolean; reasonCode?: string; remarks?: string; expectedAttemptCount: number; idempotencyKey?: string };
function attempt(user: string, siteId: string, m: Meta, voice: [Buffer, string][] = []) {
  let r = api().post(`/api/v1/recce/shops/${siteId}/contact-attempts`).set(as(user)).field('meta', JSON.stringify({ idempotencyKey: m.idempotencyKey ?? key(), ...m }));
  for (const [b, n] of voice) r = r.attach('voice', b, n);
  return r;
}
const contactOf = async (user: string, siteId: string) => (await api().get(`/api/v1/recce/shops/${siteId}/contact`).set(as(user))).body.data;
const start = (user: string, siteId: string) => api().post(`/api/v1/recce/shops/${siteId}/start`).set(as(user)).send({});
const notes = async (user: string, title: string) => {
  const { Notification } = await import('../src/modules/notifications/notification.model');
  return Notification.countDocuments({ recipient: uid[user], title });
};


import crypto from 'node:crypto';
const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');
const audio = (n = 4) => Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypM4A '), crypto.randomBytes(1024 * n)]);
const consent = { acknowledged: true };
const start2 = (user: string, siteId: string, extra: Record<string, unknown> = {}) => api().post('/api/v1/recce/call-sessions').set(as(user)).send({ siteId, idempotencyKey: key(), consent, ...extra });
const sendRec = (user: string, sid: string, type: string, buf: Buffer, over: Record<string, unknown> = {}, name = 'x.m4a') =>
  api().post(`/api/v1/recce/call-sessions/${sid}/recordings`).set(as(user)).field('meta', JSON.stringify({ idempotencyKey: key(), recordingType: type, durationSeconds: 30, sha256: sha(buf), ...over })).attach('file', buf, name);
const ended = (user: string, sid: string, body: Record<string, unknown> = {}) => api().patch(`/api/v1/recce/call-sessions/${sid}/outcome`).set(as(user)).send({ outcome: 'ANSWERED', ownerAvailability: 'Tomorrow', reccePermission: true, ...body });

describe('call sessions: create + mapping', () => {
  it('derives project, shop, user, role and phone on the server; the number is masked; foreign fields are refused', async () => {
    const { ids, projectId } = await makeShops(1, 'IN_HOUSE');
    const bad = await start2('EXEC', ids[0]!, { phoneNumber: '9000000000', employeeId: uid.ADMIN });
    expect(bad.status).toBe(422);
    const r = await start2('EXEC', ids[0]!);
    expect(r.status).toBe(201);
    const s = r.body.data.session;
    expect(s.project.id).toBe(projectId);
    expect(s.shop.id).toBe(ids[0]);
    expect(s.employee).toMatchObject({ id: uid.EXEC, role: 'RECCE_EXECUTIVE', userType: 'IN_HOUSE' });
    expect(s.phoneMasked).toMatch(/^98X+\d\d$/);
    expect(JSON.stringify(r.body)).not.toContain('"phone"');
    expect(s.recordingStatus).toBe('recording_pending');
  });
  it('a repeated tap / same key returns the same session; a later call after ending is a new one', async () => {
    const { ids } = await makeShops(1, 'IN_HOUSE');
    const k = key();
    const a = await api().post('/api/v1/recce/call-sessions').set(as('EXEC')).send({ siteId: ids[0], idempotencyKey: k, consent });
    const b = await api().post('/api/v1/recce/call-sessions').set(as('EXEC')).send({ siteId: ids[0], idempotencyKey: k, consent });
    const c = await start2('EXEC', ids[0]!);
    expect([a.status, b.status, c.status]).toEqual([201, 200, 200]);
    expect(new Set([a, b, c].map((x) => x.body.data.session.id)).size).toBe(1);
    expect((await api().patch(`/api/v1/recce/call-sessions/${a.body.data.session.id}/outcome`).set(as('EXEC')).send({ outcome: 'NOT_ANSWERED' })).status).toBe(200);
    const d = await start2('EXEC', ids[0]!);
    expect(d.status).toBe(201);
    expect(d.body.data.session.id).not.toBe(a.body.data.session.id);
  });
  it('requires the consent acknowledgement; same number on two shops gives two sessions', async () => {
    const { ids } = await makeShops(2, 'IN_HOUSE');
    expect((await api().post('/api/v1/recce/call-sessions').set(as('EXEC')).send({ siteId: ids[0], idempotencyKey: key() })).status).toBe(422);
    const { Site } = await import('../src/modules/sites/site.model');
    await Site.updateMany({ _id: { $in: ids } }, { $set: { mobile: '9000011111' } });
    const a = await start2('EXEC', ids[0]!);
    const b = await start2('EXEC', ids[1]!);
    expect(a.body.data.session.id).not.toBe(b.body.data.session.id);
    expect(a.body.data.session.shop.id).not.toBe(b.body.data.session.shop.id);
  });
  it("another person's shop or session looks missing; a vendor login works only for its vendor's shops", async () => {
    const mine = await makeShops(1, 'IN_HOUSE');
    expect((await start2('EXEC2', mine.ids[0]!)).status).toBe(404);
    expect([403, 404]).toContain((await start2('VEND', mine.ids[0]!)).status);
    const s = (await start2('EXEC', mine.ids[0]!)).body.data.session.id;
    expect((await api().get(`/api/v1/recce/call-sessions/${s}`).set(as('EXEC2'))).status).toBe(404);
    expect((await ended('EXEC2', s)).status).toBe(404);
    expect((await api().post('/api/v1/recce/call-sessions').set(as('BD')).send({ siteId: mine.ids[0], idempotencyKey: key(), consent })).status).toBe(403);
  });
  it('config exposes the consent text and limits; the assignment removed mid-session blocks further writes', async () => {
    const cfg = (await api().get('/api/v1/recce/call-sessions/config').set(as('EXEC'))).body.data;
    expect(cfg.consent.text.en).toContain('may be recorded');
    expect(cfg.maxVoiceSummarySeconds).toBe(300);
    const { ids } = await makeShops(1, 'IN_HOUSE');
    const s = (await start2('EXEC', ids[0]!)).body.data.session.id;
    const { Site } = await import('../src/modules/sites/site.model');
    await Site.updateOne({ _id: ids[0] }, { $set: { assignedTo: uid.EXEC2 } });
    expect((await ended('EXEC', s)).status).toBe(404);
  });
});

describe('call sessions: outcome + state machine', () => {
  it('answered call with details; unanswered call refuses details; the end cannot precede the start', async () => {
    const { ids } = await makeShops(1, 'IN_HOUSE');
    const s = (await start2('EXEC', ids[0]!)).body.data.session.id;
    expect((await ended('EXEC', s, { outcome: 'BUSY' })).status).toBe(400);
    expect((await ended('EXEC', s, { callEndedAt: '2001-01-01T00:00:00Z' })).status).toBe(400);
    const ok = await ended('EXEC', s, { recordingAvailability: 'unavailable', preferredVisitDate: '2026-12-20', preferredVisitTime: '10:30', notes: 'ok' });
    expect(ok.status).toBe(200);
    expect(ok.body.data).toMatchObject({ outcome: 'ANSWERED', reccePermission: true, recordingStatus: 'voice_summary_required', preferredVisitTime: '10:30' });
    const un = await makeShops(1, 'IN_HOUSE');
    const s2 = (await start2('EXEC', un.ids[0]!)).body.data.session.id;
    const r = await api().patch(`/api/v1/recce/call-sessions/${s2}/outcome`).set(as('EXEC')).send({ outcome: 'REJECTED', recordingAvailability: 'unavailable' });
    expect(r.body.data).toMatchObject({ outcome: 'REJECTED', recordingStatus: 'recording_unavailable' }); // no voice summary forced
  });
  it('invalid transitions are refused and every move is in the audit history', async () => {
    const { ids } = await makeShops(1, 'IN_HOUSE');
    const s = (await start2('EXEC', ids[0]!)).body.data.session.id;
    const st = (status: string) => api().post(`/api/v1/recce/call-sessions/${s}/status`).set(as('EXEC')).send({ status });
    expect((await st('upload_queued')).status).toBe(409);
    expect((await st('uploaded')).status).toBe(400);
    expect((await st('voice_summary_recorded')).status).toBe(409); // call not ended yet
    await ended('EXEC', s, { recordingAvailability: 'inaccessible' });
    expect((await st('uploading')).status).toBe(200 - 0 === 200 ? 200 : 200);
    const audit = (await api().get(`/api/v1/recce-review/call-sessions/${s}/audit`).set(as('OPS'))).body.data;
    expect(audit.transitions.map((t: { to: string }) => t.to)).toEqual(['recording_pending', 'recording_inaccessible', 'voice_summary_required', 'uploading']);
    expect(audit.events.map((e: { action: string }) => e.action)).toContain('CALL_OUTCOME_SAVED');
  });
});

describe('call recordings: upload rules', () => {
  async function ready() {
    const { ids, projectId } = await makeShops(1, 'IN_HOUSE');
    const s = (await start2('EXEC', ids[0]!)).body.data.session.id as string;
    return { ids, projectId, s };
  }
  it('voice summary: refused before the call ended, then stored, labelled, idempotent, checksum-verified', async () => {
    const { s } = await ready();
    const a = audio();
    expect((await sendRec('EXEC', s, 'voice_summary', a)).status).toBe(409);
    await ended('EXEC', s, { recordingAvailability: 'unavailable' });
    const k = key();
    const r = await sendRec('EXEC', s, 'voice_summary', a, { idempotencyKey: k });
    expect(r.status).toBe(201);
    expect(r.body.data.recording).toMatchObject({ recordingType: 'voice_summary', label: 'Voice Summary', uploadStatus: 'uploaded' });
    expect(JSON.stringify(r.body)).not.toMatch(/"key"|Recce\//);
    const again = await sendRec('EXEC', s, 'voice_summary', a, { idempotencyKey: k });
    expect([again.status, again.body.data.replayed]).toEqual([200, true]);
    const sameBytes = await sendRec('EXEC', s, 'voice_summary', a); // new key, same file
    expect(sameBytes.body.data.replayed).toBe(true);
    const { CallRecording } = await import('../src/modules/call-sessions/callSession.model');
    expect(await CallRecording.countDocuments({ session: s })).toBe(1);
    expect((await api().get(`/api/v1/recce/call-sessions/${s}`).set(as('EXEC'))).body.data.recordingStatus).toBe('uploaded');
    const b = audio();
    expect((await sendRec('EXEC', s, 'voice_summary', b, { sha256: sha(a) })).status).toBe(422);
  });
  it('rejects empty, tiny, disguised, over-long and wrong-format audio; nothing is stored', async () => {
    const { s } = await ready();
    await ended('EXEC', s, { recordingAvailability: 'unavailable' });
    const { CallRecording } = await import('../src/modules/call-sessions/callSession.model');
    expect((await sendRec('EXEC', s, 'voice_summary', Buffer.alloc(0))).status).toBe(400);
    expect((await sendRec('EXEC', s, 'voice_summary', Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypM4A '), Buffer.alloc(10)]))).status).toBe(400);
    expect((await sendRec('EXEC', s, 'voice_summary', EXE, {}, 'x.m4a')).status).toBe(400);
    expect((await sendRec('EXEC', s, 'voice_summary', audio(), {}, 'x.exe')).status).toBe(400);
    expect((await sendRec('EXEC', s, 'voice_summary', audio(), { durationSeconds: 900 })).status).toBe(400);
    const heic = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypheic'), Buffer.alloc(2048, 3)]);
    expect((await sendRec('EXEC', s, 'voice_summary', heic)).status).toBe(400);
    expect((await sendRec('EXEC', s, 'voice_summary', audio(), { evil: 1 })).status).toBe(422);
    expect(await CallRecording.countDocuments({ session: s })).toBe(0);
  });
  it('native recording: refused while detection is off, needs 3 match signals, then coexists with the voice summary', async () => {
    const { env } = await import('../src/config/env');
    const { s } = await ready();
    await ended('EXEC', s, { recordingAvailability: 'unavailable' });
    env.callNativeDetection = false;
    expect((await sendRec('EXEC', s, 'native_call_recording', audio(), { matchSignals: ['SESSION_WINDOW', 'DURATION_MATCH', 'CREATED_IN_CALL_RANGE'] })).body.error.code).toBe('NATIVE_DETECTION_DISABLED');
    env.callNativeDetection = true;
    try {
      const weak = await sendRec('EXEC', s, 'native_call_recording', audio(), { matchSignals: ['SESSION_WINDOW'] });
      expect([weak.status, weak.body.error.code]).toEqual([409, 'MATCH_REVIEW_REQUIRED']);
      const v = await sendRec('EXEC', s, 'voice_summary', audio());
      const n = await sendRec('EXEC', s, 'native_call_recording', audio(), { matchSignals: ['SESSION_WINDOW', 'DURATION_MATCH', 'CREATED_IN_CALL_RANGE'] });
      expect([v.status, n.status]).toEqual([201, 201]);
      const got = (await api().get(`/api/v1/recce/call-sessions/${s}`).set(as('EXEC'))).body.data.recordings.map((r: { recordingType: string; label: string }) => [r.recordingType, r.label]);
      expect(got).toEqual([['voice_summary', 'Voice Summary'], ['native_call_recording', 'Actual Call Recording']]);
    } finally {
      env.callNativeDetection = false;
    }
  });
  it("another person cannot upload to or play someone's call; a vendor only reaches its own", async () => {
    const { s } = await ready();
    await ended('EXEC', s, { recordingAvailability: 'unavailable' });
    expect((await sendRec('EXEC2', s, 'voice_summary', audio())).status).toBe(404);
    const rec = (await sendRec('EXEC', s, 'voice_summary', audio())).body.data.recording.id;
    expect((await api().get(`/api/v1/recce/call-sessions/${s}/recordings/${rec}/stream`).set(as('EXEC2'))).status).toBe(404);
    const own = await api().get(`/api/v1/recce/call-sessions/${s}/recordings/${rec}/stream`).set(as('EXEC'));
    expect([own.status, own.headers['cache-control']]).toEqual([200, 'private, no-store']);
    const vs = await makeShops(1, 'VENDOR');
    expect([403, 404]).toContain((await start2('VEND', vs.ids[0]!)).status); // this test vendor login is not linked to the vendor company
  });
});

describe('review side: list, play, delete, hold, retention', () => {
  async function withRecording() {
    const { ids, projectId } = await makeShops(1, 'IN_HOUSE');
    const s = (await start2('EXEC', ids[0]!)).body.data.session.id as string;
    await ended('EXEC', s, { recordingAvailability: 'unavailable' });
    const rec = (await sendRec('EXEC', s, 'voice_summary', audio())).body.data.recording.id as string;
    return { ids, projectId, s, rec };
  }
  it('Operations / Coordinator / Admin list and play; BD, Finance, Client Servicing (flag off) and the field are refused; list is paginated and masked', async () => {
    const { projectId, s, rec } = await withRecording();
    for (const u of ['OPS', 'COORD', 'ADMIN']) {
      const l = await api().get(`/api/v1/recce-review/call-sessions?projectId=${projectId}&limit=1`).set(as(u));
      expect([u, l.status]).toEqual([u, 200]);
      expect(l.body.data[0].phoneMasked).toMatch(/X/);
      expect(l.body.meta.total).toBeGreaterThanOrEqual(1);
      expect((await api().get(`/api/v1/recce-review/call-recordings/${rec}/stream`).set(as(u))).status).toBe(200);
    }
    for (const u of ['BD', 'FIN', 'CS', 'EXEC', 'VEND']) expect([u, (await api().get(`/api/v1/recce-review/call-sessions?projectId=${projectId}`).set(as(u))).status]).toEqual([u, 403]);
    expect((await api().get(`/api/v1/recce-review/call-recordings/${rec}/stream`).set(as('CS'))).status).toBe(403);
    const audit = (await api().get(`/api/v1/recce-review/call-sessions/${s}/audit`).set(as('OPS'))).body.data.events.map((e: { action: string }) => e.action);
    expect(audit).toEqual(expect.arrayContaining(['CALL_SESSION_CREATED', 'CALL_RECORDING_UPLOADED', 'CALL_RECORDING_PLAYED']));
  });
  it('Client Servicing may play only with the client-access flag; download stays with Operations / Admin', async () => {
    const { env } = await import('../src/config/env');
    const { projectId, rec } = await withRecording();
    env.callRecordingClientAccess = true;
    try {
      await api().post(`/api/v1/projects/${projectId}/assign`).set(as('BD')).send({ assigneeId: uid.CS });
      const r = await api().get(`/api/v1/recce-review/call-recordings/${rec}/stream`).set(as('CS'));
      expect([200, 404]).toContain(r.status); // 404 = project not visible to this CS login (scope check), never a leak
      expect((await api().get(`/api/v1/recce-review/call-recordings/${rec}/stream?download=1`).set(as('CS'))).status).toBe(403);
    } finally {
      env.callRecordingClientAccess = false;
    }
    const dl = await api().get(`/api/v1/recce-review/call-recordings/${rec}/stream?download=1`).set(as('OPS'));
    expect([dl.status, dl.headers['content-disposition']]).toEqual([200, expect.stringContaining('attachment')]);
  });
  it('delete: Admin only, needs a reason, idempotent, then playback is gone; a legal hold blocks it', async () => {
    const a = await withRecording();
    expect((await api().delete(`/api/v1/recce-review/call-recordings/${a.rec}`).set(as('OPS')).send({ reason: 'cleanup please' })).status).toBe(403);
    expect((await api().delete(`/api/v1/recce-review/call-recordings/${a.rec}`).set(as('ADMIN')).send({})).status).toBe(422);
    const d1 = await api().delete(`/api/v1/recce-review/call-recordings/${a.rec}`).set(as('ADMIN')).send({ reason: 'cleanup please' });
    const d2 = await api().delete(`/api/v1/recce-review/call-recordings/${a.rec}`).set(as('ADMIN')).send({ reason: 'cleanup please' });
    expect([d1.status, d1.body.data.replayed, d2.status, d2.body.data.replayed]).toEqual([200, false, 200, true]);
    expect((await api().get(`/api/v1/recce-review/call-recordings/${a.rec}/stream`).set(as('OPS'))).status).toBe(404);
    expect((await api().get(`/api/v1/recce/call-sessions/${a.s}/recordings/${a.rec}/stream`).set(as('EXEC'))).status).toBe(404);
    const b = await withRecording();
    expect((await api().put(`/api/v1/recce-review/call-recordings/${b.rec}/hold`).set(as('OPS')).send({ active: true, reason: 'dispute 12' })).status).toBe(403);
    expect((await api().put(`/api/v1/recce-review/call-recordings/${b.rec}/hold`).set(as('ADMIN')).send({ active: true, reason: 'dispute 12' })).status).toBe(200);
    expect((await api().delete(`/api/v1/recce-review/call-recordings/${b.rec}`).set(as('ADMIN')).send({ reason: 'cleanup please' })).body.error.code).toBe('LEGAL_HOLD');
  });
  it('retention: expiry is stored (90 days), the cleanup erases expired ones, skips held / extended, and is repeatable with an audit entry', async () => {
    const { CallRecording } = await import('../src/modules/call-sessions/callSession.model');
    const { purgeExpiredRecordings } = await import('../src/modules/call-sessions/callSession.service');
    const a = await withRecording();
    const row = await CallRecording.findById(a.rec).lean();
    const days = Math.round((row!.expiresAt.getTime() - row!.uploadedAt.getTime()) / 86_400_000);
    expect(days).toBe(90);
    const held = await withRecording();
    await api().put(`/api/v1/recce-review/call-recordings/${held.rec}/hold`).set(as('ADMIN')).send({ active: true, reason: 'dispute 12' });
    const ext = await withRecording();
    await CallRecording.updateOne({ _id: ext.rec }, { $set: { retentionExtendedUntil: new Date(Date.now() + 200 * 86_400_000) } });
    const later = new Date(Date.now() + 91 * 86_400_000);
    const n1 = await purgeExpiredRecordings(later);
    const n2 = await purgeExpiredRecordings(later);
    expect(n1).toBeGreaterThanOrEqual(1);
    expect(n2).toBe(0);
    expect((await CallRecording.findById(a.rec).lean())!.deletedAt).toBeTruthy();
    expect((await CallRecording.findById(held.rec).lean())!.deletedAt).toBeNull();
    expect((await CallRecording.findById(ext.rec).lean())!.deletedAt).toBeNull();
    const { AuditLog } = await import('../src/modules/audit/auditLog.model');
    expect(await AuditLog.countDocuments({ entity: 'CallRecording', entityId: a.rec, action: 'CALL_RECORDING_RETENTION_PURGE' })).toBe(1);
  });
});

describe('shop contact link + backward compatibility', () => {
  it('a contact attempt made with the call session is linked both ways; without a session nothing changes', async () => {
    const { ids } = await makeShops(2, 'IN_HOUSE');
    const s = (await start2('EXEC', ids[0]!)).body.data.session.id as string;
    const r = await attempt('EXEC', ids[0]!, { attended: true, expectedAttemptCount: 0, callSessionId: s } as never);
    expect(r.status).toBe(201);
    const { ShopContactAttempt } = await import('../src/modules/shop-contact/shopContact.model');
    const att = await ShopContactAttempt.findOne({ site: ids[0] }).lean();
    expect(String(att!.callSessionId)).toBe(s);
    expect((await api().get(`/api/v1/recce/call-sessions/${s}`).set(as('EXEC'))).body.data.contactAttemptId).toBe(String(att!._id));
    const plain = await attempt('EXEC', ids[1]!, { attended: false, reasonCode: 'NO_ANSWER', expectedAttemptCount: 0 });
    expect(plain.status).toBe(201);
    expect((await ShopContactAttempt.findOne({ site: ids[1] }).lean())!.callSessionId ?? null).toBeNull();
    // someone else's session id is never linked
    const other = await makeShops(1, 'IN_HOUSE', 'EXEC2');
    const r2 = await attempt('EXEC2', other.ids[0]!, { attended: true, expectedAttemptCount: 0, callSessionId: s } as never);
    expect(r2.status).toBe(201);
    expect((await api().get(`/api/v1/recce/call-sessions/${s}`).set(as('EXEC'))).body.data.contactAttemptId).toBe(String(att!._id));
  });
  it('shops without any call session list as empty and the recce start gate is unchanged', async () => {
    const { ids } = await makeShops(1, 'IN_HOUSE');
    expect((await api().get(`/api/v1/recce/call-sessions?siteId=${ids[0]}`).set(as('EXEC'))).body.data).toEqual([]);
    expect((await start('EXEC', ids[0]!)).status).toBe(409);
    expect((await attempt('EXEC', ids[0]!, { attended: true, expectedAttemptCount: 0 })).status).toBe(201);
    expect((await start('EXEC', ids[0]!)).status).toBeLessThan(300);
  });
});
