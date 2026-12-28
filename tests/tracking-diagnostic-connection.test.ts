import { describe, expect, it } from 'vitest';
import { DIAG_ENV_VAR, DiagError, maskSecrets, openDiagConnection, toDiagError, validateDiagUri, verifyReadAccess, type DiagClient } from '../scripts/lib/tracking-diagnostic-connection';

// Synthetic values only. No network, no production data, no real credentials.
const GOOD = 'mongodb+srv://diag_reader:S3cr%40tPass@cluster0.ab1cd.mongodb.net/appdb?retryWrites=true&w=majority';

const fakeClient = (o: { connectErr?: unknown; privileges?: { actions: string[] }[]; findErr?: unknown; empty?: string[] } = {}) => {
  const calls: string[] = [];
  const client: DiagClient = {
    connect: async () => { calls.push('connect'); if (o.connectErr) throw o.connectErr; },
    close: async () => { calls.push('close'); },
    db: () => ({
      command: async (c: object) => { calls.push(`command:${Object.keys(c)[0]}`); return { authInfo: { authenticatedUserPrivileges: o.privileges ?? [{ actions: ['find', 'listCollections'] }] } }; },
      collection: (name: string) => ({
        find: () => ({ toArray: async () => { calls.push(`find:${name}`); if (o.findErr) throw o.findErr; return o.empty?.includes(name) ? [] : [{ _id: 1 }]; } }),
        aggregate: () => ({ toArray: async () => [] }),
      }),
    }),
  };
  return { client, calls };
};

describe('validateDiagUri', () => {
  it('accepts a normal Atlas SRV string and returns no secrets in the shape used for messages', () => {
    const p = validateDiagUri(GOOD);
    expect(p.scheme).toBe('mongodb+srv');
    expect(p.database).toBe('appdb');
    expect(p.password).toBe('S3cr@tPass');
  });
  it('missing variable', () => {
    expect(() => validateDiagUri(undefined)).toThrowError(/TRACKING_DIAG_MONGODB_URI is not set/);
    expect(() => validateDiagUri('  ')).toThrow(DiagError);
  });
  it('the exact placeholder that failed in practice is refused before any network call', () => {
    expect(() => validateDiagUri('mongodb+srv://...')).toThrow(DiagError);
    let code = '';
    try { validateDiagUri('mongodb+srv://user:pass@.../appdb'); } catch (e) { code = (e as DiagError).code; }
    expect(code).toBe('INVALID_HOST');
    for (const bad of ['mongodb+srv://u:p@<cluster-host>/db', 'mongodb+srv://u:p@your-cluster.mongodb.net/db', 'mongodb+srv://u:p@cluster-host/db']) {
      expect(() => validateDiagUri(bad)).toThrow(DiagError);
    }
  });
  it('invalid scheme / shape', () => {
    expect(() => validateDiagUri('http://u:p@h.example.com/db')).toThrowError(/mongodb/);
    expect(() => validateDiagUri('not a uri')).toThrow(DiagError);
  });
  it('invalid SRV hostname rules', () => {
    expect(() => validateDiagUri('mongodb+srv://u:p@localhost/db')).toThrowError(/three parts/);
    expect(() => validateDiagUri('mongodb+srv://u:p@a.b.mongodb.net:27017/db')).toThrowError(/no port/);
    expect(() => validateDiagUri('mongodb+srv://u:p@a.b.mongodb.net,c.d.mongodb.net/db')).toThrowError(/exactly one/);
  });
  it('missing database and missing credentials', () => {
    expect(() => validateDiagUri('mongodb+srv://u:p@cluster0.ab1cd.mongodb.net/?retryWrites=true')).toThrowError(/database name/);
    expect(() => validateDiagUri('mongodb+srv://cluster0.ab1cd.mongodb.net/db')).toThrowError(/user name/);
  });
  it('unencoded reserved characters in the password', () => {
    let code = '';
    try { validateDiagUri('mongodb+srv://u:pa@ss@cluster0.ab1cd.mongodb.net/db'); } catch (e) { code = (e as DiagError).code; }
    expect(code).toBe('PASSWORD_NEEDS_ENCODING');
    expect(() => validateDiagUri('mongodb+srv://u:pa%40ss@cluster0.ab1cd.mongodb.net/db')).not.toThrow();
  });
  it('accepts a plain mongodb:// string with a port (local / replica set)', () => {
    expect(validateDiagUri('mongodb://u:p@localhost:27017/db').hosts).toEqual(['localhost:27017']);
  });
});

describe('secret masking', () => {
  it('removes the URI, user name, password (raw and encoded) and host from any text', () => {
    const msg = `failed for ${GOOD}; user diag_reader pass S3cr@tPass enc S3cr%40tPass at cluster0.ab1cd.mongodb.net`;
    const out = maskSecrets(msg, GOOD);
    for (const s of ['diag_reader', 'S3cr@tPass', 'S3cr%40tPass', 'cluster0.ab1cd', 'mongodb+srv://diag']) expect(out).not.toContain(s);
  });
  it('error messages from the driver never carry credentials', () => {
    const e = toDiagError(new Error(`weird failure with ${GOOD}`), GOOD);
    expect(e.message).not.toContain('S3cr');
    expect(e.message).not.toContain('diag_reader');
  });
});

