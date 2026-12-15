import { NextRequest, NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/app/api/auth/[...nextauth]/route';
import { google } from 'googleapis';
import { getGoogleOAuth2Client } from '@/lib/googleAuth';
import { extractNameFromEmail } from '@/lib/nameExtractor';
import { formatCcCompaniesSummary } from '@/lib/companyExtractor';
import { researchLeadProfile } from '@/lib/leadResearchAgent';
import { sanitizeRecipientData } from '@/lib/signatureValidator';
import { uploadAttachmentsToDrive } from '@/lib/driveUploader';
import {
  computeNextSerialNumber,
  getSpreadsheetId,
  leadDataToSheetRow,
  resolveTargetSheetTitle,
  SHEET_COL,
  SHEET_HEADER_RANGE,
  SHEET_HEADERS,
  SHEET_RANGE_ALL,
} from '@/lib/sheetSchema';

export interface EmailAttachmentPayload {
  filename: string;
  mimeType: string;
  size: number;
  base64Data: string;
}

export async function POST(req: NextRequest) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.accessToken || session.error === 'RefreshAccessTokenError') {
      return NextResponse.json(
        {
          error: 'Google session expired or unauthorized. Please re-authenticate your Google account.',
          authExpired: true,
        },
        { status: 401 }
      );
    }

    const body = await req.json();
    const {
      to,
      cc,
      bcc,
      subject,
      body: emailBody,
      firstName,
      lastName,
      attachments = [],
      isReply = false,
      threadId,
      inReplyTo,
    } = body;

    const toList = normalizeEmailList(to);
    const ccList = normalizeEmailList(cc);
    const bccList = normalizeEmailList(bcc);

    if (toList.length === 0) {
      return NextResponse.json({ error: 'At least one recipient (To) is required.' }, { status: 400 });
    }

    if (!subject || !subject.trim()) {
      return NextResponse.json({ error: 'Email subject is required.' }, { status: 400 });
    }

    if (!emailBody || !emailBody.trim()) {
      return NextResponse.json({ error: 'Email body is required.' }, { status: 400 });
    }

    const oauth2Client = getGoogleOAuth2Client(session);
    const gmail = google.gmail({ version: 'v1', auth: oauth2Client });
    const sheets = google.sheets({ version: 'v4', auth: oauth2Client });
    const spreadsheetId = getSpreadsheetId();
    const userEmail = session.user?.email || 'me';
    const userName = (session.user?.name || '').trim();
    const primaryRecipient = toList[0];

    const targetSheet = await resolveTargetSheetTitle(sheets, spreadsheetId);

    // =========================================================================
    // 1. FETCH SHEET ONCE FOR DUPLICATE EMAIL CHECK & AUTO S.NO CALCULATION
    // =========================================================================
    let sheetRows: string[][] = [];
    try {
      const existingSheetData = await sheets.spreadsheets.values.get({
        spreadsheetId,
        range: `${targetSheet}!${SHEET_RANGE_ALL}`,
      });
      sheetRows = (existingSheetData.data.values || []) as string[][];

      if (!isReply) {
        const existingEmailSet = new Set<string>();
        const currentUser = userEmail.toLowerCase().trim();

        for (const row of sheetRows.slice(1)) {
          const recipientCol = row[SHEET_COL.RECEIVER_EMAIL];
          const senderCol = (row[SHEET_COL.SENDER_EMAIL] || '').trim().toLowerCase();

          const isSentByThisUser = senderCol
            ? senderCol === currentUser
            : currentUser === 'dme@rkd.in';

          if (isSentByThisUser && recipientCol) {
            const splitEmails = String(recipientCol).split(/[,;\s]+/);
            for (const em of splitEmails) {
              const clean = em.trim().toLowerCase();
              if (clean) existingEmailSet.add(clean);
            }
          }
        }

        for (const recipient of toList) {
          if (existingEmailSet.has(recipient.toLowerCase().trim())) {
            return NextResponse.json(
              {
                error: `You have already sent an email to this address (${recipient})! Sending duplicate emails is not allowed.`,
                duplicateEmail: recipient,
              },
              { status: 400 }
            );
          }
        }
      }
    } catch (dupCheckErr) {
      console.warn('Warning during sheet read/duplicate check:', dupCheckErr);
    }

    // 2. Determine First & Last Name
    let finalFirstName = (firstName || '').trim();
    let finalLastName = (lastName || '').trim();

    if (
      !finalFirstName ||
      !finalLastName ||
      finalFirstName.toLowerCase() === primaryRecipient.split('@')[0].toLowerCase()
    ) {
      const actualGoogleName = await resolveActualGoogleName({
        gmail,
        email: primaryRecipient,
      });

      if (actualGoogleName.firstName) finalFirstName = actualGoogleName.firstName;
      if (actualGoogleName.lastName) finalLastName = actualGoogleName.lastName;
    }

    if (!finalFirstName && !finalLastName) {
      const extracted = extractNameFromEmail(primaryRecipient);
      finalFirstName = extracted.firstName;
      finalLastName = extracted.lastName;
    }

    // 3. Run AI Lead Research Agent (Domain Website + LinkedIn/Web Cross-Verify) & CC Company Research in parallel
    const [leadResearch, ccCompanyName] = await Promise.all([
      researchLeadProfile({
        email: primaryRecipient,
        firstName: finalFirstName,
        lastName: finalLastName,
        enableExternalResearch: true,
      }).catch((err) => {
        console.warn('Lead research notice:', err);
        return {
          companyName: '',
          countryCode: '',
          mobileNumber: '',
          secondaryMobileNumber: '',
          designation: '',
          firstName: finalFirstName,
          lastName: finalLastName,
          city: '',
          country: '',
          address: '',
          researchSources: [],
        };
      }),
      ccList.length > 0
        ? formatCcCompaniesSummary(ccList).catch((err) => {
            console.warn('CC company research notice:', err);
            return '';
          })
        : Promise.resolve(''),
    ]);

    if (leadResearch.firstName && !finalFirstName) finalFirstName = leadResearch.firstName;
    if (leadResearch.lastName && !finalLastName) finalLastName = leadResearch.lastName;

    // Strictly sanitize recipient data to prevent sender personal info from leaking
    const sanitized = sanitizeRecipientData(
      {
        signature: '',
        companyName: leadResearch.companyName,
        countryCode: leadResearch.countryCode,
        mobileNumber: leadResearch.mobileNumber,
        secondaryMobileNumber: leadResearch.secondaryMobileNumber,
        designation: leadResearch.designation,
        city: leadResearch.city,
        country: leadResearch.country,
        address: leadResearch.address,
      },
      userEmail,
      userName,
      primaryRecipient
    );

    // Build raw MIME RFC 2822 email with optional attachments
    const rawEncodedEmail = buildRawEmailWithAttachments({
      from: userEmail,
      to: toList,
      cc: ccList,
      bcc: bccList,
      subject: subject.trim(),
      htmlBody: emailBody,
      attachments,
      inReplyTo,
    });

    // 4. Send the email via Gmail API
    let messageId: string | undefined;
    let sentThreadId: string | undefined;
    try {
      const sendRes = await gmail.users.messages.send({
        userId: 'me',
        requestBody: {
          raw: rawEncodedEmail,
          threadId: threadId || undefined,
        },
      });
      messageId = sendRes.data.id || undefined;
      sentThreadId = sendRes.data.threadId || threadId || undefined;
    } catch (gmailErr: unknown) {
      console.error('Gmail send error:', gmailErr);
      const msg = gmailErr instanceof Error ? gmailErr.message : 'Unknown Gmail error';
      const isAuthError =
        msg.includes('invalid authentication credentials') ||
        msg.includes('invalid_grant') ||
        msg.includes('OAuth 2') ||
        msg.includes('401') ||
        msg.includes('Login Required') ||
        msg.includes('unauthorized');

      return NextResponse.json(
        {
          error: isAuthError
            ? 'Google login session expired. Please sign in again with Google to send this email.'
            : `Gmail sending failed: ${msg}. Make sure your Google Account has permission to send email via Gmail API.`,
          authExpired: isAuthError,
        },
        { status: isAuthError ? 401 : 500 }
      );
    }

    // 5. Log to Google Sheets (Columns A to W with auto S.No & AI enriched fields)
    let sheetsSuccess = false;
    let sheetNote = '';

    const cleanMessageText = emailBody
      .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
      .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
      .replace(/<br\s*[\/]?>/gi, '\n')
      .replace(/<\/p>/gi, '\n')
      .replace(/<\/div>/gi, '\n')
      .replace(/<[^>]+>/g, '')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .trim();

    const attachmentSummary =
      attachments && attachments.length > 0
        ? attachments
            .map((a: EmailAttachmentPayload) => `${a.filename} (${formatAttachmentSize(a.size)})`)
            .join(', ')
        : '';

    let attachmentDriveLink = '';
    if (attachments && attachments.length > 0) {
      try {
        const driveLinks = await uploadAttachmentsToDrive({
          oauth2Client,
          attachments,
        });
        if (driveLinks.length > 0) {
          attachmentDriveLink = driveLinks.join(', ');
        }
      } catch (driveErr) {
        console.warn('Error uploading attachments to Google Drive:', driveErr);
      }
    }

    const now = new Date();
    const sentAt = now.toLocaleString('en-IN', {
      timeZone: 'Asia/Kolkata',
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    });

    try {
      // Ensure headers exist if sheet is empty
      const headerRow = sheetRows[0];
      if (!headerRow || headerRow.length < SHEET_HEADERS.length) {
        await sheets.spreadsheets.values.update({
          spreadsheetId,
          range: `${targetSheet}!${SHEET_HEADER_RANGE}`,
          valueInputOption: 'USER_ENTERED',
          requestBody: {
            values: [SHEET_HEADERS],
          },
        });
      }

      const nextSNo = computeNextSerialNumber(sheetRows);

      const rowValues = leadDataToSheetRow({
        sNo: nextSNo,
        companyName: sanitized.companyName || '',
        firstName: finalFirstName,
        lastName: finalLastName,
        designation: sanitized.designation || '',
        emailTo: toList.join(', '),
        countryCode: sanitized.countryCode || '',
        mobileNumber: sanitized.mobileNumber || '',
        city: sanitized.city || '',
        country: sanitized.country || '',
        address: sanitized.address || '',
        ccEmails: ccList.join(', '),
        bccEmails: bccList.join(', '),
        signature: '',
        secondaryMobileNumber: sanitized.secondaryMobileNumber || '',
        subject: subject.trim(),
        messageBody: cleanMessageText,
        attachments: attachmentSummary,
        sentAt,
        senderEmail: userEmail,
        mailId: messageId || '',
        attachmentLink: attachmentDriveLink,
        ccCompanyName: ccCompanyName || '',
      });

      await sheets.spreadsheets.values.append({
        spreadsheetId,
        range: `${targetSheet}!${SHEET_RANGE_ALL}`,
        valueInputOption: 'USER_ENTERED',
        insertDataOption: 'INSERT_ROWS',
        requestBody: {
          values: [rowValues],
        },
      });
      sheetsSuccess = true;
    } catch (sheetErr: unknown) {
      console.error('Google Sheets log error:', sheetErr);
      const msg = sheetErr instanceof Error ? sheetErr.message : 'Unknown Sheet error';
      sheetNote = `Email sent successfully! (Note: Could not record in Google Sheet: ${msg}. Make sure the sheet is shared with ${userEmail} as Editor).`;
    }

    return NextResponse.json({
      success: true,
      messageId,
      threadId: sentThreadId,
      emailSent: true,
      sheetsLogged: sheetsSuccess,
      message: isReply
        ? 'Reply sent successfully in this conversation!'
        : sheetNote || 'Email sent and recipient details logged to Google Sheets with AI Smart Extraction!',
      lead: {
        firstName: finalFirstName,
        lastName: finalLastName,
        emailTo: toList.join(', '),
        ccEmails: ccList.join(', '),
        bccEmails: bccList.join(', '),
        companyName: sanitized.companyName || '',
        countryCode: sanitized.countryCode || '',
        mobileNumber: sanitized.mobileNumber || '',
        secondaryMobileNumber: sanitized.secondaryMobileNumber || '',
        designation: sanitized.designation || '',
        city: sanitized.city || '',
        country: sanitized.country || '',
        address: sanitized.address || '',
        ccCompanyName: ccCompanyName || '',
      },
    });
  } catch (error: unknown) {
    console.error('Send email route error:', error);
    const errMessage = error instanceof Error ? error.message : 'Failed to process email';
    return NextResponse.json({ error: errMessage }, { status: 500 });
  }
}

