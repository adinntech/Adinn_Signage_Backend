import { Types } from 'mongoose';
import { AppError } from '../../common/errors';
import type { Actor } from '../../common/query';
import { env } from '../../config/env';
import { Site } from '../sites/site.model';
import { ProjectLifecycle, UploadIntent } from './lifecycle.model';

/**
 * Backend side of "read only until Start". Imported by the recce field code, so it only touches models
 * (the service is loaded lazily, never at import time).
 */
type SiteRef = { _id: Types.ObjectId | string; project: Types.ObjectId | string; channel?: string | null; assignedTo?: Types.ObjectId | string | null };

const NOT_STARTED = () => new AppError(409, 'PROJECT_NOT_STARTED', 'Start this project first. Shops stay read-only until you press Start.');
const COMPLETED = () => new AppError(409, 'PROJECT_COMPLETED', 'You have completed this project. Shops are read-only.');

export const lifecycleOn = () => env.projectLifecycle;

/** Is this person's session on the shop's project open right now? (null = no record yet) */
export async function sessionOf(userId: string, site: SiteRef) {
  if (!site.channel) return null;
  return ProjectLifecycle.findOne({ project: new Types.ObjectId(String(site.project)), assignee: new Types.ObjectId(userId), channel: site.channel as 'VENDOR' | 'IN_HOUSE' }).select('lifecycle sessionState activeSession lastSession').lean();
}

/** `reason` is what the phone shows when the project is locked; `active` true when edits may happen. */
export async function sessionStatus(userId: string, site: SiteRef): Promise<{ active: boolean; reason: 'PROJECT_NOT_STARTED' | 'PROJECT_COMPLETED' | null }> {
  if (!lifecycleOn()) return { active: true, reason: null };
  let rec = await sessionOf(userId, site);
  if (rec?.lifecycle === 'COMPLETED') {
    // A rework or a new shop may have reopened it since: recalculate before answering.
    const { reconcileFor } = await import('./lifecycle.service.js');
    await reconcileFor(userId, String(site.project), site.channel as 'VENDOR' | 'IN_HOUSE');
    rec = await sessionOf(userId, site);
  }
  if (rec?.sessionState === 'IN_PROGRESS') return { active: true, reason: null };
  return { active: false, reason: rec?.lifecycle === 'COMPLETED' ? 'PROJECT_COMPLETED' : 'PROJECT_NOT_STARTED' };
}

/**
 * Refuses a shop change while the person's session on the project is not IN_PROGRESS. `clientIds` (photo uploads only):
 * a photo that holds a server-issued upload intent of the person's last session may still be stored after End.
 */
export async function assertSessionForWrite(actor: Actor, site: SiteRef, clientIds?: string[]) {
  if (!lifecycleOn()) return;
  const st = await sessionStatus(actor.id, site);
  if (st.active) return;
  if (clientIds?.length && st.reason === 'PROJECT_NOT_STARTED') {
    const rec = await sessionOf(actor.id, site);
    const ids = [...new Set(clientIds)];
    if (rec?.lastSession && ids.length === clientIds.length) {
      const held = await UploadIntent.countDocuments({
        user: actor.id, site: site._id, clientId: { $in: ids }, session: rec.lastSession,
        $or: [{ consumedAt: { $ne: null } }, { expiresAt: { $gt: new Date() } }],
      });
      if (held === ids.length) return;
    }
  }
  throw st.reason === 'PROJECT_COMPLETED' ? COMPLETED() : NOT_STARTED();
}

/** Marks the intents of photos that were stored (idempotent). */
export async function consumeIntents(actor: Actor, siteId: Types.ObjectId | string, clientIds: string[]) {
  if (!lifecycleOn() || !clientIds.length) return;
  await UploadIntent.updateMany({ user: actor.id, site: siteId, clientId: { $in: clientIds }, consumedAt: null }, { $set: { consumedAt: new Date() } });
}

/**
 * A vendor login writes to a shop nobody was given individually: the shop becomes theirs. One atomic update on `assignedTo: null`,
 * so two logins can never both claim it, and a shop given to somebody is never overwritten.
 */
export async function claimUnassignedSite(actor: Actor, site: SiteRef & { vendor?: unknown }) {
  if (!lifecycleOn() || actor.role !== 'VENDOR' || site.assignedTo) return; // feature off = the old behaviour exactly
  const r = await Site.updateOne({ _id: site._id, channel: 'VENDOR', assignedTo: null, deletedAt: null }, { $set: { assignedTo: new Types.ObjectId(actor.id), assignedToAt: new Date(), assignedToBy: new Types.ObjectId(actor.id) } });
  if (!r.modifiedCount) {
    const now = await Site.findOne({ _id: site._id, deletedAt: null }).select('assignedTo').lean();
    if (!now || String(now.assignedTo ?? '') !== actor.id) throw AppError.notFound('Shop not found'); // another login claimed it first
  }
  (site as { assignedTo?: unknown }).assignedTo = new Types.ObjectId(actor.id);
  if (lifecycleOn()) {
    const { reconcileFor } = await import('./lifecycle.service.js');
    await reconcileFor(actor.id, String(site.project), 'VENDOR').catch(() => undefined);
  }
}
