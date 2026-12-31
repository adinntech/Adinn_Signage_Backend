import dotenv from 'dotenv';
import { z } from 'zod';

/**
 * Layered environment files (first value wins, real environment variables always win):
 *   1. .env.<NODE_ENV>  environment-specific, non-secret settings (.env.development = local, .env.production = live)
 *   2. .env             shared secrets (MongoDB, JWT, Spaces keys); never committed
 * See .env.development.example / .env.production.example.
 */
const mode = process.env.NODE_ENV ?? 'development';
dotenv.config({ path: `.env.${mode}`, quiet: true });
dotenv.config({ quiet: true });

const optional = z.string().trim().optional().transform((v) => v || undefined);

const schema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().default(4000),
    /** Public URL of THIS API, used to build file links returned to web and mobile. */
    PUBLIC_BASE_URL: z.string().url().default('http://localhost:4000'),
    MONGODB_URI: z.string().min(1, 'MONGODB_URI is required'),
    JWT_ACCESS_SECRET: z.string().min(32, 'JWT_ACCESS_SECRET must be at least 32 chars'),
    ACCESS_TOKEN_TTL: z.string().default('15m'),
    REFRESH_TOKEN_TTL_DAYS: z.coerce.number().default(30),
    CORS_ORIGINS: z.string().default('http://localhost:3000'),
    COOKIE_SECURE: z.enum(['true', 'false']).default('false'),
    // Used only if the system DNS cannot resolve the mongodb+srv record (see config/db.ts).
    DNS_SERVERS: z.string().default('8.8.8.8,1.1.1.1'),
    SEED_ADMIN_EMAIL: z.string().optional(),
    SEED_ADMIN_MPIN: z.string().regex(/^\d{4}$/, 'SEED_ADMIN_MPIN must be 4 digits').optional(),

    // ---- File storage ----
    /** local = files on this machine under LOCAL_UPLOAD_PATH; space (or production) = DigitalOcean Spaces. */
    STORAGE_TYPE: z.enum(['local', 'space', 'production']).default('local'),
    LOCAL_UPLOAD_PATH: z.string().default('public/uploads'),
    /** Folder prefix inside the shared bucket so this app never touches other apps' files. */
    STORAGE_PREFIX: z.string().default('signage'),
    /** Upload size limits in bytes. Set in the .env files (no built-in numbers); the web app reads them from GET /files/limits. */
    MAX_FILE_SIZE: z.coerce.number().int().positive(),
    MAX_IMAGE_SIZE: z.coerce.number().int().positive(),
    MAX_VIDEO_SIZE: z.coerce.number().int().positive(),
    SIGNED_URL_TTL_SECONDS: z.coerce.number().int().positive().default(600),
    /** Where the in-house recce team starts from when a project has no start point of its own (used by the smart planner). */
    DEFAULT_BASE_NAME: z.string().trim().min(1).default('Adinn Head Office'),
    DEFAULT_BASE_LAT: z.coerce.number().min(-90).max(90).default(9.9252),
    DEFAULT_BASE_LNG: z.coerce.number().min(-180).max(180).default(78.1198),
    /** Public URL of the web CRM, used for links inside notification emails. */
    WEB_BASE_URL: z.string().url().default('http://localhost:3000'),
    /** Map services for shop allocation. Both are open services that need no key; point them at your own server if you host one. Empty disables the lookup. */
    ROUTING_URL: z.string().default('https://router.project-osrm.org'),
    GEOCODER_URL: z.string().default('https://nominatim.openstreetmap.org'),
    /** Sent with every map lookup (the open services ask for an identifying name and contact). */
    MAPS_USER_AGENT: z.string().default('AdinnSignageRecceCRM/1.0'),
    /** Optional. With a Google Maps Platform key (Geocoding API + Routes API enabled) addresses and routes come from Google instead of the open services. Keep it on the backend only. */
    GOOGLE_MAPS_API_KEY: z.string().default(''),
    /** Route type used with the Google key. TWO_WHEELER matches a recce person on a bike. */
    GOOGLE_TRAVEL_MODE: z.enum(['TWO_WHEELER', 'DRIVE']).default('TWO_WHEELER'),
    /**
     * Estimated road route between recorded tracking points (web History view). OFF by default: GOOGLE turns on extra paid Google
     * Routes API requests and needs business approval first. The stored GPS points are never changed.
     */
    /** MOCK = deterministic fake geometry for local visual testing (never a network request, labelled MOCK); refused in production. */
    TRACKING_ROAD_ROUTE: z.enum(['OFF', 'GOOGLE', 'MOCK']).default('OFF'),
    /**
     * Phase 8 route verification (Operations / Admin only, explicit button, never automatic). OFF by default: GOOGLE sends paid requests
     * and needs business approval + the API enabled on the server-side key. MOCK = deterministic local geometry (refused in production).
     *  GOOGLE_ROADS_MATCH: Roads API snapToRoads (Actual GPS Road-Matched Route), interpolate=true, <= 100 points per request.
     *  GOOGLE_ROUTES_ESTIMATE: Routes API computeRoutes (Estimated Road Route, DRIVE) from Start through the chosen shops to End.
     * Keys stay on the server. Roads matching uses ONLY GOOGLE_ROADS_API_KEY (no fallback; empty = CONFIGURATION_REQUIRED).
     * The Routes estimate uses GOOGLE_ROUTES_API_KEY, falling back to GOOGLE_MAPS_API_KEY when empty.
     */
    GOOGLE_ROADS_MATCH: z.enum(['OFF', 'GOOGLE', 'MOCK']).default('OFF'),
    /** Automatic Roads match after every session End (road-match.auto.ts). Off by default; needs GOOGLE_ROADS_MATCH configured too. */
    GOOGLE_ROADS_AUTO_MATCH: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
    GOOGLE_ROADS_API_KEY: z.string().default(''),
    GOOGLE_ROADS_DAILY_REQUESTS: z.coerce.number().int().min(0).max(100000).default(200),
    GOOGLE_ROUTES_ESTIMATE: z.enum(['OFF', 'GOOGLE', 'MOCK']).default('OFF'),
    GOOGLE_ROUTES_API_KEY: z.string().default(''),
    GOOGLE_ROUTES_ESTIMATE_DAILY_REQUESTS: z.coerce.number().int().min(0).max(100000).default(100),
    /** Progressive road route: the newest N accepted points of an ACTIVE session stay provisional (no road request for their pairs). */
    TRACKING_ROAD_CONFIRM_BUFFER: z.coerce.number().int().min(1).max(5).default(2),
    /**
     * A recorded pair is SPARSE (at best "Suggested road", LOW confidence) when it is longer than this in time (s) OR in straight distance (m).
     * Defaults = the approved dense rule (<= 90 s and <= 750 m). The upper bounds keep a 10-minute interval always sparse, whatever is configured.
     */
    TRACKING_ROAD_SPARSE_GAP_SECONDS: z.coerce.number().int().min(30).max(300).default(90),
    TRACKING_ROAD_SPARSE_STRAIGHT_M: z.coerce.number().int().min(100).max(1000).default(750),
    /**
     * Route-job metadata queue (Phase 3c, Option 1): batches of trusted readings are recorded and prepared in MongoDB even while the road
     * service is OFF. Preparation never calls the road service and never stores geometry. 'false' (default) = only when TRACKING_ROAD_ROUTE is on.
     */
    TRACKING_ROUTE_JOBS: z.enum(['true', 'false']).default('false'),
    TRACKING_ROUTE_JOB_CONCURRENCY: z.coerce.number().int().min(1).max(10).default(3),
    TRACKING_ROUTE_JOB_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(5),
    /** Upper bound of Routes API requests for one session route (each request covers up to 25 recorded points). */
    TRACKING_ROAD_ROUTE_MAX_REQUESTS: z.coerce.number().int().min(1).max(100).default(20),
    /** Routes API requests the server may send per UTC day (one shared MongoDB counter: survives restarts, shared by every instance). Route geometry is never cached or stored. */
    TRACKING_ROAD_ROUTE_DAILY_BUDGET: z.coerce.number().int().min(1).max(100000).default(300),
    /** New trusted readings of an active session that open one outstanding route batch (pending segment); session end closes the rest. */
    TRACKING_ROAD_ROUTE_BATCH_POINTS: z.coerce.number().int().min(2).max(100).default(6),
    /** Extra attempts for a transient road-service failure (timeout, network, 5xx). Quota / rejected requests are never retried. */
    TRACKING_ROAD_ROUTE_RETRIES: z.coerce.number().int().min(0).max(3).default(1),
    /** Wait before a retry (ms, multiplied by the attempt number). */
    TRACKING_ROAD_ROUTE_RETRY_DELAY_MS: z.coerce.number().int().min(0).max(30000).default(1500),
    /** Email notifications. Leave SMTP_HOST empty to keep notifications in-app only (deliveries are recorded as SKIPPED). */
    /** Browser push (Chrome/Edge/Firefox) for people who have allowed notifications. Generate with `npx web-push generate-vapid-keys`. */
    VAPID_PUBLIC_KEY: optional,
    VAPID_PRIVATE_KEY: optional,
    /** Mobile push (FCM HTTP v1): Firebase service account. Names only here; values live in the server environment. */
    FCM_PROJECT_ID: optional,
    FCM_CLIENT_EMAIL: optional,
    FCM_PRIVATE_KEY: optional,
    VAPID_SUBJECT: z.string().default('mailto:admin@example.com'),
    /** Read notifications are deleted after this many days (0 keeps them forever). Unread ones are never deleted. */
    NOTIFICATION_READ_RETENTION_DAYS: z.coerce.number().int().min(0).default(7),
    /** How often the clean-up runs. */
    /** Every this many hours, stored files that no project records (e.g. after data was deleted straight from MongoDB) are erased. 0 = off. */
    STORAGE_ORPHAN_CLEANUP_HOURS: z.coerce.number().min(0).default(0),
    /** Files newer than this are never treated as orphans (an upload may still be saving its record). */
    /** Watch the projects collection and clear leftovers within seconds when a project is deleted directly in MongoDB (needs a replica set, e.g. Atlas). */
    STORAGE_ORPHAN_WATCH: z.enum(['true', 'false']).default('false'),
    STORAGE_ORPHAN_GRACE_MINUTES: z.coerce.number().min(1).default(60),
    NOTIFICATION_CLEANUP_INTERVAL_HOURS: z.coerce.number().min(0.01).default(6),
    SMTP_HOST: optional,
    SMTP_PORT: z.coerce.number().int().default(587),
    SMTP_SECURE: z.enum(['true', 'false']).default('false'),
    SMTP_USER: optional,
    SMTP_PASS: optional,
    MAIL_FROM: optional,
    /** Extra sender identities Client Servicing may choose for code request emails, separated by ";" e.g. "Client Servicing <cs@x.com>;Accounts <ac@x.com>". MAIL_FROM is always allowed. */
    MAIL_FROM_IDENTITIES: optional,
    /** Recipient groups for code request emails: comma-separated addresses that fill To for a client code / project code request. */
    /** Accounts mailbox(es) that receive the vendor registration request and reply with the vendor ID, separated by ",". */
    VENDOR_REGISTRATION_RECIPIENTS: optional,
    CODE_REQUEST_CLIENT_RECIPIENTS: optional,
    CODE_REQUEST_PROJECT_RECIPIENTS: optional,
    /** Reply mailbox (IMAP) the CRM reads to pick up the code from a reply. Empty IMAP_HOST / IMAP_USER / IMAP_PASS = replies are not read. */
    IMAP_HOST: optional,
    IMAP_PORT: z.coerce.number().int().default(993),
    IMAP_SECURE: z.enum(['true', 'false']).default('true'),
    IMAP_USER: optional,
    IMAP_PASS: optional,
    IMAP_MAILBOX: z.string().trim().default('INBOX'),
    /** Also read here, so a reply sent from the reply mailbox's own account (it never reaches its Inbox) is picked up. Empty = off. Gmail: [Gmail]/Sent Mail. */
    IMAP_SENT_MAILBOX: z.string().trim().default('[Gmail]/Sent Mail'),
    /** How often the reply mailbox is checked, in seconds. 0 = never (only the Check now button). */
    MAIL_REPLY_POLL_SECONDS: z.coerce.number().int().min(0).default(120),
    /** Public URL of the Adinn logo shown in the footer of code request emails. */
    MAIL_LOGO_URL: optional,
    /** PHP mail service for client emails (Customer Onboarding Form). JSON is POSTed here; the PDF goes as a link. Empty = not sent. */
    PHP_MAIL_URL: z.string().trim().url().optional().or(z.literal('').transform(() => undefined)),
    /** Optional key sent to the PHP mail service in the X-Api-Key header. */
    PHP_MAIL_KEY: optional,
    /** Signage code-request PHP mail API (signage_email_api/index_signage.php). Structured JSON (mailtype, client, project) is POSTed here. Empty = not sent. */
    SIGNAGE_MAIL_URL: z.string().trim().url().optional().or(z.literal('').transform(() => undefined)),
    /** Must equal SIGNAGE_API_KEY in the PHP API's config.local.php; sent in the X-API-Key header. */
    SIGNAGE_MAIL_KEY: optional,
    /** true = really send mails through the PHP API; false = print them to the console. Blank = true only in production. Lets a local run send real mail without NODE_ENV=production. */
    MAIL_SEND_LIVE: z.enum(['true', 'false']).optional(),
    /** Most MB of attached files the CRM sends to the PHP mail service in one mail. The web server in front of the PHP API may allow less than the PHP script (nginx's default is 1 MB for the whole request): set this to what that server accepts. */
    SIGNAGE_MAIL_MAX_TOTAL_MB: z.coerce.number().positive().max(12).default(12),
    /** GST lookup service (gst.getbusiness.co.in): legal name, trade name, status, address and PAN of a GST number. Sent in the X-API-Key header. Empty key = the lookup is off and only the number-based checks run. */
    GST_VERIFY_URL: z.string().trim().url().default('https://gst.getbusiness.co.in/api/v1/verify'),
    GST_VERIFY_KEY: optional,
    /**
     * Signage email API for the project code request email (JSON POST with the X-API-Key header). Both URL and key are
     * needed; without them the email is recorded as not sent. The key stays on the server (never sent to the web app).
     */
    SIGNAGE_MAIL_API_URL: z.string().trim().url().optional().or(z.literal('').transform(() => undefined)),
    SIGNAGE_MAIL_API_KEY: optional,
    /** How files go in `attachments`: base64 (file content in the JSON, default) or url (short-lived download links). */
    /**
     * Zoho (existing client list in Order Management / Lead Management). OAuth self client: client id + secret + a
     * refresh token. Without them a sample list is served so the screens can be used before Zoho is connected.
     */
    ZOHO_CLIENT_ID: optional,
    ZOHO_CLIENT_SECRET: optional,
    ZOHO_REFRESH_TOKEN: optional,
    /** Which Zoho app holds the customers: `books` (contacts) or `crm` (Accounts). */
    ZOHO_PRODUCT: z.enum(['books', 'crm']).default('books'),
    /** Zoho data centre domain suffix: in, com, eu, com.au ... */
    ZOHO_DC: z.string().trim().default('in'),
    /** Zoho Books organisation id (Books only). */
    ZOHO_ORG_ID: optional,
    // ---- Zoho Books (existing-client import, SUPER_ADMIN only). Leave empty to disable. Self Client at api-console.zoho.com, scope ZohoBooks.contacts.READ,ZohoBooks.customerpayments.READ ----
    ZOHO_ORGANIZATION_ID: optional,
    /** Quick start only: a pasted access token works for about 1 hour. For permanent use set the client id, secret and refresh token instead. */
    ZOHO_ACCESS_TOKEN: optional,
    /**
     * Zoho login for estimates (project code = reference_number, estimation code = estimate_number), scope
     * ZohoBooks.estimates.READ. Access token alone works for about 1 hour; add ZOHO_REFRESH_TOKEN_projectcode for permanent use.
     * Not set: the main ZOHO_* login is used.
     */
    ZOHO_ACCESS_TOKEN_projectcode: optional,
    ZOHO_CLIENT_ID_Projectcode: optional,
    ZOHO_CLIENT_SECRET_Projectcode: optional,
    ZOHO_REFRESH_TOKEN_projectcode: optional,
    /** Data-centre domains: .com (books.zoho.com), .in (books.zoho.in), .eu ... */
    ZOHO_ACCOUNTS_URL: z.string().url().default('https://accounts.zoho.com'),
    ZOHO_API_URL: z.string().url().default('https://www.zohoapis.com/books/v3'),
    /** The Zoho custom field "Contact Code" (cf_contact_code) value of the Signage creditors. Used only when ZOHO_SIGNAGE_CREDITORS_ONLY is true. */
    ZOHO_VENDOR_CONTACT_CODE: z.string().trim().min(1).default('Creditors - Signage'),
    /** true: the Zoho vendors list keeps only the Signage creditors (Contact Code above, about 577). false: every vendor in Zoho (about 8,111). */
    ZOHO_SIGNAGE_CREDITORS_ONLY: z.enum(['true', 'false']).default('true'),
    /**
     * MASTER SWITCH. false (default): no call is ever made to Zoho; vendors, customers and clients are read from the copy saved in
     * our database. true: Zoho is called (screens, estimates, and the background sync that keeps the database copy up to date).
     */
    // ---- BOM Studio (separate app: signage-bom). Empty = the BOM link is off. ----
    /** Address of the BOM Studio API (server to server), e.g. http://localhost:4100 */
    BOM_API_URL: optional,
    /** Address of the BOM Studio web app the BOM logins are sent to, e.g. http://localhost:3100 */
    BOM_WEB_URL: optional,
    /** Secret shared with signage-bom (its SSO_SECRET), min 32 characters. Signs the short-lived sign-in hand-over token. */
    BOM_SSO_SECRET: optional,
    /** off = no account lock after wrong attempts and no login rate limit (local testing only; refused in production). */
    LOGIN_LOCKOUT: z.enum(['on', 'off']).default('on'),
    ZOHO_API_ENABLED: z.enum(['true', 'false']).default('false'),
    /** Shop contact verification before a recce starts (on by default; only the test config switches it off for the older suites). */
    SHOP_CONTACT_VERIFICATION: z.enum(['true', 'false']).default('true'),
    /** Project Start / End work sessions: shop changes need an active session (on by default; the test config switches it off for the older suites). */
    PROJECT_LIFECYCLE: z.enum(['true', 'false']).default('true'),
    /** First submit of a shop needs one Shop overview photo (off by default until every phone can capture it). */
    REQUIRE_SHOP_OVERVIEW: z.enum(['true', 'false']).default('false'),
    SHOP_OVERVIEW_MAX_ACCURACY_M: z.coerce.number().min(5).max(500).default(50),
    /** GPS tracking: minutes without a valid fix before a session is "interrupted" (alert), hours before a session is called long-running, days periodic fixes are kept. */
    TRACKING_ALERT_MINUTES: z.coerce.number().int().min(5).max(240).default(15),
    /**
     * Session-level device binding: a work session started with this flag on is bound to the phone (install id) that started it; only that
     * phone moves the session's live location, route and manual capture. Off by default (production keeps today's behaviour until approved).
     */
    TRACKING_DEVICE_BOUND: z.enum(['true', 'false']).default('false'),
    CAPTURE_REQUEST_EXPIRY_SECONDS: z.coerce.number().int().min(30).max(600).default(120),
    CAPTURE_REQUEST_MIN_GAP_SECONDS: z.coerce.number().int().min(5).max(600).default(30),
    SESSION_LONG_RUNNING_HOURS: z.coerce.number().int().min(1).max(720).default(12),
    GPS_RETENTION_DAYS: z.coerce.number().int().min(7).max(3650).default(90),
    /** The periodic-fix purge only runs when this is "true" (off by default; session metadata and START / END fixes are never purged). */
    GPS_RETENTION_PURGE: z.enum(['true', 'false']).default('false'),
    TRACKING_SWEEP_MINUTES: z.coerce.number().int().min(1).max(60).default(5),
    /** Daily Start reminders + Operations escalation + 9:30 PM automatic session End (all times Asia/Kolkata, "HH:MM"). Off until enabled. */
    START_REMINDER_ENABLED: z.enum(['true', 'false']).default('false'),
    START_REMINDER_TIME_1: z.string().regex(/^\d{2}:\d{2}$/).default('08:30'),
    // Approved schedule (2026-12-22): 08:30 / 09:15 / 10:00 reminders, Recce Operations escalation at 10:15.
    START_REMINDER_TIME_2: z.string().regex(/^\d{2}:\d{2}$/).default('09:15'),
    START_REMINDER_TIME_3: z.string().regex(/^\d{2}:\d{2}$/).default('10:00'),
    START_ESCALATION_TIME: z.string().regex(/^\d{2}:\d{2}$/).default('10:15'),
    /** A stage processed within this many minutes of its time is a normal run; later it is a catch-up (below) or skipped. */
    START_REMINDER_GRACE_MINUTES: z.coerce.number().int().min(1).max(120).default(10),
    /**
     * Catch-up after downtime: a stage missed by more than the grace, but processed within this many minutes of its time (same day, before
     * the automatic End), runs ONCE late: only the newest missed reminder (older missed ones are recorded as skipped, never a burst) and
     * a missed escalation. 0 = no catch-up (the older behaviour: missed stages are skipped).
     */
    START_REMINDER_CATCHUP_MINUTES: z.coerce.number().int().min(0).max(720).default(180),
    SESSION_AUTO_END_ENABLED: z.enum(['true', 'false']).default('false'),
    // Automatic End location (approved): a reading within AUTO_END_FRESH_SECONDS of the cutoff is "fresh"; an older valid one up to
    // AUTO_END_LAST_KNOWN_MINUTES is shown as "last known" (original capture time kept); a late offline sync may still improve it for
    // AUTO_END_LOCATION_SYNC_HOURS (the End time never changes). The phone takes its final reading AUTO_END_FINAL_LEAD_SECONDS before.
    AUTO_END_FRESH_SECONDS: z.coerce.number().int().min(30).max(600).default(120),
    AUTO_END_LAST_KNOWN_MINUTES: z.coerce.number().int().min(5).max(720).default(60),
    AUTO_END_LOCATION_SYNC_HOURS: z.coerce.number().int().min(1).max(168).default(24),
    AUTO_END_FINAL_LEAD_SECONDS: z.coerce.number().int().min(60).max(300).default(90),
    SESSION_AUTO_END_TIME: z.string().regex(/^\d{2}:\d{2}$/).default('21:30'),
    /** A cutoff older than this many hours is not processed retroactively (the next cutoff ends the session instead). */
    SESSION_AUTO_END_MAX_LATE_HOURS: z.coerce.number().int().min(1).max(48).default(6),
    AUTOMATION_TICK_SECONDS: z.coerce.number().int().min(10).max(300).default(60),
    /** Retention purge: most fixes removed per batch (bounded deletes). */
    GPS_RETENTION_BATCH: z.coerce.number().int().min(100).max(50000).default(5000),
    /** Estimated route: samples less accurate than this (metres) or implying a faster speed (km/h) are left out of the distance. */
    ROUTE_MAX_ACCURACY_M: z.coerce.number().int().min(10).max(5000).default(200),
    /** Estimated stationary time: points within this radius (m) of the first point of a stay count as the same place; only readings at least this accurate (m) are used; a gap longer than STATIONARY_MAX_GAP_MIN is not counted as time spent. */
    STATIONARY_RADIUS_M: z.coerce.number().int().min(10).max(1000).default(50),
    STATIONARY_MAX_ACCURACY_M: z.coerce.number().int().min(5).max(500).default(50),
    STATIONARY_MAX_GAP_MIN: z.coerce.number().int().min(5).max(240).default(30),
    /** GPS quality labels (not eligibility rules): accuracy <= PREFERRED = Preferred, <= ACCEPTABLE = Acceptable, above = Low accuracy. */
    GPS_QUALITY_PREFERRED_M: z.coerce.number().min(1).max(1000).default(20),
    GPS_QUALITY_ACCEPTABLE_M: z.coerce.number().min(1).max(5000).default(50),
    /** Lifetime of the Android background-upload permission (re-issued whenever the app opens with an active session). */
    TRACKING_GRANT_DAYS: z.coerce.number().int().min(1).max(30).default(7),
    /**
     * Phase 3 capture mode handed to the Android service with the tracking grant. INTERVAL (default) = the legacy 10-minute capture,
     * unchanged. MOTION = 30 s moving / 60 s stationary monitoring with a point every >= 50 m and a 5-minute stationary heartbeat.
     * TRACKING_MOTION_USER_IDS (comma list of user ids) limits MOTION to those logins (staged rollout); empty = every field login.
     */
    TRACKING_CAPTURE_MODE: z.enum(['INTERVAL', 'MOTION']).default('INTERVAL'),
    /**
     * Tracking config version given to MOTION phones and stamped on new sessions at Start. 1 = original rules (default). 2 = approved
     * 2026-12-24: 25 m movement / stationary radius, 20 s stationary GPS + network samples kept on the phone, 10-min STAY_UPDATE points.
     * Older sessions keep the version they started with (null = 1), so their timeline is never re-computed with the new radius.
     */
    TRACKING_CONFIG_VERSION: z.enum(['1', '2', '3', '4']).default('1'), // '3' = 10 s moving / 30 s evaluation; '4' = 10 s moving + stationary, exact 25 m, raw upload; default stays '1'
    /** Stationary radius for sessions with tracking config version 2 (older sessions keep STATIONARY_RADIUS_M). */
    STATIONARY_RADIUS_V2_M: z.coerce.number().int().min(10).max(1000).default(25),
    /** Place labels on stays: ADINN Factory / Head Office and assigned shops are matched within this radius of the stay centre. */
    TRACKING_PLACE_RADIUS_M: z.coerce.number().int().min(10).max(500).default(50),
    TRACKING_MOTION_USER_IDS: z.string().default(''),
    /** Upload requests per minute per login on the tracking ingest routes (30 s tracking needs ~2; offline sync sends 100 fixes per request). */
    TRACKING_INGEST_RATE_PER_MIN: z.coerce.number().int().min(10).max(10000).default(120),
    ROUTE_MAX_SPEED_KMH: z.coerce.number().int().min(10).max(1000).default(150),
    /** When true, a plan the client accepted can no longer be edited (the original rule). Off for now so shops can be moved to another login. */
    PLAN_LOCK_AFTER_CLIENT_ACCEPT: z.enum(['true', 'false']).default('false'),
    /** How often the background sync re-reads Zoho while the switch is on (minutes). Each run is only list pages: details are re-read weekly. */
    ZOHO_SYNC_INTERVAL_MINUTES: z.coerce.number().int().min(5).max(1440).default(60),
    DO_SPACES_BUCKET: optional,
    DO_SPACES_ENDPOINT: optional,
    DO_SPACES_REGION: optional,
    DO_SPACES_KEY: optional,
    DO_SPACES_SECRET: optional,
    /** Reserved for public assets; all current files are private and served through signed URLs. */
    DO_SPACES_CDN_BASE: optional,
    /** Who can open an uploaded file straight from its URL: public-read (anyone with the link) or private (signed links only). */
    DO_SPACES_ACL: z.enum(['public-read', 'private']).default('public-read'),
  })
  .superRefine((v, ctx) => {
    if (v.BOM_SSO_SECRET && v.BOM_SSO_SECRET.length < 32) ctx.addIssue({ code: 'custom', path: ['BOM_SSO_SECRET'], message: 'BOM_SSO_SECRET must be at least 32 characters' });
    if (v.STORAGE_TYPE !== 'local') {
      for (const k of ['DO_SPACES_BUCKET', 'DO_SPACES_ENDPOINT', 'DO_SPACES_REGION', 'DO_SPACES_KEY', 'DO_SPACES_SECRET'] as const) {
        if (!v[k]) ctx.addIssue({ code: 'custom', path: [k], message: `${k} is required when STORAGE_TYPE=${v.STORAGE_TYPE}` });
      }
    }
    if (v.NODE_ENV === 'production') {
      const placeholder = /REPLACE/i;
      for (const k of ['PUBLIC_BASE_URL', 'CORS_ORIGINS', 'WEB_BASE_URL'] as const) {
        if (placeholder.test(v[k])) ctx.addIssue({ code: 'custom', path: [k], message: `${k} still contains a REPLACE placeholder in .env.production` });
      }
      if (v.LOGIN_LOCKOUT === 'off') ctx.addIssue({ code: 'custom', path: ['LOGIN_LOCKOUT'], message: 'Production must keep LOGIN_LOCKOUT=on' });
      if (v.LOGIN_LOCKOUT === 'off') ctx.addIssue({ code: 'custom', path: ['LOGIN_LOCKOUT'], message: 'Production must keep LOGIN_LOCKOUT=on' });
      if (v.STORAGE_TYPE === 'local') ctx.addIssue({ code: 'custom', path: ['STORAGE_TYPE'], message: 'Production must use STORAGE_TYPE=space (local disk is not durable on the host)' });
      if (v.TRACKING_ROAD_ROUTE === 'MOCK') ctx.addIssue({ code: 'custom', path: ['TRACKING_ROAD_ROUTE'], message: 'TRACKING_ROAD_ROUTE=MOCK is for local testing only and is refused in production' });
      if (v.GOOGLE_ROADS_MATCH === 'MOCK') ctx.addIssue({ code: 'custom', path: ['GOOGLE_ROADS_MATCH'], message: 'GOOGLE_ROADS_MATCH=MOCK is for local testing only and is refused in production' });
      if (v.GOOGLE_ROUTES_ESTIMATE === 'MOCK') ctx.addIssue({ code: 'custom', path: ['GOOGLE_ROUTES_ESTIMATE'], message: 'GOOGLE_ROUTES_ESTIMATE=MOCK is for local testing only and is refused in production' });
    }
  });

