// AI Smart Signature Extractor using Gemini API + Intelligent Fallback Parser
// Extracts Company, Name, Designation, Phones, Country Code, City, Country & Address

import { callGeminiJSON } from './geminiClient';
import {
  extractCompanyFromEmailDomain,
  extractLocationHeuristic,
} from './companyExtractor';

export interface ExtractedSignatureData {
  companyName: string;
  countryCode: string;
  mobileNumber: string;
  secondaryMobileNumber: string;
  designation: string;
  firstName?: string;
  lastName?: string;
  city: string;
  country: string;
  address: string;
}

export interface SignatureExtractionContext {
  fullReplyText?: string;
  fromHeader?: string;
}

export async function extractDetailsFromSignature(
  signatureText: string,
  fallbackEmail?: string,
  context: SignatureExtractionContext = {}
): Promise<ExtractedSignatureData> {
  const cleanSig = (signatureText || '').replace(/\[image:[^\]]*\]/gi, '').trim();
  const cleanReply = (context.fullReplyText || '').replace(/\[image:[^\]]*\]/gi, '').trim();

  if (!cleanSig && !cleanReply) {
    let companyName = '';
    if (fallbackEmail) {
      try {
        const domainResult = await extractCompanyFromEmailDomain(fallbackEmail);
        if (domainResult.companyName) {
          companyName = domainResult.companyName;
        }
      } catch (err) {
        console.warn('Fallback domain company extract error:', err);
      }
    }

    return {
      companyName,
      countryCode: '',
      mobileNumber: '',
      secondaryMobileNumber: '',
      designation: '',
      city: '',
      country: '',
      address: '',
    };
  }

  let result: ExtractedSignatureData | null = null;

  // 1. Try Gemini AI with full signature + cleaned reply context
  const promptPayload = [
    cleanSig ? `EMAIL SIGNATURE:\n"""\n${cleanSig}\n"""` : '',
    cleanReply && cleanReply !== cleanSig
      ? `FULL CLEANED REPLY BODY:\n"""\n${cleanReply.slice(0, 2500)}\n"""`
      : '',
    context.fromHeader ? `FROM HEADER: ${context.fromHeader}` : '',
    fallbackEmail ? `RECIPIENT EMAIL: ${fallbackEmail}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');

  const aiParsed = await callGeminiJSON<Partial<ExtractedSignatureData>>(
    `You are an expert B2B contact intelligence parser. Extract business contact details from the recipient's email reply/signature below.

${promptPayload}

Rules:
- "designation" MUST be the person's job title/role (e.g., "Director", "CEO", "Sales Manager", "Head of IT"). NEVER put a street address or company name into "designation".
- "address" MUST be the physical office/street address if present (exclude icons/markers like "[image: address]").
- "city" and "country" MUST be extracted from the address or location mentions (e.g., for "#262-263, Sector 29 Part 2, HUDA, Panipat, 132103, Haryana, India", city is "Panipat", country is "India").
- "countryCode" MUST include the "+" symbol (e.g., "+91") when a phone number is present.
- "mobileNumber" and "secondaryMobileNumber" should NOT repeat the country code prefix.
- Return ONLY a raw JSON object with these exact keys (use "" for missing fields):
{
  "companyName": "",
  "firstName": "",
  "lastName": "",
  "designation": "",
  "countryCode": "",
  "mobileNumber": "",
  "secondaryMobileNumber": "",
  "city": "",
  "country": "",
  "address": ""
}`,
    { temperature: 0.1, maxOutputTokens: 500 }
  );

  if (aiParsed) {
    const mobile = (aiParsed.mobileNumber || '').trim();
    const secondaryMobile = (aiParsed.secondaryMobileNumber || '').trim();
    result = {
      companyName: (aiParsed.companyName || '').trim(),
      countryCode:
        mobile || secondaryMobile
          ? (aiParsed.countryCode || '+91').trim()
          : '',
      mobileNumber: mobile,
      secondaryMobileNumber: secondaryMobile,
      designation: (aiParsed.designation || '').trim(),
      firstName: (aiParsed.firstName || '').trim(),
      lastName: (aiParsed.lastName || '').trim(),
      city: (aiParsed.city || '').trim(),
      country: (aiParsed.country || '').trim(),
      address: (aiParsed.address || '').trim(),
    };
  }

  // 2. Intelligent Rule-based Heuristic Parser (Instant & Reliable Fallback + Cross-fill)
  const heuristic = parseSignatureHeuristic(cleanSig || cleanReply, fallbackEmail);
  if (!result) {
    result = heuristic;
  } else {
    // Fill any field Gemini left blank using heuristic
    if (!result.companyName && heuristic.companyName) result.companyName = heuristic.companyName;
    if (!result.designation && heuristic.designation) result.designation = heuristic.designation;
    if (!result.mobileNumber && heuristic.mobileNumber) result.mobileNumber = heuristic.mobileNumber;
    if (!result.secondaryMobileNumber && heuristic.secondaryMobileNumber) {
      result.secondaryMobileNumber = heuristic.secondaryMobileNumber;
    }
    if (!result.countryCode && heuristic.countryCode && (result.mobileNumber || result.secondaryMobileNumber)) {
      result.countryCode = heuristic.countryCode;
    }
    if (!result.city && heuristic.city) result.city = heuristic.city;
    if (!result.country && heuristic.country) result.country = heuristic.country;
    if (!result.address && heuristic.address) result.address = heuristic.address;
    if (!result.firstName && heuristic.firstName) result.firstName = heuristic.firstName;
    if (!result.lastName && heuristic.lastName) result.lastName = heuristic.lastName;
  }

  // 3. Fallback: If companyName is still empty, extract from recipient email domain
  if ((!result.companyName || !result.companyName.trim()) && fallbackEmail) {
    try {
      const domainResult = await extractCompanyFromEmailDomain(fallbackEmail);
      if (domainResult.companyName) {
        result.companyName = domainResult.companyName;
      }
    } catch {
      // Ignore
    }
  }

  return result;
}

const DESIGNATION_REGEX =
  /\b(managing\s+director|executive\s+director|director|chief\s+\w+\s+officer|ceo|cto|cfo|coo|cmo|cio|founder|co-founder|owner|proprietor|president|vice\s+president|vp|avp|general\s+manager|assistant\s+manager|senior\s+manager|manager|head\s+of\s+[\w\s&]+|head|team\s+lead|lead|executive|officer|specialist|consultant|engineer|developer|architect|designer|analyst|data\s+analysis|business\s+analysis|associate|coordinator|supervisor)\b/i;

const COMPANY_SUFFIX_REGEX =
  /\b(pvt\.?\s*ltd\.?|private\s+limited|ltd\.?|limited|llp|inc\.?|incorporated|corp\.?|corporation|enterprises|furnishings|technologies|solutions|group|industries|co\.|exports|textiles|mills|logistics|international|services|systems|studios|labs)\b/i;

const ADDRESS_LIKELY_REGEX =
  /(#\d+|sector\s+\d+|plot\s*(no\.?)?|road|street|floor|tower|building|complex|industrial|huda|phase|nagar|vihar|colony|\b\d{6}\b)/i;

export function parseSignatureHeuristic(
  text: string,
  fallbackEmail = ''
): ExtractedSignatureData {
  const cleanedText = (text || '').replace(/\[image:[^\]]*\]/gi, '').trim();
  const lines = cleanedText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => Boolean(l) && !/^[-_─═]{2,}$/.test(l));

  let countryCode = '';
  const phones: string[] = [];

  // 1. Extract phone numbers & country code (avoid matching 6-digit PIN codes or street numbers)
  for (const line of lines) {
    // Strip 6-digit PIN codes surrounded by commas/spaces before phone scanning
    const lineForPhone = line.replace(/,\s*\d{6}\b/g, '');
    const matches = lineForPhone.match(/(?:\+\d{1,3}[\s.-]?)?(?:\(?\d{2,5}\)?[\s.-]?)?\d{4,5}[\s.-]?\d{4,6}/g);
    if (matches) {
      for (const m of matches) {
        const clean = m.trim();
        const ccMatch = clean.match(/^(\+\d{1,3})/);
        if (ccMatch) countryCode = ccMatch[1];

        let digits = clean.replace(/\D/g, '');
        if (ccMatch) {
          const ccDigits = ccMatch[1].replace(/\D/g, '');
          digits = digits.slice(ccDigits.length);
        } else if (digits.length === 12 && digits.startsWith('91')) {
          countryCode = countryCode || '+91';
          digits = digits.slice(2);
        }

        if (digits.length >= 8 && digits.length <= 12 && !phones.includes(digits)) {
          phones.push(digits);
        }
      }
    }
  }

  // 2. Extract Company Name
  let companyName = '';
  for (const line of lines) {
    if (ADDRESS_LIKELY_REGEX.test(line) && !COMPANY_SUFFIX_REGEX.test(line)) continue;
    if (COMPANY_SUFFIX_REGEX.test(line)) {
      if (line.includes('|')) {
        const parts = line.split('|').map((p) => p.trim());
        const compPart = parts.find((p) => COMPANY_SUFFIX_REGEX.test(p)) || parts[parts.length - 1];
        companyName = compPart;
      } else {
        companyName = line.trim();
      }
      break;
    }
  }

  // 3. Extract Designation (never pick an address line, email, or URL)
  let designation = '';
  for (const line of lines) {
    if (
      line.includes('@') ||
      /https?:\/\/|www\./i.test(line) ||
      ADDRESS_LIKELY_REGEX.test(line)
    ) {
      continue;
    }

    if (line.includes('|')) {
      const parts = line.split('|').map((p) => p.trim());
      const desPart = parts.find(
        (p) => DESIGNATION_REGEX.test(p) && !COMPANY_SUFFIX_REGEX.test(p)
      );
      if (desPart) {
        designation = desPart;
        break;
      }
    } else if (DESIGNATION_REGEX.test(line) && !COMPANY_SUFFIX_REGEX.test(line) && line.length <= 70) {
      designation = line.trim();
      break;
    }
  }

  // 4. Extract Address, City, Country
  const loc = extractLocationHeuristic(cleanedText, fallbackEmail.split('@')[1] || '');

  // 5. Extract First & Last Name
  let firstName = '';
  let lastName = '';
  for (const line of lines.slice(0, 4)) {
    const candidate = line.replace(/^(mr\.|mrs\.|ms\.|dr\.)\s*/i, '').trim();
    if (
      candidate &&
      !candidate.includes('@') &&
      !candidate.includes('http') &&
      !/\d/.test(candidate) &&
      !DESIGNATION_REGEX.test(candidate) &&
      !COMPANY_SUFFIX_REGEX.test(candidate) &&
      !/^(thanks|thank you|regards|best|warm|kind|hello|hi|dear)/i.test(candidate)
    ) {
      const nameParts = candidate.split(/\s+/).filter(Boolean);
      if (nameParts.length >= 2 && nameParts.length <= 4) {
        firstName = nameParts[0];
        lastName = nameParts.slice(1).join(' ');
        break;
      } else if (nameParts.length === 1 && !firstName) {
        firstName = nameParts[0];
      }
    }
  }

  const primaryMobile = phones[0] || '';
  const secMobile = phones[1] || '';

  return {
    companyName,
    countryCode: primaryMobile || secMobile ? countryCode || '+91' : '',
    mobileNumber: primaryMobile,
    secondaryMobileNumber: secMobile,
    designation,
    firstName,
    lastName,
    city: loc.city,
    country: loc.country,
    address: loc.address,
  };
}
