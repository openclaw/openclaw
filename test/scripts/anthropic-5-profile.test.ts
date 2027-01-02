import { createApiRegistry, createNodeLlmRuntime, type Context, type Model } from "@openclaw/ai";
import { registerBuiltInApiProviders } from "@openclaw/ai/providers";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { parseAgentProfileV2Yaml } from "agentprofiles";
import { beforeAll, expect, it, vi } from "vitest";
import { resolveAttemptThinkLevel } from "../../src/agents/embedded-agent-runner/run/runtime-resolution.js";
import { isRecordedModelFallbackStop } from "../../src/agents/model-fallback-stop.js";
import { prepareCandidateModelProfile } from "../../src/agents/model-profile-selection.js";
import {
  prepareThinkingAttemptFixture,
  prepareThinkingProfileFixture,
} from "../../src/agents/model-profile-thinking.test-support.js";
import { prepareOpenClawModelProfiles } from "../../src/agents/model-profile.js";
import type {
  ModelProfileSelection,
  PreparedCandidateModelProfile,
  ProviderModelProfilePolicy,
} from "../../src/agents/model-profile.types.js";
import { BASE_MODEL_PROFILE_YAML } from "../../src/agents/model-profiles/base.generated.js";
import { resolvePreparedBuiltInProfile } from "../../src/agents/model-profiles/built-in-registry.js";
import { resolveBuiltInModelProfile } from "../../src/agents/model-profiles/built-in.js";
import { resolveThinkingDefault } from "../../src/agents/model-thinking-default.js";
import { resolveThinkingSelectionForModel } from "../../src/auto-reply/thinking.js";
import { isProviderThinkLevel, type ThinkLevel } from "../../src/auto-reply/thinking.shared.js";
import type { ProviderThinkingRegistry } from "../../src/plugins/provider-thinking.types.js";
import { loadBundledPluginFacade } from "../../src/test-utils/bundled-plugin-public-surface.js";
import {
  expectedProfileThinking,
  expectedThinking,
} from "../helpers/expected-thinking-selection.js";

type Candidate = Omit<Model<"anthropic-messages">, "compat">;
type AnthropicPolicy = ProviderModelProfilePolicy & {
  resolveThinkingProfile: NonNullable<
    ProviderThinkingRegistry["providers"][number]["provider"]["resolveThinkingProfile"]
  >;
};
function releaseFixture(name: string) {
  const profileId = `openclaw/anthropic-${name}`;
  const classId = `openclaw:anthropic-${name}`;
  const resource = expectDefined(
    resolvePreparedBuiltInProfile.prepared.data.profiles[profileId],
    profileId,
  );
  const resolveLowerDefault = prepareOpenClawModelProfiles(
    {
      schemaVersion: 2,
      profiles: [
        parseAgentProfileV2Yaml(BASE_MODEL_PROFILE_YAML),
        {
          ...resource,
          spec: { common: { behavior: { chat: { defaults: { reasoning: { level: "low" } } } } } },
        },
      ],
      bindings: [{ selector: { classId }, profileId }],
    },
    { fallbackProfileId: "openclaw/base" },
  );
  return { profileId, classId, resource, resolveLowerDefault };
}
const opusSonnet = releaseFixture("opus-sonnet-5");
const { profileId, classId, resource } = opusSonnet;
const opus5Id = "openclaw/anthropic-opus-5";
const opusSonnet56 = releaseFixture("opus-sonnet-5-6");
const opus56Id = "openclaw/anthropic-opus-5-6";
const fable = releaseFixture("fable-5");
const mythos = releaseFixture("mythos-5");
let policy: AnthropicPolicy;

beforeAll(async () => {
  policy = await loadBundledPluginFacade<AnthropicPolicy>({
    pluginId: "anthropic",
    artifactBasename: "provider-policy-api.js",
  });
});

function model(id: string, canonicalModelId?: string): Candidate {
  return {
    id,
    name: id,
    api: "anthropic-messages",
    provider: "anthropic",
    baseUrl: "https://api.anthropic.com",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 64_000,
    ...(canonicalModelId === undefined ? {} : { params: { canonicalModelId } }),
  };
}

function prepare(candidate: Candidate, runtime = "openclaw", selection?: ModelProfileSelection) {
  return prepareCandidateModelProfile({
    agentId: "main",
    config: selection
      ? {
          agents: {
            defaults: { modelProfile: selection.defaults },
            entries: { main: { modelProfile: selection.agent } },
          },
        }
      : undefined,
    provider: candidate.provider,
    modelId: candidate.id,
    wireModelId: candidate.id,
    modelParams: candidate.params,
    runtime,
    policy,
  });
}

