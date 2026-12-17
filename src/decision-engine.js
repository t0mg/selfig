/**
 * Pure, zero-dependency, runtime-agnostic LEGO minifigure matching engine
 * powered by Google Gemini's Decisions API (`gemini-decision-2`).
 *
 * Used identically by BOTH:
 *   - Browser BYOK mode (`src/matcher.js`)
 *   - Cloudflare Workers proxy mode (`worker/index.js`)
 *
 * Strategy (2-Step Semantic Router):
 *   Step 1 (`resolution: 'low'`, 280 image tokens, zero part descriptions):
 *     Routes headwear (`bald` | `hat` | `dark_hair` | `light_hair`) and checks
 *     binary signals (`is_child`, `has_food_nature`, `has_animal_pet`,
 *     `has_weapon_combat`, `has_everyday_prop`, `has_second_accessory`).
 *   Step 2 (`resolution: 'medium'`, 560 image tokens, pruned compact catalog):
 *     Sends ONLY the relevant headwear bucket(s) (any with P >= 0.20, skipping
 *     headwear entirely if bald), skips short child legs for adults, sends ONLY
 *     the triggered semantic accessory bucket(s) (skipping all accessories when
 *     none are present), and uses compact telegraphic part `tags` to cut token
 *     usage ~75% vs. sending verbose full descriptions.
 */

export const MATCHER_MODEL = 'gemini-decision-2';
export const ROUTER_IMAGE_RESOLUTION = 'low';
export const MATCH_IMAGE_RESOLUTION = 'medium';
export const DECISIONS_API_VERSION = 'v1beta';

export const GEMINI_DECISIONS_URL = `https://generativelanguage.googleapis.com/${DECISIONS_API_VERSION}/decisions`;

// Decisions API allows 2..255 options per choice question; cap at 250 so we
// always have headroom for an optional catch-all option.
export const MAX_CHOICE_OPTIONS = 250;
export const TOP_ALTERNATIVES = 3;
export const HEADWEAR_BUCKET_THRESHOLD = 0.2;
export const WEAPON_THRESHOLD = 0.5;
export const ACCESSORY_BUCKET_THRESHOLDS = {
  food_nature: 0.4,
  animals_pets: 0.4,
  weapons_combat: WEAPON_THRESHOLD,
  everyday_props: 0.4,
};
export const ACCESSORY_BUCKETS = [
  'food_nature',
  'animals_pets',
  'weapons_combat',
  'everyday_props',
];

export const BAM_IMG_URL = (id) =>
  `https://www.lego.com/cdn/mff/optimised/thumbnails/${id}_0.webp`;

export const PAB_IMG_URL = (id) =>
  `https://www.lego.com/cdn/product-assets/element.img.photoreal.192x192/${id}.jpg`;

export const IMG_URL = (idOrPart, source = 'bam') => {
  if (idOrPart && typeof idOrPart === 'object') {
    return idOrPart.source === 'pab'
      ? PAB_IMG_URL(idOrPart.id)
      : BAM_IMG_URL(idOrPart.id);
  }
  return source === 'pab' ? PAB_IMG_URL(idOrPart) : BAM_IMG_URL(idOrPart);
};

export const CATEGORY_ORDER = [
  { key: 'BAM_HEAD', label: 'Head', emoji: '😊' },
  { key: 'BAM_HEADWEAR', label: 'Headwear / Hair', emoji: '💇' },
  { key: 'BAM_TORSO', label: 'Torso', emoji: '👕' },
  { key: 'BAM_LEG', label: 'Legs', emoji: '👖' },
  { key: 'BAM_ACC', label: 'Accessory 1', emoji: '⚔️' },
  { key: 'BAM_ACC_2', label: 'Accessory 2', emoji: '🛡️' },
];

const NO_HEADWEAR_KEY = 'no_headwear';
const NO_ACCESSORY_KEY = 'no_accessory';

const WEAPON_PATTERN =
  /\b(sword|gun|pistol|rifle|knife|knives|dagger|spear|crossbow|axe|blaster|weapon|katana|saber|sabre|machete|bayonet|grenade|longbow|revolver|shotgun|musket|flintlock|flintgun|lance|halberd|mace|trident|scimitar|cutlass|bazooka|harpoon|scabbard|war\s*hammer|warhammer|shield|wand|slingshot|whip|claw|claws|lightsaber|lightning\s*bolt|bow\b)\b/i;

