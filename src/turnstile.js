/**
 * Lightweight Cloudflare Turnstile loader & token manager.
 *
 * Only loads the Turnstile script when `siteKey` is configured and the app is
 * running in Hosted (Cloudflare Worker) mode. In pure BYOK mode, nothing is
 * loaded from Cloudflare.
 */

const TURNSTILE_SCRIPT_URL =
  'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';

let scriptPromise = null;

function loadTurnstileScript() {
  if (window.turnstile) return Promise.resolve(window.turnstile);
  if (scriptPromise) return scriptPromise;

  scriptPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = TURNSTILE_SCRIPT_URL;
    script.async = true;
    script.defer = true;
    script.onload = () => {
      if (window.turnstile) resolve(window.turnstile);
      else reject(new Error('Cloudflare Turnstile failed to initialize.'));
    };
    script.onerror = () => {
      scriptPromise = null;
      reject(new Error('Could not load Cloudflare Turnstile script.'));
    };
    document.head.appendChild(script);
  });

  return scriptPromise;
}

export class TurnstileManager {
  constructor(siteKey, containerEl) {
    this.siteKey = siteKey;
    this.containerEl = containerEl;
    this.widgetId = null;
    this.currentToken = null;
    this.pendingResolvers = [];
  }

  get enabled() {
    return Boolean(this.siteKey && this.containerEl);
  }

  async mount() {
    if (!this.enabled) return;
    if (this.widgetId !== null) {
      this.containerEl.classList.remove('hidden');
      return;
    }

    this.containerEl.classList.remove('hidden');
    const turnstile = await loadTurnstileScript();

    this.widgetId = turnstile.render(this.containerEl, {
      sitekey: this.siteKey,
      action: 'match',
      appearance: 'interaction-only',
      theme: 'auto',
      callback: (token) => {
        this.currentToken = token;
        const resolvers = this.pendingResolvers.splice(0);
        resolvers.forEach((r) => r.resolve(token));
      },
      'expired-callback': () => {
        this.currentToken = null;
      },
      'error-callback': () => {
        this.currentToken = null;
        const resolvers = this.pendingResolvers.splice(0);
        resolvers.forEach((r) =>
          r.reject(new Error('Bot verification failed. Please try again.')),
        );
      },
    });
  }

  async getToken(timeoutMs = 15000) {
    if (!this.enabled) return null;
    if (this.widgetId === null) {
      await this.mount();
    }
    if (this.currentToken) {
      return this.currentToken;
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.pendingResolvers.findIndex((r) => r.resolve === doneResolve);
        if (idx !== -1) this.pendingResolvers.splice(idx, 1);
        reject(new Error('Please complete the verification check and try again.'));
      }, timeoutMs);

      const doneResolve = (token) => {
        clearTimeout(timer);
        resolve(token);
      };
      const doneReject = (err) => {
        clearTimeout(timer);
        reject(err);
      };

      this.pendingResolvers.push({ resolve: doneResolve, reject: doneReject });

      try {
        window.turnstile?.execute(this.widgetId);
      } catch {
        // Widget may already be executing automatically
      }
    });
  }

  reset() {
    this.currentToken = null;
    if (this.widgetId !== null && window.turnstile) {
      try {
        window.turnstile.reset(this.widgetId);
      } catch {
        // Ignore reset errors if widget was unmounted
      }
    }
  }

  unmount() {
    this.currentToken = null;
    this.pendingResolvers.splice(0);
    if (this.widgetId !== null && window.turnstile) {
      try {
        window.turnstile.remove(this.widgetId);
      } catch {
        // Ignore cleanup errors
      }
      this.widgetId = null;
    }
    this.containerEl?.classList.add('hidden');
  }
}
