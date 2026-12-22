import { Schema, model, type InferSchemaType } from 'mongoose';

/**
 * Recce plan approval (2026-12-09). Every "Send for Approval" saves one version: who does which shops (each in-house person,
 * each vendor area), the amount the server worked out, and the Operation Head / CMD decisions on each line. Approved lines
 * that did not change are carried into the next version as they are; changed or new lines need a fresh approval.
 * Older versions stay read only (SUPERSEDED) as the history.
 */
export const ITEM_STATUSES = ['PENDING_HEAD', 'PENDING_CMD', 'APPROVED', 'REJECTED'] as const;
export type ItemStatus = (typeof ITEM_STATUSES)[number];
export const ITEM_CHANGES = ['NEW', 'CHANGED', 'SAME'] as const;
export const DECISIONS = ['APPROVED', 'REJECTED', 'VENDOR_CHANGED'] as const;

const decisionSchema = new Schema(
  {
    stage: { type: String, enum: ['HEAD', 'CMD'], required: true },
    decision: { type: String, enum: DECISIONS, required: true },
    by: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    byName: String,
    at: { type: Date, required: true },
    comment: String,
    /** VENDOR_CHANGED: the vendor before and after. */
    fromVendorName: String,
    toVendorName: String,
    /** A Head rejection may suggest a vendor; Operations decides. */
    suggestedVendor: { type: Schema.Types.ObjectId, ref: 'Vendor' },
    suggestedVendorName: String,
    /** 2026-12-16: a Head rejection of an in-house share may suggest a person; Operations decides. */
    suggestedUser: { type: Schema.Types.ObjectId, ref: 'User' },
    suggestedUserName: String,
  },
  { _id: false },
);

/** 2026-12-15: one part of a merged in-house line: the person's own shops and the rejected share added to them. */
const partSchema = new Schema(
  {
    kind: { type: String, enum: ['ORIGINAL', 'EXTRA'], required: true },
    siteIds: { type: [Schema.Types.ObjectId], default: [] },
    shops: { type: Number, default: 0 },
    days: { type: Number, default: 0 },
    nights: { type: Number, default: 0 },
    routeKm: { type: Number, default: 0 },
    travel: { type: Number, default: 0 },
    food: { type: Number, default: 0 },
    stay: { type: Number, default: 0 },
    local: { type: Number, default: 0 },
    other: { type: Number, default: 0 },
    amount: { type: Number, default: 0 },
    tripStart: String,
    tripEnd: String,
    /** First release of this part (2026-12-15); absent = the whole amount. */
    releaseAmount: Number,
    /** EXTRA: the rejected line the shops came from. */
    fromKey: String,
    fromName: String,
  },
  { _id: false },
);

const itemSchema = new Schema(
  {
    /** Stable id of the line across versions: `IN_HOUSE:<area>:<userId>` or `VENDOR:<area>`. */
    key: { type: String, required: true },
    kind: { type: String, enum: ['IN_HOUSE', 'VENDOR'], required: true },
    legKey: { type: String, required: true },
    legName: String,
    /** 2026-12-20: the shop Slot of the area (unset = Slot 1): Slot 2+ lines are extra shops, mailed as added shops. */
    slot: Number,
    employee: { type: Schema.Types.ObjectId, ref: 'User' },
    employeeName: String,
    vendor: { type: Schema.Types.ObjectId, ref: 'Vendor' },
    vendorName: String,
    siteIds: { type: [Schema.Types.ObjectId], default: [] },
    shops: { type: Number, default: 0 },
    tripStart: String,
    tripEnd: String,
    days: { type: Number, default: 0 },
    nights: { type: Number, default: 0 },
    routeKm: { type: Number, default: 0 },
    travel: { type: Number, default: 0 },
    food: { type: Number, default: 0 },
    stay: { type: Number, default: 0 },
    local: { type: Number, default: 0 },
    other: { type: Number, default: 0 },
    /** Worked out by the server, never taken from the client. */
    amount: { type: Number, required: true },
    /**
     * 2026-12-15, in-house: the first release Operations set (less than the amount). The rest is released when the bills of
     * this first part are approved ("Release balance"). Absent = the whole amount at once.
     */
    releaseAmount: Number,
    needsCmd: { type: Boolean, default: false },
    status: { type: String, enum: ITEM_STATUSES, required: true },
    change: { type: String, enum: ITEM_CHANGES, default: 'NEW' },
    /** SAME lines: the version whose approval they keep. */
    carriedFrom: Number,
    /** Who / which shops / which vendor / how much: a decision is accepted only for the line the approver saw. */
    fingerprint: { type: String, required: true },
    decisions: { type: [decisionSchema], default: [] },
    /**
     * 2026-12-15, a rejected in-house share given to a person already in the area:
     * - not finally approved yet: one merged line, `parts` = their own shops + the added share (amount = the two added up);
     * - already finally approved (allowance mailed): a separate add-on line (`addOnTo` = their approved line), approved and
     *   mailed on its own.
     */
    parts: { type: [partSchema], default: undefined },
    addOnTo: String,
    addOnFrom: String,
    addOnFromName: String,
    /** A rejected line whose shops the Operation Head gave to another in-house person of the area (nothing left to fix). */
    givenTo: { type: Schema.Types.ObjectId, ref: 'User' },
    givenToName: String,
  },
  { _id: false },
);

const versionSchema = new Schema(
  {
    project: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
    plan: { type: Schema.Types.ObjectId, ref: 'CostPlan', required: true },
    versionNo: { type: Number, required: true },
    status: { type: String, enum: ['OPEN', 'SUPERSEDED'], default: 'OPEN' },
    reason: String,
    justification: String,
    submittedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    submittedByName: String,
    submittedAt: { type: Date, required: true },
    /** The policy the version was sent under (a later policy change does not move lines already sent). */
    policy: { limit: Number, mode: String },
    items: { type: [itemSchema], default: [] },
    /** Lines of the previous version that are gone in this one. */
    removed: { type: [{ key: String, label: String, _id: false }], default: [] },
  },
  { timestamps: true },
);
versionSchema.index({ project: 1, versionNo: -1 }, { unique: true });
versionSchema.index({ 'items.status': 1, status: 1 });

export type PlanVersionDoc = InferSchemaType<typeof versionSchema>;
export type PlanItem = PlanVersionDoc['items'][number];
/** The plain fields of one line (no sub-document methods): what the service builds before the version is saved. */
export type PlanItemFields = InferSchemaType<typeof itemSchema>;
export const PlanVersion = model('CostPlanVersion', versionSchema);
