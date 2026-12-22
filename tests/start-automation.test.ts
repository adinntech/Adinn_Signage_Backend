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
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'signage-lifecycle-'));
  process.env.NODE_ENV = 'test';
  process.env.SHOP_CONTACT_VERIFICATION = 'false';
  process.env.PROJECT_LIFECYCLE = 'true';
  process.env.START_REMINDER_ENABLED = 'true';
  process.env.SESSION_AUTO_END_ENABLED = 'true';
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
  clientId = (await api().post('/api/v1/clients').set(as('BD')).send({ name: 'Life Client', code: 'LIF' })).body.data._id;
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
const k = () => `lifecycle-key-${Date.now()}-${++seq}`;

async function makeProject(n: number, channel: 'IN_HOUSE' | 'VENDOR', person = 'EXEC', unassigned = 0) {
  counter++;
  const projectId = (await api().post('/api/v1/projects').set(as('BD')).send({ clientId, campaign: `Life ${counter}`, status: 'DRAFT', requirementType: 'SHOP_DETAILS', expectedShops: Math.max(n, 1), startDate: '2026-11-01', targetDate: '2026-12-01', district: 'Madurai', contacts: [contact] })).body.data._id as string;
  await api().post(`/api/v1/projects/${projectId}/assign`).set(as('BD')).send({ assigneeId: uid.OPS });
  const { Site } = await import('../src/modules/sites/site.model');
  const ids: string[] = [];
  for (let i = 0; i < n + unassigned; i++) {
    const base = { project: projectId, seq: i + 1, scenario: 'MEASUREMENT_REQUIRED', siteCode: `LC${counter}-S${i + 1}`, shopName: `L${counter}-${i}`, dealerName: `Dealer ${counter}-${i}`, district: 'Madurai', mobile: `9843${String(300000 + counter * 100 + i)}`, lat: 9.9, lng: 78.1 };
    const free = i >= n;
    const doc: Record<string, unknown> = channel === 'VENDOR' ? { ...base, channel, vendor: vendor.A, ...(free ? {} : { assignedTo: uid[person], assignedToAt: new Date() }) } : { ...base, channel, assignedTo: uid[person], assignedToAt: new Date() };
    const [created] = await Site.create([doc]);
    ids.push(String(created!._id));
  }
  return { projectId, ids };
}
const life = (u: string, p: string) => api().get(`/api/v1/recce/projects/${p}/lifecycle`).set(as(u));

const DATE = '2027-03-10'; // a Wednesday far from the real clock; every stage is driven with an explicit "now"
const at = (hhmm: string, date = DATE) => new Date(Date.parse(`${date}T${hhmm}:00.000+05:30`));
const start = (u: string, p: string) => api().post(`/api/v1/recce/projects/${p}/lifecycle/start`).set(as(u)).send({ idempotencyKey: `auto-key-${Date.now()}-${++seq}`, gps: GPS });
const end = (u: string, p: string) => api().post(`/api/v1/recce/projects/${p}/lifecycle/end`).set(as(u)).send({ idempotencyKey: `auto-end-key-${Date.now()}-${++seq}` });
const svc = () => import('../src/modules/project-lifecycle/automation.service');
const models = () => import('../src/modules/project-lifecycle/lifecycle.model');
async function count(kind: string, recipient: string, project: string) {
  const { Notification } = await import('../src/modules/notifications/notification.model');
  return Notification.countDocuments({ kind: kind as never, recipient: uid[recipient]!, project });
}
async function moveStart(project: string, user: string, when: Date) {
  const { ProjectWorkSession } = await models();
  await ProjectWorkSession.updateMany({ project, assignee: uid[user] }, { $set: { startedAt: when } });
}

