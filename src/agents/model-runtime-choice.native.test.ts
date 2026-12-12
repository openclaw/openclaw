import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { applyModelRuntimeDirective } from "../auto-reply/reply/directive-handling.model-runtime.js";
import { prepareModelSelectionRuntime } from "../auto-reply/reply/model-runtime-normalization.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { clearActivePluginRegistry, setActivePluginRegistry } from "../plugins/runtime.js";
import { createDeferredCore } from "../shared/deferred.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import {
  createClaudeCliBackends,
  testing as cliBackendsTesting,
} from "./cli-backends.test-support.js";
import { configFor } from "./model-auth.fixtures.test-support.js";
import { createModelCatalogDecisions } from "./model-catalog-decisions.js";
import { harnessRegistry } from "./model-catalog-fixtures.test-support.js";
import type { ModelCatalogEntry } from "./model-catalog.types.js";
import { prepareModelChoice, preparePublishedModelRuntimeChoice } from "./model-runtime-choice.js";
import { createModelRuntimeChoiceOwnerFixture } from "./model-runtime-choice.test-support.js";
import { bindPreparedModelRuntimeAuth } from "./prepared-model-runtime-auth.js";
import type { PreparedModelRuntimeSnapshot } from "./prepared-model-runtime.types.js";
import { makeProviderModelFixture } from "./test-helpers/provider-model-fixture.js";

const published = vi.hoisted((): { owner?: PreparedModelRuntimeSnapshot } => ({}));
vi.mock("./prepared-model-catalog.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./prepared-model-catalog.js")>()),
  getPublishedPreparedModelCatalogOwnerSnapshot: () => published.owner,
  loadPublishedPreparedModelCatalogOwnerSnapshot: async () => {
    if (!published.owner) {
      throw new Error("No published test model owner");
    }
    return published.owner;
  },
  materializePreparedModelCatalogOwner: (owner: PreparedModelRuntimeSnapshot) => owner,
  loadProviderScopedThinkingCatalog: async () => {
    if (!published.owner) {
      throw new Error("No published test model owner");
    }
    return published.owner.modelCatalog.entries;
  },
  withPublishedPreparedModelCatalogOwner: async <T>(
    _params: unknown,
    read: (owner: PreparedModelRuntimeSnapshot) => T | Promise<T>,
  ) => {
    if (!published.owner) {
      throw new Error("No published test model owner");
    }
    return await read(published.owner);
  },
}));
beforeEach(() => {
  published.owner = undefined;
});
afterEach(() => {
  cliBackendsTesting.resetDepsForTest();
  vi.unstubAllEnvs();
});
const request = { agentId: "main", provider: "fixture", model: "model" };
const custom: OpenClawConfig = {
  plugins: { enabled: false },
  ...configFor("fixture", "https://custom.invalid/v1", { api: "openai-completions" }),
};

it.each(["auto", "openclaw"])(
  "preflights the %s turn runtime without borrowing a signed-in alternative",
  async (runtime) => {
    const cfg: OpenClawConfig = {
      plugins: { enabled: true },
      agents: { defaults: { models: { "fixture/model": { agentRuntime: { id: runtime } } } } },
    };
    const entry: ModelCatalogEntry = {
      provider: "fixture",
      id: "model",
      name: "Model",
      api: "openai-completions",
    };
    const registry = harnessRegistry("native-test", {
      authBootstrap: "harness",
      supports: ({ requestedRuntime }) => ({ supported: requestedRuntime === "native-test" }),
      readModelCatalogReadiness: () => ({ accountType: "oauth" }),
    });
    const owner = createModelRuntimeChoiceOwnerFixture(cfg, undefined, {
      pluginRegistry: registry,
      modelCatalog: {
        entries: [entry],
        // The alternate harness is opt-in, not the native owner of this catalog row.
        routeVariants: [entry],
      },
    });
    bindPreparedModelRuntimeAuth(owner, { store: { version: 1, profiles: {} } });
    published.owner = owner;
    // The picker may offer a signed-in opt-in harness; the ordinary turn still uses the host.
    expect(await preparePublishedModelRuntimeChoice({ ...request, cfg })).toMatchObject({
      kind: "ready",
      runtimeId: "native-test",
    });
    expect(
      await preparePublishedModelRuntimeChoice({ ...request, cfg, useConfiguredRuntime: true }),
    ).toMatchObject({ kind: "unavailable" });
    bindPreparedModelRuntimeAuth(owner, {
      store: {
        version: 1,
        profiles: {
          "fixture:account": { type: "api_key", provider: "fixture", key: "synthetic-key" },
        },
      },
    });
    expect(
      await preparePublishedModelRuntimeChoice({ ...request, cfg, useConfiguredRuntime: true }),
    ).toMatchObject({ kind: "ready", runtimeId: "openclaw" });
  },
);

