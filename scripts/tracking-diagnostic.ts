/**
 * READ-ONLY tracking diagnostic. Reports capture mode, config version, source mix, intervals, gaps and data quality per
 * session, from aggregate numbers and anonymised references only. No coordinates, names, tokens or secrets are printed.
 *
 * Run (PowerShell), against a dedicated database user that only has the Atlas `read` role:
 *   $env:TRACKING_DIAG_MONGODB_URI = "mongodb+srv://<user>:<url-encoded-password>@<cluster-host>/<databaseName>?retryWrites=true&w=majority"
 *   npx tsx scripts/tracking-diagnostic.ts --check                                   # connection + read-access test only
 *   npx tsx scripts/tracking-diagnostic.ts --from 2026-12-20 --to 2026-12-26 [--session <id>] [--user <id>] [--max-sessions 200] [--json]
 *
 * Safety:
 *  - Uses ONLY TRACKING_DIAG_MONGODB_URI. It never reads .env, never falls back to MONGODB_URI.
 *  - The URI is validated before connecting; no error message ever contains the URI, user name, password or host.
 *  - Refuses to run if the connected user holds any write privilege, unless --allow-writable-user.
 *  - Talks to the database only through readOnlyDb(): find + aggregate on locationfixes / projectworksessions / trackingheartbeats.
 *    $out / $merge are refused. The handle has no insert/update/delete/drop methods.
 *  - --from / --to are IST calendar days; `to` is inclusive.
 */
import mongoose from 'mongoose';
import { runDiagnostic } from './lib/tracking-diagnostic';
import { DiagError, openDiagConnection, toDiagError, verifyReadAccess, type ClientFactory } from './lib/tracking-diagnostic-connection';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const flag = (name: string) => process.argv.includes(`--${name}`);
const istDay = (s: string, plusDays = 0) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new DiagError('BAD_ARGUMENT', `Bad date "${s}" (use YYYY-MM-DD)`);
  return new Date(Date.parse(`${s}T00:00:00+05:30`) + plusDays * 86_400_000);
};
const oidCheck = (s: string) => { if (!/^[a-f0-9]{24}$/i.test(s)) throw new DiagError('BAD_ARGUMENT', 'Session / user filter must be a 24-character id'); return new mongoose.Types.ObjectId(s); };

const factory: ClientFactory = (uri) => new mongoose.mongo.MongoClient(uri, { readPreference: 'secondaryPreferred', appName: 'tracking-diagnostic-readonly', serverSelectionTimeoutMS: 15_000 }) as unknown as ReturnType<ClientFactory>;

async function main() {
  const checkOnly = flag('check');
  let opts: Parameters<typeof runDiagnostic>[1] | null = null;
  if (!checkOnly) {
    const from = arg('from'), to = arg('to');
    if (!from || !to) throw new DiagError('BAD_ARGUMENT', '--from and --to (YYYY-MM-DD, IST) are required (or use --check)');
    opts = { from: istDay(from), to: istDay(to, 1), sessionId: arg('session'), userId: arg('user'), maxSessions: Number(arg('max-sessions') ?? 200) };
    if (opts.sessionId) oidCheck(opts.sessionId);
    if (opts.userId) oidCheck(opts.userId);
    if (+opts.to <= +opts.from) throw new DiagError('BAD_ARGUMENT', '--to must not be before --from');
  }

  // Only TRACKING_DIAG_MONGODB_URI is read from the environment (inside openDiagConnection).
  const conn = await openDiagConnection(process.env, factory, { allowWritableUser: flag('allow-writable-user') });
  try {
    if (checkOnly) {
      const r = await verifyReadAccess(conn.db, process.env.TRACKING_DIAG_MONGODB_URI);
      console.log('Connection OK (read-only user, no write privilege).');
      for (const [name, st] of Object.entries(r)) console.log(`  ${name}: ${st}`);
      if (Object.values(r).includes('DENIED')) throw new DiagError('READ_DENIED', 'At least one required collection is not readable by this user.');
      return;
    }
    const report = await runDiagnostic(conn.db, opts!, oidCheck);
    if (flag('json')) { console.log(JSON.stringify(report, null, 2)); return; }
    printText(report);
  } finally {
    await conn.close();
  }
}

function printText(r: Awaited<ReturnType<typeof runDiagnostic>>) {
  const s = r.summary;
  console.log(`Tracking diagnostic (read-only)  ${r.range.from} -> ${r.range.to}${r.truncatedAtMaxSessions ? '  [TRUNCATED at --max-sessions]' : ''}`);
  console.log(`sessions=${s.sessions} fixes=${s.fixesTotal} moving=${s.movingTotal} stayUpdate=${s.stayUpdateTotal}`);
  console.log('config version :', JSON.stringify(s.byConfigVersion));
  console.log('grant mode     :', JSON.stringify(s.byGrantCaptureMode));
  console.log('phone mode     :', JSON.stringify(s.bySessionCaptureMode));
  console.log('moving cadence :', JSON.stringify(s.byCadence));
  console.log('issues         :', JSON.stringify(s.issueCounts));
  console.log('\nsession    user      ver grant    cadence          moving(med/max s) stay  total  gaps>30m  accMed  issues');
  for (const x of r.sessions) {
    console.log([x.session, x.user, `v${x.trackingConfigVersion}`.padEnd(3), String(x.grantCaptureMode ?? '-').padEnd(8), x.cadence.padEnd(15),
      `${x.byClass.MOVING_PERIODIC ?? 0}(${x.moving.medianS ?? '-'}/${x.moving.maxS ?? '-'})`.padEnd(18), String(x.byClass.STAY_UPDATE ?? 0).padEnd(5), String(x.fixesTotal).padEnd(6),
      String(x.moving.gapsOver30m).padEnd(9), String(x.accuracy.medianM ?? '-').padEnd(7), x.issues.join(',') || '-'].join(' '));
  }
}

// Every failure is mapped to a safe message (no URI, user, password or host) before it is printed.
main().catch((e) => { const d = toDiagError(e, process.env.TRACKING_DIAG_MONGODB_URI); console.error(`tracking-diagnostic [${d.code}]: ${d.message}`); process.exit(1); });
