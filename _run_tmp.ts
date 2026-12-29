import { readFileSync } from 'node:fs';
import { readBankDocument } from './src/modules/bank/bankDocument';
void (async () => {
  for (const f of process.argv.slice(2)) { const t = Date.now(); console.log(await readBankDocument(readFileSync(f)), `${Math.round((Date.now() - t) / 1000)}s`); }
})();
