import { DISTANCE_VERSION, sessionEvidence } from '../project-lifecycle/route-evidence';
import path from 'node:path';
import { Types } from 'mongoose';
import { z } from 'zod';
import { AppError } from '../../common/errors';
import { assertProjectAccess } from '../../common/project-access';
import { objectId, type Actor } from '../../common/query';
import { recordAudit } from '../audit/audit.service';
import { clientNameOf } from '../clients/clientDetails';
import { PlanVersion } from '../costing/planVersion.model';
import { discardStoredFiles, storeEmbeddedFile, type UploadedFile } from '../files/file.service';
import { getStorageFor, type StorageType } from '../files/storage';
import type { StoredFile } from '../files/storedFile.schema';
import { notify } from '../notifications/notification.service';
import { ProjectLifecycle, ProjectWorkSession } from '../project-lifecycle/lifecycle.model';
import * as lifecycle from '../project-lifecycle/lifecycle.service';
import { Project } from '../projects/project.model';
import { User } from '../users/user.model';
import { permissionsFor } from '../roles/roles';
import { splitOf, stateOf as moneyStateOf } from '../recce-bills/recceBill.overflow';
import { settleFromBill } from '../suspense/suspense.service';
import { BikeJourney, TRAVEL_MODES, TravelRecord, type TravelMode } from './travel.model';

/* ------------------------------------------------------------------ rules */

/** INR 3.50 per km (confirmed 2026-12-15). Read per call so a test / deployment can override it; each journey stores its own snapshot. */
export const ratePaise = () => {
  const v = Number(process.env.TRAVEL_PETROL_RATE_PAISE);
  return Number.isInteger(v) && v > 0 ? v : 350;
};
/** The fix must be read for the photo (the phone reads it at the shutter). Same gap the refusal photo uses. */
export const MAX_GPS_PHOTO_GAP_MS = 5 * 60 * 1000;
export const MAX_PHOTO_AGE_MS = 24 * 3600 * 1000;
const MAX_FUTURE_MS = 5 * 60 * 1000;

export const REVIEW_ROLES = ['OPERATIONS', 'RECCE_COORDINATOR', 'SUPER_ADMIN'];
/** Modes whose Start needs the starting odometer (a bike journey begins with the session). */
/** The Start of these modes always carries the odometer (the session starts on the bike). */
const BIKE_MODES: TravelMode[] = ['BIKE', 'WITH_BIKE'];
/** Both = Bike + Public Transport: the Start carries the odometer only when the person starts on the bike (optional). */
const OPTIONAL_ODOMETER_MODES: TravelMode[] = ['BOTH'];
/** Modes that allow separate bike journeys while the project continues. */
/**
 * A NEW separate bike journey can be started only in these session modes. Public Transport (and the older Without Bike, which the
 * app now shows as public transport) never start one (2026-12-16 decision).
 */
const JOURNEY_MODES: TravelMode[] = ['BOTH', 'WITH_BIKE'];
/** An already open journey of these sessions can still be ended while the project runs (older Without Bike sessions included). */
const JOURNEY_END_MODES: TravelMode[] = ['BOTH', 'WITH_BIKE', 'WITHOUT_BIKE'];
const oid = (v: string | Types.ObjectId) => new Types.ObjectId(String(v));
const rupees = (p: number) => Math.round(p) / 100;
const key = z.string().trim().min(8).max(100);

const gpsIn = z.object({
  lat: z.number().finite().min(-90).max(90),
  lng: z.number().finite().min(-180).max(180),
  accuracy: z.number().finite().min(0).max(100000),
  fixAt: z.coerce.date(),
  provider: z.string().trim().max(30).optional(),
  mock: z.boolean().optional(),
}).strict();
const kmIn = z
  .number({ error: 'Enter the odometer reading' })
  .finite()
  .min(0, 'The reading cannot be negative')
  .max(9_999_999, 'The reading is too large')
  .refine((v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6, 'Use at most 2 decimal places');
export const odometerIn = z.object({ km: kmIn, capturedAt: z.coerce.date(), gps: gpsIn }).strict();
const projectGps = z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180), accuracy: z.number().min(0).max(100000), deviceTime: z.coerce.date().optional() }).strict();

export const startMeta = z.object({ idempotencyKey: key, mode: z.enum(TRAVEL_MODES), gps: projectGps, deviceId: z.string().trim().min(1).max(80).optional(), odometer: odometerIn.optional(),
  /** Highest tracking config the app runs (same optional field as the plain Start); missing = older app. */
  trackingConfigVersion: z.number().int().min(1).max(9).optional() }).strict();
