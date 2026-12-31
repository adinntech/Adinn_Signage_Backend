import { Schema, model, type InferSchemaType } from 'mongoose';
import { storedFileSchema } from '../files/storedFile.schema';

/**
 * Shop-wise recce evidence and its two-stage review: ONE collection, ONE document per shop (Site).
 *
 *   RecceSubmission  the working record of the person who visits the shop. It holds everything of that shop:
 *     mediaItems / notes / installation   the content (boards, measurements, feasibility)
 *     photos[]    one entry per photo. The original file is never changed; an annotated copy is a separate file.
 *     versions[]  IMMUTABLE snapshot made at every submit (which photos, which measurements). Never edited.
 *     reviews[]   one decision per (versionNo, stage). A reviewer can decide only his own stage, only once.
 *     reworks[]   what a reviewer asked to fix, item by item, with resolved / open state.
 * The arrays are bounded per shop (at most `maxPhotos` photos, a handful of versions), so one document stays small. Every change to
 * them is ONE atomic update on this document (filter + positional operators), never a read-modify-write of a whole array.
 * Every event is also written to the existing AuditLog (entity "RecceSubmission") and read back as the timeline.
 */

export const REVIEW_STAGES = ['OPS', 'CS'] as const;
export type ReviewStage = (typeof REVIEW_STAGES)[number];
export const STAGE_LABEL: Record<ReviewStage, string> = { OPS: 'Recce Operations', CS: 'Client Servicing' };

export const RECCE_STATUSES = ['IN_PROGRESS', 'SUBMITTED', 'UNDER_REVIEW', 'APPROVED', 'REWORK_REQUIRED', 'REJECTED'] as const;
export type RecceStatus = (typeof RECCE_STATUSES)[number];

export const PHOTO_CATEGORIES = [
  'SHOP_FRONT', 'NAME_BOARD', 'LEFT_SIDE', 'RIGHT_SIDE', 'MEASUREMENT', 'MOUNTING_AREA', 'ELECTRICAL', 'EXISTING_BOARD', 'OBSTRUCTION', 'ADDITIONAL',
  // Mobile field flow (2026-11-21): the six GPS-tagged photos. SHOP_FRONT stays the "Front View" photo.
  'SIDE_VIEW', 'LONG_SHOT', 'ANNOTATED_VIEW', 'LOCATION_VIEW', 'ACCESS_PATH',
  // The seven photos of one board (2026-12-02): Front view, Left angle, Right angle, Back view, Close-up, Long shot, Surroundings.
  // Four of them reuse the keys above (SHOP_FRONT, LEFT_SIDE, RIGHT_SIDE, LONG_SHOT: only their labels changed). These three are NEW.
  // Values are only ever ADDED, never removed, renamed or re-meant: stored photos, versions, reviews, marks and rework items point at these keys,
  // and a draft save validates every stored photo against this list.
  'BACK_VIEW', 'CLOSE_UP', 'SURROUNDINGS',
  // Pictures the phone draws from the board's size (2026-11-27): the 2D drawing and the 3D view. One of each per board, stored with that board.
  'DRAWING_2D', 'VIEW_3D',
  // One picture of the whole shop (2026-12-31): stored shop-level (no mediaKey / unitKey), one is enough for the shop, never a board's own photo.
  'SHOP_OVERVIEW',
  // // Quantity-based units (2026-11-27): the seven photos of one board unit (with SHOP_FRONT, LEFT_SIDE, RIGHT_SIDE, LONG_SHOT).
  // 'BACK_VIEW', 'CLOSE_UP', 'SURROUNDINGS',
] as const;
export type PhotoCategory = (typeof PHOTO_CATEGORIES)[number];
/** The generated pictures of a board. They are not site photos: no GPS check, and they do not count against `maxPhotos`. */
export const RENDER_CATEGORIES = ['DRAWING_2D', 'VIEW_3D'] as const;
export const isRenderCategory = (c?: string | null) => (RENDER_CATEGORIES as readonly string[]).includes(c ?? '');
/**
 * The name shown for each category on the web, the phone and in rework / chat text. The seven photos of a board carry exactly the names the
 * phone's SignageCatalog.photoLabels uses (same spelling and case), so every screen reads the same.
 */
export const CATEGORY_LABEL: Record<PhotoCategory, string> = {
  SHOP_FRONT: 'Front view', NAME_BOARD: 'Shop Name Board', LEFT_SIDE: 'Left angle', RIGHT_SIDE: 'Right angle',
  MEASUREMENT: 'Measurement View', MOUNTING_AREA: 'Mounting Area', ELECTRICAL: 'Electrical Connection', EXISTING_BOARD: 'Existing Board',
  OBSTRUCTION: 'Obstruction / Site Issue', ADDITIONAL: 'Additional Photo',
  SIDE_VIEW: 'Side View', LONG_SHOT: 'Long shot', ANNOTATED_VIEW: 'Annotated View', LOCATION_VIEW: 'Location View', ACCESS_PATH: 'Access Path',
  BACK_VIEW: 'Back view', CLOSE_UP: 'Close-up', SURROUNDINGS: 'Surroundings',
  DRAWING_2D: '2D Drawing', VIEW_3D: '3D Preview',
  SHOP_OVERVIEW: 'Shop overview',
};
/** The shop-level overview photo: one per shop, stored without a board. */
export const SHOP_OVERVIEW_CATEGORY = 'SHOP_OVERVIEW';
/** The seven photos every board unit needs (default of RecceConfig.unitPhotoCategories). */
export const UNIT_PHOTO_CATEGORIES: PhotoCategory[] = ['SHOP_FRONT', 'BACK_VIEW', 'LEFT_SIDE', 'RIGHT_SIDE', 'LONG_SHOT', 'CLOSE_UP', 'SURROUNDINGS'];
export const PHOTO_SOURCES = ['LIVE_CAMERA', 'GALLERY'] as const;
export type PhotoSource = (typeof PHOTO_SOURCES)[number];