const ANIMAL_PATTERN =
  /\b(cat|kitten|dog|puppy|bird|chick|dove|pigeon|duck|bunny|rabbit|squirrel|chicken|panda|raccoon|spider|hedgehog|rodent|owl|frog|toad|fish|shark|crab|lobster|snake|rat|mouse|bat|horse|pony|bear|fox|deer|goat|sheep|pig|cow|monkey|parrot|penguin|turtle|butterfly|scorpion|snail|bee|ladybug|animal|pet|critter|creature)\b/i;

const FOOD_NATURE_PATTERN =
  /\b(pumpkin|gourd|squash|apple|pear|banana|cherry|cherries|carrot|bread|baguette|croissant|pretzel|dumpling|pie|tart|cake|cupcake|cheese|egg|sausage|turkey|drumstick|popsicle|ice\s*lolly|ice\s*cream|mug|cup|goblet|chalice|bottle|teapot|tea\s*pot|coffee|tea|milk|potion|flower|rose|bouquet|plant|fruit|vegetable|food|drink)\b/i;

const HAT_PATTERN =
  /\b(hat|helmet|cap|hood|crown|beret|beanie|turban|fez|toque|helm|mask|shroud|costume|tiara|visor|bandana|headpiece|wrap|cowboy|sombrero|fedora|bowler|top hat|hard hat|nurse|chef|pirate|wizard|witch|santa|jester|aviator|goggles|earmuff|headphones)\b/i;

const DARK_HAIR_PATTERN =
  /\b(black|charcoal|brown|brunette|auburn|chestnut|reddish|ginger|red|orange|copper|mahogany|espresso)\b/i;

const TRANSIENT_STATUSES = new Set([502, 503, 504]);

/**
 * Shared lightweight REST client for the Gemini Decisions API (`v1beta`).
 * Works identically in browsers (BYOK), Cloudflare Workers, and Node 22+.
 * Retries once on transient 502/503/504 responses.
 */
export function createDecisionsClient(apiKey, fetchFn = fetch) {
  return {
    decisions: {
      async create(requestBody) {
        let lastError = null;

        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const res = await fetchFn(GEMINI_DECISIONS_URL, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Accept: 'application/json',
                'x-goog-api-key': apiKey,
              },
              signal: AbortSignal.timeout(30_000),
              body: JSON.stringify(requestBody),
            });

            const data = await res.json().catch(() => null);
            if (!res.ok) {
              const err = new Error(
                data?.error?.message ||
                  `Gemini Decisions API returned HTTP ${res.status}`,
              );
              err.status = res.status;
              err.code = data?.error?.code || data?.error?.status;

              if (attempt === 0 && TRANSIENT_STATUSES.has(res.status)) {
                lastError = err;
                await new Promise((r) => setTimeout(r, 500));
                continue;
              }
              throw err;
            }
            return data;
          } catch (error) {
            lastError = error;
            if (attempt === 0 && !error?.status && error?.name !== 'AbortError') {
              await new Promise((r) => setTimeout(r, 500));
              continue;
            }
            throw error;
          }
        }

        throw lastError;
      },
    },
  };
}

export function isShortLegPart(part) {
  return part?.isShort === true || /^MINI LEG\b/i.test(part?.name ?? '');
}

export function isWeaponAccessory(part) {
  const text = `${part?.name ?? ''} ${part?.description ?? ''} ${part?.tags ?? ''}`;
  return WEAPON_PATTERN.test(text);
}

/**
 * Partitions `BAM_HEADWEAR` into 3 mutually exclusive semantic buckets,
 * each well below the 255-option choice limit.
 */
export function partitionHeadwear(parts = []) {
  const buckets = { hat: [], dark_hair: [], light_hair: [] };
  for (const part of parts) {
    const text = `${part?.name ?? ''} ${part?.description ?? ''}`;
    if (HAT_PATTERN.test(text)) {
      buckets.hat.push(part);
    } else if (DARK_HAIR_PATTERN.test(text)) {
      buckets.dark_hair.push(part);
    } else {
      buckets.light_hair.push(part);
    }
  }
  return buckets;
}

export function classifyAccessoryBucket(part) {
  if (part?.bucket && ACCESSORY_BUCKETS.includes(part.bucket)) {
    return part.bucket;
  }
  const text = `${part?.name ?? ''} ${part?.description ?? ''} ${part?.tags ?? ''}`;
  if (WEAPON_PATTERN.test(text)) {
    return 'weapons_combat';
  }
  if (ANIMAL_PATTERN.test(text) && !/\b(balloon\s+dog|teddy\s+bear|shield|sword|emblem|crest)\b/i.test(text)) {
    return 'animals_pets';
  }
  if (FOOD_NATURE_PATTERN.test(text)) {
    return 'food_nature';
  }
  return 'everyday_props';
}

