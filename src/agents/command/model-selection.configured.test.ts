import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { ModelDefinitionConfig, ModelProviderConfig } from "../../config/types.models.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createWarnLogCapture } from "../../logging/test-helpers/warn-log-capture.js";
import { createPluginMetadataSnapshotFixture } from "../../plugins/plugin-metadata.test-support.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { withPluginRuntimeGenerationScope } from "../../plugins/runtime/generation-scope.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { observeMainThreadSql } from "../../test-utils/main-thread-sql-spies.test-support.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import {
  TURN_MODEL_DEFAULT_REF,
  TURN_MODEL_DIFFERENTIAL_FIXTURES,
  TURN_MODEL_OVERRIDE_REF,
  turnModelRefLabel,
} from "../../test-utils/turn-model-selection-differential.js";
import { createTestOperatorAuthority } from "../admitted-run-context.test-support.js";
import * as authProfiles from "../auth-profiles/store-runtime.js";
import * as harnessRuntime from "../harness/runtime-plugin.js";
import { loadManifestModelCatalog } from "../model-catalog.js";
import {
  getAdmittedOrPublishedModelCatalogEntries,
  loadProviderScopedThinkingCatalog,
} from "../model-catalog.runtime.js";
import type { ModelCatalogEntry } from "../model-catalog.types.js";
import * as modelProfiles from "../model-profile-selection.js";
import { buildConfiguredModelCatalog } from "../model-selection-shared.js";
import * as modelThinking from "../model-thinking-default.js";
import { prepareOperatorModelPolicy } from "../operator-model-policy.js";
import {
  createSubagentRunRecord,
  taskCompletionEvents,
} from "../subagent-test-fixtures.test-helpers.js";
import { subagentRuns } from "../subagents/registry/subagent-registry-memory.js";
import { resolveCommandAuthProfileSelection } from "./attempt-auth-selection.js";
import * as sessionPersistence from "./attempt-execution.shared.js";
import { resolveEmbeddedModelSelection } from "./model-selection.js";

vi.mock("../model-catalog.js", { spy: true });
vi.mock("../model-catalog.runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../model-catalog.runtime.js")>();
  return {
    ...actual,
    getAdmittedOrPublishedModelCatalogEntries: vi.fn().mockReturnValue([]),
    loadProviderScopedThinkingCatalog: vi.fn().mockResolvedValue([]),
  };
});

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const sessionKey = "agent:main:subagent:configured-selection";

function configuredModel(id: string): ModelDefinitionConfig {
  return {
    ...modelFacts(id),
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    maxTokens: 1024,
  };
}

function modelFacts(id: string) {
  return { id, name: id, reasoning: false, input: ["text" as const] };
}

function catalogEntry(provider: string, id: string): ModelCatalogEntry {
  return {
    ...modelFacts(id),
    provider,
    api: "openai-completions",
    baseUrl: `https://${provider}.invalid/v1`,
  };
}

function automaticEntry(model = "child"): SessionEntry {
  return {
    ...sessionEntry({ providerOverride: "custom", modelOverride: model }),
    modelOverrideSource: "auto",
    modelOverrideRouteResolution: "resolved",
    modelOverrideFallbackOriginProvider: "custom",
    modelOverrideFallbackOriginModel: model,
  };
}

function sessionEntry(overrides: Partial<SessionEntry> = {}): SessionEntry {
  return { sessionId: "configured-child", updatedAt: 1, ...overrides };
}

function customCatalog(...models: string[]) {
  return models.map((model) => catalogEntry("custom", model));
}

function expectedRoute(model: string, provider = "custom") {
  return { provider, model, requestedRouteResolution: "resolved" };
}

beforeEach(() => {
  vi.spyOn(harnessRuntime, "ensureSelectedAgentHarnessPlugin").mockResolvedValue(undefined);
  vi.spyOn(sessionPersistence, "persistAgentSession").mockImplementation(async (params) => {
    const saved = structuredClone(params.entry);
    params.sessionStore[params.sessionKey] = saved;
    return saved;
  });
});

afterEach(() => vi.restoreAllMocks());

