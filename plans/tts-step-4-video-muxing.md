# TTS Stage 4 — Video Muxing

Replace the original video's audio stream with `dubbed.wav` from Stage 3 via a single ffmpeg remux pass (video `-c:v copy`, audio re-encoded to AAC 192 kbps stereo), downloading the source video on demand when it isn't already in the output directory, and writing `output/<videoId>/dubbed.mp4`.

## 1. Inputs & outputs

**Inputs**
- `output/<videoId>/dubbed.wav` (from Stage 3 — 48 kHz mono pcm_s16le)
- `output/<videoId>/<videoId>.mp4` — source video. If missing, download via `downloadVideo()` in `src/ingestion/youtube.ts`, which needs the YouTube URL/ID.

**Outputs**
- `output/<videoId>/dubbed.mp4` — final dubbed video
- `output/<videoId>/mux.report.json` — codec info, sizes, durations, warnings

## 2. File layout

```
src/mux/
├── probe.ts        # Video-stream probe (codec, container, duration)
└── mux.ts          # Single-mode replace muxer + fallback
src/cli-mux.ts      # Standalone CLI entrypoint
```

Reuse `src/timeline/probe.ts:probeDurationMs()` for duration checks; no changes to existing Stage 1/2/3 code.

## 3. Source video resolution

In `cli-mux.ts`:

1. Check for a local video in this order:
   - `output/<id>/<id>.mp4`
   - `output/<id>/video.mp4` (fallback name from `downloadVideo()`)
   - `output/<id>/<id>.{webm,mkv}`
2. If none exist, read the URL from `output/<id>/<id>.info.json` (`webpage_url` field, already present) and call `downloadVideo(url, outDir, videoId)` from `src/ingestion/youtube.ts`. That helper writes `<videoId>.mp4` via the yt-dlp arg set `bestvideo[ext=mp4]+bestaudio[ext=m4a]`.
3. Record the final resolved path into `mux.report.json`.

Flag `--skip-download` / `--video <path>` on the CLI to override (useful if the user already has the file elsewhere).

## 4. Mux algorithm (replace mode)

Single ffmpeg invocation:

```
ffmpeg -y -hide_banner -loglevel error \
  -i <video>          # input 0: original video+audio
  -i dubbed.wav       # input 1: Thai mono WAV
  -map 0:v:0          # take video stream from input 0
  -map 1:a:0          # take audio stream from input 1
  -c:v copy           # no video re-encode
  -c:a aac -b:a 192k  # encode Thai audio to AAC LC 192 kbps
  -ac 2               # upmix mono → stereo (ffmpeg duplicates L/R)
  -ar 48000           # keep 48 kHz
  -movflags +faststart  # metadata at the head for web playback
  -shortest           # end at the shorter of the two (guards against dub drift)
  output/<id>/dubbed.mp4
```

Notes:
- `-c:v copy` is an order-of-magnitude faster than re-encoding and preserves the original bitrate exactly.
- `-ac 2` does the stereo upmix at encode time without a filter_complex.
- `-shortest` is defensive: Stage 3 already produces a dub matching the video within ±1 ms, but this prevents any edge case (corrupt dub, mismatched probe) from producing a too-long file.
- Duration sanity check after mux: probe `dubbed.mp4`, compare to video duration, warn if `|delta| > 100 ms`.

## 5. Fallback: `-c:v copy` incompatibility

If `-c:v copy` fails (rare — usually only when the source is webm/mkv and the container rejects the stream), retry once with:

```
-c:v libx264 -preset medium -crf 18 -pix_fmt yuv420p
```

Detect the specific ffmpeg error patterns:
- "codec not currently supported in container"
- "Could not find tag for codec"

Log the fallback to `mux.report.json` as `videoReencoded: true`.

## 6. `mux.report.json` schema

```ts
interface MuxReport {
  videoId: string;
  sourceVideoPath: string;        // resolved path (possibly just-downloaded)
  sourceVideoCodec: string;       // from ffprobe
  sourceVideoDurationMs: number;
  dubbedAudioPath: string;
  dubbedAudioDurationMs: number;
  outputPath: string;
  outputDurationMs: number;
  outputSizeBytes: number;
  videoReencoded: boolean;
  audioCodec: "aac";
  audioBitrateKbps: 192;
  audioChannels: 2;
  deltaVsSourceMs: number;        // outputDurationMs - sourceVideoDurationMs
  downloadedVideo: boolean;       // true if Stage 4 triggered the download
  warnings: string[];
  generatedAt: string;
}
```

## 7. CLI — `src/cli-mux.ts`

```
npx tsx src/cli-mux.ts <videoId>
npx tsx src/cli-mux.ts <videoId> --video /path/to/local.mp4
npx tsx src/cli-mux.ts <videoId> --url https://youtu.be/<id>
```

Steps:
1. Verify `output/<id>/dubbed.wav` exists; else fail fast with hint to run `cli-assemble.ts`.
2. Resolve video (§3). If downloading, print progress.
3. Probe source video (codec, duration); probe dubbed audio duration.
4. Run ffmpeg mux (§4). Catch container errors and retry with §5 fallback.
5. Probe output duration; compute delta; warn if > 100 ms.
6. Write `mux.report.json`.
7. Console summary: input sizes, output path, duration delta, whether re-encode was needed.

No new usage-tracker entries (local ffmpeg, no paid APIs).

## 8. Verification

- Ear-check `dubbed.mp4` plays in both QuickTime and VLC.
- `ffprobe` shows stereo AAC audio at ~192 kbps, and the video stream codec/resolution unchanged from source.
- Output duration within ±100 ms of source video.
- Re-run is cheap: if the video is already downloaded and `dubbed.wav` unchanged, it's a single remux (seconds).
- Corrupt-test: rename `dubbed.wav` temporarily, rerun — CLI must fail fast before spawning ffmpeg.
- Container-fallback test: point at a webm with a non-mp4-compatible codec — confirm §5 fallback triggers and re-encodes cleanly.

## 9. Out of scope (explicit)

- Duck mode / mixing original audio under the dub.
- Subtitle track muxing (we have `transcript.th.srt` but burning-in or soft-sub is a separate concern).
- Multi-audio-track output (e.g. original English + Thai as selectable tracks).
- Loudness normalisation (EBU R128 / `loudnorm`) — if the dub sounds quieter than typical YouTube content, address in a separate pass between Stage 3 and 4.
- Any video-stream editing (crop, resolution change) — video is copied verbatim.
