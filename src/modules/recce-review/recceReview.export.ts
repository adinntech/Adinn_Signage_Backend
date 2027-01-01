import fs from 'node:fs';
import path from 'node:path';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import PDFDocument from 'pdfkit';
import { z } from 'zod';
import { AppError } from '../../common/errors';
import type { Actor } from '../../common/query';
import { readStoredFile } from '../files/file.service';
import { LOGO_PATHS, LOGO_VIEWBOX } from '../ratecards/adinn-logo';
import { RateItem } from '../ratecards/ratecard.model';
import { Project } from '../projects/project.model';
import { SalesOrder } from '../sales/sales.model';
import { Site } from '../sites/site.model';
import { Vendor } from '../vendors/vendor.model';
import { visibleProject } from './recceReview.approval';
import { clientNameFor, flatItems, nameMap, type MediaItem } from './recceReview.common';
import { ClientBoardDecision, isRenderCategory, RecceSubmission, STAGE_LABEL, type ReviewStage } from './recceReview.model';
import { trackStatus } from './recceReview.tracking';
import { boardLabel } from './recceReview.versions';

/**
 * Recce Tracking exports for one project (CS / OPS): PDF of every shop, Excel and PPT of fully approved shops only.
 * Read only: built from the same submissions, units and review entries the screens show. Template files are read, never written.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */
type Row = any;

export const pptQuery = z.object({ template: z.enum(['adinn', 'lisha']) });
/**
 * team = boards approved by OPS / CS (as before); client = boards the client approved, at the client's size.
 * decided (2026-12-31, PPT): boards the client approved OR cancelled, each slide tagged CLIENT APPROVED / CLIENT CANCELLED.
 */
export const scopeQuery = z.object({ scope: z.enum(['team', 'client', 'decided']).default('team') });
export type ExportScope = z.infer<typeof scopeQuery>['scope'];

const UNIT_LABEL: Record<string, string> = { DRAFT: 'Not submitted', SUBMITTED: 'Yet to Review', UNDER_REVIEW: 'Under review', APPROVED: 'Approved', REWORK: 'Rework', REJECTED: 'Rejected' };
const SHOP_LABEL: Record<string, string> = { NOT_ALLOCATED: 'Not allocated', NOT_STARTED: 'Not started', IN_PROGRESS: 'In progress', SUBMITTED: 'Yet to Review', REWORK: 'Rework', REJECTED: 'Rejected', COMPLETED: 'Approved' };
const SIDE = (s?: string | null) => (s === 'DOUBLE' ? 'Double side' : s === 'SINGLE' ? 'Single side' : '');
const human = (s?: string | null) => (s ? s.replace(/_/g, ' ').toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase()) : '');
const ist = (d?: Date | string | null) =>
  d ? new Date(d).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true }).replace(/\b(am|pm)\b/i, (m) => m.toUpperCase()) : '';
