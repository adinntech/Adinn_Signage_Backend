/**
 * What each bank's numbers look like. `digits` = usual account number lengths (savings / current). They are a preference used to
 * pick the right number and to warn, never a reason to refuse: old and special accounts can differ.
 */
export interface BankRule { code: string; name: string; digits: number[]; match: RegExp }

const rule = (code: string, name: string, digits: number[], match: RegExp): BankRule => ({ code, name, digits, match });

// Order matters for name matching: the longer name first ("Union Bank of India" before "Bank of India").
export const BANK_RULES: BankRule[] = [
  rule('SBIN', 'State Bank of India', [11], /STATE\s*BANK\s*OF\s*INDIA/),
  rule('UBIN', 'Union Bank of India', [15], /UNION\s*BANK/),
  rule('CBIN', 'Central Bank of India', [10], /CENTRAL\s*BANK/),
  rule('IOBA', 'Indian Overseas Bank', [15], /INDIAN\s*OVERSEAS/),
  rule('IDIB', 'Indian Bank', [9, 10, 11], /\bINDIAN\s*BANK/),
  rule('MAHB', 'Bank of Maharashtra', [11], /BANK\s*OF\s*MAHARASHTRA/),
  rule('BARB', 'Bank of Baroda', [14], /BANK\s*OF\s*BARODA/),
  rule('BKID', 'Bank of India', [15], /BANK\s*OF\s*INDIA/),
  rule('HDFC', 'HDFC Bank', [13, 14], /HDFC/),
  rule('ICIC', 'ICICI Bank', [12], /ICICI/),
  rule('UTIB', 'Axis Bank', [15], /AXIS\s*BANK/),
  rule('KKBK', 'Kotak Mahindra Bank', [10, 14], /KOTAK/),
  rule('CNRB', 'Canara Bank', [12, 13, 14], /CANARA/),
  rule('PUNB', 'Punjab National Bank', [16], /PUNJAB\s*NATIONAL/),
  rule('TMBL', 'Tamilnad Mercantile Bank', [15], /TAMILNAD\s*MERCANTILE/),
  rule('KVBL', 'Karur Vysya Bank', [16], /KARUR\s*VYSYA/),
  rule('CIUB', 'City Union Bank', [15], /CITY\s*UNION/),
  rule('FDRL', 'Federal Bank', [14], /FEDERAL\s*BANK/),
  rule('SIBL', 'South Indian Bank', [16], /SOUTH\s*INDIAN\s*BANK/),
  rule('INDB', 'IndusInd Bank', [12, 13], /INDUSIND/),
  rule('YESB', 'Yes Bank', [15], /YES\s*BANK/),
  rule('IDFB', 'IDFC First Bank', [10, 11], /IDFC/),
  rule('IBKL', 'IDBI Bank', [15, 16], /IDBI/),
  rule('UCBA', 'UCO Bank', [14], /UCO\s*BANK/),
  rule('PSIB', 'Punjab & Sind Bank', [14], /PUNJAB\s*(&|AND)\s*SIND/),
  rule('KARB', 'Karnataka Bank', [16], /KARNATAKA\s*BANK/),
  rule('DCBL', 'DCB Bank', [14], /\bDCB\b/),
  rule('RATN', 'RBL Bank', [12], /\bRBL\b/),
  rule('IPOS', 'India Post Payments Bank', [12], /POST\s*PAYMENTS/),
  rule('AIRP', 'Airtel Payments Bank', [10], /AIRTEL/),
];
export const ruleOfCode = (code: string) => BANK_RULES.find((r) => r.code === code);