it.each([
  ["published", "before request"],
  ["published", "after response"],
  ["support", "before request"],
  ["support", "after response"],
] as const)("revalidates %s off-catalog discovery authority %s", async (entrypoint, revocation) => {
  let current = revocation !== "before request";
  const started = createDeferredCore();
  const finish = createDeferredCore();
  const model = makeProviderModelFixture({
    provider: "fixture",
    id: "off-catalog",
    api: "openai-responses",
    baseUrl: "https://dynamic.invalid/v1",
  });
  const prepareDynamicModel = vi.fn(async () => {
    started.resolve();
    if (revocation === "after response") {
      await finish.promise;
    }
    return model;
  });
  const registry = createEmptyPluginRegistry();
  registry.providers.push({
    pluginId: "fixture",
    source: "fixture",
    provider: { id: "fixture", label: "Fixture", auth: [], prepareDynamicModel },
  });
  const cfg: OpenClawConfig = {};
  published.owner = createModelRuntimeChoiceOwnerFixture(cfg, () => current, {
    pluginRegistry: registry,
    modelCatalog: { entries: [], routeVariants: [] },
    metadataSnapshot: createPluginMetadataSnapshotFixture({
      plugins: [{ id: "fixture", providers: ["fixture"] }],
    }),
  });
  const choice =
    entrypoint === "published"
      ? preparePublishedModelRuntimeChoice({
          ...request,
          cfg,
          model: "off-catalog",
          runtimeId: "openclaw",
        })
      : prepareModelChoice({
          cfg,
          agentId: "main",
          raw: "fixture/off-catalog",
          source: "override",
        });
  const unavailable =
    entrypoint === "published"
      ? expect(choice).rejects.toThrow("Model catalog changed")
      : expect(choice).resolves.toMatchObject({
          kind: "unavailable",
          error: "Model configuration changed during selection. Retry the request.",
        });
  if (revocation === "after response") {
    await Promise.race([started.promise, choice]);
    current = false;
    finish.resolve();
  }
  await unavailable;
  expect(prepareDynamicModel).toHaveBeenCalledTimes(revocation === "before request" ? 0 : 1);
});

it.each(["worker", "gateway", "optional", "account"] as const)(
  "admits an explicit keyless OpenClaw selection only for required worker inference (%s)",
  async (inference) => {
    const cfg: OpenClawConfig = {
      ...custom,
      cloudWorkers: {
        ...(inference !== "optional" ? { requiredProfile: "node" } : {}),
        profiles: {
          node: {
            provider: "device",
            settings: {
              device: "node-b",
              inference: inference === "gateway" ? "gateway" : "worker",
            },
          },
        },
      },
    };
    const owner = createModelRuntimeChoiceOwnerFixture(cfg);
    bindPreparedModelRuntimeAuth(owner, { store: { version: 1, profiles: {} } });
    published.owner = owner;
    const entry: SessionEntry = {
      sessionId: "worker-session",
      updatedAt: 0,
      providerOverride: "fixture",
      modelOverride: "model",
      agentRuntimeOverride: "openclaw",
      ...(inference === "account"
        ? { authProfileOverride: "fixture:missing", authProfileOverrideSource: "user" as const }
        : {}),
    };
    const selection = await prepareModelSelectionRuntime({
      cfg,
      ...request,
      rawRuntime: "openclaw",
      sessionEntry: entry,
      catalog: owner.modelCatalog.entries,
      hydrateThinkingCatalog: false,
    });
    expect(selection.status).toBe(inference === "worker" ? "ready" : "rejected");
    if (selection.status === "ready") {
      expect(selection.runtime).toEqual({ kind: "set", runtime: "openclaw", source: "user" });
      expect(selection.validateRuntimeSelection?.()).toBeUndefined();
    } else {
      expect(selection.message).toContain('Runtime "openclaw" is not available');
    }
  },
);

it("keeps a retained keyless OpenClaw pin usable for required worker inference on re-selection", async () => {
  const cfg: OpenClawConfig = {
    ...custom,
    cloudWorkers: {
      requiredProfile: "node",
      profiles: {
        node: {
          provider: "device",
          settings: { device: "node-b", inference: "worker" },
        },
      },
    },
  };
  const apiEntry: ModelCatalogEntry = {
    provider: "fixture",
    id: "model",
    name: "Model",
    reasoning: false,
    api: "openai-completions",
    baseUrl: "https://custom.invalid/v1",
  };
  const nativeEntry: ModelCatalogEntry = { ...apiEntry, nativeRuntime: "native-test" };
  const registry = nativeTestRegistry();
  const owner = createModelRuntimeChoiceOwnerFixture(cfg, () => true, {
    pluginRegistry: registry,
    modelCatalog: { entries: [nativeEntry], routeVariants: [apiEntry, nativeEntry] },
  });
  // No gateway credentials at all: they correctly live on the worker.
  bindPreparedModelRuntimeAuth(owner, { store: { version: 1, profiles: {} } });
  published.owner = owner;
  const entry: SessionEntry = {
    sessionId: "worker-retained-session",
    updatedAt: 0,
    providerOverride: "fixture",
    modelOverride: "model",
    agentRuntimeOverride: "openclaw",
  };
  const selection = await prepareModelSelectionRuntime({
    cfg,
    ...request,
    sessionEntry: entry,
    catalog: [apiEntry, nativeEntry],
    hydrateThinkingCatalog: false,
  });
  expect(selection.status).toBe("ready");
  if (selection.status === "ready") {
    expect(selection.runtime).toEqual({ kind: "unchanged" });
    expect(selection.validateRuntimeSelection).toBeUndefined();
  }
});

