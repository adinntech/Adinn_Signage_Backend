import { AppError } from '../../common/errors';
import { readBankDocument } from './bankDocument';
import type { ScannedBank } from './bankParser';

export async function scanBankImage(buffer: Buffer): Promise<ScannedBank> {
  try {
    return await readBankDocument(buffer);
  } catch (e) {
    if (e instanceof AppError) throw e;
    throw AppError.badRequest('This file could not be read. Try a clearer photo, or another copy of the file.');
  }
}
