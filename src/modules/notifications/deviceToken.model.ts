import { Schema, model } from 'mongoose';

/** One phone (FCM registration token) that belongs to one signed-in person. The token is the identity: a new sign in on the phone takes it over. */
const deviceTokenSchema = new Schema(
  {
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    token: { type: String, required: true, unique: true },
    deviceId: { type: String, default: null },
    platform: { type: String, enum: ['android'], default: 'android' },
    appVersion: { type: String, default: null },
    lastSuccessAt: Date,
    failures: { type: Number, default: 0 },
  },
  { timestamps: true },
);
export const DeviceToken = model('DeviceToken', deviceTokenSchema);
