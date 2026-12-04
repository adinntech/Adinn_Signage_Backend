import { AppError } from '../../common/errors';
import { escapeRegex, type Actor } from '../../common/query';
import { env } from '../../config/env';
import { importZohoClient, previewZohoIdentity } from '../clients/client.service';
import { Client } from '../clients/client.model';
import { Vendor } from '../vendors/vendor.model';
import { zohoGet } from './zoho.client';
import { customerNoOf, toClientFields, toVendorFields, type ZohoContact } from './zoho.mapper';
import { clientFieldsOfCopy, saveCustomerDetail } from './zoho.store';
import { ZohoCustomer } from './zohoCustomer.model';
import { ZohoVendorCity } from './zohoVendorCity.model';

export interface ZohoPayment {
  payment_id: string;
  payment_number?: string;
  date?: string;
  amount?: number;
  payment_mode?: string;
  reference_number?: string;
  invoice_numbers?: string;
}

/** Zoho's task payload is not documented publicly; these are the field names seen so far, all optional. */
interface ZohoTask {
  task_id?: string | number;
  id?: string | number;
  title?: string;
  subject?: string;
  task_name?: string;
  status?: string;
  due_date?: string;
  assigned_to_name?: string;
  owner_name?: string;
}

/** One page of the saved copy of the Zoho customers (Zoho switched off): same rows and paging as the live list, no call to Zoho. */
async function searchSavedClients(q: { q?: string | undefined; page: number; perPage: number }) {
  const filter: Record<string, unknown> = { zohoStatus: 'active' };
  if (q.q) {
    const re = new RegExp(escapeRegex(q.q), 'i');
    filter.$or = [{ name: re }, { customerNo: re }, { gstin: re }, { email: re }, { phone: re }, { contactName: re }];
  }
  const [rows, total] = await Promise.all([ZohoCustomer.find(filter).sort({ name: 1, _id: 1 }).skip((q.page - 1) * q.perPage).limit(q.perPage).lean(), ZohoCustomer.countDocuments(filter)]);
  const imported = await Client.find({ zohoContactId: { $in: rows.map((c) => c.zohoContactId) }, deletedAt: null }).select('zohoContactId clientNo').lean();
  const byZoho = new Map(imported.map((c) => [c.zohoContactId, c.clientNo]));
  const items = rows.map((c) => ({ contactId: c.zohoContactId, name: c.name ?? '', email: c.email ?? undefined, phone: c.phone ?? undefined, gstin: c.gstin ?? undefined, imported: byZoho.has(c.zohoContactId), clientNo: byZoho.get(c.zohoContactId) }));
  return { items, meta: { page: q.page, perPage: q.perPage, hasMore: q.page * q.perPage < total, total, source: 'database' as const } };
}

/** One page of active Zoho customers (optionally filtered by name); each row says whether it is already in the client master. */
export async function searchZohoClients(q: { q?: string | undefined; page: number; perPage: number }) {
  if (!env.zohoEnabled) return searchSavedClients(q);
  const r = await zohoGet<{ contacts: ZohoContact[]; page_context?: { has_more_page?: boolean } }>('/contacts', {
    // search_text keeps working together with filter_by; contact_name_contains is ignored by Zoho when filter_by is present.
    search_text: q.q,
    contact_type: 'customer',
    filter_by: 'Status.Active',
    page: q.page,
    per_page: q.perPage,
    sort_column: 'contact_name',
    sort_order: 'A',
  });
  // Zoho can ignore contact_type with search_text and return vendors too: only customers are listed.
  const contacts = r.contacts.filter((c) => !c.contact_type || c.contact_type === 'customer');
  const ids = contacts.map((c) => c.contact_id);
  const imported = await Client.find({ zohoContactId: { $in: ids }, deletedAt: null }).select('zohoContactId clientNo').lean();
  const byZoho = new Map(imported.map((c) => [c.zohoContactId, c.clientNo]));
  const items = contacts.map((c) => ({
    contactId: c.contact_id,
    name: c.company_name || c.contact_name || '',
    email: c.email,
    phone: c.mobile || c.phone,
    gstin: c.gst_no,
    imported: byZoho.has(c.contact_id),
    clientNo: byZoho.get(c.contact_id),
  }));
  return { items, meta: { page: q.page, perPage: q.perPage, hasMore: !!r.page_context?.has_more_page } };
}