function expectInapplicable(
  candidate: Candidate,
  reason: string,
  runtime = "openclaw",
  selections: ModelProfileSelection[] = [{ agent: profileId }, { defaults: profileId }],
) {
  for (const selection of selections) {
    try {
      prepare(candidate, runtime, selection);
    } catch (error) {
      expect(isRecordedModelFallbackStop(error)).toBe(true);
      expect(error).toMatchObject({
        name: "AgentProfilesError",
        message: "Explicit profile does not apply",
        issues: [`${profileId}:${reason}`],
      });
      continue;
    }
    throw new Error(`Unexpected 5.0 profile selection for ${candidate.id} on ${runtime}`);
  }
}

function select(
  candidate: Candidate,
  preparedModelProfile: PreparedCandidateModelProfile | undefined,
  level?: ThinkLevel,
) {
  return resolveThinkingSelectionForModel({
    provider: candidate.provider,
    model: candidate.id,
    agentRuntime: "openclaw",
    catalog: [candidate],
    providerPolicySource: { providers: [{ provider: { id: "anthropic", ...policy } }] },
    preparedModelProfile,
    level,
  });
}

function alternate(candidate: Candidate, catalogCanonicalModelId?: string) {
  return prepareThinkingProfileFixture({
    provider: candidate.provider,
    modelId: candidate.id,
    wireModelId: candidate.id,
    catalogCanonicalModelId,
    level: "low",
  });
}

function attempt(
  candidate: Candidate,
  preparedModelProfile: PreparedCandidateModelProfile | undefined,
  options: Pick<Parameters<typeof prepareThinkingAttemptFixture>[0], "requested" | "config"> = {},
) {
  const route = { provider: candidate.provider, agentRuntime: "openclaw", preparedModelProfile };
  const level = resolveAttemptThinkLevel(
    prepareThinkingAttemptFixture({
      ...route,
      ...options,
      modelId: candidate.id,
      model: candidate,
    }),
  );
  return { level };
}

async function request(candidate: Candidate, level: ThinkLevel) {
  return (await captureRequest(candidate, level)).payload;
}

async function captureRequest(
  candidate: Candidate,
  level: ThinkLevel,
  cacheRetention: "none" | "short" = "none",
) {
  if (!isProviderThinkLevel(level) || level === "adaptive") {
    throw new Error(`Expected a transport thinking level, received ${level}`);
  }
  const context: Context = {
    ...(cacheRetention === "short" ? { systemPrompt: "Stable fixture prefix." } : {}),
    messages: [{ role: "user", content: "hello", timestamp: 0 }],
  };
  const options = {
    apiKey: "synthetic-api-key",
    cacheRetention,
    reasoning: level,
  };
  const before = structuredClone({ candidate, context, options });
  let bytes: string | undefined;
  const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
    const sent = new Request(input, init);
    expect(sent.method).toBe("POST");
    expect(sent.url).toBe(`${candidate.baseUrl}/v1/messages`);
    expect(sent.headers.get("x-api-key")).toBe(options.apiKey);
    bytes = await sent.text();
    const events = [
      {
        type: "message_start",
        message: {
          id: "msg_profile_fixture",
          type: "message",
          role: "assistant",
          model: candidate.id,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 0 },
        },
      },
      {
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 1 },
      },
      { type: "message_stop" },
    ];
    return new Response(
      events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  const registry = createApiRegistry();
  registerBuiltInApiProviders(registry);
  const runtime = createNodeLlmRuntime(registry, { buildModelFetch: () => fetchMock });
  const result = await runtime.streamSimple(candidate, context, options).result();
  expect(result.stopReason, result.errorMessage).toBe("stop");
  expect(fetchMock).toHaveBeenCalledOnce();
  if (bytes === undefined) {
    throw new Error("Missing Anthropic Messages request");
  }
  const payload = JSON.parse(bytes) as Record<string, unknown>;
  expect(payload).toMatchObject({
    model: candidate.id,
    max_tokens: candidate.maxTokens,
    stream: true,
  });
  expect({ candidate, context, options }).toEqual(before);
  return { bytes, payload };
}

