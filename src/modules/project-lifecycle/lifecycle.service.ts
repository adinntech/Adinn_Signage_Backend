import { Types } from 'mongoose';
import { z } from 'zod';
import { AppError } from '../../common/errors';
import { assertProjectAccess } from '../../common/project-access';
import { objectId, type Actor } from '../../common/query';
import { env } from '../../config/env';
import { recordAudit } from '../audit/audit.service';
import { Project } from '../projects/project.model';
import { CLOSED_PROJECT } from '../recce-review/recceReview.common';
import { mineFilter, mySite } from '../recce-review/recceReview.field';
import { RecceSubmission } from '../recce-review/recceReview.model';
import { correctionScope, pendingUnitRework } from '../recce-review/recceReview.units';
import { ShopRefusal } from '../shop-refusal/shopRefusal.model';
import { Site } from '../sites/site.model';
import { User } from '../users/user.model';
import { Vendor } from '../vendors/vendor.model';
import { FAULT_REASONS, ProjectLifecycle, ProjectWorkSession, UploadIntent, type Lifecycle, type SessionState } from './lifecycle.model';
import { recordLifecycleFix } from './tracking.service';
import { onSessionEndedRoute } from './road-route.state';
import { emitSessionEnded } from './tracking.bus';
import { activeConfigVersion, startVersion } from './tracking.grant';
import { trackingConfigOf } from './tracking-config';

type Channel = 'VENDOR' | 'IN_HOUSE';
const oid = (v: string | Types.ObjectId) => new Types.ObjectId(String(v));
const SUBMITTED_CLASS = ['SUBMITTED', 'UNDER_REVIEW', 'APPROVED'];
export const INTENT_TTL_MS = 7 * 24 * 3600 * 1000;

/* ------------------------------------------------ validators ------------------------------------------------ */

const key = z.string().trim().min(8).max(80);
export const projectParam = z.object({ projectId: objectId });
export const startBody = z.object({
  idempotencyKey: key,
  gps: z.object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
    accuracy: z.number().min(0).max(100000),
    deviceTime: z.coerce.date().optional(),
  }).strict(),
  deviceId: z.string().trim().min(1).max(80).optional(),
  /** F3, additive: the highest tracking config version this app runs (an older app sends nothing = 1). The server decides the session's version. */
  trackingConfigVersion: z.number().int().min(1).max(9).optional(),
}).strict();
const gpsIn = z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180), accuracy: z.number().min(0).max(100000), deviceTime: z.coerce.date().optional() }).strict();
/** End: a fresh fix, or why there is none (never both; an older app sends neither). */
export const endBody = z.object({
  idempotencyKey: key,
  gps: gpsIn.optional(),
  locationUnavailable: z.object({ reason: z.enum(FAULT_REASONS), attemptedAt: z.coerce.date() }).strict().optional(),
  deviceId: z.string().trim().min(1).max(80).optional(),
  /**
   * Phase 5 (additive): the person pressed End while offline. The phone stopped GPS at once and sends the End later with the time it was
   * pressed and the session it ended. The server keeps that time (never earlier than the session start) and records where it came from.
   */
  offline: z.object({ endedAt: z.coerce.date(), sessionId: objectId }).strict().optional(),
  /** Additive and optional: where the End was pressed (older apps omit it). Stored for audit only; it never changes End behaviour. */
  endSource: z.enum(['NORMAL_END', 'END_LOGOUT']).optional(),
}).strict().refine((b) => !(b.gps && b.locationUnavailable), { message: 'Send either the location or why it is missing, not both' });

/** How old an offline End may be when it finally reaches the server. */
const OFFLINE_END_MAX_AGE_MS = 7 * 24 * 3600_000;
export const intentBody = z.object({ clientIds: z.array(z.string().trim().min(8).max(80)).min(1).max(50) }).strict();

/* ------------------------------------------------ what the person owns ------------------------------------------------ */

