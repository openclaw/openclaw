import assert from "node:assert/strict";
import { modelDictationRecording } from "@openclaw/ai/internal/model-request-body";
import { afterEach, expect, it, vi } from "vitest";
import {
  makeCall,
  makeAssistantMessage,
  makeTool,
  reply,
} from "../../packages/agent-core/src/agent-loop.test-support.js";
import { Agent } from "../../packages/agent-core/src/agent.js";
import { buildOpenAIResponsesParams } from "../../packages/ai/src/transports/openai-responses-params-internal.js";
import { SYSTEM_PROMPT_CACHE_BOUNDARY } from "../../packages/ai/src/utils/system-prompt-cache-boundary.js";
import { resolveProviderStreamFn } from "./provider-runtime.js";
import { PROVIDER_RUNTIME_TEST_MODEL as MODEL } from "./provider-runtime.test-support.js";
import { createEmptyPluginRegistry } from "./registry-empty.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "./runtime.js";

afterEach(() => resetPluginRuntimeStateForTest());

it("carries prepared prompt bytes through a plugin's boundary stripping across live agents", async () => {
  const model = { ...MODEL, compat: { supportsInstructions: true } };
  const requestCount = 10;
  const requests: string[] = [];
  const registry = createEmptyPluginRegistry();
  registry.providers = [
    {
      pluginId: "demo",
      source: "test",
      provider: {
        id: "demo",
        label: "Demo",
        auth: [],
        createStreamFn: () => {
          let step = 0;
          return (_model, context) => {
            requests.push(buildOpenAIResponsesParams(model, context, undefined).instructions ?? "");
            const toolCall = step++ % requestCount;
            return reply(
              makeAssistantMessage(
                toolCall < requestCount - 1
                  ? [makeCall(`lookup_${toolCall}`)]
                  : [{ type: "text", text: "done" }],
              ),
            );
          };
        },
      },
    },
  ];
  setActivePluginRegistry(registry, "startup-registry", "gateway-bindable", "/tmp/workspace");
  const agents = Array.from({ length: 65 }, (_, index) => {
    const streamFn = resolveProviderStreamFn({
      provider: "demo",
      workspaceDir: "/tmp/workspace",
      allowRuntimePluginLoad: false,
      context: { provider: "demo", modelId: model.id, model },
    });
    assert(streamFn);
    return new Agent({
      initialState: {
        model,
        systemPrompt: `Plugin ${index}${SYSTEM_PROMPT_CACHE_BOUNDARY}Keep 🦞.\ud800`,
        tools: Array.from({ length: requestCount - 1 }, (_value, step) =>
          makeTool(`lookup_${step}`),
        ),
      },
      streamFn,
    });
  });
  const replacements = vi.spyOn(String.prototype, "replaceAll");
  try {
    for (let round = 0; round < 2; round++) {
      for (const agent of agents) {
        await agent.prompt("continue");
      }
    }
    const expected = agents.flatMap((_, index) =>
      Array.from({ length: requestCount }, () => `Plugin ${index}\nKeep 🦞.`),
    );
    expect(requests).toEqual([...expected, ...expected]);
    expect(
      replacements.mock.calls.filter(([marker]) => marker === SYSTEM_PROMPT_CACHE_BOUNDARY),
    ).toHaveLength(65);
  } finally {
    replacements.mockRestore();
  }
});

it("does not hand a recording to a custom stream just because its model advertises audio", async () => {
  const model = { ...MODEL, catalogInput: ["text", "audio"] };
  const native = vi.fn(() => reply(makeAssistantMessage([{ type: "text", text: "ok" }])));
  const registry = createEmptyPluginRegistry();
  registry.providers = [
    {
      pluginId: "demo",
      source: "test",
      provider: {
        id: "demo",
        label: "Demo",
        auth: [],
        supportsSystemPromptCacheBoundary: true,
        createStreamFn: () => native,
      },
    },
  ];
  setActivePluginRegistry(registry, "startup-registry", "gateway-bindable", "/tmp/workspace");
  const stream = resolveProviderStreamFn({
    provider: "demo",
    workspaceDir: "/tmp/workspace",
    allowRuntimePluginLoad: false,
    context: { provider: "demo", modelId: model.id, model },
  });
  assert(stream);
  const options = {};
  const take = vi.fn(() => "YQ==");
  modelDictationRecording.set(options, { take, matchesInput: () => true, onCompleted: vi.fn() });
  expect(() => stream(model, { messages: [] }, options)).toThrow("Send again as text");
  expect(native).not.toHaveBeenCalled();
  expect(take).not.toHaveBeenCalled();
  await stream(model, { messages: [] });
  expect(native).toHaveBeenCalledTimes(1);
});
