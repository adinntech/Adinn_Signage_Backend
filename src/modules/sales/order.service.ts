import { Types } from 'mongoose';
import type { z } from 'zod';
import { AppError } from '../../common/errors';
import { nextSeq } from '../../common/counter.model';
import { escapeRegex, pageMeta, parseSort, type Actor } from '../../common/query';
import { recordAudit } from '../audit/audit.service';
import { Client } from '../clients/client.model';
import { linkZohoCustomer, registerCompany } from '../clients/client.service';
import { contactBookFor } from '../clients/clientContactBook';
import { clientDetailsFromZoho, clientOf, clientView, type ClientDetails } from '../clients/clientDetails';
import { findZohoByGstin, getZohoClient } from '../zoho/zoho.customers';
import { discardStoredFiles, eraseStoredFile, storeEmbeddedFile, storedFileUrl, type UploadedFile } from '../files/file.service';
import type { StoredFile } from '../files/storedFile.schema';
import { EmailTemplate } from '../templates/template.model';
import { User } from '../users/user.model';
import { ORDER_STAGES, SalesOrder, WITHOUT_ARRAYS, type OrderStage } from './sales.model';
import { revisionLabel } from '../ratecards/ratecard.model';
import type { boardQuery, createOrderBody, orderListQuery, registerBody } from './sales.validators';

const CLIENT_FIELDS = 'name clientName clientNo code zohoCustomerNo email phone customFields gstCertificates industry address city district state pincode gstin contacts clientType status';
export const STAGE_LABELS: Record<OrderStage, string> = {
  NEW_ORDER: 'New Order',
  COMPANY_PROFILE: 'Company Profile',
  RATE_CARD: 'Rate Card',
  CLIENT_APPROVAL: 'Client Approval Proof',
};

/** One salespipelineLogs entry. */
export const pipelineLog = (actor: Actor, action: string, fromStage: string | null, toStage: string | null, notes?: string) => ({
  _id: new Types.ObjectId(),
  action,
  fromStage,
  toStage,
  movedBy: new Types.ObjectId(actor.id),
  role: actor.role,
  movedAt: new Date(),
  notes,
});

/** 20261025ORD#1: India date + a counter that starts again at 1 every day. */
async function nextOrderNo() {
  const day = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }).replaceAll('-', '');
  return `${day}ORD#${await nextSeq(`salesOrder:${day}`)}`;
}

/** Existing BD ownership rule (same as projects): the BD who creates it owns it; others leave it unassigned. */
const defaultOwner = (actor: Actor) => (actor.role === 'BD' ? actor.id : undefined);

/** Lead log entry (same shape as lead.service's; kept here because order.service is imported by it). */
export const leadLog = (
  actor: Actor,
  action: string,
  fromStage: string | null,
  toStage: string | null,
  note?: string,
  change: { step?: string; oldValue?: unknown; newValue?: unknown } = {},
) => ({
  _id: new Types.ObjectId(),
  action,
  fromStage,
  toStage,
  by: new Types.ObjectId(actor.id),
  role: actor.role,
  at: new Date(),
  note,
  ...change,
});

/**
 * Every order is a lead from the start: New Lead (choosing the client and creating the order) is done here, so the
 * lead opens at Project Assign.
 */
