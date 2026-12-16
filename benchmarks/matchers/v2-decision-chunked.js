/**
 * Pure, zero-dependency, runtime-agnostic LEGO minifigure matching engine
 * powered by Google Gemini's Decisions API (`gemini-decision-2`).
 *
 * Intentionally has zero DOM, zero Node `fs`, and zero third-party imports so
 * the exact same module runs natively in:
 *   - Browser BYOK mode (via `src/matcher.js` + `@google/genai`)
 *   - Cloudflare Workers proxy mode (via `worker/index.js`)
 */

export const MATCHER_MODEL = 'gemini-decision-2';
export const IMAGE_RESOLUTION = 'medium';
export const DECISIONS_API_VERSION = 'v1beta';

// Decisions API allows 2..255 options per choice question; cap at 250 so we
// always have headroom for an optional catch-all option (e.g. `no_headwear`).
export const MAX_CHOICE_OPTIONS = 250;
export const RUNOFF_CANDIDATES_PER_CHUNK = 15;
export const TOP_ALTERNATIVES = 3;

export const IMG_URL = (id) =>
  `https://www.lego.com/cdn/mff/optimised/thumbnails/${id}_0.webp`;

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
  /\b(sword|gun|pistol|rifle|knife|dagger|spear|crossbow|axe|blaster|weapon|katana|saber|sabre|machete|bayonet|grenade|longbow|revolver|shotgun|musket|flintlock|lance|halberd|mace|trident|scimitar|cutlass|bazooka|harpoon|scabbard|war\s*hammer|warhammer)\b/i;

export function isShortLegPart(part) {
  return part?.isShort === true || /^MINI LEG\b/i.test(part?.name ?? '');
}

export function isWeaponAccessory(part) {
  const text = `${part?.name ?? ''} ${part?.description ?? ''}`;
  return WEAPON_PATTERN.test(text);
}

/**
 * Formats a catalog part's description for Decisions API `choice.criteria`.
 */
export function formatPartCriteria(part, catKey) {
  const hasRichDesc =
    typeof part?.description === 'string' &&
    part.description.trim().length > 0 &&
    part.description.trim() !== part.name;

  const baseDesc = hasRichDesc ? part.description.trim() : part.name;

  if (catKey === 'BAM_LEG' && isShortLegPart(part)) {
    return `[SHORT CHILD LEGS] ${baseDesc}`;
  }

  return baseDesc;
}

/**
 * Splits `items` into balanced chunks of at most `maxPerChunk` items using
 * round-robin striding so adjacent catalog themes/colors spread across chunks.
 */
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

function buildSharedInput(photoBase64, mimeType) {
  return [
    {
      type: 'image',
      data: photoBase64,
      mime_type: mimeType,
      resolution: IMAGE_RESOLUTION,
    },
    {
      type: 'text',
      text:
        'Reference photo of a person to recreate as a LEGO minifigure. ' +
        'Ignore real-life skin tone because LEGO minifigure heads are yellow. ' +
        'Focus on hair (color, style, length, or baldness/hat), facial expression and features ' +
        '(glasses, facial hair, eyebrows, makeup, perceived age/gender), upper-body clothing ' +
        '(dominant color tone and style), lower-body clothing (dominant color tone and style), ' +
        'and any visible props or accessories they are holding or wearing.',
    },
  ];
}

