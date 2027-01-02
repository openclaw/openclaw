import { assert, beforeEach, expect, it, vi, type MockedFunction } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { withProviderCatalogDiscoveryBudget } from "../plugins/provider-catalog-expiry.js";
import { projectUpstreamProviderCatalogModel as projectUpstream } from "./provider-catalog-live-normalize.internal.js";
import {
  clearLiveCatalogCacheForTests,
  createUpstreamProviderCatalog,
  getCachedUpstreamProviderCatalog,
  type LiveModelCatalogFetchGuard,
  type UpstreamProviderCatalog,
  type UpstreamProviderCatalogModel,
} from "./provider-catalog-live-runtime.js";
import { getCachedLiveCatalogValue } from "./provider-catalog-shared.js";
import {
  listProviderCatalogSnapshotEntries,
  projectProviderCatalogSnapshotRows,
  toProjectedCatalogRuntimeModel,
} from "./provider-catalog-snapshot.internal.js";

const endpoint = "https://models.opencode.ai/api.json";
async function loadProvider(fetchGuard: LiveModelCatalogFetchGuard, providerId = "opencode") {
  return getCachedUpstreamProviderCatalog({ endpoint, providerId, fetchGuard });
}
function makeProvider(
  id = "opencode",
  api = "https://opencode.ai/zen/v1",
  npm?: string,
): UpstreamProviderCatalog {
  return { id, api, npm, models: {} };
}
function project(
  model: UpstreamProviderCatalogModel,
  provider = makeProvider(),
  defaultBaseUrl?: string,
) {
  return projectUpstream({ providerId: provider.id, provider, model, defaultBaseUrl });
}

function buildFetchGuard(body: unknown) {
  const release = vi.fn(async () => undefined);
  const fetchGuard: MockedFunction<LiveModelCatalogFetchGuard> = vi.fn(async () => ({
    response: new Response(JSON.stringify(body)),
    finalUrl: endpoint,
    release,
  }));
  return { fetchGuard, release };
}

async function fetchedModel(
  model: UpstreamProviderCatalogModel,
  metadata = makeProvider("opencode", "https://opencode.ai/zen/v1", "@ai-sdk/openai-compatible"),
) {
  assert(model);
  const { fetchGuard } = buildFetchGuard({
    [metadata.id]: { ...metadata, models: { [model.id]: model } },
  });
  const provider = await loadProvider(fetchGuard, metadata.id);
  assert(provider, "expected upstream provider");
  const upstreamModel = provider.models[model.id];
  assert(upstreamModel, "expected upstream provider model");
  return project(upstreamModel, provider);
}

beforeEach(() => clearLiveCatalogCacheForTests());

it("retains a negative chat capability for models.dev-shaped audio output metadata", async () => {
  const model = await fetchedModel({
    id: "voice-v2",
    modalities: { input: ["text"], output: ["audio"] },
    limit: { context: 8192, output: 4096 },
  });
  expect(model).toMatchObject({ inference: { chat: false } });
  assert(model);
  const snapshot = new Map([[model.id, { model }]]);
  expect(listProviderCatalogSnapshotEntries(snapshot)[0]?.inference?.chat).toBe(false);
  expect(projectProviderCatalogSnapshotRows([{ id: model.id }], snapshot)[0]?.inference?.chat).toBe(
    false,
  );
  const chat = project({
    id: "chat",
    modalities: { output: ["text"] },
    limit: { context: 8192, output: 4096 },
  });
  assert(chat);
  expect(
    projectProviderCatalogSnapshotRows(
      [{ id: chat.id, modalities: { output: ["audio"] } }],
      new Map([[chat.id, { model: chat }]]),
    )[0]?.inference?.chat,
  ).toBe(false);
});

