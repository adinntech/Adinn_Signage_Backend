import { Router } from 'express';
import multer from 'multer';
import { authenticate, requireAnyPermission } from '../../common/auth.middleware';
import { AppError } from '../../common/errors';
import { asyncHandler, ok } from '../../common/http';
import { scanBankImage } from './bankScan.service';

const image = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => (/\.(jpe?g|png|webp|bmp|pdf|xlsx|xls)$/i.test(file.originalname) ? cb(null, true) : cb(AppError.badRequest('Upload a photo (JPG, PNG), a PDF or an Excel (.xlsx) file'))),
}).single('file');

export const bankScanRouter = Router();
/** Reads a cheque / passbook photo, PDF or Excel form. The file is read in memory on this server and not stored; nothing is saved. */
bankScanRouter.post('/bank-scan', authenticate, requireAnyPermission('vendors:manage', 'finance:manage', 'verification:manage'), image, asyncHandler(async (req, res) => {
  if (!req.file) throw AppError.badRequest('Attach a file in the "file" field');
  ok(res, await scanBankImage(req.file.buffer));
}));