/** Installation feasibility. An unanswered field is NOT_ASSESSED, never NO. */
export const TRI_STATES = ['YES', 'NO', 'NOT_ASSESSED'] as const;
export type TriState = (typeof TRI_STATES)[number];
export const ELECTRICAL_ACCESS = ['AVAILABLE', 'NOT_AVAILABLE', 'NOT_ASSESSED'] as const;
/** The five answers the field person must give before submit. */
export const INSTALLATION_REQUIRED = ['ladderRequired', 'scaffoldingRequired', 'craneRequired', 'hydraRequired', 'manualInstallationPossible'] as const;

/** DRAFT: only the uploader sees it. SUBMITTED: part of a version. SUPERSEDED: replaced by a newer photo. REMOVED: soft-deleted with a reason. */
export const PHOTO_STATES = ['DRAFT', 'SUBMITTED', 'SUPERSEDED', 'REMOVED'] as const;
export type PhotoState = (typeof PHOTO_STATES)[number];

export const DECISIONS = ['PENDING', 'APPROVED', 'REJECTED', 'REWORK', 'VOID'] as const;
export type Decision = (typeof DECISIONS)[number];

/**
 * What a rework item asks the recce person to do. FIX_MEASUREMENT = correct the board size (width / height); FIX_QUANTITY and FIX_MEDIA_TYPE
 * (2026-11-24) ask for the board's quantity or media type to be checked and corrected. The three need no answer to resubmit.
 */
export const REWORK_ITEM_TYPES = ['REPLACE_PHOTO', 'ADDITIONAL_PHOTO', 'FIX_MEASUREMENT', 'FIX_QUANTITY', 'FIX_MEDIA_TYPE', 'OTHER'] as const;
export type ReworkItemType = (typeof REWORK_ITEM_TYPES)[number];

/** What a reviewer can mark on one board: the media type, the quantity or the size (width x height). */
export const BOARD_FIELDS = ['MEDIA_TYPE', 'QUANTITY', 'SIZE'] as const;
export type BoardField = (typeof BOARD_FIELDS)[number];
export const BOARD_FIELD_ITEM: Record<BoardField, ReworkItemType> = { MEDIA_TYPE: 'FIX_MEDIA_TYPE', QUANTITY: 'FIX_QUANTITY', SIZE: 'FIX_MEASUREMENT' };
/**
 * The checklist items of a review are marked too (2026-11-25): one answer and one remark PER ITEM. Each item belongs to a section of the phone app,
 * so a Rework / Rejected checklist item shows there with its own remark: BOARDS (size, quantity, media type), PHOTOS (angles, quality, GPS), SHOP (anything else).
 */
export const CHECK_SECTIONS = ['SHOP', 'PHOTOS', 'BOARDS', 'INSTALLATION'] as const;
export type CheckSection = (typeof CHECK_SECTIONS)[number];
export const CHECK_RULE: Record<string, { type: ReworkItemType; section: CheckSection }> = {
  measurements: { type: 'FIX_MEASUREMENT', section: 'BOARDS' }, media_type: { type: 'FIX_MEDIA_TYPE', section: 'BOARDS' }, quantity: { type: 'FIX_QUANTITY', section: 'BOARDS' },
  shop_front: { type: 'OTHER', section: 'PHOTOS' }, board_area: { type: 'OTHER', section: 'PHOTOS' }, angles: { type: 'OTHER', section: 'PHOTOS' }, quality: { type: 'OTHER', section: 'PHOTOS' }, gps: { type: 'OTHER', section: 'PHOTOS' },
  correct_shop: { type: 'OTHER', section: 'SHOP' }, client_req: { type: 'OTHER', section: 'SHOP' },
};
/** The rework item a checklist item turns into; a checklist item an Admin added later belongs to SHOP. */
export const checkRule = (key: string) => CHECK_RULE[key] ?? { type: 'OTHER' as ReworkItemType, section: 'SHOP' as CheckSection };
export const MARK_DECISIONS = ['APPROVED', 'REJECTED', 'REWORK'] as const;
export type MarkDecision = (typeof MARK_DECISIONS)[number];

/**
 * One physical piece of a board line (quantity 2 = Unit 1 and Unit 2), each with its own size, answers and photos (photos[].unitKey).
 * Optional: a board line without units is read as ONE unit made of its own width / height (older submissions).
 */
