import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { env } from '../../config/env';
import { AppError } from '../../common/errors';
import { User, toPublicUser, type UserDoc } from '../users/user.model';
import { RefreshToken } from './refreshToken.model';
import { Vendor } from '../vendors/vendor.model';
import { sendAuthMail } from './authMail';
import { assertBomIdentityFree, isBomRole } from '../bom-link/bomLink.account';
import { mpinRule, passwordRule } from '../../common/validators/credentials';
import { LOGIN_ROLE_GROUPS, ROLE_HOME, ROLE_PLATFORMS, permissionsFor, type LoginRoleKey, type Platform, type Role } from '../roles/roles';

export interface AccessPayload {
  sub: string;
  role: Role;
}
export interface ClientMeta {
  userAgent?: string | undefined;
  ip?: string | undefined;
  device?: string | undefined;
}

const sha256 = (v: string) => crypto.createHash('sha256').update(v).digest('hex');
const newRefreshToken = () => crypto.randomBytes(48).toString('base64url');
// Without "remember me" the refresh token lives 24h and the web cookie is a browser-session cookie.
const refreshExpiry = (remember: boolean) =>
  new Date(Date.now() + (remember ? env.REFRESH_TOKEN_TTL_DAYS : 1) * 86400_000);

// Constant-time-ish dummy hash so unknown emails cost the same as wrong passwords.
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 10);

export const hashPassword = (p: string) => bcrypt.hash(p, 12);
export const hashMpin = (p: string) => bcrypt.hash(p, 12);

/** Fields to store for a new credential; the other secret is cleared so only one can ever work. */
export const credentialFields = async (v: { authMethod: 'PASSWORD' | 'MPIN'; password?: string | undefined; mpin?: string | undefined }) =>
  v.authMethod === 'MPIN'
    ? { authMethod: 'MPIN' as const, mpinHash: await hashMpin(v.mpin!), passwordHash: undefined }
    : { authMethod: 'PASSWORD' as const, passwordHash: await hashPassword(v.password!), mpinHash: undefined };

const MAX_FAILED_LOGINS = 5;
const LOCK_MINUTES = 15;

export const findByIdentifier = (identifier: string) =>
  User.findOne({
    ...(identifier.includes('@') ? { email: identifier.toLowerCase() } : { employeeId: identifier.toUpperCase() }),
    deletedAt: null,
  });

export interface LoginInput {
  identifier: string;
  mpin?: string | undefined;
  password?: string | undefined; // legacy accounts only
  loginRole?: LoginRoleKey | undefined;
  platform?: Platform | undefined;
  remember: boolean;
}

/** Throws unless the role may use this app. Shared by login and registration. */
export function assertPlatform(role: Role, platform?: Platform) {
  if (platform && !ROLE_PLATFORMS[role].includes(platform)) {
    throw new AppError(
      403,
      'PLATFORM_NOT_ALLOWED',
      platform === 'web'
        ? 'Recce and vendor accounts sign in on the ADINN Recce mobile app, not the web CRM.'
        : 'This account signs in on the web CRM, not the mobile app.',
    );
  }
}

/**
 * Vendor card on the mobile app: the vendor types the last 4 digits of the vendor ID (or the full ID). Two vendors can share
 * the same 4 digits (11001 and 21001), so when several match the MPIN picks the one it belongs to; if the MPIN fits more than
 * one (both still on the default), the vendor is asked for the full ID. Returns null when no vendor matches, so the normal
 * username / email lookup still works.
 */
async function findVendorLoginByNumber(input: LoginInput) {
  if (input.loginRole !== 'VENDOR' || !/^\d{4,}$/.test(input.identifier)) return null;
  const vendors = await Vendor.find({
    deletedAt: null,
    zohoVendorNo: input.identifier.length === 4 ? { $regex: `${input.identifier}$` } : input.identifier,
  })
    .select('_id')
    .lean();
  if (!vendors.length) return null;
  const users = await User.find({ role: 'VENDOR', vendorId: { $in: vendors.map((v) => v._id) }, deletedAt: null }).select('+passwordHash +mpinHash');
  if (users.length <= 1) return { user: users[0] ?? null };
  const supplied = input.mpin ?? '';
  const fits = [];
  for (const u of users) if (u.mpinHash && (await bcrypt.compare(supplied, u.mpinHash))) fits.push(u);
  if (fits.length === 1) return { user: fits[0]! };
  if (fits.length > 1) throw new AppError(409, 'VENDOR_ID_AMBIGUOUS', 'More than one vendor has these last 4 digits. Enter your full vendor ID.');
  throw AppError.unauthorized('Invalid credentials', 'INVALID_CREDENTIALS');
}

