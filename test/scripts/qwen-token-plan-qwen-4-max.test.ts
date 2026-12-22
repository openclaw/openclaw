import { readFileSync } from "node:fs";
import { parseAgentProfileV2Yaml, type AgentProfileV2Resource } from "agentprofiles";
import { assert, beforeAll, describe, expect, it } from "vitest";
import type { ModelCatalogEntry } from "../../src/agents/model-catalog.types.js";
import { prepareOpenClawModelProfiles } from "../../src/agents/model-profile.js";
import type { PreparedCandidateModelProfile } from "../../src/agents/model-profile.types.js";
import { BASE_MODEL_PROFILE_YAML } from "../../src/agents/model-profiles/base.generated.js";
import type { StreamFn } from "../../src/agents/runtime/index.js";
import { resolveThinkingSelectionForModel } from "../../src/auto-reply/thinking.js";
import { isProviderThinkLevel } from "../../src/auto-reply/thinking.shared.js";
import type { Model } from "../../src/llm/types.js";
import { createAssistantMessageEventStream } from "../../src/llm/utils/event-stream.js";
import {
  registerProviderPlugin,
  requireRegisteredProvider,
} from "../../src/test-utils/plugin-registration.js";
import { loadBundledProviderPlugin } from "../helpers/media-generation/bundled-provider-builders.js";

const providerId = "qwen-token-plan";
const modelId = "qwen4-max";
const profileId = "openclaw/qwen-token-plan-qwen-4-max";
const authored = parseAgentProfileV2Yaml(
  readFileSync(
    new URL("../../extensions/qwen/model-profiles/token-plan-qwen-4-max.yml", import.meta.url),
    "utf8",
  ),
);
let providers: Awaited<ReturnType<typeof registerProviderPlugin>>["providers"];

beforeAll(async () => {
  const plugin = await loadBundledProviderPlugin("qwen");
  ({ providers } = await registerProviderPlugin({ plugin, id: "qwen", name: "Qwen" }));
});

function prepare(
  level: "high" | "low" | "off" = "high",
  context: Partial<{
    providerId: string;
    canonicalModelId: string;
    wireModelId: string;
    runtime: string;
  }> = {},
  selection?: PreparedCandidateModelProfile["selection"],
): PreparedCandidateModelProfile {
  const common = authored.spec.common;
  const chat = common?.behavior?.chat;
  const profile: AgentProfileV2Resource = {
    ...authored,
    spec: {
      ...authored.spec,
      common: {
        ...common,
        behavior: {
          ...common?.behavior,
          chat: {
            ...chat,
            defaults: {
              ...chat?.defaults,
              reasoning: { ...chat?.defaults?.reasoning, level },
            },
          },
        },
      },
    },
  };
  const resolve = prepareOpenClawModelProfiles(
    {
      schemaVersion: 2,
      profiles: [parseAgentProfileV2Yaml(BASE_MODEL_PROFILE_YAML), profile],
      bindings: [{ selector: { canonicalModelId: modelId }, profileId }],
    },
    { fallbackProfileId: "openclaw/base", baseProfileIds: ["openclaw/base"] },
  );
  return {
    modelProfile: resolve(
      {
        providerId,
        canonicalModelId: modelId,
        wireModelId: modelId,
        runtime: "embedded",
        task: "chat",
        ...context,
      },
      selection,
    ),
    policy: undefined,
  };
}

const row: ModelCatalogEntry = {
  provider: providerId,
  id: modelId,
  name: modelId,
  api: "openai-completions",
  reasoning: true,
};

function select(
  preparedModelProfile: PreparedCandidateModelProfile,
  options: Partial<Parameters<typeof resolveThinkingSelectionForModel>[0]> = {},
) {
  return resolveThinkingSelectionForModel({
    provider: providerId,
    model: modelId,
    catalog: [row],
    agentRuntime: "openclaw",
    providerPolicySource: { providers: providers.map((provider) => ({ provider })) },
    preparedModelProfile,
    ...options,
  });
}

