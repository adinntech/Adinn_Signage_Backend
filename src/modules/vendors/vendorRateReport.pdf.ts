import fs from 'node:fs';
import path from 'node:path';
import PDFDocument from 'pdfkit';

/**
 * The vendor rate report as a PDF that looks like the "Rate History & Analysis" screen: what is in use and what is waiting,
 * the area cost, the route on a map with links, the summary cards, the trend chart, every revision and every approval request.
 * It only draws what it is given; every amount is worked out by the service.
 */

export interface RateChange { at: Date; by: string; ratePerShop: { from: number | null; to: number | null } | null; farRatePerShop: { from: number | null; to: number | null } | null }
export interface RateRequest { requestId: string; at: Date; status: string; requested: { ratePerShop: number | null; farRatePerShop: number | null }; limit: { ratePerShop: number | null; farRatePerShop: number | null }; decidedAt: Date | null }
export type RateField = 'ratePerShop' | 'farRatePerShop';

export interface RateAmounts { inUse: number | null; requested: number | null; company: number }
export interface RouteStop { name: string; address: string }
export interface RateReportArea {
  projectCode: string;
  clientName: string;
  areaName: string;
  shops: number;
  /** Which amount this area is priced on: the normal price, or the travelling cost when the far price is on. */
  field: RateField;
  route: {
    /** Road km / minutes; null when no road service answered. */
    km: number | null;
    minutes: number | null;
    note: string | null;
    startName: string;
    startAddress: string;
    first: RouteStop | null;
    last: RouteStop | null;
    stops: number;
    links: { label: string; url: string }[];
    /** Google map picture (PNG); when missing the road line is drawn from `path`. */
    image: Buffer | null;
    path: [number, number][];
    points: [number, number][];
    origin: [number, number] | null;
  };
}
export interface RateReportInput {
  reportNo: string;
  vendorName: string;
  generatedAt: Date;
  generatedBy: string;
  price: RateAmounts;
  far: RateAmounts;
  pending: { requestId: string; at: Date | null } | null;
  changes: RateChange[];
  requests: RateRequest[];
  area: RateReportArea | null;
}

/* ------------------------------------ same sums as the web screen ------------------------------------ */

interface Point { at: Date; v: number; by: string }
interface Revision { no: number; at: Date; by: string; from: number; to: number; delta: number; pct: number | null }

const pct = (from: number, to: number) => (from ? Math.round(((to - from) / from) * 10000) / 100 : null);

/** Every saved amount of one field, oldest first, and the revisions between them (a save with the same amount is not a revision). */
export function analyseRates(changes: RateChange[], f: RateField) {
  const points: Point[] = [];
  const revisions: Revision[] = [];
  for (const c of changes) {
    const ch = c[f];
    if (!ch || ch.to == null) continue;
    const at = new Date(c.at);
    const last = points[points.length - 1];
    if (!last) {
      if (ch.from != null && ch.from !== ch.to) {
        points.push({ at: new Date(at.getTime() - 1), v: ch.from, by: '' }, { at, v: ch.to, by: c.by });
        revisions.push({ no: 1, at, by: c.by, from: ch.from, to: ch.to, delta: ch.to - ch.from, pct: pct(ch.from, ch.to) });
      } else points.push({ at, v: ch.to, by: c.by });
    } else if (last.v !== ch.to) {
      points.push({ at, v: ch.to, by: c.by });
      revisions.push({ no: revisions.length + 1, at, by: c.by, from: last.v, to: ch.to, delta: ch.to - last.v, pct: pct(last.v, ch.to) });
    }
  }
  const first = points[0];
  const last = points[points.length - 1];
  return {
    points,
    revisions,
    summary: {
      initial: first ?? null,
      current: last ?? null,
      increases: revisions.filter((r) => r.delta > 0).length,
      decreases: revisions.filter((r) => r.delta < 0).length,
      net: first && last ? last.v - first.v : 0,
      netPct: first && last ? pct(first.v, last.v) : null,
    },
  };
}

