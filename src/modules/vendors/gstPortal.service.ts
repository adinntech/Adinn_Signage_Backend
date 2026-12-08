import mongoose from 'mongoose';
import { env } from '../../config/env';
import { GstDetail } from './gstDetail.model';
import { decodeGstin, isValidGstin } from '../../common/gst';

/** What the GST lookup returns for one GST number (the names the CRM uses, not the provider's). */
export interface GstDetails {
  gstin: string;
  legalName: string | null;
  tradeName: string | null;
  /** "Active", "Cancelled", "Suspended"... as the provider reports it. */
  status: string | null;
  constitution: string | null;
  taxpayerType: string | null;
  registrationDate: string | null;
  state: string | null;
  pan: string | null;
  address: string | null;
  district: string | null;
  pincode: string | null;
  natureOfBusiness: string[];
}
export type GstLookup =
  | { available: false; reason: 'NOT_CONFIGURED' }
  | { available: true; details: GstDetails; error: null; local?: boolean }
  | { available: true; details: null; error: string };

const TIMEOUT_MS = 10_000;
/** A number is asked once a day at most: every lookup costs a credit, and the form checks the number again as it is edited. */
const CACHE_MS = 24 * 3600_000;
const CACHE_MAX = 500;
const cache = new Map<string, { at: number; details: GstDetails }>();
export const clearGstCache = () => cache.clear();

/** The registration kept in the company's own records (collection gstdetails), or null. Never throws and never waits for a database that is not connected. */
async function ownGstRecord(gstin: string): Promise<GstDetails | null> {
  if (mongoose.connection.readyState !== 1) return null;
  try {
    const r = await GstDetail.findOne({ gst_number: gstin }).lean();
    if (!r) return null;
    return {
      gstin, legalName: text(r.business_name), tradeName: null, status: text(r.status), constitution: text(r.business_entity_type), taxpayerType: text(r.business_registration_type),
      registrationDate: r.business_registration_date ? r.business_registration_date.toISOString().slice(0, 10) : null, state: STATE_NAMES[gstin.slice(0, 2)] ?? null,
      pan: text(r.business_pan), address: text(r.business_address), district: null, pincode: null, natureOfBusiness: r.nature_of_business ? [r.nature_of_business] : [],
    };
  } catch {
    return null;
  }
}
/** GST state / UT codes (first two digits of a GSTIN). */
const STATE_NAMES: Record<string, string> = {
  '01': 'Jammu & Kashmir', '02': 'Himachal Pradesh', '03': 'Punjab', '04': 'Chandigarh', '05': 'Uttarakhand', '06': 'Haryana', '07': 'Delhi', '08': 'Rajasthan',
  '09': 'Uttar Pradesh', '10': 'Bihar', '11': 'Sikkim', '12': 'Arunachal Pradesh', '13': 'Nagaland', '14': 'Manipur', '15': 'Mizoram', '16': 'Tripura',
  '17': 'Meghalaya', '18': 'Assam', '19': 'West Bengal', '20': 'Jharkhand', '21': 'Odisha', '22': 'Chhattisgarh', '23': 'Madhya Pradesh', '24': 'Gujarat',
  '26': 'Dadra & Nagar Haveli and Daman & Diu', '27': 'Maharashtra', '29': 'Karnataka', '30': 'Goa', '31': 'Lakshadweep', '32': 'Kerala', '33': 'Tamil Nadu',
  '34': 'Puducherry', '35': 'Andaman & Nicobar Islands', '36': 'Telangana', '37': 'Andhra Pradesh', '38': 'Ladakh',
};

const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);

/**
 * What the recce phone shows and prints for a typed GST number. `state`: VERIFIED (portal found it and it is Active),
 * INACTIVE (found, but Cancelled / Suspended...), NOT_FOUND, UNAVAILABLE (lookup off, down or out of credits: the
 * number-only format check still passed). Never throws; never blocks the recce.
 */
export type GstCheck = {
  gstin: string;
  state: 'VERIFIED' | 'INACTIVE' | 'NOT_FOUND' | 'UNAVAILABLE';
  legalName: string | null;
  tradeName: string | null;
  status: string | null;
  stateName: string | null;
  message: string | null;
  checkedAt: string;
  /** More of what is known about the registration (null when the source did not say). */
  pan?: string | null;
  address?: string | null;
  entityType?: string | null;
  registrationDate?: string | null;
  /** Where the answer came from: the company's own GST records, or the paid GST provider. */
  source?: 'LOCAL' | 'PORTAL';
};

export async function checkGstForField(gstin: string): Promise<GstCheck> {
  // What the number itself says (state, PAN, holder type): shown even when no source knows the company.
  const k = decodeGstin(gstin);
  const base = { gstin, legalName: null, tradeName: null, status: null, stateName: k.stateName ? `${k.stateName} (${k.stateCode})` : null, pan: k.pan, entityType: k.businessType, checkedAt: new Date().toISOString() };
  const r = await lookupGst(gstin);
  if (!r.available) return { ...base, state: 'UNAVAILABLE', message: 'GST lookup is not set up on the server.' };
  if (!r.details) return { ...base, state: /not found/i.test(r.error) ? 'NOT_FOUND' : 'UNAVAILABLE', message: r.error };
  const d = r.details;
  const active = (d.status ?? '').trim().toLowerCase() === 'active';
  return {
    ...base, state: active ? 'VERIFIED' : 'INACTIVE', legalName: d.legalName, tradeName: d.tradeName, status: d.status, stateName: d.state, message: null,
    pan: d.pan, address: d.address, entityType: d.constitution, registrationDate: d.registrationDate, source: r.local ? 'LOCAL' : 'PORTAL',
  };
}