const CATEGORY_INSTRUCTIONS = {
  BAM_HEAD:
    'Which LEGO minifigure head best matches the person in the photo? Ignore real-life skin tone ' +
    '(LEGO heads are yellow). Match facial expression, glasses or sunglasses, facial hair ' +
    '(beard, mustache, stubble), eyebrows, eyelashes/makeup, freckles, and perceived age/gender.',
  BAM_HEADWEAR:
    'Which LEGO minifigure hairpiece or headwear best matches the person in the photo? ' +
    'Prioritize matching hair color, hair length (especially long vs short), hair style/texture, ' +
    'or a matching hat, cap, helmet, or hood if they are wearing one. Choose no_headwear if the ' +
    'person is bald with no hat or if no option in this group fits.',
  BAM_TORSO:
    'Which LEGO minifigure torso best matches what the person in the photo is wearing on their ' +
    'upper body? Prioritize matching the dominant color tone (avoid loud or mismatched colors ' +
    'such as bright pink for muted beige) and clothing style (t-shirt, hoodie, jacket, suit, ' +
    'dress, uniform). Avoid torsos with distinctive themed prints, armor, or logos unless they ' +
    'actually match the person.',
  BAM_LEG:
    'Which LEGO minifigure legs or skirt best match what the person in the photo is wearing on ' +
    'their lower body? Prioritize matching the dominant color tone and garment type (pants, jeans, ' +
    'shorts, skirt, dress). If legs are not visible, pick classic neutral pants that complement ' +
    'the outfit. Avoid [SHORT CHILD LEGS] unless the person is clearly a young child.',
  BAM_ACC:
    'Which LEGO minifigure accessory best matches a prop the person in the photo is visibly ' +
    'holding, wearing, or strongly associated with? Do NOT choose weapons (swords, guns, knives, ' +
    'spears, axes, blasters) unless the person is clearly holding a weapon. Choose no_accessory ' +
    'if none of these items strongly matches the photo.',
};

