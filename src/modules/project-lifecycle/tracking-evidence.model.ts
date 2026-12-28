import { Schema, model } from 'mongoose';

/*
 * GPS tracking enhancement (Phases 4-8): evidence records kept next to the raw `LocationFix` readings. Raw readings are never edited;
 * everything here is either a phone-reported summary (stream position, stationary summary), a reviewer decision (gap review) or a
 * Google-derived result kept only as long as the Google Maps Platform terms allow (road match / estimated route: lat/lng only, 30 days).
 */

/**
 * One upload stream of one phone install (encrypted local queue). The phone numbers every queued record (point, heartbeat, fault,
 * stationary summary) with a monotonic `seq` inside a stream id that changes only when the local database is created again.
 * `ranges` = sequence numbers the server has received ([from, to] inclusive, merged); a hole below `highestReported` = a record the
 * phone made but the server never got (lost, still pending or refused). Counter data only: no coordinate.
 */
const trackingStreamSchema = new Schema(
  {
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    deviceId: { type: String, default: null },
    streamId: { type: String, required: true },
    ranges: { type: [[Number]], default: [] },
    /** Highest sequence the phone said it has used, and how many records it still had waiting, at `reportedAt`. */
    highestReported: { type: Number, default: 0 },
    pendingReported: { type: Number, default: null },
    reportedAt: { type: Date, default: null },
    sessions: { type: [Schema.Types.ObjectId], default: [] },
    firstSeenAt: { type: Date, default: Date.now },
    lastSeenAt: { type: Date, default: Date.now },
  },
  { timestamps: false },
);
trackingStreamSchema.index({ user: 1, streamId: 1 }, { unique: true });
trackingStreamSchema.index({ sessions: 1 });
export const TrackingStream = model('TrackingStream', trackingStreamSchema);

/**
 * One confirmed stop as the phone summarised it when the person moved on (or the session ended). The raw 30 s stationary readings stay
 * on the phone (encrypted); this record carries counts and ONE real reading of the stop (`anchor`: its own time, coordinate and
 * accuracy, never averaged). Never a route point, never part of travelled distance, never sent to Google.
 */
const stationarySummarySchema = new Schema(
  {
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    eventId: { type: String, required: true },
    deviceId: { type: String, default: null },
    streamId: { type: String, default: null },
    seq: { type: Number, default: null },
    sessions: { type: [Schema.Types.ObjectId], default: [] },
    projects: { type: [Schema.Types.ObjectId], default: [] },
    from: { type: Date, required: true },
    to: { type: Date, required: true },
    observations: { type: Number, default: 0 },
    usableObservations: { type: Number, default: 0 },
    anchor: { type: new Schema({ lat: Number, lng: Number, accuracy: Number, capturedAt: Date }, { _id: false }), required: true },
    accuracyP50M: { type: Number, default: null },
    maxSpreadM: { type: Number, default: null },
    endReason: { type: String, enum: ['DEPARTED', 'SESSION_ENDED', 'INTERRUPTED', 'SERVICE_STOPPED'], default: 'DEPARTED' },
    configVersion: { type: Number, default: null },
    /** Config v4: the stop's id (shared with its checkpoints and raw readings) and how many raw readings the phone took in it. */
    episodeId: { type: String, default: null },
    rawCount: { type: Number, default: null },
    receivedAt: { type: Date, default: Date.now },
  },
  { timestamps: false },
);
stationarySummarySchema.index({ user: 1, eventId: 1 }, { unique: true });
stationarySummarySchema.index({ sessions: 1, from: 1 });
export const StationarySummary = model('StationarySummary', stationarySummarySchema);

/**
 * Operations review of ONE route gap (the gap itself is derived from the raw readings at read time and identified by a stable id built
 * from the session and the readings on both sides). Every decision is appended; the newest one is the current status.
 */
const gapDecisionSchema = new Schema(
  {
    status: { type: String, enum: ['VERIFIED_TRAVEL', 'NOT_TRAVEL', 'UNRESOLVED'], required: true },
    /** Distance the reviewer accepts for this gap (metres), only with VERIFIED_TRAVEL. Never computed by the server. */
    distanceM: { type: Number, default: null },
    note: { type: String, required: true },
    by: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    role: { type: String, default: null },
    at: { type: Date, default: Date.now },
  },
  { _id: false },
);
const routeGapReviewSchema = new Schema(
  {
    project: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
    session: { type: Schema.Types.ObjectId, ref: 'ProjectWorkSession', required: true },
    gapId: { type: String, required: true },
    from: { type: Date, required: true },
    to: { type: Date, required: true },
    reason: { type: String, required: true },
    decisions: { type: [gapDecisionSchema], default: [] },
  },
  { timestamps: true },
);
routeGapReviewSchema.index({ session: 1, gapId: 1 }, { unique: true });
routeGapReviewSchema.index({ project: 1 });
export const RouteGapReview = model('RouteGapReview', routeGapReviewSchema);

