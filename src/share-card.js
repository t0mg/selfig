/**
 * Instagram-compliant (1080×1350, 4:5 portrait) Share Card generator for Selfig.
 *
 * Renders the user's photo and assembled minifigure side by side, a single
 * compact line of part codes underneath, and the Selfig website link at the
 * bottom — entirely client-side on an HTML5 Canvas.
 *
 * Uses the Worker's CORS-enabled `/api/part-image/:id` proxy (or Vite dev
 * middleware locally) so part thumbnails never taint the canvas.
 */

export const SHARE_CARD_WIDTH = 1080;
export const SHARE_CARD_HEIGHT = 1350;
export const DEFAULT_SITE_URL = 'https://t0mg.github.io/selfig/';

const BODY_SPECS = [
  { key: 'BAM_HEADWEAR', width: 204, overlapBottom: 18 },
  { key: 'BAM_HEAD', width: 138, overlapBottom: 8 },
  { key: 'BAM_TORSO', width: 290, overlapBottom: 8 },
  { key: 'BAM_LEG', width: 204, overlapBottom: 0 },
];

const ACC_MAX_WIDTH = 122;
const ACC_MAX_HEIGHT = 175;

const SHORT_CATEGORY_LABELS = {
  BAM_HEAD: 'Head',
  BAM_HEADWEAR: 'Hair',
  BAM_TORSO: 'Torso',
  BAM_LEG: 'Legs',
  BAM_ACC: 'Accessory',
  BAM_ACC_2: 'Accessory',
};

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

export function getCorsPartImageUrl(partId, proxyUrl = '', imageSource = 'bam') {
  const cleanBase = (proxyUrl || '').trim().replace(/\/+$/, '');
  const query = imageSource === 'pab' ? '?source=pab' : '';
  if (cleanBase) {
    return `${cleanBase}/api/part-image/${encodeURIComponent(partId)}${query}`;
  }
  return `/api/part-image/${encodeURIComponent(partId)}${query}`;
}

async function loadPartImage(part, proxyUrl) {
  if (!part?.partId) return null;
  const corsUrl = getCorsPartImageUrl(part.partId, proxyUrl, part.imageSource);
  try {
    return await loadImageElement(corsUrl, { crossOrigin: 'anonymous' });
  } catch {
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
    ctx.filter = 'blur(26px) brightness(0.42) saturate(1.1)';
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
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.09)';
  ctx.lineWidth = 1.5;
  ctx.stroke();

  ctx.restore();
}

