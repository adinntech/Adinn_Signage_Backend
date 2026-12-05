import { isRenderCategory } from './recceReview.model';
import type { MediaItem } from './recceReview.common';
import { boardLabel, presentItem } from './recceReview.versions';

/**
 * The shop's boards, each with EVERYTHING of that board inside it (2026-11-27):
 *
 *   board  GSB-01  { size, quantity, sided, installationType, answers (the site questions),
 *                    photos[]    the site photos of this board,
 *                    drawing2d   the 2D drawing picture,
 *                    view3d      the 3D preview picture }
 *
 * Nothing is copied. The shop's one document (RecceSubmission) still holds `mediaItems[]` (the boards) and `photos[]` (every picture, each
 * with the board's key in `mediaKey`); this only reads them together, so the apps get one nested object per board and never have to match
 * photos to boards themselves. A newer picture of the same kind wins: the live (draft or submitted) one is shown, older ones are history.
 */
type PresentedPhoto = { id: string; category: string; mediaKey: string; unitKey?: string | null; state: string; order: number };

/**
 * `units[]` (2026-12-05): quantity 2 = two entries, each with its OWN size, installation, answers, photos, 2D drawing and 3D view. A photo
 * belongs to the unit whose key it carries; a photo with no (or an unknown) unitKey, sent by an older phone, belongs to the board's FIRST unit.
 * A board the phone never split into units is ONE unit made of the board's own size. The board-level `photos` / `drawing2d` / `view3d` stay
 * exactly as before (every unit together), so existing screens keep working.
 */
export function nestBoards<P extends PresentedPhoto>(items: MediaItem[], photos: P[]) {
  const live = photos.filter((p) => p.state === 'DRAFT' || p.state === 'SUBMITTED');
  const boards = items.map((i) => {
    const mine = live.filter((p) => p.mediaKey === i.key);
    const sitePhotos = mine.filter((p) => !isRenderCategory(p.category));
    const render = (cat: string, from = mine) => from.filter((p) => p.category === cat).at(-1) ?? null;
    const src = i.units?.length ? i.units : [{ key: '', unitNo: 1, width: i.width, height: i.height, unit: i.unit, installationType: i.installationType, answers: null, notes: i.notes }];
    const known = new Set(src.map((u) => u.key).filter(Boolean));
    const units = src.map((u, n) => {
      const own = mine.filter((p) => (p.unitKey && known.has(p.unitKey) ? p.unitKey === u.key : n === 0));
      const ph = own.filter((p) => !isRenderCategory(p.category));
      return {
        key: u.key || null, unitNo: u.unitNo ?? n + 1, label: `${boardLabel(i)} · Unit ${u.unitNo ?? n + 1}`,
        width: u.width ?? null, height: u.height ?? null, unit: u.unit ?? i.unit ?? 'FT', installationType: u.installationType ?? null, notes: u.notes ?? '',
        answers: (u.answers ?? []).map((a) => ({ key: a.key ?? '', question: a.question ?? '', answer: a.answer ?? '' })),
        photos: ph, photoCount: ph.length, drawing2d: render('DRAWING_2D', own), view3d: render('VIEW_3D', own),
      };
    });
    return { ...presentItem(i), photos: sitePhotos, photoCount: sitePhotos.length, drawing2d: render('DRAWING_2D'), view3d: render('VIEW_3D'), units };
  });
  const keys = new Set(items.map((i) => i.key));
  return { boards, shopPhotos: live.filter((p) => !p.mediaKey || !keys.has(p.mediaKey)) };
}
