import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { TranslatedChunk } from "./types.js";
import { pad } from "./tts/synthesize.js";
import { probeDurationMs } from "./timeline/probe.js";
import { assembleTimeline } from "./timeline/assemble.js";
import type { TimelineReport } from "./timeline/types.js";
import {
  findLocalMedia,
  readWebpageUrl,
  downloadVideoMp4,
} from "./ingestion/fetch-video.js";

const videoId = process.argv[2];
if (!videoId) {
  console.error("Usage: npx tsx src/cli-assemble.ts <videoId>");
  process.exit(1);
}

const outDir = resolve("output", videoId);
if (!existsSync(outDir)) {
  console.error(`Output dir not found: ${outDir}`);
  process.exit(1);
}

// ── load transcript ───────────────────────────────────────────────────────────
const transcriptPath = resolve(outDir, "transcript.th.json");
if (!existsSync(transcriptPath)) {
  console.error(`Missing ${transcriptPath}`);
  process.exit(1);
}
const chunks = JSON.parse(
  readFileSync(transcriptPath, "utf-8"),
) as TranslatedChunk[];

if (chunks.length === 0) {
  console.error("Transcript has zero chunks; nothing to assemble");
  process.exit(1);
}

// ── verify fitted outputs exist ──────────────────────────────────────────────
const fittedPaths: string[] = [];
const missing: number[] = [];
chunks.forEach((_, i) => {
  const p = resolve(outDir, "fitted", `chunk_${pad(i)}.wav`);
  if (!existsSync(p)) missing.push(i);
  else fittedPaths.push(p);
});
if (missing.length > 0) {
  console.error(
    `Missing ${missing.length} fitted WAV(s). Run 'npx tsx src/cli-fit.ts ${videoId}' first.`,
  );
  for (const i of missing.slice(0, 5)) {
    console.error(`  - chunk_${pad(i)}.wav`);
  }
  if (missing.length > 5) console.error(`  … and ${missing.length - 5} more`);
  process.exit(1);
}

// ── probe video duration ──────────────────────────────────────────────────────
// Prefer any local media; if nothing is on disk (e.g. manual-subtitle run
// skipped the audio.m4a download), fetch the video via yt-dlp. This also
// caches it for Stage 5 (mux), which needs the video anyway.
let durationSource = findLocalMedia(outDir, videoId);
if (!durationSource) {
  const url = readWebpageUrl(outDir, videoId);
  if (!url) {
    console.error(
      `Could not find a media file to probe for duration in ${outDir}, ` +
        `and no URL available in ${videoId}.info.json.`,
    );
    process.exit(1);
  }
  console.log(
    `No local media found; downloading video from ${url} (also needed for Stage 5)…`,
  );
  durationSource = await downloadVideoMp4(url, videoId, outDir);
}
const videoDurationMs = await probeDurationMs(durationSource);
console.log(
  `Video duration (from ${durationSource.split("/").pop()}): ${(videoDurationMs / 1000).toFixed(2)}s`,
);

// ── assemble ──────────────────────────────────────────────────────────────────
console.log(
  `Assembling timeline: ${chunks.length} chunks → ${outDir}/dubbed.wav`,
);
const { outputPath, plan, dubbedDurationMs } = await assembleTimeline({
  chunks,
  fittedPaths,
  videoDurationMs,
  outDir,
});

// ── report ────────────────────────────────────────────────────────────────────
const silenceSegments = plan.parts.filter((p) => p.kind === "silence");
const totalSilenceMs = silenceSegments.reduce((n, p) => n + p.durationMs, 0);
const deltaMs = dubbedDurationMs - videoDurationMs;

const report: TimelineReport = {
  videoId,
  videoDurationMs,
  dubbedDurationMs,
  deltaMs,
  chunkCount: chunks.length,
  silenceSegmentCount: silenceSegments.length,
  totalSilenceMs,
  overruns: plan.overruns,
  tailSilenceMs: plan.tailSilenceMs,
  warnings: plan.warnings,
  generatedAt: new Date().toISOString(),
};
writeFileSync(
  resolve(outDir, "timeline.report.json"),
  JSON.stringify(report, null, 2),
);

console.log(`     dubbed duration: ${(dubbedDurationMs / 1000).toFixed(2)}s`);
console.log(
  `     delta vs video: ${deltaMs >= 0 ? "+" : ""}${deltaMs}ms` +
    (Math.abs(deltaMs) > 100 ? "  ⚠︎ (>100ms)" : ""),
);
console.log(
  `     silence: ${silenceSegments.length} segments, ${(totalSilenceMs / 1000).toFixed(2)}s total (tail ${(plan.tailSilenceMs / 1000).toFixed(2)}s)`,
);
if (plan.overruns.length > 0) {
  console.log(
    `     overruns: ${plan.overruns.length} chunk(s) — ${plan.overruns.map((o) => `#${o.chunkIndex} (+${o.overrunMs}ms)`).join(", ")}`,
  );
}
for (const w of plan.warnings) console.log(`     warn: ${w}`);
console.log(`Done. Timeline at ${outputPath}`);
