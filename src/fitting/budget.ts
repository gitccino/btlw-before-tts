import type { TranslatedChunk } from "../types.js";
import type { FitPlan } from "./types.js";

export const MIN_INTERCHUNK_MS = 100;
export const BORROW_CAP_MS = 1500;

/**
 * Compute per-chunk duration budget. The native slot (endMs - startMs) is the
 * baseline; we extend it by borrowing from the silence that sits between this
 * chunk and the next, up to BORROW_CAP_MS, while reserving MIN_INTERCHUNK_MS
 * as breathing room.
 *
 * This turns per-chunk fitting into a timeline-aware one: chunk i may end later
 * than its original endMs as long as it finishes before chunk i+1's startMs.
 */
export function planBudgets(
  chunks: TranslatedChunk[],
  videoDurationMs: number,
): FitPlan[] {
  return chunks.map((chunk, i) => {
    const nativeTargetMs = chunk.endMs - chunk.startMs;
    const nextStartMs = chunks[i + 1]?.startMs ?? videoDurationMs;
    const gapAfter = Math.max(0, nextStartMs - chunk.endMs);
    const available = Math.max(0, gapAfter - MIN_INTERCHUNK_MS);
    const borrowedMs = Math.min(available, BORROW_CAP_MS);

    return {
      chunkIndex: i,
      nativeTargetMs,
      effectiveTargetMs: nativeTargetMs + borrowedMs,
      borrowedMs,
    };
  });
}
