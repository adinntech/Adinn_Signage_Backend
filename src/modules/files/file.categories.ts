import path from 'node:path';
import type { Permission } from '../roles/roles';

/**
 * What can be uploaded, who may upload it, and the folder it lands in.
 * The server builds every path from these rules; clients only send a category, never a path.
 *
 *   BD    -> Client_Details -> <client> -> <project code> -> excel / images / contact documents
 *   Recce -> <client> -> <project code> -> Images/Original | Images/Edited | Acknowledgement | Expenses
 */
export const FILE_CATEGORIES = [
  'BD_CLIENT_DETAILS',
  'RECCE_IMAGE_ORIGINAL',
  'RECCE_IMAGE_EDITED',
  'RECCE_ACKNOWLEDGEMENT',
  'RECCE_EXPENSE',
  'OPS_SURVEY_PROOF',
  // BD CRM (not tied to a project: stored per sales order, or once for the email template)
  'SALES_COMMENT_ATTACHMENT',
  'SALES_APPROVAL_PROOF',
  'SALES_RATE_CARD_PDF',
  'SALES_HANDOVER_DOCUMENT',
  'CODE_REQUEST_ATTACHMENT',
  'CODE_CONFIRMATION_EVIDENCE',
  'CONNECT_ATTACHMENT',
  'WORKSPACE_ATTACHMENT',
  'SALES_HANDOVER_VOICE_NOTE',
  'LEAD_REQUIREMENT_DOCUMENT',
  'LEAD_ONBOARDING_FORM',
  'CLIENT_GST_CERTIFICATE',
  'VENDOR_KYC_DOCUMENT',
  'TEMPLATE_COMPANY_PROFILE',
  'VENDOR_SHOP_IMAGE',
  'RECCE_SHOP_PHOTO',
  'RECCE_REVIEW_VOICE_NOTE',
  'RECCE_REPORT_PDF',
  'RECCE_SALES_CARD',
  'RECCE_BILL',
  'RECCE_BILL_VOICE_NOTE',
  'RECCE_CONTACT_VOICE_NOTE',
  'RECCE_RETURN_PROOF',
  'RECCE_RETURN_VOICE_NOTE',
  'RECCE_REFUSAL_PHOTO',
  'RECCE_REFUSAL_VOICE_NOTE',
  'RECCE_ODOMETER_PHOTO',
  'OPS_VENDOR_RATE_REPORT',
  'VENDOR_RATE_REPORT',
] as const;
export type FileCategory = (typeof FILE_CATEGORIES)[number];

export type FileKind = 'image' | 'video' | 'document' | 'sheet' | 'audio';

interface CategoryRule {
  folder: (client: string, project: string) => string;
  /** Permission needed to upload / delete. */
  write: Permission;
  /** Any one of these permissions may view files in the category. */
  read: readonly Permission[];
  /** Allowed file kinds. */
  kinds: readonly FileKind[];
  /** Stored private even when the bucket default (DO_SPACES_ACL) is public: read only through the API or a signed link. */
  private?: boolean;
  /**
   * Critical evidence: delete only hides the record, the stored object is kept (never overwritten or erased).
   * Standalone categories document intent only; their owning module enforces when a file may be erased.
   */
  evidence: boolean;
  /**
   * Stored against a sales order or template, never uploaded through the project files endpoint. No FileAsset row:
   * the file's metadata is kept inside the owning record (see storedFile.schema).
   */
  standalone?: boolean;
}

const DOCS = ['sheet', 'document', 'image'] as const;
const IMAGES = ['image'] as const;

