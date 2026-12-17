/**
 * Selfig — Main Application
 * Wires together the camera, matcher, and UI.
 */

import './style.css';
import { Camera } from './camera.js';
import { Matcher } from './matcher.js';
import { createModalController } from './modal.js';
import {
  DEFAULT_SITE_URL,
  buildShareCaption,
  renderShareCard,
} from './share-card.js';
import { TurnstileManager } from './turnstile.js';
import {
  normalizeMode,
  trackGenerate,
  trackGenerateError,
  trackShare,
} from './metrics.js';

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
let currentPhotoSource = 'upload';
let currentDescription = null;
let currentPreviewUrl = null;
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

const appRoot = $('app');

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
const cameraModalBackdrop = $('camera-modal-backdrop');
const cameraModalDialog = cameraModal?.querySelector('[role="dialog"]') || cameraModal;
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
const legoLink = $('lego-link');
const shareBtn = $('share-btn');
const shareModal = $('share-modal');
const shareModalBackdrop = $('share-modal-backdrop');
const shareModalDialog = shareModal?.querySelector('[role="dialog"]') || shareModal;
const shareClose = $('share-close');
const sharePreviewImg = $('share-preview-img');
const shareDownloadBtn = $('share-download-btn');
const shareNativeBtn = $('share-native-btn');
const retryBtn = $('retry-btn');

// ── Toast ──
function showToast(message, duration = 4000) {
  let toast = document.querySelector('.toast');
  if (!toast) {
    toast = document.createElement('div');
    toast.className = 'toast';
    toast.setAttribute('role', 'status');
    toast.setAttribute('aria-live', 'polite');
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
    modeStatus.textContent = '⚡ Free while I can';
    modeSwitchBtn.textContent = 'Use own API key';
  } else {
    modeStatus.textContent = '🔑 Using your API key';
    modeSwitchBtn.textContent = PROXY_URL ? 'Switch to free mode' : 'Change key';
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
function isUploadActive() {
  return (
    !mainContent.classList.contains('hidden') &&
    !uploadSection.classList.contains('hidden') &&
    cameraModal.classList.contains('hidden')
  );
}

function isEditableTarget(target) {
  if (!(target instanceof Element)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === 'TEXTAREA') return true;
  if (tag === 'INPUT') {
    const type = (target.getAttribute('type') || 'text').toLowerCase();
    return !['button', 'submit', 'reset', 'checkbox', 'radio', 'file', 'image'].includes(type);
  }
  return false;
}

const PREFERRED_CLIPBOARD_IMAGE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
  'image/bmp',
]);

function extractImageFromClipboard(clipboardData) {
  if (!clipboardData) return null;

  const candidates = [];

  if (clipboardData.items) {
    for (const item of clipboardData.items) {
      if (item.kind !== 'file') continue;
      const file = item.getAsFile();
      if (!file || file.size === 0) continue;
      const mimeType = (file.type || item.type || '').toLowerCase();
      if (!mimeType.startsWith('image/')) continue;
      candidates.push(
        file.type
          ? file
          : new File([file], file.name || 'pasted-image', { type: mimeType }),
      );
    }
  }

  if (candidates.length === 0 && clipboardData.files) {
    for (const file of clipboardData.files) {
      if (file && file.size > 0 && file.type.toLowerCase().startsWith('image/')) {
        candidates.push(file);
      }
    }
  }

  if (candidates.length === 0) return null;

  return (
    candidates.find((file) =>
      PREFERRED_CLIPBOARD_IMAGE_TYPES.has(file.type.toLowerCase()),
    ) || candidates[0]
  );
}

