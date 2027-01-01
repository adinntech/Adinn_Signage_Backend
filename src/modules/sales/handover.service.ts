import { createHash } from 'node:crypto';
import ExcelJS from 'exceljs';
import { Types } from 'mongoose';
import { AppError } from '../../common/errors';
import { type Actor } from '../../common/query';
import { recordAudit } from '../audit/audit.service';
import { resolveSuggestedMedia } from '../ratecards/rateItem.service';
import { Client } from '../clients/client.model';
import { saveContactBook } from '../clients/clientContactBook';
import { clientContactsComplete, clientNameOf, clientOf, CONTACT_PERSON_GAP, contactPersonGaps, contactPersonsOf, pointOfContact } from '../clients/clientDetails';
import { discardStoredFiles, eraseStoredFile, readStoredFile, storeEmbeddedFile, type UploadedFile } from '../files/file.service';
import type { StoredFile } from '../files/storedFile.schema';
import { notify } from '../notifications/notification.service';
import { Site } from '../sites/site.model';
import { Project } from '../projects/project.model';
import { buildTemplate, MAX_ROWS, readGrids, type SheetGrid } from '../sites/excel.service';
import { autoMap, MAPPABLE, normalise, validateMapping, type MapTarget, type MappableField } from '../sites/site.fields';
import { User } from '../users/user.model';
import { handoverUnlocked } from './lead.service';
import { leadLog, liveOrder, pipelineLog } from './order.service';
import { SalesOrder, type AssignRoute, type HandoverType } from './sales.model';
import { renderShopListPdf } from './shop-list.pdf';
import { ensureBaselineVersion, listShopVersions, recordShopVersion, type VersionKind, type VersionTable } from './shopVersions';

/** Client Servicing only sees orders handed to them; everyone else with sales access sees all. */
export const isCs = (actor: Actor) => actor.role === 'CLIENT_SERVICING';

/** Orders a Client Servicing person may open: the ones handed to them and the leads they created themselves. */
export const csScope = (actor: Actor) => ({ $or: [{ csAssignee: new Types.ObjectId(actor.id) }, { createdBy: new Types.ObjectId(actor.id) }] });

/** 404 (not 403) for an order that is not this Client Servicing person's, so other orders are not disclosed. */
export async function assertOrderAccess(id: string, actor: Actor) {
  if (!isCs(actor)) return;
  if (!(await SalesOrder.exists({ _id: id, deletedAt: null, ...csScope(actor) }))) throw AppError.notFound('Order not found');
}

/** Before handover the BD may change everything; afterwards (to Client Servicing or the Recce team) only add documents. */
const assertNotHandedOver = (o: { csAssignee?: unknown; recce?: { assignee?: unknown } | null }) => {
  if (o.csAssignee) throw AppError.conflict('This order is already handed over to Client Servicing. You can only add documents now.');
  if (o.recce?.assignee) throw AppError.conflict('This order is already assigned to the Recce team. You can only add documents now.');
};

const ownerOf = (id: Types.ObjectId) => ({ entity: 'SalesOrder' as const, id });

type CsInput = { csAssignee?: unknown; createdBy?: unknown; handoverFull?: boolean | null; recce?: { assignee?: unknown } | null };
/**
 * Active flow: a lead the Client Servicing person created (not handed to anyone): they work on it as the BD does on
 * theirs (handover details, chat, Recce steps), with the same "before handover" rules.
 */
export const csOwns = (o: CsInput, actor?: Actor) => !!actor && isCs(actor) && !o.csAssignee && !!o.createdBy && String(o.createdBy) === actor.id;
/**
 * "Send handover details" was off when the BD assigned the order: the assigned Client Servicing person completes the
 * handover details (type, SO contacts, shop list, shop images) themselves, until the Recce team is assigned.
 */
export const csCompletes = (o: CsInput, actor?: Actor) => !!actor && isCs(actor) && !!o.csAssignee && String(o.csAssignee) === actor.id && o.handoverFull === false && !o.recce?.assignee;
/** BD: before handover only. Client Servicing: only the assigned person, in the case above (server-side, any client). */
const assertEditable = (o: CsInput, actor: Actor) => {
  if (!isCs(actor) || csOwns(o, actor)) return assertNotHandedOver(o);
  if (!csCompletes(o, actor)) throw AppError.forbidden('Only the assigned Client Servicing person can complete these handover details (handover sent without details), before the Recce team is assigned.');
};
/** Update filter: still open for the BD, or still the assigned Client Servicing person's to complete. */
const openFilter = (o: CsInput & { _id: Types.ObjectId }, actor: Actor): Record<string, unknown> =>
  csCompletes(o, actor) ? { _id: o._id, csAssignee: o.csAssignee, handoverFull: false, 'recce.assignee': null } : stillOpen(o);

/** Active Client Servicing people the BD can hand an order to. */
export const csUsers = () => User.find({ role: 'CLIENT_SERVICING', isActive: true, deletedAt: null }).select('name email phone').sort({ name: 1 }).lean();

/** Display labels ("Assign Type"); the stored values stay ASO / SHOP_DETAILS / SHOP_MEASUREMENT. */
export const HANDOVER_TYPE_LABELS: Record<HandoverType, string> = { ASO: 'SO', SHOP_DETAILS: 'Only Shop Details', SHOP_MEASUREMENT: 'Shop + Measurement' };
const shopTypes: readonly string[] = ['SHOP_DETAILS', 'SHOP_MEASUREMENT'];
const isShopType = (t: string | null | undefined) => !!t && shopTypes.includes(t);

type GapInput = {
  handoverFull?: boolean | null;
  handoverType?: string | null;
  shopList?: { total?: number | null; error?: number | null } | null;
  soContacts?: { name?: string | null; phone?: string | null }[] | null;
};
/** SO needs at least one POC contact with a name and a phone number (designation and email optional). Stored as soContacts. */
export const SO_CONTACT_GAP = 'Add at least one POC Contact with name and phone number';
/** Client contact person gap and point of contact: shared from clientDetails (also used by the Rate Card). */
export { CONTACT_PERSON_GAP, contactPersonGaps, pointOfContact };
/** Toggle off = client details and contact persons only. Orders from before the toggle count as full. */
const isFull = (o: { handoverFull?: boolean | null }) => o.handoverFull !== false;

/**
 * What is still missing before the order can be handed over (empty = ready). Contact persons are optional.
 * ASO: no shop list. Shop types: at least one shop row and no row with errors (Total Shops = the rows in the table).
 */
export function handoverGaps(o: GapInput): string[] {
  if (!isFull(o)) return [];
  if (!o.handoverType) return ['Choose the assign type: SO, Only Shop Details or Shop + Measurement'];
  // ASO goes without a shop list (rows of the shop types stay in their own datasets and are not handed over), but
  // with at least one SO contact. Toggle OFF (client details only) returns above, so it never needs one.
  if (o.handoverType === 'ASO') return (o.soContacts ?? []).some((k) => k.name?.trim() && k.phone?.trim()) ? [] : [SO_CONTACT_GAP];
  // Shop types: the client's Excel as it is; at least one shop row (row states no longer block).
  if (!o.shopList?.total) return ['Add the shop list: upload the Excel or add the shops'];
  return [];
}

/** Handover: type, who it went to, the shop list summary, the communication and what is still missing (rows come from listShops). */
export async function getHandover(id: string) {
  const o = await SalesOrder.findOne({ _id: id, deletedAt: null })
    .select('orderNo client clientDetails clientType csAssignee handover handoverFull handoverType handoverUpdatedAt soContacts orderContacts contactsFrom shopColumns declaredShopTotal shopList handoverDocumentsArray handoverMessagesArray handoverShopsArray.attachments.fileId handoverShopsArray.slot recce.assignee recce.project')
    .populate('csAssignee', 'name email phone')
    .populate('handover.assignedBy', 'name role')
    .populate('handoverMessagesArray.by', 'name role')
    .lean();
  if (!o) throw AppError.notFound('Order not found');
  // Only the selected type's dataset is shown and handed over (ASO: none; leftovers from older orders stay stored).
  const shop = isShopType(o.handoverType);
  const shops = shop ? (o.handoverShopsArray ?? []) : [];
  // 2026-12-21: the latest extra slot stays editable by Client Servicing until Operations extract it.
  const lastSlot = Math.max(1, ...shops.map(slotOfRow));
  const recceOf = (o as { recce?: { assignee?: unknown; project?: unknown } }).recce;
  const openSlot = shop && lastSlot > 1 && recceOf?.assignee && !(recceOf.project && (await Site.exists({ project: recceOf.project, slot: lastSlot, deletedAt: null }))) ? lastSlot : null;
  return {
    orderId: String(o._id),
    orderNo: o.orderNo,
    assignee: o.csAssignee ?? null,
    handover: o.handover ?? null,
    /** Toggle: full handover (true) or client details and contacts only (false). */
    full: isFull(o),
    type: (o.handoverType ?? null) as HandoverType | null,
    /** Row counts of the shop table (total = Total Shops) and the last uploaded Excel. */
    shopList: shop ? (o.shopList ?? null) : null,
    declaredShopTotal: shop ? (o.declaredShopTotal ?? null) : null,
    shopsWithFiles: shops.filter((x) => x.attachments?.length).length,
    shopFiles: shops.reduce((n, x) => n + (x.attachments?.length ?? 0), 0),
    /** Uploaded shop list files (Excel / CSV), newest first. */
    /** 2026-12-20: shops per Slot (1 = the first list) and whether this order can take more (sent to Operations). */
    slots: shop ? [...new Set(shops.map(slotOfRow))].sort((a, b) => a - b).map((n) => ({ slot: n, shops: shops.filter((x) => slotOfRow(x) === n).length })) : [],
    nextSlot: shop ? Math.max(1, ...shops.map(slotOfRow)) + 1 : null,
    /** Slot whose rows Client Servicing can still add / edit / delete (not extracted by Operations yet); null otherwise. */
    openSlot,
    canAddSlot: shop && !!(o as { recce?: { assignee?: unknown } }).recce?.assignee,
    documents: [...(o.handoverDocumentsArray ?? [])].filter((d) => shop && d.kind === 'SHOP_LIST' && !d.shopType).sort((a, b) => (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0)),
    /** Communication & attachments, oldest first (chat order). */
    messages: o.handoverMessagesArray ?? [],
    /** POC contacts (stored as soContacts; kept when the type changes; required for SO, optional for the shop types). */
    soContacts: (o.soContacts ?? []).map((k) => ({ _id: String(k._id), name: k.name ?? '', designation: k.designation ?? '', phone: k.phone ?? '', email: k.email ?? '', isPrimary: !!k.isPrimary, ref: k.ref ?? null })),
    /** Operational point of contact: the primary POC contact, else the primary client contact. */
    primaryContact: pointOfContact(await clientOf(o), o),
    /** Contact persons saved for this order only (used while the Zoho client has none). */
    orderContacts: (o.orderContacts ?? []).map((k) => ({ _id: String(k._id), name: k.name ?? '', designation: k.designation ?? '', phone: k.phone ?? '', email: k.email ?? '', isPrimary: !!k.isPrimary })),
    /** The contacts above started as a copy of this client's saved contacts (from its earlier orders). */
    contactsFrom: o.contactsFrom?.at ? { orderNo: o.contactsFrom.orderNo ?? null, at: o.contactsFrom.at } : null,
    /** SO: Additional Documents (kept apart from chat files; kept when the type changes, shown for SO only), oldest first. */
    soDocuments: o.handoverType === 'ASO' ? soDocumentsOf(o) : [],
    updatedAt: o.handoverUpdatedAt ?? null,
    /** Imported columns of the shop table (null for tables from before them). */
    columns: shop ? columnsOf(o) : null,
    missing: o.csAssignee ? [] : handoverGaps(o),
  };
}

/** Changes are only made while nobody has handed the order over; a parallel handover makes them no-ops (409). */
const stillOpen = (o: { _id: Types.ObjectId }) => ({ _id: o._id, csAssignee: null, 'recce.assignee': null });

/* ------------------------------ Project Assign route ------------------------------ */

type RouteInput = {
  _id: Types.ObjectId;
  assignRoute?: string | null;
  csAssignee?: unknown;
  recce?: { assignee?: unknown; projectCode?: string | null } | null;
  lead?: { status?: string | null; stage?: string | null } | null;
};
const ROUTE_LOCKED: Record<AssignRoute, string> = {
  HANDOVER: 'This lead is on the Client Servicing route, so the Recce team route is disabled.',
  RECCE: 'This lead is on the Recce team route, so the Client Servicing route is disabled.',
};

/** The route the order is on: the saved one or, for orders from before routes, what was already done on it. */
export async function routeOf(o: RouteInput): Promise<AssignRoute | null> {
  if (o.assignRoute) return o.assignRoute as AssignRoute;
  if (o.csAssignee) return 'HANDOVER';
  if (o.recce?.assignee || o.recce?.projectCode) return 'RECCE';
  if (await SalesOrder.exists({ _id: o._id, 'salesprofile.kind': 'PROJECT_CODE_REQUEST' })) return 'RECCE';
  return null;
}

/** The first save on a route takes it; the other route is then disabled (409 when the order is already on it). */
export async function claimRoute(o: RouteInput, route: AssignRoute) {
  const current = await routeOf(o);
  if (current && current !== route) throw AppError.conflict(ROUTE_LOCKED[current]);
  if (o.assignRoute) return;
  // Conditional: two first saves at once (one per route) cannot both win.
  const r = await SalesOrder.updateOne({ _id: o._id, assignRoute: null }, { $set: { assignRoute: route } });
  if (!r.modifiedCount) {
    const now = await SalesOrder.findById(o._id).select('assignRoute').lean();
    if (now?.assignRoute && now.assignRoute !== route) throw AppError.conflict(ROUTE_LOCKED[now.assignRoute as AssignRoute]);
  }
}

