// Powerful Multi-Stage AI Lead Intelligence Agent
// Combines Email Reply/Signature AI, Corporate Domain Website Research,
// and Google/LinkedIn Public Profile Cross-Verification.

import { callGeminiJSON } from './geminiClient';
import {
  extractDetailsFromSignature,
  ExtractedSignatureData,
} from './aiSignatureExtractor';
import {
  extractDomainFromEmail,
  isFreeEmailProvider,
  researchCompanyDomain,
  extractLocationHeuristic,
} from './companyExtractor';

export interface LeadResearchInput {
  email: string;
  firstName?: string;
  lastName?: string;
  companyName?: string;
  designation?: string;
  countryCode?: string;
  mobileNumber?: string;
  secondaryMobileNumber?: string;
  city?: string;
  country?: string;
  address?: string;
  signature?: string;
  replyBody?: string;
  replyFromHeader?: string;
  enableExternalResearch?: boolean;
}

export interface LeadResearchOutput extends ExtractedSignatureData {
  linkedinUrl?: string;
  researchSources: string[];
}

interface LinkedInSearchMatch {
  designation: string;
  companyName: string;
  city: string;
  country: string;
  linkedinUrl: string;
}

const PERSON_CACHE_TTL_MS = 60 * 60 * 1000;
const personResearchCache = new Map<
  string,
  { result: LinkedInSearchMatch; expiresAt: number }
>();

interface WebSearchSnippet {
  title: string;
  url: string;
  snippet: string;
}

function decodeBasicHtml(str: string): string {
  return str
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&#x27;/gi, "'")
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Searches DuckDuckGo HTML public endpoint for LinkedIn / web profile snippets
 * without directly scraping linkedin.com/in (avoids HTTP 999 blocks).
 */
async function searchPublicWebSnippets(query: string): Promise<WebSearchSnippet[]> {
  try {
    const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
    const res = await fetch(url, {
      method: 'GET',
      signal: AbortSignal.timeout(4500),
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        Accept: 'text/html',
        'Accept-Language': 'en-US,en;q=0.9',
      },
    });
    if (!res.ok) return [];
    const html = await res.text();

    const results: WebSearchSnippet[] = [];
    const titleRegex = /<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
    const snippetRegex = /<a[^>]+class="result__snippet"[^>]*>([\s\S]*?)<\/a>/gi;

    const titles: Array<{ url: string; title: string }> = [];
    let tm: RegExpExecArray | null;
    while ((tm = titleRegex.exec(html)) !== null && titles.length < 5) {
      titles.push({
        url: decodeBasicHtml(tm[1]),
        title: decodeBasicHtml(tm[2]),
      });
    }

    const snippets: string[] = [];
    let sm: RegExpExecArray | null;
    while ((sm = snippetRegex.exec(html)) !== null && snippets.length < 5) {
      snippets.push(decodeBasicHtml(sm[1]));
    }

    for (let i = 0; i < titles.length; i++) {
      results.push({
        title: titles[i].title,
        url: titles[i].url,
        snippet: snippets[i] || '',
      });
    }

    return results;
  } catch {
    return [];
  }
}

/**
 * Parses common LinkedIn search result titles:
 * e.g. "Kunal Jain - Director - RKD Furnishings Pvt. Ltd. | LinkedIn"
 * or   "Kunal Jain - Director at RKD Furnishings | LinkedIn"
 */
function parseLinkedInSnippetHeuristic(
  snippets: WebSearchSnippet[],
  fullName: string,
  companyOrDomain: string
): LinkedInSearchMatch | null {
  const nameTokens = fullName.toLowerCase().split(/\s+/).filter((t) => t.length >= 2);
  const companyToken = companyOrDomain
    .toLowerCase()
    .replace(/\.(com|in|co\.in|org|net|io)$/i, '')
    .split(/\s+/)[0];

  for (const item of snippets) {
    const combined = `${item.title} ${item.snippet}`.toLowerCase();
    const isLinkedIn =
      item.url.toLowerCase().includes('linkedin.com/in') ||
      item.title.toLowerCase().includes('linkedin');

    if (!isLinkedIn) continue;

    // Must match at least the person's first/last name
    const nameMatches = nameTokens.every((t) => combined.includes(t));
    if (!nameMatches) continue;

    // If company context is given, prefer matches that mention company/domain
    if (companyToken && companyToken.length >= 3 && !combined.includes(companyToken)) {
      continue;
    }

    // Parse title: "Name - Designation - Company | LinkedIn"
    const cleanTitle = item.title.replace(/\s*\|\s*LinkedIn.*$/i, '').trim();
    const parts = cleanTitle.split(/\s+[-–—|]\s+/).map((p) => p.trim()).filter(Boolean);

    let designation = '';
    let companyName = '';

    if (parts.length >= 3) {
      designation = parts[1];
      companyName = parts[2];
    } else if (parts.length === 2) {
      const second = parts[1];
      const atMatch = second.match(/^(.+?)\s+(?:at|@)\s+(.+)$/i);
      if (atMatch) {
        designation = atMatch[1].trim();
        companyName = atMatch[2].trim();
      } else {
        designation = second;
      }
    }

    const loc = extractLocationHeuristic(`${item.title}\n${item.snippet}`);

    return {
      designation,
      companyName,
      city: loc.city,
      country: loc.country,
      linkedinUrl: item.url,
    };
  }

  return null;
}

