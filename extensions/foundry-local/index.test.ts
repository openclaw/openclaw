import { fileURLToPath } from "node:url";
import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import { createAssistantMessageEventStream, type AssistantMessage } from "openclaw/plugin-sdk/llm";
import type {
  AnyAgentTool,
  OpenClawConfig,
  OpenClawPluginToolContext,
} from "openclaw/plugin-sdk/plugin-entry";
import { capturePluginRegistration } from "openclaw/plugin-sdk/plugin-test-runtime";
import { afterEach, assert, beforeEach, expect, it, vi } from "vitest";
import plugin from "./index.js";

const mocks = vi.hoisted(() => ({
  createFoundryLocalRuntime: vi.fn(),
  ensure: vi.fn(),
  stop: vi.fn(),
}));
vi.mock("./src/runtime.js", () => ({ createFoundryLocalRuntime: mocks.createFoundryLocalRuntime }));
vi.mock("./src/stream.js", () => ({
  createFoundryLocalStream:
    (client: { ensure: (id: string) => Promise<unknown> }): StreamFn =>
    async (model) => {
      await client.ensure(model.id);
      const stream = createAssistantMessageEventStream();
      stream.end({
        role: "assistant",
        content: [{ type: "text", text: "ok" }],
        stopReason: "stop",
      } as AssistantMessage);
      return stream;
    },
}));

const config = {
  agents: { defaults: { utilityModel: "foundry-local/phi:1" } },
  models: {
    providers: {
      "foundry-local": {
        baseUrl: "http://127.0.0.1",
        api: "openai-completions",
        models: [
          {
            id: "phi:1",
            name: "Phi",
            reasoning: false,
            input: ["text"],
            contextWindow: 4096,
            maxTokens: 512,
          },
        ],
      },
    },
  },
} as unknown as OpenClawConfig;

function register() {
  const factories: Array<(ctx: OpenClawPluginToolContext) => AnyAgentTool | null> = [];
  const stops: Array<() => Promise<void>> = [];
  const captured = capturePluginRegistration({
    ...plugin,
    config,
    register: (api) =>
      plugin.register({
        ...api,
        runtimeSource: fileURLToPath(new URL("./index.ts", import.meta.url)),
        registerTool: (factory) => {
          factories.push(factory as (typeof factories)[number]);
        },
        registerService: (service) => {
          const stop = service.stop;
          if (stop) {
            // The plugin's stop ignores its context; `never` satisfies every service context version.
            stops.push(async () => {
              await stop({} as never);
            });
          }
        },
      }),
  });
  const [provider] = captured.providers;
  const tool = factories[0]?.({ config } as OpenClawPluginToolContext);
  assert(provider && tool, "Foundry Local registration missing");
  return { provider, tool, stops };
}

beforeEach(() => {
  vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  mocks.ensure.mockReset().mockResolvedValue({ baseUrl: "http://127.0.0.1:1", release: () => {} });
  mocks.stop.mockReset().mockResolvedValue(undefined);
  mocks.createFoundryLocalRuntime
    .mockReset()
    .mockImplementation(() => ({ client: { ensure: mocks.ensure, stop: mocks.stop } }));
});
afterEach(() => vi.restoreAllMocks());

it("shares one worker runtime between concurrent first provider, CLI, and tool callers", async () => {
  const { provider, tool, stops } = register();
  const stream = provider.createStreamFn?.({} as never);
  // `infer model run --local` reaches providers through the simple-completion wrapper hook.
  const cliStream = provider.wrapSimpleCompletionStreamFn?.({} as never);
  assert(stream && cliStream, "stream missing");
  const model = { id: "phi:1", provider: "foundry-local" } as Parameters<StreamFn>[0];
  await Promise.all([
    stream(model, { messages: [] }),
    cliStream(model, { messages: [] }),
    tool.execute("1", { prompt: "hi" }),
  ]);
  expect(mocks.createFoundryLocalRuntime).toHaveBeenCalledOnce();
  expect(mocks.createFoundryLocalRuntime.mock.calls[0]?.[0]).toBeInstanceOf(URL);
  expect(mocks.ensure).toHaveBeenCalledTimes(3);
  await Promise.all(stops.map((stop) => stop()));
  expect(mocks.stop).toHaveBeenCalledOnce();
});

it("does not start a worker just to stop", async () => {
  const { stops } = register();
  await Promise.all(stops.map((stop) => stop()));
  expect(mocks.createFoundryLocalRuntime).not.toHaveBeenCalled();
});
