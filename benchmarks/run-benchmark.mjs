#!/usr/bin/env node
/**
 * 3-Way Local Benchmark Harness for Selfig
 *
 * Compares all three generations of Selfig's LEGO minifigure matcher on the
 * same set of full-height character photos in `benchmarks/images/`:
 *
 *   - v1 (Old):  `gemini-3.1-flash-lite` (2-call vision describe + JSON pick, verbose catalog)
 *   - v2 (Prev): `gemini-decision-2` (chunked + runoff, `medium` res, verbose catalog)
 *   - v3 (New):  `gemini-decision-2` (2-step `low`→`medium` semantic router, compact `tags`)
 *
 * Usage:
 *   GEMINI_API_KEY=your_key npm run benchmark
 *   node benchmarks/run-benchmark.mjs --dry-run
 *   GEMINI_API_KEY=your_key node benchmarks/run-benchmark.mjs --only=v2,v3 --filter=mario
 */

import { execFile } from 'node:child_process';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  CATEGORY_ORDER,
  IMG_URL,
  createDecisionsClient,
  matchMinifigWithDecisions as matchV3,
} from '../src/decision-engine.js';
import { matchMinifigWithDecisions as matchV2 } from './matchers/v2-decision-chunked.js';

const execFileAsync = promisify(execFile);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const CATALOG_PATH = path.join(ROOT_DIR, 'public/data/catalog-final.json');
const DEFAULT_IMAGES_DIR = path.join(__dirname, 'images');
const RESULTS_JSON_PATH = path.join(__dirname, 'results.json');
const REPORT_HTML_PATH = path.join(__dirname, 'report.html');

const V1_MODEL = 'gemini-3.1-flash-lite';
const V1_ENDPOINT = `https://generativelanguage.googleapis.com/v1beta/models/${V1_MODEL}:generateContent`;

// Standard Paid Tier pricing (USD per 1M tokens)
const PRICING = {
  v1: {
    label: 'v1 · Flash-Lite (Old)',
    model: V1_MODEL,
    inputPerMillion: 0.25,
    outputPerMillion: 1.5, // includes thinking tokens
  },
  v2: {
    label: 'v2 · Decision 2 Chunked (Prev)',
    model: 'gemini-decision-2',
    inputPerMillion: 0.1,
    outputPerMillion: 0.0,
  },
  v3: {
    label: 'v3 · Decision 2 Router (New)',
    model: 'gemini-decision-2',
    inputPerMillion: 0.1,
    outputPerMillion: 0.0,
  },
};

const SUPPORTED_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp']);

function parseArgs(argv) {
  const opts = {
    dryRun: false,
    only: ['v1', 'v2', 'v3'],
    imagesDir: DEFAULT_IMAGES_DIR,
    limit: Infinity,
    filter: '',
    delayMs: 300,
  };

  for (const arg of argv) {
    if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg.startsWith('--only=')) {
      opts.only = arg
        .slice('--only='.length)
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter((s) => s in PRICING);
    } else if (arg.startsWith('--images=')) {
      opts.imagesDir = path.resolve(arg.slice('--images='.length));
    } else if (arg.startsWith('--limit=')) {
      const n = Number.parseInt(arg.slice('--limit='.length), 10);
      if (Number.isFinite(n) && n > 0) opts.limit = n;
    } else if (arg.startsWith('--filter=')) {
      opts.filter = arg.slice('--filter='.length).trim().toLowerCase();
    } else if (arg.startsWith('--delay-ms=')) {
      const n = Number.parseInt(arg.slice('--delay-ms='.length), 10);
      if (Number.isFinite(n) && n >= 0) opts.delayMs = n;
    }
  }

  return opts;
}

function estimateTokens(str) {
  return Math.ceil((str?.length || 0) / 4);
}

function computeCostUsd(variant, inputTokens, outputTokens) {
  const rate = PRICING[variant];
  return (
    (inputTokens / 1_000_000) * rate.inputPerMillion +
    (outputTokens / 1_000_000) * rate.outputPerMillion
  );
}

function stripTagsFromCatalog(catalog) {
  const out = {};
  for (const [catKey, parts] of Object.entries(catalog)) {
    out[catKey] = parts.map(({ tags: _tags, ...rest }) => rest);
  }
  return out;
}

function guessMimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.webp') return 'image/webp';
  return 'image/jpeg';
}

/**
 * Resizes image to max 1024px longest edge JPEG q=75 (identical to browser
 * `fileToBase64`) using Python + Pillow when available; falls back to raw bytes.
 */
