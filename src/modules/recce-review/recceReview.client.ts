import { z } from 'zod';
import { AppError } from '../../common/errors';
import { objectId, type Actor } from '../../common/query';
import { nameMap } from './recceReview.common';
import { clientKey, collect, teamApproved, type ExShop, type ExUnit } from './recceReview.export';
import { ClientBoardDecision } from './recceReview.model';

/**
 * Client approval (2026-12-17): after OPS or CS approved a board unit, Operations / Client Servicing record the client's answer per board:
 * approve, reject (final drop, no rework) or a new size (width / height, or square feet with the same width:height ratio).
 * Every change is a Client version (V1, V2 …) and the latest one can be reverted. The client Excel / PPT use these answers.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */
type Row = any;
type Size = { width: number; height: number; unit: string };

export const INCH: Record<string, number> = { FT: 12, IN: 1, CM: 1 / 2.54, MM: 1 / 25.4, M: 39.3701 };
const r2 = (n: number) => Math.round(n * 100) / 100;
const r4 = (n: number) => Math.round(n * 10000) / 10000;
/** Square feet of a size: width x height in inches / 144, 2 decimals. */
export const sqftOf = (m?: Partial<Size> | null) => {
  if (!m?.width || !m?.height) return null;
  const k = INCH[String(m.unit ?? 'FT').toUpperCase()] ?? 12;
  return r2((m.width * k * m.height * k) / 144);
};
const sizeOf = (m: Row): Size | null => (m?.width && m?.height ? { width: Number(m.width), height: Number(m.height), unit: String(m.unit ?? 'FT') } : null);
const ROLE: Record<string, string> = { OPERATIONS: 'Operations', CLIENT_SERVICING: 'Client Servicing', SUPER_ADMIN: 'Admin', RECCE_COORDINATOR: 'Recce Coordinator' };

const unitsOf = (shops: ExShop[]) => shops.flatMap((s) => s.units.filter((u) => teamApproved(s, u)).map((u) => ({ s, u })));

/* ------------------------------------------------ list ------------------------------------------------ */

export async function clientBoards(actor: Actor, projectId: string) {
  const { counts, shops } = await buildClient(actor, projectId);
  return { counts, shops };
}

async function buildClient(actor: Actor, projectId: string) {
  const { project, shops } = await collect(actor, projectId);
  const docs = await ClientBoardDecision.find({ project: projectId }).lean<Row[]>();
  const by = new Map(docs.map((d) => [`${String(d.site)}#${d.key}`, d]));
  const counts = { boards: 0, pending: 0, approved: 0, rejected: 0, resized: 0 };
  const out = shops
    .map((s) => {
      const units = s.units.filter((u) => teamApproved(s, u)).map((u) => {
        const d = by.get(`${s.siteId}#${clientKey(u)}`);
        const team = sizeOf(u.measurement);
        const status: string = d?.status ?? 'PENDING';
        const client = sizeOf(d?.measurement) ?? team;
        const resized = status === 'APPROVED' && !!client && !!team && (client.width !== team.width || client.height !== team.height || client.unit !== team.unit);
        counts.boards += 1;
        if (status === 'APPROVED') counts.approved += 1; else if (status === 'REJECTED') counts.rejected += 1; else counts.pending += 1;
        if (resized) counts.resized += 1;
        return {
          key: clientKey(u), label: u.unitId, mediaType: u.mediaType, boardName: u.boardName, side: u.side,
          boardKey: u.boardKey, quantity: u.quantity,
          team, teamSqft: sqftOf(team), status, measurement: client, sqft: sqftOf(client), resized,
          history: (d?.history ?? []).map((h: Row) => ({ ...h, by: h.by ? String(h.by) : null })),
        };
      });
      const n = (st: string) => units.filter((u) => u.status === st).length;
      const clientStatus = !units.length ? 'NONE' : n('PENDING') ? 'PENDING' : n('APPROVED') && n('REJECTED') ? 'PARTLY' : n('APPROVED') ? 'APPROVED' : 'REJECTED';
      return { siteId: s.siteId, code: s.code, name: s.name, district: s.district, team: s.team, channel: s.channel, clientStatus, units };
    })
    .filter((s) => s.units.length);
  return { project, counts, shops: out };
}

/**
 * Client-approved boards of one project, shop-wise (2026-12-18): only boards the client APPROVED (rejected / pending left out),
 * shops with no approved board left out. Size = the client's final size (the team size when not changed).
 */
export async function clientApprovedBoards(actor: Actor, projectId: string) {
  const { project, shops } = await buildClient(actor, projectId);
  const counts = { shops: 0, boards: 0, sqft: 0 };
  const out = shops
    .map((s) => {
      const boards = s.units.filter((u) => u.status === 'APPROVED').map((u) => {
        // The live decision that made it approved (approve or a new size), newest first.
        const last = [...u.history].reverse().find((h: Row) => !h.reverted && h.action !== 'REVERTED' && h.status === 'APPROVED');
        return {
          key: u.key, label: u.label, mediaType: u.mediaType, boardName: u.boardName, side: u.side, boardKey: u.boardKey, quantity: u.quantity,
          measurement: u.measurement, sqft: u.sqft, teamMeasurement: u.team, teamSqft: u.teamSqft, resized: u.resized,
          version: u.history.length, approvedBy: last?.byName || null, approvedByRole: last?.byRole || null, approvedAt: last?.at ?? null,
        };
      });
      const totalSqft = r2(boards.reduce((t, b) => t + (b.sqft ?? 0), 0));
      return { siteId: s.siteId, code: s.code, name: s.name, district: s.district, team: s.team, channel: s.channel, boardsCount: boards.length, totalSqft, boards };
    })
    .filter((s) => s.boards.length);
  for (const s of out) { counts.shops += 1; counts.boards += s.boardsCount; counts.sqft += s.totalSqft; }
  counts.sqft = r2(counts.sqft);
  return { project: { id: projectId, code: project.code, client: project.client || project.name }, counts, shops: out };
}

