import { copyFileSync, mkdirSync, unlinkSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { Glossary, TranslatedChunk } from "../types.js";
import { prepareTtsInput } from "../tts/textPrep.js";
import { synthesizeChunk } from "../tts/synthesize.js";
import type {
  FitPlan,
  FitResult,
  FitStrategy,
  PauseDowngrade,
} from "./types.js";
import { wavDurationMs } from "./probe.js";
import { trimSilence } from "./silence.js";
import { stretch } from "./stretch.js";
import { downgradeOnePass } from "./downgrade.js";

const NOOP_LOW = 0.97;
const NOOP_HIGH = 1.03;
const ATEMPO_CLEAN_CEILING_CHECK = 1.1; // above this we prefer pause-downgrade over pure stretch
const DOWNGRADE_CEILING = 1.3; // above this, regenerate
const MAX_REGEN_STEPS = 3;
const MAX_DOWNGRADE_PASSES = 2;
const SPEAKING_RATE_STEP = 0.25;
const SPEAKING_RATE_CAP = 1.75;

export interface FitContext {
  chunk: TranslatedChunk;
  plan: FitPlan;
  ttsWavPath: string; // current source WAV (may be replaced by regen)
  tieredText: string; // current tiered-pause text (may be downgraded)
  currentSpeakingRate: number;
  outDir: string;
  gender: "male" | "female" | "unknown";
  glossary: Glossary;
}

export async function fitChunk(ctx: FitContext): Promise<FitResult> {
  const fittedDir = resolve(ctx.outDir, "fitted");
  const fittedPath = resolve(
    fittedDir,
    `chunk_${pad(ctx.plan.chunkIndex)}.wav`,
  );
  mkdirSync(fittedDir, { recursive: true });

  const strategies: FitStrategy[] = [];
  const pauseDowngrades: PauseDowngrade[] = [];
  const warnings: string[] = [];
  let stretchRatio = 1.0;
  let regenSpeakingRate: number | undefined;
  let downgradePasses = 0;
  let regenSteps = 0;
  let tieredText = ctx.tieredText;
  let sourceWav = ctx.ttsWavPath;

  const rawDurationMs = wavDurationMs(sourceWav);

  // ── Step 1: silence trim ───────────────────────────────────────────────────
  const trimmedPath = resolve(
    fittedDir,
    `chunk_${pad(ctx.plan.chunkIndex)}.trimmed.wav`,
  );
  const trimResult = await trimSilence(sourceWav, trimmedPath);
  const trimmedDurationMs = Math.round(trimResult.trimmedDurationSec * 1000);
  if (
    trimResult.leadingSilenceSec > 0.02 ||
    trimResult.trailingSilenceSec > 0.02
  ) {
    strategies.push("trim-only");
  }
  sourceWav = trimmedPath;

  // ── Ladder loop ─────────────────────────────────────────────────────────────
  // Each iteration may invoke one of: noop / pad / stretch / pause-downgrade / regenerate.
  // We loop because downgrade + regenerate both require re-measurement.
  let currentDurationMs = trimmedDurationMs;

  while (true) {
    const ratio = currentDurationMs / ctx.plan.effectiveTargetMs;

    // Noop
    if (ratio >= NOOP_LOW && ratio <= NOOP_HIGH) {
      if (
        strategies.length === 0 ||
        strategies[strategies.length - 1] === "trim-only"
      ) {
        strategies.push("noop");
      }
      copyAs(sourceWav, fittedPath);
      return result({
        finalDurationMs: currentDurationMs,
        ratio,
      });
    }

    // Short → pad (leave audio unchanged; timeline assembly fills the rest)
    if (ratio < NOOP_LOW) {
      strategies.push("pad");
      copyAs(sourceWav, fittedPath);
      return result({
        finalDurationMs: currentDurationMs,
        ratio,
      });
    }

    // Gentle stretch range → stretch
    if (ratio <= ATEMPO_CLEAN_CEILING_CHECK) {
      const r = await stretch(sourceWav, fittedPath, ratio);
      strategies.push(r.filter === "rubberband" ? "rubberband" : "atempo");
      stretchRatio = ratio;
      if (r.overCleanCeiling) {
        warnings.push(
          `stretch ratio ${ratio.toFixed(3)} above clean ceiling for ${r.filter}`,
        );
      }
      const finalMs = wavDurationMs(fittedPath);
      return result({
        finalDurationMs: finalMs,
        ratio: finalMs / ctx.plan.effectiveTargetMs,
      });
    }

    // 1.10–1.30 → try pause-downgrade first (cheaper in perceptual quality than heavy stretch)
    if (ratio <= DOWNGRADE_CEILING && downgradePasses < MAX_DOWNGRADE_PASSES) {
      const overshootMs = currentDurationMs - ctx.plan.effectiveTargetMs;
      const plan = downgradeOnePass(tieredText, overshootMs);
      if (plan.downgrades.length > 0) {
        tieredText = plan.text;
        pauseDowngrades.push(...plan.downgrades);
        strategies.push("pause-downgrade");
        downgradePasses++;

        // Re-synthesize with the downgraded text at the current speaking rate.
        const input = prepareTtsInput(ctx.chunk, ctx.glossary, tieredText);
        const synth = await synthesizeChunk(
          ctx.plan.chunkIndex,
          input,
          ctx.outDir,
          ctx.gender,
          ctx.currentSpeakingRate,
        );
        sourceWav = synth.wavPath;
        // Re-trim and loop.
        const reTrim = await trimSilence(sourceWav, trimmedPath);
        currentDurationMs = Math.round(reTrim.trimmedDurationSec * 1000);
        sourceWav = trimmedPath;
        continue;
      }
      // No downgrades available — fall through to stretch within ceiling, or escalate.
    }

    // > 1.30 OR exhausted downgrades → regenerate at higher speaking rate
    if (ratio > DOWNGRADE_CEILING && regenSteps < MAX_REGEN_STEPS) {
      const nextRate = Math.min(
        SPEAKING_RATE_CAP,
        ctx.currentSpeakingRate + SPEAKING_RATE_STEP,
      );
      if (nextRate > ctx.currentSpeakingRate) {
        ctx.currentSpeakingRate = nextRate;
        regenSpeakingRate = nextRate;
        strategies.push("regenerate");
        regenSteps++;

        const input = prepareTtsInput(ctx.chunk, ctx.glossary, tieredText);
        const synth = await synthesizeChunk(
          ctx.plan.chunkIndex,
          input,
          ctx.outDir,
          ctx.gender,
          nextRate,
        );
        sourceWav = synth.wavPath;
        const regenTrim = await trimSilence(sourceWav, trimmedPath);
        currentDurationMs = Math.round(regenTrim.trimmedDurationSec * 1000);
        sourceWav = trimmedPath;
        continue;
      }
    }

    // Last resort: stretch with whatever filter, accept any warning.
    const r = await stretch(sourceWav, fittedPath, ratio);
    strategies.push(r.filter === "rubberband" ? "rubberband" : "atempo");
    stretchRatio = ratio;
    if (r.overCleanCeiling) {
      strategies.push("accepted-over");
      warnings.push(
        `accepted-over: final ratio ${ratio.toFixed(3)} exceeds clean ceiling of ${r.filter}`,
      );
    }
    const finalMs = wavDurationMs(fittedPath);
    return result({
      finalDurationMs: finalMs,
      ratio: finalMs / ctx.plan.effectiveTargetMs,
    });
  }

  function result(args: { finalDurationMs: number; ratio: number }): FitResult {
    // Clean up intermediate trimmed file if it still exists separate from fittedPath.
    if (existsSync(trimmedPath) && trimmedPath !== fittedPath) {
      try {
        unlinkSync(trimmedPath);
      } catch {
        /* best-effort */
      }
    }
    return {
      chunkIndex: ctx.plan.chunkIndex,
      fittedPath,
      rawDurationMs,
      trimmedDurationMs,
      finalDurationMs: args.finalDurationMs,
      nativeTargetMs: ctx.plan.nativeTargetMs,
      effectiveTargetMs: ctx.plan.effectiveTargetMs,
      borrowedMs: ctx.plan.borrowedMs,
      ratio: args.ratio,
      strategies,
      stretchRatio,
      regenSpeakingRate,
      pauseDowngrades,
      warnings,
    };
  }
}

function copyAs(src: string, dst: string): void {
  if (src === dst) return;
  mkdirSync(dirname(dst), { recursive: true });
  // Use rename when src is a scratch file; copy otherwise. Since we're called
  // with the (possibly-trimmed) source WAV that lives in fitted/, rename is
  // usually fine but copy is safer (original may be referenced elsewhere).
  copyFileSync(src, dst);
}

function pad(n: number): string {
  return String(n).padStart(3, "0");
}
