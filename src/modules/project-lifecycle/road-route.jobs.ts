import crypto from 'node:crypto';
import { Types } from 'mongoose';
import { env } from '../../config/env';
import { Project } from '../projects/project.model';
import { ProjectWorkSession } from './lifecycle.model';
import { RoadRouteRequest } from './road-route.model';
import { eligibleRoutePoints, emitRouteDoc, noteTrustedPoints, onSessionEndedRoute, routeJobsOn } from './road-route.state';

/**
 * Route-job worker (Phase 3c, Option 1). MongoDB is the queue: BATCH / SESSION_END records of `RoadRouteRequest` carry `job` metadata.
 * The worker PREPARES a batch: it re-reads the session's trusted readings (`eligibleRoutePoints`, the one eligibility rule), keeps the
 * ones inside the batch range, and records the event-id range, the point count and the number of road-service requests a view would need.
 * It NEVER calls the road service and NEVER stores road geometry: geometry is fetched fresh only when an authorised screen asks for it.
 *
 * Safety: a job is claimed with one atomic update (two workers, or two API instances, never prepare the same batch); a claim older than
 * STALE_MS (worker or process died) is taken over; a late answer of the old worker is ignored (the write requires its own claim).
 * Failures: permanent ones (session / project gone, no trusted reading in range) stop at once; others retry with bounded exponential
 * backoff up to TRACKING_ROUTE_JOB_MAX_ATTEMPTS, then FAILED with the reason kept.
 */
export const STALE_MS = 2 * 60_000;
const BACKOFF_BASE_MS = 30_000;
const BACKOFF_MAX_MS = 15 * 60_000;
/** Same request limit as the road service (origin + destination + up to 23 intermediates). */
export const POINTS_PER_REQUEST = 25;
const BATCHES = ['BATCH', 'SESSION_END'];

class PermanentJobError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

export const backoffMs = (attempts: number) => Math.min(BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1), BACKOFF_MAX_MS);
export const requestsFor = (points: number) => (points < 2 ? 0 : Math.ceil((points - 1) / (POINTS_PER_REQUEST - 1)));

type JobDoc = { requestId: string; session: Types.ObjectId; project: Types.ObjectId; fromAt?: Date | null; toAt?: Date | null; job?: { attempts?: number } | null };

/** Atomically claims the oldest due job (PENDING, due RETRY_PENDING, or a stale PROCESSING claim). Null when none is due. */
export async function claimJob(worker: string, now = new Date()) {
  return (await RoadRouteRequest.findOneAndUpdate(
    {
      trigger: { $in: BATCHES },
      $or: [
        { 'job.status': 'PENDING' },
        { 'job.status': 'RETRY_PENDING', 'job.nextRetryAt': { $lte: now } },
        { 'job.status': 'PROCESSING', 'job.claimedAt': { $lte: new Date(+now - STALE_MS) } },
      ],
    } as never,
    { $set: { 'job.status': 'PROCESSING', 'job.claimedBy': worker, 'job.claimedAt': now }, $inc: { 'job.attempts': 1, 'job.seq': 1 } },
    { sort: { createdAt: 1 }, new: true },
  ).lean()) as unknown as JobDoc | null;
}
/** Claims one job and tells the project's screens (PROCESSING is a visible state). */
async function claimAndAnnounce(worker: string, now: Date) {
  const job = await claimJob(worker, now);
  if (job) emitRouteDoc(job);
  return job;
}

/** Writes the outcome only while this worker still holds the claim (a taken-over job is never overwritten by the old worker). */
async function settle(job: JobDoc, worker: string, set: Record<string, unknown>) {
  const d = await RoadRouteRequest.findOneAndUpdate({ requestId: job.requestId, 'job.status': 'PROCESSING', 'job.claimedBy': worker }, { $set: { ...set, 'job.claimedBy': null }, $inc: { 'job.seq': 1 } }, { new: true }).lean();
  if (d) emitRouteDoc(d);
  return !!d;
}

