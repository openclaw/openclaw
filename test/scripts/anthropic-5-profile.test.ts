import fs from "node:fs";
import { createApiRegistry, createNodeLlmRuntime, type Context, type Model } from "@openclaw/ai";
import { registerBuiltInApiProviders } from "@openclaw/ai/providers";
import { parseAgentProfileV2Yaml } from "agentprofiles";
import { beforeAll, expect, it, vi } from "vitest";
import { resolveInitialThinkLevel } from "../../src/agents/embedded-agent-runner/run/runtime-resolution.js";
import { prepareCandidateModelProfile } from "../../src/agents/model-profile-selection.js";
import { prepareThinkingProfileFixture } from "../../src/agents/model-profile-thinking.test-support.js";
import type {
  PreparedCandidateModelProfile,
  ProviderModelProfilePolicy,
} from "../../src/agents/model-profile.types.js";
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
const profileId = "openclaw/anthropic-opus-sonnet-5";
const authored = parseAgentProfileV2Yaml(
  fs.readFileSync(
    new URL("../../extensions/anthropic/model-profiles/opus-sonnet-5.yml", import.meta.url),
    "utf8",
  ),
);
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

function prepare(candidate: Candidate, runtime = "openclaw") {
  return prepareCandidateModelProfile({
    provider: candidate.provider,
    modelId: candidate.id,
    wireModelId: candidate.id,
    modelParams: candidate.params,
    runtime,
    policy,
  });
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
  const candidate = model(id, canonical);
  const prepared = prepare(candidate);
  expect(prepared.catalogCanonicalModelId).toBe(canonical);
  const resolved = prepared.modelProfile.resolved;
  expect(resolved.profileId).toBe(profileId);
  expect(resolved.selection.source).toBe("class");
  expect(resolved.ancestry.map((entry) => entry.profileId)).toEqual(["openclaw/base", profileId]);
  expect(resolved.common?.behavior?.chat?.defaults?.reasoning).toEqual(
    authored.spec.common?.behavior?.chat?.defaults?.reasoning,
  );
  expect(resolved.origins["/behavior/chat/defaults/reasoning/level"]).toMatchObject({
    profileId,
    packIdentity: "openclaw/built-in",
    inherited: false,
  });
  const selected = select(candidate, prepared);
  expect(selected).toEqual({
    requestedLevel: "high",
    level: "high",
    supported: true,
    requestedProfileDefault: true,
  });
  const legacy = attempt(candidate, undefined);
  expect(legacy).toEqual({ initial: "high", level: "high" });
  const ordinary = attempt(candidate, prepared);
  expect(ordinary).toEqual(legacy);
  expectAdaptive(await request(candidate, ordinary.level), "high");

  const changed = alternate(candidate, canonical);
  expect(select(candidate, changed)).toEqual({
    requestedLevel: "low",
    level: "low",
    supported: true,
    requestedProfileDefault: true,
  });
  const lower = attempt(candidate, changed);
  expect(lower).toEqual({ initial: "low", level: "low" });
  expectAdaptive(await request(candidate, lower.level), "low");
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
  ["opus", "openclaw/anthropic-opus-5-5", "medium"],
  ["sonnet", "openclaw/anthropic-sonnet-5-5", "high"],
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
    expect(prepare({ ...model("claude-opus-5"), provider }).modelProfile.resolved.profileId).toBe(
      "openclaw/base",
    );
  },
);

it.each(["gpt-5.4/claude-opus-5", "studio:gpt-5.2/claude-sonnet-5-20261101"])(
  "keeps the shared GPT-5 profile for a routed name %s",
  (id) => {
    expect(prepare(model(id)).modelProfile.resolved.profileId).toBe("openclaw/gpt-5");
  },
);

it("leaves native Claude outside the embedded leaf", () => {
  expect(prepare(model("claude-opus-5"), "claude-cli").modelProfile.resolved.profileId).toBe(
    "openclaw/base",
  );
});
