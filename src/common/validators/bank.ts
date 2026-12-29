import { z } from 'zod';
import { mobileRule } from './contact';

/** Bank account of a person or company that is paid (in-house recce person, vendor). One rule for all of them. */
export const IFSC_RE = /^[A-Z]{4}0[A-Z0-9]{6}$/;
const text = (what: string) => z.string().trim().min(2, `Enter ${what}`).max(80, `${what} is too long`);

export const bankBody = z.object({
  name: text('the name'),
  mobile: mobileRule,
  accountHolderName: text('the account holder name'),
  accountNumber: z.string().trim().regex(/^\d{9,18}$/, 'Account number must be 9 to 18 digits'),
  ifsc: z.string().trim().toUpperCase().regex(IFSC_RE, 'Enter a valid IFSC code (for example ICIC0006122)'),
  bankName: text('the bank name'),
});
export type Bank = z.infer<typeof bankBody>;
