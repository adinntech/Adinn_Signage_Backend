import { Types } from 'mongoose';
import type { Model } from 'mongoose';
import { AuditLog } from '../audit/auditLog.model';
import { CommunicationChannel, CommunicationMessage } from '../communications/communication.model';
import { Notification } from '../notifications/notification.model';
import { ImportBatch, ImportRow, Site } from '../sites/site.model';
import { Requirement, Project } from './project.model';
import { BoardOption } from '../boards/boardOption.model';
import { CostPlan } from '../costing/costing.model';
import { Expense } from '../expenses/expense.model';
import { Suspense } from '../suspense/suspense.model';
import { RecceBill } from '../recce-bills/recceBill.model';
import { InhouseAllowanceRequest } from '../inhouse-allowance/inhouseAllowance.model';
import { RecceReturn } from '../recce-returns/recceReturn.model';
import { ShopRefusal } from '../shop-refusal/shopRefusal.model';
import { BikeJourney, TravelRecord } from '../travel/travel.model';
import { ShopContact, ShopContactAttempt } from '../shop-contact/shopContact.model';
import { RoadRouteRequest } from '../project-lifecycle/road-route.model';
import { RoadSegmentOutcome } from '../project-lifecycle/road-route.outcome.model';
import { EstimatedRouteSegment } from '../project-lifecycle/estimated-route.model';
import { EstimatedRoute, RoadMatch, RouteGapReview, StationaryCheckpoint, StationaryObservation, StationarySummary, TrackingStream } from '../project-lifecycle/tracking-evidence.model';
import { LocationFix, ProjectLifecycle, ProjectWorkSession, ShopInteraction, UploadIntent, TrackingAlert, CaptureRequest } from '../project-lifecycle/lifecycle.model';
import { RecceTrip, VendorRecceCost } from '../recce-cost/recceCost.model';
import { SurveyArea } from './surveyArea.model';
import { ConnectChannel, ConnectMessage } from '../connect/connect.model';
import { JourneyComment } from '../journey/journeyComment.model';
import { RecceSubmission, RecceThreadRead } from '../recce-review/recceReview.model';
import { BomBridgeSend } from '../bom-link/bomLink.model';
import { NoteDraft, ProjectNote, ProjectVoiceNote } from '../workspace/workspace.model';

/**
 * EVERYTHING that belongs to a project and must disappear with it.
 *
 * Add a line here for every new collection that stores a `project` reference (the skill `project-data-cascade`
 * explains the steps). A test fails if a model refers to Project and is missing from this list, so a new module
 * cannot silently leave test data behind.
 *
 * Stored FILES are erased separately, first (see removeProjectFiles), because they live in local storage or Spaces.
 */