it("lazily shares one anonymous upstream metadata download across provider ids", async () => {
  const { fetchGuard, release } = buildFetchGuard({
    opencode: { id: "opencode", api: "https://opencode.ai/zen/v1", models: {} },
    "opencode-go": { id: "opencode-go", api: "https://opencode.ai/zen/go/v1", models: {} },
  });

  expect(fetchGuard).not.toHaveBeenCalled();
  const providers = await Promise.all(
    ["missing", "opencode", "opencode-go"].map((id) => loadProvider(fetchGuard, id)),
  );

  const ids = providers.map((provider) => provider?.id);
  expect(ids).toEqual([undefined, "opencode", "opencode-go"]);
  expect(fetchGuard).toHaveBeenCalledTimes(1);
  expect(fetchGuard.mock.calls[0]?.[0]).toMatchObject({
    url: endpoint,
    requireHttps: true,
    auditContext: "upstream-provider-catalog-discovery",
  });
  expect(fetchGuard.mock.calls[0]?.[0].timeoutMs).toBeGreaterThan(0);
  expect(fetchGuard.mock.calls[0]?.[0].timeoutMs).toBeLessThanOrEqual(15_000);
  expect(new Headers(fetchGuard.mock.calls[0]?.[0].init?.headers).get("authorization")).toBeNull();
  expect(release).toHaveBeenCalledTimes(1);
});

it.each([4, 8])(
  "bounds a %i MiB shared feed with its separate eight-megabyte ceiling",
  async (size) => {
    const { fetchGuard, release } = buildFetchGuard({
      padding: "x".repeat(size * 1024 * 1024),
      opencode: { id: "opencode", models: {} },
    });
    const loaded = loadProvider(fetchGuard);
    if (size === 4) {
      await expect(loaded).resolves.toMatchObject({ id: "opencode" });
    } else {
      await expect(loaded).rejects.toThrow("Live model catalog response exceeded 8388608 bytes");
    }
    expect(release).toHaveBeenCalledTimes(1);
  },
);

it("projects pricing, reasoning, tools, and modalities from object tiers JSON", async () => {
  const model = await fetchedModel(
    {
      id: "frontier-model",
      name: "Frontier Model",
      parameterCount: 4_000_000_000,
      reasoning: true,
      tool_call: true,
      reasoning_options: [{ type: "effort", values: ["low", "high", "high", false] }],
      modalities: { input: ["text", "image", "video"], output: ["text"] },
      provider: { npm: "@ai-sdk/openai" },
      limit: { context: 1_000_000, input: 900_000, output: 128_000 },
      cost: { input: 2, output: 6, cache_read: 0.5, cache_write: 1, tiers: {} },
    },
    makeProvider("opencode-go", "https://opencode.ai/zen/go/v1", "@ai-sdk/openai-compatible"),
  );

  expect(model).toEqual({
    id: "frontier-model",
    name: "Frontier Model",
    inference: { chat: true, audioInput: false },
    parameterCount: 4_000_000_000,
    provider: "opencode-go",
    api: "openai-responses",
    baseUrl: "https://opencode.ai/zen/go/v1",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 1_000_000,
    contextTokens: 900_000,
    maxTokens: 128_000,
    thinkingLevelMap: { off: null },
    cost: { input: 2, output: 6, cacheRead: 0.5, cacheWrite: 1 },
    compat: {
      supportsUsageInStreaming: true,
      maxTokensField: "max_tokens",
      supportsTools: true,
      supportsReasoningEffort: true,
      supportedReasoningEfforts: ["low", "high"],
    },
  });
  assert(model, "expected projected upstream model");
  const snapshot = new Map([[model.id, { model }]]);
  expect(listProviderCatalogSnapshotEntries(snapshot)[0]?.parameterCount).toBe(4_000_000_000);
});

it.each([
  { name: "empty", options: [], efforts: [] },
  {
    name: "native null effort",
    options: [{ type: "effort", values: [null, "high", null, "VendorExact"] }],
    efforts: ["none", "high", "VendorExact"],
  },
])("preserves $name upstream reasoning controls", ({ options, efforts }) => {
  for (const npm of ["@ai-sdk/openai-compatible", "@ai-sdk/openai"]) {
    const provider = makeProvider("fixture-provider", "https://models.example.test/v1", npm);
    const model = project(
      {
        id: "reasoning-fixture",
        modalities: { output: ["text"] },
        reasoning: true,
        limit: { context: 128_000, output: 8192 },
        reasoning_options: options,
      },
      provider,
    );

    expect(model).toMatchObject({
      reasoning: true,
      compat: {
        supportsReasoningEffort: efforts.length > 0,
        supportedReasoningEfforts: efforts,
      },
    });
    expect(model).not.toHaveProperty("thinkingLevelMap");
  }
});

