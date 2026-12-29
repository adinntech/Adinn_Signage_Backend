import { Schema, model } from 'mongoose';

/**
 * Project work-session lifecycle of ONE person on ONE project (in-house recce executive or vendor login).
 * Kept apart from the recce / review status: it only decides when the person may change shop evidence and when
 * they may close their part of the project. One document per (project, assignee, channel).
 */
export const LIFECYCLES = ['ACTIVE', 'REWORK_REQUIRED', 'COMPLETED'] as const;
export const SESSION_STATES = ['NOT_STARTED', 'IN_PROGRESS', 'ENDED'] as const;
export type Lifecycle = (typeof LIFECYCLES)[number];
export type SessionState = (typeof SESSION_STATES)[number];

const transitionSchema = new Schema(
  { at: { type: Date, default: Date.now }, kind: { type: String, required: true }, from: String, to: String, by: { type: Schema.Types.ObjectId, ref: 'User', default: null }, note: String },
  { _id: false },
);

const lifecycleSchema = new Schema(
  {
    project: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
    assignee: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    channel: { type: String, enum: ['VENDOR', 'IN_HOUSE'], required: true },
    vendor: { type: Schema.Types.ObjectId, ref: 'Vendor', default: null },
    lifecycle: { type: String, enum: LIFECYCLES, default: 'ACTIVE' },
    sessionState: { type: String, enum: SESSION_STATES, default: 'NOT_STARTED' },
    activeSession: { type: Schema.Types.ObjectId, ref: 'ProjectWorkSession', default: null },
    lastSession: { type: Schema.Types.ObjectId, ref: 'ProjectWorkSession', default: null },
    /** Stable ids of the shops (assignedTo = this person) the last evaluation counted. */
    scopeSiteIds: { type: [Schema.Types.ObjectId], default: [] },
    startedAt: { type: Date, default: null },
    endedAt: { type: Date, default: null },
    completedAt: { type: Date, default: null },
    completedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    /** Compare-and-set counter: every transition is `updateOne({_id, rev})`. */
    rev: { type: Number, default: 0 },
    transitions: { type: [transitionSchema], default: [] },
  },
  { timestamps: true },
);
lifecycleSchema.index({ project: 1, assignee: 1, channel: 1 }, { unique: true });
lifecycleSchema.index({ assignee: 1, lifecycle: 1 });
export const ProjectLifecycle = model('ProjectLifecycle', lifecycleSchema);

