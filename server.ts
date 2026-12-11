import express from 'express';
import type { Request, Response } from 'express';
import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';

function resolvePort(): number {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--port' && args[i + 1]) {
      const parsed = Number(args[i + 1]);
      if (Number.isInteger(parsed) && parsed > 0) return parsed;
    } else if (args[i].startsWith('--port=')) {
      const parsed = Number(args[i].slice('--port='.length));
      if (Number.isInteger(parsed) && parsed > 0) return parsed;
    }
  }
  return 3000;
}

const PORT = resolvePort();
const UPSTREAM_ORIGIN = 'https://physicswallah.studybeepro.in';
const UPSTREAM_HOST = 'physicswallah.studybeepro.in';

const BRAND_NAME = 'GB STUDY';
const CUSTOM_ICON_URL = 'https://i.ibb.co/Q3g9fGSt/1791541921524.png';
const OLD_ICON_URL = 'https://i.ibb.co/7xJZmBFz/IMG-20261125-235438-530.jpg';
const OLD_ICON_URL_ENCODED = encodeURIComponent(OLD_ICON_URL);
const CUSTOM_ICON_URL_ENCODED = encodeURIComponent(CUSTOM_ICON_URL);

const DEFAULT_BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// Strip hop-by-hop, internal Cloud Run/proxy, and cross-site iframe Sec-Fetch headers
// while forwarding all legitimate browser & app headers (e.g. X-Player-Key/Ts/Nonce/Proof).
const BLOCKED_REQUEST_HEADERS = new Set([
  'host',
  'origin',
  'referer',
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
  'content-length',
  'accept-encoding',
  'forwarded',
  'via',
  'x-real-ip',
  'true-client-ip',
  'cdn-loop',
  'x-cloud-trace-context',
]);

function shouldForwardRequestHeader(lowerKey: string): boolean {
  if (BLOCKED_REQUEST_HEADERS.has(lowerKey)) return false;
  if (
    lowerKey.startsWith('x-forwarded-') ||
    lowerKey.startsWith('x-cloud-') ||
    lowerKey.startsWith('x-appengine-') ||
    lowerKey.startsWith('x-goog-') ||
    lowerKey.startsWith('x-envoy-') ||
    lowerKey.startsWith('cf-') ||
    lowerKey.startsWith('sec-fetch-')
  ) {
    return false;
  }
  return true;
}

// Strip hop-by-hop, upstream infra, and frame-blocking headers from responses
const STRIPPED_RESPONSE_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
  'content-encoding',
  'content-length',
  'x-frame-options',
  'content-security-policy',
  'content-security-policy-report-only',
  'cross-origin-embedder-policy',
  'cross-origin-opener-policy',
  'cross-origin-resource-policy',
  'strict-transport-security',
  'set-cookie',
  'alt-svc',
  'report-to',
  'reporting-endpoints',
  'nel',
  'server',
  'via',
  'cf-ray',
  'cf-cache-status',
  'server-timing',
  'x-powered-by',
]);

// Injected right after <head> on proxied HTML pages so cross-origin preview iframes
// never crash on restricted localStorage/sessionStorage or hide the document root.
const IFRAME_COMPAT_SHIM = `<script>(function(){function makeStore(){var d=Object.create(null);return{get length(){return Object.keys(d).length;},key:function(i){return Object.keys(d)[i]||null;},getItem:function(k){return Object.prototype.hasOwnProperty.call(d,String(k))?d[String(k)]:null;},setItem:function(k,v){d[String(k)]=String(v);},removeItem:function(k){delete d[String(k)];},clear:function(){d=Object.create(null);}};}function ensureStorage(name){try{var s=window[name];var t="__gb_test__";s.setItem(t,"1");s.removeItem(t);}catch(e){try{Object.defineProperty(window,name,{value:makeStore(),configurable:true,writable:true});}catch(_){}}}ensureStorage("localStorage");ensureStorage("sessionStorage");if(document.documentElement&&document.documentElement.style.display==="none"){document.documentElement.style.display="";}})();</script>`;

let cachedIconBuffer: Buffer | null = null;
let cachedIconContentType = 'image/png';

async function getCustomIcon(): Promise<{ buffer: Buffer; contentType: string } | null> {
  if (cachedIconBuffer) {
    return { buffer: cachedIconBuffer, contentType: cachedIconContentType };
  }
  try {
    const res = await fetch(CUSTOM_ICON_URL, {
      headers: { 'user-agent': DEFAULT_BROWSER_UA },
      redirect: 'follow',
    });
    if (!res.ok) return null;
    const arrayBuffer = await res.arrayBuffer();
    cachedIconBuffer = Buffer.from(arrayBuffer);
    cachedIconContentType = res.headers.get('content-type') || 'image/png';
    return { buffer: cachedIconBuffer, contentType: cachedIconContentType };
  } catch {
    return null;
  }
}

function buildSafeUpstreamUrl(originalUrl: string): URL | null {
  // Block protocol-relative or backslash paths to prevent host override / SSRF
  if (
    !originalUrl.startsWith('/') ||
    originalUrl.startsWith('//') ||
    originalUrl.includes('\\') ||
    /[\r\n\0]/.test(originalUrl)
  ) {
    return null;
  }

  let normalizedPath = originalUrl;
  if (
    normalizedPath.startsWith('/_next/image') &&
    (normalizedPath.includes(OLD_ICON_URL_ENCODED) || normalizedPath.includes(OLD_ICON_URL))
  ) {
    normalizedPath = normalizedPath
      .replaceAll(OLD_ICON_URL_ENCODED, CUSTOM_ICON_URL_ENCODED)
      .replaceAll(OLD_ICON_URL, CUSTOM_ICON_URL);
  }

  try {
    const target = new URL(normalizedPath, UPSTREAM_ORIGIN);
    if (target.origin !== UPSTREAM_ORIGIN) {
      return null;
    }
    return target;
  } catch {
    return null;
  }
}