type Ev = {
  channel: Channel; ids: string[]; unclaimed: number; projectClosed: boolean;
  /** `refused` = approved shop refusals (resolved, not a recce); `refusalPending` = refusals waiting for review (not resolved). */
  counts: { assigned: number; submitted: number; approved: number; pending: number; rework: number; unclaimed: number; refused: number; refusalPending: number; resolved: number };
  /** `allSubmitted` keeps its name: every assigned shop is resolved (recce submitted / approved, or refusal approved). */
  hasRework: boolean; allSubmitted: boolean;
  /** Unresolved shops whose latest refusal was reverted by a reviewer, with the latest revert reason (lifecycle history note). */
  reverted: string[]; revertNote: string | null;
};

/**
 * Top-level history arrays that [shopClass] never reads (immutable version snapshots, reviews, marks, item reviews, report files).
 * Leaving them out keeps the lifecycle read fast on shops with many versions; the shop state is computed exactly as before.
 */
const SHOP_CLASS_SKIP = '-versions -reviews -marks -itemReviews -reports';

/** One shop of the person: 'DONE' (submitted, under review or approved with nothing open), 'REWORK' or 'PENDING'. */
function shopClass(sub: any): { cls: 'DONE' | 'REWORK' | 'PENDING'; approved: boolean } {
  if (!sub) return { cls: 'PENDING', approved: false };
  const rework = sub.status === 'REWORK_REQUIRED' || sub.status === 'REJECTED' || (sub.reworks ?? []).some((r: any) => r.status === 'OPEN') || !!correctionScope(sub) || !!pendingUnitRework(sub);
  if (rework) return { cls: 'REWORK', approved: false };
  const draft = (sub.photos ?? []).some((p: any) => p.state === 'DRAFT');
  if (SUBMITTED_CLASS.includes(sub.status) && !draft) return { cls: 'DONE', approved: sub.status === 'APPROVED' };
  return { cls: 'PENDING', approved: false };
}

/** Everything is read from the database: the shops currently given to this person (assignedTo = them) and what became of each. */
export async function evaluate(userId: string, role: string, projectId: string): Promise<Ev> {
  const actor: Actor = { id: userId, role };
  const { $or: _drop, ...base } = (await mineFilter(actor)) as Record<string, unknown>;
  const channel: Channel = role === 'VENDOR' ? 'VENDOR' : 'IN_HOUSE';
  const mine = await Site.find({ ...base, project: oid(projectId), assignedTo: oid(userId) }).select('_id').lean();
  const unclaimed = role === 'VENDOR' ? await Site.countDocuments({ ...base, project: oid(projectId), assignedTo: null }) : 0;
  const project = await Project.findOne({ _id: projectId, deletedAt: null }).select('status').lean();
  const subs = mine.length ? await RecceSubmission.find({ site: { $in: mine.map((s) => s._id) } }).select(SHOP_CLASS_SKIP).lean() : [];
  const bySite = new Map(subs.map((s) => [String(s.site), s]));
  // Latest refusal per shop: APPROVED = resolved (not a recce), PENDING_REVIEW = still open, REJECTED / REVERTED = normal recce again.
  const refusals = mine.length ? await ShopRefusal.find({ site: { $in: mine.map((s) => s._id) } }).sort({ createdAt: -1 }).select('site status revert.reason revert.at').lean() : [];
  const refBy = new Map<string, (typeof refusals)[number]>();
  for (const r of refusals) if (!refBy.has(String(r.site))) refBy.set(String(r.site), r);
  let done = 0, approved = 0, rework = 0, pending = 0, refused = 0, refusalPending = 0;
  const reverted: string[] = [];
  let revertNote: string | null = null;
  let revertAt = 0;
  for (const s of mine) {
    const ref = refBy.get(String(s._id));
    if (ref?.status === 'APPROVED') { refused++; continue; }
    if (ref?.status === 'PENDING_REVIEW') { refusalPending++; pending++; continue; }
    const c = shopClass(bySite.get(String(s._id)));
    if (c.cls === 'DONE') { done++; if (c.approved) approved++; } else if (c.cls === 'REWORK') rework++; else pending++;
    if (ref?.status === 'REVERTED' && c.cls !== 'DONE') {
      reverted.push(String(s._id));
      const at = ref.revert?.at ? new Date(ref.revert.at).getTime() : 0;
      if (at >= revertAt) { revertAt = at; revertNote = ref.revert?.reason ?? null; }
    }
  }
  const resolved = done + refused;
  return {
    channel, ids: mine.map((s) => String(s._id)).sort(), unclaimed, projectClosed: !project || CLOSED_PROJECT.includes(String(project.status)),
    counts: { assigned: mine.length, submitted: done, approved, pending, rework, unclaimed, refused, refusalPending, resolved },
    hasRework: rework > 0, allSubmitted: mine.length > 0 && resolved === mine.length,
    reverted, revertNote,
  };
}