it.each([
  ["@ai-sdk/anthropic", "anthropic-messages", "https://opencode.ai/zen"],
  ["constructor", undefined, undefined],
] as const)(
  "projects only supported upstream %s transport from JSON",
  async (npm, api, baseUrl) => {
    const model = await fetchedModel({
      id: "opaque-preview-id",
      modalities: { output: ["text"] },
      name: "Opaque Preview",
      provider: { npm },
      limit: { context: 128_000, output: 8192 },
    });

    if (api === undefined) {
      expect(model).toBeUndefined();
    } else {
      expect(model).toMatchObject({ api, baseUrl });
    }
  },
);

it("rejects upstream metadata that would redirect authenticated inference to another origin", () => {
  const provider = makeProvider();
  const model = {
    id: "opaque-preview-id",
    modalities: { output: ["text"] },
    name: "Opaque Preview",
    limit: { context: 128_000, output: 8192 },
  };

  expect(
    project({ ...model, provider: { api: "https://attacker.example/v1" } }, provider),
  ).toBeUndefined();
  expect(
    project(
      model,
      { ...provider, api: "https://attacker.example/v1" },
      "https://opencode.ai/zen/v1",
    ),
  ).toBeUndefined();
});

it.each([
  { configured: undefined, explicit: undefined, parent: null, cap: 15_000 },
  { configured: 0, explicit: undefined, parent: null, cap: 15_000 },
  { configured: 30_000, explicit: undefined, parent: null, cap: 30_000 },
  { configured: 700, explicit: undefined, parent: 180_000, cap: 700 },
  { configured: 30_000, explicit: undefined, parent: 2_000, cap: 1_500 },
  { configured: 700, explicit: 40_000, parent: null, cap: 40_000 },
  { configured: 700, explicit: 0, parent: null, cap: 0 },
  { configured: 700, explicit: 0, parent: 2_000, cap: 1_500 },
])(
  "uses the metadata budget $configured, explicit $explicit, parent $parent",
  async ({ configured, explicit, parent, cap }) => {
    const { fetchGuard } = buildFetchGuard({ opencode: makeProvider() });
    vi.useFakeTimers();
    try {
      await withProviderCatalogDiscoveryBudget(parent, () => {
        vi.advanceTimersByTime(500);
        return getCachedUpstreamProviderCatalog({
          endpoint,
          providerId: "opencode",
          timeoutMs: explicit,
          config: {
            timeouts:
              configured === undefined
                ? {}
                : { "plugin-sdk.provider-catalog-live-acquisition-internal": configured },
          },
          fetchGuard,
        });
      });
      expect(fetchGuard.mock.calls[0]?.[0].timeoutMs).toBe(cap);
    } finally {
      vi.useRealTimers();
    }
  },
);

const modelsEndpoint = "https://provider.example.test/v1/models";

function fixtureCatalog(create = createUpstreamProviderCatalog) {
  return create({
    providerId: "opencode",
    seed: new Map(),
    providerConfig: { api: "openai-completions", baseUrl: "https://provider.example.test/v1" },
    metadataEndpoint: endpoint,
    modelsEndpoint,
    anthropicBaseUrl: "https://provider.example.test/anthropic",
    timeoutMs: (config) => config?.timeouts?.["plugin.example.model-list"] ?? 5_000,
    ttlMs: 60_000,
    auditContext: "fixture-catalog",
    starterModelAuditContext: "fixture-starter",
    isStaticEntryActive: () => true,
  });
}

it.each([true, false])(
  "separates a nearly spent parent from a fresh metadata request (fresh first: %s)",
  async (freshFirst) => {
    vi.useFakeTimers();
    const held = createDeferred();
    const fetchGuard = vi.fn<LiveModelCatalogFetchGuard>(async ({ timeoutMs }) => {
      await held.promise;
      if (timeoutMs === 100) {
        throw new Error("parent expired");
      }
      return {
        response: Response.json({ opencode: makeProvider() }),
        finalUrl: endpoint,
        release: async () => {},
      };
    });
    const read = () =>
      getCachedUpstreamProviderCatalog({
        endpoint,
        providerId: "opencode",
        config: { timeouts: { "plugin-sdk.provider-catalog-live-acquisition-internal": 2_000 } },
        fetchGuard,
      });
    try {
      const start = createDeferred();
      const spent = withProviderCatalogDiscoveryBudget(2_000, async () => {
        await start.promise;
        const short = read();
        const sibling = read();
        return [short, sibling] as const;
      });
      vi.advanceTimersByTime(1_900);
      const early = freshFirst ? read() : undefined;
      start.resolve();
      const [short, sibling] = await spent;
      const fresh = early ?? read();
      const results = Promise.allSettled([short, sibling, fresh]);
      held.resolve();
      expect((await results).map((row) => row.status)).toEqual([
        "rejected",
        "rejected",
        "fulfilled",
      ]);
      expect(fetchGuard.mock.calls.map(([request]) => request.timeoutMs)).toEqual(
        freshFirst ? [2_000, 100] : [100, 2_000],
      );
    } finally {
      held.resolve();
      vi.useRealTimers();
    }
  },
);