/**
 * Handover details are shared by both Project Assign routes (Client Servicing and Recce), so saving them takes no
 * route: the route is taken by the Client Servicing assignment or the first project code request email. Only the
 * last-update time is kept (shown on the mind map's Handover step).
 */
async function handoverRoute(o: RouteInput) {
  await SalesOrder.updateOne({ _id: o._id }, { $set: { handoverUpdatedAt: new Date() } });
}

/**
 * Leads that took the Client Servicing route by a handover save alone (the earlier rule) are released once, so the
 * route is open again until the Client Servicing person is assigned. Assigned orders keep their route.
 */
let routesReleased = false;
export async function releaseHandoverRoutes() {
  if (routesReleased) return;
  await SalesOrder.updateMany({ assignRoute: 'HANDOVER', csAssignee: null, deletedAt: null }, { $set: { assignRoute: null } });
  routesReleased = true;
}

/** Assign to Client Servicing toggle. Switching it off keeps what was entered (type, list, notes); it is just not required. */
export async function setHandoverScope(id: string, full: boolean, actor: Actor) {
  const o = await liveOrder(id);
  assertNotHandedOver(o);
  await handoverRoute(o);
  const r = await SalesOrder.updateOne(stillOpen(o), { $set: { handoverFull: full, updatedBy: actor.id } });
  if (!r.matchedCount) assertNotHandedOver({ csAssignee: true });
  return getHandover(id);
}

export async function setHandoverType(id: string, type: HandoverType, actor: Actor) {
  const o = await liveOrder(id);
  assertEditable(o, actor);
  await handoverRoute(o);
  if (o.handoverType === type) return getHandover(id);
  const swap = await swapShopSet(o._id, o.handoverType ?? null, type, openFilter(o, actor));
  const r = await SalesOrder.updateOne(swap.where, {
    $set: { ...swap.set, handoverType: type, updatedBy: actor.id },
    $push: { leadLogsArray: leadLog(actor, 'STEP', null, null, `Assign type set to ${HANDOVER_TYPE_LABELS[type]}`, { step: 'handover-type', oldValue: o.handoverType ?? null, newValue: type }) },
  });
  if (!r.matchedCount) assertNotHandedOver({ csAssignee: true });
  return getHandover(id);
}

type ShopSet = { rows?: unknown[]; columns?: unknown; list?: unknown; declared?: number | null };

/**
 * Each handover type keeps its own shop dataset (rows, columns, counts, uploaded files, history). The selected type's
 * dataset lives in handoverShopsArray / shopColumns / shopList; switching the type stores it in shopSets under the old
 * type and brings back the new type's (empty the first time). History entries and shop list files are tagged with the
 * type they leave with (untagged = the selected type). Nothing is deleted.
 */
async function swapShopSet(orderId: Types.ObjectId, from: string | null, to: string, open: Record<string, unknown>) {
  const doc = await SalesOrder.findById(orderId).select('handoverShopsArray shopColumns shopList declaredShopTotal shopSets handoverShopLogs handoverDocumentsArray').lean();
  const rows = doc?.handoverShopsArray ?? [];
  const logs = doc?.handoverShopLogs ?? [];
  const docs = doc?.handoverDocumentsArray ?? [];
  const sets = { ...((doc?.shopSets ?? {}) as Record<string, ShopSet>) };
  // Conditional on the same state, so a row or log written meanwhile is not lost.
  const where: Record<string, unknown> = { ...open, _id: orderId, handoverType: from, handoverShopsArray: { $size: rows.length }, handoverShopLogs: { $size: logs.length } };
  // Older orders: rows left from before (no type yet, or kept when ASO was chosen) go to the first shop type chosen
  // that has no dataset of its own, as before.
  if (!isShopType(from) && rows.length && isShopType(to) && !sets[to]) return { where, set: {} };
  const key = from ?? 'NONE';
  if (rows.length || doc?.shopList || logs.some((l) => !l.type)) sets[key] = { rows, columns: doc?.shopColumns ?? null, list: doc?.shopList ?? null, declared: doc?.declaredShopTotal ?? null };
  const next = isShopType(to) ? sets[to] : undefined;
  if (next) delete sets[to];
  // Untagged entries leave with the old type; the new type's own entries become untagged again.
  const retag = <T>(x: T, f: 'type' | 'shopType'): T => {
    const own = (x as Record<string, unknown>)[f] ?? null;
    if (!own) return { ...x, [f]: key };
    return own === to && isShopType(to) ? { ...x, [f]: null } : x;
  };
  return {
    where,
    set: {
      handoverShopsArray: next?.rows ?? [],
      shopColumns: next?.columns ?? null,
      shopList: next?.list ?? null,
      declaredShopTotal: next?.declared ?? null,
      shopSets: sets,
      handoverShopLogs: logs.map((l) => retag(l, 'type')),
      handoverDocumentsArray: docs.map((d) => (d.kind === 'SHOP_LIST' ? retag(d, 'shopType') : d)),
    },
  };
}

type SoContact = { name: string; designation?: string | undefined; phone: string; email?: string | undefined; isPrimary: boolean; ref?: string | undefined };
const soLine = (k: { name?: string | null; designation?: string | null; phone?: string | null; email?: string | null; isPrimary?: boolean | null }) =>
  [k.name, k.designation, k.phone, k.email, k.isPrimary ? 'primary' : null].filter(Boolean).join(' · ');

/**
 * POC contacts (SO, Only Shop Details, Shop + Measurement): saves the whole list (validated and given one primary by
 * soContactsBody). Stored as soContacts, kept apart from the client's contact persons and kept when the type changes.
 * Required (one at least) for SO only.
 */
export async function setSoContacts(id: string, contacts: SoContact[], actor: Actor) {
  const o = await liveOrder(id);
  assertEditable(o, actor);
  if (!o.handoverType) throw AppError.conflict('Choose the assign type first: SO, Only Shop Details or Shop + Measurement.');
  await handoverRoute(o);
  const before = (o.soContacts ?? []).map(soLine);
  const after = contacts.map(soLine);
  const r = await SalesOrder.updateOne(openFilter(o, actor), { $set: { soContacts: contacts.map((k) => ({ ...k, designation: k.designation ?? null, email: k.email ?? null, ref: k.ref ?? null })), updatedBy: actor.id } });
  if (!r.matchedCount) assertNotHandedOver({ csAssignee: true });
  if (before.join('\n') !== after.join('\n')) {
    await recordAudit({ actor, action: 'UPDATE', entity: 'SalesOrder', entityId: o._id, changes: [{ field: 'soContacts', oldValue: before, newValue: after }], reason: `POC contacts saved (${contacts.length})` });
  }
  // The client's saved contacts (the next order of this client starts with them).
  await saveContactBook(o, { pocContacts: contacts }, actor.id);
  return getHandover(id);
}

type OrderContact = { name: string; designation?: string | undefined; phone: string; email?: string | undefined; isPrimary: boolean };
type ContactLike = { name?: string | null; designation?: string | null; phone?: string | null; email?: string | null; isPrimary?: boolean | null };

/** The client's contact persons, or this order's own when the client has none (shared with recce.service). */
export { contactPersonsOf };

/**
 * Zoho client without contact persons: saves this order's contact persons (validated and given one primary by
 * orderContactsBody). Kept on the order only; Zoho and the client record are not changed. On the Recce route one
 * contact person (name and mobile) is required to continue (contactPersonGaps).
 */
export async function setOrderContacts(id: string, contacts: OrderContact[], actor: Actor) {
  const o = await liveOrder(id);
  assertEditable(o, actor);
  // Only while the client itself has no contact persons (Zoho's are used then, and this section is hidden).
  // (2026-12-14: also when none of Zoho's contacts has a mobile number: the mobile is entered for this order.)
  if (clientContactsComplete(await clientOf(o))) throw AppError.conflict('This client already has contact persons in Zoho; they are used for this order.');
  await handoverRoute(o);
  const line = (k: ContactLike) => [k.name, k.designation, k.phone, k.email, k.isPrimary ? 'primary' : null].filter(Boolean).join(' · ');
  const before = (o.orderContacts ?? []).map(line);
  const after = contacts.map(line);
  const r = await SalesOrder.updateOne(openFilter(o, actor), {
    $set: { orderContacts: contacts.map((k) => ({ ...k, designation: k.designation ?? null, email: k.email ?? null })), updatedBy: actor.id },
  });
  if (!r.matchedCount) assertNotHandedOver({ csAssignee: true });
  if (before.join('\n') !== after.join('\n')) {
    await recordAudit({ actor, action: 'UPDATE', entity: 'SalesOrder', entityId: o._id, changes: [{ field: 'orderContacts', oldValue: before, newValue: after }], reason: `Order contact persons saved (${contacts.length})` });
  }
  // The client's saved contacts (the next order of this client starts with them).
  await saveContactBook(o, { contactPersons: contacts }, actor.id);
  return getHandover(id);
}

/* ------------------------------- shop table ------------------------------- */

/** Fields of a shop row the BD can edit (same names as the project site import). */
export const SHOP_FIELDS = [
  'shopName', 'dealerName', 'location', 'district', 'address1', 'address2', 'address3', 'pincode', 'mobile', 'mobileAlt', 'gstin',
  'contactPerson', 'width', 'height', 'unit', 'boardType', 'quantity', 'remarks', 'clientSiteCode',
] as const;
type ShopField = (typeof SHOP_FIELDS)[number];
export type ShopRowInput = Partial<Record<ShopField | 'size', string>>;
export const MAX_ROW_IMAGES = 10;
const IMAGE_RE = /\.(jpe?g|png|webp)$/i;
const AUDIO_RE = /\.(mp3|m4a|webm|ogg|wav)$/i;
/** Columns of the downloaded Excel that are not shop fields (ignored when the file is uploaded again). */
// 's.no': the serial column Download Excel adds (a sheet's own S.No column still matches its table column first).
const EXPORT_ONLY = ['row id', 's.no', 'images', 'status', 'issues', 'modified at', 'modified by'];
/** A sheet's own serial number column ("S.No", "Sl. No", "Sr No", "Serial No"): exports then add no second one. */
const SERIAL_HEADER = /^(s\.?\s*no\.?|sl\.?\s*no\.?|sr\.?\s*no\.?|serial(\s*(no\.?|number))?)$/i;
const hasSerialColumn = (headers: string[]) => headers.some((h) => SERIAL_HEADER.test(h.trim()));
/**
 * Download Excel: S.No first (1, 2, 3...) and the internal Row ID as the LAST, hidden column. The Row ID is not shown,
 * but uploading the downloaded file again still updates those rows instead of adding them twice.
 */
function serialAndHiddenRowId(ws: ExcelJS.Worksheet, withSerial: boolean) {
  if (withSerial) ws.getColumn(1).alignment = { horizontal: 'left' };
  const last = ws.getColumn(ws.columnCount);
  last.hidden = true;
}

const assertShopType = (o: { handoverType?: string | null }) => {
  if (!o.handoverType || !shopTypes.includes(o.handoverType)) throw AppError.conflict('Choose Shop Details Only or Shop + Measurement first');
};

/**
 * Raw text values -> the row's shop fields (used downstream: project sites, request email). The handover shop list is
 * taken as the client's Excel (both shop types): no field is mandatory and no value is rejected, so every row is
 * VALID with no issues; a value the site rules cannot read (e.g. a landline in the mobile column) is just not mapped,
 * its cell stays as uploaded. Shop Details Only keeps no size at all.
 */
function cleanRow(values: ShopRowInput, type: string | null | undefined, _opts: { nameOptional?: boolean } = {}) {
  const n = normalise(values, { scenario: 'MEASUREMENT_REQUIRED', defaultUnit: 'ft' });
  const sized = type === 'SHOP_MEASUREMENT';
  const value: Record<string, unknown> = { ...n.value };
  if (!sized) for (const f of ['width', 'height', 'unit']) delete value[f];
  return {
    fields: Object.fromEntries(SHOP_FIELDS.map((f) => [f, value[f] ?? null])) as Record<ShopField, unknown>,
    state: 'VALID' as 'ERROR' | 'WARNING' | 'VALID',
    issues: [] as string[],
  };
}

type Extra = Record<string, string>;
const MAX_EXTRA = 40;
/** Extra (unmapped) columns: blank values dropped, keys safe for MongoDB (no dots, no leading $). */
function cleanExtra(e: Record<string, unknown> | null | undefined): Extra | undefined {
  const out: Extra = {};
  for (const [k, v] of Object.entries(e ?? {})) {
    const key = k.replace(/\./g, ' ').replace(/^\$+/, '').trim().slice(0, 120);
    const val = v == null ? '' : String(v).trim().slice(0, 500);
    if (key && val && Object.keys(out).length < MAX_EXTRA) out[key] = val;
  }
  return Object.keys(out).length ? out : undefined;
}
/** Extra columns whose value changed (history), as { header: value } before and after. */
function extraDiff(a: Extra | undefined, b: Extra | undefined) {
  const keys = [...new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})])].filter((k) => (a?.[k] ?? '') !== (b?.[k] ?? ''));
  return keys.length ? { before: Object.fromEntries(keys.map((k) => [k, a?.[k] ?? null])), after: Object.fromEntries(keys.map((k) => [k, b?.[k] ?? null])) } : null;
}

