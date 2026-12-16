// Reads places out of written text. Pure: no map or network call. Used when shops are extracted from a client sheet, so a row that
// only has a written address (or a district typed the old way or with a spelling mistake) still gets its pincode, district and town.
// Ported from the Recce_Developed prototype (services/places.ts and services/extract.ts) and made tolerant of spelling mistakes.

/** [official name, other names the same district is known by]. */
const DISTRICTS: [string, string[]][] = [
  ['Ariyalur', []],
  ['Chengalpattu', ['chengalpet', 'chengleput']],
  ['Chennai', ['madras']],
  ['Coimbatore', ['kovai']],
  ['Cuddalore', ['kadalur']],
  ['Dharmapuri', []],
  ['Dindigul', []],
  ['Erode', []],
  ['Kallakurichi', []],
  ['Kancheepuram', ['kanchipuram', 'kanchi', 'conjeevaram']],
  ['Kanyakumari', ['kanniyakumari', 'cape comorin']],
  ['Karur', []],
  ['Krishnagiri', []],
  ['Madurai', []],
  ['Mayiladuthurai', ['mayavaram']],
  ['Nagapattinam', []],
  ['Namakkal', []],
  ['Nilgiris', ['the nilgiris', 'ooty', 'udhagamandalam']],
  ['Perambalur', []],
  ['Pudukkottai', ['pudukottai']],
  ['Ramanathapuram', ['ramnad']],
  ['Ranipet', []],
  ['Salem', []],
  ['Sivaganga', ['sivagangai']],
  ['Tenkasi', []],
  ['Thanjavur', ['tanjore']],
  ['Theni', []],
  ['Thoothukudi', ['tuticorin', 'thoothukkudi']],
  ['Tiruchirappalli', ['trichy', 'tiruchirapalli', 'tiruchy', 'thiruchirappalli', 'tiruchi', 'trichinopoly']],
  ['Tirunelveli', ['nellai', 'thirunelveli', 'tinnevelly']],
  ['Tirupathur', ['tirupattur']],
  ['Tiruppur', ['tirupur']],
  ['Tiruvallur', ['thiruvallur']],
  ['Tiruvannamalai', ['thiruvannamalai']],
  ['Tiruvarur', ['thiruvarur']],
  ['Vellore', []],
  ['Viluppuram', ['villupuram']],
  ['Virudhunagar', ['virudunagar']],
  ['Puducherry', ['pondicherry', 'pondy']],
  ['Karaikal', []],
];

const letters = (s: string) => s.toLowerCase().replace(/[^a-z]/g, '');

/** Tamil place names have many English spellings (Thovarankurichi / Tovarankurichi, Tirupur / Tiruppur): this key is the same for all of them. */
function placeKey(s: string) {
  return letters(s)
    .replace(/h/g, '')
    .replace(/y$/g, 'i')
    .replace(/ee|ie/g, 'i')
    .replace(/oo/g, 'u')
    .replace(/(.)\1+/g, '$1');
}

/** Edit distance where swapping two neighbouring letters counts as one mistake ("Maduari" -> "Madurai"). */
function distance(a: string, b: string) {
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array<number>(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0]![j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      let v = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, d[i - 2]![j - 2]! + 1);
      d[i]![j] = v;
    }
  }
  return d[a.length]![b.length]!;
}

const title = (s: string) => s.toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase());

/** One way to write a district: its official name or another name it is known by. */
interface Entry { name: string; spelling: string; letters: string; key: string }
const ENTRIES: Entry[] = DISTRICTS.flatMap(([name, aliases]) => [name, ...aliases].map((a) => ({ name, spelling: title(a), letters: letters(a), key: placeKey(a) })));

/**
 * Does the written `raw` (letters only) read as this district? 0 = same name (any known spelling), 1 or 2 = that many letters wrong.
 * A few letters of difference are forgiven only in longer words, so "Salem" is never mistaken for another word.
 */
function closeness(raw: string, key: string, e: Entry): number | null {
  if (raw.length < 4 || key.length < 4) return null;
  if (key === e.key) return 0;
  if (raw.length < 6 || e.key.length < 5) return null;
  const limit = e.key.length >= 11 ? 2 : 1;
  if (Math.abs(key.length - e.key.length) > limit) return null;
  const d = distance(key, e.key);
  return d <= limit ? d : null;
}

/** Words after which a district name is really a street ("Madurai Road", "Tirupur Bus Stand"), not the place of the shop. */
const STREET_AFTER = /^(road|rd|street|st|main|bypass|bye|cross|salai|highway|bus|stand|junction)$/;

interface Span { entry: Entry; at: number; words: number }
/** The district named in a list of words. The last mention wins (an address ends with its district), and an exact name beats a near one. */
function findDistrict(words: string[], whole = false): Span | undefined {
  const hits: (Span & { dist: number; spellDist: number; street: boolean })[] = [];
  for (let i = 0; i < words.length; i++) {
    for (let n = 1; n <= 3 && i + n <= words.length; n++) {
      if (whole && (i !== 0 || n !== words.length)) continue;
      const raw = words.slice(i, i + n).join('');
      const key = placeKey(raw);
      for (const entry of ENTRIES) {
        const dist = closeness(raw, key, entry);
        if (dist !== null) hits.push({ entry, at: i, words: n, dist, spellDist: distance(raw, entry.letters), street: STREET_AFTER.test(words[i + n] ?? '') });
      }
    }
  }
  const exact = hits.filter((h) => h.dist === 0);
  const pool = exact.length ? exact : hits;
  const open = pool.filter((h) => !h.street);
  // The spelling closest to what was written is the one to show (Thirupur -> Tirupur, TRICHJY -> Trichy).
  const use = (open.length ? open : pool).sort((a, b) => a.dist - b.dist || b.at - a.at || b.words - a.words || a.spellDist - b.spellDist);
  const top = use[0];
  if (!top) return undefined;
  // Two different districts equally close to the same words (Tiruvarur / Tiruvallur) is a guess: leave it to a person.
  if (use.some((h) => h.at === top.at && h.dist === top.dist && h.entry.name !== top.entry.name)) return undefined;
  return { entry: top.entry, at: top.at, words: top.words };
}

