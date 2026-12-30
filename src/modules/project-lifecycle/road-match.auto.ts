import { AppError } from '../../common/errors';
import { env } from '../../config/env';
import { ProjectWorkSession } from './lifecycle.model';
import { requestRoadMatch, verifyConfig } from './route-verify.service';
import { emitRouteMatch } from './tracking.bus';

/**
 * Automatic Google Roads match after a session ended (End, Complete & End, Force End, automatic End).
 *
 * - Durable: the queue is the session's own `autoRoadMatch` sub-document in MongoDB (survives restarts, shared by every instance).
 * - The End answer never waits: ending only writes `QUEUED`; the worker runs every minute.
 * - One lease at a time: a session is claimed with one conditional update (`nextAt <= now` -> PROCESSING, lease 5 min), so two instances
 *   or two ticks never run the same session together. A crashed worker's lease simply runs out.
 * - The match itself is the existing `requestRoadMatch` (moving readings only, split at gaps, <= 100 points + overlap, interpolate=true,
 *   graded runs, shared atomic daily budget `GOOGLE_ROADS_DAILY_REQUESTS`, records keyed by the input hash). Same input = the stored
 *   answer, no Google request and no budget. Late offline readings change the input hash, so the re-check makes a NEW record; the older
 *   usable record stays until then (never deleted here).
 * - Off unless `GOOGLE_ROADS_AUTO_MATCH=true` AND the Roads provider is configured (`GOOGLE_ROADS_MATCH` GOOGLE with a key, or MOCK).
 */

const LEASE_MS = 5 * 60_000;
const RECHECK_MS = 30 * 60_000; // late offline readings: look again while the session is young
const RECHECK_WINDOW_MS = 24 * 3_600_000;
const GIVE_UP_MS = 25 * 24 * 3_600_000; // RoadMatch records live 30 days
const MAX_ATTEMPTS = 5;
const BATCH = 3;

export const autoRoadMatchOn = () => env.GOOGLE_ROADS_AUTO_MATCH && ['READY', 'MOCK'].includes(verifyConfig().roads.status);

/** Called when a session ends (all four End kinds). Idempotent: an existing queue entry is never reset or duplicated. */
export async function queueAutoRoadMatch(sessionId: string, now = new Date()) {
  if (!autoRoadMatchOn()) return false;
  const s = (await ProjectWorkSession.findById(sessionId).select('endedAt endKind autoRoadMatch project').lean()) as { endedAt?: Date | null; endKind?: string | null; autoRoadMatch?: unknown; project?: unknown } | null;
  if (!s?.endedAt) return false;
  const r = await ProjectWorkSession.updateOne(
    { _id: sessionId, endedAt: { $ne: null }, autoRoadMatch: { $exists: false } },
    { $set: { autoRoadMatch: { state: 'QUEUED', trigger: s.endKind ?? 'END', queuedAt: now, nextAt: now, attempts: 0, requests: 0 } } },
  );
  if (r.modifiedCount === 1) emitRouteMatch({ projectId: String(s.project), sessionId, state: 'QUEUED', at: now });
  return r.modifiedCount === 1;
}

const nextUtcDay = (now: Date) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 5));

