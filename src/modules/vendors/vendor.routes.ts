import { Router } from 'express';
import multer from 'multer';
import { authenticate, requireAnyPermission, requirePermission } from '../../common/auth.middleware';
import { AppError } from '../../common/errors';
import { asyncHandler, ok } from '../../common/http';
import { actorOf, objectId } from '../../common/query';
import { receive } from '../files/file.controller';
import { z } from 'zod';
import { lookupZohoVendor, zohoDetailsOfVendor, zohoVendorDetails } from '../zoho/zoho.service';
import { exportZohoVendors, listZohoVendors, zohoExportQuery, zohoVendorListQuery, startZohoCitySync, zohoVendorCities, zohoVendorStatus } from '../zoho/zoho.vendors';
import { exportVendors, importVendors, vendorTemplate } from './vendor.excel';
import { discardRegistrationDraft, registrationDraftBody, registrationMailBody, registrationMailDraft, saveRegistrationDraft, sendRegistrationMail } from './vendor.mail.service';
import * as svc from './vendor.service';
import { bankBody } from '../../common/validators/bank';
import { saveVendorBank } from './vendorBank.service';
import { lookupPincode, pincodeParam } from './pincode.service';
import { addVendorSkill, changeRateApprovalStatus, listVendorSkills, priceHistoryOfZohoVendor, setZohoVendorPrice } from './vendorPrice.service';
import { companyRates } from './vendorRateApproval.service';
import { createRateReport, rateReportBody } from './vendorRateReport.service';
import { contentDisposition } from '../files/storage';
import { createUser, listVendorLogins } from '../users/user.service';
import { createUserSchema } from '../users/user.validators';
import { backfillVendorLogins, ensureVendorLogin, resetVendorLoginMpin } from '../users/vendorLogin.service';

const upload = multer({
  storage: multer.memoryStorage(),
  defParamCharset: 'utf8',
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => (/\.(xlsx|csv)$/i.test(file.originalname) ? cb(null, true) : cb(AppError.badRequest('Only .xlsx or .csv files are allowed'))),
}).single('file');

const read = [authenticate, requireAnyPermission('vendors:manage', 'finance:manage')];
const write = [authenticate, requirePermission('vendors:manage')];
const sheet = (res: import('express').Response, buffer: Buffer, name: string) => {
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
  res.setHeader('Cache-Control', 'no-store');
  res.send(buffer);
};

