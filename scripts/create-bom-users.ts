// Creates the three BOM Studio logins as normal Recce `users` with the BOM_* roles.
// Run import-bom-data.ts first: each login reuses the _id of the matching BOM Studio account (ADM001 / PRD001 / INV001) in the
// BOM database, because the single sign-in token carries this _id and BOM Studio finds the account by it (and the projects
// and notifications there are owned by these ids).
//
// Safe to repeat: an existing account is left unchanged unless --reset is given (new MPIN, unlocked, active).
// Sign-in is by MPIN (4 digits) like the old BOM Studio. By default the three accounts get the same demo MPINs the old BOM Studio
// used (admin 1234, production 4321, inventory 0000) so the team can sign in at once; they are only stored as bcrypt hashes.
// --random makes random MPINs instead (printed ONCE); --password makes random passwords. Demo MPINs are refused when
// NODE_ENV=production.
//
// Usage: npx tsx scripts/create-bom-users.ts [--reset] [--random] [--password]
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { connectDb, disconnectDb } from '../src/config/db';
import { hashMpin, hashPassword } from '../src/modules/auth/auth.service';
import { User } from '../src/modules/users/user.model';
import type { Role } from '../src/modules/roles/roles';

const ACCOUNTS: { employeeId: string; name: string; role: Role; legacyCode: string; email: string; demoMpin: string }[] = [
  { employeeId: 'BOMADMIN', name: 'BOM Admin', role: 'BOM_ADMIN', legacyCode: 'ADM001', email: 'bom.admin@bom.local', demoMpin: '1234' },
  { employeeId: 'BOMOPS', name: 'BOM Operations', role: 'BOM_OPERATIONS', legacyCode: 'PRD001', email: 'bom.operations@bom.local', demoMpin: '4321' },
  { employeeId: 'BOMINV', name: 'BOM Inventory', role: 'BOM_INVENTORY', legacyCode: 'INV001', email: 'bom.inventory@bom.local', demoMpin: '0000' },
];

// Random 4-digit MPIN that passes mpinRule (no 1234 / 0000 style codes).
const WEAK = new Set(['0000', '1111', '2222', '3333', '4444', '5555', '6666', '7777', '8888', '9999', '1234', '4321', '0123', '3210']);
function makeMpin(): string {
  for (;;) {
    const v = String(crypto.randomInt(10000)).padStart(4, '0');
    if (!WEAK.has(v)) return v;
  }
}

// 12 characters, no look-alike characters, always has letters and digits (passwordRule).
function makePassword(): string {
  const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz';
  const digits = '23456789';
  const pick = (set: string) => set[crypto.randomInt(set.length)]!;
  const chars = [...Array.from({ length: 8 }, () => pick(letters)), ...Array.from({ length: 4 }, () => pick(digits))];
  for (let i = chars.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j]!, chars[i]!];
  }
  return chars.join('');
}

async function main() {
  const reset = process.argv.includes('--reset') || process.argv.includes('--reset-password');
  const usePassword = process.argv.includes('--password');
  const random = process.argv.includes('--random') || usePassword;
  if (!random && process.env.NODE_ENV === 'production') throw new Error('Demo MPINs are not allowed in production: use --random');
  const used = new Set<string>();
  await connectDb();
  await User.init();
  const bomUsers = mongoose.connection.db!.collection('bom_users');

  for (const a of ACCOUNTS) {
    const existing = await User.findOne({ $or: [{ employeeId: a.employeeId }, { email: a.email }] }).select('_id role');
    if (existing && !reset) {
      console.log(`${a.employeeId}: already exists (${existing.role}), unchanged`);
      continue;
    }
    let secret = usePassword ? makePassword() : random ? makeMpin() : a.demoMpin;
    while (random && !usePassword && used.has(secret)) secret = makeMpin(); // three different MPINs
    used.add(secret);
    const cred = usePassword
      ? { authMethod: 'PASSWORD' as const, passwordHash: await hashPassword(secret) }
      : { authMethod: 'MPIN' as const, mpinHash: await hashMpin(secret) };
    if (existing) {
      await User.updateOne({ _id: existing._id }, { $set: { role: a.role, ...cred, isActive: true, deletedAt: null, failedLogins: 0, lockedUntil: null }, $unset: { [usePassword ? 'mpinHash' : 'passwordHash']: 1 } });
    } else {
      const old = await bomUsers.findOne({ employeeCode: a.legacyCode });
      await User.create({
        ...(old ? { _id: old._id as mongoose.Types.ObjectId } : {}),
        name: a.name,
        email: a.email,
        emailIsPlaceholder: true,
        employeeId: a.employeeId,
        role: a.role,
        ...cred,
        isActive: true,
      });
    }
    console.log(`${a.role}  login ID: ${a.employeeId}  ${usePassword ? 'password' : 'MPIN'}: ${secret}`);
  }
  await disconnectDb();
}
main().catch((e) => {
  console.error(e.message ?? e);
  process.exit(1);
});