it("keeps an unpinned session usable for required worker inference on re-selection", async () => {
  const cfg: OpenClawConfig = {
    ...custom,
    cloudWorkers: {
      requiredProfile: "node",
      profiles: {
        node: {
          provider: "device",
          settings: { device: "node-b", inference: "worker" },
        },
      },
    },
  };
  const apiEntry: ModelCatalogEntry = {
    provider: "fixture",
    id: "model",
    name: "Model",
    reasoning: false,
    api: "openai-completions",
    baseUrl: "https://custom.invalid/v1",
  };
  const nativeEntry: ModelCatalogEntry = { ...apiEntry, nativeRuntime: "native-test" };
  const registry = nativeTestRegistry();
  const owner = createModelRuntimeChoiceOwnerFixture(cfg, () => true, {
    pluginRegistry: registry,
    modelCatalog: { entries: [nativeEntry], routeVariants: [apiEntry, nativeEntry] },
  });
  bindPreparedModelRuntimeAuth(owner, { store: { version: 1, profiles: {} } });
  published.owner = owner;
  const entry: SessionEntry = {
    sessionId: "worker-unpinned-session",
    updatedAt: 0,
    providerOverride: "fixture",
    modelOverride: "model",
  };
  const selection = await prepareModelSelectionRuntime({
    cfg,
    ...request,
    sessionEntry: entry,
    catalog: [apiEntry, nativeEntry],
    hydrateThinkingCatalog: false,
  });
  expect(selection.status).toBe("ready");
  if (selection.status === "ready") {
    expect(selection.runtime).toEqual({ kind: "unchanged" });
    expect(selection.validateRuntimeSelection).toBeUndefined();
  }
});

it("reports missing sign-in instead of a catalog refresh", async () => {
  const owner = createModelRuntimeChoiceOwnerFixture(custom);
  bindPreparedModelRuntimeAuth(owner, { store: { version: 1, profiles: {} } });
  published.owner = owner;
  const selection = await preparePublishedModelRuntimeChoice({
    ...request,
    cfg: custom,
    runtimeId: "openclaw",
  });
  expect(selection).toEqual({
    kind: "unavailable",
    message:
      'Runtime "openclaw" is not available for fixture/model: sign-in needed. Connect its provider account, or choose another model.',
  });
});

it("keeps the configured Claude CLI runtime when switching models with saved setup tokens", async () => {
  vi.stubEnv("ANTHROPIC_API_KEY", "");
  cliBackendsTesting.setDepsForTest({
    resolveRuntimeCliBackends: createClaudeCliBackends,
  });
  const entry: ModelCatalogEntry = {
    provider: "anthropic",
    id: "claude-sonnet-5",
    name: "Claude Sonnet",
    api: "anthropic-messages",
  };
  const cfg: OpenClawConfig = {
    agents: {
      defaults: {
        model: { primary: "anthropic/claude-opus-5" },
        models: { "anthropic/*": { agentRuntime: { id: "claude-cli" } } },
      },
    },
  };
  const owner = createModelRuntimeChoiceOwnerFixture(cfg, undefined, {
    modelCatalog: { entries: [entry], routeVariants: [entry] },
    authModes: {},
    metadataSnapshot: createPluginMetadataSnapshotFixture({
      plugins: [{ id: "anthropic", providers: ["anthropic"], cliBackends: ["claude-cli"] }],
    }),
  });
  bindPreparedModelRuntimeAuth(owner, {
    store: {
      version: 1,
      profiles: {
        first: { type: "token", provider: "anthropic", token: "synthetic-first-token" },
        second: { type: "token", provider: "anthropic", token: "synthetic-second-token" },
      },
    },
  });
  published.owner = owner;
  const selection = await prepareModelSelectionRuntime({
    cfg,
    agentId: "main",
    provider: entry.provider,
    model: entry.id,
    sessionEntry: { modelProvider: "anthropic" },
    catalog: [entry],
    hydrateThinkingCatalog: false,
  });
  expect(selection).toMatchObject({
    status: "ready",
    runtime: { kind: "set", runtime: "claude-cli" },
  });

  // The same runtime ID can be selected independently after a provider switch.
  // That does not give the new route the retired pin's provenance or consent.
  const previous: SessionEntry = {
    sessionId: "previous-provider",
    updatedAt: 1,
    agentRuntimeOverride: "claude-cli",
    agentRuntimeOverrideSource: "user",
    nativeRuntimeConsent: "claude-cli",
  };
  const switched = await prepareModelSelectionRuntime({
    cfg,
    agentId: "main",
    provider: entry.provider,
    previousProvider: "previous-connection",
    model: entry.id,
    sessionEntry: previous,
    catalog: [entry],
    hydrateThinkingCatalog: false,
  });
  expect(switched.status).toBe("ready");
  if (switched.status !== "ready") {
    throw new Error("Expected the new provider's configured runtime");
  }
  const legacy = { ...previous, agentRuntimeOverrideSource: undefined };
  for (const stored of [previous, legacy]) {
    expect(applyModelRuntimeDirective(stored, switched.runtime).updated).toBe(true);
    expect(stored.agentRuntimeOverride).toBe("claude-cli");
    expect(stored.agentRuntimeOverrideSource).toBeUndefined();
    expect(stored.nativeRuntimeConsent).toBeUndefined();
  }
});