async function recordFor(userId: string, projectId: string, ev: Ev, vendor: unknown) {
  return ProjectLifecycle.findOneAndUpdate(
    { project: oid(projectId), assignee: oid(userId), channel: ev.channel },
    { $setOnInsert: { project: oid(projectId), assignee: oid(userId), channel: ev.channel, vendor: vendor ?? null, lifecycle: 'ACTIVE', sessionState: 'NOT_STARTED', scopeSiteIds: ev.ids.map(oid), transitions: [{ at: new Date(), kind: 'CREATED', to: 'ACTIVE' }] } },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );
}

const sameIds = (a: Types.ObjectId[], b: string[]) => a.length === b.length && [...a.map(String)].sort().every((x, i) => x === b[i]);

/**
 * Moves the stored state to what the database says now (new shop, rework, removed shop). Never starts or ends a session.
 * Returns the fresh document. One compare-and-set; losing the race just means somebody else already did the same.
 */
async function reconcile(rec: any, ev: Ev) {
  let lifecycle: Lifecycle = rec.lifecycle;
  let session: SessionState = rec.sessionState;
  let kind = '';
  const added = ev.ids.filter((id) => !rec.scopeSiteIds.map(String).includes(id));
  if (rec.lifecycle === 'COMPLETED') {
    if (added.length) { lifecycle = 'ACTIVE'; session = 'NOT_STARTED'; kind = 'REOPENED_NEW_SHOP'; }
    else if (ev.hasRework) { lifecycle = 'REWORK_REQUIRED'; kind = 'REOPENED_REWORK'; }
    else if (!ev.allSubmitted && ev.reverted.length) { lifecycle = 'ACTIVE'; kind = 'REOPENED_REFUSAL_REVERTED'; }
    else if (!ev.allSubmitted) { lifecycle = 'ACTIVE'; kind = 'REOPENED_SCOPE'; }
  } else {
    const next: Lifecycle = ev.hasRework ? 'REWORK_REQUIRED' : 'ACTIVE';
    if (next !== lifecycle) { lifecycle = next; kind = next === 'REWORK_REQUIRED' ? 'REWORK_ASSIGNED' : 'REWORK_CLEARED'; }
  }
  if (!kind && sameIds(rec.scopeSiteIds, ev.ids)) return rec;
  const set: Record<string, unknown> = { lifecycle, sessionState: session, scopeSiteIds: ev.ids.map(oid) };
  if (rec.lifecycle === 'COMPLETED' && lifecycle !== 'COMPLETED') { set.completedAt = null; set.completedBy = null; }
  const note = kind === 'REOPENED_REFUSAL_REVERTED' ? (ev.revertNote ?? undefined) : undefined;
  const push = kind ? { transitions: { $each: [{ at: new Date(), kind, from: rec.lifecycle, to: lifecycle, ...(note ? { note } : {}) }], $slice: -200 } } : undefined;
  const out = await ProjectLifecycle.findOneAndUpdate({ _id: rec._id, rev: rec.rev }, { $set: set, $inc: { rev: 1 }, ...(push ? { $push: push } : {}) }, { new: true });
  return out ?? (await ProjectLifecycle.findById(rec._id)) ?? rec;
}

async function userOf(userId: string, role?: string) {
  const u = await User.findOne({ _id: userId, isActive: true, deletedAt: null }).select('role vendorId name').lean();
  if (!u || (role && u.role !== role)) throw AppError.notFound('Project not found');
  return u;
}

