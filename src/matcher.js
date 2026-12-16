/**
 * Browser Matcher adapter — prepares the user's photo, loads the LEGO catalog,
 * and runs minifigure matching in either:
 *   - BYOK mode: calls `src/decision-engine.js` (`gemini-decision-2` via `@google/genai`
 *     with medium-resolution image input) directly from the browser
 *   - Hosted proxy mode: sends the resized JPEG (+ optional Cloudflare Turnstile token)
 *     to the Cloudflare Worker endpoint (`POST /api/match`), which runs the exact same
 *     `src/decision-engine.js` server-side with a secret `GEMINI_API_KEY`.
 */

import {
  createDecisionsClient,
  matchMinifigWithDecisions,
} from './decision-engine.js';

function normalizeMatchEndpoint(proxyUrl) {
  if (!proxyUrl) return null;
  const trimmed = proxyUrl.trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  return trimmed.endsWith('/api/match') ? trimmed : `${trimmed}/api/match`;
}

export class Matcher {
  /**
   * @param {string | { apiKey?: string, proxyUrl?: string, getTurnstileToken?: () => Promise<string | null>, onTurnstileConsumed?: () => void }} configOrApiKey
   */
  constructor(configOrApiKey) {
    if (typeof configOrApiKey === 'string') {
      this.apiKey = configOrApiKey;
      this.proxyEndpoint = null;
      this.getTurnstileToken = null;
      this.onTurnstileConsumed = null;
    } else {
      this.apiKey = configOrApiKey?.apiKey ?? null;
      this.proxyEndpoint = normalizeMatchEndpoint(configOrApiKey?.proxyUrl);
      this.getTurnstileToken = configOrApiKey?.getTurnstileToken ?? null;
      this.onTurnstileConsumed = configOrApiKey?.onTurnstileConsumed ?? null;
    }

    this.mode = this.proxyEndpoint ? 'proxy' : 'byok';
    this.ai =
      this.mode === 'byok' && this.apiKey
        ? createDecisionsClient(this.apiKey)
        : null;
    this.catalog = null;
    this.hasDescriptions = false;
  }

  async loadCatalog() {
    if (this.mode === 'proxy') {
      // In hosted proxy mode, the Cloudflare Worker bundles the catalog server-side.
      return;
    }

    const base = import.meta.env.BASE_URL;

    // Try to load enriched catalog first
    try {
      const res = await fetch(`${base}data/catalog-final.json`);
      if (res.ok) {
        const data = await res.json();
        this.catalog = data.catalog;
        const samplePart = Object.values(this.catalog)[0]?.[0];
        this.hasDescriptions =
          Boolean(samplePart?.description) &&
          samplePart.description !== samplePart.name;
        console.log('Loaded enriched catalog, has descriptions:', this.hasDescriptions);
        return;
      }
    } catch (e) {
      console.log('No enriched catalog, trying raw catalog');
    }

    // Fallback to raw catalog
    const res = await fetch(`${base}data/catalog.json`);
    const data = await res.json();
    this.catalog = data.catalog;
    this.hasDescriptions = false;
    console.log('Loaded raw catalog');
  }

  /**
   * Main matching function — takes a user photo and returns the best matching parts.
   *
   * @param {File} photoFile - The user's uploaded photo
   * @param {function} onProgress - Progress callback (step, message)
   * @returns {Promise<{parts: Array, personDescription: string, signals?: object, usage?: object}>}
   */
  async match(photoFile, onProgress = () => {}) {
    onProgress(10, 'Preparing your photo...');
    const photoBase64 = await this.fileToBase64(photoFile);

    // Hosted Cloudflare Worker proxy path
    if (this.mode === 'proxy') {
      let turnstileToken = null;
      if (this.getTurnstileToken) {
        onProgress(20, 'Verifying request...');
        turnstileToken = await this.getTurnstileToken();
      }

      onProgress(40, 'Matching LEGO parts with Gemini Decision 2...');
      try {
        const payload = {
          photoBase64,
          mimeType: 'image/jpeg',
        };
        if (turnstileToken) {
          payload.turnstileToken = turnstileToken;
        }

        const res = await fetch(this.proxyEndpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });

        if (!res.ok) {
          let errData = null;
          try {
            errData = await res.json();
          } catch {
            // Non-JSON error body
          }
          const error = new Error(
            errData?.message || `Match service returned HTTP ${res.status}`,
          );
          error.status = res.status;
          error.code = errData?.error || 'proxy_error';
          throw error;
        }

        const data = await res.json();
        onProgress(100, 'Done!');
        return data;
      } finally {
        // Turnstile tokens are single-use; reset after every proxy attempt
        this.onTurnstileConsumed?.();
      }
    }

    // Direct browser BYOK path
    if (!this.ai) {
      throw new Error('Missing Gemini API key');
    }

    if (!this.catalog) await this.loadCatalog();

    return matchMinifigWithDecisions({
      ai: this.ai,
      catalog: this.catalog,
      photoBase64,
      mimeType: 'image/jpeg',
      onProgress,
    });
  }

  async fileToBase64(file) {
    const MAX_SIZE = 1024;
    const JPEG_QUALITY = 0.75;

    // Load the image
    const bitmap = await createImageBitmap(file);
    const { width, height } = bitmap;

    // Calculate scaled dimensions (cap longest edge at MAX_SIZE)
    let newW = width;
    let newH = height;
    if (width > MAX_SIZE || height > MAX_SIZE) {
      const scale = MAX_SIZE / Math.max(width, height);
      newW = Math.round(width * scale);
      newH = Math.round(height * scale);
    }

    // Draw onto an offscreen canvas and re-encode as JPEG
    const canvas = document.createElement('canvas');
    canvas.width = newW;
    canvas.height = newH;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bitmap, 0, 0, newW, newH);
    bitmap.close();

    return new Promise((resolve) => {
      canvas.toBlob(
        (blob) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result.split(',')[1]);
          reader.readAsDataURL(blob);
        },
        'image/jpeg',
        JPEG_QUALITY,
      );
    });
  }
}
