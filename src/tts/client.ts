import { TextToSpeechClient } from "@google-cloud/text-to-speech";

const apiKey = process.env.GOOGLE_TTS_API_KEY;

// Bangkok-local endpoint for lowest latency. Falls back to global automatically
// if the regional endpoint is unreachable from your network.
export const ttsClient = new TextToSpeechClient({
  apiEndpoint: "asia-southeast1-texttospeech.googleapis.com",
  apiKey,
});

const VOICE_FEMALE = "th-TH-Chirp3-HD-Achernar";
const VOICE_MALE = "th-TH-Chirp3-HD-Achird";

export function getVoiceName(gender: "male" | "female" | "unknown"): string {
  return gender === "female" ? VOICE_FEMALE : VOICE_MALE;
}

export const LANGUAGE_CODE = "th-TH";

// 48kHz LINEAR16 mono — matches typical video audio, avoids downstream resampling.
export const SAMPLE_RATE_HZ = 48_000;
export const AUDIO_ENCODING = "LINEAR16" as const;
