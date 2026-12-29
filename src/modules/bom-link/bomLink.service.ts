import { env } from '../../config/env';
import { AppError } from '../../common/errors';
import type { Actor } from '../../common/query';
import { clientApprovedBoards, INCH } from '../recce-review/recceReview.client';
import { User } from '../users/user.model';
import { ensureBomAccount } from './bomLink.account';
import { BomBridgeSend } from './bomLink.model';
import { catalogLookup, mediaBom, type CatalogLookup } from './bomLink.media';
import { signSsoToken } from './bomLink.token';

export const BOM_ROLES = ['BOM_ADMIN', 'BOM_OPERATIONS', 'BOM_INVENTORY'];

export function requireBom() {
  if (!env.bomEnabled) throw new AppError(503, 'BOM_NOT_CONFIGURED', 'BOM Studio is not connected yet. Set BOM_API_URL, BOM_WEB_URL and BOM_SSO_SECRET.');
}

/** Address the BOM Studio web app opens on; the token travels in the fragment, so it never reaches a server log. */
export async function launchUrl(role: string, userId: string): Promise<string> {
  requireBom();
  if (!BOM_ROLES.includes(role)) throw AppError.forbidden('Only BOM logins open BOM Studio');
  await ensureBomAccount(userId);
  return `${env.bomWebUrl}/sso#token=${encodeURIComponent(signSsoToken(userId))}`;
}