it("points a signed-out Claude CLI route at claude auth login", async () => {
  vi.stubEnv("ANTHROPIC_API_KEY", "");
  cliBackendsTesting.setDepsForTest({ resolveRuntimeCliBackends: createClaudeCliBackends });
  const entry: ModelCatalogEntry = {
    provider: "anthropic",
    id: "claude-fixture",
    name: "Claude Fixture",
    reasoning: false,
  };
  const cfg: OpenClawConfig = {
    agents: { defaults: { models: { "anthropic/*": { agentRuntime: { id: "claude-cli" } } } } },
  };
  const owner = createModelRuntimeChoiceOwnerFixture(cfg, undefined, {
    modelCatalog: { entries: [entry], routeVariants: [entry] },
    metadataSnapshot: createPluginMetadataSnapshotFixture({
      plugins: [{ id: "anthropic", providers: ["anthropic"], cliBackends: ["claude-cli"] }],
    }),
  });
  bindPreparedModelRuntimeAuth(owner, { store: { version: 1, profiles: {} } });
  published.owner = owner;
  const selection = await preparePublishedModelRuntimeChoice({
    cfg,
    agentId: "main",
    provider: "anthropic",
    model: "claude-fixture",
  });
  expect(selection).toEqual({
    kind: "unavailable",
    message:
      "A runtime is not available for anthropic/claude-fixture: sign-in needed. If Claude Code is signed out, run claude auth login on the Gateway host, or choose another model.",
  });
});

it.each([
  { source: "default", runtime: "claude-cli", rejected: false, profileId: "anthropic:selected" },
  { source: "session", runtime: "claude-cli", rejected: false, profileId: "anthropic:selected" },
  { source: "session", runtime: "openclaw", rejected: false, profileId: "anthropic:selected" },
  { source: "default", runtime: "claude-cli", rejected: true, profileId: "anthropic:selected" },
  { source: "session", runtime: "claude-cli", rejected: true, profileId: "personal:work" },
] as const)(
  "directs a $source account failure to that account ($runtime, $profileId, rejected=$rejected)",
  async ({ source, runtime, rejected, profileId }) => {
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    cliBackendsTesting.setDepsForTest({ resolveRuntimeCliBackends: createClaudeCliBackends });
    const entry: ModelCatalogEntry = {
      provider: "anthropic",
      id: "claude-fixture",
      name: "Claude Fixture",
      api: "anthropic-messages",
    };
    const cfg: OpenClawConfig = {
      agents: {
        defaults: {
          model: {
            primary: `anthropic/claude-fixture${source === "default" ? `@${profileId}` : ""}`,
          },
          models: { "anthropic/*": { agentRuntime: { id: runtime } } },
        },
      },
    };
    const credential = { type: "token" as const, provider: "anthropic", token: "synthetic-token" };
    const owner = createModelRuntimeChoiceOwnerFixture(cfg, undefined, {
      modelCatalog: {
        entries: [entry],
        routeVariants: [entry],
        providerOutcomes: rejected
          ? [{ provider: "anthropic", profileId, status: "auth-rejected" }]
          : [],
      },
      authModes: { "claude-cli": { source: "native", mode: "oauth" } },
      metadataSnapshot: createPluginMetadataSnapshotFixture({
        plugins: [{ id: "anthropic", providers: ["anthropic"], cliBackends: ["claude-cli"] }],
      }),
    });
    bindPreparedModelRuntimeAuth(owner, {
      store: {
        version: 1,
        profiles: {
          "anthropic:other": credential,
          ...(rejected ? { [profileId]: credential } : {}),
        },
      },
    });
    published.owner = owner;
    const selection = await preparePublishedModelRuntimeChoice({
      cfg,
      agentId: "main",
      provider: entry.provider,
      model: entry.id,
      sessionEntry:
        source === "session"
          ? {
              authProfileOverride: profileId,
              authProfileOverrideSource: "user",
              modelProvider: entry.provider,
            }
          : undefined,
    });
    expect(selection).toEqual({
      kind: "unavailable",
      message: `A runtime is not available for anthropic/claude-fixture: selected account "${profileId}" is unavailable. Restore that account, or change the explicit or default account selection.`,
    });
  },
);

