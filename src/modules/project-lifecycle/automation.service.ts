import { Types } from 'mongoose';
import { env } from '../../config/env';
import { notify } from '../notifications/notification.service';
import { Project } from '../projects/project.model';
import { CLOSED_PROJECT } from '../recce-review/recceReview.common';
import { stageRecipients } from '../recce-review/recceReview.common';
import { Site } from '../sites/site.model';
import { onSessionForceEnded } from '../travel/travel.service';
import { User } from '../users/user.model';
import { evaluate } from './lifecycle.service';
import { ProjectLifecycle, ProjectWorkSession, TrackingAlert } from './lifecycle.model';
import { AutomationRun, StartReminder, type ReminderStage } from './automation.model';
import { AuditLog } from '../audit/auditLog.model';
import { emitSessionEnded } from './tracking.bus';
import { closePendingEndLocations, endLocationSet, resolveEndLocation, type EndLocation } from './end-location';

/**
 * Daily automation, all driven by the server clock (Asia/Kolkata business day, UTC in the database):
 *  - 3 Start reminders to the person who has pending shops on a project and has not started it that day,
 *  - one escalation to Recce Operations (default 10:15, after the 08:30 / 09:15 / 10:00 reminders) when it is still not started,
 *  - the 21:30 automatic End of every active work session (a session End only: never a project completion), with an audit entry, a
 *    project-room socket update and one Operations summary per project.
 * Every stage re-reads the database and uses a unique key (no duplicate). A stage processed later than START_REMINDER_GRACE_MINUTES
 * (backend down / asleep) is caught up once the same day: only the newest missed reminder is sent (older ones are recorded as skipped,
 * never a burst) and a missed escalation is sent late. The automatic End is never skipped (approved 2026-12-26): a run later than
 * SESSION_AUTO_END_MAX_LATE_HOURS is only marked as a catch-up, and every session it ends keeps its own original cutoff.
 */
const IST_MS = 330 * 60_000;
const oid = (v: string | Types.ObjectId) => new Types.ObjectId(String(v));
export const businessDate = (d: Date) => new Date(+d + IST_MS).toISOString().slice(0, 10);
/** The instant (UTC) of "HH:MM" IST on a business date. */
export const istInstant = (date: string, hhmm: string) => { const [h, m] = hhmm.split(':').map(Number); return new Date(Date.parse(`${date}T00:00:00.000Z`) + ((h ?? 0) * 60 + (m ?? 0)) * 60_000 - IST_MS); };
export const dayStartIST = (date: string) => istInstant(date, '00:00');

export const stageTimes = () => ({ REMINDER_1: env.START_REMINDER_TIME_1, REMINDER_2: env.START_REMINDER_TIME_2, REMINDER_3: env.START_REMINDER_TIME_3, ESCALATION: env.START_ESCALATION_TIME } as const);
const COPY: Record<'REMINDER_1' | 'REMINDER_2' | 'REMINDER_3', (p: string) => { title: string; body: string }> = {
  REMINDER_1: (p) => ({ title: 'Project Start Reminder', body: `Your assigned project ${p} is scheduled for today. Please start your recce session.` }),
  REMINDER_2: (p) => ({ title: 'Project Not Started', body: `You have not started your assigned project ${p}. Please start your recce session.` }),
  REMINDER_3: (p) => ({ title: 'Final Project Start Reminder', body: `Your assigned project ${p} has not been started. Please start your recce session before the reminder period ends.` }),
};

/* ------------------------------------------------ run lock ------------------------------------------------ */

type Job = 'REMINDER_1' | 'REMINDER_2' | 'REMINDER_3' | 'ESCALATION' | 'AUTO_END';
/**
 * Claims one stage for one date across restarts and instances. A RUNNING claim older than 5 minutes (crashed process) can be taken over;
 * DONE / SKIPPED_LATE are final. `late` = record as skipped (never run); `catchUp` = run once after the grace window (marked on the run).
 */
async function claim(job: Job, date: string, scheduledAt: Date, now: Date, late: boolean, catchUp = false) {
  const key = `${job}:${date}`;
  try {
    const r = await AutomationRun.create({ key, job, businessDate: date, status: late ? 'SKIPPED_LATE' : 'RUNNING', scheduledAt, startedAt: now, finishedAt: late ? now : null, catchUp: !late && catchUp });
    return late ? null : r;
  } catch (e) {
    if ((e as { code?: number }).code !== 11000) throw e;
    if (late) return null;
    return AutomationRun.findOneAndUpdate({ key, status: 'RUNNING', startedAt: { $lt: new Date(+now - 5 * 60_000) } }, { $set: { startedAt: now } }, { new: true });
  }
}
const finish = (id: unknown, counts: Record<string, number>) => AutomationRun.updateOne({ _id: id }, { $set: { status: 'DONE', finishedAt: new Date(), counts } });