function expectAdaptive(payload: unknown, effort: string) {
  expect(payload).toMatchObject({
    thinking: { type: "adaptive", display: "summarized" },
    output_config: { effort },
  });
}

it.each([
  ["claude-opus-5", undefined, opus5Id],
  ["claude-sonnet-5", undefined, profileId],
  ["opus-5", undefined, opus5Id],
  ["sonnet-5", undefined, profileId],
  ["anthropic/CLAUDE.OPUS.5", undefined, opus5Id],
  ["claude-sonnet-5-20261101", undefined, profileId],
  ["us.anthropic.claude-opus-5-v1:0", undefined, opus5Id],
  ["global.anthropic.claude-sonnet-5-20261101-v1:0", undefined, profileId],
  ["opus-5", "anthropic/CLAUDE.OPUS.5", opus5Id],
  ["claude-sonnet-5", "claude-sonnet-5-20261101", profileId],
  ["opus-5", "sonnet-5", profileId],
  ["sonnet-5", "opus-5", profileId],
] as const)(
  "carries the 5.0 selection through %s/%s to the wire",
  async (id, canonical, selectedProfileId) => {
    await expectRelease(id, canonical, opusSonnet, "high", selectedProfileId);
  },
);

it.each([
  ["claude-opus-5-6", undefined, opus56Id],
  ["opus", undefined, opus56Id],
  ["opus", "anthropic/CLAUDE.OPUS.5.6", opus56Id],
  ["claude-sonnet-5-6", undefined, opusSonnet56.profileId],
  ["sonnet", undefined, opusSonnet56.profileId],
  ["opus", "sonnet", opusSonnet56.profileId],
  ["sonnet", "opus", opusSonnet56.profileId],
] as const)(
  "carries the 5.6 selection through %s/%s to the wire",
  async (id, canonical, selectedProfileId) => {
    await expectRelease(id, canonical, opusSonnet56, "medium", selectedProfileId);
  },
);

it.each([
  ["claude-opus-5", opus5Id, opusSonnet.profileId, "high"],
  ["claude-opus-5-6", opus56Id, opusSonnet56.profileId, "medium"],
  ["claude-sonnet-5", profileId, profileId, "high"],
  ["claude-sonnet-5-5", "openclaw/anthropic-sonnet-5-5", "openclaw/anthropic-sonnet-5-5", "high"],
  ["claude-mythos-5", mythos.profileId, mythos.profileId, "high"],
] as const)(
  "keeps the named and automatic %s Messages requests byte-identical",
  async (id, profile, parent, effort) => {
    const candidate = model(id);
    const baseline = prepare(candidate, "openclaw", { defaults: parent });
    const original = await captureRequest(candidate, attempt(candidate, baseline).level, "short");
    expectAdaptive(original.payload, effort);
    expect(original.payload.system).toContainEqual({
      type: "text",
      text: "Stable fixture prefix.",
      cache_control: { type: "ephemeral" },
    });

    for (const [selection, source] of [
      [undefined, "class"],
      [{ agent: profile, defaults: "openclaw/base" }, "agent-explicit"],
      [{ defaults: profile }, "defaults-explicit"],
    ] as const) {
      const prepared = prepare(candidate, "openclaw", selection);
      const resolved = prepared.modelProfile.resolved;
      expect(resolved.profileId).toBe(profile);
      expect(resolved.selection.source).toBe(source);
      expect(resolved.common).toEqual(baseline.modelProfile.resolved.common);
      expect(resolved.common?.behavior?.chat?.defaults).toEqual({ reasoning: { level: effort } });
      expect(resolved.origins["/behavior/chat/defaults/reasoning/level"]).toMatchObject({
        profileId: parent,
        inherited: parent !== profile,
      });
      const actual = await captureRequest(candidate, attempt(candidate, prepared).level, "short");
      expect(actual.bytes).toBe(original.bytes);
    }
  },
);

