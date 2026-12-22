import {
  createRequestCaptureJsonFetch,
  installPinnedHostnameTestHooks,
} from "openclaw/plugin-sdk/test-media-understanding";
import { assert, expect, it, vi } from "vitest";
import { openaiMediaUnderstandingProvider } from "./media-understanding-provider.js";

vi.mock("./model-profiles/batch-transcription.generated.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./model-profiles/batch-transcription.generated.js")>()),
  OPENAI_BATCH_TRANSCRIPTION_DEFAULTS: { prompt: { text: "Changed instruction." } },
}));

installPinnedHostnameTestHooks();

const audio = {
  apiKey: "fixture-key",
  buffer: Buffer.from("audio"),
  fileName: "voice.wav",
  mime: "audio/wav",
  timeoutMs: 1000,
};

it.each([
  [undefined, "Changed instruction."],
  [" Ada ", "Changed instruction.\nSpelling and context: Ada"],
] as const)("uses the changed Astra instruction with hint %j", async (prompt, text) => {
  const { fetchFn, getRequest } = createRequestCaptureJsonFetch({
    status: "completed",
    output: [
      { type: "message", status: "completed", content: [{ type: "output_text", text: "Ada" }] },
    ],
  });
  await openaiMediaUnderstandingProvider.transcribeAudio!({
    ...audio,
    model: "gpt-6.3-astra",
    prompt,
    fetchFn,
  });
  const { url, init } = getRequest();
  expect(url).toBe("https://api.openai.com/v1/responses");
  assert(url);
  expect(await new Request(url, init).json()).toHaveProperty("input.0.content.1", {
    type: "input_text",
    text,
  });
});

it.each([
  {
    options: { language: "auto" },
    fields: { model: "gpt-transcribe", response_format: "json" },
  },
  {
    options: { model: "gpt-6.3-astra-preview", prompt: " Ada ", language: "en" },
    fields: { model: "gpt-6.3-astra-preview", prompt: "Ada", language: "en" },
  },
])("keeps $fields.model multipart without Astra instructions", async ({ options, fields }) => {
  const { fetchFn, getRequest } = createRequestCaptureJsonFetch({ text: "Ada" });
  await openaiMediaUnderstandingProvider.transcribeAudio!({ ...audio, ...options, fetchFn });
  const { url, init } = getRequest();
  expect(url).toBe("https://api.openai.com/v1/audio/transcriptions");
  assert(url);
  const request = new Request(url, init);
  const wire = await request.clone().text();
  expect(wire).toContain('name="file"; filename="voice.wav"');
  expect(wire).toMatch(/content-type: audio\/wav\r?\n/i);
  const form = await request.formData();
  const file = form.get("file");
  assert(file && typeof file !== "string");
  expect(await file.text()).toBe("audio");
  form.delete("file");
  expect(Object.fromEntries(form)).toEqual(fields);
});
