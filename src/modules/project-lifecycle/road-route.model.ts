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
  },
  { timestamps: false },
);
roadRouteRequestSchema.index({ session: 1, createdAt: -1 });
roadRouteRequestSchema.index({ session: 1, trigger: 1, toAt: -1 });
roadRouteRequestSchema.index({ project: 1 });
// Diagnostics only: removed after 90 days (the GPS readings themselves are untouched by this).
roadRouteRequestSchema.index({ createdAt: 1 }, { expireAfterSeconds: 90 * 24 * 3600 });
export const RoadRouteRequest = model('RoadRouteRequest', roadRouteRequestSchema);