export const vendorRouter = Router();
vendorRouter.get('/', ...read, asyncHandler(async (req, res) => { const r = await svc.listVendors(svc.vendorListQuery.parse(req.query)); ok(res, r.items, { ...r.meta, summary: r.summary }); }));
vendorRouter.get('/gst/:gstin', ...read, asyncHandler(async (req, res) => ok(res, await svc.verifyGstin(String(req.params.gstin)))));
vendorRouter.get('/pincode/:pin', ...read, asyncHandler(async (req, res) => ok(res, await lookupPincode(pincodeParam.parse(req.params).pin))));
vendorRouter.get('/types', ...read, asyncHandler(async (_req, res) => ok(res, await svc.listVendorTypes())));
vendorRouter.post('/types', ...write, asyncHandler(async (req, res) => ok(res, await svc.addVendorType(svc.vendorTypeBody.parse(req.body), actorOf(req)), undefined, 201)));
vendorRouter.get('/skills', ...read, asyncHandler(async (_req, res) => ok(res, await listVendorSkills())));
vendorRouter.post('/skills', ...write, asyncHandler(async (req, res) => ok(res, await addVendorSkill(svc.skillBody.parse(req.body), actorOf(req)), undefined, 201)));
// The company rates the Super Admin set (Admin > Cost Rates): shown in the Add cost box; a cost above them needs approval.
// A person can only reject (after a reply was read); approval comes from the approver's reply.
const decisionBody = z.object({ decision: z.literal('NOT_APPROVED'), reason: z.string().trim().max(200).optional() });
vendorRouter.put('/rate-approvals/:requestId/decision', ...write, asyncHandler(async (req, res) => ok(res, await changeRateApprovalStatus(z.string().regex(/^(ADN-Signage-vap|Adn-Signage-VenRate)-\d{7,}$/).parse(req.params.requestId), decisionBody.parse(req.body).decision, actorOf(req), decisionBody.parse(req.body).reason))));
vendorRouter.get('/company-rates', ...read, asyncHandler(async (_req, res) => ok(res, await companyRates())));
vendorRouter.get('/active', ...read, asyncHandler(async (_req, res) => ok(res, await svc.activeVendors())));
vendorRouter.get('/template', ...read, asyncHandler(async (_req, res) => sheet(res, await vendorTemplate(), 'vendor-template.xlsx')));
const download = (res: import('express').Response, f: { buffer: Buffer; contentType: string; ext: string }, name: string) => {
  res.setHeader('Content-Type', f.contentType);
  res.setHeader('Content-Disposition', `attachment; filename="${name}-${new Date().toISOString().slice(0, 10)}.${f.ext}"`);
  res.setHeader('Cache-Control', 'no-store');
  res.send(f.buffer);
};
// ?format=xlsx|csv plus the screen's own filters (q, status, type, district): the file holds every matching row, not just one page.
vendorRouter.get('/export', ...read, asyncHandler(async (req, res) => download(res, await exportVendors(svc.vendorExportQuery.parse(req.query)), 'registered-vendors')));
vendorRouter.post('/import', ...write, upload, asyncHandler(async (req, res) => {
  if (!req.file) throw AppError.badRequest('Attach a file in the "file" field');
  ok(res, await importVendors(req.file, req.query.commit === 'true', actorOf(req)));
}));
vendorRouter.post('/', ...write, asyncHandler(async (req, res) => ok(res, await svc.createVendor(svc.vendorBody.parse(req.body), actorOf(req)), undefined, 201)));
// Zoho vendors: read live from Zoho Books (only vendors that got a cost are stored). Not registered vendors; "Register" is a separate step.
vendorRouter.get('/zoho-directory/cities', ...read, asyncHandler(async (_req, res) => ok(res, await zohoVendorCities())));
vendorRouter.post('/zoho-directory/cities/sync', ...read, asyncHandler(async (_req, res) => ok(res, startZohoCitySync())));
vendorRouter.get('/zoho-directory',...read, asyncHandler(async (req, res) => { const r = await listZohoVendors(zohoVendorListQuery.parse(req.query)); ok(res, r.items, r.meta); }));
vendorRouter.get('/zoho-directory/export', ...read, asyncHandler(async (req, res) => download(res, await exportZohoVendors(zohoExportQuery.parse(req.query)), 'zoho-vendors')));
vendorRouter.get('/zoho-directory/status', ...read, asyncHandler(async (req, res) => ok(res, await zohoVendorStatus(req.query.signageOnly === 'true' || req.query.signageOnly === 'false' ? req.query.signageOnly : undefined, req.query.count === 'true'))));
// Vendor price management: price per shop of one Zoho vendor (typed in the list).
const zohoContactParam = z.object({ contactId: z.string().regex(/^\d{10,25}$/, 'Invalid Zoho contact id') });
vendorRouter.put('/zoho-directory/:contactId/price', ...write, asyncHandler(async (req, res) => ok(res, await setZohoVendorPrice(zohoContactParam.parse(req.params).contactId, svc.priceBody.parse(req.body), actorOf(req)))));
// Account details of a vendor with a cost (same fields as the in-house people).
vendorRouter.put('/zoho-directory/:contactId/bank', ...write, asyncHandler(async (req, res) => ok(res, await saveVendorBank(zohoContactParam.parse(req.params).contactId, bankBody.parse(req.body), actorOf(req)))));
vendorRouter.get('/zoho-directory/:contactId/price-history', ...read, asyncHandler(async (req, res) => ok(res, await priceHistoryOfZohoVendor(zohoContactParam.parse(req.params).contactId))));
// The rate report PDF (cost history, approvals and, from a project, the route). A copy is kept in storage; the costs are only read.
vendorRouter.post('/zoho-directory/:contactId/rate-report', ...write, asyncHandler(async (req, res) => {
  const file = await createRateReport(zohoContactParam.parse(req.params).contactId, rateReportBody.parse(req.body ?? {}), actorOf(req));
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', contentDisposition('attachment', file.fileName));
  res.setHeader('Cache-Control', 'private, no-store');
  res.send(file.buffer);
}));
vendorRouter.get('/zoho-directory/:contactId/details', ...write, asyncHandler(async (req, res) => ok(res, await zohoVendorDetails(z.object({ contactId: z.string().regex(/^\d{10,25}$/, 'Invalid Zoho contact id') }).parse(req.params).contactId))));
// Fill the registration form from a Zoho Books vendor number (e.g. 12543). Must stay above '/:id'.
vendorRouter.get('/zoho/:vendorNo', ...write, asyncHandler(async (req, res) => ok(res, await lookupZohoVendor(svc.zohoVendorNoParam.parse(req.params).vendorNo))));
vendorRouter.post('/:id/kyc-files', ...write, receive, asyncHandler(async (req, res) => {
  const files = ((req.files as Express.Multer.File[] | undefined) ?? []).map((f) => ({ originalname: f.originalname, mimetype: f.mimetype, size: f.size, buffer: f.buffer }));
  ok(res, await svc.addKycFiles(objectId.parse(req.params.id), svc.kycFileBody.parse(req.body).docType, files, actorOf(req)), undefined, 201);
}));
// Checks every active vendor and creates the missing default mobile logins. { apply: false } (default) only reports.
vendorRouter.post('/logins/backfill', ...write, asyncHandler(async (req, res) => ok(res, await backfillVendorLogins(req.body?.apply === true, actorOf(req)))));
vendorRouter.get('/:id/registration-mail', ...write, asyncHandler(async (req, res) => ok(res, await registrationMailDraft(objectId.parse(req.params.id)))));
vendorRouter.post('/:id/registration-mail', ...write, asyncHandler(async (req, res) => ok(res, await sendRegistrationMail(objectId.parse(req.params.id), registrationMailBody.parse(req.body), actorOf(req)), undefined, 201)));
vendorRouter.put('/:id/registration-mail/draft', ...write, asyncHandler(async (req, res) => ok(res, await saveRegistrationDraft(objectId.parse(req.params.id), registrationDraftBody.parse(req.body), actorOf(req)))));
vendorRouter.delete('/:id/registration-mail/draft', ...write, asyncHandler(async (req, res) => ok(res, await discardRegistrationDraft(objectId.parse(req.params.id), actorOf(req)))));
vendorRouter.post('/:id/vendor-id', ...write, asyncHandler(async (req, res) => ok(res, await svc.setVendorId(objectId.parse(req.params.id), svc.vendorIdBody.parse(req.body), actorOf(req)))));
vendorRouter.delete('/:id/kyc-files/:fileId',...write, asyncHandler(async (req, res) => ok(res, await svc.removeKycFile(objectId.parse(req.params.id), objectId.parse(req.params.fileId), actorOf(req)))));
vendorRouter.get('/:id/kyc-files/:fileId/url', ...read, asyncHandler(async (req, res) => ok(res, await svc.kycFileUrl(objectId.parse(req.params.id), objectId.parse(req.params.fileId)))));
vendorRouter.get('/:id', ...read, asyncHandler(async (req, res) => ok(res, await svc.getVendor(objectId.parse(req.params.id)))));
vendorRouter.patch('/:id', ...write, asyncHandler(async (req, res) => ok(res, await svc.updateVendor(objectId.parse(req.params.id), svc.vendorPatch.parse(req.body), actorOf(req)))));
vendorRouter.put('/:id/kyc', ...write, asyncHandler(async (req, res) => ok(res, await svc.setKyc(objectId.parse(req.params.id), svc.kycBody.parse(req.body), actorOf(req)))));
vendorRouter.post('/:id/status', ...write, asyncHandler(async (req, res) => ok(res, await svc.setStatus(objectId.parse(req.params.id), svc.statusBody.parse(req.body), actorOf(req)))));
vendorRouter.delete('/:id', ...write, asyncHandler(async (req, res) => { await svc.deleteVendor(objectId.parse(req.params.id), actorOf(req)); ok(res, { deleted: true }); }));