/** One call to the BOM Studio API. A network failure or a refusal becomes a clear CRM error. */
async function bomCall<T>(path: string, init: { method: 'POST'; body: unknown; token?: string }): Promise<{ status: number; data: T }> {
  let res: Response;
  try {
    res = await fetch(`${env.bomApiUrl}${path}`, {
      method: init.method,
      headers: { 'Content-Type': 'application/json', ...(init.token ? { Authorization: `Bearer ${init.token}` } : {}) },
      body: JSON.stringify(init.body),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new AppError(502, 'BOM_UNREACHABLE', 'BOM Studio server is not reachable. Check that it is running and BOM_API_URL is right.');
  }
  const data = (await res.json().catch(() => ({}))) as T;
  return { status: res.status, data };
}
const bomMessage = (d: unknown) => (d as { error?: { message?: string } } | null)?.error?.message ?? 'BOM Studio refused the request';

/** BOM Studio session of the BOM Operations login (Production there), the account that owns the projects it creates. */
async function operationsSession(): Promise<string> {
  const ops = await User.findOne({ role: 'BOM_OPERATIONS', isActive: true, deletedAt: null }).sort({ createdAt: 1 }).select('_id');
  if (!ops) throw new AppError(409, 'NO_BOM_OPERATIONS', 'There is no active BOM Operations login to receive the boards.');
  await ensureBomAccount(String(ops._id));
  const r = await bomCall<{ token?: string }>('/api/auth/sso', { method: 'POST', body: { token: signSsoToken(String(ops._id)) } });
  if (r.status !== 200 || !r.data.token) throw new AppError(502, 'BOM_SIGNIN_FAILED', `BOM Studio did not accept the CRM sign-in: ${bomMessage(r.data)}`);
  return r.data.token;
}

/** BOM board type for a CRM media code; undefined = Production picks it in the Designer. */
export function boardTypeOf(mediaType: string | null | undefined, side: string | null | undefined, lookup?: CatalogLookup): string | undefined {
  return mediaBom(mediaType, side, lookup).boardType ?? undefined;
}

const clean = (s: string) => s.replace(/[^A-Za-z0-9._/-]+/g, '-').replace(/^-+|-+$/g, '');
/** Unique BOM Project ID of one board: <project code>-<shop code>-<n>, at most 40 characters (BOM rule). */
export function bomCodeOf(projectCode: string, shopCode: string, n: number): string {
  const suffix = `-${clean(shopCode) || 'S'}-${n}`;
  const room = 40 - suffix.length;
  if (room < 4) return `${clean(projectCode).slice(0, 30)}-${n}`.slice(0, 40);
  return `${clean(projectCode).slice(0, room)}${suffix}`;
}
export const inches = (m: { width: number; height: number; unit: string }) => {
  const k = INCH[String(m.unit ?? 'FT').toUpperCase()] ?? 12;
  return { widthInches: Math.round(m.width * k * 100) / 100, heightInches: Math.round(m.height * k * 100) / 100 };
};

export type SendOutcome = 'SENT' | 'ALREADY_SENT' | 'SIZE_CHANGED' | 'NO_SIZE' | 'FAILED';
export interface SendResult { siteId: string; shop: string; key: string; label: string; bomProjectCode: string; outcome: SendOutcome; message?: string }

/**
 * Sends the client-approved boards of a project to BOM Studio, one draft BOM project per board with the approved size.
 * Safe to repeat: a board already sent is skipped, never duplicated; a board whose approved size changed after sending is
 * reported (it is not overwritten, Production may already be designing it).
 */
export async function sendApprovedBoards(actor: Actor, projectId: string) {
  requireBom();
  const approved = await clientApprovedBoards(actor, projectId);
  if (!approved.shops.length) throw AppError.badRequest('This project has no client-approved boards yet.');
  const done = await BomBridgeSend.find({ project: projectId }).lean();
  const byKey = new Map(done.map((d) => [`${String(d.site)}#${d.key}`, d]));
  const results: SendResult[] = [];
  const lookup = await catalogLookup();
  let token: string | null = null;

  for (const shop of approved.shops) {
    let n = 0;
    for (const b of shop.boards) {
      n += 1;
      const base = { siteId: shop.siteId, shop: shop.name, key: b.key, label: b.label };
      const prev = byKey.get(`${shop.siteId}#${b.key}`);
      const size = b.measurement && b.measurement.width && b.measurement.height ? inches(b.measurement) : null;
      const code = prev?.bomProjectCode ?? bomCodeOf(approved.project.code, shop.code, n);
      if (!size) { results.push({ ...base, bomProjectCode: code, outcome: 'NO_SIZE', message: 'The approved board has no size' }); continue; }
      if (prev) {
        const same = prev.widthInches === size.widthInches && prev.heightInches === size.heightInches;
        results.push({ ...base, bomProjectCode: code, outcome: same ? 'ALREADY_SENT' : 'SIZE_CHANGED', ...(same ? {} : { message: `Sent as ${prev.widthInches} x ${prev.heightInches} in; approved size is now ${size.widthInches} x ${size.heightInches} in. Update it in BOM Studio.` }) });
        continue;
      }
      token ??= await operationsSession();
      const boardType = boardTypeOf(b.mediaType, b.side, lookup);
      const r = await bomCall<{ id?: string }>('/api/projects/import', {
        method: 'POST',
        token,
        body: { projectCode: code, name: `${shop.name} - ${b.label}`.slice(0, 120), clientName: String(approved.project.client ?? '').slice(0, 120), ...(boardType ? { boardType } : {}), ...size },
      });
      if (r.status === 201 && r.data.id) {
        await BomBridgeSend.create({ project: projectId, site: shop.siteId, key: b.key, bomProjectCode: code, bomProjectId: r.data.id, ...size, sentBy: actor.id });
        results.push({ ...base, bomProjectCode: code, outcome: 'SENT' });
      } else {
        results.push({ ...base, bomProjectCode: code, outcome: 'FAILED', message: r.status === 409 ? `Project ID ${code} already exists in BOM Studio` : bomMessage(r.data) });
      }
    }
  }
  const n = (o: SendOutcome) => results.filter((r) => r.outcome === o).length;
  return { project: approved.project, counts: { boards: results.length, sent: n('SENT'), alreadySent: n('ALREADY_SENT'), sizeChanged: n('SIZE_CHANGED'), noSize: n('NO_SIZE'), failed: n('FAILED') }, results };
}

/** Boards of the project already sent (newest first). */
export async function sentBoards(projectId: string) {
  const rows = await BomBridgeSend.find({ project: projectId }).sort({ sentAt: -1, _id: -1 }).lean();
  return rows.map((r) => ({ siteId: String(r.site), key: r.key, bomProjectCode: r.bomProjectCode, widthInches: r.widthInches, heightInches: r.heightInches, sentAt: r.sentAt }));
}
