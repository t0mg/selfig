/**
 * Lightweight, privacy-first anonymous metrics helper for Selfig.
 *
 * Delegates to the shared `window.t0mgPages` script served by a
 * Cloudflare Worker. Never stores cookies, localStorage, or PII, 
 * and safely no-ops on localhost, offline, or when blocked.
 */

const VALID_SHARE_ACTIONS = new Set(['open', 'download', 'native']);

function send(event, dim1 = '', dim2 = '', dim3 = '') {
  try {
    if (typeof window !== 'undefined') {
      window.t0mgPages?.send(event, dim1, dim2, dim3);
    }
  } catch {
    // Metrics are strictly best-effort and must never affect app behavior.
  }
}

export function normalizeMode(matcherMode) {
  return matcherMode === 'proxy' ? 'hosted' : 'byok';
}

export function classifyGenerateError(error, mode) {
  const code = String(error?.code || '');
  const status = error?.status ?? error?.statusCode ?? 0;
  const message = String(error?.message || '');

  if (code === 'daily_quota_exceeded' || code === 'upstream_quota') {
    return 'quota';
  }
  if (code === 'rate_limited') {
    return 'rate_limit';
  }
  if (
    code === 'bot_check_failed' ||
    /bot verification|verification check|turnstile/i.test(message)
  ) {
    return 'bot_check';
  }
  if (
    code === 'content_blocked' ||
    ['safety', 'prohibited_content', 'blocklist', 'image_safety'].includes(code) ||
    /^Photo could not be analyzed/i.test(message)
  ) {
    return 'blocked';
  }
  if (
    mode === 'byok' &&
    (status === 401 || status === 403 || /API_KEY|api key|401|403/i.test(message))
  ) {
    return 'auth';
  }
  if (status === 429 || /quota|429|resource_exhausted/i.test(message)) {
    return 'quota';
  }
  return 'error';
}

export function trackGenerate({ mode, source }) {
  const safeMode = mode === 'hosted' ? 'hosted' : 'byok';
  const safeSource = source === 'camera' ? 'camera' : 'upload';
  send('generate', safeMode, safeSource);
}

export function trackGenerateError({ mode, error }) {
  const safeMode = mode === 'hosted' ? 'hosted' : 'byok';
  send('generate_error', safeMode, classifyGenerateError(error, safeMode));
}

export function trackShare(action) {
  if (VALID_SHARE_ACTIONS.has(action)) {
    send('share', action);
  }
}