export const endMeta = z.object({
  idempotencyKey: key,
  gps: projectGps.optional(),
  locationUnavailable: z.object({ reason: z.string().trim().min(1).max(40), attemptedAt: z.coerce.date() }).strict().optional(),
  deviceId: z.string().trim().min(1).max(80).optional(),
  odometer: odometerIn.optional(),
  returnTravelPending: z.boolean().optional(),
  /** Phase 5 (additive): End pressed offline (see lifecycle `endBody.offline`). */
  offline: z.object({ endedAt: z.coerce.date(), sessionId: z.string().trim().regex(/^[a-f\d]{24}$/i) }).strict().optional(),
}).strict();
export const journeyStartMeta = z.object({ idempotencyKey: key, kind: z.enum(['PROJECT', 'RETURN']), odometer: odometerIn }).strict();
export const journeyEndMeta = z.object({ idempotencyKey: key, odometer: odometerIn }).strict();
export const finishBody = z.object({ idempotencyKey: key.optional(), noFurtherReturnTravel: z.boolean().default(false) }).strict();
export const correctionMeta = z.object({ idempotencyKey: key, expectedRev: z.number().int().min(0), side: z.enum(['START', 'END']), odometer: odometerIn }).strict();
/** 2026-12-24 part approval: amount = the petrol amount to approve (at most the odometer amount); reason required when it changes. */
const petrolAmount = z.number().finite().gt(0, 'The amount must be more than zero').max(1_000_000).refine((v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6, 'Use at most 2 decimal places');
export const reviewBody = z.object({
  expectedRev: z.number().int().min(0), remarks: z.string().trim().max(500).optional(), amount: petrolAmount.optional(), reason: z.string().trim().max(500).optional(),
  /** Phase 9 (additive): the distance Operations accept (km, 2 decimals). Evidence is never changed; the money stays with `amount`. */
  approvedDistanceKm: z.number().min(0).max(5000).refine((v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6, 'At most 2 decimals').optional(),
  distanceReason: z.string().trim().min(5).max(500).optional(),
}).strict();

/** 2026-12-24: checks a changed petrol amount; returns the paise to approve and the history entry (null = unchanged). */
function petrolCut(actor: Actor, stage: 'OPS' | 'HEAD' | 'CMD', claimedPaise: number, currentPaise: number, amount: number | undefined, reason: string | undefined) {
  if (amount == null) return { paise: currentPaise, entry: null };
  const paise = Math.round(amount * 100);
  if (paise === currentPaise) return { paise, entry: null };
  if (paise > claimedPaise) throw AppError.badRequest(`The approved amount cannot be more than the odometer amount ₹${rupees(claimedPaise)}`);
  if ((reason?.trim().length ?? 0) < 5) throw AppError.badRequest('Enter the reason for the amount change (at least 5 characters)');
  return { paise, entry: push(`AMOUNT_CHANGED_${stage}`, actor, { amountPaise: paise, fromPaise: currentPaise, reason: reason!.trim() }) };
}
export const reasonBody = z.object({ expectedRev: z.number().int().min(0), reason: z.string().trim().min(5, 'Enter the reason (at least 5 characters)').max(500) }).strict();
export const correctionRequestBody = reasonBody.extend({ journeyId: objectId, side: z.enum(['START', 'END', 'BOTH']).default('BOTH') }).strict();
export const reviewQuery = z.object({
  projectId: objectId,
  userId: objectId.optional(),
  mode: z.enum(TRAVEL_MODES).optional(),
  status: z.enum(['INCOMPLETE_TRAVEL', 'PENDING_VERIFICATION', 'VERIFIED', 'CORRECTION_REQUIRED', 'REJECTED', 'NOT_APPLICABLE']).optional(),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  /** 2026-12-23: approval stage filter (HEAD / CMD waiting, APPROVED = CMD final). */
  stage: z.enum(['HEAD', 'CMD', 'APPROVED']).optional(),
}).strict();

export function parseMeta<T>(schema: z.ZodType<T>, raw: unknown): T {
  let v: unknown = raw;
  if (typeof raw === 'string') {
    try { v = JSON.parse(raw); } catch { throw AppError.badRequest('meta must be JSON'); }
  }
  return schema.parse(v);
}

/* ------------------------------------------------------------------ helpers */

async function assertInhouse(actor: Actor, projectId: string) {
  if (actor.role !== 'RECCE_EXECUTIVE') throw AppError.forbidden('Travel records are only for in-house recce logins');
  await assertProjectAccess(actor, projectId);
}
async function assertReviewer(actor: Actor, projectId: string) {
  if (!REVIEW_ROLES.includes(actor.role)) throw AppError.forbidden();
  await assertProjectAccess(actor, projectId);
}
/** 2026-12-23: the Operation Head / CMD stage of an actor (approver permissions), or null. */
function approverStage(actor: Actor): 'HEAD' | 'CMD' | null {
  const have = (permissionsFor(actor.role as never) ?? []) as readonly string[];
  return have.includes('inhouse:approve-head') ? 'HEAD' : have.includes('inhouse:approve-cmd') ? 'CMD' : null;
}
/** Reading the petrol claims: Operations as before, plus the Operation Head / CMD (every project, like their tracking page). */
async function assertViewer(actor: Actor, projectId: string) {
  if (approverStage(actor)) return;
  await assertReviewer(actor, projectId);
}
async function projectInfo(projectId: string) {
  const p = await Project.findOne({ _id: projectId, deletedAt: null }).select('code name client clientDetails assignedTo').lean();
  if (!p) throw AppError.notFound('Project not found');
  return p;
}

const hundredths = (km: number) => Math.round(km * 100);
const amountOf = (distanceHundredths: number, rate: number) => Math.round((distanceHundredths * rate) / 100);

function pickOne(files: (UploadedFile & { fieldname: string })[]) {
  const f = files.filter((x) => x.fieldname === 'odometer');
  if (files.some((x) => x.fieldname !== 'odometer')) throw AppError.badRequest('Unexpected file field');
  if (f.length !== 1) throw new AppError(422, 'ODOMETER_PHOTO_REQUIRED', 'Take one odometer photo with the camera', [{ path: 'odometer', message: 'Odometer photo is required' }]);
  if (!f[0]!.buffer?.length) throw AppError.badRequest('The odometer photo is empty');
  const ext = path.extname(f[0]!.originalname).toLowerCase();
  if (!['.jpg', '.jpeg', '.png'].includes(ext)) throw AppError.badRequest('Only JPG or PNG odometer photos are accepted');
  return f[0]!;
}

type EvidenceDoc = { photo: StoredFile; kmHundredths: number; capturedAt: Date; receivedAt: Date; gps: { lat: number; lng: number; accuracy: number; provider?: string | null; fixAt: Date; mock?: boolean }; flags: string[]; deviceId?: string | null };

/** Checks the numbers against the clock and stores the picture. Nothing is trusted: time stamps, ranges and the photo content are checked here. */
async function buildEvidence(actor: Actor, project: Awaited<ReturnType<typeof projectInfo>>, owner: Types.ObjectId, odo: z.infer<typeof odometerIn>, file: UploadedFile, deviceId?: string | undefined): Promise<EvidenceDoc> {
  const now = Date.now();
  if (odo.gps.lat === 0 && odo.gps.lng === 0) throw new AppError(422, 'GPS_REQUIRED', 'A valid location is needed for the odometer photo. Turn on location and retake.');
  if (odo.capturedAt.getTime() > now + MAX_FUTURE_MS) throw new AppError(422, 'PHOTO_TIME_INVALID', 'The photo time is in the future. Check the phone clock.');
  if (now - odo.capturedAt.getTime() > MAX_PHOTO_AGE_MS) throw new AppError(422, 'PHOTO_TOO_OLD', 'This photo is too old. Take a new odometer photo.');
  if (Math.abs(odo.capturedAt.getTime() - odo.gps.fixAt.getTime()) > MAX_GPS_PHOTO_GAP_MS) throw new AppError(422, 'GPS_STALE', 'The location was not read for this photo. Retake the photo.');
  const flags: string[] = [];
  if (odo.gps.accuracy > 50) flags.push('GPS_UNVERIFIED');
  if (odo.gps.accuracy > 200) flags.push('GPS_WEAK');
  if (odo.gps.mock) flags.push('GPS_MOCK');
  const clientName = (await clientNameOf(project as never)) ?? 'Client';
  const photo = await storeEmbeddedFile({ category: 'RECCE_ODOMETER_PHOTO', clientName, folderKey: project.code, file, actor, owner: { entity: 'BikeJourney', id: owner } } as never);
  return { photo, kmHundredths: hundredths(odo.km), capturedAt: odo.capturedAt, receivedAt: new Date(), gps: { lat: odo.gps.lat, lng: odo.gps.lng, accuracy: odo.gps.accuracy, ...(odo.gps.provider ? { provider: odo.gps.provider } : {}), fixAt: odo.gps.fixAt, mock: odo.gps.mock ?? false }, flags, deviceId: deviceId ?? null };
}

const fileView = (f: StoredFile) => ({ id: String(f.fileId), name: f.name ?? 'photo', mimeType: f.mimeType ?? null, size: f.size ?? null });
const evView = (e: EvidenceDoc | null | undefined) => e ? ({
  photo: fileView(e.photo), km: e.kmHundredths / 100, capturedAt: e.capturedAt, receivedAt: e.receivedAt,
  gps: { lat: e.gps.lat, lng: e.gps.lng, accuracy: e.gps.accuracy, provider: e.gps.provider ?? null, fixAt: e.gps.fixAt, mock: !!e.gps.mock }, flags: e.flags ?? [],
}) : null;

interface JourneyLean {
  _id: Types.ObjectId; record: Types.ObjectId; project: Types.ObjectId; user: Types.ObjectId; session?: Types.ObjectId | null; kind: string; seq: number; status: string;
  start: EvidenceDoc; end?: EvidenceDoc | null; distanceHundredths?: number | null; ratePaise?: number | null; amountPaise?: number | null; flags?: string[];
  superseded?: { side: string; evidence: EvidenceDoc; replacedAt: Date; evidenceVersion?: number }[]; closedBy?: string | null; rev: number; createdAt?: Date;
}
const journeyView = (j: JourneyLean) => ({
  id: String(j._id), seq: j.seq, kind: j.kind, status: j.status, sessionId: j.session ? String(j.session) : null,
  start: evView(j.start), end: evView(j.end), distanceKm: j.distanceHundredths != null ? j.distanceHundredths / 100 : null,
  ratePerKm: j.ratePaise != null ? rupees(j.ratePaise) : null, amount: j.amountPaise != null ? rupees(j.amountPaise) : null,
  flags: j.flags ?? [], closedBy: j.closedBy ?? null,
  history: (j.superseded ?? []).map((s) => ({ side: s.side, replacedAt: s.replacedAt, evidence: evView(s.evidence) })),
});

/* ------------------------------------------------------------------ the record's state */

interface RecordLean {
  _id: Types.ObjectId; project: Types.ObjectId; user: Types.ObjectId; mode: TravelMode; sessions: { session: Types.ObjectId; mode: TravelMode; startKey: string; startedAt: Date }[];
  returnTravel?: { declared?: boolean; declaredAt?: Date; closedAt?: Date; noFurther?: boolean }; evidenceVersion: number; rev: number;
  review?: { status?: string | null; by?: Types.ObjectId; role?: string; at?: Date; remarks?: string; verifiedEvidenceVersion?: number; verifiedAmountPaise?: number; engineSnapshot?: { amountPaise?: number | null; source?: string; versionNo?: number }; correctionJourney?: Types.ObjectId; correctionSide?: string | null };
  history: { at: Date; by?: Types.ObjectId; role?: string; action: string; journey?: Types.ObjectId; reason?: string; evidenceVersion?: number; amountPaise?: number }[];
  approval?: { withinPaise?: number; adjustPaise?: number; adjustedAt?: Date | null; payPaise?: number; paidAt?: Date | null; stage?: 'HEAD' | 'CMD' | 'APPROVED' | null; headBy?: Types.ObjectId; headAt?: Date; headRemarks?: string; cmdBy?: Types.ObjectId; cmdAt?: Date; cmdRemarks?: string; rejectedStage?: 'HEAD' | 'CMD' | null };
  batches?: BatchLean[];
  createdAt?: Date; updatedAt?: Date;
}
/** 2026-12-24: one CMD-approved batch of journeys and how it is paid (paise). */
interface BatchLean {
  _id: Types.ObjectId; no: number; journeys: Types.ObjectId[]; evidenceVersion?: number; claimedPaise?: number; approvedPaise?: number;
  headBy?: Types.ObjectId; headAt?: Date; cmdBy?: Types.ObjectId; cmdAt?: Date;
  withinPaise?: number; adjustPaise?: number; adjustDonePaise?: number; adjustedAt?: Date | null; payPaise?: number; paidAt?: Date | null;
}

/**
 * 2026-12-24 batches: the journeys of the claim now. Approved: the last batch (what CMD approved). Otherwise the journeys no
 * approved batch covers (a new claim after an approval holds only the new journeys).
 */
function currentJourneys(r: RecordLean, js: JourneyLean[]) {
  const bs = r.batches ?? [];
  if (!bs.length) return js;
  if (r.approval?.stage === 'APPROVED') { const last = new Set(bs[bs.length - 1]!.journeys.map(String)); return js.filter((j) => last.has(String(j._id))); }
  const done = new Set(bs.flatMap((b) => b.journeys.map(String)));
  return js.filter((j) => !done.has(String(j._id)));
}
const batchView = (b: BatchLean, seqOf: Map<string, number>) => ({
  no: b.no, journeys: b.journeys.map((id) => seqOf.get(String(id)) ?? null).filter((x): x is number => x != null).sort((x, y) => x - y),
  claimed: rupees(b.claimedPaise ?? 0), approved: rupees(b.approvedPaise ?? 0), cmdAt: b.cmdAt ?? null,
  settlement: { fromCash: rupees(b.withinPaise ?? 0), fromPendingRelease: rupees(b.adjustPaise ?? 0), pendingReleaseDone: !!b.adjustedAt, overflow: rupees(b.payPaise ?? 0), overflowPaidAt: b.paidAt ?? null },
});

/** 2026-12-23: the approval stage shown with a claim; only a VERIFIED claim (current evidence) is in the chain. */
const approvalStageOf = (r: RecordLean, status: string) => (status === 'VERIFIED' ? (r.approval?.stage ?? 'HEAD') : null);

/** A record has bike travel when a session started with the bike, or any bike journey was recorded (e.g. Start without Bike, ride later). */
const isBikeRecord = (r: RecordLean, journeys = 0) => journeys > 0 || r.sessions.some((s) => BIKE_MODES.includes(s.mode)) || BIKE_MODES.includes(r.mode);
const bikeCapable = async (r: RecordLean) => isBikeRecord(r) || !!(await BikeJourney.exists({ record: r._id }));

async function activeSessionIds(r: RecordLean) {
  if (!r.sessions.length) return new Set<string>();
  const live = await ProjectWorkSession.find({ _id: { $in: r.sessions.map((s) => s.session) }, endedAt: null }).select('_id').lean();
  return new Set(live.map((s) => String(s._id)));
}

/** The engine's own per-person petrol estimate (latest plan version line of this person). Read only; null when the engine has no such figure. */
export async function engineFor(projectId: string, userId: string) {
  const v = await PlanVersion.findOne({ project: oid(projectId) }).sort({ versionNo: -1 }).select('versionNo items').lean();
  if (!v) return null;
  const mine = (v.items ?? []).filter((i) => i.kind === 'IN_HOUSE' && i.employee && String(i.employee) === userId);
  if (!mine.length) return null;
  return { amountPaise: Math.round(mine.reduce((n, i) => n + (i.travel ?? 0), 0) * 100), routeKm: Math.round(mine.reduce((n, i) => n + (i.routeKm ?? 0), 0) * 100) / 100, versionNo: v.versionNo as number, source: 'PLAN_VERSION' };
}

function totalsOf(js: JourneyLean[]) {
  const closed = js.filter((j) => j.status === 'CLOSED' && j.distanceHundredths != null);
  return {
    distanceHundredths: closed.reduce((n, j) => n + (j.distanceHundredths ?? 0), 0),
    amountPaise: closed.reduce((n, j) => n + (j.amountPaise ?? 0), 0),
    closedJourneys: closed.length,
    openJourneys: js.filter((j) => j.status === 'ACTIVE').length,
    incompleteJourneys: js.filter((j) => j.status === 'INCOMPLETE').length,
  };
}

/** What Recce Operations sees as the verification status (derived; only the review decision itself is stored). */
function claimStatusOf(r: RecordLean, js: JourneyLean[], live: Set<string>) {
  if (!isBikeRecord(r, js.length)) return 'NOT_APPLICABLE';
  const st = r.review?.status ?? null;
  if (st === 'VERIFIED' && (r.review?.verifiedEvidenceVersion === r.evidenceVersion || r.approval?.stage === 'APPROVED')) return 'VERIFIED';
  if (st === 'CORRECTION_REQUIRED' || st === 'REJECTED') return st;
  js = currentJourneys(r, js);
  const open = js.some((j) => j.status === 'ACTIVE' || j.status === 'INCOMPLETE');
  const pendingReturn = !!r.returnTravel?.declared && !r.returnTravel?.closedAt;
  const sessionOpen = r.sessions.some((s) => live.has(String(s.session)));
  if (open || pendingReturn || sessionOpen || !js.length) return 'INCOMPLETE_TRAVEL';
  return 'PENDING_VERIFICATION';
}
const travelStateOf = (r: RecordLean, live: Set<string>) =>
  r.returnTravel?.declared && !r.returnTravel?.closedAt ? 'RETURN_TRAVEL_PENDING' : r.sessions.some((s) => live.has(String(s.session))) ? 'TRAVEL_IN_PROGRESS' : 'TRAVEL_COMPLETED';

async function presentRecord(r: RecordLean, withHistory = true) {
  const js = (await BikeJourney.find({ record: r._id }).sort({ seq: 1 }).lean()) as unknown as JourneyLean[];
  const live = await activeSessionIds(r);
  // 2026-12-24 batches: totals = the claim now; allTotals = every journey (approved batches too).
  const t = totalsOf(currentJourneys(r, js));
  const all = totalsOf(js);
  const seqOf = new Map(js.map((j) => [String(j._id), j.seq]));
  const batchOf = new Map((r.batches ?? []).flatMap((b) => b.journeys.map((id) => [String(id), b.no] as const)));
  const lastBatch = r.approval?.stage === 'APPROVED' ? (r.batches ?? [])[(r.batches ?? []).length - 1] : undefined;
  const engine = isBikeRecord(r, js.length) ? await engineFor(String(r.project), String(r.user)) : null;
  const status = claimStatusOf(r, js, live);
  const odometerAmount = t.amountPaise;
  const comparable = !!engine && t.closedJourneys > 0 && status !== 'NOT_APPLICABLE';
  const names = new Map((await User.find({ _id: { $in: [r.user, r.review?.by, r.approval?.headBy, r.approval?.cmdBy, ...r.history.map((h) => h.by)].filter(Boolean) } }).select('name role').lean()).map((u) => [String(u._id), u.name as string]));
  const rev = r.review ?? {};
  return {
    id: String(r._id), projectId: String(r.project), employee: { id: String(r.user), name: names.get(String(r.user)) ?? null },
    mode: r.mode, sessions: r.sessions.map((s) => ({ sessionId: String(s.session), mode: s.mode, startedAt: s.startedAt })),
    state: travelStateOf(r, live), returnTravel: { declared: !!r.returnTravel?.declared, closed: !!r.returnTravel?.closedAt, noFurther: !!r.returnTravel?.noFurther, declaredAt: r.returnTravel?.declaredAt ?? null, closedAt: r.returnTravel?.closedAt ?? null },
    status, evidenceVersion: r.evidenceVersion, rev: r.rev,
    allTotals: { distanceKm: all.distanceHundredths / 100, amount: rupees(all.amountPaise) },
    batches: (r.batches ?? []).map((b) => batchView(b, seqOf)),
    totals: { distanceKm: t.distanceHundredths / 100, amount: rupees(odometerAmount), closedJourneys: t.closedJourneys, openJourneys: t.openJourneys, incompleteJourneys: t.incompleteJourneys, provisional: status === 'INCOMPLETE_TRAVEL' },
    rate: { perKm: rupees(ratePaise()) },
    engine: engine ? { amount: rupees(engine.amountPaise), routeKm: engine.routeKm, source: engine.source, versionNo: engine.versionNo } : null,
    // Informational only. Null (never zero) when the engine has no figure for this person or there is no closed journey yet.
    difference: comparable ? rupees(odometerAmount - engine!.amountPaise) : null,
    review: { status: rev.status ?? null, by: rev.by ? (names.get(String(rev.by)) ?? null) : null, role: rev.role ?? null, at: rev.at ?? null, remarks: rev.remarks ?? null, verifiedAmount: rev.verifiedAmountPaise != null ? rupees(rev.verifiedAmountPaise) : null, cutAmount: rev.verifiedAmountPaise != null && odometerAmount > rev.verifiedAmountPaise ? rupees(odometerAmount - rev.verifiedAmountPaise) : null, verifiedEvidenceVersion: rev.verifiedEvidenceVersion ?? null, distance: distanceView((rev as { distance?: DistanceSnap | null }).distance), correction: rev.status === 'CORRECTION_REQUIRED' ? { journeyId: rev.correctionJourney ? String(rev.correctionJourney) : null, side: rev.correctionSide ?? 'BOTH', reason: rev.remarks ?? '' } : null },
    // 2026-12-23: Operations verify -> Operation Head -> CMD (final). stage null = not in the chain (not verified / rejected).
    approval: {
      stage: approvalStageOf(r, status),
      head: r.approval?.headAt ? { by: r.approval.headBy ? (names.get(String(r.approval.headBy)) ?? null) : null, at: r.approval.headAt, remarks: r.approval.headRemarks ?? null } : null,
      cmd: r.approval?.cmdAt ? { by: r.approval.cmdBy ? (names.get(String(r.approval.cmdBy)) ?? null) : null, at: r.approval.cmdAt, remarks: r.approval.cmdRemarks ?? null } : null,
      rejectedStage: status === 'REJECTED' ? (r.approval?.rejectedStage ?? null) : null,
      // 2026-12-24 (Stage E): how the CMD-approved amount is paid (rupees); null before CMD's approval.
      settlement: lastBatch ? batchView(lastBatch, seqOf).settlement : r.approval?.stage === 'APPROVED' && r.approval.payPaise != null ? {
        fromCash: rupees(r.approval.withinPaise ?? 0), fromPendingRelease: rupees(r.approval.adjustPaise ?? 0), pendingReleaseDone: !!r.approval.adjustedAt,
        overflow: rupees(r.approval.payPaise ?? 0), overflowPaidAt: r.approval.paidAt ?? null,
      } : null,
    },
    journeys: js.map((j) => ({ ...journeyView(j), batch: batchOf.get(String(j._id)) ?? null })),
    ...(withHistory ? { history: r.history.map((h) => ({ at: h.at, action: h.action, by: h.by ? (names.get(String(h.by)) ?? null) : null, role: h.role ?? null, journeyId: h.journey ? String(h.journey) : null, reason: h.reason ?? null, evidenceVersion: h.evidenceVersion ?? null, amount: h.amountPaise != null ? rupees(h.amountPaise) : null, fromAmount: (h as { fromPaise?: number }).fromPaise != null ? rupees((h as { fromPaise?: number }).fromPaise!) : null })) } : {}),
  };
}

const push = (action: string, actor: Actor | null, extra: Record<string, unknown> = {}) => ({ at: new Date(), ...(actor ? { by: oid(actor.id), role: actor.role } : {}), action, ...extra });

/** New evidence (or a new journey) invalidates a verification / rejection of older evidence; a correction request is answered by `submitCorrection`. */
async function bumpEvidence(recordId: Types.ObjectId, action: string, actor: Actor | null, journey?: Types.ObjectId) {
  const r = await TravelRecord.findById(recordId).select('review evidenceVersion approval.stage batches._id').lean();
  // 2026-12-24 batches: a CMD-approved claim is locked as a batch; a new journey starts a new claim (only the new journeys).
  // An approved claim without a batch (older data) stays final. A new session alone does not open a new claim.
  const approved = (r as { approval?: { stage?: string | null } } | null)?.approval?.stage === 'APPROVED';
  const batched = ((r as { batches?: unknown[] } | null)?.batches?.length ?? 0) > 0;
  const fresh = approved && batched && !!journey;
  const reopen = fresh || (!approved && (r?.review?.status === 'VERIFIED' || r?.review?.status === 'REJECTED'));
  await TravelRecord.updateOne(
    { _id: recordId },
    { $inc: { evidenceVersion: 1, rev: 1 }, ...(reopen ? { $set: { 'review.status': null, 'approval.stage': null, 'approval.rejectedStage': null }, $unset: { 'review.verifiedAmountPaise': 1, 'review.verifiedEvidenceVersion': 1, 'review.distance': 1, ...(fresh ? { 'approval.headBy': 1, 'approval.headAt': 1, 'approval.headRemarks': 1, 'approval.cmdBy': 1, 'approval.cmdAt': 1, 'approval.cmdRemarks': 1 } : {}) } } : {}), $push: { history: { $each: [push(action, actor, journey ? { journey } : {}), ...(reopen ? [push('REVIEW_REOPENED_BY_NEW_EVIDENCE', null)] : [])], $slice: -300 } } },
  );
}

/* ------------------------------------------------------------------ the person's own state */

async function ownRecord(userId: string, projectId: string) {
  return (await TravelRecord.findOne({ project: oid(projectId), user: oid(userId) }).lean()) as unknown as RecordLean | null;
}

export async function myTravel(actor: Actor, projectId: string) {
  await assertInhouse(actor, projectId);
  return stateOf(actor, projectId);
}

async function stateOf(actor: Actor, projectId: string) {
  const r = await ownRecord(actor.id, projectId);
  const lc = await ProjectLifecycle.findOne({ project: oid(projectId), assignee: oid(actor.id), channel: 'IN_HOUSE' }).select('activeSession sessionState lifecycle').lean();
  const activeAny = (await BikeJourney.findOne({ user: oid(actor.id), status: 'ACTIVE' }).select('project record session kind').lean()) as { project: Types.ObjectId; session?: Types.ObjectId | null } | null;
  const sessionActive = lc?.sessionState === 'IN_PROGRESS' && !!lc.activeSession;
  const currentMode = r && sessionActive ? (r.sessions.find((s) => String(s.session) === String(lc!.activeSession))?.mode ?? null) : null;
  const rec = r ? await presentRecord(r, false) : null;
  const pendingReturn = !!r?.returnTravel?.declared && !r.returnTravel?.closedAt;
  const correction = rec?.review.correction ?? null;
  return {
    projectId, ratePerKm: rupees(ratePaise()), record: rec,
    currentSessionMode: currentMode,
    activeJourney: rec?.journeys.find((j) => j.status === 'ACTIVE') ?? null,
    can: {
      startProjectJourney: sessionActive && !!currentMode && JOURNEY_MODES.includes(currentMode) && !activeAny,
      endProjectJourney: sessionActive && !!currentMode && JOURNEY_END_MODES.includes(currentMode) && !!activeAny && String(activeAny.project) === projectId && !!activeAny.session,
      declareReturn: !!r && isBikeRecord(r, rec?.journeys.length ?? 0) && !r.returnTravel?.declared && !!r.sessions.length,
      startReturnJourney: pendingReturn && !activeAny,
      endReturnJourney: !!activeAny && String(activeAny.project) === projectId && !activeAny.session,
      finishTravel: pendingReturn && !activeAny && !sessionActive,
      correct: !!correction,
    },
    blockedByOtherProject: !!activeAny && String(activeAny.project) !== projectId,
  };
}

/** Pending return travel and requested corrections of this person, across projects (restored after logout / login). */
export async function myPending(actor: Actor) {
  if (actor.role !== 'RECCE_EXECUTIVE') throw AppError.forbidden('Travel records are only for in-house recce logins');
  const rs = (await TravelRecord.find({ user: oid(actor.id), $or: [{ 'returnTravel.declared': true, 'returnTravel.closedAt': null }, { 'review.status': 'CORRECTION_REQUIRED' }] }).select('project').lean()) as { project: Types.ObjectId }[];
  const out = [];
  for (const r of rs) {
    const p = await Project.findOne({ _id: r.project, deletedAt: null }).select('code name').lean();
    if (p) out.push({ project: { id: String(p._id), code: p.code, name: p.name }, ...(await stateOf(actor, String(p._id))) });
  }
  return { items: out };
}

/* ------------------------------------------------------------------ journeys (shared) */

async function nextSeq(recordId: Types.ObjectId) {
  return (await BikeJourney.countDocuments({ record: recordId })) + 1;
}

async function createJourney(actor: Actor, rec: { _id: Types.ObjectId }, projectId: string, session: Types.ObjectId | null, kind: 'PROJECT' | 'RETURN', startKey: string, start: EvidenceDoc, id: Types.ObjectId) {
  // The reading must not be lower than the person's own last closed reading (a different bike is never assumed): flagged for review.
  const flags: string[] = [];
  const last = await BikeJourney.findOne({ user: oid(actor.id), status: 'CLOSED' }).sort({ 'end.capturedAt': -1 }).select('end').lean();
  if (last?.end && start.kmHundredths < last.end.kmHundredths) flags.push('READING_BELOW_PREVIOUS');
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await BikeJourney.create({ _id: id, record: rec._id, project: oid(projectId), user: oid(actor.id), session, kind, seq: await nextSeq(rec._id), status: 'ACTIVE', start, startKey, flags } as never);
    } catch (e) {
      const err = e as { code?: number; keyPattern?: Record<string, unknown> };
      if (err.code !== 11000) throw e;
      const dup = await BikeJourney.findOne({ user: oid(actor.id), startKey }).lean();
      if (dup) return dup; // the same request arrived twice
      if (err.keyPattern?.record && err.keyPattern?.seq) continue; // two journeys raced for the same number
      throw new AppError(409, 'BIKE_JOURNEY_ACTIVE', 'You already have a bike journey in progress. End it first.');
    }
  }
  throw new AppError(409, 'STALE_TRAVEL_RECORD', 'Travel record changed. Try again.');
}

