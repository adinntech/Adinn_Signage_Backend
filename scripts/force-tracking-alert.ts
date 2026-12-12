/**
 * Dev helper: creates ONE "Location Not Updated" TRACKING_ALERT notification for a user through the real notify() path
 * (in-app record + FCM phone push) and prints the delivery status. Does not touch sessions, fixes or projects.
 *
 *   npx tsx scripts/force-tracking-alert.ts [--user <userId|email|name>]
 *
 * Without --user it uses the user that owns the most recently updated device token.
 * Make sure the phone app is in the background, otherwise Android does not draw the notification.
 */
import mongoose from 'mongoose';
import { connectDb } from '../src/config/db';
import { User } from '../src/modules/users/user.model';
import { DeviceToken } from '../src/modules/notifications/deviceToken.model';
import { Notification } from '../src/modules/notifications/notification.model';
import { notify } from '../src/modules/notifications/notification.service';

async function main() {
  await connectDb();
  const i = process.argv.indexOf('--user');
  const who = i > -1 ? process.argv[i + 1] : undefined;
  let user;
  if (who) {
    user = await User.findOne(mongoose.isValidObjectId(who) ? { _id: who } : { $or: [{ email: who }, { name: who }] }).lean();
  } else {
    const t = await DeviceToken.findOne().sort({ updatedAt: -1 }).lean();
    user = t ? await User.findById(t.user).lean() : null;
  }
  if (!user) throw new Error('User not found (no device token registered yet?)');

  const stamp = Date.now();
  await notify({
    kind: 'TRACKING_ALERT',
    title: 'Location Not Updated',
    body: 'TEST: location has not been updated for 15 minutes. Tap to check.',
    recipients: [String(user._id)],
    dedupe: () => `force-tracking-alert:${stamp}`,
  });

  // delivery runs in the background inside notify(); give it a moment, then read the real result
  await new Promise((r) => setTimeout(r, 4000));
  const n = await Notification.findOne({ dedupeKey: `force-tracking-alert:${stamp}` }).lean();
  console.log(`User: ${user.name} (${user.role})`);
  for (const d of n?.deliveries ?? []) console.log(`${d.channel}: ${d.status}${d.lastError ? ' - ' + d.lastError : ''}`);
}

main()
  .catch((e) => { console.error('FAILED:', e instanceof Error ? e.message : e); process.exitCode = 1; })
  .finally(() => mongoose.disconnect());