/** Everything that would be stored for this Zoho customer, plus its latest payments (display only, not stored). */
export async function previewZohoClient(contactId: string) {
  if (!env.zohoEnabled) {
    // Zoho switched off: the saved copy has everything that is imported; payments and tasks are live data and are not kept.
    const d = await savedCustomer(contactId);
    const client = clientFieldsOfCopy(d);
    const existing = await Client.findOne({ zohoContactId: contactId, deletedAt: null }).select('clientNo').lean();
    return {
      contactId,
      zohoCustomerNo: d.customerNo ?? undefined,
      identity: await previewZohoIdentity(contactId, client.name, client.gstin, d.customerNo ?? undefined),
      client,
      payments: [] as { id: string; number?: string | undefined; date?: string | undefined; amount?: number | undefined; mode?: string | undefined; reference?: string | undefined; invoices?: string | undefined }[],
      tasks: { available: false, items: [] as { id: string; title?: string | undefined; status?: string | undefined; dueDate?: string | undefined; assignee?: string | undefined }[] },
      imported: !!existing,
      clientNo: existing?.clientNo,
      source: 'database' as const,
    };
  }
  const [detail, pay, tasks] = await Promise.all([
    zohoGet<{ contact: ZohoContact }>(`/contacts/${encodeURIComponent(contactId)}`),
    zohoGet<{ customerpayments?: ZohoPayment[] }>('/customerpayments', { customer_id: contactId, page: 1, per_page: 20, sort_column: 'date', sort_order: 'D' }),
    // Tasks are a newer Zoho module; if the token lacks its scope or the API is not open, the rest of the preview still loads.
    zohoGet<{ tasks?: ZohoTask[] }>('/tasks', { contact_id: contactId, per_page: 20 }, 'v4').then(
      (r) => ({ available: true, items: r.tasks ?? [] }),
      () => ({ available: false, items: [] as ZohoTask[] }),
    ),
  ]);
  const client = toClientFields(detail.contact);
  const existing = await Client.findOne({ zohoContactId: contactId, deletedAt: null }).select('clientNo').lean();
  return {
    contactId,
    /** Zoho's own customer number, the digits before " - " in the contact name (e.g. 30196). */
    zohoCustomerNo: customerNoOf(detail.contact.contact_name),
    identity: await previewZohoIdentity(contactId, client.name, client.gstin, customerNoOf(detail.contact.contact_name)),
    client,
    payments: (pay.customerpayments ?? []).map((p) => ({ id: p.payment_id, number: p.payment_number, date: p.date, amount: p.amount, mode: p.payment_mode, reference: p.reference_number, invoices: p.invoice_numbers })),
    tasks: {
      available: tasks.available,
      items: tasks.items.map((t) => ({ id: String(t.task_id ?? t.id ?? ''), title: t.title ?? t.subject ?? t.task_name, status: t.status, dueDate: t.due_date, assignee: t.assigned_to_name ?? t.owner_name })),
    },
    imported: !!existing,
    clientNo: existing?.clientNo,
  };
}

/**
 * Vendor lookup by Zoho vendor number (the digits before " - " in the contact name, e.g. 12543). Returns the details
 * for the registration form and, if that vendor is already in the vendor master, who it is. Nothing is saved here.
 */
export async function lookupZohoVendor(vendorNo: string) {
  if (!env.zohoEnabled) {
    const saved = await ZohoVendorCity.findOne({ vendorNo }).select('zohoContactId').lean();
    if (!saved) throw AppError.notFound(`No Zoho vendor with number ${vendorNo} in the saved copy`);
    return zohoVendorDetails(saved.zohoContactId);
  }
  // contact_name_contains, not search_text: with contact_type=vendor Zoho ignores search_text and returns every vendor.
  const list = await zohoGet<{ contacts?: ZohoContact[] }>('/contacts', { contact_name_contains: vendorNo, contact_type: 'vendor', per_page: 25 });
  const hit = (list.contacts ?? []).find((c) => customerNoOf(c.contact_name) === vendorNo);
  if (!hit) throw AppError.notFound(`No Zoho vendor with number ${vendorNo}`);
  return zohoVendorDetails(hit.contact_id);
}