const fieldUnitSchema = new Schema(
  {
    key: { type: String, required: true, maxlength: 40 },
    unitNo: { type: Number, required: true, min: 1, max: 999 },
    width: { type: Number, min: 0, max: 100000 },
    height: { type: Number, min: 0, max: 100000 },
    unit: { type: String, enum: ['FT', 'IN', 'M', 'CM', 'MM'], default: 'FT' },
    installationType: { type: String, maxlength: 40 },
    answers: { type: [{ _id: false, key: { type: String, maxlength: 40 }, question: { type: String, maxlength: 200 }, answer: { type: String, maxlength: 500 } }], default: [] },
    notes: { type: String, maxlength: 500 },
  },
  { _id: false },
);

/** The field app's flat board line, as kept in each shop-level version snapshot. */
const fieldItemSchema = new Schema(
  {
    key: { type: String, required: true },
    name: { type: String, required: true, maxlength: 80 },
    quantity: { type: Number, default: 1, min: 1, max: 999 },
    width: { type: Number, min: 0, max: 100000 },
    height: { type: Number, min: 0, max: 100000 },
    unit: { type: String, enum: ['FT', 'IN', 'M', 'CM', 'MM'], default: 'FT' },
    notes: { type: String, maxlength: 500 },
    /**
     * One physical board per item. `key` is its permanent id (photos, reviews and rework point at it through `mediaKey`).
     * `mediaType` (the media type's short name as the person saw it, e.g. "GSB" or "ACP 2D") and `seq` give its readable number:
     * GSB seq 1 = "GSB-01". The label is permanent: a later rename of the media type does not change boards already numbered. Both are optional:
     * boards made before 2026-11-23 have neither and may carry a `quantity` above 1 (one line for several identical boards).
     */
    mediaType: { type: String, maxlength: 30 },
    seq: { type: Number, min: 1, max: 99 },
    sided: { type: String, enum: ['SINGLE', 'DOUBLE'] },
    condition: { type: String, enum: ['EXISTING', 'PROPOSED'] },
    position: { type: String, maxlength: 120 },
    installationNotes: { type: String, maxlength: 500 },
    /**
     * Per-board installation requirement (2026-11-24). `mediaCode` is the catalog code of the media type the board was made from (the name above
     * can be edited in the catalog later; boards keep the name they were made with). `installationType` is a catalog installation code and
     * `answers` holds the site questions' answers by question key. All optional: older boards have none of them.
     */
    mediaCode: { type: String, maxlength: 30 },
    installationType: { type: String, maxlength: 40 },
    answers: { type: Schema.Types.Mixed },
    units: { type: [fieldUnitSchema], default: undefined },
  },
  { _id: false },
);

const tri = { type: String, enum: TRI_STATES, default: 'NOT_ASSESSED' };
export const installationSchema = new Schema(
  {
    ladderRequired: tri,
    scaffoldingRequired: tri,
    craneRequired: tri,
    hydraRequired: tri,
    manualInstallationPossible: tri,
    electricalAccess: { type: String, enum: ELECTRICAL_ACCESS, default: 'NOT_ASSESSED' },
    installationHeightFt: { type: Number, min: 0, max: 500 },
    accessRestrictions: { type: [{ type: String, maxlength: 100 }], default: [] },
    obstruction: { type: String, maxlength: 300 },
    roadsideConstraints: { type: String, maxlength: 300 },
    safetyNotes: { type: String, maxlength: 500 },
    additionalEquipment: { type: [{ type: String, maxlength: 100 }], default: [] },
    notes: { type: String, maxlength: 500 },
  },
  { _id: false },
);

const flagSchema = new Schema({ code: String, message: String }, { _id: false });

/** One photo of the shop. Embedded in the submission; its `_id` is the photo id the apps and reviewers use. */
const photoSchema = new Schema({
  mediaKey: { type: String, default: '' },
  /** The board unit this photo belongs to (mediaItems[].units[].key). Empty = a shop-level photo (older submissions). */
  unitKey: { type: String, maxlength: 40 },
  category: { type: String, enum: PHOTO_CATEGORIES, required: true },
  caption: { type: String, default: '', maxlength: 300 },
  /** Stable "Front view #2" number: server-allocated per (shop, board, angle), never reused. Absent on older photos (see angleNumbers). */
  angleNo: { type: Number, min: 1 },
  order: { type: Number, default: 0 },
  state: { type: String, enum: PHOTO_STATES, default: 'DRAFT' },
  /** The original file as captured. Never replaced. */
  original: { type: storedFileSchema, required: true },
  /** A marked-up copy (annotations burnt in by the phone / web). The original stays untouched. */
  edited: { type: storedFileSchema },
  annotations: { type: Schema.Types.Mixed },
  /** What the device reported. Never trusted on its own: see flags. */
  capturedAt: Date,
  lat: Number,
  lng: Number,
  gpsAccuracy: Number,
  /** Where the picture came from. Unset on older photos. */
  source: { type: String, enum: PHOTO_SOURCES },
  device: { type: String, maxlength: 120 },
  width: Number,
  height: Number,
  flags: { type: [flagSchema], default: [] },
  uploadedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  /** Phone-made id: the same photo sent twice (retry, resumed upload) is stored once. */
  clientId: { type: String, maxlength: 80 },
  /** Which version first contained it. */
  version: Number,
  replaces: { type: Schema.Types.ObjectId },
  supersededBy: { type: Schema.Types.ObjectId },
  removedAt: Date,
  removedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  removeReason: String,
  createdAt: { type: Date, default: Date.now },
});

