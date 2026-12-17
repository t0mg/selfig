/**
 * Zero-dependency Cloudflare Worker proxy for Selfig.
 *
 * Keeps `GEMINI_API_KEY` strictly server-side while reusing the exact same
 * `src/decision-engine.js` matcher used in client-side BYOK mode.
 *
 * Defense-in-depth protections:
 *   1. Locked-down surface: only `GET /api/health` and `POST /api/match`
 *      with fixed model (`gemini-decision-2`) and fixed LEGO catalog.
 *   2. Strict CORS & Origin verification (`ALLOWED_ORIGINS`, `REQUIRE_ORIGIN`).
 *   3. Payload size cap + strict MIME allowlist + image magic-byte check.
 *   4. Per-IP and global burst rate limiting (`IP_RATE_LIMITER`, `GLOBAL_RATE_LIMITER`).
 *   5. Cloudflare Turnstile bot verification (`TURNSTILE_SECRET_KEY`).
 *   6. Global daily budget cap (`DAILY_QUOTA_KV` + `DAILY_LIMIT`).
 */

import {
  BAM_IMG_URL,
  MATCHER_MODEL,
  PAB_IMG_URL,
  createDecisionsClient,
  matchMinifigWithDecisions,
} from '../src/decision-engine.js';

export const ALLOWED_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
]);

// Base64 expands bytes by ~4/3; 512 KB raw image ≈ 683 KB base64 + JSON envelope.
export const MAX_IMAGE_BYTES = 512 * 1024;
export const MAX_BODY_BYTES = 750 * 1024;

const CATALOG_CATEGORIES = [
  'BAM_HEAD',
  'BAM_HEADWEAR',
  'BAM_TORSO',
  'BAM_LEG',
  'BAM_ACC',
];

const TURNSTILE_VERIFY_URL =
  'https://challenges.cloudflare.com/turnstile/v0/siteverify';

const CATALOG_CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour

let cachedCatalog = null;
let cachedCatalogAt = 0;

export async function loadWorkerCatalog(env, fetchFn = fetch) {
  if (cachedCatalog && Date.now() - cachedCatalogAt < CATALOG_CACHE_TTL_MS) {
    return cachedCatalog;
  }

  // Optional override: Cloudflare KV (`catalog:BAM_*`) if populated
  if (env?.DAILY_QUOTA_KV) {
    const entries = await Promise.all(
      CATALOG_CATEGORIES.map(async (cat) => {
        const raw = await env.DAILY_QUOTA_KV.get(`catalog:${cat}`, 'json');
        return [cat, Array.isArray(raw) ? raw : null];
      }),
    );

    if (entries.every(([, parts]) => Array.isArray(parts) && parts.length > 0)) {
      cachedCatalog = Object.fromEntries(entries);
      cachedCatalogAt = Date.now();
      return cachedCatalog;
    }
  }

  // Primary source: live `catalog-final.json` published with the static frontend
  if (env?.CATALOG_URL) {
    const res = await fetchFn(env.CATALOG_URL, {
      signal: AbortSignal.timeout(10_000),
    });
    if (res.ok) {
      const json = await res.json();
      if (json?.catalog) {
        cachedCatalog = json.catalog;
        cachedCatalogAt = Date.now();
        return cachedCatalog;
      }
    }
  }

  return cachedCatalog;
}

export function resetCatalogCache() {
  cachedCatalog = null;
  cachedCatalogAt = 0;
}

export function parseCsvSet(value) {
  if (!value || typeof value !== 'string') return new Set();
  return new Set(
    value
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

export function isOriginAllowed(origin, env) {
  const allowed = parseCsvSet(env?.ALLOWED_ORIGINS);
  if (!origin) return false;
  return allowed.has(origin);
}

function buildCorsHeaders(origin, env) {
  const headers = {
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
  if (origin && isOriginAllowed(origin, env)) {
    headers['Access-Control-Allow-Origin'] = origin;
  }
  return headers;
}

function jsonResponse(payload, status, corsHeaders) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...corsHeaders,
    },
  });
}

