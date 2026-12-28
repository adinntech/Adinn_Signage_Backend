/**
 * The cheque / passbook reading agent. It runs on this server only (no outside AI service): it cleans the photo, reads it in
 * several ways and stops as soon as the account number and IFSC are both clear. A sideways photo is turned first.
 */
import path from 'node:path';
import sharp from 'sharp';
import { createWorker, type PSM, type Worker } from 'tesseract.js';
import { analyseBankReadings, type ScannedBank } from './bankParser';
import { ruleOfCode } from './bankRules';

// The English data ships with the package, so the photo and its text never leave this server.
const langPath = path.join(path.dirname(require.resolve('@tesseract.js-data/eng/package.json')), '4.0.0_best_int');
const WIDTH = 2200;
const TIME_LIMIT_MS = 60_000;

type Look = 'clean' | 'asis' | 'local' | 'black';
/** One cleaned copy of the photo: upright (phone EXIF), enlarged so small print can be read, grey. */
async function prepare(photo: Buffer, look: Look, turn: number): Promise<Buffer> {
  const upright = await sharp(photo).rotate().toBuffer();
  let img = sharp(upright).rotate(turn).grayscale();
  // A screenshot or scanned form is often read best at its own size; enlarging can double thin characters.
  if (look === 'asis') return img.resize({ width: WIDTH, withoutEnlargement: true }).png().toBuffer();
  img = sharp(await img.png().toBuffer()).resize({ width: WIDTH });
  // The local filter needs a finished 8-bit grey picture, so it works on a copy that was already resized.
  if (look === 'local') img = sharp(await img.toColourspace('b-w').png().toBuffer()).clahe({ width: 80, height: 80 }); // evens out shadows and patterned cheque paper
  else img = img.normalise();
  if (look === 'black') img = img.median(3).threshold(140);
  return img.sharpen().png().toBuffer();
}

// [how the photo is cleaned, how Tesseract lays out the page: 3 automatic, 11 scattered text, 6 one block]
const PASSES: [Look, string][] = [['clean', '3'], ['asis', '3'], ['clean', '11'], ['local', '11'], ['black', '6'], ['local', '3']];

const sure = (r: ScannedBank) => !!r.accountNumber && !!r.ifsc && !!ruleOfCode(r.ifsc.slice(0, 4))?.digits.includes(r.accountNumber.length);

// Overlapping parts of the photo (left, top), each 60% wide and 50% high; the lower ones first (passbook account block).
const TILES = [[0, 0.5], [0.4, 0.5], [0, 0.2], [0.4, 0.2], [0, 0], [0.4, 0]] as const;

/** One part of the upright photo, enlarged three times. */
async function part(photo: Buffer, turn: number, left: number, top: number): Promise<Buffer> {
  const whole = await sharp(await sharp(photo).rotate().toBuffer()).rotate(turn).png().toBuffer();
  const m = await sharp(whole).metadata();
  const width = Math.floor(m.width * 0.6);
  return sharp(whole)
    .extract({ left: Math.floor(m.width * left), top: Math.floor(m.height * top), width, height: Math.floor(m.height * 0.5) })
    .resize({ width: Math.min(2400, width * 3), kernel: 'cubic' })
    .png()
    .toBuffer();
}

/** Joins the dots of dot-matrix print (blur) and removes uneven light: each pixel is compared with its surroundings. */
async function dots(image: Buffer, blur: number, offset: number): Promise<Buffer> {
  const { data, info } = await sharp(image).grayscale().normalise().blur(blur).toColourspace('b-w').raw().toBuffer({ resolveWithObject: true });
  const raw = { width: info.width, height: info.height, channels: 1 as const };
  const around = await sharp(data, { raw }).blur(15).toColourspace('b-w').raw().toBuffer();
  const out = Buffer.alloc(data.length);
  for (let i = 0; i < data.length; i++) out[i] = Math.max(0, Math.min(255, 255 + (data[i]! - around[i]! + offset) * 8));
  return sharp(out, { raw }).png().toBuffer();
}