/** Closes one journey with its end evidence (one compare-and-set). Replays with the same key give the same journey. */
async function closeJourney(actor: Actor, j: JourneyLean, endKey: string, end: EvidenceDoc, closedBy: 'PERSON' | 'FORCE_END' = 'PERSON') {
  if ((j as unknown as { endKey?: string }).endKey === endKey) return j;
  if (end.kmHundredths < j.start.kmHundredths) throw new AppError(422, 'ODOMETER_LOWER_THAN_START', 'The ending reading cannot be lower than the starting reading.');
  const distance = end.kmHundredths - j.start.kmHundredths;
  const rate = ratePaise();
  const flags = [...new Set([...(j.flags ?? [])])];
  if (distance === 0) flags.push('ZERO_DISTANCE');
  // The same distance claimed by another journey of this person (another project): flagged, never split or merged.
  const clash = await BikeJourney.exists({ user: oid(actor.id), _id: { $ne: j._id }, status: 'CLOSED', 'start.kmHundredths': { $lt: end.kmHundredths }, 'end.kmHundredths': { $gt: j.start.kmHundredths } });
  if (clash && distance > 0) flags.push('RANGE_OVERLAPS_OTHER_JOURNEY');
  const out = await BikeJourney.findOneAndUpdate(
    { _id: j._id, status: { $in: ['ACTIVE', 'INCOMPLETE'] }, rev: j.rev },
    { $set: { status: 'CLOSED', end, endKey, distanceHundredths: distance, ratePaise: rate, amountPaise: amountOf(distance, rate), flags: [...new Set(flags)], closedBy }, $inc: { rev: 1 } },
    { new: true },
  ).lean();
  if (!out) {
    const again = await BikeJourney.findOne({ _id: j._id }).lean();
    if (again?.endKey === endKey) return again as unknown as JourneyLean;
    throw new AppError(409, 'JOURNEY_ALREADY_CLOSED', 'This bike journey is already closed.');
  }
  await bumpEvidence(j.record, 'JOURNEY_CLOSED', actor, j._id);
  await recordAudit({ actor, action: 'TRAVEL_JOURNEY_CLOSED', entity: 'BikeJourney', entityId: String(j._id), project: j.project, reason: `${distance / 100} km` }).catch(() => undefined);
  return out as unknown as JourneyLean;
}

