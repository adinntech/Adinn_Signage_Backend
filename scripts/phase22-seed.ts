/**
 * Phase 2.2 LOCAL test data (test only). Connects through connectIsolated(): only mongodb://127.0.0.1:27017/signage_recce_phase22,
 * no .env fallback, outside services off. Never deletes, resets or touches records outside the PHASE22_TEST_ data set.
 *
 *   npx tsx scripts/phase22-seed.ts             one test project, 3 in-house shops, one RECCE_EXECUTIVE login (no MPIN yet)
 *   npx tsx scripts/phase22-seed.ts ops         asks an MPIN (hidden, typed locally), creates the OPERATIONS test login and
 *                                               makes it the project's Operations owner (Project.assignedTo)
 *   npx tsx scripts/phase22-seed.ts field-mpin  asks an MPIN (hidden) for the field test login (needed only for phone tests)
 *
 * Idempotent: records are found by deterministic keys (project code, siteCode, email). A record with that key that is not
 * part of the test data set (wrong prefix, role or link) stops the script before anything is written.
 */
import { connectIsolated } from './isolated-local-server';

const PREFIX = 'PHASE22_TEST_';
const PROJECT_CODE = 'PHASE22_TEST_PRJ_001';
const FIELD_EMAIL = 'phase22.field@phase22.test';
const OPS_EMAIL = 'phase22.ops@phase22.test';
const FIELD_EMPLOYEE_ID = 'PHASE22_TEST_FIELD';
const OPS_EMPLOYEE_ID = 'PHASE22_TEST_OPS';
// Fictional shops around the default in-house base (no real names, numbers or addresses).
const SHOPS = [
  { seq: 1, name: 'PHASE22_TEST_ Shop Alpha', lat: 9.9312, lng: 78.1205 },
  { seq: 2, name: 'PHASE22_TEST_ Shop Beta', lat: 9.9401, lng: 78.1302 },
  { seq: 3, name: 'PHASE22_TEST_ Shop Gamma', lat: 9.9205, lng: 78.1410 },
];

function stop(msg: string): never {
  console.error(`[phase22-seed] STOPPED: ${msg}. Nothing more was written.`);
  process.exit(1);
}

/** Reads a 4-digit MPIN from the terminal without echoing it. */
async function askMpin(label: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) stop('run this in an interactive terminal (the MPIN is typed, never passed as an argument)');
  const read = (prompt: string) =>
    new Promise<string>((resolve) => {
      process.stdout.write(prompt);
      let v = '';
      stdin.setRawMode(true);
      stdin.resume();
      stdin.setEncoding('utf8');
      const on = (ch: string) => {
        for (const c of ch) {
          if (c === '\r' || c === '\n') {
            stdin.setRawMode(false);
            stdin.pause();
            stdin.off('data', on);
            process.stdout.write('\n');
            return resolve(v);
          }
          if (c === '\u0003') process.exit(1); // Ctrl+C
          if (c === '\u007f' || c === '\b') v = v.slice(0, -1);
          else v += c;
        }
      };
      stdin.on('data', on);
    });
  const a = await read(`${label} MPIN (4 digits, hidden): `);
  const b = await read('Repeat MPIN: ');
  if (a !== b) stop('the two MPINs differ');
  const { mpinRule } = await import('../src/common/validators/credentials');
  const ok = mpinRule.safeParse(a);
  if (!ok.success) stop(ok.error.issues[0]?.message ?? 'invalid MPIN');
  return a;
}

