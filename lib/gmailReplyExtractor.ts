// Gmail Incoming Reply and Signature Parser
// Extracts raw reply text, strips quoted replies cleanly, and isolates signature blocks

import { gmail_v1 } from 'googleapis';

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&#x27;/gi, "'");
}

function htmlToReadableText(html: string): string {
  let out = html
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<hr[^>]*>/gi, '\n---\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6]|blockquote)>/gi, '\n')
    .replace(/<\/(td|th)>/gi, ' ')
    .replace(/<[^>]+>/g, '');

  out = decodeHtmlEntities(out);
  return out;
}

function cleanImageAndWhitespaceArtifacts(text: string): string {
  return text
    .replace(/\[image:[^\]]*\]/gi, '')
    .replace(/\u200B|\u200C|\u200D|\uFEFF/g, '')
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Recursively extracts plain text / html text from Gmail message payload parts
 */
export function extractBodyFromMessage(message: gmail_v1.Schema$Message): string {
  if (!message.payload) return message.snippet || '';

  let plainBody = '';
  let htmlBody = '';

  function traverseParts(part: gmail_v1.Schema$MessagePart) {
    if (part.body?.data) {
      const decoded = Buffer.from(part.body.data, 'base64').toString('utf-8');
      if (part.mimeType === 'text/plain' && !plainBody) {
        plainBody = decoded;
      } else if (part.mimeType === 'text/html' && !htmlBody) {
        htmlBody = decoded;
      }
    }

    if (part.parts) {
      for (const subPart of part.parts) {
        traverseParts(subPart);
      }
    }
  }

  traverseParts(message.payload);

  let body = plainBody || (htmlBody ? htmlToReadableText(htmlBody) : '') || message.snippet || '';

  if (/<[a-z][\s\S]*>/i.test(body)) {
    body = htmlToReadableText(body);
  }

  return cleanImageAndWhitespaceArtifacts(body);
}

/**
 * Removes quoted replies (including multi-line wrapped Gmail "On ... wrote:" headers)
 * while preserving any signature block placed BELOW a ">" quoted section.
 */
export function stripQuotedReplies(rawText: string): string {
  const lines = rawText.split(/\r?\n/);
  const cleanLines: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const trimmed = lines[i].trim();
    const nextTrimmed = (lines[i + 1] || '').trim();

    // Gmail quote header: single-line "On ... wrote:" or 2-line wrapped "On ...\nwrote:"
    const isSingleLineQuoteHeader = /^on\s+.+wrote:\s*$/i.test(trimmed);
    const isTwoLineQuoteHeader =
      /^on\s+.+(am|pm|\d{4}|<[^>]+@[^>]+>|at\s+\d)\s*$/i.test(trimmed) &&
      /^.*wrote:\s*$/i.test(nextTrimmed);

    if (isSingleLineQuoteHeader || isTwoLineQuoteHeader) {
      let j = isTwoLineQuoteHeader ? i + 2 : i + 1;

      while (j < lines.length && !lines[j].trim()) {
        j++;
      }

      // If quoted email uses ">" prefixes, skip only the ">" block so any trailing
      // signature placed after the quote (e.g. "--\nName...") is preserved.
      if (j < lines.length && lines[j].trim().startsWith('>')) {
        while (j < lines.length && (lines[j].trim().startsWith('>') || !lines[j].trim())) {
          j++;
        }
        i = j;
        continue;
      }

      // Unquoted inline quote: stop here
      break;
    }

    if (trimmed.startsWith('>')) {
      i++;
      continue;
    }

    // Outlook / Apple Mail header quotes
    if (/^from:\s*.*(sent|date):\s*.*/i.test(trimmed)) break;
    if (/^from:\s*.+@.+/i.test(trimmed) && /^(sent|date|to|subject):/i.test(nextTrimmed)) {
      break;
    }
    if (/^_{8,}$/.test(trimmed) && /^from:/i.test(nextTrimmed)) break;

    // Forwarded / Original message markers
    if (/^-{2,}\s*(forwarded|original)\s+message\s*-{2,}$/i.test(trimmed)) break;

    cleanLines.push(lines[i]);
    i++;
  }

  return cleanLines.join('\n').trim();
}

/**
 * Isolates the recipient's signature block from their reply
 */
export function extractSignatureFromReply(replyText: string): string {
  const clean = stripQuotedReplies(cleanImageAndWhitespaceArtifacts(replyText));
  if (!clean) return '';

  const lines = clean.split(/\r?\n/).map((l) => l.trim());

  // 1. Look for standard explicit sign-off markers
  const signOffPatterns = [
    /^--\s*$/,
    /^(thanks|thank you)(\s*&|\s+and)?\s*(regards|best)?[\s!,.]*$/i,
    /^(best|kind|warm|warmest|sincere|with)?\s*regards[\s!,.]*$/i,
    /^(sincerely|cheers|yours truly|respectfully)[\s!,.]*$/i,
  ];

  for (let i = 0; i < lines.length; i++) {
    for (const pat of signOffPatterns) {
      if (pat.test(lines[i])) {
        const sigLines = lines
          .slice(i)
          .filter((l) => !/^[-_]{4,}$/.test(l))
          .join('\n')
          .trim();
        if (sigLines) return sigLines;
      }
    }
  }

  // 2. No explicit sign-off: scan trailing lines (up to 22) for signature indicators
  const windowStart = Math.max(0, lines.length - 22);
  const trailing = lines.slice(windowStart);

  const greetingOrBodyLine = /^(hi|hello|hey|dear|ok|okay|sure|yes|no|noted|got it|please|kindly|we|i\s+|thank)/i;
  const separatorLine = /^[-_─═]{3,}$/;
  const contactOrOrgIndicator =
    /(\+?\d[\d\s.-]{7,}\d|[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-z]{2,}|https?:\/\/|www\.|\.(com|in|co\.in|org|net|io)\b|pvt\.?\s*ltd|private\s+limited|limited|llp|inc\.?|corp\.?|furnishings|solutions|technologies|enterprises|industries|exports|textiles|mills|\b(director|managing director|ceo|cto|cfo|coo|founder|co-founder|partner|president|vice president|vp|manager|head|lead|executive|officer|consultant|specialist|engineer|designer|analyst)\b|\b\d{6}\b|sector\s+\d+)/i;

  let firstIndicatorIdx = -1;
  for (let i = 0; i < trailing.length; i++) {
    const line = trailing[i];
    if (!line || separatorLine.test(line)) continue;
    if (contactOrOrgIndicator.test(line)) {
      firstIndicatorIdx = i;
      break;
    }
  }

  if (firstIndicatorIdx === -1) {
    return '';
  }

  // Walk backward to include person name / title lines right above the indicator,
  // stopping at a blank line if preceded by a greeting/body sentence or at a greeting line.
  let sigStart = firstIndicatorIdx;
  for (let i = firstIndicatorIdx - 1; i >= 0; i--) {
    const line = trailing[i];
    if (!line) {
      // Blank line: check if there's a short name/title just above? Usually blank line separates body ("Hello\n\nKunal Jain")
      break;
    }
    if (separatorLine.test(line)) {
      sigStart = i;
      continue;
    }
    if (greetingOrBodyLine.test(line) || line.length > 65 || /[.!?]$/.test(line)) {
      break;
    }
    sigStart = i;
  }

  const extracted = trailing
    .slice(sigStart)
    .filter((l) => l && !separatorLine.test(l))
    .join('\n')
    .trim();

  return extracted;
}
