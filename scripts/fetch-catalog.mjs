/**
 * Fetches the LEGO minifigure parts catalog from:
 *   1. LEGO Build a Minifigure (BAM) GraphQL API (`BAMElements`) across all 5 categories
 *   2. LEGO Pick a Brick (PAB) GraphQL API (`PickABrickQuery`) for expanded accessories
 *      (Food & Drink, Minifigure Handheld Accessories, Minifigure Tools & Accessories,
 *      Animals & Creatures, and handheld Flowers from Trees & Plants), deduplicated
 *      against `BAM_ACC` by element ID so BAM parts preserve their native cutouts.
 *
 * Outputs `data/catalog.json` with all parts organized by category.
 */

import { writeFileSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));

const BAM_GRAPHQL_URL = 'https://www.lego.com/api/graphql/BAMElements';
const PAB_GRAPHQL_URL = 'https://www.lego.com/api/graphql/PickABrickQuery';

const BAM_QUERY = `query BAMElements($first: Int, $after: String, $input: MinifigureSearchInput!) {
  searchMinifigureElements(first: $first, after: $after, input: $input) {
    edges {
      node {
        id
        designId
        name
        imageUrl
        maxOrderQuantity
        deliveryChannel
        isShort
        price {
          currencyCode
          centAmount
          formattedAmount
          formattedValue
        }
      }
    }
    pageInfo {
      hasNextPage
      endCursor
    }
  }
}`;

const PAB_QUERY = `query PickABrickQuery($input: ElementQueryInput!) {
  searchElements(input: $input) {
    total
    count
    results {
      id
      designId
      name
      maxOrderQuantity
      deliveryChannel
      availability
      price {
        currencyCode
        centAmount
        formattedAmount
        formattedValue
      }
      facets {
        category { name key }
        subcategory { name key }
        color { name key }
        system
      }
    }
  }
}`;

const CATEGORIES = [
  'BAM_HEAD',
  'BAM_HEADWEAR',
  'BAM_TORSO',
  'BAM_LEG',
  'BAM_ACC',
];

const CATEGORY_LABELS = {
  BAM_HEAD: 'Head',
  BAM_HEADWEAR: 'Headwear / Hair',
  BAM_TORSO: 'Torso',
  BAM_LEG: 'Legs',
  BAM_ACC: 'Accessory',
};

// Pick a Brick subcategories merged into `BAM_ACC` (system=LEGO, availability=AVAILABLE)
const PAB_ACCESSORY_SUBCATEGORIES = [
  { key: '49', label: 'Food & Drink' },
  { key: '46', label: 'Minifigure Handheld Accessories' },
  { key: '47', label: 'Minifigure Tools & Accessories' },
  { key: '59', label: 'Animals & Creatures' },
  {
    key: '28',
    label: 'Trees & Plants (Flowers)',
    // Only pull handheld flower designs from Trees & Plants, skipping scenery leaves/bushes/trees
    filter: (item) => /\bFLOWER\b/i.test(item.name) && String(item.designId) !== '24866',
  },
];

const PAB_IMG_URL = (id) =>
  `https://www.lego.com/cdn/product-assets/element.img.photoreal.192x192/${id}.jpg`;

async function fetchCategory(categoryType) {
  const allNodes = [];
  let after = null;
  let hasNext = true;
  let page = 0;

  while (hasNext && page < 20) {
    const variables = {
      first: 200,
      input: { categoryType },
    };
    if (after) variables.after = after;

    console.log(`  Fetching ${categoryType} page ${page + 1}...`);

    const response = await fetch(BAM_GRAPHQL_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-locale': 'en-GB',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      },
      body: JSON.stringify({
        operationName: 'BAMElements',
        variables,
        query: BAM_QUERY,
      }),
    });

    if (!response.ok) {
      console.error(`  HTTP ${response.status}: ${response.statusText}`);
      const text = await response.text();
      console.error(`  Body: ${text.substring(0, 500)}`);
      break;
    }

    const json = await response.json();

    if (json.errors) {
      console.error(`  GraphQL errors:`, json.errors);
      break;
    }

    const data = json.data.searchMinifigureElements;
    const nodes = data.edges.map((e) => e.node);
    allNodes.push(...nodes);

    hasNext = data.pageInfo.hasNextPage;
    after = data.pageInfo.endCursor;
    page++;

    console.log(`  Got ${nodes.length} items (total: ${allNodes.length}), hasNext: ${hasNext}`);
  }

  return allNodes;
}