it("retains the missing personal account privately but hides its locator in runtime rejection", async () => {
  const profileId =
    "personal:00000000-0000-4000-8000-000000000001:00000000-0000-4000-8000-000000000002";
  const owner = createModelRuntimeChoiceOwnerFixture(custom);
  const decisions = createModelCatalogDecisions({
    cfg: custom,
    agentId: "main",
    snapshot: owner.modelCatalog,
    metadataSnapshot: owner.metadataSnapshot,
    preferredProfileId: profileId,
    preparedAuthStore: { version: 1, profiles: {} },
    preparedPersonalCatalog: { profiles: {}, links: [], isCurrent: () => true },
  });
  expect(decisions.evaluateEntry(owner.modelCatalog.entries[0]!)).toMatchObject({
    availability: false,
    unavailableReason: "missing-auth",
    selectedProfileId: profileId,
  });
  await withOpenClawTestState(
    { label: "missing-personal-runtime", prepareProfileCatalog: true },
    async () => {
      bindPreparedModelRuntimeAuth(owner, { store: { version: 1, profiles: {} } });
      published.owner = owner;
      await expect(
        preparePublishedModelRuntimeChoice({
          ...request,
          cfg: custom,
          sessionEntry: {
            authProfileOverride: profileId,
            authProfileOverrideSource: "user",
            modelProvider: request.provider,
          },
        }),
      ).resolves.toEqual({
        kind: "unavailable",
        message:
          "A runtime is not available for fixture/model: selected personal account is unavailable. Restore that account, or change the explicit or default account selection.",
      });
    },
  );
});

it("keeps keyless host selection after an explicit runtime reset without granting explicit availability", async () => {
  for (const agentRuntimeOverride of [undefined, "claude-cli"]) {
    expect(
      await prepareModelSelectionRuntime({
        ...request,
        cfg: custom,
        catalog: [{ provider: "fixture", id: "model", name: "Model", reasoning: false }],
        sessionEntry: { agentRuntimeOverride },
        rawRuntime: agentRuntimeOverride ? "default" : undefined,
      }),
    ).toMatchObject({
      status: "ready",
      runtime: {
        kind: agentRuntimeOverride ? "clear" : "unchanged",
      },
    });
  }
  expect(
    await preparePublishedModelRuntimeChoice({
      ...request,
      cfg: custom,
      runtimeId: "openclaw",
    }),
  ).toMatchObject({ kind: "unavailable" });
});

it.each(["configured", "literal"] as const)(
  "selects the exact native owner from %s facts and revokes its commit guard",
  async (source) => {
    let current = true;
    const entries = (source === "literal" ? ["model", "fixture/model"] : ["model"]).map((id, i) => {
      const entry: ModelCatalogEntry = { provider: "fixture", id, name: id, reasoning: false };
      if (source !== "configured") {
        entry.nativeRuntime = `native-${i}`;
      }
      return entry;
    });
    const config: OpenClawConfig =
      source === "configured"
        ? {
            agents: {
              defaults: { models: { "fixture/model": { agentRuntime: { id: "native-0" } } } },
            },
          }
        : {};
    const registry = createEmptyPluginRegistry();
    for (const [i, entry] of entries.entries()) {
      registry.agentHarnesses.push({
        pluginId: `native-${i}`,
        source: "fixture",
        harness: {
          id: `native-${i}`,
          label: entry.name,
          authBootstrap: "harness",
          executionEnvironment: "host-only",
          supports: ({ modelId }) => ({ supported: modelId === entry.id }),
          readModelCatalogReadiness: () => ({ accountType: "oauth", authMode: "oauth" }),
          runAttempt: vi.fn(),
        },
      });
    }
    const owner = createModelRuntimeChoiceOwnerFixture(config, () => current, {
      pluginRegistry: registry,
      modelCatalog: { entries, routeVariants: entries },
    });
    bindPreparedModelRuntimeAuth(owner, { store: { version: 1, profiles: {} } });
    published.owner = owner;
    const checks: Array<() => string | undefined> = [];
    for (const [i, entry] of entries.entries()) {
      const result = await prepareModelSelectionRuntime({
        ...request,
        cfg: config,
        model: entry.id,
        catalog: entries,
        thinkingPolicyRequired: false,
      });
      expect(result).toMatchObject({
        status: "ready",
        runtime: { kind: "set", runtime: `native-${i}` },
        harness: { id: `native-${i}`, executionEnvironment: "host-only", label: entry.name },
      });
      if (result.status !== "ready") {
        throw new Error("Native selection failed");
      }
      if (!result.validateRuntimeSelection) {
        throw new Error("Missing commit guard");
      }
      expect(result.validateRuntimeSelection()).toBeUndefined();
      checks.push(result.validateRuntimeSelection);
    }
    current = false;
    for (const validate of checks) {
      expect(validate()).toContain("not available");
    }
  },
);

