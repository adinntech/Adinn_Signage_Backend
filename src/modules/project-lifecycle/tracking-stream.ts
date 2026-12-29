import { Types } from 'mongoose';
import { TrackingStream } from './tracking-evidence.model';

/*
 * Phase 4: upload-stream sequence bookkeeping. The phone numbers every record of its encrypted local queue (`seq`, monotonic inside
 * one `streamId`). The server keeps the sequence numbers it has received as merged [from, to] ranges and reports the holes. A hole is
 * a record the phone made and the server has not (yet) received: still waiting on the phone, lost, or refused. Never coordinates.
 */

export type Range = [number, number];

/** Merges sequence numbers into sorted, non-overlapping, inclusive ranges (adjacent ranges joined). */
export function mergeRanges(ranges: Range[], seqs: number[] = []): Range[] {
  const all: Range[] = [...ranges.map((r) => [r[0], r[1]] as Range), ...seqs.map((n) => [n, n] as Range)]
    .filter((r) => Number.isInteger(r[0]) && Number.isInteger(r[1]) && r[0] >= 1 && r[1] >= r[0])
    .sort((a, b) => a[0] - b[0]);
  const out: Range[] = [];
  for (const r of all) {
    const last = out[out.length - 1];
    if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1]);
    else out.push([r[0], r[1]]);
  }
  return out;
}

/** Holes below `highest` (inclusive). The first record of a stream is seq 1. Bounded: at most `limit` ranges are listed. */
export function missingRanges(received: Range[], highest: number, limit = 50): { ranges: Range[]; count: number } {
  const merged = mergeRanges(received);
  const ranges: Range[] = [];
  let count = 0;
  let next = 1;
  for (const [a, b] of merged) {
    if (a > highest) break;
    if (a > next) { count += a - next; if (ranges.length < limit) ranges.push([next, a - 1]); }
    next = Math.max(next, b + 1);
  }
  if (highest >= next) { count += highest - next + 1; if (ranges.length < limit) ranges.push([next, highest]); }
  return { ranges, count };
}

/** Too many separate ranges would mean a broken phone counter: the stored list is capped (the oldest holes are folded in). */
const MAX_RANGES = 500;

/**
 * Records the sequence numbers of one upload. Concurrent uploads of the same stream are serialised by a compare-and-set on the stored
 * range list (retried a few times); a lost race never removes a number another upload stored.
 */
export async function noteStream(input: { userId: string; deviceId?: string | null; streamId: string; seqs: number[]; report?: { highestSeq?: number; pending?: number } | null; sessionIds: Types.ObjectId[]; now: Date }) {
  const user = new Types.ObjectId(input.userId);
  for (let attempt = 0; attempt < 5; attempt++) {
    const cur = await TrackingStream.findOne({ user, streamId: input.streamId }).lean();
    if (!cur) {
      try {
        await TrackingStream.create({
          user, deviceId: input.deviceId ?? null, streamId: input.streamId, ranges: mergeRanges([], input.seqs),
          highestReported: Math.max(input.report?.highestSeq ?? 0, ...input.seqs, 0), pendingReported: input.report?.pending ?? null,
          reportedAt: input.report ? input.now : null, sessions: input.sessionIds, firstSeenAt: input.now, lastSeenAt: input.now,
        });
        return;
      } catch (e) {
        if ((e as { code?: number }).code === 11000) continue; // another upload created it first
        throw e;
      }
    }
    let ranges = mergeRanges(cur.ranges as unknown as Range[], input.seqs);
    if (ranges.length > MAX_RANGES) ranges = [[ranges[0]![0], ranges[ranges.length - MAX_RANGES]![1]], ...ranges.slice(ranges.length - MAX_RANGES + 1)];
    const highest = Math.max(cur.highestReported ?? 0, input.report?.highestSeq ?? 0, ...input.seqs, 0);
    const set: Record<string, unknown> = { ranges, highestReported: highest, lastSeenAt: input.now };
    if (input.report) { set.pendingReported = input.report.pending ?? null; set.reportedAt = input.now; }
    const r = await TrackingStream.updateOne(
      { _id: cur._id, ranges: cur.ranges },
      { $set: set, ...(input.sessionIds.length ? { $addToSet: { sessions: { $each: input.sessionIds } } } : {}) },
    );
    if (r.matchedCount) return;
  }
  // Five lost races in a row: give up quietly. The numbers are only bookkeeping; the readings themselves are already stored.
}

/** Stream health of a session, for the office: holes, pending count the phone last reported, highest sequence. */
export async function streamsOfSession(sessionId: Types.ObjectId | string) {
  const list = await TrackingStream.find({ sessions: new Types.ObjectId(String(sessionId)) }).select('streamId deviceId ranges highestReported pendingReported reportedAt lastSeenAt').lean();
  return list.map((s) => {
    const miss = missingRanges(s.ranges as unknown as Range[], s.highestReported ?? 0);
    const received = mergeRanges(s.ranges as unknown as Range[]).reduce((n, [a, b]) => n + b - a + 1, 0);
    return { streamId: s.streamId, received, highestReported: s.highestReported ?? 0, missing: miss.count, missingRanges: miss.ranges, pendingReported: s.pendingReported ?? null, reportedAt: s.reportedAt ?? null, lastSeenAt: s.lastSeenAt };
  });
}
