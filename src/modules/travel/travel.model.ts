import { Schema, model } from 'mongoose';
import { storedFileSchema } from '../files/storedFile.schema';

/**
 * In-house travel evidence (2026-12-15). WebApp-only cross-verification of the odometer against the Recce Engine petrol estimate.
 * It never touches suspense, bills, returns, vendor payment or the cost plan: nothing here is a payment or an expense.
 * Money is integer paise; distance is stored in hundredths of a km (no float drift).
 */
/**
 * BIKE / PUBLIC_TRANSPORT / BOTH: first selector (2026-12-15), kept for history and old apps.
 * Current selector (2026-12-16, three options): WITH_BIKE (start odometer), PUBLIC_TRANSPORT (no odometer, no bike journey),
 * BOTH (odometer at Start only when starting on the bike; separate bike journeys while the session runs).
 * WITH_BIKE / WITHOUT_BIKE: two-option selector of the previous app version. WITHOUT_BIKE no longer starts a new bike journey
 * (an already open one can still be ended);
 * WITHOUT_BIKE says nothing about public transport (the person may walk, take a bus, or ride later).
 */
export const TRAVEL_MODES = ['BIKE', 'PUBLIC_TRANSPORT', 'BOTH', 'WITH_BIKE', 'WITHOUT_BIKE'] as const;
export type TravelMode = (typeof TRAVEL_MODES)[number];
export const TRAVEL_STATES = ['TRAVEL_IN_PROGRESS', 'RETURN_TRAVEL_PENDING', 'TRAVEL_COMPLETED'] as const;
export const REVIEW_STATUSES = ['VERIFIED', 'CORRECTION_REQUIRED', 'REJECTED'] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];
export const JOURNEY_STATUSES = ['ACTIVE', 'CLOSED', 'INCOMPLETE'] as const;

/** One odometer photo with the numbers the person typed and the fix read for that very photo (never copied from EXIF). */
const evidenceSchema = new Schema(
  {
    photo: { type: storedFileSchema, required: true },
    kmHundredths: { type: Number, required: true, min: 0 },
    capturedAt: { type: Date, required: true },
    receivedAt: { type: Date, required: true },
    gps: {
      lat: { type: Number, required: true },
      lng: { type: Number, required: true },
      accuracy: { type: Number, required: true },
      provider: String,
      fixAt: { type: Date, required: true },
      mock: { type: Boolean, default: false },
    },
    flags: { type: [String], default: [] },
    deviceId: String,
  },
  { _id: false },
);

/** A replaced piece of evidence (after "Request Correction"): the old one is kept, never erased. */
const supersededSchema = new Schema(
  { side: { type: String, enum: ['START', 'END'] }, evidence: evidenceSchema, replacedAt: Date, evidenceVersion: Number },
  { _id: false },
);

const bikeJourneySchema = new Schema(
  {
    record: { type: Schema.Types.ObjectId, ref: 'TravelRecord', required: true, index: true },
    project: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    /** The Start-End work session the journey belongs to; null for a return journey after the project was completed. */
    session: { type: Schema.Types.ObjectId, ref: 'ProjectWorkSession', default: null },
    kind: { type: String, enum: ['PROJECT', 'RETURN'], required: true },
    seq: { type: Number, required: true },
    status: { type: String, enum: JOURNEY_STATUSES, default: 'ACTIVE' },
    start: { type: evidenceSchema, required: true },
    end: { type: evidenceSchema, default: null },
    distanceHundredths: { type: Number, default: null },
    /** Rate snapshot taken when the journey is closed (paise per km). A later rate change never moves it. */
    ratePaise: { type: Number, default: null },
    amountPaise: { type: Number, default: null },
    flags: { type: [String], default: [] },
    superseded: { type: [supersededSchema], default: [] },
    startKey: { type: String, required: true },
    endKey: { type: String, default: null },
    closedBy: { type: String, enum: ['PERSON', 'FORCE_END', null], default: null },
    rev: { type: Number, default: 0 },
  },
  { timestamps: true },
);
bikeJourneySchema.index({ user: 1, startKey: 1 }, { unique: true });
// One bike, one rider, one journey at a time (across every project).
bikeJourneySchema.index({ user: 1 }, { unique: true, partialFilterExpression: { status: 'ACTIVE' }, name: 'one_active_journey_per_user' });
bikeJourneySchema.index({ record: 1, seq: 1 }, { unique: true });
bikeJourneySchema.index({ user: 1, endKey: 1 }, { unique: true, partialFilterExpression: { endKey: { $type: 'string' } } });
export const BikeJourney = model('BikeJourney', bikeJourneySchema);

