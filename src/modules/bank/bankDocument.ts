/**
 * Account details from a document: an Excel vendor registration form or a PDF is read as text (exact, no OCR); a scanned PDF
 * or a picture pasted into the sheet goes to the photo reading agent. Everything happens on this server.
 */
import ExcelJS from 'exceljs';
import { AppError } from '../../common/errors';
import { readBankPhoto } from './bankAgent';
import { parseBankText, type ScannedBank } from './bankParser';

const PDF_PAGES = 3;
const found = (r: ScannedBank) => !!(r.accountNumber || r.ifsc);

/** Each row as one line "label   value", so a value stays beside its label. Merged cells are listed once. */
export function sheetText(book: ExcelJS.Workbook): string {
  const lines: string[] = [];
  book.eachSheet((sheet) => {
    sheet.eachRow((row) => {
      const cells: string[] = [];
      row.eachCell((cell) => {
        if (cell.isMerged && cell.master.address !== cell.address) return;
        // A number is written out in full (Excel may show a long account number as 8.28E+09).
        const v = typeof cell.value === 'number' ? String(cell.value) : cell.text;
        const t = String(v ?? '').replace(/\s+/g, ' ').trim();
        if (t) cells.push(t);
      });
      if (cells.length) lines.push(cells.join('   '));
    });
  });
  return lines.join('\n');
}

async function fromExcel(file: Buffer): Promise<ScannedBank> {
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(file as unknown as ArrayBuffer);
  const result = parseBankText(sheetText(book));
  if (found(result)) return result;
  // Nothing typed in the cells: the cheque may be a picture inside the sheet (the biggest one is tried).
  const media = (book.model as unknown as { media?: { type: string; buffer?: Buffer }[] }).media ?? [];
  const picture = media.filter((m) => m.type === 'image' && m.buffer).sort((a, b) => b.buffer!.length - a.buffer!.length)[0];
  return picture ? readBankPhoto(Buffer.from(picture.buffer!)) : result;
}

async function fromPdf(file: Buffer): Promise<ScannedBank> {
  const { getDocumentProxy, renderPageAsImage } = await import('unpdf');
  const pdf = await getDocumentProxy(new Uint8Array(file));
  const pages = Math.min(pdf.numPages, PDF_PAGES);
  const lines: string[] = [];
  for (let n = 1; n <= pages; n++) {
    const content = await (await pdf.getPage(n)).getTextContent();
    // Pieces of text at the same height make one line, left to right.
    const rows = new Map<number, { x: number; s: string }[]>();
    for (const item of content.items as { str?: string; transform?: number[] }[]) {
      if (!item.str?.trim() || !item.transform) continue;
      const y = Math.round(item.transform[5]! / 4);
      rows.set(y, [...(rows.get(y) ?? []), { x: item.transform[4]!, s: item.str }]);
    }
    for (const [, row] of [...rows].sort((a, b) => b[0] - a[0])) lines.push(row.sort((a, b) => a.x - b.x).map((p) => p.s).join(' '));
  }
  const result = parseBankText(lines.join('\n'));
  if (found(result)) return result;
  // A scanned PDF has no text: each page is drawn and read like a photo.
  for (let n = 1; n <= pages; n++) {
    const image = await renderPageAsImage(new Uint8Array(file), n, { canvasImport: () => import('@napi-rs/canvas'), scale: 2.5 });
    const read = await readBankPhoto(Buffer.from(image));
    if (found(read)) return read;
  }
  return result;
}

/** Decides by the content of the file, not only its name. */
export async function readBankDocument(file: Buffer): Promise<ScannedBank> {
  const head = file.subarray(0, 4).toString('latin1');
  if (head === '%PDF') return fromPdf(file);
  if (head.startsWith('PK')) return fromExcel(file);
  if (file.subarray(0, 4).toString('hex') === 'd0cf11e0') throw AppError.badRequest('Old .xls files cannot be read. Save it as .xlsx and upload again.');
  return readBankPhoto(file);
}
