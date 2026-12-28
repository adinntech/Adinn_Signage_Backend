import type { NextFunction, Request, Response } from 'express';
import { AppError } from '../../common/errors';
import type { Actor } from '../../common/query';
import { clientApprovedBoards } from '../recce-review/recceReview.client';
import { ClientBoardDecision } from '../recce-review/recceReview.model';
import { Client } from '../clients/client.model';
import { Project } from '../projects/project.model';
import { User } from '../users/user.model';
import { catalogLookup, mediaBom } from './bomLink.media';
import { BOM_ROLES, bomCodeOf, inches, requireBom } from './bomLink.service';
import { verifyFeedToken } from './bomLink.token';

/**
 * PULL side of the BOM link (GET only, read only): BOM Studio asks which projects have client-approved boards and what
 * their sizes are. Nothing here changes CRM data. Signed in with a one-minute service token from the BOM Studio server
 * (see verifyFeedToken); the BOM login it names must exist here, be active and hold a BOM role.
 */
export async function feedAuth(req: Request, _res: Response, next: NextFunction) {
  try {
    requireBom();
    const header = req.get('authorization');
    const sub = header?.startsWith('Bearer ') ? verifyFeedToken(header.slice(7)) : null;
    if (!sub) throw AppError.unauthorized('Invalid or expired BOM service token');
    const user = await User.findById(sub).select('role isActive deletedAt').lean();
    if (!user || !user.isActive || user.deletedAt || !BOM_ROLES.includes(String(user.role))) throw AppError.forbidden('Not an active BOM login');
    next();
  } catch (e) {
    next(e);
  }
}

/**
 * Who the feed reads as: a read-only view of EVERY project. The BOM login itself has no recce rights in the CRM, and Operations / Coordinators
 * only see projects assigned to them (project-access.ts), which would make every project "not found" for this service call.
 */
export const feedReader: Actor = { id: '000000000000000000000000', role: 'MANAGEMENT' };
const readerOf = (): Actor => feedReader;
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Projects that have at least one client-approved board, newest first. `q` matches project code, name or client name. */
export async function feedProjects(q?: string) {
  const ids = await ClientBoardDecision.distinct('project', { status: 'APPROVED' });
  if (!ids.length) return [];
  const term = q?.trim();
  let search: Record<string, unknown> = {};
  if (term) {
    const rx = new RegExp(escapeRe(term.slice(0, 60)), 'i');
    const clientIds = (await Client.find({ name: rx }).select('_id').limit(200).lean()).map((c) => c._id);
    search = { $or: [{ code: rx }, { name: rx }, { 'clientDetails.name': rx }, { client: { $in: clientIds } }] };
  }
  const projects = await Project.find({ _id: { $in: ids }, deletedAt: null, ...search })
    .select('code name client clientDetails createdAt')
    .sort({ createdAt: -1, _id: -1 })
    .limit(100)
    .lean();
  const clients = await Client.find({ _id: { $in: projects.map((p) => p.client).filter(Boolean) } }).select('name').lean();
  const nameOf = new Map(clients.map((c) => [String(c._id), String(c.name)]));
  return projects.map((p) => ({
    id: String(p._id),
    code: String(p.code ?? ''),
    name: String(p.name ?? ''),
    client: (p.client ? nameOf.get(String(p.client)) : '') || String(p.clientDetails?.at(-1)?.name ?? '') || String(p.name ?? ''),
  }));
}

/**
 * Client-approved boards of one project, shop-wise, with what BOM Studio needs per board: the BOM board type (when the CRM
 * media maps to one; empty = Production chooses), the size in inches, and a proposed BOM Project ID / name.
 */
export async function feedBoards(projectId: string) {
  const a = await clientApprovedBoards(readerOf(), projectId);
  const lookup = await catalogLookup();
  const shops = a.shops.map((shop) => {
    let n = 0;
    const boards = shop.boards.map((b) => {
      n += 1;
      const size = b.measurement?.width && b.measurement?.height ? inches(b.measurement) : null;
      const media = mediaBom(b.mediaType, b.side, lookup);
      return {
        ...b,
        bom: {
          boardType: media.boardType,
          /** The catalog media record of this board and what BOM Studio can do with it (mapped / no BOM type / not developed yet). */
          media,
          widthInches: size?.widthInches ?? null,
          heightInches: size?.heightInches ?? null,
          projectCode: bomCodeOf(a.project.code, shop.code, n),
          name: `${shop.name} - ${b.label}`.slice(0, 120),
        },
      };
    });
    return { ...shop, boards };
  });
  return { ...a, shops };
}
