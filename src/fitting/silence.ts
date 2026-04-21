import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

export interface TrimOptions {
  startDurationSec?: number; // min silence at head to be trimmed
  stopDurationSec?: number; // min silence at tail to be trimmed
  thresholdDb?: number; // dBFS below which is silence
}

/**
 * Run ffmpeg silenceremove on a WAV file.
 *
 * Defaults are conservative for Thai speech:
 *   - 20 ms minimum leading silence to trim  → avoids clipping fricatives
 *   - 50 ms minimum trailing silence to trim → preserves natural decay
 *   - -40 dBFS threshold                     → well below speech, above tape hiss
 */
export async function trimSilence(
  inputPath: string,
  outputPath: string,
  opts: TrimOptions = {},
): Promise<void> {
  const startDur = (opts.startDurationSec ?? 0.02).toFixed(3);
  const stopDur = (opts.stopDurationSec ?? 0.05).toFixed(3);
  const threshold = `${opts.thresholdDb ?? -40}dB`;

  const filter = [
    `silenceremove=start_periods=1:start_duration=${startDur}:start_threshold=${threshold}`,
    `stop_periods=1:stop_duration=${stopDur}:stop_threshold=${threshold}`,
  ].join(":");

  await execFileP("ffmpeg", [
    "-y",
    "-hide_banner",
    "-loglevel",
    "error",
    "-i",
    inputPath,
    "-af",
    filter,
    "-c:a",
    "pcm_s16le",
    "-ar",
    "48000",
    outputPath,
  ]);
}
