import { createApiRegistry, createNodeLlmRuntime, type Context, type Model } from "@openclaw/ai";
import { registerBuiltInApiProviders } from "@openclaw/ai/providers";
import { assert, beforeAll, expect, it, vi } from "vitest";
import { resolveInitialThinkLevel } from "../../src/agents/embedded-agent-runner/run/runtime-resolution.js";
import { prepareCandidateModelProfile } from "../../src/agents/model-profile-selection.js";
import { prepareThinkingProfileFixture } from "../../src/agents/model-profile-thinking.test-support.js";
import type { PreparedCandidateModelProfile } from "../../src/agents/model-profile.types.js";
import type { StreamFn } from "../../src/agents/runtime/index.js";
import { resolveThinkingSelectionForModel } from "../../src/auto-reply/thinking.js";
import type { ThinkingCatalogEntry, ThinkLevel } from "../../src/auto-reply/thinking.shared.js";
import * as providerThinking from "../../src/plugins/provider-thinking.js";
import type { ProviderThinkingRegistry } from "../../src/plugins/provider-thinking.types.js";
import type { ProviderPlugin } from "../../src/plugins/types.js";
import {
  registerProviderPlugin,
  requireRegisteredProvider,
} from "../../src/test-utils/plugin-registration.js";
import { loadBundledProviderPlugin } from "../helpers/media-generation/bundled-provider-builders.js";

const provider = "qwen-token-plan";
const profileId = "openclaw/qwen-token-plan-thinking-only";
const classId = "openclaw:qwen-token-plan-thinking-only";
const globalUrl = "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1";
const chinaUrl = "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1";
const hooks = ["wrapStreamFn", "wrapSimpleCompletionStreamFn"] as const;
const originalThinkingResolver = providerThinking.resolveEffectiveThinkingProfile;
let policy: ProviderPlugin;
let registry: ProviderThinkingRegistry;

beforeAll(async () => {
  const plugin = await loadBundledProviderPlugin("qwen");
  const { providers } = await registerProviderPlugin({ plugin, id: "qwen", name: "Qwen" });
  policy = requireRegisteredProvider(providers, provider);
  registry = { providers: providers.map((entry) => ({ provider: entry })) };
});

function model(id: string, overrides: Partial<Model<"openai-completions">> = {}) {
  return {
    provider,
    id,
    name: id,
    api: "openai-completions",
    baseUrl: globalUrl,
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 4096,
    ...overrides,
  } satisfies Model<"openai-completions">;
}

function prepare(candidate: Model, modelId = candidate.id, runtime = "openclaw") {
  return prepareCandidateModelProfile({
    provider: candidate.provider,
    modelId,
    wireModelId: candidate.id,
    modelParams: candidate.params,
    runtime,
    policy,
  });
}

function select(
  candidate: ThinkingCatalogEntry,
  modelId: string,
  preparedModelProfile: PreparedCandidateModelProfile | undefined,
  level?: ThinkLevel,
  agentRuntime = "openclaw",
) {
  return resolveThinkingSelectionForModel({
    provider: candidate.provider,
    model: modelId,
    agentRuntime,
    catalogResolver: () => candidate,
    providerPolicySource: registry,
    preparedModelProfile,
    level,
  });
}

function initial(
  candidate: Model,
  modelId: string,
  preparedModelProfile: PreparedCandidateModelProfile | undefined,
  requested?: ThinkLevel,
) {
  using binding = vi
    .spyOn(providerThinking, "resolveEffectiveThinkingProfile")
    .mockImplementation((params, options) =>
      originalThinkingResolver(params, { ...options, registry }),
    );
  const level = resolveInitialThinkLevel({
    provider: candidate.provider,
    modelId,
    model: candidate,
    agentRuntime: "openclaw",
    preparedModelProfile,
    requested,
  });
  if (requested === undefined) {
    expect(binding).toHaveBeenCalled();
  }
  return level;
}

