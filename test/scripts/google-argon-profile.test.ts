import { withServer } from "openclaw/plugin-sdk/test-env";
import { assert, beforeAll, expect, it, vi } from "vitest";
import { resolveProviderModelInput } from "../../src/agents/embedded-agent-runner/model.inline-provider.js";
import { resolveAttemptThinkLevel } from "../../src/agents/embedded-agent-runner/run/runtime-resolution.js";
import { prepareCandidateModelProfile } from "../../src/agents/model-profile-selection.js";
import { prepareThinkingAttemptFixture } from "../../src/agents/model-profile-thinking.test-support.js";
import { resolveThinkingSelection } from "../../src/agents/model-thinking-default.js";
import type { OpenClawConfig } from "../../src/config/types.openclaw.js";
import { runProviderStaticCatalog } from "../../src/plugins/provider-discovery.js";
import {
  registerProviderPlugins,
  requireRegisteredProvider,
} from "../../src/test-utils/plugin-registration.js";
import { expectedThinking } from "../helpers/expected-thinking-selection.js";
import { loadBundledProviderPlugin } from "../helpers/media-generation/bundled-provider-builders.js";

const profileId = "openclaw/google-gemini-4-argon";
const argonModelId = "gemini-4-argon";
const studio = "https://generativelanguage.googleapis.com/v1beta";

async function loadArgon() {
  const providers = await registerProviderPlugins(await loadBundledProviderPlugin("google"));
  const google = requireRegisteredProvider(providers, "google");
  const result = await runProviderStaticCatalog({ provider: google });
  assert(result && "providers" in result);
  const catalog = result.providers.google;
  assert(catalog?.api === "google-generative-ai");
  const row = catalog.models.find(({ id }) => id === argonModelId);
  assert(row);
  const route = { provider: google.id, modelId: argonModelId };
  const model = {
    ...row,
    provider: google.id,
    api: catalog.api,
    baseUrl: catalog.baseUrl,
    input: resolveProviderModelInput(row),
  };
  const preparedModelProfile = prepareCandidateModelProfile({
    ...route,
    wireModelId: row.id,
    runtime: "openclaw",
  });
  const query = {
    provider: google.id,
    model: argonModelId,
    agentRuntime: "openclaw",
    providerPolicySource: { providers: [{ provider: google }] },
    preparedModelProfile,
  };
  return { google, route, model, query, vertex: result.providers["google-vertex"] };
}

let argon: Awaited<ReturnType<typeof loadArgon>>;
beforeAll(async () => {
  argon = await loadArgon();
});

it("binds only canonical embedded Google Argon", () => {
  const { resolved } = argon.query.preparedModelProfile.modelProfile;
  expect(resolved.profileId).toBe(profileId);
  expect(resolved.selection.source).toBe("model");
  expect(resolved.ancestry.map((entry) => entry.profileId)).toEqual(["openclaw/base", profileId]);
  expect(resolved.common?.behavior?.chat?.defaults?.reasoning).toEqual({ level: "medium" });
  expect(resolved.origins["/behavior/chat/defaults/reasoning/level"]).toMatchObject({
    profileId,
    packIdentity: "openclaw/built-in",
    inherited: false,
  });
  const candidate = { ...argon.route, wireModelId: argon.model.id, runtime: "openclaw" };
  for (const other of [
    { ...candidate, modelId: "gemini-4-argon-preview" },
    { ...candidate, provider: "google-vertex" },
    { ...candidate, provider: "google-gemini-cli" },
    { ...candidate, runtime: "google-gemini-cli" },
  ]) {
    const { resolved: sibling } = prepareCandidateModelProfile(other).modelProfile;
    expect(sibling.profileId).toBe("openclaw/base");
  }
});

it("routes the Google Gemini 4 shorthand to Carbon without the Argon profile", () => {
  const { google, route } = argon;
  const modelId = google.normalizeModelId?.({ provider: route.provider, modelId: "gemini-4" });
  assert(modelId === "gemini-4-carbon");
  const { resolved } = prepareCandidateModelProfile({
    provider: route.provider,
    modelId,
    wireModelId: modelId,
    runtime: "openclaw",
  }).modelProfile;
  expect(resolved.profileId).toBe("openclaw/base");
});

