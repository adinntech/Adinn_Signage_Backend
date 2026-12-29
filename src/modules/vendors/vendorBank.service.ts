import { AppError } from '../../common/errors';
import type { Actor } from '../../common/query';
import type { Bank } from '../../common/validators/bank';
import { recordAudit } from '../audit/audit.service';
import { Vendor } from './vendor.model';
import { VendorBank } from './vendorBank.model';
import { pricesOfZohoVendors } from './vendorPrice.service';

export type SavedBank = { name: string; mobile: string; accountHolderName: string; accountNumber: string; ifsc: string; bankName: string };

/** A registered vendor's own account (vendor master) comes first; otherwise the one added in the "Vendors with cost" list. */
export async function banksOfZohoVendors(contactIds: string[]): Promise<Map<string, SavedBank>> {
  const [kept, vendors] = await Promise.all([
    VendorBank.find({ zohoContactId: { $in: contactIds } }).lean(),
    Vendor.find({ zohoContactId: { $in: contactIds }, deletedAt: null }).select('zohoContactId name contactPerson mobile bank').lean(),
  ]);
  const out = new Map<string, SavedBank>();
  for (const k of kept) out.set(k.zohoContactId, { name: k.name ?? '', mobile: k.mobile ?? '', accountHolderName: k.accountHolderName ?? '', accountNumber: k.accountNumber ?? '', ifsc: k.ifsc ?? '', bankName: k.bankName ?? '' });
  for (const v of vendors) {
    if (!v.zohoContactId || !v.bank?.accountNo) continue;
    const k = out.get(v.zohoContactId);
    const same = k?.accountNumber === v.bank.accountNo;
    out.set(v.zohoContactId, { name: k?.name || v.contactPerson || v.name, mobile: k?.mobile || v.mobile || '', accountHolderName: v.bank.accountName ?? '', accountNumber: v.bank.accountNo, ifsc: v.bank.ifsc ?? '', bankName: same ? (k?.bankName ?? '') : '' });
  }
  return out;
}

/** Account details are kept only for vendors that have a cost (added, or waiting for approval). */
export async function saveVendorBank(contactId: string, bank: Bank, actor: Actor): Promise<SavedBank> {
  const price = (await pricesOfZohoVendors([contactId])).get(contactId);
  if (price?.ratePerShop == null && !price?.pending) throw AppError.conflict('Add the cost of this vendor first, then the account details');
  const before = (await banksOfZohoVendors([contactId])).get(contactId);
  const row = await VendorBank.findOneAndUpdate({ zohoContactId: contactId }, { $set: { ...bank, updatedBy: actor.id } }, { upsert: true, new: true });
  // A registered vendor's record shows the same account.
  await Vendor.updateOne({ zohoContactId: contactId, deletedAt: null }, { $set: { bank: { accountName: bank.accountHolderName, accountNo: bank.accountNumber, ifsc: bank.ifsc }, updatedBy: actor.id } });
  await recordAudit({ actor, action: 'UPDATE', entity: 'VendorBank', entityId: row._id, reason: 'Vendor account details saved', changes: [{ field: 'accountNumber', oldValue: before?.accountNumber ? 'set' : '-', newValue: 'set' }] });
  return (await banksOfZohoVendors([contactId])).get(contactId)!;
}
