import { Schema, model } from 'mongoose';

export const APPROVAL_MODES = ['HEAD_ONLY', 'HEAD_CMD'] as const;
export type ApprovalMode = (typeof APPROVAL_MODES)[number];
export const DEFAULT_LIMIT = 5000;

/**
 * In-house recce amount approval policy (one document, set by Admin).
 * HEAD_ONLY: Operation Head's approval is final for any amount.
 * HEAD_CMD: an in-house employee's amount ABOVE the limit also needs CMD after the Head (exactly the limit = Head only).
 * Vendor allocations never go to CMD.
 */
const policySchema = new Schema(
  {
    key: { type: String, default: 'default', unique: true },
    limit: { type: Number, default: DEFAULT_LIMIT, min: 0 },
    mode: { type: String, enum: APPROVAL_MODES, default: 'HEAD_CMD' },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true },
);
export const InhouseApprovalPolicy = model('InhouseApprovalPolicy', policySchema);