/* ------------------------------------------------ eligibility ------------------------------------------------ */

export interface StartTarget { project: Types.ObjectId; user: Types.ObjectId; role: string; channel: 'VENDOR' | 'IN_HOUSE'; code: string; name: string; userName: string; vendorId: unknown }

/** Has this person started this project on the business date (any session that began that IST day, or one still running)? */
async function startedOn(user: Types.ObjectId, project: Types.ObjectId, date: string) {
  const from = dayStartIST(date), to = new Date(+from + 24 * 3600_000);
  if (await ProjectWorkSession.exists({ assignee: user, project, startedAt: { $gte: from, $lt: to } })) return true;
  return !!(await ProjectLifecycle.exists({ assignee: user, project, sessionState: 'IN_PROGRESS' }));
}

/**
 * Persons with pending work on a project they have not started today. Re-evaluated from the database at every stage (nothing carried
 * over from an earlier run). Only the person a shop is assigned to counts: unclaimed vendor shops have no responsible person here.
 */
export async function pendingStartTargets(date: string): Promise<StartTarget[]> {
  const pairs = await Site.aggregate<{ _id: { project: Types.ObjectId; user: Types.ObjectId } }>([
    { $match: { deletedAt: null, assignedTo: { $ne: null } } },
    { $group: { _id: { project: '$project', user: '$assignedTo' } } },
  ]);
  const out: StartTarget[] = [];
  const users = new Map((await User.find({ _id: { $in: [...new Set(pairs.map((p) => String(p._id.user)))] }, isActive: true, deletedAt: null, role: { $in: ['VENDOR', 'RECCE_EXECUTIVE'] } }).select('role name vendorId').lean()).map((u) => [String(u._id), u]));
  const projects = new Map((await Project.find({ _id: { $in: [...new Set(pairs.map((p) => String(p._id.project)))] }, deletedAt: null }).select('code name status').lean()).map((p) => [String(p._id), p]));
  for (const p of pairs) {
    const u = users.get(String(p._id.user)), pr = projects.get(String(p._id.project));
    if (!u || !pr || CLOSED_PROJECT.includes(String(pr.status))) continue;
    if (await startedOn(p._id.user, p._id.project, date)) continue;
    let ev;
    try { ev = await evaluate(String(p._id.user), u.role, String(p._id.project)); } catch { continue; }
    if (ev.projectClosed || !ev.counts.assigned || ev.allSubmitted) continue; // closed, no shops, or nothing left to do
    out.push({ project: p._id.project, user: p._id.user, role: u.role, channel: ev.channel, code: pr.code, name: pr.name ?? pr.code, userName: u.name, vendorId: u.vendorId ?? null });
  }
  return out;
}

/* ------------------------------------------------ reminders + escalation ------------------------------------------------ */

const rkey = (t: { project: unknown; user: unknown }, date: string, stage: ReminderStage) => `${String(t.project)}:${String(t.user)}:${date}:${stage}`;

export async function runReminderStage(stage: 'REMINDER_1' | 'REMINDER_2' | 'REMINDER_3', date: string, now: Date, catchUp = false) {
  const targets = await pendingStartTargets(date);
  const scheduledAt = istInstant(date, stageTimes()[stage]);
  let sent = 0, dup = 0;
  for (const t of targets) {
    const key = rkey(t, date, stage);
    if (await StartReminder.exists({ key })) { dup++; continue; }
    // Revalidate right before sending (the person may have started a moment ago).
    if (await startedOn(t.user, t.project, date)) continue;
    const c = COPY[stage](t.code);
    await notify({ recipients: [t.user], kind: 'START_REMINDER', title: c.title, body: c.body, project: { _id: t.project, code: t.code }, dedupe: () => `start-reminder:${key}` });
    try { await StartReminder.create({ key, project: t.project, user: t.user, channel: t.channel, businessDate: date, stage, status: 'SUBMITTED', reason: catchUp ? 'CATCH_UP' : null, scheduledAt, processedAt: now, recipients: [t.user] }); sent++; } catch (e) { if ((e as { code?: number }).code !== 11000) throw e; dup++; }
  }
  return { targets: targets.length, sent, duplicates: dup };
}