async function upsertRecord(actor: Actor, projectId: string, mode: TravelMode) {
  for (let i = 0; i < 2; i++) {
    try {
      return (await TravelRecord.findOneAndUpdate(
        { project: oid(projectId), user: oid(actor.id) },
        { $setOnInsert: { project: oid(projectId), user: oid(actor.id), history: [], evidenceVersion: 1 }, $set: { mode } },
        { upsert: true, new: true, setDefaultsOnInsert: true },
      ).lean()) as unknown as RecordLean;
    } catch (e) {
      if ((e as { code?: number }).code !== 11000) throw e;
    }
  }
  throw new AppError(409, 'STALE_TRAVEL_RECORD', 'Travel record changed. Try again.');
}

/* ------------------------------------------------------------------ Start / End with travel */

export async function startWithTravel(actor: Actor, projectId: string, meta: z.infer<typeof startMeta>, files: (UploadedFile & { fieldname: string })[]) {
  await assertInhouse(actor, projectId);
  const bike = BIKE_MODES.includes(meta.mode) || (OPTIONAL_ODOMETER_MODES.includes(meta.mode) && !!meta.odometer);
  if (BIKE_MODES.includes(meta.mode) && !meta.odometer) throw new AppError(422, 'ODOMETER_REQUIRED', 'Starting odometer photo, reading and location are required for bike travel.', [{ path: 'odometer', message: 'Required' }]);
  if (!bike && (meta.odometer || files.length)) throw AppError.badRequest(OPTIONAL_ODOMETER_MODES.includes(meta.mode) ? 'Send the odometer reading together with its photo' : 'Public transport does not use an odometer');
  const existing = await ownRecord(actor.id, projectId);
  // Replay of the same Start: the session already has its travel entry.
  if (existing?.sessions.some((s) => s.startKey === meta.idempotencyKey)) return { lifecycle: await lifecycle.myLifecycle(actor, projectId), travel: await stateOf(actor, projectId) };
  if (bike && (await BikeJourney.exists({ user: oid(actor.id), status: 'ACTIVE' }))) throw new AppError(409, 'BIKE_JOURNEY_ACTIVE', 'You already have a bike journey in progress (maybe in another project). End it first.');
  const project = await projectInfo(projectId);
  const file = bike ? pickOne(files) : null;
  const journeyId = new Types.ObjectId();
  const start = bike ? await buildEvidence(actor, project, journeyId, meta.odometer!, file!, meta.deviceId) : null;
  let view;
  try {
    view = await lifecycle.startProject(actor, projectId, { idempotencyKey: meta.idempotencyKey, gps: meta.gps, ...(meta.deviceId ? { deviceId: meta.deviceId } : {}), ...(meta.trackingConfigVersion ? { trackingConfigVersion: meta.trackingConfigVersion } : {}) });
  } catch (e) {
    if (start) await discardStoredFiles([start.photo]);
    throw e;
  }
  const sid = view.activeSession?.id;
  if (!sid) { if (start) await discardStoredFiles([start.photo]); throw new AppError(409, 'STALE_LIFECYCLE', 'The project could not be started. Try again.'); }
  const session = oid(sid);
  const known = await ownRecord(actor.id, projectId);
  if (known?.sessions.some((s) => String(s.session) === sid)) { // second tap / second phone: this session already has travel
    if (start) await discardStoredFiles([start.photo]);
    return { lifecycle: view, travel: await stateOf(actor, projectId) };
  }
  try {
    const rec = await upsertRecord(actor, projectId, meta.mode);
    await TravelRecord.updateOne({ _id: rec._id, 'sessions.session': { $ne: session } }, { $push: { sessions: { session, mode: meta.mode, startKey: meta.idempotencyKey, startedAt: new Date() }, history: { $each: [push('SESSION_STARTED', actor, { reason: meta.mode })], $slice: -300 } }, $inc: { rev: 1 } });
    if (start) {
      await createJourney(actor, rec, projectId, session, 'PROJECT', meta.idempotencyKey, start, journeyId);
      await bumpEvidence(rec._id, 'JOURNEY_STARTED', actor, journeyId);
    } else if (existing?.review?.status === 'VERIFIED') {
      await bumpEvidence(rec._id, 'SESSION_STARTED_AFTER_VERIFICATION', null);
    }
  } catch (e) {
    if (start) await discardStoredFiles([start.photo]);
    throw e;
  }
  await recordAudit({ actor, action: 'TRAVEL_MODE_SELECTED', entity: 'TravelRecord', entityId: sid, project: projectId, reason: meta.mode }).catch(() => undefined);
  return { lifecycle: view, travel: await stateOf(actor, projectId) };
}

