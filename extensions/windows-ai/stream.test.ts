import type { Context } from "openclaw/plugin-sdk/llm";
import { beforeEach, expect, it, vi } from "vitest";
import { makeProviderModel } from "../../packages/ai/src/providers/provider-model.test-support.js";
import type { WindowsAiHelper } from "./helper.js";
import { createWindowsAiStream } from "./stream.js";

const helper = { generate: vi.fn<WindowsAiHelper["generate"]>() };
const model = makeProviderModel("openai-completions", "windows-ai", "aion-instruct-preview", {
  reasoning: false,
});
const run = createWindowsAiStream(helper);
const user = (content: Context["messages"][number]["content"]) =>
  ({ role: "user", content, timestamp: 0 }) as Context["messages"][number];
beforeEach(() => vi.clearAllMocks());

it("runs one text turn and passes only supported options", async () => {
  helper.generate.mockResolvedValue("local answer");
  const stream = await run(
    model,
    { systemPrompt: "Be brief.", messages: [user([{ type: "text", text: "Summarize" }])] },
    { temperature: 0.1, maxTokens: 64 },
  );
  const events = await Array.fromAsync(stream, (event) => event.type);
  expect(await stream.result()).toMatchObject({
    stopReason: "stop",
    content: [{ type: "text", text: "local answer" }],
  });
  expect(events).toEqual(["start", "text_start", "text_delta", "text_end", "done"]);
  expect(helper.generate).toHaveBeenCalledWith(
    { prompt: "Summarize", system: "Be brief.", temperature: 0.1 },
    { signal: undefined },
  );
});

it.each([
  [
    "tools",
    { messages: [user("hi")], tools: [{ name: "t", description: "", parameters: {} }] },
    {},
    "cannot call tools",
  ],
  [
    "structured output",
    { messages: [user("hi")] },
    { responseFormat: { type: "object" } },
    "structured",
  ],
  ["multi-turn history", { messages: [user("a"), user("b")] }, {}, "one user message"],
  [
    "images",
    { messages: [user([{ type: "image", data: "", mimeType: "image/png" }])] },
    {},
    "text only",
  ],
  ["empty prompts", { messages: [user(" ")] }, {}, "non-empty"],
] satisfies Array<[string, Context, Record<string, unknown>, string]>)(
  "fails visibly for %s without calling the helper",
  async (_name, context, options, message) => {
    const stream = await run(model, context, options as never);
    expect(await stream.result()).toMatchObject({
      stopReason: "error",
      errorMessage: expect.stringContaining(message),
    });
    expect(helper.generate).not.toHaveBeenCalled();
  },
);