/** Operations are told once per (person, project, date) when the person is STILL not started after the reminders. */
export async function runEscalation(date: string, now: Date, catchUp = false) {
  const targets = await pendingStartTargets(date);
  const scheduledAt = istInstant(date, stageTimes().ESCALATION);
  let sent = 0, dup = 0, noRecipient = 0;
  for (const t of targets) {
    const key = rkey(t, date, 'ESCALATION');
    if (await StartReminder.exists({ key })) { dup++; continue; }
    if (await startedOn(t.user, t.project, date)) continue; // false-escalation guard: re-read right before alerting
    const recipients = await stageRecipients('OPS', t.project);
    const ops = recipients.length ? await User.find({ _id: { $in: recipients }, isActive: true, deletedAt: null }).select('_id').lean() : [];
    if (!ops.length) { noRecipient++; await StartReminder.create({ key, project: t.project, user: t.user, channel: t.channel, businessDate: date, stage: 'ESCALATION', status: 'SKIPPED', reason: 'NO_OPERATIONS_RECIPIENT', scheduledAt, processedAt: now }).catch(() => undefined); continue; }
    await notify({ recipients: ops.map((o) => o._id), kind: 'START_ESCALATION', title: 'Recce Project Not Started', body: `${t.userName} has not started the assigned project ${t.name} (${t.code}) after the scheduled morning reminders.`, project: { _id: t.project, code: t.code }, dedupe: () => `start-escalation:${key}` });
    try { await StartReminder.create({ key, project: t.project, user: t.user, channel: t.channel, businessDate: date, stage: 'ESCALATION', status: 'SUBMITTED', reason: catchUp ? 'CATCH_UP' : null, scheduledAt, processedAt: now, recipients: ops.map((o) => o._id) }); sent++; } catch (e) { if ((e as { code?: number }).code !== 11000) throw e; dup++; }
  }
  return { targets: targets.length, sent, duplicates: dup, noRecipient };
}

/* ------------------------------------------------ automatic End ------------------------------------------------ */

/**
 * Closes ONE active session at the cutoff through the same compare-and-set the manual End uses, so a manual End and the automatic End can
 * never both win. `endedAt` = the effective cutoff (never earlier than the start), `endProcessedAt` = the real time. Nothing is completed,
 * submitted, approved or deleted; no End location is invented. Safe to repeat.
 */
export async function autoEndSession(sessionId: Types.ObjectId, cutoff: Date, now: Date, executionId: string, date: string) {
  const s = await ProjectWorkSession.findOne({ _id: sessionId, endedAt: null }).lean();
  if (!s) return 'ALREADY_ENDED' as const;
  const rec = await ProjectLifecycle.findOne({ _id: s.lifecycle });
  if (!rec || String(rec.activeSession) !== String(s._id) || rec.sessionState !== 'IN_PROGRESS') return 'ALREADY_ENDED' as const;
  const effective = new Date(Math.max(+cutoff, +s.startedAt));
  const won = await ProjectLifecycle.findOneAndUpdate(
    { _id: rec._id, rev: rec.rev, sessionState: 'IN_PROGRESS', activeSession: s._id },
    { $set: { sessionState: 'ENDED', activeSession: null, endedAt: effective }, $inc: { rev: 1 }, $push: { transitions: { $each: [{ at: now, kind: 'AUTO_ENDED', from: 'IN_PROGRESS', to: 'ENDED', by: null, note: `Daily cutoff ${env.SESSION_AUTO_END_TIME} IST (${date}), processed ${now.toISOString()}` }], $slice: -200 } } },
    { new: true },
  );
  if (!won) return 'ALREADY_ENDED' as const; // a manual End (or another instance) won the race
  const mine = await Site.find({ project: s.project, assignedTo: s.assignee, deletedAt: null }).select('_id').lean();
  // The End location: a copy of one real reading the phone already sent (see end-location.ts). Never delays or fails the End.
  let loc: EndLocation = { status: 'UNAVAILABLE', reason: 'NO_GPS_FIX' };
  try { loc = await resolveEndLocation(s as never, effective); } catch (e) { console.error('auto-end location failed', e); }
  let counts: unknown = null;
  try { const u = await User.findById(s.assignee).select('role').lean(); if (u) counts = (await evaluate(String(s.assignee), u.role, String(s.project))).counts; } catch { /* the End never fails because of a summary */ }
  await ProjectWorkSession.updateOne({ _id: s._id, endedAt: null }, { $set: { endedAt: effective, endedBy: null, endKind: 'AUTO_END', endKey: `auto-end:${String(s._id)}`, endProcessedAt: now, autoEnd: { reason: 'DAILY_CUTOFF', businessDate: date, executionId, late: +now - +cutoff > env.START_REMINDER_GRACE_MINUTES * 60_000 }, endSummary: counts, assignedAtEnd: { count: mine.length, ids: mine.map((x) => x._id) }, ...endLocationSet(loc, now), 'tracking.health': 'STOPPED' } });
  await TrackingAlert.updateMany({ session: s._id, resolvedAt: null }, { $set: { resolvedAt: now } });
  await onSessionForceEnded(String(s._id)).catch(() => undefined); // an open bike journey becomes INCOMPLETE (no evidence invented)
  await onSessionEndedRoute(String(s._id)); // last outstanding road-route batch (metadata only)
  // Audit (system action): who was affected, why, which run. Written directly (no generic activity broadcast; Operations get the
  // specific summary below). `user` = the person whose session was closed, `role` SYSTEM, `meta.actor` SYSTEM.
  const late = +now - +cutoff > env.START_REMINDER_GRACE_MINUTES * 60_000;
  await AuditLog.create({ user: s.assignee, role: 'SYSTEM', action: 'SESSION_AUTO_ENDED', entity: 'ProjectWorkSession', entityId: s._id, project: s.project, reason: `Daily cutoff ${env.SESSION_AUTO_END_TIME} IST`, meta: { actor: 'SYSTEM', businessDate: date, executionId, effectiveEndAt: effective, processedAt: now, late, channel: s.channel, endLocation: { status: loc.status, source: loc.source ?? null, capturedAt: loc.capturedAt ?? null, reason: loc.reason ?? null } } }).catch((e) => console.error('auto-end audit failed', e));
  // Live update for office screens of this project (authorized project room only), after the write.
  emitSessionEnded({ projectId: String(s.project), sessionId: String(s._id), personId: String(s.assignee), endKind: 'AUTO_END', endedAt: effective, processedAt: now, endLocationStatus: loc.status });
  const project = await Project.findById(s.project).select('code').lean();
  await notify({ recipients: [s.assignee], kind: 'SESSION_AUTO_ENDED', title: 'Project session ended automatically', body: `Your session on ${project?.code ?? 'the project'} ended automatically at ${env.SESSION_AUTO_END_TIME} IST. Your saved recce progress is preserved.`, ...(project ? { project: { _id: project._id, code: project.code } } : {}), dedupe: () => `auto-end:${String(s._id)}` });
  return 'ENDED' as const;
}

