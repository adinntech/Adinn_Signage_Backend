import { describe, expect, it } from 'vitest';
import { latestCutoff, sessionCutoff } from '../src/modules/project-lifecycle/automation.service';

// Pure date rules of the 21:30 IST automatic End (default SESSION_AUTO_END_TIME). No database.
const ist = (d: string, hm: string) => new Date(`${d}T${hm}:00+05:30`);

describe('sessionCutoff (missed-run recovery uses the session\'s own cutoff)', () => {
  it('a morning start belongs to the same day\'s 21:30', () => {
    expect(sessionCutoff(ist('2027-04-01', '07:52'))).toEqual({ date: '2027-04-01', cutoff: ist('2027-04-01', '21:30') });
  });
  it('21:29 belongs to the same day; exactly 21:30 and later belong to the next day', () => {
    expect(+sessionCutoff(ist('2027-04-01', '21:29')).cutoff).toBe(+ist('2027-04-01', '21:30'));
    expect(sessionCutoff(ist('2027-04-01', '21:30'))).toEqual({ date: '2027-04-02', cutoff: ist('2027-04-02', '21:30') });
    expect(sessionCutoff(ist('2027-04-01', '23:59'))).toEqual({ date: '2027-04-02', cutoff: ist('2027-04-02', '21:30') });
  });
  it('IST date differs from the UTC date (00:30 IST is the previous UTC day)', () => {
    const t = ist('2027-04-02', '00:30'); // 2027-04-01T19:00Z
    expect(t.toISOString().slice(0, 10)).toBe('2027-04-01');
    expect(sessionCutoff(t)).toEqual({ date: '2027-04-02', cutoff: ist('2027-04-02', '21:30') });
  });
  it('month and year rollover', () => {
    expect(sessionCutoff(ist('2027-12-31', '22:00'))).toEqual({ date: '2028-01-01', cutoff: ist('2028-01-01', '21:30') });
  });
  it('a session cutoff is never later than the run cutoff that selects it (startedAt < run cutoff)', () => {
    for (const [d, hm] of [['2027-04-01', '09:00'], ['2027-04-01', '21:29'], ['2027-03-30', '22:00']] as const) {
      const start = ist(d, hm);
      const run = latestCutoff(ist('2027-04-02', '08:00')).cutoff; // 2027-04-01 21:30
      if (+start < +run) expect(+sessionCutoff(start).cutoff).toBeLessThanOrEqual(+run);
    }
  });
});

describe('latestCutoff', () => {
  it('9:29 PM still points at yesterday; 9:30 PM points at today', () => {
    expect(latestCutoff(ist('2027-04-01', '21:29')).date).toBe('2027-03-31');
    expect(latestCutoff(ist('2027-04-01', '21:30')).date).toBe('2027-04-01');
  });
  it('after midnight IST the latest cutoff is the previous evening', () => {
    expect(latestCutoff(ist('2027-04-02', '00:22'))).toEqual({ date: '2027-04-01', cutoff: ist('2027-04-01', '21:30') });
  });
});