/** IMMUTABLE snapshot of one submit. `photos` / `added` / `removed` hold photo ids (entries of `photos[]`). */
const versionSchema = new Schema({
  version: { type: Number, required: true },
  submittedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  submittedAt: { type: Date, default: Date.now },
  /** The exact photos of this version. Later removals do not change this list; they are read from the photo state. */
  photos: [{ type: Schema.Types.ObjectId }],
  added: [{ type: Schema.Types.ObjectId }],
  removed: [{ type: Schema.Types.ObjectId }],
  mediaItems: { type: [fieldItemSchema], default: [] },
  notes: { type: String, default: '' },
  /** Immutable installation feasibility snapshot made at submit (absent on versions made before 2026-11-21). */
  installation: { type: installationSchema },
  /** The stages that must approve this version (from the configuration at the time of submit). */
  stages: [{ type: String, enum: REVIEW_STAGES }],
  /** Not used any more: review is never in turn order. Old versions may still hold `true`; it is ignored everywhere. */
  sequential: { type: Boolean, default: false },
  dueAt: Date,
  idempotencyKey: { type: String, maxlength: 80 },
});

/** One decision of one stage on one version. A reviewer can decide only his own stage, only once. */
const reviewSchema = new Schema({
  versionNo: { type: Number, required: true },
  stage: { type: String, enum: REVIEW_STAGES, required: true },
  decision: { type: String, enum: DECISIONS, default: 'PENDING' },
  reviewer: { type: Schema.Types.ObjectId, ref: 'User' },
  reviewerRole: String,
  decidedAt: Date,
  comment: { type: String, default: '', maxlength: 2000 },
  checklist: [{ _id: false, key: String, label: String, passed: Boolean }],
  /** An Admin decided for this stage: who and why are kept. */
  override: { type: new Schema({ by: { type: Schema.Types.ObjectId, ref: 'User' }, reason: String }, { _id: false }) },
  /** Earlier answers of this stage, oldest first. A stage that approved may later change its decision (see `changeDecision`); the answer it replaced is kept here. */
  history: [{ _id: false, decision: String, reviewer: { type: Schema.Types.ObjectId, ref: 'User' }, reviewerRole: String, decidedAt: Date, comment: { type: String, default: '' }, changedAt: Date }],
  /** Rejection only: what was rejected (photos, measurements or both) and the reviewer's optional voice note. */
  rejectMode: { type: String, enum: ['PHOTO', 'MEASUREMENT', 'BOTH'] },
  voiceNote: { type: storedFileSchema },
});

/** What a reviewer asked to fix, item by item. */
const reworkSchema = new Schema({
  versionNo: Number,
  stage: { type: String, enum: REVIEW_STAGES, required: true },
  kind: { type: String, enum: ['REWORK', 'ADDITIONAL'], required: true },
  instructions: { type: String, required: true, maxlength: 2000 },
  items: [
    {
      _id: { type: Schema.Types.ObjectId, auto: true },
      type: { type: String, enum: REWORK_ITEM_TYPES, required: true },
      category: { type: String, enum: PHOTO_CATEGORIES },
      mediaKey: String,
      /** The unit of the board the item is about (a FIX_MEASUREMENT of Unit 2); absent = the whole board. */
      unitKey: { type: String, maxlength: 40 },
      photo: { type: Schema.Types.ObjectId },
      note: { type: String, maxlength: 500 },
      /** A REPLACE_PHOTO item the reviewer REJECTED on the review screen: the photo is shown "Rejected" with `note` as the reason (same work for the recce person: retake it). */
      rejected: { type: Boolean, default: false },
      /** A reworked checklist item (type OTHER, or FIX_* for size / quantity / media type): the phone shows it in this section, with `label` and `note` (the reviewer's own remark for that item). */
      section: { type: String, enum: CHECK_SECTIONS },
      label: String,
      resolved: { type: Boolean, default: false },
      resolvedInVersion: Number,
    },
  ],
  status: { type: String, enum: ['OPEN', 'RESOLVED', 'CLOSED'], default: 'OPEN' },
  requestedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  resolvedAt: Date,
  createdAt: { type: Date, default: Date.now },
});

/**
 * A reviewer's answer on ONE thing of ONE version: a photo (`photo`) or one field of a board (`mediaKey` + `field`). One entry per
 * (version, stage, thing); changing it (Approved -> Rejected and so on) keeps the earlier answer, with its reason, in `history`.
 * `sent` turns true when the stage's REWORK decision carried it to the recce person. A reason is mandatory for REJECTED / REWORK.
 */
