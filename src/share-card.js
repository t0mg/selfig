/**
 * Instagram-compliant (1080×1350, 4:5 portrait) Share Card generator for Selfig.
 *
 * Renders the user's photo and assembled LEGO minifigure side by side, lists
 * the LEGO Pick a Brick Element IDs underneath, and stamps the Selfig website
 * URL at the bottom — entirely client-side on an HTML5 Canvas.
 *
 * Uses the Worker's CORS-enabled `/api/part-image/:id` proxy (or Vite dev
 * middleware locally) so LEGO CDN thumbnails never taint the canvas.
 */

export const SHARE_CARD_WIDTH = 1080;
export const SHARE_CARD_HEIGHT = 1350;
export const DEFAULT_SITE_URL = 'https://t0mg.github.io/selfig/';

const BODY_SPECS = [
  { key: 'BAM_HEADWEAR', width: 162, overlapBottom: 14 },
  { key: 'BAM_HEAD', width: 110, overlapBottom: 6 },
  { key: 'BAM_TORSO', width: 230, overlapBottom: 6 },
  { key: 'BAM_LEG', width: 162, overlapBottom: 0 },
];

const ACC_MAX_WIDTH = 114;
const ACC_MAX_HEIGHT = 145;

function traceRoundedRect(ctx, x, y, w, h, r) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

function drawMinifigHeadMark(ctx, x, y, size) {
  const s = size / 64;
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(s, s);

  // Stud
  traceRoundedRect(ctx, 22, 8, 20, 16, 4);
  ctx.fillStyle = '#e6c200';
  ctx.fill();

  // Head block
  traceRoundedRect(ctx, 8, 20, 48, 38, 8);
  ctx.fillStyle = '#ffd700';
  ctx.fill();

  // Eyes
  ctx.fillStyle = '#564a00';
  ctx.beginPath();
  ctx.arc(24, 36, 3.5, 0, Math.PI * 2);
  ctx.arc(40, 36, 3.5, 0, Math.PI * 2);
  ctx.fill();

  // Smile
  ctx.strokeStyle = '#564a00';
  ctx.lineWidth = 2.8;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(24, 46);
  ctx.quadraticCurveTo(32, 52, 40, 46);
  ctx.stroke();

  ctx.restore();
}

function truncateText(ctx, text, maxWidth) {
  if (!text) return '';
  if (ctx.measureText(text).width <= maxWidth) return text;
  let trimmed = text;
  while (trimmed.length > 1 && ctx.measureText(`${trimmed}…`).width > maxWidth) {
    trimmed = trimmed.slice(0, -1);
  }
  return `${trimmed.trimEnd()}…`;
}

function loadImageElement(src, { crossOrigin = null } = {}) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    if (crossOrigin) img.crossOrigin = crossOrigin;
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`Failed to load image: ${src}`));
    img.src = src;
  });
}