function createFixture(options: { manifestOwner?: boolean; sessionKey?: string } = {}) {
  const key = options.sessionKey ?? sessionKey;
  const workspaceDir = tempDirs.make("command-configured-selection-");
  const defaults: NonNullable<NonNullable<OpenClawConfig["agents"]>["defaults"]> = {
    model: { primary: "custom/base" },
    modelPolicy: { allow: ["custom/manual"] },
  };
  const custom: ModelProviderConfig = {
    api: "openai-completions",
    baseUrl: "https://custom.invalid/v1",
    agentRuntime: { id: "openclaw" },
    models: ["base", "child", "manual"].map(configuredModel),
  };
  const cfg: OpenClawConfig = {
    agents: { entries: { main: { workspace: workspaceDir } }, defaults },
    models: { providers: { custom } },
  };
  const metadataSnapshot = createPluginMetadataSnapshotFixture({
    plugins: options.manifestOwner
      ? [
          {
            id: "custom-catalog",
            providers: ["custom"],
            modelCatalog: {
              providers: { custom: { models: [{ id: "child", name: "Manifest child" }] } },
            },
          },
        ]
      : [],
  });
  const registry = createEmptyPluginRegistry();
  const store: Record<string, SessionEntry> = { [key]: automaticEntry() };
  const entry = () => expectDefined(store[key], "configured selection fixture session");
  const inventory = vi.mocked(loadManifestModelCatalog).mockImplementation(() => {
    throw new Error("Configured selection must not require unrelated manifest inventory");
  });
  const select = (overrides: Partial<Parameters<typeof resolveEmbeddedModelSelection>[0]> = {}) =>
    withPluginRuntimeGenerationScope({ metadataSnapshot, pluginRegistry: registry }, () =>
      resolveEmbeddedModelSelection({
        cfg,
        opts: { message: "Select the configured child", allowModelOverride: false },
        sessionEntry: entry(),
        sessionStore: store,
        sessionKey: key,
        sessionId: entry().sessionId,
        storePath: path.join(workspaceDir, "sessions.json"),
        sessionAgentId: "main",
        workspaceDir,
        pluginsEnabled: true,
        manifestMetadataSnapshot: metadataSnapshot,
        modelManifestContext: { manifestPlugins: metadataSnapshot },
        configuredThinkingCatalog: buildConfiguredModelCatalog({
          cfg,
          manifestPlugins: metadataSnapshot,
        }),
        isSubagentLane: true,
        suppressVisibleSessionEffects: false,
        runContext: {},
        ...overrides,
      }),
    );
  const unchanged = (overrides: Parameters<typeof select>[0] = {}) => {
    const before = structuredClone({ cfg, store });
    return select(overrides).finally(() => expect({ cfg, store }).toEqual(before));
  };
  const userSelection = (model: string, provider = "custom", extra: Partial<SessionEntry> = {}) => {
    store[key] = sessionEntry({
      providerOverride: provider,
      modelOverride: model,
      modelOverrideSource: "user",
      ...extra,
    });
  };
  return {
    cfg,
    workspaceDir,
    defaults,
    custom,
    store,
    entry,
    inventory,
    registry,
    select,
    unchanged,
    userSelection,
  };
}

function createRestrictedFixture() {
  const fixture = createFixture();
  fixture.defaults.model = { primary: "custom/child", fallbacks: ["custom/manual"] };
  fixture.defaults.modelPolicy = { allow: ["custom/*"] };
  fixture.defaults.models = {
    "custom/child": { alias: "blocked" },
    "custom/manual": { alias: "permitted" },
  };
  fixture.inventory.mockReturnValue(customCatalog("base", "child", "manual"));
  const operatorAuthority = createTestOperatorAuthority({
    profileId: "limited-operator",
    scopes: ["operator.write"],
    modelPolicy: prepareOperatorModelPolicy({
      cfg: fixture.cfg,
      policy: { sourceAgent: "main", deny: ["custom/child"] },
    }),
  });
  const opts = { message: "Continue", operatorAuthority };
  return { ...fixture, operatorAuthority, opts };
}