/** Used by the write gate and the shop views: recalculates one person's record (no-op without a record). */
export async function reconcileFor(userId: string, projectId: string, channel: Channel) {
  const rec = await ProjectLifecycle.findOne({ project: oid(projectId), assignee: oid(userId), channel });
  if (!rec) return;
  const u = await userOf(userId);
  await reconcile(rec, await evaluate(userId, u.role, projectId));
}

/* ------------------------------------------------ the view ------------------------------------------------ */

function view(rec: any, ev: Ev, active: any | null) {
  const completed = rec.lifecycle === 'COMPLETED';
  const inProgress = rec.sessionState === 'IN_PROGRESS';
  const canStart = !completed && !inProgress && !ev.projectClosed && (ev.counts.assigned > 0 || ev.counts.unclaimed > 0);
  const canCompleteEnd = inProgress && !completed && !ev.projectClosed && ev.allSubmitted;
  // When everything is submitted the only way out of the session is Complete & End (the server refuses a plain End).
  const canEnd = inProgress && !canCompleteEnd;
  return {
    projectId: String(rec.project),
    lifecycle: rec.lifecycle as Lifecycle,
    sessionState: rec.sessionState as SessionState,
    canStart, canEnd, canCompleteEnd,
    /** What the bottom button shows: null (hidden / disabled), END, or COMPLETE_END. */
    bottomAction: !inProgress ? null : canCompleteEnd ? 'COMPLETE_END' : 'END',
    editable: inProgress && !completed,
    readOnlyReason: inProgress && !completed ? null : completed ? 'PROJECT_COMPLETED' : 'PROJECT_NOT_STARTED',
    counts: ev.counts,
    activeSession: active ? { id: String(active._id), projectCode: active._code ?? '', startedAt: active.startedAt, startFlags: active.startGps?.flags ?? [], tracking: { health: active.tracking?.health ?? 'UNKNOWN', lastFixAt: active.tracking?.lastFixAt ?? null, lastSyncAt: active.tracking?.lastSyncAt ?? null } } : null,
    startedAt: rec.startedAt ?? null, endedAt: rec.endedAt ?? null, completedAt: rec.completedAt ?? null, rev: rec.rev,
  };
}

const activeOf = async (rec: any) => {
  if (!rec.activeSession) return null;
  const s = await ProjectWorkSession.findById(rec.activeSession).lean();
  if (!s) return null;
  const p = await Project.findById(rec.project).select('code').lean();
  return { ...s, _code: p?.code ?? '' };
};

async function ownRecord(actor: Actor, projectId: string) {
  const u = await userOf(actor.id, actor.role);
  const ev = await evaluate(actor.id, actor.role, projectId);
  // The project must be one of this login's projects (a shop of it is assigned to the person, or an unassigned shop of their vendor).
  if (!ev.counts.assigned && !ev.counts.unclaimed) throw AppError.notFound('Project not found');
  let rec = await recordFor(actor.id, projectId, ev, u.vendorId);
  rec = await reconcile(rec, ev);
  return { rec, ev };
}

/** The person's own state on one project (recalculated from the database). */
export async function myLifecycle(actor: Actor, projectId: string) {
  const { rec, ev } = await ownRecord(actor, projectId);
  return view(rec, ev, await activeOf(rec));
}

/** All of the person's projects at once (one call for the whole project list). */
export async function myLifecycles(actor: Actor) {
  const { $or: _drop, ...base } = (await mineFilter(actor)) as Record<string, unknown>;
  const ids = (await Site.distinct('project', { ...base, assignedTo: oid(actor.id) })).map(String);
  const more = actor.role === 'VENDOR' ? (await Site.distinct('project', { ...base, assignedTo: null })).map(String) : [];
  const out = [];
  for (const id of [...new Set([...ids, ...more])]) out.push(await myLifecycle(actor, id).catch(() => null));
  return out.filter(Boolean);
}

/* ------------------------------------------------ start / end / complete & end ------------------------------------------------ */

const audit = (actor: Actor, project: string, action: string, id: unknown, reason?: string) =>
  recordAudit({ actor, action, entity: 'ProjectLifecycle', entityId: String(id), project: oid(project), reason }).catch(() => undefined);