async function expectRelease(
  id: string,
  canonical: string | undefined,
  parentProfile: ReturnType<typeof releaseFixture>,
  expected: "medium" | "high",
  selectedProfileId = parentProfile.profileId,
) {
  const candidate = model(id, canonical);
  const prepared = prepare(candidate);
  expect(prepared.catalogCanonicalModelId).toBe(canonical);
  const resolved = prepared.modelProfile.resolved;
  const inherited = selectedProfileId !== parentProfile.profileId;
  expect(resolved.profileId).toBe(selectedProfileId);
  expect(resolved.selection.source).toBe("class");
  expect(resolved.ancestry.map((entry) => entry.profileId)).toEqual([
    "openclaw/base",
    parentProfile.profileId,
    ...(inherited ? [selectedProfileId] : []),
  ]);
  expect(resolved.common?.behavior?.chat?.defaults?.reasoning).toEqual(
    parentProfile.resource.spec.common?.behavior?.chat?.defaults?.reasoning,
  );
  expect(resolved.origins["/behavior/chat/defaults/reasoning/level"]).toMatchObject({
    profileId: parentProfile.profileId,
    packIdentity: "openclaw/built-in",
    inherited,
  });
  const explicit = prepare(candidate, "openclaw", { defaults: parentProfile.profileId });
  expect(explicit.modelProfile.resolved.profileId).toBe(parentProfile.profileId);
  expect(explicit.modelProfile.resolved.selection.source).toBe("defaults-explicit");
  expect(explicit.modelProfile.resolved.common).toEqual(resolved.common);
  const selected = select(candidate, prepared);
  expect(selected).toEqual(expectedProfileThinking(expected, expected, true));
  const legacy = attempt(candidate, undefined);
  expect(legacy).toEqual({ level: expected });
  const ordinary = attempt(candidate, prepared);
  expect(ordinary).toEqual(legacy);
  expectAdaptive(await request(candidate, ordinary.level), expected);

  const changed = {
    ...prepared,
    modelProfile: parentProfile.resolveLowerDefault({
      ...resolved.context,
      runtime: "embedded",
      task: "chat",
    }),
  };
  expect(changed.modelProfile.resolved.profileId).toBe(parentProfile.profileId);
  expect(select(candidate, changed)).toEqual(expectedProfileThinking("low", "low", true));
  const lower = attempt(candidate, changed);
  expect(lower).toEqual({ level: "low" });
  expectAdaptive(await request(candidate, lower.level), "low");
}

it.each([
  ["claude-mythos-5", undefined],
  ["anthropic/CLAUDE.MYTHOS.5", undefined],
  ["claude-mythos-5-20261011", undefined],
  ["global.anthropic.claude-mythos-5-20261011-v1:0", undefined],
  ["claude-mythos-5", "claude-mythos-5-20261011"],
] as const)("carries Mythos through %s/%s to the wire", async (id, canonical) => {
  await expectRelease(id, canonical, mythos, "high");
});

it.each([
  ["claude-mythos-5-1", undefined],
  ["claude-mythos-preview", undefined],
  ["claude-mythos-5-preview", undefined],
  ["deployment", "claude-mythos-5"],
  ["claude-mythos-5", "claude-fable-5"],
  ["claude-fable-5", "claude-mythos-5"],
] as const)("declines Mythos on %s backed by %s", (id, canonical) => {
  const candidate = model(id, canonical);
  expect(prepare(candidate).modelProfile.resolved.profileId).toBe("openclaw/base");
  expect(() => prepare(candidate, "openclaw", { agent: mythos.profileId })).toThrow(
    "Explicit profile does not apply",
  );
});

it("keeps Mythos effort overrides and native defaults independent", async () => {
  const candidate = model("claude-mythos-5");
  const selected = prepare(candidate, "openclaw", { defaults: "openclaw/base", agent: "auto" });
  expect(selected.modelProfile.resolved.profileId).toBe(mythos.profileId);
  const named = prepare(candidate, "openclaw", { agent: mythos.profileId });
  expect(named.modelProfile.resolved.selection.source).toBe("agent-explicit");
  const configured = attempt(candidate, named, {
    config: { agents: { defaults: { thinkingDefault: "medium" } } },
  });
  expect(configured).toEqual({ level: "medium" });
  expectAdaptive(await request(candidate, configured.level), "medium");
  expect(attempt(candidate, selected, { requested: "low" })).toEqual({
    level: "low",
  });
  expect(select(candidate, alternate(candidate))).toEqual(select(candidate, undefined));
  expect(prepare(candidate, "claude-cli").modelProfile.resolved.profileId).toBe("openclaw/base");
  for (const provider of ["claude-cli", "amazon-bedrock", "google-vertex", "openrouter"]) {
    expect(prepare({ ...candidate, provider }).modelProfile.resolved.profileId).toBe(
      "openclaw/base",
    );
  }
});