it.each([true, false])(
  "selects an opt-in harness only when supported with a host default (%s)",
  async (supported) => {
    const cfg: OpenClawConfig = {
      ...custom,
      plugins: { entries: { copilot: { enabled: true } } },
      agents: {
        defaults: { models: { "fixture/model": { agentRuntime: { id: "openclaw" } } } },
      },
    };
    const registry = harnessRegistry("copilot", {
      supports: ({ requestedRuntime }) => ({
        supported: supported && requestedRuntime === "copilot",
      }),
    });
    published.owner = createModelRuntimeChoiceOwnerFixture(cfg, undefined, {
      pluginRegistry: registry,
    });
    const result = await prepareModelSelectionRuntime({
      ...request,
      cfg,
      catalog: published.owner.modelCatalog.entries,
      rawRuntime: "copilot",
      hydrateThinkingCatalog: false,
    });
    if (!supported) {
      expect(result).toMatchObject({ status: "rejected", reason: "invalid-runtime" });
      return;
    }
    expect(result).toMatchObject({
      status: "ready",
      runtime: { kind: "set", runtime: "copilot" },
      harness: { id: "copilot" },
    });
  },
);

it("does not let a retained host pin bypass a forced unavailable native runtime", async () => {
  vi.stubEnv("OPENCLAW_BUILD_PRIVATE_QA", "1");
  vi.stubEnv("OPENCLAW_QA_FORCE_RUNTIME", "codex");
  expect(
    await prepareModelSelectionRuntime({
      ...request,
      cfg: {},
      sessionEntry: { agentRuntimeOverride: "openclaw" },
      catalog: [{ provider: "fixture", id: "model", name: "Model", reasoning: false }],
    }),
  ).toMatchObject({ status: "rejected", reason: "invalid-runtime" });
});

it("validates off-catalog host routes without granting an incompatible runtime", async () => {
  let current = true;
  published.owner = createModelRuntimeChoiceOwnerFixture(custom, () => current);
  const choice = await preparePublishedModelRuntimeChoice({
    ...request,
    cfg: custom,
    model: "off-catalog",
    runtimeId: "openclaw",
  });
  expect(choice.kind).toBe("ready");
  if (choice.kind !== "ready") {
    throw new Error("Configured route unavailable");
  }
  expect(choice.validate()).toBeUndefined();
  expect(
    await preparePublishedModelRuntimeChoice({
      ...request,
      cfg: custom,
      model: "off-catalog",
      runtimeId: "codex",
    }),
  ).toMatchObject({ kind: "unavailable" });
  current = false;
  expect(choice.validate()).toContain("not available");
});

function nativeTestRegistry() {
  const registry = createEmptyPluginRegistry();
  registry.agentHarnesses.push({
    pluginId: "native-test",
    source: "fixture",
    harness: {
      id: "native-test",
      label: "Native test",
      authBootstrap: "harness",
      executionEnvironment: "host-only",
      supports: () => ({ supported: true }),
      readModelCatalogReadiness: () => ({ accountType: "oauth", authMode: "oauth" }),
      runAttempt: vi.fn(),
    },
  });
  return registry;
}

it("does not silently switch from a stored openclaw preference pinned while signed out to a signed-in native runtime", async () => {
  const apiEntry: ModelCatalogEntry = {
    provider: "fixture",
    id: "model",
    name: "Model",
    reasoning: false,
    api: "openai-completions",
    baseUrl: "https://custom.invalid/v1",
  };
  const nativeEntry: ModelCatalogEntry = { ...apiEntry, nativeRuntime: "native-test" };
  const registry = nativeTestRegistry();
  const owner = createModelRuntimeChoiceOwnerFixture({}, () => true, {
    pluginRegistry: registry,
    // Prepared snapshots publish the native row as primary; picker catalogs
    // may still list the API row first for the same model.
    modelCatalog: { entries: [nativeEntry], routeVariants: [apiEntry, nativeEntry] },
  });
  // The API route has no credential; only the native (subscription) route is
  // signed in. The stored openclaw preference is still the user's chosen
  // runtime, so selection must fail with sign-in guidance for that runtime
  // instead of silently switching to the native one.
  bindPreparedModelRuntimeAuth(owner, { store: { version: 1, profiles: {} } });
  published.owner = owner;
  const selection = await prepareModelSelectionRuntime({
    ...request,
    cfg: {},
    catalog: [apiEntry, nativeEntry],
    sessionEntry: { agentRuntimeOverride: "openclaw" },
    thinkingPolicyRequired: false,
  });
  expect(selection).toEqual({
    status: "rejected",
    reason: "invalid-runtime",
    message:
      'Runtime "openclaw" is not available for fixture/model: sign-in needed. Connect its provider account, or choose another model.',
  });
});

it("validates a stored openclaw preference against the runtime the model's config declares", async () => {
  // Live: Muse models declare agentRuntime "muse" in config; no catalog row carries nativeRuntime.
  const cfg = {
    agents: { defaults: { models: { "fixture/model": { agentRuntime: { id: "native-test" } } } } },
  } as OpenClawConfig;
  const entry: ModelCatalogEntry = { provider: "fixture", id: "model", name: "Model" };
  const owner = createModelRuntimeChoiceOwnerFixture(cfg, () => true, {
    pluginRegistry: nativeTestRegistry(),
    modelCatalog: { entries: [entry], routeVariants: [entry] },
  });
  bindPreparedModelRuntimeAuth(owner, { store: { version: 1, profiles: {} } });
  published.owner = owner;
  const selection = await prepareModelSelectionRuntime({
    ...request,
    cfg,
    catalog: [entry],
    sessionEntry: { agentRuntimeOverride: "openclaw" },
    thinkingPolicyRequired: false,
  });
  expect(selection).toMatchObject({ status: "rejected", reason: "invalid-runtime" });
});

