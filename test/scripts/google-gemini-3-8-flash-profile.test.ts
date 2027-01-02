import { assert, beforeAll, expect, it, vi } from "vitest";
import { resolveProviderModelInput } from "../../src/agents/embedded-agent-runner/model.inline-provider.js";
import { resolveAttemptThinkLevel } from "../../src/agents/embedded-agent-runner/run/runtime-resolution.js";
import { prepareCandidateModelProfile } from "../../src/agents/model-profile-selection.js";
import {
  prepareThinkingAttemptFixture,
  prepareThinkingProfileFixture,
} from "../../src/agents/model-profile-thinking.test-support.js";
import { resolveModelRefWithConfiguredAliases } from "../../src/agents/model-selection-shared.js";
import { resolveThinkingSelection } from "../../src/agents/model-thinking-default.js";
import { applyModelDefaults } from "../../src/config/defaults.js";
import type { OpenClawConfig } from "../../src/config/types.openclaw.js";
import { runProviderStaticCatalog } from "../../src/plugins/provider-discovery.js";
import {
  registerProviderPlugins,
  requireRegisteredProvider,
} from "../../src/test-utils/plugin-registration.js";
import { loadBundledProviderPlugin } from "../helpers/media-generation/bundled-provider-builders.js";

const flashes = [
  {
    modelId: "gemini-3.5-flash",
    profileId: "openclaw/google-gemini-3-5-flash",
    alias: undefined,
    offLevel: "minimal",
  },
  {
    modelId: "gemini-3.8-flash",
    profileId: "openclaw/google-gemini-3-8-flash",
    alias: "gemini-flash",
    offLevel: "low",
  },
  {
    modelId: "gemini-3.7-flash",
    profileId: "openclaw/google-gemini-3-7-flash",
    alias: undefined,
    offLevel: "low",
  },
  {
    modelId: "gemini-3.6-flash",
    profileId: "openclaw/google-gemini-3-6-flash",
    alias: undefined,
    offLevel: "minimal",
  },
] as const;
const studio = "https://generativelanguage.googleapis.com/v1beta";
const vertex = "https://us-central1-aiplatform.googleapis.com";
const proxy = "https://proxy.example.test/v1beta";

async function loadGoogle() {
  const provider = "google";
  const providers = await registerProviderPlugins(await loadBundledProviderPlugin(provider));
  const google = requireRegisteredProvider(providers, provider);
  const result = await runProviderStaticCatalog({ provider: google, providerIds: [provider] });
  assert(result && "providers" in result);
  const catalog = result.providers.google;
  assert(catalog?.api === "google-generative-ai");
  return { google, models: catalog.models, api: catalog.api, baseUrl: catalog.baseUrl };
}

let googleCatalog: Awaited<ReturnType<typeof loadGoogle>>;
beforeAll(async () => {
  googleCatalog = await loadGoogle();
});

function prepareFlash({ modelId, alias, offLevel }: (typeof flashes)[number]) {
  const { google, models, api, baseUrl } = googleCatalog;
  const key = `google/${modelId}`;
  const cfg = applyModelDefaults({
    agents: { defaults: { models: { [key]: {} } } },
  });
  const selected = resolveModelRefWithConfiguredAliases({
    raw: alias ?? key,
    defaultProvider: "google",
    cfg,
    manifestPlugins: [],
  });
  assert(selected);
  expect(selected.alias).toBe(alias);
  const { provider } = selected.ref;
  assert(provider === "google" && selected.ref.model === modelId);
  const row = models.find(({ id }) => id === modelId);
  assert(row?.reasoning);
  expect(row.thinkingLevelMap?.minimal).toBe(offLevel === "minimal" ? undefined : null);
  const model = {
    ...row,
    provider,
    api,
    baseUrl,
    input: resolveProviderModelInput(row),
  };
  const route = { provider, modelId };
  const candidate = { ...route, wireModelId: row.id, runtime: "openclaw" };
  const query = {
    ...selected.ref,
    cfg,
    agentRuntime: candidate.runtime,
    providerPolicySource: { providers: [{ provider: google }] },
    preparedModelProfile: prepareCandidateModelProfile(candidate),
  };
  return { google, model, route, candidate, query };
}

