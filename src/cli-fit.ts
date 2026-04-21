import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import pLimit from "p-limit";
import "dotenv/config";
import type { Glossary, PersonaPack, TranslatedChunk } from "./types.js";
import { planBudgets } from "./fitting/budget.js";
import { fitChunk } from "./fitting/fit.js";
import { fallbackTier } from "./tts/pauseRefine.js";
import { pad } from "./tts/synthesize.js";
import {
  writeTo as writeUsage,
  getTotals as getUsageTotals,
} from "./usage/tracker.js";
import type { FitResult, FitStrategy, FittingReport } from "./fitting/types.js";

const CONCURRENCY = 8;

const videoId = process.argv[2];
if (!videoId) {
  console.error("Usage: npx tsx src/cli-fit.ts <videoId>");
  process.exit(1);
}

const outDir = resolve("output", videoId);
if (!existsSync(outDir)) {
  console.error(`Output dir not found: ${outDir}`);
  process.exit(1);
}

// ── load inputs ───────────────────────────────────────────────────────────────
const transcriptPath = resolve(outDir, "transcript.th.json");
if (!existsSync(transcriptPath)) {
  console.error(`Missing ${transcriptPath}`);
  process.exit(1);
}
const chunks = JSON.parse(
  readFileSync(transcriptPath, "utf-8"),
) as TranslatedChunk[];
for (const c of chunks) {
  if (typeof c.thaiTextWithPauses !== "string")
    c.thaiTextWithPauses = c.thaiText;
  if (!Array.isArray(c.pauseGapsMs)) c.pauseGapsMs = [];
}

const glossaryPath = resolve(outDir, "glossary.json");
const glossary: Glossary = existsSync(glossaryPath)
  ? (JSON.parse(readFileSync(glossaryPath, "utf-8")) as Glossary)
  : { entries: [] };

const personaPath = resolve(outDir, "persona.json");
const gender: PersonaPack["gender"] = existsSync(personaPath)
  ? (JSON.parse(readFileSync(personaPath, "utf-8")) as PersonaPack).gender
  : ("unknown" as PersonaPack["gender"]);

// Pause-refinement cache (already produced by cli-tts); if missing we fall back to gap-ms tiers.
const refinedCachePath = resolve(outDir, "pauses.refined.json");
const refinedCache: {
  items?: Record<string, { tieredText?: string }>;
} = existsSync(refinedCachePath)
  ? JSON.parse(readFileSync(refinedCachePath, "utf-8"))
  : {};

// Video duration — we don't download video here, but Stage 3 needs it too.
// For now take the end of the last chunk + a small tail; overwritten by Stage 3
// if a real video is present.
const videoDurationMs =
  chunks.length > 0 ? chunks[chunks.length - 1].endMs + 500 : 0;

// ── sanity check: per-chunk WAVs must exist ───────────────────────────────────
const missing: number[] = [];
chunks.forEach((_, i) => {
  const p = resolve(outDir, "tts", `chunk_${pad(i)}.wav`);
  if (!existsSync(p)) missing.push(i);
});
if (missing.length > 0) {
  console.error(
    `Missing ${missing.length} TTS WAV(s). Run 'npx tsx src/cli-tts.ts ${videoId}' first.`,
  );
  console.error(`First missing: chunk_${pad(missing[0])}.wav`);
  process.exit(1);
}

// ── fit every chunk ───────────────────────────────────────────────────────────
mkdirSync(resolve(outDir, "fitted"), { recursive: true });
const plans = planBudgets(chunks, videoDurationMs);
const limit = pLimit(CONCURRENCY);

console.log(`Fitting: ${chunks.length} chunks → ${outDir}/fitted/`);

const results: FitResult[] = new Array(chunks.length);

await Promise.all(
  chunks.map((chunk, i) =>
    limit(async () => {
      const cached = refinedCache.items?.[String(i)]?.tieredText;
      const tieredText = cached ?? fallbackTier(chunk);
      const ttsWavPath = resolve(outDir, "tts", `chunk_${pad(i)}.wav`);

      results[i] = await fitChunk({
        chunk,
        plan: plans[i],
        ttsWavPath,
        tieredText,
        currentSpeakingRate: 1.0,
        outDir,
        gender,
        glossary,
      });

      // Write per-chunk meta.
      writeFileSync(
        resolve(outDir, "fitted", `chunk_${pad(i)}.meta.json`),
        JSON.stringify(results[i], null, 2),
      );
    }),
  ),
);

// ── roll up the report ────────────────────────────────────────────────────────
const byStrategy = results.reduce(
  (acc, r) => {
    for (const s of r.strategies) acc[s] = (acc[s] ?? 0) + 1;
    return acc;
  },
  {} as Record<FitStrategy, number>,
);

const report: FittingReport = {
  videoId,
  totalChunks: chunks.length,
  byStrategy: byStrategy as Record<FitStrategy, number>,
  stretchWarnings: results
    .filter((r) => r.warnings.length > 0)
    .map((r) => ({
      chunkIndex: r.chunkIndex,
      stretchRatio: r.stretchRatio,
      warnings: r.warnings,
    })),
  regenerated: results
    .filter((r) => r.strategies.includes("regenerate"))
    .map((r) => r.chunkIndex),
  downgraded: results
    .filter((r) => r.strategies.includes("pause-downgrade"))
    .map((r) => r.chunkIndex),
  acceptedOver: results
    .filter((r) => r.strategies.includes("accepted-over"))
    .map((r) => r.chunkIndex),
  totalTtsRegenCalls: results.reduce(
    (n, r) =>
      n +
      r.strategies.filter((s) => s === "regenerate" || s === "pause-downgrade")
        .length,
    0,
  ),
  generatedAt: new Date().toISOString(),
};

writeFileSync(
  resolve(outDir, "fitting.report.json"),
  JSON.stringify(report, null, 2),
);

writeUsage(
  resolve(outDir, "usage.json"),
  process.env.OPENAI_MODEL || "gpt-4.1-mini",
);
const totals = getUsageTotals();

// ── report ────────────────────────────────────────────────────────────────────
console.log(`     strategies: ${JSON.stringify(report.byStrategy)}`);
if (report.regenerated.length > 0)
  console.log(`     regenerated: ${report.regenerated.length} chunks`);
if (report.downgraded.length > 0)
  console.log(`     pause-downgraded: ${report.downgraded.length} chunks`);
if (report.acceptedOver.length > 0)
  console.log(
    `     accepted-over (audibly stretched): ${report.acceptedOver.length} chunks`,
  );
if (report.stretchWarnings.length > 0)
  console.log(`     stretch warnings: ${report.stretchWarnings.length}`);
console.log(
  `     usage so far: $${totals.costUsd.toFixed(4)} (TTS chars: ${totals.ttsCharacters})`,
);
console.log(`Done. Fitted WAVs in ${outDir}/fitted/`);