// Session rows written by earlier releases can carry the "no preference" runtime
// values, unnormalized spellings, legacy aliases, or no runtime at all. Re-selection
// must read each one with the meaning it had when it was stored.
it.each([
  { stored: undefined, expected: "native-test" },
  { stored: "auto", expected: "native-test" },
  { stored: "default", expected: "native-test" },
  { stored: " Auto ", expected: "native-test" },
  { stored: "pi", expected: "rejected" },
  { stored: "OpenClaw", expected: "rejected" },
] as const)(
  "reads a stored runtime override $stored from an existing session row",
  async ({ stored, expected }) => {
    const apiEntry: ModelCatalogEntry = {
      provider: "fixture",
      id: "model",
      name: "Model",
      reasoning: false,
      api: "openai-completions",
      baseUrl: "https://custom.invalid/v1",
    };
    const nativeEntry: ModelCatalogEntry = { ...apiEntry, nativeRuntime: "native-test" };
    const registry = nativeTestRegistry();
    const owner = createModelRuntimeChoiceOwnerFixture({}, () => true, {
      pluginRegistry: registry,
      modelCatalog: { entries: [nativeEntry], routeVariants: [apiEntry, nativeEntry] },
    });
    // Only the native route is signed in.
    bindPreparedModelRuntimeAuth(owner, { store: { version: 1, profiles: {} } });
    published.owner = owner;
    const storedRow: SessionEntry = {
      sessionId: "stored-session",
      updatedAt: 0,
      providerOverride: "fixture",
      modelOverride: "model",
      ...(stored !== undefined ? { agentRuntimeOverride: stored } : {}),
    };
    const selection = await prepareModelSelectionRuntime({
      ...request,
      cfg: {},
      catalog: [apiEntry, nativeEntry],
      sessionEntry: storedRow,
      thinkingPolicyRequired: false,
    });
    if (expected === "rejected") {
      expect(selection).toMatchObject({
        status: "rejected",
        message: expect.stringContaining('Runtime "openclaw" is not available'),
      });
    } else {
      expect(selection).toMatchObject({
        status: "ready",
        runtime: { kind: "set", runtime: expected },
      });
    }
  },
);

it("keeps a stored openclaw preference when its route is still signed in", async () => {
  const apiEntry: ModelCatalogEntry = {
    provider: "fixture",
    id: "model",
    name: "Model",
    reasoning: false,
    api: "openai-completions",
    baseUrl: "https://custom.invalid/v1",
  };
  const nativeEntry: ModelCatalogEntry = { ...apiEntry, nativeRuntime: "native-test" };
  const registry = nativeTestRegistry();
  const owner = createModelRuntimeChoiceOwnerFixture({}, () => true, {
    pluginRegistry: registry,
    modelCatalog: { entries: [nativeEntry], routeVariants: [apiEntry, nativeEntry] },
  });
  // Both routes are signed in: the API profile exists and the native account
  // is observed. A stored openclaw preference is a deliberate choice here and
  // must keep winning over the native alternative.
  bindPreparedModelRuntimeAuth(owner, {
    store: {
      version: 1,
      profiles: {
        "fixture:default": { type: "token", provider: "fixture", token: "synthetic-token" },
      },
    },
  });
  published.owner = owner;
  const selection = await prepareModelSelectionRuntime({
    ...request,
    cfg: {},
    catalog: [apiEntry, nativeEntry],
    sessionEntry: { agentRuntimeOverride: "openclaw" },
    thinkingPolicyRequired: false,
  });
  expect(selection).toMatchObject({ status: "ready" });
  if (selection.status === "ready") {
    expect(selection.runtime).toEqual({ kind: "set", runtime: "openclaw" });
  }
});

it("does not let a stored native runtime that cannot serve the selected model block a model-only switch", async () => {
  // A chat pinned to a provider's native runtime (for example Muse for meta/*)
  // switches to another provider's API model with a plain /model.
  const otherEntry: ModelCatalogEntry = {
    provider: "other",
    id: "chat",
    name: "Chat",
    reasoning: false,
    api: "openai-completions",
    baseUrl: "https://other.invalid/v1",
  };
  const nativeEntry: ModelCatalogEntry = {
    provider: "fixture",
    id: "model",
    name: "Model",
    reasoning: false,
    api: "openai-completions",
    baseUrl: "https://custom.invalid/v1",
    nativeRuntime: "native-test",
  };
  const registry = createEmptyPluginRegistry();
  registry.agentHarnesses.push({
    pluginId: "native-test",
    source: "fixture",
    harness: {
      id: "native-test",
      label: "Native test",
      authBootstrap: "harness",
      executionEnvironment: "host-only",
      supports: (ctx) =>
        ctx.provider === "fixture" ? { supported: true } : { supported: false, reason: "fixture" },
      readModelCatalogReadiness: () => ({ accountType: "oauth", authMode: "oauth" }),
      runAttempt: vi.fn(),
    },
  });
  // Session runtime compatibility sees registered harnesses as Gateway plugins do.
  setActivePluginRegistry(registry);
  try {
    const owner = createModelRuntimeChoiceOwnerFixture({}, () => true, {
      pluginRegistry: registry,
      modelCatalog: {
        entries: [otherEntry, nativeEntry],
        routeVariants: [otherEntry, nativeEntry],
      },
    });
    bindPreparedModelRuntimeAuth(owner, {
      store: {
        version: 1,
        profiles: {
          "other:default": { type: "token", provider: "other", token: "synthetic-token" },
        },
      },
    });
    published.owner = owner;
    const selection = await prepareModelSelectionRuntime({
      ...request,
      provider: "other",
      model: "chat",
      cfg: {},
      catalog: [otherEntry, nativeEntry],
      sessionEntry: { agentRuntimeOverride: "native-test" },
      thinkingPolicyRequired: false,
    });
    expect(selection).toMatchObject({
      status: "ready",
      runtime: { kind: "set", runtime: "openclaw" },
    });
  } finally {
    clearActivePluginRegistry();
  }
});

