import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { promisify } from "node:util";
import type { TranslatedChunk } from "../types.js";
import { wavDurationMs } from "../fitting/probe.js";
import { getSilence } from "./silence.js";
import type { TimelinePart, TimelinePlan } from "./types.js";

const execFileP = promisify(execFile);

const MIN_SILENCE_MS = 1; // skip sub-millisecond gaps
const OVERRUN_LOG_THRESHOLD_MS = 5; // ignore tiny rounding jitter

export interface PlanInput {
  chunks: TranslatedChunk[];
  fittedPaths: string[]; // aligned with chunks by index
  fittedDurationsMs: number[]; // aligned with chunks by index
  videoDurationMs: number;
}

/**
 * Plans the timeline as an ordered list of silence + chunk parts.
 * Pure function — no filesystem or ffmpeg. Silence parts are placeholder
 * entries whose `path` is filled in by materializeSilence().
 */
export function planTimeline(input: PlanInput): TimelinePlan {
  const { chunks, fittedPaths, fittedDurationsMs, videoDurationMs } = input;
  const parts: TimelinePart[] = [];
  const overruns: TimelinePlan["overruns"] = [];
  const warnings: string[] = [];

  let cursorMs = 0;

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    const fittedDur = fittedDurationsMs[i];
    const fittedPath = fittedPaths[i];

    const leadGap = chunk.startMs - cursorMs;

    if (leadGap >= MIN_SILENCE_MS) {
      parts.push({
        kind: "silence",
        path: "", // filled in by materializeSilence
        durationMs: leadGap,
        startMs: cursorMs,
      });
      cursorMs += leadGap;
    } else if (leadGap <= -OVERRUN_LOG_THRESHOLD_MS) {
      overruns.push({ chunkIndex: i, overrunMs: -leadGap });
      warnings.push(
        `chunk ${i} starts ${-leadGap}ms before previous content ended; later chunks push back`,
      );
      // Do not emit negative silence; keep chunk order and accept push-back.
    }
    // else: leadGap is within [-4, 0] ms of jitter — just chain directly.

    parts.push({
      kind: "chunk",
      path: fittedPath,
      durationMs: fittedDur,
      chunkIndex: i,
      startMs: Math.max(cursorMs, chunk.startMs),
    });
    // cursor advances by the chunk duration; we never rewind.
    cursorMs = Math.max(cursorMs, chunk.startMs) + fittedDur;
  }

  // Tail silence to reach exact video duration.
  const tailMs = videoDurationMs - cursorMs;
  let tailSilenceMs = 0;
  if (tailMs >= MIN_SILENCE_MS) {
    parts.push({
      kind: "silence",
      path: "",
      durationMs: tailMs,
      startMs: cursorMs,
    });
    tailSilenceMs = tailMs;
    cursorMs += tailMs;
  } else if (tailMs <= -OVERRUN_LOG_THRESHOLD_MS) {
    warnings.push(`dub overruns video by ${-tailMs}ms (no tail silence added)`);
  }

  const plannedDurationMs = parts.reduce((n, p) => n + p.durationMs, 0);

  return {
    parts,
    videoDurationMs,
    plannedDurationMs,
    overruns,
    tailSilenceMs,
    warnings,
  };
}

/**
 * Generates (and caches) silence wav files for every silence part in the plan,
 * filling in each part's `path` in place.
 */
export async function materializeSilence(
  plan: TimelinePlan,
  outDir: string,
): Promise<void> {
  for (const part of plan.parts) {
    if (part.kind === "silence" && !part.path) {
      part.path = await getSilence(part.durationMs, outDir);
    }
  }
}

/**
 * Runs ffmpeg concat demuxer to stitch all planned parts into
 * `<outDir>/dubbed.wav`. Writes `<outDir>/timeline/concat.txt` for debugging.
 */
export async function runConcat(
  plan: TimelinePlan,
  outDir: string,
): Promise<string> {
  const timelineDir = resolve(outDir, "timeline");
  mkdirSync(timelineDir, { recursive: true });

  const concatFilePath = resolve(timelineDir, "concat.txt");
  const concatBody = plan.parts
    .map((p) => `file '${p.path.replace(/'/g, "'\\''")}'`)
    .join("\n");
  writeFileSync(concatFilePath, concatBody + "\n");

  const outputPath = resolve(outDir, "dubbed.wav");
  await execFileP("ffmpeg", [
    "-y",
    "-hide_banner",
    "-loglevel",
    "error",
    "-f",
    "concat",
    "-safe",
    "0",
    "-i",
    concatFilePath,
    "-c:a",
    "pcm_s16le",
    "-ar",
    "48000",
    "-ac",
    "1",
    outputPath,
  ]);

  return outputPath;
}

/**
 * High-level orchestration used by the CLI. Reads every fitted wav's duration
 * from disk (source of truth), plans the timeline, materializes silence, and
 * runs the concat.
 */
export async function assembleTimeline(args: {
  chunks: TranslatedChunk[];
  fittedPaths: string[];
  videoDurationMs: number;
  outDir: string;
}): Promise<{ outputPath: string; plan: TimelinePlan; dubbedDurationMs: number }> {
  const fittedDurationsMs = args.fittedPaths.map((p) => wavDurationMs(p));
  const plan = planTimeline({
    chunks: args.chunks,
    fittedPaths: args.fittedPaths,
    fittedDurationsMs,
    videoDurationMs: args.videoDurationMs,
  });
  await materializeSilence(plan, args.outDir);
  const outputPath = await runConcat(plan, args.outDir);
  const dubbedDurationMs = wavDurationMs(outputPath);
  return { outputPath, plan, dubbedDurationMs };
}
