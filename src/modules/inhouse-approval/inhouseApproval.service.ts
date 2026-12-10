import { z } from 'zod';
import { listAudit, recordAudit } from '../audit/audit.service';
import type { Actor } from '../../common/query';
import { APPROVAL_MODES, DEFAULT_LIMIT, InhouseApprovalPolicy, type ApprovalMode } from './inhouseApproval.model';

export interface ApprovalPolicy { limit: number; mode: ApprovalMode; updatedAt: Date | null; updatedBy: string | null }

export const policyBody = z
  .object({
    limit: z.coerce.number().finite().min(0, 'The limit cannot be negative').max(10_000_000, 'The limit is too large'),
    mode: z.enum(APPROVAL_MODES),
  })
  .partial()
  .refine((v) => v.limit !== undefined || v.mode !== undefined, { message: 'Nothing to change' });

/** CMD is needed only for an in-house amount strictly above the limit, and only in HEAD_CMD mode. */
export const needsCmd = (amount: number, p: Pick<ApprovalPolicy, 'limit' | 'mode'>) => p.mode === 'HEAD_CMD' && amount > p.limit;

const view = (d: { limit?: number | null; mode?: string | null; updatedAt?: Date | null; updatedBy?: unknown } | null): ApprovalPolicy => ({
  limit: Number(d?.limit ?? DEFAULT_LIMIT),
  mode: (APPROVAL_MODES as readonly string[]).includes(d?.mode ?? '') ? (d!.mode as ApprovalMode) : 'HEAD_CMD',
  updatedAt: d?.updatedAt ?? null,
  updatedBy: d?.updatedBy ? String(d.updatedBy) : null,
});

export async function getPolicy() {
  const d = await InhouseApprovalPolicy.findOneAndUpdate({ key: 'default' }, { $setOnInsert: { key: 'default' } }, { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }).lean();
  return view(d);
}

export async function updatePolicy(body: z.infer<typeof policyBody>, actor: Actor) {
  const before = await getPolicy();
  const d = await InhouseApprovalPolicy.findOneAndUpdate({ key: 'default' }, { $set: { ...body, updatedBy: actor.id } }, { returnDocument: 'after' }).lean();
  const changes = (['limit', 'mode'] as const)
    .filter((f) => body[f] !== undefined && body[f] !== before[f])
    .map((f) => ({ field: f, oldValue: before[f], newValue: body[f] }));
  if (changes.length) await recordAudit({ actor, action: 'UPDATE', entity: 'InhouseApprovalPolicy', entityId: d!._id, changes, reason: 'In-house approval policy changed' });
  return view(d);
}

/** Who changed the limit or mode, when, from what to what. */
export async function policyHistory() {
  const rows = await listAudit({ entity: 'InhouseApprovalPolicy' }, 100);
  return rows.map((r) => {
    const u = r.user as unknown as { name?: string; role?: string } | null;
    return { id: String(r._id), at: (r as { at?: Date }).at ?? null, by: u?.name ?? null, role: u?.role ?? null, changes: r.changes ?? [] };
  });
}
