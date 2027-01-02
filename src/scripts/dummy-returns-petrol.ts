/**
 * TEST DATA ONLY (2026-12-23): dummy cash returns and petrol (bike odometer) claims for every in-house person of one project,
 * so the Recce Bills → Return Amount / Petrol Claim sections can be checked.
 *
 * Per person (people with a suspense on the project, A-Z):
 *   Returns: one PENDING ₹50 return and one REJECTED ₹25 return (reason given), each with a generated PNG "payment screenshot".
 *            A PENDING return is approved only when it fits the person's cash in hand (outstanding − open bills − open returns).
 *   Petrol : one travel record (With bike) with two CLOSED bike journeys (start / end odometer PNG photos, km × the current rate).
 *            The last person gets one journey INCOMPLETE instead (status "Incomplete Travel"). Skipped when the person already
 *            has a travel record on the project.
 *
 *   npx tsx src/scripts/dummy-returns-petrol.ts --project 98767566            dry run
 *   npx tsx src/scripts/dummy-returns-petrol.ts --project 98767566 --apply    makes the data
 *   npx tsx src/scripts/dummy-returns-petrol.ts --project 98767566 --clean    removes it (only PENDING / REJECTED dummy returns;
 *                                                                              an approved = posted return is kept)
 *
 * 2027-01-01: --amount <rupees> = only ONE PENDING return of that amount per person (no rejected return, no petrol), e.g. the excess
 * left after the verified bills; --person <name> = only that in-house person (name, any case).
 *   npx tsx src/scripts/dummy-returns-petrol.ts --project 98898878 --person Arun --amount 200 --apply
 */
import { randomUUID } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';
import { Types } from 'mongoose';
import { connectDb, disconnectDb } from '../config/db';
import { nextSeq } from '../common/counter.model';
import { clientNameOf } from '../modules/clients/clientDetails';
import { discardStoredFiles, storeEmbeddedFile } from '../modules/files/file.service';
import type { StoredFile } from '../modules/files/storedFile.schema';
import { Project } from '../modules/projects/project.model';
import { RecceReturn } from '../modules/recce-returns/recceReturn.model';
import { Suspense } from '../modules/suspense/suspense.model';
import { BikeJourney, TravelRecord } from '../modules/travel/travel.model';
import { ratePaise } from '../modules/travel/travel.service';
import { User } from '../modules/users/user.model';

const arg = (name: string) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
const DUMMY = 'dummy:';

/** A plain PNG (no text): coloured background with darker stripes, enough for an image viewer. */
function png(w: number, h: number, rgb: [number, number, number]) {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td) >>> 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    const row = y * (w * 3 + 1);
    raw[row] = 0;
    for (let x = 0; x < w; x++) {
      const stripe = Math.floor((x + y) / 24) % 2 === 0 ? 1 : 0.8;
      raw[row + 1 + x * 3] = Math.round(rgb[0] * stripe); raw[row + 2 + x * 3] = Math.round(rgb[1] * stripe); raw[row + 3 + x * 3] = Math.round(rgb[2] * stripe);
    }
  }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

