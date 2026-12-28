import { ALLOWED_COLLECTIONS, hasWritePrivileges, readOnlyDb, type RawCollection, type ReadOnlyDb } from './tracking-diagnostic';

/**
 * Connection handling for the READ-ONLY tracking diagnostic. Driver-free on purpose (the driver is injected), so it is testable offline.
 *  - The ONLY input is the variable TRACKING_DIAG_MONGODB_URI. MONGODB_URI and .env files are never read.
 *  - The URI is validated before any network call; error messages never contain the URI, user name, password or host.
 */

export const DIAG_ENV_VAR = 'TRACKING_DIAG_MONGODB_URI';

export class DiagError extends Error {
  constructor(public readonly code: string, message: string) { super(message); this.name = 'DiagError'; }
}

const LABEL = '[a-z0-9](?:[a-z0-9-]*[a-z0-9])?';
const HOST_RE = new RegExp(`^${LABEL}(?:\\.${LABEL})*$`, 'i');
const PLACEHOLDER_RE = /\.\.\.|[<>{}]|\bcluster-?host\b|\byour[-_]?|\bexample\b|\bxxxx+\b|\bhost(name)?\b$/i;

export type ParsedDiagUri = { scheme: 'mongodb' | 'mongodb+srv'; hosts: string[]; database: string; username: string | null; password: string | null };