async function loadNormalizedImage(filePath) {
  try {
    const pyScript = `
import base64, io, json, sys
from PIL import Image, ImageOps
img = Image.open(sys.argv[1])
img = ImageOps.exif_transpose(img)
orig_w, orig_h = img.size
if img.mode in ("RGBA", "LA") or (img.mode == "P" and "transparency" in img.info):
    bg = Image.new("RGB", img.size, (255, 255, 255))
    rgba = img.convert("RGBA")
    bg.paste(rgba, mask=rgba.split()[3])
    img = bg
else:
    img = img.convert("RGB")
max_size = 1024
if max(img.size) > max_size:
    img.thumbnail((max_size, max_size), Image.Resampling.LANCZOS)
buf = io.BytesIO()
img.save(buf, format="JPEG", quality=75, optimize=True)
data = buf.getvalue()
print(json.dumps({
    "mimeType": "image/jpeg",
    "base64": base64.b64encode(data).decode("ascii"),
    "bytes": len(data),
    "width": img.size[0],
    "height": img.size[1],
    "origWidth": orig_w,
    "origHeight": orig_h,
}))
`;
    const { stdout } = await execFileAsync('python3', ['-c', pyScript, filePath], {
      maxBuffer: 20 * 1024 * 1024,
    });
    return JSON.parse(stdout);
  } catch {
    const raw = await readFile(filePath);
    return {
      mimeType: guessMimeType(filePath),
      base64: raw.toString('base64'),
      bytes: raw.length,
      width: null,
      height: null,
      origWidth: null,
      origHeight: null,
    };
  }
}

/**
 * Wraps `createDecisionsClient` so we record per-call latency, question count,
 * and per-call token usage for v2 and v3.
 */
function createInstrumentedDecisionsClient(apiKey) {
  const base = createDecisionsClient(apiKey);
  const calls = [];

  return {
    calls,
    decisions: {
      async create(requestBody) {
        const started = performance.now();
        const response = await base.decisions.create(requestBody);
        const latencyMs = Math.round(performance.now() - started);
        const questionKeys = Object.keys(requestBody?.questions || {});
        const totalOptions = Object.values(requestBody?.questions || {}).reduce(
          (sum, q) => sum + (q?.criteria ? Object.keys(q.criteria).length : 0),
          0,
        );
        calls.push({
          latencyMs,
          resolution:
            requestBody?.input?.find((c) => c.type === 'image')?.resolution ||
            'default',
          questionCount: questionKeys.length,
          optionCount: totalOptions,
          inputTokens: response?.usage?.total_input_tokens ?? 0,
          outputTokens: response?.usage?.total_output_tokens ?? 0,
        });
        return response;
      },
    },
  };
}

/**
 * Faithful Node replica of `benchmarks/matchers/v1-original-matcher.js`
 * (2 calls to `gemini-3.1-flash-lite` via REST `generateContent`).
 */