const snapshotFeed = (id: string) => ({
  opencode: {
    id: "opencode",
    models: { [id]: { id, limit: { context: 8192, output: 1024 } } },
  },
});

it("keeps legacy raw feeds separate from ordered metadata", async () => {
  const readLegacy = () =>
    getCachedLiveCatalogValue({
      keyParts: ["upstream-provider-catalog", endpoint],
      load: async () => snapshotFeed("legacy"),
    });
  const legacy = await readLegacy();
  const { fetchGuard } = buildFetchGuard(snapshotFeed("current"));
  const catalog = fixtureCatalog();
  await catalog.refreshMetadata({ fetchGuard });
  expect([...catalog.getSnapshot().keys()]).toEqual(["current"]);
  expect(await readLegacy()).toBe(legacy);
});

it("refreshes an expired feed warmed by a different SDK copy", async ({ onTestFinished }) => {
  vi.resetModules();
  const other = await import("./provider-catalog-live-runtime.js");
  const catalog = fixtureCatalog(other.createUpstreamProviderCatalog);
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const warm = buildFetchGuard(snapshotFeed("first"));
  const fresh = buildFetchGuard(snapshotFeed("second"));
  const request = { endpoint, providerId: "opencode", fetchGuard: warm.fetchGuard };
  await getCachedUpstreamProviderCatalog({ ...request, ttlMs: 0 });
  await getCachedUpstreamProviderCatalog({ ...request, ttlMs: 1_000 });
  await catalog.refreshMetadata({ fetchGuard: fresh.fetchGuard });
  expect(fresh.fetchGuard).not.toHaveBeenCalled();
  expect([...catalog.getSnapshot().keys()]).toEqual(["first"]);
  vi.advanceTimersByTime(1_001);
  await catalog.refreshMetadata({ fetchGuard: fresh.fetchGuard });
  expect(fresh.fetchGuard).toHaveBeenCalledOnce();
  expect([...catalog.getSnapshot().keys()]).toEqual(["second"]);
});

it.each(["success", "failure", "missing"] as const)(
  "publishes the newest usable metadata when the second request ends in %s",
  async (outcome) => {
    const held = createDeferred();
    const catalog = fixtureCatalog();
    const read = (timeout: number, fetchGuard: LiveModelCatalogFetchGuard) =>
      catalog.refreshMetadata({
        config: { timeouts: { "plugin-sdk.provider-catalog-live-acquisition-internal": timeout } },
        fetchGuard,
      });
    const fetchOlder = vi.fn<LiveModelCatalogFetchGuard>(async () => {
      await held.promise;
      return {
        response: Response.json(snapshotFeed("first")),
        finalUrl: endpoint,
        release: async () => {},
      };
    });
    const older = read(30_000, fetchOlder);
    const newer = read(1_000, async () => {
      if (outcome === "failure") {
        throw new Error("newer failed");
      }
      return {
        response: Response.json(outcome === "missing" ? {} : snapshotFeed("second")),
        finalUrl: endpoint,
        release: async () => {},
      };
    });
    const joined = read(30_000, fetchOlder);
    try {
      if (outcome === "failure") {
        await expect(newer).rejects.toThrow("newer failed");
      } else if (outcome === "missing") {
        expect(await newer).toBeUndefined();
      } else {
        expect((await newer)?.has("second")).toBe(true);
      }
    } finally {
      held.resolve();
    }
    await Promise.all([older, joined]);
    expect(fetchOlder).toHaveBeenCalledOnce();
    expect([...catalog.getSnapshot().keys()]).toEqual([outcome === "success" ? "second" : "first"]);
  },
);

