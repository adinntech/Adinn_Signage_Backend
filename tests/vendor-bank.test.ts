// Vendor account details (only for vendors with a cost) and reading a cheque / passbook. In-memory database, never Atlas.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import ExcelJS from 'exceljs';
import PDFDocument from 'pdfkit';
import { readBankDocument } from '../src/modules/bank/bankDocument';
import type { Express } from 'express';
import { analyseBankReadings, parseBankText } from '../src/modules/bank/bankParser';

let mongod: MongoMemoryServer;
let app: Express;
let disconnectDb: () => Promise<unknown>;
let token = '';
let price: typeof import('../src/modules/vendors/vendorPrice.model').VendorPrice;
let banks: typeof import('../src/modules/vendors/vendorBank.service').banksOfZohoVendors;
let Vendor: typeof import('../src/modules/vendors/vendor.model').Vendor;
const ID = '1234567890123';
const bank = { name: 'Ravi', mobile: '9876543210', accountHolderName: 'Ravi Kumar', accountNumber: '50100234567891', ifsc: 'hdfc0001234', bankName: 'HDFC Bank' };
const put = (id: string, body: object) => request(app).put(`/api/v1/vendors/zoho-directory/${id}/bank`).set('Authorization', `Bearer ${token}`).send(body);

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  process.env.NODE_ENV = 'test';
  process.env.MONGODB_URI = mongod.getUri();
  process.env.JWT_ACCESS_SECRET = 'test-secret-test-secret-test-secret-123';
  const db = await import('../src/config/db');
  disconnectDb = db.disconnectDb;
  await db.connectDb();
  const { User } = await import('../src/modules/users/user.model');
  ({ VendorPrice: price } = await import('../src/modules/vendors/vendorPrice.model'));
  ({ banksOfZohoVendors: banks } = await import('../src/modules/vendors/vendorBank.service'));
  ({ Vendor } = await import('../src/modules/vendors/vendor.model'));
  app = (await import('../src/app')).createApp();
  await User.create({ name: 'Ops', email: 'ops@t.local', employeeId: 'OPS1', role: 'OPERATIONS', authMethod: 'MPIN', mpinHash: await bcrypt.hash('2580', 4) });
  token = (await request(app).post('/api/v1/auth/login').send({ identifier: 'OPS1', mpin: '2580' })).body.data.accessToken;
});
afterAll(async () => {
  await disconnectDb();
  await mongod.stop();
});

describe('vendor account details', () => {
  it('are refused until the vendor has a cost, then saved and read back', async () => {
    expect((await put(ID, bank)).status).toBe(409);
    await price.create({ zohoContactId: ID, name: 'Vendor A', ratePerShop: 100 });
    const r = await put(ID, bank);
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ accountNumber: '50100234567891', ifsc: 'HDFC0001234', bankName: 'HDFC Bank' });
    expect((await banks([ID])).get(ID)).toMatchObject({ name: 'Ravi', mobile: '9876543210' });
  });
  it('rejects a bad account number / IFSC / mobile', async () => {
    for (const bad of [{ accountNumber: '123' }, { ifsc: 'ABC' }, { mobile: '12345' }]) expect((await put(ID, { ...bank, ...bad })).status).toBeGreaterThanOrEqual(400);
  });
  it('writes the same account on a registered vendor', async () => {
    await Vendor.collection.insertOne({ zohoContactId: ID, name: 'Vendor A', ratePerShop: 100, deletedAt: null } as never);
    expect((await put(ID, { ...bank, accountNumber: '60100234567892' })).status).toBe(200);
    expect((await Vendor.findOne({ zohoContactId: ID }).lean())?.bank?.accountNo).toBe('60100234567892');
    expect((await banks([ID])).get(ID)).toMatchObject({ accountNumber: '60100234567892', bankName: 'HDFC Bank' });
  });
});

describe('reading a cheque / passbook', () => {
  it('reads a cheque: IFSC with O for zero, account number, not the MICR code', () => {
    const t = 'HDFC BANK LTD\nRTGS / NEFT IFSC : HDFCO001234\nA/C No. 50100234567891\nFor RAVI KUMAR\n"000123" 600240002: 000123" 31';
    expect(parseBankText(t)).toMatchObject({ ifsc: 'HDFC0001234', accountNumber: '50100234567891', bankName: 'HDFC Bank' });
  });
  it('reads a passbook: labelled holder name, grouped number, CIF and phone ignored', () => {
    const t = 'STATE BANK OF INDIA\nCIF No: 88812345678\nName : Mr. Suresh Babu\nAccount Number\n3012 345 6789\nPhone 04422334455\nIFS Code SBIN0000912';
    expect(parseBankText(t)).toEqual({ accountHolderName: 'MR. SURESH BABU', accountNumber: '30123456789', ifsc: 'SBIN0000912', bankName: 'State Bank of India' });
  });
  it('returns nothing for text without bank details, and no guess between two numbers', () => {
    expect(parseBankText('hello world')).toEqual({});
    expect(parseBankText('12345678901\n98765432109').accountNumber).toBeUndefined();
  });
});