it.each([
  ["claude-fable-5", undefined],
  ["claude-fable-5-1", undefined],
  ["anthropic/CLAUDE.FABLE.5.1", undefined],
  ["claude-fable-5-20261011", undefined],
  ["us.anthropic.claude-fable-5-1-v1:0", undefined],
  ["claude-fable-5", "anthropic/claude-fable-5-1"],
] as const)("carries Fable through %s/%s to the wire", async (id, canonical) => {
  await expectRelease(id, canonical, fable, "medium");
});

it.each([
  ["claude-fable-5-2", undefined],
  ["claude-fable-5-preview", undefined],
  ["deployment", "claude-fable-5"],
  ["claude-fable-5-1", "claude-mythos-5"],
  ["claude-mythos-5", "claude-fable-5"],
  ["claude-fable-5", ""],
  ["claude-fable-5-2", "claude-fable-5"],
] as const)("declines Fable on %s backed by %s", (id, canonical) => {
  const candidate = model(id, canonical);
  expect(prepare(candidate).modelProfile.resolved.profileId).toBe("openclaw/base");
  expect(() => prepare(candidate, "openclaw", { agent: fable.profileId })).toThrow(
    "Explicit profile does not apply",
  );
});

it("keeps Fable selection separate from configured effort, routing and native defaults", async () => {
  const candidate = model("claude-fable-5-1");
  const selected = prepare(candidate, "openclaw", { defaults: "openclaw/base", agent: "auto" });
  expect(selected.modelProfile.resolved.profileId).toBe(fable.profileId);
  const named = prepare(candidate, "openclaw", { agent: fable.profileId });
  expect(named.modelProfile.resolved.selection.source).toBe("agent-explicit");
  for (const active of [selected, named]) {
    const configured = attempt(candidate, active, {
      config: { agents: { defaults: { thinkingDefault: "high" } } },
    });
    expect(configured).toEqual({ level: "high" });
    expectAdaptive(await request(candidate, configured.level), "high");
    expect(attempt(candidate, active, { requested: "max" })).toEqual({
      level: "max",
    });
  }
  const base = prepare(candidate, "openclaw", { agent: "openclaw/base" });
  expect(select(candidate, base)).toEqual(select(candidate, undefined));
  expect(select(candidate, alternate(candidate))).toEqual(select(candidate, undefined));
  expect(prepare(candidate, "claude-cli").modelProfile.resolved.profileId).toBe("openclaw/base");
  expect(prepare(model("gpt-5.4/claude-fable-5")).modelProfile.resolved.profileId).toBe(
    "openclaw/gpt-5",
  );
  for (const provider of ["claude-cli", "amazon-bedrock", "google-vertex", "openrouter"]) {
    expect(prepare({ ...candidate, provider }).modelProfile.resolved.profileId).toBe(
      "openclaw/base",
    );
  }
});

it("retains mandatory Fable thinking and respects a restricted effort ladder", async () => {
  const candidate = model("claude-fable-5");
  candidate.reasoning = false;
  expect(select(candidate, prepare(candidate))).toEqual(
    expectedProfileThinking("medium", "medium", true),
  );
  candidate.reasoning = true;
  candidate.thinkingLevelMap = { medium: null };
  const prepared = prepare(candidate);
  expect(select(candidate, prepared)).toEqual(expectedProfileThinking("medium", "low", false));
  const limited = attempt(candidate, prepared);
  expect(limited).toEqual({ level: "low" });
  expectAdaptive(await request(candidate, limited.level), "low");
});

it.each([
  { agent: profileId, defaults: "openclaw/base", source: "agent-explicit" },
  { agent: undefined, defaults: profileId, source: "defaults-explicit" },
  { agent: "auto", defaults: "openclaw/base", source: "class" },
  { agent: undefined, defaults: "auto", source: "class" },
])("accepts 5.0 for agent=$agent and defaults=$defaults", ({ agent, defaults, source }) => {
  const candidate = model("sonnet-5", "claude-sonnet-5-20261101");
  const prepared = prepare(candidate, "openclaw", { agent, defaults });
  const { resolved } = prepared.modelProfile;
  expect(resource.appliesTo?.classes).toEqual([classId]);
  expect(resolved.context.classes).toContain(classId);
  expect(resolved.profileId).toBe(profileId);
  expect(resolved.selection.source).toBe(source);
  expect(select(candidate, prepared)).toEqual(expectedProfileThinking("high", "high", true));
});

