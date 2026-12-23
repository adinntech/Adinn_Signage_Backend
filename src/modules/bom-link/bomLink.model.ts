import { Schema, model, Types, type InferSchemaType } from 'mongoose';

/**
 * One row per client-approved board already sent to BOM Studio, so sending again never creates a second BOM project
 * (idempotent). `width` / `height` are the approved size in inches at the time of sending.
 */
const sendSchema = new Schema(
  {
    project: { type: Schema.Types.ObjectId, ref: 'Project', required: true, index: true },
    site: { type: Schema.Types.ObjectId, ref: 'Site', required: true },
    key: { type: String, required: true },
    bomProjectCode: { type: String, required: true },
    bomProjectId: { type: String, required: true },
    widthInches: { type: Number, required: true },
    heightInches: { type: Number, required: true },
    sentBy: { type: Schema.Types.ObjectId, ref: 'User' },
    sentAt: { type: Date, default: () => new Date() },
  },
  { timestamps: true, collection: 'bom_bridge_sends' },
);
sendSchema.index({ project: 1, site: 1, key: 1 }, { unique: true });

export type BomBridgeSendDoc = InferSchemaType<typeof sendSchema> & { _id: Types.ObjectId };
export const BomBridgeSend = model('BomBridgeSend', sendSchema);