async function createOrder(client: { _id: Types.ObjectId | null; name?: string | null }, clientType: 'NEW' | 'EXISTING', requestKey: string | undefined, actor: Actor, initialNotes?: string, clientDetails?: ClientDetails) {
  const note = `Order created (${clientType === 'NEW' ? 'new' : 'existing'} client)`;
  const now = new Date();
  // Same client as an earlier order: its last saved contact persons and POC contacts start this order (editable in
  // Assign Type & Details). Contact persons only while the client itself has none (Zoho / Client Management).
  const owner = { client: client._id, clientDetails: clientDetails ? [clientDetails] : undefined };
  const book = await contactBookFor(owner);
  const ownContacts = book?.contactPersons.length ? !(await clientOf(owner))?.contacts?.length : false;
  const copied = book
    ? {
        ...(ownContacts ? { orderContacts: book.contactPersons } : {}),
        ...(book.pocContacts.length ? { soContacts: book.pocContacts } : {}),
        ...(ownContacts || book.pocContacts.length ? { contactsFrom: { orderNo: book.orderNo, at: now } } : {}),
      }
    : {};
  const order = await SalesOrder.create({
    ...copied,
    lead: { stage: 'PROJECT_ASSIGN', stageChangedAt: now, startedAt: now, startedBy: actor.id, status: 'OPEN', initialNotes },
    leadLogsArray: [
      // The client branch the user selected (New / Existing) and the company, as chosen at Create Project.
      leadLog(actor, 'START', null, 'NEW_LEAD', 'Lead created with the order', { step: 'client', newValue: { clientType, name: client.name ?? null } }),
      leadLog(actor, 'COMPLETE', 'NEW_LEAD', 'PROJECT_ASSIGN'),
    ],
    orderNo: await nextOrderNo(),
    // A Client Management client (BD), or the Zoho customer kept on the order itself (Client Servicing).
    ...(client._id ? { client: client._id } : {}),
    // Client Servicing orders also get the Rate Card step in their Recce flow.
    ...(clientDetails ? { clientDetails: [clientDetails], recce: { rateCardRequired: true } } : {}),
    clientType,
    stage: 'NEW_ORDER',
    stageChangedAt: new Date(),
    owner: defaultOwner(actor),
    requestKey,
    salespipelineLogs: [pipelineLog(actor, 'CREATE', null, 'NEW_ORDER', note)],
    createdBy: actor.id,
    updatedBy: actor.id,
  });
  await recordAudit({ actor, action: 'CREATE', entity: 'SalesOrder', entityId: order._id, changes: [{ field: 'stage', oldValue: null, newValue: 'NEW_ORDER' }], reason: `${order.orderNo}: ${note}` });
  return order;
}

/** Repeat submission of the same form: hand back what the first submission created. */
async function replay(requestKey: string | undefined) {
  if (!requestKey) return null;
  const order = await SalesOrder.findOne({ requestKey }).select('_id client clientDetails').lean();
  return order ? { order: await getOrder(String(order._id)), client: await clientOf(order), replayed: true } : null;
}

/** New Client: company + contacts + its first order (New Order column), all or nothing. */
export async function registerNewClient(input: z.infer<typeof registerBody>, actor: Actor) {
  const again = await replay(input.requestKey);
  if (again) return again;
  const { requestKey, ...company } = input;
  const client = await registerCompany(company, actor);
  try {
    const order = await createOrder(client, 'NEW', requestKey, actor);
    return { client: client.toObject(), order: await getOrder(String(order._id)), replayed: false };
  } catch (e) {
    await Client.deleteOne({ _id: client._id }); // no company without its order
    if ((e as { code?: number }).code === 11000 && requestKey) {
      const raced = await replay(requestKey);
      if (raced) return raced;
    }
    throw e;
  }
}

/**
 * Client Servicing (Create Project): the Zoho customer is read fresh and kept on the order as its client array; nothing
 * is written to the clients collection. The order is an Existing client order with no BD owner.
 */
async function createCsOrder(zohoId: string, requestKey: string | undefined, actor: Actor, initialNotes?: string) {
  const again = await replay(requestKey);
  if (again) return again;
  const z = await getZohoClient(zohoId);
  if (!z) throw AppError.notFound('This customer is no longer in Zoho. Refresh the list and choose again.');
  const details = clientDetailsFromZoho(z, actor.id);
  try {
    const order = await createOrder({ _id: null, name: details.name }, 'EXISTING', requestKey, actor, initialNotes, details);
    return { client: clientView(details), order: await getOrder(String(order._id)), replayed: false };
  } catch (e) {
    if ((e as { code?: number }).code === 11000 && requestKey) {
      const raced = await replay(requestKey);
      if (raced) return raced;
    }
    throw e;
  }
}

/**
 * Order Management / Lead Management: a new order (and its lead). New Client = a client from Client Management;
 * Existing Client = a Zoho customer, linked to (or added as) a local client first. A client can have many orders.
 */
export async function createOrderForClient(input: z.infer<typeof createOrderBody>, actor: Actor) {
  // Active flow: Client Servicing creates projects for Zoho customers only (never a New client); no BD owner is set.
  if (actor.role === 'CLIENT_SERVICING') {
    if (!input.zohoId) throw new AppError(422, 'VALIDATION_ERROR', 'Select the client company from Zoho', [{ path: 'zohoId', message: 'Select the client company from Zoho' }]);
    return createCsOrder(input.zohoId, input.requestKey, actor, input.initialNotes);
  }
  const again = await replay(input.requestKey);
  if (again) return again;
  const { client, flag } = await resolveOrderClient(input, actor);
  try {
    const order = await createOrder(client, flag, input.requestKey, actor, input.initialNotes);
    return { client, order: await getOrder(String(order._id)), replayed: false };
  } catch (e) {
    if ((e as { code?: number }).code === 11000 && input.requestKey) {
      const raced = await replay(input.requestKey);
      if (raced) return raced;
    }
    throw e;
  }
}

