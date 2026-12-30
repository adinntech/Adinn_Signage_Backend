import { createApp } from './app';
import { connectDb } from './config/db';
import { env } from './config/env';
import { initConnectSocket } from './modules/connect/connect.hub';
import { initTrackingSocket } from './modules/project-lifecycle/tracking.socket';
import { startZohoAutoSync } from './modules/zoho/zoho.sync';
import { startReplyPoller } from './modules/mailReplies/replyMailbox';
import { startOrphanCleanup, watchProjectDeletes } from './modules/files/orphans';
import { startTrackingSweep, startFixRetention } from './modules/project-lifecycle/tracking.service';
import { startAutomation } from './modules/project-lifecycle/automation.service';
import { startRouteJobs } from './modules/project-lifecycle/road-route.jobs';
import { startAutoRoadMatch } from './modules/project-lifecycle/road-match.auto';
import { startNotificationCleanup, startNotificationRetry } from './modules/notifications/notification.service';

async function main() {
  await connectDb();
  const server = createApp().listen(env.PORT, () => console.log(`API listening on :${env.PORT}`));
  const io = initConnectSocket(server); // Adinn Connect live messages
  initTrackingSocket(io); // `/tracking`: Current Location requests to the phone + stored GPS to authorised office viewers
  if (env.STORAGE_ORPHAN_WATCH === 'true') watchProjectDeletes(); // clears leftovers seconds after a project is deleted anywhere
  startOrphanCleanup(); // off unless STORAGE_ORPHAN_CLEANUP_HOURS is set
  startTrackingSweep();
  startFixRetention();
  // Effective Google route switches as THIS process read them (names, modes and key presence only; never a key value). `.env.<NODE_ENV>` is
  // loaded before `.env` and dotenv never overrides a value already set, so a value in `.env.<NODE_ENV>` wins. A change needs a restart.
  console.info(JSON.stringify({ evt: 'google_route_config', nodeEnv: env.NODE_ENV, envFileFirst: `.env.${env.NODE_ENV}`, estimatedRoute: env.TRACKING_ROAD_ROUTE, estimatedRouteKey: !!env.GOOGLE_MAPS_API_KEY, roadsMatch: env.GOOGLE_ROADS_MATCH, roadsKey: !!(env.GOOGLE_ROADS_API_KEY || env.GOOGLE_MAPS_API_KEY), roadsAutoMatch: env.GOOGLE_ROADS_AUTO_MATCH }));
  startRouteJobs(); // route-job metadata queue (no road-service calls; off unless TRACKING_ROAD_ROUTE or TRACKING_ROUTE_JOBS is on)
  startAutoRoadMatch(); // automatic Google Roads match after End (off unless GOOGLE_ROADS_AUTO_MATCH=true)
  startAutomation(); // Start reminders, Operations escalation and the 21:30 automatic End (each off until its START_REMINDER_ENABLED / SESSION_AUTO_END_ENABLED flag is true)
  startNotificationCleanup(); // deletes read notifications after NOTIFICATION_READ_RETENTION_DAYS
  startNotificationRetry(); // re-sends emails that failed or were interrupted by a restart
  startZohoAutoSync(); // only with ZOHO_API_ENABLED=true: copies Zoho customers + vendors into the database; with it off Zoho is never called
  startReplyPoller(); // reads the code out of replies to code / vendor requests (needs IMAP_HOST, IMAP_USER, IMAP_PASS)
  console.log(`Email notifications: ${env.mailEnabled ? 'on' : 'off (in-app only; set SMTP_HOST and MAIL_FROM to enable)'}`);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