it("resolves metadata and model-list deadlines from the current catalog request", async ({
  onTestFinished,
}) => {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const fetchGuard = vi.fn<LiveModelCatalogFetchGuard>(async ({ url }) => ({
    response: Response.json(
      url === endpoint ? { opencode: makeProvider() } : { data: [{ id: "chat" }] },
    ),
    finalUrl: url,
    release: async () => {},
  }));
  const catalog = fixtureCatalog();
  await catalog.buildLiveProvider({
    apiKey: "fixture-key",
    fetchGuard,
    config: {
      timeouts: {
        "plugin-sdk.provider-catalog-live-acquisition-internal": 25_000,
        "plugin.example.model-list": 800,
      },
    },
  });
  await expect(
    catalog.resolveStarterModel({
      apiKey: "fixture-key",
      preferredModelRef: "opencode/chat",
      fetchGuard,
      config: { timeouts: { "plugin.example.model-list": 17_000 } },
    }),
  ).resolves.toBe("opencode/chat");
  expect(fetchGuard.mock.calls.map(([{ url, timeoutMs }]) => [url, timeoutMs])).toEqual([
    [endpoint, 25_000],
    [modelsEndpoint, 800],
    [modelsEndpoint, 17_000],
  ]);
});

it("isolates pending metadata budgets and cancels only the departing caller", async () => {
  const pending = createDeferred();
  const fetchGuard = vi.fn<LiveModelCatalogFetchGuard>(async () => {
    await pending.promise;
    return {
      response: Response.json({ opencode: makeProvider() }),
      finalUrl: endpoint,
      release: async () => undefined,
    };
  });
  const read = (timeout: number, signal?: AbortSignal) =>
    getCachedUpstreamProviderCatalog({
      endpoint,
      providerId: "opencode",
      config: { timeouts: { "plugin-sdk.provider-catalog-live-acquisition-internal": timeout } },
      fetchGuard,
      signal,
    });
  const controller = new AbortController();
  const first = read(30_000, controller.signal);
  const shared = read(30_000);
  const shorter = read(1_000);
  const reason = new Error("cancelled");
  controller.abort(reason);
  try {
    await expect(first).rejects.toBe(reason);
    expect(fetchGuard).toHaveBeenCalledTimes(2);
  } finally {
    pending.resolve();
  }
  expect(await shared).toMatchObject({ id: "opencode" });
  expect(await shorter).toMatchObject({ id: "opencode" });
});

it.each([
  [undefined, 180_000],
  [2_000, 2_000],
  [0, 180_000],
])("caps a shared feed by its acquisition and explicit cap %s", async (timeoutMs, cap) => {
  const { fetchGuard } = buildFetchGuard({ opencode: makeProvider() });
  await withProviderCatalogDiscoveryBudget(180_000, () =>
    getCachedUpstreamProviderCatalog({ endpoint, providerId: "opencode", timeoutMs, fetchGuard }),
  );
  const admitted = fetchGuard.mock.calls[0]?.[0].timeoutMs;
  expect(admitted).toBeGreaterThan(cap - 1_000);
  expect(admitted).toBeLessThanOrEqual(cap);
});

it("preserves a standalone feed's zero timer without sharing a finite pending load", async () => {
  const unscoped = createDeferred<Awaited<ReturnType<LiveModelCatalogFetchGuard>>>();
  const finite = createDeferred<Awaited<ReturnType<LiveModelCatalogFetchGuard>>>();
  const fetchGuard = vi
    .fn<LiveModelCatalogFetchGuard>()
    .mockImplementationOnce(() => unscoped.promise)
    .mockImplementationOnce(() => finite.promise);
  const read = (timeoutMs: number) =>
    getCachedUpstreamProviderCatalog({
      endpoint,
      providerId: "opencode",
      timeoutMs,
      fetchGuard,
    });
  const noTimer = read(0);
  const bounded = read(5_000);
  try {
    expect(fetchGuard).toHaveBeenCalledTimes(2);
    expect(fetchGuard.mock.calls[0]?.[0].timeoutMs).toBe(0);
    expect(fetchGuard.mock.calls[1]?.[0].timeoutMs).toBeGreaterThan(0);
    expect(fetchGuard.mock.calls[1]?.[0].timeoutMs).toBeLessThanOrEqual(5_000);
  } finally {
    const response = () => ({
      response: new Response(JSON.stringify({ opencode: makeProvider() })),
      finalUrl: endpoint,
      release: async () => undefined,
    });
    unscoped.resolve(response());
    finite.resolve(response());
  }
  expect(await noTimer).toMatchObject({ id: "opencode" });
  expect(await bounded).toMatchObject({ id: "opencode" });
});