/**
 * Google Roads API snapToRoads result for one session (Actual GPS Road-Matched Route). Google Maps Platform Service Specific Terms
 * (Roads API) allow latitude / longitude values to be cached for at most 30 consecutive days: the document expires after 30 days
 * (TTL on `expireAt`) and keeps ONLY snapped lat/lng plus the source reading references. `distanceM` is computed here from those
 * cached points (haversine), never a Google field. Raw readings are untouched.
 */
const roadMatchSegmentSchema = new Schema(
  {
    fromEventId: { type: String, required: true },
    toEventId: { type: String, required: true },
    inputPoints: { type: Number, default: 0 },
    /** [lat, lng, sourceIndex] (sourceIndex = index into `sourceEventIds` of the segment, -1 for an interpolated point). */
    points: { type: [[Number]], default: [] },
    sourceEventIds: { type: [String], default: [] },
    matchedInputs: { type: Number, default: 0 },
    /** Processing v2: graded pieces of `points` (see road-quality.ts). Empty on older records (= not graded). */
    runs: {
      type: [new Schema({ start: Number, end: Number, fromSource: Number, toSource: Number, confidence: { type: String, enum: ['HIGH', 'MEDIUM', 'LOW'] }, reasons: { type: [String], default: [] }, distanceM: Number }, { _id: false })],
      default: [],
    },
    /** Distance between the raw readings and their snapped positions (metres, computed here). */
    offsetMedianM: { type: Number, default: null },
    offsetMaxM: { type: Number, default: null },
    /** v2: HIGH + MEDIUM pieces only; LOW pieces are counted apart in `lowConfidenceM`. v1: the whole snapped path. */
    distanceM: { type: Number, default: 0 },
    lowConfidenceM: { type: Number, default: 0 },
    status: { type: String, enum: ['MATCHED', 'PARTIAL', 'FAILED'], default: 'MATCHED' },
    error: { type: String, default: null },
  },
  { _id: false },
);
const roadMatchSchema = new Schema(
  {
    project: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
    session: { type: Schema.Types.ObjectId, ref: 'ProjectWorkSession', required: true },
    /** Version of the input selection / batching rules (`roads.service.ts`). */
    processingVersion: { type: Number, required: true },
    inputHash: { type: String, required: true },
    status: { type: String, enum: ['PROCESSING', 'COMPLETED', 'PARTIAL', 'FAILED', 'CONFIGURATION_REQUIRED', 'DISABLED', 'BUDGET_EXCEEDED'], required: true },
    provider: { type: String, enum: ['GOOGLE_ROADS', 'MOCK'], default: 'GOOGLE_ROADS' },
    inputPoints: { type: Number, default: 0 },
    matchedPoints: { type: Number, default: 0 },
    skipped: { type: Schema.Types.Mixed, default: null },
    requests: { type: Number, default: 0 },
    segments: { type: [roadMatchSegmentSchema], default: [] },
    distanceM: { type: Number, default: null },
    lowConfidenceM: { type: Number, default: null },
    gapCount: { type: Number, default: 0 },
    error: { type: String, default: null },
    requestedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    startedAt: { type: Date, default: Date.now },
    finishedAt: { type: Date, default: null },
    expireAt: { type: Date, required: true },
  },
  { timestamps: false },
);
roadMatchSchema.index({ session: 1, inputHash: 1, processingVersion: 1 }, { unique: true });
roadMatchSchema.index({ session: 1, startedAt: -1 });
roadMatchSchema.index({ expireAt: 1 }, { expireAfterSeconds: 0 });
export const RoadMatch = model('RoadMatch', roadMatchSchema);

/**
 * Google Routes API computeRoutes result (Estimated Road Route) between route points chosen by Operations. Service Specific Terms
 * (Routes API) allow lat/lng to be cached for at most 30 days and give no permission to cache distance, duration or the encoded
 * polyline: only the decoded lat/lng path is kept (30-day TTL). Google's distance / duration are returned to the requester in the
 * answer that produced them and are NOT stored; `pathLengthM` is computed here from the cached points.
 */
const routePointSchema = new Schema(
  { kind: { type: String, enum: ['SESSION_START', 'SESSION_END', 'SHOP'], required: true }, siteId: { type: Schema.Types.ObjectId, default: null }, label: String, lat: Number, lng: Number },
  { _id: false },
);
const estimatedRouteSchema = new Schema(
  {
    project: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
    session: { type: Schema.Types.ObjectId, ref: 'ProjectWorkSession', required: true },
    inputHash: { type: String, required: true },
    travelMode: { type: String, enum: ['DRIVE', 'TWO_WHEELER'], default: 'DRIVE' },
    status: { type: String, enum: ['PROCESSING', 'COMPLETED', 'FAILED', 'NO_ROUTE', 'CONFIGURATION_REQUIRED', 'DISABLED', 'BUDGET_EXCEEDED'], required: true },
    provider: { type: String, enum: ['GOOGLE_ROUTES', 'MOCK'], default: 'GOOGLE_ROUTES' },
    points: { type: [routePointSchema], default: [] },
    /** Decoded route path [lat, lng] (lat/lng only, 30-day cache permitted). */
    path: { type: [[Number]], default: [] },
    pathLengthM: { type: Number, default: null },
    error: { type: String, default: null },
    requestedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    startedAt: { type: Date, default: Date.now },
    finishedAt: { type: Date, default: null },
    expireAt: { type: Date, required: true },
  },
  { timestamps: false },
);
estimatedRouteSchema.index({ session: 1, inputHash: 1 }, { unique: true });
estimatedRouteSchema.index({ session: 1, startedAt: -1 });
estimatedRouteSchema.index({ expireAt: 1 }, { expireAfterSeconds: 0 });
export const EstimatedRoute = model('EstimatedRoute', estimatedRouteSchema);

