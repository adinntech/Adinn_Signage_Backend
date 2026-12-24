import { Schema, model } from 'mongoose';

/**
 * Application metadata of road-route generation (Phase 2). NEVER holds Google Maps Platform content: no polyline, no route geometry, no
 * road distance, no coordinates. Only our own identifiers, times, counts, status and a failure code.
 *
 * Two kinds of record:
 *  - VIEW: one authorised route retrieval (an office screen asked for a fresh road route). PENDING is written before the road service is
 *    called; COMPLETED / FAILED after its answer. The geometry goes to that screen only and is never kept.
 *  - BATCH / SESSION_END: an outstanding segment of a session = new trusted readings since the previous batch (`fromAt`, `toAt`]. It stays
 *    PENDING until a VIEW build covers it (then it takes that build's outcome). Nothing calls the road service for a batch on its own:
 *    geometry nobody looks at would be paid for and thrown away.
 */
export const ROUTE_REQUEST_STATUSES = ['PENDING', 'COMPLETED', 'FAILED'] as const;
/**
 * Processing state of a BATCH / SESSION_END record (Phase 3c). Metadata only: READY = the batch was prepared (trusted readings counted,
 * event-id range and request estimate recorded) and can be drawn when an authorised screen asks for a fresh road route. It never means
 * that road geometry exists or was stored. FINALIZED = READY and its session has ended. `status` above stays the geometry outcome.
 */
export const ROUTE_JOB_STATUSES = ['PENDING', 'PROCESSING', 'READY', 'RETRY_PENDING', 'FAILED', 'FINALIZED'] as const;
export type RouteJobStatus = (typeof ROUTE_JOB_STATUSES)[number];
export const ROUTE_REQUEST_TRIGGERS = ['VIEW', 'BATCH', 'SESSION_END'] as const;
export type RouteRequestStatus = (typeof ROUTE_REQUEST_STATUSES)[number];
export type RouteRequestTrigger = (typeof ROUTE_REQUEST_TRIGGERS)[number];

const roadRouteRequestSchema = new Schema(
  {
    /** Deterministic for batches (`rb_<session>_<fromAt ms>`, so two concurrent ingests create one record); unique per VIEW build. */
    requestId: { type: String, required: true, unique: true },
    project: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
    session: { type: Schema.Types.ObjectId, ref: 'ProjectWorkSession', required: true },
    person: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    trigger: { type: String, enum: ROUTE_REQUEST_TRIGGERS, required: true },
    /** 'ALL' or an Asia/Kolkata day 'YYYY-MM-DD' (END-point rule, same as the route view). */
    scope: { type: String, default: 'ALL' },
    status: { type: String, enum: ROUTE_REQUEST_STATUSES, default: 'PENDING' },
    /** Capture-time range of the readings covered (our own timestamps, no coordinates). */
    fromAt: { type: Date, default: null },
    toAt: { type: Date, default: null },
    inputPoints: { type: Number, default: 0 },
    windows: { type: Number, default: 0 },
    /** Road-service calls sent by this build (retries included) and how many of them were retries. */
    requests: { type: Number, default: 0 },
    retryCount: { type: Number, default: 0 },
    roadSegments: { type: Number, default: 0 },
    pendingSegments: { type: Number, default: 0 },
    failedSegments: { type: Number, default: 0 },
    /** A code only (QUOTA_EXCEEDED, TIMEOUT, NETWORK, SERVICE_UNAVAILABLE, SERVICE_REJECTED, DAILY_BUDGET_REACHED, SERVICE_FAILED, INTERRUPTED). */
    failureReason: { type: String, default: null },
    /** BATCH opened by readings that arrived after their range was already batched (offline upload). */
    late: { type: Boolean, default: false },
    /** BATCH / SESSION_END: the VIEW build that settled it. */
    resolvedBy: { type: String, default: null },
    createdAt: { type: Date, default: Date.now },
    completedAt: { type: Date, default: null },
    transitions: { type: [{ _id: false, at: Date, status: String }], default: [] },
    /** BATCH / SESSION_END only: route-job processing metadata (no coordinates, no Google content). */
    job: {
      type: new Schema(
        {
          status: { type: String, enum: ROUTE_JOB_STATUSES, default: 'PENDING' },
          attempts: { type: Number, default: 0 },
          nextRetryAt: { type: Date, default: null },
          claimedBy: { type: String, default: null },
          claimedAt: { type: Date, default: null },
          processedAt: { type: Date, default: null },
          batchSequence: { type: Number, default: null },
          deviceId: { type: String, default: null },
          firstEventId: { type: String, default: null },
          lastEventId: { type: String, default: null },
          pointCount: { type: Number, default: null },
          /** Road-service requests an authorised view of this batch would need (<= 25 points per request). An estimate, not a call. */
          estimatedRequests: { type: Number, default: null },
          lastRequestAt: { type: Date, default: null },
          failureCode: { type: String, default: null },
          failureReason: { type: String, default: null },
          finalizedAt: { type: Date, default: null },
          /** Job version: +1 on every job transition (create, claim, settle, finalize). Screens drop an event whose seq is not newer. */
          seq: { type: Number, default: 0 },
        },
        { _id: false },
      ),
      default: undefined,
    },
  },
  { timestamps: false },
);
roadRouteRequestSchema.index({ session: 1, createdAt: -1 });
roadRouteRequestSchema.index({ session: 1, trigger: 1, toAt: -1 });
roadRouteRequestSchema.index({ project: 1 });
roadRouteRequestSchema.index({ 'job.status': 1, 'job.nextRetryAt': 1, createdAt: 1 });
// Diagnostics only: removed after 90 days (the GPS readings themselves are untouched by this).
roadRouteRequestSchema.index({ createdAt: 1 }, { expireAfterSeconds: 90 * 24 * 3600 });
export const RoadRouteRequest = model('RoadRouteRequest', roadRouteRequestSchema);

/**
 * Shared daily budget of road-service requests: ONE document per UTC day, incremented atomically (`$inc` guarded by `requests < budget`).
 * Survives restarts and is shared by every API instance. Counter only: no geometry, no coordinates, no person.
 */
const roadRouteBudgetSchema = new Schema(
  {
    /** UTC day 'YYYY-MM-DD' (tests may add a suffix so each test starts from zero; production never does). */
    day: { type: String, required: true, unique: true },
    requests: { type: Number, default: 0 },
    createdAt: { type: Date, default: Date.now },
  },
  { timestamps: false },
);
roadRouteBudgetSchema.index({ createdAt: 1 }, { expireAfterSeconds: 45 * 24 * 3600 });
export const RoadRouteBudget = model('RoadRouteBudget', roadRouteBudgetSchema);
