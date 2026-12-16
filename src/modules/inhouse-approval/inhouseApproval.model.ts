import { Schema, model } from 'mongoose';

export const APPROVAL_MODES = ['HEAD_ONLY', 'HEAD_CMD'] as const;
export type ApprovalMode = (typeof APPROVAL_MODES)[number];
export const DEFAULT_LIMIT = 5000;

/**
 * In-house recce amount approval policy (one document, set by Admin).
 * HEAD_ONLY: Operation Head's approval is final for any amount.
 * HEAD_CMD: every line (in-house and vendor) needs CMD after the Head. HEAD_ONLY: the Head is final.
 * `limit` is no longer used (2026-12-10); it stays only for old versions and the change history.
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
