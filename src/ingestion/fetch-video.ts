import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const VIDEO_CANDIDATES = (id: string) => [
  `${id}.mp4`,
  "video.mp4",
  `${id}.webm`,
  "video.webm",
  `${id}.mkv`,
  "video.mkv",
];

const AUDIO_ONLY_CANDIDATES = (id: string) => [
  "audio.m4a",
  `${id}.m4a`,
  `${id}.mp3`,
];

/**
 * Returns the first local video container found in `outDir`. Audio-only
 * files are NOT included — muxing requires a real video stream.
 */
export function findLocalVideo(outDir: string, videoId: string): string | null {
  for (const name of VIDEO_CANDIDATES(videoId)) {
    const p = resolve(outDir, name);
    if (existsSync(p)) return p;
  }
  return null;
}

/**
 * Returns any local media file that carries the video's total duration —
 * includes video containers AND audio-only files (e.g. audio.m4a left by
 * the Whisper-fallback ingestion path). Useful for Stage 4, which only
 * needs a duration, not a real video stream.
 */
export function findLocalMedia(outDir: string, videoId: string): string | null {
  for (const name of [
    ...VIDEO_CANDIDATES(videoId),
    ...AUDIO_ONLY_CANDIDATES(videoId),
  ]) {
    const p = resolve(outDir, name);
    if (existsSync(p)) return p;
  }
  return null;
}

/**
 * Reads the YouTube URL from the ingestion-stage info.json.
 */
export function readWebpageUrl(outDir: string, videoId: string): string | null {
  const infoPath = resolve(outDir, `${videoId}.info.json`);
  if (!existsSync(infoPath)) return null;
  try {
    const info = JSON.parse(readFileSync(infoPath, "utf-8")) as {
      webpage_url?: string;
      original_url?: string;
    };
    return info.webpage_url ?? info.original_url ?? null;
  } catch {
    return null;
  }
}

/**
 * Downloads the video to `<outDir>/<videoId>.mp4` via yt-dlp, streaming
 * progress output live to the parent terminal. Idempotent: if the expected
 * file already exists, returns immediately.
 */
export async function downloadVideoMp4(
  url: string,
  videoId: string,
  outDir: string,
): Promise<string> {
  const expected = resolve(outDir, `${videoId}.mp4`);
  if (existsSync(expected)) return expected;

  const template = resolve(outDir, `${videoId}.%(ext)s`);
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const child = spawn(
      "yt-dlp",
      [
        "--newline",
        "-f",
        "bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/best",
        "--merge-output-format",
        "mp4",
        "-o",
        template,
        url,
      ],
      { stdio: "inherit" },
    );
    child.on("error", rejectPromise);
    child.on("exit", (code) => {
      if (code === 0) resolvePromise();
      else rejectPromise(new Error(`yt-dlp exited with code ${code}`));
    });
  });
  if (!existsSync(expected)) {
    throw new Error(
      `yt-dlp completed but ${expected} was not produced; check the output folder.`,
    );
  }
  return expected;
}