export async function startProject(actor: Actor, projectId: string, input: z.infer<typeof startBody>) {
  const { rec: r0, ev } = await ownRecord(actor, projectId);
  const replay = await ProjectWorkSession.findOne({ assignee: oid(actor.id), startKey: input.idempotencyKey }).lean();
  if (replay) {
    if (String(replay.project) !== projectId) throw AppError.conflict('This request key was already used for another project');
    return view(r0, ev, await activeOf(r0));
  }
  if (r0.lifecycle === 'COMPLETED') throw new AppError(409, 'PROJECT_COMPLETED', 'You have completed this project. It cannot be started again.');
  if (r0.sessionState === 'IN_PROGRESS') return view(r0, ev, await activeOf(r0)); // already started (second tap, second phone)
  if (ev.projectClosed) throw AppError.conflict('This project is closed');
  if (!ev.counts.assigned && !ev.counts.unclaimed) throw AppError.conflict('No shops are assigned to you in this project');

  const flags: string[] = [];
  if (input.gps.lat === 0 && input.gps.lng === 0) throw new AppError(422, 'GPS_REQUIRED', 'A valid location is needed to start. Turn on location and try again.');
  if (input.gps.accuracy > 50) flags.push('UNVERIFIED'); // the rule the photos already use
  if (input.gps.accuracy > 200) flags.push('WEAK');
  const sid = new Types.ObjectId();
  const trackingConfigVersion = startVersion(actor.id, input.trackingConfigVersion, await activeConfigVersion(actor.id));
  try {
    await ProjectWorkSession.create({ _id: sid, lifecycle: r0._id, project: oid(projectId), assignee: oid(actor.id), channel: ev.channel, startedBy: oid(actor.id), startGps: { ...input.gps, deviceTime: input.gps.deviceTime ?? null, flags }, startKey: input.idempotencyKey, deviceId: input.deviceId ?? null, trackingConfigVersion, trackingConfig: trackingConfigOf(trackingConfigVersion), assignedAtStart: { count: ev.ids.length, ids: ev.ids.map(oid) }, tracking: { health: 'TRACKING', lastFixAt: input.gps.deviceTime ?? new Date(), lastSyncAt: new Date(), lastFix: { lat: input.gps.lat, lng: input.gps.lng, accuracy: input.gps.accuracy }, fixCount: 1, boundDeviceId: env.trackingDeviceBound && input.deviceId ? input.deviceId : null } });
  } catch (e) {
    if ((e as { code?: number }).code === 11000) return myLifecycle(actor, projectId); // the same request arrived twice at once
    throw e;
  }
  const now = new Date();
  const won = await ProjectLifecycle.findOneAndUpdate(
    { _id: r0._id, rev: r0.rev, sessionState: { $ne: 'IN_PROGRESS' }, lifecycle: { $ne: 'COMPLETED' } },
    { $set: { sessionState: 'IN_PROGRESS', activeSession: sid, lastSession: sid, startedAt: now }, $inc: { rev: 1 }, $push: { transitions: { $each: [{ at: now, kind: 'STARTED', from: r0.sessionState, to: 'IN_PROGRESS', by: oid(actor.id) }], $slice: -200 } } },
    { new: true },
  );
  if (!won) {
    await ProjectWorkSession.deleteOne({ _id: sid });
    const now2 = await ProjectLifecycle.findById(r0._id);
    if (now2?.sessionState === 'IN_PROGRESS') return myLifecycle(actor, projectId);
    throw new AppError(409, 'STALE_LIFECYCLE', 'The project changed. Refresh and try again.');
  }
  await recordLifecycleFix(actor.id, { _id: sid, project: oid(projectId) }, 'START', input.gps, input.deviceId).catch(() => undefined);
  await audit(actor, projectId, 'PROJECT_STARTED', r0._id);
  return view(won, ev, await activeOf(won));
}

