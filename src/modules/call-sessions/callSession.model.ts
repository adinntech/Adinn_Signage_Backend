import { Schema, model } from 'mongoose';
import { storedFileSchema } from '../files/storedFile.schema';

/**
 * Shop call sessions (the phone's native SIM dialer) and the audio kept for them. Kept apart from ShopContact / RecceSubmission, so the
 * recce workflow and the shop contact gate are untouched. All fields are additive; nothing existing is migrated.
 */
export const CALL_STATES = [
  'recording_pending', 'detection_pending', 'recording_detected', 'recording_unavailable', 'recording_inaccessible',
  'voice_summary_required', 'voice_summary_recorded', 'match_review_required', 'upload_queued', 'uploading', 'uploaded', 'upload_failed',
] as const;
export type CallState = (typeof CALL_STATES)[number];

/** Allowed moves of `recordingStatus` (enforced on the server; every move is written to `history`). `uploaded` is reachable from any state. */
export const CALL_TRANSITIONS: Record<CallState, readonly CallState[]> = {
  recording_pending: ['detection_pending', 'recording_detected', 'recording_unavailable', 'recording_inaccessible', 'voice_summary_required', 'match_review_required', 'uploaded'],
  detection_pending: ['recording_detected', 'recording_unavailable', 'recording_inaccessible', 'voice_summary_required', 'match_review_required', 'uploaded'],
  recording_detected: ['upload_queued', 'uploading', 'upload_failed', 'match_review_required', 'uploaded'],
  recording_unavailable: ['voice_summary_required', 'voice_summary_recorded', 'detection_pending', 'uploaded'],
  recording_inaccessible: ['voice_summary_required', 'voice_summary_recorded', 'detection_pending', 'uploaded'],
  voice_summary_required: ['voice_summary_recorded', 'upload_queued', 'uploading', 'upload_failed', 'recording_detected', 'detection_pending', 'uploaded'],
  voice_summary_recorded: ['upload_queued', 'uploading', 'upload_failed', 'recording_detected', 'voice_summary_required', 'uploaded'],
  match_review_required: ['voice_summary_required', 'recording_detected', 'uploaded'],
  upload_queued: ['uploading', 'upload_failed', 'uploaded'],
  uploading: ['upload_queued', 'upload_failed', 'uploaded'],
  upload_failed: ['upload_queued', 'uploading', 'uploaded'],
  uploaded: ['recording_detected', 'detection_pending', 'voice_summary_required'],
};

export const CALL_OUTCOMES = ['ANSWERED', 'NOT_ANSWERED', 'BUSY', 'UNREACHABLE', 'WRONG_NUMBER', 'REJECTED', 'RESCHEDULE_REQUESTED', 'OTHER'] as const;
export type CallOutcome = (typeof CALL_OUTCOMES)[number];
/** Outcomes that carry availability / permission / visit-date details. */
export const DETAIL_OUTCOMES: readonly CallOutcome[] = ['ANSWERED', 'RESCHEDULE_REQUESTED'];

export const RECORDING_TYPES = ['native_call_recording', 'voice_summary'] as const;
export type RecordingType = (typeof RECORDING_TYPES)[number];

const historySchema = new Schema(
  { from: { type: String, default: null }, to: { type: String, required: true }, at: { type: Date, default: Date.now }, by: { type: Schema.Types.ObjectId, ref: 'User', default: null }, note: { type: String, default: '' } },
  { _id: false },
);

const sessionSchema = new Schema(
  {
    project: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
    site: { type: Schema.Types.ObjectId, ref: 'Site', required: true },
    /** Taken from the login, never from the request. */
    employee: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    employeeRole: { type: String, required: true },
    userType: { type: String, enum: ['VENDOR', 'IN_HOUSE'], required: true },
    vendor: { type: Schema.Types.ObjectId, ref: 'Vendor', default: null },
    /** The shop's own number as stored on the shop at the time (the request never supplies it). Not sent to any client: only `phoneMasked` is. */
    phone: { type: String, required: true },
    callStartedAt: { type: Date, required: true },
    callEndedAt: { type: Date, default: null },
    durationSeconds: { type: Number, default: null },
    outcome: { type: String, enum: CALL_OUTCOMES, default: null },
    ownerAvailability: { type: String, default: null },
    reccePermission: { type: Boolean, default: null },
    preferredVisitDate: { type: Date, default: null },
    preferredVisitTime: { type: String, default: null },
    employeeNotes: { type: String, default: '' },
    recordingStatus: { type: String, enum: CALL_STATES, default: 'recording_pending' },
    history: { type: [historySchema], default: [] },
    contactAttempt: { type: Schema.Types.ObjectId, ref: 'ShopContactAttempt', default: null },
    consent: { type: new Schema({ version: String, acknowledgedAt: Date }, { _id: false }), required: true },
    idempotencyKey: { type: String, required: true },
  },
  { timestamps: true },
);
sessionSchema.index({ employee: 1, idempotencyKey: 1 }, { unique: true });
sessionSchema.index({ site: 1, createdAt: -1 });
sessionSchema.index({ project: 1, createdAt: -1 });
sessionSchema.index({ employee: 1, site: 1, callEndedAt: 1, createdAt: -1 });
export const CallSession = model('CallSession', sessionSchema);

const recordingSchema = new Schema(
  {
    session: { type: Schema.Types.ObjectId, ref: 'CallSession', required: true },
    project: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
    site: { type: Schema.Types.ObjectId, ref: 'Site', required: true },
    employee: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    recordingType: { type: String, enum: RECORDING_TYPES, required: true },
    file: { type: storedFileSchema, required: true },
    originalFileName: { type: String, default: '' },
    durationSeconds: { type: Number, default: null },
    /** sha256 of the bytes as the server received them (the phone's checksum must equal it). */
    checksum: { type: String, required: true },
    uploadStatus: { type: String, enum: ['uploaded', 'deleted'], default: 'uploaded' },
    uploadedAt: { type: Date, default: Date.now },
    matchSignals: { type: [String], default: [] },
    idempotencyKey: { type: String, required: true },
    /** Retention: erased by the cleanup job after this date unless a hold / extension applies. */
    expiresAt: { type: Date, required: true },
    legalHold: { type: new Schema({ active: Boolean, reason: String, by: { type: Schema.Types.ObjectId, ref: 'User' }, at: Date }, { _id: false }), default: null },
    retentionExtendedUntil: { type: Date, default: null },
    deletedAt: { type: Date, default: null },
    deletedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    deletedReason: { type: String, default: null },
  },
  { timestamps: true },
);
recordingSchema.index({ session: 1, idempotencyKey: 1 }, { unique: true });
recordingSchema.index({ session: 1, recordingType: 1, checksum: 1 }, { unique: true });
recordingSchema.index({ project: 1, uploadedAt: -1 });
recordingSchema.index({ site: 1, uploadedAt: -1 });
recordingSchema.index({ deletedAt: 1, expiresAt: 1 });
export const CallRecording = model('CallRecording', recordingSchema);