/** Decide the next state from one run (pure, tested). */
export function nextAfter(
  result: { status?: string; requests?: number; retry?: 'BUDGET' | 'TRANSIENT' | null } | { error: string },
  ctx: { attempts: number; endedAt: Date; now: Date },
): { state: string; nextAt: Date | null; lastStatus: string; lastError: string | null; attempts: number } {
  const { now, endedAt } = ctx;
  const young = +now - +endedAt < RECHECK_WINDOW_MS;
  const recheck = young ? new Date(+now + RECHECK_MS) : null;
  if ('error' in result) {
    if (result.error === 'NOT_ENOUGH_POINTS') return { state: 'NO_MOVEMENT', nextAt: recheck, lastStatus: 'NO_MOVEMENT', lastError: null, attempts: ctx.attempts };
    const attempts = ctx.attempts + 1;
    if (attempts >= MAX_ATTEMPTS) return { state: 'FAILED', nextAt: null, lastStatus: 'FAILED', lastError: result.error, attempts };
    return { state: 'RETRY_PENDING', nextAt: new Date(+now + 15 * 60_000 * 2 ** (attempts - 1)), lastStatus: 'FAILED', lastError: result.error, attempts };
  }
  const st = result.status ?? 'FAILED';
  // PARTIAL with recoverable failed segments: wait for the next UTC budget day, or back off for a passing service problem. The next run
  // re-sends ONLY those segments (route-verify.service retakes the same record).
  if (st === 'PARTIAL' && result.retry === 'BUDGET') {
    const at = nextUtcDay(now);
    return { state: 'BUDGET_DEFERRED', nextAt: +at - +endedAt < GIVE_UP_MS ? at : null, lastStatus: st, lastError: 'DAILY_BUDGET_REACHED', attempts: ctx.attempts };
  }
  if (st === 'PARTIAL' && result.retry === 'TRANSIENT') {
    const attempts = ctx.attempts + 1;
    if (attempts >= MAX_ATTEMPTS) return { state: 'PARTIAL', nextAt: null, lastStatus: st, lastError: 'SEGMENT_RETRIES_EXHAUSTED', attempts };
    return { state: 'RETRY_PENDING', nextAt: new Date(+now + 15 * 60_000 * 2 ** (attempts - 1)), lastStatus: st, lastError: 'SEGMENT_SERVICE_FAILED', attempts };
  }
  if (st === 'COMPLETED' || st === 'PARTIAL') return { state: st, nextAt: recheck, lastStatus: st, lastError: null, attempts: ctx.attempts };
  if (st === 'BUDGET_EXCEEDED') {
    const at = nextUtcDay(now);
    return { state: 'BUDGET_DEFERRED', nextAt: +at - +endedAt < GIVE_UP_MS ? at : null, lastStatus: st, lastError: 'DAILY_BUDGET_REACHED', attempts: ctx.attempts };
  }
  if (st === 'DISABLED' || st === 'CONFIGURATION_REQUIRED') return { state: 'DISABLED', nextAt: null, lastStatus: st, lastError: st, attempts: ctx.attempts };
  if (st === 'PROCESSING') return { state: 'QUEUED', nextAt: new Date(+now + 2 * 60_000), lastStatus: st, lastError: null, attempts: ctx.attempts }; // a manual run holds it
  return nextAfter({ error: st }, ctx);
}

/** One worker pass: claim up to BATCH due sessions and match them one after another. Returns how many ran. */
export async function runAutoRoadMatch(now = () => new Date()): Promise<number> {
  if (!autoRoadMatchOn()) return 0;
  let ran = 0;
  for (let i = 0; i < BATCH; i++) {
    const t = now();
    const s = (await ProjectWorkSession.findOneAndUpdate(
      { 'autoRoadMatch.nextAt': { $lte: t }, endedAt: { $ne: null } },
      { $set: { 'autoRoadMatch.state': 'PROCESSING', 'autoRoadMatch.nextAt': new Date(+t + LEASE_MS), 'autoRoadMatch.lastRunAt': t } },
      { sort: { 'autoRoadMatch.nextAt': 1 }, returnDocument: 'after' },
    ).lean()) as (Record<string, any> & { autoRoadMatch: { attempts?: number; requests?: number }; endedAt: Date }) | null;
    if (!s) break;
    emitRouteMatch({ projectId: String(s.project), sessionId: String(s._id), state: 'PROCESSING', at: t });
    let result: { status?: string; requests?: number; retry?: 'BUDGET' | 'TRANSIENT' | null } | { error: string };
    try {
      result = (await requestRoadMatch(null, s as never)) as { status?: string; requests?: number; retry?: 'BUDGET' | 'TRANSIENT' | null };
    } catch (e) {
      result = { error: e instanceof AppError ? e.code : 'SERVICE_FAILED' };
    }
    const n = nextAfter(result, { attempts: s.autoRoadMatch.attempts ?? 0, endedAt: s.endedAt, now: now() });
    const used = 'error' in result ? 0 : result.requests ?? 0;
    // Only the lease holder may write the outcome (a lease that ran out and was retaken by another worker is not overwritten).
    await ProjectWorkSession.updateOne(
      { _id: s._id, 'autoRoadMatch.state': 'PROCESSING', 'autoRoadMatch.lastRunAt': t },
      { $set: { 'autoRoadMatch.state': n.state, 'autoRoadMatch.nextAt': n.nextAt, 'autoRoadMatch.lastStatus': n.lastStatus, 'autoRoadMatch.lastError': n.lastError, 'autoRoadMatch.attempts': n.attempts }, $inc: { 'autoRoadMatch.requests': used } },
    );
    emitRouteMatch({ projectId: String(s.project), sessionId: String(s._id), state: n.state, at: now() });
    // Sanitised operational line: no coordinates, no person, no key.
    console.info(JSON.stringify({ evt: 'auto_road_match', state: n.state, status: n.lastStatus, requests: used, error: n.lastError }));
    ran++;
  }
  return ran;
}

export function startAutoRoadMatch() {
  if (!env.projectLifecycle || !env.GOOGLE_ROADS_AUTO_MATCH) return;
  const run = () => void runAutoRoadMatch().catch((e) => console.error('auto road match failed', (e as Error)?.message));
  const tick = setInterval(run, 60_000);
  tick.unref();
  return tick;
}