export const CATEGORY_RULES: Record<FileCategory, CategoryRule> = {
  BD_CLIENT_DETAILS: { folder: (c, p) => `BD/Client_Details/${c}/${p}`, write: 'projects:write', read: ['projects:read'], kinds: DOCS, evidence: false },
  RECCE_IMAGE_ORIGINAL: { folder: (c, p) => `Recce/${c}/${p}/Images/Original`, write: 'field:execute', read: ['sites:read'], kinds: IMAGES, evidence: true },
  RECCE_IMAGE_EDITED: { folder: (c, p) => `Recce/${c}/${p}/Images/Edited`, write: 'field:execute', read: ['sites:read'], kinds: IMAGES, evidence: false },
  RECCE_ACKNOWLEDGEMENT: { folder: (c, p) => `Recce/${c}/${p}/Acknowledgement`, write: 'field:execute', read: ['sites:read'], kinds: ['image', 'document'], evidence: true },
  RECCE_EXPENSE: { folder: (c, p) => `Recce/${c}/${p}/Expenses`, write: 'field:execute', read: ['sites:read', 'finance:manage'], kinds: ['image', 'document'], evidence: true },
  OPS_SURVEY_PROOF: { folder: (c, p) => `Operations/${c}/${p}/Survey_Proof`, write: 'sites:write', read: ['sites:read'], kinds: DOCS, evidence: true },
  // `p` is the sales order number for these. Deleting a comment erases its files. Approval proof can be erased only
  // until approval is complete; rate card PDFs are never erased; a template PDF is kept once an email has used it.
  SALES_COMMENT_ATTACHMENT: { folder: (c, p) => `BD/Sales/${c}/${p}/Comments`, write: 'sales:write', read: ['sales:read'], kinds: DOCS, evidence: false, standalone: true },
  SALES_APPROVAL_PROOF: { folder: (c, p) => `BD/Sales/${c}/${p}/Approval_Proof`, write: 'sales:write', read: ['sales:read'], kinds: ['document', 'image'], evidence: true, standalone: true },
  SALES_RATE_CARD_PDF: { folder: (c, p) => `BD/Sales/${c}/${p}/Rate_Card`, write: 'sales:write', read: ['sales:read'], kinds: ['document'], evidence: true, standalone: true },
  // BD -> Client Servicing handover: shop list Excel and client documents. Removable only until the order is handed over.
  SALES_HANDOVER_DOCUMENT: { folder: (c, p) => `BD/Sales/${c}/${p}/Handover`, write: 'sales:write', read: ['sales:read'], kinds: DOCS, evidence: false, standalone: true },
  // Client Servicing code request emails (client code / project code). Kept with the order's email record.
  CODE_REQUEST_ATTACHMENT: { folder: (c, p) => `BD/Sales/${c}/${p}/Code_Requests`, write: 'sales:read', read: ['sales:read'], kinds: ['document', 'image'], evidence: false, standalone: true },
  // Proof kept with a confirmed client / project code (reply mail, screenshot). Stored on the code request.
  CODE_CONFIRMATION_EVIDENCE: { folder: (c, p) => `BD/Sales/${c}/${p}/Code_Evidence`, write: 'sales:read', read: ['sales:read'], kinds: ['document', 'image'], evidence: false, standalone: true },
  // Adinn Connect messages: documents, images and voice notes. Kept inside the message; deleting the message or its project erases them.
  CONNECT_ATTACHMENT: { folder: (c, p) => `Connect/${c}/${p}`, write: 'connect:use', read: ['connect:use'], kinds: ['document', 'image', 'sheet', 'audio'], evidence: false, standalone: true },
  // Project workspace: files on notes and recorded voice notes. Deleting the note, the voice note or the project erases them.
  WORKSPACE_ATTACHMENT: { folder: (c, p) => `Workspace/${c}/${p}`, write: 'connect:use', read: ['connect:use'], kinds: ['document', 'image', 'sheet', 'audio'], evidence: false, standalone: true },
  // Voice notes recorded (or uploaded) for the handover. Removable only until the order is handed over.
  SALES_HANDOVER_VOICE_NOTE: { folder: (c, p) => `BD/Sales/${c}/${p}/Handover/Voice_Notes`, write: 'sales:write', read: ['sales:read'], kinds: ['audio'], evidence: false, standalone: true },
  // Lead Management > Requirement Discussion: documents and reference images on requirement notes. Deleting a note erases them.
  LEAD_REQUIREMENT_DOCUMENT: { folder: (c, p) => `BD/Sales/${c}/${p}/Requirements`, write: 'sales:write', read: ['sales:read'], kinds: DOCS, evidence: false, standalone: true },
  // Generated Customer Onboarding Form PDFs. A replaced PDF is erased unless an email already sent it.
  LEAD_ONBOARDING_FORM: { folder: (c, p) => `BD/Sales/${c}/${p}/Onboarding_Form`, write: 'sales:write', read: ['sales:read'], kinds: ['document'], evidence: false, standalone: true },
  // Client Management: GST certificate scans / PDFs, stored per client (`p` is the Client ID). Removing one erases it.
  CLIENT_GST_CERTIFICATE: { folder: (c, p) => `BD/Clients/${c}/${p}/GST_Certificate`, write: 'clients:write', read: ['clients:read'], kinds: ['document', 'image'], evidence: false, standalone: true },
  // Vendor Management: KYC scans (PAN, GST, bank proof, address proof), stored per vendor (`p` is the vendor code). Removing one, or deleting the vendor, erases it.
  VENDOR_KYC_DOCUMENT: { folder: (c, p) => `Vendors/${c}/${p}/KYC`, write: 'vendors:manage', read: ['vendors:manage', 'finance:manage'], kinds: ['document', 'image'], evidence: false, standalone: true },
  // Vendor mobile app: photos of one shop (max 10 per shop), kept on the shop (`p` is <project code>_<site code>). Removing one erases it.
  VENDOR_SHOP_IMAGE: { folder: (c, p) => `Vendor_Work/${c}/${p}/Shop_Images`, write: 'field:execute', read: ['sites:read'], kinds: IMAGES, evidence: false, standalone: true },
  // Shop-wise recce evidence (original photo and its marked copy), kept on the photo record. Draft photos can be erased; submitted ones never are.
  // Project Tracking: the Client Servicing / Operations reviewer's voice note on a rejection, kept on the review entry.
  RECCE_REVIEW_VOICE_NOTE: { folder: (c, p) => `Recce_Review/${c}/${p}/Voice_Notes`, write: 'recce:review-cs', read: ['sites:read', 'recce:review-cs'], kinds: ['audio'], evidence: true, standalone: true },
  RECCE_SHOP_PHOTO: { folder: (c, p) => `Recce_Review/${c}/${p}/Photos`, write: 'field:execute', read: ['sites:read', 'recce:review-cs'], kinds: IMAGES, evidence: true, standalone: true },
  // Shop-wise recce evidence (original photo and its marked copy), kept on the photo record. Draft photos can be erased; submitted ones never are.
  // The final recce report PDF the field app builds for one submitted version of a shop. Kept on the submission (`reports[]`); never erased.
  RECCE_REPORT_PDF: { folder: (c, p) => `Recce_Review/${c}/${p}/Reports`, write: 'field:execute', read: ['sites:read', 'recce:review-cs'], kinds: ['document'], evidence: true, standalone: true },
  // The sales manager's visiting card of one shop (supporting contact document, NOT site evidence). Kept on the submission (`salesManager.card`).
  RECCE_SALES_CARD: { folder: (c, p) => `Recce_Review/${c}/${p}/Sales_Card`, write: 'field:execute', read: ['sites:read', 'recce:review-cs'], kinds: IMAGES, evidence: false, standalone: true },
  // In-house recce daily expense bills (picture or PDF) and their optional voice notes. Kept on the RecceBill versions; never erased.
  RECCE_BILL: { folder: (c, p) => `Recce/${c}/${p}/Bills`, write: 'field:execute', read: ['sites:read'], kinds: ['image', 'document'], evidence: true, standalone: true },
  RECCE_BILL_VOICE_NOTE: { folder: (c, p) => `Recce/${c}/${p}/Bills/Voice_Notes`, write: 'field:execute', read: ['sites:read'], kinds: ['audio'], evidence: true, standalone: true },
  // Voice remarks of a shop contact attempt (owner not reached / shop put on hold). Kept on the attempt record; never erased.
  RECCE_CONTACT_VOICE_NOTE: { folder: (c, p) => `Recce/${c}/${p}/Shop_Contact/Voice_Notes`, write: 'field:execute', read: ['sites:read', 'recce:review-cs'], kinds: ['audio'], evidence: true, standalone: true },
  // In-house recce cash returns: payment screenshot(s) (pictures only) and optional voice notes. Kept on the RecceReturn versions; never erased.
  RECCE_RETURN_PROOF: { folder: (c, p) => `Recce/${c}/${p}/Returns`, write: 'field:execute', read: ['sites:read'], kinds: IMAGES, evidence: true, standalone: true },
  RECCE_RETURN_VOICE_NOTE: { folder: (c, p) => `Recce/${c}/${p}/Returns/Voice_Notes`, write: 'field:execute', read: ['sites:read'], kinds: ['audio'], evidence: true, standalone: true },
  // Shop refusal visit proof (one original camera photo of the shop) and optional voice remarks. Kept on the ShopRefusal record; never erased.
  RECCE_REFUSAL_PHOTO: { folder: (c, p) => `Recce/${c}/${p}/Shop_Refusal/Photos`, write: 'field:execute', read: ['sites:read', 'recce:review-cs'], kinds: IMAGES, evidence: true, standalone: true },
  RECCE_REFUSAL_VOICE_NOTE: { folder: (c, p) => `Recce/${c}/${p}/Shop_Refusal/Voice_Notes`, write: 'field:execute', read: ['sites:read', 'recce:review-cs'], kinds: ['audio'], evidence: true, standalone: true },
  // In-house bike travel: odometer photo (start / end of one bike journey). Kept on the BikeJourney; never erased, only superseded by a correction.
  RECCE_ODOMETER_PHOTO: { folder: (c, p) => `Recce/${c}/${p}/Travel/Odometer`, write: 'field:execute', read: ['sites:read'], kinds: IMAGES, evidence: true, standalone: true },
  // Vendor rate report PDFs (cost history, approvals, route). Money details: always private. One made from a project is that
  // project's file; one made from Vendor master is kept on a VendorRateReport record (`p` is the Zoho contact id).
  OPS_VENDOR_RATE_REPORT: { folder: (c, p) => `Operations/${c}/${p}/Vendor_Rate_Reports`, write: 'vendors:manage', read: ['vendors:manage', 'finance:manage'], kinds: ['document'], evidence: false, private: true },
  VENDOR_RATE_REPORT: { folder: (c, p) => `Vendors/${c}/${p}/Rate_Reports`, write: 'vendors:manage', read: ['vendors:manage', 'finance:manage'], kinds: ['document'], evidence: false, standalone: true, private: true },
  TEMPLATE_COMPANY_PROFILE: { folder: () => 'BD/Templates/Company_Profile', write: 'templates:manage', read: ['sales:read', 'templates:manage'], kinds: ['document'], evidence: false, standalone: true },
};