async function request(
  hook: (typeof hooks)[number],
  candidate: Model<"openai-completions">,
  modelId: string,
  requested?: "low" | "off",
  thinkingLevel?: "low",
) {
  const context: Context = {
    messages: [{ role: "user", content: "Reply with ok.", timestamp: 0 }],
  };
  const before = structuredClone({ candidate, context });
  let payload: Record<string, unknown> | undefined;
  const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
    const sent = new Request(input, init);
    expect([sent.method, sent.url]).toEqual(["POST", candidate.baseUrl + "/chat/completions"]);
    expect(sent.headers.get("authorization")).toBe("Bearer synthetic-key");
    payload = (await sent.json()) as Record<string, unknown>;
    const chunk = {
      id: "chatcmpl_profile",
      object: "chat.completion.chunk",
      created: 0,
      model: candidate.id,
      choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    };
    return new Response("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n", {
      headers: { "content-type": "text/event-stream" },
    });
  });
  const apis = createApiRegistry();
  registerBuiltInApiProviders(apis);
  const runtime = createNodeLlmRuntime(apis, { buildModelFetch: () => fetchMock });
  const streamFn: StreamFn = (selected, messages, options) =>
    runtime.streamSimple(selected, messages, options);
  const wrapped = policy[hook]?.({
    provider,
    modelId,
    model: candidate,
    sourceApi: "openai-completions",
    streamFn,
    thinkingLevel,
  });
  assert(wrapped, "registered Token Plan stream hook missing");
  const onPayload = vi.fn((value: unknown) => {
    expect(value).toMatchObject({ model: candidate.id, enable_thinking: true });
    expect(value).not.toHaveProperty("reasoning_effort");
    return Object.assign({}, value, {
      enable_thinking: false,
      reasoning_effort: "off",
      thinking: { type: "disabled" },
    });
  });
  const stream = await wrapped(candidate, context, {
    apiKey: "synthetic-key",
    reasoning: requested,
    onPayload,
  });
  const result = await stream.result();
  expect(result.stopReason, result.errorMessage).toBe("stop");
  expect(result.content).toEqual([{ type: "text", text: "ok" }]);
  expect(fetchMock).toHaveBeenCalledOnce();
  expect(onPayload).toHaveBeenCalledOnce();
  expect(payload).toMatchObject({ model: candidate.id, stream: true, enable_thinking: true });
  for (const omitted of ["thinking", "reasoning_effort", "reasoningEffort", "reasoning"]) {
    expect(payload).not.toHaveProperty(omitted);
  }
  expect({ candidate, context }).toEqual(before);
}

const routes = [
  {
    modelId: "MiniMax-M2.5",
    baseUrl: globalUrl,
    reasoning: true,
    requested: undefined,
    alias: false,
  },
  {
    modelId: "kimi-k2.7-code",
    baseUrl: chinaUrl,
    reasoning: true,
    requested: "low",
    alias: false,
  },
  {
    modelId: "kimi-k2.7-code-latest",
    baseUrl: globalUrl,
    reasoning: false,
    requested: "off",
    alias: true,
  },
  {
    modelId: "MINIMAX-M2.5",
    baseUrl: chinaUrl,
    reasoning: false,
    requested: undefined,
    alias: true,
  },
  {
    modelId: "kimi-k2.7-code-preview",
    baseUrl: chinaUrl,
    reasoning: true,
    requested: "off",
    alias: false,
  },
] as const;