function decodeBase64Bytes(base64) {
  if (typeof base64 !== 'string' || base64.length === 0) {
    return null;
  }
  const cleaned = base64.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned) || cleaned.length % 4 === 1) {
    return null;
  }

  const estimatedBytes = Math.floor((cleaned.length * 3) / 4);
  if (estimatedBytes > MAX_IMAGE_BYTES) {
    return { tooLarge: true, byteLength: estimatedBytes };
  }

  try {
    const binary = atob(cleaned);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return { bytes, cleaned, tooLarge: bytes.length > MAX_IMAGE_BYTES };
  } catch {
    return null;
  }
}

function matchesImageMagicBytes(bytes, mimeType) {
  if (!bytes || bytes.length < 12) return false;
  if (mimeType === 'image/jpeg') {
    return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  if (mimeType === 'image/png') {
    return (
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47
    );
  }
  if (mimeType === 'image/webp') {
    return (
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46 &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x45 &&
      bytes[10] === 0x42 &&
      bytes[11] === 0x50
    );
  }
  return false;
}

/**
 * Validates the incoming image payload (`photoBase64` + `mimeType`).
 */
export function validateImagePayload(body) {
  if (!body || typeof body !== 'object') {
    return {
      ok: false,
      status: 400,
      error: 'invalid_payload',
      message: 'Request body must be a JSON object.',
    };
  }

  const mimeType = body.mimeType || 'image/jpeg';
  if (!ALLOWED_MIME_TYPES.has(mimeType)) {
    return {
      ok: false,
      status: 400,
      error: 'unsupported_media_type',
      message: 'Only JPEG, PNG, and WebP images are supported.',
    };
  }

  const decoded = decodeBase64Bytes(body.photoBase64);
  if (!decoded) {
    return {
      ok: false,
      status: 400,
      error: 'invalid_image',
      message: 'Invalid base64 image payload.',
    };
  }
  if (decoded.tooLarge) {
    return {
      ok: false,
      status: 413,
      error: 'image_too_large',
      message: 'Image exceeds the 512 KB limit.',
    };
  }
  if (!matchesImageMagicBytes(decoded.bytes, mimeType)) {
    return {
      ok: false,
      status: 400,
      error: 'invalid_image',
      message: 'Uploaded bytes do not match the declared image format.',
    };
  }

  return {
    ok: true,
    photoBase64: decoded.cleaned,
    mimeType,
  };
}

/**
 * Verifies a Cloudflare Turnstile token against Cloudflare's siteverify API.
 */
export async function verifyTurnstileToken({
  token,
  clientIp,
  env,
  fetchFn = fetch,
}) {
  if (!env?.TURNSTILE_SECRET_KEY) {
    return { ok: true, skipped: true };
  }

  if (typeof token !== 'string' || token.length === 0 || token.length > 2048) {
    return {
      ok: false,
      error: 'bot_check_failed',
      message: 'Missing bot verification token. Please complete the check and retry.',
    };
  }

  const form = new URLSearchParams();
  form.set('secret', env.TURNSTILE_SECRET_KEY);
  form.set('response', token);
  if (clientIp && clientIp !== 'unknown') {
    form.set('remoteip', clientIp);
  }

  let data;
  try {
    const res = await fetchFn(TURNSTILE_VERIFY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      signal: AbortSignal.timeout(10_000),
      body: form.toString(),
    });

    if (!res.ok) {
      return {
        ok: false,
        error: 'bot_check_failed',
        message: 'Bot verification service unavailable. Please retry.',
      };
    }

    data = await res.json();
  } catch {
    return {
      ok: false,
      error: 'bot_check_failed',
      message: 'Bot verification failed. Please retry.',
    };
  }

  if (!data?.success) {
    return {
      ok: false,
      error: 'bot_check_failed',
      message: 'Bot verification failed. Please retry.',
    };
  }

  if (data.action !== 'match') {
    return {
      ok: false,
      error: 'bot_check_failed',
      message: 'Bot verification action mismatch.',
    };
  }

  const allowedHosts = parseCsvSet(env.TURNSTILE_ALLOWED_HOSTNAMES);
  if (allowedHosts.size > 0 && !allowedHosts.has(data.hostname)) {
    return {
      ok: false,
      error: 'bot_check_failed',
      message: 'Bot verification hostname mismatch.',
    };
  }

  return { ok: true, hostname: data.hostname };
}

