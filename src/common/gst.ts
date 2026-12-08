// Pure GSTIN checks (no database, no network): shared by the recce phone flow and the shop import / add / edit.

const GST_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
/** The check character (15th) a GSTIN must end with, worked out from its first 14 characters (null when they are not letters / digits). */
export function gstCheckChar(first14: string): string | null {
  if (first14.length < 14) return null;
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const v = GST_CHARS.indexOf(first14[i]!);
    if (v < 0) return null;
    const p = v * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(p / 36) + (p % 36);
  }
  return GST_CHARS[(36 - (sum % 36)) % 36]!;
}
/** Complete GSTIN: published format and the right check character. (Registration is a separate portal check.) */
export const isValidGstin = (n: string) => /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(n) && gstCheckChar(n) === n[14];

/** What the 4th letter of a PAN (the 6th character of a GSTIN) says about who holds it. */
const PAN_HOLDERS: Record<string, string> = { P: 'Individual / proprietor', C: 'Company', F: 'Firm / partnership (LLP)', H: 'Hindu Undivided Family', A: 'Association of Persons', B: 'Body of Individuals', G: 'Government', J: 'Artificial juridical person', L: 'Local authority', T: 'Trust' };

/** State / UT codes (first two digits of a GSTIN). */
export const GST_STATES: Record<string, string> = {
  '01': 'Jammu & Kashmir', '02': 'Himachal Pradesh', '03': 'Punjab', '04': 'Chandigarh', '05': 'Uttarakhand', '06': 'Haryana', '07': 'Delhi', '08': 'Rajasthan',
  '09': 'Uttar Pradesh', '10': 'Bihar', '11': 'Sikkim', '12': 'Arunachal Pradesh', '13': 'Nagaland', '14': 'Manipur', '15': 'Mizoram', '16': 'Tripura',
  '17': 'Meghalaya', '18': 'Assam', '19': 'West Bengal', '20': 'Jharkhand', '21': 'Odisha', '22': 'Chhattisgarh', '23': 'Madhya Pradesh', '24': 'Gujarat',
  '26': 'Dadra & Nagar Haveli and Daman & Diu', '27': 'Maharashtra', '29': 'Karnataka', '30': 'Goa', '31': 'Lakshadweep', '32': 'Kerala', '33': 'Tamil Nadu',
  '34': 'Puducherry', '35': 'Andaman & Nicobar Islands', '36': 'Telangana', '37': 'Andhra Pradesh', '38': 'Ladakh',
};

/** What a well-formed GSTIN already tells without any lookup: its state, the holder's PAN and the kind of holder. Call it only for a valid number. */
export function decodeGstin(gstin: string) {
  const code = gstin.slice(0, 2);
  const pan = gstin.slice(2, 12);
  return { stateCode: code, stateName: GST_STATES[code] ?? null, pan, businessType: PAN_HOLDERS[pan[3]!] ?? null };
}
