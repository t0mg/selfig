/**
 * Enriches the LEGO catalog with AI-generated descriptions using Gemini Vision
 * via `@google/genai` (Interactions API + `gemini-4-hydrogen` at medium resolution).
 *
 * For `BAM_ACC` (which merges Build a Minifigure + Pick a Brick accessories),
 * uses structured JSON output to simultaneously:
 *   - Generate a factual 1-sentence visual description
 *   - Classify `isUsableProp` (filtering out detached limbs, barding, plates, connectors, etc.)
 *   - Assign a semantic `bucket` (`food_nature` | `animals_pets` | `weapons_combat` | `everyday_props`)
 *
 * Automatically reuses existing descriptions & curation decisions from
 * `public/data/catalog-final.json` and `data/catalog-enriched.json` so catalog
 * refreshes only process newly added parts.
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

const ENRICH_MODEL = 'gemini-4-hydrogen';

const ACCESSORY_BUCKETS = [
  'food_nature',
  'animals_pets',
  'weapons_combat',
  'everyday_props',
];

const ACC_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    description: {
      type: 'string',
      description:
        '1 concise factual sentence describing what the LEGO object is, its color, and any distinguishing features.',
    },
    isUsableProp: {
      type: 'boolean',
      description:
        'True if this is a recognizable standalone minifigure prop, food/drink/fruit/vegetable, flower, weapon/shield/magic effect, tool/instrument/book/bag/gear, or whole small pet/animal. False for detached creature limbs/hands/heads/tails, animal saddles/barding/armor plates, structural bricks/plates/connectors/racks, bare generic handles/pegs without a recognizable object, or multi-piece assembly sub-parts.',
    },
    bucket: {
      type: 'string',
      enum: ACCESSORY_BUCKETS,
      description:
        'Semantic routing bucket: food_nature (food, drinks, cups, mugs, bottles, teapots, fruits, vegetables, flowers, plants), animals_pets (whole animals, pets, birds, spiders, critters), weapons_combat (swords, guns, bows, spears, axes, knives, shields, staffs, magic wands, combat flames/lightning/claws), or everyday_props (tools, bags, baskets, backpacks, books, laptops, cameras, musical instruments, sports gear, lanterns, toys, umbrellas, trophies, crystals, rings, etc.).',
    },
  },
  required: ['description', 'isUsableProp', 'bucket'],
};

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

  BAM_ACC: `Analyze this LEGO minifigure accessory / prop image and return JSON with:
- description: 1 concise factual sentence covering what the object is, its exact color, and distinguishing features.
- isUsableProp: true ONLY if this is a recognizable standalone accessory, food/drink/vegetable/fruit, flower, whole small animal/pet, weapon/shield, or handheld/wearable prop for a minifigure photo match. Set false for detached creature limbs/hands/tails, horse barding/saddles, structural plates/bricks/connectors/tool racks, or tiny unidentifiable pegs/stems.
- bucket: one of "food_nature", "animals_pets", "weapons_combat", or "everyday_props".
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

function isAlreadyProcessed(part, category) {
  if (!part) return false;
  if (part.isUsableProp === false) return true;
  if (!hasRealDescription(part)) return false;
  if (category === 'BAM_ACC' && !ACCESSORY_BUCKETS.includes(part.bucket)) {
    return false;
  }
  return true;
}

function resolveLocalImage(dirName, partId) {
  const webpPath = join(IMAGES_DIR, dirName, `${partId}.webp`);
  if (existsSync(webpPath)) return { path: webpPath, mimeType: 'image/webp' };
  const jpgPath = join(IMAGES_DIR, dirName, `${partId}.jpg`);
  if (existsSync(jpgPath)) return { path: jpgPath, mimeType: 'image/jpeg' };
  return null;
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

  // 2. Overlay any in-progress local cache (including `isUsableProp: false` rejections)
  if (existsSync(enrichedPath)) {
    const local = JSON.parse(readFileSync(enrichedPath, 'utf-8'));
    for (const [category, map] of Object.entries(local)) {
      if (!seeded[category]) seeded[category] = {};
      for (const [id, part] of Object.entries(map || {})) {
        if (part?.isUsableProp === false || hasRealDescription(part)) {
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

  const stats = { total: 0, enriched: 0, skipped: 0, rejected: 0, failed: 0, pending: 0 };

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

          // Skip if already enriched (including previously rejected non-props)
          if (isAlreadyProcessed(enrichedData[category][part.id], category)) {
            stats.skipped++;
            return;
          }

          const localImage = resolveLocalImage(dirName, part.id);
          if (!localImage) {
            stats.failed++;
            console.log(`  ⚠️  No image for ${part.id}`);
            return;
          }

          try {
            const imageData = readFileSync(localImage.path);
            const base64 = imageData.toString('base64');
            let prompt = basePrompt;
            if (category === 'BAM_LEG' && part.isShort) {
              prompt = `${basePrompt}\nNote: This piece is a SHORT child minifigure leg piece (non-articulated short legs).`;
            } else if (category === 'BAM_ACC') {
              const hints = [
                part.name ? `LEGO part name: ${part.name}` : null,
                part.pabSubcategory ? `Pick a Brick subcategory: ${part.pabSubcategory}` : null,
                part.pabColor ? `Official color: ${part.pabColor}` : null,
              ]
                .filter(Boolean)
                .join(' | ');
              if (hints) prompt = `${basePrompt}\nMetadata hint: ${hints}`;
            }

            const reqBody = {
              model: ENRICH_MODEL,
              input: [
                { type: 'text', text: prompt },
                {
                  type: 'image',
                  data: base64,
                  mime_type: localImage.mimeType,
                  resolution: 'medium',
                },
              ],
              store: false,
            };

            if (category === 'BAM_ACC') {
              reqBody.response_format = {
                type: 'text',
                mime_type: 'application/json',
                schema: ACC_RESPONSE_SCHEMA,
              };
            }

            const interaction = await ai.interactions.create(reqBody);
            const rawText = (interaction.output_text || '').trim();
            if (!rawText) {
              throw new Error('Empty output returned by model');
            }

            if (category === 'BAM_ACC') {
              const parsed = JSON.parse(rawText);
              const description = String(parsed.description || '').trim();
              const isUsableProp = Boolean(parsed.isUsableProp);
              const bucket = ACCESSORY_BUCKETS.includes(parsed.bucket)
                ? parsed.bucket
                : 'everyday_props';

              enrichedData[category][part.id] = {
                ...part,
                description: description || part.name,
                isUsableProp,
                bucket,
              };
              if (!isUsableProp) stats.rejected++;
            } else {
              enrichedData[category][part.id] = {
                ...part,
                description: rawText,
              };
            }
            stats.enriched++;
          } catch (error) {
            stats.failed++;
            console.log(`  ❌ Failed ${part.id}: ${error.message}`);

            // If rate limited, wait before next batch
            if (error.status === 429 || error.message?.includes('429') || error.message?.includes('quota')) {
              console.log('  ⏳ Rate limited, waiting 30s...');
              await new Promise((r) => setTimeout(r, 30000));
            }
          }
        });

        await Promise.all(promises);

        // Save progress every batch
        writeFileSync(enrichedPath, JSON.stringify(enrichedData, null, 2));

        const done = Math.min(i + BATCH_SIZE, parts.length);
        process.stdout.write(`  Progress: ${done}/${parts.length} (enriched: ${stats.enriched}, skipped: ${stats.skipped})\r`);

        // Small delay between batches to avoid rate limits
        await new Promise((r) => setTimeout(r, 500));
      }
      console.log(`\n  ✅ Done`);
    }
  }

  // Build final enriched catalog for the web app.
  // Excludes parts curated as `isUsableProp === false`, and in --sync-only mode
  // keeps only active parts with real descriptions.
  const finalCatalog = {};
  const finalSummary = {};

  for (const category of Object.keys(CATEGORY_DIRS)) {
    const parts = catalog.catalog[category] || [];
    const outputParts = [];

    for (const part of parts) {
      const existing = enrichedData[category]?.[part.id];
      if (existing?.isUsableProp === false) {
        stats.rejected++;
        continue;
      }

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
      if (category === 'BAM_ACC') {
        if (part.source === 'pab') {
          entry.source = 'pab';
        }
        if (ACCESSORY_BUCKETS.includes(existing?.bucket)) {
          entry.bucket = existing.bucket;
        }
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
    console.log(`  Model: ${ENRICH_MODEL}`);
    console.log(`  Total inspected: ${stats.total}`);
    console.log(`  Newly enriched: ${stats.enriched}`);
    console.log(`  Skipped (already processed): ${stats.skipped}`);
    console.log(`  Filtered out (non-prop): ${stats.rejected}`);
    console.log(`  Failed: ${stats.failed}`);
  } else {
    console.log(`  Mode: --sync-only (pruned discontinued & non-prop parts, refreshed metadata)`);
    console.log(`  Active enriched parts written: ${Object.values(finalSummary).reduce((a, b) => a + b, 0)}`);
    console.log(`  Filtered out (non-prop): ${stats.rejected}`);
    console.log(`  New parts still pending AI enrichment: ${stats.pending}`);
  }
  console.log(`\n💾 Final catalog saved to ${join(DATA_DIR, 'catalog-final.json')}`);
  console.log(`💾 Public catalog updated at ${PUBLIC_FINAL_PATH}`);
}

main().catch(console.error);