const wordsOf = (text: string) => text.toLowerCase().match(/[a-z]+/g) ?? [];

/** The district a written address (or any text) names, in the spelling closest to what was written ("Tirupur", "Trichy", "Perambalur"). */
export const districtIn = (text: string): string | undefined => findDistrict(wordsOf(text))?.entry.spelling;

export interface DistrictReading {
  /** The closest known way to write it: "Trichy", "Tiruppur", "Perambalur". */
  spelling: string;
  /** The official name, the same for every way of writing one district ("Tiruchirappalli"). */
  official: string;
  /** The cell already is a known way to write it (any case): it is left exactly as typed. */
  exact: boolean;
}
const readCache = new Map<string, DistrictReading | null>();
/**
 * What a District cell says: "Trichy", "TRICHJY", "Thirupur", "Madhurai" ... Undefined when the cell is not one district ("Madurai Road",
 * "Madurai / Theni", a place we do not know), so such a value is kept as typed.
 */
export function readDistrict(value: string): DistrictReading | undefined {
  const hit = readCache.get(value);
  if (hit !== undefined) return hit ?? undefined;
  const words = wordsOf(value).filter((w) => !/^(district|dist|dt|old|new)$/.test(w));
  // The whole cell must be that one place.
  const span = words.length && words.length <= 3 ? findDistrict(words, true) : undefined;
  const found = span ? { spelling: span.entry.spelling, official: span.entry.name, exact: letters(value) === span.entry.letters } : null;
  readCache.set(value, found);
  return found ?? undefined;
}

/** Indian pincode written in a text, "638301" or "638 301" (the last one when there are several). */
export function pincodeIn(text: string): string | undefined {
  const all = [...text.matchAll(/(?<!\d)([1-9]\d{2})\s?(\d{3})(?!\d)/g)].map((m) => `${m[1]}${m[2]}`);
  return all.at(-1);
}

/** True when a cell holds a whole written address (door number, street, town, pincode) and not a short area name. */
export function looksLikeAddress(text: string): boolean {
  const t = text.trim();
  if (t.length < 20 || !/[a-z]{3}/i.test(t)) return false;
  const breaks = (t.match(/[,;\n]/g) ?? []).length;
  const street = /\b(road|rd|street|st|salai|nagar|colony|main|bazaar|bazar|bus\s*stand|opp|near|complex|plot|door|no)\b/i.test(t);
  const door = /^\s*(no\.?\s*)?\d/.test(t) || /\d+\s*\/\s*\w+/.test(t);
  return !!pincodeIn(t) || breaks >= 2 || (breaks >= 1 && (street || door));
}

const STATE_OR_COUNTRY = /^(tamil\s*nadu|tamilnadu|tn|india|kerala|karnataka|andhra\s*pradesh)$/i;
/** A part of an address that is a street, a landmark or a door number: never the town. */
const STREETISH = /\b(road|rd|street|st|salai|near|opp|opposite|bunk|by\s*-?\s*pass|bye\s*-?\s*pass|plot|door|d\.?\s*no|sf\.?\s*no|no|main|cross|lane|flat|floor)\b/i;
const BUILDING = /\b(complex|plaza|towers?|building|arcade|mall|market|centre|center|apartments?)\b/i;

/**
 * The town / area a written address ends in: "9, Rajalakshmi Complex Bhavani, near Bus Stand, Erode, Tamil Nadu 638301" -> "Bhavani".
 * Door numbers, streets, landmarks, the pincode, the state and the district are skipped. When nothing else is left the district is the area.
 */
export function townOf(address: string): string | undefined {
  const parts = address
    .replace(/(?<!\d)[1-9]\d{2}\s?\d{3}(?!\d)/g, '')
    .split(/[,;\n]/)
    .map((p) => p.replace(/\((tk|po|dt|post)\)|\b(taluk|tk|dt|dist|district|post|village)\b\.?/gi, '').replace(/^[-–—\s.]+|[-–—\s.]+$/g, '').trim())
    .filter((p) => /[a-z]{3,}/i.test(p) && !STATE_OR_COUNTRY.test(p) && !STREETISH.test(p));
  let fallback: string | undefined;
  const candidates: string[] = [];
  for (const p of parts) {
    const span = findDistrict(wordsOf(p));
    if (!span) { candidates.push(p); continue; }
    // "RAMNAGAR COIMBATORE" and "MADATHU KULAM - TIRUPUR": the town is what stands before the district.
    let k = -1;
    const rest = p.replace(/[A-Za-z]+/g, (w) => { k++; return k >= span.at && k < span.at + span.words ? '' : w; }).replace(/^[-–—\s.]+|[-–—\s.]+$/g, '').trim();
    if (/[a-z]{3,}/i.test(rest)) candidates.push(rest);
    else fallback = span.entry.spelling;
  }
  const last = candidates.at(-1);
  if (!last) return fallback;
  const afterBuilding = BUILDING.test(last) ? last.split(BUILDING).at(-1)!.replace(/^[-–—\s.]+|[-–—\s.]+$/g, '').trim() : '';
  return title(/[a-z]{3,}/i.test(afterBuilding) ? afterBuilding : last);
}
