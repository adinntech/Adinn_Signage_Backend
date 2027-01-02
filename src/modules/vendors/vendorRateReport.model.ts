import { Schema, model } from 'mongoose';
import { storedFileSchema } from '../files/storedFile.schema';

/**
 * A vendor rate report PDF made from Vendor master (not from a project). The bytes live in local storage or Spaces through
 * the files module; this record keeps where they are. Reports made from a project are that project's files instead.
 */
const schema = new Schema(
  {
    reportNo: { type: String, required: true },
    zohoContactId: { type: String, required: true, index: true },
    vendorName: { type: String, required: true },
    file: { type: storedFileSchema, required: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true },
);

export const VendorRateReport = model('VendorRateReport', schema);