it.each(["implicit", "configured"] as const)(
  "admits a %s native-only model for spawn with its catalog capabilities",
  async (routing) => {
    // Only the native runtime lists this model; no API row can materialize it.
    const entry: ModelCatalogEntry = {
      provider: "fixture",
      id: "native-only",
      name: "Native only",
      reasoning: false,
      input: ["text"],
      contextWindow: 65_536,
      nativeRuntime: "native-test",
    };
    const cfg: OpenClawConfig =
      routing === "configured"
        ? {
            agents: {
              defaults: {
                models: { "fixture/native-only": { agentRuntime: { id: "native-test" } } },
              },
            },
          }
        : {};
    const registry = createEmptyPluginRegistry();
    registry.agentHarnesses.push({
      pluginId: "native-test",
      source: "fixture",
      harness: {
        id: "native-test",
        label: "Native test",
        authBootstrap: "harness",
        supports: () => ({ supported: true }),
        readModelCatalogReadiness: () => ({ accountType: "oauth" }),
        runAttempt: vi.fn(),
      },
    });
    const owner = createModelRuntimeChoiceOwnerFixture(cfg, () => true, {
      pluginRegistry: registry,
      modelCatalog: { entries: [entry], routeVariants: [entry] },
    });
    bindPreparedModelRuntimeAuth(owner, { store: { version: 1, profiles: {} } });
    published.owner = owner;
    expect(
      await prepareModelChoice({
        cfg,
        agentId: "main",
        raw: "fixture/native-only",
        source: "override",
      }),
    ).toMatchObject({
      kind: "resolved",
      ref: { provider: "fixture", model: "native-only" },
      model: {
        provider: "fixture",
        id: "native-only",
        reasoning: false,
        input: ["text"],
        contextWindow: 65_536,
        maxTokens: 32_768,
      },
    });
  },
);

it("renews an implicit native observation only when catalog preparation is allowed", async () => {
  // This choice also runs inside config write locks; native discovery there needs its own decision.
  const entry: ModelCatalogEntry = {
    provider: "fixture",
    id: "model",
    name: "Model",
    reasoning: false,
    nativeRuntime: "native-test",
  };
  const registry = createEmptyPluginRegistry();
  let ready = false;
  registry.agentHarnesses.push({
    pluginId: "native-test",
    source: "fixture",
    harness: {
      id: "native-test",
      label: "Native test",
      authBootstrap: "harness",
      supports: () => ({ supported: true }),
      // Another agent's turn retired the client that produced this observation.
      readModelCatalogReadiness: () => (ready ? { accountType: "oauth" } : undefined),
      loadModelCatalog: async () => [entry],
      runAttempt: vi.fn(),
    },
  });
  const reload = vi.fn(async () => {
    ready = true;
    return { entries: [entry], routeVariants: [entry] };
  });
  const owner = {
    ...createModelRuntimeChoiceOwnerFixture({}, () => true, {
      pluginRegistry: registry,
      modelCatalog: { entries: [entry], routeVariants: [entry] },
    }),
    loadNativeModelCatalog: reload,
  };
  bindPreparedModelRuntimeAuth(owner, { store: { version: 1, profiles: {} } });
  published.owner = owner;
  expect(
    await preparePublishedModelRuntimeChoice({ ...request, cfg: {}, runtimeId: "native-test" }),
  ).toMatchObject({
    kind: "unavailable",
    message: expect.stringContaining("Refresh the model catalog and choose again"),
  });
  expect(reload).not.toHaveBeenCalled();
  expect(
    await preparePublishedModelRuntimeChoice({
      ...request,
      cfg: {},
      useConfiguredRuntime: true,
      prepareNativeCatalog: (operation) => operation(),
    }),
  ).toMatchObject({ kind: "ready", runtimeId: "native-test" });
  expect(reload).toHaveBeenCalledWith({
    provider: "fixture",
    modelId: "model",
    runtime: "native-test",
  });
});