/**
 * The client an order (or a lead's client change) is for: a Client Management client (New) or a Zoho customer linked
 * to / added as a local client (Existing). Rejects drafts, inactive clients and a New Client with a Zoho GSTIN.
 */
export async function resolveOrderClient(input: { clientId?: string | undefined; zohoId?: string | undefined; clientType?: 'NEW' | 'EXISTING' | undefined }, actor: Actor) {
  let client;
  if (input.zohoId) {
    const z = await getZohoClient(input.zohoId);
    if (!z) throw AppError.notFound('This customer is no longer in Zoho. Refresh the list and choose again.');
    client = await linkZohoCustomer(z, actor);
  } else {
    client = await Client.findOne({ _id: input.clientId, deletedAt: null }).lean();
    if (!client) throw AppError.notFound('Client not found');
  }
  if (client.status === 'DRAFT') throw AppError.badRequest('This client is still a draft. Finish it in Client Management before creating an order.');
  if (client.status !== 'ACTIVE') throw AppError.badRequest('This client is inactive. Reactivate it before creating an order.');
  const flag = input.clientType ?? (input.zohoId ? 'EXISTING' : 'NEW');
  // A New Client order may not use a company that Zoho already has (same GSTIN): that is an Existing Client. An
  // unverified Zoho lookup never blocks; clients without a GSTIN or already linked to Zoho are not checked.
  if (flag === 'NEW' && client.gstin && !client.zohoId) {
    const { match } = await findZohoByGstin(client.gstin);
    if (match) {
      const message = `GSTIN ${client.gstin} belongs to the Zoho customer "${match.name}". Create this order under Existing Client.`;
      throw new AppError(409, 'ZOHO_DUPLICATE_GST', message, [{ path: 'gstin', message, zohoId: match.zohoId, name: match.name }]);
    }
  }
  return { client, flag };
}

/**
 * Order Management list: newest first, searchable by order no / client name / Client ID, with the rate card and
 * handover status. A Client Servicing person sees only the orders handed to them ("My Orders").
 */
/* ---------------------- Client Servicing: My Orders workflow status ---------------------- */

export async function listOrders(q: z.infer<typeof orderListQuery>, actor: Actor) {
  const filter: Record<string, unknown> = { deletedAt: null };
  const cs = actor.role === 'CLIENT_SERVICING';
  if (cs) filter.csAssignee = new Types.ObjectId(actor.id);
  else if (q.handover === 'ASSIGNED') filter.csAssignee = { $ne: null };
  else if (q.handover === 'PENDING') filter.csAssignee = null;
  if (q.ownerId) filter.owner = new Types.ObjectId(q.ownerId);
  if (q.clientId) filter.client = new Types.ObjectId(q.clientId);
  if (q.clientType) filter.clientType = q.clientType;
  if (q.q) {
    const re = new RegExp(escapeRegex(q.q), 'i');
    const clients = await Client.find({ deletedAt: null, $or: [{ name: re }, { clientName: re }, { clientNo: re }, { code: re }] }).select('_id').limit(500).lean();
    const search = [{ orderNo: re }, { client: { $in: clients.map((c) => c._id) } }, { 'clientDetails.name': re }, { 'clientDetails.zohoCustomerNo': re }];
    filter.$or = search;
  }
  const [rows, total] = await Promise.all([
    SalesOrder.find(filter)
      .select('orderNo client clientType owner currentRevision rateCardPdf csAssignee handover shopList createdBy createdAt updatedAt')
      .sort(parseSort(q.sort, ['createdAt', 'orderNo', 'updatedAt', 'handover.assignedAt'], '-createdAt'))
      .skip((q.page - 1) * q.limit)
      .limit(q.limit)
      .populate('client', 'name clientName clientNo zohoCustomerNo city')
      .populate('owner', 'name')
      .populate('csAssignee', 'name')
      .lean(),
    SalesOrder.countDocuments(filter),
  ]);
  const items = rows.map((o) => ({ ...o, rateCardLabel: o.currentRevision ? revisionLabel(o.currentRevision) : null }));
  return { items, meta: pageMeta(q.page, q.limit, total) };
}

