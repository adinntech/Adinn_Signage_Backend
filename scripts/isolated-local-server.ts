/**
 * Isolated LOCAL verification server (test only; never used in production, `src/server.ts` is unchanged).
 *
 * - Database: only mongodb://127.0.0.1:27017/signage_recce_phase22. Any other URI, host, port or database name stops the
 *   process BEFORE a connection is opened (no fallback to the .env Atlas URI).
 * - No background workers are started (tracking sweep, GPS retention, automation / auto end / reminders, notification
 *   clean-up + email retry, Zoho sync, IMAP reply poller, orphan clean-up / watch).
 * - Every outside service is switched off through real environment variables (they always win over .env files):
 *   SMTP / PHP / signage mail, IMAP, FCM + web push, Zoho, GST lookup, Google Maps key, OSRM / Nominatim, Spaces.
 *   Files go to a local folder. TRACKING_ROAD_ROUTE=OFF, or MOCK with ISOLATED_ROAD_ROUTE=MOCK (deterministic fake road geometry,
 *   no network request; the Google key stays empty either way).
 * - Nothing secret is printed.
 *
 * Run: npx tsx scripts/isolated-local-server.ts   (ISOLATED_UPLOAD_DIR optional, default = OS temp folder;
 *      ISOLATED_ROAD_ROUTE=MOCK for the mock road provider)
 */
import os from 'node:os';
import path from 'node:path';

const LOCAL_HOST = '127.0.0.1';
const LOCAL_PORT = '27017';
const LOCAL_DB = 'signage_recce_phase22';
const LOCAL_URI = `mongodb://${LOCAL_HOST}:${LOCAL_PORT}/${LOCAL_DB}`;

function fail(reason: string): never {
  console.error(`[isolated] REFUSED: ${reason}. Nothing was connected and no worker was started.`);
  process.exit(1);
}

/** Accepts exactly one plain mongodb:// host 127.0.0.1:27017 with the dedicated database and no credentials. */
export function assertLocalUri(uri: string | undefined) {
  if (!uri) fail('MONGODB_URI is missing');
  if (!uri.startsWith('mongodb://')) fail('only a plain mongodb:// URI is allowed (no mongodb+srv)');
  const hostPart = uri.slice('mongodb://'.length).split('/')[0];
  if (hostPart.includes('@')) fail('credentials in the URI are not allowed in isolated mode');
  if (hostPart.includes(',')) fail('more than one host is not allowed');
  let u: URL;
  try {
    u = new URL(uri.replace(/^mongodb:/, 'http:'));
  } catch {
    fail('MONGODB_URI cannot be parsed');
  }
  if (u.hostname !== LOCAL_HOST) fail(`host must be ${LOCAL_HOST}`);
  if (u.port !== LOCAL_PORT) fail(`port must be ${LOCAL_PORT}`);
  if (u.pathname !== `/${LOCAL_DB}`) fail(`database must be ${LOCAL_DB}`);
}

const uploadDir = process.env.ISOLATED_UPLOAD_DIR ?? path.join(os.tmpdir(), 'signage-phase22-uploads');

// Set BEFORE the app config is imported: real environment variables always win over .env / .env.development.
const OVERRIDES: Record<string, string> = {
  NODE_ENV: 'development',
  PORT: '4000',
  PUBLIC_BASE_URL: 'http://localhost:4000',
  MONGODB_URI: LOCAL_URI,
  STORAGE_TYPE: 'local',
  LOCAL_UPLOAD_PATH: uploadDir,
  DO_SPACES_BUCKET: '', DO_SPACES_ENDPOINT: '', DO_SPACES_REGION: '', DO_SPACES_KEY: '', DO_SPACES_SECRET: '', DO_SPACES_CDN_BASE: '',
  STORAGE_ORPHAN_WATCH: 'false', STORAGE_ORPHAN_CLEANUP_HOURS: '0',
  SESSION_AUTO_END_ENABLED: 'false', START_REMINDER_ENABLED: 'false', GPS_RETENTION_PURGE: 'false',
  TRACKING_ROAD_ROUTE: process.env.ISOLATED_ROAD_ROUTE === 'MOCK' ? 'MOCK' : 'OFF', GOOGLE_MAPS_API_KEY: '', ROUTING_URL: '', GEOCODER_URL: '',
  SMTP_HOST: '', SMTP_USER: '', SMTP_PASS: '', MAIL_FROM: '', MAIL_FROM_IDENTITIES: '', MAIL_SEND_LIVE: 'false',
  PHP_MAIL_URL: '', PHP_MAIL_KEY: '', SIGNAGE_MAIL_URL: '', SIGNAGE_MAIL_KEY: '', SIGNAGE_MAIL_API_URL: '', SIGNAGE_MAIL_API_KEY: '',
  CODE_REQUEST_CLIENT_RECIPIENTS: '', CODE_REQUEST_PROJECT_RECIPIENTS: '', VENDOR_REGISTRATION_RECIPIENTS: '',
  IMAP_HOST: '', IMAP_USER: '', IMAP_PASS: '', MAIL_REPLY_POLL_SECONDS: '0',
  FCM_PROJECT_ID: '', FCM_CLIENT_EMAIL: '', FCM_PRIVATE_KEY: '', VAPID_PUBLIC_KEY: '', VAPID_PRIVATE_KEY: '',
  GST_VERIFY_KEY: '',
  ZOHO_API_ENABLED: 'false', ZOHO_CLIENT_ID: '', ZOHO_CLIENT_SECRET: '', ZOHO_REFRESH_TOKEN: '', ZOHO_ORGANIZATION_ID: '',
  ZOHO_ACCESS_TOKEN: '', ZOHO_ORG_ID: '', ZOHO_ACCESS_TOKEN_projectcode: '', ZOHO_CLIENT_ID_Projectcode: '',
  ZOHO_CLIENT_SECRET_Projectcode: '', ZOHO_REFRESH_TOKEN_projectcode: '',
};

