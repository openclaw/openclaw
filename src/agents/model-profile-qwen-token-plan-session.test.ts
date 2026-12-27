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
import * as fc from "fast-check";
import { buildProviderStreamFamilyHooks } from "openclaw/plugin-sdk/provider-stream";
import { streamWithPayloadPatch } from "openclaw/plugin-sdk/provider-stream-shared";
import { assert, beforeAll, expect, it } from "vitest";
import { expectedProfileThinking } from "../../test/helpers/expected-thinking-selection.js";
import { loadBundledProviderPlugin } from "../../test/helpers/media-generation/bundled-provider-builders.js";
import { makeTextToolResult } from "../../test/helpers/text-tool-result.js";
import { resolveThinkingSelectionForModel } from "../auto-reply/thinking.js";
import type { Model } from "../llm/types.js";
import { attachModelProviderRuntimePluginHandle } from "../plugins/provider-hook-runtime.js";
import type { ProviderThinkingRegistry } from "../plugins/provider-thinking.types.js";
import type { ProviderPlugin } from "../plugins/types.js";
import {
  registerProviderPlugins,
  requireRegisteredProvider,
} from "../test-utils/plugin-registration.js";
import "./ai-transport-runtime-host.js";
import { prepareEmbeddedThinking } from "./embedded-agent-runner/utils.js";
import { prepareCandidateModelProfile } from "./model-profile-selection.js";
import { prepareThinkingProfileFixture } from "./model-profile-thinking.test-support.js";
import { resolveThinkingSelection } from "./model-thinking-default.js";
import { createOpenAICompletionsPayloadPolicyWrapper } from "./openai-completions-payload-policy.js";
import type { StreamFn, ThinkingLevel } from "./runtime/index.js";
import {
  createTestSession,
  registerAgentSessionLoopTestLifecycle,
  streamMocks,
} from "./sessions/agent-session-loop-correctness.test-support.js";
import { completionChunk } from "./simple-completion.test-support.js";
import { makeAgentAssistantMessage } from "./test-helpers/agent-message-fixtures.js";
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
    await loadBundledProviderPlugin("kimi"),
    await loadBundledProviderPlugin("openrouter"),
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

function captureCompletion(
  model: Model,
  reasoning: ThinkingLevel | undefined,
  context: Parameters<StreamFn>[1] = {
    messages: [{ role: "user", content: "hello", timestamp: 1 }],
  },
) {
  const requests: Request[] = [];
  const host = captureHost(requests, model.id);
  async function send(
    stream: StreamFn,
    onPayload?: NonNullable<Parameters<StreamFn>[2]>["onPayload"],
  ): Promise<unknown> {
    const response = await runWithAiTransportHost(host, () =>
      stream(model, context, { apiKey: "fixture", reasoning, onPayload }),
    );
    const result = await response.result();
    expect(result.stopReason, result.errorMessage).toBe("stop");
    expect(requests).toHaveLength(1);
    const request = requests.shift();
    assert(request);
    return request.json();
  }
  async function checkCopiedClear(stream: StreamFn, original: unknown) {
    assert(original && typeof original === "object");
    const copied = await send(stream, (body) => structuredClone(body));
    // A copy must also keep the serialized field order for prompt caches.
    expect(JSON.stringify(copied)).toBe(JSON.stringify(original));
    const annotated = await send(stream, async (body) => {
      assert(body && typeof body === "object");
      return { ...body, note: "added" };
    });
    expect(annotated).toEqual({ ...original, note: "added" });
  }
  return { host, send, checkCopiedClear };
}

it.each([false, true])(
  "leaves provider serializers on the normal merge path (opted in: %s)",
  async (preserveCopiedClear) => {
    const model = makeProviderModelFixture<"openai-completions">({
      id: "proxy",
      provider: "example",
      api: "openai-completions",
      baseUrl: "https://example.invalid/v1",
      reasoning: true,
    });
    let serialized = 0;
    const formatting = {
      toJSON() {
        serialized++;
        return { compact: true };
      },
    };
    const transport = createOpenAICompletionsTransportStreamFn();
    const stream = createOpenAICompletionsPayloadPolicyWrapper(
      (target, context, options) =>
        streamWithPayloadPatch(transport, target, context, options, () => {}, undefined, {
          preserveCopiedClear,
        }),
      [{ extra_body: { reasoning_effort: null, chat_template_kwargs: { formatting } } }],
    );
    const { send } = captureCompletion(model, "high");
    for (const copy of [false, true]) {
      const sent = await send(stream, (input) => {
        assert(input && typeof input === "object");
        return copy ? { ...input } : undefined;
      });
      expect(sent).toMatchObject({
        reasoning_effort: null,
        chat_template_kwargs: { formatting: { compact: true } },
      });
    }
    expect(serialized).toBe(2);
  },
);

it.each(["host", "plain", "opted in"] as const)(
  "keeps configured field order for the %s path",
  async (style) => {
    const model = makeProviderModelFixture<"openai-completions">({
      id: "proxy",
      provider: "example",
      api: "openai-completions",
      baseUrl: "https://example.invalid/v1",
      reasoning: true,
    });
    const transport = createOpenAICompletionsTransportStreamFn();
    const patchedStream: StreamFn = (target, context, options) =>
      streamWithPayloadPatch(
        transport,
        target,
        context,
        options,
        (payload) => {
          payload.provider_option = true;
        },
        undefined,
        { preserveCopiedClear: style === "opted in" },
      );
    const { send } = captureCompletion(model, "high");
    const measure = async (controls: Record<string, unknown>) => {
      const stream = createOpenAICompletionsPayloadPolicyWrapper(
        style === "host" ? transport : patchedStream,
        [{ extra_body: { enable_thinking: true, ...controls } }],
      );
      let reads = 0;
      const wire = await send(stream, (input) => {
        assert(input && typeof input === "object");
        const copy = { ...input, temperature: 0 };
        // oxlint-disable-next-line unicorn/no-thenable -- Count the host’s promise checks on a synchronous hook result.
        Object.defineProperty(copy, "then", {
          get() {
            copy.temperature = ++reads / 10;
            return undefined;
          },
        });
        return copy;
      });
      expect(wire).toHaveProperty("temperature", reads / 10);
      return reads;
    };
    const withoutClear = await measure({});
    expect(withoutClear).toBeGreaterThan(0);
    expect(await measure({ reasoning_effort: null })).toBe(withoutClear);

    for (const clearFirst of [true, false]) {
      const controls = clearFirst
        ? { reasoning_effort: null, enable_thinking: true }
        : { enable_thinking: true, reasoning_effort: null };
      const stream = createOpenAICompletionsPayloadPolicyWrapper(
        style === "host" ? transport : patchedStream,
        [{ extra_body: { ...controls, temperature: 0.2 } }],
      );
      const sent = await send(stream, (body) => {
        assert(body && typeof body === "object");
        const copy: Record<string, unknown> = { ...body, temperature: 1 };
        Object.defineProperty(copy, "enable_thinking", {
          enumerable: true,
          get: () => true,
          set: () => {
            copy.reasoning_effort = "high";
          },
        });
        return copy;
      });
      expect(sent).toMatchObject({
        enable_thinking: true,
        temperature: 0.2,
        reasoning_effort: clearFirst ? "high" : null,
      });
    }
  },
);

it("keeps the receiver of a copied switch with private state", async () => {
  const model = makeProviderModelFixture<"openai-completions">({
    id: "deepseek-v4-pro",
    provider: "deepseek",
    api: "openai-completions",
    baseUrl: "https://example.invalid/v1",
    reasoning: true,
  });
  const stream = configuredTransport(model, "high", { extra_body: { reasoning_effort: null } });
  const { send } = captureCompletion(model, "high");
  class Replacement {
    #thinking: unknown;
    constructor(body: object) {
      Object.assign(this, body);
      Object.defineProperty(this, "thinking", {
        enumerable: true,
        get(this: Replacement) {
          return this.#thinking;
        },
        set(this: Replacement, value: unknown) {
          this.#thinking = value;
        },
      });
    }
  }
  const sent = await send(stream, (body) => {
    assert(body && typeof body === "object");
    return new Replacement(body);
  });
  expect(sent).toMatchObject({ thinking: { type: "enabled" }, reasoning_effort: "high" });
});

it("keeps inherited switch accessors on the instance that owns them", async () => {
  const model = makeProviderModelFixture<"openai-completions">({
    id: "deepseek-v4-pro",
    provider: "deepseek",
    api: "openai-completions",
    baseUrl: "https://example.invalid/v1",
    reasoning: true,
  });
  const stream = configuredTransport(model, "high", { extra_body: { reasoning_effort: null } });
  const { send } = captureCompletion(model, "high");
  class Switch {
    #mode: unknown;
    get thinking() {
      return this.#mode;
    }
    set thinking(value: unknown) {
      this.#mode = value;
    }
  }
  class Replacement extends Switch {
    #effort: unknown = null;
    constructor() {
      super();
      Object.defineProperty(this, "reasoning_effort", {
        enumerable: true,
        get: () => this.#effort,
        set: (value) => {
          this.#effort = value;
        },
      });
    }
  }
  const copy = new Replacement();
  const sent = await send(stream, async (body) => {
    assert(body && typeof body === "object");
    return Object.assign(copy, body, { thinking: { type: "disabled" } });
  });
  expect(copy.thinking).toEqual({ type: "enabled" });
  expect(sent).toHaveProperty("reasoning_effort", "high");
  expect(sent).not.toHaveProperty("thinking");
});

it.each(["chat_template_kwargs", "chatTemplateKwargs", "extra_body"])(
  "keeps configured formatting for a partial %s replacement",
  async (key) => {
    const template = { enable_thinking: true, language: "en", formatting: { compact: true } };
    const model = makeProviderModelFixture<"openai-completions">({
      id: "qwen4-max",
      provider: "qwen",
      api: "openai-completions",
      baseUrl: "https://example.invalid/v1",
      reasoning: true,
      compat: binaryTemplate,
    });
    const params =
      key === "extra_body"
        ? { extra_body: { ...clearEffort, chat_template_kwargs: template } }
        : { extra_body: clearEffort, [key]: template };
    const stream = configuredTransport(model, "high", params);
    const { send } = captureCompletion(model, "high");
    for (const kept of [{}, { language: "en" }, { enable_thinking: true }]) {
      const sent = await send(stream, (body) => {
        assert(body && typeof body === "object");
        return { ...body, chat_template_kwargs: { ...kept, formatting: { compact: false } } };
      });
      expect(sent).toMatchObject({ reasoning_effort: null, chat_template_kwargs: template });
    }
  },
);