it.each([
  ["claude-opus-5-5", undefined, "mismatch:classes"],
  ["claude-sonnet-5-5", undefined, "mismatch:classes"],
  ["claude-haiku-5-5", undefined, "mismatch:classes"],
  ["claude-opus-5-1", undefined, "missing:classes"],
  ["claude-sonnet-4-6", undefined, "missing:classes"],
  ["deployment", "claude-opus-5", "missing:classes"],
  ["opus", "claude-opus-5", "missing:classes"],
  ["claude-opus-5", "claude-sonnet-5-5", "mismatch:classes"],
  ["claude-sonnet-5", "gpt-5.5", "missing:classes"],
] as const)("rejects explicit 5.0 selection for %s backed by %s", (id, canonical, reason) => {
  expectInapplicable(model(id, canonical), reason);
});

it("lets agent auto mask an incompatible 5.0 default", () => {
  const candidate = model("claude-opus-5-5");
  const prepared = prepare(candidate, "openclaw", { agent: "auto", defaults: profileId });
  expect(prepared.modelProfile.resolved.profileId).toBe("openclaw/anthropic-opus-5-5");
  expect(prepared.modelProfile.resolved.selection.source).toBe("class");
  expect(attempt(candidate, prepared)).toEqual({ level: "medium" });
});

it.each(["claude-opus-5", "claude-sonnet-5"])(
  "keeps the native high effort on %s when a different profile is selected",
  async (id) => {
    const candidate = model(id);
    const defaults = "openclaw/anthropic-opus-5-5";
    const prepared = prepare(candidate, "openclaw", { defaults });
    const { resolved } = prepared.modelProfile;
    expect(resolved.profileId).toBe(defaults);
    expect(resolved.common?.behavior?.chat?.defaults?.reasoning?.level).toBe("medium");
    for (const intent of [prepared, alternate(candidate)]) {
      expect(select(candidate, intent)).toEqual(expectedThinking("high", "high", true));
      const native = attempt(candidate, intent);
      expect(native).toEqual({ level: "high" });
      expectAdaptive(await request(candidate, native.level), "high");
    }
  },
);

it.each([
  ["claude-opus-5-5", "openclaw/anthropic-sonnet-5-5", "high"],
  ["claude-sonnet-5-5", "openclaw/anthropic-opus-5-5", "medium"],
  ["claude-haiku-5-5", "openclaw/anthropic-sonnet-5-5", "high"],
] as const)("keeps %s compatible with the explicit 5.5 profile %s", async (id, agent, level) => {
  const candidate = model(id);
  const prepared = prepare(candidate, "openclaw", { agent });
  expect(prepared.modelProfile.resolved.profileId).toBe(agent);
  expect(select(candidate, prepared)).toEqual(expectedProfileThinking(level, level, true));
  const selected = attempt(candidate, prepared);
  expect(selected).toEqual({ level });
  expectAdaptive(await request(candidate, selected.level), level);
});

it.each(["off", "low", "max"] as const)(
  "preserves explicit %s over the prepared leaf through the wire",
  async (level) => {
    const candidate = model("claude-sonnet-5");
    const prepared = prepare(candidate);
    expect(select(candidate, prepared, level)).toEqual(expectedThinking(level, level, true));
    const explicit = attempt(candidate, prepared, { requested: level });
    expect(explicit).toEqual({ level });
    const payload = await request(candidate, explicit.level);
    if (level === "off") {
      expect(payload).toMatchObject({ thinking: { type: "disabled" } });
      expect(payload).not.toHaveProperty("output_config");
    } else {
      expectAdaptive(payload, level);
    }
  },
);

it.each(["claude-opus-5", "anthropic/CLAUDE.OPUS.5", "claude-sonnet-5-20261101"])(
  "preserves the omitted deployment default with declared identity %s",
  async (canonical) => {
    const candidate = model("deployment", canonical);
    candidate.baseUrl = "https://proxy.example";
    const prepared = prepare(candidate);
    expect(prepared.modelProfile.resolved.profileId).toBe("openclaw/base");
    expect(prepared.catalogCanonicalModelId).toBe(canonical);
    for (const intent of [undefined, prepared, alternate(candidate, canonical)]) {
      expect(select(candidate, intent)).toEqual(expectedThinking("high", "high", true));
      const standalone = attempt(candidate, intent);
      expect(standalone).toEqual({ level: "medium" });
      expectAdaptive(await request(candidate, standalone.level), "medium");
    }
  },
);

