# 🧱 Selfig

**Turn yourself into a LEGO minifigure with AI.**

Upload a photo or take a selfie — Selfig uses Google Gemini (`gemini-decision-2`) to analyze your appearance and match you to the closest combination of LEGO [Build a Minifigure](https://www.lego.com/pick-and-build/create-a-minifigure) parts.

Try it live: https://t0mg.github.io/selfig/ (you'll need your own [Google Gemini API key](https://aistudio.google.com/app/apikey))

## ✨ Features

- **Photo upload** or **webcam selfie** capture
- **AI-powered matching** via Gemini Decision 2 (`gemini-decision-2`) using a 2-step `low`→`medium` semantic router, compact part `tags`, and calibrated probability ranking (zero output tokens, zero runtime npm dependencies)
- **Real LEGO Build a Minifigure parts** across 5 categories (head, headwear/hair, torso, legs, accessories) with up to 3 swappable alternatives per slot
- **Parts list** with one-click copy for easy reference
- **Rich AI descriptions** for each part (pre-generated via Gemini Vision)
- **Direct link** to the LEGO minifigure builder

## 🚀 Getting Started

### Prerequisites

- [Node.js](https://nodejs.org/) 22 LTS (`>=22.12.0`, pinned in `.nvmrc`)
- A [Google Gemini API key](https://aistudio.google.com/app/apikey)

### Install & Run

```bash
git clone https://github.com/t0mg/selfig.git
cd selfig
npm install
npm run dev
```

Open [http://localhost:3000](http://localhost:3000), enter your Gemini API key, and upload a photo!

## 🔧 How It Works

### 1. Catalog Scraping

The `scripts/fetch-catalog.mjs` script fetches all currently available LEGO Build a Minifigure parts across the 5 categories (`BAM_HEAD`, `BAM_HEADWEAR`, `BAM_TORSO`, `BAM_LEG`, `BAM_ACC`) and expands `BAM_ACC` with in-stock LEGO Pick a Brick accessories (`Food & Drink`, `Minifigure Handheld Accessories`, `Minifigure Tools & Accessories`, `Animals & Creatures`, and handheld `Flowers`), deduplicated by element ID.

### 2. Catalog Enrichment

Part names from the API are generic (e.g. "MINI HEAD NO. 3377" or "VEGETABLE, NO. 3"). The `scripts/enrich-catalog.mjs` script uses `@google/genai` (`gemini-4-hydrogen` via the Interactions API) to generate rich text descriptions for newly added parts — and structured JSON curation (`isUsableProp` + semantic `bucket`) for accessories — while reusing existing descriptions from `public/data/catalog-final.json`:

> *"Yellow head with brown mustache, wide grin, and slightly raised eyebrows. Dual-sided: reverse shows surprised expression."*

### 3. AI Matching (`gemini-decision-2` 2-Step Semantic Router)

When a user uploads a photo, `src/decision-engine.js` calls the `v1beta` Decisions API directly via a lightweight zero-dependency REST client (`createDecisionsClient`, zero output tokens):
1. **Step 1 — Low-res Semantic Router (`resolution: 'low'`, 280 image tokens, zero catalog text)**: Routes headwear into `bald` / `hat` / `dark_hair` / `light_hair` and checks binary (`noul`) signals (`is_child`, `has_food_nature`, `has_animal_pet`, `has_weapon_combat`, `has_everyday_prop`, `has_second_accessory`).
2. **Step 2 — Pruned Medium-res Matcher (`resolution: 'medium'`, 560 image tokens, compact `tags`)**: Sends **only** the relevant headwear bucket(s) (any with `P >= 0.20`, skipping headwear entirely when bald), omits short child legs for adults, sends **only** the triggered semantic accessory bucket(s) (keeping every bucket single-chunk under 250 parts and skipping accessories entirely when none are present), and uses compact telegraphic part `tags` (~48% fewer tokens than verbose descriptions).
3. **Assembly**: Ranks cross-bucket headwear candidates via the Law of Total Probability (`P(bucket) × P(part | bucket)`) and returns the top 3 ranked parts per slot.

`src/decision-engine.js` is runtime-agnostic with zero third-party dependencies, so the exact same matching engine and REST client power **both** modes:
- **BYOK mode** (`VITE_API_PROXY_URL` unset): `src/matcher.js` calls `gemini-decision-2` directly from the browser using the visitor's own key.
- **Hosted Cloudflare Worker mode** (`VITE_API_PROXY_URL` set): visitors skip the API-key screen; `src/matcher.js` posts the resized JPEG (+ optional Cloudflare Turnstile token) to `worker/index.js`, which keeps `GEMINI_API_KEY` secret server-side, enforces rate limits/Turnstile/payload validation, and falls back to BYOK if quotas are hit.

## ☁️ Deploying Hosted Mode (Cloudflare Worker)

To host Selfig publicly with your own Gemini API key safely hidden:

```bash
# 1. Store your Gemini API key as an encrypted Worker secret
npx wrangler secret put GEMINI_API_KEY --config worker/wrangler.toml

# 2. (Recommended) Create a Cloudflare Turnstile widget for your domain and set its secret
npx wrangler secret put TURNSTILE_SECRET_KEY --config worker/wrangler.toml

# 3. (Optional) Create a KV namespace for a hard global daily cap (default: 500 matches/day)
npx wrangler kv namespace create DAILY_QUOTA_KV --config worker/wrangler.toml
# Then uncomment [[kv_namespaces]] in worker/wrangler.toml and paste the namespace id.

# 4. Deploy the Worker
npm run worker:deploy
```

Then configure your frontend build (locally in `.env` or in GitHub repo **Settings → Secrets and variables → Actions → Variables**):
- `VITE_API_PROXY_URL=https://selfig-api.<your-subdomain>.workers.dev`
- `VITE_TURNSTILE_SITE_KEY=<your-turnstile-site-key>` (optional, if Turnstile is enabled)

For local Worker testing, put `GEMINI_API_KEY=...` inside `worker/.dev.vars` (gitignored), run `npm run worker:dev`, and set `VITE_API_PROXY_URL=http://localhost:8787` in `.env`.

## 📁 Project Structure

```
selfig/
├── .nvmrc                      # Node 22 LTS pin
├── .env.example                # Optional Worker proxy & Turnstile frontend vars
├── index.html                  # Main HTML
├── src/
│   ├── main.js                 # App entry point, dual-mode (Hosted / BYOK) & UI
│   ├── matcher.js              # Browser adapter (Cloudflare Worker proxy or BYOK)
│   ├── decision-engine.js      # Runtime-agnostic Gemini Decision 2 matcher
│   ├── turnstile.js            # Optional Cloudflare Turnstile loader
│   ├── camera.js               # Webcam module
│   └── style.css               # Design system
├── worker/
│   ├── index.js                # Hardened Cloudflare Worker proxy (reuses decision-engine.js)
│   └── wrangler.toml           # Wrangler config (rate limits, CORS, optional KV daily cap)
├── benchmarks/
│   ├── run-benchmark.mjs       # 3-way local benchmark (v1 Flash-Lite vs v2 Chunked vs v3 Router)
│   └── matchers/               # Archived v1 & v2 matcher snapshots for apples-to-apples testing
├── scripts/
│   ├── fetch-catalog.mjs       # Scrape LEGO GraphQL API
│   ├── download-images.mjs     # Download part images from CDN (--new-only supported)
│   └── enrich-catalog.mjs      # Generate AI descriptions for new parts (--sync-only supported)
├── public/
│   └── data/
│       └── catalog-final.json  # Enriched catalog (1,323 active parts, committed)
├── data/                       # Scraped data (gitignored)
│   ├── catalog.json
│   ├── catalog-enriched.json
│   └── images/
└── .github/
    └── workflows/
        └── deploy.yml          # GitHub Pages deployment
```

## 🛠️ Scripts

### Refresh the catalog

```bash
# 1. Fetch latest parts from LEGO GraphQL API
npm run catalog:fetch

# 2. Download images for newly added parts (omit --new-only to download all)
npm run catalog:images -- --new-only

# 3. Enrich newly added parts with AI descriptions & update public/data/catalog-final.json
# PowerShell:
$env:GEMINI_API_KEY="your_key_here"
npm run catalog:enrich

# Bash:
GEMINI_API_KEY=your_key_here npm run catalog:enrich
```

### Run the 3-way local benchmark (v1 vs v2 vs v3)

Drop character photos (`.jpg`, `.png`, or `.webp`) into `benchmarks/images/` and run:

```bash
GEMINI_API_KEY=your_key npm run benchmark
```

This compares latency, input/output tokens, USD cost, and visual accuracy across `v1` (`gemini-3.1-flash-lite`), `v2` (`gemini-decision-2` chunked + verbose), and `v3` (`gemini-decision-2` 2-step router + compact `tags`), generating a visual comparison dashboard at `benchmarks/report.html`.

## 📄 License

MIT

## ⚠️ Disclaimer

Selfig is a fan-made project and is not affiliated with the LEGO Group. LEGO® is a trademark of the LEGO Group.
