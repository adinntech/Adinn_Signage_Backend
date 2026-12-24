import { Schema, model } from 'mongoose';
import { storedFileSchema } from '../files/storedFile.schema';

/**
 * Daily expense bills of an IN-HOUSE recce person against one project (paid out of that person's suspense).
 * Money is integer paise. One record per bill; a bill is never merged with another and never deleted.
 *
 * PENDING  -> waiting for Recce Operations (first submit, an edit, or a resubmit after rejection)
 * REJECTED -> Operations rejected the current version with a reason; the person may correct and resubmit
 * SETTLING -> short-lived: the approval is moving the amount into the suspense (`settled`); nothing else may change it
 * SETTLED  -> approved and settled against the oldest issued suspense allocation(s); read-only for ever
 */
export const RECCE_BILL_STATUSES = ['PENDING', 'REJECTED', 'SETTLING', 'SETTLED'] as const;
export type RecceBillStatus = (typeof RECCE_BILL_STATUSES)[number];
export const BILL_STAGES = ['OPS', 'HEAD', 'CMD'] as const;
export type BillStage = (typeof BILL_STAGES)[number];

/** One submitted version of a bill. Versions are only ever appended. */
const versionSchema = new Schema(
  {
    version: { type: Number, required: true },
    amountPaise: { type: Number, required: true, min: 1 },
    description: { type: String, default: '' },
    files: { type: [storedFileSchema], default: [] },
    voice: { type: [storedFileSchema], default: [] },
    submittedAt: { type: Date, required: true },
    submittedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { _id: false },
);

/** Everything that happened to the bill (audit trail shown as history). */
const eventSchema = new Schema(
  {
    at: { type: Date, required: true },
    by: { type: Schema.Types.ObjectId, ref: 'User' },
    action: { type: String, required: true }, // SUBMITTED | EDITED | RESUBMITTED | REJECTED | SETTLED
    version: Number,
    amountPaise: Number,
    /** 2026-12-24: AMOUNT_CHANGED_*: the amount before the change (amountPaise = after). */
    fromPaise: Number,
    reason: String,
  },
  { _id: false },
);

const recceBillSchema = new Schema(
  {
    billNo: { type: String, required: true, unique: true },
    batchId: { type: String, required: true, index: true },
    project: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    status: { type: String, enum: RECCE_BILL_STATUSES, default: 'PENDING' },
    /**
     * 2026-12-15: a PENDING bill goes Operations -> Operation Head -> CMD; this is whose turn it is (missing = OPS, older
     * bills). Only CMD's approval settles it. The status stays PENDING meanwhile (the mobile app sees "waiting").
     */
    stage: { type: String, enum: BILL_STAGES },
    /** 2026-12-16: Operations verified this bill; it moves to the Operation Head with "Move to Operation Head". */
    opsVerifiedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    opsVerifiedAt: Date,
    /** Test data made by src/scripts/dummy-recce-bills.ts (removed by its --clean). */
    dummy: { type: Boolean },
    opsApprovedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    opsApprovedAt: Date,
    headApprovedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    headApprovedAt: Date,
    /** Which step rejected it. */
    rejectedStage: { type: String, enum: BILL_STAGES },
    currentVersion: { type: Number, required: true, default: 1 },
    amountPaise: { type: Number, required: true, min: 1 },
    /**
     * 2026-12-24 part approval: Operations / Operation Head / CMD may set the amount to approve (reason required); amountPaise is then
     * that amount (settle / overflow / totals use it) and claimedPaise keeps what the person claimed for this version. The difference
     * is the rejected part. Missing = nothing cut. Cleared when the person edits / resubmits the bill.
     */
    claimedPaise: Number,
    /** Compare-and-set counter: every change moves it, so a stale edit / approval / rejection is refused. */
    rev: { type: Number, default: 0 },
    versions: { type: [versionSchema], default: [] },
    events: { type: [eventSchema], default: [] },
    submittedAt: { type: Date, required: true },
    rejectedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    rejectedAt: Date,
    rejectionReason: String,
    rejectedVersion: Number,
    approvedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    approvedAt: Date,
    approvedVersion: Number,
    settledAt: Date,
    /** One settlement per bill: `<billNo>-v<version>`. */
    settlementRef: String,
    settlement: { type: [{ suspense: { type: Schema.Types.ObjectId, ref: 'Suspense' }, paise: Number, _id: false }], default: [] },
    /**
     * 2026-12-19 overflow, fixed at CMD's approval (see recceBill.overflow.ts). adjustPaise: above the released cash but inside the
     * allocation, taken off the pending release (adjustedAt = when). payPaise: above the whole allocation, paid to the person
     * (2026-12-20: paidAt / paidBy = when Operations released it, "Paid overflow"; CMD only approves it). Missing = 0 (older bills).
     */
    adjustPaise: Number,
    /** 2026-12-20: part of adjustPaise already taken off a release (a bill can span two releases); adjustedAt is set when all of it is. */
    adjustDonePaise: Number,
    adjustedAt: Date,
    payPaise: Number,
    paidAt: Date,
    paidBy: { type: Schema.Types.ObjectId, ref: 'User' },
    /** Retry protection for one submit: the client's key plus the row's key. */
    submissionKey: String,
    rowKey: String,
  },
  { timestamps: true },
);
recceBillSchema.index({ project: 1, user: 1, submittedAt: -1 });
recceBillSchema.index({ user: 1, status: 1 });
recceBillSchema.index({ project: 1, status: 1 });
recceBillSchema.index({ settlementRef: 1 }, { unique: true, partialFilterExpression: { settlementRef: { $type: 'string' } } });
recceBillSchema.index({ user: 1, submissionKey: 1, rowKey: 1 }, { unique: true, partialFilterExpression: { submissionKey: { $type: 'string' } } });
export const RecceBill = model('RecceBill', recceBillSchema);

/** Bills still waiting for review or settlement: they count in "Submitted Bills & Amount" (never in settled / outstanding). */
export const OPEN_BILL_STATUSES: RecceBillStatus[] = ['PENDING', 'SETTLING'];
