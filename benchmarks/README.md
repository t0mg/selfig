# Selfig 3-Way Matcher Benchmark

Compares latency, token spend, USD cost, and visual minifigure accuracy across all three matcher architectures on the same test photos:

| Variant | Model | Strategy | Catalog format | Pricing (per 1M tok) |
| --- | --- | --- | --- | --- |
| **v1 (Old)** | `gemini-3.1-flash-lite` | 2-call `generateContent` (vision describe → JSON pick) | Verbose (`description`) | $0.25 in / $1.50 out |
| **v2 (Prev)** | `gemini-decision-2` | Chunked + runoff (`medium` res) | Verbose (`description`) | $0.10 in / $0 out |
| **v3 (New)** | `gemini-decision-2` | 2-step semantic router (`low` → `medium` res) | Compact (`tags`) | $0.10 in / $0 out |

Snapshots of the older matchers live in `benchmarks/matchers/` (`v1-original-matcher.js` and `v2-decision-chunked.js`), while `v3` imports live from `src/decision-engine.js`.

## How to Run

1. Drop full-height character images (`.jpg`, `.png`, or `.webp`) into `benchmarks/images/` (gitignored) — for example:
   - `mario.png`, `link.png`, `peach.png`, `aloy.jpg`, `lara-croft.jpg`, `chun-li.png`, `blanka.png`, `alan-wake.jpg`, `nathan-drake.jpg`
2. Run the benchmark with your Gemini API key:

```bash
GEMINI_API_KEY=your_key npm run benchmark
```

Optional flags:

```bash
# Validate setup without spending any tokens
npm run benchmark -- --dry-run

# Compare only v2 vs v3, or filter to specific characters
GEMINI_API_KEY=your_key npm run benchmark -- --only=v2,v3 --filter=mario
```

3. Open `benchmarks/report.html` in your browser for a side-by-side visual minifigure comparison alongside latency, token, and cost breakdowns (raw data is also saved to `benchmarks/results.json`). Both outputs and `benchmarks/images/` are gitignored.
