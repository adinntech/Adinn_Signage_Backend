import { Schema, model, type InferSchemaType } from 'mongoose';

/**
 * A saved copy of every Zoho Books customer. While ZOHO_API_ENABLED is false this is where clients are read from (search, import,
 * GST check); while it is true the background sync keeps it up to date. Zoho stays the source: nothing here is edited by hand.
 * The CRM client master (Client) is separate: a client is only created from this copy when someone imports it.
 */
const contactSchema = new Schema({ name: String, designation: String, phone: String, email: String, isPrimary: Boolean }, { _id: false });

const schema = new Schema(
  {
    zohoContactId: { type: String, required: true, unique: true },
    /** Zoho's own customer number, the digits before " - " in the contact name (e.g. 30196). */
    customerNo: { type: String, default: null, index: true },
    name: { type: String, default: null, index: true },
    /** Primary contact person shown next to the company. */
    contactName: { type: String, default: null },
    email: { type: String, default: null },
    phone: { type: String, default: null },
    gstin: { type: String, default: null, index: true },
    industry: { type: String, default: null },
    address: { type: String, default: null },
    city: { type: String, default: null },
    state: { type: String, default: null },
    pincode: { type: String, default: null },
    contacts: { type: [contactSchema], default: [] },
    zohoStatus: { type: String, enum: ['active', 'inactive'], default: 'active', index: true },
    zohoCreatedAt: { type: Date, default: null },
    /** Last time the customer appeared in the Zoho customer list (the list sync). */
    listedAt: { type: Date, default: () => new Date() },
    /** Last time the full details (address, contact persons) were read from Zoho; null = only the list fields are saved so far. */
    detailAt: { type: Date, default: null },
  },
  { timestamps: false },
);

export type ZohoCustomerDoc = InferSchemaType<typeof schema>;
export const ZohoCustomer = model<ZohoCustomerDoc>('ZohoCustomer', schema);
