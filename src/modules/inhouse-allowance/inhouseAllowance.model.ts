import { Schema, model } from 'mongoose';

/** Bank details of the person who is paid the allowance (the in-house recce person or the labour they hired). One per in-house login. */
const bankSchema = new Schema(
  {
    name: { type: String, trim: true },
    mobile: { type: String, trim: true },
    accountHolderName: { type: String, trim: true },
    accountNumber: { type: String, trim: true },
    ifsc: { type: String, trim: true, uppercase: true },
    bankName: { type: String, trim: true },
  },
  { _id: false },
);

const profileSchema = new Schema(
  {
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
    bank: { type: bankSchema, default: () => ({}) },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true },
);
export const InhouseProfile = model('InhouseProfile', profileSchema);

export const ALLOWANCE_STATUSES = ['SENT', 'FAILED'] as const;

/** One line of the "Labour Food Allowance & Transport Expenses Request" table. Amount = days x allowance per day. */
const rowSchema = new Schema(
  {
    fromDate: { type: String, required: true }, // YYYY-MM-DD
    toDate: { type: String, required: true },
    description: { type: String, required: true, trim: true },
    days: { type: Number, required: true, min: 1 },
    // 2026-12-15: may be negative for the "Less: balance" row of a first release (the total stays >= 0).
    perDay: { type: Number, required: true },
    amount: { type: Number, required: true },
  },
  { _id: false },
);

/** One answer from Accounts on an allowance mail: their reply (messageId, from) or a person's manual mark (markedBy). */
const paymentReplySchema = new Schema(
  {
    status: { type: String, enum: ['PAID', 'REJECTED', 'REVIEW'], required: true },
    messageId: String,
    from: String,
    receivedAt: Date,
    snippet: String,
    reason: String,
    markedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    at: { type: Date, default: () => new Date() },
  },
  { _id: false },
);

/** The request is a record of what was mailed to Accounts: account details are copied in so later edits never change an old mail. */
const requestSchema = new Schema(
  {
    requestId: { type: String, required: true, unique: true },
    project: { type: Schema.Types.ObjectId, ref: 'Project', required: true, index: true },
    projectCode: String,
    projectName: String,
    shopCount: { type: Number, min: 0 },
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    userName: String,
    employeeId: String,
    rows: { type: [rowSchema], default: [] },
    totalAmount: { type: Number, required: true, min: 0 },
    account: { type: bankSchema, default: () => ({}) },
    status: { type: String, enum: ALLOWANCE_STATUSES, required: true },
    to: [String],
    cc: [String],
    bcc: [String],
    subject: String,
    body: String,
    attachmentNames: [String],
    sentAt: Date,
    error: String,
    sentBy: { type: Schema.Types.ObjectId, ref: 'User' },
    idempotencyKey: String,
    /** MANUAL = sent from the In-house allowance screen; CMD_APPROVAL = sent by itself when CMD approved the person's line. */
    source: { type: String, enum: ['MANUAL', 'CMD_APPROVAL', 'OVERFLOW_RELEASE', 'BALANCE_RELEASE', 'EXCESS_RETURN'], default: 'MANUAL' },
    /**
     * 2027-01-01 EXCESS_RETURN (Operations, one person): the verified bills and the verified returns this mail was worked out from.
     * Once mailed (sent or waiting for a resend) those bills can no longer be rejected / un-verified / changed. Amounts in rupees.
     */
    excess: {
      type: new Schema(
        {
          billIds: [{ type: Schema.Types.ObjectId, ref: 'RecceBill' }],
          returnIds: [{ type: Schema.Types.ObjectId, ref: 'RecceReturn' }],
          approved: Number,
          released: Number,
          bills: Number,
          returnAmount: Number,
        },
        { _id: false },
      ),
      default: undefined,
    },
    /** 2026-12-24: the exact mail sent (or tried), so CMD can resend a failed one from Mail history. */
    payload: { type: Schema.Types.Mixed },
    /** Set on the record once a failed mail is resent (CMD approval lines: never mailed twice). */
    retryKey: String,
    attempts: { type: Number, default: 1 },
    resentAt: Date,
    resentBy: { type: Schema.Types.ObjectId, ref: 'User' },
    lineKey: String,
    versionNo: Number,
    /** One mail can carry several people (bulk approval): the Request ID printed in that mail. */
    mailRequestId: String,
    /** 2026-12-28: our own Message-ID of the mail (made by Node, the mail API only puts it in the header): a release mail replies in its thread. */
    messageId: { type: String, index: true },
    /** The subject as delivered (with the "Action Required - " the mail API adds), for the "Re:" of a mail in this thread. */
    threadSubject: String,
    /** The Message-ID of the CMD approval mail this mail replied to (sent in that thread). */
    inReplyTo: String,
    /** 2026-12-28: what Accounts answered to this mail (read from their reply, or marked by a person). None yet = awaiting Accounts. */
    paymentStatus: { type: String, enum: ['PAID', 'REJECTED', 'REVIEW'] },
    paymentReply: { type: paymentReplySchema },
    paymentHistory: { type: [paymentReplySchema], default: undefined },
  },
  { timestamps: true },
);
requestSchema.index({ createdAt: -1 });
requestSchema.index({ 'excess.billIds': 1 }, { partialFilterExpression: { source: 'EXCESS_RETURN' } });
requestSchema.index({ idempotencyKey: 1 }, { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string' } } });
export const InhouseAllowanceRequest = model('InhouseAllowanceRequest', requestSchema);
