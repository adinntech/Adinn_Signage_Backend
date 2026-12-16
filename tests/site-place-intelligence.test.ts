import { describe, expect, it } from 'vitest';
import { autoMap, dupKeysOf, normalise, refineByContent, type MappableField } from '../src/modules/sites/site.fields';
import { isFindable } from '../src/modules/sites/site.ready';
import { districtIn, looksLikeAddress, pincodeIn, readDistrict, townOf } from '../src/modules/sites/site.place';

// The sheet the client sent: the whole written address sits in the "LOCATION" column, there is no District / Pincode column,
// the district is only inside the address (sometimes the old way or misspelt).
const HEADERS = ['S.NO', 'CLINET NAME', 'DEALER NAME', 'LOCATION', 'RECCE DATE'];
const ROWS: Record<string, string>[] = [
  { 'S.NO': '1', 'CLINET NAME': 'SANGEETHA MOBILES', 'DEALER NAME': 'SANGEETHA MOBILES', LOCATION: '9, Rajalakshmi Complex Bhavani, near New Bus Stand,\nErode, Tamil Nadu 638301', 'RECCE DATE': '08.12.2026' },
  { 'S.NO': '2', 'CLINET NAME': 'ICICI BANK', 'DEALER NAME': 'ICICI', LOCATION: '2/308, Durga Nagar,\nSiruvani Main Road, Kalampalayam,', 'RECCE DATE': '09.12.2026' },
  { 'S.NO': '3', 'CLINET NAME': 'ICICI BANK', 'DEALER NAME': 'ICICI', LOCATION: '31 & 32 DESHABANDHU STREET, RAMNAGAR COIMBATORE - 641009', 'RECCE DATE': '09.12.2026' },
  { 'S.NO': '4', 'CLINET NAME': 'SHYAM STEEL', 'DEALER NAME': 'KANDHAN STEEL', LOCATION: '374/1C AVINASI MAIN ROAD, NEAR PALANGARAI BYE PASS ROUNDANA, AVINASI', 'RECCE DATE': '10.12.2026' },
  { 'S.NO': '5', 'CLINET NAME': 'PUPA', 'DEALER NAME': 'SIVA TILES', LOCATION: '5/282, VASAVI RICE MILL COMPOUND, UDUMALAI ROAD, KOMARALINGAM, MADATHU KULAM - TIRUPUR', 'RECCE DATE': '10.12.2026' },
  { 'S.NO': '6', 'CLINET NAME': 'SHYAM STEEL', 'DEALER NAME': 'VELUMANI & SONS', LOCATION: '10 NALLI GOUNDAN NAGAR, NALLUR EAST, OPP TO KVB BANK, KANKEYAM MAIN ROAD, TIRUPUR', 'RECCE DATE': '10.12.2026' },
  { 'S.NO': '7', 'CLINET NAME': 'SHYAM STEEL', 'DEALER NAME': 'VELU CEMENT', LOCATION: '165/9 ATTUR ROAD, PERMBALUR', 'RECCE DATE': '12.12.2026' },
  { 'S.NO': '8', 'CLINET NAME': 'AGNI', 'DEALER NAME': 'SRI KRISHNA TRRADERS', LOCATION: 'MUSIRI ROAD, THOORAIYUR , TRICHJY', 'RECCE DATE': '12.12.2026' },
  { 'S.NO': '9', 'CLINET NAME': 'AGNI', 'DEALER NAME': 'MARUTHI TRADERS', LOCATION: 'MAIROAD, VARICHETTI PALAYAM- 621012', 'RECCE DATE': '12.12.2026' },
];

/** What the extract does for one row: apply the column mapping, then normalise. */
function extract(mapping: Record<string, string>, row: Record<string, string>) {
  const out: Partial<Record<MappableField, string>> = {};
  for (const [h, t] of Object.entries(mapping)) if (t !== 'extra' && t !== 'ignore') out[t as MappableField] = row[h] ?? '';
  return normalise(out as never, { scenario: 'MEASUREMENT_REQUIRED' });
}