export async function login(input: LoginInput, meta: ClientMeta) {
  const byNumber = await findVendorLoginByNumber(input);
  const user = byNumber ? byNumber.user : await findByIdentifier(input.identifier).select('+passwordHash +mpinHash');
  if (env.loginLockoutOn && user?.lockedUntil && user.lockedUntil > new Date()) {
    throw new AppError(429, 'ACCOUNT_LOCKED', `Too many failed attempts. Try again in ${LOCK_MINUTES} minutes or ask an admin to reset your MPIN.`);
  }

  // The person signs in with whichever credential the account holds. Registration stores one; a reset can add the other.
  const useMpin = !!input.mpin;
  const supplied = useMpin ? input.mpin : input.password;
  const stored = useMpin ? user?.mpinHash : user?.passwordHash;
  const valid = await bcrypt.compare(supplied ?? '', stored ?? DUMMY_HASH);

  if (!user || !valid) {
    if (user && env.loginLockoutOn) {
      user.failedLogins = (user.failedLogins ?? 0) + 1;
      if (user.failedLogins >= MAX_FAILED_LOGINS) {
        user.lockedUntil = new Date(Date.now() + LOCK_MINUTES * 60_000);
        user.failedLogins = 0;
      }
      await user.save();
    }
    throw AppError.unauthorized('Invalid credentials', 'INVALID_CREDENTIALS');
  }

  // The role card must match the registered role. Checked only after the credential is right, so it reveals nothing
  // to someone guessing, and it does not count as a failed attempt.
  if (input.loginRole && !LOGIN_ROLE_GROUPS[input.loginRole].includes(user.role as Role)) {
    throw new AppError(404, 'USER_NOT_FOUND', 'User not found');
  }
  if (!user.isActive) throw new AppError(403, 'ACCOUNT_DISABLED', 'This account is disabled');
  assertPlatform(user.role as Role, input.platform);

  user.lastLoginAt = new Date();
  user.failedLogins = 0;
  user.lockedUntil = null;
  await user.save();
  return issueSession(user as unknown as UserDoc, crypto.randomUUID(), meta, input.remember);
}

export interface VendorIdLoginInput {
  vendorId: string;
  remember: boolean;
}

/**
 * Vendor mobile sign-in with the vendor ID digits only (last 4 digits or the full ID): no MPIN, no password. If two vendors end
 * with the same 4 digits the person is asked for the full ID. Only active vendor logins on the mobile app can use it.
 */
export async function vendorIdLogin(input: VendorIdLoginInput, meta: ClientMeta) {
  const vendors = await Vendor.find({
    status: 'ACTIVE',
    deletedAt: null,
    zohoVendorNo: input.vendorId.length === 4 ? { $regex: `${input.vendorId}$` } : input.vendorId,
  })
    .select('_id')
    .lean();
  const users = vendors.length
    ? await User.find({ role: 'VENDOR', vendorId: { $in: vendors.map((v) => v._id) }, isActive: true, deletedAt: null })
    : [];
  if (users.length > 1) throw new AppError(409, 'VENDOR_ID_AMBIGUOUS', 'More than one vendor has these last 4 digits. Enter your full vendor ID.');
  const user = users[0];
  if (!user) throw new AppError(404, 'VENDOR_NOT_FOUND', 'Vendor ID not found. Use "Forgot vendor ID?" to contact the office.');
  assertPlatform(user.role as Role, 'mobile');
  user.lastLoginAt = new Date();
  user.mustChangeMpin = false; // there is no MPIN step on this sign-in
  await user.save();
  return issueSession(user as unknown as UserDoc, crypto.randomUUID(), meta, input.remember);
}

export interface RegisterInput {
  name: string;
  email: string;
  phone: string;
  employeeId: string;
  role: Role;
  authMethod: 'PASSWORD' | 'MPIN';
  password?: string | undefined;
  mpin?: string | undefined;
  platform: Platform;
  remember: boolean;
}

