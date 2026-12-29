import { Schema, model } from 'mongoose';

/**
 * Saved Estimated Road Route of the Track screen ("Load Road Route", progressive confirmed answer). One record = ONE recorded pair of a
 * session that got a road-aligned / suggested answer from the existing estimated-route engine (Google Routes behind the backend).
 *
 * Separate from:
 *  - `EstimatedRoute` (tracking-evidence.model.ts): the whole-session DRIVE estimate of the "Verify route" dialog (one path per session);
 *  - `RoadMatch`: the actual Google Roads snap-to-roads match after End;
 *  - `RoadSegmentOutcome`: per-pair metadata (no geometry).
 *
 * Google Maps Platform terms (Service Specific Terms 20.3 Routes API): only latitude/longitude values may be cached, for at most 30
 * consecutive calendar days. So: `path` holds DECODED [lat, lng] pairs only (never an encoded polyline), `expiresAt` = generatedAt + 30 days
 * (fixed, never extended: a record is only ever replaced by a newer answer with its own expiry), a TTL index deletes it, and every read also
 * filters `expiresAt > now` because TTL deletion runs in the background. Road distance is derived from the stored points by the engine's
 * answer; the recorded GPS endpoints are NOT stored here (they come from the live readings and must match `endpointHash`).
 *
 * Identity: `segmentId` = `<session>:<from ms>:<to ms>` (recorded pair times) + `endpointHash` (one-way hash of both recorded endpoints) +
 * `version` (processing version). A late offline point or a moved stay centre gives another hash: the old record is then not used.
 * `person` / `project` come from the session on the server (never from the browser). `day` = IST date of the pair's END point.
 */
export const ESTIMATED_ROUTE_VERSION = 1;
export const ESTIMATED_ROUTE_RETENTION_MS = 30 * 24 * 3600_000;

const estimatedRouteSegmentSchema = new Schema(
  {
    project: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
    session: { type: Schema.Types.ObjectId, ref: 'ProjectWorkSession', required: true },
    person: { type: Schema.Types.ObjectId, default: null },
    routeType: { type: String, enum: ['ESTIMATED'], default: 'ESTIMATED' },
    version: { type: Number, required: true },
    status: { type: String, enum: ['READY'], default: 'READY' },
    day: { type: String, required: true },
    segmentId: { type: String, required: true },
    endpointHash: { type: String, required: true },
    fromAt: { type: Date, required: true },
    toAt: { type: Date, required: true },
    /** Engine answer fields (no coordinates except the decoded path). */
    straightM: { type: Number, default: null },
    roadM: { type: Number, default: null },
    path: { type: [[Number]], default: [] },
    basis: { type: String, default: null },
    mode: { type: String, default: null },
    routeClass: { type: String, enum: ['ROAD_ALIGNED', 'SUGGESTED'], required: true },
    support: { type: String, default: null },
    confidence: { type: String, default: null },
    snapStartM: { type: Number, default: null },
    snapEndM: { type: Number, default: null },
    snapToleranceM: { type: Number, default: null },
    provider: { type: String, default: null },
    requestId: { type: String, default: null },
    generatedAt: { type: Date, required: true },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: false },
);
estimatedRouteSegmentSchema.index({ segmentId: 1, endpointHash: 1, version: 1 }, { unique: true });
estimatedRouteSegmentSchema.index({ session: 1, toAt: 1 });
estimatedRouteSegmentSchema.index({ project: 1 });
estimatedRouteSegmentSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export const EstimatedRouteSegment = model('EstimatedRouteSegment', estimatedRouteSegmentSchema);

/**
 * Cross-instance generation claim of one build key (session + scope + covered pairs). Only the holder calls the road service; others wait
 * for it and then read the saved segments. `until` = lease end (a crashed holder is taken over after it). No route content.
 */
const estimatedRouteClaimSchema = new Schema(
  {
    key: { type: String, required: true, unique: true },
    owner: { type: String, required: true },
    until: { type: Date, required: true },
    createdAt: { type: Date, default: Date.now },
  },
  { timestamps: false },
);
estimatedRouteClaimSchema.index({ createdAt: 1 }, { expireAfterSeconds: 24 * 3600 });
export const EstimatedRouteClaim = model('EstimatedRouteClaim', estimatedRouteClaimSchema);