describe('error mapping', () => {
  it('DNS failure (the observed querySrv EBADNAME)', () => {
    const e = Object.assign(new Error('querySrv EBADNAME _mongodb._tcp....'), { code: 'EBADNAME', syscall: 'querySrv' });
    expect(toDiagError(e).code).toBe('DNS_FAILURE');
  });
  it('authentication failure', () => {
    expect(toDiagError(Object.assign(new Error('bad auth : Authentication failed.'), { code: 18, codeName: 'AuthenticationFailed' }), GOOD).code).toBe('AUTH_FAILED');
  });
  it('read permission failure', () => {
    expect(toDiagError(Object.assign(new Error('not authorized on appdb to execute command'), { code: 13, codeName: 'Unauthorized' }), GOOD).code).toBe('READ_DENIED');
  });
  it('connection timeout / Atlas IP access list', () => {
    const e = toDiagError(Object.assign(new Error('Server selection timed out after 15000 ms'), { name: 'MongoServerSelectionError' }), GOOD);
    expect(e.code).toBe('CONNECT_TIMEOUT');
    expect(e.message).toMatch(/Network Access/);
  });
});

describe('openDiagConnection', () => {
  it('successful mocked connection: validates, checks privileges, opens only the read handle, closes cleanly', async () => {
    const { client, calls } = fakeClient();
    const c = await openDiagConnection({ [DIAG_ENV_VAR]: GOOD }, () => client);
    expect(Object.keys(c.db).sort()).toEqual(['aggregate', 'find']);
    expect(c.database).toBe('appdb');
    await c.close();
    expect(calls).toEqual(['connect', 'command:connectionStatus', 'close']);
  });
  it('missing variable: the factory is never called', async () => {
    let made = false;
    await expect(openDiagConnection({}, () => { made = true; return fakeClient().client; })).rejects.toMatchObject({ code: 'MISSING_URI' });
    expect(made).toBe(false);
  });
  it('no fallback to MONGODB_URI (or anything else)', async () => {
    let made = false;
    await expect(openDiagConnection({ MONGODB_URI: GOOD, MONGO_URI: GOOD, DATABASE_URL: GOOD }, () => { made = true; return fakeClient().client; })).rejects.toMatchObject({ code: 'MISSING_URI' });
    expect(made).toBe(false);
  });
  it('invalid SRV host: refused before connect', async () => {
    let made = false;
    await expect(openDiagConnection({ [DIAG_ENV_VAR]: 'mongodb+srv://u:p@.../appdb' }, () => { made = true; return fakeClient().client; })).rejects.toMatchObject({ code: 'INVALID_HOST' });
    expect(made).toBe(false);
  });
  it('DNS failure while connecting is mapped, masked, and the client is closed', async () => {
    const { client, calls } = fakeClient({ connectErr: Object.assign(new Error('querySrv ENOTFOUND _mongodb._tcp.cluster0.ab1cd.mongodb.net'), { code: 'ENOTFOUND' }) });
    const err = await openDiagConnection({ [DIAG_ENV_VAR]: GOOD }, () => client).then(() => { throw new Error("expected failure"); }, (e: unknown) => e as DiagError);
    expect(err.code).toBe('DNS_FAILURE');
    expect(err.message).not.toContain('cluster0');
    expect(calls).toContain('close');
  });
  it('authentication failure while connecting', async () => {
    const { client } = fakeClient({ connectErr: Object.assign(new Error('bad auth : Authentication failed.'), { code: 18 }) });
    await expect(openDiagConnection({ [DIAG_ENV_VAR]: GOOD }, () => client)).rejects.toMatchObject({ code: 'AUTH_FAILED' });
  });
  it('refuses a user with write privileges (and still closes)', async () => {
    const { client, calls } = fakeClient({ privileges: [{ actions: ['find', 'insert', 'update'] }] });
    await expect(openDiagConnection({ [DIAG_ENV_VAR]: GOOD }, () => client)).rejects.toMatchObject({ code: 'WRITABLE_USER' });
    expect(calls).toContain('close');
  });
  it('--allow-writable-user skips only the privilege refusal, the handle is still find/aggregate only', async () => {
    const { client } = fakeClient({ privileges: [{ actions: ['insert'] }] });
    const c = await openDiagConnection({ [DIAG_ENV_VAR]: GOOD }, () => client, { allowWritableUser: true });
    expect(Object.keys(c.db).sort()).toEqual(['aggregate', 'find']);
  });
});

describe('verifyReadAccess', () => {
  it('reports OK / EMPTY per required collection and nothing else', async () => {
    const { client } = fakeClient({ empty: ['trackingheartbeats'] });
    const c = await openDiagConnection({ [DIAG_ENV_VAR]: GOOD }, () => client);
    const r = await verifyReadAccess(c.db, GOOD);
    expect(r).toEqual({ locationfixes: 'OK', projectworksessions: 'OK', trackingheartbeats: 'EMPTY' });
  });
  it('read-only permission failure becomes DENIED, not a crash and not a write attempt', async () => {
    const { client, calls } = fakeClient({ findErr: Object.assign(new Error('not authorized on appdb'), { code: 13 }) });
    const c = await openDiagConnection({ [DIAG_ENV_VAR]: GOOD }, () => client);
    const r = await verifyReadAccess(c.db, GOOD);
    expect(Object.values(r).every((x) => x === 'DENIED')).toBe(true);
    expect(calls.some((x) => /insert|update|delete|drop/.test(x))).toBe(false);
  });
});