const num = (n: number) => String(+n.toFixed(1));
const size = (m: Row) => (m?.width != null && m?.height != null ? `${num(m.width)} × ${num(m.height)} ${m.unit ?? 'FT'}` : '-');
/** Width / height in inches, as the PPT templates print them (48” × 36”). */
const INCH: Record<string, number> = { FT: 12, IN: 1, CM: 1 / 2.54, MM: 1 / 25.4, M: 39.3701 };
const inches = (m: Row) => (m?.width != null && m?.height != null ? `${num(m.width * (INCH[m.unit ?? 'FT'] ?? 1))}” × ${num(m.height * (INCH[m.unit ?? 'FT'] ?? 1))}”` : '');
/** Download name: the project name as the team knows it ("AGNI STEELS PRIVATE LIMITED - 20261117ORD#3"), else client - code. Only characters a file name and the download header accept. */
const safeName = (s: string) => s.replace(/[^\w.-]+/g, '_');
/** Excel / PPT download name: ClientName-ProjectCode (only characters a file name and the download header accept). */
const clientCode = (p: { code: string; name: string; client: string }) =>
  [p.client || p.name, p.code].filter(Boolean).join("-").replace(/[\\/:*?"<>|]+/g, "-").replace(/[^\x20-\x7E]+/g, "_").replace(/\s+/g, " ").trim().slice(0, 150) || "Recce";
const fileBase = (p: { code: string; name: string; client: string }) =>
  (p.name.trim() || [p.client, p.code].filter(Boolean).join(' - ') || 'Recce').replace(/[\\/:*?"<>|]+/g, '-').replace(/[^\x20-\x7E]+/g, '_').replace(/\s+/g, ' ').trim().slice(0, 150);

export interface ExUnit {
  mediaType: string; unitId: string; boardKey: string; unitKey: string; side: string; quantity: number; status: string; version: number; installationType: string;
  measurement: Row; answers: { question: string; answer: string }[];
  decision: { verb: string; by: string; role: string; at: Date | null; remarks: string } | null;
  approval: { by: string; role: string; at: Date | null } | null;
  front: Row | null;
  /** Estimate Excel: media code (GSB), side (SINGLE / DOUBLE), board name and the unit's own review status (null = no unit record). */
  mediaCode: string; sideCode: string | null; boardName: string; unitStatus: string | null;
  /** Lisha PPT: the unit's own Front view only (no other angle). */
  frontStrict: Row | null;
  /** 2026-12-31 (scope "decided"): the client's decision on this unit. */
  clientStatus?: 'APPROVED' | 'REJECTED';
}
export interface ExShop { siteId: string; code: string; name: string; address: string; district: string; team: string; channel: string; status: string; units: ExUnit[]; approved: boolean; dealer: string; shopName: string; mobile: string; gst: string; smName: string; smCard: Row | null; /** 2026-12-31: the shop-level Shop Overview photo from the phone (PPT shop slide). */ overview: Row | null }

/**
 * The selected project's shops with their boards, the shop's review decision and each board's front photo record (no file bytes yet).
 * Read from the shop-level review (2026-12-04): the current version's boards and photos, the stage decisions (one approval is enough)
 * and the reviewers' marks / rework items on each board. 2D drawings and 3D previews are not exported (photos only).
 */
export async function collect(actor: Actor, projectId: string) {
  const project = await visibleProject(actor, projectId);
  const [sites, subs, client] = await Promise.all([
    Site.find({ project: project._id, deletedAt: null }).select('shopName dealerName siteCode district location address1 pincode channel vendor assignedTo mobile').sort({ seq: 1, _id: 1 }).lean<Row[]>().exec(),
    RecceSubmission.find({ project: project._id }).lean<Row[]>().exec(),
    clientNameFor(project),
  ]);
  const subBy = new Map(subs.map((s) => [String(s.site), s]));
  const reviewers = subs.flatMap((s) => (s.reviews ?? []).map((r: Row) => r.reviewer));
  const [vNames, uNames] = await Promise.all([
    Vendor.find({ _id: { $in: [...new Set(sites.map((s) => s.vendor).filter(Boolean).map(String))] } }).select('name').lean().then((v) => new Map(v.map((x) => [String(x._id), String(x.name)]))),
    nameMap([...sites.map((s) => s.assignedTo), ...reviewers]),
  ]);
  const who = (id: unknown) => (id ? (uNames.get(String(id)) ?? '').replace(/\s*\(login\)\s*$/i, '') : '');
  const role = (st: string) => STAGE_LABEL[st as ReviewStage] ?? st;
  const VERB: Record<string, string> = { APPROVED: 'Approved', REJECTED: 'Rejected', REWORK: 'Rework' };

  const shops: ExShop[] = sites.map((s) => {
    const sub = subBy.get(String(s._id));
    const cur = sub?.currentVersion ?? 0;
    const ver = cur ? (sub.versions ?? []).find((v: Row) => v.version === cur) : null;
    // 2026-12-31: a unit re-done on its own (unit V2 while the shop stays V1) lives in the unit records, not in the shop's version
    // snapshot: then the boards come from the units and the unit's live photos count (a superseded photo only when nothing newer exists).
    const unitAhead = ((sub?.mediaItems ?? []) as Row[]).some((m) => ((m.units ?? []) as Row[]).some((x) => (x.currentVersion ?? 0) > cur));
    const boards: MediaItem[] = !unitAhead && ver?.mediaItems?.length ? ver.mediaItems : flatItems(sub?.mediaItems);
    const inVersion = new Set((ver?.photos ?? []).map(String));
    const livePhoto = (p: Row) => !['REMOVED', 'SUPERSEDED', 'DRAFT'].includes(String(p.state));
    const photos: Row[] = (sub?.photos ?? []).filter((p: Row) => !isRenderCategory(p.category) && (inVersion.size ? inVersion.has(String(p._id)) || (unitAhead && livePhoto(p)) : p.state !== 'REMOVED'));
    // The stage decision that sets the shop's state now: the latest real decision on the current version.
    const decided = (sub?.reviews ?? []).filter((r: Row) => r.versionNo === cur && VERB[r.decision] && r.decidedAt).sort((a: Row, b: Row) => +new Date(a.decidedAt) - +new Date(b.decidedAt));
    const last = decided.at(-1);
    const appr = [...decided].reverse().find((r: Row) => r.decision === 'APPROVED');
    const marks = (sub?.marks ?? []).filter((m: Row) => m.versionNo === cur && (m.decision === 'REJECTED' || m.decision === 'REWORK'));
    const openItems = (sub?.reworks ?? []).filter((r: Row) => r.versionNo === cur).flatMap((r: Row) => r.items ?? []);
    const shopStatus = String(sub?.status ?? '');
    // Unit-wise review status by the phone's unit key (b1_u1), from the unit record.
    const unitStatusOf = new Map<string, string>(((sub?.mediaItems ?? []) as Row[]).flatMap((m) => ((m.units ?? []) as Row[]).filter((x) => x.fieldKey).map((x) => [String(x.fieldKey), String(x.status)] as [string, string])));
    // One entry per UNIT (quantity 2 = Unit 1 and Unit 2): each has its own size, installation, answers and front photo. A board without
    // units (older data) is one unit made of the board's own details.
    const pieces = boards.flatMap((b) => {
      const us = b.units?.length ? b.units : [{ key: '', unitNo: 1 }];
      // Two units that carry the same stored number (older data) are numbered by their place instead, so no label repeats.
      const nos = us.map((x: Row) => x.unitNo);
      const repeated = nos.some((x: unknown, i: number) => x != null && nos.indexOf(x) !== i);
      return us.map((u, n) => ({ b, u: u as Row, n, many: us.length > 1, shownNo: repeated ? n + 1 : ((u as Row).unitNo ?? n + 1) }));
    });
    const units: ExUnit[] = pieces.map(({ b, u, n, many, shownNo }) => {
      const firstKey = (b.units?.[0] as Row | undefined)?.key ?? '';
      const unitPhotos = photos.filter((p) => p.mediaKey === b.key && (!many || (p.unitKey || firstKey) === u.key));
      // Superseded photos first, so "the latest" (at(-1)) is the live one whenever the unit has one.
      const mine = [...unitPhotos.filter((p) => p.state === 'SUPERSEDED'), ...unitPhotos.filter((p) => p.state !== 'SUPERSEDED')];
      const mineIds = new Set(mine.map((p) => String(p._id)));
      const ofThisUnit = (x: Row) => !many || !x.unitKey || x.unitKey === u.key; // a mark about another unit does not flag this one
      const flagged = [...marks.filter((m: Row) => (m.mediaKey === b.key && ofThisUnit(m)) || (m.photo && mineIds.has(String(m.photo)))), ...openItems.filter((i: Row) => (i.mediaKey === b.key && ofThisUnit(i)) || (i.photo && mineIds.has(String(i.photo))))];
      // Board state: the shop's outcome, narrowed to this board when the reviewers pointed at it.
      const status = shopStatus === 'APPROVED' ? 'APPROVED'
        : shopStatus === 'REJECTED' ? 'REJECTED'
        : shopStatus === 'REWORK_REQUIRED' ? (flagged.length || !openItems.length ? 'REWORK' : 'APPROVED')
        : shopStatus === 'SUBMITTED' || shopStatus === 'UNDER_REVIEW' ? (flagged.length ? 'REWORK' : 'SUBMITTED')
        : 'DRAFT';
      const boardAnswers = b.answers && typeof b.answers === 'object' ? Object.entries(b.answers as Record<string, unknown>).filter(([, v]) => v != null && v !== '').map(([k, v]) => ({ question: human(k), answer: Array.isArray(v) ? v.join(', ') : String(v) })) : [];
      const unitAnswers = ((u.answers ?? []) as Row[]).filter((a) => a.answer).map((a) => ({ question: a.question || human(a.key), answer: String(a.answer) }));
      const own = many || u.key ? unitAnswers : [];
      const sized = u.width != null || u.height != null ? u : b;
      return {
        mediaType: b.mediaType || b.name || b.key, unitId: many ? `${boardLabel(b)} · Unit ${shownNo}` : boardLabel(b), side: SIDE(b.sided), quantity: b.quantity ?? 1,
        boardKey: b.key, unitKey: u.key ?? '',
        status, version: cur, installationType: human(u.installationType || b.installationType), measurement: sized.width || sized.height ? { width: sized.width ?? null, height: sized.height ?? null, unit: sized.unit ?? b.unit ?? 'FT' } : null,
        answers: own.length ? own : boardAnswers,
        decision: last ? { verb: VERB[last.decision]!, by: who(last.reviewer), role: role(last.stage), at: last.decidedAt ?? null, remarks: last.comment || '' } : null,
        approval: shopStatus === 'APPROVED' && appr ? { by: who(appr.reviewer), role: role(appr.stage), at: appr.decidedAt ?? null } : null,
        // The board's Front view; when it was not taken, the first other photo of the board in this order (any photo at the end).
        front: mine.filter((p) => p.category === 'SHOP_FRONT').at(-1) ?? FRONT_FALLBACK.map((c) => mine.find((p) => p.category === c)).find(Boolean) ?? mine[0] ?? null,
        frontStrict: mine.filter((p) => p.category === 'SHOP_FRONT').at(-1) ?? null,
        mediaCode: String(b.mediaType ?? '').trim().toUpperCase(), sideCode: b.sided ?? null, boardName: String(b.name ?? b.mediaType ?? b.key), unitStatus: u.key ? (unitStatusOf.get(String(u.key)) ?? null) : null,
      };
    });
    return {
      siteId: String(s._id), code: s.siteCode ?? '', name: s.shopName?.trim() || s.dealerName?.trim() || s.siteCode || '', address: [s.address1, s.location, s.pincode].filter(Boolean).join(', '), district: s.district ?? '',
      team: s.channel === 'VENDOR' ? (vNames.get(String(s.vendor)) ?? '') : s.channel === 'IN_HOUSE' ? who(s.assignedTo) : '',
      channel: s.channel === 'VENDOR' ? 'Vendor' : s.channel === 'IN_HOUSE' ? 'In-house' : '', status: SHOP_LABEL[trackStatus(s, sub)] ?? '-',
      units: cur ? units : [],
      // Approved shop = the shop's review is approved (one stage, CS or OPS, is enough); rework / pending / rejected shops are left out.
      approved: shopStatus === 'APPROVED' && units.length > 0,
      dealer: s.dealerName?.trim() || '', shopName: s.shopName?.trim() || '', mobile: s.mobile ?? '', gst: sub?.gstNumber ?? '',
      smName: String(sub?.salesManager?.name ?? '').trim(), smCard: sub?.salesManager?.card?.key ? sub.salesManager.card : null,
      overview: photos.filter((p) => p.category === 'SHOP_OVERVIEW').at(-1) ?? ((sub?.photos ?? []) as Row[]).filter((p) => p.category === 'SHOP_OVERVIEW' && p.state !== 'REMOVED').at(-1) ?? null,
    };
  });
  return { project: { code: String(project.code ?? ''), name: String(project.name ?? ''), client: client ?? '' }, shops };
}

/** Unit key used by the client approval: "boardKey|unitKey". */
export const clientKey = (u: Pick<ExUnit, 'boardKey' | 'unitKey'>) => `${u.boardKey}|${u.unitKey}`;
/** A unit approved by the team (OPS or CS): the unit's own status, else the shop's approval (older data). */
export const teamApproved = (s: Pick<ExShop, 'approved'>, u: Pick<ExUnit, 'unitStatus'>) => (u.unitStatus ? u.unitStatus === 'APPROVED' : s.approved);

/** Client scope: only the team-approved units the client approved, with the client's size (resized boards). Team scope: unchanged. */
async function scoped(projectId: string, shops: ExShop[], scope: ExportScope): Promise<ExShop[]> {
  if (scope === 'team') return shops;
  const rows = await ClientBoardDecision.find({ project: projectId, status: { $in: scope === 'decided' ? ['APPROVED', 'REJECTED'] : ['APPROVED'] } }).select('site key measurement status').lean<Row[]>();
  const by = new Map(rows.map((d) => [`${String(d.site)}#${d.key}`, d]));
  return shops.map((s) => ({
    ...s,
    units: s.units.flatMap((u) => {
      const d = teamApproved(s, u) ? by.get(`${s.siteId}#${clientKey(u)}`) : null;
      if (!d) return [];
      // A cancelled board keeps the recce size; an approved one takes the client's size.
      const ok = d.status === 'APPROVED';
      return [{ ...u, measurement: ok && d.measurement?.width ? d.measurement : u.measurement, ...(scope === 'decided' ? { clientStatus: d.status as 'APPROVED' | 'REJECTED' } : {}) }];
    }),
  }));
}
const noneMsg = (scope: ExportScope) => (scope === 'client' ? 'No client-approved boards in this project yet.' : scope === 'decided' ? 'No boards the client approved or cancelled in this project yet.' : 'No approved boards in this project yet.');

/** Photo bytes (marked-up copy first); null when the file cannot be read. */
async function bytes(p: Row | null): Promise<Buffer | null> {
  if (!p) return null;
  try {
    const f = await readStoredFile(p.edited?.key ? p.edited : p.original);
    return Buffer.isBuffer(f.content) ? f.content : Buffer.from(f.content as Uint8Array);
  } catch {
    return null;
  }
}
/** 2026-12-31 Adinn PPT: the photo as taken (`original`) or only its marked-up drawing (`edited`, null when there is none). */
async function photoBytes(p: Row | null, which: 'original' | 'edited'): Promise<Buffer | null> {
  const f = which === 'edited' ? p?.edited : p?.original;
  return f?.key ? fileBytes(f) : null;
}
/** Bytes of many photos, six at a time. */
async function loadMany<T>(items: T[], get: (x: T) => Promise<Buffer | null>) {
  const out = new Map<T, Buffer | null>();
  for (let i = 0; i < items.length; i += 6) {
    const part = items.slice(i, i + 6);
    (await Promise.all(part.map(get))).forEach((b, k) => out.set(part[k]!, b));
  }
  return out;
}
/** Bytes of a stored file (the sales manager's visiting card); null when it cannot be read. */
async function fileBytes(f: Row | null): Promise<Buffer | null> {
  if (!f?.key) return null;
  try {
    const r = await readStoredFile(f);
    return Buffer.isBuffer(r.content) ? r.content : Buffer.from(r.content as Uint8Array);
  } catch {
    return null;
  }
}
/** `strict`: the Front view only (Lisha); else the Front view or the first other photo of the board. */
async function loadFronts(units: ExUnit[], strict = false) {
  const out = new Map<ExUnit, Buffer | null>();
  for (let i = 0; i < units.length; i += 6) {
    const part = units.slice(i, i + 6);
    (await Promise.all(part.map((u) => bytes(strict ? u.frontStrict : u.front)))).forEach((b, k) => out.set(part[k]!, b));
  }
  return out;
}

/** Pixel size of a PNG / JPEG (for aspect-ratio fitting); null for anything else. */
function imageInfo(b: Buffer): { w: number; h: number; ext: 'png' | 'jpeg' } | null {
  if (b.length > 24 && b.readUInt32BE(0) === 0x89504e47) return { w: b.readUInt32BE(16), h: b.readUInt32BE(20), ext: 'png' };
  if (b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i < b.length - 9) {
      if (b[i] !== 0xff) { i++; continue; }
      const m = b[i + 1]!;
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { h: b.readUInt16BE(i + 5), w: b.readUInt16BE(i + 7), ext: 'jpeg' };
      i += 2 + b.readUInt16BE(i + 2);
    }
  }
  return null;
}

/* ------------------------------------------------ PDF: every shop ------------------------------------------------ */

const FONT_DIR = path.resolve(process.cwd(), 'assets/fonts');
const NAVY = '#102449';
const MUTED = '#5B6B82';
const LINE = '#D5DCE8';
const TONE: Record<string, string> = { Approved: '#047857', Rework: '#B91C1C', Rejected: '#B91C1C', 'Yet to Review': '#1D4ED8', 'Under review': '#B45309' };

/** Photo used for a board in the PDF / PPT when it has no Front view (closest views first). */
const FRONT_FALLBACK = ['CLOSE_UP', 'LEFT_SIDE', 'RIGHT_SIDE', 'BACK_VIEW', 'SIDE_VIEW', 'ANNOTATED_VIEW', 'NAME_BOARD', 'LONG_SHOT', 'SURROUNDINGS', 'LOCATION_VIEW', 'EXISTING_BOARD', 'MOUNTING_AREA', 'MEASUREMENT', 'ADDITIONAL'];

/** The report of ONE unit: `unitKey` empty = the board's only unit (a board without units). */
export const unitPdfQuery = z.object({ siteId: z.string().regex(/^[a-f0-9]{24}$/i), boardKey: z.string().trim().min(1).max(40), unitKey: z.string().trim().max(40).default('') });

export async function exportPdf(actor: Actor, projectId: string, only?: z.infer<typeof unitPdfQuery>) {
  const all = await collect(actor, projectId);
  const { project } = all;
  const shops = only
    ? all.shops.filter((s) => s.siteId === only.siteId).map((s) => ({ ...s, units: s.units.filter((u) => u.boardKey === only.boardKey && u.unitKey === only.unitKey) }))
    : all.shops;
  if (only && !shops.some((s) => s.units.length)) throw AppError.notFound('This unit has no submitted report yet');
  const fronts = await loadFronts(shops.flatMap((s) => s.units));
  const buffer = await new Promise<Buffer>((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 36, bufferPages: true, info: { Title: `${project.code} Recce Report` } });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    const reg = path.join(FONT_DIR, 'DejaVuSans.ttf');
    const bold = path.join(FONT_DIR, 'DejaVuSans-Bold.ttf');
    const custom = fs.existsSync(reg) && fs.existsSync(bold);
    if (custom) { doc.registerFont('Body', reg); doc.registerFont('Bold', bold); }
    const R = custom ? 'Body' : 'Helvetica';
    const B = custom ? 'Bold' : 'Helvetica-Bold';
    const L = 36;
    const W = doc.page.width - 72;
    const bottom = () => doc.page.height - 50;
    const ensure = (h: number) => { if (doc.y + h > bottom()) doc.addPage(); };

    // Cover: project, client and status counts.
    // White header: ADINN logo (vector, same as the quotation PDF) on the left, the report title and project beside it, a line below.
    doc.rect(0, 0, doc.page.width, 110).fill('#FFFFFF');
    const lw = 120;
    const ls = lw / LOGO_VIEWBOX.width;
    const lh = LOGO_VIEWBOX.height * ls;
    doc.save().translate(L, 55 - lh / 2).scale(ls);
    for (const p of LOGO_PATHS) doc.path(p.d).fill(p.fill, p.evenOdd ? 'even-odd' : 'non-zero');
    doc.restore();
    const hx = L + lw + 24;
    doc.moveTo(hx - 12, 30).lineTo(hx - 12, 80).lineWidth(0.8).strokeColor(LINE).stroke();
    doc.fillColor(NAVY).font(B).fontSize(20).text('Recce Report', hx, 30, { width: L + W - hx });
    doc.fillColor('#374151').font(R).fontSize(11).text(`${project.code} · ${project.name}`, hx, 58, { width: L + W - hx });
    doc.fillColor(MUTED).text(`Client: ${project.client || '-'}`, hx, 76, { width: L + W - hx });
    doc.moveTo(L, 108).lineTo(L + W, 108).lineWidth(1).strokeColor(LINE).stroke();
    doc.y = 130;
    const count = (l: string) => shops.filter((s) => s.status === l).length;
    const tiles: [string, number][] = [['Total shops', shops.length], ['Approved', count('Approved')], ['Yet to Review', count('Yet to Review')], ['Rework', count('Rework') + count('Rejected')], ['Not started', count('Not started') + count('In progress') + count('Not allocated')]];
    const tw = (W - 4 * 8) / 5;
    tiles.forEach(([l, v], i) => {
      const x = L + i * (tw + 8);
      doc.roundedRect(x, 130, tw, 54, 6).lineWidth(0.8).strokeColor(LINE).stroke();
      doc.fillColor(NAVY).font(B).fontSize(16).text(String(v), x, 140, { width: tw, align: 'center' });
      doc.fillColor(MUTED).font(R).fontSize(8.5).text(l, x, 162, { width: tw, align: 'center' });
    });
    doc.y = 204;

    shops.forEach((s, si) => {
      if (si > 0) doc.addPage();
      // Shop header.
      const top = doc.y;
      doc.roundedRect(L, top, W, 70, 6).fill('#F4F7FC');
      doc.fillColor(NAVY).font(B).fontSize(13).text(`${si + 1}. ${s.name}`, L + 10, top + 8, { width: W - 130 });
      doc.fillColor(TONE[s.status] ?? MUTED).font(B).fontSize(9).text(s.status, L + W - 120, top + 10, { width: 110, align: 'right' });
      doc.fillColor(MUTED).font(R).fontSize(9)
        .text(`Shop code: ${s.code}${s.district ? ` · ${s.district}` : ''}`, L + 10, top + 28, { width: W - 20 })
        .text(`Address: ${s.address || '-'}`, { width: W - 20 })
        .text(`Assigned: ${s.team ? `${s.team} (${s.channel})` : 'Not allocated'}`, { width: W - 20 });
      doc.y = Math.max(doc.y, top + 70) + 10;
      if (!s.units.length) {
        doc.fillColor(MUTED).font(R).fontSize(10).text(s.status === 'Not started' || s.status === 'Not allocated' ? 'Recce not started yet.' : 'No board details submitted yet.', L);
        return;
      }
      // Media type → board units.
      const byMedia = new Map<string, ExUnit[]>();
      for (const u of s.units) byMedia.set(u.mediaType, [...(byMedia.get(u.mediaType) ?? []), u]);
      for (const [media, list] of byMedia) {
        ensure(40);
        doc.fillColor(NAVY).font(B).fontSize(11).text(`${media} · ${list.length} board${list.length > 1 ? 's' : ''}`, L);
        doc.moveDown(0.3);
        for (const u of list) {
          const lines: [string, string][] = [
            ['Size', size(u.measurement)], ['Installation', u.installationType || '-'], ['Version', u.version ? `V${u.version}` : '-'],
            ...(u.decision ? ([[`${u.decision.verb} by`, `${u.decision.by || '-'} (${u.decision.role})`], [`${u.decision.verb} on`, ist(u.decision.at)], ...(u.decision.remarks ? [['Remarks', u.decision.remarks]] : [])] as [string, string][]) : []),
            ...u.answers.map((a) => [a.question, a.answer || '-'] as [string, string]),
          ];
          const tx = L + 180;
          const twid = W - 190;
          doc.font(R).fontSize(8.5);
          const textH = 22 + lines.reduce((h, [k, v]) => h + doc.heightOfString(`${k}: ${v}`, { width: twid }) + 2, 0);
          const h = Math.max(textH, 130) + 10;
          ensure(h);
          const y = doc.y;
          doc.roundedRect(L, y, W, h, 6).lineWidth(0.8).strokeColor(LINE).stroke();
          const img = fronts.get(u);
          let placed = false;
          if (img && imageInfo(img)) {
            try { doc.image(img, L + 8, y + 8, { fit: [164, 120], align: 'center', valign: 'center' }); placed = true; } catch { placed = false; }
          }
          if (!placed) { doc.rect(L + 8, y + 8, 164, 120).fill('#F3F4F6'); doc.fillColor(MUTED).font(R).fontSize(8).text('No front photo', L + 8, y + 62, { width: 164, align: 'center' }); }
          doc.fillColor('#111827').font(B).fontSize(10).text(`${u.unitId}${u.side ? ` · ${u.side}` : ''}`, tx, y + 8, { width: twid - 90 });
          doc.fillColor(TONE[UNIT_LABEL[u.status] ?? ''] ?? MUTED).font(B).fontSize(8.5).text(UNIT_LABEL[u.status] ?? u.status, tx + twid - 90, y + 9, { width: 90, align: 'right' });
          doc.y = y + 24;
          for (const [k, v] of lines) doc.fillColor('#111827').font(B).fontSize(8.5).text(`${k}: `, tx, doc.y, { width: twid, continued: true }).font(R).fillColor('#374151').text(v);
          doc.y = y + h + 8;
        }
      }
    });
    const range = doc.bufferedPageRange();
    for (let i = 0; i < range.count; i++) {
      doc.switchToPage(i);
      doc.fillColor(MUTED).font(R).fontSize(8).text(`${project.code} · Page ${i + 1} of ${range.count}`, 36, doc.page.height - 30, { width: doc.page.width - 72, align: 'center', lineBreak: false });
    }
    doc.end();
  });
  const hit = only ? shops.find((s) => s.units.length) : null;
  const what = hit ? safeName(`${hit.code}_${hit.units[0]!.unitId}`) : null;
  return { buffer, name: what ? `${safeName(project.code)}_${what}_Report.pdf` : `${fileBase(project)}.pdf`, contentType: 'application/pdf' };
}

/* ------------------------------------------------ Excel: approved shops only ------------------------------------------------ */

/* ------------------------------------------------ Excel: estimate of approved boards, priced by the project's rate card ------------------------------------------------ */

/** Transportation row of the estimate: km x rate per km. TODO: use the project's total km once the backend stores it. */
const TRANSPORT_KM = 100;
const TRANSPORT_RATE = 14;
const GST_RATE = 0.18;

interface RateLine { particulars: string; unit: string; rate: number; mediaCode: string; side: string | null }

/** The project's rate card: the latest revision of its order's rate card (the quoted rates Client Servicing saved), with each line's media code + side. */
async function projectRates(projectId: string): Promise<RateLine[]> {
  const p = await Project.findById(projectId).select('salesOrder').lean<Row>();
  const o = p?.salesOrder ? await SalesOrder.findById(p.salesOrder).select('rateCardArray.revision rateCardArray.items').lean<Row>() : null;
  const rev = [...((o?.rateCardArray ?? []) as Row[])].sort((a, b) => (b.revision ?? 0) - (a.revision ?? 0))[0];
  const lines = (rev?.items ?? []) as Row[];
  const masters = await RateItem.find({ _id: { $in: lines.map((l) => l.masterItem).filter(Boolean) } }).select('mediaCode side').lean<Row[]>();
  const byId = new Map(masters.map((m) => [String(m._id), m]));
  return lines.map((l) => {
    const m = l.masterItem ? byId.get(String(l.masterItem)) : null;
    return { particulars: String(l.particulars ?? ''), unit: String(l.unit ?? 'SQFT'), rate: Number(l.quotedRate ?? 0), mediaCode: String(m?.mediaCode ?? '').trim().toUpperCase(), side: m?.side ?? null };
  });
}

/**
 * Estimate Excel (same layout as the team's store estimates): one row per approved board with dealer, sub dealer, address, contact, GST,
 * board type, width x height (inches), Sq.ft (W x H / 144), the rate card's quoted rate and the amount; then transportation, Sub Total, GST 18% and Grand Total,
 * and a summary by board type below. Sq.ft, amounts and totals are Excel formulas. A board with no matching rate line shows "Rate not set".
 */
export async function exportExcel(actor: Actor, projectId: string, scope: ExportScope = 'team') {
  const { project, shops: all } = await collect(actor, projectId);
  const shops = await scoped(projectId, all, scope);
  // Approved boards: the unit's own approval when it has a unit record, else the shop's approval (older data).
  const rows = shops.flatMap((s) => s.units.filter((u) => (u.unitStatus ? u.unitStatus === 'APPROVED' : s.approved)).map((u) => ({ s, u })));
  if (!rows.length) throw AppError.badRequest(noneMsg(scope));
  const rates = await projectRates(projectId);
  const rateOf = (u: ExUnit) => rates.find((r) => r.mediaCode && r.mediaCode === u.mediaCode && r.side === u.sideCode) ?? rates.find((r) => r.mediaCode && r.mediaCode === u.mediaCode && !r.side) ?? null;

  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Estimate');
  const NAVY = 'FF102449';
  const MONEY = '#,##0.00';
  const thin = { style: 'thin' as const, color: { argb: 'FFCBD5E1' } };
  const box = (c: ExcelJS.Cell) => { c.border = { top: thin, left: thin, bottom: thin, right: thin }; };
  const headers = ['Sr No', 'Store No', 'Dealer name', 'Sub Dealer name', 'Sub Dealer Address', 'Contact Number', 'GST', 'Sample Board Type', 'Width (in)', 'Height (in)', 'Sq.ft', 'Rate', 'Amount'];
  [7, 9, 26, 30, 44, 18, 18, 34, 11, 11, 11, 11, 14].forEach((w, i) => { ws.getColumn(i + 1).width = w; });
  const head = ws.getRow(1);
  headers.forEach((h, i) => { const c = head.getCell(i + 1); c.value = h; c.font = { bold: true, color: { argb: 'FFFFFFFF' } }; c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: NAVY } }; c.alignment = { vertical: 'middle', wrapText: true }; box(c); });
  ws.views = [{ state: 'frozen', ySplit: 1 }];

  // Width / height in inches (FT x 12, IN as is); Sq.ft = W x H / 144, so no rounding error from feet.
  const inch = (v: number | null | undefined, unit: string) => (v == null ? null : +(v * (INCH[unit] ?? 12)).toFixed(2));
  const groups = new Map<string, { label: string; qty: number; sqft: number; rate: number | null; perUnit: boolean }>();
  let store = 0;
  let lastShop = '';
  rows.forEach(({ s, u }, i) => {
    const r = i + 2;
    if (s.siteId !== lastShop) { store += 1; lastShop = s.siteId; }
    const first = i === 0 || rows[i - 1]!.s.siteId !== s.siteId;
    const line = rateOf(u);
    const unit = u.measurement?.unit ?? 'FT';
    const w = inch(u.measurement?.width, unit);
    const h = inch(u.measurement?.height, unit);
    const sqft = w != null && h != null ? Math.round((w * h / 144) * 100) / 100 : 0;
    const perUnit = line?.unit === 'UNIT';
    const label = line?.particulars || [u.boardName, u.side].filter(Boolean).join(' - ');
    const row = ws.getRow(r);
    row.values = [i + 1, first ? store : null, project.client || null, s.dealer || s.shopName || s.name, [s.address, s.district].filter(Boolean).join(', '), s.mobile || null, s.gst || null, label, w, h,
      { formula: `ROUND(I${r}*J${r}/144,2)`, result: sqft }, line ? line.rate : null, line ? { formula: perUnit ? `L${r}` : `K${r}*L${r}`, result: perUnit ? line.rate : sqft * line.rate } : null];
    for (let c = 1; c <= 13; c++) box(row.getCell(c));
    row.getCell(5).alignment = { wrapText: true, vertical: 'top' };
    [11, 12, 13].forEach((c) => { row.getCell(c).numFmt = MONEY; });
    if (!line) { const n = row.getCell(14); n.value = 'Rate not set in the rate card'; n.font = { color: { argb: 'FFDC2626' }, italic: true }; }
    const g = groups.get(label) ?? { label, qty: 0, sqft: 0, rate: line?.rate ?? null, perUnit };
    g.qty += 1; g.sqft += sqft;
    groups.set(label, g);
  });

  // Transportation, Sub Total, GST, Grand Total under the main table (labels merged H:J / H:L as in the team's estimate).
  const totals = (top: number, firstRow: number, amountCol: string, labelTo: string, kmCol: string, rateCol: string) => {
    const t = top;
    ws.mergeCells(`H${t}:${kmCol === 'K' ? 'J' : 'I'}${t}`);
    ws.getCell(`H${t}`).value = 'Transportation Charge';
    ws.getCell(`${kmCol}${t}`).value = TRANSPORT_KM;
    ws.getCell(`${rateCol}${t}`).value = TRANSPORT_RATE;
    ws.getCell(`${amountCol}${t}`).value = { formula: `${kmCol}${t}*${rateCol}${t}`, result: TRANSPORT_KM * TRANSPORT_RATE };
    const lines: [string, string][] = [['Sub Total', `SUM(${amountCol}${firstRow}:${amountCol}${t})`], [`GST@${GST_RATE * 100}%`, `${amountCol}${t + 1}*${GST_RATE}`], ['Grand Total', `${amountCol}${t + 1}+${amountCol}${t + 2}`]];
    lines.forEach(([label, formula], k) => {
      const r = t + 1 + k;
      ws.mergeCells(`H${r}:${labelTo}${r}`);
      ws.getCell(`H${r}`).value = label;
      ws.getCell(`H${r}`).font = { bold: true };
      ws.getCell(`H${r}`).alignment = { horizontal: 'right' };
      ws.getCell(`${amountCol}${r}`).value = { formula };
      ws.getCell(`${amountCol}${r}`).font = { bold: true };
    });
    for (let r = t; r <= t + 3; r++) for (const col of ['H', 'I', 'J', 'K', 'L', 'M']) { if (col <= amountCol) { box(ws.getCell(`${col}${r}`)); } }
    for (let r = t; r <= t + 3; r++) ws.getCell(`${amountCol}${r}`).numFmt = MONEY;
    return t + 3;
  };
  const lastData = rows.length + 1;
  const end = totals(lastData + 1, 2, 'M', 'L', 'K', 'L');

  // Summary by board type.
  const s0 = end + 3;
  ws.mergeCells(`H${s0}:L${s0}`);
  const title = ws.getCell(`H${s0}`);
  title.value = `${project.name || project.client || project.code} | Summary`;
  title.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  title.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: NAVY } };
  const sh = ws.getRow(s0 + 1);
  ['Sample Board Type', 'Qty', 'Sqft', 'Rate', 'Amount'].forEach((h, i) => { const c = sh.getCell(8 + i); c.value = h; c.font = { bold: true }; box(c); });
  let r = s0 + 2;
  for (const g of groups.values()) {
    const row = ws.getRow(r);
    row.getCell(8).value = g.label;
    row.getCell(9).value = g.qty;
    row.getCell(10).value = +g.sqft.toFixed(4);
    row.getCell(11).value = g.rate;
    row.getCell(12).value = g.rate == null ? null : { formula: g.perUnit ? `I${r}*K${r}` : `J${r}*K${r}` };
    [10, 11, 12].forEach((c) => { row.getCell(c).numFmt = MONEY; });
    for (let c = 8; c <= 12; c++) box(row.getCell(c));
    r += 1;
  }
  totals(r, s0 + 2, 'L', 'K', 'J', 'K');

  const buffer = Buffer.from((await wb.xlsx.writeBuffer()) as ArrayBuffer);
  return { buffer, name: `${clientCode(project)}.xlsx`, contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' };
}