/**
 * Searches Google & LinkedIn (via Gemini Google Search Grounding + DuckDuckGo snippets)
 * to find and cross-verify Designation, Company, City, and Country for a lead.
 */
export async function researchPersonLinkedInAndWeb({
  firstName,
  lastName,
  companyName,
  email,
}: {
  firstName: string;
  lastName: string;
  companyName: string;
  email: string;
}): Promise<LinkedInSearchMatch | null> {
  const fullName = `${firstName} ${lastName}`.trim();
  const domain = extractDomainFromEmail(email);
  const companyOrDomain = companyName || (!isFreeEmailProvider(domain) ? domain : '');

  if (!fullName || !companyOrDomain) {
    return null;
  }

  const cacheKey = `${fullName.toLowerCase()}|${companyOrDomain.toLowerCase()}`;
  const cached = personResearchCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.result;
  }

  let match: LinkedInSearchMatch = {
    designation: '',
    companyName: '',
    city: '',
    country: '',
    linkedinUrl: '',
  };

  // Run DuckDuckGo public LinkedIn search and Gemini Google Search Grounding in parallel
  const ddgQuery = `"${fullName}" "${companyOrDomain}" site:linkedin.com/in`;
  const [ddgSnippets, geminiSearchRes] = await Promise.all([
    searchPublicWebSnippets(ddgQuery),
    callGeminiJSON<{
      verified?: boolean;
      designation?: string;
      companyName?: string;
      city?: string;
      country?: string;
      linkedinUrl?: string;
    }>(
      `Search Google and LinkedIn (site:linkedin.com/in) to cross-verify the professional profile of:
- Name: "${fullName}"
- Company / Domain: "${companyOrDomain}" ${domain ? `(email domain: ${domain})` : ''}

Only return details if you find a confident match for this exact person at this company/domain.
Return ONLY valid JSON with these exact keys (use "" if not verified):
{
  "verified": true,
  "designation": "exact current job title/designation (e.g., Director, CEO, Manager)",
  "companyName": "verified company name",
  "city": "city from LinkedIn or company profile",
  "country": "country from LinkedIn or company profile",
  "linkedinUrl": "linkedin.com/in/... URL if found"
}`,
      { useGoogleSearch: true, temperature: 0.1, maxOutputTokens: 450, timeoutMs: 9000 }
    ),
  ]);

  if (geminiSearchRes?.verified !== false && geminiSearchRes) {
    if (geminiSearchRes.designation) match.designation = geminiSearchRes.designation.trim();
    if (geminiSearchRes.companyName) match.companyName = geminiSearchRes.companyName.trim();
    if (geminiSearchRes.city) match.city = geminiSearchRes.city.trim();
    if (geminiSearchRes.country) match.country = geminiSearchRes.country.trim();
    if (geminiSearchRes.linkedinUrl) match.linkedinUrl = geminiSearchRes.linkedinUrl.trim();
  }

  // Also parse or AI-analyze DuckDuckGo LinkedIn snippets to fill or cross-verify
  if (ddgSnippets.length > 0 && (!match.designation || !match.city || !match.country)) {
    const heuristicMatch = parseLinkedInSnippetHeuristic(
      ddgSnippets,
      fullName,
      companyOrDomain
    );
    if (heuristicMatch) {
      if (!match.designation && heuristicMatch.designation) match.designation = heuristicMatch.designation;
      if (!match.companyName && heuristicMatch.companyName) match.companyName = heuristicMatch.companyName;
      if (!match.city && heuristicMatch.city) match.city = heuristicMatch.city;
      if (!match.country && heuristicMatch.country) match.country = heuristicMatch.country;
      if (!match.linkedinUrl && heuristicMatch.linkedinUrl) match.linkedinUrl = heuristicMatch.linkedinUrl;
    } else {
      // Ask Gemini (without search tool) to cross-verify the raw DuckDuckGo snippets
      const snippetsText = ddgSnippets
        .map((s, idx) => `[${idx + 1}] ${s.title}\nURL: ${s.url}\nSnippet: ${s.snippet}`)
        .join('\n\n');

      const aiSnippetVerify = await callGeminiJSON<{
        verified?: boolean;
        designation?: string;
        companyName?: string;
        city?: string;
        country?: string;
        linkedinUrl?: string;
      }>(
        `Cross-verify if any of these search results match "${fullName}" at "${companyOrDomain}":
"""
${snippetsText}
"""
Return ONLY valid JSON:
{
  "verified": true/false,
  "designation": "",
  "companyName": "",
  "city": "",
  "country": "",
  "linkedinUrl": ""
}`,
        { temperature: 0.1, maxOutputTokens: 350 }
      );

      if (aiSnippetVerify?.verified) {
        if (!match.designation && aiSnippetVerify.designation) match.designation = aiSnippetVerify.designation.trim();
        if (!match.companyName && aiSnippetVerify.companyName) match.companyName = aiSnippetVerify.companyName.trim();
        if (!match.city && aiSnippetVerify.city) match.city = aiSnippetVerify.city.trim();
        if (!match.country && aiSnippetVerify.country) match.country = aiSnippetVerify.country.trim();
        if (!match.linkedinUrl && aiSnippetVerify.linkedinUrl) match.linkedinUrl = aiSnippetVerify.linkedinUrl.trim();
      }
    }
  }

  personResearchCache.set(cacheKey, {
    result: match,
    expiresAt: Date.now() + PERSON_CACHE_TTL_MS,
  });

  return match;
}

