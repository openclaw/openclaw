import fs from "node:fs";
import { createApiRegistry, createNodeLlmRuntime, type Context, type Model } from "@openclaw/ai";
import { registerBuiltInApiProviders } from "@openclaw/ai/providers";
import { parseAgentProfileV2Yaml } from "agentprofiles";
import { beforeAll, expect, it, vi } from "vitest";
import { resolveInitialThinkLevel } from "../../src/agents/embedded-agent-runner/run/runtime-resolution.js";
import { isRecordedModelFallbackStop } from "../../src/agents/model-fallback-stop.js";
import { prepareCandidateModelProfile } from "../../src/agents/model-profile-selection.js";
import { prepareThinkingProfileFixture } from "../../src/agents/model-profile-thinking.test-support.js";
import { prepareOpenClawModelProfiles } from "../../src/agents/model-profile.js";
import type {
  ModelProfileSelection,
  PreparedCandidateModelProfile,
  ProviderModelProfilePolicy,
} from "../../src/agents/model-profile.types.js";
import { BASE_MODEL_PROFILE_YAML } from "../../src/agents/model-profiles/base.generated.js";
import { resolveBuiltInModelProfile } from "../../src/agents/model-profiles/built-in.js";
import {
  resolveSupportedThinkingLevel,
  resolveThinkingSelectionForModel,
} from "../../src/auto-reply/thinking.js";
import { isProviderThinkLevel, type ThinkLevel } from "../../src/auto-reply/thinking.shared.js";
import type { ProviderThinkingRegistry } from "../../src/plugins/provider-thinking.types.js";
import { loadBundledPluginFacade } from "../../src/test-utils/bundled-plugin-public-surface.js";

type Candidate = Omit<Model<"anthropic-messages">, "compat">;
type AnthropicPolicy = ProviderModelProfilePolicy & {
  resolveThinkingProfile: NonNullable<
    ProviderThinkingRegistry["providers"][number]["provider"]["resolveThinkingProfile"]
  >;
};
function releaseFixture(name: string) {
  const profileId = `openclaw/anthropic-${name}`;
  const classId = `openclaw:anthropic-${name}`;
  const authored = parseAgentProfileV2Yaml(
    fs.readFileSync(
      new URL(`../../extensions/anthropic/model-profiles/${name}.yml`, import.meta.url),
      "utf8",
    ),
  );
  const resolveLowerDefault = prepareOpenClawModelProfiles(
    {
      schemaVersion: 2,
      profiles: [
        parseAgentProfileV2Yaml(BASE_MODEL_PROFILE_YAML),
        {
          ...authored,
          spec: { common: { behavior: { chat: { defaults: { reasoning: { level: "low" } } } } } },
        },
      ],
      bindings: [{ selector: { classId }, profileId }],
    },
    { fallbackProfileId: "openclaw/base" },
  );
  return { profileId, classId, authored, resolveLowerDefault };
}
const opusSonnet = releaseFixture("opus-sonnet-5");
const { profileId, classId, authored } = opusSonnet;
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