/* ------------------------------------------------ PPT: approved shops, existing template ------------------------------------------------ */

type Box = [number, number, number, number];
/** `empty`: no photo → a grey dashed box with this title and note in the frame (else the frame is removed). */
interface SlideSpec {
  from: number; texts?: Record<string, string>; values?: Record<string, string>; photos?: Record<string, { img: Buffer | null; box: Box; empty?: [string, string] }>;
  /** 2026-12-31 Adinn: shapes to drop, new photos placed in a box, the shop's board type rows, and a client decision tag. */
  remove?: string[]; addPics?: { img: Buffer; box: Box }[]; table?: { rows: [string, number][]; total: string; side: string }; tag?: { text: string; color: string; box: Box };
}

/** A photo fitted inside a box, keeping its aspect ratio, centred. */
function fit(info: { w: number; h: number }, [bx, by, bw, bh]: Box): Box {
  const sc = Math.min(bw / info.w, bh / info.h);
  const w = Math.round(info.w * sc);
  const h = Math.round(info.h * sc);
  return [Math.round(bx + (bw - w) / 2), Math.round(by + (bh - h) / 2), w, h];
}
const picXml = (id: number, rid: string, [x, y, w, h]: Box) =>
  `<p:pic><p:nvPicPr><p:cNvPr id="${id}" name="Photo ${id}"/><p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="${rid}"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${w}" cy="${h}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`;
