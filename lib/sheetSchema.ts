import { sheets_v4 } from 'googleapis';

export const DEFAULT_SPREADSHEET_ID = '1sfIboMW5CYT9v8EjbFNyx5gJhgRoXBABMwOMpLQX9XM';

/**
 * Exact 0-based column indices matching Google Sheet Columns A through W (23 columns).
 */
export const SHEET_COL = {
  S_NO: 0,                    // A: S.No
  COMPANY_NAME: 1,            // B: Company Name
  FIRST_NAME: 2,              // C: First Name
  LAST_NAME: 3,               // D: Last Name
  DESIGNATION: 4,             // E: Designation
  RECEIVER_EMAIL: 5,          // F: Receiver Email ID
  COUNTRY_CODE: 6,            // G: Country Code
  MOBILE_NUMBER: 7,           // H: Mobile Number
  CITY: 8,                    // I: City
  COUNTRY: 9,                 // J: Country
  ADDRESS: 10,                // K: Address
  CC_EMAIL: 11,               // L: CC Email ID
  BCC_EMAIL: 12,              // M: BCC Email ID
  SIGNATURE: 13,              // N: Signature
  SECONDARY_MOBILE: 14,       // O: Secondary Mobile Number
  SUBJECT: 15,                // P: Subject
  MESSAGE: 16,                // Q: Message
  ATTACHMENTS: 17,            // R: Attachments
  SENT_AT: 18,                // S: Sent At
  SENDER_EMAIL: 19,           // T: Sender Email ID
  MAIL_ID: 20,                // U: Mail ID
  ATTACHMENT_LINK: 21,        // V: Attachement Link
  CC_COMPANY_NAME: 22,        // W: CC Company Name
} as const;

export const SHEET_HEADERS = [
  'S.No',
  'Company Name',
  'First Name',
  'Last Name',
  'Designation',
  'Receiver Email ID',
  'Country Code',
  'Mobile Number',
  'City',
  'Country',
  'Address',
  'CC Email ID',
  'BCC Email ID',
  'Signature',
  'Secondary Mobile Number',
  'Subject',
  'Message',
  'Attachments',
  'Sent At',
  'Sender Email ID',
  'Mail ID',
  'Attachement Link',
  'CC Company Name',
];

export const SHEET_RANGE_ALL = 'A:W';
export const SHEET_HEADER_RANGE = 'A1:W1';

export interface SheetLeadData {
  sNo?: string | number;
  companyName?: string;
  firstName?: string;
  lastName?: string;
  designation?: string;
  emailTo: string;
  countryCode?: string;
  mobileNumber?: string;
  city?: string;
  country?: string;
  address?: string;
  ccEmails?: string;
  bccEmails?: string;
  signature?: string;
  secondaryMobileNumber?: string;
  subject?: string;
  messageBody?: string;
  attachments?: string;
  sentAt?: string;
  senderEmail?: string;
  mailId?: string;
  attachmentLink?: string;
  ccCompanyName?: string;
}

export function getSpreadsheetId(): string {
  return process.env.SPREADSHEET_ID || DEFAULT_SPREADSHEET_ID;
}

export async function resolveTargetSheetTitle(
  sheets: sheets_v4.Sheets,
  spreadsheetId: string
): Promise<string> {
  let targetSheet = 'Gmail';
  try {
    const meta = await sheets.spreadsheets.get({ spreadsheetId });
    const sheetsList = meta.data.sheets || [];
    const foundSheet = sheetsList.find(
      (s) => s.properties?.title?.toLowerCase() === 'gmail'
    );
    if (foundSheet?.properties?.title) {
      targetSheet = foundSheet.properties.title;
    } else if (sheetsList[0]?.properties?.title) {
      targetSheet = sheetsList[0].properties.title;
    }
  } catch (err) {
    console.warn('Could not inspect sheet titles, falling back to Gmail:', err);
  }
  return targetSheet;
}