it.each(["same", "shallow", "deep", "explicit reset"])(
  "respects provider reconciliation for %s",
  async (style) => {
    const model = makeProviderModelFixture<"openai-completions">({
      id: "nested-only",
      provider: "example",
      api: "openai-completions",
      baseUrl: "https://example.invalid/v1",
      reasoning: true,
    });
    let edits = 0;
    const transport = createOpenAICompletionsTransportStreamFn();
    const stream = createOpenAICompletionsPayloadPolicyWrapper(
      (target, context, options) =>
        streamWithPayloadPatch(
          transport,
          target,
          context,
          options,
          (payload) => {
            delete payload.reasoning_effort;
            payload.reasoning = { enabled: true };
          },
          (payload, restore) => {
            edits++;
            if (style === "explicit reset") {
              expect(payload.reasoning_effort).toBeNull();
              restore();
            }
          },
          style === "explicit reset" ? { preserveCopiedClear: true } : undefined,
        ),
      [{ extra_body: { reasoning_effort: null } }],
    );
    const { send } = captureCompletion(model, "high");
    const wire = await send(stream, (payload) => {
      assert(payload && typeof payload === "object");
      if (style === "same") {
        return payload;
      }
      return style === "shallow" ? { ...payload } : Promise.resolve(structuredClone(payload));
    });
    expect(wire).toMatchObject({ reasoning: { enabled: true } });
    if (style !== "same") {
      expect(wire).not.toHaveProperty("reasoning_effort");
    }
    expect(edits).toBe(style === "same" || style === "explicit reset" ? 1 : 0);
  },
);

it.each(["retain", "first reset", "last reset", "plain patch"])(
  "composes copied clears across provider patches with %s",
  async (style) => {
    const model = makeProviderModelFixture<"openai-completions">({
      id: "chained",
      provider: "example",
      api: "openai-completions",
      baseUrl: "https://example.invalid/v1",
      reasoning: true,
    });
    const edits: string[] = [];
    function layer(next: StreamFn, name: string): StreamFn {
      return (target, context, options) =>
        streamWithPayloadPatch(
          next,
          target,
          context,
          options,
          (payload) => {
            payload.reasoning_effort = "high";
            if (name === "first") {
              delete payload.enable_thinking;
              delete payload.reasoning;
            }
          },
          (payload, restore) => {
            edits.push(name);
            expect(payload.reasoning_effort).toBeNull();
            if (style === name + " reset") {
              restore();
            }
          },
          { preserveCopiedClear: name !== "plain" },
        );
    }
    const last = layer(createOpenAICompletionsTransportStreamFn(), "last");
    const stream = createOpenAICompletionsPayloadPolicyWrapper(
      layer(style === "plain patch" ? layer(last, "plain") : last, "first"),
      [
        {
          extra_body: {
            reasoning_effort: null,
            enable_thinking: true,
            reasoning: { exclude: true },
          },
        },
      ],
    );
    const { send } = captureCompletion(model, "high");
    for (const deep of [false, true]) {
      edits.length = 0;
      const wire = await send(stream, (payload) => {
        assert(payload && typeof payload === "object");
        return deep ? Promise.resolve(structuredClone(payload)) : { ...payload };
      });
      expect(wire).toHaveProperty("reasoning_effort", style === "retain" ? null : "high");
      expect(wire).not.toHaveProperty("enable_thinking");
      expect(wire).not.toHaveProperty("reasoning");
      expect(edits).toEqual(
        style === "first reset" || style === "plain patch" ? ["first"] : ["first", "last"],
      );
    }
  },
);

function configuredTransport(
  model: Model,
  level: ThinkingLevel,
  extraParams: Record<string, unknown>,
) {
  const wrapped = requireRegisteredProvider(providers, model.provider).wrapStreamFn?.({
    provider: model.provider,
    modelId: model.id,
    model,
    thinkingLevel: level,
    extraParams,
    streamFn: createOpenAICompletionsTransportStreamFn(),
  });
  assert(wrapped);
  return createOpenAICompletionsPayloadPolicyWrapper(wrapped, [extraParams]);
}

function captureConfiguredClear(
  providerId: string,
  id: string,
  level: "off" | "high" = "high",
  thinking: Record<string, unknown> = { type: "enabled" },
  compat?: Model<"openai-completions">["compat"],
) {
  const routed = providerId === "openrouter";
  const model = makeProviderModelFixture<"openai-completions">({
    id,
    provider: providerId,
    api: "openai-completions",
    reasoning: true,
    compat,
    baseUrl: routed ? "https://openrouter.ai/api/v1" : "https://example.invalid/v1",
  });
  const extraParams = { extra_body: { reasoning_effort: null, thinking } };
  const stream = configuredTransport(model, level, extraParams);
  const completion = captureCompletion(model, level);
  return {
    send: (hook?: Parameters<typeof completion.send>[1]) => completion.send(stream, hook),
    configured: extraParams.extra_body,
  };
}

it.each([
  ["zai", "glm-5.2", "disabled"],
  ["xiaomi", "mimo-v2.5", "enabled"],
] as const)(
  "keeps thinking edits local to one off request on %s/%s",
  async (providerId, id, generated) => {
    const configured = { type: "enabled", clear_thinking: true };
    const { send } = captureConfiguredClear(providerId, id, "off", configured);
    for (const result of ["in-place", "shallow", "deep", "edit-copy"]) {
      const edited = await send((source) => {
        const body = result === "edit-copy" ? structuredClone(source) : source;
        assert(body && typeof body === "object" && "thinking" in body);
        const { thinking } = body;
        assert(thinking && typeof thinking === "object" && "clear_thinking" in thinking);
        thinking.clear_thinking = false;
        if (result === "shallow") {
          return { ...body };
        }
        if (result === "deep") {
          return Promise.resolve(structuredClone(body));
        }
        return result === "edit-copy" ? body : undefined;
      });
      expect(edited).toMatchObject({
        reasoning_effort: null,
        thinking: { type: "enabled", clear_thinking: false },
      });
      expect(configured.clear_thinking).toBe(true);
      expect(await send()).toMatchObject({ reasoning_effort: null, thinking: configured });
    }

    // A fresh object is an independent edit, even when its fields are identical.
    const replaced = await send(async (body) => {
      assert(body && typeof body === "object" && "thinking" in body);
      body.thinking = { ...configured };
      return body;
    });
    expect(replaced).toMatchObject({ reasoning_effort: null, thinking: { type: generated } });
    expect(replaced).not.toHaveProperty("thinking.clear_thinking");
    expect(await send()).toMatchObject({ reasoning_effort: null, thinking: configured });
  },
);

it.each([
  ["enabled", "disabled", undefined],
  ["disabled", "enabled", "high"],
] as const)(
  "rechecks an excluded scalar after editing GLM thinking from %s to %s",
  async (from, to, effort) => {
    const thinking = { type: from, clear_thinking: true };
    const { send } = captureConfiguredClear("zai", "glm-5.2", "high", thinking, highOnly);
    const result = await send((body) => {
      assert(body && typeof body === "object" && "thinking" in body);
      const control = body.thinking;
      assert(control && typeof control === "object" && "type" in control);
      control.type = to;
      Object.assign(body, { reasoning_effort: "max" });
    });
    expect(result).toMatchObject({ thinking: { type: to, clear_thinking: true } });
    if (effort) {
      expect(result).toHaveProperty("reasoning_effort", effort);
    } else {
      expect(result).not.toHaveProperty("reasoning_effort");
    }
    expect(thinking.type).toBe(from);
  },
);

it("leaves OpenRouter in control of its nested reasoning format on copies", async () => {
  const { send } = captureConfiguredClear("openrouter", "deepseek/deepseek-v4-pro");
  const sent = await send((body) => structuredClone(body));
  expect(sent).toMatchObject({ reasoning: { effort: "high" } });
  expect(sent).not.toHaveProperty("thinking");
  expect(sent).not.toHaveProperty("reasoning_effort");
});

it.each([
  ["deepseek", "deepseek-v4-pro", "high"],
  ["xiaomi", "mimo-v2.5", "off"],
  ["zai", "glm-5.2", "off"],
] as const)(
  "keeps %s/%s settings separate from a retained hook result",
  async (providerId, id, level) => {
    const thinking = { type: "enabled", clear_thinking: true };
    const { send } = captureConfiguredClear(providerId, id, level, thinking);
    const original = await send();
    assert(original && typeof original === "object");
    expect(original).toMatchObject({ reasoning_effort: null, thinking });
    for (const clone of [false, true]) {
      const retained: { result?: Record<string, unknown> } = {};
      const first = await send(async (body) => {
        assert(body && typeof body === "object");
        retained.result = clone ? structuredClone({ ...body }) : { ...body };
        return retained.result;
      });
      // DeepSeek replaces the mode object. Xiaomi and Z.AI accept the configured one.
      expect(first).toEqual(
        providerId === "deepseek" ? { ...original, thinking: { type: "enabled" } } : original,
      );
      const control = retained.result?.thinking;
      assert(control && typeof control === "object" && "type" in control);
      control.type = "disabled";
      expect(thinking.type).toBe("enabled");
      expect(await send()).toEqual(original);
    }
  },
);

it.each([
  ["zai", "glm-5.2"],
  ["xiaomi", "mimo-v2.5"],
] as const)(
  "keeps configured keys on a partial thinking copy for %s/%s",
  async (providerId, id) => {
    const configured = { type: "enabled", clear_thinking: false };
    const { send } = captureConfiguredClear(providerId, id, "high", configured);
    const original = await send();
    expect(original).toMatchObject({ reasoning_effort: null, thinking: configured });
    for (const deep of [false, true]) {
      const removed = await send((body) => {
        assert(body && typeof body === "object" && "thinking" in body);
        const control = body.thinking;
        assert(control && typeof control === "object");
        Reflect.deleteProperty(control, "clear_thinking");
        return deep ? structuredClone(body) : { ...body };
      });
      expect(removed).toEqual(original);
      const partial = await send((body) => {
        assert(body && typeof body === "object");
        const copy = { ...body, thinking: { type: "enabled" } };
        return deep ? Promise.resolve(structuredClone(copy)) : copy;
      });
      expect(partial).toEqual(original);
      const full = await send((body) => {
        assert(body && typeof body === "object");
        const thinking = { ...configured, clear_thinking: true };
        if (deep) {
          return structuredClone({ ...body, thinking });
        }
        Object.assign(body, { thinking });
        return { ...body };
      });
      expect(full).toMatchObject({
        reasoning_effort: null,
        thinking: { ...configured, clear_thinking: true },
      });
      const switched = await send((body) => {
        assert(body && typeof body === "object" && "thinking" in body);
        const control = body.thinking;
        assert(control && typeof control === "object");
        Object.assign(control, { type: "disabled", clear_thinking: true });
        return deep ? structuredClone(body) : { ...body };
      });
      expect(switched).toEqual(full);
      expect(configured.clear_thinking).toBe(false);
      expect(await send()).toEqual(original);
    }
  },
);