/** A pill tag (CLIENT APPROVED / CLIENT CANCELLED). */
const tagXml = (id: number, [x, y, w, h]: Box, text: string, color: string) =>
  `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="Client tag"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${w}" cy="${h}"/></a:xfrm><a:prstGeom prst="roundRect"><a:avLst><a:gd name="adj" fmla="val 50000"/></a:avLst></a:prstGeom><a:solidFill><a:srgbClr val="${color}"/></a:solidFill><a:ln><a:noFill/></a:ln></p:spPr><p:txBody><a:bodyPr wrap="none" lIns="91440" tIns="0" rIns="91440" bIns="0" anchor="ctr"/><a:lstStyle/><a:p><a:pPr algn="ctr"/><a:r><a:rPr lang="en-US" sz="1200" b="1"><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:latin typeface="Arial"/></a:rPr><a:t>${esc(text)}</a:t></a:r></a:p></p:txBody></p:sp>`;

/**
 * Shop slide board type rows: the template's "Type n" / "Quantity n" rows are rebuilt for this shop (alternating fills of rows 1 and 2),
 * shrinking when there are many so the Total row and the side line still fit above the footer.
 */
function shopRows(xml: string, t: { rows: [string, number][]; total: string; side: string }) {
  const grab = (name: string) => xml.match(shapeRe('sp', name))?.[0] ?? '';
  const base = [[grab('Type 1'), grab('Quantity 1')], [grab('Type 2') || grab('Type 1'), grab('Quantity 2') || grab('Quantity 1')]] as const;
  if (!base[0][0] || !base[0][1]) return xml;
  for (let n = 1; n <= 12; n++) xml = xml.replace(shapeRe('sp', `Type ${n}`), '').replace(shapeRe('sp', `Quantity ${n}`), '');
  const TOP = 3276600, ROW = 476250, TOTAL = 571500, GAP = 85725, SIDE = 333375, BOTTOM = 6400000;
  const rows = t.rows.length ? t.rows : [['-', 0] as [string, number]];
  const h = Math.min(ROW, Math.floor((BOTTOM - TOP - TOTAL - GAP - SIDE) / rows.length));
  const sz = h < ROW ? Math.max(1000, Math.round((1900 * h) / ROW)) : 1900;
  const place = (shape: string, y: number, cy?: number) => shape.replace(/<a:off x="(\d+)" y="\d+"\/><a:ext cx="(\d+)" cy="(\d+)"\/>/, (_m, x, cx, c) => `<a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy ?? c}"/>`);
  const made = rows.flatMap(([label, qty], i) => base[i % 2]!.map((shape, k) => {
    const name = `${k ? 'Quantity' : 'Type'} ${i + 1}`;
    let out = shape.replace(/<p:cNvPr [^>]*>[\s\S]*?<\/p:cNvPr>|<p:cNvPr [^>]*\/>/, `<p:cNvPr id="${800 + i * 2 + k}" name="${name}"/>`);
    out = place(out, TOP + i * h, h).replace(/sz="1900"/g, `sz="${sz}"`);
    return setText(out, name, k ? String(qty) : label);
  })).join('');
  const totalY = TOP + rows.length * h;
  xml = xml.replace(shapeRe('sp', 'Total label'), (s) => made + place(s, totalY));
  xml = xml.replace(shapeRe('sp', 'Total quantity'), (s) => place(s, totalY));
  xml = xml.replace(shapeRe('sp', 'Side information'), (s) => place(s, totalY + TOTAL + GAP));
  return setText(setText(xml, 'Total quantity', t.total), 'Side information', t.side);
}

