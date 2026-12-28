import { createAssistantMessageEventStream } from "@openclaw/ai/event-stream";
import { beforeAll, describe, expect, it } from "vitest";
import { resolveAttemptThinkLevel } from "../../src/agents/embedded-agent-runner/run/runtime-resolution.js";
import { prepareCandidateModelProfile } from "../../src/agents/model-profile-selection.js";
import {
  prepareThinkingAttemptFixture,
  prepareThinkingProfileFixture,
} from "../../src/agents/model-profile-thinking.test-support.js";
import type { PreparedCandidateModelProfile } from "../../src/agents/model-profile.types.js";
import { makeProviderModelFixture } from "../../src/agents/test-helpers/provider-model-fixture.js";
import {
  resolveProviderThinkingLevel,
  resolveThinkingSelectionForModel,
  type ThinkLevel,
} from "../../src/auto-reply/thinking.js";
import type { StreamFn } from "../../src/llm/types.js";
import type { ProviderRuntimeModel } from "../../src/plugins/provider-runtime-model.types.js";
import { registerSingleProviderPlugin } from "../../src/test-utils/plugin-registration.js";
import { expectedThinking } from "../helpers/expected-thinking-selection.js";
import { loadBundledProviderPlugin } from "../helpers/media-generation/bundled-provider-builders.js";

const model: ProviderRuntimeModel = makeProviderModelFixture<"openai-completions">({
  provider: "vllm",
  id: "nemotron-3-super",
  api: "openai-completions",
  baseUrl: "https://vllm.example/v1",
  reasoning: true,
});
const profileId = "openclaw/vllm-nemotron-3-super";
const off = { requestedLevel: "off", level: "off", supported: true };
const low = { requestedLevel: "low", level: "low", supported: true };
const disabled = { enable_thinking: false, force_nonempty_content: true };
let provider: Awaited<ReturnType<typeof registerSingleProviderPlugin>>;

beforeAll(async () => {
  provider = await registerSingleProviderPlugin(await loadBundledProviderPlugin("vllm"));
});

function route(candidate = model) {
  return { provider: candidate.provider, modelId: candidate.id, wireModelId: candidate.id };
}

function prepare(candidate = model, runtime = "openclaw") {
  return prepareCandidateModelProfile({ ...route(candidate), runtime });
}

function query(candidate: ProviderRuntimeModel) {
  return {
    provider: candidate.provider,
    model: candidate.id,
    agentRuntime: "openclaw",
    catalog: [candidate],
    providerPolicySource: { providers: [{ provider }] },
  };
}

function select(
  candidate = model,
  preparedModelProfile?: PreparedCandidateModelProfile,
  level?: ThinkLevel,
) {
  return resolveThinkingSelectionForModel({ ...query(candidate), preparedModelProfile, level });
}

function payload(
  candidate = model,
  level?: ThinkLevel,
  options: {
    body?: Record<string, unknown>;
    reasoning?: "off" | "low";
    simple?: boolean;
  } = {},
) {
  const wrap = options.simple ? provider.wrapSimpleCompletionStreamFn : provider.wrapStreamFn;
  if (!wrap) {
    throw new Error("Expected vLLM stream wrapper");
  }
  let captured: Record<string, unknown> | undefined;
  const streamFn: StreamFn = (runtimeModel, _context, streamOptions) => {
    captured = structuredClone(options.body ?? {});
    streamOptions?.onPayload?.(captured, runtimeModel);
    return createAssistantMessageEventStream();
  };
  const wrapped = wrap({
    provider: candidate.provider,
    modelId: candidate.id,
    model: candidate,
    thinkingLevel: resolveProviderThinkingLevel({ ...query(candidate), level }),
    streamFn,
  });
  void (wrapped ?? streamFn)(candidate, { messages: [] }, { reasoning: options.reasoning });
  return captured;
}