async function activeSessionOf(actor: Actor, projectId: string) {
  const lc = await ProjectLifecycle.findOne({ project: oid(projectId), assignee: oid(actor.id), channel: 'IN_HOUSE' }).select('activeSession sessionState').lean();
  return lc?.sessionState === 'IN_PROGRESS' && lc.activeSession ? (lc.activeSession as Types.ObjectId) : null;
}

export async function endWithTravel(actor: Actor, projectId: string, meta: z.infer<typeof endMeta>, files: (UploadedFile & { fieldname: string })[], kind: 'END' | 'COMPLETE_END') {
  await assertInhouse(actor, projectId);
  const rec = await ownRecord(actor.id, projectId);
  const session = await activeSessionOf(actor, projectId);
  const replayJourney = await BikeJourney.findOne({ user: oid(actor.id), endKey: meta.idempotencyKey }).lean();
  const open = session ? ((await BikeJourney.findOne({ user: oid(actor.id), project: oid(projectId), session, status: 'ACTIVE' }).lean()) as unknown as JourneyLean | null) : null;
  if (replayJourney) { // the same End arrived again: answer with the current state, change nothing
    if (String(replayJourney.project) !== projectId) throw AppError.conflict('This request key was already used for another project');
    return { lifecycle: await lifecycle.myLifecycle(actor, projectId), travel: await stateOf(actor, projectId) };
  }
  // Offline End of a session the server already closed: the lifecycle keeps it as SUPERSEDED evidence and answers the current state.
  if (meta.offline && (!session || String(session) !== meta.offline.sessionId)) {
    const lc = kind === 'END' ? await lifecycle.endProject(actor, projectId, { idempotencyKey: meta.idempotencyKey, offline: meta.offline } as never) : await lifecycle.completeAndEnd(actor, projectId, { idempotencyKey: meta.idempotencyKey, offline: meta.offline } as never);
    return { lifecycle: lc, travel: await stateOf(actor, projectId) };
  }
  if (!session) throw new AppError(409, 'NO_ACTIVE_SESSION', 'There is no active session to end. Start the project first.');
  if (open && !meta.odometer) throw new AppError(422, 'ODOMETER_REQUIRED', 'Ending odometer photo, reading and location are required to end bike travel.', [{ path: 'odometer', message: 'Required' }]);
  if (open && meta.odometer && hundredths(meta.odometer.km) < open.start.kmHundredths) throw new AppError(422, 'ODOMETER_LOWER_THAN_START', 'The ending reading cannot be lower than the starting reading.');
  const project = await projectInfo(projectId);
  const file = open ? pickOne(files) : null;
  if (!open && (meta.odometer || files.length)) throw AppError.badRequest('There is no bike journey to end in this session');
  const end = open ? await buildEvidence(actor, project, open._id, meta.odometer!, file!, meta.deviceId) : null;
  const lcInput = { idempotencyKey: meta.idempotencyKey, ...(meta.gps ? { gps: meta.gps } : {}), ...(meta.locationUnavailable ? { locationUnavailable: meta.locationUnavailable } : {}), ...(meta.deviceId ? { deviceId: meta.deviceId } : {}), ...(meta.offline ? { offline: meta.offline } : {}) };
  let view;
  try {
    view = kind === 'END' ? await lifecycle.endProject(actor, projectId, lcInput as never) : await lifecycle.completeAndEnd(actor, projectId, lcInput as never);
  } catch (e) {
    if (end) await discardStoredFiles([end.photo]);
    throw e;
  }
  try {
    if (open && end) await closeJourney(actor, open, meta.idempotencyKey, end);
  } catch (e) {
    if (end) await discardStoredFiles([end.photo]);
    if ((e as { code?: string }).code !== 'JOURNEY_ALREADY_CLOSED') throw e;
  }
  if (rec && meta.returnTravelPending && (await bikeCapable(rec)) && !rec.returnTravel?.declared) {
    await TravelRecord.updateOne({ _id: rec._id }, { $set: { 'returnTravel.declared': true, 'returnTravel.declaredAt': new Date(), 'returnTravel.closedAt': null, 'returnTravel.noFurther': false }, $inc: { rev: 1 }, $push: { history: { $each: [push('RETURN_TRAVEL_DECLARED', actor)], $slice: -300 } } });
  }
  return { lifecycle: view, travel: await stateOf(actor, projectId) };
}

/** Called by the plain lifecycle End routes: an open bike journey can only be closed with its odometer, never silently. */
export async function assertNoOpenBikeJourney(actor: Actor, projectId: string) {
  if (actor.role !== 'RECCE_EXECUTIVE') return;
  const session = await activeSessionOf(actor, projectId);
  if (session && (await BikeJourney.exists({ user: oid(actor.id), session, status: 'ACTIVE' }))) {
    throw new AppError(409, 'ODOMETER_REQUIRED', 'End the project from the travel screen: the ending odometer photo is needed.');
  }
}
/** Optional rollout switch: with TRAVEL_MODE_REQUIRED=true the plain Start (no travel mode) is refused for in-house logins. */
export async function assertTravelModeOnStart(actor: Actor) {
  if (process.env.TRAVEL_MODE_REQUIRED === 'true' && actor.role === 'RECCE_EXECUTIVE') throw new AppError(409, 'TRAVEL_MODE_REQUIRED', 'Choose how you travel when you start the project.');
}

/** Operations ended the session: an open journey stays financially ineligible (no end evidence is invented). */
export async function onSessionForceEnded(sessionId: string) {
  const open = await BikeJourney.find({ session: oid(sessionId), status: 'ACTIVE' }).select('_id record').lean();
  if (!open.length) return;
  await BikeJourney.updateMany({ _id: { $in: open.map((j) => j._id) } }, { $set: { status: 'INCOMPLETE', closedBy: 'FORCE_END' }, $addToSet: { flags: 'FORCE_ENDED' }, $inc: { rev: 1 } });
  for (const j of open) await bumpEvidence(j.record as Types.ObjectId, 'JOURNEY_INCOMPLETE_FORCE_END', null, j._id as Types.ObjectId);
}

/* ------------------------------------------------------------------ separate bike journeys */

export async function startJourney(actor: Actor, projectId: string, meta: z.infer<typeof journeyStartMeta>, files: (UploadedFile & { fieldname: string })[]) {
  await assertInhouse(actor, projectId);
  const rec = await ownRecord(actor.id, projectId);
  if (!rec) throw new AppError(409, 'TRAVEL_MODE_NOT_BIKE', 'Start the project first.');
  const dup = await BikeJourney.findOne({ user: oid(actor.id), startKey: meta.idempotencyKey }).lean();
  if (dup) { if (String(dup.project) !== projectId) throw AppError.conflict('This request key was already used for another project'); return stateOf(actor, projectId); }
  let session: Types.ObjectId | null = null;
  if (meta.kind === 'PROJECT') {
    session = await activeSessionOf(actor, projectId);
    const mode = session ? rec.sessions.find((s) => String(s.session) === String(session))?.mode : null;
    if (!session || !mode || !JOURNEY_MODES.includes(mode)) throw new AppError(409, 'TRAVEL_MODE_NOT_BOTH', mode === 'PUBLIC_TRANSPORT' || mode === 'WITHOUT_BIKE' ? 'This session was started with Public Transport: bike journeys are not used. End the project and start again with Both to record bike journeys.' : 'A separate bike journey needs an active project started With Bike or with Both (old Bike-only sessions close their journey at End).');
  } else {
    if (!rec.returnTravel?.declared || rec.returnTravel.closedAt) throw new AppError(409, 'RETURN_TRAVEL_NOT_PENDING', 'Return travel is not pending for this project.');
  }
  if (await BikeJourney.exists({ user: oid(actor.id), status: 'ACTIVE' })) throw new AppError(409, 'BIKE_JOURNEY_ACTIVE', 'You already have a bike journey in progress. End it first.');
  const project = await projectInfo(projectId);
  const id = new Types.ObjectId();
  const start = await buildEvidence(actor, project, id, meta.odometer, pickOne(files));
  try {
    await createJourney(actor, rec, projectId, session, meta.kind, meta.idempotencyKey, start, id);
  } catch (e) { await discardStoredFiles([start.photo]); throw e; }
  await bumpEvidence(rec._id, 'JOURNEY_STARTED', actor, id);
  return stateOf(actor, projectId);
}

export async function endJourney(actor: Actor, projectId: string, journeyId: string, meta: z.infer<typeof journeyEndMeta>, files: (UploadedFile & { fieldname: string })[]) {
  await assertInhouse(actor, projectId);
  const j = (await BikeJourney.findOne({ _id: journeyId, project: oid(projectId), user: oid(actor.id) }).lean()) as unknown as (JourneyLean & { endKey?: string }) | null;
  if (!j) throw AppError.notFound('Journey not found');
  if (j.endKey === meta.idempotencyKey) return stateOf(actor, projectId);
  if (j.status !== 'ACTIVE') throw new AppError(409, 'JOURNEY_ALREADY_CLOSED', 'This bike journey is already closed.');
  if (j.kind === 'PROJECT') {
    // The project journey of a session is closed with the session (End) or while the project continues (Both mode only).
    const rec = await ownRecord(actor.id, projectId);
    const mode = rec?.sessions.find((s) => String(s.session) === String(j.session))?.mode;
    if (!mode || !JOURNEY_END_MODES.includes(mode)) throw new AppError(409, 'TRAVEL_MODE_NOT_BOTH', 'In Bike mode the journey is closed when the project ends.');
  }
  if (hundredths(meta.odometer.km) < j.start.kmHundredths) throw new AppError(422, 'ODOMETER_LOWER_THAN_START', 'The ending reading cannot be lower than the starting reading.');
  const project = await projectInfo(projectId);
  const end = await buildEvidence(actor, project, j._id, meta.odometer, pickOne(files));
  try { await closeJourney(actor, j, meta.idempotencyKey, end); } catch (e) { await discardStoredFiles([end.photo]); throw e; }
  return stateOf(actor, projectId);
}