/** The filled fields of a row (history before / after values), with its extra columns. */
const snapshot = (r: Record<string, unknown>) => {
  const s: Record<string, unknown> = Object.fromEntries(SHOP_FIELDS.filter((f) => r[f] !== null && r[f] !== undefined && r[f] !== '').map((f) => [f, r[f]]));
  if (r.extra && Object.keys(r.extra).length) s.extra = r.extra;
  return s;
};
/** How a row is named in the history, so it stays recognisable after it is deleted. */
const rowLabel = (r: Record<string, unknown>) => [`Row ${r.rowNumber ?? '?'}`, r.shopName || r.dealerName].filter(Boolean).join(' · ');
const newRowId = () => new Types.ObjectId().toHexString();
const shopLog = (actor: Actor, action: string, rowId: string | null, extra: { before?: unknown; after?: unknown; note?: string; label?: string; cells?: { column: string; before?: string; after?: string }[] } = {}) => ({
  _id: new Types.ObjectId(),
  rowId,
  action,
  ...extra,
  by: new Types.ObjectId(actor.id),
  role: actor.role,
  at: new Date(),
});

/** Rows from before row ids get one, once (conditional on the same list, so a parallel change is not overwritten). */
async function ensureRowIds(orderId: Types.ObjectId | string) {
  const o = await SalesOrder.findById(orderId).select('handoverShopsArray').lean();
  const rows = o?.handoverShopsArray ?? [];
  if (!rows.some((r) => !r.rowId)) return;
  await SalesOrder.updateOne(
    { _id: orderId, handoverShopsArray: { $size: rows.length }, 'handoverShopsArray.rowId': { $in: [null, undefined] } },
    { $set: { handoverShopsArray: rows.map((r) => (r.rowId ? r : { ...r, rowId: newRowId() })) } },
  );
}

/** Row counts of the table (Total Shops = every row); the last uploaded file's name stays on it. */
async function syncShopSummary(orderId: Types.ObjectId) {
  const o = await SalesOrder.findById(orderId).select('handoverShopsArray.state shopList').lean();
  const rows = o?.handoverShopsArray ?? [];
  const count = (st: string) => rows.filter((r) => r.state === st).length;
  const prev = (o?.shopList ?? {}) as Record<string, unknown>;
  const summary = rows.length
    ? { fileId: prev.fileId ?? null, fileName: prev.fileName ?? null, uploadedBy: prev.uploadedBy ?? null, uploadedAt: prev.uploadedAt ?? null, total: rows.length, valid: count('VALID'), warning: count('WARNING'), error: count('ERROR'), duplicates: 0 }
    : null;
  await SalesOrder.updateOne({ _id: orderId }, { $set: { shopList: summary, declaredShopTotal: rows.length || null } });
}

async function findRow(orderId: Types.ObjectId, rowId: string) {
  const doc = await SalesOrder.findOne({ _id: orderId, 'handoverShopsArray.rowId': rowId }, { 'handoverShopsArray.$': 1 }).lean();
  const row = doc?.handoverShopsArray?.[0];
  if (!row) throw AppError.notFound('Shop row not found. Reload the list.');
  return row as typeof row & Record<string, unknown>;
}

type ShopRowBody = ShopRowInput & { extra?: Extra | undefined; cells?: Record<string, string> | undefined; suggestedMedia?: string[] | undefined };
/** 2026-12-31: Suggested Media Types as one text (history, Excel / PDF): "GSB - Single Side, NLB - Double Side". */
export const mediaText = (m: unknown) => ((m ?? []) as { label?: string | null }[]).map((x) => x.label).filter(Boolean).join(', ');
const mediaLog = (m: unknown) => (mediaText(m) ? { suggestedMedia: mediaText(m) } : {});

/* ------------------------- version history (snapshots of the whole table) ------------------------- */

type TableDoc = { handoverType?: string | null; handoverShopsArray?: unknown[] | null; shopColumns?: unknown; shopList?: { fileName?: string | null } | null };
const text = (v: unknown) => (v == null ? '' : String(v));
/**
 * The shop table as shown (for a version): the uploaded columns in sheet order with their cells, or the shop fields of
 * older tables; Shop + Measurement without its own size column adds the app Size. Rows keep their order and Row ID.
 */
function shopTableOf(o: TableDoc): VersionTable {
  const rows = (o.handoverShopsArray ?? []) as Record<string, any>[];
  const sized = o.handoverType === 'SHOP_MEASUREMENT';
  const size = (r: Record<string, any>) => (r.width && r.height ? `${r.width} x ${r.height}${r.unit ? ` ${r.unit}` : ''}` : '');
  const columns = columnsOf(o);
  let cols: { id: string; header: string; get: (r: Record<string, any>) => unknown }[];
  if (columns) {
    cols = columns.map((c, i) => ({ id: c.id, header: c.header.trim() || `Column ${i + 1}`, get: (r) => r.cells?.[c.id] }));
    if (sized && !hasSizeColumn(columns)) cols.push({ id: 'app:size', header: 'Size (W x H)', get: size });
  } else {
    const f = (id: string, header: string, get: (r: Record<string, any>) => unknown) => ({ id: `f:${id}`, header, get });
    cols = [
      f('shopName', 'Shop Name', (r) => r.shopName),
      f('dealerName', 'Dealer Name', (r) => r.dealerName),
      f('location', 'Location', (r) => r.location),
      f('district', 'District', (r) => r.district),
      f('address1', 'Address 1', (r) => r.address1),
      f('address2', 'Address 2', (r) => r.address2),
      f('address3', 'Address 3', (r) => r.address3),
      f('pincode', 'Pincode', (r) => r.pincode),
      f('mobile', 'Mobile', (r) => [r.mobile, r.mobileAlt].filter(Boolean).join(' / ')),
      f('gstin', 'GST No', (r) => r.gstin),
      f('contactPerson', 'Contact Person', (r) => r.contactPerson),
      ...(sized ? [f('size', 'Size (W x H)', size)] : []),
      f('boardType', 'Board Type', (r) => r.boardType),
      f('quantity', 'Qty', (r) => r.quantity),
      f('remarks', 'Remarks', (r) => r.remarks),
      f('clientSiteCode', 'Client Site Code', (r) => r.clientSiteCode),
      ...[...new Set(rows.flatMap((r) => Object.keys(r.extra ?? {})))].map((k) => ({ id: `x:${k}`, header: k, get: (r: Record<string, any>) => r.extra?.[k] })),
    ];
  }
  return {
    columns: cols.map(({ id, header }) => ({ id, header })),
    rows: rows.map((r, i) => ({
      rowId: text(r.rowId) || `row-${r.rowNumber ?? i + 1}`,
      cells: Object.fromEntries(cols.map((c): [string, string] => [c.id, text(c.get(r))]).filter(([, v]) => v.trim() !== '')),
    })),
  };
}

const TABLE_FIELDS = 'handoverType handoverShopsArray shopColumns shopList';
/** Before a change: an order with shop data but no versions yet keeps that data as V1 ("Existing data"). */
async function baselineVersion(o: { _id: Types.ObjectId; handoverType?: string | null }, actor: Actor) {
  if (!isShopType(o.handoverType)) return;
  try {
    await ensureBaselineVersion({
      orderId: o._id,
      type: o.handoverType!,
      actor,
      load: async () => {
        const doc = (await SalesOrder.findById(o._id).select(TABLE_FIELDS).lean()) as TableDoc | null;
        return doc ? { table: shopTableOf(doc), fileName: doc.shopList?.fileName ?? null } : null;
      },
    });
  } catch (e) {
    console.error('shop list baseline version failed', { orderId: String(o._id) }, e);
  }
}
/**
 * After a successful change: the table as saved becomes the next version (none when it equals the latest). The
 * change itself is already saved; a failure here is logged and never undoes or fails it.
 */
async function saveVersion(orderId: Types.ObjectId, actor: Actor, kind: VersionKind, fileName?: string | null) {
  try {
    const doc = (await SalesOrder.findById(orderId).select(TABLE_FIELDS).lean()) as TableDoc | null;
    if (!doc || !isShopType(doc.handoverType)) return;
    await recordShopVersion({ orderId, type: doc.handoverType!, table: shopTableOf(doc), kind, fileName: fileName !== undefined ? fileName : (doc.shopList?.fileName ?? null), actor });
  } catch (e) {
    console.error('shop list version save failed', { orderId: String(orderId), kind }, e);
  }
}

/** Versions of the current type; an order with shop data from before version history gets its V1 first. */
export async function shopVersions(id: string, actor: Actor) {
  const o = await SalesOrder.findOne({ _id: id, deletedAt: null }).select('handoverType').lean();
  if (o) await baselineVersion(o, actor);
  return listShopVersions(id);
}

/* ------------------------- imported columns (the sheet as uploaded) ------------------------- */

/** One column of the uploaded Excel: stable id, original header text (may be blank or repeated), and the shop field it feeds internally. */
export type ShopColumn = { id: string; header: string; field: string | null };
type Cells = Record<string, string>;
const MAX_CELL = 2000;
const MAX_COLUMNS = 150;
const MEASURE_FIELDS = ['width', 'height', 'unit'] as const;

const columnsOf = (o: { shopColumns?: unknown } | null | undefined): ShopColumn[] | null => {
  const list = (o?.shopColumns ?? null) as { id: string; header?: string | null; field?: string | null }[] | null;
  return list?.length ? list.map((c) => ({ id: c.id, header: c.header ?? '', field: c.field ?? null })) : null;
};
const hasSizeColumn = (columns: ShopColumn[]) => columns.some((c) => !!c.field && SIZED_TARGETS.includes(c.field));
/** How a column is named in the history: its header, or its position when the header is blank or repeated. */
function columnName(columns: ShopColumn[], c: ShopColumn) {
  const i = columns.indexOf(c);
  const key = c.header.trim().toLowerCase();
  if (!key) return `Column ${i + 1}`;
  return columns.filter((x) => x.header.trim().toLowerCase() === key).length > 1 ? `${c.header} (column ${i + 1})` : c.header;
}
/** Cells of the known columns as text, exactly as given (blank cells are not stored; they show empty). */
function cleanCells(cells: Record<string, unknown> | null | undefined, columns: ShopColumn[]): Cells {
  const out: Cells = {};
  for (const c of columns) {
    const v = cells?.[c.id];
    const t = v == null ? '' : String(v).slice(0, MAX_CELL);
    if (t.trim() !== '') out[c.id] = t;
  }
  return out;
}
/** Cells whose text changed, for the history (one side only for an added / deleted row). */
function cellChanges(columns: ShopColumn[], a: Cells | null, b: Cells | null) {
  return columns
    .filter((c) => (a?.[c.id] ?? '') !== (b?.[c.id] ?? ''))
    .map((c) => ({ column: columnName(columns, c), ...(a ? { before: a[c.id] ?? '' } : {}), ...(b ? { after: b[c.id] ?? '' } : {}) }));
}
/**
 * Shop fields of an imported-columns row, for the checks and everything downstream (project sites, request email,
 * duplicates). The cells are never changed by it. Shop + Measurement without a size column keeps its measurement as
 * app fields (`measure`). A sheet without a shop / dealer name column is not an error (the row is flagged only).
 */
function deriveRow(cells: Cells, columns: ShopColumn[], type: string | null | undefined, measure?: Partial<Record<(typeof MEASURE_FIELDS)[number], unknown>>) {
  const values: ShopRowInput = {};
  for (const c of columns) if (c.field && cells[c.id] && !(c.field in values)) values[c.field as keyof ShopRowInput] = cells[c.id];
  if (type === 'SHOP_MEASUREMENT' && !hasSizeColumn(columns)) for (const f of MEASURE_FIELDS) if (measure?.[f] != null && measure[f] !== '') values[f] = String(measure[f]);
  return cleanRow(values, type, { nameOptional: !columns.some((c) => !!c.field && NAME_FIELDS.includes(c.field)) });
}
/** The app measurement of a row (Shop + Measurement without a size column), for the history. */
const measureOf = (r: Record<string, unknown>) => Object.fromEntries(MEASURE_FIELDS.filter((f) => r[f] != null && r[f] !== '').map((f) => [f, r[f]]));
/** Row identity for the history: the shop / dealer name, else its first filled cell. */
const labelOf = (row: Record<string, unknown>, columns: ShopColumn[] | null) => {
  if (row.shopName || row.dealerName || !columns) return rowLabel(row);
  const first = columns.map((c) => (row.cells as Cells | undefined)?.[c.id]).find((v) => v && v.trim());
  return [`Row ${row.rowNumber ?? '?'}`, first?.slice(0, 60)].filter(Boolean).join(' · ');
};

/** Add one shop row by hand (with the imported columns when the table has them). */
export async function addShopRow(id: string, values: ShopRowBody, actor: Actor) {
  const o = await liveOrder(id);
  const slotEdit = await editableSlot(o, actor);
  assertShopType(o);
  const columns = columnsOf(o);
  const cells = columns ? cleanCells(values.cells, columns) : undefined;
  if (columns && !Object.keys(cells!).length && !MEASURE_FIELDS.some((f) => values[f])) throw new AppError(422, 'VALIDATION_ERROR', 'Fill at least one cell', [{ path: 'cells', message: 'Fill at least one cell' }]);
  await handoverRoute(o);
  await ensureRowIds(o._id);
  await baselineVersion(o, actor);
  const c = columns ? deriveRow(cells!, columns, o.handoverType, values) : cleanRow(values, o.handoverType);
  const media = await resolveSuggestedMedia(values.suggestedMedia);
  const last = await SalesOrder.findById(o._id).select('handoverShopsArray.rowNumber').lean();
  const rowNumber = Math.max(0, ...(last?.handoverShopsArray ?? []).map((r) => r.rowNumber ?? 0)) + 1;
  const row = { rowNumber, ...(slotEdit ? { slot: slotEdit } : {}), ...c.fields, ...(columns ? { cells } : { extra: cleanExtra(values.extra) }), ...(media.length ? { suggestedMedia: media } : {}), state: c.state, issues: c.issues, rowId: newRowId(), updatedAt: new Date(), updatedBy: new Types.ObjectId(actor.id) };
  const log = columns
    ? shopLog(actor, 'ADD', row.rowId, { after: { ...measureOf(row), ...mediaLog(media) }, cells: cellChanges(columns, null, cells!), label: labelOf(row, columns) })
    : shopLog(actor, 'ADD', row.rowId, { after: { ...snapshot(row), ...mediaLog(media) }, label: rowLabel(row) });
  const r = await SalesOrder.updateOne(slotEdit ? { _id: o._id } : openFilter(o, actor), {
    $push: { handoverShopsArray: row, handoverShopLogs: log },
    $set: { updatedBy: actor.id },
  });
  if (!r.matchedCount) assertNotHandedOver({ csAssignee: true });
  await syncShopSummary(o._id);
  await saveVersion(o._id, actor, 'ADD');
  return row;
}