describe('daily Start reminders + Operations escalation', () => {
  it('three reminders, no duplicate on a second tick, text per stage, started person gets nothing more', async () => {
    const a = await makeProject(2, 'IN_HOUSE', 'EXEC');
    const b = await makeProject(1, 'IN_HOUSE', 'EXEC2');
    const { tick } = { tick: (await svc()).automationTick };
    expect(await tick(at('08:30'))).toContain('REMINDER_1');
    expect(await count('START_REMINDER', 'EXEC', a.projectId)).toBe(1);
    expect(await count('START_REMINDER', 'EXEC2', b.projectId)).toBe(1);
    expect(await tick(at('08:31'))).toEqual([]); // the same stage never runs twice
    expect(await count('START_REMINDER', 'EXEC', a.projectId)).toBe(1);
    // EXEC starts project A at 08:45; EXEC2 does not start B.
    expect((await start('EXEC', a.projectId)).status).toBe(200);
    await moveStart(a.projectId, 'EXEC', at('08:45'));
    // Approved schedule: 08:30 / 09:15 / 10:00, escalation 10:15.
    await tick(at('09:15'));
    await tick(at('10:00'));
    expect(await count('START_REMINDER', 'EXEC', a.projectId)).toBe(1); // nothing after the Start
    expect(await count('START_REMINDER', 'EXEC2', b.projectId)).toBe(3);
    const { Notification } = await import('../src/modules/notifications/notification.model');
    const titles = (await Notification.find({ kind: 'START_REMINDER', recipient: uid.EXEC2, project: b.projectId }).sort({ createdAt: 1 }).lean()).map((n) => n.title);
    expect(titles).toEqual(['Project Start Reminder', 'Project Not Started', 'Final Project Start Reminder']);
    // Escalation: only B (not A), once, to the Operations assignee; a second tick adds nothing.
    expect(await tick(at('10:14'))).toEqual([]); // not before 10:15
    await tick(at('10:15'));
    expect(await count('START_ESCALATION', 'OPS', b.projectId)).toBe(1);
    expect(await count('START_ESCALATION', 'OPS', a.projectId)).toBe(0);
    await tick(at('10:20'));
    expect(await count('START_ESCALATION', 'OPS', b.projectId)).toBe(1);
    // Never to the field person or an unrelated role.
    expect(await count('START_ESCALATION', 'EXEC2', b.projectId)).toBe(0);
    expect(await count('START_ESCALATION', 'FIN', b.projectId)).toBe(0);
  });

  it('catch-up after downtime: only the newest missed reminder is sent once (no burst), then the schedule continues', async () => {
    const c = await makeProject(1, 'IN_HOUSE', 'EXEC');
    const t = (await svc()).automationTick;
    // Backend was down 08:20-09:40: reminder 1 (08:30) and 2 (09:15) were missed. Only reminder 2 is caught up, once.
    const date = '2027-03-11';
    expect(await t(at('09:40', date))).toEqual(['REMINDER_2']);
    expect(await count('START_REMINDER', 'EXEC', c.projectId)).toBe(1);
    const { AutomationRun, StartReminder } = await import('../src/modules/project-lifecycle/automation.model');
    expect((await AutomationRun.find({ businessDate: date }).lean()).map((r) => `${r.job}:${r.status}:${r.catchUp}`).sort()).toEqual(['REMINDER_1:SKIPPED_LATE:false', 'REMINDER_2:DONE:true']);
    expect(await StartReminder.findOne({ project: c.projectId, businessDate: date, stage: 'REMINDER_2' }).lean()).toMatchObject({ status: 'SUBMITTED', reason: 'CATCH_UP' });
    // Ticks after a restart never repeat it (idempotent per stage and per person).
    expect(await t(at('09:41', date))).toEqual([]);
    expect(await t(at('10:00', date))).toEqual(['REMINDER_3']);
    expect(await count('START_REMINDER', 'EXEC', c.projectId)).toBe(2);
    // Down again 10:05-11:00: the missed escalation (10:15) is caught up late, once.
    expect(await t(at('11:00', date))).toEqual(['ESCALATION']);
    expect(await count('START_ESCALATION', 'OPS', c.projectId)).toBe(1);
    expect(await t(at('11:05', date))).toEqual([]);
    expect(await count('START_ESCALATION', 'OPS', c.projectId)).toBe(1);
  });

  it('catch-up has a limit: a stage older than the catch-up window (or after the day end) is skipped, never sent', async () => {
    const c = await makeProject(1, 'IN_HOUSE', 'EXEC2');
    const t = (await svc()).automationTick;
    const date = '2027-03-13';
    // First tick at 14:00: every stage is more than 180 minutes old -> nothing is sent, everything is recorded as skipped.
    expect(await t(at('14:00', date))).toEqual([]);
    expect(await count('START_REMINDER', 'EXEC2', c.projectId)).toBe(0);
    expect(await count('START_ESCALATION', 'OPS', c.projectId)).toBe(0);
    const { AutomationRun } = await import('../src/modules/project-lifecycle/automation.model');
    expect((await AutomationRun.find({ businessDate: date }).lean()).map((r) => `${r.job}:${r.status}`).sort()).toEqual(['ESCALATION:SKIPPED_LATE', 'REMINDER_1:SKIPPED_LATE', 'REMINDER_2:SKIPPED_LATE', 'REMINDER_3:SKIPPED_LATE']);
  });

  it('ineligible: unassigned shops, nothing assigned, started person; two scheduler instances do not duplicate', async () => {
    const d = await makeProject(0, 'VENDOR', 'VEND', 2); // shops exist but nobody is assigned
    const e = await makeProject(1, 'IN_HOUSE', 'EXEC');
    const t = (await svc()).automationTick;
    const date = '2027-03-12';
    const both = await Promise.all([t(at('08:30', date)), t(at('08:30', date))]);
    expect(both.flat().filter((x) => x === 'REMINDER_1')).toHaveLength(1);
    expect(await count('START_REMINDER', 'EXEC', d.projectId)).toBe(0);
    expect(await count('START_REMINDER', 'EXEC', e.projectId)).toBe(1);
  });
});

