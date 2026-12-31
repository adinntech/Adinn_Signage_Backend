import { Schema, model } from 'mongoose';
import { storedFileSchema } from '../files/storedFile.schema';
import { suggestedMediaSchema } from '../ratecards/ratecard.model';
import { SCENARIOS, UNITS } from './site.fields';

/** PENDING until the shop is given to a recce mobile login; IN_PROGRESS from then on. Later recce statuses are added in later phases. */
export const SITE_STATUSES = ['PENDING', 'IN_PROGRESS'] as const;
export const APPROVAL_STATES = ['PENDING', 'APPROVED', 'CORRECTION'] as const;
export type ApprovalState = (typeof APPROVAL_STATES)[number];

const siteSchema = new Schema(
  {
    project: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
    siteCode: { type: String, required: true, unique: true }, // SGN-AMUL-2026-001-S001
    seq: { type: Number, required: true },
    scenario: { type: String, enum: SCENARIOS, required: true },
    shopName: String,
    dealerName: String,
    location: String,
    district: String,
    address1: String,
    address2: String,
    address3: String,
    pincode: String,
    mobile: String,
    mobileAlt: String,
    gstin: String,
    contactPerson: String,
    width: Number,
    height: Number,
    unit: { type: String, enum: UNITS },
    quantity: { type: Number, default: 1 },
    sqft: Number, // derived: width x height x quantity in sq.ft
    boardType: String,
    remarks: String,
    clientSiteCode: String,
    extra: { type: Schema.Types.Mixed }, // any other client columns, original header -> value
    dupKey: { type: String, index: true },
    /** Work area chosen by the smart plan (a key of the cost plan's area); shops are given to a team by it. */
    planArea: { type: String, index: true },
    status: { type: String, enum: SITE_STATUSES, default: 'PENDING' },
    /** Two independent pre-recce approvals of the shop details / board measurement. */
    opsApproval: { type: String, enum: APPROVAL_STATES, default: 'PENDING' },
    bdApproval: { type: String, enum: APPROVAL_STATES, default: 'PENDING' },
    /** Map position, used for distance and routes. Set by Operations in Shop Allocation. */
    lat: Number,
    lng: Number,
    /** How the position was found: typed / clicked by a person, or looked up from the address. */
    geoQuality: { type: String, enum: ['MANUAL', 'GPS', 'ADDRESS', 'AREA', 'PINCODE'] },
    /** Who will do the recce: a vendor or the in-house team. Empty = not allocated yet. */
    channel: { type: String, enum: ['VENDOR', 'IN_HOUSE'] },
    vendor: { type: Schema.Types.ObjectId, ref: 'Vendor' },
    allocatedAt: Date,
    allocatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    /** The recce mobile login (in-house executive or a vendor's login) that does this shop, with when and by whom (Operations). */
    assignedTo: { type: Schema.Types.ObjectId, ref: 'User', index: true },
    assignedToAt: Date,
    assignedToBy: { type: Schema.Types.ObjectId, ref: 'User' },
    opsApprovalAt: Date,
    opsApprovalBy: { type: Schema.Types.ObjectId, ref: 'User' },
    bdApprovalAt: Date,
    bdApprovalBy: { type: Schema.Types.ObjectId, ref: 'User' },
    approvalNote: String,
    approvalUpdatedAt: Date,
    approvalUpdatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    /** Photos the vendor uploaded from the mobile app for this shop (max 10). */
    vendorImages: { type: [storedFileSchema], default: undefined },
    importBatch: { type: Schema.Types.ObjectId, ref: 'ImportBatch' },
    sourceRow: Number,
    /** 2026-12-20: the Slot the shop came in (unset = Slot 1): extra shops Client Servicing sent after the first list. */
    slot: { type: Number, index: true },
    /** 2026-12-31: media types Client Servicing suggested for this shop (from the handover shop table). Never boards by themselves. */
    suggestedMedia: { type: [suggestedMediaSchema], default: undefined },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    deletedAt: Date,
  },
  { timestamps: true },
);
siteSchema.index({ project: 1, deletedAt: 1, seq: 1 });
siteSchema.index({ project: 1, dupKey: 1 });
siteSchema.index({ project: 1, district: 1 });
siteSchema.index({ project: 1, status: 1 });
export const Site = model('Site', siteSchema);

const issue = new Schema({ field: String, code: String, message: String }, { _id: false });

const batchSchema = new Schema(
  {
    project: { type: Schema.Types.ObjectId, ref: 'Project', required: true, index: true },
    fileName: String,
    fileSize: Number,
    /** The project file this was extracted from (empty for a plain upload), so extracting the same file again keeps the edits. */
    sourceFileId: { type: String, index: true },
    /** 2026-12-20: Slot of the handover shop list this batch was extracted from (unset = Slot 1). */
    slot: Number,
    sheetName: String,
    headers: [String],
    mapping: { type: Schema.Types.Mixed, default: {} },
    scenario: { type: String, enum: SCENARIOS },
    defaultUnit: { type: String, enum: UNITS, default: 'ft' },
    duplicatePolicy: { type: String, enum: ['skip', 'import', 'update'], default: 'skip' },
    status: { type: String, enum: ['UPLOADED', 'PREVIEWED', 'COMMITTING', 'COMMITTED', 'FAILED', 'DISCARDED'], default: 'UPLOADED', index: true },
    totalRows: { type: Number, default: 0 },
    summary: { valid: Number, warning: Number, error: Number, duplicates: Number, skipped: Number, importable: Number },
    result: { created: Number, updated: Number, skippedRows: Number, errorRows: Number },
    committedAt: Date,
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true },
);
export const ImportBatch = model('ImportBatch', batchSchema);

const rowSchema = new Schema({
  batch: { type: Schema.Types.ObjectId, ref: 'ImportBatch', required: true },
  rowNumber: { type: Number, required: true }, // row number in the uploaded sheet
  raw: { type: Schema.Types.Mixed, required: true }, // header -> cell text
  mapped: { type: Schema.Types.Mixed, default: {} },
  extra: { type: Schema.Types.Mixed },
  errors: [issue],
  warnings: [issue],
  state: { type: String, enum: ['VALID', 'WARNING', 'ERROR'], default: 'VALID' },
  dupKey: String,
  dup: { type: { type: String, enum: ['FILE', 'EXISTING', 'DEALER'] }, ref: String },
  skipped: { type: Boolean, default: false },
  /** 2026-12-31: suggested media types of the matching handover shop row (copied to the Site on commit). */
  suggestedMedia: { type: [suggestedMediaSchema], default: undefined },
  /** Values typed in the review step (mapped key -> value). Applied over the sheet values every time the rows are evaluated again. */
  overrides: { type: Schema.Types.Mixed },
  /** Who changed what, oldest first, shown as the edit history in the review step. */
  edits: [{ _id: false, field: String, from: String, to: String, at: Date, by: { type: Schema.Types.ObjectId, ref: 'User' } }],
});
rowSchema.index({ batch: 1, rowNumber: 1 });
rowSchema.index({ batch: 1, state: 1 });
export const ImportRow = model('ImportRow', rowSchema);