it("validates edits to a shared thinking object like edits to a deep copy", async () => {
  const { send, configured } = captureConfiguredClear("deepseek", "deepseek-v4-pro");
  const separate = await send((body) => {
    assert(body && typeof body === "object");
    return { ...body, thinking: { type: "disabled" } };
  });
  const shared = await send(async (body) => {
    assert(body && typeof body === "object" && "thinking" in body);
    const { thinking } = body;
    assert(thinking && typeof thinking === "object" && "type" in thinking);
    thinking.type = "disabled";
    return { ...body };
  });
  expect(separate).toMatchObject({ thinking: { type: "enabled" }, reasoning_effort: null });
  expect(shared).toEqual(separate);
  expect(configured.thinking.type).toBe("enabled");
});

it.each([
  ["zai", "glm-5.2", "high", false],
  ["zai", "glm-5.2", "high", true],
  ["xiaomi", "mimo-v2.5", "off", true],
] as const)(
  "applies a copied %s switch once on %s %s (clear %s)",
  async (providerId, id, level, clear) => {
    const model = makeProviderModelFixture<"openai-completions">({
      id,
      provider: providerId,
      api: "openai-completions",
      reasoning: true,
      baseUrl: "https://example.invalid/v1",
    });
    const body = {
      ...(providerId === "zai" ? { thinking: { type: "disabled" } } : {}),
      ...(clear ? { reasoning_effort: null } : {}),
    };
    const stream = configuredTransport(model, level, { extra_body: body });
    let state: unknown;
    let reads = 0;
    let writes = 0;
    const sent = await captureCompletion(model, level).send(stream, (input) => {
      assert(input && typeof input === "object");
      return {
        ...input,
        set thinking(value: unknown) {
          writes++;
          assert(writes === 1, "duplicate write");
          state = value;
        },
        get thinking() {
          reads++;
          assert(reads <= 2, "repeated thinking validation");
          return state;
        },
      };
    });
    expect(writes).toBe(1);
    expect(reads).toBe(providerId === "zai" ? 2 : 1);
    expect(sent).toMatchObject({ thinking: { type: "disabled" } });
    if (providerId === "xiaomi") {
      expect(sent).toHaveProperty("reasoning_effort", null);
    } else {
      expect(sent).not.toHaveProperty("reasoning_effort");
    }
  },
);

it.each([false, true])(
  "uses the validated tier for switch-installed accessors with supportsTools %s",
  async (supportsTools) => {
    const model = makeProviderModelFixture<"openai-completions">({
      id: "deepseek-v4-pro",
      provider: "deepseek",
      api: "openai-completions",
      baseUrl: "https://example.invalid/v1",
      reasoning: true,
      compat: { supportsTools },
    });
    // The switch runs after the configured clear. A setter installed there
    // must receive just the provider tier, even if serialization reads a closure.
    const stream = configuredTransport(model, "high", { extra_body: { reasoning_effort: null } });
    const { send } = captureCompletion(model, "high");
    for (const serializer of [false, true]) {
      const writes: unknown[] = [];
      let reads = 0;
      const sent = await send(stream, async (input) => {
        assert(input && typeof input === "object");
        let effort: unknown = null;
        return {
          ...input,
          set thinking(_mode: unknown) {
            effort = "max";
            Object.defineProperty(this, "reasoning_effort", {
              configurable: serializer,
              enumerable: true,
              get: () => effort,
              set(value: unknown) {
                assert(typeof value === "string", "expected a provider tier");
                writes.push(value);
                effort = value;
              },
            });
            if (serializer) {
              Object.defineProperty(this, "toJSON", {
                enumerable: true,
                get() {
                  reads++;
                  const snapshot = effort;
                  return () => ({ reasoning_effort: snapshot });
                },
              });
            }
          },
        };
      });
      expect(writes).toEqual(["high"]);
      expect(sent).toHaveProperty("reasoning_effort", "high");
      expect(reads).toBe(serializer ? 1 : 0);
    }
  },
);

it.each([false, true])(
  "encodes dependent fields from the same effort when the toJSON getter returns undefined (tools %s)",
  async (supportsTools) => {
    const { send } = captureConfiguredClear(
      "deepseek",
      "deepseek-v4-pro",
      "high",
      {},
      { supportsTools },
    );
    let effort: unknown = null;
    const observations: unknown[] = [];
    const sent = await send((input) => {
      assert(input && typeof input === "object");
      return {
        ...input,
        get reasoning_effort() {
          return effort;
        },
        set reasoning_effort(next: unknown) {
          effort = next;
        },
        get toJSON() {
          observations.push(effort);
          return undefined;
        },
        get temperature() {
          return effort === null ? 0.3 : 0.9;
        },
      };
    });
    expect(observations).toEqual(supportsTools ? ["high", "high"] : ["high"]);
    expect(sent).toMatchObject({ reasoning_effort: "high", temperature: 0.9 });
  },
);

it.each([
  ["deepseek", "deepseek-v4-pro", "high", "high"],
  ["zai", "glm-5.2", "high", undefined],
  ["qwen", "qwen4-max", "off", "high"],
] as const)(
  "passes the validated %s effort to a serializer on %s",
  async (providerId, id, level, expected) => {
    for (const supportsTools of [false, true]) {
      const model = makeProviderModelFixture<"openai-completions">({
        provider: providerId,
        id,
        api: "openai-completions",
        reasoning: true,
        baseUrl: "https://example.invalid/v1",
        compat: { supportsTools },
      });
      const controls =
        providerId === "zai"
          ? { thinking: { type: "disabled" } }
          : providerId === "qwen"
            ? { enable_thinking: true }
            : {};
      const stream = configuredTransport(model, level, {
        extra_body: { reasoning_effort: null, ...controls },
      });
      const sent = await captureCompletion(model, level).send(stream, (input) => {
        assert(input && typeof input === "object");
        return {
          ...input,
          tools: [{ type: "function", function: { name: "lookup" } }],
          get temperature() {
            return Reflect.get(this, "reasoning_effort") === expected ? 0.2 : 0.9;
          },
          get toJSON() {
            return function (this: Record<string, unknown>) {
              return { ...this, serialized: true };
            };
          },
        };
      });
      expect(sent).toMatchObject({ serialized: true, temperature: 0.2 });
      if (expected) {
        expect(sent).toHaveProperty("reasoning_effort", expected);
      } else {
        expect(sent).not.toHaveProperty("reasoning_effort");
      }
      if (supportsTools) {
        expect(sent).toHaveProperty("tools");
      } else {
        expect(sent).not.toHaveProperty("tools");
      }
    }
  },
);