/** Latest cutoff at or before `now`. */
export function latestCutoff(now: Date) {
  const today = businessDate(now);
  let c = istInstant(today, env.SESSION_AUTO_END_TIME);
  let date = today;
  if (+c > +now) { date = businessDate(new Date(+c - 24 * 3600_000)); c = istInstant(date, env.SESSION_AUTO_END_TIME); }
  return { date, cutoff: c };
}

/**
 * The session's OWN cutoff: the first daily cutoff after it started (a session started at or after a day's cutoff belongs to the next
 * day's cutoff). Pure; IST business dates.
 */
export function sessionCutoff(startedAt: Date) {
  let date = businessDate(startedAt);
  let cutoff = istInstant(date, env.SESSION_AUTO_END_TIME);
  if (+cutoff <= +startedAt) { date = businessDate(new Date(+cutoff + 24 * 3600_000)); cutoff = istInstant(date, env.SESSION_AUTO_END_TIME); }
  return { date, cutoff };
}

/**
 * Every session still active at the cutoff is ended, on any project (also a cancelled / completed one: its project status is never
 * touched). Offline GPS readings captured before the cutoff are still accepted later (the session window ends at `endedAt`).
 * Missed-run recovery (approved 2026-12-26): each session ends at its OWN cutoff (the first one after its Start), so a session whose
 * evening run was missed (server asleep / restarted) is ended at that original 21:30, never at a later day's cutoff. `endProcessedAt`
 * keeps the real processing time and `autoEnd.late` marks the recovery. Already ended sessions are never touched (`endedAt: null`).
 */
export async function runAutoEnd(date: string, cutoff: Date, now: Date, executionId: string) {
  const active = await ProjectWorkSession.find({ endedAt: null, startedAt: { $lt: cutoff } }).select('_id startedAt').lean();
  let ended = 0, skipped = 0, recovered = 0;
  for (const a of active) {
    const own = sessionCutoff(a.startedAt);
    const r = await autoEndSession(a._id, own.cutoff, now, executionId, own.date).catch(() => 'ALREADY_ENDED' as const);
    if (r === 'ENDED') { ended++; if (own.date !== date) recovered++; } else skipped++;
  }
  const opsNotified = await notifyOperationsOfAutoEnd(date, executionId);
  return { active: active.length, ended, skipped, recovered, opsNotified };
}

/**
 * Recce Operations get ONE summary per project for the run (who was ended at the cutoff). Built from the database (every session this
 * run closed, also after a crash and takeover of the same run), deduplicated per business date + project + recipient.
 */