describe("subagent completion turn with its spawning run's model", () => {
  const childSessionKey = "agent:main:subagent:spawned-worker";
  const childRunId = "spawned-worker-run";
  const opts = {
    message: "Process the completion",
    allowModelOverride: false,
    internalEvents: taskCompletionEvents({ childSessionKey }),
  };
  const createCompletionFixture = (entry: SessionEntry) => {
    const fixture = createFixture();
    fixture.defaults.modelPolicy = { allow: ["custom/*"] };
    fixture.inventory.mockReturnValue(customCatalog("base", "child", "manual"));
    fixture.store[sessionKey] = entry;
    return fixture;
  };
  const spawnChild = (requesterSessionKey = sessionKey) => {
    const child = createSubagentRunRecord({
      runId: childRunId,
      childSessionKey,
      requesterSessionKey,
    });
    const run = <T>(work: () => T): T => work();
    subagentRuns.set(childRunId, child);
    subagentRuns.bindCompletionAuthority(
      child,
      {
        operatorAuthority: createTestOperatorAuthority({
          profileId: "owner",
          scopes: ["operator.write"],
        }),
        scopes: ["operator.write"],
        requesterOrigin: undefined,
        signal: new AbortController().signal,
        assertCurrent() {},
        release() {},
        run,
        runWithRequester: run,
      },
      undefined,
      undefined,
      { provider: "custom", model: "child" },
    );
    return child;
  };
  afterEach(() => {
    const child = subagentRuns.get(childRunId);
    if (child) {
      subagentRuns.releaseCompletionAuthority(child);
      subagentRuns.delete(childRunId);
    }
  });

  it("runs on the spawning run's model while the child's custody is held", async () => {
    spawnChild();
    const fixture = createCompletionFixture(sessionEntry());
    await expect(fixture.unchanged({ opts })).resolves.toMatchObject(expectedRoute("child"));
    await expect(fixture.unchanged()).resolves.toMatchObject(expectedRoute("base"));
  });

  it("runs a settle turn naming the child as its source on the spawning run's model", async () => {
    spawnChild();
    const fixture = createCompletionFixture(sessionEntry());
    const settle = {
      message: "Continue after the child settled",
      allowModelOverride: false,
      inputProvenance: {
        kind: "inter_session" as const,
        sourceSessionKey: childSessionKey,
        sourceTool: "subagent_settle",
      },
    };
    await expect(fixture.unchanged({ opts: settle })).resolves.toMatchObject(
      expectedRoute("child"),
    );
  });

  it("keeps an ordinary message from the child on the agent default", async () => {
    spawnChild();
    const fixture = createCompletionFixture(sessionEntry());
    const message = {
      message: "A note from the child",
      allowModelOverride: false,
      inputProvenance: {
        kind: "inter_session" as const,
        sourceSessionKey: childSessionKey,
        sourceTool: "sessions_send",
      },
    };
    await expect(fixture.unchanged({ opts: message })).resolves.toMatchObject(
      expectedRoute("base"),
    );
  });

  it("uses the agent default once the custody is gone", async () => {
    subagentRuns.releaseCompletionAuthority(spawnChild());
    const fixture = createCompletionFixture(sessionEntry());
    await expect(fixture.unchanged({ opts })).resolves.toMatchObject(expectedRoute("base"));
  });

  it("ignores a completion naming a child another session spawned", async () => {
    spawnChild("agent:main:other-requester");
    const fixture = createCompletionFixture(sessionEntry());
    await expect(fixture.unchanged({ opts })).resolves.toMatchObject(expectedRoute("base"));
  });

  it("keeps the session's stored selection", async () => {
    spawnChild();
    const fixture = createCompletionFixture(sessionEntry());
    fixture.userSelection("manual");
    await expect(fixture.unchanged({ opts })).resolves.toMatchObject(expectedRoute("manual"));
  });

  it("keeps a locked session off the spawning run's model", async () => {
    spawnChild();
    const fixture = createCompletionFixture(sessionEntry({ modelSelectionLocked: true }));
    await expect(fixture.unchanged({ opts })).resolves.toMatchObject({
      provider: "custom",
      model: "base",
    });
  });
});