function initUpload() {
  // Click to browse
  uploadArea.addEventListener('click', (e) => {
    if (e.target === fileInput || e.target.closest('#match-btn') || e.target.closest('#camera-btn')) {
      return;
    }
    fileInput.click();
  });

  // Keyboard activation when upload box is focused
  uploadArea.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      fileInput.click();
    }
  });

  // File input change
  fileInput.addEventListener('change', (e) => {
    if (e.target.files[0]) handlePhoto(e.target.files[0], 'upload');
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
      fileInput.value = '';
      handlePhoto(file, 'upload');
    } else {
      showToast('Please drop an image file');
    }
  });

  // Paste from clipboard (works when focused on upload box or anywhere on Step 1)
  const handledPasteEvents = new WeakSet();
  const handlePaste = (e) => {
    if (handledPasteEvents.has(e)) return;
    if (!isUploadActive()) return;
    if (isEditableTarget(e.target) || isEditableTarget(document.activeElement)) return;
    handledPasteEvents.add(e);

    const file = extractImageFromClipboard(e.clipboardData);
    if (file) {
      e.preventDefault();
      fileInput.value = '';
      handlePhoto(file, 'upload');
    } else {
      showToast('No image found in clipboard');
    }
  };
  uploadArea.addEventListener('paste', handlePaste);
  document.addEventListener('paste', handlePaste);

  // Match button
  matchBtn.addEventListener('click', startMatching);
}

function handlePhoto(file, source = 'upload') {
  currentPhoto = file;
  currentPhotoSource = source;

  if (currentPreviewUrl) {
    URL.revokeObjectURL(currentPreviewUrl);
  }
  currentPreviewUrl = URL.createObjectURL(file);
  uploadPreview.src = currentPreviewUrl;
  uploadPreview.classList.remove('hidden');
  uploadPlaceholder.classList.add('hidden');
  matchBtn.classList.remove('hidden');
  matchBtn.disabled = false;

  // Animate the preview in (reset first so replacing a photo replays the animation)
  uploadPreview.style.animation = 'none';
  void uploadPreview.offsetWidth;
  uploadPreview.style.animation = 'fadeSlideUp 0.3s ease-out';
}

// ── Camera ──
let cameraModalController = null;

function closeCameraModal() {
  camera.close();
  cameraModalController?.close();
}

function initCamera() {
  cameraModalController = createModalController({
    modalEl: cameraModal,
    dialogEl: cameraModalDialog,
    backgroundEl: appRoot,
    onRequestClose: closeCameraModal,
  });

  cameraBtn.addEventListener('click', async () => {
    cameraModalController.open({
      returnFocusTo: cameraBtn,
      initialFocus: cameraClose,
    });
    try {
      await camera.open();
    } catch (error) {
      closeCameraModal();
      showToast(error.message);
    }
  });

  cameraClose.addEventListener('click', closeCameraModal);
  cameraModalBackdrop?.addEventListener('click', closeCameraModal);

  cameraSwitch.addEventListener('click', async () => {
    try {
      await camera.switchCamera();
    } catch (error) {
      showToast('Could not switch camera');
    }
  });

  cameraCapture.addEventListener('click', async () => {
    const file = await camera.capture();
    closeCameraModal();
    handlePhoto(file, 'camera');
  });
}

// ── Matching ──
async function startMatching() {
  if (!currentPhoto || !matcher) return;

  const mode = normalizeMode(matcher.mode);
  const source = currentPhotoSource;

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

    trackGenerate({ mode, source });
    displayResults(result);
    setStep(3);
  } catch (error) {
    console.error('Matching failed:', error);
    trackGenerateError({ mode, error });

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
    img1.classList.toggle('is-pab', acc1.imageSource === 'pab');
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
    img2.classList.toggle('is-pab', acc2.imageSource === 'pab');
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
        class="part-card-image${part.imageSource === 'pab' ? ' is-pab' : ''}"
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
          imgEl.classList.toggle('is-pab', part.imageSource === 'pab');
          imgEl.style.opacity = '1';
        } else {
          imgEl.removeAttribute('src');
          imgEl.classList.remove('is-pab');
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
            assemblyImg.classList.toggle('is-pab', part.imageSource === 'pab');
            assemblyImg.style.display = 'block';
          } else {
            assemblyImg.removeAttribute('src');
            assemblyImg.classList.remove('is-pab');
            assemblyImg.style.display = 'none';
          }
        }

        // Keep "Find the parts on LEGO.com" multi-search URL in sync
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