const markSchema = new Schema({
  versionNo: { type: Number, required: true },
  stage: { type: String, enum: REVIEW_STAGES, required: true },
  photo: { type: Schema.Types.ObjectId },
  mediaKey: { type: String, default: '' },
  /** A board field mark about ONE unit of the board (SIZE of Unit 2): the unit's key. Absent = the whole board (media type, quantity, or the size of every unit). */
  unitKey: { type: String, maxlength: 40 },
  field: { type: String, enum: BOARD_FIELDS },
  /** A checklist item (its key), when the mark is about one. */
  check: String,
  decision: { type: String, enum: MARK_DECISIONS, required: true },
  reason: { type: String, default: '', maxlength: 500 },
  reviewer: { type: Schema.Types.ObjectId, ref: 'User' },
  reviewerRole: String,
  at: { type: Date, default: Date.now },
  sent: { type: Boolean, default: false },
  history: [{ _id: false, decision: String, reason: { type: String, default: '' }, reviewer: { type: Schema.Types.ObjectId, ref: 'User' }, reviewerRole: String, at: Date, changedAt: Date }],
});

/**
 * Project Approval: one reviewer stage's decision on ONE photo or ONE board measurement of ONE version. At most one row per
 * (versionNo, stage, kind, ref); a newer version starts with no rows, so an old decision never approves the latest version.
 */
export const ITEM_KINDS = ['PHOTO', 'MEASUREMENT'] as const;
const itemReviewSchema = new Schema({
  versionNo: { type: Number, required: true },
  stage: { type: String, enum: REVIEW_STAGES, required: true },
  kind: { type: String, enum: ITEM_KINDS, required: true },
  /** Photo id (PHOTO) or the board item key (MEASUREMENT). */
  ref: { type: String, required: true, maxlength: 40 },
  decision: { type: String, enum: ['APPROVED', 'REJECTED'], required: true },
  reason: { type: String, default: '', maxlength: 500 },
  reviewer: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  reviewerRole: String,
  decidedAt: { type: Date, default: Date.now },
});

/* ------------------------------------------------ media items → units (the shop's record) ------------------------------------------------ */
/**
 * The shop's boards, one entry per media line: mediaItems[] → units[] (quantity 2 = SS-01 and SS-02). Every unit holds its own
 * measurement, answers, photos, versions, reviews (one per version and stage) and reworks. Unit 1 can be approved on V1 while
 * Unit 2 is sent back and comes again as V2. The field app (unchanged) still sends the flat working copy (top-level photos /
 * versions); the backend merges its draft into these units and turns every submit into unit versions (recceReview.units).
 * The shop status, pending stage, shop-level reviews and the field app's rework list are rolled up from the units.
 */
export const UNIT_STATUSES = ['DRAFT', 'SUBMITTED', 'UNDER_REVIEW', 'APPROVED', 'REWORK', 'REJECTED'] as const;
export type UnitStatus = (typeof UNIT_STATUSES)[number];
/** REVERTED: an approval taken back by a reviewer (a separate entry: the approval itself stays in the history). */
export const UNIT_DECISIONS = ['PENDING', 'APPROVED', 'REJECTED', 'VOID', 'REVERTED'] as const;
export const MEASURE_FIELDS = ['width', 'height', 'both'] as const;
export const SIDE_TYPES = ['SINGLE', 'DOUBLE'] as const;
export const INSTALLATION_TYPES = ['WALL_MOUNT', 'PROJECTION_MOUNT', 'ROOF_TOP', 'GLASS_PASTING', 'WALL_PASTING', 'POLE_MOUNT', 'OTHER'] as const;
export const REWORK_STATES = ['OPEN', 'RESUBMITTED', 'CANCELLED'] as const;

const measurementSchema = new Schema({ width: Number, height: Number, unit: { type: String, enum: ['FT', 'IN', 'M', 'CM', 'MM'], default: 'FT' } }, { _id: false });
const answerSchema = new Schema({ questionId: { type: String, maxlength: 40 }, question: { type: String, maxlength: 200 }, answer: { type: String, maxlength: 500 } }, { _id: false });

/** IMMUTABLE snapshot of one unit submission. */
const unitVersionSchema = new Schema(
  {
    version: { type: Number, required: true },
    /** The shop submit (field app version) this unit version came from. */
    shopVersion: Number,
    submittedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    submittedAt: Date,
    // A free catalog installation code (eg "wall_mount"), as the phone sends it per unit (2026-12-05). Older values (WALL_MOUNT ...) stay valid.
    installationType: { type: String, maxlength: 40 },
    measurement: { type: measurementSchema },
    answers: { type: [answerSchema], default: [] },
    photoIds: [{ type: Schema.Types.ObjectId }],
    /** What changed against the previous version: measurement.width, measurement.height, installationType, answers.<id>, photos.<CATEGORY>. */
    changedFields: { type: [String], default: [] },
  },
  { _id: false },
);

/** One stage's decision on one unit version. Decided once; VOID when the other stage already sent the unit back. */
const unitReviewSchema = new Schema(
  {
    version: { type: Number, required: true },
    stage: { type: String, enum: REVIEW_STAGES, required: true },
    decision: { type: String, enum: UNIT_DECISIONS, default: 'PENDING' },
    reviewer: { type: Schema.Types.ObjectId, ref: 'User' },
    reviewerRole: String,
    decidedAt: Date,
    comment: { type: String, default: '', maxlength: 2000 },
    checklist: [{ _id: false, key: String, label: String, passed: Boolean }],
    rejectMode: { type: String, enum: ['PHOTO', 'MEASUREMENT', 'BOTH'] },
    /** The rework this rejection / revert opened (reworks[].reworkId). */
    reworkId: String,
    /** Revert only: why the approval was taken back. */
    revertReason: { type: String, maxlength: 200 },
    voiceNote: { type: storedFileSchema },
    override: { type: new Schema({ by: { type: Schema.Types.ObjectId, ref: 'User' }, reason: String }, { _id: false }) },
  },
  { _id: false },
);