/** Validates shape only (no network). Throws DiagError with a safe message. */
export function validateDiagUri(raw: string | undefined): ParsedDiagUri {
  if (raw === undefined || raw.trim() === '') throw new DiagError('MISSING_URI', `${DIAG_ENV_VAR} is not set. Set it to the connection string of a dedicated READ-ONLY database user. (MONGODB_URI is deliberately never used.)`);
  const uri = raw.trim();
  const m = /^(mongodb(?:\+srv)?):\/\/([^/?]*)(?:\/([^?]*))?(?:\?(.*))?$/.exec(uri);
  if (!m) throw new DiagError('INVALID_URI', `${DIAG_ENV_VAR} must start with mongodb:// or mongodb+srv:// and follow the Atlas format: scheme://user:password@host/databaseName?options`);
  const scheme = m[1] as ParsedDiagUri['scheme'];
  const authority = m[2] ?? '';
  const database = decodeURIComponentSafe(m[3] ?? '');
  const at = authority.lastIndexOf('@');
  const userinfo = at >= 0 ? authority.slice(0, at) : '';
  const hostPart = at >= 0 ? authority.slice(at + 1) : authority;
  let username: string | null = null, password: string | null = null;
  if (userinfo) {
    const c = userinfo.indexOf(':');
    username = c >= 0 ? userinfo.slice(0, c) : userinfo;
    password = c >= 0 ? userinfo.slice(c + 1) : null;
    // Reserved characters must be percent-encoded in user name and password (an '@' or '/' inside would silently shift the host).
    if (/[@/?#[\]]/.test(username) || (password !== null && /[@/?#[\]:]/.test(password.replace(/%[0-9a-f]{2}/gi, '')))) {
      throw new DiagError('PASSWORD_NEEDS_ENCODING', 'The user name or password contains a reserved character (@ : / ? # [ ]). Percent-encode it (for example @ becomes %40) or create a database user with a simpler password.');
    }
  }
  if (!userinfo) throw new DiagError('MISSING_CREDENTIALS', 'The connection string has no user name / password. Use the dedicated read-only database user.');
  const hosts = hostPart.split(',').map((h) => h.trim());
  if (!hostPart || hosts.some((h) => !h)) throw new DiagError('INVALID_HOST', 'The connection string has no host name. Copy the real one from MongoDB Atlas (Connect > Drivers).');
  if (scheme === 'mongodb+srv' && hosts.some((h) => h.includes(':'))) throw new DiagError('INVALID_SRV_HOST', 'A mongodb+srv:// string must have exactly one host name and no port.');
  for (const h of hosts) {
    const [name, port] = scheme === 'mongodb' ? h.split(/:(?=\d+$)/) : [h, undefined];
    if (PLACEHOLDER_RE.test(h) || !name || !HOST_RE.test(name)) throw new DiagError('INVALID_HOST', 'The host name in the connection string is not a real host name (looks like a placeholder such as "..." or "<cluster>"). Copy the actual connection string from MongoDB Atlas.');
    if (port !== undefined && !(Number(port) > 0 && Number(port) < 65536)) throw new DiagError('INVALID_HOST', 'The port in the connection string is not valid.');
  }
  if (scheme === 'mongodb+srv') {
    if (hosts.length !== 1 || hosts[0]!.includes(':')) throw new DiagError('INVALID_SRV_HOST', 'A mongodb+srv:// string must have exactly one host name and no port.');
    if (hosts[0]!.split('.').length < 3) throw new DiagError('INVALID_SRV_HOST', 'A mongodb+srv:// host must look like <cluster>.<id>.mongodb.net (at least three parts).');
  }
  if (!database) throw new DiagError('MISSING_DATABASE', 'The connection string has no database name. Add it after the host, for example .../<databaseName>?retryWrites=true (use the production application database name, with the read-only user).');
  return { scheme, hosts, database, username: username ? decodeURIComponentSafe(username) : null, password: password ? decodeURIComponentSafe(password) : null };
}

function decodeURIComponentSafe(s: string) { try { return decodeURIComponent(s); } catch { return s; } }

/** Removes every secret-looking part of a text: the full URI, any mongodb URI, the user name, the password (raw and decoded) and the host names. */
export function maskSecrets(text: string, uri?: string): string {
  let out = String(text ?? '');
  out = out.replace(/mongodb(?:\+srv)?:\/\/[^\s'"`<>]+/gi, 'mongodb://<redacted>');
  if (uri) {
    const secrets = new Set<string>([uri.trim()]);
    try {
      const p = validateDiagUriLoose(uri);
      for (const s of [p.username, p.password, ...p.hosts]) if (s && s.length >= 3) { secrets.add(s); secrets.add(encodeURIComponent(s)); }
    } catch { /* loose parse failed: the generic URI mask above still applies */ }
    for (const s of [...secrets].sort((a, b) => b.length - a.length)) out = out.split(s).join('<redacted>');
  }
  return out;
}

/** Parse for masking only: never throws on a placeholder host. */
function validateDiagUriLoose(uri: string) {
  const m = /^mongodb(?:\+srv)?:\/\/([^/?]*)/.exec(uri.trim());
  const authority = m?.[1] ?? '';
  const at = authority.lastIndexOf('@');
  const userinfo = at >= 0 ? authority.slice(0, at) : '';
  const c = userinfo.indexOf(':');
  return { username: userinfo ? decodeURIComponentSafe(c >= 0 ? userinfo.slice(0, c) : userinfo) : null, password: c >= 0 ? decodeURIComponentSafe(userinfo.slice(c + 1)) : null, hosts: (at >= 0 ? authority.slice(at + 1) : authority).split(',').map((h) => h.replace(/:\d+$/, '')).filter(Boolean) };
}

/** Maps a driver / DNS error to a safe, understandable DiagError. The original message is only used after masking. */
export function toDiagError(e: unknown, uri?: string): DiagError {
  if (e instanceof DiagError) return e;
  const err = e as { name?: string; code?: unknown; codeName?: string; message?: string; syscall?: string; cause?: { code?: unknown } };
  const text = `${err?.name ?? ''} ${err?.code ?? ''} ${err?.codeName ?? ''} ${err?.syscall ?? ''} ${err?.message ?? ''} ${err?.cause?.code ?? ''}`;
  const code = String(err?.code ?? err?.cause?.code ?? '');
  if (/EBADNAME|ENOTFOUND|ENODATA|EAI_AGAIN|querySrv|querytxt/i.test(text) && /srv|querySrv|ENOTFOUND|EBADNAME|ENODATA|EAI_AGAIN/i.test(text)) return new DiagError('DNS_FAILURE', 'DNS lookup of the database host failed. Check the host name copied from Atlas, your internet / DNS (try another network or DNS 8.8.8.8), and that the cluster still exists.');
  if (code === '18' || /AuthenticationFailed|bad auth|Authentication failed/i.test(text)) return new DiagError('AUTH_FAILED', 'Authentication failed. Check the database user name and password (special characters must be URL-encoded) and that the user belongs to this project.');
  if (code === '13' || /Unauthorized|not authorized|requires authentication/i.test(text)) return new DiagError('READ_DENIED', 'The database user is not allowed to read a required collection. Give it the read role (or read on locationfixes, projectworksessions, trackingheartbeats) on the application database.');
  if (/MongoServerSelectionError|Server selection timed out|ETIMEDOUT|ECONNREFUSED|timed out|ReplicaSetNoPrimary|\bssl\b|\btls\b/i.test(text)) return new DiagError('CONNECT_TIMEOUT', 'Could not reach the database before the timeout. Most often the Atlas Network Access list does not contain this PC\'s current IP address (add it temporarily), or a firewall / VPN blocks port 27017.');
  if (/MongoParseError|Invalid scheme|Invalid connection string|URI|option .* not supported/i.test(text)) return new DiagError('INVALID_URI', 'The connection string was rejected by the MongoDB driver as invalid. Re-copy it from Atlas.');
  return new DiagError('CONNECT_FAILED', `Connection failed: ${maskSecrets(err?.message ?? 'unknown error', uri).slice(0, 160)}`);
}

export type DiagClient = { connect(): Promise<unknown>; close(): Promise<unknown>; db(): { collection(name: string): unknown; command(c: object): Promise<unknown> } };
export type ClientFactory = (uri: string) => DiagClient;

export type OpenOptions = { allowWritableUser?: boolean };

/** Reads ONLY TRACKING_DIAG_MONGODB_URI from the given env object. Never touches any other variable or file. */
export async function openDiagConnection(env: Record<string, string | undefined>, factory: ClientFactory, opts: OpenOptions = {}): Promise<{ db: ReadOnlyDb; close(): Promise<void>; database: string }> {
  const uri = env[DIAG_ENV_VAR];
  const parsed = validateDiagUri(uri);
  const client = factory(uri!.trim());
  const close = async () => { try { await client.close(); } catch { /* already closed */ } };
  try {
    await client.connect();
    const native = client.db();
    if (!opts.allowWritableUser) {
      const st = (await native.command({ connectionStatus: 1, showPrivileges: true })) as { authInfo?: { authenticatedUserPrivileges?: { actions?: string[] }[] } };
      if (hasWritePrivileges(st.authInfo?.authenticatedUserPrivileges)) throw new DiagError('WRITABLE_USER', 'This database user can write. Use a dedicated read-only user (Atlas role: read). The script refuses to run with a writable user.');
    }
    const db = readOnlyDb({ collection: (n: string) => native.collection(n) as RawCollection });
    return { db, close, database: parsed.database };
  } catch (e) {
    await close();
    throw toDiagError(e, uri);
  }
}

/** Minimal read check: one `find` (limit 1, _id only) per required collection. Returns only OK / EMPTY / DENIED per collection; no data. */
export async function verifyReadAccess(db: ReadOnlyDb, uri?: string): Promise<Record<string, 'OK' | 'EMPTY' | 'DENIED'>> {
  const out: Record<string, 'OK' | 'EMPTY' | 'DENIED'> = {};
  for (const name of [...ALLOWED_COLLECTIONS].sort()) {
    try {
      const rows = (await db.find(name, {}, { limit: 1, projection: { _id: 1 } })) as unknown[];
      out[name] = rows.length ? 'OK' : 'EMPTY';
    } catch (e) {
      const d = toDiagError(e, uri);
      if (d.code === 'READ_DENIED') out[name] = 'DENIED'; else throw d;
    }
  }
  return out;
}