/**
 * Partitions `BAM_ACC` into 4 semantic buckets (`food_nature`, `animals_pets`,
 * `weapons_combat`, `everyday_props`) so each bucket stays compact and
 * well-calibrated below the 255-option choice limit.
 */
export function partitionAccessories(parts = []) {
  const buckets = {
    food_nature: [],
    animals_pets: [],
    weapons_combat: [],
    everyday_props: [],
  };
  for (const part of parts) {
    buckets[classifyAccessoryBucket(part)].push(part);
  }
  return buckets;
}

/**
 * Formats a catalog part into a compact telegraphic string for `choice.criteria`.
 * Uses pre-compacted `part.tags` when available, falling back to `part.description`.
 */
export function formatPartCriteria(part, catKey) {
  if (typeof part?.tags === 'string' && part.tags.trim().length > 0) {
    return part.tags.trim();
  }

  const hasRichDesc =
    typeof part?.description === 'string' &&
    part.description.trim().length > 0 &&
    part.description.trim() !== part.name;

  const baseDesc = hasRichDesc ? part.description.trim() : part.name;
  if (catKey === 'BAM_LEG' && isShortLegPart(part)) {
    return `[SHORT] ${baseDesc}`;
  }
  return baseDesc;
}

export function chunkBalanced(items, maxPerChunk = MAX_CHOICE_OPTIONS) {
  if (!items || items.length === 0) return [];
  if (items.length <= maxPerChunk) return [items];

  const numChunks = Math.ceil(items.length / maxPerChunk);
  const chunks = Array.from({ length: numChunks }, () => []);
  items.forEach((item, index) => {
    chunks[index % numChunks].push(item);
  });
  return chunks;
}

function buildCriteriaMap(parts, catKey, catchAll = null) {
  const criteria = {};
  for (const part of parts) {
    criteria[String(part.id)] = formatPartCriteria(part, catKey);
  }
  if (catchAll) {
    criteria[catchAll.key] = catchAll.description;
  }
  return criteria;
}

function buildSharedInput(photoBase64, mimeType, resolution) {
  return [
    {
      type: 'image',
      data: photoBase64,
      mime_type: mimeType,
      resolution,
    },
    {
      type: 'text',
      text:
        'Reference photo of a person or character to recreate as a yellow-skinned LEGO minifigure. ' +
        'Ignore real skin tone; focus on hair/hat, face expression, glasses/facial hair, upper & lower clothing colors/styles, and visible props.',
    },
  ];
}

