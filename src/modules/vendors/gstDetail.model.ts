import { Schema, model } from 'mongoose';

/**
 * GST registrations the company already knows (same shape as the Roadshow project's `gstdetails`, so records can be copied across).
 * Looked up before the paid GST provider: a number found here needs no key and no credit. Filled by `scripts/import-gst-details.ts`.
 */
const gstDetailSchema = new Schema(
  {
    gst_number: { type: String, required: true, unique: true, uppercase: true, trim: true, match: /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/ },
    business_name: { type: String, required: true, trim: true },
    business_pan: { type: String, trim: true, uppercase: true },
    business_address: { type: String, trim: true },
    business_department_code: { type: String, trim: true },
    business_entity_type: { type: String, trim: true },
    business_registration_type: { type: String, trim: true },
    business_registration_date: Date,
    nature_of_business: { type: String, trim: true },
    status: { type: String, enum: ['Active', 'Inactive', 'Suspended', 'Cancelled'], default: 'Active' },
  },
  { timestamps: true },
);
gstDetailSchema.index({ business_pan: 1 });
gstDetailSchema.index({ business_name: 1 });

export const GstDetail = model('GstDetail', gstDetailSchema);
