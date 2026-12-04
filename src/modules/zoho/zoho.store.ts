import { customerNoOf, toClientFields, toVendorFields, toZohoVendorDetail, toZohoVendorRow, type ZohoContact } from './zoho.mapper';
import { ZohoCustomer } from './zohoCustomer.model';
import { ZohoVendorCity } from './zohoVendorCity.model';
import { cityOf } from './zohoCity';

/**
 * Writes Zoho data into the database copy (ZohoCustomer, ZohoVendorCity). Only the sync and the places that already read a contact
 * from Zoho call these; while ZOHO_API_ENABLED is false nothing is written here and the copy is only read.
 */

type Extra = { created_time?: string; created_by_name?: string; cf_contact_code?: string; last_modified_time?: string };

/** A phone number as digits (10 to 12), whatever the separators; undefined when it is too short to be one. */
export const digitsOf = (v: unknown) => {
  const d = (typeof v === 'string' ? v : '').replace(/\D/g, '');
  return d.length >= 10 ? d.slice(-12) : undefined;
};

const defined = <T extends Record<string, unknown>>(o: T) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
const dateOf = (v?: string) => {
  const d = v ? new Date(v) : undefined;
  return d && !Number.isNaN(d.getTime()) ? d : undefined;
};

/* ----------------------------------- customers ----------------------------------- */

/** The fields every customer in the Zoho list carries. */
function customerListSet(c: ZohoContact & Extra) {
  const f = toClientFields(c);
  return defined({
    customerNo: customerNoOf(c.contact_name),
    name: f.name,
    email: f.email,
    phone: digitsOf(c.mobile) ?? digitsOf(c.phone),
    gstin: f.gstin,
    zohoStatus: f.status === 'INACTIVE' ? ('inactive' as const) : ('active' as const),
    zohoCreatedAt: dateOf(c.created_time),
    listedAt: new Date(),
  });
}

/** Saves one page of the Zoho customer list (customers not saved yet are added, the others get their list fields refreshed). */
export async function saveCustomerList(contacts: (ZohoContact & Extra)[]) {
  const rows = contacts.filter((c) => c.contact_id && (!c.contact_type || c.contact_type === 'customer'));
  if (!rows.length) return 0;
  await ZohoCustomer.bulkWrite(rows.map((c) => ({ updateOne: { filter: { zohoContactId: c.contact_id }, update: { $set: customerListSet(c), $setOnInsert: { detailAt: null } }, upsert: true } })));
  return rows.length;
}

/** Saves one customer with its full details (address, contact persons), as read from Zoho. */
export async function saveCustomerDetail(c: ZohoContact & Extra) {
  const f = toClientFields(c);
  await ZohoCustomer.updateOne(
    { zohoContactId: c.contact_id },
    {
      $set: {
        ...customerListSet(c),
        industry: f.industry ?? null,
        address: f.address ?? null,
        city: f.city ?? null,
        state: f.state ?? null,
        pincode: f.pincode ?? null,
        contacts: f.contacts.map((k) => ({ name: k.name, designation: k.designation, phone: k.phone, email: k.email, isPrimary: k.isPrimary })),
        contactName: f.contacts.find((k) => k.isPrimary)?.name ?? null,
        detailAt: new Date(),
      },
    },
    { upsert: true },
  );
}

type CustomerDoc = Awaited<ReturnType<typeof ZohoCustomer.findOne>> extends infer D ? Exclude<D, null> : never;

/** The saved customer as the fields of a Client record (what the import stores), the same shape toClientFields gives. */
export const clientFieldsOfCopy = (d: CustomerDoc | { name?: string | null; email?: string | null; industry?: string | null; address?: string | null; city?: string | null; state?: string | null; pincode?: string | null; gstin?: string | null; zohoStatus?: string | null; contacts?: { name?: string | null; designation?: string | null; phone?: string | null; email?: string | null; isPrimary?: boolean | null }[] }) => ({
  name: d.name ?? 'Unnamed',
  email: d.email ?? undefined,
  industry: d.industry ?? undefined,
  address: d.address ?? undefined,
  city: d.city ?? undefined,
  state: d.state ?? undefined,
  pincode: d.pincode ?? undefined,
  gstin: d.gstin ?? undefined,
  contacts: (d.contacts ?? []).map((k) => ({ name: k.name ?? '', designation: k.designation ?? undefined, phone: k.phone ?? undefined, email: k.email ?? undefined, isPrimary: !!k.isPrimary })),
  status: d.zohoStatus === 'inactive' ? ('INACTIVE' as const) : ('ACTIVE' as const),
});

/* ------------------------------------ vendors ------------------------------------ */

/** Saves one page of the Zoho vendor list. The vendor's details stay as they were; a vendor not saved yet is marked "details not read" (checkedAt 1970). */
export async function saveVendorList(contacts: (ZohoContact & Extra)[]) {
  const rows = contacts.filter((c) => c.contact_id);
  if (!rows.length) return 0;
  await ZohoVendorCity.bulkWrite(
    rows.map((c) => {
      const r = toZohoVendorRow(c);
      const set = defined({ vendorNo: r.vendorNo, name: r.name, email: r.email, mobile: r.mobile, gstin: r.gstin, pan: r.pan, contactCode: r.contactCode, zohoStatus: r.zohoStatus, zohoCreatedAt: r.zohoCreatedAt, listedAt: new Date() });
      return { updateOne: { filter: { zohoContactId: c.contact_id }, update: { $set: set, $setOnInsert: { checkedAt: new Date(0) } }, upsert: true } };
    }),
  );
  return rows.length;
}

/** Saves one vendor with its full details (address, contact persons, who created it), as read from Zoho. */
export async function saveVendorDetail(c: ZohoContact & Extra) {
  const row = toZohoVendorRow(c);
  const d = toZohoVendorDetail(c);
  await ZohoVendorCity.updateOne(
    { zohoContactId: c.contact_id },
    {
      $set: {
        zohoContactId: c.contact_id,
        vendorNo: row.vendorNo ?? null,
        name: row.name,
        email: row.email ?? null,
        mobile: row.mobile ?? null,
        gstin: row.gstin ?? null,
        pan: row.pan ?? null,
        // A vendor without a Contact Code in the answer keeps the one the list sync gave it.
        ...(row.contactCode ? { contactCode: row.contactCode } : {}),
        zohoStatus: row.zohoStatus,
        zohoCreatedAt: row.zohoCreatedAt ?? null,
        createdByName: d.createdByName ?? null,
        city: cityOf(d.city, d.address),
        address: d.address ?? null,
        state: d.state ?? null,
        addresses: d.addresses,
        form: toVendorFields(c),
        checkedAt: new Date(),
      },
    },
    { upsert: true },
  );
}