const ROUTER_QUESTIONS = {
  headwear_bucket: {
    type: 'choice',
    instructions:
      'Which headwear or hair category best fits the subject in the photo?',
    criteria: {
      bald: 'Completely bald or shaved head with no visible hair and no hat/headwear.',
      hat: 'Wearing a prominent head-covering hat, cap, beanie, beret, helmet, hood, bandana, mask, or full costume headpiece covering most of the top of the head (NOT tiny hair ornaments like small crowns/tiaras, hairpins, thin headbands, or small face visors over prominent hair).',
      dark_hair:
        'Uncovered hair (or hair with only a small crown/tiara, headband, hairpins, or face visor): black, charcoal, dark brown, medium brown, reddish-brown, auburn, ginger, orange, or red hair.',
      light_hair:
        'Uncovered hair (or hair with only a small crown/tiara, headband, hairpins, or face visor): blonde, dirty-blonde, light tan, gray, white, silver, or bright/pastel dyed hair (pink, blue, green, purple).',
    },
  },
  is_child: {
    type: 'noul',
    instructions:
      'Is the subject a young child (roughly under 10 years old, needing short LEGO child legs)?',
    criteria: {
      true_description: 'A young child who should use short LEGO legs.',
      false_description: 'An older child, teen, or adult using standard LEGO legs.',
    },
  },
  has_food_nature: {
    type: 'noul',
    instructions:
      'Is the subject holding, carrying, or clearly paired with food, a drink/cup/mug/bottle, a fruit or vegetable (e.g. pumpkin, apple, carrot, banana, pastry), or a flower/plant?',
    criteria: {
      true_description:
        'Food, a drink/cup/mug/bottle, fruit or vegetable (like a pumpkin or apple), or flower/plant is clearly held, carried, or featured with the subject.',
      false_description: 'No food, drink, fruit/vegetable, or flower prop is present.',
    },
  },
  has_animal_pet: {
    type: 'noul',
    instructions:
      'Is the subject holding, accompanied by, or strongly associated with an animal or pet (cat, dog, bird, bunny, owl, frog, duck, spider, fish, horse, etc.)?',
    criteria: {
      true_description:
        'A real, cartoon, or toy animal/pet is held by or clearly accompanying the subject.',
      false_description: 'No animal or pet is present with the subject.',
    },
  },
  has_weapon_combat: {
    type: 'noul',
    instructions:
      'Is the subject clearly holding, wearing, or posed with a weapon, shield, or combat/magic gear (sword, firearm, bow, spear, axe, knife, shield, magic wand/staff)?',
    criteria: {
      true_description:
        'Clearly holding or wearing a real, prop, or costume weapon, shield, or combat/magic item.',
      false_description:
        'No physical weapon, shield, or combat gear is visible (empty hands, everyday tools, or non-combat props).',
    },
  },
  has_everyday_prop: {
    type: 'noul',
    instructions:
      'Is the subject visibly holding, carrying, wearing, or strongly associated with a recognizable everyday prop (bag, basket, backpack, book, musical instrument, laptop, camera, tool, broom, umbrella, lantern, sports gear, teddy bear, trophy, etc.)?',
    criteria: {
      true_description:
        'A clear non-food, non-animal, non-weapon handheld or worn everyday prop is present.',
      false_description: 'No everyday prop or handheld object is held or worn.',
    },
  },
  has_second_accessory: {
    type: 'noul',
    instructions:
      'Are there at least TWO distinct props or accessories clearly visible with or strongly associated with the subject?',
    criteria: {
      true_description:
        'Two or more distinct props/accessories are visible (e.g. sword and shield, bag and cup, pumpkin and basket).',
      false_description: 'Zero or only one accessory applies.',
    },
  },
};

const MATCH_INSTRUCTIONS = {
  BAM_HEAD:
    'Pick the best matching yellow LEGO minifigure head (unless the subject is a non-human/monster/skeleton). Match expression, glasses/goggles, facial hair, eyebrows, eyelashes/makeup, freckles, and age/gender.',
  headwear_hat:
    'Pick the best matching LEGO hat, cap, helmet, hood, crown, bandana, or costume headpiece (including hats with hair underneath) for the subject. Choose no_headwear if none fits.',
  headwear_dark_hair:
    'Pick the best matching dark, brown, auburn, or red LEGO hairpiece. Prioritize exact hair color, length (long vs short), parting, and texture (straight, wavy, curly, ponytail, buns). Choose no_headwear if none fits.',
  headwear_light_hair:
    'Pick the best matching blonde, tan, gray, white, or brightly dyed LEGO hairpiece. Prioritize exact color, length (long vs short), parting, and texture. Choose no_headwear if none fits.',
  BAM_TORSO:
    'Pick the best matching LEGO upper-body torso. Prioritize dominant color tone (avoid loud mismatches like bright pink for muted beige) and garment style (shirt, jacket, sweater, dress, suit, armor, overalls). Avoid unrelated themed logos/prints unless they match.',
  BAM_LEG:
    'Pick the best matching LEGO lower-body legs, pants, or skirt/dress. Prioritize dominant color tone, boots, and garment style. If legs are cropped out, pick neutral pants complementing the torso.',
  accessory_food_nature:
    'Pick the best matching LEGO food, drink, cup/bottle, fruit/vegetable (e.g. pumpkin, apple, carrot), or flower accessory held or carried by the subject. Choose no_accessory if none strongly matches.',
  accessory_animals_pets:
    'Pick the best matching LEGO animal or pet figure accompanying or held by the subject. Choose no_accessory if none strongly matches.',
  accessory_weapons_combat:
    'Pick the best matching LEGO weapon, shield, or combat/magic accessory held or worn by the subject. Choose no_accessory if none matches.',
  accessory_everyday_props:
    'Pick the best matching everyday LEGO prop/accessory (bag, book, instrument, tool, camera, laptop, sports gear, lantern, toy, etc.) held or worn by the subject. Choose no_accessory if none strongly matches.',
};

function rankProbabilities(probabilities, excludeKeys = new Set()) {
  return Object.entries(probabilities || {})
    .filter(([key]) => !excludeKeys.has(key))
    .sort((a, b) => b[1] - a[1]);
}