it("applies configured thinking before the profile default", async () => {
  const candidate = model("claude-sonnet-5");
  const configured = attempt(candidate, prepare(candidate), {
    config: { agents: { defaults: { thinkingDefault: "low" } } },
  });
  expect(configured).toEqual({ level: "low" });
  expectAdaptive(await request(candidate, configured.level), "low");
});

it("keeps profile intent while the selected model excludes high on the wire", async () => {
  const candidate = model("claude-opus-5");
  candidate.thinkingLevelMap = { high: null };
  const prepared = prepare(candidate);
  expect(select(candidate, prepared)).toEqual(expectedProfileThinking("high", "medium", false));
  const legacy = attempt(candidate, undefined);
  expect(
    resolveThinkingDefault({
      cfg: {},
      provider: candidate.provider,
      model: candidate.id,
      catalog: [{ provider: candidate.provider, id: candidate.id, reasoning: candidate.reasoning }],
    }),
  ).toBe("high");
  expect(legacy).toEqual({ level: "medium" });
  const restricted = attempt(candidate, prepared);
  expect(restricted).toEqual({ level: "medium" });
  expectAdaptive(await request(candidate, restricted.level), "medium");
  const configured = attempt(candidate, prepared, {
    config: { agents: { defaults: { thinkingDefault: "high" } } },
  });
  expect(configured).toEqual(legacy);
  expectAdaptive(await request(candidate, configured.level), "medium");
});

it.each([
  ["claude-opus-5-5", "openclaw/anthropic-opus-5-5", "medium"],
  ["claude-sonnet-5-5", "openclaw/anthropic-sonnet-5-5", "high"],
  ["claude-haiku-5-5", "openclaw/anthropic-haiku-5-5", "medium"],
] as const)("retains the separate %s leaf and prepared default", (id, expectedProfile, level) => {
  const candidate = model(id);
  const prepared = prepare(candidate);
  expect(prepared.modelProfile.resolved.profileId).toBe(expectedProfile);
  expect(select(candidate, prepared)).toEqual(expectedProfileThinking(level, level, true));
  expect(attempt(candidate, prepared)).toEqual({ level });
});

it.each(["claude-cli", "amazon-bedrock", "google-vertex", "openrouter"])(
  "does not select the Anthropic 5.0 leaf for %s",
  (provider) => {
    const candidate = { ...model("claude-opus-5"), provider };
    const { resolved } = prepare(candidate).modelProfile;
    expect(resolved.profileId).toBe("openclaw/base");
    expect(resolved.diagnostics).toContainEqual({
      profileId: opus5Id,
      reason: `${profileId}:mismatch:providerId`,
    });
    expectInapplicable(candidate, "mismatch:providerId");
  },
);

it.each(["gpt-5.4/claude-opus-5", "studio:gpt-5.2/claude-sonnet-5-20261101"])(
  "keeps the shared GPT-5 profile for a routed name %s",
  (id) => {
    const candidate = model(id);
    expect(prepare(candidate).modelProfile.resolved.profileId).toBe("openclaw/gpt-5");
    expectInapplicable(candidate, "mismatch:classes");
  },
);

it("keeps the 5.0 class scoped to chat", () => {
  const context = {
    providerId: "anthropic",
    canonicalModelId: "claude-opus-5",
    wireModelId: "claude-opus-5",
    classes: [classId, "openclaw:anthropic-opus-5"],
    runtime: "embedded",
    task: "decision",
  } as const;
  const decision = resolveBuiltInModelProfile(context);
  expect(decision.profileId).toBe("openclaw/base");
  expect(decision.diagnostics).toContainEqual({
    profileId: opus5Id,
    reason: `${profileId}:mismatch:task`,
  });
  expect(() => resolveBuiltInModelProfile(context, { agent: profileId })).toThrow(
    "Explicit profile does not apply",
  );
});

it("leaves native Claude outside the embedded leaf", () => {
  const candidate = model("claude-opus-5");
  for (const selection of [undefined, { defaults: profileId }]) {
    const { resolved } = prepare(candidate, "claude-cli", selection).modelProfile;
    expect(resolved.profileId).toBe("openclaw/base");
    expect(resolved.diagnostics).toContainEqual({
      profileId: opus5Id,
      reason: `${profileId}:mismatch:runtime`,
    });
  }
  expectInapplicable(candidate, "mismatch:runtime", "claude-cli", [{ agent: profileId }]);
});