/** Which part of the CRM a category belongs to; stored with every file so it is clear where it came from. */
export const SECTION_LABEL: Record<FileCategory, string> = {
  BD_CLIENT_DETAILS: 'BD - Client Details',
  RECCE_IMAGE_ORIGINAL: 'Recce - Original Images',
  RECCE_IMAGE_EDITED: 'Recce - Edited Images',
  RECCE_ACKNOWLEDGEMENT: 'Recce - Acknowledgement',
  RECCE_EXPENSE: 'Recce - Expenses',
  OPS_SURVEY_PROOF: 'Operations - Survey Proof',
  SALES_COMMENT_ATTACHMENT: 'Sales - Comment Attachments',
  SALES_APPROVAL_PROOF: 'Sales - Approval Proof',
  SALES_RATE_CARD_PDF: 'Sales - Rate Card PDF',
  SALES_HANDOVER_DOCUMENT: 'Sales - Handover Documents',
  CODE_REQUEST_ATTACHMENT: 'Sales - Code Request Attachments',
  CODE_CONFIRMATION_EVIDENCE: 'Sales - Code Confirmation Evidence',
  CONNECT_ATTACHMENT: 'Adinn Connect - Attachments',
  WORKSPACE_ATTACHMENT: 'Project Workspace - Notes and Voice Notes',
  SALES_HANDOVER_VOICE_NOTE: 'Sales - Handover Voice Notes',
  LEAD_REQUIREMENT_DOCUMENT: 'Lead - Requirement Documents',
  LEAD_ONBOARDING_FORM: 'Lead - Customer Onboarding Form',
  CLIENT_GST_CERTIFICATE: 'Client - GST Certificate',
  VENDOR_KYC_DOCUMENT: 'Vendor - KYC Documents',
  TEMPLATE_COMPANY_PROFILE: 'Templates - Company Profile',
  VENDOR_SHOP_IMAGE: 'Vendor - Shop Images',
  RECCE_SHOP_PHOTO: 'Recce - Shop Photos',
  RECCE_REVIEW_VOICE_NOTE: 'Recce - Review Voice Notes',
  RECCE_REPORT_PDF: 'Recce - Report PDFs',
  RECCE_SALES_CARD: 'Recce - Sales Manager Visiting Cards',
  RECCE_BILL: 'Recce - Expense Bills',
  RECCE_BILL_VOICE_NOTE: 'Recce - Expense Bill Voice Notes',
  RECCE_CONTACT_VOICE_NOTE: 'Recce - Shop Contact Voice Notes',
  RECCE_RETURN_PROOF: 'Recce - Cash Return Proofs',
  RECCE_RETURN_VOICE_NOTE: 'Recce - Cash Return Voice Notes',
  RECCE_REFUSAL_PHOTO: 'Recce - Shop Refusal Visit Photos',
  RECCE_REFUSAL_VOICE_NOTE: 'Recce - Shop Refusal Voice Notes',
  RECCE_ODOMETER_PHOTO: 'Recce - Travel Odometer Photos',
  OPS_VENDOR_RATE_REPORT: 'Operations - Vendor Rate Reports',
  VENDOR_RATE_REPORT: 'Vendor - Rate Reports',
};