describe('client sheet with the full address in the LOCATION column', () => {
  const mapping = refineByContent(autoMap(HEADERS), HEADERS, ROWS);
  const shops = ROWS.map((r) => extract(mapping, r));

  it('maps LOCATION to Address Line 1 by itself', () => {
    expect(mapping).toEqual({ 'S.NO': 'extra', 'CLINET NAME': 'extra', 'DEALER NAME': 'dealerName', LOCATION: 'address1', 'RECCE DATE': 'extra' });
  });

  it('every shop has an address, so none is stuck as "address missing" and every one can be verified', () => {
    for (const n of shops) {
      expect(n.errors).toEqual([]);
      expect(n.warnings.map((w) => w.code)).not.toContain('MISSING_ADDRESS');
      expect(isFindable(n.value)).toBe(true);
    }
    expect(shops[0]!.value.address1).toBe('9, Rajalakshmi Complex Bhavani, near New Bus Stand, Erode, Tamil Nadu 638301');
  });

  it('reads the pincode written in the address', () => {
    expect(shops.map((n) => n.value.pincode)).toEqual(['638301', undefined, '641009', undefined, undefined, undefined, undefined, undefined, '621012']);
  });

  it('finds the district in the address, also the old way and with spelling mistakes (TRICHJY, PERMBALUR), written the way the sheet writes it', () => {
    expect(shops.map((n) => n.value.district)).toEqual(['Erode', undefined, 'Coimbatore', undefined, 'Tirupur', 'Tirupur', 'Perambalur', 'Trichy', undefined]);
  });

  it('takes the town the address ends in as the area', () => {
    expect(shops.map((n) => n.value.location)).toEqual(['Bhavani', 'Kalampalayam', 'Ramnagar', 'Avinasi', 'Madathu Kulam', 'Nallur East', 'Perambalur', 'Thooraiyur', 'Varichetti Palayam']);
  });

  it('the two ICICI shops stay two shops (different areas), nothing is dropped as a duplicate', () => {
    const a = new Set(dupKeysOf(shops[1]!.value));
    expect(dupKeysOf(shops[2]!.value).some((k) => a.has(k))).toBe(false);
  });

  it('is the same on a second pass (rows are normalised again at commit)', () => {
    for (const n of shops) {
      const again = normalise(n.value as never, { scenario: 'MEASUREMENT_REQUIRED' });
      expect(again.value).toEqual(n.value);
    }
  });

  it('the same rows without the intelligence were the problem: LOCATION alone is not an address', () => {
    // Mapped by hand the old way (Location / Area): no address, no district -> the shop cannot be found on the map or verified.
    const old = normalise({ dealerName: 'ICICI', location: 'x' }, { scenario: 'MEASUREMENT_REQUIRED' });
    expect(isFindable(old.value)).toBe(false);
  });
});

describe('districts: old names, spelling mistakes', () => {
  it.each([
    // typed, shown as (the closest known way to write it), official name
    ['Trichy', 'Trichy', 'Tiruchirappalli'], ['TRICHJY', 'Trichy', 'Tiruchirappalli'], ['Tiruchirappalli', 'Tiruchirappalli', 'Tiruchirappalli'], ['Trichy Dt.', 'Trichy', 'Tiruchirappalli'], ['Old: Trichy', 'Trichy', 'Tiruchirappalli'],
    ['Madurai', 'Madurai', 'Madurai'], ['Madhurai', 'Madurai', 'Madurai'], ['Maduari', 'Madurai', 'Madurai'], ['MADURAI DISTRICT', 'Madurai', 'Madurai'],
    ['Tuticorin', 'Tuticorin', 'Thoothukudi'], ['Thoothukkudi', 'Thoothukkudi', 'Thoothukudi'], ['Tanjore', 'Tanjore', 'Thanjavur'], ['Nellai', 'Nellai', 'Tirunelveli'], ['Thirunelveli', 'Thirunelveli', 'Tirunelveli'],
    ['Tirupur', 'Tirupur', 'Tiruppur'], ['Thirupur', 'Tirupur', 'Tiruppur'], ['Villupuram', 'Villupuram', 'Viluppuram'], ['Kanchipuram', 'Kanchipuram', 'Kancheepuram'], ['Kanniyakumari', 'Kanniyakumari', 'Kanyakumari'],
    ['Permbalur', 'Perambalur', 'Perambalur'], ['The Nilgiris', 'The Nilgiris', 'Nilgiris'], ['Pondicherry', 'Pondicherry', 'Puducherry'],
  ])('%s -> shown as %s, official %s', (typed, shown, official) => {
    expect(readDistrict(typed)).toMatchObject({ spelling: shown, official });
  });

  it('a name written the usual way is "exact" (left as typed); a mistake or extra words is not (put right)', () => {
    for (const v of ['Trichy', 'TRICHY', 'Madurai', 'KANYAKUMARI', 'Tirupur']) expect(readDistrict(v)!.exact, v).toBe(true);
    for (const v of ['TRICHJY', 'Madhurai', 'Trichy Dt.', 'Thirupur', 'Permbalur']) expect(readDistrict(v)!.exact, v).toBe(false);
  });

  it.each(['Madurai Road', 'Madurai / Theni', 'Anna Nagar', 'Salam', 'Othakadai', '', 'Tiruvara'])('"%s" is not one district, so the typed value is kept', (v) => expect(readDistrict(v)).toBeUndefined());

  it('does not mix up two districts that differ by one letter', () => {
    expect(readDistrict('Thiruvarur')?.official).toBe('Tiruvarur');
    expect(readDistrict('Tiruvallur')?.official).toBe('Tiruvallur');
    expect(districtIn('Main Road, Tiruvaiur')).toBeUndefined();
  });

  it('the last district named in an address wins, and a street named after a district is not the place', () => {
    expect(districtIn('12, Tirupur Road, Avinashi, Coimbatore')).toBe('Coimbatore');
    expect(districtIn('4, Madurai Main Road, Vadipatti')).toBe('Madurai');
    expect(districtIn('14, Salem Bus Stand, Ammapet, Salem - 636003')).toBe('Salem');
    expect(districtIn('Bhavani, Kalampalayam')).toBeUndefined();
  });
});

