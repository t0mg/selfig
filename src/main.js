/**
 * Selfig — Main Application
 * Wires together the camera, matcher, and UI.
 */

import './style.css';
import { Camera } from './camera.js';
import { Matcher } from './matcher.js';
import {
  DEFAULT_SITE_URL,
  buildShareCaption,
  renderShareCard,
} from './share-card.js';
import { TurnstileManager } from './turnstile.js';

// ── Config (set at build time via .env or GitHub Actions vars) ──
const PROXY_URL = (import.meta.env.VITE_API_PROXY_URL || '').trim();
const TURNSTILE_SITE_KEY = (import.meta.env.VITE_TURNSTILE_SITE_KEY || '').trim();
const SITE_URL =
  window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1'
    ? DEFAULT_SITE_URL
    : `${window.location.origin}${window.location.pathname}`;

const LEGO_PAB_BASE = 'https://www.lego.com/pick-and-build/pick-a-brick';

function getLegoPartUrl(partId) {
  const id = encodeURIComponent(String(partId));
  return `${LEGO_PAB_BASE}?query=${id}&selectedElement=${id}`;
}

function getLegoAllPartsUrl(parts) {
  const ids = (parts || [])
    .map((p) => p?.partId)
    .filter(Boolean);
  if (ids.length === 0) {
    return `${LEGO_PAB_BASE}`;
  }
  return `${LEGO_PAB_BASE}?query=${encodeURIComponent(ids.join(' '))}`;
}

// ── State ──
let matcher = null;
let currentPhoto = null;
let currentDescription = null;
const camera = new Camera();

// Register Service Worker for Image Caching
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    // Determine the base path dynamically if hosted on GitHub Pages
    const basePath = window.location.pathname.endsWith('/')
      ? window.location.pathname
      : window.location.pathname.substring(0, window.location.pathname.lastIndexOf('/') + 1);
    navigator.serviceWorker.register(`${basePath}sw.js`).catch(err => {
      console.warn('Service worker registration failed:', err);
    });
  });
}

// ── DOM Elements ──
const $ = (id) => document.getElementById(id);

const modeBar = $('mode-bar');
const modeStatus = $('mode-status');
const modeSwitchBtn = $('mode-switch-btn');

const apiKeySection = $('api-key-section');
const apiKeyInput = $('api-key-input');
const apiKeySubmit = $('api-key-submit');
const hostedReturnWrap = $('hosted-return-wrap');
const useHostedBtn = $('use-hosted-btn');
const mainContent = $('main-content');

const fallbackBanner = $('fallback-banner');
const fallbackBannerText = $('fallback-banner-text');
const fallbackByokBtn = $('fallback-byok-btn');
const turnstileContainer = $('turnstile-container');
const turnstile = new TurnstileManager(TURNSTILE_SITE_KEY, turnstileContainer);

const uploadArea = $('upload-area');
const uploadPlaceholder = $('upload-placeholder');
const uploadPreview = $('upload-preview');
const fileInput = $('file-input');
const cameraBtn = $('camera-btn');
const matchBtn = $('match-btn');

const cameraModal = $('camera-modal');
const cameraClose = $('camera-close');
const cameraCapture = $('camera-capture');
const cameraSwitch = $('camera-switch');

const uploadSection = $('upload-section');
const matchingSection = $('matching-section');
const matchingPhotoImg = $('matching-photo-img');
const matchingStatus = $('matching-status');
const progressFill = $('progress-fill');

const resultsSection = $('results-section');
const resultSourceImg = $('result-source-img');
const minifigAssembly = $('minifig-assembly');
const partsGrid = $('parts-grid');
const partsList = $('parts-list');
const copyPartsBtn = $('copy-parts-btn');
const legoLink = $('lego-link');
const shareBtn = $('share-btn');
const shareModal = $('share-modal');
const shareModalBackdrop = $('share-modal-backdrop');
const shareClose = $('share-close');
const sharePreviewImg = $('share-preview-img');
const shareDownloadBtn = $('share-download-btn');
const shareNativeBtn = $('share-native-btn');
const shareCaptionBtn = $('share-caption-btn');
const rematchBtn = $('rematch-btn');
const retryBtn = $('retry-btn');

// ── Toast ──
function showToast(message, duration = 4000) {
  let toast = document.querySelector('.toast');
  if (!toast) {
    toast = document.createElement('div');
    toast.className = 'toast';
    document.body.appendChild(toast);
  }
  toast.textContent = message;
  requestAnimationFrame(() => {
    toast.classList.add('visible');
    setTimeout(() => toast.classList.remove('visible'), duration);
  });
}