/** What a rejection asked to fix in one unit: a photo or the measurement (Q&A is not rejected). */
const reworkItemSchema = new Schema(
  {
    kind: { type: String, enum: ITEM_KINDS, required: true },
    photoId: { type: Schema.Types.ObjectId },
    category: { type: String, enum: PHOTO_CATEGORIES },
    field: { type: String, enum: MEASURE_FIELDS },
    reason: { type: String, required: true, maxlength: 500 },
  },
  { _id: false },
);
const unitReworkSchema = new Schema(
  {
    reworkId: { type: String, required: true },
    sourceVersion: { type: Number, required: true },
    stage: { type: String, enum: REVIEW_STAGES, required: true },
    requestedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    requestedAt: Date,
    status: { type: String, enum: REWORK_STATES, default: 'OPEN' },
    items: { type: [reworkItemSchema], default: [] },
    resolvedInVersion: Number,
    resolvedAt: Date,
  },
  { _id: false },
);

const mediaUnitSchema = new Schema(
  {
    /** SS-01 / DS-02: side prefix + unit number, unique inside its media item. */
    unitId: { type: String, required: true, maxlength: 20 },
    unitNo: { type: Number, required: true, min: 1, max: 999 },
    /** The key the field app uses for this unit (eg m1-u1), so its photos and answers land on the right unit. */
    fieldKey: { type: String, maxlength: 40 },
    status: { type: String, enum: UNIT_STATUSES, default: 'DRAFT' },
    currentVersion: { type: Number, default: 0 },
    approvedAt: Date,
    installationType: { type: String, maxlength: 40 },
    measurement: { type: measurementSchema },
    answers: { type: [answerSchema], default: [] },
    notes: { type: String, maxlength: 500 },
    /** Corrected measurement saved by the field person for an OPEN measurement rework, not sent yet (becomes the next unit version on Send). */
    correctionDraft: { type: new Schema({ measurement: { type: measurementSchema }, savedAt: Date, savedBy: { type: Schema.Types.ObjectId, ref: 'User' } }, { _id: false }), default: undefined },
    /** Every photo of this unit, old and new (same id and stored file as the field app's photo; never overwritten). */
    photos: { type: [photoSchema], default: [] },
    versions: { type: [unitVersionSchema], default: [] },
    reviews: { type: [unitReviewSchema], default: [] },
    reworks: { type: [unitReworkSchema], default: [] },
  },
  { _id: false },
);

const mediaItemSchema = new Schema(
  {
    mediaKey: { type: String, required: true, maxlength: 20 },
    /** GSP, VINYL, … (from the field app's board name). */
    mediaType: { type: String, maxlength: 40 },
    sideType: { type: String, enum: SIDE_TYPES, default: 'SINGLE' },
    quantity: { type: Number, default: 1, min: 1, max: 999 },
    /** The board name as the field app shows it (eg "GSP Board"). */
    name: { type: String, maxlength: 80 },
    condition: { type: String, enum: ['EXISTING', 'PROPOSED'] },
    position: { type: String, maxlength: 120 },
    notes: { type: String, maxlength: 500 },
    installationNotes: { type: String, maxlength: 500 },
    units: { type: [mediaUnitSchema], default: [] },
    /**
     * Fields of the per-board flow that the unit record has no place for (kept so the phone's board numbering and per-board installation
     * survive the unit storage): `seq` (GSB-01), `mediaCode` (catalog code), `installationType` (catalog code) and the site-question `answers`.
     */
    seq: { type: Number, min: 1, max: 99 },
    mediaCode: { type: String, maxlength: 30 },
    installationType: { type: String, maxlength: 40 },
    answers: { type: Schema.Types.Mixed },
  },
  { _id: false },
);