function drawMinifigStage(ctx, loadedParts, x, y, w, h) {
  const centerX = x + w / 2;
  const centerY = y + h / 2;

  // Studio radial spotlight so dark hair / black outfits pop cleanly
  const glow = ctx.createRadialGradient(centerX, centerY - 20, 40, centerX, centerY, w * 0.72);
  glow.addColorStop(0, 'rgba(255, 232, 130, 0.22)');
  glow.addColorStop(0.45, 'rgba(255, 255, 255, 0.06)');
  glow.addColorStop(1, 'rgba(20, 25, 39, 0)');
  ctx.fillStyle = glow;
  ctx.fillRect(x, y, w, h);

  // Compute body stack dimensions
  const stackItems = [];
  for (const spec of BODY_SPECS) {
    const entry = loadedParts.get(spec.key);
    const img = entry?.img || entry;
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
  const maxBodyH = h - 120;
  const scale = totalH > maxBodyH && totalH > 0 ? maxBodyH / totalH : 1;
  const scaledTotalH = totalH * scale;

  // Ground shadow under feet
  const feetY = centerY + scaledTotalH / 2 + 10;
  const shadowGrad = ctx.createRadialGradient(centerX, feetY, 10, centerX, feetY, 155);
  shadowGrad.addColorStop(0, 'rgba(0, 0, 0, 0.55)');
  shadowGrad.addColorStop(1, 'rgba(0, 0, 0, 0)');
  ctx.save();
  ctx.translate(centerX, feetY);
  ctx.scale(1, 0.22);
  ctx.fillStyle = shadowGrad;
  ctx.beginPath();
  ctx.arc(0, 0, 155, 0, Math.PI * 2);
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
  const accAnchorBottom = legsBox ? legsBox.y + legsBox.h - 18 : feetY - 22;
  const torsoHalfW = (torsoBox ? torsoBox.w : 240) / 2;

  const accEntries = [
    { key: 'BAM_ACC', side: -1 },
    { key: 'BAM_ACC_2', side: 1 },
  ];

  for (const { key, side } of accEntries) {
    const entry = loadedParts.get(key);
    const img = entry?.img || entry;
    const isPab = Boolean(entry?.isPab);
    if (!img) continue;
    const iw = img.naturalWidth || img.width;
    const ih = img.naturalHeight || img.height;
    if (!iw || !ih) continue;

    if (isPab) {
      // Crisp circular badge clip for white-background Pick a Brick accessories
      const diameter = Math.min(ACC_MAX_WIDTH, 114);
      const radius = diameter / 2;
      const targetX =
        side < 0
          ? Math.max(x + 12, centerX - torsoHalfW - diameter - 6)
          : Math.min(x + w - diameter - 12, centerX + torsoHalfW + 6);
      const targetY = accAnchorBottom - diameter;
      const cx = targetX + radius;
      const cy = targetY + radius;

      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.fillStyle = '#ffffff';
      ctx.fill();
      ctx.clip();

      const inner = diameter - 16;
      const fit = Math.min(inner / iw, inner / ih);
      const dw = iw * fit;
      const dh = ih * fit;
      ctx.drawImage(img, cx - dw / 2, cy - dh / 2, dw, dh);
      ctx.restore();

      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(255, 215, 0, 0.35)';
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.restore();
    } else {
      const fit = Math.min(ACC_MAX_WIDTH / iw, ACC_MAX_HEIGHT / ih);
      const dw = iw * fit;
      const dh = ih * fit;

      const targetX =
        side < 0
          ? Math.max(x + 12, centerX - torsoHalfW - dw - 6)
          : Math.min(x + w - dw - 12, centerX + torsoHalfW + 6);
      const targetY = accAnchorBottom - dh;

      ctx.drawImage(img, targetX, targetY, dw, dh);
    }
  }
}

export function formatPartCodesLine(parts) {
  return (parts || [])
    .filter((p) => p?.partId)
    .map((p) => {
      const shortCat = SHORT_CATEGORY_LABELS[p.category?.key] || p.category?.label || 'Part';
      return `${shortCat} ${p.partId}`;
    })
    .join(' / ');
}

function drawPartCodesSingleLine(ctx, parts, centerX, y, maxWidth, fontStack) {
  const active = (parts || []).filter((p) => p?.partId);
  if (active.length === 0) return;

  // Build styled runs: [cat, space, id, separator]
  const segments = [];
  active.forEach((p, idx) => {
    const shortCat = SHORT_CATEGORY_LABELS[p.category?.key] || p.category?.label || 'Part';
    segments.push({ text: `${shortCat} `, style: 'label' });
    segments.push({ text: String(p.partId), style: 'code' });
    if (idx < active.length - 1) {
      segments.push({ text: '  /  ', style: 'sep' });
    }
  });

  const measureAt = (size) => {
    let total = 0;
    for (const seg of segments) {
      ctx.font =
        seg.style === 'code'
          ? `700 ${size}px ${fontStack}`
          : `500 ${size}px ${fontStack}`;
      total += ctx.measureText(seg.text).width;
    }
    return total;
  };

  // Auto-size down cleanly so 4, 5, or 6 parts always sit on one crisp line
  let fontSize = 23;
  while (fontSize > 13 && measureAt(fontSize) > maxWidth) {
    fontSize -= 0.5;
  }

  const totalW = measureAt(fontSize);
  let cursorX = centerX - totalW / 2;

  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';

  for (const seg of segments) {
    if (seg.style === 'code') {
      ctx.font = `700 ${fontSize}px ${fontStack}`;
      ctx.fillStyle = '#f8fafc';
    } else if (seg.style === 'sep') {
      ctx.font = `500 ${fontSize}px ${fontStack}`;
      ctx.fillStyle = 'rgba(255, 215, 0, 0.55)';
    } else {
      ctx.font = `500 ${fontSize}px ${fontStack}`;
      ctx.fillStyle = '#94a3b8';
    }
    ctx.fillText(seg.text, cursorX, y);
    cursorX += ctx.measureText(seg.text).width;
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
}) {
  if (document.fonts?.ready) {
    await document.fonts.ready.catch(() => {});
  }

  const activeParts = (parts || []).filter((p) => p?.partId);

  const [photoImg, ...partImages] = await Promise.all([
    loadPhotoImage(photoFile),
    ...activeParts.map((part) => loadPartImage(part, proxyUrl)),
  ]);

  const loadedParts = new Map();
  activeParts.forEach((part, idx) => {
    if (partImages[idx]) {
      loadedParts.set(part.category.key, {
        img: partImages[idx],
        isPab: part.imageSource === 'pab',
      });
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

  // 2. Clean brand header (no top bar, no tagline)
  const fontStack = 'Inter, system-ui, -apple-system, Segoe UI, Roboto, sans-serif';

  ctx.font = `800 54px ${fontStack}`;
  const selW = ctx.measureText('Sel').width;
  const figW = ctx.measureText('fig').width;
  const iconSize = 50;
  const iconGap = 14;
  const totalBrandW = iconSize + iconGap + selW + figW;
  const brandStartX = (SHARE_CARD_WIDTH - totalBrandW) / 2;

  drawMinifigHeadMark(ctx, brandStartX, 42, iconSize);
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  ctx.fillStyle = '#f8fafc';
  ctx.fillText('Sel', brandStartX + iconSize + iconGap, 70);
  ctx.fillStyle = '#ffd700';
  ctx.fillText('fig', brandStartX + iconSize + iconGap + selW, 70);

  // 3. Side-by-Side Stage (Photo | Minifig, no headers above images)
  const padX = 48;
  const stageY = 128;
  const stageH = 1020;
  const colGap = 24;
  const colW = (SHARE_CARD_WIDTH - padX * 2 - colGap) / 2; // 480px each

  // Left panel: User Photo
  traceRoundedRect(ctx, padX, stageY, colW, stageH, 24);
  ctx.fillStyle = '#151a2a';
  ctx.fill();
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.09)';
  ctx.lineWidth = 1.5;
  ctx.stroke();

  drawUserPhotoFrame(ctx, photoImg, padX + 14, stageY + 14, colW - 28, stageH - 28, 18);
  if (typeof photoImg?.close === 'function') {
    photoImg.close();
  }

  // Right panel: Assembled Minifig
  const rightX = padX + colW + colGap;
  traceRoundedRect(ctx, rightX, stageY, colW, stageH, 24);
  ctx.fillStyle = '#151a2a';
  ctx.fill();
  ctx.strokeStyle = 'rgba(255, 215, 0, 0.24)';
  ctx.lineWidth = 1.5;
  ctx.stroke();

  drawMinifigStage(ctx, loadedParts, rightX + 12, stageY + 16, colW - 24, stageH - 32);

  // 4. Single-line part codes underneath
  drawPartCodesSingleLine(
    ctx,
    activeParts,
    SHARE_CARD_WIDTH / 2,
    1196,
    SHARE_CARD_WIDTH - padX * 2,
    fontStack,
  );

  // 5. Website Footer URL
  const displayUrl = siteUrl.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  const footerY = 1276;
  const maxUrlW = SHARE_CARD_WIDTH - padX * 2;

  let urlFontSize = 44;
  ctx.font = `800 ${urlFontSize}px ${fontStack}`;
  while (urlFontSize > 24 && ctx.measureText(displayUrl).width > maxUrlW) {
    urlFontSize -= 1;
    ctx.font = `800 ${urlFontSize}px ${fontStack}`;
  }

  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#ffd700';
  ctx.fillText(displayUrl, SHARE_CARD_WIDTH / 2, footerY);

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
 * Formats a clean share message containing the single-line part codes + Selfig URL.
 */
export function buildShareCaption({
  parts,
  siteUrl = DEFAULT_SITE_URL,
}) {
  const codesLine = formatPartCodesLine(parts);
  return [
    'My Selfig! ✨',
    ...(codesLine ? [codesLine] : []),
    siteUrl,
  ].join('\n');
}