// ── Step Management ──
function setStep(step) {
  document.querySelectorAll('.step').forEach(el => {
    const s = parseInt(el.dataset.step);
    el.classList.toggle('active', s === step);
    el.classList.toggle('completed', s < step);
  });

  uploadSection.classList.toggle('hidden', step !== 1);
  matchingSection.classList.toggle('hidden', step !== 2);
  resultsSection.classList.toggle('hidden', step !== 3);

  // Scroll to top smoothly
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

// ── Mode & API Key Management (Hosted Worker + BYOK) ──
function updateModeBar() {
  if (!matcher) {
    modeBar.classList.add('hidden');
    return;
  }

  modeBar.classList.remove('hidden');
  if (matcher.mode === 'proxy') {
    modeStatus.textContent = '⚡ Free Hosted AI';
    modeSwitchBtn.textContent = 'Use own API key';
  } else {
    modeStatus.textContent = '🔑 Using your API key';
    modeSwitchBtn.textContent = PROXY_URL ? 'Switch to free hosted' : 'Change key';
  }
}

function showFallbackBanner(message) {
  fallbackBannerText.textContent = message;
  fallbackBanner.classList.remove('hidden');
}

function hideFallbackBanner() {
  fallbackBanner.classList.add('hidden');
}

function openApiKeyPrompt() {
  turnstile.unmount();
  matcher = null;
  hideFallbackBanner();
  updateModeBar();

  mainContent.classList.add('hidden');
  apiKeySection.classList.remove('hidden');
  hostedReturnWrap.classList.toggle('hidden', !PROXY_URL);

  const saved = localStorage.getItem('selfig_api_key');
  if (saved) apiKeyInput.value = saved;
  apiKeyInput.focus();
}

function activateHostedMode() {
  localStorage.removeItem('selfig_mode');
  hideFallbackBanner();

  matcher = new Matcher({
    proxyUrl: PROXY_URL,
    getTurnstileToken: turnstile.enabled ? () => turnstile.getToken() : null,
    onTurnstileConsumed: turnstile.enabled ? () => turnstile.reset() : null,
  });

  apiKeySection.classList.add('hidden');
  mainContent.classList.remove('hidden');
  updateModeBar();
  setStep(1);

  if (turnstile.enabled) {
    turnstile.mount().catch((err) => {
      console.warn('Turnstile mount failed:', err);
    });
  }
}

function activateByokMode(apiKey) {
  localStorage.setItem('selfig_mode', 'byok');
  turnstile.unmount();
  hideFallbackBanner();

  matcher = new Matcher({ apiKey });
  apiKeySection.classList.add('hidden');
  mainContent.classList.remove('hidden');
  updateModeBar();
  setStep(1);

  // Pre-load catalog for direct client-side matching
  matcher.loadCatalog().catch((err) => {
    console.error('Failed to load catalog:', err);
  });
}

function initApiKey() {
  apiKeySubmit.addEventListener('click', () => {
    const key = apiKeyInput.value.trim();
    if (!key) {
      showToast('Please enter your Gemini API key');
      return;
    }
    localStorage.setItem('selfig_api_key', key);
    activateByokMode(key);
  });

  apiKeyInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') apiKeySubmit.click();
  });

  useHostedBtn.addEventListener('click', () => {
    if (PROXY_URL) activateHostedMode();
  });

  modeSwitchBtn.addEventListener('click', () => {
    if (!matcher) return;
    if (matcher.mode === 'proxy') {
      const saved = localStorage.getItem('selfig_api_key');
      if (saved) {
        activateByokMode(saved);
      } else {
        openApiKeyPrompt();
      }
    } else if (PROXY_URL) {
      activateHostedMode();
    } else {
      openApiKeyPrompt();
    }
  });

  fallbackByokBtn.addEventListener('click', () => {
    const saved = localStorage.getItem('selfig_api_key');
    if (saved) {
      activateByokMode(saved);
    } else {
      openApiKeyPrompt();
    }
  });

  // Choose initial mode: prefer hosted proxy when configured unless user opted into BYOK
  const preferByok = localStorage.getItem('selfig_mode') === 'byok';
  const savedKey = localStorage.getItem('selfig_api_key');

  if (PROXY_URL && !preferByok) {
    activateHostedMode();
  } else if (savedKey) {
    activateByokMode(savedKey);
  } else {
    openApiKeyPrompt();
  }
}