export const PROJECT_OWNED: { name: string; model: Model<any>; field: string }[] = [
  { name: 'Shops', model: Site, field: 'project' },
  { name: 'Survey areas', model: SurveyArea, field: 'project' },
  { name: 'Board options', model: BoardOption, field: 'project' },
  { name: 'Cost plans', model: CostPlan, field: 'project' },
  { name: 'Expense claims', model: Expense, field: 'project' },
  { name: 'In-house suspense', model: Suspense, field: 'project' },
  { name: 'In-house recce bills', model: RecceBill, field: 'project' },
  { name: 'In-house allowance requests', model: InhouseAllowanceRequest, field: 'project' },
  { name: 'In-house cash returns', model: RecceReturn, field: 'project' },
  { name: 'Shop contact states', model: ShopContact, field: 'project' },
  { name: 'Shop contact attempts', model: ShopContactAttempt, field: 'project' },
  { name: 'Shop refusals', model: ShopRefusal, field: 'project' },
  { name: 'Travel records', model: TravelRecord, field: 'project' },
  { name: 'Bike journeys', model: BikeJourney, field: 'project' },
  { name: 'Project work lifecycles', model: ProjectLifecycle, field: 'project' },
  { name: 'Project work sessions', model: ProjectWorkSession, field: 'project' },
  { name: 'Upload intents', model: UploadIntent, field: 'project' },
  { name: 'Tracking alerts', model: TrackingAlert, field: 'project' },
  { name: 'Capture requests', model: CaptureRequest, field: 'project' },
  { name: 'Road route requests', model: RoadRouteRequest, field: 'project' },
  { name: 'Road route pair outcomes', model: RoadSegmentOutcome, field: 'project' },
  { name: 'Saved estimated road routes (Google Routes lat/lng, 30-day cache)', model: EstimatedRouteSegment, field: 'project' },
  { name: 'Route gap reviews', model: RouteGapReview, field: 'project' },
  { name: 'Road-matched routes (Google Roads, 30-day cache)', model: RoadMatch, field: 'project' },
  { name: 'Estimated routes (Google Routes, 30-day cache)', model: EstimatedRoute, field: 'project' },
  { name: 'Shop interaction events', model: ShopInteraction, field: 'project' },
  { name: 'Recce trip claims', model: RecceTrip, field: 'project' },
  { name: 'Vendor recce costs', model: VendorRecceCost, field: 'project' },
  { name: 'Requirements', model: Requirement, field: 'project' },
  { name: 'Chat messages', model: CommunicationMessage, field: 'project' },
  { name: 'Chat channels', model: CommunicationChannel, field: 'project' },
  { name: 'Adinn Connect channels', model: ConnectChannel, field: 'project' },
  { name: 'Project notes', model: ProjectNote, field: 'project' },
  { name: 'Note drafts', model: NoteDraft, field: 'project' },
  { name: 'Voice notes', model: ProjectVoiceNote, field: 'project' },
  { name: 'Journey comments', model: JourneyComment, field: 'project' },
  // One document per shop: its photos, versions, reviews and rework requests are embedded, so this one line removes them all.
  { name: 'Recce submissions', model: RecceSubmission, field: 'project' },
  { name: 'Recce thread read markers', model: RecceThreadRead, field: 'project' },
  { name: 'Boards sent to BOM Studio', model: BomBridgeSend, field: 'project' },
  { name: 'Notifications', model: Notification, field: 'project' },
  { name: 'Audit history', model: AuditLog, field: 'project' },
];

/** Models that hang off a project's child (not the project itself), listed so the coverage test knows they are handled. */
export const HANDLED_VIA_PARENT = ['ImportRow', 'ConnectMessage'];

/**
 * Deletes the project and every record that belongs to it. Returns how many records were removed per kind.
 * The caller must already have erased the stored files.
 */
export async function purgeProjectData(projectId: string): Promise<Record<string, number>> {
  const id = new Types.ObjectId(projectId);
  const removed: Record<string, number> = {};
  const batches = await ImportBatch.find({ project: id }).select('_id').lean();
  removed['Import rows'] = (await (ImportRow as Model<any>).deleteMany({ batch: { $in: batches.map((b) => b._id) } })).deletedCount ?? 0;
  removed['Import batches'] = (await ImportBatch.deleteMany({ project: id })).deletedCount ?? 0;
  const channels = await ConnectChannel.find({ project: id }).select('_id').lean();
  removed['Adinn Connect messages'] = (await ConnectMessage.deleteMany({ channel: { $in: channels.map((c) => c._id) } })).deletedCount ?? 0;
  Object.assign(removed, await detachProjectFixes(id)); // before the sessions go: a fix names them
  for (const s of PROJECT_OWNED) removed[s.name] = (await s.model.deleteMany({ [s.field]: id })).deletedCount ?? 0;
  removed.Project = (await Project.deleteOne({ _id: id })).deletedCount ?? 0;
  return removed;
}

/**
 * Records whose project no longer exists (e.g. the project was deleted straight in MongoDB, which cannot run the cascade).
 * Counts them, and deletes them only when `apply` is true. Records with no project at all (unlinked inbox) are left alone.
 */
