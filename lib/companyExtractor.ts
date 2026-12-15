// Intelligent Email Domain & Corporate Company Research Agent
// Researches domain websites (homepage + contact/about pages, JSON-LD, footers),
// uses Gemini AI + Search Grounding, and falls back to smart NLP/address heuristics.

import { callGeminiJSON } from './geminiClient';

export const FREE_EMAIL_DOMAINS = new Set([
  'gmail.com',
  'googlemail.com',
  'yahoo.com',
  'yahoo.co.in',
  'yahoo.co.uk',
  'yahoo.ca',
  'ymail.com',
  'rocketmail.com',
  'hotmail.com',
  'outlook.com',
  'live.com',
  'msn.com',
  'icloud.com',
  'me.com',
  'mac.com',
  'aol.com',
  'zoho.com',
  'zohomail.com',
  'proton.me',
  'protonmail.com',
  'mail.com',
  'gmx.com',
  'gmx.net',
  'rediffmail.com',
  'yandex.com',
  'yandex.ru',
  'fastmail.com',
]);

export interface CompanyExtractionResult {
  isCompanyEmail: boolean;
  companyName: string;
  domain: string;
  websiteTitle?: string;
  source: 'website' | 'ai' | 'heuristic' | 'none';
}

export interface CompanyDeepResearchResult {
  isCompanyEmail: boolean;
  companyName: string;
  domain: string;
  address: string;
  city: string;
  country: string;
  phone?: string;
  websiteTitle?: string;
  source: 'website' | 'ai' | 'heuristic' | 'none';
}

const DOMAIN_CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour
const domainResearchCache = new Map<
  string,
  { result: CompanyDeepResearchResult; expiresAt: number }
>();

export function extractDomainFromEmail(email: string): string {
  if (!email || !email.includes('@')) return '';
  const parts = email.trim().toLowerCase().split('@');
  return parts.length > 1 ? parts[1].trim() : '';
}

export function isFreeEmailProvider(emailOrDomain: string): boolean {
  const domain = emailOrDomain.includes('@')
    ? extractDomainFromEmail(emailOrDomain)
    : emailOrDomain.trim().toLowerCase();
  return FREE_EMAIL_DOMAINS.has(domain);
}

/**
 * Normalizes domain slug into a clean business/company name using NLP rules.
 */
export function cleanDomainHeuristic(domain: string): string {
  const base = domain
    .replace(/^www\./i, '')
    .replace(/\.(co\.[a-z]{2}|[a-z]{2,8}(\.[a-z]{2})?)$/i, '')
    .trim();

  let name = base.replace(/[-_.]+/g, ' ');

  const patterns: [RegExp, string][] = [
    [/\brk\s*dyeing\b/i, 'RK Dyeing'],
    [/\brkd\s*furnishings\b/i, 'RKD Furnishings'],
    [/\brkd\b/i, 'RKD'],
    [/\btata\s*motors\b/i, 'Tata Motors'],
    [/\btata\s*steel\b/i, 'Tata Steel'],
    [/\btata\s*consultancy\b/i, 'Tata Consultancy Services'],
    [
      /\b(\w+)(dyeing|textiles|furnishings|solutions|technologies|tech|group|industries|motors|steel|software|exports|international|logistics|fabrics|mills|retail|global)\b/i,
      '$1 $2',
    ],
  ];

  for (const [rgx, rep] of patterns) {
    if (rgx.test(name)) {
      name = name.replace(rgx, rep);
      break;
    }
  }

  name = name
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => {
      if (/^(rk|rkd|it|ai|tata|ibm|hcl|tcs|hp|lg|bmw|pvt|ltd)$/i.test(w)) {
        return w.toUpperCase();
      }
      return w.charAt(0).toUpperCase() + w.slice(1);
    })
    .join(' ');

  return name;
}

const FETCH_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
};

async function fetchHtmlSafe(url: string, timeoutMs = 4000): Promise<string> {
  try {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: FETCH_HEADERS,
      redirect: 'follow',
    });
    if (!res.ok) return '';
    const contentType = res.headers.get('content-type') || '';
    if (contentType && !contentType.includes('html') && !contentType.includes('text')) {
      return '';
    }
    return await res.text();
  } catch {
    return '';
  }
}