const submissionSchema = new Schema(
  {
    project: { type: Schema.Types.ObjectId, ref: 'Project', required: true, index: true },
    site: { type: Schema.Types.ObjectId, ref: 'Site', required: true, unique: true },
    /** The mobile login doing this shop. A shop given to another person later is a recorded reassignment. */
    assignee: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    channel: { type: String, enum: ['VENDOR', 'IN_HOUSE'] },
    vendor: { type: Schema.Types.ObjectId, ref: 'Vendor', index: true },
    status: { type: String, enum: RECCE_STATUSES, default: 'IN_PROGRESS', index: true },
    /** Number of the latest submitted version (0 = never submitted). */
    currentVersion: { type: Number, default: 0 },
    mediaItems: { type: [mediaItemSchema], default: [] },
    /** Short-lived guards (timestamps, never a history): refusal being recorded / media being written. See submitRefusal and saveDraft. */
    refusalClaimAt: { type: Date },
    mediaWritingAt: { type: Date },
    notes: { type: String, default: '', maxlength: 2000 },
    /** The shop's GST number as the recce person typed it (checksum-valid, upper case; empty = none) and what the GST portal said about it. */
    gstNumber: { type: String, default: '', maxlength: 15 },
    gstCheck: {
      type: new Schema({ gstin: String, state: String, legalName: String, tradeName: String, status: String, message: String, stateName: String, checkedAt: String, pan: String, address: String, entityType: String, registrationDate: String, source: String }, { _id: false }),
      default: undefined,
    },
    /** Installation feasibility (draft, editable while the shop is open). Copied into each version at submit. */
    installation: { type: installationSchema },
    /**
     * Phone-only detail of each board (per-unit data, photo markings): { [boardKey]: { v, data, updatedAt, updatedBy } }.
     * Kept outside mediaItems so versions, audit, review reads and old app builds never see or erase it.
     * select:false: only shopDetail asks for it with '+boardDetails'.
     */
    boardDetails: { type: Schema.Types.Mixed, select: false },
    photos: { type: [photoSchema], default: [] },
    versions: { type: [versionSchema], default: [] },
    reviews: { type: [reviewSchema], default: [] },
    reworks: { type: [reworkSchema], default: [] },
    /** Per-photo / per-board answers of the reviewers, every version (see markSchema). */
    marks: { type: [markSchema], default: [] },
    itemReviews: { type: [itemReviewSchema], default: [] },
    /** Unit counts rolled up from mediaItems[].units. */
    summary: { units: Number, approved: Number, underReview: Number, rework: Number, draft: Number },
    startedAt: Date,
    submittedAt: Date,
    /** Optional named reviewers per stage (set by Operations / Admin). */
    reviewers: { OPS: { type: Schema.Types.ObjectId, ref: 'User' }, CS: { type: Schema.Types.ObjectId, ref: 'User' } },
    priority: { type: String, enum: ['LOW', 'NORMAL', 'HIGH'], default: 'NORMAL' },
    attempts: { type: Number, default: 0 },
    finalApprovedAt: Date,
    /** The review stage waiting for a decision right now (null when nobody has to act), and when the review is due. */
    pendingStage: { type: String, enum: [...REVIEW_STAGES, null], default: null, index: true },
    dueAt: { type: Date, index: true },
    /** Bumped on every state change: the compare-and-set guard that makes the workflow transitions atomic. */
    rev: { type: Number, default: 0 },
    /** Last angle number handed out per `<mediaKey>__<category>` (only ever grows, so a deleted photo's number is never reused). */
    angleSeq: { type: Schema.Types.Mixed },
    /**
     * Optional contact of the sales manager for THIS shop of THIS project (the submission is 1:1 with the shop). Every field is optional and
     * independent; none of it takes part in readiness, review or submit. Additive (absent on older shops). The card is a supporting
     * document, never site evidence: it is not in `photos[]` and never copied into versions.
     */
    salesManager: {
      type: new Schema(
        {
          name: { type: String, default: '', maxlength: 120 },
          email: { type: String, default: '', maxlength: 254 },
          phone: { type: String, default: '', maxlength: 10 },
          card: { type: storedFileSchema, default: undefined },
          updatedAt: Date,
          updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
        },
        { _id: false },
      ),
      default: undefined,
    },
    /**
     * The final report PDF of a submitted version (built on the phone, stored by the configured storage provider). One per
     * (versionNo, scope, lang): a retry finds the existing one. Earlier versions' PDFs are never replaced. Additive (absent on older shops).
     */
    reports: {
      type: [
        new Schema(
          {
            versionNo: { type: Number, required: true, min: 1 },
            scope: { type: String, required: true, maxlength: 40 },
            lang: { type: String, enum: ['en', 'ta'], default: 'en' },
            file: { type: storedFileSchema, required: true },
            uploadedBy: { type: Schema.Types.ObjectId, ref: 'User' },
            createdAt: { type: Date, default: Date.now },
          },
        ),
      ],
      default: undefined,
    },
  },
  { timestamps: true },
);
submissionSchema.index({ project: 1, status: 1 });
export const RecceSubmission = model('RecceSubmission', submissionSchema);
export type SubmissionDoc = InferSchemaType<typeof submissionSchema>;
/** The embedded parts, as stored. */
export type PhotoEntry = SubmissionDoc['photos'][number];
export type VersionEntry = SubmissionDoc['versions'][number];
export type ReviewEntry = SubmissionDoc['reviews'][number];
export type ReworkEntry = SubmissionDoc['reworks'][number];
export type MarkEntry = SubmissionDoc['marks'][number];