/** The found number cut out with a margin, enlarged in several ways and read with only digits allowed. */
async function zoom(worker: Worker, image: Buffer, box: { x0: number; y0: number; x1: number; y1: number }): Promise<string[]> {
  const m = await sharp(image).metadata();
  const left = Math.max(0, box.x0 - 48);
  const top = Math.max(0, box.y0 - 12);
  const cut = await sharp(image).extract({ left, top, width: Math.min(m.width - left, box.x1 - box.x0 + 90), height: Math.min(m.height - top, box.y1 - box.y0 + 24) }).png().toBuffer();
  const size = await sharp(cut).metadata();
  const read: string[] = [];
  for (const scale of [1.5, 2]) {
    for (const blur of [0.6, 1.2, 2]) {
      const big = await sharp(cut).resize({ width: Math.round(size.width * scale), kernel: 'cubic' }).grayscale().normalise().blur(blur * scale).extend({ top: 30, bottom: 30, left: 30, right: 30, background: '#fff' }).png().toBuffer();
      await worker.setParameters({ tessedit_pageseg_mode: '7' as PSM, tessedit_char_whitelist: '0123456789' });
      read.push((await worker.recognize(big)).data.text.replace(/\D/g, ''));
    }
  }
  await worker.setParameters({ tessedit_char_whitelist: '' });
  return read.filter((r) => r.length >= 9);
}

export async function readBankPhoto(photo: Buffer, onText?: (text: string, label: string) => void): Promise<ScannedBank> {
  const started = Date.now();
  const worker = await createWorker('eng', 1, { langPath, cacheMethod: 'none', errorHandler: () => {} });
  const outOfTime = () => Date.now() - started > TIME_LIMIT_MS;
  const read = async (look: Look, psm: string, turn: number): Promise<string> => {
    await worker.setParameters({ tessedit_pageseg_mode: psm as PSM, preserve_interword_spaces: '1' });
    const { data } = await worker.recognize(await prepare(photo, look, turn));
    onText?.(data.text, `${look} / layout ${psm} / turned ${turn}`);
    return data.text;
  };
  // A bank name or an IFSC means the page is the right way up; a sideways or upside-down photo only gives stray digits.
  const upright = (text: string) => { const r = analyseBankReadings([text]); return !!r.ifsc || !!r.bankName; };
  try {
    let turn = 0;
    const texts = [await read('clean', '3', 0)];
    if (!upright(texts[0]!)) {
      for (const t of [90, 270, 180]) {
        if (outOfTime()) break;
        const text = await read('clean', '3', t);
        if (upright(text)) { turn = t; texts.splice(0, texts.length, text); break; }
      }
    }
    let zoomed: string[] = [];
    let result = analyseBankReadings(texts);
    for (const [look, psm] of PASSES.slice(1)) {
      // At least two readings before trusting a number, so one misread digit is less likely to win.
      if ((texts.length >= 2 && sure(result)) || outOfTime()) break;
      try {
        texts.push(await read(look, psm, turn));
        result = analyseBankReadings(texts);
      } catch {
        // One way of cleaning failing must not lose what the others read.
      }
    }
    // Small or dot-matrix print (a passbook page): read the parts of the photo one by one, enlarged.
    if (!sure(result)) {
      for (const [left, top, offset] of TILES.flatMap(([l, t]) => [[l, t, 14], [l, t, 8]] as const)) {
        if (outOfTime() || sure(result)) break;
        try {
          await worker.setParameters({ tessedit_pageseg_mode: '6' as PSM, user_defined_dpi: '300' });
          const { data } = await worker.recognize(await dots(await part(photo, turn, left, top), 1.2, offset), {}, { blocks: true });
          onText?.(data.text, `part ${left},${top}`);
          texts.push(data.text);
          result = analyseBankReadings(texts, zoomed);
          // The account line was found: cut out just the number and read it again, digits only.
          const line = (data.blocks ?? []).flatMap((b) => b.paragraphs.flatMap((p) => p.lines)).find((l) => /ACCOUNT|A\/C/i.test(l.text));
          const word = line?.words.filter((w) => (w.text.match(/[\d§$]/g)?.length ?? 0) >= 7).sort((a, b) => b.text.length - a.text.length)[0];
          if (word && !zoomed.length) {
            zoomed = await zoom(worker, await part(photo, turn, left, top), word.bbox);
            onText?.(zoomed.join(' '), 'zoomed account number');
            result = analyseBankReadings(texts, zoomed);
          }
        } catch {
          // A part that cannot be read is skipped.
        }
      }
    }
    return result;
  } finally {
    await worker.terminate();
  }
}