/** Registration-form fields of one Zoho vendor (full detail call: address and contact persons), plus who already holds it. */
export async function zohoVendorDetails(contactId: string) {
  const existing = await Vendor.findOne({ zohoContactId: contactId, deletedAt: null }).select('code name status').lean();
  const who = existing ? { id: String(existing._id), code: existing.code, name: existing.name, status: existing.status } : null;
  if (!env.zohoEnabled) {
    // Zoho switched off: the form fields saved by the sync (or, for a vendor whose details are not read yet, what the list gave).
    const s = await ZohoVendorCity.findOne({ zohoContactId: contactId }).lean();
    if (!s) throw AppError.notFound('This vendor is not in the saved Zoho copy yet. Switch Zoho on (ZOHO_API_ENABLED) so the sync can read it.');
    const vendor = (s.form as ReturnType<typeof toVendorFields> | null) ?? {
      name: s.name ?? 'Unnamed',
      type: s.gstin ? ('ORGANIZATION' as const) : ('ONE_MAN' as const),
      contactPerson: undefined,
      mobile: s.mobile ?? undefined,
      email: s.email ?? undefined,
      gstin: s.gstin ?? undefined,
      pan: s.pan ?? undefined,
      address: s.address ?? undefined,
      district: s.city ?? undefined,
      status: s.zohoStatus === 'inactive' ? ('INACTIVE' as const) : ('ACTIVE' as const),
    };
    return { contactId, vendorNo: s.vendorNo ?? undefined, vendor, existing: who };
  }
  const detail = await zohoGet<{ contact: ZohoContact }>(`/contacts/${encodeURIComponent(contactId)}`);
  return { contactId, vendorNo: customerNoOf(detail.contact.contact_name), vendor: toVendorFields(detail.contact), existing: who };
}

/** Live Zoho Books details of a registered vendor (by its Zoho contact id, else its vendor number): used to fill the "Add login" form. */
export async function zohoDetailsOfVendor(vendorId: string) {
  const v = await Vendor.findOne({ _id: vendorId, deletedAt: null }).select('zohoContactId zohoVendorNo').lean();
  if (!v) throw AppError.notFound('Vendor not found');
  if (v.zohoContactId) return zohoVendorDetails(v.zohoContactId);
  if (v.zohoVendorNo) return lookupZohoVendor(String(v.zohoVendorNo));
  throw AppError.notFound('This vendor is not linked to Zoho Books');
}

/** Re-reads the contact from Zoho (the browser never supplies the data) and stores it in the clients collection. */
export async function importZohoContact(contactId: string, actor: Actor) {
  if (!env.zohoEnabled) {
    const d = await savedCustomer(contactId);
    return importZohoClient(contactId, clientFieldsOfCopy(d), actor, d.customerNo ?? undefined);
  }
  const detail = await zohoGet<{ contact: ZohoContact }>(`/contacts/${encodeURIComponent(contactId)}`);
  // The customer was just read in full: the saved copy is brought up to date at no extra call.
  await saveCustomerDetail(detail.contact).catch(() => undefined);
  return importZohoClient(contactId, toClientFields(detail.contact), actor, customerNoOf(detail.contact.contact_name));
}

/** A customer from the saved copy, with its full details; a customer whose details the sync has not read yet cannot be imported. */
async function savedCustomer(contactId: string) {
  const d = await ZohoCustomer.findOne({ zohoContactId: contactId }).lean();
  if (!d) throw AppError.notFound('This customer is not in the saved Zoho copy. Switch Zoho on (ZOHO_API_ENABLED) so the sync can read it.');
  if (!d.detailAt) throw new AppError(409, 'ZOHO_DETAILS_PENDING', 'The sync has not read this customer\'s full details yet (address, contact persons). Try again after the sync has run.');
  return d;
}