/**
 * Applies the isolated environment, checks every outside service is off, connects ONLY to the local test database and
 * re-checks the connected host / port / database before returning. Used by this server and by scripts/phase22-seed.ts.
 */
export async function connectIsolated(opts: { quiet?: boolean } = {}) {
  Object.assign(process.env, OVERRIDES);
  assertLocalUri(process.env.MONGODB_URI);

  const { env } = await import('../src/config/env');
  // The parsed config must still point at the local database (proves no .env value replaced it).
  assertLocalUri(env.MONGODB_URI);
  if (env.STORAGE_TYPE !== 'local') fail('storage must be local');
  if (env.TRACKING_ROAD_ROUTE !== 'OFF' && env.TRACKING_ROAD_ROUTE !== 'MOCK') fail('TRACKING_ROAD_ROUTE must be OFF or MOCK');
  if (env.GOOGLE_MAPS_API_KEY) fail('GOOGLE_MAPS_API_KEY must be empty');

  // Any later connect / createConnection to another URI is refused as well.
  const mongoose = (await import('mongoose')).default;
  const connect = mongoose.connect.bind(mongoose);
  const createConnection = mongoose.createConnection.bind(mongoose);
  (mongoose as { connect: unknown }).connect = (uri: string, ...rest: unknown[]) => (assertLocalUri(uri), (connect as (...a: unknown[]) => unknown)(uri, ...rest));
  (mongoose as { createConnection: unknown }).createConnection = (uri: string, ...rest: unknown[]) => (assertLocalUri(uri), (createConnection as (...a: unknown[]) => unknown)(uri, ...rest));

  const summary = {
    'MongoDB host': `${LOCAL_HOST}:${LOCAL_PORT}`,
    Database: LOCAL_DB,
    Storage: env.STORAGE_TYPE,
    'Auto-end': env.SESSION_AUTO_END_ENABLED === 'true' ? 'ON' : 'OFF',
    Reminders: env.START_REMINDER_ENABLED === 'true' ? 'ON' : 'OFF',
    IMAP: env.imapEnabled ? 'ON' : 'OFF',
    SMTP: env.mailEnabled ? 'ON' : 'OFF',
    'Mail live send': env.mailLive ? 'ON' : 'OFF',
    'PHP / signage mail': env.phpMailEnabled || env.signageMailEnabled || env.signageProjectMailEnabled ? 'ON' : 'OFF',
    'Web push / FCM': env.pushEnabled || !!(env.FCM_PROJECT_ID && env.FCM_CLIENT_EMAIL && env.FCM_PRIVATE_KEY) ? 'ON' : 'OFF',
    'Google Routes (tracking)': env.TRACKING_ROAD_ROUTE,
    'Google Maps key': env.GOOGLE_MAPS_API_KEY ? 'SET' : 'EMPTY',
    'OSRM / Nominatim': env.routingUrl || env.geocoderUrl ? 'ON' : 'OFF',
    'GST lookup': env.GST_VERIFY_KEY ? 'ON' : 'OFF',
    'Zoho sync': env.zohoEnabled ? 'ON' : 'OFF',
    'Workers started': 'none (tracking sweep, retention, automation, notification clean-up/retry, Zoho, IMAP, orphans)',
  };
  const bad = Object.entries(summary).filter(([k, v]) => !['MongoDB host', 'Database', 'Storage', 'Workers started'].includes(k) && !(['OFF', 'EMPTY'].includes(v) || (k === 'Google Routes (tracking)' && v === 'MOCK')));
  if (!opts.quiet) console.table(summary);
  if (bad.length) fail(`not isolated: ${bad.map(([k]) => k).join(', ')}`);

  const { connectDb } = await import('../src/config/db');
  await connectDb();
  const c = mongoose.connection;
  if (c.host !== LOCAL_HOST || String(c.port) !== LOCAL_PORT || c.name !== LOCAL_DB) {
    await mongoose.disconnect();
    fail('connected database is not the local one');
  }
  console.log(`[isolated] connected to ${c.host}:${c.port}/${c.name}`);
  return { env, mongoose };
}

async function main() {
  const { env, mongoose } = await connectIsolated();
  const { createApp } = await import('../src/app');
  const { initConnectSocket } = await import('../src/modules/connect/connect.hub');
  const { initTrackingSocket } = await import('../src/modules/project-lifecycle/tracking.socket');
  // Loopback only: no LAN exposure. A phone reaches it through `adb reverse tcp:4000 tcp:4000`.
  const server = createApp().listen(env.PORT, LOCAL_HOST, () => console.log(`[isolated] API listening on ${LOCAL_HOST}:${env.PORT} only (no background workers)`));
  initTrackingSocket(initConnectSocket(server));
  // Opt-in (Phase 3e local validation): the route-job worker only (metadata; it never calls the road service). Needs TRACKING_ROUTE_JOBS=true.
  if (process.env.ISOLATED_ROUTE_JOBS === '1') {
    if (env.TRACKING_ROAD_ROUTE === 'GOOGLE') fail('route jobs in isolated mode need TRACKING_ROAD_ROUTE=OFF or MOCK');
    const { startRouteJobs } = await import('../src/modules/project-lifecycle/road-route.jobs');
    console.log(`[isolated] route-job worker ${startRouteJobs() ? 'started (metadata only, no road service)' : 'not started (TRACKING_ROUTE_JOBS is not true)'}`);
  }

  const stop = async () => {
    server.close();
    await mongoose.disconnect();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

if (require.main === module) {
  main().catch((e) => {
    console.error('[isolated] failed:', e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