describe('21:30 automatic End', () => {
  it('ends every active session independently at the cutoff, not a completion; manual End and retries are untouched', async () => {
    const date = '2027-03-15';
    const a = await makeProject(2, 'IN_HOUSE', 'EXEC');
    const b = await makeProject(1, 'IN_HOUSE', 'EXEC');
    const c = await makeProject(1, 'IN_HOUSE', 'EXEC');
    for (const p of [a, b, c]) expect((await start('EXEC', p.projectId)).status).toBe(200);
    await moveStart(a.projectId, 'EXEC', at('09:00', date));
    await moveStart(b.projectId, 'EXEC', at('10:00', date));
    await moveStart(c.projectId, 'EXEC', at('11:00', date));
    expect((await end('EXEC', c.projectId)).status).toBe(200); // C ended by the person before the cutoff
    const { ProjectWorkSession, ProjectLifecycle } = await models();
    const manualEnd = (await ProjectWorkSession.findOne({ project: c.projectId, assignee: uid.EXEC }).lean())!.endedAt;
    const t = (await svc()).automationTick;
    expect(await t(at('21:45', date))).toContain('AUTO_END'); // processed late: effective End stays 21:30
    const sa = (await ProjectWorkSession.findOne({ project: a.projectId, assignee: uid.EXEC }).lean())!;
    const sb = (await ProjectWorkSession.findOne({ project: b.projectId, assignee: uid.EXEC }).lean())!;
    for (const s of [sa, sb]) {
      expect(s.endKind).toBe('AUTO_END');
      expect(+s.endedAt!).toBe(+at('21:30', date));
      expect(+s.endProcessedAt!).toBe(+at('21:45', date));
      expect(s.endLocation).toMatchObject({ unavailable: true, reason: 'AUTO_END' });
      expect(s.endGps).toBeUndefined(); // no invented location
      expect(s.autoEnd).toMatchObject({ reason: 'DAILY_CUTOFF', businessDate: date });
    }
    const sc = (await ProjectWorkSession.findOne({ project: c.projectId, assignee: uid.EXEC }).lean())!;
    expect(sc.endKind).toBe('END'); // the manual End was not touched
    expect(+sc.endedAt!).toBe(+manualEnd!);
    // Session End only: the project is NOT completed and the shops are untouched.
    const rec = (await ProjectLifecycle.findOne({ project: a.projectId, assignee: uid.EXEC }).lean())!;
    expect(rec).toMatchObject({ sessionState: 'ENDED', lifecycle: 'ACTIVE', activeSession: null });
    expect((await api().get(`/api/v1/recce/projects/${a.projectId}/lifecycle`).set(as('EXEC'))).body.data).toMatchObject({ sessionState: 'ENDED', lifecycle: 'ACTIVE', canStart: true });
    expect(await count('SESSION_AUTO_ENDED', 'EXEC', a.projectId)).toBe(1);
    expect(await count('SESSION_AUTO_ENDED', 'EXEC', c.projectId)).toBe(0);
    // Retry: no second End, no second notification, same effective time.
    const { AutomationRun } = await import('../src/modules/project-lifecycle/automation.model');
    await AutomationRun.deleteOne({ key: `AUTO_END:${date}` });
    await t(at('21:50', date));
    expect(+(await ProjectWorkSession.findOne({ project: a.projectId, assignee: uid.EXEC }).lean())!.endedAt!).toBe(+at('21:30', date));
    expect(await count('SESSION_AUTO_ENDED', 'EXEC', a.projectId)).toBe(1);
    // A late manual End is refused and changes nothing.
    const late = await end('EXEC', a.projectId);
    expect(late.status).toBe(409);
    expect(late.body.error.code).toBe('NO_ACTIVE_SESSION');
    // Start again afterwards is a normal new session.
    expect((await start('EXEC', a.projectId)).status).toBe(200);
  });

  it('auto End writes an audit entry, emits to the project room only, sends ONE Ops summary per project; cancelled / completed projects keep their status', async () => {
    const date = '2027-03-16';
    const a = await makeProject(1, 'IN_HOUSE', 'EXEC');
    const x = await makeProject(1, 'IN_HOUSE', 'EXEC2');
    const y = await makeProject(1, 'IN_HOUSE', 'EXEC');
    for (const [u, p] of [['EXEC', a], ['EXEC2', x], ['EXEC', y]] as const) { expect((await start(u, p.projectId)).status).toBe(200); await moveStart(p.projectId, u, at('10:00', date)); }
    const { Project } = await import('../src/modules/projects/project.model');
    await Project.updateOne({ _id: x.projectId }, { $set: { status: 'CANCELLED' } }); // closed after the Start
    await Project.updateOne({ _id: y.projectId }, { $set: { status: 'COMPLETED' } });
    const emitted: { room: string; event: string; payload: Record<string, unknown> }[] = [];
    const bus = await import('../src/modules/project-lifecycle/tracking.bus');
    bus.setTrackingNamespace({ to: (room: string) => ({ emit: (event: string, payload: Record<string, unknown>) => { emitted.push({ room, event, payload }); return true; } }) } as never);
    try {
      const t = (await svc()).automationTick;
      expect(await t(at('21:31', date))).toContain('AUTO_END');
    } finally { bus.setTrackingNamespace(null); }
    const { ProjectWorkSession } = await models();
    for (const p of [a, x, y]) expect((await ProjectWorkSession.findOne({ project: p.projectId }).lean())!.endKind).toBe('AUTO_END');
    // Project status is never changed by the automatic End.
    expect((await Project.findById(x.projectId).lean())!.status).toBe('CANCELLED');
    expect((await Project.findById(y.projectId).lean())!.status).toBe('COMPLETED');
    // Audit: one SYSTEM entry per ended session.
    const { AuditLog } = await import('../src/modules/audit/auditLog.model');
    const audits = await AuditLog.find({ action: 'SESSION_AUTO_ENDED', project: { $in: [a.projectId, x.projectId, y.projectId] } }).lean();
    expect(audits).toHaveLength(3);
    for (const e of audits) {
      expect(e).toMatchObject({ role: 'SYSTEM', entity: 'ProjectWorkSession', meta: { actor: 'SYSTEM', businessDate: date } });
      expect(+(e.meta as { effectiveEndAt: Date }).effectiveEndAt).toBe(+at('21:30', date));
    }
    // Socket: only the project rooms, no location / device data in the payload.
    // (sessions left open by earlier tests are ended too: they also emit, each to its own project room)
    const mine = [a, x, y].map((p) => bus.projectRoom(p.projectId));
    const all = emitted.filter((e) => e.event === bus.EVENTS.sessionEnded);
    expect(all.every((e) => e.room.startsWith('proj:') && e.room === bus.projectRoom(String(e.payload.projectId)))).toBe(true);
    const ended = all.filter((e) => mine.includes(e.room));
    expect(ended.map((e) => e.room).sort()).toEqual([...mine].sort());
    for (const e of ended) {
      expect(e.payload).toMatchObject({ v: 1, endKind: 'AUTO_END' });
      expect(Object.keys(e.payload).sort()).toEqual(['endKind', 'endedAt', 'person', 'processedAt', 'projectId', 'sessionId', 'v']);
    }
    // Ops: one summary per project, to the Operations assignee only.
    const { Notification } = await import('../src/modules/notifications/notification.model');
    const summary = (p: string) => Notification.countDocuments({ kind: 'ACTIVITY', title: 'Recce sessions ended automatically', project: p });
    for (const p of [a, x, y]) {
      expect(await summary(p.projectId)).toBe(1);
      expect(await Notification.countDocuments({ kind: 'ACTIVITY', title: 'Recce sessions ended automatically', project: p.projectId, recipient: uid.OPS })).toBe(1);
    }
    // Retry of the same day (lost run record): no second audit entry, no second summary.
    const { AutomationRun } = await import('../src/modules/project-lifecycle/automation.model');
    await AutomationRun.deleteOne({ key: `AUTO_END:${date}` });
    await (await svc()).automationTick(at('21:40', date));
    expect(await AuditLog.countDocuments({ action: 'SESSION_AUTO_ENDED', project: { $in: [a.projectId, x.projectId, y.projectId] } })).toBe(3);
    for (const p of [a, x, y]) expect(await summary(p.projectId)).toBe(1);
  });

  it('a session started after the cutoff is left for the next one; a cutoff far in the past is never applied retroactively', async () => {
    const date = '2027-03-20';
    const p = await makeProject(1, 'IN_HOUSE', 'EXEC2');
    const t = (await svc()).automationTick;
    const { ProjectWorkSession } = await models();
    expect((await start('EXEC2', p.projectId)).status).toBe(200);
    await moveStart(p.projectId, 'EXEC2', at('22:00', date)); // started after the 21:30 cutoff
    await t(at('22:10', date));
    expect((await ProjectWorkSession.findOne({ project: p.projectId }).lean())!.endedAt).toBeNull();
    // Another day: backend was down all evening, first tick next morning (cutoff 11.5 h old) -> skipped, session untouched.
    const day2 = '2027-03-22';
    await moveStart(p.projectId, 'EXEC2', at('08:00', '2027-03-21'));
    await t(at('09:00', day2));
    expect((await ProjectWorkSession.findOne({ project: p.projectId }).lean())!.endedAt).toBeNull();
    const { AutomationRun } = await import('../src/modules/project-lifecycle/automation.model');
    expect((await AutomationRun.findOne({ key: 'AUTO_END:2027-03-21' }).lean())!.status).toBe('SKIPPED_LATE');
    // The next cutoff ends it, effective 21:30 of that day.
    await t(at('21:31', day2));
    const s = (await ProjectWorkSession.findOne({ project: p.projectId }).lean())!;
    expect(s.endKind).toBe('AUTO_END');
    expect(+s.endedAt!).toBe(+at('21:30', day2));
  });
});

