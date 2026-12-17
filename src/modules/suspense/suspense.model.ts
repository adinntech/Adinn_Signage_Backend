import { Schema, model } from 'mongoose';

/** Suspense = cash advance given to an IN-HOUSE recce person before the recce. All money is stored as integer paise. */
export const SUSPENSE_STATUSES = ['PENDING_ISSUE', 'ISSUED', 'SETTLED', 'CANCELLED'] as const;
export type SuspenseStatus = (typeof SUSPENSE_STATUSES)[number];

const historySchema = new Schema(
  {
    at: { type: Date, default: Date.now },
    by: { type: Schema.Types.ObjectId, ref: 'User' },
    action: { type: String, required: true }, // ALLOCATED | ISSUED | SETTLED | CANCELLED
    note: String,
  },
  { _id: false },
);

/** One allocation of suspense (one project area given to one in-house person). Never merged: a second allocation is a second record. */
const suspenseSchema = new Schema(
  {
    project: { type: Schema.Types.ObjectId, ref: 'Project', required: true, index: true },
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    channel: { type: String, enum: ['IN_HOUSE'], default: 'IN_HOUSE', immutable: true },
    legKey: { type: String, required: true },
    legName: String,
    shopCount: { type: Number, required: true, min: 0 },
    estimatedPaise: { type: Number, required: true, min: 0 },
    amountPaise: { type: Number, required: true, min: 0 },
    issuedPaise: { type: Number, default: 0, min: 0 },
    /** 2026-12-15: first release (issued < amount); the balance was released after the first part's bills (when and by whom). */
    balanceReleasedAt: Date,
    balanceReleasedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    settledPaise: { type: Number, default: 0, min: 0 },
    returnedPaise: { type: Number, default: 0, min: 0 },
    currency: { type: String, default: 'INR' },
    status: { type: String, enum: SUSPENSE_STATUSES, default: 'PENDING_ISSUE' },
    remarks: String,
    /** Made from the estimated cost and kept in step with the shops the person holds. A typed amount (auto false) is never touched. */
    auto: { type: Boolean, default: false },
    allocatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    allocatedAt: { type: Date, default: Date.now },
    issuedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    issuedAt: Date,
    settledBy: { type: Schema.Types.ObjectId, ref: 'User' },
    settledAt: Date,
    /** What the Operations user saw and agreed to when other suspense was already open. */
    ackOutstandingPaise: { type: Number, default: 0 },
    ackBalanceRevision: Number,
    idempotencyKey: String,
    history: { type: [historySchema], default: [] },
  },
  { timestamps: true },
);
suspenseSchema.index({ user: 1, status: 1 });
suspenseSchema.index({ user: 1, project: 1 });
suspenseSchema.index({ idempotencyKey: 1 }, { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string' } } });
export const Suspense = model('Suspense', suspenseSchema);

/** Per-person counter that goes up on every change, so a warning shown earlier can be recognised as stale. Not project-owned. */
const balanceSchema = new Schema({ user: { type: Schema.Types.ObjectId, ref: 'User', required: true, unique: true }, revision: { type: Number, default: 0 } });
export const SuspenseBalance = model('SuspenseBalance', balanceSchema);