async function main() {
  const mode = process.argv[2] ?? 'seed';
  if (!['seed', 'ops', 'field-mpin'].includes(mode)) stop(`unknown mode "${mode}" (seed | ops | field-mpin)`);
  // Checked before connecting, so a non-interactive run can never leave a login without an MPIN.
  if (mode !== 'seed' && !process.stdin.isTTY) stop('run this in an interactive terminal (the MPIN is typed, never passed as an argument)');
  const { mongoose } = await connectIsolated({ quiet: true });
  const { User } = await import('../src/modules/users/user.model');
  const { Project } = await import('../src/modules/projects/project.model');
  const { Site } = await import('../src/modules/sites/site.model');
  const { hashMpin } = await import('../src/modules/auth/auth.service');
  await Promise.all([User.init(), Project.init(), Site.init()]);

  /** A test login: reused only when it is ours (same role, test name); otherwise stop. */
  async function testUser(email: string, role: 'RECCE_EXECUTIVE' | 'OPERATIONS', name: string, employeeId: string) {
    const byEmail = await User.findOne({ email }).lean();
    const byEmp = await User.findOne({ employeeId }).lean();
    if (byEmp && String(byEmp._id) !== String(byEmail?._id)) stop(`employee ID ${employeeId} belongs to another login`);
    if (byEmail) {
      if (byEmail.role !== role || !byEmail.name.startsWith(PREFIX)) stop(`${email} exists but is not the ${role} test login`);
      return { user: byEmail, created: false };
    }
    const user = await User.create({ name, email, employeeId, role, authMethod: 'MPIN', isActive: true });
    return { user: user.toObject(), created: true };
  }

  async function testProject() {
    const p = await Project.findOne({ code: PROJECT_CODE }).lean();
    if (p && !p.name.startsWith(PREFIX)) stop(`project code ${PROJECT_CODE} exists but is not the test project`);
    return p;
  }

  if (mode === 'field-mpin') {
    const u = await User.findOne({ email: FIELD_EMAIL }).lean();
    if (!u || u.role !== 'RECCE_EXECUTIVE' || !u.name.startsWith(PREFIX)) stop('run the seed first (field test login not found)');
    const mpin = await askMpin('Field test login');
    await User.updateOne({ _id: u._id, email: FIELD_EMAIL }, { $set: { authMethod: 'MPIN', mpinHash: await hashMpin(mpin) } });
    console.log(`[phase22-seed] MPIN set for RECCE_EXECUTIVE ${FIELD_EMAIL} (id ${u._id})`);
  } else if (mode === 'ops') {
    const project = await testProject();
    if (!project) stop('run the seed first (test project not found)');
    if (project.assignedTo) {
      const holder = await User.findById(project.assignedTo).lean();
      if (!holder || holder.email !== OPS_EMAIL) stop('the test project is already assigned to a login that is not the OPS test login');
    }
    const existing = await User.findOne({ email: OPS_EMAIL }).select('+mpinHash').lean();
    const { user, created } = await testUser(OPS_EMAIL, 'OPERATIONS', 'PHASE22_TEST_ Operations', OPS_EMPLOYEE_ID);
    if (created || !existing?.mpinHash) {
      const mpin = await askMpin('OPS test login');
      await User.updateOne({ _id: user._id, email: OPS_EMAIL }, { $set: { mpinHash: await hashMpin(mpin) } });
    } else console.log('[phase22-seed] OPS test login already has an MPIN (kept; nothing asked)');
    const assigned = await Project.updateOne({ _id: project._id, code: PROJECT_CODE, $or: [{ assignedTo: null }, { assignedTo: user._id }] }, { $set: { assignedTo: user._id } });
    console.log(`[phase22-seed] OPERATIONS ${OPS_EMAIL} ${created ? 'created' : 'reused'} (id ${user._id}); project ${PROJECT_CODE} assignedTo = OPS (${assigned.modifiedCount ? 'set' : 'already set'})`);
  } else {
    const { user: field, created: fieldCreated } = await testUser(FIELD_EMAIL, 'RECCE_EXECUTIVE', 'PHASE22_TEST_ Field Executive', FIELD_EMPLOYEE_ID);
    let project = await testProject();
    const projectCreated = !project;
    if (!project) {
      project = (
        await Project.create({
          code: PROJECT_CODE,
          name: 'PHASE22_TEST_ Tracking Verification Project',
          requirementType: 'SHOP_MEASUREMENT',
          district: 'PHASE22_TEST_ District',
          campaign: 'PHASE22_TEST_ Campaign',
          status: 'RECCE_ASSIGNED',
          recceRequired: true,
          siteCount: SHOPS.length,
        })
      ).toObject();
    }
    const now = new Date();
    const rows: { id: string; code: string; created: boolean }[] = [];
    for (const s of SHOPS) {
      const siteCode = `${PROJECT_CODE}-S00${s.seq}`;
      const found = await Site.findOne({ siteCode }).lean();
      if (found) {
        if (String(found.project) !== String(project._id) || !found.shopName?.startsWith(PREFIX)) stop(`site ${siteCode} exists but is not a test shop of ${PROJECT_CODE}`);
        if (found.assignedTo && String(found.assignedTo) !== String(field._id)) stop(`site ${siteCode} is assigned to another login`);
        rows.push({ id: String(found._id), code: siteCode, created: false });
        continue;
      }
      const site = await Site.create({
        project: project._id,
        siteCode,
        seq: s.seq,
        scenario: 'MEASUREMENT_REQUIRED',
        shopName: s.name,
        dealerName: 'PHASE22_TEST_ Dealer',
        location: 'PHASE22_TEST_ Area',
        district: 'PHASE22_TEST_ District',
        address1: `PHASE22_TEST_ Street ${s.seq}`,
        boardType: 'GSB',
        width: 10,
        height: 4,
        unit: 'ft',
        quantity: 1,
        lat: s.lat,
        lng: s.lng,
        geoQuality: 'MANUAL',
        // Same fields the real in-house allocation + assignment write (costing / allocation services).
        channel: 'IN_HOUSE',
        allocatedAt: now,
        assignedTo: field._id,
        assignedToAt: now,
        status: 'IN_PROGRESS',
      });
      rows.push({ id: String(site._id), code: siteCode, created: true });
    }
    console.log(`[phase22-seed] field login ${FIELD_EMAIL} ${fieldCreated ? 'created' : 'reused'} (id ${field._id}, role RECCE_EXECUTIVE, no MPIN until "field-mpin")`);
    console.log(`[phase22-seed] project ${PROJECT_CODE} ${projectCreated ? 'created' : 'reused'} (id ${project._id})`);
    for (const r of rows) console.log(`[phase22-seed] site ${r.code} ${r.created ? 'created' : 'reused'} (id ${r.id})`);
  }

  const counts = {
    users: await User.countDocuments(),
    projects: await Project.countDocuments(),
    sites: await Site.countDocuments(),
  };
  console.log(`[phase22-seed] totals in signage_recce_phase22: ${JSON.stringify(counts)}`);
  await mongoose.disconnect();
}

main().catch((e) => {
  console.error('[phase22-seed] failed:', e instanceof Error ? e.message : e);
  process.exit(1);
});
