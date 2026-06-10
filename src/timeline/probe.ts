import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

/**
 * Returns the duration of any ffprobe-readable media file, in milliseconds
 * (rounded to the nearest integer). Throws if the file is unreadable.
 */
export async function probeDurationMs(filePath: string): Promise<number> {
  const { stdout } = await execFileP("ffprobe", [
    "-v",
    "error",
    "-show_entries",
    "format=duration",
    "-of",
    "default=noprint_wrappers=1:nokey=1",
    filePath,
  ]);
  const sec = parseFloat(stdout.trim());
  if (!Number.isFinite(sec) || sec <= 0) {
    throw new Error(`ffprobe returned invalid duration for ${filePath}: "${stdout}"`);
  }
  return Math.round(sec * 1000);
}
