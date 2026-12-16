/**
 * Enriches the LEGO catalog with AI-generated descriptions using Gemini Vision
 * via `@google/genai` (Interactions API + `gemini-3.5-flash-lite` at medium resolution).
 *
 * Automatically reuses existing descriptions from `public/data/catalog-final.json`
 * and `data/catalog-enriched.json` so catalog refreshes only process newly added parts.
 *
 * Usage:
 *   GEMINI_API_KEY=your_key node scripts/enrich-catalog.mjs
 *   node scripts/enrich-catalog.mjs --sync-only   # Prune discontinued parts & refresh metadata without API calls
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI } from '@google/genai';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = join(__dirname, '..');
const DATA_DIR = join(ROOT_DIR, 'data');
const IMAGES_DIR = join(DATA_DIR, 'images');
const PUBLIC_FINAL_PATH = join(ROOT_DIR, 'public', 'data', 'catalog-final.json');

const ENRICH_MODEL = 'gemini-3.5-flash-lite';

const CATEGORY_DIRS = {
  BAM_HEAD: 'heads',
  BAM_HEADWEAR: 'headwear',
  BAM_TORSO: 'torsos',
  BAM_LEG: 'legs',
  BAM_ACC: 'accessories',
};

const CATEGORY_PROMPTS = {
  BAM_HEAD: `Describe this LEGO minifigure head in 1-2 concise sentences. Focus on:
- Skin tone (yellow, light nougat, medium nougat, dark brown, etc.)
- Expression (smile, grin, frown, angry, scared, wink, etc.)
- Facial features (glasses, sunglasses, beard, mustache, freckles, scars, makeup, etc.)
- If it has a dual face (different expression on each side), describe both.
Be factual and precise. This description will be used for matching against real people's faces.`,

  BAM_HEADWEAR: `Describe this LEGO minifigure headwear/hair piece in 1-2 concise sentences. Focus on:
- Type: hair, hat, helmet, hood, cap, crown, headband, etc.
- Color (be specific: dark brown, bright red, medium nougat, sand blue, etc.)
- Style: for hair - short, long, curly, straight, ponytail, bun, mohawk, bald, etc.
         for hats - baseball cap, top hat, cowboy hat, beanie, crown, etc.
- Any special features (flowers, accessories attached, etc.)
Be factual and precise.`,

  BAM_TORSO: `Describe this LEGO minifigure torso (upper body) in 1-2 concise sentences. Focus on:
- Primary colors and pattern
- Type of outfit/clothing (t-shirt, suit, uniform, dress, armor, etc.)
- Any prints/details (stripes, logos, buttons, tie, necklace, etc.)
- Theme/character type (casual, formal, sporty, medieval, sci-fi, etc.)
Be factual and precise.`,

  BAM_LEG: `Describe this LEGO minifigure leg piece in 1 concise sentence. Focus on:
- Type: regular legs, short legs, skirt, dress bottom
- Color(s)
- Any printed details (belt, shoes, pattern, etc.)
Be factual and precise.`,

  BAM_ACC: `Describe this LEGO minifigure accessory in 1 concise sentence. Focus on:
- What the object is (sword, shield, cup, tool, animal, food, instrument, etc.)
- Color
- Any distinguishing features
Be factual and precise.`,
};

function compactDescription(desc, category, isShort = false) {
  let s = String(desc || '').trim()
    .replace(/\s*The design is presented as a single-sided facial expression\.?/gi, '')
    .replace(/\s*It has a single-sided print\.?/gi, '')
    .replace(/\s*It is a classic,? plain design without any logos or additional attachments\.?/gi, '')
    .replace(/^(?:This|These)\s+(?:is|are)\s+(?:a\s+pair\s+of\s+|an?\s+)?/i, '')
    .replace(/^(?:This|These)\s+/i, '')
    .replace(/\b(?:LEGO|Lego)\s+(?:minifigure|minifig|figure)\s+/gi, '')
    .replace(/\b(?:LEGO|Lego)\s+/gi, '')
    .replace(/\b(?:minifigure|minifig)\s+/gi, '');

  if (category === 'BAM_HEAD') {
    s = s.replace(/^yellow\s+(?:head|face)\s+(?:features?|has|shows?|wears?|with)\s+/i, '');
  } else if (category === 'BAM_HEADWEAR') {
    s = s.replace(/\bhair\s*piece\s+(?:features?|featuring|is|styled\s+in|with|has)\s+/gi, '')
      .replace(/\bhair\s*piece\b/gi, 'hair');
  } else if (category === 'BAM_TORSO') {
    s = s.replace(/\btorso\s+(?:depicts?|features?|has|shows?|is|with)\s+/gi, '')
      .replace(/\btorso\b/gi, '');
  } else if (category === 'BAM_LEG') {
    s = s.replace(/\bwith\s+no\s+printed\s+details\b/gi, '')
      .replace(/\b(?:regular-length|regular|standard|unprinted|plain),?\s*/gi, '')
      .replace(/\bdress\s+bottom\s+piece\b/gi, 'dress/skirt')
      .replace(/\bpiece\b/gi, '');
  } else if (category === 'BAM_ACC') {
    s = s.replace(/\b(?:animal\s+)?accessory\s+(?:is|features?|featuring|depicts?|with)\s+/gi, '')
      .replace(/\b(?:animal\s+)?accessory\b/gi, '');
  }

  s = s
    .replace(/\.\s+/g, '; ')
    .replace(/\b(?:a|an|the)\s+/gi, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[,;.\s-]+|[,;.\s-]+$/g, '');

  if (s.length > 115) {
    const cut = s.slice(0, 115);
    const idx = Math.max(cut.lastIndexOf('; '), cut.lastIndexOf(', '), cut.lastIndexOf(' '));
    s = (idx > 60 ? cut.slice(0, idx) : cut).replace(/^[,;.\s-]+|[,;.\s-]+$/g, '');
  }

  if (s.length < 3) s = String(desc || '').trim();
  return category === 'BAM_LEG' && isShort ? `[SHORT] ${s}` : s;
}