describe("command selection with configured model facts", () => {
  it("prepares the selected model profile before returning its thinking selection", async () => {
    const fixture = createFixture();
    for (const model of fixture.custom.models) {
      model.parameterCount = model.id === "child" ? 20_000_000_001 : 1_000_000_000;
    }
    const profilePreparation = vi.spyOn(modelProfiles, "prepareProvisionalModelProfile");
    const thinkingSelection = vi.spyOn(modelThinking, "resolveThinkingSelection");
    const selected = await fixture.unchanged();
    expect(profilePreparation.mock.invocationCallOrder[0]).toBeLessThan(
      expectDefined(thinkingSelection.mock.invocationCallOrder[0], "thinking selection call"),
    );
    expect(
      expectDefined(selected.preparedModelProfile, "prepared model profile").modelProfile.resolved
        .context,
    ).toMatchObject({
      providerId: "custom",
      canonicalModelId: "child",
      wireModelId: "child",
      modelSizeClass: "medium",
      runtime: "embedded",
      task: "chat",
    });
    expect(selected.effectiveTurnThinkLevel).toBe("off");
  });

  it.each([
    { previous: null, observed: "max", configured: undefined, supported: true },
    { previous: "max", observed: null, configured: undefined, supported: false },
    { previous: null, observed: "max", configured: null, supported: false },
    { previous: "max", observed: null, configured: "max", supported: true },
    { previous: "max", observed: null, configured: undefined, supported: true, closest: true },
    { previous: "max", observed: undefined, configured: undefined, supported: true },
  ])(
    "prefers observed max support ($supported) to stale facts",
    async ({ previous, observed, configured, supported, closest }) => {
      const fixture = createFixture();
      fixture.custom.models.forEach((model) => {
        model.reasoning = true;
        if (model.id === "child" && configured !== undefined) {
          model.thinkingLevelMap = { max: configured };
        }
      });
      fixture.defaults.modelPolicy = { allow: ["custom/*"] };
      const stale = {
        ...catalogEntry("custom", "child"),
        reasoning: true,
        thinkingLevelMap: { max: previous },
      };
      fixture.inventory.mockReturnValue([stale]);
      vi.mocked(loadProviderScopedThinkingCatalog).mockResolvedValue(
        observed === undefined ? [] : [{ ...stale, thinkingLevelMap: { max: observed } }],
      );
      const selection = fixture.select({
        opts: { message: "Select max", allowModelOverride: false, thinkingOnceClosest: closest },
        configuredThinkingCatalog: [stale],
        requestedThinkLevel: "max",
        thinkOnce: "max",
        isSubagentLane: false,
      });
      if (supported) {
        await expect(selection).resolves.toMatchObject({ provider: "custom", model: "child" });
      } else {
        await expect(selection).rejects.toThrow('Thinking level "max" is not supported');
      }
    },
  );

  it.each(["fallback", "automatic"] as const)(
    "constrains %s without probing the denied primary",
    async (source) => {
      const fixture = createRestrictedFixture();
      if (source === "fallback") {
        fixture.store[sessionKey] = {
          ...automaticEntry("manual"),
          modelOverrideFallbackOriginModel: "child",
        };
      }
      const selected = await fixture.select({ opts: fixture.opts });
      expect(selected).toMatchObject({ provider: "custom", model: "manual" });
      expect(selected.autoFallbackPrimaryProbe).toBeUndefined();
      expect(sessionPersistence.persistAgentSession).not.toHaveBeenCalled();
    },
  );

  it("keeps the verified child on its automatic route instead of probing the primary", async () => {
    const fixture = createFixture();
    fixture.defaults.modelPolicy = { allow: ["custom/*"] };
    fixture.inventory.mockReturnValue(customCatalog("base", "child", "manual"));
    fixture.entry().modelOverrideFallbackOriginModel = "base";
    await expect(fixture.unchanged()).resolves.toMatchObject(expectedRoute("base"));
    const recovered = await fixture.unchanged({
      commandRuntimeContext: { nativeRecoveryModel: "custom/child" },
    });
    expect(recovered).toMatchObject(expectedRoute("child"));
    expect(recovered.autoFallbackPrimaryProbe).toBeUndefined();
    expect(sessionPersistence.persistAgentSession).not.toHaveBeenCalled();
  });

  it("refuses recovery instead of substituting the role's allowed model", async () => {
    const fixture = createRestrictedFixture();
    await expect(
      fixture.unchanged({
        opts: fixture.opts,
        commandRuntimeContext: { nativeRecoveryModel: "custom/child" },
      }),
    ).rejects.toThrow("The child model");
    expect(sessionPersistence.persistAgentSession).not.toHaveBeenCalled();
  });

  it("preserves the shared account pin across a role-selected provider change", async () => {
    const fixture = createRestrictedFixture();
    fixture.defaults.model = { primary: "other/default", fallbacks: ["custom/manual"] };
    fixture.defaults.modelPolicy = { allow: ["custom/*", "other/*"] };
    fixture.cfg.models!.providers!.other = {
      ...fixture.custom,
      models: [configuredModel("default")],
    };
    fixture.userSelection("default", "other", {
      authProfileOverride: "other:shared",
      authProfileOverrideSource: "user",
    });
    vi.spyOn(authProfiles, "ensureAuthProfileStoreAsync").mockResolvedValue({
      version: 1,
      profiles: {
        "other:shared": { type: "api_key", provider: "other", key: "synthetic-model-policy-key" },
      },
    });
    const selected = await fixture.unchanged({ opts: fixture.opts });
    expect(selected).toMatchObject({ provider: "custom", model: "manual" });
    expect(selected.sessionEntryForAttempt?.authProfileOverride).toBeUndefined();
  });

  it("preserves a prepared missing personal account pin without main-thread SQL", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const fixture = createFixture();
      fixture.defaults.modelPolicy = { allow: ["custom/*"] };
      fixture.inventory.mockReturnValue(customCatalog("base", "child", "manual"));
      const owner = ensureProfileForEmail("missing-model-pin@example.test");
      const profileId = `personal:${owner.id}:00000000-0000-4000-8000-000000000001`;
      fixture.userSelection("child", "custom", {
        authProfileOverride: profileId,
        authProfileOverrideSource: "user",
      });
      const sql = observeMainThreadSql();
      sql.calibrate();
      const ensureStore = authProfiles.ensureAuthProfileStoreAsync;
      const prepared = vi
        .spyOn(authProfiles, "ensureAuthProfileStoreAsync")
        .mockImplementation(async (...args) => {
          const store = await ensureStore(...args);
          sql.clear();
          return store;
        });
      try {
        const selected = await fixture.unchanged();
        expect(selected).toMatchObject({
          ...expectedRoute("child"),
          sessionEntryForAttempt: {
            authProfileOverride: profileId,
            authProfileOverrideSource: "user",
          },
        });
        sql.expectIdle();
      } finally {
        prepared.mockRestore();
        sql.restore();
      }
    });
  });

  it.each(["custom/child", "blocked", "locked"])(
    "rejects a role-denied %s selection before runtime effects",
    async (model) => {
      const fixture = createRestrictedFixture();
      if (model === "locked") {
        fixture.entry().modelSelectionLocked = true;
      }
      await expect(
        fixture.unchanged({
          opts: {
            ...fixture.opts,
            ...(model === "locked" ? {} : { model, allowModelOverride: true }),
          },
        }),
      ).rejects.toThrow("Your operator role cannot use this model");
      expect(sessionPersistence.persistAgentSession).not.toHaveBeenCalled();
      expect(harnessRuntime.ensureSelectedAgentHarnessPlugin).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["qwen/qwen3-32b", "Qwen/Qwen3-32B"],
    ["DEMO", "demo"],
    ["Team-Model", "Team-Model"],
  ])("selects the allowed one-shot model for %s", async (model, allowed) => {
    const fixture = createFixture();
    fixture.defaults.modelPolicy = { allow: [`custom/${allowed}`] };
    fixture.inventory.mockReturnValue(customCatalog("Qwen/Qwen3-32B", "demo", "team-model"));
    const opts = {
      message: "Run",
      allowModelOverride: true,
      modelRun: true,
      provider: "custom",
      model,
    };
    expect(await fixture.select({ opts })).toMatchObject({ provider: "custom", model: allowed });
  });

  it.each([
    ["empty allowlist", []],
    ["provider wildcard", ["custom/*"]],
  ] as const)(
    "canonicalizes a unique one-shot catalog spelling under %s",
    async (_label, allow) => {
      const fixture = createFixture();
      fixture.defaults.modelPolicy = { allow: [...allow] };
      fixture.inventory.mockReturnValue(customCatalog("demo"));
      const opts = {
        message: "Run",
        allowModelOverride: true,
        modelRun: true,
        provider: "custom",
        model: "DEMO",
      };
      expect(await fixture.select({ opts })).toMatchObject({ provider: "custom", model: "demo" });
    },
  );

  it("preserves an exact published catalog ID when config declares a case-only sibling", async () => {
    const fixture = createFixture();
    fixture.defaults.modelPolicy = { allow: ["custom/*"] };
    fixture.custom.models = [configuredModel("Team-Model")];
    fixture.inventory.mockReturnValue([]);
    vi.mocked(getAdmittedOrPublishedModelCatalogEntries).mockReturnValueOnce(
      customCatalog("team-model"),
    );
    const exactOpts = {
      message: "Run",
      allowModelOverride: true,
      modelRun: true,
      provider: "custom",
      model: "team-model",
    };
    expect(await fixture.select({ opts: exactOpts })).toMatchObject({
      provider: "custom",
      model: "team-model",
    });

    vi.mocked(getAdmittedOrPublishedModelCatalogEntries).mockReturnValueOnce(
      customCatalog("team-model"),
    );
    expect(await fixture.select({ opts: { ...exactOpts, model: "TEAM-MODEL" } })).toMatchObject({
      provider: "custom",
      model: "TEAM-MODEL",
    });
  });

  it("rejects an exact disallowed one-shot model ID even when a case-only sibling is allowed", async () => {
    const fixture = createFixture();
    fixture.defaults.modelPolicy = { allow: ["custom/demo"] };
    fixture.inventory.mockReturnValue(customCatalog("DEMO", "demo"));
    const opts = {
      message: "Run",
      allowModelOverride: true,
      modelRun: true,
      provider: "custom",
      model: "DEMO",
    };
    await expect(fixture.select({ opts })).rejects.toThrow(
      'Model override "custom/DEMO" is not allowed',
    );
  });

  it("rejects ambiguous one-shot model spellings and keeps ordinary overrides exact", async () => {
    const fixture = createFixture();
    fixture.inventory.mockReturnValue(customCatalog("Manual", "manual"));
    const opts = { message: "Run", allowModelOverride: true, provider: "custom", model: "MANUAL" };
    await expect(fixture.select({ opts })).rejects.toThrow("is not allowed");
    fixture.defaults.modelPolicy = { allow: ["custom/manual", "custom/Manual"] };
    await expect(fixture.select({ opts: { ...opts, modelRun: true } })).rejects.toThrow(
      "is not allowed",
    );
  });

  it("checks operator policy on the corrected one-shot model", async () => {
    const fixture = createRestrictedFixture();
    fixture.defaults.modelPolicy = { allow: ["custom/child"] };
    const opts = {
      ...fixture.opts,
      allowModelOverride: true,
      modelRun: true,
      provider: "custom",
      model: "CHILD",
    };
    await expect(fixture.select({ opts })).rejects.toThrow(
      "Your operator role cannot use this model",
    );
  });

  it("reports the requested auth profile pin for explicit model overrides", async () => {
    const fixture = createFixture();
    fixture.defaults.modelPolicy = { allow: ["custom/*"] };
    fixture.inventory.mockReturnValue(customCatalog("child"));
    const pinned = await fixture.select({
      opts: {
        message: "Run",
        allowModelOverride: true,
        modelRun: true,
        provider: "custom",
        model: "child@custom:primary",
      },
    });
    expect(pinned.requestedAuthProfileId).toBe("custom:primary");

    const unpinned = await fixture.select({
      opts: {
        message: "Run",
        allowModelOverride: true,
        modelRun: true,
        provider: "custom",
        model: "child",
      },
    });
    expect(unpinned.requestedAuthProfileId).toBeUndefined();
  });

  it("applies both operator and agent policy to a permitted alias", async () => {
    const fixture = createRestrictedFixture();
    const opts = {
      ...fixture.opts,
      model: "permitted",
      allowModelOverride: true,
    };
    expect(await fixture.select({ opts })).toMatchObject({ provider: "custom", model: "manual" });

    fixture.defaults.modelPolicy = { allow: ["custom/base"] };
    await expect(fixture.select({ opts })).rejects.toThrow(
      'Model override "custom/manual" is not allowed',
    );
  });

  it.each([
    { provider: "custom", model: "manual@custom:work" },
    { model: "custom/manual@custom:work" },
  ])("uses the explicit auth profile without changing the model identity: %j", async (override) => {
    const fixture = createFixture();
    fixture.inventory.mockReturnValue(customCatalog("base", "child", "manual"));
    fixture.userSelection("manual", "custom", {
      authProfileOverride: "custom:session",
      authProfileOverrideSource: "user",
    });
    vi.spyOn(authProfiles, "ensureAuthProfileStoreAsync").mockResolvedValue({
      version: 1,
      profiles: {
        "custom:session": { type: "api_key", provider: "custom", key: "synthetic-session-key" },
      },
    });
    const opts = { message: "Continue", allowModelOverride: true, ...override };
    const selected = await fixture.unchanged({ opts });
    expect(selected).toMatchObject(expectedRoute("manual"));
    expect(
      resolveCommandAuthProfileSelection({
        cfg: fixture.cfg,
        workspaceDir: fixture.workspaceDir,
        providerOverride: selected.provider,
        authProfileProvider: selected.providerForAuthProfileValidation,
        sessionEntry: selected.sessionEntryForAttempt,
        configuredAuthProfileId: "custom:default",
      }),
    ).toEqual({ id: "custom:work", source: "user" });
    expect(sessionPersistence.persistAgentSession).not.toHaveBeenCalled();

    fixture.defaults.modelPolicy = { allow: ["custom/base"] };
    fixture.userSelection("base");
    await expect(fixture.unchanged({ opts })).rejects.toThrow(
      'Model override "custom/manual" is not allowed',
    );
  });

  it("preserves CLI routing on resume and allows a later API selection", async () => {
    const fixture = createFixture();
    fixture.defaults.modelPolicy = { allow: ["custom-cli/child", "custom/child"] };
    const select = () => fixture.select({ pluginsEnabled: false, requestedThinkLevel: "off" });
    fixture.registry.cliBackends.push({
      pluginId: "custom",
      source: "fixture",
      backend: {
        id: "custom-cli",
        modelProvider: "custom",
        config: { command: "custom-cli" },
      },
    });
    fixture.inventory.mockReturnValue([catalogEntry("custom-cli", "child")]);
    fixture.userSelection("child", "custom-cli", {
      modelOverrideRouteResolution: "resolved",
    });

    expect(await select()).toMatchObject({ provider: "custom-cli", model: "child" });
    fixture.entry().cliSessionBindings = { "custom-cli": { sessionId: "native-command-session" } };
    expect(await select()).toMatchObject({ provider: "custom-cli", model: "child" });
    fixture.entry().providerOverride = "custom";
    expect(await select()).toMatchObject({ provider: "custom", model: "child" });
  });

  it.each([false, true])(
    "retains configured automatic child facts with manifest owner=%s",
    async (manifestOwner) => {
      const fixture = createFixture({ manifestOwner });
      if (manifestOwner) {
        fixture.inventory.mockReturnValue([
          {
            ...catalogEntry("custom", "child"),
            baseUrl: "https://donor.invalid/v1",
            contextWindow: 32_768,
          },
        ]);
      }
      const selected = await fixture.unchanged();
      expect(selected).toMatchObject({
        ...expectedRoute("child"),
        storedModelOverrideSource: "auto",
        effectiveTurnThinkLevel: "off",
        sessionEntryForAttempt: automaticEntry(),
      });
      expect(selected.autoFallbackPrimaryProbe).toBeUndefined();
      expect(selected.thinkingCatalog).toContainEqual(
        expect.objectContaining({
          provider: "custom",
          id: "child",
          configuredReasoning: false,
          ...(manifestOwner
            ? { baseUrl: "https://donor.invalid/v1", contextWindow: 32_768 }
            : {
                reasoning: false,
                api: "openai-completions",
                baseUrl: "https://custom.invalid/v1",
              }),
        }),
      );
      expect(sessionPersistence.persistAgentSession).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["unconfigured", "unconfigured"],
    ["wildcard", "z-first"],
    ["unqualified", "shared"],
  ] as const)("selects the manifest catalog's %s route", async (mode, model) => {
    const fixture = createFixture();
    const declared: ModelCatalogEntry = {
      ...catalogEntry("remote", model),
      input: ["text", "image"],
    };
    fixture.store[sessionKey] = sessionEntry();
    if (mode === "wildcard") {
      fixture.defaults.model = { primary: "custom/base", fallbacks: ["remote/z-first"] };
      fixture.defaults.modelPolicy = { allow: ["remote/*"] };
      fixture.inventory.mockReturnValue([
        catalogEntry("remote", "z-first"),
        catalogEntry("remote", "a-second"),
      ]);
    } else {
      delete fixture.defaults.modelPolicy;
      if (mode === "unconfigured") {
        fixture.defaults.model = { primary: "remote/unconfigured" };
        delete fixture.cfg.models;
        fixture.inventory.mockReturnValue([declared]);
      } else {
        fixture.defaults.models = { shared: {} };
        fixture.userSelection("shared", "remote", {
          modelOverrideRouteResolution: "resolved",
        });
        fixture.inventory.mockReturnValue([catalogEntry("remote", "shared")]);
      }
    }
    const selected = await fixture.unchanged(
      mode === "unconfigured" ? { configuredThinkingCatalog: [], requestedThinkLevel: "off" } : {},
    );
    expect(selected).toMatchObject(expectedRoute(model, "remote"));
    if (mode === "unconfigured") {
      expect(selected.effectiveTurnThinkLevel).toBe("off");
      expect(selected.thinkingCatalog).toContainEqual(expect.objectContaining(declared));
      expect(sessionPersistence.persistAgentSession).not.toHaveBeenCalled();
    }
  });

  it("reports the configured default replaced by a wildcard catalog route", async () => {
    const capture = createWarnLogCapture("command-model-fallback");
    try {
      const fixture = createFixture();
      fixture.store[sessionKey] = sessionEntry();
      fixture.defaults.model = { primary: "custom/base", fallbacks: ["remote/z-first"] };
      fixture.defaults.modelPolicy = { allow: ["remote/*"] };
      fixture.inventory.mockReturnValue([
        catalogEntry("remote", "z-first"),
        catalogEntry("remote", "a-second"),
      ]);
      expect(await fixture.unchanged()).toMatchObject(expectedRoute("z-first", "remote"));
      expect(await capture.findText("Falling back to")).toContain('"custom/base"');
      expect(await capture.findText("Falling back to")).toContain('"remote/z-first"');
    } finally {
      capture.cleanup();
    }
  });

  it.each([
    { permission: false, error: "Model override is not authorized for this caller." },
    { permission: true, error: 'Model override "custom/child" is not allowed' },
  ])(
    "does not treat automatic provenance as override permission ($permission)",
    async ({ permission, error }) => {
      const fixture = createFixture();
      fixture.inventory.mockReturnValue(customCatalog("child"));
      await expect(
        fixture.unchanged({
          opts: {
            message: "Explicit override",
            provider: "custom",
            model: "child",
            allowModelOverride: permission,
          },
        }),
      ).rejects.toThrow(error);
    },
  );

  it.each(["incomplete", "inherited"] as const)(
    "denies the automatic-policy exemption to %s provenance",
    async (provenance) => {
      const fixture = createFixture();
      fixture.inventory.mockReturnValue(customCatalog("base", "child"));
      if (provenance === "incomplete") {
        delete fixture.entry().modelOverrideFallbackOriginModel;
      } else {
        const parentKey = "agent:main:parent";
        fixture.store[parentKey] = { ...automaticEntry(), sessionId: "parent" };
        fixture.store[sessionKey] = sessionEntry({ parentSessionKey: parentKey });
      }
      const configBefore = structuredClone(fixture.cfg);
      const parentBefore = structuredClone(fixture.store["agent:main:parent"]);

      const selected = await fixture.select();

      expect(selected).toMatchObject(expectedRoute("base"));
      expect(selected.sessionEntry?.modelOverride).toBeUndefined();
      expect(fixture.entry().modelOverride).toBeUndefined();
      expect(fixture.store["agent:main:parent"]).toEqual(parentBefore);
      expect(fixture.cfg).toEqual(configBefore);
    },
  );
});

