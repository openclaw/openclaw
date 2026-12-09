import assert from "node:assert/strict";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import { resolveCommandAuthProfileSelection } from "../agents/command/attempt-auth-selection.js";
import {
  resolveDefaultModelForAgent,
  resolveEffectiveModelFallbacks,
} from "../agents/model-selection-config.js";
import { resolveEffectiveAgentRuntime } from "../agents/thinking-runtime.js";
import { resolveSessionConfiguredAuthProfileId } from "../config/sessions/auth-profile-override-provenance.js";
import { resolveSessionRetainedDefaultModel } from "../config/sessions/model-override-provenance.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { resolveResetPreservedSelection } from "../config/sessions/reset-preserved-selection.js";
import * as sessions from "../config/sessions/session-accessor.js";
import * as reads from "../config/sessions/session-entry-read-runtime.js";
import { inheritSessionSelection } from "../config/sessions/session-entry-selection.js";
import type { InternalSessionEntry as SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { applyModelOverrideToSessionEntry } from "../sessions/model-overrides.js";
import { resolveStoredModelOverrideCore } from "../sessions/stored-model-overrides.js";
import { closeOpenClawAgentDatabasesAsync } from "../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db.js";
import { preserveSetupInferenceSessions } from "./setup-inference-sessions.js";
import { commitSetupInferenceActivation } from "./setup-inference-transition.js";

const roots = createTempDirTracker();
const config: OpenClawConfig = {
  agents: {
    entries: { main: {}, other: {} },
    defaults: {
      model: { primary: "anthropic/old@anthropic:old-account", fallbacks: ["backup/model"] },
      subagents: { model: { fallbacks: ["child/backup"] } },
      models: { "anthropic/old": { agentRuntime: { id: "openclaw" } } },
    },
  },
};

beforeEach(() => {
  const root = roots.make("setup-session-preservation-");
  vi.stubEnv("OPENCLAW_STATE_DIR", root);
  vi.stubEnv("OPENCLAW_HOME", root);
  vi.stubEnv("OPENCLAW_CONFIG_PATH", `${root}/openclaw.json`);
});

afterEach(async () => {
  await closeOpenClawAgentDatabasesAsync();
  await closeOpenClawStateDatabaseAsync();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  roots.cleanup();
});

async function seed(name: string, fields: Partial<SessionEntry> = {}, agentId = "main") {
  const scope = {
    agentId,
    storePath: resolveSessionStorePathCore(undefined, { agentId }),
    sessionKey: `agent:${agentId}:dashboard:${name}`,
  };
  await sessions.replaceSessionEntry(scope, {
    sessionId: name,
    updatedAt: 100,
    modelOverrideSource: "default",
    ...fields,
  });
  return scope;
}

const read = (scope: Parameters<typeof reads.readSessionEntryReadOnlyInWorker>[0]) =>
  reads.readSessionEntryReadOnlyInWorker(scope);

it("preserves old routing and activity while a new default-source conversation uses the new connection", async () => {
  const old = await seed("old", { model: "old", modelProvider: "anthropic", contextTokens: 500 });
  const personal = await seed("personal", {
    authProfileOverride: "user:personal",
    authProfileOverrideSource: "user-link",
  });
  const legacy = await seed("legacy", { modelOverrideSource: undefined });
  const pinnedDefault = await seed("pinned-default", {
    providerOverride: "anthropic",
    modelOverride: "old",
    modelOverrideSource: "user",
  });
  const explicit = await seed("explicit", {
    providerOverride: "custom",
    modelOverride: "chosen",
    modelOverrideSource: "user",
  });
  const other = await seed("other", {}, "other");
  const beforeExplicit = await read(explicit);
  const beforeOther = await read(other);
  await preserveSetupInferenceSessions({
    config,
    candidateConfig: config,
    agentId: "main",
    assertCurrent: () => {},
    captureUndo: () => {},
  });
  const changed: OpenClawConfig = {
    ...config,
    agents: {
      ...config.agents,
      entries: {
        ...config.agents?.entries,
        main: {
          model: { primary: "claude-cli/new@claude-cli:new-account", fallbacks: ["backup/model"] },
        },
      },
    },
  };
  const entry = await read(old);
  assert(entry);
  expect(entry).toMatchObject({
    updatedAt: 100,
    model: "old",
    modelProvider: "anthropic",
    contextTokens: 500,
    modelOverrideSource: "auto",
  });
  const selected = resolveStoredModelOverrideCore({
    sessionEntry: entry,
    allowPluginNormalization: false,
    manifestPlugins: [],
  });
  expect(selected).toEqual({
    provider: "anthropic",
    model: "old",
    source: "session",
    routeResolution: "resolved",
  });
  expect(
    resolveEffectiveAgentRuntime({
      cfg: changed,
      agentId: "main",
      provider: "anthropic",
      modelId: "old",
      sessionEntry: entry,
    }),
  ).toBe("openclaw");
  expect(resolveCommandAuthProfileSelection({ sessionEntry: entry })).toEqual({
    id: "anthropic:old-account",
    source: "user",
  });
  expect(
    resolveEffectiveModelFallbacks({
      cfg: changed,
      agentId: "main",
      hasSessionModelOverride: true,
      selectedModel: { provider: "anthropic", model: "old" },
      modelOverrideSource: "auto",
      hasAutoFallbackProvenance: true,
    }),
  ).toEqual(["backup/model"]);
  expect(await read(personal)).toMatchObject({
    authProfileOverride: "user:personal",
    authProfileOverrideSource: "user-link",
  });
  expect(await read(legacy)).toMatchObject({ modelOverride: "old", modelOverrideSource: "auto" });
  const pinned = await read(pinnedDefault);
  expect(pinned).toMatchObject({
    providerOverride: "anthropic",
    modelOverride: "old",
    modelOverrideSource: "user",
    modelOverrideFallbackOriginProvider: "anthropic",
    modelOverrideFallbackOriginModel: "old",
  });
  expect(
    resolveEffectiveModelFallbacks({
      cfg: changed,
      agentId: "main",
      hasSessionModelOverride: true,
      selectedModel: { provider: "anthropic", model: "old" },
      modelOverrideSource: "user",
      hasAutoFallbackProvenance: true,
      retainedDefaultModel: resolveSessionRetainedDefaultModel(pinned),
      subagentSpawnLineage: true,
    }),
  ).toEqual(["backup/model"]);
  expect(await read(explicit)).toEqual(beforeExplicit);
  expect(await read(other)).toEqual(beforeOther);
  const fresh = await seed("fresh");
  expect(resolveStoredModelOverrideCore({ sessionEntry: await read(fresh) })).toBeNull();
  expect(
    resolveDefaultModelForAgent({
      cfg: changed,
      agentId: "main",
      allowPluginNormalization: false,
      manifestPlugins: [],
    }),
  ).toEqual({ provider: "claude-cli", model: "new" });
});

it("preserves the same chat across transcript replacement without overwriting a concurrent selection", async () => {
  const replaced = await seed("replaced");
  const selected = await seed("selected");
  const originalRead = reads.readSessionEntrySummariesInWorker;
  vi.spyOn(reads, "readSessionEntrySummariesInWorker").mockImplementationOnce(async (scope) => {
    const entries = await originalRead(scope);
    await sessions.patchSessionEntryCore(replaced, () => ({ sessionId: "replacement" }), {
      skipMaintenance: true,
    });
    await sessions.patchSessionEntryCore(
      selected,
      () => ({
        providerOverride: "custom",
        modelOverride: "chosen",
        modelOverrideSource: "user",
        authProfileOverride: "custom:account",
        agentRuntimeOverride: "custom",
      }),
      { skipMaintenance: true },
    );
    return entries;
  });
  await preserveSetupInferenceSessions({
    config,
    candidateConfig: config,
    agentId: "main",
    assertCurrent: () => {},
    captureUndo: () => {},
  });
  expect(await read(replaced)).toMatchObject({
    sessionId: "replacement",
    providerOverride: "anthropic",
    modelOverride: "old",
    modelOverrideSource: "auto",
    authProfileOverride: "anthropic:old-account",
  });
  expect(await read(selected)).toMatchObject({
    modelOverride: "chosen",
    modelOverrideSource: "user",
    authProfileOverride: "custom:account",
    agentRuntimeOverride: "custom",
  });
});

it("uses activation recovery for partial session writes and retains newer user selections", async () => {
  const old = await seed("a-old");
  const selected = await seed("b-selected");
  const failed = await seed("c-failed");
  const originalPatch = sessions.patchSessionEntryCore;
  vi.spyOn(sessions, "patchSessionEntryCore").mockImplementation(async (scope, update, options) => {
    if (scope.sessionKey === failed.sessionKey && options?.assertCommitAllowed) {
      await originalPatch(
        selected,
        () => ({ modelOverride: "chosen", modelOverrideSource: "user", updatedAt: 200 }),
        { skipMaintenance: true },
      );
      throw new Error("fixture session write failed");
    }
    return originalPatch(scope, update, options);
  });
  const write = vi.fn(async () => config);
  await expect(
    commitSetupInferenceActivation({
      config,
      configTarget: { read: async () => ({ config, write }), write },
      prepareSessions: (captureUndo) =>
        preserveSetupInferenceSessions({
          config,
          candidateConfig: config,
          agentId: "main",
          assertCurrent: () => {},
          captureUndo,
        }),
      activate: async () => undefined,
      assertCurrent: () => {},
    }),
  ).rejects.toThrow("fixture session write failed");
  expect(write).not.toHaveBeenCalled();
  expect(await read(old)).toMatchObject({ modelOverrideSource: "default", updatedAt: 100 });
  expect((await read(old))?.modelOverride).toBeUndefined();
  expect(await read(selected)).toMatchObject({
    modelOverride: "chosen",
    modelOverrideSource: "user",
  });
  expect((await read(selected))?.updatedAt).toBeGreaterThan(100);
  expect(await read(failed)).toMatchObject({ modelOverrideSource: "default" });
});

it("restores preserved sessions when config activation fails before credential promotion", async () => {
  const old = await seed("old");
  const before = await read(old);
  const write = vi.fn(async () => {
    throw new Error("fixture config rejected");
  });
  await expect(
    commitSetupInferenceActivation({
      config,
      configTarget: { read: async () => ({ config, write }), write },
      prepareSessions: (captureUndo) =>
        preserveSetupInferenceSessions({
          config,
          candidateConfig: config,
          agentId: "main",
          assertCurrent: () => {},
          captureUndo,
        }),
      activate: async () => undefined,
      assertCurrent: () => {},
    }),
  ).rejects.toThrow("fixture config rejected");
  expect(await read(old)).toEqual(before);
});

it("undoes a config write that persisted before failing, before restoring default-following sessions", async () => {
  const old = await seed("old");
  let current = config;
  const candidate: OpenClawConfig = { agents: { entries: { main: { model: "claude-cli/new" } } } };
  await expect(
    commitSetupInferenceActivation({
      config: candidate,
      configTarget: {
        read: async () => ({ config: current, write: async () => current }),
        write: async (next, { captureUndo }) => {
          captureUndo(async () => {
            current = config;
            expect((await read(old))?.modelOverrideSource).toBe("auto");
            return { config, written: true };
          });
          current = next;
          throw new Error("fixture failed after persist");
        },
      },
      prepareSessions: (captureUndo) =>
        preserveSetupInferenceSessions({
          config,
          candidateConfig: config,
          agentId: "main",
          assertCurrent: () => {},
          captureUndo,
        }),
      activate: async () => undefined,
      assertCurrent: () => {},
    }),
  ).rejects.toThrow("fixture failed after persist");
  expect(current).toEqual(config);
  expect((await read(old))?.modelOverrideSource).toBe("default");
});

it("preserves channel-selected runtimes and automatic accounts while leaving locked sessions alone", async () => {
  const locked = await seed("locked", { modelSelectionLocked: true, agentHarnessId: "native" });
  const channel = await seed("channel", {
    chatType: "direct",
    authProfileOverride: "anthropic:automatic",
    authProfileOverrideSource: "auto",
    delivery: {
      kind: "external",
      route: { channel: "telegram" },
      context: { channel: "telegram" },
      origin: { provider: "telegram" },
    },
  });
  const cfg: OpenClawConfig = {
    ...config,
    agents: {
      ...config.agents,
      defaults: { ...config.agents?.defaults, model: { primary: "anthropic/other" } },
    },
    channels: { modelByChannel: { telegram: { "*": "anthropic/old" } } },
  };
  await preserveSetupInferenceSessions({
    config: cfg,
    candidateConfig: cfg,
    agentId: "main",
    assertCurrent: () => {},
    captureUndo: () => {},
  });
  expect((await read(locked))?.modelOverrideSource).toBe("default");
  const retained = await read(channel);
  expect(retained).toMatchObject({
    providerOverride: "anthropic",
    modelOverride: "old",
    agentRuntimeOverride: "openclaw",
    authProfileOverride: "anthropic:automatic",
    authProfileOverrideSource: "user",
  });
  expect(
    resolveCommandAuthProfileSelection({
      sessionEntry: retained,
      configuredAuthProfileId: "claude-cli:new-account",
    }),
  ).toEqual({ id: "anthropic:automatic", source: "user" });
  const changed: OpenClawConfig = {
    ...cfg,
    agents: {
      ...cfg.agents,
      entries: { main: { models: { "anthropic/old": { agentRuntime: { id: "claude-cli" } } } } },
    },
  };
  expect(
    resolveEffectiveAgentRuntime({
      cfg: changed,
      agentId: "main",
      provider: "anthropic",
      modelId: "old",
      sessionEntry: retained,
    }),
  ).toBe("openclaw");
});

it.each(["user", undefined, "auto"] as const)(
  "preserves a selected alternate model when its runtime changes for new chats (%s)",
  async (source) => {
    const old = await seed("explicit-alternate", {
      providerOverride: "anthropic",
      modelOverride: "chosen",
      modelOverrideSource: source,
      ...(source === "auto"
        ? {
            modelOverrideFallbackOriginProvider: "openai",
            modelOverrideFallbackOriginModel: "default",
          }
        : {}),
      authProfileOverride: source ? "anthropic:api" : undefined,
      authProfileOverrideSource: source ? "auto" : undefined,
    });
    const cfg: OpenClawConfig = {
      agents: {
        defaults: { model: { primary: "openai/default", fallbacks: ["backup/model"] } },
        entries: { main: { models: { "anthropic/chosen": { agentRuntime: { id: "openclaw" } } } } },
      },
    };
    const candidate: OpenClawConfig = {
      agents: {
        ...cfg.agents,
        entries: {
          main: {
            model: { primary: "anthropic/chosen@claude-cli:new", fallbacks: ["backup/model"] },
            models: { "anthropic/chosen": { agentRuntime: { id: "claude-cli" } } },
          },
        },
      },
    };
    await preserveSetupInferenceSessions({
      config: cfg,
      candidateConfig: candidate,
      agentId: "main",
      assertCurrent: () => {},
      captureUndo: () => {},
    });
    const retained = await read(old);
    expect(retained).toMatchObject({
      providerOverride: "anthropic",
      modelOverride: "chosen",
      modelOverrideSource: source === "auto" ? "auto" : "user",
      agentRuntimeOverride: "openclaw",
      updatedAt: 100,
    });
    expect(retained?.authProfileOverride).toBe(source ? "anthropic:api" : undefined);
    expect(retained?.authProfileOverrideSource).toBe(source ? "user" : "implicit");
    expect(resolveSessionRetainedDefaultModel(retained)).toBeUndefined();
    if (source === "auto") {
      expect(retained).toMatchObject({
        modelOverrideFallbackOriginProvider: "openai",
        modelOverrideFallbackOriginModel: "default",
      });
      expect(
        resolveStoredModelOverrideCore({
          sessionEntry: retained,
          allowPluginNormalization: false,
          manifestPlugins: [],
        }),
      ).toMatchObject({ provider: "anthropic", model: "chosen" });
      expect(
        resolveEffectiveModelFallbacks({
          cfg: candidate,
          agentId: "main",
          hasSessionModelOverride: true,
          selectedModel: { provider: "anthropic", model: "chosen" },
          modelOverrideSource: "auto",
          hasAutoFallbackProvenance: true,
        }),
      ).toEqual(["backup/model"]);
    }
    const nextDefault = resolveDefaultModelForAgent({ cfg: candidate, agentId: "main" });
    const authSelection = {
      sessionEntry: retained,
      configuredAuthProfileId: resolveSessionConfiguredAuthProfileId(
        retained,
        nextDefault?.provider === "anthropic" && nextDefault.model === "chosen"
          ? "claude-cli:new"
          : undefined,
      ),
    };
    expect(resolveCommandAuthProfileSelection(authSelection)).toEqual(
      source ? { id: "anthropic:api", source: "user" } : undefined,
    );
    expect(
      resolveEffectiveAgentRuntime({
        cfg: candidate,
        agentId: "main",
        provider: "anthropic",
        modelId: "chosen",
        sessionEntry: retained,
      }),
    ).toBe("openclaw");
  },
);

it("preserves a channel account without importing the old default's different provider", async () => {
  const channel = await seed("channel-other-provider", {
    chatType: "direct",
    authProfileOverride: "openai:work",
    authProfileOverrideSource: "auto",
    delivery: {
      kind: "external",
      route: { channel: "telegram" },
      context: { channel: "telegram" },
      origin: { provider: "telegram" },
    },
  });
  const cfg: OpenClawConfig = {
    ...config,
    channels: { modelByChannel: { telegram: { "*": "openai/selected" } } },
  };
  await preserveSetupInferenceSessions({
    config: cfg,
    candidateConfig: cfg,
    agentId: "main",
    assertCurrent: () => {},
    captureUndo: () => {},
  });
  expect(await read(channel)).toMatchObject({
    providerOverride: "openai",
    modelOverride: "selected",
    authProfileOverride: "openai:work",
    authProfileOverrideSource: "user",
  });
});
it.each(["openclaw", "claude-cli"] as const)(
  "keeps implicit %s credentials across repeated same-model account switches",
  async (runtime) => {
    const scope = await seed("implicit-account", {
      providerOverride: "anthropic",
      modelOverride: "chosen",
      modelOverrideSource: "user",
    });
    let current: OpenClawConfig = {
      agents: {
        entries: {
          main: {
            model: "anthropic/chosen",
            models: { "anthropic/chosen": { agentRuntime: { id: runtime } } },
          },
        },
      },
    };
    for (const profile of ["claude-cli:first", "claude-cli:second"]) {
      const candidate: OpenClawConfig = {
        agents: {
          entries: {
            main: {
              model: `anthropic/chosen@${profile}`,
              models: { "anthropic/chosen": { agentRuntime: { id: "claude-cli" } } },
            },
          },
        },
      };
      await preserveSetupInferenceSessions({
        config: current,
        candidateConfig: candidate,
        agentId: "main",
        assertCurrent: () => {},
        captureUndo: () => {},
      });
      const retained = await read(scope);
      expect(retained?.authProfileOverride).toBeUndefined();
      expect(retained?.authProfileOverrideSource).toBe("implicit");
      expect(retained?.agentRuntimeOverride).toBe(runtime);
      expect(resolveSessionConfiguredAuthProfileId(retained, profile)).toBeUndefined();
      expect(inheritSessionSelection(retained).authProfileOverrideSource).toBe("implicit");
      expect(resolveResetPreservedSelection({ entry: retained }).authProfileOverrideSource).toBe(
        "implicit",
      );
      assert(retained);
      const selectedDefault = structuredClone(retained);
      applyModelOverrideToSessionEntry({
        entry: selectedDefault,
        selection: { provider: "anthropic", model: "chosen", isDefault: true },
        explicitDefaultSelection: true,
      });
      expect(resolveSessionConfiguredAuthProfileId(selectedDefault, profile)).toBe(profile);
      current = candidate;
    }
  },
);
