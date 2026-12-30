import { beforeEach, expect, it, vi } from "vitest";
import { prepareModelSelectionRuntime } from "../auto-reply/reply/model-runtime-normalization.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { applySessionModelSelectionInternal } from "../model-picker/apply-session-model-selection.js";
import { setActivePluginRegistry } from "../plugins/runtime.js";
import { createDeferredCore } from "../shared/deferred.js";
import { IsolatedCatalogLookupUnavailableError } from "./harness/isolated-catalog-lookup.js";
import { harnessRegistry } from "./model-catalog-fixtures.test-support.js";
import type { ModelCatalogEntry, ModelCatalogSnapshot } from "./model-catalog.types.js";
import { prepareModelChoice, preparePublishedModelRuntimeChoice } from "./model-runtime-choice.js";
import { createModelRuntimeChoiceOwnerFixture } from "./model-runtime-choice.test-support.js";
import { bindPreparedModelRuntimeAuth } from "./prepared-model-runtime-auth.js";
import { PreparedModelRuntimePublicationSupersededError } from "./prepared-model-runtime.errors.js";
import { recordPreparedModelCatalogReplacement } from "./prepared-model-runtime.lifecycle.js";
import type { PreparedModelRuntimeSnapshot } from "./prepared-model-runtime.types.js";

const published = vi.hoisted((): { owner?: PreparedModelRuntimeSnapshot } => ({}));
vi.mock("./prepared-model-catalog.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./prepared-model-catalog.js")>()),
  getPublishedPreparedModelCatalogOwnerSnapshot: () => published.owner,
  loadPublishedPreparedModelCatalogOwnerSnapshot: async () => published.owner,
  materializePreparedModelCatalogOwner: (
    owner: PreparedModelRuntimeSnapshot,
    catalog?: ModelCatalogSnapshot,
  ) => {
    if (!catalog) {
      return owner;
    }
    const next = { ...owner, modelCatalog: catalog };
    bindPreparedModelRuntimeAuth(next, { store: { version: 1, profiles: {} } });
    return next;
  },
  loadProviderScopedThinkingCatalog: async () => [],
  withPublishedPreparedModelCatalogOwner: async <T>(
    _params: unknown,
    read: (owner: PreparedModelRuntimeSnapshot) => T | Promise<T>,
  ) => await read(published.owner!),
}));

const provider = "acp-antigravity";
const row: ModelCatalogEntry = {
  provider,
  id: "gemini-4-neon",
  name: "Gemini 4 Neon",
  nativeRuntime: provider,
  reasoning: false,
};
const cold: ModelCatalogSnapshot = { entries: [], routeVariants: [] };
const load = vi.fn<NonNullable<PreparedModelRuntimeSnapshot["loadNativeModelCatalog"]>>();

function registerOwner(
  overrides: Partial<Parameters<typeof harnessRegistry>[1]> = {},
  isCurrent = () => true,
  cfg: OpenClawConfig = {},
) {
  const registry = harnessRegistry(provider, {
    authBootstrap: "harness",
    modelCatalogProviderIds: [provider],
    autoSelection: { providerIds: [provider] },
    loadModelCatalog: async () => ({ entries: [row] }),
    isolatedModelCatalogLookup: true,
    ...overrides,
  });
  setActivePluginRegistry(registry);
  const owner = {
    ...createModelRuntimeChoiceOwnerFixture(cfg, isCurrent, {
      pluginRegistry: registry,
      modelCatalog: cold,
    }),
    loadNativeModelCatalog: load,
  };
  bindPreparedModelRuntimeAuth(owner, { store: { version: 1, profiles: {} } });
  published.owner = owner;
}

beforeEach(() => {
  load.mockReset();
  registerOwner();
});

const select = (prepare: boolean) =>
  prepareModelSelectionRuntime({
    cfg: {},
    agentId: "main",
    provider,
    model: row.id,
    catalog: [{ provider, id: "sibling", name: "Sibling" }],
    ...(prepare ? { prepareNativeCatalog: <T>(operation: () => Promise<T>) => operation() } : {}),
  });

