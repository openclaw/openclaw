import {
  createAiTransportHost,
  createNodeLlmRuntime,
  getAiTransportHost,
  runWithAiTransportHost,
} from "@openclaw/ai";
import {
  streamOpenAICompletions,
  streamSimpleOpenAICompletions,
} from "@openclaw/ai/internal/openai";
import { registerBuiltInApiProviders } from "@openclaw/ai/providers";
import {
  createOpenAICompletionsTransportStreamFn,
  prepareModelForSimpleCompletion,
} from "@openclaw/ai/transports";
import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import * as fc from "fast-check";
import { assert, beforeAll, expect, it } from "vitest";
import { expectedProfileThinking } from "../../test/helpers/expected-thinking-selection.js";
import { loadBundledProviderPlugin } from "../../test/helpers/media-generation/bundled-provider-builders.js";
import { resolveThinkingSelectionForModel } from "../auto-reply/thinking.js";
import { createOpenAICompletionsStrictMessageKeysWrapper } from "../llm/providers/stream-wrappers/openai.js";
import type { Model } from "../llm/types.js";
import {
  streamWithOpenAICompatibleReasoningPatch,
  streamWithPayloadPatch,
  wrapProviderPayloadHook,
} from "../plugin-sdk/provider-stream-shared.js";
import { attachModelProviderRuntimePluginHandle } from "../plugins/provider-hook-runtime.js";
import type { ProviderThinkingRegistry } from "../plugins/provider-thinking.types.js";
import type { ProviderPlugin } from "../plugins/types.js";
import {
  registerProviderPlugins,
  requireRegisteredProvider,
} from "../test-utils/plugin-registration.js";
import "./ai-transport-runtime-host.js";
import {
  checkpointSummaryRequest,
  wrapStreamFnWithProviderPromptState,
} from "./embedded-agent-runner/provider-prompt-state.js";
import { prepareEmbeddedThinking } from "./embedded-agent-runner/utils.js";
import { prepareCandidateModelProfile } from "./model-profile-selection.js";
import { prepareThinkingProfileFixture } from "./model-profile-thinking.test-support.js";
import { resolveThinkingSelection } from "./model-thinking-default.js";
import { createOpenAICompletionsPayloadPolicyWrapper } from "./openai-completions-payload-policy.js";
import type { StreamFn, ThinkingLevel } from "./runtime/index.js";
import {
  createAssistant,
  createTestSession,
  registerAgentSessionLoopTestLifecycle,
  streamMocks,
} from "./sessions/agent-session-loop-correctness.test-support.js";
import { SessionManager } from "./sessions/session-manager.js";
import { completionChunk } from "./simple-completion.test-support.js";
import { createStubTool } from "./test-helpers/agent-tool-stubs.js";
import { makeProviderModelFixture } from "./test-helpers/provider-model-fixture.js";

const provider = "qwen-token-plan";
const modelId = "deepseek-v4-pro";
const wireModelId = "proxy/selected-deepseek";
let providers: ProviderPlugin[];
let tokenPlan: ProviderPlugin;
let zai: ProviderPlugin;
let providerPolicySource: ProviderThinkingRegistry;

registerAgentSessionLoopTestLifecycle();

beforeAll(async () => {
  providers = await registerProviderPlugins(
    await loadBundledProviderPlugin("deepseek"),
    await loadBundledProviderPlugin("opencode-go"),
    await loadBundledProviderPlugin("kimi"),
    await loadBundledProviderPlugin("qwen"),
    await loadBundledProviderPlugin("xiaomi"),
    await loadBundledProviderPlugin("zai"),
  );
  zai = requireRegisteredProvider(providers, "zai");
  tokenPlan = requireRegisteredProvider(providers, provider);
  providerPolicySource = { providers: providers.map((entry) => ({ provider: entry })) };
});