describe("Qwen Token Plan Qwen4 Max profile", () => {
  it("owns only the existing high default on the exact embedded chat route", () => {
    expect(authored.metadata).toMatchObject({
      namespace: "openclaw",
      name: "qwen-token-plan-qwen-4-max",
    });
    expect(authored.extends).toBe("openclaw/base");
    expect(authored.appliesTo).toEqual({
      providers: [providerId],
      runtimes: ["embedded"],
      tasks: ["chat"],
    });
    expect(authored.spec.common).toEqual({
      behavior: { chat: { defaults: { reasoning: { level: "high" } } } },
    });
    const prepared = prepare();
    expect(prepared.modelProfile.resolved).toMatchObject({
      profileId,
      selection: { source: "model" },
      ancestry: [{ profileId: "openclaw/base" }, { profileId }],
      origins: {
        "/behavior/chat/defaults/reasoning/level": { profileId, inherited: false },
      },
    });
    expect(prepared.modelProfile.toolSearch?.origins.searchDefaultLimit).toMatchObject({
      profileId: "openclaw/base",
      inherited: true,
    });
    expect(select(prepared)).toEqual({
      requestedLevel: "high",
      level: "high",
      supported: true,
      requestedProfileDefault: true,
    });
  });

  it("honors a named prepared profile before the generated Token Plan default", () => {
    const named = prepare("off", {}, { defaults: profileId });
    expect(named.modelProfile.resolved.selection.source).toBe("defaults-explicit");
    expect(select(named)).toEqual({
      requestedLevel: "off",
      level: "off",
      supported: true,
      requestedProfileDefault: true,
    });
  });

  it.each(["high", "low", "off"] as const)(
    "carries authored %s intent through both registered completions hooks",
    async (level) => {
      const wireModelId = "proxy/selected-qwen4";
      const prepared = prepare(level, { wireModelId });
      const selection = select(prepared, { catalogResolver: () => ({ ...row, id: wireModelId }) });
      expect(
        prepared.modelProfile.resolved.origins["/behavior/chat/defaults/reasoning/level"],
      ).toMatchObject({ profileId, inherited: false });
      expect(selection).toEqual({
        requestedLevel: level,
        level,
        supported: true,
        requestedProfileDefault: true,
      });
      const provider = requireRegisteredProvider(providers, providerId);
      const model: Model<"openai-completions"> = {
        provider: providerId,
        id: wireModelId,
        name: modelId,
        api: "openai-completions",
        baseUrl: "https://example.test/v1",
        reasoning: true,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 1_000_000,
        maxTokens: 131_072,
      };
      assert(isProviderThinkLevel(selection.level));
      for (const hook of ["wrapStreamFn", "wrapSimpleCompletionStreamFn"] as const) {
        const wrap = provider[hook];
        assert(wrap, `Missing registered ${hook}`);
        const payload: Record<string, unknown> = { messages: [] };
        const streamFn: StreamFn = async (wireModel, _context, options) => {
          expect(wireModel).toBe(model);
          await options?.onPayload?.(payload, wireModel);
          return createAssistantMessageEventStream();
        };
        const wrapped = wrap({
          provider: providerId,
          modelId,
          model,
          thinkingLevel: selection.level,
          streamFn,
        });
        assert(wrapped);
        await wrapped(model, { messages: [] }, {});
        expect(payload).toEqual({
          messages: [],
          enable_thinking: level !== "off",
          ...(level === "off" ? {} : { reasoning_effort: level }),
        });
        expect(model.id).toBe(wireModelId);
        expect(
          wrap({
            provider: providerId,
            modelId,
            model,
            sourceApi: "anthropic-messages",
            streamFn,
          }),
        ).toBeUndefined();
      }
    },
  );

  it("keeps catalog, explicit choices, native execution and changed facts authoritative", () => {
    const prepared = prepare("low");
    for (const api of ["anthropic-messages", "openai-responses"]) {
      expect(select(prepared, { catalog: [{ ...row, api }] })).toEqual({
        requestedLevel: "high",
        level: "high",
        supported: true,
      });
    }
    expect(select(prepared, { level: "off" })).toEqual({
      requestedLevel: "off",
      level: "off",
      supported: true,
    });
    expect(select(prepared, { catalog: [{ ...row, reasoning: false }] })).toEqual({
      requestedLevel: "off",
      level: "off",
      supported: true,
    });
    expect(
      select(prepared, {
        catalog: [
          {
            ...row,
            compat: {
              defaultThinkingLevel: "medium",
              thinkingLevels: ["off", "low", "medium", "high"],
            },
          },
        ],
      }),
    ).toEqual({ requestedLevel: "medium", level: "medium", supported: true });
    expect(select(prepare("low", { wireModelId: "stale" }))).toEqual({
      requestedLevel: "high",
      level: "high",
      supported: true,
    });
    expect(
      select(prepared, { catalog: [{ ...row, params: { canonicalModelId: "other" } }] }),
    ).toEqual({ requestedLevel: "high", level: "high", supported: true });
    expect(select(prepare("low", { runtime: "codex" }), { agentRuntime: "codex" })).toEqual({
      requestedLevel: "high",
      level: "high",
      supported: true,
    });
  });

  it.each([
    { providerId: "qwen" },
    { providerId: "bailian-token-plan" },
    { canonicalModelId: " QWEN4-MAX " },
    { canonicalModelId: "qwen4-max-preview" },
    { canonicalModelId: "qwen3.8-max" },
    { runtime: "codex" },
  ])("does not extend leaf eligibility to %j", (context) => {
    expect(prepare("low", context).modelProfile.resolved.profileId).toBe("openclaw/base");
  });
});