export function formatCountryCodeForSheet(code?: string): string {
  const clean = (code || '').replace(/^'+/, '').trim();
  if (!clean) return '';
  return clean.startsWith('+') ? `'${clean}` : clean;
}

export function formatSentAtForSheet(sentAt?: string): string {
  const clean = (sentAt || '').replace(/^'+/, '').trim();
  if (!clean) return '';
  return `'${clean}`;
}

export function cleanCellValue(val: unknown): string {
  if (val === undefined || val === null) return '';
  return String(val).replace(/^'/, '').trim();
}

export function computeNextSerialNumber(rows: string[][]): number {
  let maxSno = 0;
  // rows[0] is header
  for (let i = 1; i < rows.length; i++) {
    const raw = (rows[i]?.[SHEET_COL.S_NO] || '').toString().trim();
    const parsed = parseInt(raw, 10);
    if (!Number.isNaN(parsed) && parsed > maxSno) {
      maxSno = parsed;
    }
  }
  const dataRowCount = Math.max(0, rows.length - 1);
  return Math.max(maxSno, dataRowCount) + 1;
}

export function sheetRowToRecord(row: string[], id: number) {
  return {
    id,
    sNo: cleanCellValue(row[SHEET_COL.S_NO]) || String(id),
    companyName: row[SHEET_COL.COMPANY_NAME] || '',
    firstName: row[SHEET_COL.FIRST_NAME] || '',
    lastName: row[SHEET_COL.LAST_NAME] || '',
    designation: row[SHEET_COL.DESIGNATION] || '',
    emailTo: row[SHEET_COL.RECEIVER_EMAIL] || '',
    countryCode: cleanCellValue(row[SHEET_COL.COUNTRY_CODE]),
    mobileNumber: cleanCellValue(row[SHEET_COL.MOBILE_NUMBER]),
    city: row[SHEET_COL.CITY] || '',
    country: row[SHEET_COL.COUNTRY] || '',
    address: row[SHEET_COL.ADDRESS] || '',
    ccEmails: row[SHEET_COL.CC_EMAIL] || '',
    bccEmails: row[SHEET_COL.BCC_EMAIL] || '',
    signature: row[SHEET_COL.SIGNATURE] || '',
    secondaryMobileNumber: cleanCellValue(row[SHEET_COL.SECONDARY_MOBILE]),
    subject: row[SHEET_COL.SUBJECT] || '',
    messageBody: row[SHEET_COL.MESSAGE] || '',
    attachments: row[SHEET_COL.ATTACHMENTS] || '',
    sentAt: row[SHEET_COL.SENT_AT] || '',
    senderEmail: row[SHEET_COL.SENDER_EMAIL] || '',
    mailId: row[SHEET_COL.MAIL_ID] || '',
    attachmentLink: row[SHEET_COL.ATTACHMENT_LINK] || '',
    ccCompanyName: row[SHEET_COL.CC_COMPANY_NAME] || '',
  };
}

export function leadDataToSheetRow(data: SheetLeadData): string[] {
  return [
    data.sNo !== undefined && data.sNo !== null ? String(data.sNo) : '',
    data.companyName || '',
    data.firstName || '',
    data.lastName || '',
    data.designation || '',
    data.emailTo || '',
    formatCountryCodeForSheet(data.countryCode),
    data.mobileNumber ? `'${String(data.mobileNumber).replace(/^'+/, '')}` : '',
    data.city || '',
    data.country || '',
    data.address || '',
    data.ccEmails || '',
    data.bccEmails || '',
    data.signature || '',
    data.secondaryMobileNumber ? `'${String(data.secondaryMobileNumber).replace(/^'+/, '')}` : '',
    data.subject || '',
    data.messageBody || '',
    data.attachments || '',
    formatSentAtForSheet(data.sentAt),
    data.senderEmail || '',
    data.mailId || '',
    data.attachmentLink || '',
    data.ccCompanyName || '',
  ];
}