function makeNullOption(category, reason = 'Intentionally omitted') {
  return {
    partId: null,
    partName: 'None',
    description: 'No part selected',
    reason,
    price: null,
    imageUrl: null,
    probability: 0,
    category,
  };
}

function makePartOption(part, category, probability = 0) {
  const description = part.description || part.name;
  const imageSource = part.source === 'pab' ? 'pab' : 'bam';
  return {
    partId: part.id,
    designId: part.designId,
    partName: part.name,
    description,
    reason: description,
    price: part.price ?? null,
    imageUrl: IMG_URL(part),
    imageSource,
    probability,
    category,
  };
}

function sumUsage(usages) {
  return usages.reduce(
    (acc, u) => {
      if (!u) return acc;
      acc.total_input_tokens += u.total_input_tokens ?? 0;
      acc.total_output_tokens += u.total_output_tokens ?? 0;
      acc.total_tokens += u.total_tokens ?? 0;
      return acc;
    },
    { total_input_tokens: 0, total_output_tokens: 0, total_tokens: 0 },
  );
}

function assertNotBlocked(response) {
  const blockReason = response?.prompt_feedback?.block_reason;
  if (blockReason) {
    const detail = response.prompt_feedback.block_reason_message;
    throw new Error(
      `Photo could not be analyzed (${blockReason}${detail ? `: ${detail}` : ''}).`,
    );
  }
}

function addChoiceQuestions(targetMap, keyPrefix, parts, catKey, instructions, catchAll = null) {
  if (!parts || parts.length < 2) return [];
  const maxPerChunk = catchAll ? MAX_CHOICE_OPTIONS - 1 : MAX_CHOICE_OPTIONS;
  const chunks = chunkBalanced(parts, maxPerChunk);
  const keys = [];
  chunks.forEach((chunkParts, idx) => {
    const qKey = chunks.length === 1 ? keyPrefix : `${keyPrefix}_${idx}`;
    keys.push(qKey);
    targetMap[qKey] = {
      type: 'choice',
      instructions,
      criteria: buildCriteriaMap(chunkParts, catKey, catchAll),
    };
  });
  return keys;
}

/**
 * Matches a base64-encoded photo against the LEGO catalog using a 2-step
 * `gemini-decision-2` router:
 *   - Step 1 (`low` resolution): routes headwear bucket & binary attributes
 *   - Step 2 (`medium` resolution): scores ONLY the pruned relevant catalog buckets
 *
 * @param {object} params
 * @param {object} params.ai - Client implementing `decisions.create(body)`
 * @param {object} params.catalog - Map of category key (`BAM_HEAD`, etc.) to part array
 * @param {string} params.photoBase64 - Base64-encoded image bytes (without data URL prefix)
 * @param {string} [params.mimeType='image/jpeg']
 * @param {function} [params.onProgress]
 * @returns {Promise<{parts: Array, personDescription: string, signals: object, usage: object}>}
 */