describe("vLLM Nemotron Super thinking", () => {
  it("selects the built-in embedded leaf and preserves the original request", () => {
    const prepared = prepare();
    const { resolved } = prepared.modelProfile;
    expect(resolved.profileId).toBe(profileId);
    expect(resolved.selection.source).toBe("model");
    expect(resolved.ancestry.map((entry) => entry.profileId)).toStrictEqual([
      "openclaw/base",
      profileId,
    ]);
    expect(resolved.origins["/behavior/chat/defaults/reasoning/level"]).toMatchObject({
      profileId,
      packIdentity: "openclaw/built-in",
      inherited: false,
    });
    expect(resolved.common?.behavior?.chat?.defaults?.reasoning?.level).toBe("off");
    const previous = select();
    const selected = select(model, prepared);
    expect(previous).toStrictEqual(off);
    expect(selected).toStrictEqual({ ...off, requestedProfileDefault: true });
    expect(payload(model, selected.level)).toStrictEqual(payload(model, previous.level));
    expect(payload(model, selected.level)).toStrictEqual({ chat_template_kwargs: disabled });
  });

  it("carries an admitted default through standalone embedded thinking to the request", () => {
    const input = { provider: model.provider, modelId: model.id, model, agentRuntime: "openclaw" };
    const alternate = {
      ...input,
      preparedModelProfile: prepareThinkingProfileFixture({ ...route(), level: "low" }),
    };
    const level = resolveAttemptThinkLevel(prepareThinkingAttemptFixture(alternate));
    expect(level).toBe("low");
    expect(payload(model, level)).toStrictEqual({});

    const config = { agents: { defaults: { thinkingDefault: "off" } } } as const;
    for (const disabledLevel of [
      resolveAttemptThinkLevel(prepareThinkingAttemptFixture(input)),
      resolveAttemptThinkLevel(
        prepareThinkingAttemptFixture({ ...input, preparedModelProfile: prepare() }),
      ),
      resolveAttemptThinkLevel(prepareThinkingAttemptFixture({ ...alternate, requested: "off" })),
      resolveAttemptThinkLevel(prepareThinkingAttemptFixture({ ...alternate, config })),
    ]) {
      expect(disabledLevel).toBe("off");
      expect(payload(model, disabledLevel)).toStrictEqual({ chat_template_kwargs: disabled });
    }
  });

  it("applies alternate defaults without expanding the binary ladder", () => {
    for (const level of ["low", "high"] as const) {
      const alternate = prepareThinkingProfileFixture({ ...route(), level });
      const selected = select(model, alternate);
      expect(selected).toStrictEqual(
        level === "low" ? { ...low, requestedProfileDefault: true } : low,
      );
      expect(payload(model, selected.level)).toStrictEqual({});
    }
    for (const level of ["off", "low", "high"] as const) {
      expect(select(model, prepare(), level)).toStrictEqual(select(model, undefined, level));
    }
    expect(select(model, prepare(), "high")).toStrictEqual(expectedThinking("high", "low", false));
    const offDisabled = { ...model, thinkingLevelMap: { off: null } };
    expect(select(offDisabled)).toStrictEqual(low);
    expect(select(offDisabled, prepare(offDisabled))).toStrictEqual(low);
  });

  it("keeps catalog and protocol decisions ahead of supplied defaults", () => {
    const candidates: ProviderRuntimeModel[] = [
      { ...model, reasoning: false },
      { ...model, api: "openai-responses" },
      { ...model, compat: { thinkingFormat: "openai" } },
      { ...model, compat: { thinkingFormat: "qwen" } },
      { ...model, compat: { thinkingFormat: "qwen-chat-template" } },
      { ...model, compat: { defaultThinkingLevel: "low", thinkingLevels: ["off", "low"] } },
    ];
    for (const candidate of candidates) {
      const previous = select(candidate);
      const selected = select(candidate, prepare(candidate));
      expect(selected).toStrictEqual(previous);
      const alternate = prepareThinkingProfileFixture({ ...route(candidate), level: "low" });
      expect(select(candidate, alternate)).toStrictEqual(previous);
      expect(payload(candidate, selected.level)).toStrictEqual(payload(candidate, previous.level));
    }
    expect(payload({ ...model, api: "openai-responses" }, "off")).toStrictEqual({});
    const qwen = { ...model, compat: { thinkingFormat: "qwen-chat-template" as const } };
    expect(payload(qwen, select(qwen, prepare(qwen)).level)).toStrictEqual({
      chat_template_kwargs: { ...disabled, preserve_thinking: true },
    });
  });

  it.each([
    { id: "yk_nemotron-3-super" },
    { id: "nvidia/nemotron-3-super" },
    { id: "nemotron-3-nano" },
    { id: "unknown-model" },
    { provider: "other" },
  ])("keeps unbound route %j unchanged", (override) => {
    const candidate = { ...model, ...override };
    const prepared = prepare(candidate);
    expect(prepared.modelProfile.resolved.profileId).toBe("openclaw/base");
    const previous = select(candidate);
    const selected = select(candidate, prepared);
    expect(selected).toStrictEqual(previous);
    const alternate = prepareThinkingProfileFixture({ ...route(candidate), level: "low" });
    expect(select(candidate, alternate)).toStrictEqual(previous);
    expect(payload(candidate, selected.level)).toStrictEqual(payload(candidate, previous.level));
  });

  it.each(["nemotron-3_super_fp8", "nemotron-3_super-fp8", "nvidia/Nemotron-3_Nano_FP4"])(
    "keeps binary thinking for the precision suffix in %s",
    (id) => {
      const candidate = { ...model, id };
      const prepared = prepare(candidate);
      expect(prepared.modelProfile.resolved.profileId).toBe("openclaw/base");
      expect(select(candidate, prepared)).toStrictEqual(off);
      expect(payload(candidate, "off")).toStrictEqual({ chat_template_kwargs: disabled });
      expect(payload(candidate, "low")).toStrictEqual({});
    },
  );

  it.each(["nemotron-30_super_fp8", "nemotron-3_superficial_fp4", "nemotron-3_super_fp82"])(
    "does not treat a partial name as a binary model: %s",
    (id) => {
      expect(payload({ ...model, id }, "off")).toStrictEqual({});
    },
  );

  it("rejects runtime and prepared identity mismatches", () => {
    expect(prepare(model, "native").modelProfile.resolved.profileId).toBe("openclaw/base");
    for (const mismatch of [
      { provider: "other" },
      { modelId: "yk_nemotron-3-super" },
      { wireModelId: "other" },
      { catalogCanonicalModelId: "other" },
      { runtime: "native" },
    ]) {
      const prepared = prepareThinkingProfileFixture({ ...route(), level: "low", ...mismatch });
      expect(select(model, prepared)).toStrictEqual(select());
    }
  });

  it("preserves omissions, request overrides and simple completions", () => {
    const { level } = select(model, prepare());
    expect(payload()).toStrictEqual({});
    expect(payload(model, level, { reasoning: "low" })).toStrictEqual({});
    const body = { temperature: 0.2, chat_template_kwargs: {} };
    expect(payload(model, level, { body })).toStrictEqual({
      temperature: 0.2,
      chat_template_kwargs: disabled,
    });
    const explicit = {
      chat_template_kwargs: { enable_thinking: true, force_nonempty_content: false },
    };
    expect(payload(model, level, { body: explicit })).toStrictEqual(explicit);
    expect(payload(model, level, { simple: true })).toStrictEqual({});
  });
});