/** Edit a shop row: the changed cells / fields are logged with their old and new values. */
export async function updateShopRow(id: string, rowId: string, values: ShopRowBody, actor: Actor) {
  const o = await liveOrder(id);
  const slotEdit = await editableSlot(o, actor);
  assertShopType(o);
  const before = await findRow(o._id, rowId);
  assertRowInSlot(before, slotEdit);
  const columns = columnsOf(o);
  // 2026-12-31: Suggested Media Types (omitted = unchanged); a change is logged like any other field.
  const oldMedia = (before.suggestedMedia ?? []) as unknown[];
  const newMedia = values.suggestedMedia === undefined ? oldMedia : await resolveSuggestedMedia(values.suggestedMedia);
  const mediaChanged = mediaText(oldMedia) !== mediaText(newMedia);
  const mediaBefore = mediaChanged ? { suggestedMedia: mediaText(oldMedia) || null } : {};
  const mediaAfter = mediaChanged ? { suggestedMedia: mediaText(newMedia) || null } : {};
  let c: ReturnType<typeof cleanRow>;
  let set: Record<string, unknown>;
  let log: ReturnType<typeof shopLog>;
  if (columns) {
    const oldCells = cleanCells(before.cells as Cells | undefined, columns);
    const newCells = values.cells === undefined ? oldCells : cleanCells(values.cells, columns);
    const measure = Object.fromEntries(MEASURE_FIELDS.map((f) => [f, values[f] !== undefined ? values[f] : before[f]]));
    c = deriveRow(newCells, columns, o.handoverType, measure);
    const cellsChanged = cellChanges(columns, oldCells, newCells);
    const appChanged = hasSizeColumn(columns) ? [] : MEASURE_FIELDS.filter((f) => String(before[f] ?? '') !== String(c.fields[f] ?? ''));
    if (!cellsChanged.length && !appChanged.length && !mediaChanged) return before;
    set = { 'handoverShopsArray.$.cells': newCells };
    log = shopLog(actor, 'EDIT', rowId, {
      cells: cellsChanged,
      ...(appChanged.length || mediaChanged ? { before: { ...Object.fromEntries(appChanged.map((f) => [f, before[f] ?? null])), ...mediaBefore }, after: { ...Object.fromEntries(appChanged.map((f) => [f, c.fields[f]])), ...mediaAfter } } : {}),
      label: labelOf({ ...before, ...c.fields, cells: newCells }, columns),
    });
  } else {
    c = cleanRow(values, o.handoverType);
    const changed = SHOP_FIELDS.filter((f) => String(before[f] ?? '') !== String(c.fields[f] ?? ''));
    const oldExtra = cleanExtra(before.extra as Extra | undefined);
    const newExtra = values.extra === undefined ? oldExtra : cleanExtra(values.extra);
    const extraChange = extraDiff(oldExtra, newExtra);
    if (!changed.length && !extraChange && !mediaChanged) return before;
    set = { 'handoverShopsArray.$.extra': newExtra ?? null };
    log = shopLog(actor, 'EDIT', rowId, {
      before: { ...Object.fromEntries(changed.map((f) => [f, before[f] ?? null])), ...(extraChange ? { extra: extraChange.before } : {}), ...mediaBefore },
      after: { ...Object.fromEntries(changed.map((f) => [f, c.fields[f]])), ...(extraChange ? { extra: extraChange.after } : {}), ...mediaAfter },
      label: rowLabel({ ...before, ...c.fields }),
    });
  }
  await handoverRoute(o);
  await baselineVersion(o, actor);
  if (mediaChanged) set['handoverShopsArray.$.suggestedMedia'] = newMedia;
  Object.assign(set, { 'handoverShopsArray.$.state': c.state, 'handoverShopsArray.$.issues': c.issues, 'handoverShopsArray.$.updatedAt': new Date(), 'handoverShopsArray.$.updatedBy': actor.id, updatedBy: actor.id });
  for (const f of SHOP_FIELDS) set[`handoverShopsArray.$.${f}`] = c.fields[f];
  const r = await SalesOrder.updateOne({ ...(slotEdit ? { _id: o._id } : openFilter(o, actor)), 'handoverShopsArray.rowId': rowId }, { $set: set, $push: { handoverShopLogs: log } });
  if (!r.matchedCount) assertNotHandedOver({ csAssignee: true });
  await syncShopSummary(o._id);
  await saveVersion(o._id, actor, 'EDIT');
  return findRow(o._id, rowId);
}

/** Delete a shop row; its images are erased and its values kept in the row history. */
export async function deleteShopRow(id: string, rowId: string, actor: Actor) {
  const o = await liveOrder(id);
  const slotEdit = await editableSlot(o, actor);
  await handoverRoute(o);
  const before = await findRow(o._id, rowId);
  assertRowInSlot(before, slotEdit);
  await baselineVersion(o, actor);
  const columns = columnsOf(o);
  const log = columns
    ? shopLog(actor, 'DELETE', rowId, { before: measureOf(before), cells: cellChanges(columns, cleanCells(before.cells as Cells | undefined, columns), null), label: labelOf(before, columns) })
    : shopLog(actor, 'DELETE', rowId, { before: snapshot(before), label: rowLabel(before) });
  const r = await SalesOrder.updateOne(slotEdit ? { _id: o._id } : openFilter(o, actor), {
    $pull: { handoverShopsArray: { rowId } },
    $push: { handoverShopLogs: log },
    $set: { updatedBy: actor.id },
  });
  if (!r.matchedCount) assertNotHandedOver({ csAssignee: true });
  for (const f of (before.attachments ?? []) as StoredFile[]) await eraseStoredFile(f, actor, ownerOf(o._id));
  await syncShopSummary(o._id);
  await saveVersion(o._id, actor, 'DELETE');
  return { rowId, deleted: true };
}

/** Changes of one row (or of the whole table), newest first. */
export async function shopHistory(id: string, rowId?: string) {
  const o = await SalesOrder.findOne({ _id: id, deletedAt: null }).select('handoverShopLogs').populate('handoverShopLogs.by', 'name role').lean();
  if (!o) throw AppError.notFound('Order not found');
  return (o.handoverShopLogs ?? [])
    .filter((l) => !l.type && (!rowId || l.rowId === rowId))
    .sort((a, b) => (b.at?.getTime() ?? 0) - (a.at?.getTime() ?? 0))
    .slice(0, 300);
}

/** Files attached to shop rows (erased when the table is cleared). */
async function rowFiles(orderId: Types.ObjectId) {
  const doc = await SalesOrder.findById(orderId).select('handoverShopsArray.attachments').lean();
  return (doc?.handoverShopsArray ?? []).flatMap((x) => (x.attachments ?? []) as StoredFile[]);
}

/** Shop + Measurement: up to 10 images per shop row. Allowed before and after handover. */
export async function addShopFiles(id: string, rowId: string, files: UploadedFile[], actor: Actor) {
  if (!files.length) throw new AppError(422, 'VALIDATION_ERROR', 'Choose at least one image', [{ path: 'files', message: 'Choose at least one image' }]);
  const bad = files.find((f) => !IMAGE_RE.test(f.originalname));
  if (bad) throw AppError.badRequest(`${bad.originalname}: shop images must be JPG, PNG or WEBP`);
  const o = await liveOrder(id);
  if (isCs(actor) && !csCompletes(o, actor) && !csOwns(o, actor)) throw AppError.forbidden('Only the assigned Client Servicing person can add shop images while completing the handover details.');
  if (o.handoverType !== 'SHOP_MEASUREMENT') throw AppError.conflict('Shop images are for Shop + Measurement handovers');
  await handoverRoute(o);
  const row = await findRow(o._id, rowId);
  const has = (row.attachments ?? []).length;
  if (has + files.length > MAX_ROW_IMAGES) throw AppError.conflict(`Up to ${MAX_ROW_IMAGES} images per shop (this one has ${has}).`);
  const stored: StoredFile[] = [];
  try {
    for (const f of files) stored.push(await storeHandoverFile(o, f, actor, 'SALES_HANDOVER_DOCUMENT', true));
    // Conditional on the count, so two uploads at once cannot pass the limit together.
    const r = await SalesOrder.updateOne(
      { _id: o._id, handoverShopsArray: { $elemMatch: { rowId, $or: [{ attachments: { $exists: false } }, { attachments: { $size: has } }, { attachments: null }] } } },
      {
        $push: { 'handoverShopsArray.$.attachments': { $each: stored }, handoverShopLogs: shopLog(actor, 'IMAGE_ADD', rowId, { note: stored.map((x) => x.name).join(', ') }) },
        $set: { 'handoverShopsArray.$.updatedAt': new Date(), 'handoverShopsArray.$.updatedBy': actor.id, updatedBy: actor.id },
      },
    );
    if (!r.matchedCount) throw AppError.conflict('The images of this shop changed meanwhile. Reload and try again.');
  } catch (e) {
    await discardStoredFiles(stored);
    throw e;
  }
  return findRow(o._id, rowId);
}

export async function removeShopFile(id: string, rowId: string, fileId: string, actor: Actor) {
  const o = await liveOrder(id);
  assertEditable(o, actor);
  await handoverRoute(o);
  const row = await findRow(o._id, rowId);
  const file = ((row.attachments ?? []) as StoredFile[]).find((a) => String(a.fileId) === fileId);
  if (!file) throw AppError.notFound('Image not found');
  const r = await SalesOrder.updateOne(
    { ...openFilter(o, actor), 'handoverShopsArray.rowId': rowId },
    {
      $pull: { 'handoverShopsArray.$.attachments': { fileId: file.fileId } },
      $push: { handoverShopLogs: shopLog(actor, 'IMAGE_REMOVE', rowId, { note: file.name ?? 'image' }) },
      $set: { 'handoverShopsArray.$.updatedAt': new Date(), 'handoverShopsArray.$.updatedBy': actor.id },
    },
  );
  if (!r.matchedCount) assertNotHandedOver({ csAssignee: true });
  await eraseStoredFile(file, actor, ownerOf(o._id));
  return findRow(o._id, rowId);
}

/** Shop rows, filtered by state and paged (the list can be thousands of rows), with who changed each row last. */
export async function listShops(id: string, q: { page: number; limit: number; state?: 'VALID' | 'WARNING' | 'ERROR' | undefined; slot?: number | undefined; q?: string | undefined }) {
  await ensureRowIds(id);
  const o = await SalesOrder.findOne({ _id: id, deletedAt: null }).select('handoverType handoverShopsArray shopColumns').lean();
  if (!o) throw AppError.notFound('Order not found');
  if (!isShopType(o.handoverType)) return { items: [], meta: { page: q.page, limit: q.limit, total: 0, totalPages: 1, columns: null } };
  // 2027-01-01: case-insensitive partial search over every value of the row (all uploaded columns, the shop fields, extra columns, media).
  const term = q.q?.trim().toLowerCase();
  const hit = (r: Record<string, any>) => {
    if (!term) return true;
    const values = [...Object.values(r.cells ?? {}), ...SHOP_FIELDS.map((f) => r[f]), ...Object.values(r.extra ?? {}), mediaText(r.suggestedMedia)];
    return values.some((v) => v != null && String(v).toLowerCase().includes(term));
  };
  const rows = (o.handoverShopsArray ?? []).filter((r) => (!q.state || r.state === q.state) && (!q.slot || slotOfRow(r) === q.slot) && hit(r as Record<string, any>));
  const page = rows.slice((q.page - 1) * q.limit, q.page * q.limit);
  const ids = [...new Set(page.map((r) => r.updatedBy && String(r.updatedBy)).filter(Boolean))] as string[];
  const names = new Map((await User.find({ _id: { $in: ids } }).select('name').lean()).map((u) => [String(u._id), u.name]));
  const items = page.map((r) => ({ ...r, updatedByName: r.updatedBy ? (names.get(String(r.updatedBy)) ?? null) : null }));
  // columns: the imported columns in sheet order (null for tables from before them).
  return { items, meta: { page: q.page, limit: q.limit, total: rows.length, totalPages: Math.max(1, Math.ceil(rows.length / q.limit)), columns: columnsOf(o) } };
}

/**
 * Blank shop list in the columns the project site import understands. Shop + Measurement carries Size (W x H);
 * Shop Details Only is the same list without Size.
 */
export const shopTemplate = (type: 'SHOP_DETAILS' | 'SHOP_MEASUREMENT' = 'SHOP_MEASUREMENT') =>
  buildTemplate('CLIENT_PROVIDED', type === 'SHOP_DETAILS' ? ['size'] : []);

