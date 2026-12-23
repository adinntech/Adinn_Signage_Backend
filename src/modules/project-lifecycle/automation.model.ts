import { Schema, model } from 'mongoose';

/** One execution of a scheduled job stage for one business date. The unique `key` is the multi-instance / restart lock and the run history. */
const runSchema = new Schema(
  {
    key: { type: String, required: true, unique: true }, // e.g. REMINDER_1:2026-12-16, ESCALATION:2026-12-16, AUTO_END:2026-12-16
    job: { type: String, enum: ['REMINDER_1', 'REMINDER_2', 'REMINDER_3', 'ESCALATION', 'AUTO_END'], required: true },
    businessDate: { type: String, required: true },
    status: { type: String, enum: ['RUNNING', 'DONE', 'SKIPPED_LATE'], required: true },
    scheduledAt: { type: Date, required: true },
    startedAt: { type: Date, required: true },
    finishedAt: { type: Date, default: null },
    counts: { type: Schema.Types.Mixed, default: null },
    /** True when the stage ran after its grace window (backend was down / asleep): a one-time catch-up, never a burst. */
    catchUp: { type: Boolean, default: false },
  },
  { timestamps: true },
);
export const AutomationRun = model('AutomationRun', runSchema);

export const REMINDER_STAGES = ['REMINDER_1', 'REMINDER_2', 'REMINDER_3', 'ESCALATION'] as const;
export type ReminderStage = (typeof REMINDER_STAGES)[number];

/**
 * What was done for one (person, project, business date, stage): the reminder trail Recce Operations reads. `SUBMITTED` = handed to the
 * notification service (the in-app record exists; phone push is tracked on the notification itself) - never "delivered".
 */
const reminderSchema = new Schema(
  {
    key: { type: String, required: true, unique: true }, // project:user:date:stage
    project: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    channel: { type: String, enum: ['VENDOR', 'IN_HOUSE'], required: true },
    businessDate: { type: String, required: true },
    stage: { type: String, enum: REMINDER_STAGES, required: true },
    status: { type: String, enum: ['SUBMITTED', 'FAILED', 'SKIPPED'], required: true },
    reason: { type: String, default: null },
    scheduledAt: { type: Date, required: true },
    processedAt: { type: Date, required: true },
    recipients: { type: [Schema.Types.ObjectId], default: [] },
  },
  { timestamps: true },
);
reminderSchema.index({ project: 1, businessDate: 1 });
reminderSchema.index({ user: 1, businessDate: 1 });
export const StartReminder = model('StartReminder', reminderSchema);
