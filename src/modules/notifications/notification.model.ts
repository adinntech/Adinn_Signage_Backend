import { Schema, model } from 'mongoose';

export const NOTIFICATION_KINDS = [
  'PROJECT_ASSIGNED',
  'PROJECT_REASSIGNED',
  'DOCUMENTS_ADDED',
  'SHOPS_IMPORTED',
  'STAGE_CHANGED',
  'APPROVAL_CORRECTION',
  'PROJECT_CANCELLED',
  /** BD handed a sales order to a Client Servicing person (links to the order, not a project). */
  'ORDER_ASSIGNED',
  /** A cost plan needs special approval, was decided, or an expense claim was submitted. */
  'COST_APPROVAL',
  /** The client rejected the cost, so the project moved to LOSS. */
  'PROJECT_LOSS',
  /** More shops were added to a job the recce person or vendor already has. */
  'SHOPS_ADDED',
  /** Any other create / edit / delete on a project, sent to the people working on it. */
  'ACTIVITY',
  'TRACKING_ALERT',
  'START_REMINDER',
  'START_ESCALATION',
  'SESSION_AUTO_ENDED',
  /** Shop recce evidence: submitted (for reviewers), a review decision or rework request (for the recce person). */
  'RECCE_SUBMITTED',
  'RECCE_REVIEWED',
  /** A new message in one shop's recce thread, for the other side of the conversation. */
  'RECCE_MESSAGE',
  /** The same, for Super Admin: everything everyone does, in the app only. */
  'ADMIN_ACTIVITY',
] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

export const DELIVERY_STATUSES = ['QUEUED', 'SENT', 'FAILED', 'SKIPPED'] as const;
export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];

/** One attempt trail per channel. In-app delivery is the notification record itself; EMAIL and browser PUSH are tracked here. */
const deliverySchema = new Schema(
  {
    channel: { type: String, enum: ['EMAIL', 'PUSH', 'MOBILE_PUSH'], required: true },
    status: { type: String, enum: DELIVERY_STATUSES, required: true },
    to: String,
    attempts: { type: Number, default: 0 },
    lastError: String,
    sentAt: Date,
    updatedAt: Date,
  },
  { _id: false },
);

/**
 * A notification for exactly one person. Read state and delivery status live in MongoDB, so every
 * "who was told, when, and did they open it" question is answerable without any external service.
 */
const notificationSchema = new Schema(
  {
    recipient: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    actor: { type: Schema.Types.ObjectId, ref: 'User' },
    kind: { type: String, enum: NOTIFICATION_KINDS, required: true },
    title: { type: String, required: true },
    body: { type: String, required: true },
    project: { type: Schema.Types.ObjectId, ref: 'Project', index: true },
    projectCode: String,
    /** Set instead of `project` for sales order events. */
    salesOrder: { type: Schema.Types.ObjectId, ref: 'SalesOrder' },
    orderNo: String,
    /** A web path the notification opens instead of the project / order. */
    path: String,
    /** The shop a recce notification is about (lets the mobile app open the shop). */
    site: { type: Schema.Types.ObjectId, ref: 'Site' },
    clientName: String,
    /** Same event for the same person is stored once, so retries and double clicks never notify twice. */
    dedupeKey: { type: String, required: true, unique: true },
    readAt: Date,
    deliveries: [deliverySchema],
  },
  { timestamps: true },
);
notificationSchema.index({ recipient: 1, createdAt: -1 });
notificationSchema.index({ recipient: 1, readAt: 1 });
notificationSchema.index({ 'deliveries.status': 1, 'deliveries.attempts': 1 });
export const Notification = model('Notification', notificationSchema);
