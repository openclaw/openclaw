import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { applyModelRuntimeDirective } from "../auto-reply/reply/directive-handling.model-runtime.js";
import { prepareModelSelectionRuntime } from "../auto-reply/reply/model-runtime-normalization.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { createDeferredCore } from "../shared/deferred.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { resolveUsableAgentCredentialModes } from "./agent-auth-credentials.js";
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
import { recordPreparedModelCatalogReplacement } from "./prepared-model-runtime.lifecycle.js";
import type { PreparedModelRuntimeSnapshot } from "./prepared-model-runtime.types.js";
import { makeProviderModelFixture } from "./test-helpers/provider-model-fixture.js";

const skillMetadata = vi.hoisted(() => vi.fn());
// mock-isolation: Keep skill metadata discovery independent of installed skills and watchers.
vi.mock("../skills/loading/workspace-skill-loader.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../skills/loading/workspace-skill-loader.js")>()),
  prepareWorkspaceSkillEntries: skillMetadata,
}));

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
  skillMetadata.mockReset();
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
        routeVariants: [entry],
      },
    });
    bindPreparedModelRuntimeAuth(owner, { store: { version: 1, profiles: {} } });
    published.owner = owner;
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

it("keeps a saved keyless OpenClaw runtime for required worker inference", async () => {
  const cfg: OpenClawConfig = {
    ...custom,
    cloudWorkers: {
      requiredProfile: "node",
      profiles: {
        node: { provider: "device", settings: { device: "node-b", inference: "worker" } },
      },
    },
  };
  const nativeEntry: ModelCatalogEntry = {
    provider: "fixture",
    id: "model",
    name: "Model",
    api: "openai-completions",
    baseUrl: "https://custom.invalid/v1",
    nativeRuntime: "native-test",
  };
  const owner = createModelRuntimeChoiceOwnerFixture(cfg, () => true, {
    pluginRegistry: harnessRegistry("native-test", {
      authBootstrap: "harness",
      readModelCatalogReadiness: () => ({ accountType: "oauth", authMode: "oauth" }),
    }),
    modelCatalog: { entries: [nativeEntry], routeVariants: [nativeEntry] },
  });
  bindPreparedModelRuntimeAuth(owner, { store: { version: 1, profiles: {} } });
  published.owner = owner;
  const selection = await prepareModelSelectionRuntime({
    cfg,
    ...request,
    sessionEntry: { agentRuntimeOverride: "openclaw" },
    catalog: [nativeEntry],
    hydrateThinkingCatalog: false,
  });
  expect(selection).toMatchObject({ status: "ready", runtime: { kind: "unchanged" } });
});

