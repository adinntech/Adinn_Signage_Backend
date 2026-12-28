/**
 * Picks the account details out of OCR text of a cancelled cheque or passbook. Several readings of the same photo can be given:
 * every possible value gets a score (where it was printed, whether it fits the bank, how many readings agree) and the clear
 * winner is returned. A tie means "not sure" and is left for the person.
 */
import { BANK_RULES, ruleOfCode, type BankRule } from './bankRules';

export interface ScannedBank { accountHolderName?: string; accountNumber?: string; ifsc?: string; bankName?: string; notes?: string[] }

type Scores = Map<string, number>;
const add = (m: Scores, k: string, n: number) => m.set(k, (m.get(k) ?? 0) + n);
/** The single best value; undefined when two share the top score. */
function winner(m: Scores): string | undefined {
  const [a, b] = [...m].sort((x, y) => y[1] - x[1]);
  return a && (!b || a[1] > b[1]) ? a[0] : undefined;
}
const linesOf = (text: string) => text.toUpperCase().split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

/* --- IFSC: 4 letters, a zero, 6 letters or digits --- */
const TO_LETTER: Record<string, string> = { '0': 'O', '1': 'I', '5': 'S', '8': 'B', '6': 'G', '2': 'Z', '|': 'I' };
const TO_DIGIT: Record<string, string> = { O: '0', Q: '0', D: '0', I: '1', L: '1', '|': '1', S: '5', B: '8', Z: '2', G: '6', '§': '5', $: '5' };
/** Extra look-alikes of dot-matrix digits, safe only inside the branch part of an IFSC. */
const BRANCH_DIGIT: Record<string, string> = { ...TO_DIGIT, H: '8', E: '8', '%': '8', '&': '8' };
const letters = (s: string) => s.replace(/./g, (c) => TO_LETTER[c] ?? c);
const digits = (s: string) => s.replace(/./g, (c) => TO_DIGIT[c] ?? c);
const IFSC_LABEL = /[I1L|]\s*F\s*S\s*C?(\s*CODE)?|IFS\b/;
const oneOff = (a: string, b: string) => [...a].filter((c, i) => c !== b[i]).length === 1;

/** `clean`: every character of the branch part was read as printed, nothing had to be repaired. */
type IfscReading = { code: string; branch: string; score: number; clean: boolean };

function ifscCandidates(lines: string[], named: BankRule | undefined, into: IfscReading[]) {
  const best = new Map<string, IfscReading>(); // one vote per value per reading
  for (const line of lines) {
    const labelled = IFSC_LABEL.test(line);
    const body = labelled ? line.replace(IFSC_LABEL, ' ') : line;
    // On the IFSC line the code may be printed or read with gaps in it.
    const tokens = body.split(/[^A-Z0-9|$§%&]+/).filter(Boolean);
    const joined = labelled ? tokens.flatMap((t, i) => [t + (tokens[i + 1] ?? ''), t + (tokens[i + 1] ?? '') + (tokens[i + 2] ?? '')]) : [];
    for (const raw of [...tokens, ...joined]) {
      // The single zero is sometimes read twice ("0O").
      // Only when what is left is a plain number branch: with a letter inside, the extra zero could be anywhere.
      const t = raw.length === 12 && /^.{4}(0O|O0|00)[0-9OSBIZ]{6}$/.test(raw) ? raw.slice(0, 5) + raw.slice(6) : raw;
      if (t.length !== 11 || !/[0OQD]/.test(t[4]!)) continue;
      let code = letters(t.slice(0, 4));
      let branch = t.slice(5);
      if (!/^[A-Z]{4}$/.test(code)) continue;
      // Branch codes are almost always numbers: when nearly all six look like digits, read them as digits.
      const asDigits = branch.replace(/./g, (c) => BRANCH_DIGIT[c] ?? c);
      if ((asDigits.match(/\d/g)?.length ?? 0) >= 5 && (/\d/.test(t.slice(4)) || labelled)) branch = asDigits;
      if (!/^[A-Z0-9]{6}$/.test(branch) || !/\d/.test(t.slice(4))) continue;
      if (named && !ruleOfCode(code) && oneOff(code, named.code)) code = named.code;
      const known = ruleOfCode(code);
      if (!known && !labelled) continue;
      const score = (labelled ? 10 : 4) + (known ? 3 : 0) + (named && known === named ? 5 : 0);
      if (score > (best.get(code + branch)?.score ?? 0)) best.set(code + branch, { code, branch, score, clean: branch === t.slice(5) });
    }
  }
  into.push(...best.values());
}