const SIGNAL_QUESTIONS = {
  is_bald: {
    type: 'noul',
    instructions:
      'Is the person in the photo completely bald or cleanly shaved with no visible hair and wearing no hat, cap, helmet, hood, or headwear?',
    criteria: {
      true_description: 'The person has no visible hair and is not wearing any hat or headwear.',
      false_description: 'The person has visible hair or is wearing a hat, cap, hood, headband, or other headwear.',
    },
  },
  is_child: {
    type: 'noul',
    instructions:
      'Is the person in the photo a young child (small child, roughly under 10 years old, who should use short LEGO child minifigure legs)?',
    criteria: {
      true_description: 'A young child who should use short LEGO minifigure legs.',
      false_description: 'An older child, teenager, or adult who should use standard full-length LEGO minifigure legs.',
    },
  },
  has_accessory: {
    type: 'noul',
    instructions:
      'Is the person in the photo visibly holding, wearing, or clearly associated with a recognizable prop or handheld accessory (such as a cup, bag, camera, book, phone, tool, instrument, flower, sports item, or pet)?',
    criteria: {
      true_description: 'A clear, visible prop or accessory is held by or strongly associated with the person.',
      false_description: 'The person is posing normally with no clear prop or accessory to include.',
    },
  },
  has_second_accessory: {
    type: 'noul',
    instructions:
      'Are there at least TWO distinct props or accessories clearly visible with or strongly associated with the person in the photo?',
    criteria: {
      true_description: 'Two or more distinct visible props or accessories are clearly present.',
      false_description: 'Zero or only one accessory is relevant for this photo.',
    },
  },
  has_weapon: {
    type: 'noul',
    instructions:
      'Is the person in the photo clearly holding, wearing, or posed with a weapon (such as a firearm, sword, knife, spear, axe, bow, or blaster)?',
    criteria: {
      true_description: 'The person is clearly holding or wearing a real, prop, or costume weapon.',
      false_description: 'No weapon is visible in the photo.',
    },
  },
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
  return {
    partId: part.id,
    designId: part.designId,
    partName: part.name,
    description,
    reason: description,
    price: part.price ?? null,
    imageUrl: IMG_URL(part.id),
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

/**
 * Matches a base64-encoded user photo against the LEGO parts catalog using
 * `gemini-decision-2` (`v1beta` Decisions API) at medium image resolution.
 *
 * Strategy:
 * - Round 1 (1 call): evaluates 5 binary (`noul`) attribute checks + all 5
 *   categories as `choice` questions against the shared medium-res photo.
 *   Categories with <= 250 parts (`BAM_HEAD`, `BAM_TORSO`, `BAM_LEG`) finish
 *   in a single pass; larger categories (`BAM_HEADWEAR`, `BAM_ACC`) are split
 *   into balanced chunks (each with a catch-all option).
 * - Round 2 (1 small runoff call, only if any category needed chunking):
 *   compares the top finalists from each chunk head-to-head in a single
 *   `choice` question so calibrated probabilities are directly comparable.
 *
 * @param {object} params
 * @param {object} params.ai - `@google/genai` `GoogleGenAI` client (`apiVersion: 'v1beta'`)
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
  const sharedInput = buildSharedInput(photoBase64, mimeType);
  const partLookups = {};
  const categoryChunks = {};
  const round1Questions = { ...SIGNAL_QUESTIONS };

  const categoryConfigs = [
    { catKey: 'BAM_HEAD', qPrefix: 'head', catchAll: null },
    {
      catKey: 'BAM_HEADWEAR',
      qPrefix: 'headwear',
      catchAll: {
        key: NO_HEADWEAR_KEY,
        description:
          'No headwear or hairpiece matches (the person is bald with no hat, or none of the options in this group fit).',
      },
    },
    { catKey: 'BAM_TORSO', qPrefix: 'torso', catchAll: null },
    { catKey: 'BAM_LEG', qPrefix: 'legs', catchAll: null },
    {
      catKey: 'BAM_ACC',
      qPrefix: 'accessory',
      catchAll: {
        key: NO_ACCESSORY_KEY,
        description:
          'No matching accessory in this group — the person is not holding or clearly associated with any item listed here.',
      },
    },
  ];

  for (const cfg of categoryConfigs) {
    const parts = catalog?.[cfg.catKey] || [];
    partLookups[cfg.catKey] = new Map(parts.map((p) => [String(p.id), p]));

    const maxPartsPerChunk = cfg.catchAll
      ? MAX_CHOICE_OPTIONS - 1
      : MAX_CHOICE_OPTIONS;
    const chunks = chunkBalanced(parts, maxPartsPerChunk);
    categoryChunks[cfg.catKey] = chunks;

    if (parts.length < 2) {
      // Choice questions require at least 2 options; single-part catalogs skip API call
      continue;
    }

    chunks.forEach((chunkParts, chunkIdx) => {
      const qKey = chunks.length === 1 ? cfg.qPrefix : `${cfg.qPrefix}_${chunkIdx}`;
      round1Questions[qKey] = {
        type: 'choice',
        instructions: CATEGORY_INSTRUCTIONS[cfg.catKey],
        criteria: buildCriteriaMap(chunkParts, cfg.catKey, cfg.catchAll),
      };
    });
  }

  onProgress(25, 'Evaluating all LEGO parts with Gemini Decision 2...');

  const round1Response = await ai.decisions.create({
    model: MATCHER_MODEL,
    input: sharedInput,
    questions: round1Questions,
  });
  assertNotBlocked(round1Response);

  const r1Answers = round1Response.answers || {};
  const signals = {
    isBald: r1Answers.is_bald?.type === 'noul' ? r1Answers.is_bald.noul : 0,
    isChild: r1Answers.is_child?.type === 'noul' ? r1Answers.is_child.noul : 0,
    hasAccessory:
      r1Answers.has_accessory?.type === 'noul' ? r1Answers.has_accessory.noul : 0,
    hasSecondAccessory:
      r1Answers.has_second_accessory?.type === 'noul'
        ? r1Answers.has_second_accessory.noul
        : 0,
    hasWeapon: r1Answers.has_weapon?.type === 'noul' ? r1Answers.has_weapon.noul : 0,
  };

  // Collect single-pass answers and prepare Round 2 runoff for chunked categories
  const finalChoiceAnswers = {};
  const round2Questions = {};

  for (const cfg of categoryConfigs) {
    const chunks = categoryChunks[cfg.catKey];
    if (chunks.length === 0) continue;

    if (chunks.length === 1) {
      if (chunks[0].length >= 2) {
        finalChoiceAnswers[cfg.catKey] = r1Answers[cfg.qPrefix];
      }
      continue;
    }

    // Gather top finalists from each chunk for head-to-head comparison
    const excludeKeys = new Set(cfg.catchAll ? [cfg.catchAll.key] : []);
    const perChunkLimit = Math.min(
      RUNOFF_CANDIDATES_PER_CHUNK,
      Math.max(3, Math.floor((MAX_CHOICE_OPTIONS - 1) / chunks.length)),
    );
    const finalistIds = new Set();

    chunks.forEach((_, chunkIdx) => {
      const qKey = `${cfg.qPrefix}_${chunkIdx}`;
      const answer = r1Answers[qKey];
      if (answer?.type !== 'choice') return;

      let ranked = rankProbabilities(answer.probabilities, excludeKeys);

      // Respect weapon rule before picking accessory finalists
      if (cfg.catKey === 'BAM_ACC' && signals.hasWeapon < 0.5) {
        const nonWeapons = ranked.filter(([id]) => {
          const part = partLookups.BAM_ACC.get(id);
          return part && !isWeaponAccessory(part);
        });
        if (nonWeapons.length > 0) ranked = nonWeapons;
      }

      for (const [id] of ranked.slice(0, perChunkLimit)) {
        finalistIds.add(id);
      }
    });

    const finalists = [...finalistIds]
      .map((id) => partLookups[cfg.catKey].get(id))
      .filter(Boolean);

    if (finalists.length >= 2) {
      round2Questions[cfg.qPrefix] = {
        type: 'choice',
        instructions: CATEGORY_INSTRUCTIONS[cfg.catKey],
        criteria: buildCriteriaMap(finalists, cfg.catKey, cfg.catchAll),
      };
    } else if (finalists.length === 1) {
      finalChoiceAnswers[cfg.catKey] = {
        type: 'choice',
        choice: String(finalists[0].id),
        confidence: 1,
        probabilities: { [String(finalists[0].id)]: 1 },
      };
    }
  }

  let round2Response = null;
  if (Object.keys(round2Questions).length > 0) {
    onProgress(65, 'Refining top hair & accessory matches...');
    round2Response = await ai.decisions.create({
      model: MATCHER_MODEL,
      input: sharedInput,
      questions: round2Questions,
    });
    assertNotBlocked(round2Response);

    const r2Answers = round2Response.answers || {};
    for (const cfg of categoryConfigs) {
      if (r2Answers[cfg.qPrefix]) {
        finalChoiceAnswers[cfg.catKey] = r2Answers[cfg.qPrefix];
      }
    }
  }

  onProgress(90, 'Assembling your minifigure...');

  const parts = buildFinalParts({
    catalog,
    partLookups,
    finalChoiceAnswers,
    signals,
  });

  const usage = sumUsage([round1Response.usage, round2Response?.usage]);

  onProgress(100, 'Done!');

  return {
    parts,
    personDescription: '',
    signals,
    usage,
  };
}

function buildFinalParts({ catalog, partLookups, finalChoiceAnswers, signals }) {
  const results = [];

  // Helper to resolve top ranked real parts for a category
  const getRankedParts = (catKey, { excludeKeys = new Set(), filterFn = null } = {}) => {
    const answer = finalChoiceAnswers[catKey];
    const lookup = partLookups[catKey] || new Map();
    const rawParts = catalog?.[catKey] || [];

    let ranked =
      answer?.type === 'choice'
        ? rankProbabilities(answer.probabilities, excludeKeys)
            .map(([id, prob]) => ({ part: lookup.get(id), prob }))
            .filter((entry) => Boolean(entry.part))
        : rawParts.map((part) => ({ part, prob: 0 }));

    if (filterFn) {
      const filtered = ranked.filter((entry) => filterFn(entry.part));
      if (filtered.length > 0) ranked = filtered;
    }

    return ranked;
  };

  // 1. Head (required)
  {
    const category = CATEGORY_ORDER[0];
    const ranked = getRankedParts('BAM_HEAD');
    const options = ranked
      .slice(0, TOP_ALTERNATIVES)
      .map(({ part, prob }) => makePartOption(part, category, prob));
    const finalOptions =
      options.length > 0
        ? options
        : [makeNullOption(category, 'No head parts available in catalog')];
    results.push({ ...finalOptions[0], options: finalOptions, currentIndex: 0 });
  }

  // 2. Headwear / Hair (optional when bald)
  {
    const category = CATEGORY_ORDER[1];
    const answer = finalChoiceAnswers.BAM_HEADWEAR;
    const noHeadwearProb = answer?.probabilities?.[NO_HEADWEAR_KEY] ?? 0;
    const ranked = getRankedParts('BAM_HEADWEAR', {
      excludeKeys: new Set([NO_HEADWEAR_KEY]),
    });

    const omitHeadwear =
      signals.isBald >= 0.7 ||
      (answer?.choice === NO_HEADWEAR_KEY &&
        noHeadwearProb >= 0.5 &&
        signals.isBald >= 0.4);

    let options;
    if (omitHeadwear || ranked.length === 0) {
      options = [
        makeNullOption(category, 'No headwear selected (bald / no hat detected)'),
        ...ranked
          .slice(0, TOP_ALTERNATIVES)
          .map(({ part, prob }) => makePartOption(part, category, prob)),
      ];
    } else {
      options = ranked
        .slice(0, TOP_ALTERNATIVES)
        .map(({ part, prob }) => makePartOption(part, category, prob));
      if (signals.isBald >= 0.45) {
        options.push(makeNullOption(category, 'No headwear (bald option)'));
      }
    }
    results.push({ ...options[0], options, currentIndex: 0 });
  }

  // 3. Torso (required)
  {
    const category = CATEGORY_ORDER[2];
    const ranked = getRankedParts('BAM_TORSO');
    const options = ranked
      .slice(0, TOP_ALTERNATIVES)
      .map(({ part, prob }) => makePartOption(part, category, prob));
    const finalOptions =
      options.length > 0
        ? options
        : [makeNullOption(category, 'No torso parts available in catalog')];
    results.push({ ...finalOptions[0], options: finalOptions, currentIndex: 0 });
  }

  // 4. Legs (required; avoid short child legs unless photo is a young child)
  {
    const category = CATEGORY_ORDER[3];
    const ranked = getRankedParts('BAM_LEG', {
      filterFn: signals.isChild < 0.5 ? (part) => !isShortLegPart(part) : null,
    });
    const options = ranked
      .slice(0, TOP_ALTERNATIVES)
      .map(({ part, prob }) => makePartOption(part, category, prob));
    const finalOptions =
      options.length > 0
        ? options
        : [makeNullOption(category, 'No leg parts available in catalog')];
    results.push({ ...finalOptions[0], options: finalOptions, currentIndex: 0 });
  }

  // 5 & 6. Accessories 1 & 2 (both optional; filter weapons unless detected)
  {
    const acc1Cat = CATEGORY_ORDER[4];
    const acc2Cat = CATEGORY_ORDER[5];
    const answer = finalChoiceAnswers.BAM_ACC;
    const noAccProb = answer?.probabilities?.[NO_ACCESSORY_KEY] ?? 0;

    const ranked = getRankedParts('BAM_ACC', {
      excludeKeys: new Set([NO_ACCESSORY_KEY]),
      filterFn: signals.hasWeapon < 0.5 ? (part) => !isWeaponAccessory(part) : null,
    });

    const includeAcc1 =
      ranked.length > 0 && signals.hasAccessory >= 0.4 && noAccProb < 0.65;

    let acc1Options;
    let primaryAcc1 = null;
    if (includeAcc1) {
      primaryAcc1 = ranked[0].part;
      acc1Options = [
        ...ranked
          .slice(0, TOP_ALTERNATIVES)
          .map(({ part, prob }) => makePartOption(part, acc1Cat, prob)),
        makeNullOption(acc1Cat, 'No accessory'),
      ];
    } else {
      acc1Options = [makeNullOption(acc1Cat, 'No strong accessory match in photo')];
    }
    results.push({ ...acc1Options[0], options: acc1Options, currentIndex: 0 });

    // Accessory 2: only include when a second distinct accessory is warranted
    const distinctForAcc2 = primaryAcc1
      ? ranked.filter(
          ({ part }) =>
            part.id !== primaryAcc1.id &&
            (!primaryAcc1.designId || part.designId !== primaryAcc1.designId),
        )
      : [];

    const includeAcc2 =
      includeAcc1 &&
      distinctForAcc2.length > 0 &&
      signals.hasSecondAccessory >= 0.5 &&
      noAccProb < 0.5;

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