const EXT_KIND: Record<string, FileKind> = {
  '.jpg': 'image',
  '.jpeg': 'image',
  '.png': 'image',
  '.webp': 'image',
  '.gif': 'image',
  '.bmp': 'image',
  '.heic': 'image',
  '.heif': 'image',
  '.mp4': 'video',
  '.pdf': 'document',
  '.docx': 'document',
  '.pptx': 'document',
  '.doc': 'document',
  '.ppt': 'document',
  '.xls': 'sheet',
  '.webm': 'audio',
  '.m4a': 'audio',
  '.mp3': 'audio',
  '.ogg': 'audio',
  '.wav': 'audio',
  '.xlsx': 'sheet',
  '.csv': 'sheet',
};
export const ALLOWED_EXTENSIONS = Object.keys(EXT_KIND);
export const kindOfFile = (originalName: string): FileKind | null => EXT_KIND[path.extname(originalName).toLowerCase()] ?? null;

/** One safe path segment: letters, digits, dot, dash, underscore. No separators, no `..`, bounded length. */
export function safeSegment(input: string, fallback = 'Unknown', max = 60): string {
  const s = String(input ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/\.{2,}/g, '.')
    .replace(/^[._-]+|[._-]+$/g, '')
    .replace(/_{2,}/g, '_')
    .slice(0, max);
  return s || fallback;
}