export async function declareReturn(actor: Actor, projectId: string) {
  await assertInhouse(actor, projectId);
  const rec = await ownRecord(actor.id, projectId);
  if (!rec || !(await bikeCapable(rec))) throw new AppError(409, 'TRAVEL_MODE_NOT_BIKE', 'Return bike travel needs at least one bike journey or a start with the bike.');
  if (!rec.returnTravel?.declared) {
    await TravelRecord.updateOne({ _id: rec._id }, { $set: { 'returnTravel.declared': true, 'returnTravel.declaredAt': new Date(), 'returnTravel.closedAt': null, 'returnTravel.noFurther': false }, $inc: { rev: 1 }, $push: { history: { $each: [push('RETURN_TRAVEL_DECLARED', actor)], $slice: -300 } } });
    await bumpEvidence(rec._id, 'RETURN_TRAVEL_PENDING', actor);
  }
  return stateOf(actor, projectId);
}

export async function finishTravel(actor: Actor, projectId: string, body: z.infer<typeof finishBody>) {
  await assertInhouse(actor, projectId);
  const rec = await ownRecord(actor.id, projectId);
  if (!rec?.returnTravel?.declared) throw new AppError(409, 'RETURN_TRAVEL_NOT_PENDING', 'Return travel is not pending for this project.');
  if (rec.returnTravel.closedAt) return stateOf(actor, projectId);
  if (await activeSessionOf(actor, projectId)) throw new AppError(409, 'PROJECT_STILL_ACTIVE', 'Finish travel after the project has ended.');
  if (await BikeJourney.exists({ record: rec._id, status: 'ACTIVE' })) throw new AppError(409, 'BIKE_JOURNEY_ACTIVE', 'End the bike journey first.');
  const returned = await BikeJourney.countDocuments({ record: rec._id, kind: 'RETURN', status: 'CLOSED' });
  if (!returned && !body.noFurtherReturnTravel) throw new AppError(422, 'RETURN_EVIDENCE_OR_NO_FURTHER', 'Record the return bike journey, or confirm that there is no further return bike travel.');
  await TravelRecord.updateOne({ _id: rec._id, 'returnTravel.closedAt': null }, { $set: { 'returnTravel.closedAt': new Date(), 'returnTravel.noFurther': !returned && body.noFurtherReturnTravel }, $inc: { rev: 1 }, $push: { history: { $each: [push(returned ? 'TRAVEL_FINISHED' : 'TRAVEL_FINISHED_NO_RETURN', actor)], $slice: -300 } } });
  await bumpEvidence(rec._id, 'TRAVEL_CLOSED', null);
  return stateOf(actor, projectId);
}

/** Employee answers "Request Correction": replaces one piece of evidence (the old one is kept in the journey history). */
export async function submitCorrection(actor: Actor, projectId: string, journeyId: string, meta: z.infer<typeof correctionMeta>, files: (UploadedFile & { fieldname: string })[]) {
  await assertInhouse(actor, projectId);
  const j = (await BikeJourney.findOne({ _id: journeyId, project: oid(projectId), user: oid(actor.id) }).lean()) as unknown as (JourneyLean & { endKey?: string; startKey: string }) | null;
  if (!j) throw AppError.notFound('Journey not found');
  const rec = await ownRecord(actor.id, projectId);
  if (!rec) throw AppError.notFound('Travel record not found');
  const requested = rec.review?.status === 'CORRECTION_REQUIRED' && String(rec.review.correctionJourney) === journeyId && (rec.review.correctionSide === 'BOTH' || rec.review.correctionSide === meta.side || !rec.review.correctionSide);
  const lateEnd = j.status === 'INCOMPLETE' && meta.side === 'END';
  if (!requested && !lateEnd) throw new AppError(409, 'CORRECTION_NOT_REQUESTED', 'Recce Operations has not asked for a correction of this evidence.');
  if (meta.expectedRev !== rec.rev && !lateEnd) throw new AppError(409, 'STALE_TRAVEL_RECORD', 'The travel record changed. Refresh and try again.');
  const history = rec.history.find((h) => h.action === `CORRECTION_SUBMITTED:${meta.idempotencyKey}`);
  if (history) return stateOf(actor, projectId);
  const project = await projectInfo(projectId);
  const ev = await buildEvidence(actor, project, j._id, meta.odometer, pickOne(files));
  const startH = meta.side === 'START' ? ev.kmHundredths : j.start.kmHundredths;
  const endH = meta.side === 'END' ? ev.kmHundredths : j.end?.kmHundredths ?? null;
  if (endH != null && endH < startH) { await discardStoredFiles([ev.photo]); throw new AppError(422, 'ODOMETER_LOWER_THAN_START', 'The ending reading cannot be lower than the starting reading.'); }
  const distance = endH != null ? endH - startH : null;
  const rate = ratePaise();
  const old = meta.side === 'START' ? j.start : j.end;
  const set: Record<string, unknown> = meta.side === 'START' ? { start: ev } : { end: ev };
  if (distance != null) Object.assign(set, { distanceHundredths: distance, ratePaise: rate, amountPaise: amountOf(distance, rate), status: 'CLOSED', closedBy: j.closedBy ?? 'PERSON', ...(j.status === 'INCOMPLETE' ? { endKey: meta.idempotencyKey } : {}) });
  const won = await BikeJourney.findOneAndUpdate({ _id: j._id, rev: j.rev }, { $set: set, $inc: { rev: 1 }, ...(old ? { $push: { superseded: { side: meta.side, evidence: old, replacedAt: new Date(), evidenceVersion: rec.evidenceVersion } } } : {}) }, { new: true });
  if (!won) { await discardStoredFiles([ev.photo]); throw new AppError(409, 'STALE_TRAVEL_RECORD', 'The journey changed. Refresh and try again.'); }
  await TravelRecord.updateOne({ _id: rec._id }, { $set: { 'review.status': null, 'review.correctionJourney': null, 'review.correctionSide': null }, $inc: { evidenceVersion: 1, rev: 1 }, $push: { history: { $each: [push(`CORRECTION_SUBMITTED:${meta.idempotencyKey}`, actor, { journey: j._id, evidenceVersion: rec.evidenceVersion + 1 })], $slice: -300 } } });
  const pj = await Project.findById(projectId).select('code assignedTo').lean();
  void notify({ recipients: pj?.assignedTo ? [String(pj.assignedTo)] : [], kind: 'ACTIVITY', title: 'Odometer correction submitted', body: `A corrected odometer photo was submitted for ${pj?.code ?? 'the project'}.`, ...(pj ? { project: { _id: pj._id, code: pj.code } } : {}), path: `/recce-tracking?project=${projectId}&tab=petrol-claim`, actorId: actor.id, dedupe: (r) => `travel-correction:${meta.idempotencyKey}:${r}` });
  return stateOf(actor, projectId);
}

/* ------------------------------------------------------------------ files */

async function streamFile(f: StoredFile) {
  if (!f.key || !f.storage) throw AppError.notFound('File not found');
  return { stream: await getStorageFor(f.storage as StorageType).stream(f.key), mimeType: f.mimeType ?? 'application/octet-stream', size: f.size ?? undefined, name: f.name ?? 'photo' };
}
async function findFile(recordId: Types.ObjectId, fileId: string) {
  for (const j of (await BikeJourney.find({ record: recordId }).lean()) as unknown as JourneyLean[]) {
    const all = [j.start, j.end, ...(j.superseded ?? []).map((s) => s.evidence)].filter(Boolean) as EvidenceDoc[];
    const hit = all.find((e) => String(e.photo.fileId) === fileId);
    if (hit) return hit.photo;
  }
  throw AppError.notFound('File not found');
}
export async function myFile(actor: Actor, projectId: string, fileId: string) {
  await assertInhouse(actor, projectId);
  const rec = await ownRecord(actor.id, projectId);
  if (!rec) throw AppError.notFound('File not found');
  return streamFile(await findFile(rec._id, fileId));
}

/* ------------------------------------------------------------------ Recce Operations (web) */

export async function reviewList(actor: Actor, q: z.infer<typeof reviewQuery>) {
  await assertViewer(actor, q.projectId);
  const filter: Record<string, unknown> = { project: oid(q.projectId) };
  if (q.userId) filter.user = oid(q.userId);
  const recs = (await TravelRecord.find(filter).lean()) as unknown as RecordLean[];
  let rows = await Promise.all(recs.map((r) => presentRecord(r, false)));
  if (q.mode) rows = rows.filter((r) => r.mode === q.mode || r.sessions.some((s) => s.mode === q.mode));
  if (q.status) rows = rows.filter((r) => r.status === q.status);
  if (q.stage) rows = rows.filter((r) => r.approval.stage === q.stage);
  // 2026-12-24: the Operation Head sees claims Operations verified (and later steps); CMD only those the Head approved.
  const ap = REVIEW_ROLES.includes(actor.role) ? null : approverStage(actor);
  if (ap) rows = rows.filter((r) => ap === 'HEAD'
    ? !!r.approval.stage || r.approval.rejectedStage === 'HEAD' || r.approval.rejectedStage === 'CMD'
    : r.approval.stage === 'CMD' || r.approval.stage === 'APPROVED' || r.approval.rejectedStage === 'CMD');
  if (q.from || q.to) {
    const lo = q.from ? new Date(`${q.from}T00:00:00+05:30`).getTime() : -Infinity;
    const hi = q.to ? new Date(`${q.to}T23:59:59.999+05:30`).getTime() : Infinity;
    rows = rows.filter((r) => r.journeys.some((j) => j.start && new Date(j.start.capturedAt).getTime() <= hi && new Date((j.end ?? j.start).capturedAt).getTime() >= lo) || r.sessions.some((s) => new Date(s.startedAt).getTime() >= lo && new Date(s.startedAt).getTime() <= hi));
  }
  const bike = rows.filter((r) => r.status !== 'NOT_APPLICABLE');
  const engineRows = bike.filter((r) => r.engine);
  const comparable = bike.filter((r) => r.difference != null);
  const count = (s: string) => rows.filter((r) => r.status === s).length;
  const sum = (xs: number[]) => Math.round(xs.reduce((a, b) => a + b, 0) * 100) / 100;
  return {
    projectId: q.projectId, ratePerKm: rupees(ratePaise()),
    summary: {
      // Engine figure is the engine's own per-person plan line; `engineUnavailable` counts people without one (never shown as zero).
      engineAmount: engineRows.length ? sum(engineRows.map((r) => r.engine!.amount)) : null, engineUnavailable: bike.length - engineRows.length,
      odometerDistanceKm: sum(bike.map((r) => r.allTotals.distanceKm)), odometerAmount: sum(bike.map((r) => r.allTotals.amount)),
      difference: comparable.length ? sum(comparable.map((r) => r.difference!)) : null, comparableEmployees: comparable.length,
      // 2026-12-23: the approval chain (verified amount when sent): waiting Operation Head, waiting CMD, CMD approved.
      approval: Object.fromEntries((['HEAD', 'CMD', 'APPROVED'] as const).map((st) => { const xs = rows.filter((r) => r.approval.stage === st); return [st, { count: xs.length, amount: sum(xs.map((r) => r.review.verifiedAmount ?? r.totals.amount)) }]; })) as Record<'HEAD' | 'CMD' | 'APPROVED', { count: number; amount: number }>,
      // 2026-12-24 (Stage E): CMD-approved petrol: paid from the allocation (cash held + pending release) / overflow waiting release / paid.
      // 2026-12-24 batches: every approved batch counts (a person may have a new claim after an approved one).
      settlement: (() => { const bs = rows.flatMap((r) => r.batches.length ? r.batches.map((b) => b.settlement) : r.approval.settlement ? [r.approval.settlement] : []); return { fromAllocation: sum(bs.map((x) => x.fromCash + x.fromPendingRelease)), overflowWaiting: sum(bs.map((x) => (x.overflowPaidAt ? 0 : x.overflow))), overflowPaid: sum(bs.map((x) => (x.overflowPaidAt ? x.overflow : 0))) }; })(),
      counts: { pendingVerification: count('PENDING_VERIFICATION'), verified: count('VERIFIED'), correctionRequired: count('CORRECTION_REQUIRED'), rejected: count('REJECTED'), incompleteTravel: count('INCOMPLETE_TRAVEL') },
    },
    rows,
  };
}