function captureHost(requests: Request[], id: string) {
  return createAiTransportHost({
    ...getAiTransportHost(),
    buildModelFetch: () => async (input, init) => {
      requests.push(new Request(input, init));
      return new Response(completionChunk("ok", id), {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
}

function captureRequests() {
  const requests: Request[] = [];
  streamMocks.streamSimple.mockImplementation((wireModel, context, options) => {
    assert(wireModel.api === "openai-completions");
    const model = { ...wireModel, api: "openai-completions" as const };
    return runWithAiTransportHost(captureHost(requests, model.id), () =>
      streamSimpleOpenAICompletions(model, context, options),
    );
  });
  return requests;
}

it.each(["in place", "shallow copy", "deep copy"] as const)(
  "keeps deliberate before_provider_request overrides from %s local to the request",
  async (style) => {
    const baseModel = makeProviderModelFixture<"openai-completions">({
      id: "custom-chat",
      provider: "custom",
      api: "openai-completions",
      reasoning: true,
      baseUrl: "https://example.invalid/v1",
    });
    const model = { ...baseModel, compat: { ...baseModel.compat, strictMessageKeys: true } };
    const requests = captureRequests();
    const configured = {
      reasoning_effort: "high",
      reasoning: { enabled: true, effort: "high", exclude: false },
    };
    let edit: ((body: Record<string, unknown>) => void) | undefined;
    const { session, sessionManager } = await createTestSession({
      model,
      thinkingLevel: "medium",
      extension: (api) => {
        api.on("before_provider_request", async ({ payload }) => {
          const input = asOptionalObjectRecord(payload);
          assert(input);
          const result =
            style === "in place"
              ? input
              : style === "shallow copy"
                ? { ...input }
                : structuredClone(input);
          edit?.(result);
          return style === "in place" ? undefined : result;
        });
      },
    });
    session.agent.streamFn = createOpenAICompletionsPayloadPolicyWrapper(
      createOpenAICompletionsStrictMessageKeysWrapper(session.agent.streamFn),
      [{ extra_body: { ...configured, tool_choice: "required" } }],
    );
    const send = async (): Promise<unknown> => {
      await session.prompt("hello");
      expect(requests).toHaveLength(1);
      const request = requests.shift();
      assert(request);
      return request.json();
    };
    const initial = await send();
    expect(initial).toMatchObject(configured);
    expect(initial).not.toHaveProperty("tool_choice");
    for (const effort of ["low", "off", null]) {
      edit = (body) => {
        body.reasoning_effort = effort;
        assert(body.reasoning && typeof body.reasoning === "object");
        Object.assign(body.reasoning, { enabled: false, effort });
        assert(Array.isArray(body.messages));
        const first = asOptionalObjectRecord(body.messages[0]);
        assert(first);
        body.messages = [{ ...first, name: "fixture-name" }, ...body.messages.slice(1)];
        body.store = true;
        body.tool_choice = "none";
      };
      const request = await send();
      expect(request).toMatchObject({
        reasoning_effort: effort,
        reasoning: { enabled: false, effort, exclude: false },
      });
      expect.soft(request).not.toHaveProperty("messages.0.name");
      expect.soft(request).not.toHaveProperty("store");
      expect.soft(request).toHaveProperty("tool_choice", "none");
    }
    edit = (body) => {
      delete body.reasoning_effort;
      body.reasoning = null;
    };
    const cleared = await send();
    expect(cleared).not.toHaveProperty("reasoning_effort");
    expect(cleared).toMatchObject({ reasoning: null });
    edit = (body) => {
      body.tool_choice = "required";
    };
    expect(await send()).toHaveProperty("tool_choice", "required");
    edit = undefined;
    expect(await send()).toMatchObject(configured);
    expect(session.agent.state.thinkingLevel).toBe("medium");
    expect(
      sessionManager.getEntries().filter((entry) => entry.type === "thinking_level_change"),
    ).toMatchObject([{ thinkingLevel: "medium" }]);
    expect(configured).toStrictEqual({
      reasoning_effort: "high",
      reasoning: { enabled: true, effort: "high", exclude: false },
    });
  },
);

it.each([false, true])(
  "removes only a surviving configured tool choice when the session hook removes tools (copy=%s)",
  async (copy) => {
    const model = makeProviderModelFixture<"openai-completions">({
      id: "custom-chat",
      provider: "custom",
      api: "openai-completions",
      baseUrl: "https://example.invalid/v1",
    });
    const requests = captureRequests();
    const configured = { type: "function", function: { name: "lookup" } };
    const { session } = await createTestSession({
      model,
      customTools: [createStubTool("lookup")],
      extension: (api) => {
        api.on("before_provider_request", ({ payload }) => {
          const input = asOptionalObjectRecord(payload);
          assert(input);
          expect(input).toMatchObject({ tools: [expect.anything()], tool_choice: configured });
          const chosen = copy ? structuredClone(input) : input;
          delete chosen.tools;
          return copy ? chosen : undefined;
        });
      },
    });
    session.agent.streamFn = createOpenAICompletionsPayloadPolicyWrapper(session.agent.streamFn, [
      { extra_body: { tool_choice: configured } },
    ]);
    await session.prompt("hello");
    expect(requests).toHaveLength(1);
    const request = requests.shift();
    assert(request);
    const body: unknown = await request.json();
    expect(body).not.toHaveProperty("tools");
    expect(body).not.toHaveProperty("tool_choice");
  },
);

it("keeps checkpoint summaries on the existing copied-payload policy", async () => {
  const model = makeProviderModelFixture<"openai-completions">({
    id: "custom-chat",
    provider: "custom",
    api: "openai-completions",
    reasoning: true,
    baseUrl: "https://example.invalid/v1",
  });
  const requests = captureRequests();
  let calls = 0;
  const { session } = await createTestSession({
    model,
    thinkingLevel: "medium",
    extension: (api) => {
      api.on("before_provider_request", ({ payload }) => {
        const body = asOptionalObjectRecord(payload);
        assert(body);
        calls++;
        return { ...body, reasoning_effort: "low" };
      });
    },
  });
  session.agent.streamFn = createOpenAICompletionsPayloadPolicyWrapper(session.agent.streamFn, [
    { extra_body: { reasoning_effort: "high" } },
  ]);
  await checkpointSummaryRequest.run(true, () => session.prompt("checkpoint"));
  await session.prompt("foreground");

  expect(calls).toBe(2);
  expect(requests).toHaveLength(2);
  const [checkpoint, foreground] = await Promise.all(requests.map((request) => request.json()));
  expect(checkpoint).toMatchObject({ reasoning_effort: "high" });
  expect(foreground).toMatchObject({ reasoning_effort: "low" });
});

it("reconciles a detached before_provider_request replacement after ordered edits", async () => {
  const baseModel = makeProviderModelFixture<"openai-completions">({
    id: "custom-chat",
    provider: "custom",
    api: "openai-completions",
    baseUrl: "https://example.invalid/v1",
  });
  const model = { ...baseModel, compat: { ...baseModel.compat, strictMessageKeys: true } };
  const requests = captureRequests();
  const { session } = await createTestSession({
    model,
    extension: (api) => {
      api.on("before_provider_request", ({ payload }) => {
        const body = asOptionalObjectRecord(payload);
        assert(body);
        body.reasoning_effort = "low";
      });
      api.on("before_provider_request", ({ payload }) => {
        const body = asOptionalObjectRecord(payload);
        assert(body);
        expect(body.reasoning_effort).toBe("low");
        return {
          model: body.model,
          messages: body.messages,
          stream: true,
          reasoning_effort: null,
          tool_choice: "required",
        };
      });
    },
  });
  const enforceProviderShape = createOpenAICompletionsStrictMessageKeysWrapper(
    session.agent.streamFn,
  );
  const wrapped: StreamFn = (wireModel, context, options) =>
    enforceProviderShape(wireModel, context, {
      ...options,
      onPayload: wrapProviderPayloadHook(
        options?.onPayload,
        (input, selected, _model, fromSession?: true) => {
          expect(input).not.toBe(selected);
          expect(fromSession).toBe(true);
          const chosen = asOptionalObjectRecord(selected);
          assert(chosen && Array.isArray(chosen.messages));
          const first = asOptionalObjectRecord(chosen.messages[0]);
          assert(first);
          return {
            ...chosen,
            messages: [{ ...first, name: "fixture-name" }, ...chosen.messages.slice(1)],
          };
        },
      ),
    });
  session.agent.streamFn = createOpenAICompletionsPayloadPolicyWrapper(wrapped, [
    { extra_body: { reasoning_effort: "high", temperature: 0.5 } },
  ]);
  await session.prompt("hello");
  expect(requests).toHaveLength(1);
  const request = requests.shift();
  assert(request);
  const body: unknown = await request.json();
  expect(body).toMatchObject({ reasoning_effort: null, tool_choice: "required" });
  expect(body).not.toHaveProperty("temperature");
  expect(body).not.toHaveProperty("messages.0.name");
});

it.each([false, true])(
  "sends an admitted Qwen effort through before_provider_request (copy=%s)",
  async (copy) => {
    const model = makeProviderModelFixture<"openai-completions">({
      id: "qwen3.8-flash",
      provider: "qwen",
      api: "openai-completions",
      reasoning: true,
      baseUrl: "https://example.invalid/v1",
      compat: { supportedReasoningEfforts: ["custom-tier"] },
    });
    const requests = captureRequests();
    const { session } = await createTestSession({
      model,
      thinkingLevel: "high",
      extension: (api) => {
        api.on("before_provider_request", ({ payload }) => {
          const body = asOptionalObjectRecord(payload);
          assert(body);
          if (copy) {
            return { ...body, reasoning_effort: "custom-tier" };
          }
          body.reasoning_effort = "custom-tier";
          return undefined;
        });
      },
    });
    const wrapped = requireRegisteredProvider(providers, model.provider).wrapStreamFn?.({
      provider: model.provider,
      modelId: model.id,
      model,
      thinkingLevel: "high",
      streamFn: session.agent.streamFn,
    });
    assert(wrapped);
    session.agent.streamFn = wrapped;
    await session.prompt("hello");
    expect(requests).toHaveLength(1);
    const request = requests.shift();
    assert(request);
    expect(await request.json()).toMatchObject({
      enable_thinking: true,
      reasoning_effort: "custom-tier",
    });
  },
);

it.each([
  ["qwen-token-plan", "high", true],
  ["bailian-token-plan", "off", false],
] as const)(
  "filters unsupported nested effort on a copied %s template",
  async (providerId, level, enabled) => {
    const model = makeProviderModelFixture<"openai-completions">({
      id: "deepseek-v4-pro",
      provider: providerId,
      api: "openai-completions",
      reasoning: true,
      baseUrl: "https://example.invalid/v1",
      compat: { thinkingFormat: "qwen-chat-template", supportsReasoningEffort: false },
    });
    const requests = captureRequests();
    const { session } = await createTestSession({
      model,
      thinkingLevel: level,
      extension: (api) => {
        api.on("before_provider_request", ({ payload }) => {
          const body = asOptionalObjectRecord(payload);
          assert(body);
          return {
            ...body,
            chat_template_kwargs: { enable_thinking: enabled, reasoning_effort: "high" },
          };
        });
      },
    });
    const wrapped = requireRegisteredProvider(providers, providerId).wrapStreamFn?.({
      provider: providerId,
      modelId: model.id,
      model,
      thinkingLevel: level,
      streamFn: session.agent.streamFn,
    });
    assert(wrapped);
    session.agent.streamFn = wrapped;
    await session.prompt("hello");
    expect(requests).toHaveLength(1);
    const request = requests.shift();
    assert(request);
    const body: unknown = await request.json();
    expect(body).toHaveProperty("chat_template_kwargs.enable_thinking", enabled);
    expect(body).not.toHaveProperty("chat_template_kwargs.reasoning_effort");
  },
);

it("keeps configured GLM replay settings when a session hook rebuilds thinking", async () => {
  const model = makeProviderModelFixture<"openai-completions">({
    id: "glm-5.4",
    provider: "zai",
    api: "openai-completions",
    reasoning: true,
    baseUrl: "https://example.invalid/v1",
  });
  const requests = captureRequests();
  const { session } = await createTestSession({
    model,
    thinkingLevel: "high",
    extension: (api) => {
      api.on("before_provider_request", ({ payload }) => {
        const body = asOptionalObjectRecord(payload);
        assert(body);
        return { ...body, thinking: { type: "enabled" } };
      });
    },
  });
  const wrapped = zai.wrapStreamFn?.({
    provider: model.provider,
    modelId: model.id,
    model,
    thinkingLevel: "high",
    extraParams: { preserveThinking: true },
    streamFn: session.agent.streamFn,
  });
  assert(wrapped);
  session.agent.streamFn = wrapped;
  await session.prompt("hello");
  expect(requests).toHaveLength(1);
  const request = requests.shift();
  assert(request);
  expect(await request.json()).toMatchObject({
    thinking: { type: "enabled", clear_thinking: false },
  });
});

async function createToolCallHistory(model: Model) {
  const manager = SessionManager.inMemory();
  await manager.appendMessageAsync({ role: "user", content: "Earlier question", timestamp: 1 });
  await manager.appendMessageAsync(
    createAssistant(
      model,
      [
        {
          type: "thinking",
          thinking: "earlier reasoning",
          thinkingSignature: "reasoning_content",
        },
        { type: "toolCall", id: "call_1", name: "lookup", arguments: {} },
      ],
      "toolUse",
    ),
  );
  await manager.appendMessageAsync({
    role: "toolResult",
    toolCallId: "call_1",
    toolName: "lookup",
    content: [{ type: "text", text: "Earlier result" }],
    isError: false,
    timestamp: Date.now(),
  });
  return manager;
}

function readReplayedAssistant(body: unknown) {
  const messages = asOptionalObjectRecord(body)?.messages;
  assert(Array.isArray(messages));
  const assistant = messages.map(asOptionalObjectRecord).find((message) => message?.tool_calls);
  assert(assistant);
  expect(assistant).toMatchObject({
    role: "assistant",
    tool_calls: [{ id: "call_1", type: "function", function: { name: "lookup" } }],
  });
  return assistant;
}

it.each(["omit replay", "disable thinking"] as const)(
  "keeps baseline MiMo copy policy when a session hook tries to %s",
  async (edit) => {
    const model = makeProviderModelFixture<"openai-completions">({
      id: "mimo-v2.5",
      provider: "xiaomi",
      api: "openai-completions",
      reasoning: true,
      baseUrl: "https://example.invalid/v1",
      compat: { requiresReasoningContentOnAssistantMessages: true },
    });
    const sessionManager = await createToolCallHistory(model);
    const requests = captureRequests();
    const { session } = await createTestSession({
      model,
      sessionManager,
      customTools: [createStubTool("lookup")],
      thinkingLevel: "high",
      extension: (api) => {
        api.on("before_provider_request", ({ payload }) => {
          const body = asOptionalObjectRecord(payload);
          assert(body);
          const chosen = structuredClone(body);
          if (edit === "omit replay") {
            delete readReplayedAssistant(chosen).reasoning_content;
          } else {
            chosen.thinking = { type: "disabled" };
          }
          return chosen;
        });
      },
    });
    const wrapped = requireRegisteredProvider(providers, model.provider).wrapStreamFn?.({
      provider: model.provider,
      modelId: model.id,
      model,
      thinkingLevel: "high",
      streamFn: session.agent.streamFn,
    });
    assert(wrapped);
    session.agent.streamFn = wrapped;
    await session.prompt("hello");
    expect(requests).toHaveLength(1);
    const request = requests.shift();
    assert(request);
    const body: unknown = await request.json();
    expect(body).toMatchObject({ reasoning_effort: "high", thinking: { type: "enabled" } });
    expect(readReplayedAssistant(body)).toHaveProperty(
      "reasoning_content",
      edit === "omit replay" ? "" : "earlier reasoning",
    );
  },
);

it.each(["in place", "shallow copy", "deep copy"] as const)(
  "keeps DeepSeek request settings and replay consistent after a before_provider_request %s",
  async (style) => {
    const model = makeProviderModelFixture<"openai-completions">({
      id: "deepseek-v4-pro",
      provider: "deepseek",
      api: "openai-completions",
      reasoning: true,
      baseUrl: "https://example.invalid/v1",
    });
    const sessionManager = await createToolCallHistory(model);
    const extraParams = {
      extra_body: {
        reasoning_effort: null,
        thinking: { type: "disabled" },
      },
    };
    const originalParams = structuredClone(extraParams);
    const requests = captureRequests();
    let selected: "enable" | "omit" | undefined;
    const { session } = await createTestSession({
      model,
      thinkingLevel: "off",
      sessionManager,
      customTools: [createStubTool("lookup")],
      extension: (api) => {
        api.on("before_provider_request", ({ payload }) => {
          const input = asOptionalObjectRecord(payload);
          assert(input);
          expect(input).toMatchObject({
            reasoning_effort: null,
            thinking: { type: "disabled" },
          });
          const result =
            style === "in place"
              ? input
              : style === "shallow copy"
                ? { ...input }
                : structuredClone(input);
          if (selected === "enable") {
            result.thinking = { type: "enabled" };
            result.reasoning_effort = "max";
          }
          if (selected === "omit") {
            delete result.reasoning_effort;
          }
          return style === "in place" ? undefined : result;
        });
      },
    });
    const wrapped = requireRegisteredProvider(providers, model.provider).wrapStreamFn?.({
      provider: model.provider,
      modelId: model.id,
      model,
      thinkingLevel: "off",
      extraParams,
      streamFn: session.agent.streamFn,
    });
    assert(wrapped);
    assert(typeof model.contextWindow === "number");
    session.agent.streamFn = wrapStreamFnWithProviderPromptState({
      streamFn: createOpenAICompletionsPayloadPolicyWrapper(wrapped, [extraParams]),
      state: {},
      effectiveContextTokenBudget: model.contextWindow,
    });
    for (const selection of [undefined, "enable", "omit", undefined] as const) {
      selected = selection;
      await session.prompt("hello");
      expect(requests).toHaveLength(1);
      const request = requests.shift();
      assert(request);
      const body: unknown = await request.json();
      const assistant = readReplayedAssistant(body);
      if (selection === "enable") {
        expect(body).toMatchObject({
          reasoning_effort: "max",
          thinking: { type: "enabled" },
        });
        expect(assistant).toHaveProperty("reasoning_content", "earlier reasoning");
      } else {
        expect(body).toMatchObject({ thinking: { type: "disabled" } });
        expect(assistant).not.toHaveProperty("reasoning_content");
        if (selection === "omit") {
          expect(body).not.toHaveProperty("reasoning_effort");
        } else {
          expect(body).toHaveProperty("reasoning_effort", null);
        }
      }
    }
    expect(extraParams).toEqual(originalParams);
    expect(session.agent.state.thinkingLevel).toBe("off");
  },
);

async function promptSession(
  plugin: ProviderPlugin,
  route: { provider: string; modelId: string },
  model: Model,
  thinking: ReturnType<typeof prepareEmbeddedThinking>,
) {
  const result = await createTestSession({
    model,
    thinkingLevel: thinking.agentCoreThinkingLevel,
  });
  const { agent } = result.session;
  const wrapped = plugin.wrapStreamFn?.({
    ...route,
    model,
    thinkingLevel: thinking.providerThinkingLevel,
    streamFn: agent.streamFn,
  });
  assert(wrapped);
  agent.streamFn = wrapped;
  await result.session.prompt("hello");
  return result;
}

function captureCompletion(model: Model, reasoning: ThinkingLevel | undefined) {
  const requests: Request[] = [];
  const host = captureHost(requests, model.id);
  async function send(
    stream: StreamFn,
    onPayload?: NonNullable<Parameters<StreamFn>[2]>["onPayload"],
  ): Promise<unknown> {
    const response = await runWithAiTransportHost(host, () =>
      stream(
        model,
        { messages: [{ role: "user", content: "hello", timestamp: 1 }] },
        { apiKey: "fixture", reasoning, onPayload },
      ),
    );
    expect((await response.result()).stopReason).toBe("stop");
    expect(requests).toHaveLength(1);
    const request = requests.shift();
    assert(request);
    return request.json();
  }
  async function sendCopies(stream: StreamFn) {
    const copy = await send(stream, (body) => {
      assert(body && typeof body === "object");
      return { ...body };
    });
    assert(copy && typeof copy === "object");
    expect(await send(stream, async (body) => structuredClone(body))).toEqual(copy);
    const annotated = await send(stream, async (body) => {
      assert(body && typeof body === "object");
      return { ...body, note: "added" };
    });
    expect(annotated).toEqual({ ...copy, note: "added" });
    return copy;
  }
  async function checkBudgetAfterMessageEdit(stream: StreamFn, original: unknown) {
    assert(original && typeof original === "object" && "messages" in original);
    assert(Array.isArray(original.messages));
    const added = { role: "user", content: "added" };
    const edited = await send(stream, (body) => {
      assert(
        body && typeof body === "object" && "messages" in body && Array.isArray(body.messages),
      );
      return { ...body, messages: [...body.messages, added] };
    });
    expect(edited).toEqual({ ...original, messages: [...original.messages, added] });
  }
  return { host, send, sendCopies, checkBudgetAfterMessageEdit };
}

it.each([
  ["xiaomi", "mimo-v2.6-pro", "max", {}, "max", "max", "max"],
  ["xiaomi-token-plan", "mimo-v2.5", "xhigh", {}, "xhigh", "xhigh", "max"],
  ["xiaomi", "mimo-v2.5", "xhigh", {}, "xhigh", "xhigh", "max", { max: "high" }],
  [
    "xiaomi",
    "mimo-v2.5",
    "xhigh",
    {},
    "xhigh",
    "high",
    undefined,
    { xhigh: "none" },
    undefined,
    "disabled",
    ["high"],
  ],
  ["xiaomi", "mimo-v2.5", "max", {}, "max", "max", "high", { max: "high" }],
  ["xiaomi-token-plan", "mimo-v2.5", "max", {}, "max", "max", "max", { xhigh: "high" }],
  ["xiaomi-token-plan", "mimo-v2.5", "xhigh", {}, "xhigh", "xhigh", "high", { xhigh: "high" }],
  ["xiaomi", "mimo-v2.6-pro-ultraspeed", "low", {}, "low", "low", "high"],
  ["xiaomi", "mimo-v2.6-pro", undefined, { high: null }, "medium", "medium", undefined],
  ["xiaomi-token-plan", "mimo-v2.6-flash", "low", { high: null }, "low", "low", undefined],
  ["xiaomi", "mimo-v2.6-pro", "max", { max: null }, "xhigh", "xhigh", "high"],
  ["xiaomi", "mimo-v2.6-pro", "max", { max: null, high: null }, "xhigh", "medium", undefined],
  ["xiaomi-token-plan", "mimo-v2.5-pro", "off", {}, "off", "off", undefined],
  ["xiaomi", "mimo-v2.5", "max", {}, "max", "max", "max", undefined, ["off", "high", "max"]],
  [
    "xiaomi-token-plan",
    "mimo-v2.5",
    "xhigh",
    {},
    "xhigh",
    "xhigh",
    "max",
    undefined,
    ["off", "high", "xhigh"],
  ],
  [
    "xiaomi",
    "mimo-v2.5",
    "high",
    {},
    "high",
    "high",
    undefined,
    { high: "none" },
    undefined,
    "disabled",
  ],
] as const)(
  "selects %s/%s preference %s with map %j as %s, projects %s and sends %s (#%#)",
  async (
    providerId,
    id,
    level,
    thinkingLevelMap,
    effective,
    sessionLevel,
    effort,
    reasoningEffortMap?: Record<string, string>,
    thinkingLevels?: readonly string[],
    mode: "enabled" | "disabled" = effective === "off" ? "disabled" : "enabled",
    supportedReasoningEfforts?: readonly string[],
  ) => {
    const plugin = requireRegisteredProvider(providers, providerId);
    const route = { provider: providerId, modelId: id };
    const row = makeProviderModelFixture<"openai-completions">({
      id,
      provider: providerId,
      api: "openai-completions",
      baseUrl: "https://example.test/v1",
      reasoning: true,
      thinkingLevelMap,
      compat: reasoningEffortMap
        ? {
            reasoningEffortMap,
            ...(supportedReasoningEfforts
              ? { supportedReasoningEfforts: [...supportedReasoningEfforts] }
              : {}),
          }
        : undefined,
    });
    const configured = thinkingLevels
      ? { ...row, compat: { ...row.compat, thinkingLevels: [...thinkingLevels] } }
      : row;
    const model = plugin.normalizeResolvedModel?.({ ...route, model: configured }) ?? configured;
    const selection = resolveThinkingSelectionForModel({
      provider: providerId,
      model: id,
      level,
      agentRuntime: "openclaw",
      providerPolicySource,
      catalog: [model],
      preparedModelProfile: prepareCandidateModelProfile({
        ...route,
        runtime: "openclaw",
        wireModelId: id,
      }),
    });
    expect(selection.level).toBe(effective);
    const thinking = prepareEmbeddedThinking(selection.level, model);
    const requests = captureRequests();
    const { session } = await promptSession(plugin, route, model, thinking);
    expect(requests).toHaveLength(1);
    const [request] = requests;
    assert(request);
    const body: unknown = await request.json();
    expect(body).toMatchObject({
      model: id,
      thinking: { type: mode },
    });
    if (effort === undefined) {
      expect(body).not.toHaveProperty("reasoning_effort");
    } else {
      expect(body).toHaveProperty("reasoning_effort", effort);
    }
    expect(session.thinkingLevel).toBe(sessionLevel);
  },
);

const lowOnly = { supportsReasoningEffort: true, supportedReasoningEfforts: ["low"] };
const offOrHigh = { supportsReasoningEffort: true, supportedReasoningEfforts: ["none", "high"] };
const explicitOff = { reasoning_effort: "none", thinking: { type: "disabled" } };
const explicitHigh = { reasoning_effort: "high", thinking: { type: "enabled" } };
const disabledDefault = { reasoningEffortMap: { xhigh: "none" } };
const disabledWithoutScalar = { ...disabledDefault, supportedReasoningEfforts: [] };
const explicitThinking = { type: "enabled", clear_thinking: false };
const hiddenUpper = { xhigh: null };
const qwenUpper = { supportsReasoningEffort: true, supportedReasoningEfforts: ["medium", "xhigh"] };
const explicitUpper = { reasoning_effort: "xhigh" };
const proxyMax = { supportsReasoningEffort: true, supportedReasoningEfforts: ["medium", "max"] };
const explicitMax = { reasoning_effort: "max" };
const highOnly = { supportsReasoningEffort: true, supportedReasoningEfforts: ["high"] };
const maxOnly = { supportedReasoningEfforts: ["max"] };
const highAndMax = { supportedReasoningEfforts: ["high", "max"] };
const noEfforts = { supportedReasoningEfforts: [] };
const disabledMax = { ...maxOnly, supportsReasoningEffort: false };
const disabledSwitch = { thinking: { type: "disabled" } };
const nativeSwitch = { thinkingFormat: "qwen" as const };
const binaryTemplate = {
  thinkingFormat: "qwen-chat-template" as const,
  supportsReasoningEffort: false,
};
const templateOff = { chat_template_kwargs: { enable_thinking: false } };
const templateWithClear = { chat_template_kwargs: { language: "en" }, reasoning_effort: null };
const templateOn = { chat_template_kwargs: { enable_thinking: true } };
const templateOnCamel = { chatTemplateKwargs: templateOn.chat_template_kwargs };
const lowAndHigh = { supportsReasoningEffort: true, supportedReasoningEfforts: ["low", "high"] };
const templateLow = { chat_template_kwargs: { reasoning_effort: "low" } };
const clearTemplate = { chat_template_kwargs: null };
const disabledTemplate = { ...binaryTemplate, ...disabledDefault };
const offOrLow = { supportedReasoningEfforts: ["none", "low"] };
const scalarOff = { reasoning_effort: "none" };
const clearEffort = { reasoning_effort: null };
const budget = { thinking_budget: 512 };
const budgetWithClear = { ...budget, ...clearEffort };
const selectedLanguageTemplate = (enabled: boolean) => ({
  chat_template_kwargs: { language: "en", enable_thinking: enabled, preserve_thinking: true },
  ...clearEffort,
});
const offAsLow = { ...lowAndHigh, reasoningEffortMap: { off: "low" } };
const clearedOff = { ...disabledSwitch, ...clearEffort };
const switchWithClear = { enable_thinking: false, ...clearEffort };
const partialWithEffort = { ...clearEffort, chat_template_kwargs: { reasoning_effort: "high" } };
const disabledWithEffort = {
  ...clearEffort,
  chat_template_kwargs: { enable_thinking: false, reasoning_effort: "high" },
};
const highAsOff = { reasoningEffortMap: { high: "none" } };
const clearTemplateEffort = { ...binaryTemplate, ...highAsOff };
const minimumTemplate = { ...highAsOff, ...lowOnly, thinkingFormat: "qwen-chat-template" as const };

function captureQwenTemplate(level: "off" | "high", body: Record<string, unknown>) {
  return captureConfiguredTemplate(level, { extra_body: structuredClone(body) });
}

function captureConfiguredTemplate(
  level: "off" | "high",
  extraParams: Record<string, unknown>,
  compat: Model<"openai-completions">["compat"] = binaryTemplate,
  route = { id: "qwen4-max", provider: "qwen" },
) {
  const model = makeProviderModelFixture<"openai-completions">({
    ...route,
    api: "openai-completions",
    reasoning: true,
    baseUrl: "https://example.invalid/v1",
    compat,
  });
  const wrapped = requireRegisteredProvider(providers, model.provider).wrapStreamFn?.({
    provider: model.provider,
    modelId: model.id,
    model,
    thinkingLevel: level,
    extraParams,
    streamFn: createOpenAICompletionsTransportStreamFn(),
  });
  assert(wrapped);
  const stream = createOpenAICompletionsPayloadPolicyWrapper(wrapped, [extraParams]);
  const completion = captureCompletion(model, level);
  return { completion, stream, extraParams };
}

it.each([
  [{ reasoning: { effort: "high" } }, {}],
  [{ reasoningEffort: "high" }, {}],
  [
    { reasoning: { effort: "high", exclude: true }, reasoningEffort: "high" },
    { reasoning: { exclude: true } },
  ],
  [{ reasoning: { exclude: true } }, { reasoning: { exclude: true } }],
] as const)("cleans alternate Qwen generation fields on copies of %j", async (fields, retained) => {
  const body = { ...clearEffort, ...fields };
  const { completion, stream, extraParams } = captureQwenTemplate("high", body);
  const direct = await completion.send(stream);
  expect(direct).toMatchObject({ ...body, ...templateOn });
  const clean = captureQwenTemplate("high", { ...clearEffort, ...retained });
  const expected = await clean.completion.send(clean.stream);
  expect(expected).toMatchObject({ ...templateOn, ...clearEffort, ...retained });
  const copy = await completion.sendCopies(stream);
  assert(direct && typeof direct === "object" && "reasoning_effort" in direct);
  expect(copy).toHaveProperty("reasoning_effort", direct.reasoning_effort);
  expect(copy).toEqual(expected);
  expect(extraParams.extra_body).toEqual(body);
});

it.each(["qwen", "qwen-chat-template"] as const)(
  "keeps Token Plan Kimi cleanup on a copied clear with %s",
  async (thinkingFormat) => {
    const body = { ...clearEffort, ...disabledSwitch };
    const { completion, stream } = captureConfiguredTemplate(
      "high",
      { extra_body: body },
      { ...binaryTemplate, thinkingFormat },
      { provider: "qwen-token-plan", id: "kimi-k2.5" },
    );
    const direct = await completion.send(stream);
    expect(direct).toMatchObject(body);
    expect(direct).toMatchObject(
      thinkingFormat === "qwen" ? { enable_thinking: true } : templateOn,
    );
    assert(direct && typeof direct === "object");
    const expected = { ...direct };
    Reflect.deleteProperty(expected, "thinking");
    expect(await completion.sendCopies(stream)).toEqual(expected);
    expect(await completion.send(stream)).toEqual(direct);
  },
);

it.each([
  ["high", "chat_template_kwargs", false],
  ["off", "chatTemplateKwargs", true],
] as const)(
  "keeps the configured Qwen switch at %s when a copy adds a template argument via %s",
  async (level, source, enabled) => {
    const { completion, stream } = captureConfiguredTemplate(level, {
      extra_body: clearEffort,
      [source]: { enable_thinking: enabled },
    });
    const direct = await completion.send(stream);
    assert(direct && typeof direct === "object");
    const configured = { enable_thinking: enabled, preserve_thinking: true };
    expect(direct).toMatchObject({ ...clearEffort, chat_template_kwargs: configured });
    const edited = await completion.send(stream, (input) => {
      assert(input && typeof input === "object" && "chat_template_kwargs" in input);
      const template = input.chat_template_kwargs;
      assert(template && typeof template === "object");
      return { ...input, chat_template_kwargs: { ...template, language: "fr" } };
    });
    expect(edited).toEqual({ ...direct, chat_template_kwargs: { ...configured, language: "fr" } });
    expect(await completion.send(stream)).toEqual(direct);
  },
);

it.each(["extra_body", "chat_template_kwargs"])(
  "isolates a provider-installed hook after an explicit clear via %s",
  async (source) => {
    const fixture = makeProviderModelFixture<"openai-completions">({
      provider: "qwen",
      id: "qwen4-max",
      api: "openai-completions",
      reasoning: true,
      baseUrl: "https://example.invalid/v1",
      compat: binaryTemplate,
    });
    const template = { enable_thinking: true, options: { language: "en" } };
    const settings =
      source === "extra_body"
        ? { extra_body: { ...clearEffort, chat_template_kwargs: template } }
        : { extra_body: clearEffort, chat_template_kwargs: template };
    const transport = createOpenAICompletionsTransportStreamFn();
    let edit = true;
    const providerStream: StreamFn = (model, context, options) =>
      transport(model, context, {
        ...options,
        async onPayload(input, target) {
          const payload = (await options?.onPayload?.(input, target)) ?? input;
          assert(payload && typeof payload === "object" && "chat_template_kwargs" in payload);
          const current = payload.chat_template_kwargs;
          assert(current && typeof current === "object");
          if (edit) {
            assert("options" in current && current.options && typeof current.options === "object");
            Object.assign(current.options, { language: "fr" });
            Object.assign(current, { enable_thinking: false });
          }
          return payload;
        },
      });
    const stream = createOpenAICompletionsPayloadPolicyWrapper(providerStream, [settings]);
    const completion = captureCompletion(fixture, "high");
    expect(await completion.send(stream)).toMatchObject({
      ...clearEffort,
      chat_template_kwargs: { enable_thinking: false, options: { language: "fr" } },
    });
    edit = false;
    expect(template).toEqual({ enable_thinking: true, options: { language: "en" } });
    expect(await completion.send(stream)).toMatchObject({
      ...clearEffort,
      chat_template_kwargs: { enable_thinking: true, options: { language: "en" } },
    });
  },
);

it.each([
  { provider: "xiaomi", id: "mimo-v2.5" },
  { provider: "zai", id: "glm-5.2" },
])("isolates nested settings across $provider requests", async (route) => {
  for (const effort of [{}, clearEffort]) {
    const thinking = { type: "enabled", options: { note: "original" } };
    const reasoning = { exclude: false };
    const extra_body = { ...effort, thinking, reasoning };
    const { completion, stream } = captureConfiguredTemplate(
      "high",
      { extra_body },
      highOnly,
      route,
    );
    const original = await completion.send(stream);
    for (const copy of [false, true]) {
      const edited = await completion.send(stream, (input) => {
        assert(input && typeof input === "object");
        const local = Reflect.get(input, "thinking") as typeof thinking;
        local.type = "disabled";
        local.options.note = "edited";
        const current: unknown = Reflect.get(input, "reasoning");
        assert(current && typeof current === "object");
        Object.assign(current, { exclude: true });
        return copy ? { ...input } : undefined;
      });
      expect(edited).toMatchObject({
        thinking: { type: "disabled", options: { note: "edited" } },
        reasoning: { exclude: true },
      });
      expect(thinking).toEqual({ type: "enabled", options: { note: "original" } });
      expect(reasoning.exclude).toBe(false);
      expect(await completion.send(stream)).toEqual(original);
    }
  }
});

it.each(["extra_body", "chat_template_kwargs", "chatTemplateKwargs"])(
  "isolates annotated Qwen template settings across requests via %s",
  async (source) => {
    const settings = { language: "en" };
    const note = Symbol("annotation");
    const template = { note, settings, alias: settings };
    const params =
      source === "extra_body"
        ? { extra_body: { ...clearEffort, chat_template_kwargs: template } }
        : { extra_body: { ...clearEffort }, [source]: template };
    const { completion, stream } = captureConfiguredTemplate("high", params);
    const edited = await completion.send(stream, (input) => {
      assert(input && typeof input === "object");
      const current: unknown = Reflect.get(input, "chat_template_kwargs");
      assert(current && typeof current === "object");
      expect(current).toHaveProperty("note", note);
      const local: unknown = Reflect.get(current, "settings");
      assert(local && typeof local === "object");
      Object.assign(local, { language: "fr" });
      return { ...input };
    });
    expect(edited).toHaveProperty("chat_template_kwargs.alias.language", "fr");
    expect(settings.language).toBe("en");
    const direct = await completion.send(stream);
    expect(direct).toHaveProperty("reasoning_effort", null);
    expect(direct).toHaveProperty("chat_template_kwargs.settings.language", "en");
    expect(direct).not.toHaveProperty("chat_template_kwargs.note");
  },
);

it.each([false, null, undefined])(
  "keeps a copied nested clear when High maps to Off with switch=%s",
  async (enabled) => {
    const body = {
      ...clearEffort,
      chat_template_kwargs: {
        ...clearEffort,
        ...(enabled !== undefined && { enable_thinking: enabled }),
        preserve_thinking: false,
      },
    };
    const { completion, stream } = captureConfiguredTemplate(
      "high",
      { extra_body: body },
      clearTemplateEffort,
    );
    const copy = await completion.sendCopies(stream);
    expect(copy).toHaveProperty("reasoning_effort", null);
    expect(copy).toHaveProperty("chat_template_kwargs", {
      enable_thinking: false,
      preserve_thinking: false,
      reasoning_effort: null,
    });
  },
);

it.each([undefined, true, false, null])(
  "applies the replay default independently of a cleared template switch with replay=%s",
  async (replay) => {
    const template = {
      enable_thinking: null,
      ...(replay !== undefined && { preserve_thinking: replay }),
    };
    const body = { ...clearEffort, chat_template_kwargs: template };
    const { completion, stream, extraParams } = captureQwenTemplate("high", body);
    const direct = await completion.send(stream);
    assert(direct && typeof direct === "object");
    expect(direct).toHaveProperty("chat_template_kwargs", template);
    expect(await completion.sendCopies(stream)).toEqual({
      ...direct,
      chat_template_kwargs: { preserve_thinking: true, ...template },
    });
    expect(extraParams.extra_body).toEqual(body);
  },
);

it.each([
  ["high", false],
  ["off", false],
  ["off", null],
  ["off", true],
] as const)("keeps a copied nested effort clear at %s with switch=%s", async (level, enabled) => {
  const body = {
    ...clearEffort,
    chat_template_kwargs: { enable_thinking: enabled, preserve_thinking: false, ...clearEffort },
  };
  const { completion, stream, extraParams } = captureQwenTemplate(level, body);
  const direct = await completion.send(stream);
  expect(direct).toMatchObject(body);
  expect(await completion.sendCopies(stream)).toEqual(direct);
  expect(extraParams.extra_body).toEqual(body);
});

it.each(["off", "high"] as const)(
  "preserves a null template switch and filters copied effort at %s",
  async (level) => {
    const template = { enable_thinking: null, preserve_thinking: false };
    const body = {
      ...clearEffort,
      chat_template_kwargs: { ...template, reasoning_effort: "high" },
    };
    const { completion, stream, extraParams } = captureQwenTemplate(level, body);
    const direct = await completion.send(stream);
    assert(direct && typeof direct === "object");
    expect(direct).toMatchObject(body);
    expect(await completion.sendCopies(stream)).toEqual({
      ...direct,
      chat_template_kwargs: level === "off" ? template : body.chat_template_kwargs,
    });
    expect(extraParams.extra_body).toEqual(body);
  },
);

it.each([
  ["off", clearEffort, false],
  ["high", clearEffort, true],
  ["off", templateWithClear, undefined],
  ["high", templateWithClear, undefined],
  ["off", partialWithEffort, undefined],
  ["off", disabledWithEffort, false],
  ["high", disabledWithEffort, false],
  ["high", { ...templateOff, ...clearEffort }, false],
] as const)(
  "keeps an in-place Qwen switch deletion at %s with %j",
  async (level, body, expected) => {
    const { completion, stream, extraParams } = captureQwenTemplate(level, body);
    if (body === disabledWithEffort || body === partialWithEffort) {
      const payload = await completion.send(stream);
      expect(payload).toHaveProperty("reasoning_effort", null);
      expect(payload).toHaveProperty(
        "chat_template_kwargs",
        body === partialWithEffort
          ? partialWithEffort.chat_template_kwargs
          : disabledWithEffort.chat_template_kwargs,
      );
      assert(payload && typeof payload === "object");
      expect(await completion.sendCopies(stream)).toEqual({
        ...payload,
        chat_template_kwargs: { enable_thinking: false, preserve_thinking: true },
      });
      if (body === partialWithEffort) {
        const withoutRoot = await completion.send(stream, (input) => {
          assert(input && typeof input === "object");
          Reflect.deleteProperty(input, "reasoning_effort");
          return input;
        });
        expect(withoutRoot).not.toHaveProperty("reasoning_effort");
        expect(withoutRoot).toHaveProperty(
          "chat_template_kwargs",
          partialWithEffort.chat_template_kwargs,
        );
      }
      const enabled = await completion.send(stream, (input) => {
        assert(input && typeof input === "object" && "chat_template_kwargs" in input);
        const template = input.chat_template_kwargs;
        assert(template && typeof template === "object");
        Object.assign(template, { enable_thinking: true });
        return input;
      });
      expect(enabled).toMatchObject({
        reasoning_effort: null,
        chat_template_kwargs: { enable_thinking: true, reasoning_effort: "high" },
      });
    }
    const removed = await completion.send(stream, (input) => {
      assert(input && typeof input === "object" && "chat_template_kwargs" in input);
      const template = input.chat_template_kwargs;
      assert(template && typeof template === "object");
      if (expected === undefined) {
        expect(template).not.toHaveProperty("enable_thinking");
      } else {
        expect(template).toHaveProperty("enable_thinking", expected);
      }
      Reflect.deleteProperty(template, "enable_thinking");
      return input;
    });
    expect(removed).toHaveProperty("reasoning_effort", null);
    expect(removed).not.toHaveProperty("chat_template_kwargs.enable_thinking");
    if (body === templateWithClear) {
      const edited = await completion.send(stream, (input) => {
        assert(input && typeof input === "object" && "chat_template_kwargs" in input);
        const template = input.chat_template_kwargs;
        assert(template && typeof template === "object");
        Object.assign(template, { language: "fr" });
        return { ...input, chat_template_kwargs: {} };
      });
      expect(edited).toHaveProperty("chat_template_kwargs.language", "fr");
      expect(await completion.send(stream)).toHaveProperty("chat_template_kwargs.language", "en");
    }
    expect(extraParams.extra_body).toEqual(body);
    const direct = await completion.send(stream);
    if ("chat_template_kwargs" in body) {
      expect(direct).toHaveProperty("chat_template_kwargs", body.chat_template_kwargs);
    } else {
      expect(direct).toHaveProperty("chat_template_kwargs.enable_thinking", expected);
    }
  },
);

it.each([
  ["deepseek", "deepseek-v4-pro", "high", undefined, "enabled"],
  ["deepseek", "deepseek-v4-pro", "off", undefined, "disabled"],
  ["deepseek", "deepseek-v4-pro", "off", "enabled", "disabled"],
  ["deepseek", "deepseek-v4-pro", "high", "disabled", "enabled"],
  ["xiaomi", "mimo-v2.5", "high", undefined, "enabled"],
  ["xiaomi", "mimo-v2.5", "off", "enabled", "enabled"],
  ["xiaomi", "mimo-v2.5", "high", "disabled", "disabled"],
] as const)(
  "normalizes configured replay on a copied clear for %s/%s at %s with switch %s",
  async (providerId, id, level, configured, expected) => {
    const model = makeProviderModelFixture<"openai-completions">({
      id,
      provider: providerId,
      api: "openai-completions",
      reasoning: true,
      baseUrl: "https://example.invalid/v1",
      compat: highOnly,
    });
    const assistant = {
      role: "assistant",
      content: "",
      tool_calls: [
        { id: "call_1", type: "function", function: { name: "lookup", arguments: "{}" } },
      ],
    };
    const extraParams = {
      extra_body: {
        ...clearEffort,
        ...(configured && { thinking: { type: configured } }),
        messages: [
          expected === "disabled" ? { ...assistant, reasoning_content: "prior" } : assistant,
        ],
      },
    };
    const initial = structuredClone(extraParams);
    const wrapped = requireRegisteredProvider(providers, providerId).wrapStreamFn?.({
      provider: model.provider,
      modelId: model.id,
      model,
      thinkingLevel: level,
      extraParams,
      streamFn: createOpenAICompletionsTransportStreamFn(),
    });
    assert(wrapped);
    const stream = createOpenAICompletionsPayloadPolicyWrapper(wrapped, [extraParams]);
    const completion = captureCompletion(model, level);
    const replacement = await completion.send(stream, (input) => {
      assert(input && typeof input === "object");
      return { ...input, reasoning_effort: "low" };
    });
    assert(replacement && typeof replacement === "object");
    expect(replacement).toMatchObject({ thinking: { type: expected } });
    const routed = await completion.send(stream, (input) => {
      assert(input && typeof input === "object");
      return { ...input, model: "alternate-model" };
    });
    expect(routed).toEqual({ ...replacement, model: "alternate-model" });
    for (const detached of [false, true]) {
      const replay = await completion.send(stream, (input) => {
        assert(input && typeof input === "object");
        return detached ? structuredClone(input) : { ...input };
      });
      expect(replay).toEqual({
        ...replacement,
        ...clearEffort,
        messages: [expected === "enabled" ? { ...assistant, reasoning_content: "" } : assistant],
      });
      expect(extraParams).toEqual(initial);
    }
  },
);

it("copies template arrays without requiring an iterator", async () => {
  const model = makeProviderModelFixture<"openai-completions">({
    id: "custom-chat",
    provider: "custom",
    api: "openai-completions",
    baseUrl: "https://example.invalid/v1",
  });
  const values = ["one", "two"];
  Object.setPrototypeOf(values, null);
  const stream = createOpenAICompletionsPayloadPolicyWrapper(
    createOpenAICompletionsTransportStreamFn(),
    [{ extra_body: { ...clearEffort, chat_template_kwargs: { values } } }],
  );
  expect(await captureCompletion(model, "high").send(stream)).toMatchObject({
    ...clearEffort,
    chat_template_kwargs: { values: ["one", "two"] },
  });
});

it("runs a standalone reasoning patch on a replacement even if it contains null", async () => {
  const model = makeProviderModelFixture<"openai-completions">({
    id: "custom-chat",
    provider: "custom",
    api: "openai-completions",
    reasoning: true,
    baseUrl: "https://example.invalid/v1",
  });
  const transport = createOpenAICompletionsTransportStreamFn();
  const wrapped: StreamFn = (requestModel, context, options) =>
    streamWithOpenAICompatibleReasoningPatch(
      transport,
      requestModel,
      context,
      options,
      (payload) => {
        payload.reasoning_effort = "high";
      },
      () => assert.fail("a standalone replacement has no configured clear"),
    );
  const result = await captureCompletion(model, "high").send(wrapped, (input) => {
    assert(input && typeof input === "object");
    return { ...input, reasoning_effort: null };
  });
  expect(result).toMatchObject({ reasoning_effort: "high" });
});

it("runs replacement cleanup for a plugin that only reconciles effort edits", async () => {
  const model = makeProviderModelFixture<"openai-completions">({
    id: "custom-chat",
    provider: "custom",
    api: "openai-completions",
    reasoning: true,
    baseUrl: "https://example.invalid/v1",
  });
  const transport = createOpenAICompletionsTransportStreamFn();
  const wrapped: StreamFn = (requestModel, context, options) =>
    streamWithPayloadPatch(
      transport,
      requestModel,
      context,
      options,
      (payload) => {
        delete payload.tool_choice;
      },
      (payload, restore) => {
        if (payload.reasoning_effort !== null) {
          restore();
        }
      },
    );
  const stream = createOpenAICompletionsPayloadPolicyWrapper(wrapped, [
    { extra_body: clearEffort },
  ]);
  const completion = captureCompletion(model, "high");
  const result = await completion.send(stream, (input) => {
    assert(input && typeof input === "object");
    return { ...input, tool_choice: "required" };
  });
  expect(result).toMatchObject(clearEffort);
  expect(result).not.toHaveProperty("tool_choice");

  const seen: unknown[] = [];
  const edited = await completion.send(stream, (input) => {
    assert(input && typeof input === "object");
    const copy: Record<string, unknown> = {
      ...input,
      reasoning_effort: "low",
      tool_choice: "required",
    };
    // oxlint-disable-next-line unicorn/no-thenable -- The getter detects a second probe before configuration.
    return Object.defineProperty(copy, "then", {
      get() {
        seen.push(copy.reasoning_effort);
        if (seen.length > 1 && copy.reasoning_effort !== null) {
          return () => {
            throw new Error("Hook result was checked twice before configuration");
          };
        }
        return undefined;
      },
    });
  });
  expect(seen.filter((effort) => effort === "low")).toEqual(["low"]);
  expect(edited).toMatchObject(clearEffort);
  expect(edited).not.toHaveProperty("tool_choice");
});

it.each(["https://api.xiaomimimo.com/v1", "https://proxy.example.invalid/v1"])(
  "uses the unpinned MiMo request on a restricted account at %s and restores max on return",
  async (baseUrl) => {
    const providerId = "xiaomi";
    const id = "mimo-v2.5-pro";
    const plugin = requireRegisteredProvider(providers, providerId);
    const pin = Object.freeze({ reasoning_effort: "max", tool_choice: "none" });
    const requests: Request[] = [];
    const runtime = createNodeLlmRuntime(undefined, captureHost(requests, id));
    registerBuiltInApiProviders(runtime.registry);
    const context = {
      messages: [{ role: "user" as const, content: "hello", timestamp: 1 }],
      tools: [createStubTool("lookup")],
    };
    async function checkRestrictedAccount(
      compat: Model<"openai-completions">["compat"],
      wireEffort: "high" | "max" | undefined,
    ) {
      const model = attachModelProviderRuntimePluginHandle(
        makeProviderModelFixture<"openai-completions">({
          id,
          provider: providerId,
          api: "openai-completions",
          baseUrl,
          reasoning: true,
          compat,
        }),
        { provider: providerId, modelId: id, plugin },
      );
      const extraParams = { extra_body: pin };
      const prepared = prepareModelForSimpleCompletion({
        apiRegistry: runtime.registry,
        model,
        cfg: { agents: { defaults: { params: extraParams } } },
      });
      const managed = plugin.wrapStreamFn?.({
        provider: providerId,
        modelId: id,
        model,
        thinkingLevel: "high",
        extraParams,
        streamFn: createOpenAICompletionsTransportStreamFn(),
      });
      assert(managed);
      const completion = captureCompletion(model, "high");
      const stream = createOpenAICompletionsPayloadPolicyWrapper(managed, [extraParams]);
      for (const onPayload of [undefined, (payload: unknown) => structuredClone(payload)]) {
        const directResult = await runtime.completeSimple(prepared, context, {
          apiKey: "fixture",
          reasoning: "high",
          onPayload,
        });
        expect(directResult.stopReason, directResult.errorMessage).toBe("stop");
        const directRequest = requests.shift();
        assert(directRequest);
        const direct = await directRequest.json();
        const managedBody = await completion.send(stream, onPayload);
        if (wireEffort) {
          expect(direct).toHaveProperty("reasoning_effort", wireEffort);
          expect(managedBody).toHaveProperty("reasoning_effort", wireEffort);
        } else {
          expect(direct).not.toHaveProperty("reasoning_effort");
          expect(managedBody).not.toHaveProperty("reasoning_effort");
        }
        expect(pin.reasoning_effort).toBe("max");
      }
    }
    await checkRestrictedAccount({}, "max");
    await checkRestrictedAccount(lowAndHigh, "high");
    await checkRestrictedAccount(lowOnly, undefined);
    await checkRestrictedAccount(highOnly, "high");
    await checkRestrictedAccount(noEfforts, undefined);
    await checkRestrictedAccount(disabledMax, undefined);
    await checkRestrictedAccount(highAndMax, "max");

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<ThinkingLevel | undefined>(undefined, "off", "low", "high", "max"),
        fc.constantFrom(highOnly, noEfforts, disabledMax),
        fc.boolean(),
        async (reasoning, restriction, copy) => {
          async function send(
            compat: Model<"openai-completions">["compat"],
            saved = true,
          ): Promise<unknown> {
            const model = attachModelProviderRuntimePluginHandle(
              makeProviderModelFixture<"openai-completions">({
                id,
                provider: providerId,
                api: "openai-completions",
                baseUrl,
                reasoning: true,
                compat,
              }),
              { provider: providerId, modelId: id, plugin },
            );
            const params = { extra_body: saved ? pin : { tool_choice: "none" } };
            const prepared = prepareModelForSimpleCompletion({
              apiRegistry: runtime.registry,
              model,
              cfg: { agents: { defaults: { params } } },
            });
            const result = await runtime.completeSimple(prepared, context, {
              apiKey: "fixture",
              reasoning,
              onPayload: copy ? (payload) => structuredClone(payload) : undefined,
            });
            expect(result.stopReason, result.errorMessage).toBe("stop");
            expect(requests).toHaveLength(1);
            const request = requests.shift();
            assert(request);
            expect(request.url).toBe(`${baseUrl}/chat/completions`);
            return request.json();
          }
          expect(await send(highAndMax)).toHaveProperty("reasoning_effort", "max");
          const limited = await send(restriction);
          expect(limited).toEqual(await send(restriction, false));
          expect(limited).not.toHaveProperty("reasoning_effort", "max");
          expect(limited).toMatchObject({
            tools: [{ function: { name: "lookup" } }],
            tool_choice: "none",
          });
          expect(await send(highAndMax)).toHaveProperty("reasoning_effort", "max");
        },
      ),
      { seed: 26122026, numRuns: 16 },
    );
  },
);

it.each([
  [
    "kimi",
    "kimi-k3",
    "high",
    lowAndHigh,
    clearTemplate,
    clearTemplate,
    "high",
    undefined,
    templateLow,
  ],
  ["kimi", "kimi-k3", "high", lowAndHigh, {}, templateLow, undefined, undefined, templateLow],
  ["zai", "glm-5.2", "high", binaryTemplate, clearTemplate, clearTemplate, undefined],
  ["qwen", "qwen3.8-flash", "xhigh", disabledTemplate, clearTemplate, clearTemplate, undefined],
  ["zai", "glm-5.2", "high", offOrLow, scalarOff, disabledSwitch, "none"],
  ["zai", "glm-5.2", "high", highOnly, clearEffort, clearEffort, null],
  ["zai", "glm-5.2", "off", offAsLow, clearEffort, clearedOff, null],
  ["zai", "glm-5.2", "high", {}, switchWithClear, clearedOff, null],
  ["zai", "glm-5.3", "high", highAsOff, clearEffort, clearEffort, null],
  ["zai", "glm-5.3", "high", minimumTemplate, {}, templateOn, "low"],
  [
    "qwen",
    "qwen3.8-flash",
    "high",
    clearTemplateEffort,
    { reasoning: { exclude: true } },
    { ...templateOff, reasoning: { exclude: true } },
    undefined,
  ],
  ["qwen", "qwen3.7-plus", "high", {}, budgetWithClear, budget, undefined],
  ["qwen", "qwen3.7-plus", "high", nativeSwitch, budgetWithClear, budget, undefined],
  ["qwen", "qwen3.8-flash", "high", nativeSwitch, budgetWithClear, budget, undefined],
  ["qwen", "qwen3.8-flash", "high", {}, budgetWithClear, budget, undefined],
  ["qwen", "qwen4-max", "high", binaryTemplate, budgetWithClear, budgetWithClear, null],
  ["qwen", "qwen3.8-flash", "high", clearTemplateEffort, clearEffort, templateOff, null],
  [
    "qwen",
    "qwen3.8-flash",
    "high",
    { thinkingFormat: "qwen" },
    switchWithClear,
    switchWithClear,
    null,
  ],
  [
    "qwen",
    "qwen4-max",
    "high",
    binaryTemplate,
    { ...templateOff, ...clearEffort },
    templateOff,
    null,
  ],
  ["qwen", "qwen4-max", "high", binaryTemplate, templateWithClear, templateWithClear, null],
  [
    "qwen",
    "qwen4-max",
    "high",
    binaryTemplate,
    { ...templateWithClear, enable_thinking: false },
    { ...templateWithClear, enable_thinking: false },
    null,
  ],
  [
    "qwen",
    "qwen4-max",
    "high",
    binaryTemplate,
    { ...templateOn, ...clearEffort },
    templateOn,
    null,
  ],
  [
    "qwen",
    "qwen4-max",
    "high",
    binaryTemplate,
    { ...clearEffort, chat_template_kwargs: { enable_thinking: true, preserve_thinking: false } },
    { chat_template_kwargs: { enable_thinking: true, preserve_thinking: false } },
    null,
  ],
  ["qwen", "qwen4-max", "off", binaryTemplate, templateWithClear, templateWithClear, null],
  [
    "qwen",
    "qwen3.8-flash",
    "off",
    binaryTemplate,
    { ...templateWithClear, ...budget },
    { ...templateWithClear, ...budget },
    null,
  ],
  ["zai", "glm-5.3", "high", {}, clearEffort, clearEffort, null],
  ["xiaomi", "mimo-v2.5", "high", highOnly, clearEffort, clearEffort, null],
  ["xiaomi", "mimo-v2.5-pro", "high", highOnly, explicitMax, {}, "high"],
  ["xiaomi", "mimo-v2.6-pro-ultraspeed", "off", highOnly, explicitMax, {}, undefined],
  ["xiaomi-token-plan", "mimo-v2.5", undefined, highOnly, explicitMax, {}, undefined],
  ["xiaomi-token-plan", "mimo-v2.6-flash", "max", noEfforts, explicitMax, {}, undefined],
  ["xiaomi-token-plan", "mimo-v2.6-pro", "high", disabledMax, explicitMax, {}, undefined],
  ["xiaomi", "mimo-v2.5", "high", highAndMax, explicitMax, {}, "max"],
  ["xiaomi", "mimo-v2.5-pro", "high", {}, explicitMax, {}, "max"],
  ["xiaomi-token-plan", "mimo-v2.6-pro-ultraspeed", "high", highOnly, explicitMax, {}, "max"],
  ["zai", "glm-5.3", "off", binaryTemplate, clearTemplate, clearTemplate, undefined],
  ["xiaomi", "mimo-v2.5", "off", binaryTemplate, clearTemplate, clearTemplate, undefined],
  ["zai", "glm-5.2", "high", binaryTemplate, {}, templateOff, undefined, undefined, templateOff],
  ["zai", "glm-5.2", "off", binaryTemplate, {}, templateOn, undefined, undefined, templateOnCamel],
  [
    "zai",
    "glm-5.2",
    "high",
    binaryTemplate,
    templateOff,
    templateOff,
    undefined,
    undefined,
    templateOnCamel,
  ],
  ["zai", "glm-5.3", "off", maxOnly, {}, {}, "max"],
  [
    "zai",
    "glm-5.4",
    "off",
    {},
    { thinking: explicitThinking },
    { thinking: explicitThinking },
    undefined,
  ],
  ["zai", "glm-5.2", "high", lowOnly, { reasoning_effort: "low" }, {}, "low"],
  ["zai", "glm-5.2", "high", offOrHigh, { reasoning_effort: "none" }, {}, "none"],
  ["zai", "glm-5.2", "high", {}, { reasoning_effort: "none" }, {}, "none"],
  ["zai", "glm-5.2", "high", lowOnly, explicitOff, { thinking: { type: "disabled" } }, undefined],
  ["zai", "glm-5.3", "high", lowOnly, explicitOff, { thinking: { type: "disabled" } }, undefined],
  [
    "zai",
    "glm-5.2",
    "high",
    lowOnly,
    { reasoning_effort: "max" },
    { thinking: { type: "enabled" } },
    undefined,
  ],
  [
    "zai",
    "glm-5.2",
    "high",
    { supportsReasoningEffort: false },
    { reasoning_effort: "low" },
    { thinking: { type: "enabled" } },
    undefined,
  ],
  ["qwen", "qwen3.8-flash", "low", disabledDefault, {}, { enable_thinking: true }, "low"],
  [
    "qwen",
    "qwen3.8-flash",
    "xhigh",
    disabledWithoutScalar,
    { enable_thinking: true },
    { enable_thinking: true },
    undefined,
  ],
  ["qwen", "qwen3.8-flash", "medium", proxyMax, explicitMax, { enable_thinking: true }, "max"],
  ["qwen", "qwen3.8-flash", "medium", {}, explicitMax, { enable_thinking: true }, "xhigh"],
  [
    "qwen",
    "qwen3.8-flash",
    "medium",
    qwenUpper,
    explicitUpper,
    { enable_thinking: true },
    "xhigh",
    hiddenUpper,
  ],
  [
    "qwen",
    "qwen3.8-flash",
    "medium",
    lowOnly,
    explicitUpper,
    { enable_thinking: true },
    "low",
    hiddenUpper,
  ],
  [
    "qwen-token-plan",
    "qwen3.8-max",
    "medium",
    disabledDefault,
    {},
    { enable_thinking: true },
    "medium",
  ],
  ["qwen", "qwen3.8-flash", undefined, disabledDefault, {}, { enable_thinking: false }, undefined],
] as const)(
  "resolves direct completion overrides for %s/%s at %s with %j and %j",
  async (
    providerId,
    id,
    reasoning,
    compat,
    extraBody,
    expected,
    effort,
    thinkingLevelMap?: typeof hiddenUpper,
    templateParams?: typeof templateOff | typeof templateOnCamel | typeof templateLow,
  ) => {
    const plugin = requireRegisteredProvider(providers, providerId);
    const model = attachModelProviderRuntimePluginHandle(
      makeProviderModelFixture<"openai-completions">({
        id,
        api: "openai-completions",
        provider: providerId,
        baseUrl: "https://example.invalid/v1",
        reasoning: true,
        compat,
        thinkingLevelMap,
      }),
      { provider: providerId, modelId: id, plugin },
    );
    const config = {
      agents: { entries: { worker: { params: { ...templateParams, extraBody } } } },
    };
    const completion = captureCompletion(model, reasoning);
    const stream = completion.host.plugin.wrapSimpleCompletionStream({
      provider: providerId,
      config,
      context: {
        config,
        agentId: "worker",
        provider: providerId,
        modelId: id,
        model,
        streamFn: (_model, context, options) =>
          streamSimpleOpenAICompletions(model, context, options),
      },
    });
    assert(stream);
    const body = await completion.send(stream);
    expect(body).toMatchObject(expected);
    if (effort === undefined) {
      expect(body).not.toHaveProperty("reasoning_effort");
    } else {
      expect(body).toHaveProperty("reasoning_effort", effort);
    }
    if ("reasoning_effort" in extraBody && extraBody.reasoning_effort === null) {
      const copy = await completion.sendCopies(stream);
      if ("thinking_budget" in extraBody && compat === nativeSwitch) {
        await completion.checkBudgetAfterMessageEdit(stream, body);
      }
      if (
        providerId === "qwen" &&
        compat === binaryTemplate &&
        "chat_template_kwargs" in expected
      ) {
        assert(body && typeof body === "object");
        expect(body).toHaveProperty("chat_template_kwargs", expected.chat_template_kwargs);
        const normalized = {
          ...body,
          chat_template_kwargs: {
            preserve_thinking: true,
            enable_thinking: reasoning === "high",
            ...expected.chat_template_kwargs,
          },
        };
        Reflect.deleteProperty(normalized, "enable_thinking");
        expect(copy).toEqual(normalized);
      } else {
        expect(copy).toEqual(body);
      }
    }
  },
);

it.each([
  [
    "zai",
    "glm-5.2",
    "high",
    "chatTemplateKwargs",
    binaryTemplate,
    templateOff.chat_template_kwargs,
    undefined,
    templateOff,
  ],
  [
    "xiaomi",
    "mimo-v2.5",
    "off",
    "chat_template_kwargs",
    binaryTemplate,
    templateOn.chat_template_kwargs,
    undefined,
    templateOn,
  ],
  ["zai", "glm-5.4", "off", "extra_body", {}, { thinking: explicitThinking }],
  ["zai", "glm-5.2", "off", "extra_body", {}, { ...clearEffort, thinking: explicitThinking }],
  ["xiaomi", "mimo-v2.5", "off", "extraBody", {}, { ...clearEffort, thinking: explicitThinking }],
  ["zai", "glm-5.2", "high", "extra_body", binaryTemplate, clearTemplate],
  ["qwen-token-plan", "qwen3.8-max", "xhigh", "extra_body", disabledTemplate, clearTemplate],
  ["zai", "glm-5.2", "high", "extraBody", offOrLow, scalarOff, undefined, explicitOff],
  ["zai", "glm-5.2", "high", "extraBody", highOnly, clearEffort],
  ["zai", "glm-5.2", "off", "extraBody", offAsLow, clearEffort, undefined, clearedOff],
  ["zai", "glm-5.2", "high", "extra_body", {}, switchWithClear],
  ["zai", "glm-5.3", "high", "extraBody", highAsOff, clearEffort],
  [
    "zai",
    "glm-5.3",
    "high",
    "extraBody",
    minimumTemplate,
    {},
    undefined,
    {
      ...templateOn,
      reasoning_effort: "low",
    },
  ],
  [
    "qwen-token-plan",
    "qwen3.8-max",
    "high",
    "extra_body",
    clearTemplateEffort,
    clearEffort,
    undefined,
    { ...templateOff, ...clearEffort },
  ],
  ["xiaomi", "mimo-v2.5", "off", "extra_body", highOnly, clearEffort, undefined, clearedOff],
  [
    "qwen",
    "qwen3.8-flash",
    "high",
    "extra_body",
    qwenUpper,
    clearEffort,
    undefined,
    { reasoning_effort: "xhigh" },
  ],
  [
    "qwen-token-plan",
    "qwen3.8-max",
    "high",
    "extraBody",
    qwenUpper,
    clearEffort,
    undefined,
    { reasoning_effort: "xhigh" },
  ],
  [
    "qwen",
    "qwen4-max",
    "high",
    "extra_body",
    highOnly,
    clearEffort,
    undefined,
    { reasoning_effort: "high" },
  ],
  [
    "qwen-token-plan",
    "qwen4-max",
    "high",
    "extraBody",
    noEfforts,
    clearEffort,
    undefined,
    { enable_thinking: true },
  ],
  ["deepseek", "deepseek-v4-pro", "high", "extra_body", highOnly, clearEffort],
  ["opencode-go", "deepseek-v4-pro", "high", "extra_body", highOnly, clearEffort],
  ["opencode-go", "deepseek-v4-flash", "high", "extraBody", highOnly, clearEffort],
  ["opencode-go", "deepseek-v4.1-flash", "off", "extra_body", highOnly, clearEffort],
  [
    "qwen-token-plan",
    "qwen4-max",
    "high",
    "extra_body",
    binaryTemplate,
    templateWithClear,
    undefined,
    undefined,
    selectedLanguageTemplate(true),
  ],
  [
    "qwen",
    "qwen4-max",
    "off",
    "extra_body",
    binaryTemplate,
    templateWithClear,
    undefined,
    undefined,
    selectedLanguageTemplate(false),
  ],
  [
    "qwen-token-plan",
    "qwen4-max",
    "high",
    "extra_body",
    { ...binaryTemplate, ...highAsOff },
    templateWithClear,
    undefined,
    { ...templateOff, ...clearEffort },
  ],
  [
    "qwen",
    "qwen3.8-flash",
    "high",
    "extraBody",
    binaryTemplate,
    { chat_template_kwargs: { enable_thinking: null }, ...clearEffort },
    undefined,
    undefined,
    { chat_template_kwargs: { enable_thinking: null, preserve_thinking: true } },
  ],
  ["zai", "glm-5.3", "high", "extra_body", {}, clearEffort],
  ["qwen", "qwen3.7-plus", "high", "extra_body", {}, budgetWithClear, undefined, budget],
  ["qwen", "qwen3.7-plus", "high", "extra_body", nativeSwitch, budgetWithClear, undefined, budget],
  ["qwen", "qwen3.8-flash", "high", "extra_body", nativeSwitch, budgetWithClear, undefined, budget],
  ["qwen-token-plan", "qwen4-max", "high", "extraBody", binaryTemplate, budgetWithClear],
  ["qwen", "qwen3.8-flash", "high", "extra_body", { thinkingFormat: "qwen" }, switchWithClear],
  [
    "qwen-token-plan",
    "qwen4-max",
    "high",
    "extraBody",
    binaryTemplate,
    { ...templateOff, ...clearEffort },
    undefined,
    undefined,
    { chat_template_kwargs: { enable_thinking: false, preserve_thinking: true } },
  ],
  ["xiaomi", "mimo-v2.5", "high", "extra_body", highOnly, clearEffort],
  ["zai", "glm-5.3", "off", "extraBody", binaryTemplate, clearTemplate],
  ["xiaomi", "mimo-v2.5", "off", "extra_body", binaryTemplate, clearTemplate],
  ["zai", "glm-5.4", "off", "extraBody", {}, { thinking: explicitThinking }],
  ["zai", "glm-5.2", "high", "extraBody", offOrHigh, { reasoning_effort: "none" }],
  ["zai", "glm-5.2", "off", "extra_body", offOrHigh, explicitHigh],
  ["xiaomi", "mimo-v2.5", "high", "extra_body", offOrHigh, explicitOff],
  ["xiaomi", "mimo-v2.5", "off", "extraBody", offOrHigh, explicitHigh],
  ["xiaomi-token-plan", "mimo-v2.5", "high", "extraBody", lowOnly, { reasoning_effort: "low" }],
  ["qwen", "qwen3.8-flash", "medium", "extra_body", qwenUpper, explicitUpper, hiddenUpper],
  ["qwen", "qwen3.8-flash", "medium", "extra_body", proxyMax, explicitMax],
  ["xiaomi", "mimo-v2.5", "high", "extra_body", highOnly, disabledSwitch],
  [
    "xiaomi",
    "mimo-v2.5",
    "high",
    "extra_body",
    highOnly,
    { ...disabledSwitch, reasoning_effort: "max" },
    undefined,
    disabledSwitch,
  ],
] as const)(
  "preserves configured effort on %s/%s at %s from %s with %j and %j",
  async (
    providerId,
    id,
    reasoning,
    key,
    compat,
    body,
    thinkingLevelMap?: typeof hiddenUpper,
    expected: Record<string, unknown> = body,
    copyOverrides?: Record<string, unknown>,
  ) => {
    const model = makeProviderModelFixture<"openai-completions">({
      id,
      provider: providerId,
      api: "openai-completions",
      reasoning: true,
      baseUrl: "https://example.invalid/v1",
      compat,
      thinkingLevelMap,
    });
    const extraParams = { [key]: body };
    const wrapped = requireRegisteredProvider(providers, providerId).wrapStreamFn?.({
      provider: model.provider,
      modelId: model.id,
      model,
      thinkingLevel: reasoning,
      extraParams,
      streamFn: createOpenAICompletionsTransportStreamFn(),
    });
    assert(wrapped);
    const stream = createOpenAICompletionsPayloadPolicyWrapper(wrapped, [extraParams]);
    const completion = captureCompletion(model, reasoning);
    const payload = await completion.send(stream);
    expect(payload).toMatchObject(expected);
    if (compat === binaryTemplate && body === templateWithClear) {
      expect(payload).toHaveProperty(
        "chat_template_kwargs",
        templateWithClear.chat_template_kwargs,
      );
    }
    if ("reasoning_effort" in body && body.reasoning_effort === null) {
      assert(payload && typeof payload === "object");
      expect(await completion.sendCopies(stream)).toEqual({ ...payload, ...copyOverrides });
      if ("thinking_budget" in body) {
        if (compat === binaryTemplate) {
          expect(payload).toHaveProperty("reasoning_effort", null);
        } else {
          expect(payload).not.toHaveProperty("reasoning_effort");
          await completion.checkBudgetAfterMessageEdit(stream, payload);
        }
      }
      if ((providerId === "deepseek" || providerId === "opencode-go") && reasoning === "high") {
        for (const [options, expectedEffort] of [
          [{ exclude: true }, null],
          [{ exclude: false }, null],
          [{ exclude: true, enabled: false }, "high"],
          [{ exclude: true, effort: "low" }, "high"],
          [{ exclude: true, max_tokens: 128 }, "high"],
        ] as const) {
          const edited = await completion.send(stream, (input) => {
            assert(input && typeof input === "object");
            return { ...input, reasoning: options };
          });
          expect(edited).toMatchObject({
            reasoning_effort: expectedEffort,
            reasoning: options,
            thinking: { type: "enabled" },
          });
        }
      }
      if (providerId === "deepseek") {
        const plain = await completion.send(stream, (input) => {
          const copy = structuredClone(input);
          assert(
            copy && typeof copy === "object" && "messages" in copy && Array.isArray(copy.messages),
          );
          for (const item of copy.messages) {
            Object.setPrototypeOf(item, null);
          }
          return copy;
        });
        expect(plain).toEqual(payload);
        const stamped = await completion.send(stream, (input) => {
          assert(input && typeof input === "object");
          return { ...input, note: new Date(0) };
        });
        expect(stamped).toEqual({ ...payload, note: new Date(0).toISOString() });
        for (const edit of [false, true]) {
          const annotated = await completion.send(stream, (input) => {
            const copy = structuredClone(input);
            assert(
              copy &&
                typeof copy === "object" &&
                "messages" in copy &&
                Array.isArray(copy.messages),
            );
            const first: unknown = copy.messages[0];
            assert(first && typeof first === "object");
            Object.assign(copy, { [Symbol("trace")]: new Date(0) });
            Object.assign(copy.messages, { trace: new Date(0) });
            Object.assign(first, { [Symbol("annotation")]: new Date(0), note: Symbol("note") });
            Object.defineProperty(first, "trace", {
              get() {
                throw new Error("Non-enumerable message metadata was read");
              },
            });
            if (edit) {
              Object.assign(first, { content: "edited" });
            }
            return copy;
          });
          if (edit) {
            expect(annotated).toMatchObject({
              messages: [{ content: "edited" }],
              reasoning_effort: "high",
            });
          } else {
            expect(annotated).toEqual(payload);
          }
        }
        for (const effort of ["low", undefined]) {
          const edited = await completion.send(stream, (input) => {
            assert(input && typeof input === "object");
            const next = { ...input, reasoning_effort: effort };
            if (!effort) {
              Reflect.deleteProperty(next, "reasoning_effort");
            }
            return next;
          });
          expect(edited).toHaveProperty("reasoning_effort", "high");
        }
        for (const mutate of [false, true]) {
          const replay = await completion.send(stream, (input) => {
            assert(input && typeof input === "object");
            const messages = [{ role: "assistant", content: "prior" }];
            if (mutate) {
              Object.assign(input, { messages });
            }
            return { ...input, messages };
          });
          expect(replay).toMatchObject({
            messages: [{ role: "assistant", content: "prior", reasoning_content: "" }],
            reasoning_effort: "high",
          });
        }
      }
      if (providerId === "qwen" || providerId === "qwen-token-plan") {
        for (const mutate of [false, true]) {
          const conflicting = await completion.send(stream, (input) => {
            assert(input && typeof input === "object");
            const conflict = { effort: "high" };
            if (mutate) {
              Object.assign(input, { reasoning: conflict });
            }
            return { ...input, reasoning: conflict };
          });
          expect(conflicting).not.toHaveProperty("reasoning");
        }
      }
    }
    if (!("reasoning_effort" in expected)) {
      expect(payload).not.toHaveProperty("reasoning_effort");
    }
  },
);

it.each([
  ["glm-5.2", true, "high", "enabled"],
  ["glm-5.2", false, "high", "enabled"],
  ["glm-5.2", false, "off", "disabled"],
  ["glm-5.3", true, undefined, "enabled"],
] as const)(
  "sends a binary switch for %s with direct=%s, level=%s and no scalar effort",
  async (id, direct, level, type) => {
    const model = makeProviderModelFixture<"openai-completions">({
      id,
      api: "openai-completions",
      provider: "zai",
      baseUrl: "https://api.z.ai/api/paas/v4",
      reasoning: true,
      compat: { supportsReasoningEffort: false },
    });
    const wrap = direct ? zai.wrapSimpleCompletionStreamFn : zai.wrapStreamFn;
    const wrapped = wrap?.({
      provider: model.provider,
      modelId: model.id,
      model,
      thinkingLevel: level,
      streamFn: direct
        ? (_model, context, options) =>
            streamOpenAICompletions(model, context, {
              ...options,
              reasoningEffort: options?.reasoning,
            })
        : createOpenAICompletionsTransportStreamFn(),
    });
    assert(wrapped);
    const body = await captureCompletion(model, level).send(wrapped);
    expect(body).toMatchObject({ thinking: { type } });
    if (direct && level === "high") {
      expect(body).toMatchObject({ thinking: { clear_thinking: false } });
    }
    expect(body).not.toHaveProperty("reasoning_effort");
  },
);

it.each([
  { requested: "high", mapped: false, effective: "high" },
  { requested: "high", mapped: true, effective: "high" },
  { requested: "max", mapped: false, effective: "high" },
  { requested: "max", mapped: true, effective: "max" },
] as const)(
  "records and sends $effective for DeepSeek V4 Pro profile $requested with max mapped=$mapped",
  async ({ requested, mapped, effective }) => {
    const row = {
      provider,
      id: wireModelId,
      api: "openai-completions",
      baseUrl: "https://example.test/v1",
      reasoning: true,
      ...(mapped ? { thinkingLevelMap: { max: "max" } } : {}),
    } as const;
    const model = makeProviderModelFixture<"openai-completions">(row);
    const route = { provider, modelId, wireModelId };
    const preparedModelProfile =
      requested === "high"
        ? prepareCandidateModelProfile({ ...route, runtime: "openclaw" })
        : prepareThinkingProfileFixture({ ...route, level: requested });
    if (requested === "high") {
      expect(preparedModelProfile.modelProfile.resolved.profileId).toBe(
        "openclaw/qwen-token-plan-deepseek-v4-pro",
      );
    }
    const selection = resolveThinkingSelectionForModel({
      provider,
      model: modelId,
      agentRuntime: "openclaw",
      providerPolicySource,
      preparedModelProfile,
      catalogResolver: () => row,
    });
    expect(selection).toStrictEqual(expectedProfileThinking(requested, requested, true));
    const thinking = prepareEmbeddedThinking(selection.level, model);
    expect(thinking.providerThinkingLevel).toBe(requested);

    const requests = captureRequests();
    const { session, sessionManager } = await promptSession(
      tokenPlan,
      { provider, modelId },
      model,
      thinking,
    );

    expect(session.thinkingLevel).toBe(effective);
    expect(
      sessionManager
        .getEntries()
        .filter((entry) => entry.type === "thinking_level_change")
        .map((entry) => entry.thinkingLevel),
    ).toEqual([effective]);
    expect(session.agent.state.messages.at(-1)).toMatchObject({
      role: "assistant",
      stopReason: "stop",
    });
    expect(streamMocks.streamSimple.mock.calls.map((call) => call[2]?.reasoning)).toEqual([
      effective,
    ]);
    expect(requests).toHaveLength(1);
    const [request] = requests;
    assert(request);
    expect(request.method).toBe("POST");
    expect(request.url).toBe(`${row.baseUrl}/chat/completions`);
    const body: unknown = await request.json();
    expect(body).toMatchObject({
      model: wireModelId,
      enable_thinking: true,
      reasoning_effort: effective,
    });
    expect(body).not.toHaveProperty("thinking");
  },
);

it.each([
  { source: "automatic", cfg: {}, pin: undefined, expected: ["xhigh", "max", "xhigh"] },
  { source: "explicit equal default", cfg: {}, pin: "xhigh", expected: ["xhigh", "high", "xhigh"] },
  { source: "explicit off", cfg: {}, pin: "off", expected: ["off", "low", "off"] },
  {
    source: "global high",
    cfg: { agents: { defaults: { thinkingDefault: "high" } } },
    pin: undefined,
    expected: ["medium", "high", "medium"],
  },
  {
    source: "per-model low",
    cfg: { agents: { defaults: { models: { "zai/glm-5.3": { params: { thinking: "low" } } } } } },
    pin: undefined,
    expected: ["xhigh", "low", "xhigh"],
  },
] as const)(
  "serializes the same intent for Qwen, GLM and Qwen again ($source)",
  async ({ source, cfg, pin, expected }) => {
    const requests = captureRequests();
    const qwen = { plugin: tokenPlan, id: "qwen3.8-max" };
    const routes = [qwen, { plugin: zai, id: "glm-5.3" }, qwen];
    const observed: string[] = [];
    for (const { plugin, id } of routes) {
      const model = makeProviderModelFixture<"openai-completions">({
        id,
        provider: plugin.id,
        api: "openai-completions",
        baseUrl: "https://example.test/v1",
        reasoning: true,
      });
      const route = { provider: plugin.id, modelId: id };
      const preparedModelProfile = prepareCandidateModelProfile({
        ...route,
        wireModelId: id,
        runtime: "openclaw",
      });
      const selection = resolveThinkingSelection({
        cfg,
        provider: plugin.id,
        model: id,
        agentRuntime: "openclaw",
        catalog: [model],
        providerPolicySource,
        preparedModelProfile,
        level: pin,
      });
      const automatic =
        source === "automatic" || (source === "per-model low" && plugin === tokenPlan);
      expect(selection.requestedProfileDefault).toBe(automatic ? true : undefined);
      const thinking = prepareEmbeddedThinking(selection.level, model);
      const { session } = await promptSession(plugin, route, model, thinking);
      expect(session.agent.state.messages.at(-1)).toMatchObject({
        role: "assistant",
        stopReason: "stop",
      });
      expect(requests).toHaveLength(1);
      const request = requests.pop();
      assert(request);
      const body: unknown = await request.json();
      expect(body).toMatchObject({ model: id });
      if (plugin === zai && source === "automatic") {
        expect(selection.requestedLevel).toBe("max");
        expect(selection.level).toBe("max");
        expect(thinking.providerThinkingLevel).toBe("max");
        expect(session.thinkingLevel).toBe("high");
        expect(streamMocks.streamSimple.mock.calls.at(-1)?.[2]?.reasoning).toBe("high");
      }
      expect(body).not.toHaveProperty("thinking");
      if (plugin === tokenPlan) {
        expect(body).toHaveProperty("enable_thinking", thinking.providerThinkingLevel !== "off");
      } else {
        expect(body).not.toHaveProperty("enable_thinking");
      }
      assert(body && typeof body === "object");
      if ("enable_thinking" in body && body.enable_thinking === false) {
        expect(body).not.toHaveProperty("reasoning_effort");
        observed.push("off");
      } else {
        assert("reasoning_effort" in body && typeof body.reasoning_effort === "string");
        observed.push(body.reasoning_effort);
      }
    }
    expect(observed).toEqual(expected);
  },
);
