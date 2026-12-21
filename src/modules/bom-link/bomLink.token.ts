import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { env } from '../../config/env';

export const SSO_ISSUER = 'signage-recce';
export const SSO_AUDIENCE = 'signage-bom';
/** Lifetime of the hand-over token. It is used once, right away, so two minutes is plenty. */
export const SSO_TTL_SECONDS = 120;

/**
 * Short-lived sign-in hand-over for BOM Studio. The person was already checked here (ID + MPIN / password); BOM Studio
 * only verifies this signature (shared secret BOM_SSO_SECRET), issuer, audience, expiry and that the token is used once.
 * `userId` is the CRM user's _id, which is also the _id of the matching BOM Studio account.
 */
export function signSsoToken(userId: string): string {
  if (!env.BOM_SSO_SECRET) throw new Error('BOM_SSO_SECRET is not set');
  return jwt.sign({}, env.BOM_SSO_SECRET, { algorithm: 'HS256', subject: userId, issuer: SSO_ISSUER, audience: SSO_AUDIENCE, jwtid: randomUUID(), expiresIn: SSO_TTL_SECONDS });
}

export const FEED_ISSUER = 'signage-bom';
export const FEED_AUDIENCE = 'signage-recce';

/**
 * Read-only pull from BOM Studio (GET /bom-link/feed/*). BOM Studio server signs a one-minute token with the same shared
 * secret; `sub` is the BOM account `_id` (= the CRM user `_id` of that BOM login). Returns the user id, or null when the
 * signature, issuer, audience or age is wrong.
 */
export function verifyFeedToken(token: string): string | null {
  if (!env.BOM_SSO_SECRET) return null;
  try {
    const c = jwt.verify(token, env.BOM_SSO_SECRET, { algorithms: ['HS256'], issuer: FEED_ISSUER, audience: FEED_AUDIENCE, maxAge: '2m' }) as jwt.JwtPayload;
    return typeof c.sub === 'string' && /^[a-f\d]{24}$/i.test(c.sub) ? c.sub : null;
  } catch {
    return null;
  }
}
