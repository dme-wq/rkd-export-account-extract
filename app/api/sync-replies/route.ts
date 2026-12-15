import { NextRequest, NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/app/api/auth/[...nextauth]/route';
import { google } from 'googleapis';
import { getGoogleOAuth2Client } from '@/lib/googleAuth';
import {
  extractBodyFromMessage,
  extractSignatureFromReply,
  stripQuotedReplies,
} from '@/lib/gmailReplyExtractor';
import { formatCcCompaniesSummary } from '@/lib/companyExtractor';
import { researchLeadProfile } from '@/lib/leadResearchAgent';
import { isSenderSignature, sanitizeRecipientData } from '@/lib/signatureValidator';
import {
  cleanCellValue,
  getSpreadsheetId,
  leadDataToSheetRow,
  resolveTargetSheetTitle,
  SHEET_COL,
  SHEET_RANGE_ALL,
} from '@/lib/sheetSchema';

function looksLikeAddressNotDesignation(val: string): boolean {
  if (!val) return false;
  return (
    /\[image:/i.test(val) ||
    /(#\d+|sector\s+\d+|plot\s*(no\.?)?|\b\d{6}\b|huda|industrial\s+area)/i.test(val)
  );
}

export async function POST(req: NextRequest) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.accessToken || session.error === 'RefreshAccessTokenError') {
      return NextResponse.json(
        { error: 'Unauthorized: Session expired. Please log in again.' },
        { status: 401 }
      );
    }

    const oauth2Client = getGoogleOAuth2Client(session);
    const gmail = google.gmail({ version: 'v1', auth: oauth2Client });
    const sheets = google.sheets({ version: 'v4', auth: oauth2Client });
    const spreadsheetId = getSpreadsheetId();
    const targetSheet = await resolveTargetSheetTitle(sheets, spreadsheetId);

    const { searchParams } = new URL(req.url);
    const isQuick = searchParams.get('quick') === 'true';

    const sheetData = await sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${targetSheet}!${SHEET_RANGE_ALL}`,
    });

    const rows = (sheetData.data.values || []) as string[][];
    if (rows.length <= 1) {
      return NextResponse.json({
        success: true,
        message: 'No lead rows found in Google Sheet to sync.',
        totalScanned: 0,
        updatedCount: 0,
      });
    }

    let updatedCount = 0;
    const updatedLeads: Array<{
      email: string;
      companyName: string;
      hasSignature: boolean;
      designation: string;
      city: string;
      country: string;
    }> = [];

    const userEmail = (session.user?.email || '').toLowerCase().trim();
    const userName = (session.user?.name || '').trim();

    for (let i = 1; i < rows.length; i++) {
      const row = rows[i] || [];
      const sheetRowIndex = i + 1;

      const existingSNo = cleanCellValue(row[SHEET_COL.S_NO]);
      const existingCompany = row[SHEET_COL.COMPANY_NAME] || '';
      const existingFirstName = row[SHEET_COL.FIRST_NAME] || '';
      const existingLastName = row[SHEET_COL.LAST_NAME] || '';
      const existingDesignation = row[SHEET_COL.DESIGNATION] || '';
      const emailCol = (row[SHEET_COL.RECEIVER_EMAIL] || '').trim();
      const existingCountryCode = cleanCellValue(row[SHEET_COL.COUNTRY_CODE]);
      const existingMobile = cleanCellValue(row[SHEET_COL.MOBILE_NUMBER]);
      const existingCity = row[SHEET_COL.CITY] || '';
      const existingCountry = row[SHEET_COL.COUNTRY] || '';
      const existingAddress = row[SHEET_COL.ADDRESS] || '';
      const ccCol = row[SHEET_COL.CC_EMAIL] || '';
      const bccCol = row[SHEET_COL.BCC_EMAIL] || '';
      const existingSig = row[SHEET_COL.SIGNATURE] || '';
      const existingSecondaryMobile = cleanCellValue(row[SHEET_COL.SECONDARY_MOBILE]);
      const subjectCol = row[SHEET_COL.SUBJECT] || '';
      const messageCol = row[SHEET_COL.MESSAGE] || '';
      const attachmentsCol = row[SHEET_COL.ATTACHMENTS] || '';
      const sentAtCol = row[SHEET_COL.SENT_AT] || '';
      const senderEmailCol = row[SHEET_COL.SENDER_EMAIL] || '';
      const mailIdCol = row[SHEET_COL.MAIL_ID] || '';
      const attachmentLinkCol = row[SHEET_COL.ATTACHMENT_LINK] || '';
      const existingCcCompanyName = row[SHEET_COL.CC_COMPANY_NAME] || '';

      // Strictly isolate by logged-in user (Col T: Sender Email ID)
      const senderClean = senderEmailCol.trim().toLowerCase();
      if (senderClean) {
        if (senderClean !== userEmail) continue;
      } else if (userEmail !== 'dme@rkd.in') {
        continue;
      }

      if (!emailCol || !emailCol.includes('@')) continue;

      const primaryEmail = emailCol.split(/[,;\s]+/)[0].trim().toLowerCase();
      if (!primaryEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(primaryEmail)) continue;

      let rowNeedsUpdate = false;
      let newSNo = existingSNo;
      let newCompany = existingCompany;
      let newFirstName = existingFirstName;
      let newLastName = existingLastName;
      let newDesignation = existingDesignation;
      let newCountryCode = existingCountryCode;
      let newMobile = existingMobile;
      let newCity = existingCity;
      let newCountry = existingCountry;
      let newAddress = existingAddress;
      let newSig = existingSig;
      let newSecondaryMobile = existingSecondaryMobile;
      let newSenderEmail = senderEmailCol || userEmail;
      let newMailId = mailIdCol;
      let newCcCompanyName = existingCcCompanyName;

      // Auto-generate S.No if missing
      if (!newSNo) {
        newSNo = String(i);
        rowNeedsUpdate = true;
      }

      if (!senderEmailCol && userEmail) {
        newSenderEmail = userEmail;
        rowNeedsUpdate = true;
      }

      // Heal corrupt Designation if an address or [image: ...] leaked into Col E
      if (looksLikeAddressNotDesignation(newDesignation)) {
        const cleanedAddr = newDesignation.replace(/\[image:[^\]]*\]/gi, '').trim();
        if (!newAddress && cleanedAddr) {
          newAddress = cleanedAddr;
        }
        newDesignation = '';
        rowNeedsUpdate = true;
      }

      // Clear any leaked sender-owned signature/company
      if (
        isSenderSignature({
          signatureText: existingSig,
          senderEmail: userEmail,
          senderName: userName,
          recipientEmail: primaryEmail,
        })
      ) {
        newSig = '';
        rowNeedsUpdate = true;
      }

      // Quick poll skips rows that already have verified signature + core lead info
      if (
        isQuick &&
        newSNo &&
        newSig &&
        newSig.trim().length > 10 &&
        !newSig.includes('💬') &&
        newCompany &&
        newDesignation &&
        newCity &&
        newCountry
      ) {
        continue;
      }

      // Step A: Locate exact Gmail Thread
      let activeThreadId = '';
      if (mailIdCol) {
        try {
          const msgRes = await gmail.users.messages.get({
            userId: 'me',
            id: mailIdCol,
            format: 'minimal',
          });
          if (msgRes.data.threadId) {
            activeThreadId = msgRes.data.threadId;
          }
        } catch (mErr) {
          console.warn(`Could not get threadId for mailId ${mailIdCol}:`, mErr);
        }
      }

      if (!activeThreadId && subjectCol) {
        try {
          const cleanSub = subjectCol.replace(/["\\]/g, '').trim();
          const searchRes = await gmail.users.messages.list({
            userId: 'me',
            q: `subject:"${cleanSub}" to:${primaryEmail}`,
            maxResults: 5,
          });

          const msgRefs = searchRes.data.messages || [];
          if (msgRefs.length > 0) {
            if (msgRefs[0].threadId) activeThreadId = msgRefs[0].threadId;
            if (!newMailId && msgRefs[0].id) {
              newMailId = msgRefs[0].id;
              rowNeedsUpdate = true;
            }
          }
        } catch (sErr) {
          console.warn(`Could not search thread by subject for ${primaryEmail}:`, sErr);
        }
      }

      // Step B: Inspect Thread Replies
      let replyBodyClean = '';
      let replyFromHeader = '';
      let foundNewOrUpdatedReply = false;

      if (activeThreadId) {
        try {
          const threadRes = await gmail.users.threads.get({
            userId: 'me',
            id: activeThreadId,
            format: 'full',
          });

          const msgs = threadRes.data.messages || [];
          msgs.sort((a, b) => parseInt(a.internalDate || '0') - parseInt(b.internalDate || '0'));

          if (msgs.length > 1) {
            // Pick latest reply from the recipient (or latest message > 0 if self-testing)
            let replyMsg = msgs[msgs.length - 1];
            if (primaryEmail !== userEmail) {
              const recipientReplies = msgs.slice(1).filter((m) => {
                const fromHdr =
                  m.payload?.headers?.find((h) => h.name?.toLowerCase() === 'from')?.value || '';
                return !fromHdr.toLowerCase().includes(userEmail);
              });
              if (recipientReplies.length > 0) {
                replyMsg = recipientReplies[recipientReplies.length - 1];
              } else {
                replyMsg = null as unknown as typeof replyMsg;
              }
            }

            if (replyMsg) {
              replyFromHeader =
                replyMsg.payload?.headers?.find((h) => h.name?.toLowerCase() === 'from')?.value || '';
              const rawReplyBody = extractBodyFromMessage(replyMsg);
              replyBodyClean = stripQuotedReplies(rawReplyBody);
              const detectedSig = extractSignatureFromReply(rawReplyBody);

              if (
                detectedSig &&
                detectedSig.trim() &&
                !isSenderSignature({
                  signatureText: detectedSig,
                  senderEmail: userEmail,
                  senderName: userName,
                  recipientEmail: primaryEmail,
                })
              ) {
                if (detectedSig !== newSig) {
                  newSig = detectedSig;
                  rowNeedsUpdate = true;
                  foundNewOrUpdatedReply = true;
                }
              } else if (!newSig && replyBodyClean) {
                newSig = '💬 Reply received in Gmail thread';
                rowNeedsUpdate = true;
                foundNewOrUpdatedReply = true;
              }
            }
          }
        } catch (tErr) {
          console.warn(`Error inspecting thread ${activeThreadId}:`, tErr);
        }
      }

      // Step C: Run 3-Stage AI Lead Intelligence Agent (Signature AI + Domain Website + LinkedIn Cross-Verify)
      const missingCoreInfo =
        !newCompany || !newDesignation || !newCity || !newCountry || !newAddress;

      const shouldRunResearch =
        foundNewOrUpdatedReply ||
        (!isQuick && missingCoreInfo) ||
        (Boolean(newSig && !newSig.includes('💬')) && missingCoreInfo);

      if (shouldRunResearch) {
        const researched = await researchLeadProfile({
          email: primaryEmail,
          firstName: newFirstName,
          lastName: newLastName,
          companyName: newCompany,
          designation: newDesignation,
          countryCode: newCountryCode,
          mobileNumber: newMobile,
          secondaryMobileNumber: newSecondaryMobile,
          city: newCity,
          country: newCountry,
          address: newAddress,
          signature: newSig && !newSig.includes('💬') ? newSig : '',
          replyBody: replyBodyClean,
          replyFromHeader,
          // In quick mode, allow external research on newly received replies; in full mode, enrich all incomplete rows
          enableExternalResearch: !isQuick || foundNewOrUpdatedReply,
        });

        if (researched.companyName && researched.companyName !== newCompany) {
          newCompany = researched.companyName;
          rowNeedsUpdate = true;
        }
        if (researched.firstName && !newFirstName) {
          newFirstName = researched.firstName;
          rowNeedsUpdate = true;
        }
        if (researched.lastName && !newLastName) {
          newLastName = researched.lastName;
          rowNeedsUpdate = true;
        }
        if (researched.designation && researched.designation !== newDesignation) {
          newDesignation = researched.designation;
          rowNeedsUpdate = true;
        }
        if (researched.mobileNumber && researched.mobileNumber !== newMobile) {
          newMobile = researched.mobileNumber;
          rowNeedsUpdate = true;
        }
        if (
          researched.secondaryMobileNumber &&
          researched.secondaryMobileNumber !== newSecondaryMobile
        ) {
          newSecondaryMobile = researched.secondaryMobileNumber;
          rowNeedsUpdate = true;
        }
        if (researched.countryCode && (newMobile || newSecondaryMobile) && researched.countryCode !== newCountryCode) {
          newCountryCode = researched.countryCode;
          rowNeedsUpdate = true;
        }
        if (researched.city && researched.city !== newCity) {
          newCity = researched.city;
          rowNeedsUpdate = true;
        }
        if (researched.country && researched.country !== newCountry) {
          newCountry = researched.country;
          rowNeedsUpdate = true;
        }
        if (researched.address && researched.address !== newAddress) {
          newAddress = researched.address;
          rowNeedsUpdate = true;
        }
      }

      // Step D: Enrich CC Company Name (Column W) if CC exists and Col W is empty
      if (ccCol && ccCol.trim() && !newCcCompanyName && (!isQuick || foundNewOrUpdatedReply)) {
        try {
          const ccSummary = await formatCcCompaniesSummary(ccCol);
          if (ccSummary) {
            newCcCompanyName = ccSummary;
            rowNeedsUpdate = true;
          }
        } catch (ccErr) {
          console.warn('CC company enrichment notice:', ccErr);
        }
      }

      // Step E: Sanitize against sender's personal identifiers
      const sanitized = sanitizeRecipientData(
        {
          signature: newSig,
          companyName: newCompany,
          countryCode: newCountryCode,
          mobileNumber: newMobile,
          secondaryMobileNumber: newSecondaryMobile,
          designation: newDesignation,
          city: newCity,
          country: newCountry,
          address: newAddress,
        },
        userEmail,
        userName,
        primaryEmail
      );

      if (newSig !== (sanitized.signature || '')) {
        newSig = sanitized.signature || '';
        rowNeedsUpdate = true;
      }
      if (newCompany !== (sanitized.companyName || '')) {
        newCompany = sanitized.companyName || '';
        rowNeedsUpdate = true;
      }
      if (newCountryCode !== (sanitized.countryCode || '')) {
        newCountryCode = sanitized.countryCode || '';
        rowNeedsUpdate = true;
      }
      if (newMobile !== (sanitized.mobileNumber || '')) {
        newMobile = sanitized.mobileNumber || '';
        rowNeedsUpdate = true;
      }
      if (newSecondaryMobile !== (sanitized.secondaryMobileNumber || '')) {
        newSecondaryMobile = sanitized.secondaryMobileNumber || '';
        rowNeedsUpdate = true;
      }
      if (newDesignation !== (sanitized.designation || '')) {
        newDesignation = sanitized.designation || '';
        rowNeedsUpdate = true;
      }

      // Step F: Write full 23-column row (A:W) back to Google Sheet
      if (rowNeedsUpdate) {
        const updatedRowValues = leadDataToSheetRow({
          sNo: newSNo,
          companyName: newCompany,
          firstName: newFirstName,
          lastName: newLastName,
          designation: newDesignation,
          emailTo: emailCol,
          countryCode: newCountryCode,
          mobileNumber: newMobile,
          city: newCity,
          country: newCountry,
          address: newAddress,
          ccEmails: ccCol,
          bccEmails: bccCol,
          signature: newSig,
          secondaryMobileNumber: newSecondaryMobile,
          subject: subjectCol,
          messageBody: messageCol,
          attachments: attachmentsCol,
          sentAt: sentAtCol,
          senderEmail: newSenderEmail,
          mailId: newMailId,
          attachmentLink: attachmentLinkCol,
          ccCompanyName: newCcCompanyName,
        });

        try {
          await sheets.spreadsheets.values.update({
            spreadsheetId,
            range: `${targetSheet}!A${sheetRowIndex}:W${sheetRowIndex}`,
            valueInputOption: 'USER_ENTERED',
            requestBody: {
              values: [updatedRowValues],
            },
          });

          updatedCount++;
          updatedLeads.push({
            email: primaryEmail,
            companyName: newCompany,
            hasSignature: Boolean(newSig),
            designation: newDesignation,
            city: newCity,
            country: newCountry,
          });
        } catch (updateErr) {
          console.error(`Failed to update sheet row ${sheetRowIndex}:`, updateErr);
        }
      }
    }

    return NextResponse.json({
      success: true,
      message: `Sync completed! Scanned ${rows.length - 1} leads. Updated ${updatedCount} leads with AI-extracted signatures, designations & locations.`,
      totalScanned: rows.length - 1,
      updatedCount,
      updatedLeads,
    });
  } catch (error: unknown) {
    console.error('Sync replies API error:', error);
    const msg = error instanceof Error ? error.message : 'Unknown sync error';
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
