import { execFile } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

const SAMPLE_RATE = 48000;

/**
 * Ensures a silence wav of the given duration exists at
 * `<outDir>/timeline/silence_<ms>.wav`, and returns its absolute path.
 *
 * Silence files are 48 kHz mono pcm_s16le to match fitted chunk WAVs so the
 * ffmpeg concat demuxer can stitch them together without sample-format
 * conversions.
 *
 * In-process cache dedupes repeated requests within a single CLI run.
 */
const cache = new Map<number, string>();

export async function getSilence(
  durationMs: number,
  outDir: string,
): Promise<string> {
  const rounded = Math.max(0, Math.round(durationMs));
  if (rounded === 0) {
    throw new Error("getSilence: durationMs must be >= 1 after rounding");
  }
  const cached = cache.get(rounded);
  if (cached) return cached;

  const dir = resolve(outDir, "timeline");
  mkdirSync(dir, { recursive: true });
  const path = resolve(dir, `silence_${rounded}.wav`);

  if (!existsSync(path)) {
    const durSec = (rounded / 1000).toFixed(4);
    await execFileP("ffmpeg", [
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      `anullsrc=r=${SAMPLE_RATE}:cl=mono`,
      "-t",
      durSec,
      "-c:a",
      "pcm_s16le",
      path,
    ]);
  }

  cache.set(rounded, path);
  return path;
}
