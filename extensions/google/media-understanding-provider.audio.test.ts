import {
  createRequestCaptureJsonFetch,
  installPinnedHostnameTestHooks,
} from "openclaw/plugin-sdk/test-media-understanding";
import { assert, expect, it, vi } from "vitest";
import { googleMediaUnderstandingProvider } from "./media-understanding-provider.js";

vi.mock("./model-profiles/batch-transcription.generated.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./model-profiles/batch-transcription.generated.js")>()),
  GOOGLE_BATCH_TRANSCRIPTION_DEFAULTS: { prompt: { text: "Write the spoken words." } },
}));

installPinnedHostnameTestHooks();

it.each([
  { method: "transcribeAudio", expected: "Write the spoken words." },
  {
    method: "transcribeAudio",
    prompt: "   ",
    language: " pt-BR ",
    model: "gemini-transcribe-1",
    expected: "Write the spoken words.",
    generationConfig: { audioTranscriptionConfig: { languageCodes: ["pt-BR"] } },
  },
  {
    method: "transcribeAudio",
    prompt: "   ",
    language: "pt-BR",
    model: "gemini-transcribe-1",
    query: { thinkingLevel: "low" },
    expected: "Write the spoken words.",
    generationConfig: {
      audioTranscriptionConfig: { languageCodes: ["pt-BR"] },
      thinkingConfig: { thinkingLevel: "low" },
    },
  },
  {
    method: "transcribeAudio",
    prompt: " Keep speaker labels. ",
    language: "   ",
    expected: "Keep speaker labels.",
  },
  { method: "describeVideo", expected: "Describe the video." },
] as const)("sends $expected for $method after an audio profile change", async (row) => {
  const { fetchFn, getRequest } = createRequestCaptureJsonFetch({
    candidates: [{ content: { parts: [{ text: "Answer" }] } }],
  });
  const audio = row.method === "transcribeAudio";
  await googleMediaUnderstandingProvider[row.method]({
    buffer: Buffer.from("fixture"),
    fileName: audio ? "clip.wav" : "clip.mp4",
    apiKey: "test-key",
    timeoutMs: 1500,
    fetchFn,
    ...("model" in row ? { model: row.model } : {}),
    ...("prompt" in row ? { prompt: row.prompt, language: row.language } : {}),
    ...("query" in row ? { query: row.query } : {}),
  });
  const { init } = getRequest();
  assert(typeof init?.body === "string", "Expected a JSON string request body");
  expect(JSON.parse(init.body)).toEqual({
    ...("generationConfig" in row ? { generationConfig: row.generationConfig } : {}),
    contents: [
      {
        role: "user",
        parts: [
          { text: row.expected },
          { inline_data: { mime_type: audio ? "audio/wav" : "video/mp4", data: "Zml4dHVyZQ==" } },
        ],
      },
    ],
  });
});
