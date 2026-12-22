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

/**
 * Daily automation, all driven by the server clock (Asia/Kolkata business day, UTC in the database):
 *  - 3 Start reminders to the person who has pending shops on a project and has not started it that day,
 *  - one escalation to Recce Operations at 09:31 when it is still not started,
 *  - the 21:30 automatic End of every active work session (a session End only: never a project completion).
 * Every stage re-reads the database, uses a unique key (no duplicate), and is skipped (never replayed in a burst) when it is processed
 * later than START_REMINDER_GRACE_MINUTES.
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
/** Claims one stage for one date across restarts and instances. A RUNNING claim older than 5 minutes (crashed process) can be taken over; DONE is final. */
async function claim(job: Job, date: string, scheduledAt: Date, now: Date, late: boolean) {
  const key = `${job}:${date}`;
  try {
    const r = await AutomationRun.create({ key, job, businessDate: date, status: late ? 'SKIPPED_LATE' : 'RUNNING', scheduledAt, startedAt: now, finishedAt: late ? now : null });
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

export async function runReminderStage(stage: 'REMINDER_1' | 'REMINDER_2' | 'REMINDER_3', date: string, now: Date) {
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
    try { await StartReminder.create({ key, project: t.project, user: t.user, channel: t.channel, businessDate: date, stage, status: 'SUBMITTED', scheduledAt, processedAt: now, recipients: [t.user] }); sent++; } catch (e) { if ((e as { code?: number }).code !== 11000) throw e; dup++; }
  }
  return { targets: targets.length, sent, duplicates: dup };
}

/** Operations are told once per (person, project, date) when the person is STILL not started after the reminders. */
export async function runEscalation(date: string, now: Date) {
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
    try { await StartReminder.create({ key, project: t.project, user: t.user, channel: t.channel, businessDate: date, stage: 'ESCALATION', status: 'SUBMITTED', scheduledAt, processedAt: now, recipients: ops.map((o) => o._id) }); sent++; } catch (e) { if ((e as { code?: number }).code !== 11000) throw e; dup++; }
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
  let counts: unknown = null;
  try { const u = await User.findById(s.assignee).select('role').lean(); if (u) counts = (await evaluate(String(s.assignee), u.role, String(s.project))).counts; } catch { /* the End never fails because of a summary */ }
  await ProjectWorkSession.updateOne({ _id: s._id, endedAt: null }, { $set: { endedAt: effective, endedBy: null, endKind: 'AUTO_END', endKey: `auto-end:${String(s._id)}`, endProcessedAt: now, autoEnd: { reason: 'DAILY_CUTOFF', businessDate: date, executionId, late: +now - +cutoff > env.START_REMINDER_GRACE_MINUTES * 60_000 }, endSummary: counts, assignedAtEnd: { count: mine.length, ids: mine.map((x) => x._id) }, endLocation: { unavailable: true, reason: 'AUTO_END', attemptedAt: now }, 'tracking.health': 'STOPPED' } });
  await TrackingAlert.updateMany({ session: s._id, resolvedAt: null }, { $set: { resolvedAt: now } });
  await onSessionForceEnded(String(s._id)).catch(() => undefined); // an open bike journey becomes INCOMPLETE (no evidence invented)
  await onSessionEndedRoute(String(s._id)); // last outstanding road-route batch (metadata only)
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

export async function runAutoEnd(date: string, cutoff: Date, now: Date, executionId: string) {
  const active = await ProjectWorkSession.find({ endedAt: null, startedAt: { $lt: cutoff } }).select('_id').lean();
  let ended = 0, skipped = 0;
  for (const a of active) { const r = await autoEndSession(a._id, cutoff, now, executionId, date).catch(() => 'ALREADY_ENDED' as const); if (r === 'ENDED') ended++; else skipped++; }
  return { active: active.length, ended, skipped };
}

/* ------------------------------------------------ scheduler tick ------------------------------------------------ */

/** One pass of the scheduler (called every AUTOMATION_TICK_SECONDS and by tests with a fixed clock). */
export async function automationTick(now: Date = new Date()) {
  const done: string[] = [];
  const graceMs = env.START_REMINDER_GRACE_MINUTES * 60_000;
  if (env.START_REMINDER_ENABLED === 'true') {
    const date = businessDate(now);
    for (const stage of ['REMINDER_1', 'REMINDER_2', 'REMINDER_3', 'ESCALATION'] as const) {
      const at = istInstant(date, stageTimes()[stage]);
      if (+now < +at) continue;
      const run = await claim(stage, date, at, now, +now - +at > graceMs);
      if (!run) continue;
      const counts = stage === 'ESCALATION' ? await runEscalation(date, now) : await runReminderStage(stage, date, now);
      await finish(run._id, counts);
      done.push(stage);
    }
  }
  if (env.SESSION_AUTO_END_ENABLED === 'true') {
    const { date, cutoff } = latestCutoff(now);
    const late = +now - +cutoff > env.SESSION_AUTO_END_MAX_LATE_HOURS * 3600_000;
    const run = await claim('AUTO_END', date, cutoff, now, late);
    if (run) { await finish(run._id, await runAutoEnd(date, cutoff, now, String(run._id))); done.push('AUTO_END'); }
  }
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
import { assertProjectAccess } from '../../common/project-access';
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
  const from = dayStartIST(date), to = new Date(+from + 24 * 3600_000);
  const pid = oid(projectId);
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
  const n = (st: string) => rows.filter((r) => r.status === st).length;
  return {
    project: { id: projectId, code: project.code, name: project.name }, date, timezone: 'Asia/Kolkata',
    schedule: { ...stageTimes(), autoEnd: env.SESSION_AUTO_END_TIME, remindersEnabled: env.START_REMINDER_ENABLED === 'true', autoEndEnabled: env.SESSION_AUTO_END_ENABLED === 'true' },
    summary: { assigned: rows.length, started: rows.filter((r) => r.startedAt).length, notStarted: rows.filter((r) => !r.startedAt).length, operationsAlerts: rows.filter((r) => r.escalation?.status === 'SUBMITTED').length, manuallyEnded: n('MANUALLY_ENDED') + n('COMPLETED'), autoEnded: n('AUTO_ENDED'), inProgress: n('IN_PROGRESS') },
    rows,
  };
}