async function notifyOperationsOfAutoEnd(date: string, executionId: string) {
  const ended = await ProjectWorkSession.find({ endKind: 'AUTO_END', 'autoEnd.executionId': executionId }).select('project assignee').lean();
  if (!ended.length) return 0;
  const byProject = new Map<string, Types.ObjectId[]>();
  for (const s of ended) byProject.set(String(s.project), [...(byProject.get(String(s.project)) ?? []), s.assignee as Types.ObjectId]);
  const names = new Map((await User.find({ _id: { $in: ended.map((s) => s.assignee) } }).select('name').lean()).map((u) => [String(u._id), u.name]));
  const codes = new Map((await Project.find({ _id: { $in: [...byProject.keys()].map(oid) } }).select('code').lean()).map((p) => [String(p._id), p.code]));
  let notified = 0;
  for (const [pid, people] of byProject) {
    const recipients = await stageRecipients('OPS', oid(pid));
    const ops = recipients.length ? await User.find({ _id: { $in: recipients }, isActive: true, deletedAt: null }).select('_id').lean() : [];
    if (!ops.length) continue;
    const code = codes.get(pid) ?? '';
    const who = [...new Set(people.map((u) => names.get(String(u)) ?? 'A recce person'))];
    await notify({ recipients: ops.map((o) => o._id), kind: 'ACTIVITY', title: 'Recce sessions ended automatically', body: `${who.length} active recce session(s) on ${code} were ended automatically at ${env.SESSION_AUTO_END_TIME} IST (${who.join(', ')}). Saved recce progress is preserved; the project status is unchanged.`, project: { _id: oid(pid), code }, path: `/recce-tracking?project=${pid}`, dedupe: (r) => `auto-end-ops:${date}:${pid}:${r}` });
    notified++;
  }
  return notified;
}

/* ------------------------------------------------ scheduler tick ------------------------------------------------ */

/** One pass of the scheduler (called every AUTOMATION_TICK_SECONDS and by tests with a fixed clock). */
export async function automationTick(now: Date = new Date()) {
  const done: string[] = [];
  const graceMs = env.START_REMINDER_GRACE_MINUTES * 60_000;
  if (env.START_REMINDER_ENABLED === 'true') {
    const date = businessDate(now);
    // Catch-up after downtime (approved): a stage past its grace window still runs ONCE, within START_REMINDER_CATCHUP_MINUTES of its
    // time and before the automatic End time. Of the reminders, only the newest one already due is caught up (older missed ones are
    // recorded SKIPPED_LATE: never a burst). Per-person keys keep every stage idempotent.
    const dayEnd = istInstant(date, env.SESSION_AUTO_END_TIME);
    const catchUpMs = env.START_REMINDER_CATCHUP_MINUTES * 60_000;
    const reminders = ['REMINDER_1', 'REMINDER_2', 'REMINDER_3'] as const;
    const newestDue = [...reminders].reverse().find((r) => +now >= +istInstant(date, stageTimes()[r]));
    for (const stage of [...reminders, 'ESCALATION'] as const) {
      const at = istInstant(date, stageTimes()[stage]);
      if (+now < +at) continue;
      const late = +now - +at > graceMs;
      const catchUp = late && +now - +at <= catchUpMs && +now < +dayEnd && (stage === 'ESCALATION' || stage === newestDue);
      const run = await claim(stage, date, at, now, late && !catchUp, catchUp);
      if (!run) continue;
      const counts = stage === 'ESCALATION' ? await runEscalation(date, now, catchUp) : await runReminderStage(stage, date, now, catchUp);
      await finish(run._id, counts);
      done.push(stage);
    }
  }
  if (env.SESSION_AUTO_END_ENABLED === 'true') {
    const { date, cutoff } = latestCutoff(now);
    // Missed-run recovery (approved 2026-12-26): a run later than SESSION_AUTO_END_MAX_LATE_HOURS is no longer skipped (that left the
    // session open until the next day's cutoff). It still runs ONCE per business date, marked as a catch-up; every session it ends
    // gets its own original cutoff (runAutoEnd).
    const late = +now - +cutoff > env.SESSION_AUTO_END_MAX_LATE_HOURS * 3600_000;
    const run = await claim('AUTO_END', date, cutoff, now, false, late);
    if (run) { await finish(run._id, await runAutoEnd(date, cutoff, now, String(run._id))); done.push('AUTO_END'); }
  }
  // A final location that never arrived within its window becomes UNAVAILABLE (device offline). Independent of the flags above.
  await closePendingEndLocations(now).catch((e) => console.error('end-location close failed', e));
  return done;
}