/**
 * Stationary checkpoint (config v3 sessions only; additive). While a confirmed stop lasts, the phone produces ONE checkpoint per
 * 10-minute boundary of that stop (episode-relative), so Operations see the person is still there without waiting for movement.
 * CAPTURED = a real reading the phone took inside that boundary's window (its own time, coordinate, accuracy); PENDING = the boundary
 * passed without a valid reading (`reason` NO_GPS | GPS_WEAK; no coordinate exists on purpose). A PENDING record may later become
 * CAPTURED for the same boundary; a CAPTURED one never changes. Independent of STAY_UPDATE points, summaries and raw samples.
 * Never a route point, never part of travelled distance, never sent to Google.
 */
const stationaryCheckpointSchema = new Schema(
  {
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    eventId: { type: String, required: true },
    deviceId: { type: String, default: null },
    streamId: { type: String, default: null },
    seq: { type: Number, default: null },
    sessions: { type: [Schema.Types.ObjectId], default: [] },
    projects: { type: [Schema.Types.ObjectId], default: [] },
    episodeId: { type: String, required: true },
    checkpointSeq: { type: Number, required: true },
    scheduledAt: { type: Date, required: true },
    status: { type: String, enum: ['CAPTURED', 'PENDING'], required: true },
    reason: { type: String, enum: ['NO_GPS', 'GPS_WEAK', null], default: null },
    capturedAt: { type: Date, default: null },
    lat: { type: Number, default: null },
    lng: { type: Number, default: null },
    accuracy: { type: Number, default: null },
    provider: { type: String, default: null },
    /** Metres from the episode's first CAPTURED checkpoint (null for the first one / pending ones). */
    distanceFromAnchorM: { type: Number, default: null },
    /** True when that distance exceeds the session's stationary radius + both accuracies (shown, never hidden or refused). */
    outsideRadius: { type: Boolean, default: false },
    configVersion: { type: Number, default: null },
    /** Config v4: raw readings the phone had taken in this stop when it made the checkpoint (they are uploaded after the stop). */
    rawCount: { type: Number, default: null },
    receivedAt: { type: Date, default: Date.now },
    capturedReceivedAt: { type: Date, default: null },
  },
  { timestamps: false },
);
stationaryCheckpointSchema.index({ user: 1, episodeId: 1, checkpointSeq: 1 }, { unique: true });
stationaryCheckpointSchema.index({ sessions: 1, scheduledAt: 1 });
export const StationaryCheckpoint = model('StationaryCheckpoint', stationaryCheckpointSchema);

/**
 * Raw 10-second reading of a config v4 session that did not become a route point (see stationary-raw.service.ts). Kept apart from
 * `LocationFix` (route points) and from checkpoints. Inserted once, never changed. Never distance, never sent to Google.
 */
const stationaryObservationSchema = new Schema(
  {
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    eventId: { type: String, required: true },
    deviceId: { type: String, default: null },
    sessions: { type: [Schema.Types.ObjectId], default: [] },
    projects: { type: [Schema.Types.ObjectId], default: [] },
    episodeId: { type: String, default: null },
    episodeSeq: { type: Number, default: null },
    state: { type: String, enum: ['STATIONARY', 'MOVING'], required: true },
    capturedAt: { type: Date, required: true },
    lat: { type: Number, required: true },
    lng: { type: Number, required: true },
    accuracy: { type: Number, required: true },
    provider: { type: String, default: null },
    speed: { type: Number, default: null },
    bearing: { type: Number, default: null },
    configVersion: { type: Number, default: null },
    receivedAt: { type: Date, default: Date.now },
  },
  { timestamps: false },
);
stationaryObservationSchema.index({ user: 1, eventId: 1 }, { unique: true });
stationaryObservationSchema.index({ sessions: 1, episodeId: 1, episodeSeq: 1 });
stationaryObservationSchema.index({ user: 1, episodeId: 1, episodeSeq: 1 });
stationaryObservationSchema.index({ projects: 1 });
stationaryObservationSchema.index({ capturedAt: 1 });
export const StationaryObservation = model('StationaryObservation', stationaryObservationSchema);
