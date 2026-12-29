import mongoose from 'mongoose';
import { AppError } from '../../common/errors';
import { User } from '../users/user.model';

/**
 * BOM Studio finds the person of a sign-in hand-over by `_id` in its own user list (bom_users, same database). A BOM login
 * registered in the CRM has no record there yet, so it is added here, once. An existing record is never changed, and no PIN
 * is set: the BOM Studio PIN sign-in stays exactly as it was.
 */
const BOM_STUDIO_ROLE: Record<string, string> = { BOM_ADMIN: 'admin', BOM_OPERATIONS: 'production', BOM_INVENTORY: 'inventory' };

const bomUsers = () => mongoose.connection.db!.collection('bom_users');

export const isBomRole = (role: string) => role in BOM_STUDIO_ROLE;

/** Refuses an email or employee ID that BOM Studio already gives to another account (never takes that account over). */
export async function assertBomIdentityFree(email: string, employeeId: string | null | undefined, ownId?: mongoose.Types.ObjectId) {
  const or = [{ email: email.toLowerCase() }, ...(employeeId ? [{ employeeCode: employeeId.toUpperCase() }] : [])];
  const clash = await bomUsers().findOne({ $or: or, ...(ownId ? { _id: { $ne: ownId } } : {}) });
  if (!clash) return;
  const field = clash.email === email.toLowerCase() ? 'email' : 'employee ID';
  throw AppError.conflict(`BOM Studio already has an account with this ${field}. Use a different one or ask the BOM admin.`);
}

export async function ensureBomAccount(userId: string): Promise<void> {
  const user = await User.findById(userId).select('name email employeeId role isActive deletedAt').lean();
  if (!user || !user.isActive || user.deletedAt || !isBomRole(String(user.role))) throw AppError.forbidden('Not an active BOM login');
  if (await bomUsers().findOne({ _id: user._id }, { projection: { _id: 1 } })) return;
  const employeeCode = (user.employeeId ?? `CRM-${String(user._id).slice(-6)}`).toUpperCase();
  await assertBomIdentityFree(user.email, employeeCode, user._id);
  const now = new Date();
  await bomUsers().updateOne(
    { _id: user._id },
    {
      $setOnInsert: {
        employeeCode,
        name: user.name.slice(0, 80),
        email: user.email.toLowerCase(),
        designation: '',
        role: BOM_STUDIO_ROLE[String(user.role)],
        pinHash: null,
        tempPin: false,
        activated: true,
        active: true,
        failedPinAttempts: 0,
        lockedUntil: null,
        activation: null,
        lastLoginAt: null,
        createdAt: now,
        updatedAt: now,
      },
    },
    { upsert: true },
  );
}