export function startAutomation() {
  // One line at startup so the running environment can be checked (flags and times only, nothing secret).
  console.info(`[automation] start reminders ${env.START_REMINDER_ENABLED === 'true' ? 'ON' : 'OFF'}, automatic End ${env.SESSION_AUTO_END_ENABLED === 'true' ? `ON at ${env.SESSION_AUTO_END_TIME} IST` : 'OFF'}`);
  if (env.START_REMINDER_ENABLED !== 'true' && env.SESSION_AUTO_END_ENABLED !== 'true') return;
  const t = setInterval(() => void automationTick().catch((e) => console.error('automation tick failed', e)), env.AUTOMATION_TICK_SECONDS * 1000);
  t.unref();
  return t;
}

/* ------------------------------------------------ Recce Tracking monitor (read only) ------------------------------------------------ */

import { z } from 'zod';
import { assertProjectAccess, projectScope } from '../../common/project-access';
import { AppError } from '../../common/errors';
import type { Actor } from '../../common/query';
import { Vendor } from '../vendors/vendor.model';
import { onSessionEndedRoute } from './road-route.state';

export const monitorQuery = z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((d) => !Number.isNaN(Date.parse(d)), 'Invalid date').optional() }).strict();

/** Who was told what on one business date, who started, and how each session ended. Everything comes from the database. */
export async function startMonitor(actor: Actor, projectId: string, q: z.infer<typeof monitorQuery>) {
  await assertProjectAccess(actor, projectId);
  const project = await Project.findOne({ _id: projectId, deletedAt: null }).select('code name').lean();
  if (!project) return null;
  const date = q.date ?? businessDate(new Date());
  const rows = await monitorRows(oid(projectId), date);
  const n = (st: string) => rows.filter((r) => r.status === st).length;
  return {
    project: { id: projectId, code: project.code, name: project.name }, date, timezone: 'Asia/Kolkata',
    schedule: scheduleInfo(),
    summary: { assigned: rows.length, started: rows.filter((r) => r.startedAt).length, notStarted: rows.filter((r) => !r.startedAt).length, operationsAlerts: rows.filter((r) => r.escalation?.status === 'SUBMITTED').length, manuallyEnded: n('MANUALLY_ENDED') + n('COMPLETED'), autoEnded: n('AUTO_ENDED'), inProgress: n('IN_PROGRESS') },
    rows,
  };
}

const scheduleInfo = () => ({ ...stageTimes(), autoEnd: env.SESSION_AUTO_END_TIME, remindersEnabled: env.START_REMINDER_ENABLED === 'true', autoEndEnabled: env.SESSION_AUTO_END_ENABLED === 'true' });

/** One row per assigned field person of a project for a business date (shared by the project monitor and the cross-project follow-up). */
async function monitorRows(pid: Types.ObjectId, date: string) {
  const from = dayStartIST(date), to = new Date(+from + 24 * 3600_000);
  const people = (await Site.distinct('assignedTo', { project: pid, deletedAt: null, assignedTo: { $ne: null } })) as Types.ObjectId[];
  const users = await User.find({ _id: { $in: people }, role: { $in: ['VENDOR', 'RECCE_EXECUTIVE'] } }).select('name role vendorId').lean();
  const vendors = new Map((await Vendor.find({ _id: { $in: users.map((u) => u.vendorId).filter(Boolean) } }).select('name').lean()).map((v) => [String(v._id), v.name]));
  const rem = await StartReminder.find({ project: pid, businessDate: date }).lean();
  const sessions = await ProjectWorkSession.find({ project: pid, assignee: { $in: users.map((u) => u._id) }, $or: [{ startedAt: { $gte: from, $lt: to } }, { endedAt: null }, { endedAt: { $gte: from, $lt: to } }] }).sort({ startedAt: 1 }).lean();
  const rows = users.map((u) => {
    const mine = sessions.filter((s) => String(s.assignee) === String(u._id));
    const first = mine.find((s) => +s.startedAt >= +from && +s.startedAt < +to) ?? mine.find((s) => !s.endedAt) ?? null;
    const last = mine[mine.length - 1] ?? null;
    const stages = Object.fromEntries(rem.filter((r) => String(r.user) === String(u._id)).map((r) => [r.stage, { status: r.status, at: r.processedAt, reason: r.reason ?? null }]));
    const esc = stages.ESCALATION as { status: string } | undefined;
    const status = !first ? (esc?.status === 'SUBMITTED' ? 'OPERATIONS_ALERT_SENT' : stages.REMINDER_3 ? 'REMINDER_3_SENT' : stages.REMINDER_2 ? 'REMINDER_2_SENT' : stages.REMINDER_1 ? 'REMINDER_1_SENT' : 'NOT_STARTED')
      : !first.endedAt ? 'IN_PROGRESS' : first.endKind === 'AUTO_END' ? 'AUTO_ENDED' : first.endKind === 'FORCE_END' ? 'FORCE_ENDED' : first.endKind === 'COMPLETE_END' ? 'COMPLETED' : 'MANUALLY_ENDED';
    return {
      person: { id: String(u._id), name: u.name, type: u.role === 'VENDOR' ? 'VENDOR' : 'IN_HOUSE', vendorName: u.vendorId ? (vendors.get(String(u.vendorId)) ?? null) : null },
      startedAt: first?.startedAt ?? null, startedLate: !!(first && esc?.status === 'SUBMITTED' && +first.startedAt > +(rem.find((r) => String(r.user) === String(u._id) && r.stage === 'ESCALATION')?.processedAt ?? 0)),
      reminders: { REMINDER_1: stages.REMINDER_1 ?? null, REMINDER_2: stages.REMINDER_2 ?? null, REMINDER_3: stages.REMINDER_3 ?? null }, escalation: stages.ESCALATION ?? null,
      sessionId: first ? String(first._id) : null, endedAt: first?.endedAt ?? null, endKind: first?.endKind ?? null,
      autoEnd: first?.endKind === 'AUTO_END' ? { effectiveAt: first.endedAt, processedAt: first.endProcessedAt ?? null, reason: first.autoEnd?.reason ?? 'DAILY_CUTOFF', late: !!first.autoEnd?.late } : null,
      lastSessionEnded: last?.endedAt ?? null, status,
    };
  }).sort((a, b) => a.person.name.localeCompare(b.person.name));
  return rows;
}