/**
 * Full 3-Stage AI Lead Intelligence Pipeline:
 * 1) Reply / Signature AI Extraction
 * 2) Corporate Domain Website Research (Company, Address, City, Country)
 * 3) LinkedIn & Web Profile Cross-Verification (Designation, City, Country, Company)
 */
export async function researchLeadProfile(
  input: LeadResearchInput
): Promise<LeadResearchOutput> {
  const sources: string[] = [];

  let firstName = (input.firstName || '').trim();
  let lastName = (input.lastName || '').trim();
  let companyName = (input.companyName || '').trim();
  let designation = (input.designation || '').trim();
  let countryCode = (input.countryCode || '').trim();
  let mobileNumber = (input.mobileNumber || '').trim();
  let secondaryMobileNumber = (input.secondaryMobileNumber || '').trim();
  let city = (input.city || '').trim();
  let country = (input.country || '').trim();
  let address = (input.address || '').trim();
  let linkedinUrl = '';

  // Stage 1: Email Reply & Signature Extraction
  if (input.signature || input.replyBody) {
    const sigData = await extractDetailsFromSignature(
      input.signature || '',
      input.email,
      {
        fullReplyText: input.replyBody,
        fromHeader: input.replyFromHeader,
      }
    );

    if (sigData.companyName && !companyName) companyName = sigData.companyName;
    if (sigData.firstName && !firstName) firstName = sigData.firstName;
    if (sigData.lastName && !lastName) lastName = sigData.lastName;
    if (sigData.designation && !designation) designation = sigData.designation;
    if (sigData.mobileNumber && !mobileNumber) mobileNumber = sigData.mobileNumber;
    if (sigData.secondaryMobileNumber && !secondaryMobileNumber) {
      secondaryMobileNumber = sigData.secondaryMobileNumber;
    }
    if (sigData.countryCode && (mobileNumber || secondaryMobileNumber)) {
      countryCode = sigData.countryCode;
    }
    if (sigData.city && !city) city = sigData.city;
    if (sigData.country && !country) country = sigData.country;
    if (sigData.address && !address) address = sigData.address;

    sources.push('email-signature');
  }

  const enableExternal = input.enableExternalResearch !== false;

  // Stage 2: Corporate Domain Website Research (if Company, Address, City, or Country is still missing)
  if (
    enableExternal &&
    input.email &&
    !isFreeEmailProvider(input.email) &&
    (!companyName || !address || !city || !country)
  ) {
    try {
      const domainData = await researchCompanyDomain(input.email);
      if (domainData.companyName && !companyName) companyName = domainData.companyName;
      if (domainData.address && !address) address = domainData.address;
      if (domainData.city && !city) city = domainData.city;
      if (domainData.country && !country) country = domainData.country;
      sources.push(`domain-${domainData.source}`);
    } catch (err) {
      console.warn('Domain website research error:', err);
    }
  }

  // Stage 3: LinkedIn & Web Cross-Verification (when Name + Company/Domain are known and Designation/City/Country missing)
  if (
    enableExternal &&
    firstName &&
    (companyName || (input.email && !isFreeEmailProvider(input.email))) &&
    (!designation || !city || !country || !companyName)
  ) {
    try {
      const liMatch = await researchPersonLinkedInAndWeb({
        firstName,
        lastName,
        companyName,
        email: input.email,
      });
      if (liMatch) {
        if (liMatch.designation && !designation) designation = liMatch.designation;
        if (liMatch.companyName && !companyName) companyName = liMatch.companyName;
        if (liMatch.city && !city) city = liMatch.city;
        if (liMatch.country && !country) country = liMatch.country;
        if (liMatch.linkedinUrl) linkedinUrl = liMatch.linkedinUrl;
        if (liMatch.designation || liMatch.city || liMatch.country) {
          sources.push('linkedin-web');
        }
      }
    } catch (err) {
      console.warn('LinkedIn/Web cross-verification error:', err);
    }
  }

  return {
    companyName,
    firstName,
    lastName,
    designation,
    countryCode,
    mobileNumber,
    secondaryMobileNumber,
    city,
    country,
    address,
    linkedinUrl,
    researchSources: sources,
  };
}
