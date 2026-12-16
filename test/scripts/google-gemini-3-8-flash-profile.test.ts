import { assert, beforeAll, expect, it, vi } from "vitest";
import { resolveProviderModelInput } from "../../src/agents/embedded-agent-runner/model.inline-provider.js";
import { resolveInitialThinkLevel } from "../../src/agents/embedded-agent-runner/run/runtime-resolution.js";
import { prepareCandidateModelProfile } from "../../src/agents/model-profile-selection.js";
import { prepareThinkingProfileFixture } from "../../src/agents/model-profile-thinking.test-support.js";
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

const profileId = "openclaw/google-gemini-3-8-flash";
const studio = "https://generativelanguage.googleapis.com/v1beta";
const vertex = "https://us-central1-aiplatform.googleapis.com";
const proxy = "https://proxy.example.test/v1beta";

async function loadFlash() {
  const cfg = applyModelDefaults({
    agents: { defaults: { models: { "google/gemini-3.8-flash": {} } } },
  });
  const alias = resolveModelRefWithConfiguredAliases({
    raw: "gemini-flash",
    defaultProvider: "google",
    cfg,
    manifestPlugins: [],
  });
  assert(alias?.alias === "gemini-flash");
  const { provider, model: modelId } = alias.ref;
  assert(provider === "google" && modelId === "gemini-3.8-flash");
  const providers = await registerProviderPlugins(await loadBundledProviderPlugin(provider));
  const google = requireRegisteredProvider(providers, provider);
  const result = await runProviderStaticCatalog({ provider: google, providerIds: [provider] });
  assert(result && "providers" in result);
  const catalog = result.providers.google;
  assert(catalog?.api === "google-generative-ai");
  const row = catalog.models.find(({ id }) => id === modelId);
  assert(row?.reasoning && row.thinkingLevelMap?.minimal === null);
  const model = {
    ...row,
    provider,
    api: catalog.api,
    baseUrl: catalog.baseUrl,
    input: resolveProviderModelInput(row),
  };
  const route = { provider, modelId };
  const candidate = { ...route, wireModelId: row.id, runtime: "openclaw" };
  const query = {
    ...alias.ref,
    cfg,
    agentRuntime: candidate.runtime,
    providerPolicySource: { providers: [{ provider: google }] },
    preparedModelProfile: prepareCandidateModelProfile(candidate),
  };
  return { google, model, route, candidate, query };
}

let flash: Awaited<ReturnType<typeof loadFlash>>;
beforeAll(async () => {
  flash = await loadFlash();
});

it("selects the exact embedded Google 3.8 Flash leaf through the gemini-flash alias", () => {
  const { candidate, query } = flash;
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
  for (const other of [
    { ...candidate, modelId: "gemini-3.8-flash-preview" },
    { ...candidate, provider: "google-vertex" },
    { ...candidate, provider: "google-gemini-cli" },
    { ...candidate, runtime: "google-gemini-cli" },
  ]) {
    const sibling = prepareCandidateModelProfile(other).modelProfile.resolved;
    expect(sibling.profileId).toBe("openclaw/base");
  }
});

it("declines stale or unsupported defaults and preserves catalog policy", () => {
  const { query, model, candidate } = flash;
  const preparedModelProfile = prepareThinkingProfileFixture({
    ...candidate,
    runtime: "embedded",
    level: "high",
  });
  expect(resolveThinkingSelection({ ...query, catalog: [model], preparedModelProfile })).toEqual({
    level: "medium",
    requestedLevel: "medium",
    supported: true,
  });
  for (const [change, level] of [
    [{ id: "proxy/alternate" }, "medium"],
    [{ params: { canonicalModelId: "other" } }, "medium"],
    [{ reasoning: false }, "off"],
    [{ reasoning: undefined }, "off"],
    [{ thinkingLevelMap: { medium: null } }, "adaptive"],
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

it.each([
  [studio, undefined, "google-interactions"],
  [studio, "google-generative-ai", "google-generative-ai"],
  [proxy, undefined, "google-generative-ai"],
  [vertex, "google-vertex", "google-vertex"],
] as const)("serializes Flash via %s with API override %s", async (baseUrl, api, expectedApi) => {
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
  expect(model).toMatchObject({ api: expectedApi, baseUrl, id: "gemini-3.8-flash" });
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
    expect(
      resolveInitialThinkLevel({
        ...route,
        config,
        requested,
        model,
        agentRuntime: query.agentRuntime,
        preparedModelProfile: query.preparedModelProfile,
      }),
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
      expect(body).toHaveProperty("model", "gemini-3.8-flash");
      expect(body).toHaveProperty("generation_config", {
        max_output_tokens: 64,
        thinking_level: expected === "off" ? "low" : expected,
        thinking_summaries: expected === "off" ? "none" : "auto",
      });
    } else {
      const path =
        baseUrl === vertex ? "/v1/projects/fixture/locations/us-central1/publishers/google" : "";
      expect(request.url).toBe(
        baseUrl + path + "/models/gemini-3.8-flash:streamGenerateContent?alt=sse",
      );
      expect(body).toHaveProperty("generationConfig", {
        maxOutputTokens: 64,
        thinkingConfig:
          expected === "off"
            ? { thinkingLevel: "LOW" }
            : { includeThoughts: true, thinkingLevel: expected.toUpperCase() },
      });
    }
  }
});
