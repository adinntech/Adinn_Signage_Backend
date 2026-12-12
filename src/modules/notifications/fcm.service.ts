import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { env } from '../../config/env';
import { DeviceToken } from './deviceToken.model';

/**
 * Remote push to the field phones (FCM HTTP v1). Configured only by environment: FCM_PROJECT_ID, FCM_CLIENT_EMAIL, FCM_PRIVATE_KEY
 * (the service account of the Firebase project). Without them nothing is sent and every notification says so ("not configured").
 * "Accepted" means Google took the message; it is NOT proof the phone showed it (no receipt is read back).
 */
export const deviceTokenBody = z.object({
  token: z.string().trim().min(20).max(4096),
  deviceId: z.string().trim().max(80).optional(),
  appVersion: z.string().trim().max(40).optional(),
}).strict();

export const fcmAvailable = () => !!(env.FCM_PROJECT_ID && env.FCM_CLIENT_EMAIL && env.FCM_PRIVATE_KEY);

export type FcmMessage = { title: string; body: string; data: Record<string, string>; channelId: string; tag: string };
export type FcmResult = { ok: true } | { ok: false; gone: boolean; error: string };
export type FcmSender = (token: string, m: FcmMessage) => Promise<FcmResult>;
let override: FcmSender | undefined;
export function setFcmSenderForTests(s: FcmSender | undefined) { override = s; }
export const mobilePushAvailable = () => !!override || fcmAvailable();

let cached: { token: string; exp: number } | null = null;
async function accessToken(): Promise<string> {
  if (cached && cached.exp - 60_000 > Date.now()) return cached.token;
  const now = Math.floor(Date.now() / 1000);
  const assertion = jwt.sign({ iss: env.FCM_CLIENT_EMAIL, scope: 'https://www.googleapis.com/auth/firebase.messaging', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 }, env.FCM_PRIVATE_KEY!.replace(/\\n/g, '\n'), { algorithm: 'RS256' });
  const res = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }) });
  if (!res.ok) throw new Error(`FCM auth failed (${res.status})`);
  const j = (await res.json()) as { access_token: string; expires_in: number };
  cached = { token: j.access_token, exp: Date.now() + j.expires_in * 1000 };
  return cached.token;
}

const realSender: FcmSender = async (token, m) => {
  try {
    const res = await fetch(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(env.FCM_PROJECT_ID!)}/messages:send`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${await accessToken()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: { token, notification: { title: m.title, body: m.body }, data: m.data, android: { priority: 'HIGH', ttl: '3600s', notification: { channel_id: m.channelId, tag: m.tag } } } }),
    });
    if (res.ok) return { ok: true };
    const text = (await res.text()).slice(0, 300);
    // 404 UNREGISTERED / 400 INVALID_ARGUMENT for the token: it can never work again.
    return { ok: false, gone: res.status === 404 || /UNREGISTERED|INVALID_ARGUMENT/.test(text), error: `FCM ${res.status}` };
  } catch (e) {
    return { ok: false, gone: false, error: e instanceof Error ? e.message.slice(0, 200) : 'FCM failed' };
  }
};

export async function saveDeviceToken(userId: string, b: z.infer<typeof deviceTokenBody>) {
  // The token is the identity: the person now signed in on this phone owns it (the previous person stops receiving).
  await DeviceToken.findOneAndUpdate({ token: b.token }, { user: userId, deviceId: b.deviceId ?? null, appVersion: b.appVersion ?? null, failures: 0 }, { upsert: true });
  return { ok: true };
}
export async function removeDeviceToken(userId: string, token: string) {
  await DeviceToken.deleteOne({ token, user: userId });
  return { ok: true };
}
export const deviceTokenCount = (userId: string) => DeviceToken.countDocuments({ user: userId });

/** Sends to every phone of the person. Dead tokens are removed. `sent` = accepted by FCM (not confirmed shown). */
export async function sendMobilePush(userId: string, m: FcmMessage): Promise<{ sent: number; error?: string }> {
  const tokens = await DeviceToken.find({ user: userId }).lean();
  let sent = 0;
  let error: string | undefined;
  const send = override ?? realSender;
  for (const t of tokens) {
    const r = await send(t.token, m);
    if (r.ok) { sent++; await DeviceToken.updateOne({ _id: t._id }, { lastSuccessAt: new Date(), failures: 0 }); }
    else {
      error = r.error;
      if (r.gone) await DeviceToken.deleteOne({ _id: t._id });
      else await DeviceToken.updateOne({ _id: t._id }, { $inc: { failures: 1 } });
    }
  }
  return error ? { sent, error } : { sent };
}
