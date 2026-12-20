import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveAgentDir } from "../../../agents/agent-scope.js";
import { upsertAuthProfileAsync } from "../../../agents/auth-profiles/profiles.js";
import { resolveConfiguredThinkingDefaultCore } from "../../../agents/model-thinking-default-core.js";
import { createConfigIO } from "../../../config/io.factory.js";
import {
  loadSessionEntryReadOnly,
  replaceSessionEntry,
} from "../../../config/sessions/session-accessor.js";
import type { SessionEntry } from "../../../config/sessions/types.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../../test-utils/openclaw-test-state.js";
import { cleanupSessionStateForTest } from "../../../test-utils/session-state-cleanup.js";
import {
  commitAutomaticConfigRepair,
  planAutomaticConfigRepair,
} from "./automatic-config-repair.js";
import { maybeRepairCodexSessionRoutes } from "./codex-route-session-repair.js";
import { repairGoogleAdaptiveSessionEntry } from "./google-adaptive-session-repair.js";

const states: OpenClawTestState[] = [];

afterEach(async () => {
  for (const state of states.splice(0)) {
    await state.cleanup();
  }
});

describe("google adaptive session and persisted config migration", () => {
  it("rewrites adaptive and auto thinkingLevel using runtime selection semantics and prior transport behavior", () => {
    const parentEntry: SessionEntry = {
      sessionId: "parent-vertex-lite",
      updatedAt: 1,
      providerOverride: "google-vertex",
      modelOverride: "gemini-3.5-flash-lite",
    };
    const cases: Array<{
      entry: SessionEntry;
      sessionKey?: string;
      defaultModel?: { provider?: string; model?: string };
      cfg?: OpenClawConfig;
      loadSessionEntry?: (sessionKey: string) => SessionEntry | undefined;
      expectedChanged: boolean;
      expectedLevel: string;
    }> = [
      {
        entry: {
          sessionId: "neon",
          updatedAt: 1,
          providerOverride: "google",
          modelOverride: "gemini-4-neon",
          thinkingLevel: "adaptive",
        },
        expectedChanged: true,
        expectedLevel: "high",
      },
      {
        entry: {
          sessionId: "carbon-interactions",
          updatedAt: 1,
          providerOverride: "google",
          modelOverride: "gemini-4-carbon",
          thinkingLevel: "adaptive",
        },
        expectedChanged: true,
        expectedLevel: "high",
      },
      {
        entry: {
          sessionId: "carbon-vertex",
          updatedAt: 1,
          providerOverride: "google-vertex",
          modelOverride: "gemini-4-carbon",
          thinkingLevel: "adaptive",
        },
        expectedChanged: true,
        expectedLevel: "medium",
      },
      {
        entry: {
          sessionId: "lite-generate-content",
          updatedAt: 1,
          providerOverride: "google",
          modelOverride: "gemini-3.5-flash-lite",
          thinkingLevel: "adaptive",
        },
        cfg: {
          models: {
            providers: {
              google: {
                baseUrl: "https://proxy.example/v1beta",
                api: "google-generative-ai",
                models: [],
              },
            },
          },
        },
        expectedChanged: true,
        expectedLevel: "minimal",
      },
      {
        entry: {
          sessionId: "hydrogen-auto",
          updatedAt: 1,
          providerOverride: "google-vertex",
          modelOverride: "gemini-4-hydrogen",
          thinkingLevel: "auto",
        },
        expectedChanged: true,
        expectedLevel: "high",
      },
      {
        entry: {
          sessionId: "stale-google-history-under-anthropic-default",
          updatedAt: 1,
          modelProvider: "google",
          model: "gemini-4-neon",
          thinkingLevel: "adaptive",
        },
        defaultModel: { provider: "anthropic", model: "claude-opus-4-7" },
        expectedChanged: false,
        expectedLevel: "adaptive",
      },
      {
        entry: {
          sessionId: "default-provenance-override-under-anthropic-default",
          updatedAt: 1,
          providerOverride: "google",
          modelOverride: "gemini-4-neon",
          modelOverrideSource: "default",
          thinkingLevel: "adaptive",
        },
        defaultModel: { provider: "anthropic", model: "claude-opus-4-7" },
        expectedChanged: false,
        expectedLevel: "adaptive",
      },
      {
        entry: {
          sessionId: "child-inherits-parent-vertex-lite",
          updatedAt: 1,
          parentSessionKey: "agent:main:parent",
          thinkingLevel: "adaptive",
        },
        sessionKey: "agent:main:child",
        defaultModel: { provider: "anthropic", model: "claude-opus-4-7" },
        loadSessionEntry: (key) => (key === "agent:main:parent" ? parentEntry : undefined),
        expectedChanged: true,
        expectedLevel: "minimal",
      },
      {
        entry: {
          sessionId: "child-ignores-parent-active-auto-fallback",
          updatedAt: 1,
          parentSessionKey: "agent:main:parent-fallback",
          thinkingLevel: "adaptive",
        },
        sessionKey: "agent:main:child-fallback",
        defaultModel: { provider: "anthropic", model: "claude-opus-4-7" },
        loadSessionEntry: (key) =>
          key === "agent:main:parent-fallback"
            ? {
                sessionId: "parent-fb",
                updatedAt: 1,
                providerOverride: "google-vertex",
                modelOverride: "gemini-3.5-flash-lite",
                modelOverrideSource: "auto",
                modelOverrideFallbackOriginProvider: "anthropic",
                modelOverrideFallbackOriginModel: "claude-opus-4-7",
              }
            : undefined,
        expectedChanged: false,
        expectedLevel: "adaptive",
      },
      {
        entry: {
          sessionId: "child-default-reset-stops-parent-inheritance",
          updatedAt: 1,
          parentSessionKey: "agent:main:parent",
          modelOverrideSource: "default",
          thinkingLevel: "adaptive",
        },
        sessionKey: "agent:main:child-reset",
        defaultModel: { provider: "anthropic", model: "claude-opus-4-7" },
        loadSessionEntry: (key) => (key === "agent:main:parent" ? parentEntry : undefined),
        expectedChanged: false,
        expectedLevel: "adaptive",
      },
      {
        entry: {
          sessionId: "gemini25",
          updatedAt: 1,
          providerOverride: "google",
          modelOverride: "gemini-2.5-flash",
          thinkingLevel: "adaptive",
        },
        expectedChanged: false,
        expectedLevel: "adaptive",
      },
      {
        entry: {
          sessionId: "claude",
          updatedAt: 1,
          providerOverride: "anthropic",
          modelOverride: "claude-opus-4-7",
          thinkingLevel: "adaptive",
        },
        expectedChanged: false,
        expectedLevel: "adaptive",
      },
    ];

    for (const testCase of cases) {
      expect(
        repairGoogleAdaptiveSessionEntry(testCase.entry, {
          sessionKey: testCase.sessionKey,
          defaultModelRef: testCase.defaultModel,
          cfg: testCase.cfg,
          loadSessionEntry: testCase.loadSessionEntry,
        }),
      ).toBe(testCase.expectedChanged);
      expect(testCase.entry.thinkingLevel).toBe(testCase.expectedLevel);
    }
  });

  it("migrates persisted session records on disk via doctor repair without touching stale execution history", async () => {
    const state = await createOpenClawTestState({
      layout: "home",
      prefix: "google-adaptive-session-",
    });
    states.push(state);
    state.applyEnv();

    const storePath = path.join(state.sessionsDir(), "sessions.json");
    const cfg: OpenClawConfig = {
      plugins: { enabled: false },
      agents: {
        entries: { main: {} },
        defaults: {
          model: "anthropic/claude-opus-4-7",
          thinkingDefault: "adaptive",
        },
      },
    };
    const scope = (key: string) => ({
      storePath,
      sessionKey: `agent:main:${key}`,
      env: state.env,
    });

    await replaceSessionEntry(scope("neon"), {
      sessionId: "s-neon",
      updatedAt: 1_700_000_000_000,
      providerOverride: "google",
      modelOverride: "gemini-4-neon",
      thinkingLevel: "adaptive",
    });
    await replaceSessionEntry(scope("vertex-lite"), {
      sessionId: "s-vlite",
      updatedAt: 1_700_000_000_000,
      providerOverride: "google-vertex",
      modelOverride: "gemini-3.5-flash-lite",
      thinkingLevel: "adaptive",
    });
    await replaceSessionEntry(scope("stale-history"), {
      sessionId: "s-stale",
      updatedAt: 1_700_000_000_000,
      modelProvider: "google",
      model: "gemini-4-neon",
      thinkingLevel: "adaptive",
    });
    await replaceSessionEntry(scope("gemini25"), {
      sessionId: "s-25",
      updatedAt: 1_700_000_000_000,
      providerOverride: "google",
      modelOverride: "gemini-2.5-flash",
      thinkingLevel: "adaptive",
    });
    await replaceSessionEntry(scope("claude"), {
      sessionId: "s-claude",
      updatedAt: 1_700_000_000_000,
      providerOverride: "anthropic",
      modelOverride: "claude-opus-4-7",
      thinkingLevel: "adaptive",
    });
    await replaceSessionEntry(scope("inherited-neon-override"), {
      sessionId: "s-inherited-neon",
      updatedAt: 1_700_000_000_000,
      providerOverride: "google",
      modelOverride: "gemini-4-neon",
    });
    await replaceSessionEntry(scope("inherited-gemini25-override"), {
      sessionId: "s-inherited-g25",
      updatedAt: 1_700_000_000_000,
      providerOverride: "google",
      modelOverride: "gemini-2.5-flash",
    });

    const dryRun = await maybeRepairCodexSessionRoutes({
      cfg,
      env: state.env,
      shouldRepair: false,
    });
    expect(dryRun.warnings.length).toBeGreaterThan(0);

    const applied = await maybeRepairCodexSessionRoutes({
      cfg,
      env: state.env,
      shouldRepair: true,
    });
    expect(applied.changes.length).toBeGreaterThan(0);

    await cleanupSessionStateForTest({ stateDir: state.stateDir, rootPath: state.root });
    expect(loadSessionEntryReadOnly(scope("neon"))?.thinkingLevel).toBe("high");
    expect(loadSessionEntryReadOnly(scope("vertex-lite"))?.thinkingLevel).toBe("minimal");
    expect(loadSessionEntryReadOnly(scope("stale-history"))?.thinkingLevel).toBe("adaptive");
    expect(loadSessionEntryReadOnly(scope("gemini25"))?.thinkingLevel).toBe("adaptive");
    expect(loadSessionEntryReadOnly(scope("claude"))?.thinkingLevel).toBe("adaptive");
    expect(loadSessionEntryReadOnly(scope("inherited-neon-override"))?.thinkingLevel).toBe("high");
    expect(
      loadSessionEntryReadOnly(scope("inherited-gemini25-override"))?.thinkingLevel,
    ).toBeUndefined();

    const rerun = await maybeRepairCodexSessionRoutes({
      cfg,
      env: state.env,
      shouldRepair: true,
    });
    expect(rerun.changes).toEqual([]);
  });

  it("discovers google doctor contract, preserves Claude/Gemini 2.5 in migrated agents, and stays idempotent", async () => {
    const state = await createOpenClawTestState({
      layout: "home",
      prefix: "google-adaptive-config-",
    });
    states.push(state);
    state.applyEnv();

    const configPath = path.join(state.stateDir, "openclaw.json");
    const legacyConfig = {
      agents: {
        defaults: {
          model: {
            primary: "google/gemini-4-neon",
            fallbacks: ["google-vertex/gemini-3.5-flash-lite"],
          },
          thinkingDefault: "adaptive",
          models: {
            "google/gemini-4-carbon": { params: { thinking: "adaptive" } },
            "google-vertex/gemini-4-carbon": { params: { thinking: "adaptive" } },
            "google/gemini-2.5-flash": { params: { thinking: "low" } },
            "anthropic/claude-opus-4-7": { params: { thinking: "adaptive" } },
          },
        },
        entries: {
          main: {},
          lite: {
            model: "google-vertex/gemini-3.5-flash-lite",
            thinkingDefault: "adaptive",
            models: {
              "anthropic/claude-opus-4-7": { params: { thinking: "low" } },
            },
          },
          claude: {
            model: { primary: "anthropic/claude-opus-4-7", fallbacks: [] },
            thinkingDefault: "adaptive",
          },
          claudeWithInheritedFallback: {
            model: "anthropic/claude-opus-4-7",
            thinkingDefault: "adaptive",
          },
        },
      },
    };
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    await fs.writeFile(configPath, `${JSON.stringify(legacyConfig, null, 2)}\n`, "utf8");

    const readSnapshot = () =>
      createConfigIO({
        configPath,
        env: state.env,
        observe: false,
      }).readConfigFileSnapshot();

    const before = await readSnapshot();
    const plan = await planAutomaticConfigRepair(before, undefined, state.env);
    expect(plan).not.toBeNull();
    expect(plan?.snapshot.valid).toBe(true);
    expect(plan?.changes.length).toBeGreaterThanOrEqual(5);

    await commitAutomaticConfigRepair(plan!, before);

    const after = await readSnapshot();
    expect(after.valid).toBe(true);
    expect(after.config.agents?.defaults?.thinkingDefault).toBe("adaptive");
    expect(after.config.agents?.defaults?.models?.["google/gemini-4-neon"]?.params?.thinking).toBe(
      "high",
    );
    expect(
      after.config.agents?.defaults?.models?.["google-vertex/gemini-3.5-flash-lite"]?.params
        ?.thinking,
    ).toBe("minimal");
    expect(
      after.config.agents?.defaults?.models?.["google/gemini-4-carbon"]?.params?.thinking,
    ).toBe("high");
    expect(
      after.config.agents?.defaults?.models?.["google-vertex/gemini-4-carbon"]?.params?.thinking,
    ).toBe("medium");
    expect(
      after.config.agents?.defaults?.models?.["google/gemini-2.5-flash"]?.params?.thinking,
    ).toBe("low");
    expect(
      resolveConfiguredThinkingDefaultCore({
        cfg: after.config,
        provider: "google",
        model: "gemini-2.5-flash",
        agentId: "main",
      }),
    ).toBe("low");
    expect(
      after.config.agents?.defaults?.models?.["anthropic/claude-opus-4-7"]?.params?.thinking,
    ).toBe("adaptive");
    expect(after.config.agents?.entries?.lite?.thinkingDefault).toBeUndefined();
    expect(
      after.config.agents?.entries?.lite?.models?.["google-vertex/gemini-3.5-flash-lite"]?.params
        ?.thinking,
    ).toBe("minimal");
    expect(
      resolveConfiguredThinkingDefaultCore({
        cfg: after.config,
        provider: "google-vertex",
        model: "gemini-3.5-flash-lite",
        agentId: "lite",
      }),
    ).toBe("minimal");
    expect(
      resolveConfiguredThinkingDefaultCore({
        cfg: after.config,
        provider: "anthropic",
        model: "claude-opus-4-7",
        agentId: "lite",
      }),
    ).toBe("adaptive");
    expect(
      resolveConfiguredThinkingDefaultCore({
        cfg: after.config,
        provider: "google",
        model: "gemini-2.5-flash",
        agentId: "lite",
      }),
    ).toBe("adaptive");
    expect(after.config.agents?.entries?.claude?.thinkingDefault).toBeUndefined();
    expect(
      resolveConfiguredThinkingDefaultCore({
        cfg: after.config,
        provider: "anthropic",
        model: "claude-opus-4-7",
        agentId: "claude",
      }),
    ).toBe("adaptive");
    expect(
      resolveConfiguredThinkingDefaultCore({
        cfg: after.config,
        provider: "google",
        model: "gemini-4-neon",
        agentId: "claude",
      }),
    ).toBe("high");
    expect(
      resolveConfiguredThinkingDefaultCore({
        cfg: after.config,
        provider: "google",
        model: "gemini-2.5-flash",
        agentId: "claude",
      }),
    ).toBe("adaptive");
    expect(
      resolveConfiguredThinkingDefaultCore({
        cfg: after.config,
        provider: "anthropic",
        model: "claude-opus-4-7",
        agentId: "claudeWithInheritedFallback",
      }),
    ).toBe("adaptive");
    expect(
      resolveConfiguredThinkingDefaultCore({
        cfg: after.config,
        provider: "google-vertex",
        model: "gemini-3.5-flash-lite",
        agentId: "claudeWithInheritedFallback",
      }),
    ).toBe("minimal");

    const secondPlan = await planAutomaticConfigRepair(after, undefined, state.env);
    expect(secondPlan).toBeNull();
  });

  it("resolves authenticated Google subscription vs API-key routes on official google-generative-ai in both config and persisted SQLite sessions", async () => {
    const state = await createOpenClawTestState({
      layout: "home",
      prefix: "google-adaptive-sub-route-",
    });
    states.push(state);
    state.applyEnv();

    const configPath = path.join(state.stateDir, "openclaw.json");
    const legacyConfig: OpenClawConfig = {
      models: {
        providers: {
          google: {
            baseUrl: "https://generativelanguage.googleapis.com/v1beta",
            api: "google-generative-ai",
            models: [],
          },
        },
      },
      agents: {
        defaults: {
          model: { primary: "google/gemini-3.5-flash-lite" },
          models: {
            "google/gemini-3.5-flash-lite": { params: { thinking: "adaptive" } },
            "google/gemini-4-carbon": { params: { thinking: "adaptive" } },
          },
        },
        entries: {
          main: {},
          "pinned-api": {
            model: "google/gemini-3.5-flash-lite@google:api",
          },
          "pinned-local-param": {
            model: "google/gemini-3.5-flash-lite@google:api",
            models: {
              "google/gemini-3.5-flash-lite": { params: { thinking: "adaptive" } },
            },
          },
        },
      },
    };
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    await fs.writeFile(configPath, `${JSON.stringify(legacyConfig, null, 2)}\n`, "utf8");

    const agentDir = resolveAgentDir(legacyConfig, "main", state.env);
    await upsertAuthProfileAsync({
      profileId: "google:sub",
      credential: {
        type: "oauth",
        provider: "google",
        access: "sub-access",
        refresh: "sub-refresh",
        expires: Date.now() + 3_600_000,
      },
      agentDir,
    });
    await upsertAuthProfileAsync({
      profileId: "google:api",
      credential: {
        type: "api_key",
        provider: "google",
        key: "test-api-key",
      },
      agentDir,
    });
    await upsertAuthProfileAsync({
      profileId: "google:api",
      credential: {
        type: "api_key",
        provider: "google",
        key: "test-api-key",
      },
      agentDir: resolveAgentDir(legacyConfig, "pinned-api", state.env),
    });
    const pinnedLocalAgentDir = resolveAgentDir(legacyConfig, "pinned-local-param", state.env);
    await upsertAuthProfileAsync({
      profileId: "google:sub",
      credential: {
        type: "oauth",
        provider: "google",
        access: "sub-access",
        refresh: "sub-refresh",
        expires: Date.now() + 3_600_000,
      },
      agentDir: pinnedLocalAgentDir,
    });
    await upsertAuthProfileAsync({
      profileId: "google:api",
      credential: {
        type: "api_key",
        provider: "google",
        key: "test-api-key",
      },
      agentDir: pinnedLocalAgentDir,
    });

    const scope = (key: string, agentId = "main") => ({
      storePath: path.join(state.stateDir, "agents", agentId, "sessions", "sessions.json"),
      sessionKey: `agent:${agentId}:${key}`,
      env: state.env,
    });
    await replaceSessionEntry(scope("sub-route"), {
      sessionId: "sub-route",
      updatedAt: 1_700_000_000_000,
      thinkingLevel: "adaptive",
      providerOverride: "google",
      modelOverride: "gemini-3.5-flash-lite",
    });
    await replaceSessionEntry(scope("pinned-api-route"), {
      sessionId: "pinned-api-route",
      updatedAt: 1_700_000_000_000,
      thinkingLevel: "adaptive",
      providerOverride: "google",
      modelOverride: "gemini-3.5-flash-lite",
      authProfileOverride: "google:api",
    });
    await replaceSessionEntry(scope("inherited-pinned-api"), {
      sessionId: "inherited-pinned-api",
      updatedAt: 1_700_000_000_000,
      authProfileOverride: "google:api",
    });
    await replaceSessionEntry(scope("primary-pin-session", "pinned-api"), {
      sessionId: "primary-pin-session",
      updatedAt: 1_700_000_000_000,
      thinkingLevel: "adaptive",
    });

    try {
      const before = await createConfigIO({
        configPath,
        env: state.env,
        observe: false,
      }).readConfigFileSnapshot();
      const plan = await planAutomaticConfigRepair(before, undefined, state.env);
      expect(plan).not.toBeNull();
      await commitAutomaticConfigRepair(plan!, before);

      const after = await createConfigIO({
        configPath,
        env: state.env,
        observe: false,
      }).readConfigFileSnapshot();
      expect(
        after.config.agents?.defaults?.models?.["google/gemini-3.5-flash-lite"]?.params?.thinking,
      ).toBe("high");
      expect(
        after.config.agents?.defaults?.models?.["google/gemini-4-carbon"]?.params?.thinking,
      ).toBe("high");
      expect(
        after.config.agents?.entries?.["pinned-api"]?.models?.["google/gemini-3.5-flash-lite"]
          ?.params?.thinking,
      ).toBe("minimal");
      expect(
        after.config.agents?.entries?.["pinned-local-param"]?.models?.[
          "google/gemini-3.5-flash-lite"
        ]?.params?.thinking,
      ).toBe("minimal");
      expect(loadSessionEntryReadOnly(scope("inherited-pinned-api"))?.thinkingLevel).toBe(
        "minimal",
      );

      const repairSummary = await maybeRepairCodexSessionRoutes({
        cfg: after.config,
        preMigrationCfg: before.config,
        env: state.env,
        shouldRepair: true,
      });
      expect(repairSummary.changes.length).toBeGreaterThan(0);
      await cleanupSessionStateForTest({ stateDir: state.stateDir, rootPath: state.root });
      expect(loadSessionEntryReadOnly(scope("sub-route"))?.thinkingLevel).toBe("high");
      expect(loadSessionEntryReadOnly(scope("pinned-api-route"))?.thinkingLevel).toBe("minimal");
      expect(loadSessionEntryReadOnly(scope("inherited-pinned-api"))?.thinkingLevel).toBe(
        "minimal",
      );
      expect(
        loadSessionEntryReadOnly(scope("primary-pin-session", "pinned-api"))?.thinkingLevel,
      ).toBe("minimal");

      const rerun = await maybeRepairCodexSessionRoutes({
        cfg: after.config,
        preMigrationCfg: before.config,
        env: state.env,
        shouldRepair: true,
      });
      expect(rerun.changes).toEqual([]);
    } finally {
      await cleanupSessionStateForTest({ stateDir: state.stateDir, rootPath: state.root });
    }
  });

  it("preserves shared per-model adaptive entries for agents with different Google routes even outside their primary/fallback chain", async () => {
    const state = await createOpenClawTestState({
      layout: "home",
      prefix: "google-adaptive-shared-map-",
    });
    states.push(state);
    state.applyEnv();

    const configPath = path.join(state.stateDir, "openclaw.json");
    const legacyConfig: OpenClawConfig = {
      models: {
        providers: {
          google: {
            baseUrl: "https://generativelanguage.googleapis.com/v1beta",
            api: "google-generative-ai",
            models: [],
          },
        },
      },
      agents: {
        defaults: {
          systemAgent: { agentId: "sub-agent" },
          model: { primary: "anthropic/claude-opus-4-7" },
          models: {
            "google/gemini-3.5-flash-lite": { params: { thinking: "adaptive" } },
          },
        },
        entries: {
          "sub-agent": {
            model: "anthropic/claude-opus-4-7",
          },
          "api-worker": {
            model: "anthropic/claude-opus-4-7",
          },
        },
      },
    };
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    await fs.writeFile(configPath, `${JSON.stringify(legacyConfig, null, 2)}\n`, "utf8");

    await upsertAuthProfileAsync({
      profileId: "google:sub",
      credential: {
        type: "oauth",
        provider: "google",
        access: "sub-access",
        refresh: "sub-refresh",
        expires: Date.now() + 3_600_000,
      },
      agentDir: resolveAgentDir(legacyConfig, "sub-agent", state.env),
    });
    await upsertAuthProfileAsync({
      profileId: "google:api",
      credential: {
        type: "api_key",
        provider: "google",
        key: "test-api-key",
      },
      agentDir: resolveAgentDir(legacyConfig, "api-worker", state.env),
    });

    const before = await createConfigIO({
      configPath,
      env: state.env,
      observe: false,
    }).readConfigFileSnapshot();
    const plan = await planAutomaticConfigRepair(before, undefined, state.env);
    expect(plan).not.toBeNull();
    await commitAutomaticConfigRepair(plan!, before);

    const after = await createConfigIO({
      configPath,
      env: state.env,
      observe: false,
    }).readConfigFileSnapshot();
    expect(
      after.config.agents?.defaults?.models?.["google/gemini-3.5-flash-lite"]?.params?.thinking,
    ).toBe("high");
    expect(after.config.agents?.entries?.["sub-agent"]?.models).toBeUndefined();
    expect(
      after.config.agents?.entries?.["api-worker"]?.models?.["google/gemini-3.5-flash-lite"]?.params
        ?.thinking,
    ).toBe("minimal");
    expect(
      resolveConfiguredThinkingDefaultCore({
        cfg: after.config,
        provider: "google",
        model: "gemini-3.5-flash-lite",
        agentId: "api-worker",
      }),
    ).toBe("minimal");
    expect(await planAutomaticConfigRepair(after, undefined, state.env)).toBeNull();
  });

  it("migrates empty configured model-map entries inheriting global adaptive and preserves fixed overrides across reload", async () => {
    const state = await createOpenClawTestState({
      layout: "home",
      prefix: "google-adaptive-empty-map-",
    });
    states.push(state);
    state.applyEnv();

    const configPath = path.join(state.stateDir, "openclaw.json");
    const legacyConfig: OpenClawConfig = {
      agents: {
        defaults: {
          thinkingDefault: "adaptive",
          model: { primary: "anthropic/claude-opus-4-7" },
          models: {
            "google/gemini-4-neon": {},
            "google/gemini-4-carbon": { params: { thinking: "low" } },
          },
        },
        entries: {
          main: {},
        },
      },
    };
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    await fs.writeFile(configPath, `${JSON.stringify(legacyConfig, null, 2)}\n`, "utf8");

    const before = await createConfigIO({
      configPath,
      env: state.env,
      observe: false,
    }).readConfigFileSnapshot();
    const plan = await planAutomaticConfigRepair(before, undefined, state.env);
    expect(plan).not.toBeNull();
    await commitAutomaticConfigRepair(plan!, before);

    const after = await createConfigIO({
      configPath,
      env: state.env,
      observe: false,
    }).readConfigFileSnapshot();
    expect(
      resolveConfiguredThinkingDefaultCore({
        cfg: after.config,
        provider: "google",
        model: "gemini-4-neon",
        agentId: "main",
      }),
    ).toBe("high");
    expect(
      resolveConfiguredThinkingDefaultCore({
        cfg: after.config,
        provider: "google",
        model: "gemini-4-carbon",
        agentId: "main",
      }),
    ).toBe("low");
    expect(
      resolveConfiguredThinkingDefaultCore({
        cfg: after.config,
        provider: "anthropic",
        model: "claude-opus-4-7",
        agentId: "main",
      }),
    ).toBe("adaptive");
    expect(await planAutomaticConfigRepair(after, undefined, state.env)).toBeNull();
  });
});
