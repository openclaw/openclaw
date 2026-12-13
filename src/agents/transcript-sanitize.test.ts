import { expect, it } from "vitest";
import { castAgentMessage } from "./test-helpers/agent-message-fixtures.js";
import { sanitizeTranscriptMessage } from "./transcript-sanitize.js";

const image =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAARcnVOZAAAAKIDABCDEFGHIJKLMNOP8JJRuAAAAABJRU5ErkJggg==";
const ciphertext =
  "gAAAAABpQnQrXzzZqcAfo3unbAY-ku84xgsvB0fpLkbDvSh3WS5qzfSCmcgwr8_abcdefghijvK2RyV2GQ4ohzcfYwhRwTvY76TvR7Tvr_";
// Gemini through OpenRouter joins a base64 ciphertext and a base64url segment with a dot.
const geminiToken = "c3ludGhldGlj+Y2lwaGVy/dGV4dA.eyJmaXh0dXJlIjp0cnVlfQ";
const route = { provider: "openai", api: "openai-responses", model: "test-model" };
const anthropicRoute = { provider: "anthropic", api: "anthropic-messages" };
const replay = {
  ...route,
  v: 1,
  type: "openai-responses-retained-compaction",
  id: "cmp_1",
  data: ciphertext,
  baseUrlHash: "ozhevd1smnk8s",
};

const sanitize = (message: unknown) => sanitizeTranscriptMessage(castAgentMessage(message));
function sanitizeAssistant(content: unknown[], overrides: Record<string, unknown> = {}) {
  return sanitize({ role: "assistant", ...route, content, ...overrides });
}
function sanitizeReplay(overrides: Record<string, unknown>) {
  return sanitizeAssistant([], { providerReplay: { ...replay, ...overrides } });
}
const text = (value: string) => ({ type: "text", text: value });
const toolCall = (command = "API_TOKEN=sk-abcdef1234567890xyz") => ({
  type: "toolCall",
  id: "call_1",
  name: "exec",
  arguments: { command },
});

it("preserves secret-shaped text, tool arguments, details, and sender metadata", () => {
  const source = "API_TOKEN = computeToken()\nAPI_KEY=sk-abcdef1234567890xyz";
  const messages = [
    { role: "user", content: source, __openclaw: { senderId: "person", humanMentions: [] } },
    { role: "assistant", content: [text(source), toolCall(source)] },
    {
      role: "toolResult",
      toolCallId: "call_1",
      toolName: "read",
      content: [text(source)],
      details: { apiKey: "plainsecretvalue123", password: "hunter2" },
    },
  ];
  for (const message of messages) {
    expect(sanitize(message)).toBe(message);
  }
});

it("normalizes circular result structures without masking their string fields", () => {
  const details: Record<string, unknown> = { apiKey: "plainsecretvalue123" };
  details.self = details;
  expect(sanitize({ role: "toolResult", content: [], details })).toHaveProperty("details", {
    apiKey: "plainsecretvalue123",
    self: "[Circular]",
  });
  expect(details.self).toBe(details);
});

it("canonicalizes inline image MIME and data URLs while preserving adjacent text", () => {
  const content = [
    text("sk-abcdef1234567890xyz"),
    { type: "image", data: image, mimeType: "image/jpeg" },
    { type: "image_url", image_url: { url: `data:image/png;charset=utf-8;base64,${image}` } },
  ];
  expect(sanitize({ role: "toolResult", content })).toHaveProperty("content", [
    text("sk-abcdef1234567890xyz"),
    { type: "image", data: image, mimeType: "image/png" },
    { type: "image_url", image_url: { url: `data:image/png;base64,${image}` } },
  ]);
});

it.each([
  { content: undefined },
  { content: [] },
  { content: [{ type: "reasoning_text", text: "not part of replay" }] },
])("canonicalizes Responses reasoning and retains empty containers: %j", ({ content }) => {
  const thinkingSignature = JSON.stringify({
    type: "reasoning",
    id: "rs_1",
    summary: [{ type: "summary_text", text: "not part of replay" }],
    content,
    encrypted_content: ciphertext,
    status: "completed",
    extra: "not part of replay",
  });
  const result = sanitizeAssistant([{ type: "thinking", thinking: "", thinkingSignature }]);
  const emptyContent = content?.length === 0 ? ',"content":[]' : "";
  expect(result).toHaveProperty(
    "content.0.thinkingSignature",
    `{"id":"rs_1","type":"reasoning","summary":[]${emptyContent},` +
      `"status":"completed","encrypted_content":"${ciphertext}"}`,
  );
});

it.each([ciphertext, geminiToken])(
  "canonicalizes OpenAI-compatible tool reasoning without changing arguments: %s",
  (data) => {
    const signature = { type: "reasoning.encrypted", data, format: null };
    const call = {
      ...toolCall(),
      thoughtSignature: JSON.stringify({ ...signature, extra: "discarded" }),
    };
    const result = sanitizeAssistant([call], { api: "openai-completions" });
    expect(result).toHaveProperty("content.0", {
      ...toolCall(),
      thoughtSignature: JSON.stringify(signature),
    });
  },
);

it("keeps the stored bytes of tool reasoning with nothing to drop", () => {
  // Provider key order, as the stream tracker stores the record.
  const thoughtSignature = JSON.stringify({
    type: "reasoning.encrypted",
    data: geminiToken,
    format: "google-gemini-v1",
    id: "call_1",
    index: 0,
  });
  const result = sanitizeAssistant([{ ...toolCall(), thoughtSignature }], {
    api: "openai-completions",
  });
  expect(result).toHaveProperty("content.0.thoughtSignature", thoughtSignature);
});

it.each([
  { type: "openai-responses-retained-compaction" },
  { type: "openai-responses-compaction", replayIndex: 0 },
  { type: "anthropic-compaction", ...anthropicRoute, replayIndex: 0 },
])("drops a stored provider compaction checkpoint: %j", (override) => {
  expect(sanitizeReplay(override)).not.toHaveProperty("providerReplay");
});