async function storeHandoverFile(o: CsInput & { _id: Types.ObjectId; orderNo: string; client?: unknown; clientDetails?: unknown }, file: UploadedFile, actor: Actor, category: 'SALES_HANDOVER_DOCUMENT' | 'SALES_HANDOVER_VOICE_NOTE' = 'SALES_HANDOVER_DOCUMENT', shopList = false, slotUpload = false) {
  const client = { name: await clientNameOf(o) };
  // Shop list files (Excel, shop images) of the assigned Client Servicing person completing a handover sent without
  // details are stored without sales:write; everything else (chat files included) keeps the category permission.
  // Their own leads (active flow): every handover file (shop list, images, chat files), as the BD stores them.
  // 2026-12-20: a Slot upload (extra shops) is checked by assertSlotUploader before this.
  const workflowAuthorized = (shopList && csCompletes(o, actor)) || csOwns(o, actor) || slotUpload;
  return storeEmbeddedFile({ category, clientName: client?.name ?? 'Client', folderKey: o.orderNo, file, actor, owner: ownerOf(o._id), workflowAuthorized });
}

const NAME_FIELDS: readonly string[] = ['shopName', 'dealerName'];
const HEADER_SCAN = 15;
const SIZED_TARGETS: readonly string[] = ['width', 'height', 'size', 'unit'];
/** Columns the app adds to Download Excel (ignored when that file is uploaded again, unless the sheet has them). */
const EXPORT_APP = ['size (w x h)', 'unit', 'suggested media types'];
/** 2026-12-31: exports carry a Suggested Media Types column only when some shop has suggestions (older lists unchanged). */
const hasMedia = (rows: unknown[] | null | undefined) => (rows ?? []).some((r) => ((r as { suggestedMedia?: unknown[] }).suggestedMedia ?? []).length > 0);

/** Header cells made non-blank and unique ("Column 3", "Mobile (2)"): internal keys for the field mapping only. */
function headerNames(cells: string[], width: number) {
  const seen = new Map<string, number>();
  return Array.from({ length: width }, (_, i) => {
    const base = (cells[i] ?? '').replace(/\./g, ' ').replace(/^\$+/, '').replace(/\s+/g, ' ').trim().slice(0, 120) || `Column ${i + 1}`;
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return n > 1 ? `${base} (${n})` : base;
  });
}

/** The likeliest header row of a sheet: the most recognised columns, one of them a shop or dealer name. */
function detectHeader(g: SheetGrid): { index: number; score: number } | null {
  let best: { index: number; score: number } | null = null;
  g.rows.slice(0, HEADER_SCAN).forEach((r, index) => {
    const known = Object.values(autoMap(headerNames(r.cells, r.cells.length))).filter((t) => t !== 'extra' && t !== 'ignore');
    if (known.some((t) => NAME_FIELDS.includes(t)) && (!best || known.length > best.score)) best = { index, score: known.length };
  });
  return best;
}

/**
 * Header row when no shop / dealer column is recognised: the first row (within the scan) with at least two different
 * values that fills at least half of the sheet's width. A title row above the table (one merged text, repeated in
 * every cell, e.g. "ADINN | MADURAI RECCE …") is skipped this way.
 */
function fallbackHeader(g: SheetGrid): number {
  const scan = g.rows.slice(0, HEADER_SCAN);
  const width = Math.max(1, ...scan.map((r) => r.cells.filter((c) => String(c ?? '').trim()).length));
  const i = scan.findIndex((r) => {
    const vals = r.cells.map((c) => String(c ?? '').trim()).filter(Boolean);
    return new Set(vals.map((v) => v.toLowerCase())).size >= 2 && vals.length * 2 >= width;
  });
  return i < 0 ? 0 : i;
}

/** Several sheets: the one whose header is recognised best, else the one with the most rows (never asked). */
function pickSheet(sheets: SheetGrid[]): SheetGrid {
  const scored = sheets.map((g) => ({ g, score: detectHeader(g)?.score ?? -1 }));
  return scored.sort((a, b) => b.score - a.score || b.g.rows.length - a.g.rows.length)[0]!.g;
}

type UploadOptions = { sheet?: string | undefined; headerRow?: number | undefined; mapping?: Record<string, string> | undefined; preview?: boolean | undefined };

/**
 * The table to import, as the sheet has it: the sheet, its header row (original header texts, blank and repeated ones
 * included, in sheet order), and the data rows with every cell as displayed (fully blank rows are skipped). `keys` /
 * `mapping` only say which column feeds which shop field internally; they never rename, merge or drop a column.
 * Several sheets with data and no single list among them: 422 SHOP_MAPPING_REQUIRED with a preview so the BD picks the
 * sheet (and, if needed, the header row).
 */
export function resolveImport(grids: SheetGrid[], opts: UploadOptions, type: string | null | undefined) {
  const filled = grids.filter((g) => g.rows.length);
  if (!filled.length) throw AppError.badRequest('The file is empty: no sheet has any rows.');
  const fields = MAPPABLE.filter((f) => type === 'SHOP_MEASUREMENT' || !SIZED_TARGETS.includes(f));
  const ask = (sheet: SheetGrid, headerIndex: number, message: string, headers: string[], mapping: Record<string, MapTarget>): never => {
    throw new AppError(422, 'SHOP_MAPPING_REQUIRED', message, {
      preview: {
        sheets: filled.map((g) => ({ name: g.name, rows: g.rows.length })),
        sheet: sheet.name,
        headerRow: sheet.rows[headerIndex]?.rowNumber ?? null,
        rows: sheet.rows.slice(0, 8).map((r) => ({ rowNumber: r.rowNumber, cells: r.cells.slice(0, 40) })),
        headers,
        mapping,
        problems: [],
        fields,
      },
    });
  };

  let sheet: SheetGrid | undefined;
  if (opts.sheet) {
    sheet = filled.find((g) => g.name === opts.sheet);
    if (!sheet) throw new AppError(422, 'VALIDATION_ERROR', `Sheet "${opts.sheet}" was not found or is empty`, [{ path: 'sheet', message: 'Choose another sheet' }]);
  } else if (filled.length === 1) sheet = filled[0];
  else {
    // A notes / instructions sheet has no rows below a header: the one sheet that has them is the list.
    const lists = filled.filter((g) => g.rows.length > 1);
    if (lists.length === 1) sheet = lists[0];
  }
  // Several sheets with data: the shop list is picked automatically (no sheet chooser).
  if (!sheet) sheet = pickSheet(filled);

  const headerIndex = opts.headerRow ? sheet.rows.findIndex((r) => r.rowNumber === opts.headerRow) : (detectHeader(sheet)?.index ?? fallbackHeader(sheet));
  if (headerIndex < 0) throw new AppError(422, 'VALIDATION_ERROR', `Row ${opts.headerRow} is blank or outside the sheet`, [{ path: 'headerRow', message: 'Choose another header row' }]);
  const dataRows = sheet.rows.slice(headerIndex + 1);
  const headerCells = sheet.rows[headerIndex]!.cells;
  const width = Math.min(MAX_COLUMNS, Math.max(headerCells.length, ...dataRows.map((r) => r.cells.length)));
  const headers = Array.from({ length: width }, (_, i) => headerCells[i] ?? '');
  const keys = headerNames(headerCells, width);

  let mapping: Record<string, MapTarget>;
  if (opts.mapping) {
    const allowed = new Set<string>(fields);
    const used = new Set<string>();
    mapping = Object.fromEntries(
      keys.map((k) => {
        const t = opts.mapping![k] ?? '';
        const ok = allowed.has(t) && !used.has(t);
        if (ok) used.add(t);
        return [k, (ok ? t : 'extra') as MapTarget];
      }),
    );
  } else {
    mapping = autoMap(keys);
    // Shop Details Only has no size: such a column is kept as a plain column.
    for (const k of keys) if (mapping[k] !== 'extra' && !fields.includes(mapping[k] as MappableField)) mapping[k] = 'extra';
  }
  if (opts.preview) return ask(sheet, headerIndex, 'Check the sheet and header row, then import.', keys, mapping);
  if (!dataRows.length) throw new AppError(422, 'VALIDATION_ERROR', 'The sheet has a header row but no rows below it', [{ path: 'file', message: 'No data rows' }]);
  if (dataRows.length > MAX_ROWS) throw AppError.badRequest(`Too many rows (limit ${MAX_ROWS}). Split the file and upload it in parts.`);
  return {
    sheet: sheet.name,
    headers,
    keys,
    mapping,
    rows: dataRows.map((r) => ({ rowNumber: r.rowNumber, cells: Array.from({ length: width }, (_, i) => r.cells[i] ?? '') })),
  };
}

/** A row from before imported columns, as cells of the new columns (from its fields and extra columns). */
function legacyCells(r: Record<string, unknown>, columns: ShopColumn[]): Cells {
  const extra = (r.extra ?? {}) as Record<string, string>;
  const cells: Cells = {};
  for (const c of columns) {
    let v: unknown = c.field === 'size' ? (r.width && r.height ? `${r.width}x${r.height}` : null) : c.field ? r[c.field] : null;
    if (v == null || v === '') v = extra[c.header.trim()];
    if (v != null && v !== '') cells[c.id] = String(v);
  }
  return cells;
}

/**
 * Shop list Excel (.xlsx / .xls) or CSV, imported as the sheet is: its columns (original headers, order, blank and
 * repeated headers) become the table's columns, and every cell is kept as Excel displays it. Recognisable columns also
 * feed the shop fields used for the checks and downstream; nothing is renamed, merged or hidden, and a missing
 * template column never rejects the file. Rows are ADDED (columns matched by header, new ones appended); a row with a
 * "Row ID" of the downloaded Excel updates that row instead (its images stay). Every change is logged.
 */
/**
 * 2026-12-20: Slot 2, 3... extra shops. Only after the order went to the Recce team (Operations); by the assigned Client Servicing
 * person (or the one who owns the lead), or Super Admin. Every row of the file is a new shop of the next slot.
 */
const assertSlotUploader = (o: CsInput, actor: Actor) => {
  if (!o.recce?.assignee) throw AppError.conflict('Send the first shop list to Operations (assign the Recce team) before adding more shops');
  if (actor.role === 'SUPER_ADMIN') return;
  if (!isCs(actor) || !((o.csAssignee && String(o.csAssignee) === actor.id) || (o.createdBy && String(o.createdBy) === actor.id))) throw AppError.forbidden('Only the Client Servicing person of this order can add more shops');
};
const slotOfRow = (r: { slot?: number | null }) => r.slot ?? 1;

/**
 * 2026-12-21: the latest extra slot (Slot 2+) stays editable (Add / Edit / Delete row) by its uploader until Operations extract it.
 * Returns null when the normal handover rules allow the edit, else the open slot number; throws when neither allows it.
 */
async function editableSlot(o: CsInput & { _id: Types.ObjectId; recce?: { assignee?: unknown; project?: unknown } | null }, actor: Actor): Promise<number | null> {
  try {
    assertEditable(o, actor);
    return null;
  } catch (e) {
    if (!o.recce?.assignee) throw e;
    try { assertSlotUploader(o, actor); } catch { throw e; }
    const d = await SalesOrder.findById(o._id).select('handoverShopsArray.slot').lean();
    const last = Math.max(1, ...(d?.handoverShopsArray ?? []).map(slotOfRow));
    if (last < 2) throw e;
    if (o.recce.project && (await Site.exists({ project: o.recce.project, slot: last, deletedAt: null }))) {
      throw AppError.conflict(`Slot ${last} is already extracted by Operations, so it is locked. Upload a new slot for more shops.`);
    }
    return last;
  }
}
/** In slot edit mode only the open slot's rows can change. */
const assertRowInSlot = (row: { slot?: number | null }, slotEdit: number | null) => {
  if (slotEdit && slotOfRow(row) !== slotEdit) throw AppError.forbidden(`Only Slot ${slotEdit} rows can be changed now; earlier slots are with Operations.`);
};

export async function uploadShopSlot(id: string, file: UploadedFile | undefined, actor: Actor, opts: UploadOptions = {}) {
  const o = await liveOrder(id);
  assertSlotUploader(o, actor);
  const doc = await SalesOrder.findById(o._id).select('handoverShopsArray.slot').lean();
  const slot = Math.max(1, ...(doc?.handoverShopsArray ?? []).map(slotOfRow)) + 1;
  const out = await uploadShopList(id, file, actor, opts, slot);
  if (!opts.preview && (out as { imported?: unknown }).imported) {
    const p = await SalesOrder.findById(o._id).select('recce orderNo').lean();
    const added = (out as { imported: { added: number } }).imported.added;
    const recce = (p as { recce?: { assignee?: unknown; project?: unknown } } | null)?.recce;
    // 2026-12-21: the client's list grew, so the project's expected shop count grows with it.
    if (recce?.project && added > 0) await Project.updateOne({ _id: recce.project, expectedShops: { $ne: null } }, { $inc: { expectedShops: added } });
    void notify({
      kind: 'COST_APPROVAL', recipients: [recce?.assignee].filter(Boolean) as never[], actorId: actor.id,
      title: `Slot ${slot}: ${added} more shops`, body: `Client Servicing added ${added} shops (Slot ${slot}) to ${o.orderNo}. Extract them from the attachments, verify and run the recce engine for this slot.`,
      dedupe: (r) => `shop-slot:${String(o._id)}:${slot}:${r}`,
    }).catch(() => undefined);
  }
  return { ...(out as object), slot };
}