export async function matchMinifigWithDecisions({
  ai,
  catalog,
  photoBase64,
  mimeType = 'image/jpeg',
  onProgress = () => {},
}) {
  // ── Step 1: Low-resolution semantic router (~600 tokens, zero catalog text) ──
  onProgress(20, 'Analyzing hair, outfit & props...');

  const routerResponse = await ai.decisions.create({
    model: MATCHER_MODEL,
    input: buildSharedInput(photoBase64, mimeType, ROUTER_IMAGE_RESOLUTION),
    questions: ROUTER_QUESTIONS,
  });
  assertNotBlocked(routerResponse);

  const r1 = routerResponse.answers || {};
  const bucketProbs =
    r1.headwear_bucket?.type === 'choice'
      ? r1.headwear_bucket.probabilities || {}
      : { hat: 0.33, dark_hair: 0.34, light_hair: 0.33, bald: 0 };

  const accBucketProbs = {
    food_nature: r1.has_food_nature?.type === 'noul' ? r1.has_food_nature.noul : 0,
    animals_pets: r1.has_animal_pet?.type === 'noul' ? r1.has_animal_pet.noul : 0,
    weapons_combat: r1.has_weapon_combat?.type === 'noul' ? r1.has_weapon_combat.noul : 0,
    everyday_props: r1.has_everyday_prop?.type === 'noul' ? r1.has_everyday_prop.noul : 0,
  };

  const signals = {
    headwearBucket: r1.headwear_bucket?.choice || 'dark_hair',
    headwearBucketProbabilities: bucketProbs,
    isBald: bucketProbs.bald ?? 0,
    isChild: r1.is_child?.type === 'noul' ? r1.is_child.noul : 0,
    accessoryBucketProbabilities: accBucketProbs,
    hasAccessory: Math.max(...Object.values(accBucketProbs)),
    hasSecondAccessory:
      r1.has_second_accessory?.type === 'noul'
        ? r1.has_second_accessory.noul
        : 0,
    hasWeapon: accBucketProbs.weapons_combat,
  };

  // ── Step 2: Build pruned medium-resolution matching questions ──
  const headParts = catalog?.BAM_HEAD || [];
  const headwearParts = catalog?.BAM_HEADWEAR || [];
  const torsoParts = catalog?.BAM_TORSO || [];
  const allLegParts = catalog?.BAM_LEG || [];
  const accParts = catalog?.BAM_ACC || [];

  const partLookups = {
    BAM_HEAD: new Map(headParts.map((p) => [String(p.id), p])),
    BAM_HEADWEAR: new Map(headwearParts.map((p) => [String(p.id), p])),
    BAM_TORSO: new Map(torsoParts.map((p) => [String(p.id), p])),
    BAM_LEG: new Map(allLegParts.map((p) => [String(p.id), p])),
    BAM_ACC: new Map(accParts.map((p) => [String(p.id), p])),
  };

  // Prune short child legs upfront when subject is not a young child
  const candidateLegs =
    signals.isChild < 0.5
      ? allLegParts.filter((p) => !isShortLegPart(p))
      : allLegParts;
  const effectiveLegs = candidateLegs.length >= 2 ? candidateLegs : allLegParts;

  const round2Questions = {};
  addChoiceQuestions(
    round2Questions,
    'head',
    headParts,
    'BAM_HEAD',
    MATCH_INSTRUCTIONS.BAM_HEAD,
  );
  addChoiceQuestions(
    round2Questions,
    'torso',
    torsoParts,
    'BAM_TORSO',
    MATCH_INSTRUCTIONS.BAM_TORSO,
  );
  addChoiceQuestions(
    round2Questions,
    'legs',
    effectiveLegs,
    'BAM_LEG',
    MATCH_INSTRUCTIONS.BAM_LEG,
  );

  // Select only relevant headwear bucket(s) (skip entirely if confidently bald)
  const headwearBuckets = partitionHeadwear(headwearParts);
  const omitHeadwear = signals.isBald >= 0.7;
  const selectedHeadwearBuckets = [];
  const headwearQuestionMap = {};

  if (!omitHeadwear && headwearParts.length > 0) {
    const nonBaldEntries = ['hat', 'dark_hair', 'light_hair']
      .map((name) => [name, bucketProbs[name] ?? 0])
      .filter(([name]) => headwearBuckets[name].length > 0)
      .sort((a, b) => b[1] - a[1]);

    for (const [name, prob] of nonBaldEntries) {
      if (prob >= HEADWEAR_BUCKET_THRESHOLD || selectedHeadwearBuckets.length === 0) {
        selectedHeadwearBuckets.push({ name, weight: Math.max(prob, 0.01) });
      }
    }

    const noHeadwearCatchAll = {
      key: NO_HEADWEAR_KEY,
      description: 'None of these fit or person is bald with no hat.',
    };

    for (const { name } of selectedHeadwearBuckets) {
      const qPrefix = `headwear_${name}`;
      headwearQuestionMap[name] = addChoiceQuestions(
        round2Questions,
        qPrefix,
        headwearBuckets[name],
        'BAM_HEADWEAR',
        MATCH_INSTRUCTIONS[qPrefix],
        noHeadwearCatchAll,
      );
    }
  }

  // Select only relevant accessory bucket(s) (skip entirely when no prop/animal/weapon/food)
  const accBuckets = partitionAccessories(accParts);
  const noAccCatchAll = {
    key: NO_ACCESSORY_KEY,
    description: 'None of these props strongly matches the subject.',
  };

  const selectedAccBuckets = [];
  const accQuestionMap = {};

  for (const bucketName of ACCESSORY_BUCKETS) {
    const prob = accBucketProbs[bucketName] ?? 0;
    const threshold = ACCESSORY_BUCKET_THRESHOLDS[bucketName];
    if (prob >= threshold && accBuckets[bucketName].length > 0) {
      selectedAccBuckets.push({ name: bucketName, weight: Math.max(prob, 0.01) });
      const qPrefix = `accessory_${bucketName}`;
      accQuestionMap[bucketName] = addChoiceQuestions(
        round2Questions,
        qPrefix,
        accBuckets[bucketName],
        'BAM_ACC',
        MATCH_INSTRUCTIONS[qPrefix],
        noAccCatchAll,
      );
    }
  }

  onProgress(55, 'Matching best LEGO parts...');

  const matchResponse = await ai.decisions.create({
    model: MATCHER_MODEL,
    input: buildSharedInput(photoBase64, mimeType, MATCH_IMAGE_RESOLUTION),
    questions: round2Questions,
  });
  assertNotBlocked(matchResponse);

  onProgress(90, 'Assembling your minifigure...');

  const r2 = matchResponse.answers || {};
  const parts = assembleResults({
    catalog,
    partLookups,
    r2,
    signals,
    omitHeadwear,
    selectedHeadwearBuckets,
    headwearQuestionMap,
    selectedAccBuckets,
    accQuestionMap,
    effectiveLegs,
  });

  const usage = sumUsage([routerResponse.usage, matchResponse.usage]);
  onProgress(100, 'Done!');

  return {
    parts,
    personDescription: '',
    signals,
    usage,
  };
}