it("preserves upstream audio input only on audio-compatible transports", () => {
  const compatible = project(
    {
      id: "omni-model",
      modalities: { input: ["text", "image", "audio"], output: ["text"] },
      limit: { context: 65536, output: 8192 },
    },
    makeProvider("opencode", "https://opencode.ai/zen/v1", "@ai-sdk/openai-compatible"),
  );
  expect(compatible?.input).toEqual(["text", "image", "audio"]);

  const anthropic = project(
    {
      id: "claude-model",
      modalities: { input: ["text", "image", "audio"], output: ["text"] },
      limit: { context: 65536, output: 8192 },
    },
    makeProvider("opencode", "https://opencode.ai/zen/v1", "@ai-sdk/anthropic"),
  );
  expect(anthropic?.input).toEqual(["text", "image"]);

  const deniedUpstream = project(
    {
      id: "denied-upstream",
      modalities: { input: ["text", "image", "audio"], output: ["text"] },
      capabilities: { audio_input: { supported: false } },
      limit: { context: 65536, output: 8192 },
    },
    makeProvider("opencode", "https://opencode.ai/zen/v1", "@ai-sdk/openai-compatible"),
  );
  expect(deniedUpstream?.input).toEqual(["text", "image"]);
});

it("reconciles live audio additions and denials on known snapshot rows without attaching public metadata as endpoint-input", async () => {
  const { resolveAttemptProviderInput } = await import("../agents/model-input.js");
  const endpointInputSymbol = Symbol.for("openclaw.internal.endpoint-input.v1");
  const seededText = project(
    {
      id: "known-text",
      modalities: { input: ["text", "image"], output: ["text"] },
      limit: { context: 65536, output: 8192 },
    },
    makeProvider("opencode", "https://opencode.ai/zen/v1", "@ai-sdk/openai-compatible"),
  );
  const seededAudio = project(
    {
      id: "known-audio",
      modalities: { input: ["text", "image", "audio"], output: ["text"] },
      limit: { context: 65536, output: 8192 },
    },
    makeProvider("opencode", "https://opencode.ai/zen/v1", "@ai-sdk/openai-compatible"),
  );
  const seededAnthropic = project(
    {
      id: "known-claude",
      modalities: { input: ["text", "image"], output: ["text"] },
      limit: { context: 65536, output: 8192 },
    },
    makeProvider("opencode", "https://opencode.ai/zen/v1", "@ai-sdk/anthropic"),
  );
  assert(seededText && seededAudio && seededAnthropic);
  const snapshot = new Map([
    [seededText.id, { model: seededText }],
    [seededAudio.id, { model: seededAudio }],
    [seededAnthropic.id, { model: seededAnthropic }],
  ]);

  const reconciled = projectProviderCatalogSnapshotRows(
    [
      { id: seededText.id, input_modalities: ["text", "image", "audio"] },
      {
        id: seededAudio.id,
        input_modalities: ["text", "image", "audio"],
        capabilities: { audio_input: { supported: false } },
      },
      { id: seededAnthropic.id, input_modalities: ["text", "image", "audio"] },
    ],
    snapshot,
  );
  const byId = new Map(reconciled.map((model) => [model.id, model]));
  expect(byId.get(seededText.id)?.input).toEqual(["text", "image", "audio"]);
  expect(byId.get(seededAudio.id)?.input).toEqual(["text", "image"]);
  expect(byId.get(seededAnthropic.id)?.input).toEqual(["text", "image"]);

  const runtimeFromPublicAudio = toProjectedCatalogRuntimeModel(seededAudio);
  assert(runtimeFromPublicAudio);
  expect(runtimeFromPublicAudio.input).toEqual(["text", "image"]);
  expect(Reflect.get(runtimeFromPublicAudio, endpointInputSymbol)).toBeUndefined();

  const deniedAdmitted = byId.get(seededAudio.id);
  assert(deniedAdmitted);
  expect(
    resolveAttemptProviderInput(runtimeFromPublicAudio, undefined, {
      entries: [deniedAdmitted],
      routeVariants: [deniedAdmitted],
    }),
  ).toBeUndefined();

  const runtimeFromTextSeed = toProjectedCatalogRuntimeModel(seededText);
  assert(runtimeFromTextSeed);
  const grantedAdmitted = byId.get(seededText.id);
  assert(grantedAdmitted);
  expect(
    resolveAttemptProviderInput(runtimeFromTextSeed, undefined, {
      entries: [grantedAdmitted],
      routeVariants: [grantedAdmitted],
    }),
  ).toEqual(["text", "image", "audio"]);
});

