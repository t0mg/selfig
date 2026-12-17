/**
 * Downloads LEGO minifigure part images from the CDN.
 * Saves them locally for Gemini enrichment and as static assets.
 *
 * Usage:
 *   node scripts/download-images.mjs            # Download all missing part images
 *   node scripts/download-images.mjs --new-only # Download only parts without existing AI descriptions
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = join(__dirname, '..');
const DATA_DIR = join(ROOT_DIR, 'data');
const PUBLIC_CATALOG_PATH = join(ROOT_DIR, 'public', 'data', 'catalog-final.json');
const IMAGES_DIR = join(DATA_DIR, 'images');

// LEGO CDN URLs (downloaded locally into gitignored `data/images/` solely for offline AI enrichment)
const BAM_THUMBNAIL_URL = (id) => `https://www.lego.com/cdn/mff/optimised/thumbnails/${id}_0.webp`;
const BAM_DISPLAY_URL = (id) => `https://www.lego.com/cdn/mff/optimised/display/${id}_0.webp`;
const PAB_PHOTOREAL_URL = (id) =>
  `https://www.lego.com/cdn/product-assets/element.img.photoreal.192x192/${id}.jpg`;
const PAB_LOD5_URL = (id) =>
  `https://www.lego.com/cdn/product-assets/element.img.lod5photo.192x192/${id}.jpg`;

const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  'Referer': 'https://www.lego.com/fr-fr/pick-and-build/create-a-minifigure',
  'Accept': 'image/webp,image/apng,image/*,*/*;q=0.8',
};

const CATEGORY_DIRS = {
  BAM_HEAD: 'heads',
  BAM_HEADWEAR: 'headwear',
  BAM_TORSO: 'torsos',
  BAM_LEG: 'legs',
  BAM_ACC: 'accessories',
};

function loadAlreadyDescribedIds() {
  const described = new Set();
  const sources = [PUBLIC_CATALOG_PATH, join(DATA_DIR, 'catalog-enriched.json')];

  for (const filePath of sources) {
    if (!existsSync(filePath)) continue;
    const json = JSON.parse(readFileSync(filePath, 'utf-8'));
    const byCategory = json.catalog || json;
    for (const entries of Object.values(byCategory)) {
      const list = Array.isArray(entries) ? entries : Object.values(entries || {});
      for (const part of list) {
        if (!part?.id) continue;
        const alreadyRejected = part.isUsableProp === false;
        const alreadyDescribed =
          typeof part.description === 'string' &&
          part.description.trim().length > 0 &&
          part.description.trim() !== part.name;
        if (alreadyRejected || alreadyDescribed) {
          described.add(String(part.id));
        }
      }
    }
  }

  return described;
}

async function downloadImage(url, outputPath, retries = 3) {
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      const response = await fetch(url, { headers: HEADERS });
      if (!response.ok) {
        if (attempt === retries - 1) {
          return { success: false, status: response.status };
        }
        await new Promise(r => setTimeout(r, 500 * (attempt + 1)));
        continue;
      }
      const buffer = Buffer.from(await response.arrayBuffer());
      writeFileSync(outputPath, buffer);
      return { success: true, size: buffer.length };
    } catch (error) {
      if (attempt === retries - 1) {
        return { success: false, error: error.message };
      }
      await new Promise(r => setTimeout(r, 500 * (attempt + 1)));
    }
  }
}

async function main() {
  const newOnly = process.argv.includes('--new-only');
  const alreadyDescribed = newOnly ? loadAlreadyDescribedIds() : new Set();

  // Load catalog
  const catalog = JSON.parse(readFileSync(join(DATA_DIR, 'catalog.json'), 'utf-8'));

  console.log(
    newOnly
      ? `📸 Downloading images for newly added LEGO parts only (${alreadyDescribed.size} already described)...\n`
      : '📸 Downloading LEGO minifigure part images...\n',
  );

  const stats = { total: 0, success: 0, failed: 0, skipped: 0 };

  for (const [category, dirName] of Object.entries(CATEGORY_DIRS)) {
    const parts = catalog.catalog[category];
    if (!parts) {
      console.log(`⚠️  No parts found for ${category}`);
      continue;
    }

    const categoryDir = join(IMAGES_DIR, dirName);
    mkdirSync(categoryDir, { recursive: true });

    const targets = newOnly
      ? parts.filter((part) => !alreadyDescribed.has(String(part.id)))
      : parts;

    console.log(`\n📦 ${category} (${targets.length}/${parts.length} parts) → ${dirName}/`);

    // Process in batches of 10 concurrent downloads
    const BATCH_SIZE = 10;
    for (let i = 0; i < targets.length; i += BATCH_SIZE) {
      const batch = targets.slice(i, i + BATCH_SIZE);
      const promises = batch.map(async (part) => {
        stats.total++;
        const isPab = part.source === 'pab';
        const ext = isPab ? 'jpg' : 'webp';
        const outputPath = join(categoryDir, `${part.id}.${ext}`);

        // Skip if already downloaded
        if (existsSync(outputPath)) {
          stats.skipped++;
          return;
        }

        let result;
        if (isPab) {
          result = await downloadImage(PAB_PHOTOREAL_URL(part.id), outputPath);
          if (!result.success) {
            result = await downloadImage(PAB_LOD5_URL(part.id), outputPath);
          }
        } else {
          // Try display URL first (higher quality), fallback to thumbnail
          result = await downloadImage(BAM_DISPLAY_URL(part.id), outputPath);
          if (!result.success) {
            result = await downloadImage(BAM_THUMBNAIL_URL(part.id), outputPath);
          }
        }

        if (result.success) {
          stats.success++;
        } else {
          stats.failed++;
          console.log(`  ❌ Failed: ${part.id} (${part.name}) - ${result.status || result.error}`);
        }
      });

      await Promise.all(promises);

      // Progress
      const done = Math.min(i + BATCH_SIZE, targets.length);
      process.stdout.write(`  Progress: ${done}/${targets.length}\r`);
    }
    console.log(`  ✅ Done`);
  }

  console.log(`\n\n=== DOWNLOAD SUMMARY ===`);
  console.log(`  Total: ${stats.total}`);
  console.log(`  Downloaded: ${stats.success}`);
  console.log(`  Skipped (exists): ${stats.skipped}`);
  console.log(`  Failed: ${stats.failed}`);
}

main().catch(console.error);
