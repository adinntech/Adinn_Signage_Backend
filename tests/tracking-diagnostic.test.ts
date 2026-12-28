import { describe, expect, it } from 'vitest';
import { analyseSession, assertReadOnlyPipeline, cadenceOf, classify, hasWritePrivileges, makeAnonymiser, readOnlyDb, runDiagnostic, summarise, type FixRow, type RawCollection } from '../scripts/lib/tracking-diagnostic';

// Synthetic fixtures only. No database, no production data.
const T0 = Date.UTC(2026, 11, 20, 4, 0);
let n = 0;
const fix = (sec: number, o: Partial<FixRow> = {}): FixRow => ({ eventId: `e${n++}`, capturedAt: new Date(T0 + sec * 1000), receivedAt: new Date(T0 + sec * 1000 + 5000), source: 'PERIODIC', captureReason: 'SCHEDULED', captureMode: 'MOTION', accuracy: 12, coordOk: true, verification: 'ACCEPTED', ...o });
const anon = makeAnonymiser('test-salt');
const session = (o: object = {}) => ({ id: 'a'.repeat(24), user: 'b'.repeat(24), startedAt: new Date(T0), endedAt: new Date(T0 + 3600_000), trackingConfigVersion: 2, captureMode: 'MOTION', grantCaptureMode: 'MOTION', ...o });

describe('tracking diagnostic', () => {
  it('classifies STAY_UPDATE as its own class, not moving', () => {
    expect(classify({ source: 'PERIODIC', captureReason: 'STAY_UPDATE' })).toBe('STAY_UPDATE');
    expect(classify({ source: 'PERIODIC', captureReason: 'SCHEDULED' })).toBe('MOVING_PERIODIC');
    expect(classify({ source: 'ON_DEMAND', captureReason: null })).toBe('ON_DEMAND');
    expect(classify({ source: 'START' })).toBe('START');
  });

  it('detects a 30 s cadence from timestamps', () => {
    const r = analyseSession(session(), Array.from({ length: 40 }, (_, i) => fix(i * 30)), anon);
    expect(r.cadence).toBe('MOTION_30S');
    expect(r.moving.medianS).toBe(30);
    expect(r.issues).not.toContain('MOVING_CADENCE_IS_10_MIN');
  });

  it('detects a 10 min cadence and flags a MOTION grant that still produced it', () => {
    const r = analyseSession(session(), Array.from({ length: 7 }, (_, i) => fix(i * 600, { captureMode: 'INTERVAL' })), anon);
    expect(r.cadence).toBe('INTERVAL_10MIN');
    expect(r.issues).toContain('GRANT_MOTION_BUT_CADENCE_10_MIN');
  });

  it('does not mistake 10-minute STAY_UPDATE for moving cadence, and flags it in route input', () => {
    const moving = Array.from({ length: 20 }, (_, i) => fix(i * 30));
    const stays = Array.from({ length: 4 }, (_, i) => fix(1200 + i * 600, { captureReason: 'STAY_UPDATE' }));
    const r = analyseSession(session(), [...moving, ...stays], anon);
    expect(r.cadence).toBe('MOTION_30S');
    expect(r.byClass.STAY_UPDATE).toBe(4);
    expect(r.stayUpdate.medianS).toBe(600);
    expect(r.issues).not.toContain('MOVING_CADENCE_IS_10_MIN');
  });

  it('reports gaps over 30 min, duplicates, invalid coordinates and out-of-order arrival', () => {
    const a = fix(0), b = fix(30), c = fix(30 + 2400);
    const dup = { ...b };
    const bad = fix(60, { coordOk: false });
    const late = fix(10, { receivedAt: new Date(T0 + 9_000_000) });
    const r = analyseSession(session(), [a, b, c, dup, bad, late], anon);
    expect(r.moving.gapsOver30m).toBe(1);
    expect(r.quality.duplicateEventIds).toBe(1);
    expect(r.quality.invalidCoords).toBe(1);
    expect(r.upload.outOfOrderArrivals).toBeGreaterThan(0);
  });

  it('anonymises references and never emits coordinates or raw ids', () => {
    const r = analyseSession(session(), [fix(0), fix(30)], anon);
    const text = JSON.stringify(r);
    expect(r.session).toMatch(/^S-[0-9a-f]{8}$/);
    expect(r.user).toMatch(/^U-[0-9a-f]{8}$/);
    expect(text).not.toContain('a'.repeat(24));
    expect(text).not.toMatch(/"(lat|lng|latitude|longitude)"/);
  });

  it('treats a session with no version as v1 and flags v2 without a MOTION grant', () => {
    expect(analyseSession(session({ trackingConfigVersion: null }), [fix(0)], anon).trackingConfigVersion).toBe(1);
    expect(analyseSession(session({ grantCaptureMode: 'INTERVAL' }), [fix(0)], anon).issues).toContain('V2_WITHOUT_MOTION_GRANT');
  });

  it('cadence verdict needs enough points', () => {
    expect(cadenceOf(30, 2)).toBe('TOO_FEW_POINTS');
    expect(cadenceOf(200, 10)).toBe('MIXED');
  });

  it('summarises many sessions', () => {
    const s = summarise([analyseSession(session(), Array.from({ length: 10 }, (_, i) => fix(i * 30)), anon)]);
    expect(s.sessions).toBe(1);
    expect(s.byConfigVersion).toEqual({ v2: 1 });
  });
});