/* ------------------------------------------------ Assignment Follow-up (cross project, read only) ------------------------------------------------ */

const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((d) => !Number.isNaN(Date.parse(d)), 'Invalid date');
const FOLLOW_STATUSES = ['NOT_STARTED', 'REMINDER_1_SENT', 'REMINDER_2_SENT', 'REMINDER_3_SENT', 'OPERATIONS_ALERT_SENT', 'IN_PROGRESS', 'MANUALLY_ENDED', 'COMPLETED', 'FORCE_ENDED', 'AUTO_ENDED'] as const;
export const followUpQuery = z.object({
  date: ymd.optional(),
  projectId: z.string().regex(/^[a-f\d]{24}$/i).optional(),
  personId: z.string().regex(/^[a-f\d]{24}$/i).optional(),
  type: z.enum(['IN_HOUSE', 'VENDOR']).optional(),
  started: z.enum(['true', 'false']).optional(),
  status: z.enum(FOLLOW_STATUSES).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(200).default(50),
}).strict();

/**
 * Assignment Follow-up: every assigned field person on every open project the caller may see (existing project scope), with the
 * assignment time, today's Start, reminders, the Operations escalation and how the day's session ended. Read only; no GPS data.
 */
export async function assignmentFollowUp(actor: Actor, q: z.infer<typeof followUpQuery>) {
  const date = q.date ?? businessDate(new Date());
  if (q.projectId) await assertProjectAccess(actor, q.projectId);
  const pf: Record<string, unknown> = { deletedAt: null, status: { $nin: CLOSED_PROJECT }, ...(q.projectId ? { _id: oid(q.projectId) } : {}), ...(await projectScope(actor)) };
  const projects = await Project.find(pf as never).select('code name').sort({ code: 1 }).lean();
  // Assignment facts per project + person (shop count, first / latest assignment time), one aggregate for all projects.
  const assigned = await Site.aggregate<{ _id: { p: Types.ObjectId; u: Types.ObjectId }; shops: number; firstAt: Date | null; lastAt: Date | null }>([
    { $match: { project: { $in: projects.map((p) => p._id) }, deletedAt: null, assignedTo: { $ne: null }, ...(q.personId ? { assignedTo: oid(q.personId) } : {}) } },
    { $group: { _id: { p: '$project', u: '$assignedTo' }, shops: { $sum: 1 }, firstAt: { $min: '$assignedToAt' }, lastAt: { $max: '$assignedToAt' } } },
  ]);
  const facts = new Map(assigned.map((a) => [`${String(a._id.p)}:${String(a._id.u)}`, a]));
  const withPeople = projects.filter((p) => assigned.some((a) => String(a._id.p) === String(p._id)));
  const all = [];
  for (const p of withPeople) {
    for (const r of await monitorRows(p._id, date)) {
      const f = facts.get(`${String(p._id)}:${r.person.id}`);
      if (!f) continue; // person filter
      all.push({ project: { id: String(p._id), code: p.code, name: p.name }, assignedShops: f.shops, assignedAt: f.firstAt ?? null, lastAssignedAt: f.lastAt ?? null, ...r });
    }
  }
  const rows = all.filter((r) => (!q.type || r.person.type === q.type) && (!q.started || (q.started === 'true') === !!r.startedAt) && (!q.status || r.status === q.status));
  const n = (st: string) => rows.filter((r) => r.status === st).length;
  const start = (q.page - 1) * q.limit;
  return {
    date, timezone: 'Asia/Kolkata', schedule: scheduleInfo(),
    summary: { assigned: rows.length, started: rows.filter((r) => r.startedAt).length, notStarted: rows.filter((r) => !r.startedAt).length, operationsAlerts: rows.filter((r) => r.escalation?.status === 'SUBMITTED').length, manuallyEnded: n('MANUALLY_ENDED') + n('COMPLETED'), autoEnded: n('AUTO_ENDED'), inProgress: n('IN_PROGRESS') },
    // filter choices come from the caller's own scope only
    projects: withPeople.map((p) => ({ id: String(p._id), code: p.code, name: p.name })),
    people: [...new Map(all.map((r) => [r.person.id, r.person])).values()].sort((a, b) => a.name.localeCompare(b.name)),
    rows: rows.slice(start, start + q.limit),
    meta: { page: q.page, limit: q.limit, total: rows.length },
  };
}