function mergeBucketScores({ questionKeys, answers, lookup, weight = 1, excludeKeys = new Set() }) {
  const scored = [];
  for (const qKey of questionKeys) {
    const ans = answers[qKey];
    if (ans?.type !== 'choice') continue;
    for (const [id, prob] of rankProbabilities(ans.probabilities, excludeKeys)) {
      const part = lookup.get(id);
      if (part) {
        scored.push({ part, prob: prob * weight });
      }
    }
  }
  return scored;
}

function assembleResults({
  catalog,
  partLookups,
  r2,
  signals,
  omitHeadwear,
  selectedHeadwearBuckets,
  headwearQuestionMap,
  selectedAccBuckets,
  accQuestionMap,
  effectiveLegs,
}) {
  const results = [];

  // 1. Head (required)
  {
    const category = CATEGORY_ORDER[0];
    const ranked = mergeBucketScores({
      questionKeys: Object.keys(r2).filter((k) => k === 'head' || k.startsWith('head_')),
      answers: r2,
      lookup: partLookups.BAM_HEAD,
    }).sort((a, b) => b.prob - a.prob);

    const fallback = (catalog?.BAM_HEAD || []).slice(0, TOP_ALTERNATIVES).map((p) => ({ part: p, prob: 0 }));
    const chosen = (ranked.length > 0 ? ranked : fallback)
      .slice(0, TOP_ALTERNATIVES)
      .map(({ part, prob }) => makePartOption(part, category, prob));

    const options =
      chosen.length > 0 ? chosen : [makeNullOption(category, 'No head parts available')];
    results.push({ ...options[0], options, currentIndex: 0 });
  }

  // 2. Headwear / Hair (Law of Total Probability across selected buckets)
  {
    const category = CATEGORY_ORDER[1];
    const excludeKeys = new Set([NO_HEADWEAR_KEY]);
    const combined = [];
    let weightedNoHeadwear = signals.isBald;

    for (const { name, weight } of selectedHeadwearBuckets) {
      const qKeys = headwearQuestionMap[name] || [];
      for (const qKey of qKeys) {
        const ans = r2[qKey];
        if (ans?.type === 'choice') {
          weightedNoHeadwear += weight * (ans.probabilities?.[NO_HEADWEAR_KEY] ?? 0);
        }
      }
      combined.push(
        ...mergeBucketScores({
          questionKeys: qKeys,
          answers: r2,
          lookup: partLookups.BAM_HEADWEAR,
          weight,
          excludeKeys,
        }),
      );
    }

    combined.sort((a, b) => b.prob - a.prob);

    let options;
    if (omitHeadwear || combined.length === 0 || (weightedNoHeadwear >= 0.7 && signals.isBald >= 0.4)) {
      options = [
        makeNullOption(category, 'No headwear selected (bald / no hat detected)'),
        ...combined
          .slice(0, TOP_ALTERNATIVES)
          .map(({ part, prob }) => makePartOption(part, category, prob)),
      ];
    } else {
      options = combined
        .slice(0, TOP_ALTERNATIVES)
        .map(({ part, prob }) => makePartOption(part, category, prob));
      if (signals.isBald >= 0.35) {
        options.push(makeNullOption(category, 'No headwear (bald option)'));
      }
    }
    results.push({ ...options[0], options, currentIndex: 0 });
  }

  // 3. Torso (required)
  {
    const category = CATEGORY_ORDER[2];
    const ranked = mergeBucketScores({
      questionKeys: Object.keys(r2).filter((k) => k === 'torso' || k.startsWith('torso_')),
      answers: r2,
      lookup: partLookups.BAM_TORSO,
    }).sort((a, b) => b.prob - a.prob);

    const fallback = (catalog?.BAM_TORSO || []).slice(0, TOP_ALTERNATIVES).map((p) => ({ part: p, prob: 0 }));
    const chosen = (ranked.length > 0 ? ranked : fallback)
      .slice(0, TOP_ALTERNATIVES)
      .map(({ part, prob }) => makePartOption(part, category, prob));

    const options =
      chosen.length > 0 ? chosen : [makeNullOption(category, 'No torso parts available')];
    results.push({ ...options[0], options, currentIndex: 0 });
  }

  // 4. Legs (required; already pruned to adult legs when isChild < 0.5)
  {
    const category = CATEGORY_ORDER[3];
    const ranked = mergeBucketScores({
      questionKeys: Object.keys(r2).filter((k) => k === 'legs' || k.startsWith('legs_')),
      answers: r2,
      lookup: partLookups.BAM_LEG,
    }).sort((a, b) => b.prob - a.prob);

    const fallback = effectiveLegs.slice(0, TOP_ALTERNATIVES).map((p) => ({ part: p, prob: 0 }));
    const chosen = (ranked.length > 0 ? ranked : fallback)
      .slice(0, TOP_ALTERNATIVES)
      .map(({ part, prob }) => makePartOption(part, category, prob));

    const options =
      chosen.length > 0 ? chosen : [makeNullOption(category, 'No leg parts available')];
    results.push({ ...options[0], options, currentIndex: 0 });
  }

  // 5 & 6. Accessories 1 & 2 (optional; routed across 4 semantic buckets via Step 1 nouls)
  {
    const acc1Cat = CATEGORY_ORDER[4];
    const acc2Cat = CATEGORY_ORDER[5];
    const excludeKeys = new Set([NO_ACCESSORY_KEY]);

    const combinedAcc = [];
    const queriedAccKeys = [];

    for (const { name, weight } of selectedAccBuckets || []) {
      const qKeys = accQuestionMap[name] || [];
      queriedAccKeys.push(...qKeys);
      combinedAcc.push(
        ...mergeBucketScores({
          questionKeys: qKeys,
          answers: r2,
          lookup: partLookups.BAM_ACC,
          weight,
          excludeKeys,
        }),
      );
    }

    combinedAcc.sort((a, b) => b.prob - a.prob);

    // Check catch-all probability across queried accessory questions
    const minNoAccProb =
      queriedAccKeys.length > 0
        ? Math.min(
            ...queriedAccKeys.map(
              (k) => r2[k]?.probabilities?.[NO_ACCESSORY_KEY] ?? 0,
            ),
          )
        : 1;

    const includeAcc1 = combinedAcc.length > 0 && minNoAccProb < 0.7;

    let acc1Options;
    let primaryAcc1 = null;
    if (includeAcc1) {
      primaryAcc1 = combinedAcc[0].part;
      acc1Options = [
        ...combinedAcc
          .slice(0, TOP_ALTERNATIVES)
          .map(({ part, prob }) => makePartOption(part, acc1Cat, prob)),
        makeNullOption(acc1Cat, 'No accessory'),
      ];
    } else {
      acc1Options = [makeNullOption(acc1Cat, 'No strong accessory match in photo')];
    }
    results.push({ ...acc1Options[0], options: acc1Options, currentIndex: 0 });

    // Accessory 2: distinct from Accessory 1's primary pick
    const distinctForAcc2 = primaryAcc1
      ? combinedAcc.filter(
          ({ part }) =>
            part.id !== primaryAcc1.id &&
            (!primaryAcc1.designId || part.designId !== primaryAcc1.designId),
        )
      : [];

    const includeAcc2 =
      includeAcc1 &&
      distinctForAcc2.length > 0 &&
      signals.hasSecondAccessory >= 0.5 &&
      minNoAccProb < 0.55;

    let acc2Options;
    if (includeAcc2) {
      acc2Options = [
        ...distinctForAcc2
          .slice(0, TOP_ALTERNATIVES)
          .map(({ part, prob }) => makePartOption(part, acc2Cat, prob)),
        makeNullOption(acc2Cat, 'No second accessory'),
      ];
    } else {
      acc2Options = [makeNullOption(acc2Cat, 'No second accessory match in photo')];
    }
    results.push({ ...acc2Options[0], options: acc2Options, currentIndex: 0 });
  }

  return results;
}