async function reviewerRecord(actor: Actor, recordId: string, viewOnly = false) {
  const r = (await TravelRecord.findById(recordId).lean()) as unknown as RecordLean | null;
  if (!r) throw AppError.notFound('Travel record not found');
  await (viewOnly ? assertViewer : assertReviewer)(actor, String(r.project));
  return r;
}
export async function reviewDetail(actor: Actor, recordId: string) {
  const r = await reviewerRecord(actor, recordId, true);
  // Phase 9 (additive): live GPS distance figures next to the odometer distance (cross-verification only; never money).
  return { ...(await presentRecord(r, true)), gpsDistance: await gpsDistanceSnapshot(r) };
}
type DistanceSnap = { odometerHundredths: number; approvedHundredths: number; reason: string | null; gps: Record<string, unknown>; at: Date };
function distanceView(d: DistanceSnap | null | undefined) {
  if (!d) return null;
  return { odometerKm: d.odometerHundredths / 100, approvedKm: d.approvedHundredths / 100, reason: d.reason, gps: d.gps, at: d.at };
}
export async function reviewFile(actor: Actor, recordId: string, fileId: string) {
  const r = await reviewerRecord(actor, recordId, true);
  return streamFile(await findFile(r._id, fileId));
}

/** GPS distance figures of every session of this record (raw GPS, Ops-approved incl. reviewed gaps, unverified gaps). Read only. */
async function gpsDistanceSnapshot(r: RecordLean) {
  const ids = (r.sessions ?? []).map((x) => x.session);
  const sessions = await ProjectWorkSession.find({ _id: { $in: ids } }).select('project assignee startedAt endedAt trackingConfigVersion deviceId tracking.boundDeviceId').lean();
  let rawGpsM = 0, opsApprovedM = 0, unverifiedGapM = 0, unresolvedGaps = 0, roadMatchedM = 0, roadMatchedSessions = 0;
  for (const s of sessions) {
    const e = await sessionEvidence(s as never);
    rawGpsM += e.distances.rawGpsM; opsApprovedM += e.distances.opsApprovedM; unverifiedGapM += e.distances.unverifiedGapM; unresolvedGaps += e.counts.unresolved;
    if (e.distances.roadMatchedM != null) { roadMatchedM += e.distances.roadMatchedM; roadMatchedSessions++; }
  }
  return { distanceVersion: DISTANCE_VERSION, sessions: sessions.length, rawGpsM, opsApprovedM, unverifiedGapM, unresolvedGaps, roadMatchedM: roadMatchedSessions ? roadMatchedM : null, roadMatchedSessions };
}

async function decide(actor: Actor, recordId: string, expectedRev: number, to: 'VERIFIED' | 'CORRECTION_REQUIRED' | 'REJECTED', opts: { remarks?: string | undefined; journeyId?: string; side?: string; amount?: number | undefined; reason?: string | undefined; approvedDistanceKm?: number | undefined; distanceReason?: string | undefined }) {
  const r = await reviewerRecord(actor, recordId);
  const live = await activeSessionIds(r);
  const js = (await BikeJourney.find({ record: r._id }).lean()) as unknown as JourneyLean[];
  const status = claimStatusOf(r, js, live);
  if (status === 'NOT_APPLICABLE') throw new AppError(409, 'TRAVEL_NOT_APPLICABLE', 'There is no bike travel to verify for this person.');
  // A repeated click (same decision on the same evidence) answers with the current state: nothing is written twice.
  if (to === 'VERIFIED' && status === 'VERIFIED') return presentRecord(r, true);
  if (r.rev !== expectedRev) throw new AppError(409, 'STALE_TRAVEL_RECORD', 'The travel record changed. Refresh and try again.');
  if (to === 'VERIFIED' && status !== 'PENDING_VERIFICATION') throw new AppError(409, 'TRAVEL_NOT_READY', 'Verification is possible only after the project and all bike journeys (and any return travel) are finished.');
  if (to !== 'VERIFIED' && status === 'VERIFIED') throw new AppError(409, 'TRAVEL_ALREADY_VERIFIED', 'This evidence is already verified.');
  const t = totalsOf(currentJourneys(r, js));
  // 2026-12-24 part approval: Operations may verify a lower amount (reason required); the rest is rejected.
  const cut = to === 'VERIFIED' ? petrolCut(actor, 'OPS', t.amountPaise, t.amountPaise, opts.amount, opts.reason ?? opts.remarks) : { paise: t.amountPaise, entry: null };
  const engine = to === 'VERIFIED' ? await engineFor(String(r.project), String(r.user)) : null;
  const set: Record<string, unknown> = { 'review.status': to, 'review.by': oid(actor.id), 'review.role': actor.role, 'review.at': new Date(), 'review.remarks': opts.remarks ?? null };
  // 2026-12-23: Verify sends the claim to the Operation Head; a rejection / correction takes it out of the chain.
  Object.assign(set, to === 'VERIFIED' ? { approval: { stage: 'HEAD', rejectedStage: null } } : { 'approval.stage': null, 'approval.rejectedStage': null });
  if (to === 'VERIFIED') {
    // Phase 9: odometer distance, GPS distances and the Ops-approved distance stay separate figures (calculation snapshot, versioned).
    const odo = t.distanceHundredths;
    const approved = opts.approvedDistanceKm != null ? Math.round(opts.approvedDistanceKm * 100) : odo;
    if (approved !== odo && !opts.distanceReason) throw new AppError(422, 'DISTANCE_REASON_REQUIRED', 'Give a reason when the approved distance differs from the odometer distance.', [{ path: 'distanceReason', message: 'Required' }]);
    set['review.distance'] = { odometerHundredths: odo, approvedHundredths: approved, reason: opts.distanceReason ?? null, gps: await gpsDistanceSnapshot(r), at: new Date() };
  }
  if (to === 'VERIFIED') Object.assign(set, { 'review.verifiedEvidenceVersion': r.evidenceVersion, 'review.verifiedAmountPaise': cut.paise, 'review.engineSnapshot': engine ? { amountPaise: engine.amountPaise, source: engine.source, versionNo: engine.versionNo } : null, 'review.correctionJourney': null, 'review.correctionSide': null });
  if (to === 'CORRECTION_REQUIRED') Object.assign(set, { 'review.correctionJourney': oid(opts.journeyId!), 'review.correctionSide': opts.side ?? 'BOTH' });
  const action = to === 'VERIFIED' ? 'EVIDENCE_VERIFIED' : to === 'REJECTED' ? 'EVIDENCE_REJECTED' : 'CORRECTION_REQUESTED';
  const won = await TravelRecord.findOneAndUpdate({ _id: r._id, rev: expectedRev }, { $set: set, $inc: { rev: 1 }, $push: { history: { $each: [...(cut.entry ? [cut.entry] : []), push(action, actor, { ...(opts.journeyId ? { journey: oid(opts.journeyId) } : {}), ...(opts.remarks ? { reason: opts.remarks } : {}), evidenceVersion: r.evidenceVersion, ...(to === 'VERIFIED' ? { amountPaise: cut.paise } : {}) })], $slice: -300 } } }, { new: true }).lean();
  if (!won) throw new AppError(409, 'STALE_TRAVEL_RECORD', 'Another reviewer already acted on this record. Refresh.');
  await recordAudit({ actor, action: `TRAVEL_${action}`, entity: 'TravelRecord', entityId: String(r._id), project: r.project, ...(opts.remarks ? { reason: opts.remarks } : {}) }).catch(() => undefined);
  const pj = await Project.findById(r.project).select('code').lean();
  const text = to === 'VERIFIED' ? (cut.entry ? `Your odometer evidence was verified: ₹${rupees(cut.paise)} of ₹${rupees(t.amountPaise)} approved (₹${rupees(t.amountPaise - cut.paise)} rejected). ${opts.reason ?? opts.remarks ?? ''}` : 'Your odometer evidence was verified.') : to === 'REJECTED' ? `Your odometer evidence was rejected. ${opts.remarks ?? ''}` : `Odometer correction requested. ${opts.remarks ?? ''}`;
  void notify({ recipients: [String(r.user)], kind: 'ACTIVITY', title: to === 'VERIFIED' ? 'Travel evidence verified' : to === 'REJECTED' ? 'Travel evidence rejected' : 'Odometer correction requested', body: `${pj?.code ?? 'Project'}: ${text}`.trim(), ...(pj ? { project: { _id: pj._id, code: pj.code } } : {}), actorId: actor.id, dedupe: (u) => `travel-${to}:${String(r._id)}:${r.rev}:${u}` });
  if (to === 'VERIFIED') void notifyApprovers('HEAD', r, cut.paise, actor, pj);
  return presentRecord(won as unknown as RecordLean, true);
}