export async function uploadShopList(id: string, file: UploadedFile | undefined, actor: Actor, opts: UploadOptions = {}, slot?: number) {
  if (!file) throw new AppError(422, 'VALIDATION_ERROR', 'Choose the shop list file', [{ path: 'file', message: 'Choose the shop list file' }]);
  // Shop list: Excel only (the uploader takes the same two types).
  if (!/\.(xlsx|xls)$/i.test(file.originalname)) throw new AppError(422, 'VALIDATION_ERROR', 'Upload an Excel file (.xlsx or .xls)', [{ path: 'file', message: 'Upload an Excel file (.xlsx or .xls)' }]);
  const o = await liveOrder(id);
  if (slot) assertSlotUploader(o, actor); else assertEditable(o, actor);
  assertShopType(o);
  await ensureRowIds(o._id);
  await baselineVersion(o, actor);

  const parsed = resolveImport(await readGrids(file.buffer, file.originalname), opts, o.handoverType);
  const doc = await SalesOrder.findById(o._id).select('handoverShopsArray shopColumns shopList.fileHash').lean();
  // The same file again (e.g. a retry after a slow response) would add every row twice.
  const fileHash = createHash('sha256').update(file.buffer).digest('hex');
  if (doc?.shopList?.fileHash === fileHash) throw new AppError(409, 'SHOP_LIST_ALREADY_IMPORTED', 'This file is already imported: its rows are in the table. Edit the rows there, or upload a changed file.');
  const existing = columnsOf(doc);
  const columns: ShopColumn[] = existing ? [...existing] : [];
  let nextCol = Math.max(0, ...columns.map((c) => Number(c.id.slice(1)) || 0));
  const usedFields = new Set(columns.map((c) => c.field).filter(Boolean));
  const norm = (h: string) => h.trim().toLowerCase();
  // Download Excel carries "Row ID" and app columns (status, images...): those are not sheet columns.
  const fromExport = parsed.headers.some((h) => norm(h) === 'row id');
  let rowIdIdx = -1;
  const seenHeader = new Map<string, number>();
  const colOfIdx = parsed.headers.map((h, i) => {
    const key = norm(h);
    if (fromExport && key === 'row id' && rowIdIdx < 0) {
      rowIdIdx = i;
      return null;
    }
    const n = seenHeader.get(key) ?? 0;
    seenHeader.set(key, n + 1);
    const match = columns.filter((c) => norm(c.header) === key)[n];
    if (match) return match.id;
    if (fromExport && (EXPORT_ONLY.includes(key) || EXPORT_APP.includes(key))) return null;
    if (columns.length >= MAX_COLUMNS) throw AppError.badRequest(`The shop table can have up to ${MAX_COLUMNS} columns.`);
    const target = parsed.mapping[parsed.keys[i]!];
    const field = target && target !== 'extra' && target !== 'ignore' && !usedFields.has(target) ? target : null;
    if (field) usedFields.add(field);
    const col: ShopColumn = { id: `c${++nextCol}`, header: h, field };
    columns.push(col);
    return col.id;
  });

  // Rows from before imported columns get cells for the new columns, so the table stays one table.
  const current = (doc?.handoverShopsArray ?? []).map((r) => (existing || (r as { cells?: unknown }).cells ? r : { ...r, cells: legacyCells(r as unknown as Record<string, unknown>, columns) }));
  const byId = new Map(current.map((r) => [r.rowId!, r as typeof r & Record<string, unknown>]));
  let next = Math.max(0, ...current.map((r) => r.rowNumber ?? 0));
  const now = new Date();
  const updates = new Map<string, Record<string, unknown>>();
  const added: Record<string, unknown>[] = [];
  const logs: ReturnType<typeof shopLog>[] = [];
  /** Rows of the file that came in with problems (Excel line, table row), so the BD can fix them in the table. */
  const flagged: { line: number; row: number; state: string; issues: string[] }[] = [];
  const source = `${file.originalname} (${parsed.sheet})`;
  for (const row of parsed.rows) {
    const fileCells: Cells = {};
    const inFile = new Set<string>();
    row.cells.forEach((v, i) => {
      const cid = colOfIdx[i];
      if (!cid) return;
      inFile.add(cid);
      if (v.trim() !== '') fileCells[cid] = v.slice(0, MAX_CELL);
    });
    const rid = rowIdIdx >= 0 ? (row.cells[rowIdIdx] ?? '').trim() : '';
    // A Slot upload only adds shops: rows of the earlier slots are never changed by it.
    const prev = rid && !slot ? byId.get(rid) : undefined;
    if (prev) {
      const oldCells = cleanCells(prev.cells as Cells | undefined, columns);
      const newCells = { ...oldCells };
      for (const cid of inFile) {
        if (fileCells[cid] !== undefined) newCells[cid] = fileCells[cid];
        else delete newCells[cid];
      }
      const changes = cellChanges(columns, oldCells, newCells);
      if (!changes.length) continue;
      const c = deriveRow(newCells, columns, o.handoverType, prev);
      updates.set(rid, { ...c.fields, cells: newCells, state: c.state, issues: c.issues, updatedAt: now, updatedBy: new Types.ObjectId(actor.id) });
      logs.push(shopLog(actor, 'EDIT', rid, { cells: changes, note: `From ${source}`, label: labelOf({ ...prev, ...c.fields, cells: newCells }, columns) }));
      if (c.state !== 'VALID') flagged.push({ line: row.rowNumber, row: prev.rowNumber ?? 0, state: c.state, issues: c.issues });
      continue;
    }
    if (!Object.keys(fileCells).length) continue;
    const c = deriveRow(fileCells, columns, o.handoverType);
    const { state, issues } = c;
    const rowNumber = ++next;
    const fresh = { rowNumber, ...c.fields, cells: fileCells, state, issues, rowId: newRowId(), updatedAt: now, updatedBy: new Types.ObjectId(actor.id), ...(slot ? { slot } : {}) };
    added.push(fresh);
    logs.push(shopLog(actor, 'ADD', fresh.rowId, { cells: cellChanges(columns, null, fileCells), note: `From ${source}`, label: labelOf(fresh, columns) }));
    if (state !== 'VALID') flagged.push({ line: row.rowNumber, row: rowNumber, state, issues });
  }
  if (!added.length && !updates.size) throw AppError.badRequest('Nothing to add: the file has no new or changed rows.');

  const merged = [...current.map((r) => (updates.has(r.rowId!) ? { ...r, ...updates.get(r.rowId!) } : r)), ...added];
  const stored = await storeHandoverFile(o, file, actor, 'SALES_HANDOVER_DOCUMENT', true, !!slot);
  // Large imports keep one summary entry instead of a log line per row.
  const history = logs.length <= 500 ? logs : [];
  history.push(shopLog(actor, 'IMPORT', null, { note: `${source}: ${added.length} added, ${updates.size} updated` }));
  const count = (st: string) => merged.filter((r) => r.state === st).length;
  // The summary is written whole: a dotted "shopList.x" path cannot be set while shopList is null (a new or cleared
  // table), which made MongoDB reject the first upload of every order.
  const shopList = { fileId: stored.fileId, fileName: file.originalname.slice(0, 200), uploadedBy: new Types.ObjectId(actor.id), uploadedAt: now, fileHash, total: merged.length, valid: count('VALID'), warning: count('WARNING'), error: count('ERROR'), duplicates: 0 };
  const r = await SalesOrder.updateOne(
    { ...(slot ? { _id: o._id } : openFilter(o, actor)), handoverShopsArray: { $size: current.length } },
    {
      $set: { handoverShopsArray: merged, shopColumns: columns, shopList, declaredShopTotal: merged.length, handoverUpdatedAt: now, updatedBy: actor.id },
      $push: {
        handoverShopLogs: { $each: history },
        handoverDocumentsArray: { kind: 'SHOP_LIST', file: stored, uploadedBy: actor.id, role: actor.role, createdAt: now, ...(slot ? { slot, afterHandover: true } : {}) },
      },
    },
  ).catch(async (e: unknown) => {
    await discardStoredFiles([stored]);
    throw e;
  });
  if (!r.matchedCount) {
    await discardStoredFiles([stored]);
    throw AppError.conflict('The shop list changed meanwhile (or the order was handed over). Reload and upload again.');
  }
  await recordAudit({ actor, action: 'UPLOAD', entity: 'SalesOrder', entityId: o._id, reason: `Shop list ${source}: ${added.length} rows added, ${updates.size} updated` });
  await saveVersion(o._id, actor, 'UPLOAD', shopList.fileName);
  return {
    ...(await getHandover(id)),
    imported: {
      added: added.length,
      updated: updates.size,
      sheet: parsed.sheet,
      columns: columns.length,
      flaggedCount: flagged.length,
      flagged: flagged.slice(0, 100),
    },
  };
}

/** Clears the whole shop table (before handover only); the rows stay in the history. */
export async function removeShopList(id: string, actor: Actor) {
  const o = await liveOrder(id);
  assertEditable(o, actor);
  await handoverRoute(o);
  const doc = await SalesOrder.findById(o._id).select('handoverShopsArray').lean();
  const count = doc?.handoverShopsArray?.length ?? 0;
  const oldRowFiles = await rowFiles(o._id);
  await baselineVersion(o, actor);
  const r = await SalesOrder.updateOne(openFilter(o, actor), {
    $set: { handoverShopsArray: [], shopColumns: null, shopList: null, declaredShopTotal: null, updatedBy: actor.id },
    $push: { handoverShopLogs: shopLog(actor, 'CLEAR', null, { note: `${count} row${count === 1 ? '' : 's'} cleared` }) },
  });
  if (!r.matchedCount) assertNotHandedOver({ csAssignee: true });
  for (const f of oldRowFiles) await eraseStoredFile(f, actor, ownerOf(o._id));
  // Clear All: an empty version (previous versions stay).
  if (count) await saveVersion(o._id, actor, 'CLEAR', null);
  return getHandover(id);
}

/**
 * 2026-12-22: Clear All of the open extra slot (Slot 2+, not extracted by Operations yet): only that slot's rows and its shop-list
 * document go; Slot 1 and the other slots stay. The next Slot upload then lands in the same slot number (max slot + 1).
 */
export async function clearShopSlot(id: string, actor: Actor) {
  const o = await liveOrder(id);
  const slot = await editableSlot(o, actor);
  if (!slot) throw AppError.conflict('Only an extra slot (Slot 2 or later) that Operations have not extracted yet can be cleared here.');
  await handoverRoute(o);
  const doc = await SalesOrder.findById(o._id).select('handoverShopsArray handoverDocumentsArray recce').lean();
  const gone = (doc?.handoverShopsArray ?? []).filter((r) => slotOfRow(r as { slot?: number | null }) === slot);
  if (!gone.length) throw AppError.conflict(`Slot ${slot} has no shops to clear.`);
  const docs = ((doc as { handoverDocumentsArray?: { kind?: string; slot?: number | null; file?: StoredFile }[] } | null)?.handoverDocumentsArray ?? []).filter((d) => d.kind === 'SHOP_LIST' && d.slot === slot);
  await baselineVersion(o, actor);
  const r = await SalesOrder.updateOne(
    { _id: o._id, handoverShopsArray: { $elemMatch: { slot } } },
    {
      $pull: { handoverShopsArray: { slot }, handoverDocumentsArray: { kind: 'SHOP_LIST', slot } },
      $push: { handoverShopLogs: shopLog(actor, 'CLEAR', null, { note: `Slot ${slot}: ${gone.length} row${gone.length === 1 ? '' : 's'} cleared` }) },
      $set: { updatedBy: actor.id },
    },
  );
  if (!r.modifiedCount) throw AppError.conflict(`Slot ${slot} was just cleared.`);
  // The same file may be uploaded again into this slot.
  await SalesOrder.updateOne({ _id: o._id, shopList: { $type: 'object' } }, { $set: { 'shopList.fileHash': null } });
  for (const f of gone.flatMap((x) => ((x as { attachments?: StoredFile[] }).attachments ?? []))) await eraseStoredFile(f, actor, ownerOf(o._id));
  for (const d of docs) if (d.file) await eraseStoredFile(d.file, actor, ownerOf(o._id)).catch(() => undefined);
  // The upload added these shops to the project's expected count: take them off again.
  const project = (doc as { recce?: { project?: unknown } } | null)?.recce?.project;
  if (project) await Project.updateOne({ _id: project, expectedShops: { $gte: gone.length } }, { $inc: { expectedShops: -gone.length } });
  await syncShopSummary(o._id);
  await saveVersion(o._id, actor, 'DELETE');
  await recordAudit({ actor, action: 'DELETE', entity: 'SalesOrder', entityId: o._id, reason: `Slot ${slot} cleared: ${gone.length} shop${gone.length === 1 ? '' : 's'} removed (not extracted by Operations)` });
  return getHandover(id);
}

/** Neutralise spreadsheet formula injection from typed text. */
const cellSafe = (v: unknown) => (typeof v === 'string' && /^[=+\-@\t\r]/.test(v) ? `'${v}` : v);
const istStamp = (d?: Date | null) => (d ? new Intl.DateTimeFormat('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' }).format(d).toUpperCase().replace(/(\d{4}),/, '$1,') : '');

/**
 * The shop table as it is now, as Excel. The "Row ID" column ties each line to its row, so the file can be edited and
 * uploaded again without losing the row's images. Shop + Measurement adds Size and Unit.
 */
/**
 * 2026-12-31: Operations extract: finds the handover shop row of a staged sheet row, to carry its Suggested Media Types.
 * Slot 2+ is extracted from Download Excel (hidden Row ID column); Slot 1 from the raw upload, matched by the row's cells
 * (same sheet columns, same values). Rows Client Servicing edited after the upload simply get no suggestions.
 */