// ── Try Another Photo ──
function initRetry() {
  retryBtn.addEventListener('click', () => {
    currentPhoto = null;
    currentPhotoSource = 'upload';
    currentDescription = null;
    if (currentPreviewUrl) {
      URL.revokeObjectURL(currentPreviewUrl);
      currentPreviewUrl = null;
    }
    uploadPreview.removeAttribute('src');
    uploadPreview.classList.add('hidden');
    uploadPlaceholder.classList.remove('hidden');
    matchBtn.classList.add('hidden');
    fileInput.value = '';
    setStep(1);
  });
}

// ── Share / Download Instagram Card ──
let activeShareCard = null;
let shareModalController = null;

function closeShareModal() {
  shareModalController?.close();
  sharePreviewImg.removeAttribute('src');
  if (activeShareCard?.dataUrl) {
    URL.revokeObjectURL(activeShareCard.dataUrl);
  }
  activeShareCard = null;
}

function initShareCard() {
  shareModalController = createModalController({
    modalEl: shareModal,
    dialogEl: shareModalDialog,
    backgroundEl: appRoot,
    onRequestClose: closeShareModal,
  });

  shareBtn.addEventListener('click', async () => {
    if (!currentPhoto || !lastResultParts.length) return;

    const labelEl = shareBtn.querySelector('span');
    const prevLabel = labelEl.textContent;
    shareBtn.disabled = true;
    labelEl.textContent = 'Generating...';

    let opened = false;
    try {
      if (activeShareCard?.dataUrl) {
        URL.revokeObjectURL(activeShareCard.dataUrl);
      }

      activeShareCard = await renderShareCard({
        photoFile: currentPhoto,
        parts: lastResultParts,
        proxyUrl: PROXY_URL,
        siteUrl: SITE_URL,
      });

      sharePreviewImg.src = activeShareCard.dataUrl;

      // Show native mobile Share button only if browser supports sharing image files
      const shareFile = new File([activeShareCard.blob], 'selfig.png', {
        type: 'image/png',
      });
      const canNativeShare =
        typeof navigator.canShare === 'function' &&
        navigator.canShare({ files: [shareFile] });
      shareNativeBtn.classList.toggle('hidden', !canNativeShare);

      shareModalController.open({
        returnFocusTo: shareBtn,
        initialFocus: shareClose,
      });
      opened = true;
      trackShare('open');
    } catch (err) {
      console.error('Share card generation failed:', err);
      showToast('Could not generate share card. Please try again.');
    } finally {
      shareBtn.disabled = false;
      labelEl.textContent = prevLabel;
      if (!opened && document.activeElement === document.body) {
        shareBtn.focus({ preventScroll: true });
      }
    }
  });

  shareClose.addEventListener('click', closeShareModal);
  shareModalBackdrop.addEventListener('click', closeShareModal);

  shareDownloadBtn.addEventListener('click', () => {
    if (!activeShareCard?.dataUrl) return;
    const link = document.createElement('a');
    link.href = activeShareCard.dataUrl;
    link.download = 'selfig.png';
    document.body.appendChild(link);
    link.click();
    link.remove();
    trackShare('download');
  });

  shareNativeBtn.addEventListener('click', async () => {
    if (!activeShareCard?.blob) return;
    const file = new File([activeShareCard.blob], 'selfig.png', {
      type: 'image/png',
    });
    const text = buildShareCaption({
      parts: lastResultParts,
      siteUrl: SITE_URL,
    });
    try {
      await navigator.share({
        title: 'My Selfig',
        text,
        files: [file],
      });
      trackShare('native');
    } catch (err) {
      if (err?.name !== 'AbortError') {
        showToast('Share cancelled or unavailable — use Download PNG instead.');
      }
    }
  });
}

// ── Init ──
function init() {
  initApiKey();
  initUpload();
  initCamera();
  initRetry();
  initShareCard();
}

// Module scripts run after DOM parsing, so just call init directly
init();