it.each(flashes)("selects the exact embedded Google $modelId leaf", (flash) => {
  const { modelId, profileId } = flash;
  const { candidate, query } = prepareFlash(flash);
  const { resolved } = query.preparedModelProfile.modelProfile;
  expect(resolved.profileId).toBe(profileId);
  expect(resolved.selection.source).toBe("model");
  expect(resolved.ancestry.map((entry) => entry.profileId)).toEqual(["openclaw/base", profileId]);
  expect(resolved.common?.behavior?.chat?.defaults?.reasoning).toEqual({ level: "medium" });
  expect(resolved.origins["/behavior/chat/defaults/reasoning/level"]).toMatchObject({
    profileId,
    packIdentity: "openclaw/built-in",
    inherited: false,
  });

  const baseDefault: OpenClawConfig = {
    agents: { defaults: { modelProfile: "openclaw/base" } },
  };
  const naming = [
    [{ agents: { defaults: { modelProfile: profileId } } }, undefined, "defaults-explicit"],
    [
      { agents: { ...baseDefault.agents, entries: { fixture: { modelProfile: profileId } } } },
      "fixture",
      "agent-explicit",
    ],
    [
      { agents: { ...baseDefault.agents, entries: { fixture: { modelProfile: "auto" } } } },
      "fixture",
      "model",
    ],
  ] as const;
  for (const [config, agentId, source] of naming) {
    const selected = prepareCandidateModelProfile({ ...candidate, config, agentId });
    expect(selected.modelProfile.resolved).toMatchObject({ profileId, selection: { source } });
  }
  const named = { agents: { defaults: { modelProfile: profileId } } };
  const preview = {
    ...candidate,
    modelId: modelId + "-preview",
    wireModelId: modelId + "-preview",
  };
  expect(
    prepareCandidateModelProfile({ ...preview, config: named }).modelProfile.resolved.profileId,
  ).toBe(profileId);
  expect(() =>
    prepareCandidateModelProfile({
      ...candidate,
      provider: "google-vertex",
      config: named,
    }),
  ).toThrow("Explicit profile does not apply");
  const native = { ...candidate, runtime: "codex" };
  expect(
    prepareCandidateModelProfile({ ...native, config: named }).modelProfile.resolved,
  ).toMatchObject({
    profileId: "openclaw/base",
    diagnostics: expect.arrayContaining([{ profileId, reason: profileId + ":mismatch:runtime" }]),
  });
  expect(() =>
    prepareCandidateModelProfile({
      ...native,
      config: { agents: { entries: { fixture: { modelProfile: profileId } } } },
      agentId: "fixture",
    }),
  ).toThrow("Explicit profile does not apply");
  for (const other of [
    { ...candidate, runtime: "codex" },
    { ...candidate, modelId: "gemini-3.5-flash-lite", wireModelId: "gemini-3.5-flash-lite" },
    { ...candidate, modelId: `${modelId}-preview` },
    { ...candidate, modelId: "gemini-3.6-flash-001", wireModelId: "gemini-3.6-flash-001" },
    { ...candidate, provider: "google-vertex" },
    { ...candidate, provider: "google-gemini-cli" },
    { ...candidate, runtime: "google-gemini-cli" },
  ]) {
    const sibling = prepareCandidateModelProfile(other).modelProfile.resolved;
    expect(sibling.profileId).toBe("openclaw/base");
  }
});

it.each(flashes)("honors supported $modelId defaults and preserves fallbacks", (entry) => {
  const { query, model, candidate } = prepareFlash(entry);
  const preparedModelProfile = prepareThinkingProfileFixture({
    ...candidate,
    runtime: "embedded",
    level: "high",
  });
  const input = { ...query, catalog: [model], preparedModelProfile };
  expect(resolveThinkingSelection(input)).toEqual({
    level: "high",
    requestedLevel: "high",
    supported: true,
    requestedProfileDefault: true,
  });
  expect(
    resolveThinkingSelection({
      ...input,
      catalog: [{ ...model, thinkingLevelMap: { ...model.thinkingLevelMap, high: null } }],
    }),
  ).toEqual({
    level: "medium",
    requestedLevel: "medium",
    supported: true,
  });
  for (const [change, level] of [
    [{ id: "proxy/alternate" }, "medium"],
    [{ params: { canonicalModelId: "other" } }, "medium"],
    [{ reasoning: false }, "off"],
    [{ reasoning: undefined }, "off"],
    [{ thinkingLevelMap: { medium: null } }, "low"],
    [{ compat: { defaultThinkingLevel: "low", thinkingLevels: ["off", "low"] } }, "low"],
  ] as const) {
    const catalogResolver = () => ({ ...model, ...change });
    expect(resolveThinkingSelection({ ...query, catalogResolver })).toEqual({
      level,
      requestedLevel: level,
      supported: true,
    });
  }
});