function expectInapplicable(candidate: Candidate, reason: string, runtime = "openclaw") {
  for (const selection of [{ agent: profileId }, { defaults: profileId }]) {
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
  options: Pick<Parameters<typeof resolveInitialThinkLevel>[0], "requested" | "config"> = {},
) {
  const route = { provider: candidate.provider, agentRuntime: "openclaw", preparedModelProfile };
  const initial = resolveInitialThinkLevel({
    ...route,
    ...options,
    modelId: candidate.id,
    model: candidate,
  });
  const level = resolveSupportedThinkingLevel({
    ...route,
    model: candidate.id,
    level: initial,
    catalogResolver: () => candidate,
  });
  return { initial, level };
}

async function request(candidate: Candidate, level: ThinkLevel) {
  if (!isProviderThinkLevel(level) || level === "adaptive") {
    throw new Error(`Expected a transport thinking level, received ${level}`);
  }
  const context: Context = { messages: [{ role: "user", content: "hello", timestamp: 0 }] };
  const options = {
    apiKey: "synthetic-api-key",
    cacheRetention: "none" as const,
    reasoning: level,
  };
  const before = structuredClone({ candidate, context, options });
  let payload: Record<string, unknown> | undefined;
  const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
    const sent = new Request(input, init);
    expect(sent.method).toBe("POST");
    expect(sent.url).toBe(`${candidate.baseUrl}/v1/messages`);
    expect(sent.headers.get("x-api-key")).toBe(options.apiKey);
    payload = (await sent.json()) as Record<string, unknown>;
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
  expect(payload).toMatchObject({
    model: candidate.id,
    max_tokens: candidate.maxTokens,
    stream: true,
  });
  expect({ candidate, context, options }).toEqual(before);
  return payload;
}

function expectAdaptive(payload: unknown, effort: string) {
  expect(payload).toMatchObject({
    thinking: { type: "adaptive", display: "summarized" },
    output_config: { effort },
  });
}

it.each([
  ["claude-opus-5", undefined],
  ["claude-sonnet-5", undefined],
  ["opus-5", undefined],
  ["sonnet-5", undefined],
  ["anthropic/CLAUDE.OPUS.5", undefined],
  ["claude-sonnet-5-20261101", undefined],
  ["us.anthropic.claude-opus-5-v1:0", undefined],
  ["global.anthropic.claude-sonnet-5-20261101-v1:0", undefined],
  ["opus-5", "anthropic/CLAUDE.OPUS.5"],
  ["claude-sonnet-5", "claude-sonnet-5-20261101"],
] as const)("carries the authored 5.0 leaf through %s/%s to the wire", async (id, canonical) => {
  await expectRelease(id, canonical, opusSonnet, "high");
});

async function expectRelease(
  id: string,
  canonical: string | undefined,
  leaf: ReturnType<typeof releaseFixture>,
  expected: "medium" | "high",
) {
  const candidate = model(id, canonical);
  const prepared = prepare(candidate);
  expect(prepared.catalogCanonicalModelId).toBe(canonical);
  const resolved = prepared.modelProfile.resolved;
  expect(resolved.profileId).toBe(leaf.profileId);
  expect(resolved.selection.source).toBe("class");
  expect(resolved.ancestry.map((entry) => entry.profileId)).toEqual([
    "openclaw/base",
    leaf.profileId,
  ]);
  expect(resolved.common?.behavior?.chat?.defaults?.reasoning).toEqual(
    leaf.authored.spec.common?.behavior?.chat?.defaults?.reasoning,
  );
  expect(resolved.origins["/behavior/chat/defaults/reasoning/level"]).toMatchObject({
    profileId: leaf.profileId,
    packIdentity: "openclaw/built-in",
    inherited: false,
  });
  const selected = select(candidate, prepared);
  expect(selected).toEqual({
    requestedLevel: expected,
    level: expected,
    supported: true,
    requestedProfileDefault: true,
  });
  const legacy = attempt(candidate, undefined);
  expect(legacy).toEqual({ initial: expected, level: expected });
  const ordinary = attempt(candidate, prepared);
  expect(ordinary).toEqual(legacy);
  expectAdaptive(await request(candidate, ordinary.level), expected);

  const changed = {
    ...prepared,
    modelProfile: leaf.resolveLowerDefault({
      ...resolved.context,
      runtime: "embedded",
      task: "chat",
    }),
  };
  expect(changed.modelProfile.resolved.profileId).toBe(leaf.profileId);
  expect(select(candidate, changed)).toEqual({
    requestedLevel: "low",
    level: "low",
    supported: true,
    requestedProfileDefault: true,
  });
  const lower = attempt(candidate, changed);
  expect(lower).toEqual({ initial: "low", level: "low" });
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
  expect(configured).toEqual({ initial: "medium", level: "medium" });
  expectAdaptive(await request(candidate, configured.level), "medium");
  expect(attempt(candidate, selected, { requested: "low" })).toEqual({
    initial: "low",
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
    expect(configured).toEqual({ initial: "high", level: "high" });
    expectAdaptive(await request(candidate, configured.level), "high");
    expect(attempt(candidate, active, { requested: "max" })).toEqual({
      initial: "max",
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
  expect(select(candidate, prepare(candidate))).toEqual({
    requestedLevel: "medium",
    level: "medium",
    supported: true,
    requestedProfileDefault: true,
  });
  candidate.reasoning = true;
  candidate.thinkingLevelMap = { medium: null };
  const prepared = prepare(candidate);
  expect(select(candidate, prepared)).toEqual({
    requestedLevel: "medium",
    level: "low",
    supported: false,
    requestedProfileDefault: true,
  });
  const limited = attempt(candidate, prepared);
  expect(limited).toEqual({ initial: "low", level: "low" });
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
  expect(authored.appliesTo?.classes).toEqual([classId]);
  expect(resolved.context.classes).toContain(classId);
  expect(resolved.profileId).toBe(profileId);
  expect(resolved.selection.source).toBe(source);
  expect(select(candidate, prepared)).toEqual({
    requestedLevel: "high",
    level: "high",
    supported: true,
    requestedProfileDefault: true,
  });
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
  expect(attempt(candidate, prepared)).toEqual({ initial: "medium", level: "medium" });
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
      expect(select(candidate, intent)).toEqual({
        requestedLevel: "high",
        level: "high",
        supported: true,
      });
      const native = attempt(candidate, intent);
      expect(native).toEqual({ initial: "high", level: "high" });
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
  expect(select(candidate, prepared)).toEqual({
    requestedLevel: level,
    level,
    supported: true,
    requestedProfileDefault: true,
  });
  const selected = attempt(candidate, prepared);
  expect(selected).toEqual({ initial: level, level });
  expectAdaptive(await request(candidate, selected.level), level);
});

it.each(["off", "low", "max"] as const)(
  "preserves explicit %s over the prepared leaf through the wire",
  async (level) => {
    const candidate = model("claude-sonnet-5");
    const prepared = prepare(candidate);
    expect(select(candidate, prepared, level)).toEqual({
      requestedLevel: level,
      level,
      supported: true,
    });
    const explicit = attempt(candidate, prepared, { requested: level });
    expect(explicit).toEqual({ initial: level, level });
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
      expect(select(candidate, intent)).toEqual({
        requestedLevel: "high",
        level: "high",
        supported: true,
      });
      const standalone = attempt(candidate, intent);
      expect(standalone).toEqual({ initial: "medium", level: "medium" });
      expectAdaptive(await request(candidate, standalone.level), "medium");
    }
  },
);

it("applies configured thinking before the profile default", async () => {
  const candidate = model("claude-sonnet-5");
  const configured = attempt(candidate, prepare(candidate), {
    config: { agents: { defaults: { thinkingDefault: "low" } } },
  });
  expect(configured).toEqual({ initial: "low", level: "low" });
  expectAdaptive(await request(candidate, configured.level), "low");
});

it("keeps profile intent while the selected model excludes high on the wire", async () => {
  const candidate = model("claude-opus-5");
  candidate.thinkingLevelMap = { high: null };
  const prepared = prepare(candidate);
  expect(select(candidate, prepared)).toEqual({
    requestedLevel: "high",
    level: "medium",
    supported: false,
    requestedProfileDefault: true,
  });
  const legacy = attempt(candidate, undefined);
  expect(legacy).toEqual({ initial: "high", level: "medium" });
  const restricted = attempt(candidate, prepared);
  expect(restricted).toEqual({ initial: "medium", level: "medium" });
  expectAdaptive(await request(candidate, restricted.level), "medium");
  const configured = attempt(candidate, prepared, {
    config: { agents: { defaults: { thinkingDefault: "high" } } },
  });
  expect(configured).toEqual(legacy);
  expectAdaptive(await request(candidate, configured.level), "medium");
});

it.each([
  ["claude-opus-5-6", "openclaw/anthropic-opus-sonnet-5-6", "medium"],
  ["claude-sonnet-5-6", "openclaw/anthropic-opus-sonnet-5-6", "medium"],
  ["opus", "openclaw/anthropic-opus-sonnet-5-6", "medium"],
  ["sonnet", "openclaw/anthropic-opus-sonnet-5-6", "medium"],
  ["claude-opus-5-5", "openclaw/anthropic-opus-5-5", "medium"],
  ["claude-sonnet-5-5", "openclaw/anthropic-sonnet-5-5", "high"],
  ["claude-haiku-5-5", "openclaw/anthropic-haiku-5-5", "medium"],
] as const)("retains the separate %s leaf and prepared default", (id, expectedProfile, level) => {
  const candidate = model(id);
  const prepared = prepare(candidate);
  expect(prepared.modelProfile.resolved.profileId).toBe(expectedProfile);
  expect(select(candidate, prepared)).toEqual({
    requestedLevel: level,
    level,
    supported: true,
    requestedProfileDefault: true,
  });
  expect(attempt(candidate, prepared)).toEqual({ initial: level, level });
});

it.each(["claude-cli", "amazon-bedrock", "google-vertex", "openrouter"])(
  "does not select the Anthropic 5.0 leaf for %s",
  (provider) => {
    const candidate = { ...model("claude-opus-5"), provider };
    const { resolved } = prepare(candidate).modelProfile;
    expect(resolved.profileId).toBe("openclaw/base");
    expect(resolved.diagnostics).toContainEqual({
      profileId,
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
    classes: [classId],
    runtime: "embedded",
    task: "decision",
  } as const;
  const decision = resolveBuiltInModelProfile(context);
  expect(decision.profileId).toBe("openclaw/base");
  expect(decision.diagnostics).toContainEqual({
    profileId,
    reason: `${profileId}:mismatch:task`,
  });
  expect(() => resolveBuiltInModelProfile(context, { agent: profileId })).toThrow(
    "Explicit profile does not apply",
  );
});

it("leaves native Claude outside the embedded leaf", () => {
  const candidate = model("claude-opus-5");
  const { resolved } = prepare(candidate, "claude-cli").modelProfile;
  expect(resolved.profileId).toBe("openclaw/base");
  expect(resolved.diagnostics).toContainEqual({
    profileId,
    reason: `${profileId}:mismatch:runtime`,
  });
  expectInapplicable(candidate, "mismatch:runtime", "claude-cli");
});