/**
 * Global daily cap backed by Cloudflare Workers KV (`DAILY_QUOTA_KV`).
 */
export async function checkAndIncrementDailyQuota(env, now = new Date()) {
  if (!env?.DAILY_QUOTA_KV) {
    return { ok: true, skipped: true };
  }

  const dailyLimit = Number.parseInt(String(env.DAILY_LIMIT ?? '500'), 10);
  if (!Number.isFinite(dailyLimit) || dailyLimit <= 0) {
    return { ok: true, skipped: true };
  }

  const dateKey = `daily:${now.toISOString().slice(0, 10)}`;
  const raw = await env.DAILY_QUOTA_KV.get(dateKey);
  const current = raw ? Number.parseInt(raw, 10) || 0 : 0;

  if (current >= dailyLimit) {
    return {
      ok: false,
      current,
      limit: dailyLimit,
    };
  }

  await env.DAILY_QUOTA_KV.put(dateKey, String(current + 1), {
    expirationTtl: 172800,
  });

  return { ok: true, current: current + 1, limit: dailyLimit };
}

const PART_IMAGE_PATH_RE = /^\/api\/part-image\/(\d{3,10})$/;
const PART_IMAGE_CACHE_SECONDS = 60 * 60 * 24 * 30; // 30 days

async function fetchLegoUpstreamImage(imageUrl, fetchFn) {
  return fetchFn(imageUrl, {
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      Accept: 'image/webp,image/jpeg,image/*,*/*;q=0.8',
    },
    signal: AbortSignal.timeout(10_000),
    cf: {
      cacheTtl: PART_IMAGE_CACHE_SECONDS,
      cacheEverything: true,
    },
  });
}

