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
    endedAt: { type: Date, default: null },
    endedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    endKind: { type: String, enum: ['END', 'COMPLETE_END', null], default: null },
    endKey: { type: String, default: null },
    /** What the person had when the session closed (server counted). */
    endSummary: { type: Schema.Types.Mixed, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);
sessionSchema.index({ assignee: 1, startKey: 1 }, { unique: true });
sessionSchema.index({ lifecycle: 1, startedAt: -1 });
sessionSchema.index({ project: 1, startedAt: -1 });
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