it("loads a cold native catalog before validating an explicit choice", async () => {
  load.mockResolvedValue({ entries: [row], routeVariants: [row] });
  expect(await select(true)).toMatchObject({
    status: "ready",
    runtime: { kind: "set", runtime: provider },
  });
  expect(load).toHaveBeenCalledWith({ provider, modelId: row.id, runtime: provider });
});

it("applies a session model selection from a cold native catalog", async () => {
  load.mockResolvedValue({ entries: [row], routeVariants: [row] });
  const sessionEntry = { sessionId: "cold-native", updatedAt: 1 };
  const sessionKey = "agent:main:cold-native";
  const result = await applySessionModelSelectionInternal({
    cfg: {},
    agentId: "main",
    sessionKey,
    sessionEntry,
    sessionStore: { [sessionKey]: sessionEntry },
    defaultProvider: provider,
    defaultModel: "sibling",
    currentProvider: provider,
    currentModel: "sibling",
    modelCatalog: [{ provider, id: "sibling", name: "Sibling" }],
    canPersistStickyModelSelection: false,
    markLiveSwitchPending: true,
    request: { provider, model: row.id, isDefault: false, runtime: { kind: "unchanged" } },
  });
  expect(result).toMatchObject({ status: "applied", provider, model: row.id });
  expect(sessionEntry).toMatchObject({ modelOverride: row.id, agentRuntimeOverride: provider });
});

it("keeps callers without catalog preparation read-only without inventing a missing sign-in", async () => {
  expect(await select(false)).toMatchObject({
    status: "rejected",
    message: expect.not.stringContaining("sign-in needed"),
  });
  expect(load).not.toHaveBeenCalled();
});

it("reports sign-in needed when native discovery rejects the login", async () => {
  load.mockResolvedValue({
    ...cold,
    nativeProviderOutcomes: { [provider]: [{ provider, status: "auth-rejected" }] },
  });
  expect(await select(true)).toMatchObject({
    status: "rejected",
    message: expect.stringContaining("sign-in needed"),
  });
});

it.each([
  [
    "an unavailable outcome",
    async () => ({
      ...cold,
      nativeProviderOutcomes: { [provider]: [{ provider, status: "unavailable" as const }] },
    }),
  ],
  [
    "a timeout",
    async () => {
      throw new DOMException("discovery timed out", "TimeoutError");
    },
  ],
  [
    "a discovery error",
    async () => {
      throw new Error("discovery failed");
    },
  ],
])("does not call %s a missing sign-in", async (_name, discover) => {
  load.mockImplementation(discover);
  expect(await select(true)).toMatchObject({
    status: "rejected",
    message: expect.stringContaining("Refresh the model catalog"),
  });
});

it("does not call an unknown state a missing sign-in for the configured runtime", async () => {
  load.mockRejectedValue(new Error("discovery failed"));
  expect(
    await preparePublishedModelRuntimeChoice({
      cfg: {},
      agentId: "main",
      provider,
      model: row.id,
      useConfiguredRuntime: true,
      prepareNativeCatalog: (operation) => operation(),
    }),
  ).toMatchObject({
    kind: "unavailable",
    message: expect.stringContaining("Refresh the model catalog"),
  });
});

it("retries once with the replacement owner when discovery outlives the published one", async () => {
  const retired = published.owner!;
  let current = true;
  published.owner = Object.assign(retired, { isCurrent: () => current });
  load.mockImplementationOnce(async () => {
    current = false;
    registerOwner();
    return { entries: [row], routeVariants: [row] };
  });
  load.mockResolvedValue({ entries: [row], routeVariants: [row] });
  expect(await select(true)).toMatchObject({
    status: "ready",
    runtime: { kind: "set", runtime: provider },
  });
  expect(load).toHaveBeenCalledTimes(2);
});

it("stops after one retry when the owner keeps changing", async () => {
  published.owner = Object.assign(published.owner!, { isCurrent: () => false });
  load.mockResolvedValue({ entries: [row], routeVariants: [row] });
  expect(await select(true)).toMatchObject({
    status: "rejected",
    message: expect.stringContaining("Refresh the model catalog"),
  });
  expect(load).toHaveBeenCalledTimes(2);
});