/**
 * Self-registration. The validator already limited the role to what this app may register.
 * The account is active immediately and the caller is signed in straight away.
 */
/** The first super admin may register themselves; after that admin accounts are created by an existing admin. */
export const adminRegistrationOpen = async () => (await User.countDocuments({ role: 'SUPER_ADMIN', isActive: true, deletedAt: null })) === 0;
/**
 * Operation Head, CMD and BOM Admin may self-register only until the first account of that role exists; more are added by an
 * admin. Accounts with a made-up email (the demo BOM logins) do not count: nobody can reset them by mail.
 */
export const ONE_TIME_ROLES = ['OPERATION_HEAD', 'CMD', 'BOM_ADMIN'] as const;
const isOneTime = (r: string): r is (typeof ONE_TIME_ROLES)[number] => (ONE_TIME_ROLES as readonly string[]).includes(r);
export const roleRegistrationOpen = async (role: (typeof ONE_TIME_ROLES)[number]) => (await User.countDocuments({ role, deletedAt: null, emailIsPlaceholder: { $ne: true } })) === 0;

export async function register(input: RegisterInput, meta: ClientMeta) {
  if (input.role === 'SUPER_ADMIN' && !(await adminRegistrationOpen())) {
    throw new AppError(403, 'ADMIN_EXISTS', 'An admin already exists. Ask them to create your account.');
  }
  if (isOneTime(input.role) && !(await roleRegistrationOpen(input.role))) {
    throw new AppError(403, 'ROLE_EXISTS', 'This role already has an account. Ask the admin to create yours.');
  }
  const clash = await User.findOne({
    deletedAt: null,
    $or: [{ email: input.email }, { employeeId: input.employeeId }, { phone: input.phone }],
  }).lean();
  if (clash) {
    const field = clash.email === input.email ? 'email' : clash.employeeId === input.employeeId ? 'employee ID' : 'phone number';
    throw AppError.conflict(`An account with this ${field} already exists`);
  }
  if (isBomRole(input.role)) await assertBomIdentityFree(input.email, input.employeeId);
  const user = await User.create({
    name: input.name,
    email: input.email,
    phone: input.phone,
    employeeId: input.employeeId,
    role: input.role,
    ...(await credentialFields(input)),
    lastLoginAt: new Date(),
  });
  return issueSession(user as unknown as UserDoc, crypto.randomUUID(), meta, input.remember);
}

/** Role always comes from the account record, never from anything the client sent. */
const sessionUser = async (user: UserDoc) => ({
  ...toPublicUser(user),
  permissions: permissionsFor(user.role as Role),
  home: ROLE_HOME[user.role as Role],
  // A vendor sees the company's details exactly as the vendor master holds them (name, phone, email, vendor ID).
  ...(user.role === 'VENDOR' && user.vendorId ? { vendor: await vendorProfile(user.vendorId) } : {}),
});

async function vendorProfile(vendorId: UserDoc['vendorId']) {
  const v = await Vendor.findOne({ _id: vendorId, deletedAt: null }).select('name code zohoVendorNo contactPerson mobile mobileAlt email state pincode').lean();
  if (!v) return null;
  return {
    id: String(v._id),
    name: v.name,
    code: v.code,
    vendorNo: v.zohoVendorNo ?? null,
    contactPerson: v.contactPerson ?? null,
    phone: v.mobile || null,
    altPhone: v.mobileAlt ?? null,
    email: v.email ?? null,
    state: v.state ?? null,
    pincode: v.pincode ?? null,
  };
}

function signAccess(user: UserDoc) {
  const payload: AccessPayload = { sub: String(user._id), role: user.role as Role };
  return jwt.sign(payload, env.JWT_ACCESS_SECRET, {
    expiresIn: env.ACCESS_TOKEN_TTL as jwt.SignOptions['expiresIn'],
  });
}

export function verifyAccess(token: string): AccessPayload {
  try {
    return jwt.verify(token, env.JWT_ACCESS_SECRET) as AccessPayload;
  } catch {
    throw AppError.unauthorized('Invalid or expired access token', 'TOKEN_INVALID');
  }
}