// ── Photo Upload ──
function initUpload() {
  // Click to browse
  uploadArea.addEventListener('click', (e) => {
    if (e.target.closest('#match-btn') || e.target.closest('#camera-btn')) return;
    fileInput.click();
  });

  // File input change
  fileInput.addEventListener('change', (e) => {
    if (e.target.files[0]) handlePhoto(e.target.files[0]);
  });

  // Drag & drop
  uploadArea.addEventListener('dragover', (e) => {
    e.preventDefault();
    uploadArea.classList.add('drag-over');
  });

  uploadArea.addEventListener('dragleave', () => {
    uploadArea.classList.remove('drag-over');
  });

  uploadArea.addEventListener('drop', (e) => {
    e.preventDefault();
    uploadArea.classList.remove('drag-over');
    const file = e.dataTransfer.files[0];
    if (file?.type.startsWith('image/')) {
      handlePhoto(file);
    } else {
      showToast('Please drop an image file');
    }
  });

  // Match button
  matchBtn.addEventListener('click', startMatching);
}

function handlePhoto(file) {
  currentPhoto = file;

  const url = URL.createObjectURL(file);
  uploadPreview.src = url;
  uploadPreview.classList.remove('hidden');
  uploadPlaceholder.classList.add('hidden');
  matchBtn.classList.remove('hidden');
  matchBtn.disabled = false;

  // Animate the preview in
  uploadPreview.style.animation = 'fadeSlideUp 0.3s ease-out';
}

// ── Camera ──
function initCamera() {
  cameraBtn.addEventListener('click', async () => {
    try {
      await camera.open();
    } catch (error) {
      showToast(error.message);
    }
  });

  cameraClose.addEventListener('click', () => camera.close());
  document.querySelector('.modal-backdrop')?.addEventListener('click', () => camera.close());

  cameraSwitch.addEventListener('click', async () => {
    try {
      await camera.switchCamera();
    } catch (error) {
      showToast('Could not switch camera');
    }
  });

  cameraCapture.addEventListener('click', async () => {
    const file = await camera.capture();
    camera.close();
    handlePhoto(file);
  });
}

// ── Matching ──
async function startMatching() {
  if (!currentPhoto || !matcher) return;

  setStep(2);

  // Set the small photo in the matching animation
  matchingPhotoImg.src = URL.createObjectURL(currentPhoto);
  progressFill.style.width = '0%';

  try {
    hideFallbackBanner();
    const result = await matcher.match(currentPhoto, (progress, message) => {
      progressFill.style.width = `${progress}%`;
      matchingStatus.textContent = message;
    });
    currentDescription = result.personDescription;

    displayResults(result);
    setStep(3);
  } catch (error) {
    console.error('Matching failed:', error);

    if (matcher.mode === 'proxy') {
      const offerByokFallback =
        error.status === 429 ||
        error.status === 503 ||
        error.code === 'daily_quota_exceeded' ||
        error.code === 'rate_limited' ||
        error.code === 'upstream_quota' ||
        error.code === 'service_misconfigured';

      if (offerByokFallback) {
        showFallbackBanner(error.message);
      }
      showToast(error.message);
      setStep(1);
      return;
    }

    const isAuthError =
      error.status === 401 ||
      error.status === 403 ||
      error.statusCode === 401 ||
      error.statusCode === 403 ||
      /API_KEY|api key|401|403/i.test(error.message || '');

    if (isAuthError) {
      showToast('Invalid API key. Please check your Gemini API key.');
      localStorage.removeItem('selfig_api_key');
      openApiKeyPrompt();
    } else {
      showToast('Matching failed: ' + error.message);
      setStep(1);
    }
  }
}

// ── Results ──
let lastResultParts = [];

