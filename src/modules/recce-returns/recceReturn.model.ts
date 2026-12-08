import { Schema, model } from 'mongoose';
import { storedFileSchema } from '../files/storedFile.schema';

/**
 * Unused suspense cash an IN-HOUSE recce person gives back for one project (with payment screenshot proof).
 * Money is integer paise. One record per return row; never merged, never deleted.
 *
 * PENDING  -> waiting for Recce Operations (first submit, an edit, or a resubmit after rejection)
 * REJECTED -> Operations rejected the current version with a reason; balances unchanged; the person may correct and resubmit
 * POSTING  -> short-lived: the approval is moving the amount into the suspense (`returned`); nothing else may change it
 * RETURNED -> approved and posted against the oldest issued suspense allocation(s); read-only for ever
 */
export const RECCE_RETURN_STATUSES = ['PENDING', 'REJECTED', 'POSTING', 'RETURNED'] as const;
export type RecceReturnStatus = (typeof RECCE_RETURN_STATUSES)[number];

/** One submitted version of a return. Versions are only ever appended. */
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

/** Everything that happened to the return (history). */
const eventSchema = new Schema(
  {
    at: { type: Date, required: true },
    by: { type: Schema.Types.ObjectId, ref: 'User' },
    action: { type: String, required: true }, // SUBMITTED | EDITED | RESUBMITTED | REJECTED | RETURNED
    version: Number,
    amountPaise: Number,
    reason: String,
  },
  { _id: false },
);

const recceReturnSchema = new Schema(
  {
    returnNo: { type: String, required: true, unique: true },
    batchId: { type: String, required: true, index: true },
    project: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    status: { type: String, enum: RECCE_RETURN_STATUSES, default: 'PENDING' },
    currentVersion: { type: Number, required: true, default: 1 },
    amountPaise: { type: Number, required: true, min: 1 },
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
    returnedAt: Date,
    /** One posting per return: `<returnNo>-v<version>`. */
    settlementRef: String,
    settlement: { type: [{ suspense: { type: Schema.Types.ObjectId, ref: 'Suspense' }, paise: Number, _id: false }], default: [] },
    /** Retry protection for one submit: the client's key plus the row's key. */
    submissionKey: String,
    rowKey: String,
  },
  { timestamps: true },
);
recceReturnSchema.index({ project: 1, user: 1, submittedAt: -1 });
recceReturnSchema.index({ user: 1, status: 1 });
recceReturnSchema.index({ project: 1, status: 1 });
recceReturnSchema.index({ settlementRef: 1 }, { unique: true, partialFilterExpression: { settlementRef: { $type: 'string' } } });
recceReturnSchema.index({ user: 1, submissionKey: 1, rowKey: 1 }, { unique: true, partialFilterExpression: { submissionKey: { $type: 'string' } } });
export const RecceReturn = model('RecceReturn', recceReturnSchema);

/** Returns still waiting for review or posting: they reserve cash (never part of `returned` / outstanding until posted). */
export const OPEN_RETURN_STATUSES: RecceReturnStatus[] = ['PENDING', 'POSTING'];