function extractMetaAndTitle(html: string): { siteName: string; description: string } {
  let siteName = '';
  const ogMatch =
    html.match(/<meta[^>]+property=["']og:site_name["'][^>]+content=["']([^"']+)["']/i) ||
    html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:site_name["']/i);

  if (ogMatch?.[1]?.trim()) {
    const candidate = ogMatch[1].trim();
    if (candidate.length >= 2 && candidate.length <= 70) {
      siteName = candidate;
    }
  }

  if (!siteName) {
    const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
    if (titleMatch?.[1]?.trim()) {
      const parts = titleMatch[1].trim().split(/[|\-—–•:]+/);
      const brandPart = (parts[0] || '').trim();
      if (
        brandPart.length >= 2 &&
        brandPart.length <= 60 &&
        !/^(home|welcome|index|untitled|official site|loading|access denied|just a moment|403|404)$/i.test(
          brandPart
        )
      ) {
        siteName = brandPart;
      }
    }
  }

  const descMatch =
    html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i) ||
    html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+name=["']description["']/i);
  const description = descMatch?.[1]?.trim() || '';

  return { siteName, description };
}

interface JsonLdOrgInfo {
  name?: string;
  address?: string;
  city?: string;
  country?: string;
  phone?: string;
}

function decodeHtmlBasic(str: string): string {
  return str
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&#x27;/gi, "'")
    .replace(/[ \t]+/g, ' ')
    .trim();
}

function isLikelyPhysicalAddress(val: string): boolean {
  const clean = decodeHtmlBasic(val);
  if (clean.length < 12 || clean.length > 220) return false;
  if (/^(let's connect|contact us|get in touch|reach us|follow us)/i.test(clean)) return false;
  return /\d/.test(clean) || /,/.test(clean);
}

function extractJsonLdOrg(html: string): JsonLdOrgInfo {
  const result: JsonLdOrgInfo = {};
  const scriptMatches = html.matchAll(
    /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi
  );

  function inspectNode(node: unknown) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach(inspectNode);
      return;
    }
    const obj = node as Record<string, unknown>;
    if (obj['@graph']) inspectNode(obj['@graph']);

    const typeVal = String(obj['@type'] || '').toLowerCase();
    if (
      typeVal.includes('organization') ||
      typeVal.includes('localbusiness') ||
      typeVal.includes('corporation') ||
      typeVal.includes('store') ||
      obj.address
    ) {
      if (!result.name && typeof obj.name === 'string') {
        result.name = obj.name.trim();
      }
      if (!result.phone && typeof obj.telephone === 'string') {
        result.phone = obj.telephone.trim();
      }
      if (obj.address) {
        const addrObj = Array.isArray(obj.address) ? obj.address[0] : obj.address;
        if (typeof addrObj === 'string') {
          const decodedAddr = decodeHtmlBasic(addrObj);
          if (!result.address && isLikelyPhysicalAddress(decodedAddr)) {
            result.address = decodedAddr;
          }
        } else if (addrObj && typeof addrObj === 'object') {
          const a = addrObj as Record<string, unknown>;
          const street = typeof a.streetAddress === 'string' ? decodeHtmlBasic(a.streetAddress) : '';
          const city = typeof a.addressLocality === 'string' ? decodeHtmlBasic(a.addressLocality) : '';
          const region = typeof a.addressRegion === 'string' ? decodeHtmlBasic(a.addressRegion) : '';
          const postal = typeof a.postalCode === 'string' ? decodeHtmlBasic(a.postalCode) : '';
          let country = '';
          if (typeof a.addressCountry === 'string') {
            country = decodeHtmlBasic(a.addressCountry);
          } else if (a.addressCountry && typeof a.addressCountry === 'object') {
            const cObj = a.addressCountry as Record<string, unknown>;
            if (typeof cObj.name === 'string') country = decodeHtmlBasic(cObj.name);
          }

          if (city && !result.city) result.city = city;
          if (country && !result.country) result.country = country;
          const composed = [street, city, region, postal, country].filter(Boolean).join(', ');
          if (composed && !result.address && isLikelyPhysicalAddress(composed)) {
            result.address = composed;
          }
        }
      }
    }
  }

  for (const match of scriptMatches) {
    try {
      const parsed = JSON.parse(match[1].trim());
      inspectNode(parsed);
    } catch {
      // Ignore malformed JSON-LD blocks
    }
  }

  return result;
}

function htmlToPlainSnippet(html: string, maxLen = 5000): string {
  const withoutScripts = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<svg[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ');

  // Extract footer explicitly since corporate addresses usually live in footer
  const footerMatch = withoutScripts.match(/<footer[\s\S]*?<\/footer>/i);
  const footerText = footerMatch
    ? footerMatch[0].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
    : '';

  const mainText = decodeHtmlBasic(
    withoutScripts
      .replace(/<(br|\/p|\/div|\/li|\/tr|\/section|\/h\d)[^>]*>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
  )
    .replace(/\n{2,}/g, '\n')
    .trim();

  const combined = footerText
    ? `FOOTER:\n${footerText.slice(0, 1800)}\n\nPAGE CONTENT:\n${mainText.slice(0, maxLen - 1800)}`
    : mainText.slice(0, maxLen);

  return combined;
}

function discoverContactUrls(homepageHtml: string, baseUrl: string): string[] {
  const candidates = new Set<string>();
  const hrefMatches = homepageHtml.matchAll(/<a[^>]+href=["']([^"'#]+)["'][^>]*>/gi);

  for (const m of hrefMatches) {
    const href = m[1].trim();
    if (!href || /^(mailto:|tel:|javascript:)/i.test(href)) continue;
    if (/(contact|about|reach|location|office|support)/i.test(href)) {
      try {
        const resolved = new URL(href, baseUrl);
        if (resolved.hostname.replace(/^www\./, '') === new URL(baseUrl).hostname.replace(/^www\./, '')) {
          candidates.add(resolved.toString());
        }
      } catch {
        // Ignore invalid URLs
      }
    }
    if (candidates.size >= 3) break;
  }

  // Always include standard paths as fallback candidates
  for (const path of ['/contact', '/contact-us', '/about-us']) {
    try {
      candidates.add(new URL(path, baseUrl).toString());
    } catch {
      // Ignore
    }
  }

  return Array.from(candidates).slice(0, 4);
}

/**
 * Heuristic extractor for Indian & global addresses/cities/countries from plain text
 */
export function extractLocationHeuristic(text: string, domain = ''): {
  address: string;
  city: string;
  country: string;
} {
  let address = '';
  let city = '';
  let country = '';

  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const addressKeywords =
    /(#\d+|sector\s+\d+|plot\s*(no\.?)?\s*\d+|\b\d{6}\b|huda|\bphase\s*[-\d]+|\bfloor\b|\bsuite\b|\broad\b|\bstreet\b|\bmarg\b|\bnagar\b|\bvihar\b|\bindustrial\s+(area|estate)\b|\bzip\b|\bpin\s*code\b)/i;
  const proseRejectRegex =
    /(copyright|all rights reserved|privacy policy|terms of|cookie|is a .*company|specializing in|manufacturing|established in|we are|our mission|leading supplier|exporter)/i;

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    if (
      line.length > 12 &&
      line.length < 200 &&
      /\d/.test(line) &&
      addressKeywords.test(line) &&
      !proseRejectRegex.test(line)
    ) {
      let combined = line
        .replace(/^(address|office|regd\.?\s*office|head\s*office)\s*[:-]\s*/i, '')
        .trim();
      // Merge immediate continuation line (e.g. "Haryana, India") when address wraps after a comma
      const nextLine = (lines[idx + 1] || '').trim();
      if (
        nextLine &&
        nextLine.length <= 60 &&
        !nextLine.includes('@') &&
        !/\d{7,}/.test(nextLine) &&
        (combined.endsWith(',') ||
          /\b(india|usa|uk|haryana|delhi|maharashtra|karnataka|punjab|gujarat|uttar pradesh|rajasthan|tamil nadu)\b/i.test(
            nextLine
          ))
      ) {
        combined = `${combined.replace(/,\s*$/, '')}, ${nextLine}`;
      }
      address = combined;
      break;
    }
  }

  const countryPattern =
    /\b(India|United States|USA|United Kingdom|UK|Canada|Australia|Germany|France|Singapore|UAE|United Arab Emirates|Japan|China|Netherlands|Italy|Spain|Brazil|Malaysia|Indonesia|Saudi Arabia|Qatar)\b/i;

  // 1. Prefer country found directly inside the extracted address
  const addrCountryMatch = address ? address.match(countryPattern) : null;
  if (addrCountryMatch) {
    const raw = addrCountryMatch[1];
    country =
      raw.toUpperCase() === 'USA'
        ? 'United States'
        : raw.toUpperCase() === 'UK'
          ? 'United Kingdom'
          : capitalizeWords(raw);
  } else if (/\.in$/i.test(domain) || /\.co\.in$/i.test(domain)) {
    // 2. For .in / .co.in domains, default to India unless address explicitly names another country
    country = 'India';
  } else {
    // 3. Otherwise check structured/footer text (only if text has contact/address context)
    const textCountryMatch = text.match(countryPattern);
    if (textCountryMatch && (address || /\+\d{1,3}/.test(text))) {
      const raw = textCountryMatch[1];
      country =
        raw.toUpperCase() === 'USA'
          ? 'United States'
          : raw.toUpperCase() === 'UK'
            ? 'United Kingdom'
            : capitalizeWords(raw);
    }
  }

  // City detection from major cities or pattern right before PIN code / state
  const knownCities = [
    'Panipat', 'New Delhi', 'Delhi', 'Gurgaon', 'Gurugram', 'Noida', 'Faridabad',
    'Mumbai', 'Pune', 'Nagpur', 'Thane', 'Nashik',
    'Bengaluru', 'Bangalore', 'Mysuru', 'Hyderabad', 'Chennai', 'Coimbatore',
    'Kolkata', 'Ahmedabad', 'Surat', 'Vadodara', 'Rajkot', 'Jaipur', 'Udaipur',
    'Chandigarh', 'Ludhiana', 'Jalandhar', 'Amritsar', 'Karnal', 'Sonipat', 'Ambala',
    'Lucknow', 'Kanpur', 'Indore', 'Bhopal', 'Kochi', 'Visakhapatnam',
    'New York', 'San Francisco', 'Chicago', 'Seattle', 'Austin', 'Los Angeles', 'Boston',
    'London', 'Manchester', 'Dubai', 'Abu Dhabi', 'Singapore', 'Toronto', 'Sydney', 'Melbourne',
  ];

  const searchSpace = address || text;
  for (const c of knownCities) {
    const rgx = new RegExp(`\\b${c}\\b`, 'i');
    if (rgx.test(searchSpace)) {
      city = c === 'Bangalore' ? 'Bengaluru' : c;
      break;
    }
  }

  // Fallback: extract token right before 6-digit Indian PIN code: "..., City, 132103"
  if (!city && address) {
    const pinMatch = address.match(/,\s*([A-Za-z\s]{3,25}),\s*\d{6}\b/);
    if (pinMatch?.[1]) {
      city = capitalizeWords(pinMatch[1].trim());
    }
  }

  return { address, city, country };
}

function capitalizeWords(s: string): string {
  return s
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join(' ');
}

/**
 * Lightweight website title/og:site_name lookup (backwards-compatible export)
 */
export async function fetchWebsiteCompanyName(domain: string): Promise<string> {
  const urls = [`https://www.${domain}`, `https://${domain}`, `http://${domain}`];
  for (const url of urls) {
    const html = await fetchHtmlSafe(url, 3500);
    if (!html) continue;
    const { siteName } = extractMetaAndTitle(html);
    if (siteName) return siteName;
  }
  return '';
}

/**
 * Full AI + Live Website Research for a corporate domain.
 * Extracts Company Name, Official Address, City, Country, and Phone.
 */
export async function researchCompanyDomain(
  emailOrDomain: string
): Promise<CompanyDeepResearchResult> {
  const domain = emailOrDomain.includes('@')
    ? extractDomainFromEmail(emailOrDomain)
    : emailOrDomain.trim().toLowerCase();

  if (!domain || isFreeEmailProvider(domain)) {
    return {
      isCompanyEmail: false,
      companyName: '',
      domain,
      address: '',
      city: '',
      country: '',
      source: 'none',
    };
  }

  const cached = domainResearchCache.get(domain);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.result;
  }

  let companyName = '';
  let address = '';
  let city = '';
  let country = '';
  let phone = '';
  let source: CompanyDeepResearchResult['source'] = 'none';

  // 1. Scrape homepage + contact/about pages
  let baseUrl = '';
  let homepageHtml = '';
  for (const candidateUrl of [`https://www.${domain}`, `https://${domain}`]) {
    homepageHtml = await fetchHtmlSafe(candidateUrl, 4000);
    if (homepageHtml && homepageHtml.length > 300) {
      baseUrl = candidateUrl;
      break;
    }
  }

  const collectedTexts: string[] = [];

  if (homepageHtml) {
    const meta = extractMetaAndTitle(homepageHtml);
    if (meta.siteName) {
      companyName = meta.siteName;
      source = 'website';
    }
    const ld = extractJsonLdOrg(homepageHtml);
    if (ld.name && (!companyName || ld.name.length < companyName.length + 15)) {
      companyName = ld.name;
      source = 'website';
    }
    if (ld.address) address = ld.address;
    if (ld.city) city = ld.city;
    if (ld.country) country = ld.country;
    if (ld.phone) phone = ld.phone;

    collectedTexts.push(htmlToPlainSnippet(homepageHtml, 3500));

    // If address/city/country still incomplete, fetch up to 2 contact/about pages in parallel
    if ((!address || !city || !country) && baseUrl) {
      const contactUrls = discoverContactUrls(homepageHtml, baseUrl).slice(0, 3);
      const subPages = await Promise.all(contactUrls.map((u) => fetchHtmlSafe(u, 3500)));
      for (const subHtml of subPages) {
        if (!subHtml || subHtml.length < 200) continue;
        const subLd = extractJsonLdOrg(subHtml);
        if (!address && subLd.address) address = subLd.address;
        if (!city && subLd.city) city = subLd.city;
        if (!country && subLd.country) country = subLd.country;
        if (!phone && subLd.phone) phone = subLd.phone;
        collectedTexts.push(htmlToPlainSnippet(subHtml, 3000));
      }
    }
  }

  const combinedWebsiteText = collectedTexts.join('\n---\n').slice(0, 7500);

  // 2. Use Gemini AI to extract clean Company Name, Address, City, Country from scraped website text
  //    OR if website scraping was blocked/empty (e.g. amazon.in bot protection), use Gemini with Google Search Grounding!
  if (!companyName || !address || !city || !country) {
    if (combinedWebsiteText.length > 150) {
      const aiRes = await callGeminiJSON<{
        companyName?: string;
        address?: string;
        city?: string;
        country?: string;
        phone?: string;
      }>(
        `You are a B2B company research expert. Analyze the scraped website text for the corporate domain "${domain}":
"""
${combinedWebsiteText}
"""

Extract the official company details. Return ONLY valid JSON with these exact keys:
{
  "companyName": "official clean brand or company name",
  "address": "registered or corporate office street address if present on the website, else empty string",
  "city": "headquarters/office city if present, else empty string",
  "country": "country if clearly identifiable, else empty string",
  "phone": "office phone number if present, else empty string"
}
Do not invent an address that is not supported by the domain or website text.`,
        { temperature: 0.1, maxOutputTokens: 400 }
      );

      if (aiRes) {
        if (aiRes.companyName && !companyName) {
          companyName = aiRes.companyName.trim();
          source = 'ai';
        }
        if (aiRes.address && !address) address = aiRes.address.trim();
        if (aiRes.city && !city) city = aiRes.city.trim();
        if (aiRes.country && !country) country = aiRes.country.trim();
        if (aiRes.phone && !phone) phone = aiRes.phone.trim();
      }
    }

    // If still missing address/city/country (e.g., site blocked scraping or SPA), use Gemini + Google Search Grounding
    if (!companyName || !address || !city || !country) {
      const searchAi = await callGeminiJSON<{
        companyName?: string;
        address?: string;
        city?: string;
        country?: string;
      }>(
        `Research the official business associated with the email domain "${domain}" using Google Search.
Find its official company name, primary/headquarters office address (for that country/domain), city, and country.
Return ONLY valid JSON with keys: "companyName", "address", "city", "country". Use empty string "" for any field you cannot verify.`,
        { useGoogleSearch: true, temperature: 0.1, maxOutputTokens: 400, timeoutMs: 9000 }
      );

      if (searchAi) {
        if (searchAi.companyName && !companyName) {
          companyName = searchAi.companyName.trim();
          source = 'ai';
        }
        if (searchAi.address && !address) address = searchAi.address.trim();
        if (searchAi.city && !city) city = searchAi.city.trim();
        if (searchAi.country && !country) country = searchAi.country.trim();
      }
    }
  }

  // 3. Heuristic fallback for address/city/country/companyName
  if (combinedWebsiteText && (!address || !city || !country)) {
    const loc = extractLocationHeuristic(combinedWebsiteText, domain);
    if (!address && loc.address) address = loc.address;
    if (!city && loc.city) city = loc.city;
    if (!country && loc.country) country = loc.country;
  }

  if (!country && (/\.in$/i.test(domain) || /\.co\.in$/i.test(domain))) {
    country = 'India';
  }

  if (!companyName) {
    companyName = cleanDomainHeuristic(domain);
    source = 'heuristic';
  } else if (source === 'none') {
    source = 'website';
  }

  const finalResult: CompanyDeepResearchResult = {
    isCompanyEmail: true,
    companyName,
    domain,
    address,
    city,
    country,
    phone,
    websiteTitle: companyName,
    source,
  };

  domainResearchCache.set(domain, {
    result: finalResult,
    expiresAt: Date.now() + DOMAIN_CACHE_TTL_MS,
  });

  return finalResult;
}

/**
 * Backwards-compatible wrapper used by lookup-name and other callers
 */
export async function extractCompanyFromEmailDomain(
  emailOrDomain: string
): Promise<CompanyExtractionResult> {
  const deep = await researchCompanyDomain(emailOrDomain);
  return {
    isCompanyEmail: deep.isCompanyEmail,
    companyName: deep.companyName,
    domain: deep.domain,
    websiteTitle: deep.websiteTitle,
    source: deep.source,
  };
}

/**
 * Formats CC Company Name (Column W) for one or more CC emails:
 * "Company Name (cc@domain.com) - Address, City, Country" (including whichever location fields exist).
 */
export async function formatCcCompaniesSummary(ccEmailsInput: string | string[]): Promise<string> {
  const rawList = Array.isArray(ccEmailsInput)
    ? ccEmailsInput
    : String(ccEmailsInput || '')
        .split(/[,;\s]+/)
        .map((s) => s.trim())
        .filter((s) => s.includes('@'));

  const uniqueEmails = Array.from(new Set(rawList.map((e) => e.toLowerCase()))).slice(0, 5);
  if (uniqueEmails.length === 0) return '';

  const results = await Promise.all(
    uniqueEmails.map(async (ccEmail) => {
      try {
        const info = await researchCompanyDomain(ccEmail);
        if (!info.isCompanyEmail || !info.companyName) return '';

        const locationParts: string[] = [];
        if (info.address) {
          locationParts.push(info.address);
        }
        if (info.city && !info.address.toLowerCase().includes(info.city.toLowerCase())) {
          locationParts.push(info.city);
        }
        if (info.country && !info.address.toLowerCase().includes(info.country.toLowerCase())) {
          locationParts.push(info.country);
        }

        const locationStr = locationParts.join(', ');
        return locationStr
          ? `${info.companyName} (${ccEmail}) - ${locationStr}`
          : `${info.companyName} (${ccEmail})`;
      } catch {
        return '';
      }
    })
  );

  return results.filter(Boolean).join(' | ');
}