async function loadPhotoImage(photoFile) {
  if (typeof createImageBitmap === 'function') {
    try {
      return await createImageBitmap(photoFile, { imageOrientation: 'from-image' });
    } catch {
      // Fallback to ObjectURL Image below
    }
  }
  const url = URL.createObjectURL(photoFile);
  try {
    return await loadImageElement(url);
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function getCorsPartImageUrl(partId, proxyUrl = '') {
  const cleanBase = (proxyUrl || '').trim().replace(/\/+$/, '');
  if (cleanBase) {
    return `${cleanBase}/api/part-image/${encodeURIComponent(partId)}`;
  }
  return `/api/part-image/${encodeURIComponent(partId)}`;
}

async function loadPartImage(part, proxyUrl) {
  if (!part?.partId) return null;
  const corsUrl = getCorsPartImageUrl(part.partId, proxyUrl);
  try {
    return await loadImageElement(corsUrl, { crossOrigin: 'anonymous' });
  } catch {
    // Fallback: try direct URL with anonymous CORS in case CDN enables it later
    if (part.imageUrl) {
      try {
        return await loadImageElement(part.imageUrl, { crossOrigin: 'anonymous' });
      } catch {
        return null;
      }
    }
    return null;
  }
}

function drawUserPhotoFrame(ctx, img, x, y, w, h, radius) {
  const iw = img.naturalWidth || img.width;
  const ih = img.naturalHeight || img.height;
  if (!iw || !ih) return;

  ctx.save();
  traceRoundedRect(ctx, x, y, w, h, radius);
  ctx.clip();

  // Base dark fill
  ctx.fillStyle = '#0d111c';
  ctx.fillRect(x, y, w, h);

  // Soft atmospheric blurred cover backdrop (avoids harsh letterbox bars)
  const coverScale = Math.max(w / iw, h / ih);
  const cw = iw * coverScale;
  const ch = ih * coverScale;
  ctx.save();
  if ('filter' in ctx) {
    ctx.filter = 'blur(24px) brightness(0.42) saturate(1.1)';
  } else {
    ctx.globalAlpha = 0.25;
  }
  ctx.drawImage(img, x + (w - cw) / 2, y + (h - ch) / 2, cw, ch);
  ctx.restore();

  // Sharp full photo fit cleanly inside frame (never chops heads or feet)
  const containScale = Math.min(w / iw, h / ih);
  const dw = iw * containScale;
  const dh = ih * containScale;
  ctx.drawImage(img, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);

  // Subtle inner rim
  traceRoundedRect(ctx, x + 0.5, y + 0.5, w - 1, h - 1, radius);
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.1)';
  ctx.lineWidth = 1.5;
  ctx.stroke();

  ctx.restore();
}

function drawMinifigStage(ctx, loadedParts, x, y, w, h) {
  const centerX = x + w / 2;
  const centerY = y + h / 2;

  // Studio radial spotlight so dark hair / black outfits pop cleanly
  const glow = ctx.createRadialGradient(centerX, centerY - 10, 30, centerX, centerY, w * 0.62);
  glow.addColorStop(0, 'rgba(255, 232, 130, 0.22)');
  glow.addColorStop(0.45, 'rgba(255, 255, 255, 0.06)');
  glow.addColorStop(1, 'rgba(20, 25, 39, 0)');
  ctx.fillStyle = glow;
  ctx.fillRect(x, y, w, h);

  // Compute body stack dimensions
  const stackItems = [];
  for (const spec of BODY_SPECS) {
    const img = loadedParts.get(spec.key);
    if (!img) continue;
    const iw = img.naturalWidth || img.width;
    const ih = img.naturalHeight || img.height;
    if (!iw || !ih) continue;
    const drawW = spec.width;
    const drawH = (ih / iw) * drawW;
    stackItems.push({ ...spec, img, drawW, drawH });
  }

  let totalH = 0;
  stackItems.forEach((item, idx) => {
    totalH += item.drawH;
    if (idx < stackItems.length - 1) totalH -= item.overlapBottom;
  });

  // Fit vertically within stage with comfortable breathing room
  const maxBodyH = h - 76;
  const scale = totalH > maxBodyH && totalH > 0 ? maxBodyH / totalH : 1;
  const scaledTotalH = totalH * scale;

  // Ground shadow under feet
  const feetY = centerY + scaledTotalH / 2 + 6;
  const shadowGrad = ctx.createRadialGradient(centerX, feetY, 8, centerX, feetY, 130);
  shadowGrad.addColorStop(0, 'rgba(0, 0, 0, 0.55)');
  shadowGrad.addColorStop(1, 'rgba(0, 0, 0, 0)');
  ctx.save();
  ctx.translate(centerX, feetY);
  ctx.scale(1, 0.22);
  ctx.fillStyle = shadowGrad;
  ctx.beginPath();
  ctx.arc(0, 0, 130, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  // Compute draw rectangles top-to-bottom
  let cursorY = centerY - scaledTotalH / 2;
  const placed = [];
  for (const item of stackItems) {
    const dw = item.drawW * scale;
    const dh = item.drawH * scale;
    placed.push({
      key: item.key,
      img: item.img,
      x: centerX - dw / 2,
      y: cursorY,
      w: dw,
      h: dh,
    });
    cursorY += dh - item.overlapBottom * scale;
  }

  // Draw bottom-to-top so head sits over torso and headwear overlaps head naturally
  for (let i = placed.length - 1; i >= 0; i--) {
    const p = placed[i];
    ctx.drawImage(p.img, p.x, p.y, p.w, p.h);
  }

  // Draw accessories flanking the torso/legs
  const torsoBox = placed.find((p) => p.key === 'BAM_TORSO');
  const legsBox = placed.find((p) => p.key === 'BAM_LEG');
  const accAnchorBottom = legsBox ? legsBox.y + legsBox.h - 14 : feetY - 18;
  const torsoHalfW = (torsoBox ? torsoBox.w : 200) / 2;

  const accEntries = [
    { key: 'BAM_ACC', side: -1 },
    { key: 'BAM_ACC_2', side: 1 },
  ];

  for (const { key, side } of accEntries) {
    const img = loadedParts.get(key);
    if (!img) continue;
    const iw = img.naturalWidth || img.width;
    const ih = img.naturalHeight || img.height;
    if (!iw || !ih) continue;

    const fit = Math.min(ACC_MAX_WIDTH / iw, ACC_MAX_HEIGHT / ih);
    const dw = iw * fit;
    const dh = ih * fit;

    const targetX =
      side < 0
        ? Math.max(x + 14, centerX - torsoHalfW - dw - 8)
        : Math.min(x + w - dw - 14, centerX + torsoHalfW + 8);
    const targetY = accAnchorBottom - dh;

    ctx.drawImage(img, targetX, targetY, dw, dh);
  }
}

/**
 * Generates an Instagram-ready (1080×1350, 4:5 portrait) PNG Blob & data URL.
 */
export async function renderShareCard({
  photoFile,
  parts,
  proxyUrl = '',
  siteUrl = DEFAULT_SITE_URL,
  cleanPartName = (n) => n,
}) {
  // Ensure Inter font is ready if loaded by document
  if (document.fonts?.ready) {
    await document.fonts.ready.catch(() => {});
  }

  const activeParts = (parts || []).filter((p) => p?.partId);

  // Load user photo + all active LEGO part images concurrently
  const [photoImg, ...partImages] = await Promise.all([
    loadPhotoImage(photoFile),
    ...activeParts.map((part) => loadPartImage(part, proxyUrl)),
  ]);

  const loadedParts = new Map();
  activeParts.forEach((part, idx) => {
    if (partImages[idx]) {
      loadedParts.set(part.category.key, partImages[idx]);
    }
  });

  const canvas = document.createElement('canvas');
  canvas.width = SHARE_CARD_WIDTH;
  canvas.height = SHARE_CARD_HEIGHT;
  const ctx = canvas.getContext('2d');

  // 1. Background gradient
  const bg = ctx.createLinearGradient(0, 0, SHARE_CARD_WIDTH, SHARE_CARD_HEIGHT);
  bg.addColorStop(0, '#0a0d16');
  bg.addColorStop(0.5, '#111626');
  bg.addColorStop(1, '#0b0e18');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, SHARE_CARD_WIDTH, SHARE_CARD_HEIGHT);

  // Top gold accent strip
  const topBar = ctx.createLinearGradient(0, 0, SHARE_CARD_WIDTH, 0);
  topBar.addColorStop(0, '#ffd700');
  topBar.addColorStop(0.5, '#ffb700');
  topBar.addColorStop(1, '#ff8c00');
  ctx.fillStyle = topBar;
  ctx.fillRect(0, 0, SHARE_CARD_WIDTH, 7);

  // 2. Brand header
  const fontStack = 'Inter, system-ui, -apple-system, Segoe UI, Roboto, sans-serif';
  const monoStack = '"SF Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';

  ctx.font = `800 50px ${fontStack}`;
  const selW = ctx.measureText('Sel').width;
  const figW = ctx.measureText('fig').width;
  const iconSize = 46;
  const iconGap = 14;
  const totalBrandW = iconSize + iconGap + selW + figW;
  const brandStartX = (SHARE_CARD_WIDTH - totalBrandW) / 2;

  drawMinifigHeadMark(ctx, brandStartX, 34, iconSize);
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  ctx.fillStyle = '#f8fafc';
  ctx.fillText('Sel', brandStartX + iconSize + iconGap, 60);
  ctx.fillStyle = '#ffd700';
  ctx.fillText('fig', brandStartX + iconSize + iconGap + selW, 60);

  ctx.font = `600 18px ${fontStack}`;
  ctx.fillStyle = '#94a3b8';
  ctx.textAlign = 'center';
  ctx.fillText('AI LEGO® MINIFIGURE MATCH', SHARE_CARD_WIDTH / 2, 108);

  // 3. Side-by-Side Stage (Original Photo | Assembled Minifig)
  const padX = 48;
  const stageY = 142;
  const stageH = 696;
  const colGap = 24;
  const colW = (SHARE_CARD_WIDTH - padX * 2 - colGap) / 2; // 480px each

  // Left card shell
  traceRoundedRect(ctx, padX, stageY, colW, stageH, 24);
  ctx.fillStyle = '#151a2a';
  ctx.fill();
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.09)';
  ctx.lineWidth = 1.5;
  ctx.stroke();

  ctx.font = `700 17px ${fontStack}`;
  ctx.fillStyle = '#94a3b8';
  ctx.textAlign = 'center';
  ctx.fillText('ORIGINAL', padX + colW / 2, stageY + 34);

  drawUserPhotoFrame(ctx, photoImg, padX + 18, stageY + 56, colW - 36, stageH - 74, 16);
  if (typeof photoImg?.close === 'function') {
    photoImg.close();
  }

  // Right card shell
  const rightX = padX + colW + colGap;
  traceRoundedRect(ctx, rightX, stageY, colW, stageH, 24);
  ctx.fillStyle = '#151a2a';
  ctx.fill();
  ctx.strokeStyle = 'rgba(255, 215, 0, 0.24)';
  ctx.lineWidth = 1.5;
  ctx.stroke();

  ctx.font = `700 17px ${fontStack}`;
  ctx.fillStyle = '#ffd700';
  ctx.textAlign = 'center';
  ctx.fillText('YOUR MINIFIG', rightX + colW / 2, stageY + 34);

  drawMinifigStage(ctx, loadedParts, rightX + 12, stageY + 56, colW - 24, stageH - 74);

  // 4. Part Codes Card
  const partsCardY = 864;
  const partsCardW = SHARE_CARD_WIDTH - padX * 2; // 984px
  const partsCardH = 342;

  traceRoundedRect(ctx, padX, partsCardY, partsCardW, partsCardH, 24);
  ctx.fillStyle = '#151a2a';
  ctx.fill();
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.09)';
  ctx.lineWidth = 1.5;
  ctx.stroke();

  // Header row inside parts card
  ctx.textAlign = 'left';
  ctx.font = `700 18px ${fontStack}`;
  ctx.fillStyle = '#ffd700';
  ctx.fillText('LEGO® PICK A BRICK — PART CODES', padX + 28, partsCardY + 36);

  ctx.textAlign = 'right';
  ctx.font = `500 16px ${fontStack}`;
  ctx.fillStyle = '#94a3b8';
  ctx.fillText('lego.com/pick-and-build/pick-a-brick', padX + partsCardW - 28, partsCardY + 36);

  // Chips grid (2 columns × up to 3 rows)
  const cols = 2;
  const rows = Math.max(2, Math.ceil(activeParts.length / cols));
  const gridX = padX + 24;
  const gridY = partsCardY + 62;
  const gridW = partsCardW - 48;
  const gridH = partsCardH - 84;
  const gapX = 16;
  const gapY = 14;
  const cellW = (gridW - gapX * (cols - 1)) / cols;
  const cellH = (gridH - gapY * (rows - 1)) / rows;

  activeParts.forEach((part, idx) => {
    const col = idx % cols;
    const row = Math.floor(idx / cols);
    const cx = gridX + col * (cellW + gapX);
    const cy = gridY + row * (cellH + gapY);

    traceRoundedRect(ctx, cx, cy, cellW, cellH, 14);
    ctx.fillStyle = '#1d2438';
    ctx.fill();
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.07)';
    ctx.lineWidth = 1;
    ctx.stroke();

    const midY = cy + cellH / 2;

    // Category label (top-left)
    ctx.textAlign = 'left';
    ctx.font = `700 14px ${fontStack}`;
    ctx.fillStyle = '#ffd700';
    ctx.fillText(part.category.label.toUpperCase(), cx + 18, midY - 14);

    // Clean short name (bottom-left)
    ctx.font = `500 16px ${fontStack}`;
    ctx.fillStyle = '#cbd5e1';
    const shortName = truncateText(ctx, cleanPartName(part.partName), cellW - 180);
    ctx.fillText(shortName, cx + 18, midY + 14);

    // Element ID pill (right)
    const idText = String(part.partId);
    ctx.font = `700 24px ${monoStack}`;
    const idW = ctx.measureText(idText).width;
    const pillW = Math.max(122, idW + 28);
    const pillH = 42;
    const pillX = cx + cellW - pillW - 16;
    const pillY = midY - pillH / 2;

    traceRoundedRect(ctx, pillX, pillY, pillW, pillH, 10);
    ctx.fillStyle = 'rgba(255, 215, 0, 0.14)';
    ctx.fill();
    ctx.strokeStyle = 'rgba(255, 215, 0, 0.35)';
    ctx.lineWidth = 1;
    ctx.stroke();

    ctx.textAlign = 'center';
    ctx.fillStyle = '#fff9d6';
    ctx.fillText(idText, pillX + pillW / 2, midY + 1);
  });

  // 5. Website Footer CTA
  const displayUrl = siteUrl.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  const footerY = 1258;

  ctx.font = `600 24px ${fontStack}`;
  const prefix = 'Try it yourself at  ';
  const prefixW = ctx.measureText(prefix).width;
  ctx.font = `800 26px ${fontStack}`;
  const urlW = ctx.measureText(displayUrl).width;
  const totalFooterW = prefixW + urlW;
  const footerStartX = (SHARE_CARD_WIDTH - totalFooterW) / 2;

  ctx.textAlign = 'left';
  ctx.font = `600 24px ${fontStack}`;
  ctx.fillStyle = '#cbd5e1';
  ctx.fillText(prefix, footerStartX, footerY);

  ctx.font = `800 26px ${fontStack}`;
  ctx.fillStyle = '#ffd700';
  ctx.fillText(displayUrl, footerStartX + prefixW, footerY);

  ctx.textAlign = 'center';
  ctx.font = `400 14px ${fontStack}`;
  ctx.fillStyle = '#64748b';
  ctx.fillText(
    'Fan-made project • LEGO® is a trademark of the LEGO Group',
    SHARE_CARD_WIDTH / 2,
    1308,
  );

  // Export PNG Blob
  const blob = await new Promise((resolve, reject) => {
    canvas.toBlob((b) => {
      if (b) resolve(b);
      else reject(new Error('Could not export share image'));
    }, 'image/png');
  });

  return {
    blob,
    dataUrl: URL.createObjectURL(blob),
    width: SHARE_CARD_WIDTH,
    height: SHARE_CARD_HEIGHT,
  };
}

/**
 * Formats an Instagram-ready caption containing all part codes + Selfig URL.
 */
export function buildShareCaption({
  parts,
  siteUrl = DEFAULT_SITE_URL,
  cleanPartName = (n) => n,
}) {
  const lines = (parts || [])
    .filter((p) => p?.partId)
    .map((p) => `• ${p.category.label}: ${p.partId} (${cleanPartName(p.partName)})`);

  return [
    'My AI-matched LEGO minifigure! 🧱✨',
    '',
    'Pick a Brick Element Codes:',
    ...lines,
    '',
    `Make yours: ${siteUrl}`,
  ].join('\n');
}