/** One Start -> End cycle. Never edited after it ends and never deleted (history). */
const gpsSchema = new Schema(
  {
    lat: { type: Number, required: true },
    lng: { type: Number, required: true },
    accuracy: { type: Number, required: true },
    /** The phone's own clock for the fix (device data, informational). */
    deviceTime: { type: Date, default: null },
    /** `UNVERIFIED` when the accuracy is worse than 50 m (the rule the photos use); `WEAK` when worse than 200 m. */
    flags: { type: [String], default: [] },
  },
  { _id: false },
);
const sessionSchema = new Schema(
  {
    lifecycle: { type: Schema.Types.ObjectId, ref: 'ProjectLifecycle', required: true },
    project: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
    assignee: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    channel: { type: String, enum: ['VENDOR', 'IN_HOUSE'], required: true },
    startedAt: { type: Date, default: Date.now },
    startedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    startGps: { type: gpsSchema, required: true },
    startKey: { type: String, required: true },
    /**
     * Tracking config version stamped by the server at Start (additive). 2 = approved 2026-12-24 rules (25 m stationary radius for the
     * timeline). Null (every older session) = version 1: its timeline keeps STATIONARY_RADIUS_M and is never re-computed with 25 m.
     */
    trackingConfigVersion: { type: Number, default: null },
    /** Phase 6 (additive): the numbers of that version, frozen at Start (null on older sessions = read from the version). */
    trackingConfig: { type: Schema.Types.Mixed, default: null },
    endedAt: { type: Date, default: null },
    endedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    endKind: { type: String, enum: ['END', 'COMPLETE_END', 'FORCE_END', 'AUTO_END', null], default: null },
    endKey: { type: String, default: null },
    /** End location: the fix, or why there is none (never invented, never the Start fix). */
    endGps: { type: gpsSchema, default: undefined },
    /**
     * Manual End: `unavailable` + reason when the phone could not give a location. Automatic End (additive): `status` CAPTURED (fresh
     * reading within AUTO_END_FRESH_SECONDS of the cutoff) | LAST_KNOWN (older valid reading, original `capturedAt` kept) | PENDING_SYNC
     * (phone offline, may still sync) | UNAVAILABLE; `source` AUTO_END_FRESH_GPS | AUTO_END_LAST_KNOWN_GPS. The coordinate itself is
     * `endGps` (a copy of one real stored reading, never invented); `endedAt` is never changed by any of this.
     */
    endLocation: { type: new Schema({ unavailable: Boolean, reason: String, attemptedAt: Date, status: { type: String, enum: ['CAPTURED', 'LAST_KNOWN', 'PENDING_SYNC', 'UNAVAILABLE'], default: undefined }, source: { type: String, enum: ['AUTO_END_FRESH_GPS', 'AUTO_END_LAST_KNOWN_GPS'], default: undefined }, capturedAt: { type: Date, default: undefined }, receivedAt: { type: Date, default: undefined }, fixEventId: { type: String, default: undefined }, updatedAt: { type: Date, default: undefined } }, { _id: false }), default: undefined },
    /** Shops (stable ids) the person had on this project when the session started / ended. Never rewritten later. */
    assignedAtStart: { type: new Schema({ count: Number, ids: [Schema.Types.ObjectId] }, { _id: false }), default: undefined },
    assignedAtEnd: { type: new Schema({ count: Number, ids: [Schema.Types.ObjectId] }, { _id: false }), default: undefined },
    deviceId: { type: String, default: null },
    /** Force End by Recce Operations. */
    forcedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    forceReason: { type: String, default: null },
    /**
     * Automatic Google Roads match after the session ended (metadata only; the geometry lives in RoadMatch, 30-day TTL).
     * state: QUEUED (waiting for the worker) / PROCESSING (leased) / COMPLETED / PARTIAL / NO_MOVEMENT / FAILED / RETRY_PENDING / BUDGET_DEFERRED / DISABLED.
     * `nextAt` = when the worker may look at it again (also the lease while PROCESSING). Never changes the session itself.
     */
    autoRoadMatch: {
      type: new Schema(
        {
          state: { type: String, enum: ['QUEUED', 'PROCESSING', 'COMPLETED', 'PARTIAL', 'NO_MOVEMENT', 'FAILED', 'RETRY_PENDING', 'BUDGET_DEFERRED', 'DISABLED'], required: true },
          trigger: { type: String, default: null },
          queuedAt: Date,
          nextAt: Date,
          lastRunAt: { type: Date, default: null },
          attempts: { type: Number, default: 0 },
          lastStatus: { type: String, default: null },
          lastError: { type: String, default: null },
          requests: { type: Number, default: 0 },
        },
        { _id: false },
      ),
      default: undefined,
    },
    /**
     * GPS tracking health, kept apart from the work session: a GPS problem never ends, completes or reopens the session.
     * `lastFixAt` = capture time of the newest accepted fix; `lastSyncAt` = when the server last accepted anything for it.
     */
    tracking: {
      type: new Schema(
        {
          health: { type: String, enum: ['TRACKING', 'DELAYED', 'INTERRUPTED', 'STOPPED', 'UNKNOWN'], default: 'UNKNOWN' },
          lastFixAt: Date,
          lastSyncAt: Date,
          lastFix: new Schema({ lat: Number, lng: Number, accuracy: Number }, { _id: false }),
          /** Event id of `lastFix` (stable tie-breaker when two fixes carry the same capture time). */
          lastFixEventId: String,
          /**
           * The phone (install id) that started this session, set once at Start while TRACKING_DEVICE_BOUND is on and never rebound.
           * Only that phone moves lastFix / route / manual capture. Null = a session from before binding: the older behaviour applies.
           */
          boundDeviceId: { type: String, default: null },
          failure: new Schema({ reason: String, at: Date }, { _id: false }),
          fixCount: { type: Number, default: 0 },
          longRunningAlertedAt: Date,
          /**
           * MOTION capture: newest stationary heartbeat (status only, never a location) and the motion state it reported. A heartbeat
           * proves the service is alive while no point is stored (the person stays in one place); it counts for tracking health only.
           */
          lastHeartbeatAt: Date,
          /**
           * GPS recovery phase: newest usable GPS reading time the phone reported with a heartbeat (`gpsAt`, time only, never a
           * coordinate). Separate from `lastHeartbeatAt` (service alive) on purpose: a running service with a stuck GPS is a stall.
           * `heartbeatGps` = this session got heartbeats that carry `gpsAt`, so the heartbeat time is no longer GPS evidence for it.
           */
          lastGpsAt: Date,
          heartbeatGps: Boolean,
          motionState: String,
          captureMode: String,
          /**
           * Phase 3e: capture mode of the tracking grant that first fed this session (set once, never overwritten). `captureMode`
           * above is what the phone itself reported; this one is what the server handed out (INTERVAL phones report nothing).
           */
          grantCaptureMode: String,
          /**
           * Tracking state (GPS tracking enhancement, additive). Derived by the server from the timestamps below and kept here for filters /
           * alerts only; every read API derives it again (`tracking-state.ts`). Never a lifecycle state: a session ends only through End.
           */
          state: { type: String, enum: ['ACTIVE', 'ACTIVE_MOVING', 'STATIONARY_ACTIVE', 'GPS_WEAK', 'LOCATION_BLOCKED', 'INTERRUPTED', 'RECOVERY_REQUIRED', null], default: null },
          stateReason: { type: String, default: null },
          stateAt: { type: Date, default: null },
          /** Accuracy (m) of the newest stored fix (with `lastFixAt`). */
          lastGpsAccuracyM: { type: Number, default: null },
          /** Heartbeat v3: newest reading of ANY accuracy the phone received (time + accuracy only; a poor reading is never a point). */
          lastReadingAt: { type: Date, default: null },
          lastReadingAccuracyM: { type: Number, default: null },
          /** Upload stream as the phone last reported it: pending records still on the phone, highest sequence used, stream id. */
          sync: { type: new Schema({ pending: Number, highestSeq: Number, streamId: String, reportedAt: Date }, { _id: false }), default: undefined },
          /** The phone found its tracking service stopped by the system / user and asks the person to resume or End (never silent). */
          recovery: { type: new Schema({ required: Boolean, reason: String, at: Date, resolvedAt: Date }, { _id: false }), default: undefined },
        },
        { _id: false },
      ),
      default: () => ({ health: 'UNKNOWN', fixCount: 0 }),
    },
    /** Automatic daily End (9:30 PM IST): `endedAt` = the effective cutoff, `endProcessedAt` = when the server really closed it. */
    endProcessedAt: { type: Date, default: null },
    autoEnd: { type: new Schema({ reason: String, businessDate: String, executionId: String, late: Boolean }, { _id: false }), default: undefined },
    /** What the person had when the session closed (server counted). */
    endSummary: { type: Schema.Types.Mixed, default: null },
    /** Where the End came from (additive): ONLINE = End request at the time; OFFLINE = End recorded on the phone without internet and synced later; SERVER = Force / Auto End. */
    endSource: { type: String, enum: ['ONLINE', 'OFFLINE', 'SERVER', null], default: null },
    endRequestSource: { type: String, enum: ['NORMAL_END', 'END_LOGOUT', null], default: null },
    /**
     * Offline End as the phone recorded it (additive). `at` = when the person pressed End on the phone (GPS collection stopped then),
     * `receivedAt` = when the server got it, `result` = APPLIED (it closed this session) | SUPERSEDED (the server had already ended it, e.g.
     * the 9:30 PM automatic End or a Force End: the server End stays, this record is kept as evidence) | COMPLETE_DOWNGRADED.
     */
    offlineEnd: { type: new Schema({ at: Date, receivedAt: Date, result: String, requestedKind: String, idempotencyKey: String }, { _id: false }), default: undefined },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);
sessionSchema.index({ assignee: 1, startKey: 1 }, { unique: true });
sessionSchema.index({ lifecycle: 1, startedAt: -1 });
sessionSchema.index({ project: 1, startedAt: -1 });
sessionSchema.index({ 'autoRoadMatch.nextAt': 1 }, { sparse: true });
sessionSchema.index({ 'endLocation.status': 1 }, { sparse: true }); // PENDING_SYNC sweep of the automatic End location
export const ProjectWorkSession = model('ProjectWorkSession', sessionSchema);

/**
 * Server-issued permission to upload ONE photo after the session was ended: created while the session was active, bound to the
 * person, shop, session and the photo's `clientId`. Without it a write on an inactive session is refused.
 */
const intentSchema = new Schema(
  {
    project: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
    site: { type: Schema.Types.ObjectId, ref: 'Site', required: true },
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    session: { type: Schema.Types.ObjectId, ref: 'ProjectWorkSession', required: true },
    clientId: { type: String, required: true },
    expiresAt: { type: Date, required: true },
    consumedAt: { type: Date, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);
intentSchema.index({ user: 1, site: 1, clientId: 1 }, { unique: true });
intentSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 30 * 24 * 3600 });
export const UploadIntent = model('UploadIntent', intentSchema);

export const FIX_SOURCES = ['START', 'PERIODIC', 'END', 'ON_DEMAND'] as const;
/** Optional phone-reported motion state of a periodic reading (informational; never changes how the reading is used). */
export const MOTION_STATES = ['INITIALIZING', 'MOVING', 'STATIONARY_CANDIDATE', 'STATIONARY', 'UNKNOWN'] as const;
export const FAULT_REASONS = ['GPS_DISABLED', 'PERMISSION_DENIED', 'TIMEOUT', 'POOR_ACCURACY', 'SERVICE_INTERRUPTED', 'UNKNOWN', 'RECOVERY_REQUIRED', 'RECOVERY_RESUMED', 'LOCATION_APPROXIMATE'] as const;

/**
 * One physical GPS reading of a person's phone. Stored once; `sessions` = the person's work sessions it belongs to, decided by the
 * server from the session boundaries (client session ids are only candidates). Unique per (user, eventId): a retry is a no-op.
 */
const fixSchema = new Schema(
  {
    eventId: { type: String, required: true },
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    deviceId: { type: String, default: null },
    capturedAt: { type: Date, required: true },
    receivedAt: { type: Date, default: Date.now },
    lat: { type: Number, required: true },
    lng: { type: Number, required: true },
    accuracy: { type: Number, required: true },
    provider: { type: String, default: null },
    source: { type: String, enum: FIX_SOURCES, required: true },
    /** Sessions the server accepted (never raw client input). */
    sessions: { type: [Schema.Types.ObjectId], default: [] },
    projects: { type: [Schema.Types.ObjectId], default: [] },
    /**
     * Sessions the phone named but that are bound to ANOTHER phone (device binding): the reading is kept as raw history only and is
     * never part of those sessions (no live location, route or office event). Audit / diagnostics only.
     */
    otherDeviceSessions: { type: [Schema.Types.ObjectId], default: undefined },
    /** Motion state the phone reported with the reading (device data, informational; null = not reported). */
    motionState: { type: String, default: null },
    verification: { type: String, enum: ['ACCEPTED', 'ACCEPTED_LATE', 'CLOCK_SUSPECT', 'OTHER_DEVICE'], default: 'ACCEPTED' },
    /** Phone's monotonic clock reading (device data, informational: used to spot a changed clock). */
    elapsedMs: { type: Number, default: null },
    batchId: { type: String, default: null },
    /** Device data when the phone reported it (null = not reported, never guessed). */
    speed: { type: Number, default: null },
    bearing: { type: Number, default: null },
    mock: { type: Boolean, default: null },
    /** Age of the reading when the phone took it (a stale cached reading is refused on the phone). */
    fixAgeMs: { type: Number, default: null },
    /** Derived on the server from `accuracy` (GPS_QUALITY_PREFERRED_M / GPS_QUALITY_ACCEPTABLE_M). A label only, not an eligibility rule. */
    quality: { type: String, enum: ['PREFERRED', 'ACCEPTABLE', 'LOW', null], default: null },
    captureReason: { type: String, default: null },
    /** Capture mode of the phone that took it (INTERVAL | MOTION; null = an older app that did not report it). Diagnostics only. */
    captureMode: { type: String, default: null },
    /** Which part of the app sent it: the app screen ('APP') or the Android background service ('NATIVE'). */
    via: { type: String, enum: ['APP', 'NATIVE', null], default: null },
    /** ON_DEMAND only: the Operations request this reading answers. Never counted as a periodic fix. */
    captureRequest: { type: Schema.Types.ObjectId, default: null },
    /** Upload stream of the phone (encrypted local queue, additive): per-install stream id + monotonic sequence. Null = older app. */
    streamId: { type: String, default: null },
    seq: { type: Number, default: null },
    /** Tracking config version of the phone's capture engine for this reading (null = not reported). */
    configVersion: { type: Number, default: null },
  },
  { timestamps: false },
);
fixSchema.index({ user: 1, eventId: 1 }, { unique: true });
fixSchema.index({ sessions: 1, capturedAt: 1 });
fixSchema.index({ user: 1, capturedAt: -1 });
fixSchema.index({ source: 1, capturedAt: 1 });
fixSchema.index({ projects: 1 });
export const LocationFix = model('LocationFix', fixSchema);

export const CAPTURE_MODES = ['INTERVAL', 'MOTION'] as const;

/**
 * A MOTION stationary heartbeat: "the tracking service is alive and the person is still in one place". It carries NO coordinate,
 * is never a LocationFix and never part of a route. Unique per (user, eventId): a retry is a no-op. Kept 30 days (status history).
 */
const heartbeatSchema = new Schema(
  {
    eventId: { type: String, required: true },
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    deviceId: { type: String, default: null },
    at: { type: Date, required: true },
    receivedAt: { type: Date, default: Date.now },
    motionState: { type: String, default: null },
    /** Newest usable GPS reading the phone had when it sent this heartbeat (time only). Undefined = older phone (field not sent). */
    gpsAt: { type: Date, default: undefined },
    /** Heartbeat v3 (additive): newest reading of any accuracy (time + accuracy, never a coordinate), phone queue size, stream position. */
    lastReadingAt: { type: Date, default: undefined },
    lastReadingAccuracyM: { type: Number, default: undefined },
    pending: { type: Number, default: undefined },
    streamId: { type: String, default: undefined },
    seq: { type: Number, default: undefined },
    sessions: { type: [Schema.Types.ObjectId], default: [] },
    projects: { type: [Schema.Types.ObjectId], default: [] },
    expireAt: { type: Date, default: () => new Date(Date.now() + 30 * 24 * 3600_000) },
  },
  { timestamps: false },
);
heartbeatSchema.index({ user: 1, eventId: 1 }, { unique: true });
heartbeatSchema.index({ sessions: 1, at: -1 });
heartbeatSchema.index({ expireAt: 1 }, { expireAfterSeconds: 0 });
export const TrackingHeartbeat = model('TrackingHeartbeat', heartbeatSchema);

/** One tracking interruption (or long-running warning) of one session: opened once, resolved by a recent fix. */
const alertSchema = new Schema(
  {
    project: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
    session: { type: Schema.Types.ObjectId, ref: 'ProjectWorkSession', required: true },
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    type: { type: String, enum: ['TRACKING_INTERRUPTED', 'LONG_RUNNING'], required: true },
    reason: { type: String, default: 'UNKNOWN' },
    openedAt: { type: Date, default: Date.now },
    resolvedAt: { type: Date, default: null },
    lastFixAt: { type: Date, default: null },
    lastSyncAt: { type: Date, default: null },
  },
  { timestamps: false },
);
alertSchema.index({ session: 1, type: 1, resolvedAt: 1 });
alertSchema.index({ project: 1, openedAt: -1 });
export const TrackingAlert = model('TrackingAlert', alertSchema);

export const SHOP_EVENT_KINDS = ['OPEN', 'CLOSE'] as const;
export const SHOP_EVENT_REASONS = ['OPENED', 'CLOSED', 'BACKGROUND', 'RESUMED', 'SESSION_ENDED'] as const;

/**
 * Shop interaction events from the phone: the shop screen was opened / closed (or the app went to the background and came back).
 * They show interaction time in the app, NOT a confirmed physical arrival or departure. Unique per (user, eventId).
 */
const shopEventSchema = new Schema(
  {
    eventId: { type: String, required: true },
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    project: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
    session: { type: Schema.Types.ObjectId, ref: 'ProjectWorkSession', required: true },
    site: { type: Schema.Types.ObjectId, ref: 'Site', required: true },
    kind: { type: String, enum: SHOP_EVENT_KINDS, required: true },
    reason: { type: String, enum: SHOP_EVENT_REASONS, required: true },
    at: { type: Date, required: true },
    receivedAt: { type: Date, default: Date.now },
  },
  { timestamps: false },
);
shopEventSchema.index({ user: 1, eventId: 1, session: 1 }, { unique: true });
shopEventSchema.index({ session: 1, at: 1 });
shopEventSchema.index({ project: 1 });
export const ShopInteraction = model('ShopInteraction', shopEventSchema);

/**
 * Permission for the Android background service to send THIS person's GPS points without the app screen: an opaque random token,
 * stored only as a SHA-256 hash, limited to the tracking upload endpoint, bound to one phone (deviceId), short-lived and revoked on
 * sign out, re-issue and account deactivation. It is not an access token and cannot call any other API.
 */
const grantSchema = new Schema(
  {
    tokenHash: { type: String, required: true, unique: true },
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    deviceId: { type: String, required: true },
    expiresAt: { type: Date, required: true },
    revokedAt: { type: Date, default: null },
    revokedReason: { type: String, default: null },
    lastUsedAt: { type: Date, default: null },
    /** Phase 3e: the capture mode handed out with THIS grant (fixed at issue; a later setting change never rewrites it). Null = legacy grant. */
    captureMode: { type: String, enum: [...CAPTURE_MODES, null], default: null },
  },
  { timestamps: true },
);
grantSchema.index({ user: 1, deviceId: 1, revokedAt: 1 });
grantSchema.index({ expiresAt: 1 });
export const TrackingGrant = model('TrackingGrant', grantSchema);

/**
 * Request state machine (stored names kept from the first release; PENDING = CREATED, SYNCED = PERSISTED):
 * PENDING -> DELIVERED (phone poll) | RECEIVED (socket ack) -> CAPTURING -> CAPTURED -> UPLOADING -> SYNCED; FAILED / EXPIRED terminal.
 * Allowed moves: `CAPTURE_MOVES` in capture.service.ts (the only writer).
 */
export const CAPTURE_STATUSES = ['PENDING', 'DELIVERED', 'RECEIVED', 'CAPTURING', 'CAPTURED', 'UPLOADING', 'SYNCED', 'FAILED', 'EXPIRED'] as const;
export const CAPTURE_FAILURES = ['LOCATION_DISABLED', 'GPS_DISABLED', 'PERMISSION_DENIED', 'CAPTURE_TIMEOUT', 'LOCATION_UNAVAILABLE', 'CAPTURE_FAILED', 'UPLOAD_FAILED', 'SESSION_ENDED', 'DEVICE_MISMATCH', 'UNKNOWN'] as const;
/**
 * Operations asks one active session's phone for an extra GPS reading. Delivered by the phone polling (the existing tracking grant);
 * it never touches the periodic schedule. The answering fix has eventId `ondemand:<_id>` (retry-safe, one fix per request).
 */
const captureSchema = new Schema(
  {
    project: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
    session: { type: Schema.Types.ObjectId, ref: 'ProjectWorkSession', required: true },
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    requestedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    requestedAt: { type: Date, default: Date.now },
    expiresAt: { type: Date, required: true },
    status: { type: String, enum: CAPTURE_STATUSES, default: 'PENDING' },
    deviceId: { type: String, default: null },
    /** true: `deviceId` was fixed at creation from the session's bound phone; no other phone may claim or answer it. */
    deviceBound: { type: Boolean, default: false },
    deliveredAt: { type: Date, default: null },
    failure: { type: String, enum: [...CAPTURE_FAILURES, null], default: null },
    failedAt: { type: Date, default: null },
    capturedAt: { type: Date, default: null },
    syncedAt: { type: Date, default: null },
    receivedAt: { type: Date, default: null },
    /** Append-only audit of every accepted move (server time). */
    transitions: { type: [{ _id: false, at: Date, from: String, to: String, by: { type: String, enum: ['SERVER', 'POLL', 'SOCKET', 'UPLOAD'] }, reason: { type: String, default: null } }], default: [] },
  },
  { timestamps: false },
);
captureSchema.index({ session: 1, requestedAt: -1 });
captureSchema.index({ user: 1, status: 1, expiresAt: 1 });
// One open request per session at a time (two Operations users clicking together: one wins).
captureSchema.index({ session: 1 }, { unique: true, partialFilterExpression: { status: { $in: ['PENDING', 'DELIVERED', 'CAPTURING'] } } });
export const CaptureRequest = model('CaptureRequest', captureSchema);