it("preserves Google's decline, stale candidate and catalog precedence paths", () => {
  const { query, route, model } = argon;
  const input = { ...query, cfg: {}, catalog: [model] };
  const medium = { requestedLevel: "medium", level: "medium", supported: true };
  expect(resolveThinkingSelection({ ...input, preparedModelProfile: undefined })).toEqual(medium);
  const cfg: OpenClawConfig = {
    agents: { defaults: { modelProfile: "openclaw/google-gemini-4-high" } },
  };
  const withHighProfile = {
    ...input,
    cfg,
    preparedModelProfile: prepareCandidateModelProfile({
      ...route,
      config: cfg,
      wireModelId: model.id,
      runtime: "openclaw",
    }),
  };
  expect(resolveThinkingSelection(withHighProfile)).toEqual({
    ...expectedThinking("high", "high", true),
    requestedProfileDefault: true,
  });
  expect(
    resolveThinkingSelection({
      ...withHighProfile,
      catalog: [{ ...model, thinkingLevelMap: { ...model.thinkingLevelMap, high: null } }],
    }),
  ).toEqual(medium);
  for (const [change, level] of [
    [{ id: "proxy/other-argon" }, "medium"],
    [{ params: { canonicalModelId: "other-model" } }, "medium"],
    [{ reasoning: false }, "off"],
    [{ reasoning: undefined }, "off"],
    [{ thinkingLevelMap: { medium: null } }, "low"],
    [{ compat: { defaultThinkingLevel: "low", thinkingLevels: ["off", "low"] } }, "low"],
  ] as const) {
    const catalogResolver = () => ({ ...model, ...change });
    expect(resolveThinkingSelection({ ...input, catalogResolver })).toEqual(
      expectedThinking(level, level, true),
    );
  }
});

it.each(["google-interactions", "google-generative-ai"] as const)(
  "serializes the selected Argon default and explicit controls through %s",
  async (api) => {
    const { google, model, route, query } = argon;
    const interactions = api === "google-interactions";
    const cfg: OpenClawConfig = interactions
      ? {}
      : { models: { providers: { google: { api, baseUrl: studio, models: [] } } } };
    const normalized = google.normalizeResolvedModel?.({ ...route, model, config: cfg });
    assert(normalized);
    expect(normalized).toMatchObject({ api, baseUrl: studio, id: "gemini-4-argon" });
    const streamFn = google.createStreamFn?.({ ...route, model: normalized });
    assert(streamFn);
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
        ? { ...cfg, agents: { defaults: { thinkingDefault: configured } } }
        : cfg;
      const selected = resolveThinkingSelection({
        ...query,
        cfg: config,
        catalog: [normalized],
        level: requested,
      });
      expect(selected).toEqual({
        level: expected,
        requestedLevel: expected,
        supported: true,
        ...(expected === "medium" ? { requestedProfileDefault: true } : {}),
      });
      const thinkingLevel = selected.level;
      assert(thinkingLevel === expected);
      expect(
        resolveAttemptThinkLevel(
          prepareThinkingAttemptFixture({
            ...route,
            config,
            requested,
            model: normalized,
            agentRuntime: query.agentRuntime,
            preparedModelProfile: query.preparedModelProfile,
          }),
        ),
      ).toBe(thinkingLevel);
      const wrapped = google.wrapStreamFn?.({
        ...route,
        model: normalized,
        streamFn,
        thinkingLevel,
      });
      assert(wrapped);
      const stream = await wrapped(
        normalized,
        { messages: [{ role: "user", content: "Reply ok.", timestamp: 1 }] },
        { apiKey: "synthetic-key", reasoning: thinkingLevel },
      );
      const result = await stream.result();
      expect(result.stopReason, result.errorMessage).toBe("stop");
      expect(fetch).toHaveBeenCalledTimes(1);
      const [url, init] = fetch.mock.calls[0]!;
      const request = new Request(url, init);
      fetch.mockClear();
      const endpoint = interactions
        ? "/interactions?alt=sse"
        : "/models/gemini-4-argon:streamGenerateContent?alt=sse";
      expect(request.url).toBe(studio + endpoint);
      expect(request.headers.has("x-goog-api-key")).toBe(true);
      expect(request.headers.has("authorization")).toBe(false);
      const body: unknown = await request.json();
      if (interactions) {
        expect(body).toHaveProperty("model", "gemini-4-argon");
        expect(body).toHaveProperty("generation_config", {
          thinking_level: expected === "off" ? "low" : expected,
          thinking_summaries: expected === "off" ? "none" : "auto",
        });
      } else {
        expect(body).toHaveProperty(
          "generationConfig.thinkingConfig",
          expected === "off"
            ? { thinkingLevel: "LOW" }
            : { includeThoughts: true, thinkingLevel: expected.toUpperCase() },
        );
      }
    }
  },
);

