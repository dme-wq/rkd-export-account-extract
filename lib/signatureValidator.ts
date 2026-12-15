/**
 * Signature & Contact Data Validator
 * Ensures sender's own personal signature, phone numbers, or quoted footer
 * NEVER leak into recipient lead columns, while preserving legitimate recipient
 * signatures even when sender and recipient share the same corporate domain.
 */

import { extractDomainFromEmail, isFreeEmailProvider } from './companyExtractor';

export interface ContactDetails {
  companyName?: string;
  countryCode?: string;
  mobileNumber?: string;
  secondaryMobileNumber?: string;
  designation?: string;
  signature?: string;
  firstName?: string;
  lastName?: string;
  city?: string;
  country?: string;
  address?: string;
}

const KNOWN_SENDER_PHONES = ['9882830548', '7018218843'];

function sharesCorporateDomain(senderEmail?: string, recipientEmail?: string): boolean {
  if (!senderEmail || !recipientEmail) return false;
  const sDom = extractDomainFromEmail(senderEmail);
  const rDom = extractDomainFromEmail(recipientEmail);
  return Boolean(sDom && rDom && !isFreeEmailProvider(sDom) && sDom === rDom);
}

/**
 * Checks if a given text or signature belongs specifically to the sender / current user
 * rather than the recipient.
 */
export function isSenderSignature({
  signatureText,
  senderEmail,
  senderName,
  recipientEmail,
}: {
  signatureText: string;
  senderEmail?: string;
  senderName?: string;
  recipientEmail?: string;
}): boolean {
  if (!signatureText || !signatureText.trim()) return false;
  const lower = signatureText.toLowerCase();
  const digitsOnly = signatureText.replace(/\D/g, '');
  const cleanRecipientEmail = (recipientEmail || '').toLowerCase().trim();

  // If the signature explicitly contains the recipient's own email address (and it differs from sender),
  // it belongs to the recipient.
  if (
    cleanRecipientEmail &&
    senderEmail &&
    cleanRecipientEmail !== senderEmail.toLowerCase().trim() &&
    lower.includes(cleanRecipientEmail)
  ) {
    return false;
  }

  // 1. Check sender's unique email
  if (senderEmail && senderEmail.trim()) {
    const cleanEmail = senderEmail.toLowerCase().trim();
    if (lower.includes(cleanEmail)) return true;
    const prefix = cleanEmail.split('@')[0];
    if (prefix.length >= 5 && lower.includes(prefix) && (!cleanRecipientEmail || !cleanRecipientEmail.includes(prefix))) {
      return true;
    }
  }

  // 2. Check sender's specific phone numbers
  if (KNOWN_SENDER_PHONES.some((p) => digitsOnly.includes(p))) {
    return true;
  }

  // 3. Check sender's exact name + role combination
  if (senderName && senderName.trim().length >= 4) {
    const sName = senderName.toLowerCase().trim();
    if (lower.includes(sName) && (!cleanRecipientEmail || sName !== cleanRecipientEmail.split('@')[0])) {
      return true;
    }
  }
  if (lower.includes('lucky saini') || lower.includes('data management expert')) {
    return true;
  }

  // 4. Only block sender organization keywords if recipient is on a DIFFERENT domain
  if (!sharesCorporateDomain(senderEmail, recipientEmail)) {
    const senderOrgKeywords = [
      'it | rkd furnishings',
      'rkd furnishings',
      'rkd-furnishings',
      'www.rkd.in',
    ];
    for (const kw of senderOrgKeywords) {
      if (lower.includes(kw)) return true;
    }
  }

  return false;
}

/**
 * Sanitizes lead / recipient data to guarantee sender personal details never leak into the sheet.
 */
export function sanitizeRecipientData<T extends ContactDetails>(
  data: T,
  senderEmail?: string,
  senderName?: string,
  recipientEmail?: string
): T {
  const cleaned = { ...data };
  const sameDomain = sharesCorporateDomain(senderEmail, recipientEmail);

  // 1. If signature belongs to sender, discard it
  if (
    cleaned.signature &&
    isSenderSignature({
      signatureText: cleaned.signature,
      senderEmail,
      senderName,
      recipientEmail,
    })
  ) {
    cleaned.signature = '';
  }

  // 2. Only discard sender's company name if recipient is NOT from the same corporate domain
  if (cleaned.companyName && !sameDomain) {
    const compLower = cleaned.companyName.toLowerCase();
    if (
      compLower.includes('rkd furnishings') ||
      compLower.includes('rkd.in') ||
      compLower === 'rkd' ||
      compLower === 'rk furnishings' ||
      compLower.includes('rk dyeing') ||
      compLower.includes('rkdyeing')
    ) {
      cleaned.companyName = '';
    }
  }

  // 3. If mobile matches sender's personal numbers, discard it
  if (cleaned.mobileNumber) {
    const digits = cleaned.mobileNumber.replace(/\D/g, '');
    if (KNOWN_SENDER_PHONES.some((d) => digits.includes(d))) {
      cleaned.mobileNumber = '';
    }
  }
  if (cleaned.secondaryMobileNumber) {
    const digits = cleaned.secondaryMobileNumber.replace(/\D/g, '');
    if (KNOWN_SENDER_PHONES.some((d) => digits.includes(d))) {
      cleaned.secondaryMobileNumber = '';
    }
  }

  // 4. If no mobile number exists, clear country code unless country was explicitly extracted
  if (!cleaned.mobileNumber && !cleaned.secondaryMobileNumber) {
    cleaned.countryCode = '';
  }

  // 5. If designation matches sender's specific role ("Data Management Expert") and recipient is external
  if (cleaned.designation && !sameDomain) {
    const desLower = cleaned.designation.toLowerCase();
    if (desLower.includes('data management expert')) {
      cleaned.designation = '';
    }
  }

  return cleaned;
}