describe('21:30 automatic End: several people, Force End race, GPS around the End', () => {
  it('two people, one with two projects: nothing before the cutoff, all ended at it; Force End racing the scheduler gives exactly one End', async () => {
    const date = '2027-03-25';
    const v = await makeProject(1, 'IN_HOUSE', 'EXEC'); // EXEC's second active project
    const h1 = await makeProject(1, 'IN_HOUSE', 'EXEC');
    const h2 = await makeProject(1, 'IN_HOUSE', 'EXEC2');
    for (const [u, p] of [['EXEC', v], ['EXEC', h1], ['EXEC2', h2]] as const) {
      expect((await start(u, p.projectId)).status).toBe(200);
      await moveStart(p.projectId, u, at('10:00', date));
    }
    const t = (await svc()).automationTick;
    const { ProjectWorkSession, ProjectLifecycle } = await models();
    // Before the cutoff: nothing ends.
    expect(await t(at('21:29', date))).not.toContain('AUTO_END');
    expect(await ProjectWorkSession.countDocuments({ project: { $in: [v.projectId, h1.projectId, h2.projectId] }, endedAt: null })).toBe(3);
    // Operations Force Ends h2 at the same moment the scheduler runs: one transition, one End kind, one End time.
    const sid = String((await ProjectWorkSession.findOne({ project: h2.projectId }).lean())!._id);
    const [forced] = await Promise.all([
      api().post(`/api/v1/recce-review/tracking/projects/${h2.projectId}/sessions/${sid}/force-end`).set(as('OPS')).send({ reason: 'Stuck session at day end', confirm: true }),
      t(at('21:31', date)),
    ]);
    expect([200, 409]).toContain(forced.status);
    const s2 = (await ProjectWorkSession.findById(sid).lean())!;
    expect(['AUTO_END', 'FORCE_END']).toContain(s2.endKind);
    const rec = (await ProjectLifecycle.findOne({ project: h2.projectId, assignee: uid.EXEC2 }).lean())!;
    expect(rec.transitions.filter((x) => x.kind === 'AUTO_ENDED' || x.kind === 'FORCE_ENDED')).toHaveLength(1);
    if (forced.status === 200) expect(s2.endKind).toBe('FORCE_END');
    else expect(s2.endKind).toBe('AUTO_END');
    // Both of EXEC's sessions: auto ended at 21:30 independently, never a second time.
    for (const p of [v, h1]) {
      const s = (await ProjectWorkSession.findOne({ project: p.projectId }).lean())!;
      expect(s.endKind).toBe('AUTO_END');
      expect(+s.endedAt!).toBe(+at('21:30', date));
    }
    await t(at('21:40', date));
    expect(await count('SESSION_AUTO_ENDED', 'EXEC', v.projectId)).toBe(1);
    expect(await count('SESSION_AUTO_ENDED', 'EXEC', h1.projectId)).toBe(1);
  });

  it('a late offline point captured before the End joins the session; one captured after the End is refused', async () => {
    const p = await makeProject(1, 'IN_HOUSE', 'EXEC');
    expect((await start('EXEC', p.projectId)).status).toBe(200);
    const { ProjectWorkSession } = await models();
    const s = (await ProjectWorkSession.findOne({ project: p.projectId }).lean())!;
    // Session window in real time (the ingest checks against the real clock): started 3 h ago, auto ended 1 h ago (no End GPS).
    const ended = new Date(Date.now() - 60 * 60_000);
    await ProjectWorkSession.updateOne({ _id: s._id }, { $set: { startedAt: new Date(Date.now() - 3 * 3600_000), endedAt: ended, endKind: 'AUTO_END' } });
    const fx = (id: string, capturedAt: Date) => ({ eventId: id, capturedAt: capturedAt.toISOString(), lat: 9.91, lng: 78.11, accuracy: 12, source: 'PERIODIC', sessionIds: [String(s._id)] });
    const r = await api().post('/api/v1/recce/tracking/fixes').set(as('EXEC')).send({ fixes: [fx(`late-before-end-${seq++}`, new Date(+ended - 20 * 60_000)), fx(`late-after-end-${seq++}`, new Date(+ended + 20 * 60_000))] });
    expect(r.status).toBe(200);
    expect(r.body.data.accepted).toHaveLength(1);
    expect(r.body.data.rejected).toEqual([expect.objectContaining({ reason: 'NO_VALID_SESSION' })]);
    const { LocationFix } = await models();
    // Phone points only (the START fix was written by the server at the real Start, before the window was moved back for this test).
    const kept = await LocationFix.find({ sessions: s._id, source: 'PERIODIC' }).lean();
    expect(kept).toHaveLength(1);
    expect(+kept[0]!.capturedAt).toBeLessThanOrEqual(+ended);
  });
});

