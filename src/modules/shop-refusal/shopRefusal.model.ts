import { Schema, model } from 'mongoose';
import { storedFileSchema } from '../files/storedFile.schema';

/**
 * Shop refusal with physical visit proof: the recce person reached the owner by phone (contact verification), went to the shop, and the
 * owner refused the board there. The person sends one original camera photo with a fresh GPS fix, a reason and optional voice remarks;
 * Client Servicing OR Recce Operations verifies it. Kept apart from the recce record (RecceSubmission): a refusal is never a recce.
 *
 * Status flow: PENDING_REVIEW -> APPROVED | REJECTED; APPROVED -> REVERTED (reviewer reopens the shop for normal recce).
 * Nothing is ever deleted: a rejected or reverted refusal stays as history, a new refusal is a new document.
 */
export const REFUSAL_STATUSES = ['PENDING_REVIEW', 'APPROVED', 'REJECTED', 'REVERTED'] as const;
export type RefusalStatus = (typeof REFUSAL_STATUSES)[number];
/** Statuses that hold the shop (normal recce locked, at most one per shop). */
export const ACTIVE_REFUSAL: readonly RefusalStatus[] = ['PENDING_REVIEW', 'APPROVED'];

/** Reasons offered on the phone (code is stored and validated; the label is kept with the record as shown then). */
export const REFUSAL_REASONS = [
  { code: 'BOARD_NOT_NEEDED', label: 'Shop owner does not need the board' },
  { code: 'INSTALLATION_NOT_ALLOWED', label: 'Shop owner does not allow the board installation' },
  { code: 'LANDLORD_NOT_ALLOWED', label: 'Building owner / landlord does not allow the board' },
  { code: 'OTHER', label: 'Other' },
] as const;
export const REFUSAL_REASON_CODES = REFUSAL_REASONS.map((r) => r.code) as unknown as [string, ...string[]];

/** Share of the vendor's normal per-shop rate paid for an approved refusal (business rule, 2026-12-12). */
export const REFUSAL_PERCENT = 50;

export const ENTITLEMENT_STATUSES = ['NONE', 'ELIGIBLE', 'RATE_UNAVAILABLE', 'NOT_APPLICABLE', 'WITHDRAWN'] as const;

const actorSchema = new Schema({ user: { type: Schema.Types.ObjectId, ref: 'User' }, role: String, at: Date, note: String }, { _id: false });

/**
 * The vendor refusal entitlement, frozen when the refusal is approved (paise). NONE while pending / rejected; NOT_APPLICABLE for in-house;
 * RATE_UNAVAILABLE when no authoritative vendor rate exists for the shop; WITHDRAWN after a revert (the amount stays as history).
 */
const entitlementSchema = new Schema(
  {
    status: { type: String, enum: ENTITLEMENT_STATUSES, default: 'NONE' },
    percent: { type: Number, default: REFUSAL_PERCENT },
    ratePaise: { type: Number, default: null },
    amountPaise: { type: Number, default: null },
    /** Where the rate came from: the project's cost plan area (leg) the shop belongs to, priced for the shop's vendor. */
    source: { type: new Schema({ plan: Schema.Types.ObjectId, legKey: String, vendor: Schema.Types.ObjectId, negotiated: Boolean, far: Boolean }, { _id: false }), default: null },
    computedAt: { type: Date, default: null },
    withdrawnAt: { type: Date, default: null },
  },
  { _id: false },
);

const eventSchema = new Schema(
  { at: { type: Date, default: Date.now }, kind: { type: String, required: true }, from: String, to: String, by: { type: Schema.Types.ObjectId, ref: 'User' }, role: String, note: String, rev: Number },
  { _id: false },
);

const refusalSchema = new Schema(
  {
    project: { type: Schema.Types.ObjectId, ref: 'Project', required: true, index: true },
    site: { type: Schema.Types.ObjectId, ref: 'Site', required: true },
    /** The recce record of the shop when one existed (a refusal before any recce data has none). */
    submission: { type: Schema.Types.ObjectId, ref: 'RecceSubmission', default: null },
    channel: { type: String, enum: ['VENDOR', 'IN_HOUSE'], required: true },
    vendor: { type: Schema.Types.ObjectId, ref: 'Vendor', default: null },
    /** The login the shop was assigned to (the person who sent the proof; a vendor login claims an unassigned company shop first). */
    assignee: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    assignmentKey: { type: String, required: true },
    /** The successful contact verification this visit followed (attempt + verification cycle). */
    contactAttempt: { type: Schema.Types.ObjectId, ref: 'ShopContactAttempt', required: true },
    contactCycle: { type: Number, default: 0 },
    contactConfirmedAt: { type: Date, required: true },
    /** The project work session that was active when the proof was sent. */
    session: { type: Schema.Types.ObjectId, ref: 'ProjectWorkSession', default: null },

    reasonCode: { type: String, required: true },
    reasonLabel: { type: String, required: true },
    remarks: { type: String, default: '' },
    voice: { type: [storedFileSchema], default: [] },

    /** Visit proof: one original camera photo and the GPS fix read for it (never the project Start fix, never the shop's own coordinates). */
    photo: { type: storedFileSchema, required: true },
    gps: {
      type: new Schema({ lat: Number, lng: Number, accuracy: Number, gpsAt: Date }, { _id: false }),
      required: true,
    },
    photoCapturedAt: { type: Date, required: true },
    /** What the phone said about the source (camera only on the phone). A client claim: supporting information, not proof. */
    photoSource: { type: String, default: 'CAMERA' },
    /** The shop's stored location at submission time and the straight-line distance to the photo fix (shown to reviewers; no geofence). */
    shopLocation: { type: new Schema({ lat: Number, lng: Number }, { _id: false }), default: null },
    distanceM: { type: Number, default: null },
    flags: { type: [String], default: [] },
    receivedAt: { type: Date, required: true },

    status: { type: String, enum: REFUSAL_STATUSES, default: 'PENDING_REVIEW', index: true },
    /** True while PENDING_REVIEW or APPROVED: the partial unique index allows one active refusal per shop. */
    active: { type: Boolean, default: true },
    /** Compare-and-set counter: every review action matches the rev it was decided on. */
    rev: { type: Number, default: 0 },

    approval: { type: actorSchema, default: null },
    rejection: { type: actorSchema, default: null },
    revert: {
      type: new Schema(
        {
          user: { type: Schema.Types.ObjectId, ref: 'User' }, role: String, at: Date, reason: String, previousStatus: String,
          previousEntitlement: { type: new Schema({ status: String, ratePaise: Number, amountPaise: Number }, { _id: false }), default: null },
          rev: Number,
        },
        { _id: false },
      ),
      default: null,
    },
    entitlement: { type: entitlementSchema, default: () => ({}) },
    events: { type: [eventSchema], default: [] },

    idempotencyKey: { type: String, required: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { timestamps: true },
);
refusalSchema.index({ site: 1, createdAt: -1 });
refusalSchema.index({ site: 1 }, { unique: true, partialFilterExpression: { active: true }, name: 'one_active_refusal_per_shop' });
refusalSchema.index({ createdBy: 1, idempotencyKey: 1 }, { unique: true });
refusalSchema.index({ project: 1, status: 1 });
refusalSchema.index({ vendor: 1, status: 1 });
export const ShopRefusal = model('ShopRefusal', refusalSchema);