async function resolveActualGoogleName({
  gmail,
  email,
}: {
  gmail: ReturnType<typeof google.gmail>;
  email: string;
}): Promise<{ firstName: string; lastName: string }> {
  const targetEmail = email.trim().toLowerCase();

  try {
    const listRes = await gmail.users.messages.list({
      userId: 'me',
      q: targetEmail,
      maxResults: 6,
    });

    const messages = listRes.data.messages || [];
    for (const msgRef of messages) {
      if (!msgRef.id) continue;
      const msg = await gmail.users.messages.get({
        userId: 'me',
        id: msgRef.id,
        format: 'metadata',
        metadataHeaders: ['From', 'To', 'Cc'],
      });

      const headers = msg.data.payload?.headers || [];
      for (const h of headers) {
        const val = h.value || '';
        if (val.toLowerCase().includes(targetEmail)) {
          const match = val.match(/(.*?)\s*<([^\s>]+)>/);
          if (match) {
            const rawName = match[1].replace(/["']/g, '').trim();
            const emailInHeader = match[2].trim().toLowerCase();
            if (emailInHeader === targetEmail && rawName && !rawName.includes('@')) {
              const parts = rawName.split(/\s+/).filter(Boolean);
              if (parts.length >= 2) {
                return { firstName: parts[0], lastName: parts.slice(1).join(' ') };
              } else if (parts.length === 1) {
                return { firstName: parts[0], lastName: '' };
              }
            }
          }
        }
      }
    }
  } catch (err) {
    console.warn('Gmail name lookup in send-email error:', err);
  }

  return { firstName: '', lastName: '' };
}

function normalizeEmailList(input: unknown): string[] {
  if (!input) return [];
  if (Array.isArray(input)) {
    return input.map((e) => String(e).trim()).filter((e) => isValidEmail(e));
  }
  if (typeof input === 'string') {
    return input
      .split(/[,;\s]+/)
      .map((e) => e.trim().replace(/^<|>$/g, ''))
      .filter((e) => isValidEmail(e));
  }
  return [];
}

function isValidEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function buildRawEmailWithAttachments({
  from,
  to,
  cc,
  bcc,
  subject,
  htmlBody,
  attachments = [],
  inReplyTo,
}: {
  from: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  htmlBody: string;
  attachments?: EmailAttachmentPayload[];
  inReplyTo?: string;
}): string {
  const headers: string[] = [];

  headers.push(`From: ${from}`);
  headers.push(`To: ${to.join(', ')}`);

  if (cc.length > 0) {
    headers.push(`Cc: ${cc.join(', ')}`);
  }

  if (bcc.length > 0) {
    headers.push(`Bcc: ${bcc.join(', ')}`);
  }

  if (inReplyTo) {
    headers.push(`In-Reply-To: ${inReplyTo}`);
    headers.push(`References: ${inReplyTo}`);
  }

  const utf8Subject = `=?utf-8?B?${Buffer.from(subject, 'utf-8').toString('base64')}?=`;
  headers.push(`Subject: ${utf8Subject}`);
  headers.push('MIME-Version: 1.0');

  if (attachments && attachments.length > 0) {
    const boundary = `__RKD_EXTRACTOR_BOUNDARY_${Date.now()}__`;
    headers.push(`Content-Type: multipart/mixed; boundary="${boundary}"`);

    const parts: string[] = [];
    parts.push(`--${boundary}`);
    parts.push('Content-Type: text/html; charset=utf-8');
    parts.push('Content-Transfer-Encoding: base64');
    parts.push('');
    parts.push(Buffer.from(htmlBody, 'utf-8').toString('base64'));

    for (const att of attachments) {
      const cleanBase64 = att.base64Data.replace(/^data:.*?;base64,/, '').trim();
      const safeFilename = (att.filename || 'attachment').replace(/[^\w.-]/g, '_');
      const safeMime = att.mimeType || 'application/octet-stream';

      parts.push(`--${boundary}`);
      parts.push(`Content-Type: ${safeMime}; name="${safeFilename}"`);
      parts.push(`Content-Disposition: attachment; filename="${safeFilename}"`);
      parts.push('Content-Transfer-Encoding: base64');
      parts.push('');
      parts.push(cleanBase64);
    }

    parts.push(`--${boundary}--`);

    const fullMessage = headers.join('\r\n') + '\r\n\r\n' + parts.join('\r\n');
    return Buffer.from(fullMessage, 'utf-8')
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
  }

  headers.push('Content-Type: text/html; charset=utf-8');
  headers.push('Content-Transfer-Encoding: base64');

  const base64Body = Buffer.from(htmlBody, 'utf-8').toString('base64');
  const mimeMessage = headers.join('\r\n') + '\r\n\r\n' + base64Body;

  return Buffer.from(mimeMessage, 'utf-8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function formatAttachmentSize(bytes: number): string {
  if (!bytes) return '0 B';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}