describe('Recce Tracking monitor + access', () => {
  it('monitor rows come from the database and need a Recce Tracking role', async () => {
    const date = '2027-03-18';
    const p = await makeProject(1, 'IN_HOUSE', 'EXEC');
    const t = (await svc()).automationTick;
    await t(at('08:30', date)); await t(at('09:15', date)); await t(at('10:00', date)); await t(at('10:15', date));
    const r = await api().get(`/api/v1/recce-review/tracking/projects/${p.projectId}/start-monitor`).query({ date }).set(as('OPS'));
    expect(r.status).toBe(200);
    expect(r.body.data.rows[0]).toMatchObject({ status: 'OPERATIONS_ALERT_SENT', startedAt: null });
    expect(r.body.data.summary).toMatchObject({ assigned: 1, notStarted: 1, operationsAlerts: 1 });
    expect((await api().get(`/api/v1/recce-review/tracking/projects/${p.projectId}/start-monitor`).set(as('EXEC'))).status).toBe(403);
    expect((await api().get(`/api/v1/recce-review/tracking/projects/${p.projectId}/start-monitor`).query({ date: 'nope' }).set(as('OPS'))).status).toBe(422);
    expect((await api().get(`/api/v1/recce-review/tracking/projects/${p.projectId}/start-monitor`)).status).toBe(401);
  });
});