async function fetchPabSubcategory({ key, label, filter }) {
  const allResults = [];
  let page = 1;
  let total = Infinity;

  while (allResults.length < total && page <= 15) {
    console.log(`  Fetching PAB [${key}] ${label} page ${page}...`);

    const response = await fetch(PAB_GRAPHQL_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-locale': 'en-GB',
        Origin: 'https://www.lego.com',
        Referer: 'https://www.lego.com/en-gb/pick-and-build/pick-a-brick',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      },
      body: JSON.stringify({
        operationName: 'PickABrickQuery',
        variables: {
          input: {
            page,
            perPage: 400,
            availability: ['AVAILABLE'],
            subcategory: [key],
            system: ['LEGO'],
          },
        },
        query: PAB_QUERY,
      }),
    });

    if (!response.ok) {
      console.error(`  HTTP ${response.status}: ${response.statusText}`);
      break;
    }

    const json = await response.json();
    if (json.errors) {
      console.error(`  PAB GraphQL errors:`, json.errors);
      break;
    }

    const data = json.data.searchElements;
    total = data.total ?? 0;
    const results = data.results || [];
    if (results.length === 0) break;

    allResults.push(...results);
    page++;
  }

  const filtered = filter ? allResults.filter(filter) : allResults;
  console.log(`  ✅ ${filtered.length}/${allResults.length} items from PAB ${label}`);
  return filtered;
}

async function main() {
  console.log('Fetching LEGO minifigure parts catalog (BAM + Pick a Brick accessories)...\n');

  const catalog = {};
  const summary = {};

  for (const cat of CATEGORIES) {
    console.log(`\n📦 Category: ${CATEGORY_LABELS[cat]} (${cat})`);
    const items = await fetchCategory(cat);
    catalog[cat] = items.map((item) => ({
      id: item.id,
      designId: item.designId,
      name: item.name,
      source: 'bam',
      imageUrl: item.imageUrl,
      thumbnailUrl: item.id ? `https://www.lego.com/cdn/mff/optimised/thumbnails/${item.id}_0.webp` : null,
      price: item.price,
      maxOrderQuantity: item.maxOrderQuantity,
      isShort: item.isShort,
    }));
    summary[cat] = items.length;
    console.log(`  ✅ ${items.length} BAM items fetched`);
  }

  // Merge Pick a Brick accessory subcategories into BAM_ACC (deduplicated by element ID)
  console.log('\n🧱 Expanding accessories from LEGO Pick a Brick...');
  const seenAccIds = new Set(catalog.BAM_ACC.map((item) => String(item.id)));
  let pabAdded = 0;

  for (const sub of PAB_ACCESSORY_SUBCATEGORIES) {
    const pabItems = await fetchPabSubcategory(sub);
    for (const item of pabItems) {
      const idStr = String(item.id);
      if (seenAccIds.has(idStr)) continue;
      seenAccIds.add(idStr);

      catalog.BAM_ACC.push({
        id: idStr,
        designId: item.designId ? String(item.designId) : null,
        name: item.name,
        source: 'pab',
        pabSubcategory: item.facets?.subcategory?.name || sub.label,
        pabColor: item.facets?.color?.name || null,
        imageUrl: PAB_IMG_URL(idStr),
        thumbnailUrl: PAB_IMG_URL(idStr),
        price: item.price,
        maxOrderQuantity: item.maxOrderQuantity,
        isShort: false,
      });
      pabAdded++;
    }
  }

  summary.BAM_ACC = catalog.BAM_ACC.length;
  console.log(`  ✅ Added ${pabAdded} net-new Pick a Brick accessories (BAM_ACC total: ${summary.BAM_ACC})`);

  console.log('\n\n=== CATALOG SUMMARY ===');
  for (const [cat, count] of Object.entries(summary)) {
    console.log(`  ${CATEGORY_LABELS[cat]}: ${count} items`);
  }
  console.log(`  TOTAL: ${Object.values(summary).reduce((a, b) => a + b, 0)} items`);

  // Save catalog
  const outputDir = join(__dirname, '..', 'data');
  mkdirSync(outputDir, { recursive: true });

  const outputPath = join(outputDir, 'catalog.json');
  writeFileSync(
    outputPath,
    JSON.stringify(
      {
        fetchedAt: new Date().toISOString(),
        summary,
        categories: CATEGORY_LABELS,
        catalog,
      },
      null,
      2,
    ),
  );

  console.log(`\n💾 Catalog saved to ${outputPath}`);
}

main().catch(console.error);