it.each(hooks.flatMap((hook) => routes.map((route) => ({ hook, route }))))(
  "carries $route.modelId ($route.reasoning, $route.requested, alias=$route.alias) through $hook",
  async ({ hook, route: { modelId, baseUrl, reasoning, requested, alias } }) => {
    const candidate = model(alias ? "proxy/selected-model" : modelId, { baseUrl, reasoning });
    const prepared = prepare(candidate, modelId);
    const resolved = prepared.modelProfile.resolved;
    expect(resolved.profileId).toBe(profileId);
    expect(resolved.selection.source).toBe("class");
    expect(resolved.context.classes).toContain(classId);
    expect(resolved.context).toMatchObject({
      providerId: provider,
      canonicalModelId: modelId,
      wireModelId: candidate.id,
      runtime: "embedded",
      task: "chat",
    });
    expect(resolved.ancestry.map((entry) => entry.profileId)).toEqual(["openclaw/base", profileId]);
    expect(resolved.common?.behavior?.chat?.defaults?.reasoning).toEqual({ level: "low" });
    expect(resolved.origins["/behavior/chat/defaults/reasoning/level"]).toMatchObject({
      profileId,
      packIdentity: "openclaw/built-in",
      inherited: false,
    });
    expect(select(candidate, modelId, undefined, requested)).toEqual({
      requestedLevel: requested ?? "low",
      level: "low",
      supported: requested !== "off",
    });
    expect(select(candidate, modelId, prepared, requested)).toEqual({
      requestedLevel: requested ?? "low",
      level: "low",
      supported: requested !== "off",
      ...(requested === undefined ? { requestedProfileDefault: true } : {}),
    });
    const oldInitial = initial(candidate, modelId, undefined, requested);
    const newInitial = initial(candidate, modelId, prepared, requested);
    expect(newInitial).toBe(oldInitial);
    expect(newInitial).toBe(requested ?? "low");
    const normalized = select(candidate, modelId, prepared, newInitial).level;
    expect(normalized).toBe("low");
    assert(normalized === "low");
    await request(hook, candidate, modelId, requested, normalized);
  },
);

it.each(hooks)("preserves omitted transport thinking through %s", async (hook) => {
  await request(hook, model("MiniMax-M2.5", { reasoning: false }), "MiniMax-M2.5");
});

it.each(["off", "high"] as const)("ignores an incompatible %s profile default", (level) => {
  const candidate = model("kimi-k2.7-code", { reasoning: false });
  const prepared = prepareThinkingProfileFixture({
    provider,
    modelId: candidate.id,
    wireModelId: candidate.id,
    level,
  });
  expect(select(candidate, candidate.id, prepared)).toEqual({
    requestedLevel: "low",
    level: "low",
    supported: true,
  });
  expect(initial(candidate, candidate.id, prepared)).toBe("low");
});

it.each(["kimi-k2.7-code:gpt-5.4", "kimi-k2.7-code/gpt-5"])(
  "preserves shared prompt selection for the nested route %s",
  (id) => {
    expect(prepare(model(id)).modelProfile.resolved.profileId).toBe("openclaw/gpt-5");
  },
);

it.each(["MiniMax-M2.5-preview", "kimi-k2.7", "deployment"])(
  "does not derive the leaf from unrelated or backing-only identity %s",
  (id) => {
    const candidate = model(id, { params: { canonicalModelId: "MiniMax-M2.5" } });
    expect(prepare(candidate).modelProfile.resolved.profileId).toBe("openclaw/base");
  },
);

it.each(["qwen", "bailian-token-plan", "openai"])("does not select the leaf for %s", (owner) => {
  const candidate = model("MiniMax-M2.5", { provider: owner });
  expect(prepare(candidate).modelProfile.resolved.profileId).toBe("openclaw/base");
});

it("keeps native and incompatible API routes on their existing policy", () => {
  const candidate = model("MiniMax-M2.5");
  const native = prepare(candidate, candidate.id, "claude-cli");
  expect(native.modelProfile.resolved.profileId).toBe("openclaw/base");
  expect(select(candidate, candidate.id, native, undefined, "claude-cli")).not.toHaveProperty(
    "requestedProfileDefault",
  );
  const incompatible = { ...candidate, api: "anthropic-messages" as const };
  expect(select(incompatible, candidate.id, prepare(incompatible))).toEqual({
    requestedLevel: "low",
    level: "low",
    supported: true,
  });
  for (const hook of hooks) {
    expect(
      policy[hook]?.({
        provider,
        modelId: candidate.id,
        model: incompatible,
        sourceApi: "anthropic-messages",
      }),
    ).toBeUndefined();
  }
});

it("rejects stale wire facts before consuming the prepared intent", () => {
  const candidate = model("proxy/selected-model");
  const modelId = "MiniMax-M2.5";
  const prepared = prepare(candidate, modelId);
  expect(select({ ...candidate, id: "proxy/changed-model" }, modelId, prepared)).toEqual({
    requestedLevel: "low",
    level: "low",
    supported: true,
  });
});