function displayResults(result, animate = true) {
  const { parts } = result;
  lastResultParts = parts;

  // Source photo
  resultSourceImg.src = URL.createObjectURL(currentPhoto);

  // Minifig assembly — body stacked vertically, accessories on either side
  minifigAssembly.innerHTML = '';

  // Find accessories
  const acc1 = parts.find(p => p.category.key === 'BAM_ACC');
  const acc2 = parts.find(p => p.category.key === 'BAM_ACC_2');

  // Left accessory
  const accDiv1 = document.createElement('div');
  accDiv1.className = 'minifig-accessory';
  const img1 = document.createElement('img');
  img1.dataset.cat = 'BAM_ACC';
  img1.loading = 'eager';
  img1.onerror = () => { img1.style.display = 'none'; };
  if (acc1?.imageUrl) {
    img1.src = acc1.imageUrl;
    img1.alt = acc1.partName;
  } else {
    img1.style.display = 'none';
  }
  accDiv1.appendChild(img1);
  minifigAssembly.appendChild(accDiv1);

  // Central body stack
  const bodyDiv = document.createElement('div');
  bodyDiv.className = 'minifig-body';
  const bodyOrder = ['BAM_HEADWEAR', 'BAM_HEAD', 'BAM_TORSO', 'BAM_LEG'];
  for (const catKey of bodyOrder) {
    const part = parts.find(p => p.category.key === catKey);
    const img = document.createElement('img');
    img.dataset.cat = catKey;
    img.className = 'minifig-part';
    img.loading = 'eager';
    img.onerror = () => { img.style.display = 'none'; };
    if (part?.imageUrl) {
      img.src = part.imageUrl;
      img.alt = part.partName;
    } else {
      img.style.display = 'none';
    }
    bodyDiv.appendChild(img);
  }
  minifigAssembly.appendChild(bodyDiv);

  // Right accessory
  const accDiv2 = document.createElement('div');
  accDiv2.className = 'minifig-accessory';
  const img2 = document.createElement('img');
  img2.dataset.cat = 'BAM_ACC_2';
  img2.loading = 'eager';
  img2.onerror = () => { img2.style.display = 'none'; };
  if (acc2?.imageUrl) {
    img2.src = acc2.imageUrl;
    img2.alt = acc2.partName;
  } else {
    img2.style.display = 'none';
  }
  accDiv2.appendChild(img2);
  minifigAssembly.appendChild(accDiv2);

  // Part detail cards
  partsGrid.innerHTML = '';

  parts.forEach((part, i) => {
    if (!part.partId) return;

    const card = document.createElement('div');
    card.className = 'part-card';
    if (!animate) {
      card.style.animation = 'none';
    } else {
      card.style.animationDelay = `${i * 0.1}s`;
    }

    let cycleBtnHtml = '';
    if (part.options && part.options.length > 1) {
      cycleBtnHtml = `
        <button class="btn-cycle" aria-label="Cycle option" title="Swap part">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <polyline points="23 4 23 10 17 10"></polyline>
            <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"></path>
          </svg>
        </button>
      `;
    }

    card.innerHTML = `
      ${cycleBtnHtml}
      <div class="part-card-label">${part.category.emoji} ${part.category.label}</div>
      <img
        class="part-card-image"
        src="${part.imageUrl}"
        alt="${part.partName}"
        loading="eager"
        onerror="this.style.opacity='0.3'"
      />
      <div class="part-card-name">${cleanPartName(part.partName)}</div>
      <a
        class="part-card-code"
        href="${getLegoPartUrl(part.partId)}"
        target="_blank"
        rel="noopener"
        title="Open Element #${part.partId} on LEGO Pick a Brick"
      >#${part.partId} ↗</a>
      <div class="part-card-desc">${part.reason}</div>
      ${part.price ? `<div class="part-card-price">${part.price.formattedAmount}</div>` : ''}
    `;

    if (part.options && part.options.length > 1) {
      const btn = card.querySelector('.btn-cycle');
      btn.addEventListener('click', (e) => {
        // Prevent default in case it bubbles
        e.stopPropagation();

        part.currentIndex = (part.currentIndex + 1) % part.options.length;
        const newOption = part.options[part.currentIndex];

        // Update top-level properties
        Object.assign(part, newOption);

        // Update Card DOM directly
        const imgEl = card.querySelector('.part-card-image');
        if (part.imageUrl) {
          imgEl.src = part.imageUrl;
          imgEl.alt = part.partName;
          imgEl.style.opacity = '1';
        } else {
          imgEl.removeAttribute('src');
          imgEl.style.opacity = '0';
        }
        card.querySelector('.part-card-name').textContent = cleanPartName(part.partName);
        const codeLinkEl = card.querySelector('.part-card-code');
        if (codeLinkEl) {
          if (part.partId) {
            codeLinkEl.href = getLegoPartUrl(part.partId);
            codeLinkEl.textContent = `#${part.partId} ↗`;
            codeLinkEl.title = `Open Element #${part.partId} on LEGO Pick a Brick`;
            codeLinkEl.style.display = '';
          } else {
            codeLinkEl.style.display = 'none';
          }
        }
        card.querySelector('.part-card-desc').textContent = part.reason;
        
        const priceEl = card.querySelector('.part-card-price');
        if (part.price) {
          if (priceEl) priceEl.textContent = part.price.formattedAmount;
          else card.insertAdjacentHTML('beforeend', `<div class="part-card-price">${part.price.formattedAmount}</div>`);
        } else if (priceEl) {
          priceEl.remove();
        }

        // Update Assembly DOM directly
        const assemblyImg = minifigAssembly.querySelector(`img[data-cat="${part.category.key}"]`);
        if (assemblyImg) {
          if (part.imageUrl) {
            assemblyImg.src = part.imageUrl;
            assemblyImg.alt = part.partName;
            assemblyImg.style.display = 'block';
          } else {
            assemblyImg.removeAttribute('src');
            assemblyImg.style.display = 'none';
          }
        }

        // Update Parts List DOM directly
        const listRow = partsList.querySelector(`div[data-cat="${part.category.key}"]`);
        if (listRow) {
          if (part.partId) {
            listRow.style.display = '';
            const idLink = listRow.querySelector('.parts-list-id');
            idLink.textContent = `${part.partId} ↗`;
            idLink.href = getLegoPartUrl(part.partId);
            idLink.title = `Open Element #${part.partId} on LEGO Pick a Brick`;
            listRow.querySelector('.parts-list-name').textContent = cleanPartName(part.partName);
          } else {
            listRow.style.display = 'none';
          }
        }

        // Keep "Find All Parts" Pick a Brick multi-search URL in sync
        legoLink.href = getLegoAllPartsUrl(lastResultParts);
      });
    }

    partsGrid.appendChild(card);
  });

  // Prefetch alternate options into the Service Worker cache
  if (animate) {
    parts.forEach(part => {
      if (part.options && part.options.length > 1) {
        part.options.forEach(opt => {
          if (opt && opt.imageUrl) {
            // Using no-cors mode allows the browser to cache opaque responses 
            // from the CDN without needing CORS headers from the server.
            fetch(opt.imageUrl, { mode: 'no-cors' }).catch(() => { });
          }
        });
      }
    });
  }

  // Parts list (each Element ID links directly to LEGO Pick a Brick)
  partsList.innerHTML = '';
  parts.forEach(part => {
    const row = document.createElement('div');
    row.className = 'parts-list-row';
    row.dataset.cat = part.category.key;
    if (!part.partId) {
      row.style.display = 'none';
    }
    row.innerHTML = `
      <span class="parts-list-cat">${part.category.label}</span>
      <a
        class="parts-list-id"
        href="${part.partId ? getLegoPartUrl(part.partId) : '#'}"
        target="_blank"
        rel="noopener"
        title="${part.partId ? `Open Element #${part.partId} on LEGO Pick a Brick` : ''}"
      >${part.partId ? `${part.partId} ↗` : ''}</a>
      <span class="parts-list-name">${part.partId ? cleanPartName(part.partName) : ''}</span>
    `;
    partsList.appendChild(row);
  });

  // Direct LEGO Pick a Brick multi-ID link showing all matched parts on one page
  legoLink.href = getLegoAllPartsUrl(parts);
}

function cleanPartName(name) {
  // Make the generic names more readable
  return name
    .replace(/MINI HEAD,?\s*"?NO\.?\s*/i, 'Head #')
    .replace(/MINI HEAD\s*"?NO\.?\s*/i, 'Head #')
    .replace(/MINI UPPER PART,?\s*NO\.?\s*/i, 'Torso #')
    .replace(/MINI LOWER PART,?\s*NO\.?\s*/i, 'Legs #')
    .replace(/MINI WIG\s*NO\.?\s*/i, 'Wig #')
    .replace(/MINI FIGURE WIG\s*NO\.?\s*/i, 'Wig #')
    .replace(/MINI SKIRT,?\s*NO\.?\s*/i, 'Skirt #')
    .replace(/HAT\s*NO\.?\s*/i, 'Hat #')
    .replace(/"$/g, '')
    .replace(/"/g, '');
}

// ── Retry & Rematch ──
function initRetry() {
  rematchBtn.addEventListener('click', () => {
    startMatching();
  });

  retryBtn.addEventListener('click', () => {
    currentPhoto = null;
    currentDescription = null;
    uploadPreview.classList.add('hidden');
    uploadPlaceholder.classList.remove('hidden');
    matchBtn.classList.add('hidden');
    fileInput.value = '';
    setStep(1);
  });
}

// ── Copy Parts List ──
function initCopyParts() {
  copyPartsBtn.addEventListener('click', () => {
    if (!lastResultParts.length) return;

    const active = lastResultParts.filter(p => p.partId);
    const lines = active.map(
      p => `${p.category.label}: ${p.partId} — ${cleanPartName(p.partName)} (${getLegoPartUrl(p.partId)})`,
    );
    const text = [
      ...lines,
      '',
      `All parts on LEGO Pick a Brick: ${getLegoAllPartsUrl(active)}`,
    ].join('\n');

    navigator.clipboard.writeText(text).then(() => {
      copyPartsBtn.classList.add('copied');
      copyPartsBtn.querySelector('span').textContent = 'Copied!';
      setTimeout(() => {
        copyPartsBtn.classList.remove('copied');
        copyPartsBtn.querySelector('span').textContent = 'Copy';
      }, 2000);
    }).catch(() => {
      showToast('Failed to copy to clipboard');
    });
  });
}

// ── Share / Download Instagram Card ──
let activeShareCard = null;

function closeShareModal() {
  shareModal.classList.add('hidden');
  if (activeShareCard?.dataUrl) {
    URL.revokeObjectURL(activeShareCard.dataUrl);
  }
  activeShareCard = null;
}

function initShareCard() {
  shareBtn.addEventListener('click', async () => {
    if (!currentPhoto || !lastResultParts.length) return;

    const labelEl = shareBtn.querySelector('span');
    const prevLabel = labelEl.textContent;
    shareBtn.disabled = true;
    labelEl.textContent = 'Generating card...';

    try {
      if (activeShareCard?.dataUrl) {
        URL.revokeObjectURL(activeShareCard.dataUrl);
      }

      activeShareCard = await renderShareCard({
        photoFile: currentPhoto,
        parts: lastResultParts,
        proxyUrl: PROXY_URL,
        siteUrl: SITE_URL,
        cleanPartName,
      });

      sharePreviewImg.src = activeShareCard.dataUrl;

      // Show native mobile Share button only if browser supports sharing image files
      const shareFile = new File([activeShareCard.blob], 'selfig-minifig.png', {
        type: 'image/png',
      });
      const canNativeShare =
        typeof navigator.canShare === 'function' &&
        navigator.canShare({ files: [shareFile] });
      shareNativeBtn.classList.toggle('hidden', !canNativeShare);

      shareModal.classList.remove('hidden');
    } catch (err) {
      console.error('Share card generation failed:', err);
      showToast('Could not generate share card. Please try again.');
    } finally {
      shareBtn.disabled = false;
      labelEl.textContent = prevLabel;
    }
  });

  shareClose.addEventListener('click', closeShareModal);
  shareModalBackdrop.addEventListener('click', closeShareModal);

  shareDownloadBtn.addEventListener('click', () => {
    if (!activeShareCard?.dataUrl) return;
    const link = document.createElement('a');
    link.href = activeShareCard.dataUrl;
    link.download = 'selfig-minifig.png';
    document.body.appendChild(link);
    link.click();
    link.remove();
  });

  shareNativeBtn.addEventListener('click', async () => {
    if (!activeShareCard?.blob) return;
    const file = new File([activeShareCard.blob], 'selfig-minifig.png', {
      type: 'image/png',
    });
    const text = buildShareCaption({
      parts: lastResultParts,
      siteUrl: SITE_URL,
      cleanPartName,
    });
    try {
      await navigator.share({
        title: 'My Selfig LEGO Minifigure',
        text,
        files: [file],
      });
    } catch (err) {
      if (err?.name !== 'AbortError') {
        showToast('Share cancelled or unavailable — use Download PNG instead.');
      }
    }
  });

  shareCaptionBtn.addEventListener('click', () => {
    const caption = buildShareCaption({
      parts: lastResultParts,
      siteUrl: SITE_URL,
      cleanPartName,
    });
    navigator.clipboard
      .writeText(caption)
      .then(() => {
        const span = shareCaptionBtn.querySelector('span');
        span.textContent = 'Copied!';
        setTimeout(() => {
          span.textContent = 'Copy Caption';
        }, 2000);
      })
      .catch(() => {
        showToast('Failed to copy caption');
      });
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !shareModal.classList.contains('hidden')) {
      closeShareModal();
    }
  });
}

// ── Init ──
function init() {
  initApiKey();
  initUpload();
  initCamera();
  initRetry();
  initCopyParts();
  initShareCard();
}

// Module scripts run after DOM parsing, so just call init directly
init();
