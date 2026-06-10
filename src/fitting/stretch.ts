import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

// Clean ceilings above which listeners start to notice "rushed" or "buzzy" artifacts.
export const ATEMPO_CLEAN_CEILING = 1.15;
export const RUBBERBAND_CLEAN_CEILING = 1.3;

// atempo per-filter range; outside this we chain.
const ATEMPO_MIN = 0.5;
const ATEMPO_MAX = 2.0;

let rubberbandProbe: boolean | null = null;

export async function hasRubberband(): Promise<boolean> {
  if (process.env.BTLW_DISABLE_RUBBERBAND === "1") return false;
  if (rubberbandProbe !== null) return rubberbandProbe;
  try {
    const { stdout } = await execFileP("ffmpeg", [
      "-hide_banner",
      "-filters",
    ]);
    rubberbandProbe = /(^|\s)rubberband(\s|$)/m.test(stdout);
  } catch {
    rubberbandProbe = false;
  }
  return rubberbandProbe;
}

export interface StretchResult {
  filter: "rubberband" | "atempo";
  ratio: number;
  overCleanCeiling: boolean;
}

/**
 * Stretch/compress audio duration by `ratio`:
 *   ratio > 1.0 → faster (shorter)
 *   ratio < 1.0 → slower (longer)
 *
 * Prefers rubberband (formant-preserving) when available, falls back to atempo.
 */
export async function stretch(
  inputPath: string,
  outputPath: string,
  ratio: number,
): Promise<StretchResult> {
  if (!isFinite(ratio) || ratio <= 0) {
    throw new Error(`stretch: invalid ratio ${ratio}`);
  }

  const useRubberband = await hasRubberband();
  const filter = useRubberband ? "rubberband" : "atempo";
  const ceiling = useRubberband
    ? RUBBERBAND_CLEAN_CEILING
    : ATEMPO_CLEAN_CEILING;
  const overCleanCeiling = ratio > ceiling || ratio < 1 / ceiling;

  const filterArg = useRubberband
    ? `rubberband=tempo=${ratio.toFixed(4)}:formant=preserved`
    : buildAtempoChain(ratio);

  await execFileP("ffmpeg", [
    "-y",
    "-hide_banner",
    "-loglevel",
    "error",
    "-i",
    inputPath,
    "-af",
    filterArg,
    "-c:a",
    "pcm_s16le",
    "-ar",
    "48000",
    outputPath,
  ]);

  return { filter, ratio, overCleanCeiling };
}

// atempo's per-filter range is [0.5, 2.0]. Chain filters for extreme ratios.
function buildAtempoChain(ratio: number): string {
  const factors: number[] = [];
  let r = ratio;

  while (r > ATEMPO_MAX) {
    factors.push(ATEMPO_MAX);
    r /= ATEMPO_MAX;
  }
  while (r < ATEMPO_MIN) {
    factors.push(ATEMPO_MIN);
    r /= ATEMPO_MIN;
  }
  factors.push(r);

  return factors.map((f) => `atempo=${f.toFixed(4)}`).join(",");
}
