import { Schema, model } from 'mongoose';

/**
 * Outcome of ONE recorded pair of a session after an explicit "Load Road Route" (progressive road route). Metadata only: NO road geometry,
 * NO road distance, NO coordinates (the endpoints are kept only as a one-way hash so a changed pair is recognised).
 *
 *  - `segmentId` = `<session>:<from ms>:<to ms>` (the pair's recorded times).
 *  - `endpointHash` = sha1 of the two recorded endpoints (6 decimals). A late offline point or a moved stay centre gives another hash: the
 *    old outcome is then ignored, never applied to the changed pair.
 *  - `builtAt` = when the build that wrote it STARTED. A write only replaces an outcome written by an older build, so a slow, older
 *    response can never overwrite a newer one.
 *  - A pair whose outcome is a permanent UNCERTAIN reason for the same endpoints is not sent to the road service again.
 */
export const ROUTE_CLASSES = ['ROAD_ALIGNED', 'SUGGESTED', 'UNCERTAIN', 'NOT_LOADED'] as const;
export type RouteClass = (typeof ROUTE_CLASSES)[number];

const roadSegmentOutcomeSchema = new Schema(
  {
    segmentId: { type: String, required: true, unique: true },
    project: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
    session: { type: Schema.Types.ObjectId, ref: 'ProjectWorkSession', required: true },
    fromAt: { type: Date, required: true },
    toAt: { type: Date, required: true },
    endpointHash: { type: String, required: true },
    routeClass: { type: String, enum: ROUTE_CLASSES, required: true },
    /** DENSE (<= sparse limits) or SPARSE. */
    support: { type: String, enum: ['DENSE', 'SPARSE'], default: null },
    /** Snap confidence of the provider answer (HIGH / ACCEPTABLE / LOW / REJECTED) or null when nothing was answered. */
    confidence: { type: String, default: null },
    /** A code only (POOR_ACCURACY, SNAP_LOW, DETOUR_TOO_LONG, NO_ROAD_FOUND, SNAP_TOO_FAR, IMPLAUSIBLE, INVALID_GEOMETRY, SERVICE_FAILED ...). */
    reason: { type: String, default: null },
    attempts: { type: Number, default: 0 },
    builtAt: { type: Date, required: true },
    requestId: { type: String, default: null },
    updatedAt: { type: Date, default: Date.now },
  },
  { timestamps: false },
);
roadSegmentOutcomeSchema.index({ session: 1, toAt: 1 });
roadSegmentOutcomeSchema.index({ project: 1 });
// Diagnostics only, like the route requests: removed after 90 days (the GPS readings themselves are untouched).
roadSegmentOutcomeSchema.index({ updatedAt: 1 }, { expireAfterSeconds: 90 * 24 * 3600 });
export const RoadSegmentOutcome = model('RoadSegmentOutcome', roadSegmentOutcomeSchema);