/** Kanban: each column's newest cards plus its total, with the same filters applied to every column. */
export async function orderBoard(q: z.infer<typeof boardQuery>) {
  const filter: Record<string, unknown> = { deletedAt: null };
  if (q.ownerId) filter.owner = new Types.ObjectId(q.ownerId);
  if (q.clientType) filter.clientType = q.clientType;
  if (q.from || q.to) {
    const range: Record<string, Date> = {};
    // The browser sends exact bounds (start / end of the user's local day), so no server-timezone guessing here.
    if (q.from) range.$gte = q.from;
    if (q.to) range.$lte = q.to;
    filter.createdAt = range;
  }
  if (q.q) {
    const re = new RegExp(escapeRegex(q.q), 'i');
    const clients = await Client.find({ deletedAt: null, $or: [{ name: re }, { clientNo: re }, { code: re }] }).select('_id').limit(500).lean();
    filter.$or = [{ orderNo: re }, { client: { $in: clients.map((c) => c._id) } }, { 'clientDetails.name': re }, { 'clientDetails.zohoCustomerNo': re }];
  }
  const columns = await Promise.all(
    ORDER_STAGES.map(async (stage) => {
      const f = { ...filter, stage };
      const [items, total] = await Promise.all([
        SalesOrder.find(f).select(WITHOUT_ARRAYS).sort({ createdAt: -1 }).limit(q.limit).populate('client', 'name clientNo zohoCustomerNo').populate('owner', 'name').lean(),
        SalesOrder.countDocuments(f),
      ]);
      return { stage, label: STAGE_LABELS[stage], total, items };
    }),
  );
  return { columns };
}

export async function getOrder(id: string) {
  const o = await SalesOrder.findOne({ _id: id, deletedAt: null })
    .select(WITHOUT_ARRAYS)
    .populate('client', CLIENT_FIELDS)
    .populate('owner', 'name email phone role')
    .populate('csAssignee', 'name email phone')
    .populate('createdBy', 'name role')
    .populate('approvalCompletedBy', 'name role')
    .lean();
  if (!o) throw AppError.notFound('Order not found');
  return { ...o, stageLabel: STAGE_LABELS[o.stage as OrderStage], latestRevision: o.currentRevision || null };
}

/** The order without its activity arrays (for checks and simple updates). */
export async function liveOrder(id: string) {
  const o = await SalesOrder.findOne({ _id: id, deletedAt: null }).select(WITHOUT_ARRAYS);
  if (!o) throw AppError.notFound('Order not found');
  return o;
}

/** Forward one stage at a time. Rate Card -> Client Approval needs a saved quotation. */
export async function moveStage(id: string, stage: OrderStage, actor: Actor) {
  const o = await liveOrder(id);
  if (o.stage === stage) return getOrder(id); // idempotent
  const from = ORDER_STAGES.indexOf(o.stage as OrderStage);
  if (ORDER_STAGES.indexOf(stage) !== from + 1) throw AppError.conflict(`An order in ${STAGE_LABELS[o.stage as OrderStage]} can only move to the next stage`);
  if (stage === 'CLIENT_APPROVAL' && !o.currentRevision) throw AppError.conflict('Save the rate card before moving to Client Approval Proof');
  const old = o.stage;
  // Conditional on the stage we read, so two people moving the same card at once cannot log two moves.
  const r = await SalesOrder.updateOne(
    { _id: o._id, stage: old },
    { $set: { stage, stageChangedAt: new Date(), updatedBy: actor.id }, $push: { salespipelineLogs: pipelineLog(actor, 'STAGE_CHANGE', old, stage) } },
  );
  if (r.modifiedCount) await recordAudit({ actor, action: 'STAGE_CHANGE', entity: 'SalesOrder', entityId: o._id, changes: [{ field: 'stage', oldValue: old, newValue: stage }] });
  return getOrder(id);
}

/** Authorized reassignment to another active BD employee (BD or admin). */
export async function reassignOwner(id: string, ownerId: string, actor: Actor) {
  const o = await liveOrder(id);
  const bd = await User.findOne({ _id: ownerId, role: 'BD', isActive: true, deletedAt: null }).select('name').lean();
  if (!bd) throw AppError.badRequest('Choose an active BD employee');
  const previous = o.owner ? String(o.owner) : null;
  if (previous === ownerId) return getOrder(id);
  const note = `Assigned to ${bd.name}`;
  await SalesOrder.updateOne(
    { _id: o._id },
    { $set: { owner: bd._id, updatedBy: actor.id }, $push: { salespipelineLogs: pipelineLog(actor, 'ASSIGN', o.stage, o.stage, note) } },
  );
  await recordAudit({ actor, action: 'ASSIGN', entity: 'SalesOrder', entityId: o._id, changes: [{ field: 'owner', oldValue: previous, newValue: ownerId }], reason: note });
  return getOrder(id);
}

