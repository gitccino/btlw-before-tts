import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

export interface MuxOptions {
  videoPath: string;
  audioPath: string;
  outputPath: string;
  audioBitrateKbps?: number; // default 192
}

export interface MuxOutcome {
  videoReencoded: boolean;
}

const COPY_INCOMPAT_PATTERNS = [
  /codec .* not currently supported in container/i,
  /Could not find tag for codec/i,
  /Invalid data found when processing input/i,
];

/**
 * Remuxes the video stream from `videoPath` with the audio from `audioPath`
 * into a single mp4 at `outputPath`. Audio is re-encoded to AAC LC with
 * stereo upmix; video is stream-copied.
 *
 * If `-c:v copy` fails due to a container incompatibility, transparently
 * retries once with `-c:v libx264` and reports `videoReencoded: true`.
 */
export async function muxReplace(opts: MuxOptions): Promise<MuxOutcome> {
  const bitrate = opts.audioBitrateKbps ?? 192;

  // ── Primary attempt: video stream-copy ──────────────────────────────────────
  try {
    await runFfmpeg(opts, /*reencodeVideo*/ false, bitrate);
    return { videoReencoded: false };
  } catch (err) {
    const stderr = extractStderr(err);
    if (!isCopyIncompatibility(stderr)) throw err;
    // fall through to re-encode retry
  }

  // ── Fallback: re-encode video with libx264 ──────────────────────────────────
  await runFfmpeg(opts, /*reencodeVideo*/ true, bitrate);
  return { videoReencoded: true };
}

async function runFfmpeg(
  opts: MuxOptions,
  reencodeVideo: boolean,
  bitrateKbps: number,
): Promise<void> {
  const videoCodecArgs = reencodeVideo
    ? [
        "-c:v",
        "libx264",
        "-preset",
        "medium",
        "-crf",
        "18",
        "-pix_fmt",
        "yuv420p",
      ]
    : ["-c:v", "copy"];

  await execFileP("ffmpeg", [
    "-y",
    "-hide_banner",
    "-loglevel",
    "error",
    "-i",
    opts.videoPath,
    "-i",
    opts.audioPath,
    "-map",
    "0:v:0",
    "-map",
    "1:a:0",
    ...videoCodecArgs,
    "-c:a",
    "aac",
    "-b:a",
    `${bitrateKbps}k`,
    "-ac",
    "2",
    "-ar",
    "48000",
    "-movflags",
    "+faststart",
    "-shortest",
    opts.outputPath,
  ]);
}

function extractStderr(err: unknown): string {
  if (err && typeof err === "object" && "stderr" in err) {
    return String((err as { stderr?: unknown }).stderr ?? "");
  }
  return "";
}

function isCopyIncompatibility(stderr: string): boolean {
  return COPY_INCOMPAT_PATTERNS.some((re) => re.test(stderr));
}
