import { readFileSync } from "node:fs";

export interface WavInfo {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  dataBytes: number;
  durationMs: number;
}

/**
 * Parse a canonical RIFF/WAVE header to extract sample info + compute duration.
 * Handles extra chunks (LIST, INFO, fact, etc.) before "data".
 *
 * Much faster than spawning ffprobe per chunk; zero external deps.
 */
export function wavInfo(buf: Buffer): WavInfo {
  if (buf.length < 44) throw new Error("wavInfo: buffer too small for a WAV header");
  if (buf.toString("ascii", 0, 4) !== "RIFF")
    throw new Error("wavInfo: not a RIFF file");
  if (buf.toString("ascii", 8, 12) !== "WAVE")
    throw new Error("wavInfo: not a WAVE file");

  let offset = 12;
  let sampleRate = 0;
  let channels = 0;
  let bitsPerSample = 0;
  let dataBytes = 0;

  while (offset + 8 <= buf.length) {
    const id = buf.toString("ascii", offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const body = offset + 8;

    if (id === "fmt ") {
      channels = buf.readUInt16LE(body + 2);
      sampleRate = buf.readUInt32LE(body + 4);
      bitsPerSample = buf.readUInt16LE(body + 14);
    } else if (id === "data") {
      dataBytes = size;
      break;
    }

    // RIFF chunks are word-aligned.
    offset = body + size + (size % 2);
  }

  if (!sampleRate || !channels || !bitsPerSample) {
    throw new Error("wavInfo: fmt chunk missing required fields");
  }
  if (!dataBytes) {
    throw new Error("wavInfo: data chunk not found");
  }

  const bytesPerSecond = sampleRate * channels * (bitsPerSample / 8);
  const durationMs = Math.round((dataBytes / bytesPerSecond) * 1000);

  return { sampleRate, channels, bitsPerSample, dataBytes, durationMs };
}

export function wavDurationMs(path: string): number {
  // Read only the first 1 MB — plenty for any header plus finding the "data" chunk.
  // If the file is smaller, readFileSync returns the whole file; Node silently handles it.
  const buf = readFileSync(path);
  return wavInfo(buf).durationMs;
}
