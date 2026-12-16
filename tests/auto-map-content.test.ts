import { describe, expect, it } from 'vitest';
import { autoMap, refineByContent } from '../src/modules/sites/site.fields';

describe('auto map by column values', () => {
  const headers = ['Dealer Name', 'Old Dist', 'Address', 'Contact'];
  const rows = [
    { 'Dealer Name': 'PALANIVEL CEMENT WORKS', 'Old Dist': 'Ariyalur', Address: '2/2-1, North St, Ariyalur', Contact: '9865373264' },
    { 'Dealer Name': 'Kumaran Agencies', 'Old Dist': 'Ariyalur', Address: '309 Main road', Contact: '8939181174' },
    { 'Dealer Name': 'Sri Ambals blue metals', 'Old Dist': 'Perambalur', Address: 'Nambukurichi', Contact: '9843807977' },
  ];
  it('maps Old Dist to district and Contact to mobile', () => {
    const m = refineByContent(autoMap(headers), headers, rows);
    expect(m['Old Dist']).toBe('district');
    expect(m.Contact).toBe('mobile');
    expect(m['Dealer Name']).toBe('dealerName');
  });
  it('finds the district column even with an odd header', () => {
    const h = ['Dealer Name', 'Zone X', 'Address'];
    const m = refineByContent(autoMap(h), h, rows.map((r) => ({ 'Dealer Name': r['Dealer Name'], 'Zone X': r['Old Dist'], Address: r.Address })));
    expect(m['Zone X']).toBe('district');
  });
});