/** Prepares one claimed job. `hooks.beforeSettle` exists for tests (simulated crash / failure); production passes nothing. */
export async function processJob(job: JobDoc, worker: string, now = new Date(), hooks: { beforeSettle?: () => Promise<void> } = {}) {
  try {
    const s = await ProjectWorkSession.findById(job.session).select('project assignee startedAt endedAt deviceId tracking.boundDeviceId').lean();
    if (!s) throw new PermanentJobError('SESSION_NOT_FOUND', 'The session no longer exists');
    const live = await Project.exists({ _id: s.project, deletedAt: null });
    if (!live) throw new PermanentJobError('PROJECT_NOT_FOUND', 'The project was deleted');
    const { points } = await eligibleRoutePoints(s as never);
    const from = job.fromAt ? +job.fromAt : -Infinity;
    const to = job.toAt ? +job.toAt : Infinity;
    const inRange = points.filter((p) => +p.capturedAt > from && +p.capturedAt <= to) as unknown as { eventId?: string }[];
    if (!inRange.length) throw new PermanentJobError('NO_ELIGIBLE_POINTS', 'No trusted reading in the batch range');
    await hooks.beforeSettle?.();
    const done = new Date();
    return await settle(job, worker, {
      'job.status': s.endedAt ? 'FINALIZED' : 'READY',
      ...(s.endedAt ? { 'job.finalizedAt': done } : {}),
      'job.processedAt': done,
      'job.firstEventId': inRange[0]!.eventId ?? null,
      'job.lastEventId': inRange[inRange.length - 1]!.eventId ?? null,
      'job.pointCount': inRange.length,
      'job.estimatedRequests': requestsFor(inRange.length),
      'job.failureCode': null,
      'job.failureReason': null,
      'job.nextRetryAt': null,
    });
  } catch (e) {
    const attempts = job.job?.attempts ?? 1;
    if (e instanceof PermanentJobError) return settle(job, worker, { 'job.status': 'FAILED', 'job.failureCode': e.code, 'job.failureReason': e.message, 'job.processedAt': now, 'job.nextRetryAt': null });
    const last = attempts >= env.TRACKING_ROUTE_JOB_MAX_ATTEMPTS;
    return settle(job, worker, {
      'job.status': last ? 'FAILED' : 'RETRY_PENDING',
      'job.failureCode': last ? 'MAX_ATTEMPTS' : 'TRANSIENT',
      'job.failureReason': String((e as Error)?.message ?? 'error').slice(0, 200),
      'job.nextRetryAt': last ? null : new Date(+now + backoffMs(attempts)),
    });
  }
}

/** Runs due jobs with at most `concurrency` lanes in this process. Returns the number of jobs settled. */
export async function runRouteJobs(opts: { worker?: string; concurrency?: number; now?: Date; max?: number } = {}) {
  if (!routeJobsOn()) return 0;
  const worker = opts.worker ?? `w_${crypto.randomBytes(4).toString('hex')}`;
  const lanes = opts.concurrency ?? env.TRACKING_ROUTE_JOB_CONCURRENCY;
  const max = opts.max ?? 500;
  let done = 0;
  const lane = async (i: number) => {
    while (done < max) {
      const job = await claimAndAnnounce(`${worker}:${i}`, opts.now ?? new Date());
      if (!job) return;
      await processJob(job, `${worker}:${i}`, opts.now ?? new Date());
      done++;
    }
  };
  await Promise.all(Array.from({ length: lanes }, (_, i) => lane(i)));
  return done;
}

/**
 * Restart recovery: readings stored just before a crash may not have opened their batch, and a session that ended during the crash may
 * have no SESSION_END batch. Both rules are idempotent (deterministic batch ids), so running this again creates nothing twice.
 */
export async function recoverRouteJobs(now = new Date()) {
  if (!routeJobsOn()) return { active: 0, ended: 0 };
  const active = await ProjectWorkSession.find({ endedAt: null }).select('_id').lean();
  await noteTrustedPoints(active.map((s) => String(s._id)));
  const recent = await ProjectWorkSession.find({ endedAt: { $gte: new Date(+now - 24 * 3600_000) } }).select('_id').lean();
  for (const s of recent) await onSessionEndedRoute(String(s._id));
  return { active: active.length, ended: recent.length };
}

export function startRouteJobs() {
  if (!env.projectLifecycle || !routeJobsOn()) return;
  const worker = `w_${crypto.randomBytes(4).toString('hex')}`;
  const run = () => void runRouteJobs({ worker }).catch((e) => console.error('route jobs failed', (e as Error)?.message));
  void recoverRouteJobs().then(run).catch((e) => console.error('route job recovery failed', (e as Error)?.message));
  const tick = setInterval(run, 30_000);
  const rec = setInterval(() => void recoverRouteJobs().catch(() => undefined), 10 * 60_000);
  tick.unref();
  rec.unref();
  return { tick, rec };
}