describe("command selection with session routing", () => {
  it.each(TURN_MODEL_DIFFERENTIAL_FIXTURES)("pins observed $name behavior", async (fixture) => {
    const key = "agent:main:telegram:group:selection";
    const harness = createFixture({ sessionKey: key });
    harness.defaults.model = { primary: turnModelRefLabel(TURN_MODEL_DEFAULT_REF) };
    delete harness.defaults.modelPolicy;
    delete harness.cfg.models;
    harness.cfg.channels = fixture.modelByChannel
      ? { modelByChannel: fixture.modelByChannel }
      : undefined;
    const child = structuredClone(fixture.child);
    harness.store[key] = child;
    if (fixture.parent) {
      harness.store[fixture.parent.key] = structuredClone(fixture.parent.entry);
    }
    const selection = await harness.unchanged({
      opts: {
        message: "hello",
        channel: fixture.ctx.Provider,
        ...(fixture.turnModelOverride
          ? { ...TURN_MODEL_OVERRIDE_REF, allowModelOverride: true }
          : {}),
      },
      pluginsEnabled: false,
      configuredThinkingCatalog: [],
      requestedThinkLevel: "off",
      isSubagentLane: false,
      suppressVisibleSessionEffects: true,
      runContext: {
        messageChannel: fixture.ctx.Provider,
        groupId: child.groupId,
        groupChannel: child.groupChannel,
        currentChannelId: "target",
      },
    });
    const { provider, model } = fixture.expected.command;
    expect(selection).toMatchObject({ provider, model });
  });

  it.each([
    [sessionKey, false, "store"],
    [sessionKey, false, "explicit"],
    [sessionKey, true, "suppressed"],
    [undefined, true, "fallback"],
  ] as const)(
    "routes key=%j, suppressed=%s (%s)",
    async (key, suppressVisibleSessionEffects, route) => {
      const fixture = createFixture();
      fixture.defaults.modelPolicy = { allow: ["custom/*"] };
      fixture.inventory.mockReturnValue([catalogEntry("custom", "base")]);
      const sessionId = "routing-session";
      const storedEntry =
        route === "explicit" ? fixture.entry() : sessionEntry({ sessionId: "stored-session" });
      const store = {
        [sessionKey]: storedEntry,
        [sessionId]: sessionEntry({ sessionId: "not-a-keyed-session" }),
        "": sessionEntry({ sessionId: "not-an-empty-key-session" }),
      };
      const explicitEntry =
        route === "explicit" ? sessionEntry({ sessionId: "explicit-session" }) : undefined;

      const selected = await fixture.select({
        sessionId,
        sessionKey: key,
        sessionEntry: explicitEntry,
        sessionStore: store,
        suppressVisibleSessionEffects,
      });

      expect(selected.sessionFile).toBe(key === undefined ? sessionId : key);
      expect(selected.sessionEntry).toBe(
        explicitEntry ?? (route === "store" ? storedEntry : undefined),
      );
      expect(selected.sessionEntryForAttempt).toBe(explicitEntry);
      expect(store[sessionKey]).toBe(storedEntry);
      if (route === "explicit") {
        expect(fixture.entry()).toBe(storedEntry);
      }
      expect(sessionPersistence.persistAgentSession).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["strict explicit turn", { thinkOnce: "off" as const, isSubagentLane: false }, true],
    ["persisted default turn", { isSubagentLane: false }, undefined],
    ["subagent spawn turn", { thinkOnce: "off" as const, isSubagentLane: true }, undefined],
    [
      "normalized explicit turn",
      {
        thinkOnce: "off" as const,
        isSubagentLane: false,
        opts: { message: "hello", allowModelOverride: false, normalizeThinkingLevelOverride: true },
      },
      undefined,
    ],
    [
      "closest explicit turn",
      {
        thinkOnce: "off" as const,
        isSubagentLane: false,
        opts: { message: "hello", allowModelOverride: false, thinkingOnceClosest: true },
      },
      undefined,
    ],
  ])("sets strictPrimaryThinking only for %s", async (_label, overrides, expected) => {
    const fixture = createFixture();
    const selected = await fixture.select(overrides);
    expect(selected.strictPrimaryThinking).toBe(expected);
  });
});