export async function suggestionMatcher(orderId: string, slot?: number | null) {
  const o = await SalesOrder.findById(orderId).select('handoverShopsArray shopColumns').lean();
  const want = slot && slot > 1 ? slot : 1;
  const rows = ((o?.handoverShopsArray ?? []) as Record<string, any>[]).filter((r) => slotOfRow(r) === want && r.suggestedMedia?.length);
  if (!rows.length) return null;
  const columns = columnsOf(o) ?? [];
  const norm = (v: unknown) => String(v ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
  const keyOf = (get: (c: ShopColumn) => unknown) => columns.map((c) => norm(get(c))).join('\u0001');
  const byId = new Map(rows.map((r) => [String(r.rowId), r.suggestedMedia as unknown[]]));
  const byCells = new Map<string, unknown[]>();
  if (columns.length) for (const r of rows) {
    const k = keyOf((c) => r.cells?.[c.id]);
    if (k.replace(/\u0001/g, '') && !byCells.has(k)) byCells.set(k, r.suggestedMedia);
  }
  return (raw: Record<string, unknown>) => {
    const lower = new Map(Object.entries(raw ?? {}).map(([h, v]) => [norm(h), v]));
    const rid = String(lower.get('row id') ?? '').trim();
    if (rid && byId.has(rid)) return byId.get(rid);
    return columns.length ? byCells.get(keyOf((c) => lower.get(norm(c.header)))) : undefined;
  };
}

export async function exportShops(id: string, slot?: number) {
  await ensureRowIds(id);
  const o = await SalesOrder.findOne({ _id: id, deletedAt: null }).select('orderNo handoverType handoverShopsArray shopColumns').lean();
  if (!o) throw AppError.notFound('Order not found');
  // 2026-12-21: one slot only (Operations extract a Slot 2+ list from the table as it is now, with the CS edits).
  if (slot) o.handoverShopsArray = (o.handoverShopsArray ?? []).filter((r) => slotOfRow(r as { slot?: number | null }) === slot) as typeof o.handoverShopsArray;
  if (!isShopType(o.handoverType)) throw AppError.conflict('This handover has no shop list (SO).');
  const sized = o.handoverType === 'SHOP_MEASUREMENT';
  const columns = columnsOf(o);
  if (columns) return exportColumns(o, columns, sized);
  const cols: [string, (r: Record<string, any>) => unknown, number][] = [
    ['S.No', (r) => r.__sno, 7],
    ['Shop Name', (r) => r.shopName, 26],
    ['Dealer Name', (r) => r.dealerName, 24],
    ['Location', (r) => r.location, 18],
    ['District', (r) => r.district, 16],
    ['Address 1', (r) => r.address1, 30],
    ['Address 2', (r) => r.address2, 24],
    ['Address 3', (r) => r.address3, 18],
    ['Pincode', (r) => r.pincode, 10],
    ['Mobile', (r) => [r.mobile, r.mobileAlt].filter(Boolean).join(' / '), 24],
    ['GST No', (r) => r.gstin, 18],
    ['Contact Person', (r) => r.contactPerson, 18],
    ...(sized ? ([['Size (W x H)', (r) => (r.width && r.height ? `${r.width}x${r.height}` : ''), 12], ['Unit', (r) => r.unit, 7]] as [string, (r: Record<string, any>) => unknown, number][]) : []),
    ['Board Type', (r) => r.boardType, 18],
    ['Qty', (r) => r.quantity, 7],
    ['Remarks', (r) => r.remarks, 28],
    ['Client Site Code', (r) => r.clientSiteCode, 16],
    // Extra columns of the uploaded files, in the order they first appear (uploading this file again keeps them).
    ...[...new Set((o.handoverShopsArray ?? []).flatMap((r) => Object.keys((r as { extra?: Record<string, string> }).extra ?? {})))].map(
      (k) => [k, (r: Record<string, any>) => r.extra?.[k], 18] as [string, (r: Record<string, any>) => unknown, number],
    ),
    ...(sized ? ([['Images', (r) => r.attachments?.length ?? 0, 8]] as [string, (r: Record<string, any>) => unknown, number][]) : []),
    ...(hasMedia(o.handoverShopsArray) ? ([['Suggested Media Types', (r) => mediaText(r.suggestedMedia), 30]] as [string, (r: Record<string, any>) => unknown, number][]) : []),
    ['Modified At', (r) => istStamp(r.updatedAt), 22],
    ['Row ID', (r) => r.rowId, 26],
  ];
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Shops');
  ws.columns = cols.map(([header, , width]) => ({ header, width }));
  ws.getRow(1).font = { bold: true };
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  (o.handoverShopsArray ?? []).forEach((r, i) => ws.addRow(cols.map(([, get]) => cellSafe(get({ ...(r as Record<string, any>), __sno: i + 1 }) ?? ''))));
  serialAndHiddenRowId(ws, true);
  return { name: `${o.orderNo.replace(/[^\w-]+/g, '_')}_shop_list.xlsx`, buffer: Buffer.from((await wb.xlsx.writeBuffer()) as ArrayBuffer) };
}

/** Imported-columns table as Excel: Row ID, the sheet's own columns as uploaded (text, so zeros stay), then the app columns. */
async function exportColumns(o: { orderNo: string; handoverShopsArray?: unknown[] | null }, columns: ShopColumn[], sized: boolean) {
  const appSize = sized && !hasSizeColumn(columns);
  const app: [string, (r: Record<string, any>) => unknown][] = [
    ...(appSize ? ([['Size (W x H)', (r) => (r.width && r.height ? `${r.width}x${r.height}` : '')], ['Unit', (r) => r.unit]] as [string, (r: Record<string, any>) => unknown][]) : []),
    ...(sized ? ([['Images', (r) => r.attachments?.length ?? 0]] as [string, (r: Record<string, any>) => unknown][]) : []),
    ...(hasMedia(o.handoverShopsArray) ? ([['Suggested Media Types', (r) => mediaText(r.suggestedMedia)]] as [string, (r: Record<string, any>) => unknown][]) : []),
    ['Modified At', (r) => istStamp(r.updatedAt)],
  ];
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Shops');
  // S.No first unless the sheet has its own serial column (kept as uploaded); the Row ID last, hidden.
  const serial = !hasSerialColumn(columns.map((c) => c.header));
  const headers = [...(serial ? ['S.No'] : []), ...columns.map((c) => c.header), ...app.map(([h]) => h), 'Row ID'];
  ws.columns = headers.map((header, i) => ({ header, width: serial && i === 0 ? 7 : i === headers.length - 1 ? 26 : Math.min(40, Math.max(12, header.length + 4)) }));
  ws.getRow(1).font = { bold: true };
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  ((o.handoverShopsArray ?? []) as Record<string, any>[]).forEach((r, i) => {
    const cells = (r.cells ?? {}) as Record<string, string>;
    ws.addRow([...(serial ? [i + 1] : []), ...columns.map((c) => cellSafe(cells[c.id] ?? '')), ...app.map(([, get]) => cellSafe(get(r) ?? '')), r.rowId]);
  });
  serialAndHiddenRowId(ws, serial);
  return { name: `${o.orderNo.replace(/[^\w-]+/g, '_')}_shop_list.xlsx`, buffer: Buffer.from((await wb.xlsx.writeBuffer()) as ArrayBuffer) };
}

const MAX_PDF_IMAGES = 300;
const PDF_IMAGES_PER_ROW = 4;

/** A few JPEG / PNG images per row for the PDF (pdfkit reads only those), with each row's total image count. */
async function rowThumbs(rows: Record<string, any>[]) {
  let budget = MAX_PDF_IMAGES;
  const out: { files: Buffer[]; count: number }[] = [];
  for (const r of rows) {
    const all = (r.attachments ?? []) as StoredFile[];
    const files: Buffer[] = [];
    for (const f of all.filter((x) => /\.(jpe?g|png)$/i.test(x.name ?? '') || /^image\/(jpeg|png)$/i.test(x.mimeType ?? '')).slice(0, PDF_IMAGES_PER_ROW)) {
      if (budget <= 0) break;
      try {
        files.push((await readStoredFile(f)).content);
        budget--;
      } catch {
        // A missing file still counts in the row's total.
      }
    }
    out.push({ files, count: all.length });
  }
  return out;
}

/**
 * The shop table as it is now, as PDF: the same columns as Download Excel (imported columns in sheet order, or the
 * shop fields of older tables, with extra columns), all rows with their edits. Shop + Measurement
 * keeps the sizes and adds the row images (a few thumbnails per row, the total count always shown).
 */
export async function exportShopsPdf(id: string) {
  await ensureRowIds(id);
  const o = await SalesOrder.findOne({ _id: id, deletedAt: null }).select('orderNo client clientDetails handoverType handoverShopsArray shopColumns').lean();
  if (!o) throw AppError.notFound('Order not found');
  if (!isShopType(o.handoverType)) throw AppError.conflict('This handover has no shop list (SO).');
  const sized = o.handoverType === 'SHOP_MEASUREMENT';
  const columns = columnsOf(o);
  const rows = (o.handoverShopsArray ?? []) as Record<string, any>[];
  const size = (r: Record<string, any>) => (r.width && r.height ? `${r.width} x ${r.height}${r.unit ? ` ${r.unit}` : ''}` : '');
  type Col = [string, (r: Record<string, any>) => unknown];
  const app: Col[] = hasMedia(rows) ? [['Suggested Media Types', (r) => mediaText(r.suggestedMedia)]] : [];
  const cols: Col[] = columns
    ? [...columns.map((c, i): Col => [c.header.trim() || `Column ${i + 1}`, (r) => r.cells?.[c.id]]), ...(sized && !hasSizeColumn(columns) ? [['Size (W x H)', size] as Col] : []), ...app]
    : [
        ['Shop Name', (r) => r.shopName],
        ['Dealer Name', (r) => r.dealerName],
        ['Location', (r) => r.location],
        ['District', (r) => r.district],
        ['Address', (r) => [r.address1, r.address2, r.address3].filter(Boolean).join(', ')],
        ['Pincode', (r) => r.pincode],
        ['Mobile', (r) => r.mobile],
        ['GST No', (r) => r.gstin],
        ['Contact Person', (r) => r.contactPerson],
        ...(sized ? [['Size (W x H)', size] as Col] : []),
        ['Board Type', (r) => r.boardType],
        ['Qty', (r) => r.quantity],
        ['Remarks', (r) => r.remarks],
        ['Client Site Code', (r) => r.clientSiteCode],
        ...[...new Set(rows.flatMap((r) => Object.keys(r.extra ?? {})))].map((k): Col => [k, (r) => r.extra?.[k]]),
        ...app,
      ];
  // S.No first (never the internal Row ID), unless the sheet has its own serial column.
  const serial = !hasSerialColumn(cols.map(([h]) => h));
  const client = { name: await clientNameOf(o) };
  const buffer = await renderShopListPdf({
    title: `${o.orderNo} · Shop List`,
    subtitle: `${client?.name ?? 'Client'} · ${HANDOVER_TYPE_LABELS[o.handoverType as HandoverType]} · ${rows.length} shop${rows.length === 1 ? '' : 's'} · ${istStamp(new Date())}`,
    headers: [...(serial ? ['S.No'] : []), ...cols.map(([h]) => h)],
    rows: rows.map((r, i) => [...(serial ? [String(i + 1)] : []), ...cols.map(([, get]) => { const v = get(r); return v == null ? '' : String(v); })]),
    images: sized ? await rowThumbs(rows) : undefined,
  });
  return { name: `${o.orderNo.replace(/[^\w-]+/g, '_')}_shop_list.pdf`, buffer };
}

/* ------------------------- SO: Additional Documents ------------------------- */

const MAX_SO_DOCUMENTS = 30;
const soDocumentsOf = (o: { handoverDocumentsArray?: { kind?: string | null; file?: unknown; createdAt?: Date | null }[] | null }) =>
  (o.handoverDocumentsArray ?? []).filter((d) => d.kind === 'SO_DOCUMENT').map((d) => ({ ...(d.file as StoredFile), addedAt: d.createdAt ?? null }));

/**
 * SO: Additional Documents (optional; images, PDF, Excel, Word and the other document types the file service takes),
 * stored apart from the chat files. A file already added (same content) is skipped, so a repeated upload adds nothing.
 */
export async function addSoDocuments(id: string, files: UploadedFile[], actor: Actor) {
  if (!files.length) throw new AppError(422, 'VALIDATION_ERROR', 'Choose the documents to add', [{ path: 'files', message: 'Choose the documents to add' }]);
  const o = await liveOrder(id);
  assertEditable(o, actor);
  if (o.handoverType !== 'ASO') throw AppError.conflict('Additional Documents are for the SO assign type. Choose SO first.');
  await handoverRoute(o);
  const doc = await SalesOrder.findById(o._id).select('handoverDocumentsArray').lean();
  const have = soDocumentsOf(doc ?? {});
  const seen = new Set(have.map((f) => f.sha256).filter(Boolean));
  const fresh = files.filter((f) => {
    const h = createHash('sha256').update(f.buffer).digest('hex');
    if (seen.has(h)) return false;
    seen.add(h);
    return true;
  });
  if (!fresh.length) throw new AppError(409, 'DUPLICATE_FILE', files.length === 1 ? 'This document is already added.' : 'These documents are already added.');
  if (have.length + fresh.length > MAX_SO_DOCUMENTS) throw AppError.conflict(`Up to ${MAX_SO_DOCUMENTS} additional documents (${have.length} added).`);
  const stored: StoredFile[] = [];
  const now = new Date();
  try {
    for (const f of fresh) stored.push(await storeHandoverFile(o, f, actor, 'SALES_HANDOVER_DOCUMENT', true));
    const r = await SalesOrder.updateOne(openFilter(o, actor), {
      $push: { handoverDocumentsArray: { $each: stored.map((file) => ({ kind: 'SO_DOCUMENT', file, uploadedBy: actor.id, role: actor.role, createdAt: now })) } },
      $set: { handoverUpdatedAt: now, updatedBy: actor.id },
    });
    if (!r.matchedCount) assertNotHandedOver({ csAssignee: true });
  } catch (e) {
    await discardStoredFiles(stored);
    throw e;
  }
  await recordAudit({ actor, action: 'UPLOAD', entity: 'SalesOrder', entityId: o._id, reason: `SO additional documents added: ${stored.map((f) => f.name).join(', ')}` });
  return { ...(await getHandover(id)), skipped: files.length - fresh.length };
}

/** Removes one SO additional document (before handover). A copy that already went out with a request email stays. */
export async function removeSoDocument(id: string, fileId: string, actor: Actor) {
  const o = await liveOrder(id);
  assertEditable(o, actor);
  await handoverRoute(o);
  const doc = await SalesOrder.findById(o._id).select('handoverDocumentsArray salesprofile.attachments.fileId').lean();
  const file = soDocumentsOf(doc ?? {}).find((f) => String(f.fileId) === fileId);
  if (!file) throw AppError.notFound('Document not found');
  const r = await SalesOrder.updateOne(openFilter(o, actor), {
    $pull: { handoverDocumentsArray: { kind: 'SO_DOCUMENT', 'file.fileId': file.fileId } },
    $set: { handoverUpdatedAt: new Date(), updatedBy: actor.id },
  });
  if (!r.matchedCount) assertNotHandedOver({ csAssignee: true });
  const mailed = new Set((doc?.salesprofile ?? []).flatMap((e) => (e.attachments ?? []).map((a) => String(a.fileId))));
  if (!mailed.has(fileId)) await eraseStoredFile(file, actor, ownerOf(o._id));
  return getHandover(id);
}

/* --------------------------- communication (chat) --------------------------- */

const MAX_MESSAGES = 1000;

/**
 * One chat message on the handover: text, attachments (any document / image type) or a voice note (one audio file,
 * recorded or uploaded). Allowed before and after handover; once handed over the Client Servicing person is notified.
 */
export async function addMessage(id: string, input: { text?: string | undefined; voice?: boolean | undefined; durationSec?: number | undefined }, files: UploadedFile[], actor: Actor) {
  const text = input.text?.trim() || undefined;
  if (!text && !files.length) throw new AppError(422, 'VALIDATION_ERROR', 'Write a message or attach a file', [{ path: 'text', message: 'Write a message or attach a file' }]);
  if (input.voice && (files.length !== 1 || !AUDIO_RE.test(files[0]!.originalname)))
    throw new AppError(422, 'VALIDATION_ERROR', 'A voice note is one audio file (MP3, M4A, WebM, Ogg or WAV)', [{ path: 'files', message: 'A voice note is one audio file' }]);
  const o = await liveOrder(id);
  await handoverRoute(o);
  const count = await SalesOrder.findById(o._id).select('handoverMessagesArray._id').lean();
  if ((count?.handoverMessagesArray?.length ?? 0) >= MAX_MESSAGES) throw AppError.conflict(`Up to ${MAX_MESSAGES} messages per order`);
  const stored: StoredFile[] = [];
  try {
    for (const f of files) stored.push(await storeHandoverFile(o, f, actor, input.voice ? 'SALES_HANDOVER_VOICE_NOTE' : 'SALES_HANDOVER_DOCUMENT'));
    const afterHandover = !!(o.csAssignee || o.recce?.assignee);
    await SalesOrder.updateOne(
      { _id: o._id },
      {
        $push: {
          handoverMessagesArray: {
            text,
            attachments: input.voice ? [] : stored,
            voice: input.voice ? { file: stored[0], durationSec: input.durationSec } : null,
            by: actor.id,
            role: actor.role,
            afterHandover,
            createdAt: new Date(),
          },
        },
        $set: { updatedBy: actor.id },
      },
    );
  } catch (e) {
    await discardStoredFiles(stored);
    throw e;
  }
  // The other side hears about it: a Client Servicing reply goes to the BD (order owner and who handed it over);
  // a BD message after handover goes to the Client Servicing person.
  const recipients = (isCs(actor) ? [o.owner, o.handover?.assignedBy] : [o.csAssignee])
    .filter((u): u is NonNullable<typeof u> => !!u)
    .map(String)
    .filter((u, i, all) => u !== actor.id && all.indexOf(u) === i);
  if (recipients.length) {
    await notify({
      recipients,
      kind: 'ORDER_ASSIGNED',
      title: isCs(actor) ? 'Client Servicing replied on a handover' : 'New handover message',
      body: `${input.voice ? 'A voice note' : stored.length ? `A message with ${stored.length} file${stored.length === 1 ? '' : 's'}` : 'A message'} was added to ${o.orderNo}.`,
      order: { _id: o._id, orderNo: o.orderNo },
      actorId: actor.id,
      dedupe: (r) => `order-msg:${o._id}:${Date.now()}:${r}`,
    });
  }
  return getHandover(id);
}

/** The author (or a Super Admin) deletes a message before handover; its files are erased. */
export async function removeMessage(id: string, messageId: string, actor: Actor) {
  const o = await liveOrder(id);
  // Client Servicing: only on their own leads (orders handed to them keep their messages).
  if (isCs(actor) && !csOwns(o, actor)) throw AppError.forbidden('Messages on a handed-over order cannot be deleted.');
  assertNotHandedOver(o);
  const doc = await SalesOrder.findOne({ _id: o._id, 'handoverMessagesArray._id': messageId }, { 'handoverMessagesArray.$': 1 }).lean();
  const m = doc?.handoverMessagesArray?.[0];
  if (!m) throw AppError.notFound('Message not found');
  if (String(m.by) !== actor.id && actor.role !== 'SUPER_ADMIN') throw AppError.forbidden('Only the sender can delete this message');
  const r = await SalesOrder.updateOne(stillOpen(o), { $pull: { handoverMessagesArray: { _id: m._id } }, $set: { updatedBy: actor.id } });
  if (!r.matchedCount) assertNotHandedOver({ csAssignee: true });
  // Files that went out with a project code request email stay (the email history still shows them).
  const mailed = await SalesOrder.findById(o._id).select('salesprofile.attachments.fileId').lean();
  const keep = new Set((mailed?.salesprofile ?? []).flatMap((e) => (e.attachments ?? []).map((a) => String(a.fileId))));
  const files = [...((m.attachments ?? []) as StoredFile[]), ...(m.voice?.file ? [m.voice.file as StoredFile] : [])].filter((f) => !keep.has(String(f.fileId)));
  for (const f of files) await eraseStoredFile(f, actor, ownerOf(o._id));
  return getHandover(id);
}

/**
 * The client as it is handed over, saved with the assignment (`handoverClient`). GST certificates and custom fields
 * belong to New (Client Management) clients only; Existing (Zoho) clients carry neither.
 */
export async function clientSnapshot(o: { client: unknown; clientDetails?: unknown; clientType?: string | null; handoverType?: string | null; soContacts?: { name?: string | null; designation?: string | null; phone?: string | null; email?: string | null; isPrimary?: boolean | null }[] | null; orderContacts?: ContactLike[] | null }) {
  // The Client record, or the client kept on the order (Client Servicing).
  const c = await clientOf(o);
  if (!c) return null;
  const crm = o.clientType !== 'EXISTING';
  return {
    clientType: o.clientType ?? null,
    name: c.name,
    clientName: c.clientName,
    clientNo: c.clientNo,
    /** Client ID shown for an Existing client (Zoho customer number); for a New one, its confirmed Zoho client ID. */
    zohoCustomerNo: c.zohoCustomerNo ?? undefined,
    email: c.email,
    phone: c.phone,
    gstin: c.gstin,
    gstCertificates: crm ? (c.gstCertificates ?? []) : undefined,
    customFields: crm ? (c.customFields ?? []).map((f) => ({ label: f.label, value: f.value })) : undefined,
    // The client's contact persons, or this order's own when the Zoho client has none.
    contacts: contactPersonsOf(c, o).map((k) => ({ name: k.name, designation: k.designation, phone: k.phone, email: k.email, isPrimary: !!k.isPrimary })),
    // POC contacts of any assign type (stored as soContacts).
    soContacts: o.handoverType && o.soContacts?.length ? o.soContacts.map((k) => ({ name: k.name, designation: k.designation ?? undefined, phone: k.phone, email: k.email ?? undefined, isPrimary: !!k.isPrimary })) : undefined,
    takenAt: new Date(),
  };
}

/**
 * Hands the order to a Client Servicing person (once; no reassignment). Client and contacts come from the client
 * record; shop list and documents are optional. The Client Servicing person is notified in the app (and by email).
 */
export async function assignClientServicing(id: string, input: { csUserId: string; note?: string | undefined }, actor: Actor) {
  const o = await liveOrder(id);
  if (o.csAssignee) {
    const who = await User.findById(o.csAssignee).select('name').lean();
    throw AppError.conflict(`This order is already handed over to ${who?.name ?? 'Client Servicing'}.`);
  }
  if (o.recce?.assignee) throw AppError.conflict('This project is already assigned to the Recce team.');
  if (!handoverUnlocked(o.lead)) throw AppError.conflict('Assign Client Servicing from the Project Assign stage in Lead Management.');
  if ((await routeOf(o)) === 'RECCE') throw AppError.conflict(ROUTE_LOCKED.RECCE);
  const client = await Client.findById(o.client).select('name').lean();
  const gaps = handoverGaps(o);
  if (gaps.length) throw new AppError(422, 'HANDOVER_INCOMPLETE', gaps[0]!, gaps.map((message) => ({ path: 'handover', message })));
  const cs = await User.findOne({ _id: input.csUserId, role: 'CLIENT_SERVICING', isActive: true, deletedAt: null }).select('name').lean();
  if (!cs) throw new AppError(422, 'VALIDATION_ERROR', 'Choose an active Client Servicing person', [{ path: 'csUserId', message: 'Choose an active Client Servicing person' }]);
  const full = isFull(o);
  const typeLabel = full ? HANDOVER_TYPE_LABELS[o.handoverType as HandoverType] : 'Client details only';
  const note = `Handed over to ${cs.name} (Client Servicing) · ${typeLabel}`;
  const now = new Date();
  // Toggle off: client details and contact persons only (no SO contacts).
  const snapshot = await clientSnapshot({ client: o.client, clientType: o.clientType, handoverType: full ? o.handoverType : null, soContacts: o.soContacts, orderContacts: o.orderContacts });
  // Assigning is the Project Assign step: the lead is completed in the same write.
  const lead = o.lead?.status === 'OPEN' && o.lead.stage === 'PROJECT_ASSIGN';
  // Conditional on the checked state: a list replaced, a type or the toggle changed meanwhile is not handed over unverified.
  const r = await SalesOrder.updateOne(
    {
      _id: o._id,
      csAssignee: null,
      'recce.assignee': null,
      assignRoute: { $in: [null, 'HANDOVER'] },
      ...(full
        ? // Shop types: the table checked above (row count, no error rows) is still the one handed over.
          { handoverFull: { $ne: false }, handoverType: o.handoverType, ...(o.handoverType === 'ASO' ? {} : { 'shopList.total': o.shopList?.total }) }
        : { handoverFull: false }),
      ...(lead ? { 'lead.status': 'OPEN', 'lead.stage': 'PROJECT_ASSIGN' } : {}),
    },
    {
      $set: {
        csAssignee: cs._id,
        handover: { assignedBy: actor.id, assignedAt: now, note: input.note },
        handoverClient: snapshot,
        assignRoute: 'HANDOVER',
        updatedBy: actor.id,
        ...(lead ? { 'lead.status': 'COMPLETED', 'lead.completedAt': now, 'lead.completedBy': actor.id, 'lead.stageChangedAt': now } : {}),
      },
      $push: {
        salespipelineLogs: pipelineLog(actor, 'HANDOVER', o.stage, o.stage, note),
        ...(lead ? { leadLogsArray: leadLog(actor, 'COMPLETE', 'PROJECT_ASSIGN', null, `Assigned to Client Servicing (${cs.name}): lead completed`) } : {}),
      },
    },
  );
  if (!r.modifiedCount) throw AppError.conflict('This order was handed over meanwhile. Reload the page.');
  await recordAudit({ actor, action: 'ASSIGN', entity: 'SalesOrder', entityId: o._id, changes: [{ field: 'csAssignee', oldValue: null, newValue: String(cs._id) }], reason: note });
  const bd = await User.findById(actor.id).select('name').lean();
  await notify({
    recipients: [cs._id],
    kind: 'ORDER_ASSIGNED',
    title: 'New order assigned to you',
    body: `${bd?.name ?? 'BD'} assigned order ${o.orderNo} (${client?.name ?? 'client'}, ${typeLabel}${full && isShopType(o.handoverType) && o.shopList ? `, ${o.shopList.total} shops` : ''}) to you on ${new Date().toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' })}.`,
    order: { _id: o._id, orderNo: o.orderNo, clientName: client?.name },
    actorId: actor.id,
    dedupe: (rid) => `order-assigned:${o._id}:${rid}`,
  });
  return getHandover(id);
}

/** The assigned Client Servicing person opened the order: clears its "New" badge. */
export async function markSeen(id: string, actor: Actor) {
  if (!isCs(actor)) return;
  await SalesOrder.updateOne({ _id: id, csAssignee: actor.id, 'handover.seenAt': null }, { $set: { 'handover.seenAt': new Date() } });
}
