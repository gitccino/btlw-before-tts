import { spawn } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { resolve } from "node:path";

// ── CLI args ──────────────────────────────────────────────────────────────────
const url = process.argv[2];
if (!url) {
  console.error("Usage: npx tsx src/btlw.ts <youtube-url>");
  process.exit(1);
}

// ── Resolve video ID ──────────────────────────────────────────────────────────
// Try to extract from URL first; fall back to scanning output/ for a matching
// info.json after Stage 1 runs.
let videoId = extractVideoId(url);
let outDir = videoId ? resolve("output", videoId) : "";

console.log(`[btlw] Starting pipeline for ${url}`);
if (videoId) console.log(`[btlw] Resolved video ID: ${videoId}`);
else
  console.log(
    `[btlw] Video ID not parseable from URL; will detect after Stage 1`,
  );
console.log();

// ── Stages (sentinels are relative to outDir, computed lazily per stage) ──────
interface Stage {
  num: number;
  name: string;
  script: string;
  sentinel: () => string; // absolute path
  args: () => string[];
}

const stages: Stage[] = [
  {
    num: 1,
    name: "Translation",
    script: "src/cli.ts",
    sentinel: () => resolve(outDir, "transcript.th.json"),
    args: () => [url],
  },
  {
    num: 2,
    name: "TTS Synthesis",
    script: "src/cli-tts.ts",
    sentinel: () => resolve(outDir, "tts", "chunk_000.wav"),
    args: () => [videoId],
  },
  {
    num: 3,
    name: "Duration Fit",
    script: "src/cli-fit.ts",
    sentinel: () => resolve(outDir, "fitted", "chunk_000.wav"),
    args: () => [videoId],
  },
  {
    num: 4,
    name: "Timeline Assembly",
    script: "src/cli-assemble.ts",
    sentinel: () => resolve(outDir, "dubbed.wav"),
    args: () => [videoId],
  },
  {
    num: 5,
    name: "Video Mux",
    script: "src/cli-mux.ts",
    sentinel: () => resolve(outDir, "dubbed.mp4"),
    args: () => [videoId],
  },
];

// ── Run each stage ────────────────────────────────────────────────────────────
for (const stage of stages) {
  // Before stages 2-5, make sure we have a videoId + outDir. If Stage 1 just
  // ran without us having parsed the ID from the URL, discover it now.
  if (stage.num > 1 && !videoId) {
    const discovered = discoverVideoIdFromOutput();
    if (!discovered) {
      console.error(
        `[btlw] Cannot determine videoId after Stage 1. Check output/ manually.`,
      );
      process.exit(1);
    }
    videoId = discovered;
    outDir = resolve("output", videoId);
    console.log(`[btlw] Detected video ID from output/: ${videoId}\n`);
  }

  const sentinelPath = stage.sentinel();
  const rel = videoId
    ? `output/${videoId}/${shortPath(sentinelPath, outDir)}`
    : "(unknown)";

  if (videoId && existsSync(sentinelPath)) {
    console.log(
      `[SKIP] Stage ${stage.num} — ${stage.name.padEnd(18)} (${rel} exists)`,
    );
    continue;
  }

  console.log(
    `[RUN]  Stage ${stage.num} — ${stage.name.padEnd(18)} → ${stage.script} ${stage.args().join(" ")}`,
  );
  const code = await runStage(stage.script, stage.args());
  if (code !== 0) {
    console.error(
      `\n[btlw] Stage ${stage.num} (${stage.name}) failed with exit code ${code}. Stopping.`,
    );
    process.exit(code ?? 1);
  }
  console.log();
}

console.log(`[btlw] Pipeline complete → ${resolve(outDir, "dubbed.mp4")}`);

// ── helpers ───────────────────────────────────────────────────────────────────

function extractVideoId(input: string): string {
  // Accepts:
  //   https://www.youtube.com/watch?v=<id>[&...]
  //   https://youtu.be/<id>[?...]
  //   https://www.youtube.com/shorts/<id>
  //   https://www.youtube.com/embed/<id>
  //   bare <id>
  const patterns = [
    /[?&]v=([A-Za-z0-9_-]{6,})/,
    /youtu\.be\/([A-Za-z0-9_-]{6,})/,
    /\/shorts\/([A-Za-z0-9_-]{6,})/,
    /\/embed\/([A-Za-z0-9_-]{6,})/,
  ];
  for (const re of patterns) {
    const m = input.match(re);
    if (m) return m[1];
  }
  // Bare ID (no slashes, no query chars)
  if (/^[A-Za-z0-9_-]{6,}$/.test(input)) return input;
  return "";
}

function discoverVideoIdFromOutput(): string | null {
  const outputRoot = resolve("output");
  if (!existsSync(outputRoot)) return null;
  // Pick the most recently modified subdir that contains a transcript.th.json.
  const entries = readdirSync(outputRoot, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => {
      const p = resolve(outputRoot, e.name);
      const transcript = resolve(p, "transcript.th.json");
      if (!existsSync(transcript)) return null;
      return { id: e.name, mtime: statSync(transcript).mtimeMs };
    })
    .filter((x): x is { id: string; mtime: number } => x !== null)
    .sort((a, b) => b.mtime - a.mtime);
  return entries[0]?.id ?? null;
}

function shortPath(absolute: string, baseOutDir: string): string {
  if (absolute.startsWith(baseOutDir)) {
    return absolute.slice(baseOutDir.length + 1);
  }
  return absolute;
}

function runStage(script: string, args: string[]): Promise<number> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn("npx", ["tsx", script, ...args], {
      stdio: "inherit",
    });
    child.on("error", rejectPromise);
    child.on("exit", (code) => resolvePromise(code ?? 1));
  });
}
