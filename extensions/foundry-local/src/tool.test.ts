import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import { createAssistantMessageEventStream, type AssistantMessage } from "openclaw/plugin-sdk/llm";
import type { OpenClawConfig, OpenClawPluginToolContext } from "openclaw/plugin-sdk/plugin-entry";
import { afterEach, assert, beforeEach, expect, it, vi } from "vitest";
import { createFoundryLocalTool, FOUNDRY_LOCAL_TOOL_TIMEOUT_MS } from "./tool.js";

const provider = {
  baseUrl: "http://127.0.0.1:0/v1",
  api: "openai-completions",
  models: [
    {
      id: "phi:1",
      name: "Phi",
      reasoning: false,
      input: ["text"],
      contextWindow: 4096,
      maxTokens: 2048,
    },
    {
      id: "qwen:2",
      name: "Qwen",
      reasoning: false,
      input: ["text"],
      contextWindow: 4096,
      maxTokens: 2048,
    },
  ],
};
const config = (utilityModel?: string) =>
  ({
    agents: {
      defaults: { model: { primary: "openai/gpt-5" }, ...(utilityModel ? { utilityModel } : {}) },
    },
    models: { providers: { "foundry-local": provider } },
  }) as unknown as OpenClawConfig;

function reply(
  text: string,
  stopReason: AssistantMessage["stopReason"] = "stop",
  errorMessage?: string,
) {
  const stream = createAssistantMessageEventStream();
  const message = {
    role: "assistant",
    content: text ? [{ type: "text", text }] : [],
    stopReason,
    errorMessage,
    timestamp: Date.now(),
  } as AssistantMessage;
  stream.end(message);
  return stream;
}

function tool(cfg: OpenClawConfig, stream: StreamFn) {
  const created = createFoundryLocalTool({
    ctx: { config: cfg } as OpenClawPluginToolContext,
    fallbackConfig: cfg,
    stream,
  });
  assert(created, "tool not registered");
  return created;
}

beforeEach(() => vi.spyOn(process, "platform", "get").mockReturnValue("win32"));
afterEach(() => vi.restoreAllMocks());

it("runs one text-only turn on the Utility model without touching the primary", async () => {
  const stream = vi.fn<StreamFn>(async () => reply("summary"));
  const result = await tool(config("foundry-local/phi:1"), stream).execute("1", {
    prompt: "Summarize",
    system: "Be brief",
    maxTokens: 64,
  });
  const [model, context, options] = stream.mock.calls[0] ?? [];
  expect(model).toMatchObject({ id: "phi:1", provider: "foundry-local" });
  expect(context?.tools).toBeUndefined();
  expect(context).toMatchObject({
    systemPrompt: "Be brief",
    messages: [{ role: "user", content: "Summarize" }],
  });
  expect(options).toMatchObject({ maxTokens: 64 });
  expect(result.content).toEqual([{ type: "text", text: "summary" }]);
  expect(result.details).toMatchObject({ model: "foundry-local/phi:1", truncated: false });
});

it("lets an explicit model argument override the Utility model", async () => {
  const stream = vi.fn<StreamFn>(async () => reply("ok"));
  await tool(config("foundry-local/phi:1"), stream).execute("1", {
    prompt: "x",
    model: "foundry-local/qwen:2",
  });
  expect(stream.mock.calls[0]?.[0]).toMatchObject({ id: "qwen:2" });
});

it.each([
  [undefined, "No Foundry Local model selected"],
  ["openai/gpt-5-mini", "only runs foundry-local/<id> models"],
  ["foundry-local/absent:1", "is not configured"],
])("refuses %s without calling any model", async (utility, message) => {
  const stream = vi.fn<StreamFn>();
  await expect(tool(config(utility), stream).execute("1", { prompt: "x" })).rejects.toThrow(
    message,
  );
  expect(stream).not.toHaveBeenCalled();
});

it("reports generation errors and length stops instead of falling back", async () => {
  const failing = vi.fn<StreamFn>(async () => reply("", "error", "model crashed"));
  await expect(
    tool(config("foundry-local/phi:1"), failing).execute("1", { prompt: "x" }),
  ).rejects.toThrow("Foundry Local phi:1 failed: model crashed");
  expect(failing).toHaveBeenCalledOnce();
  const long = vi.fn<StreamFn>(async () => reply("y".repeat(20_000), "length"));
  const result = await tool(config("foundry-local/phi:1"), long).execute("1", { prompt: "x" });
  const [part] = result.content;
  assert(part?.type === "text");
  expect(part.text).toMatch(/\[stopped at maxTokens\]\n\[truncated to 16000 characters\]$/);
  expect(result.details).toMatchObject({ truncated: true, stopReason: "length" });
});

it("enforces its own end-to-end deadline when the caller passes no signal", async () => {
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
  const stream = vi.fn<StreamFn>(
    (_model, _context, options) =>
      new Promise((_resolve, reject) => {
        options?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      }),
  );
  const pending = tool(config("foundry-local/phi:1"), stream).execute("1", { prompt: "x" });
  await vi.waitFor(() => expect(stream).toHaveBeenCalledOnce());
  expect(timeout).toHaveBeenCalledWith(FOUNDRY_LOCAL_TOOL_TIMEOUT_MS);
  deadline.abort();
  await expect(pending).rejects.toThrow("timed out after 180 s. Nothing was retried");
  expect(stream).toHaveBeenCalledOnce();
});

it("is not offered off Windows or before Foundry Local is configured", () => {
  const stream = vi.fn<StreamFn>();
  expect(
    createFoundryLocalTool({ ctx: {} as OpenClawPluginToolContext, fallbackConfig: {}, stream }),
  ).toBeNull();
  vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  const cfg = config("foundry-local/phi:1");
  expect(
    createFoundryLocalTool({
      ctx: { config: cfg } as OpenClawPluginToolContext,
      fallbackConfig: cfg,
      stream,
    }),
  ).toBeNull();
});