/** Round axis ticks that cover the values. */
function niceTicks(min: number, max: number, want = 4): number[] {
  const range = Math.max(max - min, max * 0.2, 1);
  const raw = range / want;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const f = raw / pow;
  const step = (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * pow;
  const lo = Math.max(0, Math.floor((min - step * 0.5) / step) * step);
  const hi = Math.ceil((max + step * 0.5) / step) * step;
  const ticks: number[] = [];
  for (let t = lo; t <= hi + 1e-9; t += step) ticks.push(Math.round(t * 100) / 100);
  return ticks;
}

/* ------------------------------------------------ drawing ------------------------------------------------ */

const FONT_DIR = path.resolve(process.cwd(), 'assets/fonts');
const FONTS = { regular: path.join(FONT_DIR, 'DejaVuSans.ttf'), bold: path.join(FONT_DIR, 'DejaVuSans-Bold.ttf') };
const NAVY = '#102449';
const ROYAL = '#2563EB';
const MUTED = '#5B6B82';
const LINE = '#D5DCE8';
const UP = '#EA580C';
const DOWN = '#059669';
const VENDOR = '#9333EA';
const LOSS = '#DC2626';
const M = 32;

const stampFmt = new Intl.DateTimeFormat('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' });
export const stamp = (d: Date) => stampFmt.format(d);
const money = (n: number | null) => (n == null ? '–' : `₹${n.toLocaleString('en-IN')}`);
const signed = (n: number) => `${n > 0 ? '+' : n < 0 ? '−' : ''}₹${Math.abs(n).toLocaleString('en-IN')}`;
const signedPct = (p: number | null) => (p == null ? '' : `${p > 0 ? '+' : p < 0 ? '−' : ''}${Math.abs(p).toFixed(2)}%`);
const toneOf = (d: number) => (d > 0 ? UP : d < 0 ? DOWN : MUTED);
const STATUS: Record<string, { label: string; color: string; fill: string }> = {
  PENDING: { label: 'Waiting for approval', color: UP, fill: '#FFF0E0' },
  APPROVED: { label: 'Approved', color: DOWN, fill: '#E2F8EA' },
  NOT_APPROVED: { label: 'Not approved', color: LOSS, fill: '#FDECEC' },
};

export function renderRateReportPdf(input: RateReportInput): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: M, bufferPages: true, info: { Title: `Rate report - ${input.vendorName} - ${input.reportNo}`, CreationDate: input.generatedAt } });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    try {
      draw(doc, input);
      doc.end();
    } catch (e) {
      reject(e as Error);
    }
  });
}