export async function sweepOrphanRecords(apply: boolean): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  const gone = async (ids: unknown[]) => {
    const alive = new Set((await Project.find({ _id: { $in: ids } }).select('_id').lean()).map((p) => String(p._id)));
    return ids.filter((i) => !alive.has(String(i)));
  };
  for (const s of PROJECT_OWNED) {
    const missing = await gone((await s.model.distinct(s.field, { [s.field]: { $ne: null } })) as unknown[]);
    if (!missing.length) continue;
    out[s.name] = apply ? (await s.model.deleteMany({ [s.field]: { $in: missing } })).deletedCount ?? 0 : await s.model.countDocuments({ [s.field]: { $in: missing } });
  }
  const batchProjects = await gone(await ImportBatch.distinct('project'));
  if (batchProjects.length) {
    const batches = await (ImportBatch as Model<any>).find({ project: { $in: batchProjects } }).select("_id").lean();
    const ids = batches.map((b: { _id: unknown }) => b._id);
    out['Import rows'] = apply ? (await (ImportRow as Model<any>).deleteMany({ batch: { $in: ids } })).deletedCount ?? 0 : await (ImportRow as Model<any>).countDocuments({ batch: { $in: ids } });
    out['Import batches'] = apply ? (await ImportBatch.deleteMany({ _id: { $in: ids } })).deletedCount ?? 0 : ids.length;
  }
  return out;
}

/**
 * GPS fixes are shared: one reading can belong to sessions of several projects. Deleting a project removes only ITS sessions and
 * project id from each fix; a fix that still serves another project keeps that history. A fix left with no session is removed
 * (nothing can reach it any more). Runs only inside a project deletion, never as a bulk cleanup.
 */
export async function detachProjectFixes(id: Types.ObjectId) {
  const sessionIds = (await ProjectWorkSession.find({ project: id }).select('_id').lean()).map((s) => s._id);
  const touched = (await LocationFix.find({ $or: [{ projects: id }, { sessions: { $in: sessionIds } }] }).select('_id').lean()).map((d) => d._id);
  if (!touched.length) return { 'GPS fixes removed': 0, 'GPS fixes kept for other projects': 0, ...(await detachProjectSummaries(id, sessionIds)) };
  // `otherDeviceSessions` (device binding: another phone's raw reading) is cleaned the same way; such a fix never had a session, so it goes.
  await LocationFix.updateMany({ _id: { $in: touched } }, { $pull: { projects: id, sessions: { $in: sessionIds }, otherDeviceSessions: { $in: sessionIds } } });
  const gone = (await LocationFix.deleteMany({ _id: { $in: touched }, sessions: { $size: 0 } })).deletedCount ?? 0;
  const summaries = await detachProjectSummaries(id, sessionIds);
  return { 'GPS fixes removed': gone, 'GPS fixes kept for other projects': touched.length - gone, ...summaries };
}

/** Stationary summaries and upload-stream counters are shared the same way as fixes (sessions of several projects). */
async function detachProjectSummaries(id: Types.ObjectId, sessionIds: Types.ObjectId[]) {
  const touched = (await StationarySummary.find({ $or: [{ projects: id }, { sessions: { $in: sessionIds } }] }).select('_id').lean()).map((d) => d._id);
  if (touched.length) await StationarySummary.updateMany({ _id: { $in: touched } }, { $pull: { projects: id, sessions: { $in: sessionIds } } });
  const removed = touched.length ? (await StationarySummary.deleteMany({ _id: { $in: touched }, sessions: { $size: 0 } })).deletedCount ?? 0 : 0;
  // Checkpoints and raw readings of the deleted project's sessions go the same way (a record another project still uses is kept).
  const link = { $or: [{ projects: id }, { sessions: { $in: sessionIds } }] };
  const cut = { $pull: { projects: id, sessions: { $in: sessionIds } } };
  const cps = (await StationaryCheckpoint.find(link).select('_id').lean()).map((d) => d._id);
  if (cps.length) { await StationaryCheckpoint.updateMany({ _id: { $in: cps } }, cut); await StationaryCheckpoint.deleteMany({ _id: { $in: cps }, sessions: { $size: 0 } }); }
  const obs = (await StationaryObservation.find(link).select('_id').lean()).map((d) => d._id);
  if (obs.length) { await StationaryObservation.updateMany({ _id: { $in: obs } }, cut); await StationaryObservation.deleteMany({ _id: { $in: obs }, sessions: { $size: 0 } }); }
  if (sessionIds.length) await TrackingStream.updateMany({ sessions: { $in: sessionIds } }, { $pull: { sessions: { $in: sessionIds } } });
  return { 'Stationary summaries removed': removed };
}
