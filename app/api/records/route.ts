import { NextRequest, NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/app/api/auth/[...nextauth]/route';
import { google } from 'googleapis';
import { getGoogleOAuth2Client } from '@/lib/googleAuth';
import {
  getSpreadsheetId,
  resolveTargetSheetTitle,
  SHEET_COL,
  SHEET_RANGE_ALL,
  sheetRowToRecord,
} from '@/lib/sheetSchema';

export async function GET(req: NextRequest) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !session.accessToken || session.error === 'RefreshAccessTokenError') {
      return NextResponse.json({ error: 'Unauthorized: Session expired' }, { status: 401 });
    }

    const { searchParams } = new URL(req.url);
    const page = parseInt(searchParams.get('page') || '1', 10);
    const limit = parseInt(searchParams.get('limit') || '20', 10);

    const oauth2Client = getGoogleOAuth2Client(session);
    const sheets = google.sheets({ version: 'v4', auth: oauth2Client });
    const spreadsheetId = getSpreadsheetId();
    const targetSheet = await resolveTargetSheetTitle(sheets, spreadsheetId);

    const response = await sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${targetSheet}!${SHEET_RANGE_ALL}`,
    });

    const rows = response.data.values || [];
    const dataRows = rows.slice(1); // Skip header row

    // Filter strictly by currently logged-in user (Sender Email ID in Column T / index 19)
    const currentUserEmail = (session.user?.email || '').trim().toLowerCase();
    const userRows = dataRows.filter((row) => {
      const senderEmail = (row[SHEET_COL.SENDER_EMAIL] || '').trim().toLowerCase();
      if (senderEmail) {
        return senderEmail === currentUserEmail;
      }
      // Fallback for rows without Sender Email ID
      return currentUserEmail === 'dme@rkd.in';
    });

    // Reverse for newest first
    const reversed = [...userRows].reverse();

    const start = (page - 1) * limit;
    const paginated = reversed.slice(start, start + limit);

    const records = paginated.map((row, index) =>
      sheetRowToRecord(row, start + index + 1)
    );

    return NextResponse.json({
      records,
      total: userRows.length,
      page,
      limit,
      totalPages: Math.ceil(userRows.length / limit),
    });
  } catch (error: unknown) {
    console.error('Get records error:', error);
    const errMessage = error instanceof Error ? error.message : 'Failed to fetch records';
    return NextResponse.json({ error: errMessage }, { status: 500 });
  }
}
