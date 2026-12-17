import { z } from 'zod';
import { listAudit, recordAudit } from '../audit/audit.service';
import type { Actor } from '../../common/query';
import { APPROVAL_MODES, DEFAULT_LIMIT, InhouseApprovalPolicy, RELEASE_BY, type ApprovalMode, type ReleaseBy } from './inhouseApproval.model';

export interface ApprovalPolicy { limit: number; mode: ApprovalMode; releaseBy: ReleaseBy; updatedAt: Date | null; updatedBy: string | null }

// 2026-12-10: the limit is no longer used; only the mode decides. The stored limit stays for old versions and history.
export const policyBody = z.object({ mode: z.enum(APPROVAL_MODES), releaseBy: z.enum(RELEASE_BY).optional() });

/** HEAD_CMD: every line (in-house and vendor) needs CMD after the Operation Head. HEAD_ONLY: the Head is final. */
export const needsCmd = (p: Pick<ApprovalPolicy, 'mode'>) => p.mode === 'HEAD_CMD';

const view = (d: { limit?: number | null; mode?: string | null; releaseBy?: string | null; updatedAt?: Date | null; updatedBy?: unknown } | null): ApprovalPolicy => ({
  releaseBy: d?.releaseBy === 'HEAD' ? 'HEAD' : 'OPERATIONS',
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
  const changes = [
    ...(body.mode !== before.mode ? [{ field: 'mode', oldValue: before.mode, newValue: body.mode }] : []),
    ...(body.releaseBy && body.releaseBy !== before.releaseBy ? [{ field: 'releaseBy', oldValue: before.releaseBy, newValue: body.releaseBy }] : []),
  ];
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