describe('read-only guard', () => {
  it('refuses write stages anywhere in a pipeline', () => {
    expect(() => assertReadOnlyPipeline([{ $match: {} }, { $out: 'x' }])).toThrow();
    expect(() => assertReadOnlyPipeline([{ $lookup: { from: 'a', pipeline: [{ $merge: { into: 'b' } }], as: 'z' } }])).toThrow();
    expect(() => assertReadOnlyPipeline([{ $match: { a: 1 } }, { $group: { _id: '$x' } }])).not.toThrow();
  });
  it('detects write privileges', () => {
    expect(hasWritePrivileges([{ actions: ['find', 'listCollections'] }])).toBe(false);
    expect(hasWritePrivileges([{ actions: ['find', 'update'] }])).toBe(true);
  });
  it('exposes no write methods and only allow-listed collections', async () => {
    const calls: string[] = [];
    const raw = { collection: (name: string): RawCollection => ({ find: () => { calls.push(`find:${name}`); return { toArray: async () => [] }; }, aggregate: () => { calls.push(`agg:${name}`); return { toArray: async () => [] }; } }) };
    const db = readOnlyDb(raw);
    expect(Object.keys(db).sort()).toEqual(['aggregate', 'find']);
    await db.find('locationfixes', {});
    expect(() => db.find('users', {})).toThrow();
    expect(() => db.aggregate('users', [])).toThrow();
    expect(calls).toEqual(['find:locationfixes']);
  });
});

describe('runDiagnostic with a fake read-only database', () => {
  it('joins sessions, fixes and heartbeats, outputs only aggregates', async () => {
    const sid = 'c'.repeat(24);
    const fixes = Array.from({ length: 12 }, (_, i) => ({ ...fix(i * 600, { captureMode: 'INTERVAL' }), sessions: [sid] }));
    const fake = {
      collection: (name: string): RawCollection => ({
        find: () => ({ toArray: async () => [] }),
        aggregate: () => ({ toArray: async () => (name === 'projectworksessions' ? [{ _id: sid, assignee: 'd'.repeat(24), startedAt: new Date(T0), endedAt: new Date(T0 + 7200_000), trackingConfigVersion: null, tracking: { grantCaptureMode: 'INTERVAL' } }] : name === 'locationfixes' ? fixes : [{ _id: sid, n: 3 }]) }),
      }),
    };
    const out = await runDiagnostic(readOnlyDb(fake), { from: new Date(T0), to: new Date(T0 + 86_400_000), salt: 's' }, (x) => x);
    expect(out.summary.byCadence).toEqual({ INTERVAL_10MIN: 1 });
    expect(out.sessions[0]!.heartbeats).toBe(3);
    expect(JSON.stringify(out)).not.toContain(sid);
  });
});