/** Loads one activity array of an order (with user names), newest first by `dateField`. */
export async function orderArray(
  id: string,
  key: 'salescommentsArray' | 'salesprofile' | 'rateCardArray' | 'approvalDocumentsArray' | 'salespipelineLogs' | 'handoverDocumentsArray',
  userPaths: string[],
) {
  let q = SalesOrder.findOne({ _id: id, deletedAt: null }).select(`${key} client orderNo stage clientType approvalStatus currentRevision rateCardPdf`);
  for (const p of userPaths) q = q.populate(`${key}.${p}`, 'name role');
  const o = await q.lean();
  if (!o) throw AppError.notFound('Order not found');
  return o;
}

const newestFirst = <T extends { _id: unknown }>(rows: T[], at: (r: T) => Date | null | undefined) =>
  [...rows].sort((a, b) => (at(b)?.getTime() ?? 0) - (at(a)?.getTime() ?? 0) || (String(b._id) > String(a._id) ? 1 : -1));

/** Pipeline history (salespipelineLogs): creation, every stage change, reassignment and approval completion. */
export async function orderHistory(id: string) {
  const o = await orderArray(id, 'salespipelineLogs', ['movedBy']);
  return newestFirst(o.salespipelineLogs ?? [], (l) => l.movedAt).map((l) => ({
    id: String(l._id),
    action: l.action,
    fromStage: l.fromStage ?? null,
    toStage: l.toStage ?? null,
    note: l.notes ?? null,
    changedBy: (l.movedBy as unknown as { name?: string } | null)?.name ?? '',
    role: l.role ?? '',
    at: l.movedAt,
  }));
}

/* --------------------------------- comments --------------------------------- */

export async function listComments(id: string) {
  const o = await orderArray(id, 'salescommentsArray', ['createdBy']);
  return newestFirst(o.salescommentsArray ?? [], (c) => c.createdAt).slice(0, 200);
}

export async function addComment(id: string, body: string, files: UploadedFile[], actor: Actor) {
  const o = await liveOrder(id);
  if (!body && !files.length) throw new AppError(422, 'VALIDATION_ERROR', 'Write a comment or attach a file', [{ path: 'body', message: 'Write a comment or attach a file' }]);
  const client = await clientOf(o);
  const attachments: StoredFile[] = [];
  const commentId = new Types.ObjectId();
  try {
    for (const f of files) {
      attachments.push(await storeEmbeddedFile({ category: 'SALES_COMMENT_ATTACHMENT', clientName: client?.name ?? 'Client', folderKey: o.orderNo, file: f, actor, owner: { entity: 'SalesOrder', id: o._id } }));
    }
    await SalesOrder.updateOne(
      { _id: o._id },
      { $push: { salescommentsArray: { _id: commentId, body, attachments, createdBy: actor.id, role: actor.role, createdAt: new Date() } } },
    );
  } catch (e) {
    await discardStoredFiles(attachments);
    throw e;
  }
  const comments = await listComments(id);
  return comments.find((c) => String(c._id) === String(commentId)) ?? null;
}

/** One comment of a live order (positional projection, so the rest of the array is not loaded). */
async function commentOf(id: string, commentId: string) {
  const o = await SalesOrder.findOne({ _id: id, deletedAt: null, 'salescommentsArray._id': commentId }, { 'salescommentsArray.$': 1 }).lean();
  const c = o?.salescommentsArray?.[0];
  if (!o || !c) throw AppError.notFound('Comment not found');
  return { orderId: o._id, comment: c };
}

/** Only the person who wrote a comment (or a Super Admin) may delete it or its files. */
const assertCommentAuthor = (createdBy: unknown, actor: Actor) => {
  if (String(createdBy) !== actor.id && actor.role !== 'SUPER_ADMIN') throw AppError.forbidden('Only the person who wrote this comment can delete it');
};

