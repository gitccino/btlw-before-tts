import type { PauseDowngrade } from "./types.js";

// Walks the tiered-pause string from the END toward the start, downgrading
// one pause tier at a time until we either (a) exhaust levers or (b) estimate
// we've absorbed enough overshoot.
//
// End-of-clause pauses are less noticeable when shortened — hence reverse order.
// Approximate ms savings per downgrade step (derived from Chirp empirical tests):
//   [pause long]  → [pause]        ~300 ms
//   [pause]       → [pause short]  ~200 ms
//   [pause short] → dropped         ~100 ms
//
// The caller typically applies one downgrade pass, re-synthesizes, remeasures,
// and decides whether to downgrade further.

export interface DowngradePlan {
  text: string;
  downgrades: PauseDowngrade[];
  estimatedSavedMs: number;
}

export function downgradeOnePass(
  tieredText: string,
  overshootMs: number,
): DowngradePlan {
  if (overshootMs <= 0) {
    return { text: tieredText, downgrades: [], estimatedSavedMs: 0 };
  }

  // Locate all pause tags in document order.
  const re = /\[pause(?: short| long)?\]/g;
  const matches: Array<{ index: number; tag: string }> = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(tieredText)) !== null) {
    matches.push({ index: m.index, tag: m[0] });
  }
  if (matches.length === 0) {
    return { text: tieredText, downgrades: [], estimatedSavedMs: 0 };
  }

  // Greedy downgrade from the end; stop once estimatedSaved >= overshoot.
  const replacements = new Map<number, { newTag: string; change: PauseDowngrade; savedMs: number }>();
  let saved = 0;

  for (let i = matches.length - 1; i >= 0; i--) {
    if (saved >= overshootMs) break;
    const { index, tag } = matches[i];

    if (tag === "[pause long]") {
      replacements.set(index, {
        newTag: "[pause]",
        change: "long→medium",
        savedMs: 300,
      });
      saved += 300;
    } else if (tag === "[pause]") {
      replacements.set(index, {
        newTag: "[pause short]",
        change: "medium→short",
        savedMs: 200,
      });
      saved += 200;
    } else if (tag === "[pause short]") {
      // Drop entirely; collapse surrounding whitespace in a second pass.
      replacements.set(index, {
        newTag: "",
        change: "short→dropped",
        savedMs: 100,
      });
      saved += 100;
    }
  }

  if (replacements.size === 0) {
    return { text: tieredText, downgrades: [], estimatedSavedMs: 0 };
  }

  // Reconstruct the string using the original match positions (descending so
  // indices stay valid as we splice).
  let out = tieredText;
  const downgrades: PauseDowngrade[] = [];
  const sorted = Array.from(replacements.entries()).sort((a, b) => b[0] - a[0]);

  for (const [index, { newTag, change }] of sorted) {
    const originalTag = matches.find((x) => x.index === index)!.tag;
    const before = out.slice(0, index);
    const after = out.slice(index + originalTag.length);
    out = before + newTag + after;
    downgrades.unshift(change); // document-order
  }

  // Collapse any double spaces left by dropped markers.
  out = out.replace(/[ \t]{2,}/g, " ").trim();

  return { text: out, downgrades, estimatedSavedMs: saved };
}