describe('Assignment Follow-up + automatic End history (cross project)', () => {
  it('lists assigned people across the caller\'s projects with reminders, filters, and only OPS / COORD (+ SUPER_ADMIN) may read it', async () => {
    const date = '2027-03-24';
    const p = await makeProject(2, 'IN_HOUSE', 'EXEC');
    const q = await makeProject(1, 'VENDOR', 'VEND');
    const t = (await svc()).automationTick;
    await t(at('08:30', date)); await t(at('09:15', date));
    const { Project } = await import('../src/modules/projects/project.model');
    const codeP = (await Project.findById(p.projectId).lean())!.code;
    const fu = (who: string, query: Record<string, string> = {}) => api().get('/api/v1/recce-review/tracking/assignment-follow-up').query({ date, ...query }).set(as(who));
    const r = await fu('OPS', { projectId: p.projectId });
    expect(r.status).toBe(200);
    expect(r.body.data.rows).toHaveLength(1);
    expect(r.body.data.rows[0]).toMatchObject({ project: { id: p.projectId, code: codeP }, assignedShops: 2, person: { id: uid.EXEC, type: 'IN_HOUSE' }, status: 'REMINDER_2_SENT', startedAt: null });
    expect(r.body.data.rows[0].assignedAt).toBeTruthy();
    expect(r.body.data.rows[0].reminders.REMINDER_1).toMatchObject({ status: 'SUBMITTED' });
    // Cross project + filters.
    const all = await fu('OPS');
    expect(all.body.data.projects.map((x: { id: string }) => x.id)).toEqual(expect.arrayContaining([p.projectId, q.projectId]));
    const vend = await fu('OPS', { type: 'VENDOR' });
    expect(vend.body.data.rows.every((x: { person: { type: string } }) => x.person.type === 'VENDOR')).toBe(true);
    expect(vend.body.data.rows.some((x: { project: { id: string } }) => x.project.id === q.projectId)).toBe(true);
    expect((await fu('OPS', { personId: uid.VEND! })).body.data.rows.every((x: { person: { id: string } }) => x.person.id === uid.VEND)).toBe(true);
    expect((await fu('OPS', { projectId: p.projectId, started: 'true' })).body.data.rows).toHaveLength(0);
    expect((await fu('OPS', { projectId: p.projectId, status: 'REMINDER_2_SENT' })).body.data.rows).toHaveLength(1);
    expect((await fu('OPS', { status: 'BOGUS' })).status).toBe(422);
    // Access: approved roles only, inside the existing project scope.
    expect((await fu('ADMIN', { projectId: p.projectId })).status).toBe(200);
    for (const who of ['CS', 'FIN', 'BD', 'EXEC', 'VEND']) expect((await fu(who)).status).toBe(403);
    expect((await api().get('/api/v1/recce-review/tracking/assignment-follow-up')).status).toBe(401);
    const coord = await fu('COORD'); // not assigned to these projects -> sees none of them
    expect(coord.status).toBe(200);
    expect(coord.body.data.rows.some((x: { project: { id: string } }) => x.project.id === p.projectId)).toBe(false);
    expect((await fu('COORD', { projectId: p.projectId })).status).toBe(404);
  });

  it('auto End history lists automatic Ends in the caller\'s scope, newest first, without location data', async () => {
    const date = '2027-03-26';
    const p = await makeProject(1, 'IN_HOUSE', 'EXEC2');
    expect((await start('EXEC2', p.projectId)).status).toBe(200);
    await moveStart(p.projectId, 'EXEC2', at('10:00', date));
    await (await svc()).automationTick(at('21:35', date));
    const h = (who: string, query: Record<string, string> = {}) => api().get('/api/v1/recce-review/tracking/auto-end-history').query({ from: date, to: date, ...query }).set(as(who));
    const r = await h('OPS', { projectId: p.projectId });
    expect(r.status).toBe(200);
    expect(r.body.data.rows).toHaveLength(1);
    const row = r.body.data.rows[0];
    expect(row).toMatchObject({ businessDate: date, project: { id: p.projectId }, person: { id: uid.EXEC2, type: 'IN_HOUSE' }, reason: 'DAILY_CUTOFF', late: false });
    expect(Date.parse(row.effectiveEndAt)).toBe(+at('21:30', date));
    expect(Date.parse(row.processedAt)).toBe(+at('21:35', date));
    expect(Object.keys(row).sort()).toEqual(['businessDate', 'effectiveEndAt', 'late', 'person', 'processedAt', 'project', 'reason', 'sessionId', 'startedAt']); // no location / device data
    expect((await h('OPS', { from: '2027-03-27', to: '2027-03-28', projectId: p.projectId })).body.data.rows).toHaveLength(0);
    expect((await h('OPS', { from: '2027-03-28', to: '2027-03-27' })).status).toBe(400);
    expect((await h('COORD')).body.data.rows.some((x: { project: { id: string } }) => x.project.id === p.projectId)).toBe(false);
    for (const who of ['CS', 'FIN', 'EXEC2']) expect((await h(who)).status).toBe(403);
  });
});