/* ------------------------------------------------ decide ------------------------------------------------ */

const unitRef = z.object({ siteId: objectId, key: z.string().trim().min(1).max(90) });
export const clientDecideBody = z
  .object({
    items: z.array(unitRef).min(1).max(500),
    action: z.enum(['APPROVE', 'REJECT', 'RESIZE']),
    reason: z.string().trim().max(500).optional(),
    width: z.number().positive().max(100000).optional(),
    height: z.number().positive().max(100000).optional(),
    unit: z.enum(['FT', 'IN', 'M', 'CM', 'MM']).optional(),
    sqft: z.number().positive().max(1000000).optional(),
  })
  .superRefine((b, ctx) => {
    if (b.action === 'REJECT' && !b.reason) ctx.addIssue({ code: 'custom', path: ['reason'], message: 'Give the client\'s reason' });
    if (b.action === 'RESIZE') {
      if (b.items.length !== 1) ctx.addIssue({ code: 'custom', path: ['items'], message: 'Change the size of one board at a time' });
      if (!(b.width && b.height) && !b.sqft) ctx.addIssue({ code: 'custom', path: ['width'], message: 'Give the new width and height, or the square feet' });
    }
  });

async function whoIs(actor: Actor) {
  const names = await nameMap([actor.id]);
  return { by: actor.id, byName: (names.get(actor.id) ?? '').replace(/\s*\(login\)\s*$/i, ''), byRole: ROLE[actor.role] ?? actor.role };
}

/** The team-approved units the request points at (else a clear error). */
async function pick(actor: Actor, projectId: string, items: z.infer<typeof unitRef>[]) {
  const { shops } = await collect(actor, projectId);
  const all = unitsOf(shops);
  return items.map((it) => {
    const hit = all.find(({ s, u }) => s.siteId === it.siteId && clientKey(u) === it.key);
    if (!hit) throw AppError.badRequest('This board is not approved by Operations / Client Servicing, so the client cannot decide it yet.');
    return { ...it, u: hit.u as ExUnit };
  });
}

export async function clientDecide(actor: Actor, projectId: string, body: z.infer<typeof clientDecideBody>) {
  const targets = await pick(actor, projectId, body.items);
  const who = await whoIs(actor);
  const at = new Date();
  for (const t of targets) {
    const doc = await ClientBoardDecision.findOne({ site: t.siteId, key: t.key }).lean<Row>();
    const team = sizeOf(t.u.measurement);
    const base = sizeOf(doc?.measurement) ?? team;
    let size = base;
    if (body.action === 'RESIZE') {
      if (body.width && body.height) size = { width: r4(body.width), height: r4(body.height), unit: body.unit ?? base?.unit ?? 'FT' };
      else {
        const old = sqftOf(base);
        if (!base || !old) throw AppError.badRequest('This board has no width / height, so give the new width and height.');
        const f = Math.sqrt(body.sqft! / old);
        size = { width: r4(base.width * f), height: r4(base.height * f), unit: base.unit };
      }
    }
    const status = body.action === 'REJECT' ? 'REJECTED' : 'APPROVED';
    const entry = {
      no: (doc?.history?.length ?? 0) + 1, action: body.action === 'APPROVE' ? 'APPROVED' : body.action === 'REJECT' ? 'REJECTED' : 'RESIZED', status,
      measurement: size ?? undefined, sqft: sqftOf(size) ?? undefined, teamMeasurement: team ?? undefined, reason: body.reason || undefined, ...who, at,
    };
    await ClientBoardDecision.updateOne(
      { site: t.siteId, key: t.key },
      { $set: { project: projectId, status, ...(size ? { measurement: size } : {}) }, $push: { history: entry } },
      { upsert: true },
    );
  }
  return { updated: targets.length };
}

/* ------------------------------------------------ revert ------------------------------------------------ */

export const clientRevertBody = unitRef.extend({ reason: z.string().trim().min(1, 'Give a reason').max(500) });

/** Undo the latest live client entry: the board goes back to the entry before it (or to pending). The undo itself stays in the history. */
export async function clientRevert(actor: Actor, projectId: string, body: z.infer<typeof clientRevertBody>) {
  await pick(actor, projectId, [body]);
  const doc = await ClientBoardDecision.findOne({ site: body.siteId, key: body.key });
  const hist = (doc?.history ?? []) as Row[];
  const live = (h: Row) => h.action !== 'REVERTED' && !h.reverted;
  const idx = hist.map((h, i) => (live(h) ? i : -1)).filter((i) => i >= 0).at(-1);
  if (!doc || idx == null) throw AppError.badRequest('There is no client decision to revert on this board.');
  hist[idx]!.reverted = true;
  const back = hist.filter(live).at(-1);
  const status = back?.status ?? 'PENDING';
  const size = sizeOf(back?.measurement);
  hist.push({ no: hist.length + 1, action: 'REVERTED', status, measurement: size ?? undefined, sqft: sqftOf(size) ?? undefined, reason: body.reason, ...(await whoIs(actor)), at: new Date() });
  doc.set({ status, measurement: size ?? undefined });
  doc.markModified('history');
  await doc.save();
  return { status };
}