async function runV1({ apiKey, catalog, photoBase64, mimeType }) {
  const calls = [];

  async function callGenerateContent(payload, label) {
    const started = performance.now();
    const res = await fetch(V1_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      signal: AbortSignal.timeout(60_000),
      body: JSON.stringify(payload),
    });
    const latencyMs = Math.round(performance.now() - started);
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      throw new Error(
        data?.error?.message || `v1 generateContent failed (HTTP ${res.status})`,
      );
    }

    const meta = data?.usageMetadata || {};
    const inputTokens = meta.promptTokenCount ?? 0;
    const candidatesTokens = meta.candidatesTokenCount ?? 0;
    const thoughtsTokens = meta.thoughtsTokenCount ?? 0;
    const outputTokens = candidatesTokens + thoughtsTokens;

    calls.push({
      label,
      latencyMs,
      inputTokens,
      outputTokens,
      candidatesTokens,
      thoughtsTokens,
    });

    const text = (data?.candidates?.[0]?.content?.parts || [])
      .map((p) => p.text || '')
      .join('')
      .trim();

    return { text, inputTokens, outputTokens };
  }

  const startedTotal = performance.now();

  // Call 1: describePhoto (verbatim prompt from original src/matcher.js)
  const describePrompt = `Describe this person in detail for the purpose of creating a matching LEGO minifigure. Ignore skin tone as the only color available is yellow anyway. Focus on:
1. Hair: color, style, length (or bald/hat)
2. Face: perceived age and gender, expression, glasses, facial hair, any distinctive features
3. Torso: what they're wearing. Describe the dominant color (provide the hex code for the color), then the style and details.
4. Legs: what they're wearing. Describe the dominant color (provide the hex code for the color), then the style and details.
5. Accessories: anything they're holding or wearing (jewelry, backpack, etc.)

Be detailed and factual. This description will be used to select LEGO minifigure parts.`;

  const step1 = await callGenerateContent(
    {
      contents: [
        {
          role: 'user',
          parts: [
            { text: describePrompt },
            { inline_data: { mime_type: mimeType, data: photoBase64 } },
          ],
        },
      ],
    },
    'describePhoto',
  );
  const personDescription = step1.text;

  // Call 2: matchAllCategories (verbatim prompt + responseSchema from original src/matcher.js)
  const categoryLabels = {
    BAM_HEAD: 'HEAD (face)',
    BAM_HEADWEAR: 'HEADWEAR / HAIR',
    BAM_TORSO: 'TORSO (upper body / outfit)',
    BAM_LEG: 'LEGS (lower body)',
    BAM_ACC: 'ACCESSORIES',
  };

  const sections = [];
  for (const [catKey, label] of Object.entries(categoryLabels)) {
    const parts = catalog[catKey];
    if (!parts || parts.length === 0) continue;
    const list = parts
      .map((p) => {
        const desc = p.description ? `${p.name} - ${p.description}` : p.name;
        return `  [${p.id}] ${desc}`;
      })
      .join('\n');
    sections.push(`── ${label} ──\n${list}`);
  }

  const matchPrompt = `You are helping create a LEGO minifigure that looks like a real person.

PERSON DESCRIPTION:
${personDescription}

AVAILABLE PARTS BY CATEGORY:
${sections.join('\n\n')}

Select 1 to 3 best matching parts for each body category (head, headwear, torso, legs) and UP TO TWO accessories (with 0 to 3 alternatives each) that suit this person. Order your selections from best match to 3rd best. Consider expression, hair color/style, outfit, personality, etc.

CRITICAL RULES:
1. Accessories are OPTIONAL. We should not force any accessories if there is no strong match with the reference.
2. Do not include any weapon accessory (including firearms, knives, swords, spears, bows, etc) UNLESS the reference clearly mentions the person is holding a weapon.
3. If the reference describes a bald person, it is ok to omit the headwear (wig/hat). Genrally try to match hair length especially when the reference has long hair.
4. Respect the color tone for legs and torso. For example, absolutely avoid bright pink elements when the reference is a muted beige.
5. For legs, avoid "MINI LEG" type parts unless the reference describes a child.
6. For torso, avoid torso parts with distinctive details unless it is matching the reference.

If you choose to omit an optional part (headwear or accessories), return an empty array or an array containing null for its "partIds".`;

  const partSchema = {
    type: 'OBJECT',
    properties: {
      partIds: {
        type: 'ARRAY',
        items: { type: 'STRING', nullable: true },
        nullable: true,
      },
      reason: { type: 'STRING' },
    },
    required: ['reason'],
  };

  const responseSchema = {
    type: 'OBJECT',
    properties: {
      head: partSchema,
      headwear: partSchema,
      torso: partSchema,
      legs: partSchema,
      accessory1: partSchema,
      accessory2: partSchema,
    },
    required: ['head', 'headwear', 'torso', 'legs', 'accessory1', 'accessory2'],
  };

  const step2 = await callGenerateContent(
    {
      contents: [{ role: 'user', parts: [{ text: matchPrompt }] }],
      generationConfig: {
        responseMimeType: 'application/json',
        responseSchema,
      },
    },
    'matchAllCategories',
  );

  const latencyMs = Math.round(performance.now() - startedTotal);

  let parsed = null;
  let parseError = null;
  let invalidIds = 0;

  try {
    const cleaned = step2.text
      .replace(/```json\s*/g, '')
      .replace(/```\s*/g, '')
      .trim();
    try {
      parsed = JSON.parse(cleaned);
    } catch {
      const m = cleaned.match(/\{[\s\S]*\}/);
      if (!m) throw new Error('No JSON object found');
      parsed = JSON.parse(m[0]);
    }
  } catch (err) {
    parseError = err.message;
  }

  const keyMap = [
    { responseKey: 'head', catKey: 'BAM_HEAD', catIndex: 0 },
    { responseKey: 'headwear', catKey: 'BAM_HEADWEAR', catIndex: 1 },
    { responseKey: 'torso', catKey: 'BAM_TORSO', catIndex: 2 },
    { responseKey: 'legs', catKey: 'BAM_LEG', catIndex: 3 },
    { responseKey: 'accessory1', catKey: 'BAM_ACC', catIndex: 4 },
    { responseKey: 'accessory2', catKey: 'BAM_ACC', catIndex: 5 },
  ];

  const parts = keyMap.map(({ responseKey, catKey, catIndex }) => {
    const category = CATEGORY_ORDER[catIndex];
    const pick = parsed?.[responseKey];
    const catParts = catalog[catKey] || [];
    const nullOption = {
      partId: null,
      partName: 'None',
      description: 'No part selected',
      reason: pick?.reason || 'Intentionally omitted',
      price: null,
      imageUrl: null,
      category,
    };

    let options = [];
    if (pick?.partIds && Array.isArray(pick.partIds)) {
      for (const id of pick.partIds) {
        if (id === null || id === 'null') {
          options.push(nullOption);
          continue;
        }
        const part = catParts.find((p) => String(p.id) === String(id));
        if (part) {
          options.push({
            partId: part.id,
            designId: part.designId,
            partName: part.name,
            description: part.description || part.name,
            reason: pick.reason || 'Best match',
            price: part.price ?? null,
            imageUrl: IMG_URL(part.id),
            category,
          });
        } else {
          invalidIds++;
        }
      }
    }

    if (options.length === 0) {
      if (catKey === 'BAM_ACC' || catKey === 'BAM_HEADWEAR') {
        options = [{ ...nullOption }];
      } else {
        const fb = catParts[0];
        options = fb
          ? [
              {
                partId: fb.id,
                designId: fb.designId,
                partName: fb.name,
                description: fb.description || fb.name,
                reason: 'Fallback (invalid ID or parse failure)',
                price: fb.price ?? null,
                imageUrl: IMG_URL(fb.id),
                category,
              },
            ]
          : [nullOption];
      }
    }

    return { ...options[0], options, currentIndex: 0 };
  });

  const inputTokens = step1.inputTokens + step2.inputTokens;
  const outputTokens = step1.outputTokens + step2.outputTokens;

  return {
    variant: 'v1',
    latencyMs,
    inputTokens,
    outputTokens,
    costUsd: computeCostUsd('v1', inputTokens, outputTokens),
    calls,
    parts,
    personDescription,
    diagnostics: { invalidIds, parseError },
  };
}

