import type { Types } from 'mongoose';
import { AppError } from '../../common/errors';
import { ShopContact } from '../shop-contact/shopContact.model';
import { ShopRefusal } from './shopRefusal.model';

/**
 * Backend gate for every normal recce write of a shop (imported by the field code; models only, nothing loaded at import time):
 *  - while a refusal is PENDING_REVIEW or APPROVED the shop is held: no recce data may change;
 *  - after a reviewer reverted a refusal the shop needs a FRESH contact confirmation (`reverify`), even though its recce record exists.
 * Shops never involved in a refusal pass with two indexed reads and nothing else changes for them.
 */
type SiteRef = { _id: Types.ObjectId | string; channel?: string | null; vendor?: Types.ObjectId | string | null; assignedTo?: Types.ObjectId | string | null };

export async function assertRecceWritable(site: SiteRef) {
  const [active, contact] = await Promise.all([
    ShopRefusal.findOne({ site: site._id, active: true }).select('status').lean(),
    ShopContact.findOne({ site: site._id, reverify: true }).select('status assignmentKey').lean(),
  ]);
  if (active) {
    throw new AppError(409, 'SHOP_REFUSAL_ACTIVE', active.status === 'APPROVED'
      ? 'The shop refusal was approved. This shop is closed for recce unless a reviewer reverts the refusal.'
      : 'A shop refusal is waiting for review. Recce changes are locked until it is decided.');
  }
  if (contact) {
    const key = site.channel === 'VENDOR' ? `VENDOR:${String(site.vendor ?? '')}` : `IN_HOUSE:${String(site.assignedTo ?? '')}`;
    if (contact.status !== 'CONTACT_CONFIRMED' || contact.assignmentKey !== key) {
      throw new AppError(409, 'SHOP_CONTACT_VERIFICATION_REQUIRED', 'This shop was reopened. Call the shop owner and confirm the contact again before continuing the recce.');
    }
  }
}