const stamp = (d: Date) => d.toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-');

export interface KeyInput {
  category: FileCategory;
  clientName: string;
  projectCode: string;
  originalName: string;
  now?: Date;
  /** Injectable for deterministic tests. */
  random?: string;
  /** Orders created by Client Servicing (Create Project): their `BD/Sales/` files go under `Client_Service/Create_Project/`. */
  csCreated?: boolean;
}

const BD_SALES_ROOT = 'BD/Sales/';
const CS_SALES_ROOT = 'Client_Service/Create_Project/';

/** e.g. BD/Client_Details/AMUL/SGN-AMUL-2026-001/20261019-101530_k3j9x2_shop-list.xlsx */
export function buildFileKey(i: KeyInput): string {
  const ext = path.extname(i.originalName).toLowerCase();
  const base = safeSegment(path.basename(i.originalName, path.extname(i.originalName)), 'file', 80);
  const rand = i.random ?? Math.random().toString(36).slice(2, 8).padEnd(6, '0');
  const ruleFolder = CATEGORY_RULES[i.category].folder(safeSegment(i.clientName, 'Client'), safeSegment(i.projectCode, 'Project'));
  const folder = i.csCreated && ruleFolder.startsWith(BD_SALES_ROOT) ? CS_SALES_ROOT + ruleFolder.slice(BD_SALES_ROOT.length) : ruleFolder;
  return `${folder}/${stamp(i.now ?? new Date())}_${rand}_${base}${ext}`;
}