async function closeSession(actor: Actor, projectId: string, input: z.infer<typeof endBody>, kind: 'END' | 'COMPLETE_END') {
  const requested = kind;
  const { rec: r0, ev } = await ownRecord(actor, projectId);
  const replay = await ProjectWorkSession.findOne({ assignee: oid(actor.id), project: oid(projectId), endKey: input.idempotencyKey }).lean();
  if (replay) return view(r0, ev, await activeOf(r0));
  const off = input.offline;
  if (off) {
    // The session the phone ended was already closed here (Force End, automatic End, an earlier End): nothing is ended twice. The
    // phone's End is kept on that session as SUPERSEDED evidence and the answer is the current state, so the phone stops retrying.
    const target = await ProjectWorkSession.findOne({ _id: oid(off.sessionId), assignee: oid(actor.id), project: oid(projectId) }).select('endedAt offlineEnd startedAt').lean();
    if (!target) throw new AppError(404, 'SESSION_NOT_FOUND', 'This session was not found.');
    if (target.endedAt || String(r0.activeSession ?? '') !== String(target._id)) {
      if (target.endedAt && !target.offlineEnd?.at) await ProjectWorkSession.updateOne({ _id: target._id, 'offlineEnd.at': null }, { $set: { offlineEnd: { at: off.endedAt, receivedAt: new Date(), result: 'SUPERSEDED', requestedKind: kind, idempotencyKey: input.idempotencyKey } } });
      return myLifecycle(actor, projectId);
    }
    const now0 = Date.now();
    if (+off.endedAt > now0 + 2 * 60_000 || now0 - +off.endedAt > OFFLINE_END_MAX_AGE_MS) throw new AppError(422, 'OFFLINE_END_TIME_INVALID', 'The offline End time is not valid.');
  }
  if (r0.sessionState !== 'IN_PROGRESS' || !r0.activeSession) throw new AppError(409, 'NO_ACTIVE_SESSION', 'There is no active session to end. Start the project first.');
  // An offline Complete & End that is no longer eligible (a shop was added meanwhile) is applied as a plain End: GPS already stopped on
  // the phone, so the session must close; the person completes the project after the next Start.
  let offlineResult: 'APPLIED' | 'APPLIED_AS_END' | 'APPLIED_NOT_COMPLETED' = 'APPLIED';
  if (off && kind === 'COMPLETE_END' && !(ev.allSubmitted && !ev.projectClosed)) { kind = 'END'; offlineResult = 'APPLIED_AS_END'; }
  // Everything assigned is submitted: a plain End would leave the project open and let Start run again (a bypass of the completion
  // lock). The person must use Complete & End, which records the completion. Force End by Operations is a separate path.
  // An offline End is still applied (GPS already stopped); the project stays open and needs Complete & End later.
  if (off && kind === 'END' && ev.allSubmitted && !ev.projectClosed && offlineResult === 'APPLIED') offlineResult = 'APPLIED_NOT_COMPLETED';
  else if (kind === 'END' && ev.allSubmitted && !ev.projectClosed && !off) {
    throw new AppError(409, 'COMPLETE_END_REQUIRED', 'All your shops are submitted. Use Complete & End to finish this project.', ev.counts);
  }
  if (kind === 'COMPLETE_END' && !(ev.allSubmitted && !ev.projectClosed)) {
    throw new AppError(409, 'NOT_ELIGIBLE', 'Some of your shops are not finished yet, so the project cannot be completed. Use End instead.', ev.counts);
  }
  const received = new Date();
  // Offline End: the End time is when the person pressed it (never before the session start); online: server time.
  const startedAt = off ? (await ProjectWorkSession.findById(r0.activeSession).select('startedAt').lean())?.startedAt : null;
  const now = off ? new Date(Math.max(+off.endedAt, startedAt ? +startedAt : 0)) : received;
  const set: Record<string, unknown> = { sessionState: 'ENDED', activeSession: null, endedAt: now };
  if (kind === 'COMPLETE_END') Object.assign(set, { lifecycle: 'COMPLETED', completedAt: now, completedBy: oid(actor.id) });
  const won = await ProjectLifecycle.findOneAndUpdate(
    { _id: r0._id, rev: r0.rev, sessionState: 'IN_PROGRESS', activeSession: r0.activeSession },
    { $set: set, $inc: { rev: 1 }, $push: { transitions: { $each: [{ at: now, kind: kind === 'COMPLETE_END' ? 'COMPLETED' : 'ENDED', from: r0.lifecycle, to: kind === 'COMPLETE_END' ? 'COMPLETED' : r0.lifecycle, by: oid(actor.id) }], $slice: -200 } } },
    { new: true },
  );
  if (!won) {
    const again = await ProjectWorkSession.findOne({ assignee: oid(actor.id), endKey: input.idempotencyKey }).lean();
    if (again) return myLifecycle(actor, projectId);
    throw new AppError(409, 'STALE_LIFECYCLE', 'The project changed. Refresh and try again.');
  }
  const endSet: Record<string, unknown> = { endedAt: now, endedBy: oid(actor.id), endKind: kind, endKey: input.idempotencyKey, endSummary: ev.counts, assignedAtEnd: { count: ev.ids.length, ids: ev.ids.map(oid) }, 'tracking.health': 'STOPPED', endSource: off ? 'OFFLINE' : 'ONLINE', ...(input.endSource ? { endRequestSource: input.endSource } : {}) };
  if (off) endSet.offlineEnd = { at: off.endedAt, receivedAt: received, result: offlineResult, requestedKind: requested, idempotencyKey: input.idempotencyKey };
  if (input.gps) endSet.endGps = { lat: input.gps.lat, lng: input.gps.lng, accuracy: input.gps.accuracy, deviceTime: input.gps.deviceTime ?? null, flags: [...(input.gps.accuracy > 50 ? ['UNVERIFIED'] : []), ...(input.gps.accuracy > 200 ? ['WEAK'] : [])] };
  else endSet.endLocation = { unavailable: true, reason: input.locationUnavailable?.reason ?? 'NOT_SENT', attemptedAt: input.locationUnavailable?.attemptedAt ?? now };
  await ProjectWorkSession.updateOne({ _id: r0.activeSession, endedAt: null }, { $set: endSet });
  if (input.gps) await recordLifecycleFix(actor.id, { _id: r0.activeSession, project: oid(projectId) }, 'END', input.gps, input.deviceId).catch(() => undefined);
  if (kind === 'COMPLETE_END') {
    // A shop may have been given to the person while the request ran: look again, and undo the completion if it no longer holds.
    const after = await evaluate(actor.id, actor.role, projectId);
    if (!after.allSubmitted) {
      await ProjectLifecycle.updateOne({ _id: r0._id }, { $set: { lifecycle: 'ACTIVE', sessionState: 'IN_PROGRESS', activeSession: r0.activeSession, completedAt: null, completedBy: null, endedAt: null }, $inc: { rev: 1 } });
      await ProjectWorkSession.updateOne({ _id: r0.activeSession }, { $set: { endedAt: null, endedBy: null, endKind: null, endKey: null, endSummary: null, 'tracking.health': 'UNKNOWN' }, $unset: { endGps: 1, endLocation: 1, assignedAtEnd: 1 } });
      throw new AppError(409, 'NOT_ELIGIBLE', 'A shop was added to your list, so the project is not complete yet.', after.counts);
    }
  }
  await audit(actor, projectId, kind === 'COMPLETE_END' ? 'PROJECT_COMPLETED' : 'PROJECT_ENDED', r0._id);
  await onSessionEndedRoute(String(r0.activeSession)); // last outstanding road-route batch (metadata only)
  // Phase 2: office screens learn about the End at once (after every write; ids, kind and times only), then re-read REST.
  emitSessionEnded({ projectId, sessionId: String(r0.activeSession), personId: actor.id, endKind: kind, endedAt: now, processedAt: received, endLocationStatus: input.gps ? 'CAPTURED' : 'UNAVAILABLE' });
  return myLifecycle(actor, projectId);
}
export const endProject = (actor: Actor, projectId: string, input: z.infer<typeof endBody>) => closeSession(actor, projectId, input, 'END');
export const completeAndEnd = (actor: Actor, projectId: string, input: z.infer<typeof endBody>) => closeSession(actor, projectId, input, 'COMPLETE_END');