it.each(["method", "accessor", "lazy"])(
  "uses the validated instance for a custom %s serializer",
  async (style) => {
    const { send } = captureConfiguredClear("deepseek", "deepseek-v4-pro");
    let reads = 0;
    let calls = 0;
    class Replacement {
      #note = "preserved";
      #effort: unknown = null;
      constructor(input: object) {
        Object.assign(this, input, { thinking: { type: "disabled" } });
        if (style !== "method") {
          Object.defineProperty(this, "reasoning_effort", {
            enumerable: true,
            get: () => this.#effort,
            set: (value) => {
              this.#effort = value;
            },
          });
        }
        if (style === "lazy") {
          Object.defineProperty(this, "toJSON", {
            get: () => {
              reads++;
              return function (this: Replacement) {
                return Replacement.prototype.toJSON.call(this);
              };
            },
          });
        }
      }
      toJSON() {
        calls++;
        return Object.assign({ note: this.#note }, this);
      }
    }
    const sent = await send((input) => {
      assert(input && typeof input === "object");
      return new Replacement(input);
    });
    expect(sent).toMatchObject({
      note: "preserved",
      reasoning_effort: "high",
      thinking: { type: "enabled" },
    });
    expect(calls).toBe(1);
    expect(reads).toBe(style === "lazy" ? 1 : 0);
  },
);

it.each(["record", "spread", "clone", "noncallable", "serializer", "proxy", "prototype"] as const)(
  "distinguishes an ordinary copy from a custom hook (%s)",
  async (style) => {
    const { send } = captureConfiguredClear("deepseek", "deepseek-v4-pro");
    const sent = await send((input) => {
      assert(input && typeof input === "object");
      const copy = { ...input };
      switch (style) {
        case "record":
          return Object.assign(Object.create(null), input);
        case "clone":
          return structuredClone(input);
        case "noncallable":
          return { ...copy, toJSON: null };
        case "serializer":
          return {
            ...copy,
            toJSON(this: object) {
              return { ...this, note: "custom" };
            },
          };
        case "proxy":
          return new Proxy(copy, {});
        case "prototype":
          return Object.assign(Object.create({ toJSON: null }), input);
        default:
          return copy;
      }
    });
    const custom = style === "serializer" || style === "proxy" || style === "prototype";
    expect(sent).toMatchObject({
      thinking: { type: "enabled" },
      reasoning_effort: custom ? "high" : null,
    });
    if (style === "noncallable") {
      expect(sent).toHaveProperty("toJSON", null);
    }
    if (style === "serializer") {
      expect(sent).toHaveProperty("note", "custom");
    }
  },
);

it.each(["readonly", "setter"])(
  "propagates a %s replacement error before sending the request",
  async (style) => {
    const model = makeProviderModelFixture<"openai-completions">({
      id: "deepseek-v4-pro",
      provider: "deepseek",
      api: "openai-completions",
      reasoning: true,
      baseUrl: "https://example.invalid/v1",
    });
    const stream = configuredTransport(model, "high", { extra_body: { reasoning_effort: null } });
    const requests: Request[] = [];
    const response = await runWithAiTransportHost(captureHost(requests, model.id), () =>
      stream(
        model,
        { messages: [{ role: "user", content: "hello", timestamp: 1 }] },
        {
          apiKey: "fixture",
          reasoning: "high",
          onPayload(input) {
            assert(input && typeof input === "object");
            if (style === "readonly") {
              return Object.defineProperty({ ...input }, "reasoning_effort", { writable: false });
            }
            return {
              ...input,
              set reasoning_effort(value: unknown) {
                if (value !== null) {
                  throw new Error("hook refused the tier");
                }
              },
            };
          },
        },
      ),
    );
    const result = await response.result();
    expect(result.stopReason).toBe("error");
    if (style === "readonly") {
      expect(result.errorMessage).toMatch(/read[ -]?only/i);
    } else {
      expect(result.errorMessage).toContain("hook refused the tier");
    }
    expect(requests).toHaveLength(0);
  },
);

it("reads a staged MiMo switch only once when no effort is configured", async () => {
  const model = makeProviderModelFixture<"openai-completions">({
    id: "mimo-v2.5",
    provider: "xiaomi",
    api: "openai-completions",
    reasoning: true,
    baseUrl: "https://example.invalid/v1",
  });
  const stream = configuredTransport(model, "high", {
    extra_body: { thinking: { type: "enabled" } },
  });
  const { send } = captureCompletion(model, "high");
  const sent = await send(stream, (input) => {
    assert(input && typeof input === "object");
    let staged: unknown;
    return {
      ...input,
      get thinking() {
        assert(staged !== undefined);
        const value = staged;
        staged = undefined;
        return value;
      },
      set thinking(value: unknown) {
        staged = structuredClone(value);
      },
    };
  });
  expect(sent).toMatchObject({ thinking: { type: "enabled" } });
});

it.each(["chat_template_kwargs", "thinking", "reasoning"])(
  "assigns configured %s before reading a replacement accessor",
  async (key) => {
    const model = makeProviderModelFixture<"openai-completions">({
      id: "deepseek-v4-pro",
      provider: "deepseek",
      api: "openai-completions",
      reasoning: true,
      baseUrl: "https://example.invalid/v1",
    });
    const extra_body = { reasoning_effort: null, [key]: { type: "enabled", note: "configured" } };
    const stream = configuredTransport(model, "high", { extra_body });
    const { send } = captureCompletion(model, "high");
    let assigned: unknown;
    const sent = await send(stream, async (input) => {
      assert(input && typeof input === "object");
      return {
        ...input,
        get [key]() {
          assert(assigned !== undefined, "getter ran before assignment");
          return assigned;
        },
        set [key](value: unknown) {
          assigned = value;
        },
      };
    });
    expect(assigned).toBeDefined();
    expect(sent).toMatchObject({ reasoning_effort: "high", thinking: { type: "enabled" } });
    if (key === "chat_template_kwargs") {
      expect(sent).toHaveProperty("chat_template_kwargs.note", "configured");
    }
  },
);

it.each(["uninitialized", "edited"])(
  "uses provider validation when a copied effort is %s",
  async (style) => {
    const { send } = captureConfiguredClear("deepseek", "deepseek-v4-pro");
    const writes: unknown[] = [];
    let value: unknown = style === "edited" ? "low" : undefined;
    const request = await send((input) => {
      assert(input && typeof input === "object");
      return {
        ...input,
        get reasoning_effort() {
          assert(value !== undefined, "effort read before assignment");
          return value;
        },
        set reasoning_effort(next: unknown) {
          writes.push(next);
          value = next;
        },
      };
    });
    expect(request).toMatchObject({ reasoning_effort: "high", thinking: { type: "enabled" } });
    expect(writes).toEqual([null, "high"]);
  },
);

it("serializes fields updated, added or removed by a copied switch setter", async () => {
  const { send } = captureConfiguredClear("deepseek", "deepseek-v4-pro");
  let effort: unknown = null;
  let thinking: unknown;
  const sent = await send((input) => {
    assert(input && typeof input === "object");
    return {
      ...input,
      temperature: 0.2,
      discard: true,
      get reasoning_effort() {
        return effort;
      },
      set reasoning_effort(value: unknown) {
        effort = value;
      },
      get thinking() {
        return thinking;
      },
      set thinking(value: unknown) {
        thinking = value;
        Object.assign(this, { temperature: 0.7, seed: 42 });
        Reflect.deleteProperty(this, "discard");
      },
    };
  });
  expect(sent).toMatchObject({
    reasoning_effort: "high",
    thinking: { type: "enabled" },
    temperature: 0.7,
    seed: 42,
  });
  expect(sent).not.toHaveProperty("discard");
});

it("leaves unrelated getters unread until a copied request is serialized", async () => {
  let reads = 0;
  let templateReads = 0;
  const { send } = captureConfiguredClear("deepseek", "deepseek-v4-pro");
  const sent = await send((body) => {
    assert(body && typeof body === "object");
    return {
      ...body,
      get note() {
        return String(++reads);
      },
      get chat_template_kwargs() {
        return { version: ++templateReads };
      },
    };
  });
  expect(sent).toMatchObject({
    note: "1",
    chat_template_kwargs: { version: 1 },
    reasoning_effort: "high",
  });
  expect(reads).toBe(1);
  expect(templateReads).toBe(1);
});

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
const binaryTemplate = {
  thinkingFormat: "qwen-chat-template" as const,
  supportsReasoningEffort: false,
};
const templateOff = { chat_template_kwargs: { enable_thinking: false } };
// Qwen validates returned templates after the host merge. A partial body
// can therefore gain defaults that the original request did not include.
function qwenTemplateCopy(payload: unknown, enabled: boolean) {
  assert(payload && typeof payload === "object" && "chat_template_kwargs" in payload);
  const template = payload.chat_template_kwargs;
  assert(template && typeof template === "object");
  const validated: Record<string, unknown> = { ...template };
  if (!enabled) {
    delete validated.reasoning_effort;
  }
  return {
    ...payload,
    chat_template_kwargs: {
      ...validated,
      enable_thinking: enabled,
      preserve_thinking: true,
    },
  };
}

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
const offAsLow = { ...lowAndHigh, reasoningEffortMap: { off: "low" } };
const clearedOff = { ...disabledSwitch, ...clearEffort };
const switchWithClear = { enable_thinking: false, ...clearEffort };
const highAsOff = { reasoningEffortMap: { high: "none" } };
const clearTemplateEffort = { ...binaryTemplate, ...highAsOff };
const minimumTemplate = { ...highAsOff, ...lowOnly, thinkingFormat: "qwen-chat-template" as const };

it.each([
  ["qwen3.6-flash", "high"],
  ["qwen3.6-plus", "off"],
  ["qwen3.7-max", "high"],
  ["qwen3.7-plus", "off"],
] as const)("omits a copied scalar on switch-only %s at %s", async (id, level) => {
  const model = makeProviderModelFixture<"openai-completions">({
    id,
    provider: "qwen",
    api: "openai-completions",
    baseUrl: "https://example.invalid/v1",
    reasoning: true,
  });
  const stream = configuredTransport(model, level, { extra_body: clearEffort });
  const { send } = captureCompletion(model, level);
  for (const deep of [false, true]) {
    const copy = await send(stream, (body) => {
      assert(body && typeof body === "object");
      expect(body).toHaveProperty("reasoning_effort", null);
      return deep ? Promise.resolve(structuredClone(body)) : { ...body };
    });
    expect(copy).toHaveProperty("enable_thinking", level === "high");
    expect(copy).not.toHaveProperty("reasoning_effort");
  }
});

it.each([
  ["xiaomi", "mimo-v2.5", ["high"]],
  ["zai", "glm-5.2", ["high"]],
  ["zai", "glm-5.2", []],
] as const)(
  "preserves response edits before validating a copied %s/%s switch with %j",
  async (providerId, id, tiers) => {
    const model = makeProviderModelFixture<"openai-completions">({
      id,
      provider: providerId,
      api: "openai-completions",
      baseUrl: "https://proxy.example.invalid/v1",
      reasoning: true,
      compat: { thinkingFormat: "together", supportedReasoningEfforts: [...tiers] },
    });
    const reasoning = { enabled: true, exclude: true };
    const metadata = { format: "brief", locale: "en" };
    const nested = configuredTransport(model, "high", {
      extra_body: { ...clearEffort, reasoning: { ...reasoning, metadata } },
    });
    const stream = configuredTransport(model, "high", {
      extra_body: { ...clearEffort, reasoning },
    });
    const { send } = captureCompletion(model, "high");
    for (const deep of [false, true]) {
      const sent = await send(nested, (source) => {
        const copy = deep ? structuredClone(source) : source;
        assert(copy && typeof copy === "object" && "reasoning" in copy);
        const options = copy.reasoning;
        assert(options && typeof options === "object");
        Object.assign(options, { metadata: { format: "long" }, exclude: false });
        return { ...copy };
      });
      expect(sent).toHaveProperty("reasoning", { ...reasoning, metadata, exclude: false });
    }
    for (const style of [
      "shallow",
      "assign",
      "deep",
      "partial",
      "shared",
      "before-clone",
      "shared-budget",
      "shared-controls",
      "controls",
    ]) {
      const partial = style === "partial" || style === "shared" || style === "before-clone";
      const result = await send(stream, (source) => {
        assert(source && typeof source === "object" && "reasoning" in source);
        if (style === "assign") {
          source.reasoning = { ...reasoning, exclude: false };
          return { ...source };
        }
        const body =
          style === "shallow" || style.startsWith("shared") || style === "before-clone"
            ? { ...source }
            : structuredClone(source);
        const options = body.reasoning;
        assert(options && typeof options === "object");
        Object.assign(options, { exclude: false });
        if (partial) {
          Reflect.deleteProperty(options, "enabled");
        } else if (style === "shared-budget") {
          Object.assign(options, { max_tokens: 1024 });
        } else if (style.endsWith("controls")) {
          Object.assign(options, { enabled: false, effort: "max", max_tokens: 1024 });
        }
        return style === "before-clone" ? structuredClone(body) : body;
      });
      expect(result).toHaveProperty("reasoning", { enabled: true, exclude: partial });
      if (tiers.length) {
        expect(result).toHaveProperty("reasoning_effort", null);
      } else {
        expect(result).not.toHaveProperty("reasoning_effort");
      }
      expect(await send(stream)).toHaveProperty("reasoning", { enabled: true, exclude: true });
      expect(reasoning).toEqual({ enabled: true, exclude: true });
    }
  },
);

it.each([
  ["qwen", "qwen4-max", "extra_body", "high"],
  ["qwen-token-plan", "qwen3.8-max", "extraBody", "xhigh"],
  ["qwen", "qwen4-max", "extraBody", undefined],
  ["qwen-token-plan", "qwen3.8-max", "extra_body", undefined],
] as const)(
  "checks the native effort before clearing a copy on %s/%s with %s and tier %s",
  async (providerId, id, key, effort) => {
    const model = makeProviderModelFixture<"openai-completions">({
      id,
      provider: providerId,
      api: "openai-completions",
      baseUrl: "https://example.invalid/v1",
      reasoning: true,
      compat: { supportedReasoningEfforts: effort ? [effort] : [] },
    });
    const stream = configuredTransport(model, "high", { [key]: clearEffort });
    const { send } = captureCompletion(model, "high");
    const original = await send(stream);
    assert(original && typeof original === "object");
    expect(original).toMatchObject({ enable_thinking: true });
    if (effort) {
      expect(original).toHaveProperty("reasoning_effort", effort);
    } else {
      expect(original).not.toHaveProperty("reasoning_effort");
    }
    expect(await send(stream, () => undefined)).toEqual(original);
    for (const deep of [false, true]) {
      const copy = await send(stream, (source) => {
        assert(source && typeof source === "object");
        expect(source).toHaveProperty("reasoning_effort", null);
        return deep ? Promise.resolve(structuredClone(source)) : { ...source };
      });
      expect(copy).toEqual(effort ? { ...original, ...clearEffort } : original);
    }
    if (effort) {
      const writes: unknown[] = [];
      const sent = await send(stream, (source) => {
        assert(source && typeof source === "object");
        const copy = { ...source };
        let tier: unknown;
        return Object.assign(copy, {
          tool_choice: {
            get type() {
              Object.defineProperty(copy, "reasoning_effort", {
                configurable: true,
                enumerable: true,
                get: () => tier,
                set(value: unknown) {
                  writes.push(value);
                  tier = value;
                },
              });
              return "auto";
            },
          },
        });
      });
      expect(writes).toEqual([effort]);
      expect(sent).toHaveProperty("reasoning_effort", effort);
    }
    for (const edit of ["delete", "replace", "pin"]) {
      const sent = await send(stream, (source) => {
        assert(source && typeof source === "object");
        const copy = { ...source };
        if (edit === "delete") {
          Reflect.deleteProperty(copy, "reasoning_effort");
        } else if (edit === "replace") {
          Object.assign(copy, { reasoning_effort: "low" });
        } else {
          Object.assign(copy, { tool_choice: { type: "function", function: { name: "read" } } });
        }
        return copy;
      });
      if (edit === "pin") {
        expect(sent).toMatchObject({ enable_thinking: false, tool_choice: { type: "function" } });
        expect(sent).not.toHaveProperty("reasoning_effort");
      } else {
        expect(sent).toEqual(original);
      }
    }
    expect(await send(stream)).toEqual(original);
  },
);

it.each([
  ["qwen", "extra_body", "off", false],
  ["qwen-token-plan", "extraBody", "high", true],
  ["qwen", "extraBody", "high", undefined],
  ["qwen-token-plan", "extra_body", "off", undefined],
] as const)(
  "keeps the provider switch in a partial %s template for %s at %s with switch %s",
  async (providerId, key, level, enabled) => {
    const model = makeProviderModelFixture<"openai-completions">({
      id: "qwen4-max",
      provider: providerId,
      api: "openai-completions",
      baseUrl: "https://example.invalid/v1",
      reasoning: true,
      compat: binaryTemplate,
    });
    const { send } = captureCompletion(model, level);
    for (const template of [
      { language: "en" },
      { language: "en", preserve_thinking: false },
      { reasoning_effort: "high" },
    ]) {
      const body = {
        ...clearEffort,
        ...(enabled === undefined ? {} : { enable_thinking: enabled }),
        chat_template_kwargs: template,
      };
      const stream = configuredTransport(model, level, { [key]: body });
      expect(await send(stream)).toMatchObject(body);
      for (const deep of [false, true]) {
        const sent = await send(stream, (input) => {
          assert(input && typeof input === "object");
          return deep ? Promise.resolve(structuredClone(input)) : { ...input };
        });
        expect(sent).not.toHaveProperty("enable_thinking");
        const removed = level === "off" && "reasoning_effort" in template;
        if (removed) {
          expect(sent).not.toHaveProperty("chat_template_kwargs.reasoning_effort");
        }
        expect(sent).toMatchObject({
          ...clearEffort,
          chat_template_kwargs: {
            preserve_thinking: true,
            ...(removed ? {} : template),
            enable_thinking: level !== "off",
          },
        });
      }
      expect(await send(stream)).toMatchObject(body);
    }
  },
);

it.each(["qwen-chat-template", "qwen"] as const)(
  "leaves the validated %s switch in place on copied clears",
  async (thinkingFormat) => {
    const model = makeProviderModelFixture<"openai-completions">({
      id: "qwen4-max",
      provider: "qwen",
      api: "openai-completions",
      baseUrl: "https://example.invalid/v1",
      reasoning: true,
      compat: { thinkingFormat },
    });
    for (const level of ["off", "high"] as const) {
      const nested = thinkingFormat === "qwen-chat-template";
      const setting = { enable_thinking: level === "off" };
      const body = {
        ...clearEffort,
        ...(nested ? { chat_template_kwargs: setting } : setting),
      };
      const stream = configuredTransport(model, level, { extra_body: body });
      const { send } = captureCompletion(model, level);
      const original = await send(stream);
      expect(original).toMatchObject(body);
      expect(await send(stream, (input) => input)).toEqual(original);
      for (const deep of [false, true]) {
        const copy = await send(stream, (input) => {
          assert(input && typeof input === "object");
          return deep ? Promise.resolve(structuredClone(input)) : { ...input };
        });
        expect(copy).toHaveProperty("reasoning_effort", null);
        expect(copy).toHaveProperty(
          nested ? "chat_template_kwargs.enable_thinking" : "enable_thinking",
          level !== "off",
        );
        if (nested) {
          expect(copy).not.toHaveProperty("enable_thinking");
        }
      }
      expect(await send(stream)).toEqual(original);
    }
  },
);

it.each(["glm-4.7", "glm-5.2"])(
  "keeps the final in-place clear write after repairing %s Off",
  async (id) => {
    const model = makeProviderModelFixture<"openai-completions">({
      id,
      provider: "zai",
      api: "openai-completions",
      baseUrl: "https://example.invalid/v1",
      reasoning: true,
    });
    const stream = configuredTransport(model, "off", { extra_body: clearEffort });
    const writes: unknown[] = [];
    const sent = await captureCompletion(model, "off").send(stream, (input) => {
      assert(input && typeof input === "object");
      Object.assign(input, { temperature: 0.3 });
      return Object.defineProperty(input, "reasoning_effort", {
        configurable: true,
        enumerable: true,
        get: () => null,
        set(value: unknown) {
          writes.push(value);
          Object.assign(input, { temperature: value === null ? 0.7 : 0.9 });
        },
      });
    });
    expect(writes).toEqual([null]);
    expect(sent).toMatchObject({ reasoning_effort: null, temperature: 0.7 });
  },
);

it.each([
  ["deepseek", "deepseek-v4-pro"],
  ["xiaomi", "mimo-v2.5"],
  ["zai", "glm-5.2"],
  ["qwen", "qwen4-max"],
] as const)(
  "passes configuration and the validated tier to a copied %s setter in order",
  async (providerId, id) => {
    const model = makeProviderModelFixture<"openai-completions">({
      id,
      provider: providerId,
      api: "openai-completions",
      baseUrl: "https://example.invalid/v1",
      reasoning: true,
    });
    const stream = configuredTransport(model, "high", { extra_body: clearEffort });
    const { send } = captureCompletion(model, "high");
    const writes: unknown[] = [];
    let value: unknown = null;
    let reads = 0;
    const sent = await send(stream, (body) => {
      assert(body && typeof body === "object");
      return {
        ...body,
        get reasoning_effort() {
          return value;
        },
        set reasoning_effort(next: unknown) {
          writes.push(next);
          value = next;
        },
        get note() {
          return ++reads;
        },
      };
    });
    expect(sent).toMatchObject({ reasoning_effort: "high", note: 1 });
    expect(writes).toEqual([null, "high"]);
    expect(reads).toBe(1);
  },
);

it.each([
  ["xiaomi", "mimo-v2.5", "reasoning", "enabled"],
  ["xiaomi", "mimo-v2.5", "reasoning", "exclude"],
  ["xiaomi", "mimo-v2.5", "thinking", "type"],
  ["xiaomi", "mimo-v2.5", "thinking", "clear_thinking"],
  ["qwen", "qwen4-max", "chat_template_kwargs", "compact"],
] as const)("skips detached getters on %s/%s %s.%s", async (providerId, id, key, getter) => {
  const model = makeProviderModelFixture<"openai-completions">({
    id,
    provider: providerId,
    api: "openai-completions",
    baseUrl: "https://example.invalid/v1",
    reasoning: true,
    compat:
      key === "reasoning"
        ? { thinkingFormat: "together", ...highOnly }
        : key === "chat_template_kwargs"
          ? binaryTemplate
          : highOnly,
  });
  const template = { language: "en", formatting: { compact: true } };
  const control =
    key === "reasoning"
      ? { enabled: true, exclude: true }
      : key === "thinking"
        ? { type: "enabled", clear_thinking: true }
        : template;
  const stream = configuredTransport(model, "high", {
    extra_body: { ...clearEffort, [key]: control },
  });
  const { send } = captureCompletion(model, "high");
  const sent = await send(stream, async (body) => {
    assert(body && typeof body === "object");
    const copy = structuredClone(control);
    if (getter === "enabled") {
      Object.assign(copy, { exclude: false });
    }
    Object.defineProperty("formatting" in copy ? copy.formatting : copy, getter, {
      enumerable: true,
      get() {
        throw new Error("detached getter");
      },
    });
    return { ...body, [key]: copy };
  });
  expect(sent).toMatchObject({
    ...clearEffort,
    [key]: getter === "enabled" ? { enabled: true, exclude: false } : control,
  });
  expect(await send(stream)).toMatchObject({ [key]: control });
  if (getter === "clear_thinking" || getter === "exclude") {
    let reads = 0;
    const shared = await send(stream, (body) => {
      assert(body && typeof body === "object");
      const issued: unknown = Object.getOwnPropertyDescriptor(body, key)?.value;
      assert(issued && typeof issued === "object");
      Object.defineProperty(issued, getter, {
        enumerable: true,
        get() {
          reads += 1;
          expect(this).toBe(issued);
          return false;
        },
      });
      return { ...body };
    });
    expect(shared).toMatchObject({ ...clearEffort, [key]: { ...control, [getter]: false } });
    expect(reads).toBe(1);
    expect(await send(stream)).toMatchObject({ [key]: control });
  }
});

it.each([true, false])(
  "preserves the Qwen hook write order when the configured clear comes first (%s)",
  async (clearFirst) => {
    const model = makeProviderModelFixture<"openai-completions">({
      id: "qwen4-max",
      provider: "qwen",
      api: "openai-completions",
      baseUrl: "https://example.invalid/v1",
      reasoning: true,
    });
    const extra_body = clearFirst
      ? { ...clearEffort, enable_thinking: true }
      : { enable_thinking: true, ...clearEffort };
    const stream = configuredTransport(model, "high", { extra_body });
    const { send } = captureCompletion(model, "high");
    for (const value of ["off", "max"]) {
      const sent = await send(stream, (input) => {
        assert(input && typeof input === "object");
        let enabled: unknown = true;
        return {
          ...input,
          get enable_thinking() {
            return enabled;
          },
          set enable_thinking(next: unknown) {
            enabled = next;
            Object.assign(this, { reasoning_effort: value });
          },
        };
      });
      if (clearFirst && value === "off") {
        expect(sent).toHaveProperty("enable_thinking", false);
        expect(sent).not.toHaveProperty("reasoning_effort");
      } else {
        expect(sent).toMatchObject({
          enable_thinking: true,
          reasoning_effort: clearFirst ? "xhigh" : "high",
        });
      }
    }
    const ordinary = await send(stream, (input) => {
      assert(input && typeof input === "object");
      return { ...input };
    });
    expect(ordinary).toMatchObject({ ...clearEffort, enable_thinking: true });
  },
);

it.each(["chat_template_kwargs", "chatTemplateKwargs", "extra_body"])(
  "serializes shared %s getters after DeepSeek validates the copied switch",
  async (key) => {
    const model = makeProviderModelFixture<"openai-completions">({
      id: "deepseek-v4-pro",
      provider: "deepseek",
      api: "openai-completions",
      baseUrl: "https://example.invalid/v1",
      reasoning: true,
    });
    const template = { formatting: { compact: true } };
    const params =
      key === "extra_body"
        ? { extra_body: { ...clearEffort, chat_template_kwargs: template } }
        : { extra_body: clearEffort, [key]: template };
    const stream = configuredTransport(model, "high", params);
    const { send } = captureCompletion(model, "high");
    for (const sealed of [false, true]) {
      let reads = 0;
      const sent = await send(stream, (source) => {
        assert(source && typeof source === "object" && "chat_template_kwargs" in source);
        const args = source.chat_template_kwargs;
        assert(args && typeof args === "object");
        source.chat_template_kwargs = { formatting: { compact: false }, language: "fr" };
        const copy = { ...source, thinking: { type: "disabled" } };
        Object.defineProperty(args, "mode", { enumerable: true, get: () => copy.thinking.type });
        const metadata = new WeakMap([[args, "original"]]);
        Object.defineProperty(args, "owner", {
          enumerable: true,
          get() {
            reads += 1;
            return metadata.get(this);
          },
        });
        if (sealed) {
          Object.seal(args);
        }
        return copy;
      });
      expect(sent).toMatchObject({
        ...clearEffort,
        thinking: { type: "enabled" },
        chat_template_kwargs: {
          formatting: { compact: false },
          mode: "enabled",
          owner: "original",
        },
      });
      if (key !== "extra_body") {
        expect(sent).toHaveProperty("chat_template_kwargs.language", "fr");
      }
      expect(reads).toBe(1);
      expect(await send(stream)).toMatchObject({ chat_template_kwargs: template });
    }
  },
);

it.each(["full", "partial", "getter", "list", "discarded", "shared", "hidden-index"])(
  "only accepts complete data in detached formatting (%s)",
  async (style) => {
    const model = makeProviderModelFixture<"openai-completions">({
      id: "qwen4-max",
      provider: "qwen",
      api: "openai-completions",
      baseUrl: "https://example.invalid/v1",
      reasoning: true,
      compat: binaryTemplate,
    });
    const layout = { compact: true, indent: 2 };
    const formatting = { layout, columns: [layout] };
    const stream = configuredTransport(model, "high", {
      extra_body: { ...clearEffort, chat_template_kwargs: { formatting } },
    });
    const { send } = captureCompletion(model, "high");
    const sent = await send(stream, (body) => {
      assert(body && typeof body === "object");
      const edit = { ...layout, compact: false };
      const option = {
        layout: style === "partial" ? { compact: false } : edit,
        columns: [
          style === "list" ? { compact: false } : style === "shared" ? edit : { ...layout },
        ],
      };
      if (style === "hidden-index") {
        Object.defineProperty(option.columns, "1", {
          get() {
            throw new Error("JSON serializes non-enumerable array entries");
          },
        });
      }
      const copy = { ...body, chat_template_kwargs: { formatting: option } };
      if (style === "discarded" || style === "getter") {
        Object.defineProperty(
          style === "discarded" ? body : edit,
          style === "discarded" ? "chat_template_kwargs" : "indent",
          {
            enumerable: true,
            get() {
              throw new Error("discarded control");
            },
          },
        );
      }
      return copy;
    });
    expect(sent).toMatchObject({
      ...clearEffort,
      chat_template_kwargs: {
        formatting: { layout: { ...layout, compact: style !== "full" }, columns: [layout] },
      },
    });
    expect(await send(stream)).toMatchObject({ chat_template_kwargs: { formatting } });
  },
);

it.each(["template", "option", "reasoning", "thinking"])(
  "discards a detached %s proxy without running its traps",
  async (control) => {
    const model = makeProviderModelFixture<"openai-completions">({
      id: "qwen4-max",
      provider: "qwen",
      api: "openai-completions",
      baseUrl: "https://example.invalid/v1",
      reasoning: true,
      compat: binaryTemplate,
    });
    const template = { formatting: { compact: true } };
    const stream = configuredTransport(model, "high", {
      extra_body: {
        ...clearEffort,
        chat_template_kwargs: template,
        reasoning: { detail: "brief" },
        thinking: { type: "enabled" },
      },
    });
    const { send } = captureCompletion(model, "high");
    const original = await send(stream);
    const baseline = await send(stream, (input) => {
      assert(input && typeof input === "object");
      return { ...input };
    });
    const trap = (): never => {
      throw new Error("discarded proxy");
    };
    const proxy = new Proxy(
      {},
      { getPrototypeOf: trap, getOwnPropertyDescriptor: trap, ownKeys: trap },
    );
    const sent = await send(stream, (input) => {
      assert(input && typeof input === "object");
      if (control === "thinking" || control === "reasoning") {
        return { ...input, [control]: proxy };
      }
      return {
        ...input,
        chat_template_kwargs: control === "template" ? proxy : { formatting: proxy },
      };
    });
    expect(sent).toMatchObject({ chat_template_kwargs: { formatting: { compact: true } } });
    expect(sent).toEqual(baseline);
    expect(await send(stream)).toEqual(original);
  },
);

it("skips a copied template getter when the configured value wins", async () => {
  const model = makeProviderModelFixture<"openai-completions">({
    id: "glm-5.2",
    provider: "zai",
    api: "openai-completions",
    baseUrl: "https://example.invalid/v1",
    reasoning: true,
    compat: { thinkingFormat: "qwen-chat-template", supportsReasoningEffort: false },
  });
  const template = { language: "en", formatting: { compact: true } };
  const stream = configuredTransport(model, "high", {
    extra_body: { ...clearEffort, chat_template_kwargs: template },
  });
  const { send } = captureCompletion(model, "high");
  let reads = 0;
  const sent = await send(stream, (input) => {
    assert(input && typeof input === "object");
    return {
      ...input,
      chat_template_kwargs: {
        get language() {
          return String(++reads);
        },
        formatting: { compact: false },
      },
    };
  });
  expect(reads).toBe(0);
  expect(sent).not.toHaveProperty("reasoning_effort");
  expect(sent).toHaveProperty("chat_template_kwargs", {
    language: "en",
    formatting: { compact: false },
    enable_thinking: true,
  });
  expect(template.formatting.compact).toBe(true);
  const discarded = await send(stream, async (input) => {
    assert(input && typeof input === "object");
    return {
      ...input,
      chat_template_kwargs: {
        language: "en",
        get formatting() {
          throw new Error("discarded formatting");
        },
      },
    };
  });
  expect(discarded).toHaveProperty("chat_template_kwargs.formatting.compact", true);
});

it.each(["glm-5.2", "glm-5.3"])(
  "keeps copied %s requests switch-only when the route has no scalar tier",
  async (id) => {
    for (const compat of [{ supportsReasoningEffort: false }, { supportedReasoningEfforts: [] }]) {
      const model = makeProviderModelFixture<"openai-completions">({
        id,
        provider: "zai",
        api: "openai-completions",
        baseUrl: "https://example.invalid/v1",
        reasoning: true,
        compat,
      });
      const stream = configuredTransport(model, "high", { extra_body: clearEffort });
      const { send } = captureCompletion(model, "high");
      const original = await send(stream);
      expect(original).toMatchObject({ ...clearEffort, thinking: { type: "enabled" } });
      expect(await send(stream, (input) => input)).toEqual(original);
      for (const style of ["spread", "deep", "non-extensible"]) {
        const sent = await send(stream, (body) => {
          assert(body && typeof body === "object");
          if (style === "non-extensible") {
            return Object.preventExtensions({ ...body });
          }
          return style === "deep" ? Promise.resolve(structuredClone(body)) : { ...body };
        });
        expect(sent).toMatchObject({ thinking: { type: "enabled" } });
        expect(sent).not.toHaveProperty("reasoning_effort");
      }
      expect(await send(stream)).toEqual(original);
    }
  },
);

it.each(["glm-5.2", "glm-5.3"])(
  "leaves %s template effort admission to the provider on copied clears",
  async (id) => {
    for (const supportedReasoningEfforts of [[], ["low"]]) {
      const model = makeProviderModelFixture<"openai-completions">({
        id,
        provider: "zai",
        api: "openai-completions",
        baseUrl: "https://example.invalid/v1",
        reasoning: true,
        compat: { thinkingFormat: "qwen-chat-template", supportedReasoningEfforts },
      });
      const params = { extra_body: clearEffort, ...templateLow };
      const stream = configuredTransport(model, "high", params);
      const { send } = captureCompletion(model, "high");
      const original = await send(stream);
      expect(original).toMatchObject({ ...clearEffort, ...templateLow });
      for (const deep of [false, true]) {
        const copied = await send(stream, (input) => {
          assert(input && typeof input === "object");
          return deep ? Promise.resolve(structuredClone(input)) : { ...input };
        });
        expect(copied).toMatchObject(templateOn);
        // Only GLM 5.3 admits low as a native tier. A proxy can still accept it in the template.
        if (id === "glm-5.3" && supportedReasoningEfforts.length) {
          expect(copied).toHaveProperty("reasoning_effort", null);
        } else {
          expect(copied).not.toHaveProperty("reasoning_effort");
        }
        if (supportedReasoningEfforts.length) {
          expect(copied).toMatchObject(templateLow);
        } else {
          expect(copied).not.toHaveProperty("chat_template_kwargs.reasoning_effort");
        }
      }
      expect(await send(stream)).toEqual(original);
    }
  },
);

it.each(["qwen", "qwen-token-plan"])(
  "leaves the %s template switch to the provider when a hook edits its effort",
  async (providerId) => {
    const model = makeProviderModelFixture<"openai-completions">({
      id: "qwen4-max",
      provider: providerId,
      api: "openai-completions",
      baseUrl: "https://example.invalid/v1",
      reasoning: true,
      compat: binaryTemplate,
    });
    const template = { enable_thinking: true, reasoning_effort: "high" };
    const body = { ...clearEffort, chat_template_kwargs: template };
    const stream = configuredTransport(model, "off", { extra_body: body });
    const { send } = captureCompletion(model, "off");
    for (const edit of [{}, { reasoning_effort: "low" }]) {
      const sent = await send(stream, (input) => {
        assert(input && typeof input === "object");
        return { ...input, chat_template_kwargs: { enable_thinking: true, ...edit } };
      });
      expect(sent).toMatchObject({ ...clearEffort, ...templateOff });
      expect(sent).not.toHaveProperty("chat_template_kwargs.reasoning_effort");
    }
    const retained = await send(stream, (input) => structuredClone(input));
    expect(retained).toMatchObject({ ...clearEffort, ...templateOff });
    expect(retained).not.toHaveProperty("chat_template_kwargs.reasoning_effort");
    expect(await send(stream)).toMatchObject(body);
  },
);

it.each([
  ["qwen", "extra_body", "qwen-chat-template"],
  ["qwen-token-plan", "extraBody", "qwen"],
] as const)(
  "keeps only the validated %s switch for %s using %s",
  async (providerId, key, format) => {
    const model = makeProviderModelFixture<"openai-completions">({
      id: "qwen4-max",
      provider: providerId,
      api: "openai-completions",
      baseUrl: "https://example.invalid/v1",
      reasoning: true,
      compat: { ...binaryTemplate, thinkingFormat: format },
    });
    for (const level of ["high", "off"] as const) {
      const { send } = captureCompletion(model, level);
      for (const reasoning of [
        { exclude: true },
        { enabled: false },
        { enabled: false, exclude: true },
      ]) {
        const body = { ...("enabled" in reasoning ? templateWithClear : clearEffort), reasoning };
        const stream = configuredTransport(model, level, { [key]: body });
        const original = await send(stream);
        expect(original).toMatchObject(body);
        for (const deep of [false, true]) {
          const sent = await send(stream, (input) => {
            assert(input && typeof input === "object");
            return deep ? Promise.resolve(structuredClone(input)) : { ...input };
          });
          const path =
            format === "qwen" ? "enable_thinking" : "chat_template_kwargs.enable_thinking";
          expect(sent).toHaveProperty(path, level !== "off");
          expect(sent).toHaveProperty("reasoning_effort", null);
          expect(sent).not.toHaveProperty("reasoning");
        }
        expect(await send(stream)).toEqual(original);
      }
    }
  },
);

it.each([
  ["qwen", "extra_body", "high", false],
  ["qwen", "extraBody", "off", true],
  ["qwen-token-plan", "extraBody", "high", false],
  ["qwen-token-plan", "extra_body", "off", true],
] as const)(
  "keeps the %s switch inside the template when copying %s at %s",
  async (providerId, key, level, configured) => {
    const model = makeProviderModelFixture<"openai-completions">({
      id: "qwen4-max",
      provider: providerId,
      api: "openai-completions",
      baseUrl: "https://example.invalid/v1",
      reasoning: true,
      compat: binaryTemplate,
    });
    const body = { ...clearEffort, enable_thinking: configured };
    const stream = configuredTransport(model, level, { [key]: body });
    const { send } = captureCompletion(model, level);
    expect(await send(stream)).toMatchObject(body);
    for (const deep of [false, true]) {
      const sent = await send(stream, (input) => {
        assert(input && typeof input === "object");
        return deep ? Promise.resolve(structuredClone(input)) : { ...input };
      });
      expect(sent).not.toHaveProperty("enable_thinking");
      expect(sent).toMatchObject({
        ...clearEffort,
        chat_template_kwargs: { enable_thinking: level !== "off" },
      });
    }
    expect(await send(stream)).toMatchObject(body);
  },
);

it.each([
  ["off", "extraBody", explicitThinking, "disabled"],
  ["high", "extra_body", disabledSwitch.thinking, "enabled"],
  ["off", "extra_body", { type: "disabled", budget_tokens: 4096 }, "disabled"],
  ["high", "extraBody", { type: "enabled", budget_tokens: 4096 }, "enabled"],
] as const)(
  "keeps DeepSeek %s replay and its switch together on a copied %s clear",
  async (level, key, thinking, type) => {
    const model = makeProviderModelFixture<"openai-completions">({
      id: "deepseek-v4-pro",
      provider: "deepseek",
      api: "openai-completions",
      baseUrl: "https://api.deepseek.com/v1",
      reasoning: true,
      compat: highOnly,
    });
    const { send } = captureCompletion(model, level, {
      messages: [
        { role: "user", content: "hello", timestamp: 1 },
        makeAgentAssistantMessage({
          api: model.api,
          provider: model.provider,
          model: model.id,
          content: [
            {
              type: "thinking",
              thinking: "call reasoning",
              thinkingSignature: "reasoning_content",
            },
            { type: "toolCall", id: "call_1", name: "read", arguments: {} },
          ],
          stopReason: "toolUse",
        }),
        makeTextToolResult("call_1", "read", "ok", false, 3),
      ],
    });
    const body = { ...clearEffort, thinking };
    const stream = configuredTransport(model, level, { [key]: body });
    expect(await send(stream)).toMatchObject(body);
    for (const deep of [false, true]) {
      const sent = await send(stream, (input) => {
        assert(input && typeof input === "object");
        return deep ? Promise.resolve(structuredClone(input)) : { ...input };
      });
      expect(sent).toHaveProperty("thinking", { type });
      expect(sent).toHaveProperty("messages.1.tool_calls.0.id", "call_1");
      if (level === "off") {
        expect(sent).not.toHaveProperty("reasoning_effort");
        expect(sent).not.toHaveProperty("messages.1.reasoning_content");
      } else {
        expect(sent).toMatchObject(clearEffort);
        expect(sent).toHaveProperty("messages.1.reasoning_content", "call reasoning");
      }
    }
    expect(await send(stream)).toMatchObject(body);
  },
);

it.each([
  ["deepseek-v4-pro-thinking", "deepseek-v4-pro", "low", "high"],
  ["deepseek-v4-flash-thinking", "deepseek-v4-flash", "low", "low"],
  ["deepseek-v4-pro-thinking", "deepseek-v4-pro", "off", undefined],
  ["deepseek-v4-flash-thinking", "deepseek-v4-flash", "off", undefined],
] as const)(
  "leaves %s in control of a copied clear at %s / %s",
  async (family, id, level, effort) => {
    const model = makeProviderModelFixture<"openai-completions">({
      id,
      provider: "opencode-go",
      api: "openai-completions",
      baseUrl: "https://example.invalid/v1",
      reasoning: true,
    });
    const extraParams = { extra_body: clearEffort };
    const wrapped = buildProviderStreamFamilyHooks(family).wrapStreamFn?.({
      provider: model.provider,
      modelId: id,
      model,
      thinkingLevel: level,
      extraParams,
      streamFn: createOpenAICompletionsTransportStreamFn(),
    });
    assert(wrapped);
    const stream = createOpenAICompletionsPayloadPolicyWrapper(wrapped, [extraParams]);
    const { send } = captureCompletion(model, level);
    const sent = await send(stream, (input) => structuredClone(input));
    expect(sent).toMatchObject({ thinking: { type: effort ? "enabled" : "disabled" } });
    if (effort) {
      expect(sent).toHaveProperty("reasoning_effort", effort);
    } else {
      expect(sent).not.toHaveProperty("reasoning_effort");
    }
  },
);

it.each(["extra_body", "extraBody"])(
  "keeps DeepSeek off when %s has a copied clear and generation controls",
  async (key) => {
    const model = makeProviderModelFixture<"openai-completions">({
      id: "deepseek-v4-pro",
      provider: "deepseek",
      api: "openai-completions",
      baseUrl: "https://example.invalid/v1",
      reasoning: true,
      compat: highOnly,
    });
    const { send, checkCopiedClear } = captureCompletion(model, "off");
    for (const reasoning of [
      { exclude: true },
      { enabled: false, exclude: true },
      { enabled: true, effort: "high" },
      { enabled: true, effort: "high", max_tokens: 512, exclude: true },
      { enabled: false, max_tokens: 512, exclude: true },
    ]) {
      const body = { ...clearEffort, reasoning };
      const stream = configuredTransport(model, "off", { [key]: body });
      const original = await send(stream);
      expect(original).toMatchObject(body);
      for (const copy of [false, true]) {
        const sent = await send(stream, async (source) => {
          assert(source && typeof source === "object");
          return copy ? structuredClone(source) : { ...source };
        });
        expect(sent).toMatchObject(disabledSwitch);
        expect(sent).not.toHaveProperty("reasoning_effort");
        expect(sent).not.toHaveProperty("reasoning");
      }
      assert(original && typeof original === "object");
      const validated = { ...original };
      Reflect.deleteProperty(validated, "reasoning");
      Reflect.deleteProperty(validated, "reasoning_effort");
      await checkCopiedClear(stream, validated);
      expect(await send(stream)).toEqual(original);
    }
  },
);

function editFormatting(input: unknown) {
  assert(input && typeof input === "object" && "chat_template_kwargs" in input);
  const args = input.chat_template_kwargs;
  assert(args && typeof args === "object" && "formatting" in args);
  const formatting = args.formatting;
  assert(formatting && typeof formatting === "object" && "compact" in formatting);
  formatting.compact = false;
  return { input, args, formatting };
}

it.each([
  ["qwen", "qwen4-max", "extra_body"],
  ["qwen-token-plan", "qwen3.8-max", "extraBody"],
] as const)(
  "keeps detached template edits before native %s/%s validation",
  async (providerId, id, key) => {
    const model = makeProviderModelFixture<"openai-completions">({
      id,
      provider: providerId,
      api: "openai-completions",
      baseUrl: "https://example.invalid/v1",
      reasoning: true,
    });
    const { send } = captureCompletion(model, "high");
    for (const name of ["chat_template_kwargs", "chatTemplateKwargs", "extra_body"]) {
      const template = { formatting: { compact: true }, language: "en" };
      const stream = configuredTransport(
        model,
        "high",
        name === "extra_body"
          ? { [key]: { ...clearEffort, chat_template_kwargs: template } }
          : { [key]: clearEffort, [name]: template },
      );
      const original = await send(stream);
      expect(original).toMatchObject({ enable_thinking: true, chat_template_kwargs: template });
      for (const mode of ["sync", "async", "pin", "budget"]) {
        const sent = await send(stream, (source) => {
          const { input } = editFormatting(structuredClone(source));
          if (mode === "pin") {
            Object.assign(input, { tool_choice: { type: "function", function: { name: "read" } } });
          } else if (mode === "budget") {
            Object.assign(input, { thinking_budget: 512 });
          }
          return mode === "sync" ? input : Promise.resolve(input);
        });
        expect(sent).toMatchObject({
          enable_thinking: mode !== "pin",
          chat_template_kwargs: { formatting: { compact: false }, language: "en" },
        });
        if (mode === "pin" || mode === "budget") {
          expect(sent).not.toHaveProperty("reasoning_effort");
        } else {
          expect(sent).toHaveProperty("reasoning_effort", null);
        }
        expect(sent).not.toHaveProperty("reasoning");
        expect(template.formatting.compact).toBe(true);
        expect(await send(stream)).toEqual(original);
      }
    }
  },
);

it.each(["chat_template_kwargs", "chatTemplateKwargs", "extra_body"])(
  "keeps a nested edit from %s for just the current request",
  async (key) => {
    const template = { formatting: { compact: true }, language: "en" };
    const params = (settings: Record<string, unknown>) =>
      key === "extra_body"
        ? { extra_body: { reasoning_effort: null, chat_template_kwargs: settings } }
        : { extra_body: { reasoning_effort: null }, [key]: settings };
    const model = makeProviderModelFixture<"openai-completions">({
      id: "qwen4-max",
      provider: "qwen",
      api: "openai-completions",
      baseUrl: "https://example.invalid/v1",
      reasoning: true,
      compat: binaryTemplate,
    });
    const stream = configuredTransport(model, "high", params(template));
    const { send } = captureCompletion(model, "high");
    const original = await send(stream);
    expect(original).toMatchObject({ reasoning_effort: null, chat_template_kwargs: template });
    const shared = await send(stream, (source) => {
      assert(source && typeof source === "object" && "chat_template_kwargs" in source);
      const args = source.chat_template_kwargs;
      assert(args && typeof args === "object");
      Object.assign(args, { language: "fr" });
      return { ...source };
    });
    expect(shared).toHaveProperty("chat_template_kwargs.language", "fr");
    expect(template.language).toBe("en");
    expect(await send(stream)).toEqual(original);
    if (key !== "extra_body") {
      let reads = 0;
      const custom = await send(stream, (source) => {
        assert(source && typeof source === "object");
        return {
          ...source,
          chat_template_kwargs: {
            get language() {
              reads++;
              return "fr";
            },
          },
        };
      });
      expect(custom).toHaveProperty("chat_template_kwargs.language", "en");
      expect(reads).toBe(1);
    }
    for (const lock of [false, true]) {
      const missing = await send(stream, (source) => {
        assert(source && typeof source === "object" && "chat_template_kwargs" in source);
        const args = source.chat_template_kwargs;
        assert(args && typeof args === "object");
        Reflect.deleteProperty(args, "language");
        if (lock) {
          Object.preventExtensions(args);
        }
        return { ...source };
      });
      expect(missing).toMatchObject({ reasoning_effort: null, chat_template_kwargs: template });
      expect(await send(stream)).toEqual(original);
    }
    for (const style of ["replace", "shared", "remove-original"]) {
      const replaced = await send(stream, (source) => {
        assert(source && typeof source === "object" && "chat_template_kwargs" in source);
        const args = source.chat_template_kwargs;
        assert(args && typeof args === "object");
        const edit = { formatting: { compact: false } };
        if (style === "remove-original") {
          Reflect.deleteProperty(source, "chat_template_kwargs");
          return { ...source, chat_template_kwargs: { ...args, ...edit } };
        }
        if (style === "replace") {
          source.chat_template_kwargs = { ...args, ...edit };
        } else {
          Object.assign(args, edit);
        }
        return { ...source };
      });
      expect(replaced).toMatchObject({
        reasoning_effort: null,
        chat_template_kwargs: { formatting: { compact: false }, language: "en" },
      });
      expect(await send(stream)).toEqual(original);
    }

    for (const result of ["in-place", "shallow", "deep", "edit-copy"]) {
      const edited = await send(stream, async (source) => {
        const { input } = editFormatting(result === "edit-copy" ? structuredClone(source) : source);
        if (result === "deep") {
          return structuredClone(input);
        }
        if (result === "shallow") {
          return { ...input };
        }
        return result === "edit-copy" ? input : undefined;
      });
      expect(edited).toMatchObject({
        reasoning_effort: null,
        chat_template_kwargs: { formatting: { compact: false } },
      });
      expect(template.formatting.compact).toBe(true);
      expect(await send(stream)).toEqual(original);
    }

    for (const assign of [true, false]) {
      const replacement = await send(stream, (source) => {
        const { input, args, formatting } = editFormatting(structuredClone(source));
        if (assign) {
          Object.assign(args, { formatting: { indent: 2 } });
        } else {
          Reflect.deleteProperty(formatting, "compact");
          Object.assign(formatting, { indent: 2 });
        }
        return input;
      });
      expect(replacement).toEqual(
        key === "extra_body" ? qwenTemplateCopy(original, true) : original,
      );
    }

    const configuredFormatting = { compact: true, indent: 2 };
    const multi = configuredTransport(model, "high", params({ formatting: configuredFormatting }));
    const partial = await send(multi, (source) => {
      assert(source && typeof source === "object" && "chat_template_kwargs" in source);
      const args = source.chat_template_kwargs;
      assert(args && typeof args === "object");
      Object.assign(args, { formatting: { compact: false } });
      return { ...source };
    });
    expect(partial).toHaveProperty("chat_template_kwargs.formatting", configuredFormatting);
    expect(await send(multi)).toHaveProperty(
      "chat_template_kwargs.formatting",
      configuredFormatting,
    );

    const list = configuredTransport(model, "high", params({ stop_sequences: ["END", "STOP"] }));
    for (const values of [["DONE", "STOP"], ["SHORT"]]) {
      const sent = await send(list, (source) => {
        const copy = structuredClone(source);
        assert(copy && typeof copy === "object" && "chat_template_kwargs" in copy);
        const args = copy.chat_template_kwargs;
        assert(args && typeof args === "object");
        Object.assign(args, { stop_sequences: values });
        return copy;
      });
      expect(sent).toHaveProperty(
        "chat_template_kwargs.stop_sequences",
        values.length === 2 ? values : ["END", "STOP"],
      );
    }
    expect(await send(list)).toHaveProperty("chat_template_kwargs.stop_sequences", ["END", "STOP"]);

    const offTemplate = { ...template, enable_thinking: false };
    const off = configuredTransport(model, "off", params(offTemplate));
    const repaired = await captureCompletion(model, "off").send(off, (input) => {
      const { input: copy, args, formatting } = editFormatting(structuredClone(input));
      Object.assign(formatting, { indent: 2 });
      Object.assign(args, { language: "fr", enable_thinking: true, reasoning_effort: "high" });
      return { ...copy, reasoning: { effort: "high" } };
    });
    expect(repaired).toMatchObject({
      reasoning_effort: null,
      chat_template_kwargs: {
        enable_thinking: false,
        language: "en",
        formatting: { compact: false, indent: 2 },
      },
    });
    expect(repaired).not.toHaveProperty("chat_template_kwargs.reasoning_effort");
    expect(repaired).not.toHaveProperty("reasoning");
    expect(offTemplate).toEqual({
      formatting: { compact: true },
      language: "en",
      enable_thinking: false,
    });
    expect(await send(stream)).toEqual(original);
  },
);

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
    "off",
    binaryTemplate,
    clearEffort,
    { chat_template_kwargs: { enable_thinking: false, reasoning_effort: "low" } },
    null,
    undefined,
    templateLow,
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
    if (effort === null) {
      let copy = body;
      if (providerId === "qwen") {
        if (
          ("chat_template_kwargs" in extraBody && extraBody.chat_template_kwargs) ||
          templateParams
        ) {
          copy = qwenTemplateCopy(body, reasoning !== "off");
        } else if ("enable_thinking" in extraBody) {
          assert(body && typeof body === "object");
          copy = { ...body, enable_thinking: reasoning !== "off" };
        }
      }
      await completion.checkCopiedClear(stream, copy);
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
  ["zai", "glm-5.2", "high", "extra_body", binaryTemplate, clearTemplate],
  ["qwen-token-plan", "qwen3.8-max", "xhigh", "extra_body", disabledTemplate, clearTemplate],
  ["zai", "glm-5.2", "high", "extraBody", offOrLow, scalarOff, undefined, explicitOff],
  ["deepseek", "deepseek-v4-pro", "high", "extra_body", highOnly, clearEffort],
  [
    "zai",
    "glm-5.2",
    "high",
    "extra_body",
    highOnly,
    { ...clearEffort, enable_thinking: false, temperature: 0.2 },
    undefined,
    clearedOff,
  ],
  [
    "deepseek",
    "deepseek-v4-pro",
    "off",
    "extraBody",
    highOnly,
    { ...clearEffort, temperature: 0.2 },
  ],
  [
    "zai",
    "glm-5.2",
    "high",
    "extraBody",
    highOnly,
    { ...clearEffort, ...disabledSwitch, temperature: 0.2 },
  ],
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
    "qwen4-max",
    "off",
    "extra_body",
    binaryTemplate,
    {
      ...clearEffort,
      chat_template_kwargs: { enable_thinking: true, reasoning_effort: "high", language: "en" },
    },
  ],
  [
    "qwen",
    "qwen4-max",
    "off",
    "extra_body",
    binaryTemplate,
    clearEffort,
    undefined,
    { ...clearEffort, chat_template_kwargs: { enable_thinking: false, reasoning_effort: "low" } },
    templateLow,
  ],
  ["qwen-token-plan", "qwen4-max", "high", "extra_body", binaryTemplate, templateWithClear],
  [
    "qwen-token-plan",
    "qwen4-max",
    "high",
    "extra_body",
    clearTemplateEffort,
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
  ],
  ["zai", "glm-5.3", "high", "extra_body", {}, clearEffort],
  ["qwen", "qwen3.8-flash", "high", "extra_body", { thinkingFormat: "qwen" }, switchWithClear],
  [
    "qwen-token-plan",
    "qwen4-max",
    "high",
    "extraBody",
    binaryTemplate,
    { ...templateOff, ...clearEffort },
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
    templateParams?: typeof templateLow,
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
    const extraParams = { ...templateParams, [key]: body };
    const stream = configuredTransport(model, reasoning, extraParams);
    const completion = captureCompletion(model, reasoning);
    const payload = await completion.send(stream);
    expect(payload).toMatchObject(expected);
    if (templateParams) {
      const changed = await completion.send(stream, (input) => {
        assert(input && typeof input === "object");
        return {
          ...input,
          chat_template_kwargs: { enable_thinking: true, reasoning_effort: "low" },
        };
      });
      expect(changed).toMatchObject({ ...templateOff, ...clearEffort });
      expect(changed).not.toHaveProperty("chat_template_kwargs.reasoning_effort");
      const shared = await completion.send(stream, async (input) => {
        assert(input && typeof input === "object" && "chat_template_kwargs" in input);
        const template = input.chat_template_kwargs;
        assert(template && typeof template === "object" && "enable_thinking" in template);
        template.enable_thinking = true;
        return { ...input };
      });
      expect(shared).toEqual(changed);
    }
    if (expected.reasoning_effort === null) {
      let copy = payload;
      if (providerId === "deepseek" && reasoning === "off") {
        assert(payload && typeof payload === "object");
        const disabled = { ...payload };
        Reflect.deleteProperty(disabled, "reasoning_effort");
        copy = disabled;
      } else if (("chat_template_kwargs" in body && body.chat_template_kwargs) || templateParams) {
        copy = qwenTemplateCopy(payload, reasoning !== "off" && compat !== clearTemplateEffort);
      } else if (providerId === "qwen" && "enable_thinking" in body) {
        assert(payload && typeof payload === "object");
        copy = { ...payload, enable_thinking: reasoning !== "off" };
      }
      await completion.checkCopiedClear(stream, copy);
      if (providerId === "qwen" || providerId === "qwen-token-plan") {
        const conflicting = await completion.send(stream, (input) => {
          assert(input && typeof input === "object");
          return { ...input, reasoning: { effort: "high" } };
        });
        expect(conflicting).toEqual(copy);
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