function rewriteBrandAndIcon(body: string, contentType: string): string {
  const ct = contentType.toLowerCase();

  // For Next.js JS chunks, rewrite brand strings, old icon URLs, and 401 redirect race
  if (ct.includes('javascript')) {
    return body
      .replaceAll(OLD_ICON_URL, CUSTOM_ICON_URL)
      .replace(/(["'])Study\s*Bee\s*\1/gi, `$1${BRAND_NAME}$1`)
      .replace(
        /401===(\w+)\.status&&"\/auth"!==window\.location\.pathname&&\(console\.warn\("Session expired or unauthorized \(401\)\. Redirecting to \/auth\.\.\."\),\s*window\.location\.href="\/auth"\),\1/g,
        '401===$1.status&&"/auth"!==window.location.pathname?(window.location.replace("/auth"),new Promise(function(){})):$1',
      )
      .replace(
        /let (\w+)=await fetch\("\/api\/Schedule\?BatchId="\.concat\(([^;]+)\)\),(\w+)=await \1\.json\(\);if\(!\(null==\3\?void 0:\3\.success\)\|\|!\(null==\3\|\|null==\((\w+)=\3\.data\)\?void 0:\4\.urlType\)\)throw Error\("Lecture details could not be found\."\);/g,
        'let $1=await fetch("/api/Schedule?BatchId=".concat($2));if(401===$1.status&&"/auth"!==window.location.pathname){window.location.replace("/auth");await new Promise(function(){})}let $3=await $1.json();if(!(null==$3?void 0:$3.success)||!(null==$3||null==($4=$3.data)?void 0:$4.urlType))throw Error((null==$3?void 0:$3.message)||"Lecture details could not be found.");',
      );
  }

  let out = body;

  // 1. Replace exact known upstream icon URL (raw and URL-encoded)
  out = out.replaceAll(OLD_ICON_URL, CUSTOM_ICON_URL);
  out = out.replaceAll(OLD_ICON_URL_ENCODED, CUSTOM_ICON_URL_ENCODED);

  // 2. Replace dynamic serverInfo / layout JSON keys (both plain JSON and escaped inside HTML/RSC)
  out = out.replace(
    /("sidebarLogoUrl"\s*:\s*")[^"]*(")/g,
    `$1${CUSTOM_ICON_URL}$2`,
  );
  out = out.replace(
    /(\\"sidebarLogoUrl\\"\s*:\s*\\")[^"\\]*(\\")/g,
    `$1${CUSTOM_ICON_URL}$2`,
  );
  out = out.replace(
    /("webName"\s*:\s*")[^"]*(")/g,
    `$1${BRAND_NAME}$2`,
  );
  out = out.replace(
    /(\\"webName\\"\s*:\s*\\")[^"\\]*(\\")/g,
    `$1${BRAND_NAME}$2`,
  );
  out = out.replace(
    /("sidebarTitle"\s*:\s*")[^"]*(")/g,
    `$1${BRAND_NAME}$2`,
  );
  out = out.replace(
    /(\\"sidebarTitle\\"\s*:\s*\\")[^"\\]*(\\")/g,
    `$1${BRAND_NAME}$2`,
  );

  // 3. Replace visible brand name "Studybee" / "Study Bee" without touching domain "studybeepro"
  out = out.replace(/\bStudy\s*Bee[ \t]*(?=[<"'])/gi, BRAND_NAME);
  out = out.replace(/\bStudy\s*Bee\b(?!pro)/gi, BRAND_NAME);

  // 4. HTML-specific icon link tags & iframe storage/visibility shim
  if (ct.includes('text/html')) {
    out = out.replace(
      /(<link\b[^>]*\brel=["'](?:shortcut\s+)?(?:apple-touch-)?icon["'][^>]*\bhref=["'])[^"']*(["'][^>]*>)/gi,
      `$1${CUSTOM_ICON_URL}$2`,
    );
    out = out.replace(
      /(<link\b[^>]*\bhref=["'])[^"']*(["'][^>]*\brel=["'](?:shortcut\s+)?(?:apple-touch-)?icon["'][^>]*>)/gi,
      `$1${CUSTOM_ICON_URL}$2`,
    );
    out = out.replace(/<head([^>]*)>/i, `<head$1>${IFRAME_COMPAT_SHIM}`);
  }

  // 5. Disable frame-buster in both HTML and RSC payloads while preserving the theme script
  if (ct.includes('text/html') || ct.includes('text/x-component')) {
    out = out.replaceAll(
      'if (window.top !== window.self)',
      'if (false && window.top !== window.self)',
    );
  }

  return out;
}

function shouldRewriteContentType(contentType: string, pathname: string): boolean {
  const ct = contentType.toLowerCase();
  if (ct.includes('text/html')) return true;
  if (ct.includes('text/x-component')) return true;
  if (ct.includes('application/json') && pathname.startsWith('/api/auth/serverInfo')) {
    return true;
  }
  if (ct.includes('javascript') && pathname.startsWith('/_next/static/chunks/')) {
    return true;
  }
  return false;
}

function rewriteSetCookie(cookie: string, isHttps: boolean): string {
  // Remove Domain attribute so cookie binds to the proxy host
  let updated = cookie.replace(/;\s*Domain=[^;]*/gi, '');
  if (isHttps) {
    if (/;\s*SameSite=/i.test(updated)) {
      updated = updated.replace(/;\s*SameSite=[^;]*/gi, '; SameSite=None');
    } else {
      updated += '; SameSite=None';
    }
    if (!/;\s*Secure\b/i.test(updated)) {
      updated += '; Secure';
    }
    if (!/;\s*Partitioned\b/i.test(updated)) {
      updated += '; Partitioned';
    }
  } else {
    updated = updated.replace(/;\s*Secure\b/gi, '');
    updated = updated.replace(/;\s*Partitioned\b/gi, '');
  }
  return updated;
}

function readRawBody(req: Request): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer | string) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const KEY_TTL_MS = 24 * 60 * 60 * 1000;
const KEY_RENEW_AHEAD_MS = 5 * 60 * 1000;
const KEY_CLEANUP_IDLE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_KEY_SESSIONS = 500;

interface VerifiedKeySession {
  key: string;
  anonId: string;
  batchId: string;
  cookieHeader: string;
  userAgent: string;
  generatedAt: number;
  expiresAt: number;
  lastSeenAt: number;
}

const verifiedKeyRegistry = new Map<string, VerifiedKeySession>();
const inFlightKeyGenerations = new Map<string, Promise<AutoVerifyResult>>();

interface AutoVerifyResult {
  ok: boolean;
  redirectTo: string;
  cookieHeader: string;
  setCookies: string[];
  batchId: string;
}

function detectIsHttps(req: Request): boolean {
  const hostHeader = (req.headers.host || '').toLowerCase();
  const isLocalHost =
    hostHeader.startsWith('localhost') ||
    hostHeader.startsWith('127.0.0.1') ||
    hostHeader.startsWith('[::1]');
  return (
    req.secure ||
    req.headers['x-forwarded-proto'] === 'https' ||
    !isLocalHost
  );
}

function extractCookieValue(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const trimmed = part.trim();
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx < 0) continue;
    if (trimmed.slice(0, eqIdx).trim() === name) {
      return trimmed.slice(eqIdx + 1).trim();
    }
  }
  return null;
}

function mergeCookieHeader(existingCookie: string | undefined, setCookies: string[]): string {
  const cookieMap = new Map<string, string>();
  if (existingCookie) {
    for (const part of existingCookie.split(';')) {
      const trimmed = part.trim();
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx > 0) {
        cookieMap.set(trimmed.slice(0, eqIdx).trim(), trimmed.slice(eqIdx + 1).trim());
      }
    }
  }
  for (const sc of setCookies) {
    const firstPair = sc.split(';')[0]?.trim() || '';
    const eqIdx = firstPair.indexOf('=');
    if (eqIdx > 0) {
      const name = firstPair.slice(0, eqIdx).trim();
      const val = firstPair.slice(eqIdx + 1).trim();
      if (val === '') {
        cookieMap.delete(name);
      } else {
        cookieMap.set(name, val);
      }
    }
  }
  return Array.from(cookieMap.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

function extractBatchIdFromContext(
  pathOrUrl: string,
  referer?: string,
  rawBody?: BodyInit,
): string {
  try {
    const parsed = new URL(pathOrUrl, UPSTREAM_ORIGIN);
    const qBatch =
      parsed.searchParams.get('batchId') ||
      parsed.searchParams.get('BatchId') ||
      parsed.searchParams.get('batch_id');
    if (qBatch && qBatch.trim().length > 0) return qBatch.trim();
    const pathMatch = parsed.pathname.match(/\/study\/batches\/([^/?#]+)/);
    if (pathMatch?.[1]) return pathMatch[1];
  } catch {
    // ignore
  }
  if (rawBody instanceof Uint8Array) {
    try {
      const parsedBody = JSON.parse(Buffer.from(rawBody).toString('utf8')) as Record<string, unknown>;
      const b = parsedBody?.batchId ?? parsedBody?.BatchId ?? parsedBody?.batch_id;
      if (typeof b === 'string' && b.trim().length > 0) return b.trim();
    } catch {
      // ignore non-JSON bodies
    }
  }
  if (referer) {
    try {
      const refParsed = new URL(referer, UPSTREAM_ORIGIN);
      const refQueryBatch =
        refParsed.searchParams.get('batchId') ||
        refParsed.searchParams.get('BatchId') ||
        refParsed.searchParams.get('batch_id');
      if (refQueryBatch && refQueryBatch.trim().length > 0) return refQueryBatch.trim();
      const refMatch = refParsed.pathname.match(/\/study\/batches\/([^/?#]+)/);
      if (refMatch?.[1]) return refMatch[1];
    } catch {
      // ignore
    }
  }
  return 'default';
}

function sanitizeLocalRedirectPath(candidate: string | null | undefined): string | null {
  if (!candidate || typeof candidate !== 'string') return null;
  const trimmed = candidate.trim();
  if (
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    trimmed.includes('\\') ||
    /[\r\n\0]/.test(trimmed) ||
    trimmed.startsWith('/key-generate')
  ) {
    return null;
  }
  return trimmed;
}

function isVerificationRequiredText(status: number, bodyText: string): boolean {
  if (!bodyText) return false;
  if (status === 401 && /no tokens provided/i.test(bodyText)) {
    return false;
  }
  if (/"needsVerification"\s*:\s*true/i.test(bodyText)) {
    return true;
  }
  if (
    /verification[\s_-]*required|key[\s_-]*(?:expired|required|verification)|please[\s_-]*verify|not[\s_-]*verified|verify\s+(?:your\s+)?key/i.test(
      bodyText,
    )
  ) {
    return true;
  }
  return false;
}

function extractKeyGenPath(value: string | null | undefined): string | null {
  if (!value || !value.includes('/key-generate')) return null;

  // Handle Next.js RSC NEXT_REDIRECT format: NEXT_REDIRECT;replace;/key-generate?...;307;
  const rscMatch = value.match(/NEXT_REDIRECT;(?:replace|push);(\/key-generate[^;]*)/);
  const candidate = rscMatch ? rscMatch[1] : value.trim();

  try {
    const parsed = new URL(candidate, UPSTREAM_ORIGIN);
    if (parsed.origin !== UPSTREAM_ORIGIN) return null;
    if (!parsed.pathname.startsWith('/key-generate')) return null;
    if (parsed.pathname.startsWith('/key-generate/guide')) return null;
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return null;
  }
}

function extractKeyGenToken(body: string): string | null {
  const escapedMatch = body.match(/\\"token\\":\\"([^"\\]+)\\"/);
  if (escapedMatch?.[1]) return escapedMatch[1];
  const plainMatch = body.match(/"token"\s*:\s*"([^"]+)"/);
  if (plainMatch?.[1]) return plainMatch[1];
  return null;
}

function sanitizeVerifyRedirect(locationHeader: string | null, batchId: string): string {
  const fallback =
    batchId && batchId !== 'default'
      ? `/study/batches/${encodeURIComponent(batchId)}`
      : '/study/batches';
  if (!locationHeader) return fallback;
  try {
    const parsed = new URL(locationHeader, UPSTREAM_ORIGIN);
    if (parsed.origin !== UPSTREAM_ORIGIN) return fallback;
    if (parsed.pathname === '/study/batches/default') {
      return '/study/batches';
    }
    parsed.searchParams.delete('toast');
    const search = parsed.searchParams.toString();
    return `${parsed.pathname}${search ? `?${search}` : ''}` || fallback;
  } catch {
    return fallback;
  }
}

function pruneVerifiedKeyRegistry(): void {
  const now = Date.now();
  for (const [k, entry] of verifiedKeyRegistry.entries()) {
    if (now - entry.lastSeenAt > KEY_CLEANUP_IDLE_MS) {
      verifiedKeyRegistry.delete(k);
    }
  }
  while (verifiedKeyRegistry.size > MAX_KEY_SESSIONS) {
    let oldestKey: string | null = null;
    let oldestTime = Infinity;
    for (const [k, entry] of verifiedKeyRegistry.entries()) {
      if (entry.lastSeenAt < oldestTime) {
        oldestTime = entry.lastSeenAt;
        oldestKey = k;
      }
    }
    if (!oldestKey) break;
    verifiedKeyRegistry.delete(oldestKey);
  }
}

async function performAutoKeyGenAndVerify(
  keyGenPath: string,
  initialCookieHeader: string | undefined,
  userAgent: string,
  referer?: string,
): Promise<AutoVerifyResult> {
  const batchId = extractBatchIdFromContext(keyGenPath, referer);
  let normalizedPath = keyGenPath.startsWith('/key-generate') ? keyGenPath : '/key-generate';
  try {
    const parsed = new URL(normalizedPath, UPSTREAM_ORIGIN);
    if (!parsed.searchParams.get('batchId')) {
      parsed.searchParams.set('batchId', batchId);
    }
    normalizedPath = `/key-generate${parsed.search}`;
  } catch {
    normalizedPath = `/key-generate?batchId=${encodeURIComponent(batchId)}`;
  }

  const collectedSetCookies: string[] = [];
  let workingCookie = initialCookieHeader || '';
  const existingAnonId = extractCookieValue(workingCookie, 'anon_id');

  try {
    const kgParsed = new URL(normalizedPath, UPSTREAM_ORIGIN);
    if (existingAnonId && !kgParsed.searchParams.get('anon_id')) {
      kgParsed.searchParams.set('anon_id', existingAnonId);
    }
    normalizedPath = `${kgParsed.pathname}${kgParsed.search}`;

    const keyGenRes = await fetch(`${UPSTREAM_ORIGIN}${normalizedPath}`, {
      method: 'GET',
      headers: {
        host: UPSTREAM_HOST,
        referer: `${UPSTREAM_ORIGIN}/study/batches`,
        'user-agent': userAgent || DEFAULT_BROWSER_UA,
        ...(workingCookie ? { cookie: workingCookie } : {}),
      },
      redirect: 'manual',
    });

    const kgCookies = keyGenRes.headers.getSetCookie();
    if (kgCookies.length > 0) {
      collectedSetCookies.push(...kgCookies);
      workingCookie = mergeCookieHeader(workingCookie, kgCookies);
    }

    // If upstream immediately redirects away from /key-generate (not to /auth),
    // this anon_id + batchId is already verified on upstream.
    const kgLoc = keyGenRes.headers.get('location') || '';
    if (
      keyGenRes.status >= 300 &&
      keyGenRes.status < 400 &&
      kgLoc &&
      !kgLoc.includes('/key-generate') &&
      !kgLoc.includes('/auth')
    ) {
      const now = Date.now();
      const anonId = extractCookieValue(workingCookie, 'anon_id') || 'session';
      const registryKey = `${anonId}:${batchId}`;
      if (!verifiedKeyRegistry.has(registryKey)) {
        verifiedKeyRegistry.set(registryKey, {
          key: registryKey,
          anonId,
          batchId,
          cookieHeader: workingCookie,
          userAgent: userAgent || DEFAULT_BROWSER_UA,
          generatedAt: now,
          expiresAt: now + KEY_TTL_MS,
          lastSeenAt: now,
        });
        pruneVerifiedKeyRegistry();
      }
      return {
        ok: true,
        redirectTo: sanitizeVerifyRedirect(kgLoc, batchId),
        cookieHeader: workingCookie,
        setCookies: collectedSetCookies,
        batchId,
      };
    }

    const html = await keyGenRes.text();
    const token = extractKeyGenToken(html);
    if (!token) {
      return {
        ok: false,
        redirectTo: sanitizeVerifyRedirect(null, batchId),
        cookieHeader: workingCookie,
        setCookies: collectedSetCookies,
        batchId,
      };
    }

    const verifyRes = await fetch(
      `${UPSTREAM_ORIGIN}/verify?token=${encodeURIComponent(token)}`,
      {
        method: 'GET',
        headers: {
          host: UPSTREAM_HOST,
          referer: `${UPSTREAM_ORIGIN}${normalizedPath}`,
          'user-agent': userAgent || DEFAULT_BROWSER_UA,
          ...(workingCookie ? { cookie: workingCookie } : {}),
        },
        redirect: 'manual',
      },
    );

    const vCookies = verifyRes.headers.getSetCookie();
    if (vCookies.length > 0) {
      collectedSetCookies.push(...vCookies);
      workingCookie = mergeCookieHeader(workingCookie, vCookies);
    }

    const location = verifyRes.headers.get('location');
    const redirectTo = sanitizeVerifyRedirect(location, batchId);
    const verifiedOk =
      verifyRes.status >= 200 &&
      verifyRes.status < 400 &&
      !(location && location.includes('Invalid'));

    console.warn('[GB STUDY Auto-KeyGen]', {
      batchId,
      hadAnonCookie: Boolean(existingAnonId),
      keyGenStatus: keyGenRes.status,
      tokenLen: token.length,
      verifyStatus: verifyRes.status,
      verifyLocation: location,
      verifiedOk,
    });

    if (verifiedOk) {
      const now = Date.now();
      const anonId = extractCookieValue(workingCookie, 'anon_id') || 'session';
      const registryKey = `${anonId}:${batchId}`;
      verifiedKeyRegistry.set(registryKey, {
        key: registryKey,
        anonId,
        batchId,
        cookieHeader: workingCookie,
        userAgent: userAgent || DEFAULT_BROWSER_UA,
        generatedAt: now,
        expiresAt: now + KEY_TTL_MS,
        lastSeenAt: now,
      });
      pruneVerifiedKeyRegistry();
    }

    return {
      ok: verifiedOk,
      redirectTo,
      cookieHeader: workingCookie,
      setCookies: collectedSetCookies,
      batchId,
    };
  } catch (err) {
    console.error('[GB STUDY Auto-KeyGen Error]', err);
    return {
      ok: false,
      redirectTo: sanitizeVerifyRedirect(null, batchId),
      cookieHeader: workingCookie,
      setCookies: collectedSetCookies,
      batchId,
    };
  }
}

async function autoGenerateAndVerifyKey(
  keyGenPath: string,
  initialCookieHeader: string | undefined,
  userAgent: string,
  referer?: string,
): Promise<AutoVerifyResult> {
  const anonId = extractCookieValue(initialCookieHeader, 'anon_id') || 'no-anon';
  const batchId = extractBatchIdFromContext(keyGenPath, referer);
  const flightKey = `${anonId}:${batchId}`;

  const existingFlight = inFlightKeyGenerations.get(flightKey);
  if (existingFlight) {
    return existingFlight;
  }

  const promise = performAutoKeyGenAndVerify(
    keyGenPath,
    initialCookieHeader,
    userAgent,
    referer,
  ).finally(() => {
    inFlightKeyGenerations.delete(flightKey);
  });

  inFlightKeyGenerations.set(flightKey, promise);
  return promise;
}

// Background 24-hour auto-renewal loop: whenever a registered key expires (or is within 5 mins
// of its 24h expiry), automatically regenerate and verify a fresh 24h key on upstream.
const keyRenewalInterval = setInterval(() => {
  const now = Date.now();
  pruneVerifiedKeyRegistry();
  for (const entry of verifiedKeyRegistry.values()) {
    if (now >= entry.expiresAt - KEY_RENEW_AHEAD_MS) {
      void autoGenerateAndVerifyKey(
        `/key-generate?batchId=${encodeURIComponent(entry.batchId)}`,
        entry.cookieHeader,
        entry.userAgent,
      );
    }
  }
}, 5 * 60 * 1000);
keyRenewalInterval.unref();

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

// Serve custom GB STUDY icon for /favicon.ico and /__gb_icon
app.get(['/favicon.ico', '/__gb_icon'], async (_req: Request, res: Response) => {
  const icon = await getCustomIcon();
  if (icon) {
    res.setHeader('Content-Type', icon.contentType);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.status(200).send(icon.buffer);
    return;
  }
  res.redirect(302, CUSTOM_ICON_URL);
});

function hasPotentialSessionCookie(cookieHeader: string | undefined): boolean {
  if (!cookieHeader) return false;
  const parts = cookieHeader
    .split(';')
    .map((p) => p.trim())
    .filter(Boolean);
  return parts.some((part) => {
    const eqIdx = part.indexOf('=');
    const name = (eqIdx >= 0 ? part.slice(0, eqIdx) : part).trim();
    return name.length > 0 && name !== 'anon_id' && name !== 'theme';
  });
}

async function hasActiveUpstreamSession(req: Request): Promise<boolean> {
  const cookieHeader = req.headers.cookie;
  if (!hasPotentialSessionCookie(cookieHeader)) {
    return false;
  }
  try {
    const checkRes = await fetch(`${UPSTREAM_ORIGIN}/api/AboutMe`, {
      method: 'GET',
      headers: {
        host: UPSTREAM_HOST,
        cookie: cookieHeader as string,
        'user-agent': req.headers['user-agent'] || DEFAULT_BROWSER_UA,
      },
      redirect: 'manual',
    });
    return checkRes.ok;
  } catch {
    return false;
  }
}

// Serve a fast 200 OK HTML entry on "/" (for non-RSC browser requests) that navigates cleanly
// into /study/batches when a session cookie is present or /auth when unauthenticated so preview
// iframes never stall on an empty 307 or trigger a 401 fetch error on first load.
app.get('/', async (req: Request, res: Response, next) => {
  if (req.headers.rsc || req.headers['next-router-state-tree']) {
    next();
    return;
  }
  const hasSessionCookie = hasPotentialSessionCookie(req.headers.cookie);
  const authenticated = hasSessionCookie ? await hasActiveUpstreamSession(req) : false;
  const destination = authenticated ? '/study/batches' : '/auth';
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${BRAND_NAME}</title>
  <link rel="icon" href="${CUSTOM_ICON_URL}" />
  <meta http-equiv="refresh" content="0;url=${destination}" />
  <style>
    body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f8fafc;color:#0f172a;font-family:system-ui,-apple-system,sans-serif;}
    .box{display:flex;flex-direction:column;align-items:center;gap:12px;text-align:center;}
    img{width:64px;height:64px;border-radius:14px;object-fit:contain;box-shadow:0 6px 20px rgba(15,23,42,.08);}
    h1{margin:0;font-size:20px;font-weight:700;letter-spacing:-0.01em;}
    a{color:#4f46e5;font-size:13px;font-weight:600;text-decoration:none;}
  </style>
  <script>window.location.replace(${JSON.stringify(destination)});</script>
</head>
<body>
  <div class="box">
    <img src="${CUSTOM_ICON_URL}" alt="${BRAND_NAME}" />
    <h1>${BRAND_NAME}</h1>
    <a href="${destination}">Opening study portal...</a>
  </div>
</body>
</html>`);
});

// Intercept direct visits to /key-generate and automatically generate + verify a 24h key
// server-side so users never have to solve shortener links or click Generate Key manually.
app.get(['/key-generate', '/key-generate/*'], async (req: Request, res: Response, next) => {
  if (req.path.startsWith('/key-generate/guide')) {
    next();
    return;
  }
  const userAgent = req.headers['user-agent'] || DEFAULT_BROWSER_UA;
  const result = await autoGenerateAndVerifyKey(
    req.originalUrl,
    req.headers.cookie,
    userAgent,
    typeof req.headers.referer === 'string' ? req.headers.referer : undefined,
  );

  if (!result.ok) {
    next();
    return;
  }

  const requestedRedirectTo =
    typeof req.query.redirectTo === 'string'
      ? sanitizeLocalRedirectPath(req.query.redirectTo)
      : null;
  const finalRedirectTo = requestedRedirectTo || result.redirectTo;

  // Verify the destination won't immediately bounce back to /key-generate (prevents redirect loops)
  try {
    const probeRes = await fetch(`${UPSTREAM_ORIGIN}${finalRedirectTo}`, {
      method: 'GET',
      headers: {
        host: UPSTREAM_HOST,
        'user-agent': userAgent,
        ...(result.cookieHeader ? { cookie: result.cookieHeader } : {}),
      },
      redirect: 'manual',
    });
    const probeLoc = probeRes.headers.get('location') || '';
    if (probeLoc.includes('/key-generate') || probeLoc.includes('/auth')) {
      if (probeLoc.includes('/auth')) {
        res.redirect(302, '/auth');
        return;
      }
      next();
      return;
    }
  } catch {
    // proceed with redirect if probe fails transiently
  }

  if (result.setCookies.length > 0) {
    const isHttps = detectIsHttps(req);
    res.setHeader(
      'Set-Cookie',
      result.setCookies.map((c) => rewriteSetCookie(c, isHttps)),
    );
  }

  if (req.headers.rsc || req.headers['next-router-state-tree']) {
    res.setHeader('x-nextjs-redirect', finalRedirectTo);
    res.status(307).end();
    return;
  }

  res.redirect(302, finalRedirectTo);
});

app.use(async (req: Request, res: Response) => {
  const targetUrl = buildSafeUpstreamUrl(req.originalUrl);
  if (!targetUrl) {
    res.status(400).json({ error: 'Invalid request path' });
    return;
  }

  const forwardedHeaders = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    const lowerKey = key.toLowerCase();
    if (!shouldForwardRequestHeader(lowerKey) || value === undefined) {
      continue;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        forwardedHeaders.append(key, item);
      }
    } else {
      forwardedHeaders.set(key, value);
    }
  }

  // Ensure a standard browser User-Agent if missing
  if (!forwardedHeaders.get('user-agent')) {
    forwardedHeaders.set('user-agent', DEFAULT_BROWSER_UA);
  }

  // Standard reverse-proxy origin/host/referer alignment
  forwardedHeaders.set('host', UPSTREAM_HOST);
  if (req.headers.origin || targetUrl.pathname.startsWith('/api/')) {
    forwardedHeaders.set('origin', UPSTREAM_ORIGIN);
  }

  const incomingReferer = req.headers.referer;
  if (typeof incomingReferer === 'string' && incomingReferer.length > 0) {
    try {
      const refUrl = new URL(incomingReferer);
      if (
        refUrl.pathname.startsWith('/study') ||
        refUrl.pathname.startsWith('/auth') ||
        refUrl.pathname.startsWith('/watch') ||
        refUrl.pathname.startsWith('/live') ||
        refUrl.pathname.startsWith('/key-generate')
      ) {
        forwardedHeaders.set(
          'referer',
          `${UPSTREAM_ORIGIN}${refUrl.pathname}${refUrl.search}`,
        );
      } else {
        forwardedHeaders.set('referer', `${UPSTREAM_ORIGIN}/study/batches`);
      }
    } catch {
      forwardedHeaders.set('referer', `${UPSTREAM_ORIGIN}/study/batches`);
    }
  } else {
    forwardedHeaders.set('referer', `${UPSTREAM_ORIGIN}/study/batches`);
  }

  const method = req.method.toUpperCase();
  const hasBody = method !== 'GET' && method !== 'HEAD';
  let requestBody: BodyInit | undefined;

  if (hasBody) {
    const rawBuf = await readRawBody(req);
    if (rawBuf.length > 0) {
      requestBody = new Uint8Array(rawBuf);
    }
  }

  try {
    const extraSetCookies: string[] = [];

    // Proactively verify or renew 24h keys on /study/batches/:id, /watch?batchId=..., and /live?batchId=...
    const incomingBatchMatch = targetUrl.pathname.match(/^\/study\/batches\/([^/?#]+)/);
    const isPlayerPage = targetUrl.pathname === '/watch' || targetUrl.pathname === '/live';
    const watchBatchId = isPlayerPage
      ? targetUrl.searchParams.get('batchId') || targetUrl.searchParams.get('BatchId')
      : null;
    const proactiveBatchId = incomingBatchMatch?.[1] || watchBatchId;
    const incomingCookieStr = forwardedHeaders.get('cookie') || undefined;
    const incomingAnonId = extractCookieValue(incomingCookieStr, 'anon_id');

    if (
      proactiveBatchId &&
      proactiveBatchId !== 'default' &&
      hasPotentialSessionCookie(incomingCookieStr)
    ) {
      const regEntry = incomingAnonId
        ? verifiedKeyRegistry.get(`${incomingAnonId}:${proactiveBatchId}`)
        : undefined;
      if (regEntry) {
        regEntry.lastSeenAt = Date.now();
      }
      const needsProactiveRenew =
        (regEntry && Date.now() >= regEntry.expiresAt - KEY_RENEW_AHEAD_MS) ||
        (isPlayerPage && !regEntry);

      if (needsProactiveRenew) {
        const renewed = await autoGenerateAndVerifyKey(
          `/key-generate?batchId=${encodeURIComponent(proactiveBatchId)}`,
          incomingCookieStr,
          forwardedHeaders.get('user-agent') || DEFAULT_BROWSER_UA,
          typeof req.headers.referer === 'string' ? req.headers.referer : undefined,
        );
        extraSetCookies.push(...renewed.setCookies);
        if (renewed.cookieHeader) {
          forwardedHeaders.set('cookie', renewed.cookieHeader);
        }
      }
    }

    let upstreamRes = await fetch(targetUrl, {
      method,
      headers: forwardedHeaders,
      body: requestBody,
      redirect: 'manual',
    });

    // Retry transient 429/5xx responses on GET /api/Schedule (PenPencil token pool burst limits)
    if (targetUrl.pathname === '/api/Schedule' && method === 'GET') {
      for (let attempt = 0; attempt < 2 && (upstreamRes.status === 429 || upstreamRes.status >= 500); attempt++) {
        await upstreamRes.body?.cancel().catch(() => {});
        await new Promise((resolve) => setTimeout(resolve, 350 * (attempt + 1)));
        upstreamRes = await fetch(targetUrl, {
          method,
          headers: forwardedHeaders,
          redirect: 'manual',
        });
      }
    }

    // Intercept HTTP/Next.js redirect to /key-generate and auto-verify seamlessly
    const redirectSignal =
      upstreamRes.headers.get('location') ||
      upstreamRes.headers.get('x-nextjs-redirect');
    const keyGenRedirectPath = extractKeyGenPath(redirectSignal);
    if (keyGenRedirectPath && method === 'GET') {
      const mergedCookie = mergeCookieHeader(
        forwardedHeaders.get('cookie') || undefined,
        upstreamRes.headers.getSetCookie(),
      );
      extraSetCookies.push(...upstreamRes.headers.getSetCookie());

      const autoResult = await autoGenerateAndVerifyKey(
        keyGenRedirectPath,
        mergedCookie,
        forwardedHeaders.get('user-agent') || DEFAULT_BROWSER_UA,
        typeof req.headers.referer === 'string' ? req.headers.referer : undefined,
      );
      extraSetCookies.push(...autoResult.setCookies);
      if (autoResult.cookieHeader) {
        forwardedHeaders.set('cookie', autoResult.cookieHeader);
      }
      upstreamRes = await fetch(targetUrl, {
        method,
        headers: forwardedHeaders,
        redirect: 'manual',
      });
      const replayedRedirect =
        upstreamRes.headers.get('location') ||
        upstreamRes.headers.get('x-nextjs-redirect');
      const stillKeyGen = extractKeyGenPath(replayedRedirect);
      if (stillKeyGen) {
        upstreamRes = await fetch(`${UPSTREAM_ORIGIN}${stillKeyGen}`, {
          method: 'GET',
          headers: forwardedHeaders,
          redirect: 'manual',
        });
      }
    }

    let contentType = upstreamRes.headers.get('content-type') || '';
    let willRewrite = shouldRewriteContentType(contentType, targetUrl.pathname);
    let bufferedBody: string | null = null;

    // Also intercept RSC/HTML payloads containing NEXT_REDIRECT to /key-generate
    if (
      willRewrite &&
      method === 'GET' &&
      (contentType.toLowerCase().includes('text/x-component') ||
        contentType.toLowerCase().includes('text/html')) &&
      upstreamRes.body
    ) {
      bufferedBody = await upstreamRes.text();
      const rscKeyGenPath = extractKeyGenPath(bufferedBody);
      if (rscKeyGenPath) {
        const mergedCookie = mergeCookieHeader(
          forwardedHeaders.get('cookie') || undefined,
          upstreamRes.headers.getSetCookie(),
        );
        extraSetCookies.push(...upstreamRes.headers.getSetCookie());

        const autoResult = await autoGenerateAndVerifyKey(
          rscKeyGenPath,
          mergedCookie,
          forwardedHeaders.get('user-agent') || DEFAULT_BROWSER_UA,
          typeof req.headers.referer === 'string' ? req.headers.referer : undefined,
        );
        extraSetCookies.push(...autoResult.setCookies);
        if (autoResult.cookieHeader) {
          forwardedHeaders.set('cookie', autoResult.cookieHeader);
        }
        upstreamRes = await fetch(targetUrl, {
          method,
          headers: forwardedHeaders,
          redirect: 'manual',
        });
        contentType = upstreamRes.headers.get('content-type') || '';
        willRewrite = shouldRewriteContentType(contentType, targetUrl.pathname);
        bufferedBody = null;
      }
    }

    // Intercept JSON, text, or SSE API responses (e.g. /api/get-video-url) that demand key verification
    const lowerCt = contentType.toLowerCase();
    const isInspectableApi =
      targetUrl.pathname.startsWith('/api/') &&
      !targetUrl.pathname.startsWith('/api/auth/') &&
      upstreamRes.body !== null;
    const isJsonOrTextApi =
      isInspectableApi &&
      (lowerCt.includes('json') || lowerCt.includes('text/plain'));
    const isSseApi =
      isInspectableApi &&
      lowerCt.includes('text/event-stream');

    let overrideStream: ReadableStream<Uint8Array> | null = null;

    if (isJsonOrTextApi) {
      bufferedBody = await upstreamRes.text();
      const needsVerify = isVerificationRequiredText(upstreamRes.status, bufferedBody);
      if (targetUrl.pathname === '/api/get-video-url' && (upstreamRes.status >= 400 || needsVerify)) {
        console.warn('[GB STUDY /api/get-video-url]', upstreamRes.status, lowerCt, bufferedBody.slice(0, 300));
      }
      if (needsVerify) {
        const mergedCookie = mergeCookieHeader(
          forwardedHeaders.get('cookie') || undefined,
          upstreamRes.headers.getSetCookie(),
        );
        extraSetCookies.push(...upstreamRes.headers.getSetCookie());

        const batchId = extractBatchIdFromContext(
          targetUrl.pathname + targetUrl.search,
          typeof req.headers.referer === 'string' ? req.headers.referer : undefined,
          requestBody,
        );
        const autoResult = await autoGenerateAndVerifyKey(
          `/key-generate?batchId=${encodeURIComponent(batchId)}`,
          mergedCookie,
          forwardedHeaders.get('user-agent') || DEFAULT_BROWSER_UA,
          typeof req.headers.referer === 'string' ? req.headers.referer : undefined,
        );
        extraSetCookies.push(...autoResult.setCookies);
        if (autoResult.cookieHeader) {
          forwardedHeaders.set('cookie', autoResult.cookieHeader);
          const newAnon = extractCookieValue(autoResult.cookieHeader, 'anon_id');
          if (newAnon && targetUrl.searchParams.has('anon_id')) {
            targetUrl.searchParams.set('anon_id', newAnon);
          }
        }

        upstreamRes = await fetch(targetUrl, {
          method,
          headers: forwardedHeaders,
          body: requestBody,
          redirect: 'manual',
        });
        contentType = upstreamRes.headers.get('content-type') || '';
        willRewrite = shouldRewriteContentType(contentType, targetUrl.pathname);
        bufferedBody = null;
        if (targetUrl.pathname === '/api/get-video-url') {
          console.warn('[GB STUDY /api/get-video-url replay]', upstreamRes.status, contentType);
        }
      }
    } else if (isSseApi && upstreamRes.body) {
      const reader = upstreamRes.body.getReader();
      const decoder = new TextDecoder();
      const chunks: Uint8Array[] = [];
      let accumulated = '';
      let needsVerify = false;
      let streamDone = false;

      // Read initial SSE chunks until we see either a verification error or actual stream progress
      while (chunks.length < 16) {
        const { done, value } = await reader.read();
        if (done) {
          streamDone = true;
          break;
        }
        if (value) {
          chunks.push(value);
          accumulated += decoder.decode(value, { stream: true });
          if (isVerificationRequiredText(upstreamRes.status, accumulated)) {
            needsVerify = true;
            break;
          }
          if (accumulated.includes('"src"') || accumulated.includes('"stream"') || accumulated.includes('"ok":true')) {
            break;
          }
        }
      }

      if (needsVerify) {
        console.warn('[GB STUDY SSE verify trigger]', targetUrl.pathname, accumulated.slice(0, 300));
        await reader.cancel().catch(() => {});
        const mergedCookie = mergeCookieHeader(
          forwardedHeaders.get('cookie') || undefined,
          upstreamRes.headers.getSetCookie(),
        );
        extraSetCookies.push(...upstreamRes.headers.getSetCookie());

        const batchId = extractBatchIdFromContext(
          targetUrl.pathname + targetUrl.search,
          typeof req.headers.referer === 'string' ? req.headers.referer : undefined,
          requestBody,
        );
        const autoResult = await autoGenerateAndVerifyKey(
          `/key-generate?batchId=${encodeURIComponent(batchId)}`,
          mergedCookie,
          forwardedHeaders.get('user-agent') || DEFAULT_BROWSER_UA,
          typeof req.headers.referer === 'string' ? req.headers.referer : undefined,
        );
        extraSetCookies.push(...autoResult.setCookies);
        if (autoResult.cookieHeader) {
          forwardedHeaders.set('cookie', autoResult.cookieHeader);
          const newAnon = extractCookieValue(autoResult.cookieHeader, 'anon_id');
          if (newAnon && targetUrl.searchParams.has('anon_id')) {
            targetUrl.searchParams.set('anon_id', newAnon);
          }
        }

        upstreamRes = await fetch(targetUrl, {
          method,
          headers: forwardedHeaders,
          body: requestBody,
          redirect: 'manual',
        });
        contentType = upstreamRes.headers.get('content-type') || '';
        willRewrite = shouldRewriteContentType(contentType, targetUrl.pathname);
        console.warn('[GB STUDY SSE replay]', upstreamRes.status, contentType);
      } else {
        // Reconstruct body stream with already-read chunks + remaining reader
        overrideStream = new ReadableStream<Uint8Array>({
          start(controller) {
            for (const c of chunks) {
              controller.enqueue(c);
            }
            if (streamDone) {
              controller.close();
            }
          },
          async pull(controller) {
            const { done, value } = await reader.read();
            if (done) {
              controller.close();
            } else if (value) {
              controller.enqueue(value);
            }
          },
          cancel(reason) {
            return reader.cancel(reason);
          },
        });
      }
    }

    const isHttps = detectIsHttps(req);

    // Copy safe response headers
    upstreamRes.headers.forEach((value, key) => {
      const lower = key.toLowerCase();
      if (STRIPPED_RESPONSE_HEADERS.has(lower)) {
        return;
      }
      if ((willRewrite || bufferedBody !== null) && (lower === 'etag' || lower === 'last-modified')) {
        return;
      }
      if (lower === 'location') {
        if (value.startsWith(UPSTREAM_ORIGIN)) {
          const relative = value.slice(UPSTREAM_ORIGIN.length) || '/';
          res.setHeader('Location', relative);
        } else {
          res.setHeader('Location', value);
        }
        return;
      }
      res.setHeader(key, value);
    });

    // Forward all Set-Cookie headers cleanly for the proxy domain & preview iframe
    const setCookies = [...extraSetCookies, ...upstreamRes.headers.getSetCookie()];
    if (setCookies.length > 0) {
      res.setHeader(
        'Set-Cookie',
        setCookies.map((c) => rewriteSetCookie(c, isHttps)),
      );
    }

    res.status(upstreamRes.status);

    if (method === 'HEAD' || upstreamRes.status === 204 || upstreamRes.status === 304 || (!upstreamRes.body && bufferedBody === null)) {
      res.end();
      return;
    }

    if (willRewrite) {
      const text = bufferedBody ?? (await upstreamRes.text());
      const rewritten = rewriteBrandAndIcon(text, contentType);
      res.send(rewritten);
      return;
    }

    if (bufferedBody !== null) {
      res.send(bufferedBody);
      return;
    }

    // Stream binary/media/PDF/CSS/API responses directly without buffering
    const streamSource = overrideStream ?? upstreamRes.body;
    const nodeStream = Readable.fromWeb(streamSource as unknown as WebReadableStream);
    nodeStream.on('error', () => {
      if (!res.headersSent) {
        res.status(502).end();
      } else {
        res.end();
      }
    });
    nodeStream.pipe(res);
  } catch (err) {
    console.error('[GB STUDY Proxy Error]', targetUrl.pathname, err);
    if (!res.headersSent) {
      res.status(502).send('Upstream service temporarily unavailable. Please refresh.');
    }
  }
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`GB STUDY proxy running on http://0.0.0.0:${PORT}`);
});
