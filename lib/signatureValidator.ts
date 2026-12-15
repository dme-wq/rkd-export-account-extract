/**
 * Signature & Contact Data Validator
 * Prevents the WebApp sender's own leaked outgoing footer (e.g. Data Management Expert / IT | RKD Furnishings)
 * from polluting external lead rows, while preserving genuine recipient reply signatures
 * (including same-company colleagues or self-testing accounts).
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
 * Checks if a given text or signature is specifically the WebApp sender's leaked outgoing footer
 * rather than a recipient's own reply signature.
 */
export function isSenderSignature({
  signatureText,
  senderEmail,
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

  // If signature explicitly carries recipient's own email (and differs from sender), it's the recipient's signature.
  if (
    cleanRecipientEmail &&
    senderEmail &&
    cleanRecipientEmail !== senderEmail.toLowerCase().trim() &&
    lower.includes(cleanRecipientEmail)
  ) {
    return false;
  }

  // Exact markers of the WebApp's outgoing signature template (DEFAULT_RKD_SIGNATURE)
  if (lower.includes('data management expert')) return true;
  if (lower.includes('it | rkd furnishings')) return true;

  // Both sender dual-numbers together in the same block unambiguously identify the leaked WebApp footer
  if (KNOWN_SENDER_PHONES.every((p) => digitsOnly.includes(p))) {
    return true;
  }

  return false;
}

/**
 * Sanitizes lead / recipient data to guarantee the WebApp's leaked outgoing footer
 * never pollutes recipient fields, while keeping data extracted from a valid reply signature.
 */
export function sanitizeRecipientData<T extends ContactDetails>(
  data: T,
  senderEmail?: string,
  senderName?: string,
  recipientEmail?: string
): T {
  const cleaned = { ...data };
  const sameDomain = sharesCorporateDomain(senderEmail, recipientEmail);
  const hasRealReplySignature = Boolean(
    cleaned.signature &&
      cleaned.signature.trim() &&
      !cleaned.signature.includes('💬') &&
      !isSenderSignature({
        signatureText: cleaned.signature,
        senderEmail,
        senderName,
        recipientEmail,
      })
  );

  // 1. If signature matches the WebApp sender's leaked footer, discard it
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

  // 2. Only block sender's org/phones if there is NO genuine reply signature from the recipient
  if (!hasRealReplySignature && !sameDomain) {
    if (cleaned.companyName) {
      const compLower = cleaned.companyName.toLowerCase();
      if (
        compLower.includes('it | rkd furnishings') ||
        compLower === 'rkd'
      ) {
        cleaned.companyName = '';
      }
    }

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
  }

  // 3. If no mobile number exists, clear country code
  if (!cleaned.mobileNumber && !cleaned.secondaryMobileNumber) {
    cleaned.countryCode = '';
  }

  // 4. Never allow the WebApp sender's specific role ("Data Management Expert") to leak
  if (cleaned.designation && !sameDomain) {
    const desLower = cleaned.designation.toLowerCase();
    if (desLower.includes('data management expert')) {
      cleaned.designation = '';
    }
  }

  return cleaned;
}
