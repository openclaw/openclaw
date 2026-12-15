import fs from "node:fs";
import { createApiRegistry, createNodeLlmRuntime, type Model } from "@openclaw/ai";
import { clampThinkingLevel } from "@openclaw/ai/internal/runtime";
import { registerBuiltInApiProviders } from "@openclaw/ai/providers";
import { parseAgentProfileV2Yaml } from "agentprofiles";
import { assert, beforeAll, describe, expect, it, vi } from "vitest";
import { resolveInitialThinkLevel } from "../../src/agents/embedded-agent-runner/run/runtime-resolution.js";
import { prepareCandidateModelProfile } from "../../src/agents/model-profile-selection.js";
import { prepareThinkingProfileFixture } from "../../src/agents/model-profile-thinking.test-support.js";
import type { PreparedCandidateModelProfile } from "../../src/agents/model-profile.types.js";
import { resolveThinkingSelectionForModel } from "../../src/auto-reply/thinking.js";
import {
  isProviderThinkLevel,
  type ThinkingCatalogEntry,
  type ThinkLevel,
} from "../../src/auto-reply/thinking.shared.js";
import type { StreamFn } from "../../src/plugin-sdk/agent-core.js";
import * as providerThinking from "../../src/plugins/provider-thinking.js";
import type { ProviderThinkingRegistry } from "../../src/plugins/provider-thinking.types.js";
import type { ProviderPlugin } from "../../src/plugins/types.js";
import {
  registerProviderPlugin,
  requireRegisteredProvider,
} from "../../src/test-utils/plugin-registration.js";
import { loadBundledProviderPlugin } from "../helpers/media-generation/bundled-provider-builders.js";

const provider = "qwen-token-plan";
const modelId = "deepseek-v4-pro";
const profileId = "openclaw/qwen-token-plan-deepseek-v4-pro";
const endpoints = [
  "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1",
  "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
] as const;
const hooks = ["wrapStreamFn", "wrapSimpleCompletionStreamFn"] as const;
const nativeHigh = { requestedLevel: "high", level: "high", supported: true };
const originalThinkingResolver = providerThinking.resolveEffectiveThinkingProfile;
let policy: ProviderPlugin;
let registry: ProviderThinkingRegistry;

beforeAll(async () => {
  const plugin = await loadBundledProviderPlugin("qwen");
  const { providers } = await registerProviderPlugin({ plugin, id: "qwen", name: "Qwen" });
  policy = requireRegisteredProvider(providers, provider);
  registry = { providers: providers.map((entry) => ({ provider: entry })) };
});

function model(overrides: Partial<Model<"openai-completions">> = {}): Model<"openai-completions"> {
  return {
    provider,
    id: modelId,
    name: "Custom Token Plan DeepSeek V4 Pro",
    api: "openai-completions",
    baseUrl: endpoints[0],
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 32_768,
    maxTokens: 128,
    ...overrides,
  };
}

function upperEffortModel() {
  return model({
    thinkingLevelMap: { xhigh: "max", max: "max" },
    compat: {
      supportsReasoningEffort: true,
      supportedReasoningEfforts: ["high", "max"],
      reasoningEffortMap: { xhigh: "max" },
    },
  });
}

function prepare(candidate: Model) {
  return prepareCandidateModelProfile({
    provider: candidate.provider,
    modelId,
    wireModelId: candidate.id,
    modelParams: candidate.params,
    runtime: "openclaw",
    policy,
  });
}

function select(
  candidate: ThinkingCatalogEntry,
  preparedModelProfile: PreparedCandidateModelProfile | undefined,
  level?: ThinkLevel,
) {
  return resolveThinkingSelectionForModel({
    provider: candidate.provider,
    model: modelId,
    agentRuntime: "openclaw",
    catalogResolver: () => candidate,
    providerPolicySource: registry,
    preparedModelProfile,
    level,
  });
}

function initial(candidate: Model, preparedModelProfile: PreparedCandidateModelProfile) {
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
  });
  expect(binding).toHaveBeenCalled();
  return level;
}

async function request(
  hook: (typeof hooks)[number] | "bare",
  candidate: Model<"openai-completions">,
  level?: ThinkLevel,
) {
  if (level !== undefined && (!isProviderThinkLevel(level) || level === "adaptive")) {
    throw new Error(`Expected a transport thinking level, received ${level}`);
  }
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
  const wrapped =
    hook === "bare"
      ? streamFn
      : policy[hook]?.({
          provider,
          modelId,
          model: candidate,
          streamFn,
          ...(hook === "wrapSimpleCompletionStreamFn"
            ? { sourceApi: candidate.api }
            : { thinkingLevel: level }),
        });
  assert(wrapped, "Missing registered Token Plan completion hook");
  const before = structuredClone(candidate);
  const stream = await wrapped(
    candidate,
    { messages: [{ role: "user", content: "hello", timestamp: 0 }] },
    { apiKey: "synthetic-key", cacheRetention: "none", reasoning: level },
  );
  const result = await stream.result();
  expect(result.stopReason, result.errorMessage).toBe("stop");
  expect(fetchMock).toHaveBeenCalledOnce();
  expect(payload).toMatchObject({ model: candidate.id, stream: true });
  expect(payload).not.toHaveProperty("thinking");
  expect(candidate).toEqual(before);
  return payload;
}