async function proxyLegoPartImage(partId, source = 'bam', fetchFn = fetch) {
  const urls =
    source === 'pab'
      ? [PAB_IMG_URL(partId)]
      : [BAM_IMG_URL(partId), PAB_IMG_URL(partId)];

  let upstream = null;
  for (const imageUrl of urls) {
    try {
      const res = await fetchLegoUpstreamImage(imageUrl, fetchFn);
      if (res.ok) {
        upstream = res;
        break;
      }
      upstream = res;
      if (res.status !== 403 && res.status !== 404) {
        break;
      }
    } catch {
      upstream = null;
    }
  }

  if (!upstream) {
    return new Response('Upstream image fetch failed', {
      status: 502,
      headers: { 'Access-Control-Allow-Origin': '*' },
    });
  }

  if (!upstream.ok) {
    return new Response('Part image not found', {
      status: upstream.status === 404 ? 404 : 502,
      headers: { 'Access-Control-Allow-Origin': '*' },
    });
  }

  const contentType = upstream.headers.get('Content-Type') || 'image/webp';
  if (!contentType.toLowerCase().startsWith('image/')) {
    return new Response('Invalid upstream image type', {
      status: 502,
      headers: { 'Access-Control-Allow-Origin': '*' },
    });
  }

  return new Response(upstream.body, {
    status: 200,
    headers: {
      'Content-Type': contentType,
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': `public, max-age=${PART_IMAGE_CACHE_SECONDS}, immutable`,
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

/**
 * Creates a Cloudflare Worker fetch handler (injectable dependencies for unit testing).
 */
export function createWorkerHandler({
  catalog: staticCatalog = null,
  createClient = createDecisionsClient,
  runMatcher = matchMinifigWithDecisions,
  fetchFn = fetch,
} = {}) {
  return {
    async fetch(request, env) {
      const url = new URL(request.url);
      const origin = request.headers.get('Origin');
      const corsHeaders = buildCorsHeaders(origin, env);

      // Preflight
      if (request.method === 'OPTIONS') {
        if (origin && !isOriginAllowed(origin, env)) {
          return jsonResponse(
            { error: 'forbidden_origin', message: 'Origin not allowed.' },
            403,
            corsHeaders,
          );
        }
        return new Response(null, { status: 204, headers: corsHeaders });
      }

      // Health check
      if (request.method === 'GET' && url.pathname === '/api/health') {
        const catalog = staticCatalog || (await loadWorkerCatalog(env, fetchFn));
        const partsCount = catalog
          ? Object.values(catalog).reduce(
              (sum, list) => sum + (Array.isArray(list) ? list.length : 0),
              0,
            )
          : 0;

        return jsonResponse(
          {
            ok: true,
            model: MATCHER_MODEL,
            turnstileRequired: Boolean(env?.TURNSTILE_SECRET_KEY),
            geminiConfigured: Boolean(env?.GEMINI_API_KEY),
            catalogParts: partsCount,
          },
          200,
          corsHeaders,
        );
      }

      // Edge-cached CORS proxy for LEGO part thumbnails (enables canvas export for share cards)
      const partImageMatch = url.pathname.match(PART_IMAGE_PATH_RE);
      if ((request.method === 'GET' || request.method === 'HEAD') && partImageMatch) {
        const source = url.searchParams.get('source') === 'pab' ? 'pab' : 'bam';
        return proxyLegoPartImage(partImageMatch[1], source, fetchFn);
      }

      if (url.pathname !== '/api/match') {
        return jsonResponse(
          { error: 'not_found', message: 'Endpoint not found.' },
          404,
          corsHeaders,
        );
      }

      if (request.method !== 'POST') {
        return jsonResponse(
          { error: 'method_not_allowed', message: 'Use POST /api/match.' },
          405,
          corsHeaders,
        );
      }

      // 1. Strict Origin validation
      const requireOrigin = String(env?.REQUIRE_ORIGIN ?? 'true') !== 'false';
      if (origin) {
        if (!isOriginAllowed(origin, env)) {
          return jsonResponse(
            { error: 'forbidden_origin', message: 'Origin not allowed.' },
            403,
            corsHeaders,
          );
        }
      } else if (requireOrigin) {
        return jsonResponse(
          { error: 'forbidden_origin', message: 'Missing required Origin header.' },
          403,
          corsHeaders,
        );
      }

      // 2. Content-Type & body size guard
      const contentType = request.headers.get('Content-Type') || '';
      if (!contentType.toLowerCase().includes('application/json')) {
        return jsonResponse(
          {
            error: 'unsupported_media_type',
            message: 'Content-Type must be application/json.',
          },
          415,
          corsHeaders,
        );
      }

      const contentLength = Number.parseInt(
        request.headers.get('Content-Length') || '0',
        10,
      );
      if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
        return jsonResponse(
          {
            error: 'payload_too_large',
            message: 'Request payload exceeds maximum allowed size.',
          },
          413,
          corsHeaders,
        );
      }

      // 3. Per-IP and global burst rate limits (Cloudflare native bindings)
      const clientIp = request.headers.get('CF-Connecting-IP') || 'unknown';
      if (env?.IP_RATE_LIMITER) {
        const { success } = await env.IP_RATE_LIMITER.limit({ key: clientIp });
        if (!success) {
          return jsonResponse(
            {
              error: 'rate_limited',
              message:
                'Too many matches from your IP. Wait a minute or switch to your own Gemini API key.',
            },
            429,
            corsHeaders,
          );
        }
      }

      if (env?.GLOBAL_RATE_LIMITER) {
        const { success } = await env.GLOBAL_RATE_LIMITER.limit({ key: 'global' });
        if (!success) {
          return jsonResponse(
            {
              error: 'rate_limited',
              message:
                'The free hosted service is busy right now. Try again shortly or use your own Gemini API key.',
            },
            429,
            corsHeaders,
          );
        }
      }

      // 4. Parse & validate image payload
      const rawBody = await request.text();
      if (rawBody.length > MAX_BODY_BYTES) {
        return jsonResponse(
          {
            error: 'payload_too_large',
            message: 'Request payload exceeds maximum allowed size.',
          },
          413,
          corsHeaders,
        );
      }

      let body;
      try {
        body = JSON.parse(rawBody);
      } catch {
        return jsonResponse(
          { error: 'invalid_json', message: 'Malformed JSON body.' },
          400,
          corsHeaders,
        );
      }

      const imageCheck = validateImagePayload(body);
      if (!imageCheck.ok) {
        return jsonResponse(
          { error: imageCheck.error, message: imageCheck.message },
          imageCheck.status,
          corsHeaders,
        );
      }

      // 5. Cloudflare Turnstile bot verification (when TURNSTILE_SECRET_KEY is configured)
      const turnstile = await verifyTurnstileToken({
        token: body.turnstileToken,
        clientIp,
        env,
        fetchFn,
      });
      if (!turnstile.ok) {
        return jsonResponse(
          { error: turnstile.error, message: turnstile.message },
          403,
          corsHeaders,
        );
      }

      // 6. Global daily cap (when DAILY_QUOTA_KV is bound)
      const quota = await checkAndIncrementDailyQuota(env);
      if (!quota.ok) {
        return jsonResponse(
          {
            error: 'daily_quota_exceeded',
            message:
              'Today’s free match limit has been reached. Come back tomorrow or use your own Gemini API key!',
          },
          429,
          corsHeaders,
        );
      }

      // 7. Server-side API key & catalog check
      if (!env?.GEMINI_API_KEY) {
        return jsonResponse(
          {
            error: 'service_misconfigured',
            message: 'Hosted matching service is temporarily unavailable.',
          },
          503,
          corsHeaders,
        );
      }

      const catalog = staticCatalog || (await loadWorkerCatalog(env, fetchFn));
      if (!catalog) {
        return jsonResponse(
          {
            error: 'catalog_unavailable',
            message: 'LEGO parts catalog is temporarily unavailable.',
          },
          503,
          corsHeaders,
        );
      }

      // 8. Run shared Gemini Decision 2 matching engine
      try {
        const ai = createClient(env.GEMINI_API_KEY, fetchFn);
        const result = await runMatcher({
          ai,
          catalog,
          photoBase64: imageCheck.photoBase64,
          mimeType: imageCheck.mimeType,
        });

        return jsonResponse(
          {
            parts: result.parts,
            personDescription: result.personDescription,
          },
          200,
          corsHeaders,
        );
      } catch (error) {
        const status = error?.status ?? error?.statusCode ?? 0;
        const msg = String(error?.message || '');

        if (
          msg.startsWith('Photo could not be analyzed') ||
          ['safety', 'prohibited_content', 'blocklist', 'image_safety', 'content_blocked'].includes(
            error?.code,
          )
        ) {
          return jsonResponse(
            { error: 'content_blocked', message: msg || 'Photo was blocked by safety filters.' },
            400,
            corsHeaders,
          );
        }

        if (status === 429 || /quota|429|resource_exhausted/i.test(msg)) {
          return jsonResponse(
            {
              error: 'upstream_quota',
              message:
                'Free AI quota is temporarily exhausted. Try again soon or use your own Gemini API key.',
            },
            429,
            corsHeaders,
          );
        }

        console.error(
          JSON.stringify({
            event: 'match_error',
            status: status || 'unknown',
            errorName: error?.name || 'Error',
          }),
        );
        return jsonResponse(
          {
            error: 'match_failed',
            message: 'Matching failed on the server. Please try again.',
          },
          502,
          corsHeaders,
        );
      }
    },
  };
}

export default createWorkerHandler();