/** The bank code with the most support, then its branch part character by character across every reading. */
function ifscWinner(all: IfscReading[]): { ifsc?: string; mixed: boolean; unsure?: boolean } {
  const codes: Scores = new Map();
  for (const r of all) add(codes, r.code, r.score);
  const code = winner(codes);
  if (!code) return { mixed: false };
  const mine = all.filter((r) => r.code === code);
  const chars = [0, 1, 2, 3, 4, 5].map((i) => {
    const votes: Scores = new Map();
    for (const r of mine) add(votes, r.branch[i]!, r.score);
    return winner(votes);
  });
  const mixed = new Set(mine.map((r) => r.branch)).size > 1;
  if (!chars.every(Boolean)) return { mixed, unsure: true };
  // A repaired code is trusted only when a second reading says exactly the same: a wrong IFSC is worse than an empty box.
  const same = mine.filter((r) => r.branch === chars.join(''));
  if (same.length < 2 && !same.some((r) => r.clean)) return { mixed, unsure: true };
  return { ifsc: `${code}0${chars.join('')}`, mixed };
}

/* --- account number: digits only --- */
const ACCOUNT_LABEL = /(\bA\s*[\/|IJ\\.]\s*C\b|\bAC\s*NO|ACCOUNT|ACCT|\bSB\s*N[O0]|\bCA\s*N[O0]|\bA[L1|I\/]?[CE]\s*N[O0]\b|खाता)/;
const NOT_ACCOUNT = /(TELEPHONE|FAX|MSME|UDYAM|MICR|CIF|CUST(OMER)?\s*(ID|NO)|PHONE|\bPH\b|MOBILE|\bMOB\b|\bTEL\b|AADHAA?R|\bPIN\b|GSTIN|\bPAN\b|HELPLINE|TOLL)/;

/** Digit runs of a line, with spaces / dashes inside a number removed. `loose` also repairs letters read in place of digits. */
function numbersIn(line: string, loose: boolean): string[] {
  const text = line.replace(/(\d)[ -](?=\d)/g, '$1');
  if (!loose) return text.match(/(?<!\d)\d{9,18}(?!\d)/g) ?? [];
  return (text.match(/(?<![A-Z0-9])[0-9OQDILSBZ|$§]{9,18}(?![A-Z0-9])/g) ?? [])
    .filter((t) => (t.match(/\d/g)?.length ?? 0) >= t.length * 0.7)
    .map(digits);
}

function accountCandidates(lines: string[], bank: BankRule | undefined, into: Scores) {
  const best: Scores = new Map(); // one vote per number per reading
  const put = (n: string, score: number) => best.set(n, Math.max(best.get(n) ?? 0, score + (bank?.digits.includes(n.length) ? 6 : 0)));
  lines.forEach((line, i) => {
    if (ACCOUNT_LABEL.test(line)) {
      [line, lines[i + 1] ?? '', lines[i + 2] ?? ''].forEach((l, k) => {
        if (!NOT_ACCOUNT.test(l) && !IFSC_LABEL.test(l)) for (const n of numbersIn(l, true)) put(n, 10 - k * 2);
      });
    }
    if (NOT_ACCOUNT.test(line) || IFSC_LABEL.test(line)) return;
    // Unlabelled: a long number, or one of this bank's lengths. A short one is usually the MICR code or a phone number.
    for (const n of numbersIn(line, false)) if (n.length >= 11 || bank?.digits.includes(n.length)) put(n, 1);
  });
  for (const [n, s] of best) add(into, n, s);
}