/** 2026-12-24: tells the Operation Head (after Operations verify) / CMD (after the Head approves) that a petrol claim waits for them. */
async function notifyApprovers(stage: 'HEAD' | 'CMD', r: RecordLean, amountPaise: number, actor: Actor, pj?: { _id: unknown; code?: string | null } | null) {
  const p = pj ?? (await Project.findById(r.project).select('code').lean());
  const [to, person] = await Promise.all([
    User.find({ role: stage === 'HEAD' ? 'OPERATION_HEAD' : 'CMD', isActive: true, deletedAt: null }).select('_id').lean(),
    User.findById(r.user).select('name').lean(),
  ]);
  if (!to.length) return;
  void notify({
    recipients: to.map((u) => String(u._id)), kind: 'COST_APPROVAL', title: stage === 'HEAD' ? 'Petrol claim to approve' : 'Petrol claim for final approval',
    body: `${person?.name ?? 'In-house person'}: petrol claim ₹${rupees(amountPaise)} on ${p?.code ?? 'a project'} is waiting for your approval.`,
    ...(p ? { project: { _id: p._id as never, code: String(p.code ?? '') } } : {}), path: `${stage === 'HEAD' ? '/operation-head' : '/cmd'}/recce-bills/${String(r.project)}`, actorId: actor.id,
    dedupe: (u) => `petrol-${stage}:${String(r._id)}:${r.evidenceVersion}:${u}`,
  });
}

export const verifyEvidence = (actor: Actor, id: string, b: z.infer<typeof reviewBody>) => decide(actor, id, b.expectedRev, 'VERIFIED', { remarks: b.remarks, amount: b.amount, reason: b.reason, approvedDistanceKm: b.approvedDistanceKm, distanceReason: b.distanceReason });
export const rejectEvidence = (actor: Actor, id: string, b: z.infer<typeof reasonBody>) => decide(actor, id, b.expectedRev, 'REJECTED', { remarks: b.reason });
export async function requestCorrection(actor: Actor, id: string, b: z.infer<typeof correctionRequestBody>) {
  const r = await reviewerRecord(actor, id);
  if (!(await BikeJourney.exists({ _id: b.journeyId, record: r._id }))) throw AppError.notFound('Journey not found in this travel record');
  return decide(actor, id, b.expectedRev, 'CORRECTION_REQUIRED', { remarks: b.reason, journeyId: b.journeyId, side: b.side });
}

/* ------------------------------------------------------------------ Operation Head / CMD approval (2026-12-23) */

export const approverApproveBody = z.object({ expectedRev: z.number().int().min(0), remarks: z.string().trim().max(500).optional(), amount: petrolAmount.optional(), reason: z.string().trim().max(500).optional() }).strict();

/**
 * Operation Head / CMD decision on a petrol claim Operations verified. HEAD approves -> waiting CMD; CMD approves -> APPROVED
 * (final). A rejection at either stage rejects the claim (review REJECTED, rejectedStage kept) and tells the person.
 */
async function approverDecide(actor: Actor, recordId: string, expectedRev: number, to: 'APPROVE' | 'REJECT', remarks?: string, change?: { amount?: number | undefined; reason?: string | undefined }) {
  const stage = approverStage(actor);
  if (!stage) throw AppError.forbidden();
  const r = (await TravelRecord.findById(recordId).lean()) as unknown as RecordLean | null;
  if (!r) throw AppError.notFound('Travel record not found');
  const live = await activeSessionIds(r);
  const js = (await BikeJourney.find({ record: r._id }).lean()) as unknown as JourneyLean[];
  const status = claimStatusOf(r, js, live);
  const cur = currentJourneys(r, js);
  const at = approvalStageOf(r, status);
  // A repeated click after the same decision answers with the current state.
  if (to === 'APPROVE' && ((stage === 'HEAD' && (at === 'CMD' || at === 'APPROVED')) || (stage === 'CMD' && at === 'APPROVED'))) return presentRecord(r, true);
  if (at !== stage) throw new AppError(409, 'PETROL_NOT_AT_STAGE', stage === 'HEAD' ? 'This petrol claim is not waiting for the Operation Head.' : 'This petrol claim is not waiting for CMD.');
  if (r.rev !== expectedRev) throw new AppError(409, 'STALE_TRAVEL_RECORD', 'The travel record changed. Refresh and try again.');
  const now = new Date();
  const who = stage === 'HEAD' ? 'head' : 'cmd';
  const set: Record<string, unknown> = to === 'APPROVE'
    ? { 'approval.stage': stage === 'HEAD' ? 'CMD' : 'APPROVED', [`approval.${who}By`]: oid(actor.id), [`approval.${who}At`]: now, [`approval.${who}Remarks`]: remarks ?? null }
    : { 'review.status': 'REJECTED', 'review.by': oid(actor.id), 'review.role': actor.role, 'review.at': now, 'review.remarks': remarks ?? null, 'approval.stage': null, 'approval.rejectedStage': stage };
  const action = `${stage}_${to === 'APPROVE' ? 'APPROVED' : 'REJECTED'}`;
  // 2026-12-24 part approval: the Head / CMD may change the amount (up to the odometer amount, reason required).
  const cut = to === 'APPROVE' ? petrolCut(actor, stage, totalsOf(cur).amountPaise, r.review?.verifiedAmountPaise ?? totalsOf(cur).amountPaise, change?.amount, change?.reason ?? remarks) : { paise: r.review?.verifiedAmountPaise ?? totalsOf(cur).amountPaise, entry: null };
  if (cut.entry) set['review.verifiedAmountPaise'] = cut.paise;
  const amountPaise = cut.paise;
  // 2026-12-24 (Stage E): CMD's final approval pays the petrol like a bill: first the cash the person holds (settled now), then the
  // pending release (paid back with it), the rest above the allocation is petrol overflow (CMD releases it, then it is paid).
  let split = { within: 0, adjust: 0, pay: 0 };
  let parts: unknown[] = [];
  if (to === 'APPROVE' && stage === 'CMD' && amountPaise > 0) {
    split = splitOf(amountPaise, await moneyStateOf(String(r.user), String(r.project)));
    parts = split.within > 0 ? await settleFromBill({ userId: String(r.user), projectId: String(r.project), paise: split.within, ref: `PETROL-${String(r._id)}-v${r.evidenceVersion}`, actor }) : [];
  }
  // 2026-12-24 batches: CMD's final approval locks the journeys of this claim as one batch with how it is paid.
  const batch = to === 'APPROVE' && stage === 'CMD' ? {
    no: (r.batches?.length ?? 0) + 1, journeys: cur.filter((j) => j.status === 'CLOSED').map((j) => j._id), evidenceVersion: r.evidenceVersion,
    claimedPaise: totalsOf(cur).amountPaise, approvedPaise: amountPaise, headBy: r.approval?.headBy, headAt: r.approval?.headAt, cmdBy: oid(actor.id), cmdAt: now,
    withinPaise: split.within, adjustPaise: split.adjust, adjustDonePaise: 0, adjustedAt: null, payPaise: split.pay, paidAt: null, settlement: parts,
  } : null;
  const won = await TravelRecord.findOneAndUpdate({ _id: r._id, rev: expectedRev }, { $set: set, $inc: { rev: 1 }, $push: { ...(batch ? { batches: batch } : {}), history: { $each: [...(cut.entry ? [cut.entry] : []), push(action, actor, { ...(remarks ? { reason: remarks } : {}), evidenceVersion: r.evidenceVersion, amountPaise })], $slice: -300 } } }, { new: true }).lean();
  if (!won) {
    if (parts.length) console.error('petrol settled but the record changed meanwhile', { record: String(r._id), within: split.within });
    throw new AppError(409, 'STALE_TRAVEL_RECORD', 'Someone already acted on this petrol claim. Refresh.');
  }
  await recordAudit({ actor, action: `PETROL_${action}`, entity: 'TravelRecord', entityId: String(r._id), project: r.project, ...(remarks ? { reason: remarks } : {}) }).catch(() => undefined);
  if (to === 'APPROVE' && stage === 'HEAD') void notifyApprovers('CMD', r, amountPaise, actor);
  if (to === 'REJECT' || stage === 'CMD') {
    const pj = await Project.findById(r.project).select('code').lean();
    const who2 = stage === 'HEAD' ? 'the Operation Head' : 'CMD';
    void notify({ recipients: [String(r.user)], kind: 'ACTIVITY', title: to === 'REJECT' ? 'Petrol claim rejected' : 'Petrol claim approved', body: `${pj?.code ?? 'Project'}: your petrol claim (₹${rupees(amountPaise)}) was ${to === 'REJECT' ? `rejected by ${who2}. ${remarks ?? ''}` : 'approved by CMD.'}`.trim(), ...(pj ? { project: { _id: pj._id, code: pj.code } } : {}), actorId: actor.id, dedupe: (u) => `petrol-${action}:${String(r._id)}:${r.rev}:${u}` });
  }
  return presentRecord(won as unknown as RecordLean, true);
}

export const approverApprove = (actor: Actor, id: string, b: z.infer<typeof approverApproveBody>) => approverDecide(actor, id, b.expectedRev, 'APPROVE', b.remarks, { amount: b.amount, reason: b.reason });
export const approverReject = (actor: Actor, id: string, b: z.infer<typeof reasonBody>) => approverDecide(actor, id, b.expectedRev, 'REJECT', b.reason);

/**
 * 2026-12-24: projects with petrol claims waiting for this approver (Head: verified by Operations; CMD: approved by the Head),
 * for the Head / CMD Recce Bills page: count, amount and the people per project.
 */
export async function approverPetrolProjects(actor: Actor) {
  const stage = approverStage(actor);
  if (!stage) throw AppError.forbidden();
  const recs = (await TravelRecord.find({ 'review.status': 'VERIFIED', ...(stage === 'CMD' ? { 'approval.stage': 'CMD' } : { 'approval.stage': { $in: ['HEAD', null] } }) }).lean()) as unknown as RecordLean[];
  const rows = (await Promise.all(recs.map((r) => presentRecord(r, false)))).filter((r) => r.approval.stage === stage);
  const by = new Map<string, { count: number; amount: number; people: string[] }>();
  for (const r of rows) {
    const x = by.get(r.projectId) ?? { count: 0, amount: 0, people: [] };
    x.count += 1; x.amount += r.review.verifiedAmount ?? r.totals.amount;
    if (r.employee.name && !x.people.includes(r.employee.name)) x.people.push(r.employee.name);
    by.set(r.projectId, x);
  }
  const projects = await Project.find({ _id: { $in: [...by.keys()].map(oid) } }).select('code name client clientDetails').lean();
  return Promise.all(projects.map(async (p) => {
    const x = by.get(String(p._id))!;
    return { projectId: String(p._id), code: p.code, name: p.name, client: (await clientNameOf(p as never)) ?? null, count: x.count, amount: Math.round(x.amount * 100) / 100, people: x.people };
  }));
}