function hasRealDescription(part) {
  return (
    typeof part?.description === 'string' &&
    part.description.trim().length > 0 &&
    part.description.trim() !== part.name
  );
}

function loadSeededDescriptions(enrichedPath) {
  const seeded = {};

  // 1. Seed from committed public catalog first (preserves descriptions across fresh clones)
  if (existsSync(PUBLIC_FINAL_PATH)) {
    const pub = JSON.parse(readFileSync(PUBLIC_FINAL_PATH, 'utf-8'));
    for (const [category, parts] of Object.entries(pub.catalog || {})) {
      if (!seeded[category]) seeded[category] = {};
      for (const part of parts) {
        if (hasRealDescription(part)) {
          seeded[category][part.id] = part;
        }
      }
    }
  }

  // 2. Overlay any in-progress local cache
  if (existsSync(enrichedPath)) {
    const local = JSON.parse(readFileSync(enrichedPath, 'utf-8'));
    for (const [category, map] of Object.entries(local)) {
      if (!seeded[category]) seeded[category] = {};
      for (const [id, part] of Object.entries(map || {})) {
        if (hasRealDescription(part)) {
          seeded[category][id] = part;
        }
      }
    }
  }

  return seeded;
}

async function main() {
  const syncOnly = process.argv.includes('--sync-only');
  const apiKey = process.env.GEMINI_API_KEY;

  if (!syncOnly && !apiKey) {
    console.error('❌ Please set GEMINI_API_KEY environment variable');
    console.error('   Usage: GEMINI_API_KEY=your_key node scripts/enrich-catalog.mjs');
    console.error('   Or pass --sync-only to refresh metadata & prune discontinued parts without API calls.');
    process.exit(1);
  }

  const ai = syncOnly ? null : new GoogleGenAI({ apiKey });

  // Load latest scraped catalog
  const catalog = JSON.parse(readFileSync(join(DATA_DIR, 'catalog.json'), 'utf-8'));

  // Seed existing enriched descriptions so we only process newly added parts
  const enrichedPath = join(DATA_DIR, 'catalog-enriched.json');
  const enrichedData = loadSeededDescriptions(enrichedPath);
  const seededCount = Object.values(enrichedData).reduce(
    (sum, catMap) => sum + Object.keys(catMap).length,
    0,
  );
  console.log(`📂 Seeded ${seededCount} existing part descriptions\n`);

  const stats = { total: 0, enriched: 0, skipped: 0, failed: 0, pending: 0 };

  if (!syncOnly) {
    for (const [category, dirName] of Object.entries(CATEGORY_DIRS)) {
      const parts = catalog.catalog[category];
      if (!parts) continue;

      if (!enrichedData[category]) enrichedData[category] = {};

      console.log(`\n📦 ${category} (${parts.length} parts)`);
      const basePrompt = CATEGORY_PROMPTS[category];

      // Process in small batches to respect rate limits
      const BATCH_SIZE = 5;
      for (let i = 0; i < parts.length; i += BATCH_SIZE) {
        const batch = parts.slice(i, i + BATCH_SIZE);

        const promises = batch.map(async (part) => {
          stats.total++;

          // Skip if already enriched with a real description
          if (hasRealDescription(enrichedData[category][part.id])) {
            stats.skipped++;
            return;
          }

          const imagePath = join(IMAGES_DIR, dirName, `${part.id}.webp`);
          if (!existsSync(imagePath)) {
            stats.failed++;
            console.log(`  ⚠️  No image for ${part.id}`);
            return;
          }

          try {
            const imageData = readFileSync(imagePath);
            const base64 = imageData.toString('base64');
            const prompt =
              category === 'BAM_LEG' && part.isShort
                ? `${basePrompt}\nNote: This piece is a SHORT child minifigure leg piece (non-articulated short legs).`
                : basePrompt;

            const interaction = await ai.interactions.create({
              model: ENRICH_MODEL,
              input: [
                { type: 'text', text: prompt },
                {
                  type: 'image',
                  data: base64,
                  mime_type: 'image/webp',
                  resolution: 'medium',
                },
              ],
              store: false,
            });

            const description = (interaction.output_text || '').trim();
            if (!description) {
              throw new Error('Empty description returned by model');
            }

            enrichedData[category][part.id] = {
              ...part,
              description,
            };
            stats.enriched++;
          } catch (error) {
            stats.failed++;
            console.log(`  ❌ Failed ${part.id}: ${error.message}`);

            // If rate limited, wait before next batch
            if (error.status === 429 || error.message?.includes('429') || error.message?.includes('quota')) {
              console.log('  ⏳ Rate limited, waiting 30s...');
              await new Promise(r => setTimeout(r, 30000));
            }
          }
        });

        await Promise.all(promises);

        // Save progress every batch
        writeFileSync(enrichedPath, JSON.stringify(enrichedData, null, 2));

        const done = Math.min(i + BATCH_SIZE, parts.length);
        process.stdout.write(`  Progress: ${done}/${parts.length} (enriched: ${stats.enriched}, skipped: ${stats.skipped})\r`);

        // Small delay between batches to avoid rate limits
        await new Promise(r => setTimeout(r, 500));
      }
      console.log(`\n  ✅ Done`);
    }
  }

  // Build final enriched catalog for the web app.
  // In --sync-only mode, keep only currently available parts that have real descriptions
  // so generic part IDs don't add noise before enrichment is run.
  const finalCatalog = {};
  const finalSummary = {};

  for (const category of Object.keys(CATEGORY_DIRS)) {
    const parts = catalog.catalog[category] || [];
    const outputParts = [];

    for (const part of parts) {
      const existing = enrichedData[category]?.[part.id];
      const described = hasRealDescription(existing);
      if (!described) {
        stats.pending++;
        if (syncOnly) continue;
      }

      const descText = described ? existing.description : part.name;
      const tagsText =
        typeof existing?.tags === 'string' && existing.tags.trim().length > 0
          ? existing.tags.trim()
          : compactDescription(descText, category, Boolean(part.isShort));

      const entry = {
        id: part.id,
        designId: part.designId,
        name: part.name,
        description: descText,
        tags: tagsText,
        price: part.price,
      };
      if (category === 'BAM_LEG') {
        entry.isShort = Boolean(part.isShort);
      }
      outputParts.push(entry);
    }

    finalCatalog[category] = outputParts;
    finalSummary[category] = outputParts.length;
  }

  const finalPayload = JSON.stringify(
    {
      enrichedAt: new Date().toISOString(),
      catalogFetchedAt: catalog.fetchedAt,
      summary: finalSummary,
      categories: catalog.categories,
      catalog: finalCatalog,
    },
    null,
    2,
  );

  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(join(DATA_DIR, 'catalog-final.json'), finalPayload);
  writeFileSync(PUBLIC_FINAL_PATH, finalPayload);

  console.log(`\n\n=== ENRICHMENT SUMMARY ===`);
  if (!syncOnly) {
    console.log(`  Total inspected: ${stats.total}`);
    console.log(`  Newly enriched: ${stats.enriched}`);
    console.log(`  Skipped (already described): ${stats.skipped}`);
    console.log(`  Failed: ${stats.failed}`);
  } else {
    console.log(`  Mode: --sync-only (pruned discontinued parts, refreshed prices & isShort flags)`);
    console.log(`  Active enriched parts written: ${Object.values(finalSummary).reduce((a, b) => a + b, 0)}`);
    console.log(`  New parts still pending AI enrichment: ${stats.pending}`);
  }
  console.log(`\n💾 Final catalog saved to ${join(DATA_DIR, 'catalog-final.json')}`);
  console.log(`💾 Public catalog updated at ${PUBLIC_FINAL_PATH}`);
}

main().catch(console.error);