/* --- holder and bank name --- */
function holderCandidates(lines: string[], into: Scores) {
  const clean = (s: string) => s.replace(/[^A-Z .&]/g, ' ').replace(/\s+/g, ' ').trim();
  const signed = lines.some((l) => /SIGNAT|PROPRIET|PARTNER|DIRECTOR/.test(l));
  const patterns: [RegExp, number][] = [
    [/BENEFICIARY(?:'?S)?(?:\s*NAME)?\s*[:\-]?\s*(.+)$/, 12],
    [/(?:A\s*\/\s*C\s*HOLDER(?:'?S)?(?:\s*NAME)?|ACCOUNT\s*HOLDER(?:'?S)?(?:\s*NAME)?|ACCOUNT\s*NAME|CUSTOMER\s*NAME|^\s*NAME)\s*[:\-]?\s*(.+)$/, 10],
    [/^\s*((?:MR|MRS|MS|M\/S)[. ].+)$/, 6],
    // Passbook "Name i) MR X": dot-matrix, so one reading alone is not trusted (needs a second that agrees).
    [/NAME\b.*?\b(?:MR|MRS|MS)\b\.?\s+([A-Z][A-Z .]+)$/, 3],
    ...(signed ? ([[/^\s*FOR\s+([A-Z][A-Z .&]+)$/, 4]] as [RegExp, number][]) : []),
  ];
  for (const l of lines) {
    for (const [re, score] of patterns) {
      const v = clean(l.match(re)?.[1] ?? '');
      if (v.length >= 3 && !/\b(BANK|RTGS|NEFT)\b/.test(v)) { add(into, v.slice(0, 80), score); break; }
    }
  }
}

/** `zoomed`: digits-only readings of just the account number, cut out and enlarged. */
export function analyseBankReadings(texts: string[], zoomed: string[] = []): ScannedBank {
  const all = texts.map(linesOf);
  const whole = all.flat().join('\n');
  // The bank named on the paper (the heading is the biggest print, so it is read even when small text is not).
  const named = BANK_RULES.find((r) => r.match.test(whole));
  const ifscs: IfscReading[] = [];
  for (const lines of all) ifscCandidates(lines, named, ifscs);
  const { ifsc, mixed, unsure } = ifscWinner(ifscs);
  const bank = (ifsc ? ruleOfCode(ifsc.slice(0, 4)) : undefined) ?? named;
  const accounts: Scores = new Map();
  const holders: Scores = new Map();
  for (const lines of all) { accountCandidates(lines, bank, accounts); holderCandidates(lines, holders); }
  // A zoomed reading backs a number it equals, or one it matches except for a lost first digit.
  for (const [n] of accounts) add(accounts, n, 8 * zoomed.filter((z) => z === n || (z.length === n.length - 1 && n.endsWith(z))).length);
  const accountNumber = winner(accounts);
  const holder = [...holders].some(([, s]) => s > 3) ? winner(holders) : undefined;
  const otherBank = all.flat().map((l) => l.match(/([A-Z][A-Z &]*\bBANK\b(?: OF [A-Z]+)?)/)?.[1]?.trim()).find(Boolean);
  const bankName = bank?.name ?? otherBank;

  const notes: string[] = [];
  if (bank && accountNumber && !bank.digits.includes(accountNumber.length)) notes.push(`${bank.name} account numbers are usually ${bank.digits.join(' or ')} digits; this one has ${accountNumber.length}.`);
  if (ifsc && mixed) notes.push('The IFSC was not printed clearly: compare every digit of it with the photo.');
  if (accountNumber && zoomed.length && zoomed.filter((z) => z === accountNumber).length < zoomed.length / 2) notes.push('The account number was not printed clearly: compare every digit of it with the photo.');
  if (unsure) notes.push('The IFSC could not be read surely: type it from the document.');
  if (bank && !accountNumber) notes.push(`${bank.name} account numbers are usually ${bank.digits.join(' or ')} digits.`);
  return { ...(holder ? { accountHolderName: holder } : {}), ...(accountNumber ? { accountNumber } : {}), ...(ifsc ? { ifsc } : {}), ...(bankName ? { bankName } : {}), ...(notes.length ? { notes } : {}) };
}

export const parseBankText = (text: string) => analyseBankReadings([text]);