describe.each(hooks)("%s registered DeepSeek V4 Pro profile", (hook) => {
  it.each(endpoints)(
    "carries authored origin through preparation and the wire on %s",
    async (baseUrl) => {
      const candidate = model({ id: "proxy/selected-deepseek", baseUrl });
      const prepared = prepare(candidate);
      const resolved = prepared.modelProfile.resolved;
      const authored = parseAgentProfileV2Yaml(
        fs.readFileSync(
          new URL(
            "../../extensions/qwen/model-profiles/token-plan-deepseek-v4-pro.yml",
            import.meta.url,
          ),
          "utf8",
        ),
      );
      expect(resolved.profileId).toBe(profileId);
      expect(resolved.selection.source).toBe("model");
      expect(resolved.ancestry.map((entry) => entry.profileId)).toEqual([
        "openclaw/base",
        profileId,
      ]);
      expect(resolved.origins["/behavior/chat/defaults/reasoning/level"]).toMatchObject({
        profileId,
        packIdentity: "openclaw/built-in",
        inherited: false,
      });
      expect(resolved.common?.behavior?.chat?.defaults?.reasoning).toEqual(
        authored.spec.common?.behavior?.chat?.defaults?.reasoning,
      );
      expect(select(candidate, prepared)).toEqual({ ...nativeHigh, requestedProfileDefault: true });
      expect(select(candidate, undefined)).toEqual(nativeHigh);
      const level = initial(candidate, prepared);
      expect(level).toBe("high");
      expect(await request(hook, candidate, level)).toMatchObject({
        enable_thinking: true,
        reasoning_effort: "high",
      });
      expect(await request(hook, candidate)).toMatchObject({
        enable_thinking: true,
        reasoning_effort: "high",
      });
    },
  );

  it.each(["off", "max", "xhigh"] as const)(
    "preserves explicit %s over the profile",
    async (level) => {
      const supported = upperEffortModel();
      expect(clampThinkingLevel(supported, level)).toBe(level);
      for (const candidate of [model(), supported]) {
        const selected = select(candidate, prepare(candidate), level);
        expect(selected).toEqual({ requestedLevel: level, level, supported: true });
        const payload = await request(hook, candidate, selected.level);
        expect(payload).toMatchObject({ enable_thinking: level !== "off" });
        if (level === "off") {
          expect(payload).not.toHaveProperty("reasoning_effort");
        } else {
          expect(payload).toHaveProperty("reasoning_effort", "max");
        }
      }
    },
  );

  it.each(["max", "xhigh"] as const)(
    "distinguishes a raw %s request from session admission on an unmapped row",
    async (level) => {
      const candidate = model();
      const admitted = clampThinkingLevel(candidate, level);
      expect(admitted).toBe("high");
      expect(await request("bare", candidate, level)).toHaveProperty("reasoning_effort", "high");
      expect(await request(hook, candidate, level)).toMatchObject({
        enable_thinking: true,
        reasoning_effort: "max",
      });
      expect(await request(hook, candidate, admitted)).toMatchObject({
        enable_thinking: true,
        reasoning_effort: "high",
      });
    },
  );

  it.each([
    { kind: "unmapped", candidate: model() },
    { kind: "mapped", candidate: upperEffortModel() },
  ])(
    "consumes alternate profile intent and rejects stale physical facts on a $kind row",
    async ({ candidate }) => {
      const alternate = prepareThinkingProfileFixture({
        provider,
        modelId,
        wireModelId: candidate.id,
        level: "max",
      });
      expect(select(candidate, alternate)).toEqual({
        requestedLevel: "max",
        level: "max",
        supported: true,
        requestedProfileDefault: true,
      });
      const level = initial(candidate, alternate);
      expect(level).toBe("max");
      expect(await request(hook, candidate, level)).toMatchObject({
        enable_thinking: true,
        reasoning_effort: "max",
      });
      expect(select(model({ id: "changed-wire-id" }), alternate)).toEqual(nativeHigh);
    },
  );

  it("retains explicit catalog authority over a matching prepared profile", async () => {
    const candidate = model();
    const row: ThinkingCatalogEntry = {
      ...candidate,
      compat: { defaultThinkingLevel: "off", thinkingLevels: ["off", "low", "high", "max"] },
    };
    const selected = select(row, prepare(candidate));
    expect(selected).toEqual({ requestedLevel: "off", level: "off", supported: true });
    const payload = await request(hook, candidate, selected.level);
    expect(payload).toHaveProperty("enable_thinking", false);
    expect(payload).not.toHaveProperty("reasoning_effort");
  });

  it("preserves row exclusions and non-reasoning routes", async () => {
    const candidate = model({ thinkingLevelMap: { high: null } });
    const selected = select(candidate, prepare(candidate));
    expect(selected).toEqual({
      requestedLevel: "high",
      level: "medium",
      supported: false,
      requestedProfileDefault: true,
    });
    expect(await request(hook, candidate, selected.level)).toMatchObject({
      enable_thinking: true,
      reasoning_effort: "high",
    });
    const disabled = model({ reasoning: false });
    expect(select(disabled, prepare(disabled))).toEqual({
      requestedLevel: "off",
      level: "off",
      supported: true,
    });
    expect(await request(hook, disabled, "off")).not.toHaveProperty("enable_thinking");
  });
});

it.each([
  { provider: "qwen" },
  { provider: "bailian-token-plan" },
  { runtime: "claude-cli" },
  { modelId: "DEEPSEEK-V4-PRO" },
  { modelId: "deepseek-v4-pro-preview" },
  { modelId: "deepseek-v4-flash" },
])("keeps sibling identity outside this leaf: %j", (override) => {
  const prepared = prepareCandidateModelProfile({
    provider,
    modelId,
    wireModelId: modelId,
    runtime: "openclaw",
    policy,
    ...override,
  });
  expect(prepared.modelProfile.resolved.profileId).not.toBe(profileId);
});

it("rejects profile intent on an incompatible API", () => {
  const candidate = model();
  const incompatible = { ...candidate, api: "anthropic-messages" as const };
  const selected = select(incompatible, prepare(candidate));
  expect(selected).toEqual(nativeHigh);
});