/** Single configuration document: review order, checklist, required photos per media type, SLA. Edited by Admin. */
const configSchema = new Schema(
  {
    key: { type: String, unique: true, default: 'default' },
    stages: { type: [{ type: String, enum: REVIEW_STAGES }], default: ['OPS', 'CS'] },
    // false = both stages get the shop at the same time and decide in any order (default since 2026-11-23). true = the second stage waits for the first.
    sequential: { type: Boolean, default: false },
    allowRetryAfterReject: { type: Boolean, default: false },
    slaHours: { type: Number, default: 24 },
    // Each board has its own seven photos (up to 12 boards): 100 is the most the settings screen accepts.
    maxPhotos: { type: Number, default: 100 },
    requireGps: { type: Boolean, default: false },
    checklist: {
      type: [{ _id: false, key: String, label: String, stage: { type: String, enum: [...REVIEW_STAGES, 'ALL'], default: 'ALL' }, gps: Boolean }],
      default: [
        { key: 'correct_shop', label: 'Correct shop', stage: 'ALL' },
        { key: 'shop_front', label: 'Shop front visible', stage: 'ALL' },
        { key: 'board_area', label: 'Board area visible', stage: 'ALL' },
        { key: 'angles', label: 'Required angles captured', stage: 'OPS' },
        { key: 'measurements', label: 'Measurements available', stage: 'OPS' },
        { key: 'media_type', label: 'Media type correct', stage: 'ALL' },
        { key: 'quantity', label: 'Required quantity verified', stage: 'ALL' },
        { key: 'quality', label: 'Photo quality acceptable', stage: 'OPS' },
        { key: 'gps', label: 'GPS evidence available', stage: 'OPS', gps: true },
        { key: 'client_req', label: 'Client requirement matched', stage: 'CS' },
      ],
    },
    /** Required photo categories. `default` applies to every media type; a key matching a media name (lower case, contains) overrides it. */
    /** Quantity-based units: the photos every unit needs and the questions asked per unit. */
    unitPhotoCategories: { type: [{ type: String, enum: PHOTO_CATEGORIES }], default: UNIT_PHOTO_CATEGORIES },
    unitQuestions: {
      type: [{ _id: false, key: String, label: String, type: { type: String, enum: ['YES_NO', 'TEXT', 'NUMBER', 'SELECT'], default: 'TEXT' }, options: [String], required: Boolean }],
      default: [
        { key: 'existing_board', label: 'Is there an existing board at this position?', type: 'YES_NO', required: true },
        { key: 'mounting_surface', label: 'Mounting surface', type: 'SELECT', options: ['Brick wall', 'Concrete', 'Glass', 'Metal sheet', 'Wood'], required: true },
        { key: 'power_available', label: 'Is power available within 5 ft?', type: 'YES_NO', required: true },
        { key: 'visibility', label: 'Board visibility from the road', type: 'SELECT', options: ['Clear', 'Partly blocked', 'Blocked'], required: true },
        { key: 'ladder_height', label: 'Installation height (ft)', type: 'NUMBER', required: false },
        { key: 'remarks', label: 'Remarks', type: 'TEXT', required: false },
      ],
    },
    requiredPhotos: { type: Schema.Types.Mixed, default: { default: ['SHOP_FRONT', 'NAME_BOARD'], measurement: ['SHOP_FRONT', 'NAME_BOARD', 'MEASUREMENT'] } },
  },
  { timestamps: true },
);
export const RecceConfig = model('RecceConfig', configSchema);

/** When a person last opened one shop's thread: messages from others after this moment are unread. One row per (shop, person). */
const threadReadSchema = new Schema(
  {
    project: { type: Schema.Types.ObjectId, ref: 'Project', required: true, index: true },
    site: { type: Schema.Types.ObjectId, ref: 'Site', required: true },
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    lastReadAt: { type: Date, required: true },
  },
  { timestamps: true },
);
threadReadSchema.index({ site: 1, user: 1 }, { unique: true });
export const RecceThreadRead = model('RecceThreadRead', threadReadSchema);

/**
 * Client approval of one approved board unit (after OPS or CS approved it). Kept apart from the unit review so the recce flow is untouched.
 * One row per (shop, unit key "boardKey|unitKey"). `status` / `measurement` are the client's current answer; `history` is every client
 * change in order (Client V1, V2 …). A REVERTED entry undoes the latest live entry (that entry gets `reverted: true`).
 * A client rejection is a final drop: the board leaves the client Excel / PPT, no rework.
 */
export const CLIENT_STATUSES = ['PENDING', 'APPROVED', 'REJECTED'] as const;
export const CLIENT_ACTIONS = ['APPROVED', 'REJECTED', 'RESIZED', 'REVERTED'] as const;
const clientEntrySchema = new Schema(
  {
    no: { type: Number, required: true },
    action: { type: String, enum: CLIENT_ACTIONS, required: true },
    /** The client state after this entry. */
    status: { type: String, enum: CLIENT_STATUSES, required: true },
    measurement: { type: measurementSchema },
    sqft: Number,
    /** The team-approved size at that moment (to show old → new). */
    teamMeasurement: { type: measurementSchema },
    reason: { type: String, maxlength: 500 },
    reverted: { type: Boolean, default: false },
    by: { type: Schema.Types.ObjectId, ref: 'User' },
    byName: String,
    byRole: String,
    at: { type: Date, required: true },
  },
  { _id: false },
);
const clientDecisionSchema = new Schema(
  {
    project: { type: Schema.Types.ObjectId, ref: 'Project', required: true, index: true },
    site: { type: Schema.Types.ObjectId, ref: 'Site', required: true },
    key: { type: String, required: true, maxlength: 90 },
    status: { type: String, enum: CLIENT_STATUSES, default: 'PENDING' },
    measurement: { type: measurementSchema },
    history: { type: [clientEntrySchema], default: [] },
  },
  { timestamps: true },
);
clientDecisionSchema.index({ site: 1, key: 1 }, { unique: true });
export const ClientBoardDecision = model('ClientBoardDecision', clientDecisionSchema);
