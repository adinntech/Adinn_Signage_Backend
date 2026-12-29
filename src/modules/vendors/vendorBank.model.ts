import { Schema, model } from 'mongoose';

/** Account details of a vendor with a cost, keyed by the Zoho contact. Not tied to a project, so project deletes never touch it. */
const vendorBankSchema = new Schema(
  {
    zohoContactId: { type: String, required: true, unique: true },
    name: String,
    mobile: String,
    accountHolderName: String,
    accountNumber: String,
    ifsc: String,
    bankName: String,
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true },
);
export const VendorBank = model('VendorBank', vendorBankSchema);