/** True when GST_VERIFY_KEY is set, so the lookup can be used. */
export const gstLookupConfigured = () => !!env.GST_VERIFY_KEY;

function normalise(gstin: string, d: Record<string, unknown>): GstDetails {
  return {
    gstin,
    legalName: text(d.legal_name),
    tradeName: text(d.trade_name),
    status: text(d.status),
    constitution: text(d.constitution),
    taxpayerType: text(d.taxpayer_type),
    registrationDate: text(d.registration_date),
    state: text(d.state),
    pan: text(d.pan),
    address: text(d.address),
    district: text(d.district),
    pincode: text(d.pincode),
    natureOfBusiness: Array.isArray(d.nature_of_business) ? d.nature_of_business.filter((x): x is string => typeof x === 'string') : [],
  };
}

/**
 * The legal name, trade name, status, address and PAN of a GST number, from a paid GST lookup service (GST_VERIFY_URL,
 * GST_VERIFY_KEY). The key stays on the server. Never throws: a failure comes back as a readable message so the form still works
 * with the number-only checks. Without a key the lookup is simply off.
 */
export async function lookupGst(gstin: string): Promise<GstLookup> {
  // The company's own GST records first: free, instant, and works without a provider key.
  const own = await ownGstRecord(gstin);
  if (own) return { available: true, details: own, error: null, local: true };
  const key = env.GST_VERIFY_KEY;
  if (!key) return { available: false, reason: 'NOT_CONFIGURED' };
  const hit = cache.get(gstin);
  if (hit && Date.now() - hit.at < CACHE_MS) return { available: true, details: hit.details, error: null };
  const fail = (error: string): GstLookup => ({ available: true, details: null, error });
  let res: Response;
  try {
    res = await fetch(`${env.GST_VERIFY_URL.replace(/\/+$/, '')}/${encodeURIComponent(gstin)}`, { headers: { 'X-API-Key': key, Accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    return fail('The GST lookup service did not answer. Try again, or type the details yourself.');
  }
  if (res.status === 401 || res.status === 403) return fail('The GST lookup key was refused. Ask the administrator to check GST_VERIFY_KEY.');
  if (res.status === 402 || res.status === 429) return fail('The GST lookup credits or rate limit are used up. Type the details yourself for now.');
  if (res.status === 404) return fail('This GST number was not found on the GST portal.');
  type Reply = { success?: boolean; message?: string; error?: string; data?: Record<string, unknown> };
  const body: Reply | null = await res.json().then((j) => j as Reply, () => null);
  if (!res.ok || !body?.success || !body.data) return fail(text(body?.message) ?? text(body?.error) ?? `The GST lookup failed (HTTP ${res.status}).`);
  const details = normalise(gstin, body.data);
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string);
  cache.set(gstin, { at: Date.now(), details });
  return { available: true, details, error: null };
}

/** The short answer most screens need for a GST number: is it valid, and whose is it. */
export type GstQuick = {
  gstin: string;
  /** The number is well formed and ends with the right check character (worked out here, nothing is called). */
  valid: boolean;
  /** Read from the number itself (no lookup): e.g. 'Tamil Nadu (33)', the PAN and 'Individual / proprietor'. Null when the number is not valid. */
  state: string | null;
  pan: string | null;
  businessType: string | null;
  /** The registered (legal) name, or the trade name; null when no source knows this number (no key / not in our records / not found). */
  companyName: string | null;
  /** "Active", "Cancelled"... when a source knows it. */
  status: string | null;
  source: 'LOCAL' | 'PORTAL' | null;
  message: string | null;
};

/**
 * One function for 'is this GST number valid, and what is the company name'. A wrong number answers at once and costs no lookup;
 * a right-looking one is looked up (own records first, then the paid provider). Never throws.
 */
export async function gstQuickCheck(raw: string): Promise<GstQuick> {
  const gstin = String(raw ?? '').trim().toUpperCase().replace(/s+/g, '');
  const none = { companyName: null, status: null, source: null, state: null, pan: null, businessType: null } as const;
  if (!isValidGstin(gstin)) return { gstin, valid: false, ...none, message: gstin.length === 15 ? 'Wrong check character: this GST number does not exist.' : 'A GST number has 15 characters.' };
  const k = decodeGstin(gstin);
  const own = { state: k.stateName ? `${k.stateName} (${k.stateCode})` : k.stateCode, pan: k.pan, businessType: k.businessType };
  const r = await lookupGst(gstin).catch(() => null);
  if (!r || !r.available) return { gstin, valid: true, ...none, ...own, message: 'Number is well formed; company name lookup is not set up.' };
  if (!r.details) return { gstin, valid: true, ...none, ...own, message: r.error };
  const d = r.details;
  return { gstin, valid: true, ...own, businessType: d.constitution ?? own.businessType, companyName: d.legalName ?? d.tradeName, status: d.status, source: r.local ? 'LOCAL' : 'PORTAL', message: null };
}