it.each([true, false])(
  "recovers supersession only for a recorded replacement (%s)",
  async (recorded) => {
    let current = true;
    registerOwner({}, () => current);
    const retired = published.owner!;
    const superseded = new PreparedModelRuntimePublicationSupersededError(
      "native discovery superseded",
    );
    load.mockImplementationOnce(async () => {
      current = false;
      registerOwner();
      if (recorded) {
        recordPreparedModelCatalogReplacement(retired, published.owner!);
      }
      throw superseded;
    });
    load.mockResolvedValue({ entries: [row], routeVariants: [row] });
    if (recorded) {
      await expect(select(true)).resolves.toMatchObject({
        status: "ready",
        runtime: { kind: "set", runtime: provider },
      });
    } else {
      await expect(select(true)).rejects.toBe(superseded);
    }
    expect(load).toHaveBeenCalledTimes(recorded ? 2 : 1);
  },
);

it("stops supersession after one replacement retry", async () => {
  const superseded = new PreparedModelRuntimePublicationSupersededError(
    "native discovery superseded",
  );
  let generation = 0;
  registerOwner({}, () => generation === 0);
  load.mockImplementation(async () => {
    const retired = published.owner!;
    const replacementGeneration = ++generation;
    registerOwner({}, () => generation === replacementGeneration);
    recordPreparedModelCatalogReplacement(retired, published.owner!);
    throw superseded;
  });
  await expect(select(true)).rejects.toBe(superseded);
  expect(load).toHaveBeenCalledTimes(2);
});

it("propagates a cancelled native discovery", async () => {
  load.mockRejectedValue(new DOMException("cancelled", "AbortError"));
  await expect(select(true)).rejects.toThrow("cancelled");
});

it("keeps the sign-in guidance for a provider the runtime shares with OpenClaw credentials", async () => {
  registerOwner({ modelCatalogProviderIds: undefined });
  expect(await select(true)).toMatchObject({
    status: "rejected",
    message: expect.stringContaining("sign-in needed"),
  });
  expect(load).not.toHaveBeenCalled();
});

const listed: ModelCatalogSnapshot = { entries: [row], routeVariants: [row] };
const spawn = (options: Partial<Parameters<typeof prepareModelChoice>[0]> = {}) =>
  prepareModelChoice({
    cfg: {},
    agentId: "researcher",
    raw: `${provider}/${row.id}`,
    source: "override",
    spawn: {},
    ...options,
  });

it.each(["automatic", "override"] as const)("looks up the cold %s spawn choice", async (source) => {
  load.mockResolvedValue(listed);
  await expect(spawn({ source })).resolves.toMatchObject({
    kind: "resolved",
    ref: { provider, model: row.id },
  });
  expect(load).toHaveBeenCalledExactlyOnceWith({
    provider,
    modelId: row.id,
    runtime: provider,
    isolatedLookup: true,
    isIsolatedLookupWaiting: expect.any(Function),
  });
});

it.each(["undeclared", "declined"] as const)(
  "gives the scoped command for %s isolation",
  async (kind) => {
    if (kind === "undeclared") {
      registerOwner({ isolatedModelCatalogLookup: undefined });
    }
    load.mockRejectedValue(
      new IsolatedCatalogLookupUnavailableError("declined", "Use the stock command."),
    );
    await expect(spawn()).resolves.toMatchObject({
      kind: "unavailable",
      error:
        kind === "declined"
          ? "This native model list cannot be checked automatically. Use the stock command. Then retry. If your current launch is supported, you can run `openclaw models list --agent researcher --refresh --provider acp-antigravity` instead."
          : "This native model list cannot be checked automatically. Run `openclaw models list --agent researcher --refresh --provider acp-antigravity`, then retry.",
    });
    expect(load).toHaveBeenCalledTimes(kind === "declined" ? 1 : 0);
  },
);

