export interface FitPlan {
  chunkIndex: number;
  nativeTargetMs: number;
  effectiveTargetMs: number;
  borrowedMs: number;
}

export type FitStrategy =
  | "noop"
  | "trim-only"
  | "pad" // ratio < 0.97; timeline fills with silence
  | "atempo"
  | "rubberband"
  | "pause-downgrade"
  | "regenerate"
  | "accepted-over"; // last-resort, outside clean range

export type PauseDowngrade = "long→medium" | "medium→short" | "short→dropped";

export interface FitResult {
  chunkIndex: number;
  fittedPath: string;
  rawDurationMs: number; // after Chirp, before trim
  trimmedDurationMs: number; // after silence trim
  finalDurationMs: number;
  nativeTargetMs: number;
  effectiveTargetMs: number;
  borrowedMs: number;
  ratio: number; // finalDurationMs / effectiveTargetMs
  strategies: FitStrategy[]; // in order applied
  stretchRatio: number; // 1.0 if no stretch applied
  regenSpeakingRate?: number;
  pauseDowngrades: PauseDowngrade[];
  warnings: string[];
}

export interface FittingReport {
  videoId: string;
  totalChunks: number;
  byStrategy: Record<FitStrategy, number>;
  stretchWarnings: Array<{
    chunkIndex: number;
    stretchRatio: number;
    warnings: string[];
  }>;
  regenerated: number[];
  downgraded: number[];
  acceptedOver: number[];
  totalTtsRegenCalls: number;
  generatedAt: string;
}