describe('pincode, town, address detection', () => {
  it('pincode', () => {
    expect(pincodeIn('Erode, Tamil Nadu 638301')).toBe('638301');
    expect(pincodeIn('PALAYAM- 621012')).toBe('621012');
    expect(pincodeIn('Coimbatore 641 009')).toBe('641009');
    expect(pincodeIn('Call 9876543210')).toBeUndefined();
    expect(pincodeIn('No 1234567')).toBeUndefined();
  });
  it('town', () => {
    expect(townOf('277/1B, Service Road, Thovarankurichi, Tiruchirappalli-621314')).toBe('Thovarankurichi');
    expect(townOf('12 Main Road, Vadipatti, Madurai')).toBe('Vadipatti');
    expect(townOf('2/2-1, North St, Ariyalur')).toBe('Ariyalur');
    expect(townOf('')).toBeUndefined();
  });
  it('a short area name is not an address, a written address is', () => {
    for (const v of ['Madurai', 'Othakadai', 'Anna Nagar, Madurai', 'K.K. Nagar']) expect(looksLikeAddress(v)).toBe(false);
    for (const v of ['165/9 ATTUR ROAD, PERMBALUR', 'MAIROAD, VARICHETTI PALAYAM- 621012', '31 & 32 DESHABANDHU STREET, RAMNAGAR COIMBATORE - 641009']) expect(looksLikeAddress(v)).toBe(true);
  });
});

describe('sheets that already have their own columns are left alone', () => {
  it('a real Address column is never replaced by the Location column', () => {
    const h = ['Dealer Name', 'Address', 'Location'];
    const rows = [{ 'Dealer Name': 'A', Address: '1, Main Road, Melur', Location: '165/9 ATTUR ROAD, PERMBALUR' }];
    const m = refineByContent(autoMap(h), h, rows);
    expect(m.Address).toBe('address1');
    expect(m.Location).toBe('location');
  });
  it('a short Location column stays Location / Area', () => {
    const h = ['Dealer Name', 'Location'];
    const rows = [{ 'Dealer Name': 'A', Location: 'Othakadai' }, { 'Dealer Name': 'B', Location: 'Melur' }];
    expect(refineByContent(autoMap(h), h, rows).Location).toBe('location');
  });
  it('a district written the usual way stays as typed, a spelling mistake is put right, an unknown place is kept', () => {
    const district = (d: string) => normalise({ dealerName: 'A', district: d, address1: '1 Main Road' }, { scenario: 'MEASUREMENT_REQUIRED' }).value.district;
    expect(district('Trichy')).toBe('Trichy');
    expect(district('KANYAKUMARI')).toBe('KANYAKUMARI');
    expect(district('Trichjy')).toBe('Trichy');
    expect(district('Madhurai')).toBe('Madurai');
    expect(district('Some Place')).toBe('Some Place');
  });
  it('a typed pincode and a typed area win over what the address says', () => {
    const n = normalise({ dealerName: 'A', address1: '1 Main Road, Erode 638301', pincode: '638001', location: 'Bhavani', district: 'Erode' }, { scenario: 'MEASUREMENT_REQUIRED' });
    expect(n.value).toMatchObject({ pincode: '638001', location: 'Bhavani', district: 'Erode' });
  });
});
