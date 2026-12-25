/**
 * READ-ONLY tracking diagnostic (Stage 2A). Reports capture mode, config version, source mix, intervals, gaps and data quality per
 * session, from aggregate numbers and anonymised references only. No coordinates, names, tokens or secrets are printed.
 *
 * Run (PowerShell), against a database user that only has the `read` role:
 *   $env:TRACKING_DIAG_MONGODB_URI = "<read-only connection string>"
 *   npx tsx scripts/tracking-diagnostic.ts --from 2026-12-20 --to 2026-12-25 [--session <id>] [--user <id>] [--max-sessions 200] [--json]
 *
 * Safety:
 *  - Uses ONLY TRACKING_DIAG_MONGODB_URI. It never reads .env, never falls back to MONGODB_URI.
 *  - Refuses to run if the connected user holds any write privilege (insert/update/remove/drop/createIndex...), unless --allow-writable-user.
 *  - Talks to the database only through readOnlyDb(): find + aggregate on locationfixes / projectworksessions / trackingheartbeats.
 *    $out / $merge are refused. The handle has no insert/update/delete/drop methods.
 *  - --from / --to are IST calendar days; `to` is inclusive.
 */
import mongoose from 'mongoose';
import { hasWritePrivileges, readOnlyDb, runDiagnostic, type RawCollection } from './lib/tracking-diagnostic';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const flag = (name: string) => process.argv.includes(`--${name}`);
const istDay = (s: string, plusDays = 0) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new Error(`Bad date "${s}" (use YYYY-MM-DD)`);
  return new Date(Date.parse(`${s}T00:00:00+05:30`) + plusDays * 86_400_000);
};
const oidCheck = (s: string) => { if (!/^[a-f0-9]{24}$/i.test(s)) throw new Error('Session / user filter must be a 24-character id'); return new mongoose.Types.ObjectId(s); };

async function main() {
  const uri = process.env.TRACKING_DIAG_MONGODB_URI;
  if (!uri) throw new Error('Set TRACKING_DIAG_MONGODB_URI to an explicit READ-ONLY connection string. (MONGODB_URI is deliberately not used.)');
  const from = arg('from'), to = arg('to');
  if (!from || !to) throw new Error('--from and --to (YYYY-MM-DD, IST) are required');
  const opts = { from: istDay(from), to: istDay(to, 1), sessionId: arg('session'), userId: arg('user'), maxSessions: Number(arg('max-sessions') ?? 200) };
  if (opts.sessionId) oidCheck(opts.sessionId);
  if (opts.userId) oidCheck(opts.userId);
  if (+opts.to <= +opts.from) throw new Error('--to must not be before --from');

  const client = new mongoose.mongo.MongoClient(uri, { readPreference: 'secondaryPreferred', appName: 'tracking-diagnostic-readonly', serverSelectionTimeoutMS: 15_000 });
  await client.connect();
  try {
    const db = client.db();
    if (!flag('allow-writable-user')) {
      const st = (await db.command({ connectionStatus: 1, showPrivileges: true })) as { authInfo?: { authenticatedUserPrivileges?: { actions?: string[] }[] } };
      if (hasWritePrivileges(st.authInfo?.authenticatedUserPrivileges)) throw new Error('This database user can write. Use a read-only user (or pass --allow-writable-user knowingly; the script itself still only reads).');
    }
    const handle = readOnlyDb({ collection: (n: string) => db.collection(n) as unknown as RawCollection });
    const report = await runDiagnostic(handle, opts, oidCheck);
    if (flag('json')) { console.log(JSON.stringify(report, null, 2)); return; }
    printText(report);
  } finally {
    await client.close();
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

main().catch((e) => { console.error(`tracking-diagnostic: ${e instanceof Error ? e.message : 'failed'}`); process.exit(1); });
