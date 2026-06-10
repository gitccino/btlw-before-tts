export type TimelinePartKind = "silence" | "chunk";

export interface TimelinePart {
  kind: TimelinePartKind;
  path: string; // absolute path to a wav file
  durationMs: number; // rounded-ms actual duration of this piece
  chunkIndex?: number; // set when kind === "chunk"
  startMs: number; // start offset in the assembled timeline (rounded ms)
}

export interface TimelinePlan {
  parts: TimelinePart[];
  videoDurationMs: number;
  plannedDurationMs: number; // sum of all parts' durationMs
  overruns: Array<{ chunkIndex: number; overrunMs: number }>;
  tailSilenceMs: number; // 0 if dub overruns video
  warnings: string[];
}

export interface TimelineReport {
  videoId: string;
  videoDurationMs: number;
  dubbedDurationMs: number;
  deltaMs: number;
  chunkCount: number;
  silenceSegmentCount: number;
  totalSilenceMs: number;
  overruns: Array<{ chunkIndex: number; overrunMs: number }>;
  tailSilenceMs: number;
  warnings: string[];
  generatedAt: string;
}