/* ------------------------------------------------ upload intents ------------------------------------------------ */

/** While the session is active the phone asks for permission to upload each captured photo later (after End) if it has to. */
export async function createIntents(actor: Actor, siteId: string, clientIds: string[]) {
  const site = await mySite(actor, siteId);
  const rec = await ProjectLifecycle.findOne({ project: site.project, assignee: oid(actor.id), channel: site.channel }).select('sessionState activeSession').lean();
  if (rec?.sessionState !== 'IN_PROGRESS' || !rec.activeSession) throw new AppError(409, 'PROJECT_NOT_STARTED', 'Start this project first.');
  const expiresAt = new Date(Date.now() + INTENT_TTL_MS);
  for (const clientId of new Set(clientIds)) {
    await UploadIntent.updateOne({ user: oid(actor.id), site: site._id, clientId }, { $setOnInsert: { project: site.project, session: rec.activeSession, expiresAt } }, { upsert: true });
  }
  return { accepted: new Set(clientIds).size, expiresAt };
}

/* ------------------------------------------------ web (read only) ------------------------------------------------ */

/** Every person who works on the project, each with their own state, counts and Start / End history. */
export async function reviewLifecycles(actor: Actor, projectId: string) {
  await assertProjectAccess(actor, projectId);
  const project = await Project.findOne({ _id: projectId, deletedAt: null }).select('code name').lean();
  if (!project) throw AppError.notFound('Project not found');
  const people = new Map<string, Channel>();
  for (const s of await Site.find({ project: oid(projectId), deletedAt: null, assignedTo: { $ne: null } }).select('assignedTo channel').lean()) people.set(String(s.assignedTo), (s.channel as Channel) ?? 'IN_HOUSE');
  for (const r of await ProjectLifecycle.find({ project: oid(projectId) }).select('assignee channel').lean()) people.set(String(r.assignee), r.channel as Channel);
  const users = new Map((await User.find({ _id: { $in: [...people.keys()] } }).select('name role vendorId').lean()).map((u) => [String(u._id), u]));
  const vendors = new Map((await Vendor.find({ _id: { $in: [...users.values()].map((u) => u.vendorId).filter(Boolean) } }).select('name').lean()).map((v) => [String(v._id), v.name]));
  const items = [];
  for (const [uid] of people) {
    const u = users.get(uid);
    if (!u || (u.role !== 'VENDOR' && u.role !== 'RECCE_EXECUTIVE')) continue;
    let ev: Ev;
    try { ev = await evaluate(uid, u.role, projectId); } catch { continue; }
    if (!ev.counts.assigned && !(await ProjectLifecycle.exists({ project: oid(projectId), assignee: oid(uid) }))) continue;
    let rec: any = await ProjectLifecycle.findOne({ project: oid(projectId), assignee: oid(uid), channel: ev.channel });
    if (rec) rec = await reconcile(rec, ev);
    const sessions = rec ? await ProjectWorkSession.find({ lifecycle: rec._id }).sort({ startedAt: -1 }).limit(20).lean() : [];
    const names = new Map((await User.find({ _id: { $in: [...sessions.flatMap((s) => [s.startedBy, s.endedBy]), rec?.completedBy].filter(Boolean) } }).select('name').lean()).map((x) => [String(x._id), x.name]));
    items.push({
      assignee: { id: uid, name: u.name, role: u.role }, channel: ev.channel, vendorName: u.vendorId ? (vendors.get(String(u.vendorId)) ?? null) : null,
      lifecycle: rec?.lifecycle ?? 'ACTIVE', sessionState: rec?.sessionState ?? 'NOT_STARTED', counts: ev.counts,
      startedAt: rec?.startedAt ?? null, endedAt: rec?.endedAt ?? null, completedAt: rec?.completedAt ?? null, completedBy: rec?.completedBy ? (names.get(String(rec.completedBy)) ?? null) : null,
      sessions: sessions.map((s) => ({ id: String(s._id), startedAt: s.startedAt, startedBy: names.get(String(s.startedBy)) ?? null, startGps: s.startGps, endedAt: s.endedAt, endedBy: s.endedBy ? (names.get(String(s.endedBy)) ?? null) : null, endKind: s.endKind, endSummary: s.endSummary })),
    });
  }
  items.sort((a, b) => a.assignee.name.localeCompare(b.assignee.name));
  return { project: { id: projectId, code: project.code, name: project.name }, items };
}
