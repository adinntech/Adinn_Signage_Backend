// Shows what the reading agent sees in one cheque / passbook photo, on this PC only (nothing is saved or sent).
// Usage: npx tsx scripts/scan-cheque.ts <photo>
import { readFileSync } from 'node:fs';
import { readBankPhoto } from '../src/modules/bank/bankAgent';

const file = process.argv[2];
if (!file) throw new Error('Give the photo path: npx tsx scripts/scan-cheque.ts <photo>');
void readBankPhoto(readFileSync(file), (text, label) => console.log(`\n----- ${label} -----\n${text.trim()}`)).then((r) => console.log('\nRESULT', r));