/** Deletes a comment; its attachments are erased from storage (local disk or Spaces). */
export async function deleteComment(id: string, commentId: string, actor: Actor) {
  const { orderId, comment } = await commentOf(id, commentId);
  assertCommentAuthor(comment.createdBy, actor);
  const r = await SalesOrder.updateOne({ _id: orderId }, { $pull: { salescommentsArray: { _id: comment._id } } });
  if (!r.modifiedCount) throw AppError.notFound('Comment not found');
  const owner = { entity: 'SalesOrder' as const, id: orderId };
  for (const a of comment.attachments ?? []) await eraseStoredFile(a, actor, owner);
  await recordAudit({ actor, action: 'COMMENT_DELETED', entity: 'SalesOrder', entityId: orderId, reason: comment.body?.slice(0, 200) || `${comment.attachments?.length ?? 0} attachment(s)` });
  return { id: commentId, deleted: true };
}

/**
 * Removes one attachment from a comment and erases it from storage. A comment left with no text and no files is
 * removed too (the same rule as when adding one). Returns the updated comment, or null when it was removed.
 */
export async function deleteCommentAttachment(id: string, commentId: string, fileId: string, actor: Actor) {
  const { orderId, comment } = await commentOf(id, commentId);
  assertCommentAuthor(comment.createdBy, actor);
  const file = comment.attachments?.find((a) => String(a.fileId) === fileId);
  if (!file) throw AppError.notFound('Attachment not found');
  const emptied = !comment.body && (comment.attachments?.length ?? 0) <= 1;
  const r = emptied
    ? await SalesOrder.updateOne({ _id: orderId }, { $pull: { salescommentsArray: { _id: comment._id } } })
    : await SalesOrder.updateOne({ _id: orderId }, { $pull: { 'salescommentsArray.$[c].attachments': { fileId: file.fileId } } }, { arrayFilters: [{ 'c._id': comment._id }] });
  if (!r.modifiedCount) throw AppError.notFound('Attachment not found');
  await eraseStoredFile(file, actor, { entity: 'SalesOrder', id: orderId });
  if (emptied) return null;
  return (await listComments(id)).find((c) => String(c._id) === commentId) ?? null;
}

/* ----------------------------------- files ----------------------------------- */

/**
 * Signed link for any file shown on an order: comment and requirement note attachments, approval proof, rate card PDFs, sent email
 * attachments, handover documents / shop list, and the Company Profile PDF shown in the email draft.
 */
/** One stored file of the order (any of its records), by file id. */
export async function orderStoredFile(id: string, fileId: string) {
  const o = await SalesOrder.findOne({ _id: id, deletedAt: null })
    .select(
      'client clientType salescommentsArray.attachments approvalDocumentsArray.file rateCardArray.pdf rateCardPdf salesprofile.attachments handoverDocumentsArray.file handoverShopsArray.attachments handoverVoiceNotesArray.file handoverMessagesArray.attachments handoverMessagesArray.voice requirementNotesArray.attachments onboardingPdf handoverClient.gstCertificates',
    )
    .lean();
  if (!o) throw AppError.notFound('Order not found');
  // GST certificates of a New client, as handed over or as on the client now (Client Servicing / Operations open them through the order).
  const certs = o.clientType === 'EXISTING' ? [] : ((await Client.findById(o.client).select('gstCertificates').lean())?.gstCertificates ?? []);
  const all: (StoredFile | null | undefined)[] = [
    ...((o.handoverClient?.gstCertificates ?? []) as StoredFile[]),
    ...(certs as StoredFile[]),
    o.onboardingPdf,
    ...(o.salescommentsArray ?? []).flatMap((c) => c.attachments ?? []),
    ...(o.requirementNotesArray ?? []).flatMap((n) => n.attachments ?? []),
    ...(o.approvalDocumentsArray ?? []).map((d) => d.file),
    ...(o.rateCardArray ?? []).map((r) => r.pdf),
    o.rateCardPdf,
    ...(o.salesprofile ?? []).flatMap((e) => e.attachments ?? []),
    ...(o.handoverDocumentsArray ?? []).map((d) => d.file),
    ...(o.handoverShopsArray ?? []).flatMap((s) => s.attachments ?? []),
    ...(o.handoverVoiceNotesArray ?? []).map((v) => v.file),
    ...(o.handoverMessagesArray ?? []).flatMap((m) => [...(m.attachments ?? []), m.voice?.file]),
  ];
  let file = all.find((f) => f && String(f.fileId) === fileId);
  if (!file) {
    const t = await EmailTemplate.findOne({ 'pdf.fileId': fileId }).select('pdf').lean();
    file = t?.pdf;
  }
  if (!file) throw AppError.notFound('File not found');
  return file;
}

export async function orderFileUrl(id: string, fileId: string) {
  return storedFileUrl(await orderStoredFile(id, fileId));
}