it.each([
  ["gemini-4", "gemini-4-carbon"],
  [argonModelId, argonModelId],
])("does not reuse the Google Argon profile on Vertex for %s", async (inputId, expectedId) => {
  const { google, query, vertex } = argon;
  const provider = "google-vertex";
  const modelId = google.normalizeModelId?.({ provider, modelId: inputId });
  assert(modelId === expectedId && vertex?.api === "google-vertex");
  const row = vertex.models.find(({ id }) => id === modelId);
  assert(row?.reasoning);
  const route = { provider, modelId };
  const current = prepareCandidateModelProfile({
    ...route,
    wireModelId: row.id,
    runtime: "openclaw",
    previous: query.preparedModelProfile,
  });
  expect(current.modelProfile.resolved.profileId).toBe("openclaw/base");
  const requests: Array<{ path: string | undefined; body: string }> = [];
  await withServer(
    (req, res) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => {
        body += chunk;
      });
      req.on("end", () => {
        requests.push({ path: req.url, body });
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          'data: {"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}]}\n\ndata: [DONE]\n\n',
        );
      });
    },
    async (baseUrl) => {
      const model = {
        ...row,
        provider,
        baseUrl,
        api: "google-vertex" as const,
        input: resolveProviderModelInput(row),
      };
      // Keep the original Google preparation here to exercise candidate rejection.
      const input = { ...query, provider, model: modelId, cfg: {} };
      expect(resolveThinkingSelection({ ...input, catalog: [model] })).toStrictEqual(
        expectedThinking("medium", "medium", true),
      );
      const listed = {
        ...model,
        compat: { ...model.compat, defaultThinkingLevel: "low" as const },
      };
      const selected = resolveThinkingSelection({ ...input, catalog: [listed] });
      expect(selected).toStrictEqual({ requestedLevel: "low", level: "low", supported: true });
      const thinkingLevel = selected.level;
      assert(thinkingLevel === "low");
      const streamFn = google.createStreamFn?.({ ...route, model: listed });
      assert(streamFn);
      const wrapped = google.wrapStreamFn?.({ ...route, model: listed, streamFn, thinkingLevel });
      assert(wrapped);
      const options = {
        apiKey: "synthetic-key",
        reasoning: thinkingLevel,
        project: "fixture",
        location: "us-central1",
      } as const;
      const stream = await wrapped(
        listed,
        {
          messages: [{ role: "user", content: "Reply ok.", timestamp: 1 }],
        },
        options,
      );
      const result = await stream.result();
      expect(result.stopReason, result.errorMessage).toBe("stop");
    },
  );
  expect(requests).toHaveLength(1);
  expect(requests[0]?.path).toBe(
    `/v1/projects/fixture/locations/us-central1/publishers/google/models/${expectedId}:streamGenerateContent?alt=sse`,
  );
  expect(JSON.parse(requests[0]!.body)).toHaveProperty("generationConfig.thinkingConfig", {
    includeThoughts: true,
    thinkingLevel: "LOW",
  });
});
