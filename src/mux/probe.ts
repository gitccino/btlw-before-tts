import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

export interface VideoStreamInfo {
  codec: string;
  width: number;
  height: number;
  durationMs: number;
}

/**
 * Probe a video file for its primary video-stream codec and format-level
 * duration. Returns millisecond durations to stay consistent with the rest of
 * the pipeline.
 */
export async function probeVideo(filePath: string): Promise<VideoStreamInfo> {
  const { stdout } = await execFileP("ffprobe", [
    "-v",
    "error",
    "-select_streams",
    "v:0",
    "-show_entries",
    "stream=codec_name,width,height:format=duration",
    "-of",
    "json",
    filePath,
  ]);
  const parsed = JSON.parse(stdout) as {
    streams?: Array<{ codec_name?: string; width?: number; height?: number }>;
    format?: { duration?: string };
  };
  const s = parsed.streams?.[0];
  if (!s || !s.codec_name) {
    throw new Error(`probeVideo: no video stream found in ${filePath}`);
  }
  const sec = parseFloat(parsed.format?.duration ?? "0");
  if (!Number.isFinite(sec) || sec <= 0) {
    throw new Error(`probeVideo: invalid duration for ${filePath}`);
  }
  return {
    codec: s.codec_name,
    width: s.width ?? 0,
    height: s.height ?? 0,
    durationMs: Math.round(sec * 1000),
  };
}