async function make(project: { _id: Types.ObjectId; code: string } & Record<string, unknown>, apply: boolean) {
  const users = (await Suspense.distinct('user', { project: project._id })).map(String);
  if (!users.length) return console.log('No suspense on this project (no in-house person). Approve the plan (CMD) first.');
  const clientName = (await clientNameOf(project as never)) ?? 'Client';
  const only = arg('--person')?.trim().toLowerCase();
  const want = arg('--amount');
  const amountPaise = want == null ? null : Math.round(Number(want) * 100);
  if (amountPaise != null && (!Number.isFinite(amountPaise) || amountPaise <= 0)) throw new Error('--amount must be a positive number of rupees');
  const people = (await User.find({ _id: { $in: users } }).select('name role').lean())
    .filter((u) => !only || String(u.name ?? '').toLowerCase() === only)
    .sort((a, b) => String(a.name ?? '').localeCompare(String(b.name ?? '')));
  if (!people.length) return console.log(`No in-house person${only ? ` named "${arg('--person')}"` : ''} on this project.`);
  const rate = ratePaise();
  const stored: StoredFile[] = [];
  try {
    for (const [i, u] of people.entries()) {
      const userId = u._id as Types.ObjectId;
      const actor = { id: String(userId), role: u.role } as never;
      const last = i === people.length - 1;
      const hasTravel = await TravelRecord.exists({ project: project._id, user: userId });
      const km = [1240 + i * 315, 1875 + i * 220]; // hundredths of a km
      if (amountPaise != null) console.log(`${u.name}: return PENDING ₹${(amountPaise / 100).toFixed(2)} only (no petrol)`);
      else console.log(`${u.name}: returns PENDING ₹50 + REJECTED ₹25; petrol ${hasTravel ? 'skipped (travel record exists)' : `${(km[0]! / 100).toFixed(2)} km + ${(km[1]! / 100).toFixed(2)} km${last ? ' (2nd INCOMPLETE)' : ''} × ₹${(rate / 100).toFixed(2)}/km`}`);
      if (!apply) continue;

      // ---- returns
      const now = new Date();
      const batchId = randomUUID();
      const docs: Record<string, unknown>[] = [];
      const plan: { paise: number; status: 'PENDING' | 'REJECTED' }[] = amountPaise != null ? [{ paise: amountPaise, status: 'PENDING' }] : [{ paise: 5000, status: 'PENDING' }, { paise: 2500, status: 'REJECTED' }];
      for (const [k, r] of plan.entries()) {
        const _id = new Types.ObjectId();
        const returnNo = `RR-${String(await nextSeq('recceReturn')).padStart(6, '0')}`;
        const buffer = png(360, 640, r.status === 'PENDING' ? [22, 163, 74] : [220, 38, 38]);
        const f = await storeEmbeddedFile({ category: 'RECCE_RETURN_PROOF', clientName, folderKey: project.code, file: { originalname: `dummy-${returnNo}.png`, mimetype: 'image/png', size: buffer.length, buffer }, actor, owner: { entity: 'RecceReturn', id: _id }, workflowAuthorized: true } as never);
        stored.push(f);
        const rejected = r.status === 'REJECTED';
        docs.push({
          _id, returnNo, batchId, project: project._id, user: userId, status: r.status, currentVersion: 1, amountPaise: r.paise, submittedAt: now,
          submissionKey: `${DUMMY}${batchId}`, rowKey: `r${k + 1}`,
          versions: [{ version: 1, amountPaise: r.paise, description: `Dummy return ${k + 1} – test (UPI to company account)`, files: [f], voice: [], submittedAt: now, submittedBy: userId }],
          events: [{ at: now, by: userId, action: 'SUBMITTED', version: 1, amountPaise: r.paise }, ...(rejected ? [{ at: now, action: 'REJECTED', version: 1, reason: 'Dummy: screenshot not clear, upload again' }] : [])],
          ...(rejected ? { rejectedAt: now, rejectionReason: 'Dummy: screenshot not clear, upload again', rejectedVersion: 1 } : {}),
        });
      }
      await RecceReturn.insertMany(docs, { ordered: true });

      // ---- petrol
      if (hasTravel || amountPaise != null) continue;
      const rec = await TravelRecord.create({
        project: project._id, user: userId, mode: 'WITH_BIKE', sessions: [],
        history: [{ at: now, by: userId, action: 'DUMMY_CREATED', reason: 'test data (dummy-returns-petrol)' }],
      });
      let odo = 1250000 + i * 100000; // odometer reading, hundredths of a km
      for (const [s, dist] of km.entries()) {
        const _id = new Types.ObjectId();
        const incomplete = last && s === 1;
        const at = new Date(now.getTime() - (2 - s) * 3 * 3600_000);
        const ev = async (side: string, reading: number, when: Date) => {
          const buffer = png(480, 320, side === 'start' ? [37, 99, 235] : [124, 58, 237]);
          const f = await storeEmbeddedFile({ category: 'RECCE_ODOMETER_PHOTO', clientName, folderKey: project.code, file: { originalname: `dummy-odometer-${side}.png`, mimetype: 'image/png', size: buffer.length, buffer }, actor, owner: { entity: 'BikeJourney', id: _id }, workflowAuthorized: true } as never);
          stored.push(f);
          return { photo: f as never, kmHundredths: reading, capturedAt: when, receivedAt: when, gps: { lat: 11.0168 + i * 0.01, lng: 76.9558 + s * 0.01, accuracy: 12, provider: 'dummy', fixAt: when, mock: false }, flags: [] };
        };
        const start = await ev('start', odo, at);
        const end = incomplete ? null : await ev('end', odo + dist, new Date(at.getTime() + 90 * 60_000));
        await BikeJourney.create({
          _id, record: rec._id, project: project._id, user: userId, session: null, kind: 'PROJECT', seq: s + 1,
          status: incomplete ? 'INCOMPLETE' : 'CLOSED', start, end,
          distanceHundredths: incomplete ? null : dist, ratePaise: incomplete ? null : rate, amountPaise: incomplete ? null : Math.round((dist * rate) / 100),
          startKey: `${DUMMY}${randomUUID()}`, endKey: incomplete ? null : `${DUMMY}${randomUUID()}`, closedBy: incomplete ? null : 'PERSON',
        });
        odo += dist + 500;
      }
    }
  } catch (e) {
    await discardStoredFiles(stored);
    throw e;
  }
  if (apply) console.log('done');
}

async function clean(project: { _id: Types.ObjectId }, apply: boolean) {
  const rets = await RecceReturn.find({ project: project._id, submissionKey: { $regex: `^${DUMMY}` }, status: { $in: ['PENDING', 'REJECTED'] } }).lean();
  const recs = await TravelRecord.find({ project: project._id, 'history.action': 'DUMMY_CREATED' }).select('_id').lean();
  const js = await BikeJourney.find({ record: { $in: recs.map((r) => r._id) } }).lean();
  console.log(`${rets.length} dummy return(s), ${recs.length} dummy travel record(s), ${js.length} journey(s)`);
  if (!apply) return;
  await discardStoredFiles(rets.flatMap((r) => r.versions.flatMap((v) => [...(v.files ?? []), ...(v.voice ?? [])])) as never);
  await RecceReturn.deleteMany({ _id: { $in: rets.map((r) => r._id) } });
  await discardStoredFiles(js.flatMap((j) => [j.start?.photo, j.end?.photo].filter(Boolean)) as never);
  await BikeJourney.deleteMany({ _id: { $in: js.map((j) => j._id) } });
  await TravelRecord.deleteMany({ _id: { $in: recs.map((r) => r._id) } });
  console.log('removed');
}

async function main() {
  const code = arg('--project');
  if (!code) throw new Error('Give --project <project code>');
  const apply = process.argv.includes('--apply') || process.argv.includes('--clean');
  await connectDb();
  const project = await Project.findOne({ code, deletedAt: null }).lean();
  if (!project) throw new Error(`Project ${code} not found`);
  if (process.argv.includes('--clean')) await clean(project as never, apply);
  else await make(project as never, apply);
  if (!apply) console.log('Dry run. Add --apply to make the data.');
}

main().then(() => disconnectDb()).catch(async (e) => { console.error(e); await disconnectDb(); process.exit(1); });