async function issueSession(user: UserDoc, family: string, meta: ClientMeta, remember: boolean) {
  const refreshToken = newRefreshToken();
  await RefreshToken.create({
    user: user._id,
    tokenHash: sha256(refreshToken),
    family,
    remember,
    expiresAt: refreshExpiry(remember),
    userAgent: meta.userAgent,
    ip: meta.ip,
    device: meta.device,
  });
  return {
    accessToken: signAccess(user),
    refreshToken,
    remember,
    user: await sessionUser(user),
  };
}

export async function refresh(token: string, meta: ClientMeta) {
  const hash = sha256(token);
  const stored = await RefreshToken.findOne({ tokenHash: hash });
  if (!stored) throw AppError.unauthorized('Invalid refresh token', 'REFRESH_INVALID');

  if (stored.revokedAt) {
    // Re-use of a rotated token: assume theft, kill the whole chain.
    await RefreshToken.updateMany({ family: stored.family, revokedAt: null }, { revokedAt: new Date() });
    throw AppError.unauthorized('Refresh token re-use detected', 'REFRESH_REUSED');
  }
  if (stored.expiresAt < new Date()) throw AppError.unauthorized('Refresh token expired', 'REFRESH_EXPIRED');

  const user = await User.findById(stored.user);
  if (!user || !user.isActive || user.deletedAt) {
    throw AppError.unauthorized('Account unavailable', 'ACCOUNT_DISABLED');
  }

  // Atomic claim so two concurrent refreshes cannot both succeed.
  const claimed = await RefreshToken.findOneAndUpdate(
    { _id: stored._id, revokedAt: null },
    { revokedAt: new Date() },
  );
  if (!claimed) throw AppError.unauthorized('Refresh token already used', 'REFRESH_REUSED');

  const session = await issueSession(user as unknown as UserDoc, stored.family, meta, stored.remember !== false);
  await RefreshToken.updateOne({ _id: stored._id }, { replacedByHash: sha256(session.refreshToken) });
  return session;
}

export async function logout(token?: string) {
  if (!token) return;
  const stored = await RefreshToken.findOne({ tokenHash: sha256(token) });
  // A field person with a running project session cannot sign out normally (the token is left valid when refused).
  // Security revocation, expiry and suspension do not go through here.
  const valid = !!stored && !stored.revokedAt && stored.expiresAt > new Date();
  const u = stored ? await User.findById(stored.user).select('role').lean() : null;
  const field = !!u && (u.role === 'VENDOR' || u.role === 'RECCE_EXECUTIVE');
  if (valid && field) {
    const { assertNoActiveSessions } = await import('../project-lifecycle/tracking.service.js');
    await assertNoActiveSessions(String(stored!.user));
  }
  if (stored) {
    await RefreshToken.updateMany({ family: stored.family, revokedAt: null }, { revokedAt: new Date() });
    // The Android background tracking permission ends with the sign out too. A logout with an already revoked / expired refresh token
    // (e.g. right after an MPIN change, which revokes every refresh token) proves nothing and skips the session guard, so it must not
    // cut the upload permission of a project session that is still running: the phone would keep capturing with nothing to upload.
    const { activeSessionsOf } = await import('../project-lifecycle/tracking.service.js');
    const keepGrants = !valid && field && (await activeSessionsOf(String(stored.user))).length > 0;
    if (!keepGrants) {
      const { revokeUserGrants } = await import('../project-lifecycle/tracking.grant.js');
      await revokeUserGrants(String(stored.user));
    }
  }
}

// ---- Forgot MPIN / password (emailed 6-digit code) ----
const RESET_CODE_MINUTES = 10;
const MAX_RESET_ATTEMPTS = 5;
const RESET_RESEND_SECONDS = 60;
const GENERIC_RESET_MESSAGE = 'If this account exists and has an email, a verification code has been sent to it. Vendors without an email: contact Recce Operations to reset your MPIN.';

/**
 * Emails a one-time code. The reply is always the same so nobody can learn which emails are registered.
 * The mail is sent in the background of the request: a mail failure is logged, never shown to the caller.
 */