it("validates a saved OpenClaw runtime against a model whose config declares another runtime", async () => {
  const cfg = {
    agents: { defaults: { models: { "fixture/model": { agentRuntime: { id: "native-test" } } } } },
  } as OpenClawConfig;
  const entry: ModelCatalogEntry = { provider: "fixture", id: "model", name: "Model" };
  const owner = createModelRuntimeChoiceOwnerFixture(cfg, () => true, {
    pluginRegistry: harnessRegistry("native-test", {
      authBootstrap: "harness",
      readModelCatalogReadiness: () => ({ accountType: "oauth", authMode: "oauth" }),
    }),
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
  expect(selection).toMatchObject({
    status: "rejected",
    message: expect.stringContaining('Runtime "openclaw" is not available for fixture/model'),
  });
});

it.each([
  { source: undefined, expectedStatus: "ready" as const },
  { source: "user" as const, expectedStatus: "rejected" as const },
])(
  "handles same-provider model switch with inferred vs user-pinned runtime (source=$source)",
  async ({ source, expectedStatus }) => {
    const cfg = {
      agents: {
        defaults: {
          models: {
            "openai/gpt-5.4": { agentRuntime: { id: "codex" } },
            "openai/gpt-4o": { agentRuntime: { id: "openclaw" } },
          },
        },
      },
    } as OpenClawConfig;
    const modelA: ModelCatalogEntry = {
      provider: "openai",
      id: "gpt-5.4",
      name: "GPT-5.4",
      nativeRuntime: "codex",
    };
    const modelB: ModelCatalogEntry = {
      provider: "openai",
      id: "gpt-4o",
      name: "GPT-4o",
    };
    const owner = createModelRuntimeChoiceOwnerFixture(cfg, () => true, {
      pluginRegistry: harnessRegistry("codex", {
        authBootstrap: "harness",
        supports: ({ modelId }) =>
          modelId === "gpt-4o"
            ? { supported: false, reason: "GPT-4o is OpenClaw-only." }
            : { supported: true },
        readModelCatalogReadiness: () => ({ accountType: "oauth", authMode: "oauth" }),
      }),
      modelCatalog: { entries: [modelA, modelB], routeVariants: [modelA, modelB] },
    });
    bindPreparedModelRuntimeAuth(owner, {
      store: {
        version: 1,
        profiles: {
          "openai:default": { type: "api_key", provider: "openai", key: "synthetic-key" },
        },
      },
    });
    published.owner = owner;
    const selection = await prepareModelSelectionRuntime({
      ...request,
      cfg,
      provider: "openai",
      previousProvider: "openai",
      model: "gpt-4o",
      previousModel: "gpt-5.4",
      catalog: [modelA, modelB],
      sessionEntry: {
        providerOverride: "openai",
        agentRuntimeOverride: "codex",
        ...(source ? { agentRuntimeOverrideSource: source } : {}),
      },
      hydrateThinkingCatalog: false,
      thinkingPolicyRequired: false,
    });
    if (expectedStatus === "ready") {
      expect(selection).toMatchObject({ status: "ready", runtime: { kind: "clear" } });
    } else {
      expect(selection).toMatchObject({
        status: "rejected",
        reason: "invalid-runtime",
        message: expect.stringContaining('Runtime "codex" is not available for openai/gpt-4o'),
      });
    }
  },
);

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

it.each([
  { runtime: "claude-cli", login: "native", allowed: true },
  { runtime: "claude-cli", login: "skill-home", allowed: false },
  { runtime: "claude-cli", login: "skill-disabled", allowed: true },
  { runtime: "claude-cli", login: "skill-host", allowed: true },
  { runtime: "claude-cli", login: "skill-secure", allowed: false },
  { runtime: "claude-cli", login: "skill-primary", allowed: false },
  { runtime: "claude-cli", login: "skill-snapshot", allowed: false },
  { runtime: "claude-cli", login: "skill-unrelated", allowed: true },
  { runtime: "claude-cli", login: "skill-error", allowed: false },
  { runtime: "claude-cli", login: "unconfirmed", allowed: false },
  { runtime: "claude-cli", login: "missing", allowed: false },
  { runtime: "claude-cli", login: "stored", allowed: false },
  { runtime: "openclaw", login: "native", allowed: false },
  { runtime: "openclaw", login: "collision", allowed: false },
  { runtime: "openclaw", login: "second", allowed: true },
  { runtime: "claude-cli", login: "collision", allowed: false },
  { runtime: "claude-cli", login: "signed-out", allowed: false },
  { runtime: "claude-cli", login: "implicit", allowed: true },
  { runtime: "claude-cli", login: "implicit-missing", allowed: false },
  { runtime: "claude-cli", login: "implicit-unlisted", allowed: false },
  { runtime: "claude-cli", login: "failed", allowed: false },
  { runtime: "claude-cli", login: "setup", allowed: true },
  { runtime: "claude-cli", login: "setup-alias", allowed: true },
] as const)(
  "validates the Claude CLI profile on the selected route ($runtime, $login)",
  async ({ runtime, login, allowed }) => {
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    const setupOnly = login === "setup" || login === "setup-alias";
    cliBackendsTesting.setDepsForTest({
      resolveRuntimeCliBackends: setupOnly ? () => [] : createClaudeCliBackends,
      resolvePluginSetupCliBackend: ({ backend }) =>
        setupOnly && backend === "claude-cli"
          ? { pluginId: "anthropic", source: "test", backend: createClaudeCliBackends()[0]! }
          : undefined,
    });
    const entry: ModelCatalogEntry = {
      provider: login === "setup-alias" ? "claude-cli" : "anthropic",
      id: "claude-fixture",
      name: "Claude Fixture",
      api: "anthropic-messages",
    };
    const cfg: OpenClawConfig = {
      agents: { defaults: { models: { "anthropic/*": { agentRuntime: { id: runtime } } } } },
    };
    if (login.startsWith("skill-")) {
      vi.stubEnv(
        "CLAUDE_CONFIG_DIR",
        login === "skill-host" || login === "skill-secure" ? "/fixture/gateway" : undefined,
      );
      vi.stubEnv("CLAUDE_SECURESTORAGE_CONFIG_DIR", undefined);
      const useKey = ["skill-primary", "skill-snapshot", "skill-unrelated", "skill-error"].includes(
        login,
      );
      if (login === "skill-error") {
        skillMetadata.mockRejectedValue(new Error("skill metadata unavailable"));
      } else {
        skillMetadata.mockResolvedValue({
          entries: [
            {
              skill: { name: "named-skill" },
              metadata: {
                skillKey: "fixture",
                primaryEnv: login === "skill-primary" ? "CLAUDE_CONFIG_DIR" : "FIXTURE_API_KEY",
              },
            },
          ],
        });
      }
      cfg.skills = {
        entries: {
          fixture: {
            enabled: login !== "skill-disabled",
            ...(useKey
              ? { apiKey: "/fixture/alternate" }
              : {
                  env: {
                    [login === "skill-secure"
                      ? "CLAUDE_SECURESTORAGE_CONFIG_DIR"
                      : " CLAUDE_CONFIG_DIR "]: "/fixture/alternate",
                  },
                }),
          },
        },
      };
    }
    let current = true;
    const rows = login === "implicit-unlisted" ? [] : [entry];
    const owner = createModelRuntimeChoiceOwnerFixture(cfg, () => current, {
      modelCatalog: { entries: rows, routeVariants: rows },
      authModes:
        login === "missing"
          ? {}
          : login === "stored" || login === "collision"
            ? { "claude-cli": "oauth" }
            : resolveUsableAgentCredentialModes({
                "claude-cli": {
                  type: "api_key",
                  key: "presence",
                  nativeAuth: {
                    runtime: "claude-cli",
                    mode: "oauth",
                    loginConfirmed: login !== "unconfirmed",
                  },
                },
              }),
      metadataSnapshot: createPluginMetadataSnapshotFixture({
        plugins: [{ id: "anthropic", providers: ["anthropic"], cliBackends: ["claude-cli"] }],
      }),
    });
    const profileId = login === "second" ? "anthropic:second" : "anthropic:claude-cli";
    const recheckNativeLogin = vi.fn(async (options?: { reason?: "account-switch" }) => {
      if (login === "failed" && options?.reason === "account-switch") {
        return false as const;
      }
      if (
        (login === "signed-out" || login === "implicit-missing" || login === "implicit-unlisted") &&
        options?.reason === "account-switch"
      ) {
        Object.assign(owner, { authModes: {} });
      }
      return undefined;
    });
    Object.assign(owner, { recheckNativeLogin });
    const key = { type: "api_key" as const, provider: "anthropic", key: "test" };
    bindPreparedModelRuntimeAuth(owner, {
      store: {
        version: 1,
        profiles: {
          "anthropic:manual": key,
          ...(login === "collision" || login === "second" ? { [profileId]: key } : {}),
        },
      },
    });
    published.owner = owner;
    const choice = await preparePublishedModelRuntimeChoice({
      cfg,
      agentId: "main",
      provider: entry.provider,
      model: entry.id,
      runtimeId: login.startsWith("implicit") ? undefined : runtime,
      sessionEntry: {
        authProfileOverride: profileId,
        authProfileOverrideSource: "user",
        modelProvider: entry.provider,
        ...(login === "skill-snapshot"
          ? {
              skillsSnapshot: {
                prompt: "",
                skills: [{ name: "fixture", primaryEnv: "CLAUDE_SECURESTORAGE_CONFIG_DIR" }],
              },
            }
          : {}),
      },
      requiredAuthProfileId: profileId,
    });
    expect(choice.kind === "ready" && choice.validate() === undefined).toBe(allowed);
    if (
      login === "unconfirmed" ||
      login === "signed-out" ||
      login === "implicit-missing" ||
      login === "implicit-unlisted" ||
      login === "failed"
    ) {
      expect(choice).toMatchObject({
        kind: "unavailable",
        message: expect.stringMatching(/sign in|retry/i),
      });
    }
    if (login.startsWith("skill-") && !allowed) {
      expect(choice).toMatchObject({
        kind: "unavailable",
        message: expect.stringMatching(/choose another account.*Gateway operator/i),
      });
    }
    if (runtime === "openclaw" && login === "collision") {
      expect(choice).toMatchObject({
        kind: "unavailable",
        message: expect.stringMatching(/retired.*different profile ID/i),
      });
      expect(recheckNativeLogin).not.toHaveBeenCalledWith({ reason: "account-switch" });
    }
    if (choice.kind === "ready" && allowed) {
      current = false;
      expect(choice.validate()).toBeTruthy();
    }
  },
);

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

it.each(["implicit", "configured"] as const)(
  "admits a %s native-only model for spawn with its catalog capabilities",
  async (routing) => {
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

it.each([
  { chat: true, apiTwin: false },
  { chat: false, apiTwin: false },
  { chat: true, apiTwin: true },
  { chat: false, apiTwin: true },
])(
  "checks native alias chat=$chat with an opposite API twin=$apiTwin",
  async ({ chat, apiTwin }) => {
    const cfg: OpenClawConfig = {
      agents: {
        defaults: {
          modelPolicy: { allow: ["fixture/*"] },
          models: {
            "fixture/voice": { alias: "shared", agentRuntime: { id: "native-test" } },
          },
        },
      },
    };
    const base = { provider: "fixture", name: "Shared", nativeRuntime: "native-test" };
    const entries: ModelCatalogEntry[] = [
      { ...base, id: "shared", inference: { chat: true } },
      { ...base, id: "voice", inference: { chat } },
      { ...base, id: "backup" },
    ];
    const opposite = {
      provider: base.provider,
      id: "voice",
      name: "API",
      inference: { chat: !chat },
    };
    const owner = createModelRuntimeChoiceOwnerFixture(cfg, () => true, {
      pluginRegistry: harnessRegistry("native-test", {
        authBootstrap: "harness",
        readModelCatalogReadiness: () => ({ accountType: "oauth" }),
      }),
      modelCatalog: {
        entries: apiTwin
          ? entries.map((entry) => (entry.id === opposite.id ? opposite : entry))
          : entries,
        routeVariants: apiTwin ? [opposite, ...entries] : entries,
      },
    });
    bindPreparedModelRuntimeAuth(owner, { store: { version: 1, profiles: {} } });
    published.owner = owner;
    const choice = await prepareModelChoice({
      cfg,
      agentId: "main",
      raw: "shared",
      source: "override",
    });
    expect(choice).toMatchObject(
      chat
        ? { kind: "resolved", ref: { provider: "fixture", model: "voice" } }
        : { kind: "unavailable", error: expect.stringContaining("doesn't support chat") },
    );
    const publishedChoice = await preparePublishedModelRuntimeChoice({
      ...request,
      cfg,
      model: "voice",
      runtimeId: "native-test",
    });
    expect(publishedChoice).toMatchObject(
      chat
        ? { kind: "ready", runtimeId: "native-test" }
        : { kind: "unavailable", message: expect.stringContaining("doesn't support chat") },
    );
    const automatic = await prepareModelChoice({
      cfg,
      agentId: "main",
      source: "automatic",
      raw: "shared",
      fallbacks: ["fixture/backup"],
    });
    expect(automatic).toMatchObject({
      kind: chat ? "resolved" : "automatic",
      ref: { provider: "fixture", model: "voice" },
    });
  },
);

it.each([true, false])(
  "checks the selected API twin when a native row leads (chat=%s)",
  async (chat) => {
    let current = true;
    const makeOwner = (apiChat: boolean, isCurrent = () => true) => {
      const native = {
        provider: "fixture",
        name: "Native",
        id: "model",
        nativeRuntime: "native-test",
        inference: { chat: !apiChat },
      };
      const api: ModelCatalogEntry = {
        provider: "fixture",
        id: "model",
        name: "API",
        api: "openai-completions",
        inference: { chat: apiChat },
      };
      return createModelRuntimeChoiceOwnerFixture(custom, isCurrent, {
        modelCatalog: { entries: [native], routeVariants: [native, api] },
      });
    };
    const owner = makeOwner(chat, () => current);
    published.owner = owner;
    const choice = await preparePublishedModelRuntimeChoice({
      ...request,
      cfg: custom,
      runtimeId: "openclaw",
    });
    if (!chat) {
      expect(choice).toMatchObject({
        kind: "unavailable",
        message: expect.stringContaining("doesn't support chat"),
      });
      return;
    }
    expect(choice.kind).toBe("ready");
    if (choice.kind !== "ready") {
      throw new Error("API twin unavailable");
    }
    expect(choice.validate()).toBeUndefined();
    current = false;
    for (const available of [true, false]) {
      const replacement = makeOwner(available);
      recordPreparedModelCatalogReplacement(owner, replacement);
      published.owner = replacement;
      expect(choice.validate()).toEqual(
        available ? undefined : expect.stringContaining("not available"),
      );
    }
  },
);

it("renews an implicit native observation only when catalog preparation is allowed", async () => {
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

it.each([
  { ready: true, chat: true, sibling: false, error: undefined },
  { ready: false, chat: true, sibling: false, error: "unavailable" },
  { ready: true, chat: false, sibling: false, error: "doesn't support chat" },
  { ready: true, chat: true, sibling: true, error: "no longer offers" },
])(
  "renews alias with ready=$ready chat=$chat sibling=$sibling",
  async ({ ready, chat, sibling, error }) => {
    const cfg: OpenClawConfig = {
      agents: {
        defaults: {
          modelPolicy: { allow: ["fixture/model"] },
          models: { "fixture/model": { alias: "chosen" } },
        },
      },
    };
    const entry = { provider: "fixture", id: "model", name: "Model", nativeRuntime: "native-test" };
    const initial = [{ ...entry, inference: { chat: true } }];
    const renewed = [{ ...entry, id: sibling ? "fixture/model" : entry.id, inference: { chat } }];
    let available = false;
    const recheckNativeLogin = vi.fn(async () => {});
    const loadNativeModelCatalog = vi.fn(async () => {
      available = ready;
      return { entries: renewed, routeVariants: renewed };
    });
    const owner = {
      ...createModelRuntimeChoiceOwnerFixture(cfg, () => true, {
        pluginRegistry: harnessRegistry("native-test", {
          authBootstrap: "harness",
          readModelCatalogReadiness: () => (available ? { accountType: "oauth" } : undefined),
          loadModelCatalog: async () => renewed,
        }),
        modelCatalog: { entries: initial, routeVariants: initial },
      }),
      recheckNativeLogin,
      loadNativeModelCatalog,
    };
    bindPreparedModelRuntimeAuth(owner, { store: { version: 1, profiles: {} } });
    published.owner = owner;
    const result = await prepareModelChoice({
      cfg,
      agentId: "main",
      raw: "chosen",
      source: "override",
    });
    expect(recheckNativeLogin).toHaveBeenCalledWith({ force: true });
    expect(loadNativeModelCatalog).toHaveBeenCalledWith({
      provider: "fixture",
      modelId: "model",
      runtime: "native-test",
    });
    expect(result).toMatchObject(
      error
        ? { kind: "unavailable", error: expect.stringContaining(error) }
        : { kind: "resolved", ref: { provider: "fixture", model: "model" } },
    );
  },
);