// Logins of a vendor company (mobile app users). Created here so Operations can link them without the user-admin screen.
vendorRouter.get('/:id/zoho-details', ...write, asyncHandler(async (req, res) => ok(res, await zohoDetailsOfVendor(objectId.parse(req.params.id)))));
vendorRouter.get('/:id/logins', ...read, asyncHandler(async (req, res) => ok(res, await listVendorLogins(objectId.parse(req.params.id)))));
// Creates the default login (username from the name + vendor ID tail, MPIN = vendor ID tail) only when the vendor has none yet.
vendorRouter.post('/:id/logins/ensure', ...write, asyncHandler(async (req, res) => ok(res, await ensureVendorLogin(objectId.parse(req.params.id), actorOf(req)))));
// Recce Operations resets a vendor's MPIN to the default (last 4 digits of the vendor ID); the vendor must change it at next sign-in.
vendorRouter.post('/:id/logins/:userId/reset-mpin', ...write, asyncHandler(async (req, res) => ok(res, await resetVendorLoginMpin(objectId.parse(req.params.id), objectId.parse(req.params.userId), actorOf(req)))));
vendorRouter.post('/:id/logins', ...write, asyncHandler(async (req, res) => {
  const id = objectId.parse(req.params.id);
  await svc.getVendor(id);
  ok(res, await createUser(createUserSchema.parse({ ...req.body, role: 'VENDOR', vendorId: id }), actorOf(req)), undefined, 201);
}));