/** A grey dashed box with a bold title and a note, where a photo will go later ("AFTER PHOTO PENDING"). */
function pendingBox([x, y, w, h]: Box, [title, note]: [string, string], id: number) {
  const run = (t: string, sz: number, bold: boolean, color: string) => `<a:p><a:pPr algn="ctr"/><a:r><a:rPr lang="en-US" sz="${sz}"${bold ? ' b="1"' : ''}><a:solidFill><a:srgbClr val="${color}"/></a:solidFill></a:rPr><a:t>${esc(t)}</a:t></a:r></a:p>`;
  return `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="Pending ${id}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${w}" cy="${h}"/></a:xfrm><a:prstGeom prst="roundRect"><a:avLst><a:gd name="adj" fmla="val 4000"/></a:avLst></a:prstGeom><a:solidFill><a:srgbClr val="F5F5F5"/></a:solidFill><a:ln w="12700"><a:solidFill><a:srgbClr val="BDBDBD"/></a:solidFill><a:prstDash val="dash"/></a:ln></p:spPr><p:txBody><a:bodyPr wrap="square" lIns="182880" rIns="182880" anchor="ctr"/><a:lstStyle/>${run(title, 2000, true, '4B5563')}${run(note, 1300, false, '6B7280')}</p:txBody></p:sp>`;
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const shapeRe = (tag: 'sp' | 'pic', name: string) => new RegExp(`<p:${tag}>(?:(?!<p:${tag}>)[\\s\\S])*?<p:cNvPr [^>]*name="${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"[\\s\\S]*?</p:${tag}>`);

/** New text in a shape, keeping the first run's formatting. */
function setText(xml: string, name: string, text: string) {
  return xml.replace(shapeRe('sp', name), (sp) => {
    let first = true;
    return sp.replace(/<a:p>[\s\S]*?<\/a:p>/g, (p) => {
      if (!first) return '';
      first = false;
      let run = true;
      return p.replace(/<a:r>[\s\S]*?<\/a:r>/g, (r) => {
        if (!run) return '';
        run = false;
        return r.replace(/<a:t>[^<]*<\/a:t>/, `<a:t>${esc(text)}</a:t>`);
      }).replace(/<a:fld [\s\S]*?<\/a:fld>/g, '');
    });
  });
}

/** New text in a shape's last run only (the bold value after a "Label:  " run), keeping the label and formatting. */
function setValue(xml: string, name: string, text: string) {
  return xml.replace(shapeRe('sp', name), (sp) => {
    const i = sp.lastIndexOf('<a:t>');
    const j = sp.indexOf('</a:t>', i);
    return i < 0 || j < 0 ? sp : `${sp.slice(0, i)}<a:t>${esc(text)}${sp.slice(j)}`;
  });
}

export async function exportPpt(actor: Actor, projectId: string, template: 'adinn' | 'lisha', scope: ExportScope = 'team') {
  const file = path.resolve(process.cwd(), 'refer_template', `${template}_template.pptx`);
  if (!fs.existsSync(file)) throw AppError.notFound(`The ${template === 'adinn' ? 'Adinn' : 'Lisha'} template file is missing on the server.`);
  const { project, shops: all } = await collect(actor, projectId);
  const shops = await scoped(projectId, all, scope);
  const up = (s: string) => s.toUpperCase();
  const specs: SlideSpec[] = [];

  if (template === 'adinn') {
    // 2026-12-31 new Adinn template: 1 cover, 2 client, 3 district, 4 (8 in the file: three rows) shop summary, 5 board, 15 thank you.
    // Shops with at least one approved unit, each with its approved units only (same rule as Lisha and the Excel).
    const approved = shops.map((s) => ({ ...s, units: s.units.filter((u) => (u.unitStatus ? u.unitStatus === 'APPROVED' : s.approved)) })).filter((s) => s.units.length);
    if (!approved.length) throw AppError.badRequest(noneMsg(scope));
    const units = approved.flatMap((s) => s.units);
    // BEFORE = the board's Front view as taken; AFTER = the same photo's drawing (marked-up copy). Shop slide = the Shop Overview photo.
    const [before, drawing, overview] = await Promise.all([
      loadMany(units, (u) => photoBytes(u.front, 'original')),
      loadMany(units, (u) => photoBytes(u.front, 'edited')),
      loadMany(approved, (s) => photoBytes(s.overview, 'original')),
    ]);
    const pad = () => String(specs.length + 1).padStart(2, '0');
    const two = (n: number) => String(n).padStart(2, '0');
    const BEFORE: Box = [594360, 2441448, 5394960, 3078552];
    const AFTER: Box = [6428232, 2470000, 5230368, 3050000];
    const SHOP_PHOTO: Box = [762000, 2409825, 5010150, 3200400];
    const TAG_BOX: Box = [10149840, 1618488, 1737360, 493776];
    const fullName = (u: ExUnit) => [u.boardName || u.mediaType, u.sideCode === 'DOUBLE' ? 'Double Side' : u.sideCode === 'SINGLE' ? 'Single Side' : ''].filter(Boolean).join(' – ');
    // Cover (template slide 1): Project Code / Order No / Client values; labels, icons and lines stay from the template.
    const p = await Project.findById(projectId).select('salesOrder name').lean<Row>();
    const so = p?.salesOrder ? await SalesOrder.findById(p.salesOrder).select('orderNo').lean<Row>() : null;
    const orderNo = String(so?.orderNo ?? String(p?.name ?? '').match(/\d{8}ORD#\d+/)?.[0] ?? '');
    specs.push({ from: 1, values: { 'TextBox 3': project.code, 'TextBox 6': orderNo, 'TextBox 9': up(project.client || project.name) } }, { from: 2, texts: { 'Text 0': up(project.client || project.name) } });
    const districts = new Map<string, ExShop[]>();
    for (const s of approved) districts.set(s.district || 'Others', [...(districts.get(s.district || 'Others') ?? []), s]);
    let shopNo = 0;
    for (const [d, list] of districts) {
      specs.push({ from: 3, texts: { 'Rectangle 2': up(d), 'Rectangle 3': pad() } });
      for (const s of list) {
        const title = `SHOP ${two(++shopNo)}   ${up(s.shopName || s.name)}`;
        // Board type summary: full media name + side, one row each, with how many boards.
        const types = new Map<string, number>();
        for (const u of s.units) types.set(fullName(u), (types.get(fullName(u)) ?? 0) + 1);
        const count = (f: (u: ExUnit) => boolean) => s.units.filter(f).length;
        const side = scope === 'decided'
          ? `Client approved: ${count((u) => u.clientStatus === 'APPROVED')} · Cancelled: ${count((u) => u.clientStatus === 'REJECTED')}`
          : [count((u) => u.sideCode === 'SINGLE') && `Single side: ${count((u) => u.sideCode === 'SINGLE')}`, count((u) => u.sideCode === 'DOUBLE') && `Double side: ${count((u) => u.sideCode === 'DOUBLE')}`].filter(Boolean).join(' · ');
        const shopImg = overview.get(s) ?? null;
        specs.push({
          from: 8,
          texts: { 'Text 0': pad(), 'TextBox 20': title, 'Shop photo placeholder': '' },
          values: { 'GST number': s.gst || 'Not added' },
          table: { rows: [...types], total: String(s.units.length), side },
          // No Shop Overview photo: the white box stays blank.
          addPics: shopImg ? [{ img: shopImg, box: SHOP_PHOTO }] : [],
        });
        s.units.forEach((u, i) => {
          const draw = drawing.get(u) ?? null;
          const unitNo = u.unitId.match(/Unit \d+$/)?.[0];
          const status = u.clientStatus;
          specs.push({
            from: 5,
            texts: {
              'Text 0': pad(), 'Text 3': `BOARD ${two(i + 1)} OF ${two(s.units.length)}`, 'TextBox 20': title,
              'Text 4': [fullName(u) + (unitNo ? ` · ${unitNo}` : ''), inches(u.measurement)].filter(Boolean).join(' – '),
              ...(draw ? {} : { 'TextBox 17': 'DRAWING NOT ADDED', 'TextBox 18': 'This front view has no drawing yet.' }),
            },
            photos: { 'Picture 16': { img: before.get(u) ?? null, box: BEFORE } },
            ...(draw ? { remove: ['TextBox 17', 'TextBox 18'], addPics: [{ img: draw, box: AFTER }] } : {}),
            ...(status ? { tag: { text: status === 'APPROVED' ? 'CLIENT APPROVED' : 'CLIENT CANCELLED', color: status === 'APPROVED' ? '059669' : 'DC2626', box: TAG_BOX } } : {}),
          });
        });
      }
    }
    specs.push({ from: 15 });
  } else {
    // Lisha (2026-12-08), approved units only. Shop slide (template slide 1): BEFORE = shop front photo, AFTER = the sales manager's
    // visiting card. Board slide (template slide 2): BEFORE = the unit's own Front view only, AFTER = "after photo pending" box.
    // The left text is the sales manager's name (blank when not added).
    const BEFORE: Box = [1750000, 1825625, 2800000, 4351655];
    const AFTER: Box = [7000000, 1825625, 3600000, 4351655];
    const list = shops.map((s) => ({ s, units: s.units.filter((u) => (u.unitStatus ? u.unitStatus === 'APPROVED' : s.approved)) })).filter((x) => x.units.length);
    if (!list.length) throw AppError.badRequest(noneMsg(scope));
    const strict = await loadFronts(list.flatMap((x) => x.units), true);
    const cards = new Map(await Promise.all(list.map(async (x) => [x.s, await fileBytes(x.s.smCard)] as const)));
    list.forEach(({ s, units }, i) => {
      const shopFront = units.map((u) => strict.get(u)).find(Boolean) ?? null;
      specs.push({
        from: 1,
        texts: { 'Title 3': `${i + 1}.${up(s.name)}`, 'Text Box 1': s.smName },
        photos: {
          'Content Placeholder 5': { img: shopFront, box: BEFORE, empty: ['FRONT PHOTO NOT TAKEN', 'No front view of this shop.'] },
          'Content Placeholder 6': { img: cards.get(s) ?? null, box: AFTER, empty: ['VISITING CARD NOT ADDED', 'The sales manager card was not added.'] },
        },
      });
      for (const u of units) {
        specs.push({
          from: 2,
          texts: { 'Title 3': `${i + 1}.${up(s.name)}, ${u.unitId} ( ${up(u.mediaType)} )${inches(u.measurement) ? ` - ${inches(u.measurement).replace('×', 'X')}` : ''}`, 'Text Box 1': s.smName },
          photos: {
            'Content Placeholder 4': { img: strict.get(u) ?? null, box: BEFORE, empty: ['FRONT PHOTO NOT TAKEN', 'No front view of this board.'] },
            'Content Placeholder 6': { img: null, box: AFTER, empty: ['AFTER PHOTO PENDING', 'Attach the installation photo when the work is completed.'] },
          },
          ...(u.clientStatus ? { tag: { text: u.clientStatus === 'APPROVED' ? 'CLIENT APPROVED' : 'CLIENT CANCELLED', color: u.clientStatus === 'APPROVED' ? '059669' : 'DC2626', box: [10561320, 320040, 1554480, 457200] as Box } } : {}),
        });
      }
    });
  }

  const buffer = await fillTemplate(fs.readFileSync(file), specs);
  return { buffer, name: `${clientCode(project)}.pptx`, contentType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' };
}

/** Copies template slides in the given order with new text and photos; the original slides and their notes are dropped. */
async function fillTemplate(src: Buffer, specs: SlideSpec[]) {
  const zip = await JSZip.loadAsync(src);
  const read = (p: string) => zip.file(p)!.async('string');
  const tpl = new Map<number, { xml: string; rels: string }>();
  for (const n of new Set(specs.map((s) => s.from))) tpl.set(n, { xml: await read(`ppt/slides/slide${n}.xml`), rels: await read(`ppt/slides/_rels/slide${n}.xml.rels`) });

  let types = await read('[Content_Types].xml');
  let pres = await read('ppt/presentation.xml');
  let presRels = await read('ppt/_rels/presentation.xml.rels');
  // Drop the template's slides and notes.
  for (const f of Object.keys(zip.files)) if (/^ppt\/(slides|notesSlides)\/(_rels\/)?(slide|notesSlide)\d+\.xml(\.rels)?$/.test(f)) zip.remove(f);
  types = types.replace(/<Override PartName="\/ppt\/(slides\/slide|notesSlides\/notesSlide)\d+\.xml"[^>]*\/>/g, '');
  presRels = presRels.replace(/<Relationship [^>]*Target="slides\/slide\d+\.xml"[^>]*\/>/g, '');
  if (!/Extension="jpeg"/i.test(types)) types = types.replace('<Default ', '<Default Extension="jpeg" ContentType="image/jpeg"/><Default ');
  if (!/Extension="png"/i.test(types)) types = types.replace('<Default ', '<Default Extension="png" ContentType="image/png"/><Default ');

  const ids: string[] = [];
  specs.forEach((spec, i) => {
    const n = i + 1;
    const t = tpl.get(spec.from)!;
    let xml = t.xml;
    let rels = t.rels.replace(/<Relationship [^>]*notesSlide[^>]*\/>/g, '');
    for (const [name, text] of Object.entries(spec.texts ?? {})) xml = setText(xml, name, text);
    for (const [name, text] of Object.entries(spec.values ?? {})) xml = setValue(xml, name, text);
    if (spec.table) xml = shopRows(xml, spec.table);
    for (const name of spec.remove ?? []) xml = xml.replace(shapeRe('sp', name), '');
    let k = 0;
    for (const [name, { img, box, empty }] of Object.entries(spec.photos ?? {})) {
      const info = img ? imageInfo(img) : null;
      xml = xml.replace(shapeRe('pic', name), (pic) => {
        // No photo: the template's sample photo is removed (a "pending" box in its place when asked).
        if (!img || !info) return empty ? pendingBox(box, empty, 9000 + ++k) : '';
        const rid = `rIdX${++k}`;
        const media = `exp_${n}_${k}.${info.ext}`;
        zip.file(`ppt/media/${media}`, img);
        rels = rels.replace('</Relationships>', `<Relationship Id="${rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/${media}"/></Relationships>`);
        // Fit inside the box, keeping the aspect ratio (no stretch, no crop), centred.
        const [bx, by, bw, bh] = box;
        const sc = Math.min(bw / info.w, bh / info.h);
        const w = Math.round(info.w * sc);
        const h = Math.round(info.h * sc);
        const x = Math.round(bx + (bw - w) / 2);
        const y = Math.round(by + (bh - h) / 2);
        let out = pic.replace(/r:embed="[^"]*"/, `r:embed="${rid}"`).replace(/<a:srcRect[^>]*\/>/, '').replace(/<a:srcRect[^>]*>[\s\S]*?<\/a:srcRect>/, '');
        out = /<a:xfrm[^>]*>[\s\S]*?<\/a:xfrm>/.test(out)
          ? out.replace(/<a:xfrm([^>]*)>[\s\S]*?<\/a:xfrm>/, `<a:xfrm$1><a:off x="${x}" y="${y}"/><a:ext cx="${w}" cy="${h}"/></a:xfrm>`)
          : out.replace(/<p:spPr\s*\/>|<p:spPr>/, (m) => `<p:spPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${w}" cy="${h}"/></a:xfrm>${m.endsWith('/>') ? '</p:spPr>' : ''}`);
        return out;
      });
    }
    // 2026-12-31: photos placed in a box (no template picture there) and the client decision tag, on top of everything.
    let extra = '';
    for (const { img, box } of spec.addPics ?? []) {
      const info = imageInfo(img);
      if (!info) continue;
      const rid = `rIdX${++k}`;
      const media = `exp_${n}_${k}.${info.ext}`;
      zip.file(`ppt/media/${media}`, img);
      rels = rels.replace('</Relationships>', `<Relationship Id="${rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/${media}"/></Relationships>`);
      extra += picXml(9100 + k, rid, fit(info, box));
    }
    if (spec.tag) extra += tagXml(9300, spec.tag.box, spec.tag.text, spec.tag.color);
    if (extra) xml = xml.replace('</p:spTree>', `${extra}</p:spTree>`);
    zip.file(`ppt/slides/slide${n}.xml`, xml);
    zip.file(`ppt/slides/_rels/slide${n}.xml.rels`, rels);
    types = types.replace('</Types>', `<Override PartName="/ppt/slides/slide${n}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/></Types>`);
    presRels = presRels.replace('</Relationships>', `<Relationship Id="rIdS${n}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${n}.xml"/></Relationships>`);
    ids.push(`<p:sldId id="${2000 + n}" r:id="rIdS${n}"/>`);
  });
  pres = pres.replace(/<p:sldIdLst>[\s\S]*?<\/p:sldIdLst>/, `<p:sldIdLst>${ids.join('')}</p:sldIdLst>`);
  zip.file('[Content_Types].xml', types);
  zip.file('ppt/presentation.xml', pres);
  zip.file('ppt/_rels/presentation.xml.rels', presRels);
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}