async function runDecisionVariant({
  variant,
  matcherFn,
  apiKey,
  catalog,
  photoBase64,
  mimeType,
}) {
  const client = createInstrumentedDecisionsClient(apiKey);
  const started = performance.now();
  const result = await matcherFn({
    ai: client,
    catalog,
    photoBase64,
    mimeType,
  });
  const latencyMs = Math.round(performance.now() - started);

  const inputTokens =
    result.usage?.total_input_tokens ||
    client.calls.reduce((s, c) => s + c.inputTokens, 0);
  const outputTokens =
    result.usage?.total_output_tokens ||
    client.calls.reduce((s, c) => s + c.outputTokens, 0);

  return {
    variant,
    latencyMs,
    inputTokens,
    outputTokens,
    costUsd: computeCostUsd(variant, inputTokens, outputTokens),
    calls: client.calls,
    parts: result.parts,
    signals: result.signals,
  };
}

function summarizeVariant(rows, variant) {
  const valid = rows
    .map((r) => r.runs[variant])
    .filter((run) => run && !run.error);
  if (valid.length === 0) return null;

  const avg = (fn) => valid.reduce((s, x) => s + fn(x), 0) / valid.length;
  const avgLatencyMs = Math.round(avg((x) => x.latencyMs));
  const avgInputTokens = Math.round(avg((x) => x.inputTokens));
  const avgOutputTokens = Math.round(avg((x) => x.outputTokens));
  const avgCostUsd = avg((x) => x.costUsd);
  const totalCostUsd = valid.reduce((s, x) => s + x.costUsd, 0);

  return {
    variant,
    label: PRICING[variant].label,
    model: PRICING[variant].model,
    count: valid.length,
    avgLatencyMs,
    avgInputTokens,
    avgOutputTokens,
    avgCostUsd,
    totalCostUsd,
    photosPerDollar: avgCostUsd > 0 ? Math.floor(1 / avgCostUsd) : Infinity,
  };
}

function formatUsd(n) {
  if (!Number.isFinite(n)) return 'N/A';
  return `$${n.toFixed(5)}`;
}