export async function requestCredentialReset(identifier: string) {
  const user = await findByIdentifier(identifier).select('+resetCodeExpiresAt');
  // Sent time = expiry - code lifetime. A repeat call inside the cooldown sends nothing, so the first mail's code stays valid.
  const sentAt = user?.resetCodeExpiresAt ? user.resetCodeExpiresAt.getTime() - RESET_CODE_MINUTES * 60_000 : 0;
  const coolingDown = Date.now() - sentAt < RESET_RESEND_SECONDS * 1000;
  // A login with a made-up address (vendor without an email) has nowhere to send the code: Recce Operations resets the MPIN.
  if (user && user.isActive && !coolingDown && !user.emailIsPlaceholder) {
    const code = crypto.randomInt(0, 1_000_000).toString().padStart(6, '0');
    user.set({ resetCodeHash: await bcrypt.hash(code, 10), resetCodeExpiresAt: new Date(Date.now() + RESET_CODE_MINUTES * 60_000), resetCodeAttempts: 0 });
    await user.save();
    const mailType = user.authMethod === 'MPIN' ? 'forgot_mpin' : 'forgot_password';
    // Production sends through the PHP mail API; any other NODE_ENV prints the mail (with the code) to the console instead.
    sendAuthMail({ mailType, to: user.email, name: user.name, code, expiresInMinutes: RESET_CODE_MINUTES, requestId: `RST-${crypto.randomBytes(4).toString('hex').toUpperCase()}` }).catch((e) =>
      console.error('Reset code mail failed:', e instanceof Error ? e.message : e),
    );
  }
  return { message: GENERIC_RESET_MESSAGE, expiresInMinutes: RESET_CODE_MINUTES, resendAfterSeconds: RESET_RESEND_SECONDS };
}

/** Checks the emailed code and sets the new MPIN (MPIN accounts) or password (password accounts). Signs the user out everywhere. */
export async function confirmCredentialReset(identifier: string, code: string, newSecret: string, chosen?: 'MPIN' | 'PASSWORD', confirmReuse = false) {
  const invalid = () => new AppError(400, 'INVALID_RESET_CODE', 'The code is invalid or has expired. Request a new one.');
  const user = await findByIdentifier(identifier).select('+resetCodeHash +resetCodeExpiresAt +resetCodeAttempts +mpinHash +passwordHash');
  if (!user || !user.isActive || !user.resetCodeHash || !user.resetCodeExpiresAt || user.resetCodeExpiresAt < new Date()) throw invalid();
  if ((user.resetCodeAttempts ?? 0) >= MAX_RESET_ATTEMPTS) throw invalid();

  if (!(await bcrypt.compare(code, user.resetCodeHash))) {
    user.resetCodeAttempts = (user.resetCodeAttempts ?? 0) + 1;
    await user.save();
    throw invalid();
  }

  // The email code proves ownership, so the person may also switch method here; default is the account's own.
  const method = chosen ?? (user.authMethod === 'MPIN' ? 'MPIN' : 'PASSWORD');
  const rule = method === 'MPIN' ? mpinRule : passwordRule;
  const checked = rule.safeParse(newSecret);
  // A weak new value does not burn the code: the person can fix it and resubmit.
  if (!checked.success) throw AppError.badRequest(checked.error.issues[0]?.message ?? `Invalid ${method}`);

  // Same value as the one already stored: ask the person to confirm before keeping it. The code is not used up meanwhile.
  const current = method === 'MPIN' ? user.mpinHash : user.passwordHash;
  if (current && !confirmReuse && (await bcrypt.compare(newSecret, current))) {
    const what = method === 'MPIN' ? 'MPIN' : 'password';
    throw new AppError(409, 'CREDENTIAL_REUSED', `This is your already used ${what}. Keep it?`);
  }

  // Set the chosen credential and keep the other one, so after a reset the person can sign in with either.
  user.set({
    authMethod: method,
    ...(method === 'MPIN' ? { mpinHash: await hashMpin(newSecret) } : { passwordHash: await hashPassword(newSecret) }),
    failedLogins: 0,
    lockedUntil: null,
    mustChangeMpin: false,
    resetCodeHash: undefined,
    resetCodeExpiresAt: undefined,
    resetCodeAttempts: 0,
  });
  await user.save();
  await RefreshToken.updateMany({ user: user._id, revokedAt: null }, { revokedAt: new Date() });
  return { authMethod: method };
}

export async function getMe(userId: string) {
  const user = await User.findById(userId);
  if (!user || !user.isActive || user.deletedAt) throw AppError.unauthorized('Account unavailable');
  return await sessionUser(user as unknown as UserDoc);
}
