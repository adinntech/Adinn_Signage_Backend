import { Schema, model } from 'mongoose';
import { storedFileSchema } from '../files/storedFile.schema';

/**
 * Shop contact verification (before a recce person starts a shop): the person calls the shop owner and confirms the outcome.
 * Kept apart from the recce status (RecceSubmission) so the existing recce workflow is not touched.
 */
export const CONTACT_STATUSES = ['CONTACT_PENDING', 'ON_HOLD', 'CONTACT_CONFIRMED'] as const;
export type ContactStatus = (typeof CONTACT_STATUSES)[number];

/** Default hold reasons (code -> label). The code is what is stored and validated; the label is kept with each attempt as shown then. */
export const HOLD_REASONS = [
  { code: 'NO_ANSWER', label: 'Shop owner did not attend the call' },
  { code: 'BOARD_NOT_NEEDED', label: 'Shop owner does not need the board' },
  { code: 'OWNER_NOT_AVAILABLE', label: 'Shop owner not available' },
  { code: 'SHOP_CLOSED', label: 'Shop temporarily closed' },
  { code: 'UNREACHABLE', label: 'Phone switched off / unreachable' },
  { code: 'WRONG_NUMBER', label: 'Wrong contact number' },
  { code: 'LATER_VISIT', label: 'Shop owner requested a later visit' },
  { code: 'OTHER', label: 'Other' },
] as const;
/** Reasons no longer offered for NEW attempts; stored attempts / latestHoldReason keep them (history stays readable, nothing is migrated). */
export const RETIRED_HOLD_REASON_CODES: readonly string[] = ['BOARD_NOT_NEEDED', 'LATER_VISIT'];
/** Active reasons: what the phone shows and what new attempts are validated against (same order as HOLD_REASONS). */
export const ACTIVE_HOLD_REASONS = HOLD_REASONS.filter((r) => !RETIRED_HOLD_REASON_CODES.includes(r.code));
export const HOLD_REASON_CODES = ACTIVE_HOLD_REASONS.map((r) => r.code) as [string, ...string[]];

/** Current contact state of one shop (one document per shop). `attemptCount` is the compare-and-set counter for new attempts. */
const shopContactSchema = new Schema(
  {
    project: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
    site: { type: Schema.Types.ObjectId, ref: 'Site', required: true, unique: true },
    status: { type: String, enum: CONTACT_STATUSES, default: 'CONTACT_PENDING' },
    /** Whose assignment the status belongs to (`IN_HOUSE:<user>` / `VENDOR:<vendor>`); a new assignee starts again from CONTACT_PENDING. */
    assignmentKey: { type: String, default: null },
    attemptCount: { type: Number, default: 0 },
    lastAttemptAt: { type: Date, default: null },
    lastAttempt: { type: Schema.Types.ObjectId, ref: 'ShopContactAttempt', default: null },
    heldAt: { type: Date, default: null },
    latestHoldReason: { type: new Schema({ code: String, label: String }, { _id: false }), default: null },
    confirmedAt: { type: Date, default: null },
    confirmedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    /**
     * Verification cycle (additive). A reviewer reverting an approved shop refusal starts a new cycle: status back to CONTACT_PENDING and
     * `reverify` true, so the shop is locked again (even though its recce record exists) until the owner is called and confirmed afresh.
     * Earlier attempts stay as history. 0 = the original cycle.
     */
    cycle: { type: Number, default: 0 },
    reverify: { type: Boolean, default: false },
    reopenedAt: { type: Date, default: null },
    reopenReason: { type: String, default: null },
    /** The refusal whose revert opened the current cycle (a repeated revert request never opens a second cycle). */
    reopenRef: { type: String, default: null },
  },
  { timestamps: true },
);
shopContactSchema.index({ project: 1, status: 1 });
export const ShopContact = model('ShopContact', shopContactSchema);

/** One contact attempt. Never edited or deleted by the application (history). */
const attemptSchema = new Schema(
  {
    project: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
    site: { type: Schema.Types.ObjectId, ref: 'Site', required: true },
    /** The site's assigned person at the time (in-house user or vendor login), when there is one. */
    assignment: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    assignmentKey: { type: String, required: true },
    userType: { type: String, enum: ['VENDOR', 'IN_HOUSE'], required: true },
    vendor: { type: Schema.Types.ObjectId, ref: 'Vendor', default: null },
    attemptNo: { type: Number, required: true },
    attended: { type: Boolean, required: true },
    reasonCode: { type: String, default: null },
    reasonLabel: { type: String, default: null },
    remarks: { type: String, default: '' },
    voice: { type: [storedFileSchema], default: [] },
    previousStatus: { type: String, enum: CONTACT_STATUSES, required: true },
    newStatus: { type: String, enum: CONTACT_STATUSES, required: true },
    idempotencyKey: { type: String, required: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    /** The verification cycle the attempt belongs to (see ShopContact.cycle). */
    cycle: { type: Number, default: 0 },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);
attemptSchema.index({ site: 1, attemptNo: 1 }, { unique: true });
attemptSchema.index({ createdBy: 1, idempotencyKey: 1 }, { unique: true });
attemptSchema.index({ project: 1, createdAt: -1 });
attemptSchema.index({ assignment: 1, createdAt: -1 });
attemptSchema.index({ project: 1, newStatus: 1 });
export const ShopContactAttempt = model('ShopContactAttempt', attemptSchema);