it.each([
  ["auth-rejected", "Sign-in needed"],
  ["unavailable", "could not be loaded"],
  ["ready", "is not listed"],
] as const)("describes the %s spawn lookup outcome", async (status, message) => {
  load.mockResolvedValue({
    ...cold,
    nativeProviderOutcomes: { [provider]: [{ provider, status }] },
  });
  await expect(spawn()).resolves.toMatchObject({
    kind: "unavailable",
    error: expect.stringContaining(message),
  });
});

it("reports a disabled or missing native runtime", async () => {
  load.mockRejectedValue(new IsolatedCatalogLookupUnavailableError("runtime-unavailable"));
  await expect(spawn()).resolves.toMatchObject({
    kind: "unavailable",
    error: expect.stringContaining("disabled or not installed"),
  });
});

it("reports an unavailable undeclared runtime without recommending refresh", async () => {
  registerOwner({
    isolatedModelCatalogLookup: undefined,
    isModelCatalogRuntimeAvailable: () => false,
  });

  const result = await spawn();
  expect(result).toMatchObject({
    kind: "unavailable",
    error: expect.stringContaining("disabled or not installed"),
  });
  expect(result).not.toMatchObject({ error: expect.stringContaining("--refresh") });
  expect(load).not.toHaveBeenCalled();
});

it.each([undefined, true] as const)(
  "keeps explicit native spawn on ordinary renewal (isolated lookup declared: %s)",
  async (isolatedModelCatalogLookup) => {
    const cfg = {
      agents: {
        defaults: { models: { [`${provider}/${row.id}`]: { agentRuntime: { id: provider } } } },
      },
    };
    registerOwner({ isolatedModelCatalogLookup }, () => true, cfg);
    load.mockImplementation(async (selection) => {
      if (selection?.isolatedLookup) {
        throw new IsolatedCatalogLookupUnavailableError("declined");
      }
      return listed;
    });

    await expect(spawn({ cfg })).resolves.toMatchObject({
      kind: "resolved",
      ref: { provider, model: row.id },
    });
    expect(load).toHaveBeenCalledExactlyOnceWith({ provider, modelId: row.id, runtime: provider });
  },
);

it("accepts an unlisted fallback that base can renew without isolated discovery", async () => {
  const fallback = { ...row, id: "renewable-fallback" };
  const fallbackRef = `${provider}/${fallback.id}`;
  const cfg = {
    agents: { defaults: { models: { [fallbackRef]: { agentRuntime: { id: provider } } } } },
  };
  registerOwner({}, () => true, cfg);
  load.mockImplementation(async (selection) =>
    selection?.modelId === fallback.id && !selection.isolatedLookup
      ? { entries: [fallback], routeVariants: [fallback] }
      : cold,
  );

  await expect(
    spawn({ cfg, source: "automatic", fallbacks: [fallbackRef] }),
  ).resolves.toMatchObject({
    kind: "automatic",
    ref: { provider, model: row.id },
  });
  expect(load).toHaveBeenCalledExactlyOnceWith({
    provider,
    modelId: fallback.id,
    runtime: provider,
  });
});

it("preserves a usable fallback without looking up either model", async () => {
  const fallback = { ...row, id: "listed-fallback" };
  published.owner = {
    ...published.owner!,
    modelCatalog: { entries: [fallback], routeVariants: [fallback] },
  };
  bindPreparedModelRuntimeAuth(published.owner, { store: { version: 1, profiles: {} } });
  await expect(
    spawn({ source: "automatic", fallbacks: [`${provider}/${fallback.id}`] }),
  ).resolves.toMatchObject({
    kind: "automatic",
    ref: { provider, model: row.id },
  });
  expect(load).not.toHaveBeenCalled();
});

it("does not start isolated discovery for an unlisted fallback", async () => {
  load.mockResolvedValue(cold);
  await expect(
    spawn({ source: "automatic", fallbacks: [`${provider}/missing-fallback`] }),
  ).resolves.toMatchObject({
    kind: "unavailable",
    error: expect.stringContaining("is not listed"),
  });
  expect(load).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ modelId: row.id }));
});

