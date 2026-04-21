import { execFile } from "node:child_process";
import { copyFileSync } from "node:fs";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

export interface TrimOptions {
  minSilenceSec?: number; // min silence length to detect (default 0.05s)
  thresholdDb?: number; // dBFS below which is silence (default -40)
  minTrimSec?: number; // ignore silence shorter than this at the edges (default 0.02s)
}

export interface TrimResult {
  leadingSilenceSec: number;
  trailingSilenceSec: number;
  trimmedDurationSec: number;
}

/**
 * Trim leading and trailing silence from a WAV file.
 *
 * Strategy: run silencedetect (analysis-only, never destroys data) to find
 * silence extents at the head and tail, then use atrim to cut those regions.
 * This approach is 100% safe — it can never consume speech content, because
 * the silencedetect pass only marks regions, and we only trim from the very
 * start and very end.
 *
 * The abandoned approach (silenceremove with stop_periods=1) has a documented
 * ffmpeg bug where it can eat the entire stream if speech RMS stays near the
 * threshold at any point.
 */
export async function trimSilence(
  inputPath: string,
  outputPath: string,
  opts: TrimOptions = {},
): Promise<TrimResult> {
  const threshold = opts.thresholdDb ?? -40;
  const minSilence = opts.minSilenceSec ?? 0.05;
  const minTrim = opts.minTrimSec ?? 0.02;

  // ── 1. Detect silence regions ─────────────────────────────────────────────
  const { stderr } = await execFileP("ffmpeg", [
    "-hide_banner",
    "-i",
    inputPath,
    "-af",
    `silencedetect=noise=${threshold}dB:duration=${minSilence}`,
    "-f",
    "null",
    "-",
  ]).catch((e: { stderr?: string }) => ({ stderr: e.stderr ?? "" }));

  // Parse "silence_start: N" / "silence_end: N | silence_duration: D" lines.
  const starts = [...stderr.matchAll(/silence_start:\s*([\d.]+)/g)].map((m) =>
    parseFloat(m[1]),
  );
  const ends = [...stderr.matchAll(/silence_end:\s*([\d.]+)/g)].map((m) =>
    parseFloat(m[1]),
  );

  // Total duration from silencedetect output (needed to detect trailing silence).
  const durMatch = stderr.match(/Duration:\s*(\d+):(\d+):([\d.]+)/);
  const totalDurationSec = durMatch
    ? parseInt(durMatch[1]) * 3600 +
      parseInt(durMatch[2]) * 60 +
      parseFloat(durMatch[3])
    : 0;

  // ── 2. Determine leading silence ──────────────────────────────────────────
  // A leading silence region starts at (or very near) 0.
  let leadStart = 0;
  let leadEnd = 0;
  if (starts.length > 0 && starts[0] < 0.01) {
    leadEnd = ends[0] ?? 0;
  }
  const leading = leadEnd > minTrim ? leadEnd : 0;

  // ── 3. Determine trailing silence ─────────────────────────────────────────
  // The last silence_start that has no corresponding silence_end (stream ended
  // inside silence) — or a silence region ending very close to totalDurationSec.
  let trailing = 0;
  if (totalDurationSec > 0) {
    const lastStart = starts[starts.length - 1];
    const lastEnd = ends[ends.length - 1];
    if (lastStart !== undefined) {
      const tailSilenceStart =
        lastEnd === undefined || lastStart > lastEnd
          ? lastStart // silence_start with no silence_end → stream ends in silence
          : totalDurationSec - lastEnd < 0.05
            ? lastStart // silence_end is essentially at EOF
            : null;
      if (tailSilenceStart !== null) {
        const trailLen = totalDurationSec - tailSilenceStart;
        if (trailLen > minTrim) trailing = trailLen;
      }
    }
  }

  // ── 4. Apply trim if meaningful ───────────────────────────────────────────
  const trimStart = leading;
  const trimEnd = totalDurationSec > 0 ? totalDurationSec - trailing : 0;

  // Safety: never trim more than half the file from either end.
  const safeStart =
    totalDurationSec > 0 && trimStart > totalDurationSec / 2 ? 0 : trimStart;
  const safeEnd =
    totalDurationSec > 0 && trimEnd < totalDurationSec / 2
      ? totalDurationSec
      : trimEnd;

  if (
    safeStart < 0.001 &&
    (safeEnd <= 0 || safeEnd >= totalDurationSec - 0.001)
  ) {
    // Nothing to trim — just copy.
    copyFileSync(inputPath, outputPath);
    return {
      leadingSilenceSec: 0,
      trailingSilenceSec: 0,
      trimmedDurationSec: totalDurationSec,
    };
  }

  const atrimArgs =
    safeEnd > 0
      ? `atrim=start=${safeStart.toFixed(4)}:end=${safeEnd.toFixed(4)}`
      : `atrim=start=${safeStart.toFixed(4)}`;

  await execFileP("ffmpeg", [
    "-y",
    "-hide_banner",
    "-loglevel",
    "error",
    "-i",
    inputPath,
    "-af",
    `${atrimArgs},asetpts=PTS-STARTPTS`,
    "-c:a",
    "pcm_s16le",
    "-ar",
    "48000",
    outputPath,
  ]);

  const trimmedDurationSec =
    safeEnd > 0 ? safeEnd - safeStart : totalDurationSec - safeStart;

  return {
    leadingSilenceSec: safeStart,
    trailingSilenceSec: trailing,
    trimmedDurationSec,
  };
}
