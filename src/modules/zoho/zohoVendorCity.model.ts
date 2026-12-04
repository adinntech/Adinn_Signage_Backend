import { Schema, model, type InferSchemaType } from 'mongoose';

/**
 * The saved copy of every Zoho vendor (all Contact Codes, Signage creditors included): list fields at once, full details (address,
 * city, registration-form fields) read by the sync and again after a week. While ZOHO_API_ENABLED is false this is where every
 * vendor list, search, count and registration lookup is answered from. Zoho stays the source; nothing here is edited by hand.
 */
const schema = new Schema(
  {
    zohoContactId: { type: String, required: true, unique: true },
    vendorNo: { type: String, default: null },
    name: { type: String, default: null },
    email: { type: String, default: null },
    mobile: { type: String, default: null },
    gstin: { type: String, default: null },
    pan: { type: String, default: null },
    contactCode: { type: String, default: null },
    zohoStatus: { type: String, enum: ['active', 'inactive'], default: 'active' },
    zohoCreatedAt: { type: Date, default: null },
    createdByName: { type: String, default: null },
    /** The city: Zoho's own billing city, or else the last part of the address ("..., Ellis Nagar, Madurai - 625010" gives Madurai). */
    city: { type: String, default: null, index: true },
    address: { type: String, default: null },
    state: { type: String, default: null },
    /** Every address of the vendor from Zoho as separate parts. */
    addresses: { type: [new Schema({ kind: String, address: String, street2: String, city: String, state: String, zip: String }, { _id: false })], default: [] },
    /** The registration-form fields of the vendor (toVendorFields), so the form can be filled while Zoho is switched off. */
    form: { type: Schema.Types.Mixed, default: null },
    /** Last time the vendor appeared in the Zoho vendor list (the list sync). */
    listedAt: { type: Date, default: null },
    /** Last time the vendor's full details were read from Zoho; 1970 = only the list fields are saved so far. */
    checkedAt: { type: Date, required: true, default: () => new Date() },
  },
  { timestamps: false },
);

export type ZohoVendorCityDoc = InferSchemaType<typeof schema>;
export const ZohoVendorCity = model<ZohoVendorCityDoc>('ZohoVendorCity', schema);