describe('the reading agent rules', () => {
  it('uses the bank digit count to choose the account number (Union Bank = 15 digits)', () => {
    const t = 'UNION BANK OF INDIA\n987654321012\n520101234567890';
    expect(parseBankText(t)).toMatchObject({ accountNumber: '520101234567890', bankName: 'Union Bank of India' });
  });
  it('repairs letters read inside the account number and a spaced, misread IFSC', () => {
    const t = 'UNION BANK OF INDIA\nA/c No : 52O1O1234567B9O\n1FSC : UB1N 0 912345';
    expect(parseBankText(t)).toMatchObject({ accountNumber: '520101234567890', ifsc: 'UBIN0912345' });
  });
  it('lets the readings vote and warns when the length does not fit the bank', () => {
    expect(analyseBankReadings(['A/C No 520101234567890', 'A/C No 520101234567890', 'A/C No 520101234567896']).accountNumber).toBe('520101234567890');
    expect(parseBankText('UNION BANK OF INDIA\nA/C No 123456789012').notes?.[0]).toContain('15 digits');
  });
  it('reads what the OCR really printed: "Alc No." and a doubled zero in the IFSC', () => {
    const t = 'UNION BANK OF INDIA\nRTGS /NEFT IFSC : UBIN0O534567\nAlc No.\n520101234567890';
    expect(parseBankText(t)).toMatchObject({ ifsc: 'UBIN0534567', accountNumber: '520101234567890' });
  });
  it('takes a business name from "For ..." on a signed cheque', () => {
    expect(parseBankText('For G K DIGITAL\nAuthorised Signatory').accountHolderName).toBe('G K DIGITAL');
  });
});

describe('documents and unsure readings', () => {
  const form: [string, string | number][] = [['Permanent Account Number (PAN):', 'BXNPJ8507J'], ['GST No.:', '33BXNPJ8507J1Z5'], ['Bank/Branch Name& Address:', 'INDIAN  BANK, TIRUPPORUR'], ['Beneficiary Name:', 'SRN Media'], ['Bank A/C No.:', 8283704095], ['IFSC Code:', 'IDIB000T038'], ['Mobile No.:', '73585 71846']];
  const expected = { accountHolderName: 'SRN MEDIA', accountNumber: '8283704095', ifsc: 'IDIB000T038', bankName: 'Indian Bank' };

  it('reads an Excel vendor registration form', async () => {
    const book = new ExcelJS.Workbook();
    const sheet = book.addWorksheet('Vendor');
    sheet.addRow(['Telephone - 0452-4344800']);
    for (const row of form) sheet.addRow(row);
    expect(await readBankDocument(Buffer.from(await book.xlsx.writeBuffer()))).toEqual(expected);
  });
  it('reads a PDF with text', async () => {
    const pdf = await new Promise<Buffer>((resolve) => {
      const doc = new PDFDocument();
      const parts: Buffer[] = [];
      doc.on('data', (d: Buffer) => parts.push(d));
      doc.on('end', () => resolve(Buffer.concat(parts)));
      for (const [label, value] of form) doc.text(`${label}   ${value}`);
      doc.end();
    });
    expect(await readBankDocument(pdf)).toEqual(expected);
  });
  it('leaves the IFSC empty when the only reading had to be repaired', () => {
    const r = parseBankText('UNION BANK OF INDIA\nIFSC Code: UBINOSS328%');
    expect(r.ifsc).toBeUndefined();
    expect(r.notes?.join(' ')).toContain('type it');
  });
});

describe('a doubled zero before a letter', () => {
  it('is not guessed: the clean reading wins, and alone it stays empty', () => {
    expect(parseBankText('IFSC Code: IDIBO00TO038').ifsc).toBeUndefined();
    expect(analyseBankReadings(['IFSC Code: IDIBO00TO038', 'IFSC Code: IDIB000T038']).ifsc).toBe('IDIB000T038');
  });
});