/** The validation schema itself (tests check the production rules without exiting the process). */
export const envSchema = schema;
const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  console.error('Invalid environment configuration:', parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const env = {
  ...parsed.data,
  // The project mail is the same PHP API as the vendor / forgot-password mails (mailtype "project"), so the shared
  // SIGNAGE_MAIL_URL / SIGNAGE_MAIL_KEY are used unless a separate API URL / key is set.
  SIGNAGE_MAIL_API_URL: parsed.data.SIGNAGE_MAIL_API_URL ?? parsed.data.SIGNAGE_MAIL_URL,
  SIGNAGE_MAIL_API_KEY: parsed.data.SIGNAGE_MAIL_API_KEY ?? parsed.data.SIGNAGE_MAIL_KEY,
  corsOrigins: parsed.data.CORS_ORIGINS.split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean),
  cookieSecure: parsed.data.COOKIE_SECURE === 'true',
  dnsServers: parsed.data.DNS_SERVERS.split(',').map((x) => x.trim()).filter(Boolean),
  isProd: parsed.data.NODE_ENV === 'production',
  mailLive: parsed.data.MAIL_SEND_LIVE ? parsed.data.MAIL_SEND_LIVE === 'true' : parsed.data.NODE_ENV === 'production',
  /** `production` is accepted as an alias for `space`. */
  storage: parsed.data.STORAGE_TYPE === 'local' ? ('local' as const) : ('space' as const),
  routingUrl: parsed.data.ROUTING_URL.replace(/\/+$/, ''),
  geocoderUrl: parsed.data.GEOCODER_URL.replace(/\/+$/, ''),
  publicBaseUrl: parsed.data.PUBLIC_BASE_URL.replace(/\/+$/, ''),
  webBaseUrl: parsed.data.WEB_BASE_URL.replace(/\/+$/, ''),
  /** Email is sent only when an SMTP server and a From address are configured. */
  mailEnabled: !!(parsed.data.SMTP_HOST && parsed.data.MAIL_FROM),
  phpMailEnabled: !!parsed.data.PHP_MAIL_URL,
  /** Replies are read only when the reply mailbox login is configured. */
  imapEnabled: !!(parsed.data.IMAP_HOST && parsed.data.IMAP_USER && parsed.data.IMAP_PASS),
  /** Code Requests / vendor / auth mails: the signage PHP mail API (SIGNAGE_MAIL_URL + SIGNAGE_MAIL_KEY). */
  signageMailEnabled: !!(parsed.data.SIGNAGE_MAIL_URL && parsed.data.SIGNAGE_MAIL_KEY),
  /** Project code request email (Recce Assign): the signage email API (SIGNAGE_MAIL_API_URL + SIGNAGE_MAIL_API_KEY). */
  signageProjectMailEnabled: !!((parsed.data.SIGNAGE_MAIL_API_URL ?? parsed.data.SIGNAGE_MAIL_URL) && (parsed.data.SIGNAGE_MAIL_API_KEY ?? parsed.data.SIGNAGE_MAIL_KEY)),
  /** Wrong-attempt account lock + login rate limit (LOGIN_LOCKOUT=off switches both off for local testing). */
  loginLockoutOn: parsed.data.LOGIN_LOCKOUT === 'on',
  /** The ZOHO_API_ENABLED master switch alone (keys may or may not be there). */
  zohoApiOn: parsed.data.ZOHO_API_ENABLED === 'true',
  shopContactVerification: parsed.data.SHOP_CONTACT_VERIFICATION !== 'false',
  projectLifecycle: parsed.data.PROJECT_LIFECYCLE !== 'false',
  requireShopOverview: parsed.data.REQUIRE_SHOP_OVERVIEW === 'true',
  shopOverviewMaxAccuracyM: parsed.data.SHOP_OVERVIEW_MAX_ACCURACY_M,
  trackingDeviceBound: parsed.data.TRACKING_DEVICE_BOUND === 'true',
  trackingMotionUsers: new Set(parsed.data.TRACKING_MOTION_USER_IDS.split(',').map((x) => x.trim()).filter(Boolean)),
  /** Zoho keys are in the environment (whatever the switch says). */
  zohoConfigured: !!(parsed.data.ZOHO_ORGANIZATION_ID && (parsed.data.ZOHO_ACCESS_TOKEN || (parsed.data.ZOHO_CLIENT_ID && parsed.data.ZOHO_CLIENT_SECRET && parsed.data.ZOHO_REFRESH_TOKEN))),
  /** CRM customers: keys present AND the switch on. */
  zohoCustomersLive: parsed.data.ZOHO_API_ENABLED === 'true' && !!(parsed.data.ZOHO_CLIENT_ID && parsed.data.ZOHO_CLIENT_SECRET && parsed.data.ZOHO_REFRESH_TOKEN),
  zohoCanRefresh: !!(parsed.data.ZOHO_CLIENT_ID && parsed.data.ZOHO_CLIENT_SECRET && parsed.data.ZOHO_REFRESH_TOKEN),
  /** Zoho may be called right now: the switch is on AND the keys are there. Everything that reads Zoho live checks this. */
  zohoEnabled: parsed.data.ZOHO_API_ENABLED === 'true' && !!(parsed.data.ZOHO_ORGANIZATION_ID && (parsed.data.ZOHO_ACCESS_TOKEN || (parsed.data.ZOHO_CLIENT_ID && parsed.data.ZOHO_CLIENT_SECRET && parsed.data.ZOHO_REFRESH_TOKEN))),
  zohoSyncMs: parsed.data.ZOHO_SYNC_INTERVAL_MINUTES * 60_000,
  zohoAccountsUrl: parsed.data.ZOHO_ACCOUNTS_URL.replace(/\/+$/, ''),
  zohoApiUrl: parsed.data.ZOHO_API_URL.replace(/\/+$/, ''),
  /** The BOM Studio link (sign-in hand-over and sending approved boards) works only when all three BOM_* values are set. */
  bomEnabled: !!(parsed.data.BOM_API_URL && parsed.data.BOM_WEB_URL && parsed.data.BOM_SSO_SECRET),
  bomApiUrl: (parsed.data.BOM_API_URL ?? '').replace(/\/+$/, ''),
  bomWebUrl: (parsed.data.BOM_WEB_URL ?? '').replace(/\/+$/, ''),
  pushEnabled: !!(parsed.data.VAPID_PUBLIC_KEY && parsed.data.VAPID_PRIVATE_KEY),
};