function formatMs(ms) {
  return `${(ms / 1000).toFixed(2)}s`;
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderHtmlReport({ generatedAt, catalogStats, summaries, rows, variants }) {
  const maxLatency = Math.max(
    1,
    ...variants.map((v) => summaries[v]?.avgLatencyMs || 0),
  );
  const maxCost = Math.max(
    1e-9,
    ...variants.map((v) => summaries[v]?.avgCostUsd || 0),
  );
  const maxTokens = Math.max(
    1,
    ...variants.map((v) => (summaries[v]?.avgInputTokens || 0) + (summaries[v]?.avgOutputTokens || 0)),
  );

  const summaryCards = variants
    .map((v) => {
      const s = summaries[v];
      if (!s) return '';
      const v1 = summaries.v1;
      const v2 = summaries.v2;
      const badges = [];
      if (v !== 'v1' && v1 && v1.avgCostUsd > 0) {
        const pct = Math.round((1 - s.avgCostUsd / v1.avgCostUsd) * 100);
        const speed = (v1.avgLatencyMs / Math.max(1, s.avgLatencyMs)).toFixed(1);
        badges.push(`${pct}% cheaper vs v1`);
        badges.push(`${speed}× faster vs v1`);
      }
      if (v === 'v3' && v2 && v2.avgCostUsd > 0) {
        const pct = Math.round((1 - s.avgCostUsd / v2.avgCostUsd) * 100);
        badges.push(`${pct}% cheaper vs v2`);
      }

      return `
      <div class="kpi-card variant-${v}">
        <div class="kpi-header">
          <span class="pill pill-${v}">${escapeHtml(v.toUpperCase())}</span>
          <h3>${escapeHtml(s.label)}</h3>
        </div>
        <div class="kpi-grid">
          <div><div class="metric-label">Avg Latency</div><div class="metric-val">${formatMs(s.avgLatencyMs)}</div></div>
          <div><div class="metric-label">Avg Cost / Photo</div><div class="metric-val">${formatUsd(s.avgCostUsd)}</div></div>
          <div><div class="metric-label">Avg Input Tokens</div><div class="metric-val">${s.avgInputTokens.toLocaleString()}</div></div>
          <div><div class="metric-label">Avg Output Tokens</div><div class="metric-val">${s.avgOutputTokens.toLocaleString()}</div></div>
          <div><div class="metric-label">Photos / $1</div><div class="metric-val">${s.photosPerDollar.toLocaleString()}</div></div>
          <div><div class="metric-label">Total Batch Cost</div><div class="metric-val">${formatUsd(s.totalCostUsd)}</div></div>
        </div>
        <div class="bars">
          <div class="bar-row"><span>Latency</span><div class="bar-track"><div class="bar-fill fill-${v}" style="width:${Math.round((s.avgLatencyMs / maxLatency) * 100)}%"></div></div></div>
          <div class="bar-row"><span>Tokens</span><div class="bar-track"><div class="bar-fill fill-${v}" style="width:${Math.round(((s.avgInputTokens + s.avgOutputTokens) / maxTokens) * 100)}%"></div></div></div>
          <div class="bar-row"><span>Cost</span><div class="bar-track"><div class="bar-fill fill-${v}" style="width:${Math.round((s.avgCostUsd / maxCost) * 100)}%"></div></div></div>
        </div>
        ${badges.length ? `<div class="badges">${badges.map((b) => `<span class="badge">${escapeHtml(b)}</span>`).join('')}</div>` : ''}
      </div>`;
    })
    .join('\n');

  const characterCards = rows
    .map((row) => {
      const cols = variants
        .map((v) => {
          const run = row.runs[v];
          if (!run) return '';
          if (run.error) {
            return `<div class="run-col variant-${v}"><div class="run-head"><span class="pill pill-${v}">${v.toUpperCase()}</span><strong>Error</strong></div><p class="err">${escapeHtml(run.error)}</p></div>`;
          }

          // Reorder visually: Headwear, Head, Torso, Legs, Acc 1, Acc 2
          const displayOrder = [1, 0, 2, 3, 4, 5];
          const slotsHtml = displayOrder
            .map((idx) => {
              const slot = run.parts[idx];
              if (!slot) return '';
              const probStr =
                typeof slot.probability === 'number' && slot.probability > 0
                  ? ` · ${Math.round(slot.probability * 100)}%`
                  : '';
              const alts = (slot.options || [])
                .slice(1, 3)
                .filter((o) => o?.partId)
                .map(
                  (o) =>
                    `<img class="alt-thumb" src="${escapeHtml(o.imageUrl)}" title="${escapeHtml(`${o.partId}: ${o.description}`)}" loading="lazy" />`,
                )
                .join('');

              return `
              <div class="slot ${slot.partId ? '' : 'slot-empty'}">
                <div class="slot-thumb">
                  ${slot.imageUrl ? `<img src="${escapeHtml(slot.imageUrl)}" alt="${escapeHtml(slot.partName)}" loading="lazy" />` : `<span class="none-dot">—</span>`}
                </div>
                <div class="slot-info">
                  <div class="slot-cat">${escapeHtml(slot.category?.emoji || '')} ${escapeHtml(slot.category?.label || '')}${probStr}</div>
                  <div class="slot-id">${slot.partId ? `#${escapeHtml(slot.partId)}` : 'None'}</div>
                  <div class="slot-desc">${escapeHtml(slot.description || slot.reason || '')}</div>
                  ${alts ? `<div class="alt-row"><span class="alt-lbl">Alts:</span>${alts}</div>` : ''}
                </div>
              </div>`;
            })
            .join('');

          const signalsHtml = run.signals
            ? `<div class="signals">
                ${run.signals.headwearBucket ? `<span>bucket: <b>${escapeHtml(run.signals.headwearBucket)}</b></span>` : ''}
                <span>bald: <b>${Math.round((run.signals.isBald ?? 0) * 100)}%</b></span>
                <span>child: <b>${Math.round((run.signals.isChild ?? 0) * 100)}%</b></span>
                <span>acc: <b>${Math.round((run.signals.hasAccessory ?? 0) * 100)}%</b></span>
                <span>wpn: <b>${Math.round((run.signals.hasWeapon ?? 0) * 100)}%</b></span>
              </div>`
            : '';

          const callBreakdown = (run.calls || [])
            .map(
              (c, i) =>
                `#${i + 1} ${c.label || c.resolution || ''}: ${formatMs(c.latencyMs)} (${c.inputTokens.toLocaleString()} in${c.outputTokens ? ` / ${c.outputTokens.toLocaleString()} out` : ''})`,
            )
            .join(' → ');

          return `
          <div class="run-col variant-${v}">
            <div class="run-head">
              <span class="pill pill-${v}">${escapeHtml(v.toUpperCase())}</span>
              <span class="run-stats">${formatMs(run.latencyMs)} · ${run.inputTokens.toLocaleString()} in${run.outputTokens ? ` / ${run.outputTokens.toLocaleString()} out` : ''} · <b>${formatUsd(run.costUsd)}</b></span>
            </div>
            <div class="call-line">${escapeHtml(callBreakdown)}</div>
            ${signalsHtml}
            <div class="slots">${slotsHtml}</div>
          </div>`;
        })
        .join('\n');

      return `
      <section class="char-card">
        <div class="char-header">
          <h2>${escapeHtml(row.name)}</h2>
          <span class="meta">${escapeHtml(row.file)}${row.dimensions ? ` · ${row.dimensions}` : ''} · ${(row.bytes / 1024).toFixed(1)} KB JPEG</span>
        </div>
        <div class="char-body">
          <div class="ref-col">
            <img class="ref-img" src="data:${escapeHtml(row.mimeType)};base64,${row.previewBase64}" alt="${escapeHtml(row.name)}" />
          </div>
          <div class="runs-grid cols-${variants.length}">${cols}</div>
        </div>
      </section>`;
    })
    .join('\n');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Selfig 3-Way Matcher Benchmark</title>
<style>
  :root { --bg:#0d1117; --card:#161b22; --card2:#1c232e; --border:#2b3442; --text:#e6edf3; --muted:#8b949e; --v1:#f97316; --v2:#38bdf8; --v3:#22c55e; }
  * { box-sizing:border-box; }
  body { margin:0; padding:28px; font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif; background:var(--bg); color:var(--text); }
  header { max-width:1520px; margin:0 auto 24px; display:flex; justify-content:space-between; align-items:flex-end; flex-wrap:wrap; gap:12px; border-bottom:1px solid var(--border); padding-bottom:16px; }
  h1 { margin:0; font-size:26px; }
  .sub { color:var(--muted); font-size:13px; margin-top:4px; }
  .kpi-row { max-width:1520px; margin:0 auto 28px; display:grid; grid-template-columns:repeat(auto-fit,minmax(320px,1fr)); gap:16px; }
  .kpi-card { background:var(--card); border:1px solid var(--border); border-radius:14px; padding:18px; }
  .kpi-header { display:flex; align-items:center; gap:10px; margin-bottom:14px; }
  .kpi-header h3 { margin:0; font-size:15px; }
  .pill { font-size:11px; font-weight:700; padding:3px 8px; border-radius:999px; letter-spacing:.04em; color:#091017; }
  .pill-v1 { background:var(--v1); } .pill-v2 { background:var(--v2); } .pill-v3 { background:var(--v3); }
  .kpi-grid { display:grid; grid-template-columns:repeat(3,1fr); gap:10px; margin-bottom:14px; }
  .metric-label { font-size:11px; color:var(--muted); }
  .metric-val { font-size:16px; font-weight:700; margin-top:2px; }
  .bars { display:flex; flex-direction:column; gap:6px; margin-bottom:10px; }
  .bar-row { display:grid; grid-template-columns:56px 1fr; align-items:center; gap:8px; font-size:11px; color:var(--muted); }
  .bar-track { height:7px; background:#0b0f14; border-radius:99px; overflow:hidden; }
  .bar-fill { height:100%; border-radius:99px; }
  .fill-v1 { background:var(--v1); } .fill-v2 { background:var(--v2); } .fill-v3 { background:var(--v3); }
  .badges { display:flex; flex-wrap:wrap; gap:6px; margin-top:10px; }
  .badge { font-size:11px; background:#1f2a37; color:#c9f7d6; border:1px solid #2b4437; border-radius:999px; padding:2px 9px; }
  .char-card { max-width:1520px; margin:0 auto 24px; background:var(--card); border:1px solid var(--border); border-radius:16px; padding:18px; }
  .char-header { display:flex; justify-content:space-between; align-items:baseline; margin-bottom:14px; gap:12px; flex-wrap:wrap; }
  .char-header h2 { margin:0; font-size:19px; text-transform:capitalize; }
  .meta { color:var(--muted); font-size:12px; }
  .char-body { display:grid; grid-template-columns:200px 1fr; gap:16px; align-items:start; }
  @media (max-width:1050px) { .char-body { grid-template-columns:1fr; } }
  .ref-img { width:100%; max-height:360px; object-fit:contain; background:#0a0e14; border-radius:10px; border:1px solid var(--border); }
  .runs-grid { display:grid; gap:12px; }
  .cols-3 { grid-template-columns:repeat(3,minmax(0,1fr)); }
  .cols-2 { grid-template-columns:repeat(2,minmax(0,1fr)); }
  .cols-1 { grid-template-columns:1fr; }
  @media (max-width:1200px) { .cols-3 { grid-template-columns:1fr; } }
  .run-col { background:var(--card2); border:1px solid var(--border); border-radius:12px; padding:12px; }
  .run-head { display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; margin-bottom:6px; }
  .run-stats { font-size:12px; color:#c9d1d9; }
  .call-line { font-size:11px; color:var(--muted); margin-bottom:8px; word-break:break-word; }
  .signals { display:flex; flex-wrap:wrap; gap:8px; font-size:11px; color:var(--muted); background:#11161f; padding:6px 8px; border-radius:8px; margin-bottom:8px; }
  .signals b { color:var(--text); }
  .slots { display:flex; flex-direction:column; gap:7px; }
  .slot { display:grid; grid-template-columns:52px 1fr; gap:9px; align-items:center; background:#121821; border:1px solid #242d3b; border-radius:9px; padding:6px 8px; }
  .slot-empty { opacity:.55; }
  .slot-thumb { width:52px; height:52px; display:flex; align-items:center; justify-content:center; background:#ffffff; border-radius:7px; overflow:hidden; }
  .slot-thumb img { width:48px; height:48px; object-fit:contain; }
  .none-dot { color:#64748b; font-weight:700; }
  .slot-cat { font-size:11px; color:var(--muted); }
  .slot-id { font-size:12px; font-weight:700; color:#e6edf3; }
  .slot-desc { font-size:11px; color:#b6c2cf; line-height:1.3; display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; }
  .alt-row { display:flex; align-items:center; gap:5px; margin-top:4px; }
  .alt-lbl { font-size:10px; color:var(--muted); }
  .alt-thumb { width:24px; height:24px; background:#fff; border-radius:4px; object-fit:contain; padding:1px; }
  .err { color:#f87171; font-size:12px; }
</style>
</head>
<body>
  <header>
    <div>
      <h1>🧱 Selfig 3-Way Matcher Benchmark</h1>
      <div class="sub">Generated ${escapeHtml(generatedAt)} · ${rows.length} character image(s) · ${catalogStats.totalParts.toLocaleString()} catalog parts</div>
    </div>
    <div class="sub">Pricing: v1 ($0.25 in / $1.50 out per 1M) · v2 &amp; v3 ($0.10 in / $0 out per 1M)</div>
  </header>
  <section class="kpi-row">${summaryCards}</section>
  ${characterCards}
</body>
</html>`;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const apiKey = process.env.GEMINI_API_KEY?.trim() || '';

  const rawCatalogJson = JSON.parse(await readFile(CATALOG_PATH, 'utf8'));
  const compactCatalog = rawCatalogJson.catalog;
  const verboseCatalog = stripTagsFromCatalog(compactCatalog);

  const catalogStats = {
    totalParts: Object.values(compactCatalog).reduce((s, a) => s + a.length, 0),
    verboseChars: Object.values(verboseCatalog)
      .flat()
      .reduce((s, p) => s + (p.description || p.name).length, 0),
    compactChars: Object.values(compactCatalog)
      .flat()
      .reduce((s, p) => s + (p.tags || p.description || p.name).length, 0),
  };

  let files = [];
  try {
    const entries = await readdir(opts.imagesDir);
    files = entries
      .filter((f) => SUPPORTED_EXTS.has(path.extname(f).toLowerCase()))
      .filter((f) => !opts.filter || f.toLowerCase().includes(opts.filter))
      .sort()
      .slice(0, opts.limit);
  } catch {
    files = [];
  }

  console.log('\n🧱 Selfig 3-Way Benchmark');
  console.log(`   Catalog: ${catalogStats.totalParts} parts (verbose ~${estimateTokens('x'.repeat(catalogStats.verboseChars)).toLocaleString()} tok → compact ~${estimateTokens('x'.repeat(catalogStats.compactChars)).toLocaleString()} tok)`);
  console.log(`   Variants: ${opts.only.join(', ')}`);
  console.log(`   Images dir: ${path.relative(ROOT_DIR, opts.imagesDir) || opts.imagesDir} (${files.length} image(s) found)\n`);

  if (opts.dryRun) {
    console.log('✅ Dry-run OK: imports, catalog, and CLI flags verified.');
    if (files.length === 0) {
      console.log('   Drop character images (.jpg/.png/.webp) into benchmarks/images/ and run:');
      console.log('   GEMINI_API_KEY=your_key npm run benchmark\n');
    } else {
      console.log(`   Ready to benchmark: ${files.join(', ')}\n`);
    }
    return;
  }

  if (!apiKey) {
    console.error('❌ GEMINI_API_KEY is not set.');
    console.error('   Run: GEMINI_API_KEY=your_key npm run benchmark\n');
    process.exitCode = 1;
    return;
  }

  if (files.length === 0) {
    console.error(`❌ No images found in ${opts.imagesDir}`);
    console.error('   Add full-height character images (.jpg, .png, .webp) such as:');
    console.error('   mario.jpg, link.png, peach.png, aloy.jpg, lara-croft.jpg, chun-li.png, blanka.png, alan-wake.jpg, nathan-drake.jpg\n');
    process.exitCode = 1;
    return;
  }

  const rows = [];

  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    const fullPath = path.join(opts.imagesDir, file);
    const name = path.basename(file, path.extname(file)).replace(/[-_]+/g, ' ');
    const img = await loadNormalizedImage(fullPath);

    console.log(
      `[${i + 1}/${files.length}] ${name} (${file}, ${(img.bytes / 1024).toFixed(1)} KB${img.width ? `, ${img.width}x${img.height}` : ''})`,
    );

    const row = {
      name,
      file,
      mimeType: img.mimeType,
      bytes: img.bytes,
      dimensions: img.width ? `${img.width}×${img.height}` : null,
      previewBase64: img.base64,
      runs: {},
    };

    for (const variant of opts.only) {
      try {
        let run;
        if (variant === 'v1') {
          run = await runV1({
            apiKey,
            catalog: verboseCatalog,
            photoBase64: img.base64,
            mimeType: img.mimeType,
          });
        } else if (variant === 'v2') {
          run = await runDecisionVariant({
            variant: 'v2',
            matcherFn: matchV2,
            apiKey,
            catalog: verboseCatalog,
            photoBase64: img.base64,
            mimeType: img.mimeType,
          });
        } else {
          run = await runDecisionVariant({
            variant: 'v3',
            matcherFn: matchV3,
            apiKey,
            catalog: compactCatalog,
            photoBase64: img.base64,
            mimeType: img.mimeType,
          });
        }
        row.runs[variant] = run;
        const picksSummary = run.parts
          .slice(0, 4)
          .map((p) => p.partId || 'none')
          .join('/');
        console.log(
          `    ${variant}: ${formatMs(run.latencyMs).padStart(6)} | ${String(run.inputTokens).padStart(6)} in | ${String(run.outputTokens).padStart(5)} out | ${formatUsd(run.costUsd)} | picks=${picksSummary}`,
        );
      } catch (err) {
        row.runs[variant] = { variant, error: err.message };
        console.error(`    ${variant}: ERROR — ${err.message}`);
      }

      if (opts.delayMs > 0) {
        await new Promise((r) => setTimeout(r, opts.delayMs));
      }
    }

    rows.push(row);
  }

  const summaries = {};
  for (const v of opts.only) {
    summaries[v] = summarizeVariant(rows, v);
  }

  // Console aggregate table
  console.log('\n═══════════════════════════════════════════════════════════════════════════════');
  console.log('SUMMARY AVERAGES ACROSS', rows.length, 'IMAGE(S)');
  console.log('═══════════════════════════════════════════════════════════════════════════════');
  console.log(
    'Variant'.padEnd(32),
    'Latency'.padStart(8),
    'In Tok'.padStart(9),
    'Out Tok'.padStart(8),
    'Cost/Img'.padStart(11),
    'Img/$1'.padStart(9),
  );
  for (const v of opts.only) {
    const s = summaries[v];
    if (!s) continue;
    console.log(
      s.label.padEnd(32),
      formatMs(s.avgLatencyMs).padStart(8),
      s.avgInputTokens.toLocaleString().padStart(9),
      s.avgOutputTokens.toLocaleString().padStart(8),
      formatUsd(s.avgCostUsd).padStart(11),
      s.photosPerDollar.toLocaleString().padStart(9),
    );
  }

  if (summaries.v1 && summaries.v3) {
    const costDrop = ((1 - summaries.v3.avgCostUsd / summaries.v1.avgCostUsd) * 100).toFixed(1);
    const speedup = (summaries.v1.avgLatencyMs / Math.max(1, summaries.v3.avgLatencyMs)).toFixed(2);
    console.log(`\n→ v3 vs v1: ${costDrop}% cheaper, ${speedup}× faster`);
  }
  if (summaries.v2 && summaries.v3) {
    const costDrop = ((1 - summaries.v3.avgCostUsd / summaries.v2.avgCostUsd) * 100).toFixed(1);
    const tokDrop = ((1 - summaries.v3.avgInputTokens / summaries.v2.avgInputTokens) * 100).toFixed(1);
    console.log(`→ v3 vs v2: ${costDrop}% cheaper (${tokDrop}% fewer input tokens)`);
  }

  const generatedAt = new Date().toISOString();

  // Save results.json (omit inline base64 previews to keep JSON lean)
  const jsonPayload = {
    generatedAt,
    catalogStats,
    pricing: PRICING,
    summaries,
    rows: rows.map(({ previewBase64: _b64, ...rest }) => rest),
  };
  await writeFile(RESULTS_JSON_PATH, JSON.stringify(jsonPayload, null, 2));

  // Save self-contained HTML visual comparison report
  const html = renderHtmlReport({
    generatedAt,
    catalogStats,
    summaries,
    rows,
    variants: opts.only,
  });
  await writeFile(REPORT_HTML_PATH, html);

  console.log(`\n📄 JSON saved:   ${path.relative(ROOT_DIR, RESULTS_JSON_PATH)}`);
  console.log(`🌐 Visual HTML:  ${path.relative(ROOT_DIR, REPORT_HTML_PATH)}\n`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