it.each([false, true])(
  "refuses a restricted spawn before native discovery (runtime guard: %s)",
  async (checkRuntime) => {
    const message = "This child cannot use a host-native runtime.";
    const guard = vi.fn(() => message);
    await expect(
      spawn({ spawn: { nativeLookupForbidden: checkRuntime ? guard : message } }),
    ).resolves.toMatchObject({
      kind: "unavailable",
      forbidden: true,
      error: message,
    });
    if (checkRuntime) {
      expect(guard).toHaveBeenCalledWith(row.nativeRuntime);
    }
    expect(load).not.toHaveBeenCalled();
  },
);

it("does not start a probe for an already aborted caller", async () => {
  const caller = new AbortController();
  caller.abort();
  await expect(spawn({ spawn: { signal: caller.signal } })).rejects.toMatchObject({
    name: "AbortError",
  });
  expect(load).not.toHaveBeenCalled();
});

it("stops waiting on caller abort without cancelling native discovery", async () => {
  const started = createDeferredCore();
  const pending = createDeferredCore<ModelCatalogSnapshot>();
  load.mockImplementation(() => {
    started.resolve();
    return pending.promise;
  });
  const caller = new AbortController();
  const result = spawn({ spawn: { signal: caller.signal } });
  await started.promise;
  caller.abort();
  await expect(result).rejects.toMatchObject({ name: "AbortError" });
  expect(load).toHaveBeenCalledTimes(1);
  pending.resolve(listed);
});

it("uses one five-second budget across catalog owner replacement", async () => {
  vi.useFakeTimers();
  const entered = createDeferredCore();
  const pending = createDeferredCore<ModelCatalogSnapshot>();
  const replacing = createDeferredCore<ModelCatalogSnapshot>();
  const secondLookup = createDeferredCore();
  try {
    let current = true;
    registerOwner({}, () => current);
    const retired = published.owner!;
    load
      .mockImplementationOnce(() => {
        entered.resolve();
        return replacing.promise;
      })
      .mockImplementationOnce(() => {
        secondLookup.resolve();
        return pending.promise;
      });
    const caller = new AbortController();
    const result = spawn({ spawn: { signal: caller.signal } });
    await entered.promise;
    await vi.advanceTimersByTimeAsync(1000);
    current = false;
    registerOwner();
    recordPreparedModelCatalogReplacement(retired, published.owner!);
    await secondLookup.promise;
    replacing.reject(new PreparedModelRuntimePublicationSupersededError("replaced"));
    await vi.advanceTimersByTimeAsync(4000);
    await expect(result).resolves.toMatchObject({
      kind: "unavailable",
      error: expect.stringContaining("still loading"),
    });
    expect(load).toHaveBeenCalledTimes(2);
  } finally {
    pending.resolve(listed);
    vi.useRealTimers();
  }
});

it.each([
  [
    "a different explicit runtime",
    {
      agents: {
        defaults: { models: { [`${provider}/${row.id}`]: { agentRuntime: { id: "openclaw" } } } },
      },
    },
  ],
  [
    "a configured API transport",
    {
      models: {
        providers: {
          [provider]: {
            baseUrl: "https://api.example.invalid/v1",
            api: "openai-completions",
            apiKey: "fixture",
            models: [],
          },
        },
      },
    },
  ],
] satisfies [string, OpenClawConfig][])(
  "leaves %s on the base selection path",
  async (_name, cfg) => {
    registerOwner({}, () => true, cfg);
    const withoutSpawn = await spawn({ cfg, spawn: undefined });
    await expect(spawn({ cfg })).resolves.toEqual(withoutSpawn);
    expect(load).not.toHaveBeenCalled();
  },
);

it("does not switch a pinned account to a native login", async () => {
  const raw = `${provider}/${row.id}@fixture-account`;
  const withoutSpawn = await spawn({ raw, spawn: undefined });
  await expect(spawn({ raw })).resolves.toEqual(withoutSpawn);
  expect(load).not.toHaveBeenCalled();
});