function draw(doc: PDFKit.PDFDocument, input: RateReportInput) {
  const custom = fs.existsSync(FONTS.regular) && fs.existsSync(FONTS.bold);
  if (custom) {
    doc.registerFont('Body', FONTS.regular);
    doc.registerFont('Bold', FONTS.bold);
  }
  const REG = custom ? 'Body' : 'Helvetica';
  const BOLD = custom ? 'Bold' : 'Helvetica-Bold';
  const W = doc.page.width - M * 2;
  const bottom = () => doc.page.height - M - 16;
  let y = M;

  /** Starts a new page when the next block of `h` points would not fit. */
  const ensure = (h: number) => {
    if (y + h <= bottom()) return;
    doc.addPage();
    y = M;
  };
  const text = (s: string, x: number, at: number, o: { size?: number; bold?: boolean; color?: string; width?: number; align?: 'left' | 'center' | 'right'; one?: boolean } = {}) => {
    doc.font(o.bold ? BOLD : REG).fontSize(o.size ?? 9).fillColor(o.color ?? NAVY)
      .text(s, x, at, { width: o.width ?? W, align: o.align ?? 'left', ...(o.one ? { height: (o.size ?? 9) * 1.4, ellipsis: true } : {}) });
  };
  const heightOf = (s: string, width: number, size: number, bold = false) => doc.font(bold ? BOLD : REG).fontSize(size).heightOfString(s || ' ', { width });
  const box = (x: number, at: number, w: number, h: number, fill: string, stroke?: string) => {
    doc.roundedRect(x, at, w, h, 7).fill(fill);
    if (stroke) doc.roundedRect(x, at, w, h, 7).lineWidth(0.8).stroke(stroke);
  };
  const heading = (title: string, keepWith = 60) => {
    ensure(26 + keepWith);
    box(M, y, W, 22, '#E8EEFB');
    text(title, M + 10, y + 6, { size: 11, bold: true });
    y += 30;
  };

  /* ---- header ---- */
  doc.rect(0, 0, doc.page.width, 78).fill(NAVY);
  text('Rate History & Analysis', M, 20, { size: 18, bold: true, color: '#FFFFFF', width: W * 0.65 });
  text(input.vendorName, M, 46, { size: 12, color: '#DCE6FF', width: W * 0.65, one: true });
  text(`Report ${input.reportNo}`, M + W * 0.65, 24, { size: 9, bold: true, color: '#FFFFFF', width: W * 0.35, align: 'right' });
  text(stamp(input.generatedAt), M + W * 0.65, 39, { size: 8.5, color: '#DCE6FF', width: W * 0.35, align: 'right' });
  text(`By ${input.generatedBy}`, M + W * 0.65, 52, { size: 8.5, color: '#DCE6FF', width: W * 0.35, align: 'right', one: true });
  y = 92;

  /* ---- what is in use, what is waiting ---- */
  const amounts = (label: string, a: RateAmounts) => {
    if (a.inUse == null && a.requested == null) return;
    ensure(76);
    text(label, M, y, { size: 10, bold: true });
    y += 16;
    const tiles = [
      { title: 'In use now', value: a.inUse == null ? 'None yet' : money(a.inUse), fill: '#E9F9EF', color: DOWN },
      ...(a.requested != null ? [{ title: 'Requested – waiting for approval', value: money(a.requested), fill: '#FFF4E5', color: UP }] : []),
      { title: 'Company rate (set by Admin)', value: money(a.company), fill: '#EEF3FF', color: ROYAL },
    ];
    const tw = (W - 8 * (tiles.length - 1)) / tiles.length;
    tiles.forEach((t, i) => {
      const x = M + i * (tw + 8);
      box(x, y, tw, 44, t.fill);
      text(t.value, x, y + 7, { size: 16, bold: true, color: t.color, width: tw, align: 'center' });
      text(t.title, x, y + 29, { size: 8, color: NAVY, width: tw, align: 'center' });
    });
    y += 52;
  };
  amounts('Price per shop', input.price);
  amounts('Travelling cost', input.far);
  if (input.pending) {
    const parts: string[] = [];
    if (input.price.requested != null && input.price.requested !== input.price.inUse) parts.push(input.price.inUse == null ? `No price per shop is used until ${money(input.price.requested)} is approved.` : `${money(input.price.inUse)} per shop stays in use until ${money(input.price.requested)} is approved.`);
    if (input.far.requested != null && input.far.requested !== input.far.inUse && input.far.inUse != null) parts.push(`Travelling cost ${money(input.far.inUse)} stays in use until ${money(input.far.requested)} is approved.`);
    const note = `${parts.join(' ') || 'This request is waiting for approval.'} Request ${input.pending.requestId}${input.pending.at ? `, sent ${stamp(input.pending.at)}` : ''}.`;
    const h = heightOf(note, W - 20, 9, true) + 14;
    ensure(h + 8);
    box(M, y, W, h, '#FFF7ED', '#FDBA74');
    text(note, M + 10, y + 7, { size: 9, bold: true, color: '#9A3412', width: W - 20 });
    y += h + 10;
  }

  /* ---- the area: shops x rate ---- */
  const area = input.area;
  if (area) {
    const a = area.field === 'farRatePerShop' ? input.far : input.price;
    const what = area.field === 'farRatePerShop' ? 'travelling cost' : 'price per shop';
    heading(`${area.areaName} · ${area.projectCode} · ${area.clientName}`, 60);
    const rows: { label: string; value: string; color: string }[] = [];
    if (a.inUse != null) rows.push({ label: `In use now: ${area.shops} shops × ${money(a.inUse)} (${what})`, value: money(area.shops * a.inUse), color: DOWN });
    if (a.requested != null && a.requested !== a.inUse) {
      const diff = a.inUse == null ? null : area.shops * (a.requested - a.inUse);
      rows.push({ label: `If approved: ${area.shops} shops × ${money(a.requested)}${diff == null ? '' : ` (${signed(diff)})`}`, value: money(area.shops * a.requested), color: UP });
    }
    rows.push({ label: `At company rate: ${area.shops} shops × ${money(a.company)}`, value: money(area.shops * a.company), color: ROYAL });
    for (const r of rows) {
      ensure(18);
      text(r.label, M + 10, y, { size: 9.5, width: W - 130 });
      text(r.value, M + W - 120, y - 1, { size: 11, bold: true, color: r.color, width: 110, align: 'right' });
      y += 17;
      doc.moveTo(M, y - 3).lineTo(M + W, y - 3).lineWidth(0.5).stroke(LINE);
    }
    y += 8;
    drawRoute(area);
  }

  function drawRoute(ar: RateReportArea) {
    const r = ar.route;
    const picH = 280;
    const hasPic = !!r.image || r.path.length > 1;
    heading('Route', hasPic ? picH : 60);
    const summary = r.km != null && r.minutes != null ? `Road route (Google, two-wheeler): ${r.km} km, about ${Math.floor(r.minutes / 60)} h ${r.minutes % 60} min, round trip, ${r.stops} shops.` : `${r.stops} shops. ${r.note ?? 'Road distance is not available.'}`;
    ensure(16);
    text(summary, M, y, { size: 9.5, bold: true });
    y += heightOf(summary, W, 9.5, true) + 6;

    if (r.image) {
      ensure(picH);
      const top = y;
      doc.image(r.image, M, top, { fit: [W, picH], align: 'center' });
      if (r.links[0]) doc.link(M, top, W, picH, r.links[0].url); // a click on the picture opens the route
      y += picH + 6;
    } else if (r.path.length > 1) {
      ensure(picH);
      drawPath(r, M, y, W, picH);
      if (r.links[0]) doc.link(M, y, W, picH, r.links[0].url);
      y += picH + 6;
    }

    const line = (label: string, value: string) => {
      const h = Math.max(13, heightOf(value, W - 92, 9));
      ensure(h + 4);
      text(label, M, y, { size: 9, bold: true, color: MUTED, width: 86 });
      text(value, M + 92, y, { size: 9, width: W - 92 });
      y += h + 4;
    };
    line('Start point', [r.startName, r.startAddress].filter(Boolean).join(' – '));
    if (r.first) line('First shop', [r.first.name, r.first.address].filter(Boolean).join(' – '));
    if (r.last && r.stops > 1) line('Last shop', [r.last.name, r.last.address].filter(Boolean).join(' – '));
    line('End point', `Back to the start point (${r.startName})`);
    for (const l of r.links) {
      ensure(15);
      doc.font(BOLD).fontSize(9.5).fillColor(ROYAL).text(l.label, M, y, { width: W, link: l.url, underline: true });
      y += 15;
    }
    y += 8;
  }

  /** The road line itself (no map behind it), used when Google gives no map picture. */
  function drawPath(r: RateReportArea['route'], x: number, top: number, w: number, h: number) {
    box(x, top, w, h, '#F4F7FC', LINE);
    const all = [...r.path, ...r.points, ...(r.origin ? [r.origin] : [])];
    const lats = all.map((p) => p[0]);
    const lngs = all.map((p) => p[1]);
    const minLat = Math.min(...lats), maxLat = Math.max(...lats), minLng = Math.min(...lngs), maxLng = Math.max(...lngs);
    const squeeze = Math.cos((((minLat + maxLat) / 2) * Math.PI) / 180) || 1;
    const spanX = (maxLng - minLng) * squeeze || 0.001;
    const spanY = maxLat - minLat || 0.001;
    const pad = 18;
    const scale = Math.min((w - pad * 2) / spanX, (h - pad * 2) / spanY);
    const ox = x + (w - spanX * scale) / 2;
    const oy = top + (h - spanY * scale) / 2;
    const at = (p: [number, number]): [number, number] => [ox + (p[1] - minLng) * squeeze * scale, oy + (maxLat - p[0]) * scale];
    const [first, ...rest] = r.path.map(at);
    doc.moveTo(...first!);
    for (const p of rest) doc.lineTo(...p);
    doc.lineWidth(2).lineJoin('round').stroke(ROYAL);
    r.points.forEach((p, i) => {
      const [px, py] = at(p);
      doc.circle(px, py, 6).fillAndStroke(VENDOR, '#FFFFFF');
      text(String(i + 1), px - 10, py - 3.5, { size: 6, bold: true, color: '#FFFFFF', width: 20, align: 'center' });
    });
    if (r.origin) {
      const [px, py] = at(r.origin);
      doc.circle(px, py, 8).fillAndStroke(DOWN, '#FFFFFF');
      text('S', px - 10, py - 4.5, { size: 8, bold: true, color: '#FFFFFF', width: 20, align: 'center' });
    }
    text('Road line from Google (S = start point). Open the link below for the map.', x + 10, top + h - 13, { size: 7.5, color: MUTED, width: w - 20 });
  }

  /* ---- analysis: cards, chart, revisions ---- */
  const analysis = (title: string, field: RateField) => {
    const a = analyseRates(input.changes, field);
    if (!a.points.length) return;
    const s = a.summary;
    // An amount that never changed needs no cards or chart: one line says it.
    if (!a.revisions.length) {
      heading(`Rate analysis – ${title}`, 30);
      const only = a.points[0]!;
      box(M, y, W, 24, '#FFFFFF', LINE);
      text(`Never changed since ${stamp(only.at)}`, M + 10, y + 8, { size: 8.5, width: W - 90 });
      text(money(only.v), M + W - 90, y + 6, { size: 10.5, bold: true, width: 80, align: 'right' });
      y += 34;
      return;
    }
    heading(`Rate analysis – ${title}`, 70 + 200);
    const cards = [
      { value: money(s.initial?.v ?? null), title: 'Initial amount', sub: s.initial ? stamp(s.initial.at) : '–', fill: '#EEF3FF', color: ROYAL },
      { value: money(s.current?.v ?? null), title: 'Current amount', sub: s.current ? stamp(s.current.at) : '–', fill: '#E9F9EF', color: DOWN },
      { value: String(a.revisions.length), title: 'Revisions', sub: `${s.increases} increased · ${s.decreases} decreased`, fill: '#FFF4E5', color: UP },
      { value: s.net === 0 ? '₹0' : signed(s.net), title: 'Net change', sub: s.net === 0 ? 'No change' : signedPct(s.netPct), fill: '#F3ECFD', color: VENDOR },
    ];
    const cw = (W - 24) / 4;
    cards.forEach((c, i) => {
      const x = M + i * (cw + 8);
      box(x, y, cw, 58, c.fill);
      text(c.value, x, y + 7, { size: 16, bold: true, color: c.color, width: cw, align: 'center' });
      text(c.title, x, y + 30, { size: 8.5, bold: true, width: cw, align: 'center' });
      text(c.sub, x + 2, y + 43, { size: 6.5, color: MUTED, width: cw - 4, align: 'center', one: true });
    });
    y += 68;
    drawChart(a.points);
    revisionList(a.points, a.revisions);
  };

  function drawChart(pts: Point[]) {
    const h = 200, pl = 38, pr = 34, pt = 30, pb = 36;
    ensure(h + 8);
    box(M, y, W, h, '#FFFFFF', LINE);
    const ticks = niceTicks(Math.min(...pts.map((p) => p.v)), Math.max(...pts.map((p) => p.v)));
    const lo = ticks[0]!, hi = ticks[ticks.length - 1]!;
    const top = y;
    const x = (i: number) => (pts.length < 2 ? M + pl + (W - pl - pr) / 2 : M + pl + (i * (W - pl - pr)) / (pts.length - 1));
    const yy = (v: number) => top + h - pb - ((v - lo) / (hi - lo || 1)) * (h - pt - pb);
    for (const t of ticks) {
      doc.moveTo(M + pl, yy(t)).lineTo(M + W - pr, yy(t)).lineWidth(0.5).stroke(LINE);
      text(String(t), M + 2, yy(t) - 4, { size: 7, color: MUTED, width: pl - 8, align: 'right' });
    }
    if (pts.length > 1) {
      doc.save();
      doc.moveTo(x(0), top + h - pb);
      pts.forEach((p, i) => doc.lineTo(x(i), yy(p.v)));
      doc.lineTo(x(pts.length - 1), top + h - pb).fillOpacity(0.12).fill(ROYAL);
      doc.restore();
      doc.moveTo(x(0), yy(pts[0]!.v));
      pts.forEach((p, i) => doc.lineTo(x(i), yy(p.v)));
      doc.lineWidth(2).lineJoin('round').stroke(ROYAL);
    }
    const every = Math.ceil(pts.length / 6);
    pts.forEach((p, i) => {
      const last = i === pts.length - 1;
      const delta = i === 0 ? 0 : p.v - pts[i - 1]!.v;
      doc.circle(x(i), yy(p.v), 3.5).lineWidth(1.8).fillAndStroke(last ? ROYAL : '#FFFFFF', ROYAL);
      const labelled = last || (i % every === 0 && (pts.length - 1 - i >= every / 2 || pts.length <= 6));
      if (!labelled) return;
      text(money(p.v), x(i) - 30, yy(p.v) - (delta ? 22 : 15), { size: 8.5, bold: true, color: delta ? toneOf(delta) : NAVY, width: 60, align: 'center' });
      if (delta) text(`${delta > 0 ? '▲' : '▼'} ${signed(delta)}`, x(i) - 30, yy(p.v) - 12, { size: 6.5, color: toneOf(delta), width: 60, align: 'center' });
      const [date, time] = stamp(p.at).split(/,\s+(?=\d{1,2}:)/);
      const lx = Math.min(Math.max(x(i) - 35, M + 4), M + W - 74);
      text(date ?? '', lx, top + h - 27, { size: 7, color: MUTED, width: 70, align: 'center' });
      text(time ?? '', lx, top + h - 17, { size: 7, color: MUTED, width: 70, align: 'center' });
    });
    y += h + 10;
  }

  function revisionList(pts: Point[], revisions: Revision[]) {
    ensure(70);
    text('Revision history (newest first)', M, y, { size: 10, bold: true });
    y += 16;
    [...revisions].reverse().forEach((r, i) => {
      ensure(48);
      box(M, y, W, 42, i === 0 ? '#F4F8FF' : '#FFFFFF', i === 0 ? '#9DB8F5' : LINE);
      text(`Revision #${r.no}${i === 0 ? '  · Latest' : ''}`, M + 10, y + 6, { size: 9.5, bold: true, width: W / 2 });
      text(money(r.to), M + W / 2, y + 5, { size: 11, bold: true, width: W / 2 - 10, align: 'right' });
      text(`${stamp(r.at)}${r.by ? ` · ${r.by}` : ''}`, M + 10, y + 19, { size: 7.5, color: MUTED, width: W - 20, one: true });
      text(`${money(r.from)} → ${money(r.to)}`, M + 10, y + 30, { size: 8, width: 110 });
      text(`${r.delta > 0 ? '▲' : '▼'} ${signed(r.delta)}${r.pct == null ? '' : ` (${signedPct(r.pct)})`}`, M + 125, y + 30, { size: 8, bold: true, color: toneOf(r.delta), width: 180 });
      y += 48;
    });
    const first = pts[0]!;
    ensure(30);
    box(M, y, W, 24, '#FFFFFF', LINE);
    text(`Initial amount · ${stamp(first.at)}`, M + 10, y + 8, { size: 8.5, width: W - 90 });
    text(money(first.v), M + W - 90, y + 6, { size: 10.5, bold: true, width: 80, align: 'right' });
    y += 34;
  }

  analysis('Price per shop', 'ratePerShop');
  analysis('Travelling cost', 'farRatePerShop');

  /* ---- approval requests ---- */
  const requests = [...input.requests].sort((a, b) => b.at.getTime() - a.at.getTime());
  if (requests.length) {
    heading(`Approval requests (${requests.length})`, 52);
    for (const r of requests) {
      ensure(52);
      const s = STATUS[r.status] ?? { label: r.status, color: MUTED, fill: '#F1F5F9' };
      box(M, y, W, 46, '#FFFFFF', LINE);
      box(M + 8, y + 6, 122, 14, s.fill);
      text(s.label, M + 8, y + 9, { size: 7.5, bold: true, color: s.color, width: 122, align: 'center' });
      text(r.requestId, M + 140, y + 9, { size: 7, color: MUTED, width: W - 150, align: 'right' });
      text(`Price per shop ${money(r.requested.ratePerShop)} (company ${money(r.limit.ratePerShop)})   ·   Travelling cost ${money(r.requested.farRatePerShop)} (company ${money(r.limit.farRatePerShop)})`, M + 10, y + 23, { size: 8.5, width: W - 20, one: true });
      text(`Requested ${stamp(r.at)}${r.decidedAt ? `   ·   Answered ${stamp(r.decidedAt)}` : ''}`, M + 10, y + 35, { size: 7.5, color: MUTED, width: W - 20, one: true });
      y += 52;
    }
  }

  /* ---- page numbers ---- */
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    const keep = doc.page.margins.bottom;
    doc.page.margins.bottom = 0; // writing under the margin must not add a page
    text(`${input.vendorName} · ${input.reportNo} · Page ${i + 1} of ${range.count}`, M, doc.page.height - M + 4, { size: 7.5, color: MUTED, align: 'center' });
    doc.page.margins.bottom = keep;
  }
}
