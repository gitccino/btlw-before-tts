import { existsSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { probeDurationMs } from "./timeline/probe.js";
import { probeVideo } from "./mux/probe.js";
import { muxReplace } from "./mux/mux.js";
import {
  findLocalVideo,
  readWebpageUrl,
  downloadVideoMp4,
} from "./ingestion/fetch-video.js";

// ── CLI args ──────────────────────────────────────────────────────────────────
const args = process.argv.slice(2);
const videoId = args[0];
if (!videoId || videoId.startsWith("--")) {
  console.error(
    "Usage: npx tsx src/cli-mux.ts <videoId> [--video <path>] [--url <url>]",
  );
  process.exit(1);
}

const videoFlagIdx = args.indexOf("--video");
const urlFlagIdx = args.indexOf("--url");
const videoOverride =
  videoFlagIdx >= 0 ? (args[videoFlagIdx + 1] ?? undefined) : undefined;
const urlOverride =
  urlFlagIdx >= 0 ? (args[urlFlagIdx + 1] ?? undefined) : undefined;

const outDir = resolve("output", videoId);
if (!existsSync(outDir)) {
  console.error(`Output dir not found: ${outDir}`);
  process.exit(1);
}

// ── verify dubbed.wav ─────────────────────────────────────────────────────────
const dubbedAudioPath = resolve(outDir, "dubbed.wav");
if (!existsSync(dubbedAudioPath)) {
  console.error(
    `Missing ${dubbedAudioPath}. Run 'npx tsx src/cli-assemble.ts ${videoId}' first.`,
  );
  process.exit(1);
}

// ── resolve source video ──────────────────────────────────────────────────────
let sourceVideoPath: string;
let downloadedVideo = false;

if (videoOverride) {
  if (!existsSync(videoOverride)) {
    console.error(`--video path not found: ${videoOverride}`);
    process.exit(1);
  }
  sourceVideoPath = resolve(videoOverride);
} else {
  const found = findLocalVideo(outDir, videoId);
  if (found) {
    sourceVideoPath = found;
  } else {
    const url = urlOverride ?? readWebpageUrl(outDir, videoId);
    if (!url) {
      console.error(
        `No local video found in ${outDir}, and no URL available. ` +
          `Pass --url <youtube-url> or --video <path>.`,
      );
      process.exit(1);
    }
    console.log(`Downloading video from ${url}…`);
    sourceVideoPath = await downloadVideoMp4(url, videoId, outDir);
    downloadedVideo = true;
  }
}

// ── probe ─────────────────────────────────────────────────────────────────────
const sourceInfo = await probeVideo(sourceVideoPath);
const dubbedAudioDurationMs = await probeDurationMs(dubbedAudioPath);

console.log(
  `Source: ${sourceVideoPath.split("/").pop()} — ${sourceInfo.codec} ${sourceInfo.width}x${sourceInfo.height}, ${(sourceInfo.durationMs / 1000).toFixed(2)}s`,
);
console.log(
  `Dub:    dubbed.wav — ${(dubbedAudioDurationMs / 1000).toFixed(2)}s`,
);

// ── mux ───────────────────────────────────────────────────────────────────────
const outputPath = resolve(outDir, "dubbed.mp4");
console.log(`Muxing → ${outputPath}`);

const outcome = await muxReplace({
  videoPath: sourceVideoPath,
  audioPath: dubbedAudioPath,
  outputPath,
});
if (outcome.videoReencoded) {
  console.log(
    "  ⚠︎  video re-encoded with libx264 (source container was not copy-compatible)",
  );
}

// ── verify ────────────────────────────────────────────────────────────────────
const outputDurationMs = await probeDurationMs(outputPath);
const outputSizeBytes = statSync(outputPath).size;
const deltaVsSourceMs = outputDurationMs - sourceInfo.durationMs;
const warnings: string[] = [];
if (Math.abs(deltaVsSourceMs) > 100) {
  warnings.push(
    `output duration differs from source by ${deltaVsSourceMs}ms (>100ms)`,
  );
}

// ── report ────────────────────────────────────────────────────────────────────
const report = {
  videoId,
  sourceVideoPath,
  sourceVideoCodec: sourceInfo.codec,
  sourceVideoDurationMs: sourceInfo.durationMs,
  dubbedAudioPath,
  dubbedAudioDurationMs,
  outputPath,
  outputDurationMs,
  outputSizeBytes,
  videoReencoded: outcome.videoReencoded,
  audioCodec: "aac" as const,
  audioBitrateKbps: 192 as const,
  audioChannels: 2 as const,
  deltaVsSourceMs,
  downloadedVideo,
  warnings,
  generatedAt: new Date().toISOString(),
};
writeFileSync(
  resolve(outDir, "mux.report.json"),
  JSON.stringify(report, null, 2),
);

// ── console summary ───────────────────────────────────────────────────────────
console.log(
  `     output: ${(outputSizeBytes / (1024 * 1024)).toFixed(2)} MB, ${(outputDurationMs / 1000).toFixed(2)}s`,
);
console.log(
  `     delta vs source: ${deltaVsSourceMs >= 0 ? "+" : ""}${deltaVsSourceMs}ms` +
    (Math.abs(deltaVsSourceMs) > 100 ? "  ⚠︎" : ""),
);
for (const w of warnings) console.log(`     warn: ${w}`);
console.log(`Done. Dubbed video at ${outputPath}`);
