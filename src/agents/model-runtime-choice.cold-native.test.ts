import { beforeEach, expect, it, vi } from "vitest";
import { prepareModelSelectionRuntime } from "../auto-reply/reply/model-runtime-normalization.js";
import { applySessionModelSelectionInternal } from "../model-picker/apply-session-model-selection.js";
import { setActivePluginRegistry } from "../plugins/runtime.js";
import { harnessRegistry } from "./model-catalog-fixtures.test-support.js";
import type { ModelCatalogEntry, ModelCatalogSnapshot } from "./model-catalog.types.js";
import { preparePublishedModelRuntimeChoice } from "./model-runtime-choice.js";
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
const load = vi.fn<() => Promise<ModelCatalogSnapshot>>();

function registerOwner(
  overrides: Partial<Parameters<typeof harnessRegistry>[1]> = {},
  isCurrent = () => true,
) {
  const registry = harnessRegistry(provider, {
    authBootstrap: "harness",
    modelCatalogProviderIds: [provider],
    autoSelection: { providerIds: [provider] },
    loadModelCatalog: async () => ({ entries: [row] }),
    ...overrides,
  });
  setActivePluginRegistry(registry);
  const owner = {
    ...createModelRuntimeChoiceOwnerFixture({}, isCurrent, {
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