export const autoEndHistoryQuery = z.object({
  from: ymd.optional(),
  to: ymd.optional(),
  projectId: z.string().regex(/^[a-f\d]{24}$/i).optional(),
  personId: z.string().regex(/^[a-f\d]{24}$/i).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(200).default(50),
}).strict();

/** Sessions the server ended automatically at the daily cutoff, newest first, within the caller's project scope. No location data. */
export async function autoEndHistory(actor: Actor, q: z.infer<typeof autoEndHistoryQuery>) {
  if (q.projectId) await assertProjectAccess(actor, q.projectId);
  const to = q.to ?? businessDate(new Date());
  const from = q.from ?? businessDate(new Date(+dayStartIST(to) - 6 * 24 * 3600_000));
  if (from > to) throw AppError.badRequest('`from` must not be after `to`');
  const scope = await projectScope(actor);
  const pids = q.projectId ? [oid(q.projectId)] : Object.keys(scope).length ? (await Project.find({ deletedAt: null, ...scope }).select('_id').lean()).map((p) => p._id) : null;
  const filter: Record<string, unknown> = { endKind: 'AUTO_END', 'autoEnd.businessDate': { $gte: from, $lte: to }, ...(pids ? { project: { $in: pids } } : {}), ...(q.personId ? { assignee: oid(q.personId) } : {}) };
  const total = await ProjectWorkSession.countDocuments(filter);
  const list = await ProjectWorkSession.find(filter).sort({ endedAt: -1, _id: -1 }).skip((q.page - 1) * q.limit).limit(q.limit).select('project assignee channel startedAt endedAt endProcessedAt autoEnd endLocation').lean();
  const users = new Map((await User.find({ _id: { $in: list.map((s) => s.assignee) } }).select('name role vendorId').lean()).map((u) => [String(u._id), u]));
  const vendors = new Map((await Vendor.find({ _id: { $in: [...users.values()].map((u) => u.vendorId).filter(Boolean) } }).select('name').lean()).map((v) => [String(v._id), v.name]));
  const projects = new Map((await Project.find({ _id: { $in: list.map((s) => s.project) } }).select('code name status').lean()).map((p) => [String(p._id), p]));
  return {
    from, to, timezone: 'Asia/Kolkata', autoEndTime: env.SESSION_AUTO_END_TIME, autoEndEnabled: env.SESSION_AUTO_END_ENABLED === 'true',
    rows: list.map((s) => {
      const u = users.get(String(s.assignee)); const p = projects.get(String(s.project));
      return {
        sessionId: String(s._id), businessDate: s.autoEnd?.businessDate ?? null,
        project: { id: String(s.project), code: p?.code ?? '', name: p?.name ?? '', status: p?.status ?? null },
        person: { id: String(s.assignee), name: u?.name ?? 'Unknown', type: u?.role === 'VENDOR' ? 'VENDOR' : 'IN_HOUSE', vendorName: u?.vendorId ? (vendors.get(String(u.vendorId)) ?? null) : null },
        startedAt: s.startedAt, effectiveEndAt: s.endedAt, processedAt: s.endProcessedAt ?? null, late: !!s.autoEnd?.late, reason: s.autoEnd?.reason ?? 'DAILY_CUTOFF', endLocation: { status: s.endLocation?.status ?? null, capturedAt: s.endLocation?.capturedAt ?? null },
      };
    }),
    meta: { page: q.page, limit: q.limit, total },
  };
}
