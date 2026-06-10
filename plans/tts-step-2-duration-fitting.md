# Step 2 — Duration Fitting

Fit each Chirp-generated WAV to its target slot on the timeline using a laddered strategy (silence-trim → time-aware budget → pause-tier downgrade → rubberband/atempo → regenerate), producing `output/<videoId>/fitted/chunk_NNN.wav` ready for Stage 3 assembly.

## Inputs & outputs

**Inputs (already on disk from Step 1):**

- `output/<videoId>/tts/chunk_NNN.wav` + `chunk_NNN.meta.json`
- `output/<videoId>/transcript.th.json` (for `startMs`, `endMs`, `thaiTextWithTieredPauses`)

**Outputs:**

- `output/<videoId>/fitted/chunk_NNN.wav` — duration ≈ target (or overflow into next-chunk silence if budget allows)
- `output/<videoId>/fitted/chunk_NNN.meta.json` — strategy used, ratios, warnings
- `output/<videoId>/fitting.report.json` — video-level summary (counts by strategy, outliers, total stretch warnings)
- Updated `output/<videoId>/usage.json` — any TTS regenerations billed

## The ladder (per chunk)

Stop as soon as duration lands within ±3% of the effective target.

```
┌──────────────────────────────────────────────────────────────────┐
│  1. Measure duration (WAV header math, no ffprobe)               │
│  2. Trim leading/trailing silence → measure again                │
│  3. Compute effective target = native slot + borrowable gap      │
│  4. ratio = duration / effectiveTarget                           │
│                                                                  │
│     ratio ∈ [0.97, 1.03]  → noop (copy to fitted/)               │
│     ratio < 0.97          → pad timeline (no audio stretch)      │
│     ratio ∈ (1.03, 1.10]  → atempo                               │
│     ratio ∈ (1.10, 1.30]  → pause-tier downgrade → re-synth →    │
│                             back to step 1                       │
│     ratio > 1.30          → regen at speakingRate += 0.25 →      │
│                             back to step 1                       │
│                                                                  │
│  Filter choice when stretching:                                  │
│    - rubberband if `ffmpeg -filters` lists it (auto-detect once) │
│    - else atempo (clean ceiling lowered to 1.15×; warn above)    │
└──────────────────────────────────────────────────────────────────┘
```

### Termination & bounds

- Maximum 3 regeneration passes per chunk (`speakingRate` caps at 1.75×).
- Maximum 2 pause-downgrade passes (`[pause long]→[pause]→[pause short]→drop`).
- If still over after all ladders: accept the best candidate, tag `warnings: ["stretched at 1.42×"]`.

## Component details

### 1. Measurement — WAV header math

Skip ffprobe. Parse the canonical RIFF/WAVE header in JS (fast, zero subprocess):

```ts
// src/fitting/probe.ts
// Finds the "data" subchunk, divides its size by (sampleRate * channels * bytesPerSample).
// Works for any LINEAR16 WAV regardless of extra LIST/INFO chunks before "data".
export function wavDurationMs(buf: Buffer): number;
export function wavInfo(buf: Buffer): { sampleRate; channels; bitsPerSample; durationMs };
```

Benefit: ~30 ms × N chunks saved vs ffprobe, deterministic, no dependency on the tool being installed.

### 2. Silence trim

Use ffmpeg `silenceremove` — one invocation per chunk (fine under `p-limit(8)`):

```
ffmpeg -y -i in.wav \
  -af "silenceremove=start_periods=1:start_duration=0.02:start_threshold=-40dB:\
       stop_periods=1:stop_duration=0.05:stop_threshold=-40dB" \
  -c:a pcm_s16le -ar 48000 trimmed.wav
```

Rationale: cheaper and more reliable than rolling our own RMS scan. 20 ms / 50 ms windows avoid clipping consonants. We trim *before* deciding any other strategy so ratio reflects real speech content.

### 3. Time-aware budget

Per-chunk budget considers both the native slot and the gap before the next chunk:

```
nativeTarget     = endMs - startMs
nextStartMs      = chunks[i+1]?.startMs ?? videoDurationMs
gapAfter         = max(0, nextStartMs - endMs)
MIN_INTERCHUNK   = 100   // ms — leave a breathing space
BORROW_CAP       = 1500  // ms — never steal more than this from a gap

borrow           = min(gapAfter − MIN_INTERCHUNK, BORROW_CAP)
effectiveTarget  = nativeTarget + max(0, borrow)
```

This converts the strict per-chunk contract into a **timeline contract**: chunk *i* must end by `nextStartMs − MIN_INTERCHUNK`. Chunk *i+1* still starts at its original `startMs` (sync preserved for the listener).

Short (< 0.97) chunks don't use borrow — they simply leave the tail silent for the timeline to fill.

### 4. Pause-tier downgrade

The cheapest "content" lever. Before stretching, try shaving 100–400 ms by downgrading pause tiers in the markup text, then re-synthesize.

Order of downgrades, applied greedily from the strongest pause first:

```
[pause long]  → [pause]        (saves ~300 ms each)
[pause]       → [pause short]  (saves ~200 ms each)
[pause short] → (remove)       (saves ~100 ms each)
```

We walk the tiered-pause text from the end toward the start (end-of-clause pauses are least noticeable when shortened) and stop the instant enough overshoot is absorbed. Cache key is `(content, voice, rate)` so each downgraded variant is synthesized only once.

### 5. Stretch — rubberband preferred, atempo fallback

At startup, cache `ffmpegHasRubberband` via one `ffmpeg -filters` probe:

```
ffmpeg -filters 2>&1 | grep -q rubberband
```

