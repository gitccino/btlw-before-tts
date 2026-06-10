# TTS Stage 3 — Audio Timeline Assembly

Build `output/<videoId>/dubbed.wav` by slotting each fitted chunk onto the original video's timeline at `chunk.startMs`, padding the in-between gaps with generated silence, probing the video for exact total duration, and baking a tiny fade at every chunk boundary so seams never click.

## 1. Inputs & outputs

**Inputs**

- `output/<videoId>/fitted/chunk_NNN.wav` + `chunk_NNN.meta.json` (from Stage 2)
- `output/<videoId>/transcript.th.json` (for each chunk's `startMs`, `endMs`)
- `output/<videoId>/audio.m4a` (or the downloaded video file) → probed for total duration
- `output/<videoId>/fitting.report.json` (used only for logging context)

**Outputs**

- `output/<videoId>/dubbed.wav` — single 48kHz mono PCM track, duration == video duration ±1 sample
- `output/<videoId>/timeline.report.json` — assembly report (gaps, overruns, warnings)
- `output/<videoId>/timeline/silence_<ms>.wav` — cached silence pieces
- `output/<videoId>/timeline/concat.txt` — demuxer input (kept for debugging)

## 2. File layout

```
src/timeline/
├── types.ts        # TimelinePart, TimelineReport
├── probe.ts        # probeDurationMs(file) via ffprobe
├── silence.ts      # getSilence(ms, outDir) — cached 48kHz mono PCM
├── assemble.ts     # assembleTimeline() — pure planning + ffmpeg run
src/cli-assemble.ts # standalone CLI entrypoint
```

No changes to existing Stage 1/2 code.

## 3. Planning algorithm (pure function, no ffmpeg)

Produces an ordered list of `TimelinePart = { kind: "silence" | "chunk"; path?: string; durationMs: number; ... }`. Testable in isolation.

```
cursorMs = 0
for each chunk in order (by chunkIndex):
    leadGap = chunk.startMs - cursorMs
    if leadGap >= 1ms:
        emit silence(leadGap)
    elif leadGap <= -5ms:
        warn "overrun: chunk N starts |leadGap|ms before previous ended"
        // do not emit silence; keep chunk order, accept push-back
    emit chunk(chunk.fittedPath, chunk.finalDurationMs)
    cursorMs = max(cursorMs, chunk.startMs) + chunk.finalDurationMs

tailMs = videoDurationMs - cursorMs
if tailMs >= 1ms: emit silence(tailMs)
elif tailMs <= -5ms: warn "dub overruns video by |tailMs|ms"
```

Notes:

- `chunk.startMs` comes from the **translated transcript** (matches the original video's timing), not from `fitting.report`.
- `chunk.finalDurationMs` comes from each chunk's `chunk_NNN.meta.json`.
- The `max(cursorMs, chunk.startMs)` guard ensures overlap never shifts subsequent chunks earlier than their intended slot.

## 4. Silence generation (cached, 48kHz mono)

```ts
// src/timeline/silence.ts
await execFileP("ffmpeg", [
  "-y",
  "-hide_banner",
  "-loglevel",
  "error",
  "-f",
  "lavfi",
  "-i",
  "anullsrc=r=48000:cl=mono",
  "-t",
  (ms / 1000).toFixed(4),
  "-c:a",
  "pcm_s16le",
  path,
]);
```

- Files land in `output/<id>/timeline/silence_<ms>.wav`.
- Cache key = exact rounded-millisecond value; dedup across chunks.
- Durations are rounded to the nearest ms before generation.

## 5. Concat strategy — hard-cut via concat demuxer

Silence-trimmed WAVs meeting silence at their seams don't click in practice, and the fitted WAVs already start from zero after Stage 2's `atrim` pass. Use the concat **demuxer** (not filter_complex) — cheapest, deterministic, one pass, no re-encode of chunk interiors.

All parts are 48 kHz mono `pcm_s16le` (fitted WAVs and generated silence), so the demuxer accepts them as `-c copy`:

```
# concat.txt (written to output/<id>/timeline/concat.txt)
file 'silence_600.wav'
file '…/fitted/chunk_000.wav'
file 'silence_900.wav'
file '…/fitted/chunk_001.wav'
…

ffmpeg -y -hide_banner -loglevel error \
  -f concat -safe 0 -i concat.txt \
  -c:a pcm_s16le -ar 48000 -ac 1 \
  dubbed.wav
```

- Absolute paths in `concat.txt`, single-quoted with embedded `'` escaped as `'\''`.
- Re-encode (`-c:a pcm_s16le`) rather than `-c copy` so any mismatched WAV headers (e.g. a regenerated chunk with a slightly different RIFF size) are normalised.
- If audible clicks appear later at chunk/silence boundaries, the fix is a v2 patch that swaps to `filter_complex` with 5 ms `afade` in/out per part — not needed for v1.

## 6. CLI — `src/cli-assemble.ts`

```
npx tsx src/cli-assemble.ts <videoId>
```

Steps:

1. Load `transcript.th.json`, verify a fitted wav + meta exists for each chunk; fail fast with a list of missing chunks.
2. Probe video duration (`output/<id>/audio.m4a`, fall back to `output/<id>/<videoId>.*.mp4|webm`).
3. Plan timeline (§3).
4. Materialise silence parts (§4).
5. Run ffmpeg filter_complex concat (§5).
6. Verify output duration with `ffprobe` and compare to `videoDurationMs`; warn if `|delta| > 100ms`.
7. Write `timeline.report.json`.

No new usage-tracker entries (ffmpeg-only, no paid APIs).

## 7. `timeline.report.json`

```ts
interface TimelineReport {
  videoId: string;
  videoDurationMs: number;
  dubbedDurationMs: number;
  deltaMs: number;
  chunkCount: number;
  silenceSegmentCount: number;
  totalSilenceMs: number;
  overruns: Array<{ chunkIndex: number; overrunMs: number }>;
  tailTrimmedMs?: number;
  warnings: string[];
  generatedAt: string;
}
```

## 8. Verification

- Majority of runs: `|deltaMs| < 50 ms` vs video duration.
- `overruns` should be limited to chunks tagged `accepted-over` in Stage 2.
- Ear-check the dubbed wav standalone: no clicks at seams, natural gap silence, final trailing silence sounds right.
- Re-run is idempotent: silence cache hits, ffmpeg concat re-runs (cheap).
- Corrupt-test: delete `fitted/chunk_003.wav`, rerun — CLI must fail fast before invoking ffmpeg.

## 9. Out of scope (explicit)

- Stage 4 video muxing (`mux/` module, replace vs duck modes).
- Audio loudness normalisation (EBU R128 / `loudnorm`) — add in Stage 4 if needed.
- Assembly-time stretching (rejected; Stage 2 owns all duration adjustments).
- Crossfades / micro-fades at seams — deferred to v2, only if ear-test reveals clicks.