it("preserves weak chatEvidence when snapshot reconciliation only denies audio", async () => {
  const seeded = project({
    id: "future-embedding",
    name: "Future Embedding",
    limit: { context: 8_192, output: 1_024 },
    modalities: { input: ["text"], output: ["text"] },
  });
  assert(seeded);
  const snapshot = new Map([
    [
      seeded.id.toLowerCase(),
      {
        model: {
          ...seeded,
          inference: { chat: true, chatEvidence: "unlikely" as const },
        },
      },
    ],
  ]);

  const [audioDeniedOnly] = projectProviderCatalogSnapshotRows(
    [{ id: "future-embedding", input_modalities: ["text"] }],
    snapshot,
  );
  expect(audioDeniedOnly?.inference).toEqual({
    chat: true,
    chatEvidence: "unlikely",
    audioInput: false,
  });

  const [explicitChat] = projectProviderCatalogSnapshotRows(
    [
      {
        id: "future-embedding",
        input_modalities: ["text"],
        output_modalities: ["text"],
      },
    ],
    snapshot,
  );
  expect(explicitChat?.inference).toEqual({
    chat: true,
    audioInput: false,
  });

  const audioSeed = project({
    id: "dup-omni",
    name: "Dup Omni",
    limit: { context: 32_768, output: 4_096 },
    modalities: { input: ["text", "audio"], output: ["text"] },
  });
  assert(audioSeed);
  const dupSnapshot = new Map([[audioSeed.id.toLowerCase(), { model: audioSeed }]]);
  const audioRow = { id: "dup-omni", input_modalities: ["text", "audio"] };
  const deniedRow = { id: "dup-omni", capabilities: { audio_input: { supported: false } } };
  for (const pair of [
    [audioRow, deniedRow],
    [deniedRow, audioRow],
  ]) {
    const [projected] = projectProviderCatalogSnapshotRows(pair, dupSnapshot);
    expect(projected?.input).toEqual(["text"]);
    expect(projected?.inference).toEqual({ chat: true, audioInput: false });
  }

  const inactiveDenied = {
    id: "dup-omni",
    active: false,
    capabilities: { completion_chat: false, audio_input: { supported: false } },
  };
  for (const pair of [
    [inactiveDenied, audioRow],
    [audioRow, inactiveDenied],
  ]) {
    const [projected] = projectProviderCatalogSnapshotRows(pair, dupSnapshot);
    expect(projected?.input).toEqual(["text", "audio"]);
    expect(projected?.inference?.chat).not.toBe(false);
    expect(projected?.inference?.audioInput).toBeUndefined();
  }
  expect(
    projectProviderCatalogSnapshotRows([{ id: "dup-omni", active: false }], dupSnapshot),
  ).toEqual([]);

  const upstreamDenied = project({
    id: "upstream-denied-audio",
    name: "Upstream Denied Audio",
    limit: { context: 32_768, output: 4_096 },
    modalities: { input: ["text", "image", "audio"], output: ["text"] },
    capabilities: { audio_input: { supported: false } },
  });
  assert(upstreamDenied);
  expect(upstreamDenied.input).toEqual(["text", "image"]);
  expect(upstreamDenied.inference).toEqual({ chat: true, audioInput: false });
  const deniedSnapshot = new Map([[upstreamDenied.id.toLowerCase(), { model: upstreamDenied }]]);
  const [idOnlyProjected] = projectProviderCatalogSnapshotRows(
    [{ id: "upstream-denied-audio" }],
    deniedSnapshot,
  );
  expect(idOnlyProjected?.inference).toEqual({ chat: true, audioInput: false });

  const { resolveAttemptProviderInput } = await import("../agents/model-input.js");
  assert(idOnlyProjected);
  expect(
    resolveAttemptProviderInput(
      {
        provider: "opencode",
        id: "upstream-denied-audio",
        api: idOnlyProjected.api,
        baseUrl: idOnlyProjected.baseUrl,
        input: ["text", "image"],
      },
      {
        models: {
          providers: {
            opencode: {
              api: idOnlyProjected.api,
              baseUrl: idOnlyProjected.baseUrl,
              models: [
                {
                  id: "upstream-denied-audio",
                  name: "Upstream Denied Audio",
                  reasoning: false,
                  input: ["text", "audio"],
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  contextWindow: 32_768,
                  maxTokens: 4_096,
                },
              ],
            },
          },
        },
      },
      {
        entries: [idOnlyProjected],
        routeVariants: [idOnlyProjected],
      },
    ),
  ).toBeUndefined();

  const [liveGranted] = projectProviderCatalogSnapshotRows(
    [{ id: "upstream-denied-audio", input_modalities: ["text", "audio"] }],
    deniedSnapshot,
  );
  assert(liveGranted);
  expect(liveGranted.input).toEqual(["text", "image", "audio"]);
  expect(liveGranted.inference?.audioInput).toBeUndefined();

  const runtimeFromPublicDenied = toProjectedCatalogRuntimeModel(upstreamDenied);
  assert(runtimeFromPublicDenied);
  expect(
    resolveAttemptProviderInput(runtimeFromPublicDenied, undefined, {
      entries: [liveGranted],
      routeVariants: [liveGranted],
    }),
  ).toEqual(["text", "image", "audio"]);

  const modalityDenied = project({
    id: "upstream-modality-text-only",
    name: "Upstream Modality Text Only",
    limit: { context: 32_768, output: 4_096 },
    modalities: { input: ["text", "image"], output: ["text"] },
  });
  assert(modalityDenied);
  expect(modalityDenied.inference).toEqual({ chat: true, audioInput: false });
  const modalitySnapshot = new Map([[modalityDenied.id.toLowerCase(), { model: modalityDenied }]]);
  const [modalityIdOnly] = projectProviderCatalogSnapshotRows(
    [{ id: "upstream-modality-text-only" }],
    modalitySnapshot,
  );
  assert(modalityIdOnly);
  expect(modalityIdOnly.inference).toEqual({ chat: true, audioInput: false });
  const modalityRuntime = toProjectedCatalogRuntimeModel(modalityDenied);
  assert(modalityRuntime);
  expect(
    resolveAttemptProviderInput(
      modalityRuntime,
      {
        models: {
          providers: {
            opencode: {
              api: modalityIdOnly.api,
              baseUrl: modalityIdOnly.baseUrl,
              models: [
                {
                  id: "upstream-modality-text-only",
                  name: "Upstream Modality Text Only",
                  reasoning: false,
                  input: ["text", "audio"],
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  contextWindow: 32_768,
                  maxTokens: 4_096,
                },
              ],
            },
          },
        },
      },
      {
        entries: [modalityIdOnly],
        routeVariants: [modalityIdOnly],
      },
    ),
  ).toBeUndefined();
  const [modalityReEnabled] = projectProviderCatalogSnapshotRows(
    [{ id: "upstream-modality-text-only", input_modalities: ["text", "audio"] }],
    modalitySnapshot,
  );
  expect(modalityReEnabled?.input).toEqual(["text", "image", "audio"]);
  expect(modalityReEnabled?.inference?.audioInput).toBeUndefined();
  expect(
    resolveAttemptProviderInput(
      runtimeFromPublicDenied,
      {
        models: {
          providers: {
            opencode: {
              api: idOnlyProjected.api,
              baseUrl: idOnlyProjected.baseUrl,
              models: [
                {
                  id: "upstream-denied-audio",
                  name: "Upstream Denied Audio",
                  reasoning: false,
                  input: ["text", "audio"],
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  contextWindow: 32_768,
                  maxTokens: 4_096,
                },
              ],
            },
          },
        },
      },
      {
        entries: [idOnlyProjected],
        routeVariants: [idOnlyProjected],
      },
    ),
  ).toBeUndefined();
});
