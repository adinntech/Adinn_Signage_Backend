import { z } from 'zod';
import { CODE_KINDS } from './codeRequest.model';

/** Client code and project code formats. A project code is the 8-digit number used on the operations project. */
export const CODE_RULES = {
  CLIENT_CODE: { regex: /^[A-Z0-9][A-Z0-9-]{2,19}$/, message: 'Client code must be 3 to 20 letters, digits or dashes' },
  PROJECT_CODE: { regex: /^\d{8}$/, message: 'Project code must be exactly 8 digits' },
} as const;

export const confirmBody = z.object({
  kind: z.enum(CODE_KINDS),
  code: z.string().trim().toUpperCase().min(1, 'Enter the code received').max(20),
  evidenceNote: z.string().trim().max(500).optional(),
  /** Estimate numbers sent with a project code (read from the reply, edited by the person): EST-20234. */
  estimates: z.array(z.string().trim().toUpperCase().regex(/^EST-\d{3,10}$/, 'An estimate number looks like EST-020456')).max(50).optional(),
});