const historySchema = new Schema(
  {
    at: { type: Date, required: true },
    by: { type: Schema.Types.ObjectId, ref: 'User' },
    role: String,
    action: { type: String, required: true },
    journey: Schema.Types.ObjectId,
    reason: String,
    evidenceVersion: Number,
    amountPaise: Number,
    /** 2026-12-24: AMOUNT_CHANGED_*: the approved amount before the change (amountPaise = after). */
    fromPaise: Number,
  },
  { _id: false },
);

/** One per employee and project. Each Start-End session keeps its own travel mode in `sessions[]`. */
const travelRecordSchema = new Schema(
  {
    project: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    sessions: {
      type: [{ session: { type: Schema.Types.ObjectId, ref: 'ProjectWorkSession' }, mode: { type: String, enum: TRAVEL_MODES }, startKey: String, startedAt: Date, _id: false }],
      default: [],
    },
    /** Most recent mode, for display. */
    mode: { type: String, enum: TRAVEL_MODES, required: true },
    returnTravel: {
      declared: { type: Boolean, default: false },
      declaredAt: Date,
      closedAt: Date,
      /** The person said there is no (further) return bike travel. No mileage is created for it. */
      noFurther: { type: Boolean, default: false },
    },
    /** Bumped whenever evidence is added or replaced; a verification refers to one version. */
    evidenceVersion: { type: Number, default: 1 },
    review: {
      status: { type: String, enum: [...REVIEW_STATUSES, null], default: null },
      by: { type: Schema.Types.ObjectId, ref: 'User' },
      role: String,
      at: Date,
      remarks: String,
      verifiedEvidenceVersion: Number,
      verifiedAmountPaise: Number,
      /** Engine estimate read at verification time (read only copy for history). */
      engineSnapshot: { amountPaise: Number, source: String, versionNo: Number },
      /** Phase 9 (additive): odometer vs Ops-approved distance, reason and the GPS distance snapshot at verification (never money). */
      distance: { type: Schema.Types.Mixed, default: undefined },
      correctionJourney: { type: Schema.Types.ObjectId },
      correctionSide: { type: String, enum: ['START', 'END', 'BOTH', null], default: null },
    },
    /**
     * 2026-12-23: petrol approval chain after Operations verify the evidence: HEAD (waiting Operation Head) -> CMD (waiting CMD)
     * -> APPROVED (CMD final). Null = not verified yet. A Head / CMD rejection sets review.status REJECTED and keeps rejectedStage.
     */
    approval: {
      stage: { type: String, enum: ['HEAD', 'CMD', 'APPROVED', null], default: null },
      headBy: { type: Schema.Types.ObjectId, ref: 'User' },
      headAt: Date,
      headRemarks: String,
      cmdBy: { type: Schema.Types.ObjectId, ref: 'User' },
      cmdAt: Date,
      cmdRemarks: String,
      rejectedStage: { type: String, enum: ['HEAD', 'CMD', null], default: null },
      /**
       * 2026-12-24 (Stage E): at CMD's final approval the petrol amount is paid like a bill: WITHIN = settled from the cash the
       * person holds; ADJUST = from the pending release (paid back with it, settled when it is released); PAY = above the
       * allocation (petrol overflow), released by CMD ("Release overflow amount") and then marked paid. Paise.
       */
      withinPaise: Number,
      adjustPaise: Number,
      adjustDonePaise: Number,
      adjustedAt: Date,
      payPaise: Number,
      paidAt: Date,
      paidBy: { type: Schema.Types.ObjectId, ref: 'User' },
      settlement: { type: [Schema.Types.Mixed], default: undefined },
    },
    /**
     * 2026-12-24 batches: each CMD final approval locks the journeys it covered as one batch and keeps how that batch is paid
     * (WITHIN from cash / ADJUST from the pending release / PAY above the allocation, released by CMD). Journeys after it make a
     * new claim (only the journeys no batch covers), verified and approved again. The approval.* money fields above are legacy.
     */
    batches: {
      type: [{
        no: { type: Number, required: true },
        journeys: { type: [Schema.Types.ObjectId], default: [] },
        evidenceVersion: Number,
        claimedPaise: Number,
        approvedPaise: Number,
        headBy: { type: Schema.Types.ObjectId, ref: 'User' }, headAt: Date,
        cmdBy: { type: Schema.Types.ObjectId, ref: 'User' }, cmdAt: Date,
        withinPaise: Number, adjustPaise: Number, adjustDonePaise: Number, adjustedAt: Date,
        payPaise: Number, paidAt: Date, paidBy: { type: Schema.Types.ObjectId, ref: 'User' },
        settlement: { type: [Schema.Types.Mixed], default: undefined },
      }],
      default: undefined,
    },
    history: { type: [historySchema], default: [] },
    rev: { type: Number, default: 0 },
  },
  { timestamps: true },
);
travelRecordSchema.index({ project: 1, user: 1 }, { unique: true });
travelRecordSchema.index({ user: 1, 'returnTravel.declared': 1 });
export const TravelRecord = model('TravelRecord', travelRecordSchema);
