import { Schema, model } from 'mongoose';

/** One answer from Accounts on a vendor payment mail (read from their reply). */
const paymentReplySchema = new Schema(
  {
    status: { type: String, enum: ['PAID', 'REJECTED', 'REVIEW'], required: true },
    messageId: String,
    from: String,
    receivedAt: Date,
    snippet: String,
    reason: String,
    at: { type: Date, default: () => new Date() },
  },
  { _id: false },
);

/**
 * 2026-12-30: a vendor payment release mail to Accounts (Recce Bills -> Vendor, sent by Recce Operations once every shop of the
 * vendor is completed). FULL = the whole balance (eligible - paid), PARTIAL = a part of it. Accounts' reply sets paymentStatus;
 * only PAID requests count as "previously paid". Amounts in paise, copied at send time so later changes never alter an old mail.
 */
const requestSchema = new Schema(
  {
    requestId: { type: String, required: true, unique: true },
    project: { type: Schema.Types.ObjectId, ref: 'Project', required: true, index: true },
    projectCode: String,
    projectName: String,
    vendor: { type: Schema.Types.ObjectId, ref: 'Vendor', required: true, index: true },
    vendorName: String,
    vendorCode: String,
    kind: { type: String, enum: ['FULL', 'PARTIAL'], required: true },
    amountPaise: { type: Number, required: true, min: 1 },
    billPaise: Number,
    approvedPaise: Number,
    releasedPaise: Number,
    shops: Number,
    /** SENDING while the mail API is called; FAILED never reached Accounts (Resend). */
    status: { type: String, enum: ['SENDING', 'SENT', 'FAILED'], required: true },
    to: [String],
    cc: [String],
    bcc: [String],
    subject: String,
    messageId: { type: String, index: true },
    payload: { type: Schema.Types.Mixed },
    error: String,
    sentAt: Date,
    sentBy: { type: Schema.Types.ObjectId, ref: 'User' },
    sentByName: String,
    attempts: { type: Number, default: 1 },
    resentAt: Date,
    /** `${project}:${vendor}` while the mail waits for Accounts: one waiting mail per vendor of a project (unique). */
    openKey: String,
    paymentStatus: { type: String, enum: ['PAID', 'REJECTED', 'REVIEW'] },
    paymentReply: { type: paymentReplySchema },
    paymentHistory: { type: [paymentReplySchema], default: undefined },
    paidAt: Date,
  },
  { timestamps: true },
);
requestSchema.index({ openKey: 1 }, { unique: true, partialFilterExpression: { openKey: { $type: 'string' } } });
export const VendorPaymentRequest = model('VendorPaymentRequest', requestSchema);