const routes = [
  [studio, undefined, "google-interactions"],
  [studio, "google-generative-ai", "google-generative-ai"],
  [proxy, undefined, "google-generative-ai"],
  [vertex, "google-vertex", "google-vertex"],
] as const;
const requests = flashes.flatMap((entry) =>
  routes.map(([baseUrl, api, expectedApi]) => ({ entry, baseUrl, api, expectedApi })),
);

it.each(requests)("sends $entry.modelId via $baseUrl with $api", async (params) => {
  const { entry, baseUrl, api, expectedApi } = params;
  const { modelId } = entry;
  const flash = prepareFlash(entry);
  const { google, route, query } = flash;
  const cfg: OpenClawConfig = {
    ...query.cfg,
    models: { providers: { google: { baseUrl, api, models: [] } } },
  };
  const model = google.normalizeResolvedModel?.({
    ...route,
    model: { ...flash.model, baseUrl },
    config: cfg,
  });
  assert(model);
  expect(model).toMatchObject({ api: expectedApi, baseUrl, id: modelId });
  const streamFn = google.createStreamFn?.({ ...route, model });
  assert(streamFn);
  const interactions = expectedApi === "google-interactions";
  const sse = interactions
    ? 'data: {"event_type":"step.delta","delta":{"type":"text","text":"ok"}}\n\ndata: {"event_type":"interaction.completed"}\n\n'
    : 'data: {"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}]}\n\ndata: [DONE]\n\n';
  using fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    return new Response(sse, { headers: { "content-type": "text/event-stream" } });
  });
  for (const [requested, configured, expected] of [
    [undefined, undefined, "medium"],
    [undefined, "high", "high"],
    ["off", "high", "off"],
  ] as const) {
    const config = configured
      ? { ...cfg, agents: { defaults: { ...cfg.agents?.defaults, thinkingDefault: configured } } }
      : cfg;
    const input = { ...query, cfg: config, catalog: [model], level: requested };
    const baseline = { requestedLevel: expected, level: expected, supported: true };
    const unprepared = resolveThinkingSelection({ ...input, preparedModelProfile: undefined });
    expect(unprepared).toEqual(baseline);
    const selected = resolveThinkingSelection(input);
    expect(selected).toEqual({
      ...baseline,
      ...(expected === "medium" ? { requestedProfileDefault: true } : {}),
    });
    const thinkingLevel = selected.level;
    assert(thinkingLevel === expected);
    const initial = { ...route, config, requested, model, agentRuntime: query.agentRuntime };
    expect(resolveAttemptThinkLevel(prepareThinkingAttemptFixture(initial))).toBe(expected);
    expect(
      resolveAttemptThinkLevel(
        prepareThinkingAttemptFixture({
          ...initial,
          preparedModelProfile: query.preparedModelProfile,
        }),
      ),
    ).toBe(thinkingLevel);
    const wrapped = google.wrapStreamFn?.({ ...route, model, streamFn, thinkingLevel });
    assert(wrapped);
    const options = {
      apiKey: "synthetic-key",
      reasoning: thinkingLevel,
      maxTokens: 64,
      ...(baseUrl === vertex ? { project: "fixture", location: "us-central1" } : {}),
    };
    const stream = await wrapped(
      model,
      { messages: [{ role: "user", content: "Reply ok.", timestamp: 1 }] },
      options,
    );
    const result = await stream.result();
    expect(result.stopReason, result.errorMessage).toBe("stop");
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0]!;
    const request = new Request(url, init);
    fetch.mockClear();
    expect(request.headers.has("x-goog-api-key")).toBe(true);
    expect(request.headers.has("authorization")).toBe(false);
    const body: unknown = await request.json();
    if (interactions) {
      expect(request.url).toBe(studio + "/interactions?alt=sse");
      expect(body).toHaveProperty("model", modelId);
      expect(body).toHaveProperty("generation_config", {
        max_output_tokens: 64,
        thinking_level: expected === "off" ? entry.offLevel : expected,
        thinking_summaries: expected === "off" ? "none" : "auto",
      });
    } else {
      const path =
        baseUrl === vertex ? "/v1/projects/fixture/locations/us-central1/publishers/google" : "";
      expect(request.url).toBe(`${baseUrl}${path}/models/${modelId}:streamGenerateContent?alt=sse`);
      expect(body).toHaveProperty("generationConfig", {
        maxOutputTokens: 64,
        thinkingConfig:
          expected === "off"
            ? { thinkingLevel: entry.offLevel.toUpperCase() }
            : { includeThoughts: true, thinkingLevel: expected.toUpperCase() },
      });
    }
  }
});