- **rubberband available** → `-af "rubberband=tempo=R:formant=preserved"`, clean ceiling ~1.30×.
- **atempo fallback** → `-af "atempo=R"` (R in [0.5, 2.0]; chain filters if R outside), clean ceiling ~1.15×. Warn in meta.json when R > clean-ceiling.

Both keep `pcm_s16le @ 48kHz` throughout.

### 6. Regeneration

Re-synthesize the same tiered-pause text at `speakingRate += 0.25`, capped at 1.75×. Counted as a normal TTS call (billed via `recordTts`). The regenerated WAV replaces the entry in `output/<id>/tts/chunk_NNN.wav` (cache-safe: the content hash includes `speakingRate`).

To enable this, extend `synthesizeChunk` (Step 1) to accept `speakingRate` and include it in the Chirp request and cache hash. Minimal upstream change.

### 7. Short chunks — pad the timeline, not the audio

If ratio < 0.97 after silence-trim, do not stretch. Copy the trimmed WAV into `fitted/` unchanged. Stage 3 will emit silence to fill the slot. Stretching Thai below 0.97× makes vowels feel drawn-out — padding is imperceptible.

## Data contracts

```ts
// src/fitting/types.ts
export interface FitPlan {
  chunkIndex: number;
  nativeTargetMs: number;
  effectiveTargetMs: number;
  borrowedMs: number;
}

export type FitStrategy =
  | "noop"
  | "trim-only"
  | "pad"              // ratio < 0.97; timeline fills with silence
  | "atempo"
  | "rubberband"
  | "pause-downgrade"
  | "regenerate"
  | "accepted-over";   // last-resort, outside clean range

export interface FitResult {
  chunkIndex: number;
  fittedPath: string;         // absolute path under output/<id>/fitted/
  rawDurationMs: number;      // after Chirp, before trim
  trimmedDurationMs: number;  // after silence trim
  finalDurationMs: number;
  ratio: number;              // finalDurationMs / effectiveTargetMs
  strategies: FitStrategy[];  // in order applied
  stretchRatio: number;       // 1.0 if no stretch applied
  regenSpeakingRate?: number; // last rate used
  pauseDowngrades: Array<"long→medium" | "medium→short" | "short→dropped">;
  warnings: string[];
}
```

## File layout (new)

```
src/fitting/
├── probe.ts         # WAV header math
├── silence.ts       # silenceremove wrapper
├── budget.ts        # time-aware target computation
├── stretch.ts       # rubberband/atempo with feature probe + chain-wrap for out-of-range
├── downgrade.ts     # tiered-pause downgrader (string transform + synth cache key)
├── fit.ts           # the ladder
└── types.ts         # contracts above
```

Added outputs:

```
output/<videoId>/
├── fitted/
│   ├── chunk_000.wav
│   ├── chunk_000.meta.json  # FitResult serialized
│   └── …
└── fitting.report.json      # video-level summary
```

## Upstream edits required (small)

| File                      | Change                                                                                                                                                    |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/tts/synthesize.ts`   | Add `speakingRate` param; include it in Chirp `audioConfig` and in `contentHash` so the cache distinguishes rate variants. Default stays 1.0.             |
| `src/tts/textPrep.ts`     | Export a `downgradePauses(text, plan)` helper so `src/fitting/downgrade.ts` can reuse the same string rules. Keeps pause-string handling in one module.   |
| `src/cli-tts.ts`          | Optionally chain into Stage 2 after synthesis (opt-in flag), or keep Stage 2 as a separate script.                                                        |

## CLI entry (standalone)

Following the same pattern as `cli-tts.ts`:

```bash
npx tsx src/cli-fit.ts <videoId>
# reads  output/<videoId>/tts/chunk_NNN.wav + transcript.th.json
# writes output/<videoId>/fitted/chunk_NNN.wav
# writes output/<videoId>/fitting.report.json
# updates usage.json with any regeneration costs
```

## Dependencies

Already have: `ffmpeg` (binary).

Recommended (auto-detected at runtime):

```bash
brew install rubberband
# then verify: ffmpeg -filters | grep rubberband
```

If rubberband isn't present, the pipeline silently falls back to `atempo` (with lower clean ceiling and a warning in meta.json for any chunk that exceeds it).

## Open questions / my leans

1. **Clean ceilings** — I propose 1.15× atempo / 1.30× rubberband (where we warn vs. escalate). Tune after first run.
2. **Trim thresholds** — −40 dBFS / 20 ms start / 50 ms end. Conservative; rarely clips consonants.
3. **Borrow cap** — 1500 ms max from any gap, leaving 100 ms breathing room. Prevents one long chunk from swallowing a whole scene transition.
4. **Regenerate-vs-shorten-text** — I'm *not* proposing the "ask LLM for a shorter Thai rendition" lever for MVP. It adds an LLM round-trip per outlier and the regeneration step already handles the vast majority. Re-evaluate if we see > 5% of chunks landing in "accepted-over" on real videos.
5. **Concurrency** — reuse `p-limit(8)`. Fitting is I/O-bound (ffmpeg), and ffmpeg is multi-threaded internally, so 8 is a safe per-machine default.

## Verification

- Run on `output/xatyxfEevZA/` (already has TTS outputs) and inspect `fitting.report.json`:
  - majority of chunks in `noop` / `trim-only` (expected).
  - any `accepted-over` warnings should be ear-checked.
- Confirm the whole-video duration after Stage 3 assembly is within ±100 ms of video duration.
- Corrupt-test: delete `chunk_007.wav`, rerun — only that chunk re-synthesizes, report updates.
- Rubberband A/B: force atempo-only via env flag and ear-test 2–3 chunks at ~1.20× — confirm rubberband sounds noticeably cleaner.
