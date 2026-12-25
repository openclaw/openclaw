import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveAgentDir } from "../../../agents/agent-scope.js";
import { upsertAuthProfileAsync } from "../../../agents/auth-profiles/profiles.js";
import { resolveConfiguredThinkingDefaultCore } from "../../../agents/model-thinking-default-core.js";
import { createConfigIO } from "../../../config/io.factory.js";
import {
  readClaim,
  seedClaim,
} from "../../../config/sessions/legacy-main-session-migration.test-support.js";
import * as sessionAccessor from "../../../config/sessions/session-accessor.js";
import {
  loadSessionEntryReadOnly,
  replaceSessionEntry,
} from "../../../config/sessions/session-accessor.js";
import type { SessionEntry } from "../../../config/sessions/types.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { closeOpenClawAgentDatabasesAsync } from "../../../state/openclaw-agent-db.js";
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
import { repairGoogleAdaptiveConfig } from "./google-adaptive-config-repair.js";
import { repairGoogleAdaptiveSessionEntry } from "./google-adaptive-session-repair.js";

const states: OpenClawTestState[] = [];

afterEach(async () => {
  for (const state of states.splice(0)) {
    await state.cleanup();
  }
});

async function makeState(prefix: string) {
  const state = await createOpenClawTestState({ layout: "home", prefix });
  states.push(state);
  state.applyEnv();
  return state;
}

function overrideSession(
  sessionId: string,
  updatedAt: number,
  providerOverride: string,
  modelOverride: string,
  thinkingLevel = "adaptive",
): SessionEntry {
  return { sessionId, updatedAt, providerOverride, modelOverride, thinkingLevel };
}

function readSnapshot(state: OpenClawTestState, configPath: string) {
  return createConfigIO({ configPath, env: state.env, observe: false }).readConfigFileSnapshot();
}

async function repairStoredConfig(state: OpenClawTestState, configPath: string) {
  const before = await readSnapshot(state, configPath);
  const plan = await planAutomaticConfigRepair(before, undefined, state.env);
  expect(plan).not.toBeNull();
  await commitAutomaticConfigRepair(plan!, before);
  const after = await readSnapshot(state, configPath);
  return { before, after };
}

function effectiveLevel(cfg: OpenClawConfig, provider: string, model: string, agentId: string) {
  return resolveConfiguredThinkingDefaultCore({ cfg, provider, model, agentId });
}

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
        entry: overrideSession("neon", 1, "google", "gemini-4-neon"),
        expectedChanged: true,
        expectedLevel: "high",
      },
      {
        entry: overrideSession("carbon-interactions", 1, "google", "gemini-4-carbon"),
        expectedChanged: true,
        expectedLevel: "high",
      },
      {
        entry: overrideSession("carbon-vertex", 1, "google-vertex", "gemini-4-carbon"),
        expectedChanged: true,
        expectedLevel: "medium",
      },
      {
        entry: overrideSession("lite-generate-content", 1, "google", "gemini-3.5-flash-lite"),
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
        entry: overrideSession("hydrogen-auto", 1, "google-vertex", "gemini-4-hydrogen", "auto"),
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
        entry: overrideSession("gemini25", 1, "google", "gemini-2.5-flash"),
        expectedChanged: false,
        expectedLevel: "adaptive",
      },
      {
        entry: overrideSession("claude", 1, "anthropic", "claude-opus-4-7"),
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
    const state = await makeState("google-adaptive-session-");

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

    await replaceSessionEntry(
      scope("neon"),
      overrideSession("s-neon", 1_700_000_000_000, "google", "gemini-4-neon"),
    );
    await replaceSessionEntry(
      scope("vertex-lite"),
      overrideSession("s-vlite", 1_700_000_000_000, "google-vertex", "gemini-3.5-flash-lite"),
    );
    await replaceSessionEntry(scope("stale-history"), {
      sessionId: "s-stale",
      updatedAt: 1_700_000_000_000,
      modelProvider: "google",
      model: "gemini-4-neon",
      thinkingLevel: "adaptive",
    });
    await replaceSessionEntry(
      scope("gemini25"),
      overrideSession("s-25", 1_700_000_000_000, "google", "gemini-2.5-flash"),
    );
    await replaceSessionEntry(
      scope("claude"),
      overrideSession("s-claude", 1_700_000_000_000, "anthropic", "claude-opus-4-7"),
    );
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
    const state = await makeState("google-adaptive-config-");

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

    const before = await readSnapshot(state, configPath);
    const plan = await planAutomaticConfigRepair(before, undefined, state.env);
    expect(plan).not.toBeNull();
    expect(plan?.snapshot.valid).toBe(true);
    expect(plan?.changes.length).toBeGreaterThanOrEqual(5);

    await commitAutomaticConfigRepair(plan!, before);

    const after = await readSnapshot(state, configPath);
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
    expect(effectiveLevel(after.config, "google", "gemini-2.5-flash", "main")).toBe("low");
    expect(
      after.config.agents?.defaults?.models?.["anthropic/claude-opus-4-7"]?.params?.thinking,
    ).toBe("adaptive");
    expect(after.config.agents?.entries?.lite?.thinkingDefault).toBeUndefined();
    expect(
      after.config.agents?.entries?.lite?.models?.["google-vertex/gemini-3.5-flash-lite"]?.params
        ?.thinking,
    ).toBe("minimal");
    expect(effectiveLevel(after.config, "google-vertex", "gemini-3.5-flash-lite", "lite")).toBe(
      "minimal",
    );
    expect(effectiveLevel(after.config, "anthropic", "claude-opus-4-7", "lite")).toBe("adaptive");
    expect(effectiveLevel(after.config, "google", "gemini-2.5-flash", "lite")).toBe("adaptive");
    expect(after.config.agents?.entries?.claude?.thinkingDefault).toBeUndefined();
    expect(effectiveLevel(after.config, "anthropic", "claude-opus-4-7", "claude")).toBe("adaptive");
    expect(effectiveLevel(after.config, "google", "gemini-4-neon", "claude")).toBe("high");
    expect(effectiveLevel(after.config, "google", "gemini-2.5-flash", "claude")).toBe("adaptive");
    expect(
      effectiveLevel(after.config, "anthropic", "claude-opus-4-7", "claudeWithInheritedFallback"),
    ).toBe("adaptive");
    expect(
      effectiveLevel(
        after.config,
        "google-vertex",
        "gemini-3.5-flash-lite",
        "claudeWithInheritedFallback",
      ),
    ).toBe("minimal");

    const secondPlan = await planAutomaticConfigRepair(after, undefined, state.env);
    expect(secondPlan).toBeNull();
  });

  it("resolves authenticated Google subscription vs API-key routes on official google-generative-ai in both config and persisted SQLite sessions", async () => {
    const state = await makeState("google-adaptive-sub-route-");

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
      const { before, after } = await repairStoredConfig(state, configPath);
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

  it.each([
    { name: "defers", authProfileOverride: "google:api" },
    { name: "does not defer", authProfileOverride: undefined },
    {
      name: "does not defer",
      authProfileOverride: "google:api",
      modelOverride: "gemini-3.1-flash-lite",
    },
    {
      name: "does not defer",
      authProfileOverride: "google:api",
      modelOverride: "gemini-3.1-flash-lite",
      parentSessionKey: "agent:main:retained",
    },
  ])(
    "$name the config migration when a former directory with an outdated key pins $authProfileOverride and $modelOverride with parent $parentSessionKey",
    async ({ authProfileOverride, modelOverride, parentSessionKey }) => {
      const state = await makeState("google-adaptive-former-");
      const configPath = path.join(state.stateDir, "openclaw.json");
      const model = "google/gemini-3.5-flash-lite";
      const cfg: OpenClawConfig = {
        gateway: { port: 19_001 },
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
            model,
            thinkingDefault: "adaptive",
            models: { [model]: { params: { thinking: "adaptive" } } },
          },
          entries: { main: {} },
        },
      };
      await fs.writeFile(configPath, JSON.stringify(cfg), "utf8");
      const agentDir = resolveAgentDir(cfg, "main", state.env);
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
        credential: { type: "api_key", provider: "google", key: "test-api-key" },
        agentDir,
      });
      const former = path.join(state.agentDir("former"), "openclaw-agent.sqlite");
      const claims = ["agent:main:retained", "legacy-main-conflict-1"].map((key) => ({
        databaseAgentId: "main",
        databasePath: former,
        key,
      }));
      for (const claim of claims) {
        seedClaim({
          ...claim,
          entry: {
            sessionId: claim.key,
            updatedAt: 1,
            ...(authProfileOverride && { authProfileOverride }),
            ...(parentSessionKey && claim.key !== parentSessionKey
              ? { parentSessionKey }
              : modelOverride && { providerOverride: "google", modelOverride }),
          },
        });
      }
      const claimsBefore = claims.map(readClaim);
      await closeOpenClawAgentDatabasesAsync(state.root);
      const thinking = (config: OpenClawConfig) =>
        config.agents?.defaults?.models?.[model]?.params?.thinking;

      const repair = await repairGoogleAdaptiveConfig(cfg, { env: state.env });
      const deferred = authProfileOverride !== undefined && !modelOverride;
      expect(repair.warnings ?? []).toEqual(deferred ? [expect.stringContaining(former)] : []);
      expect(thinking(repair.config)).toBe(deferred ? "adaptive" : "high");

      const before = await readSnapshot(state, configPath);
      const scanSessions = vi.spyOn(sessionAccessor, "scanDoctorSessionEntriesStrict");
      const plan = await planAutomaticConfigRepair(before, undefined, state.env);
      for (const updateEnv of [
        { OPENCLAW_UPDATE_IN_PROGRESS: "1" },
        { OPENCLAW_UPDATE_IN_PROGRESS: "1", OPENCLAW_UPDATE_POST_CORE_CONVERGENCE: "1" },
      ]) {
        const duringUpdate = await repairGoogleAdaptiveConfig(cfg, {
          env: { ...state.env, ...updateEnv },
        });
        expect(duringUpdate.changes).toEqual([]);
        expect(duringUpdate.warnings).toEqual([expect.stringContaining(former)]);
        expect(thinking(duringUpdate.config)).toBe("adaptive");
      }
      expect(scanSessions).not.toHaveBeenCalled();
      scanSessions.mockRestore();
      expect(
        plan?.snapshot.warnings.filter(({ message }) => message.includes(former)),
      ).toHaveLength(1);
      await commitAutomaticConfigRepair(plan!, before);
      const saved = await readSnapshot(state, configPath);
      expect(saved.config.agents?.defaults?.modelPolicy?.allow).toEqual([model]);
      expect(thinking(saved.config)).toBe("adaptive");
      expect(await planAutomaticConfigRepair(saved, undefined, state.env)).toBeNull();
      expect(claims.map(readClaim)).toEqual(claimsBefore);

      await closeOpenClawAgentDatabasesAsync(state.root);
      await fs.rename(state.agentDir("former"), path.join(state.root, "former-backup"));
      const { after } = await repairStoredConfig(state, configPath);
      expect(thinking(after.config)).toBe("high");
    },
  );

  it("preserves shared per-model adaptive entries for agents with different Google routes even outside their primary/fallback chain", async () => {
    const state = await makeState("google-adaptive-shared-map-");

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

    const { after } = await repairStoredConfig(state, configPath);
    expect(
      after.config.agents?.defaults?.models?.["google/gemini-3.5-flash-lite"]?.params?.thinking,
    ).toBe("high");
    expect(after.config.agents?.entries?.["sub-agent"]?.models).toBeUndefined();
    expect(
      after.config.agents?.entries?.["api-worker"]?.models?.["google/gemini-3.5-flash-lite"]?.params
        ?.thinking,
    ).toBe("minimal");
    expect(effectiveLevel(after.config, "google", "gemini-3.5-flash-lite", "api-worker")).toBe(
      "minimal",
    );
    expect(await planAutomaticConfigRepair(after, undefined, state.env)).toBeNull();
  });

  it("migrates empty configured model-map entries inheriting global adaptive and preserves fixed overrides across reload", async () => {
    const state = await makeState("google-adaptive-empty-map-");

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

    const { after } = await repairStoredConfig(state, configPath);
    expect(effectiveLevel(after.config, "google", "gemini-4-neon", "main")).toBe("high");
    expect(effectiveLevel(after.config, "google", "gemini-4-carbon", "main")).toBe("low");
    expect(effectiveLevel(after.config, "anthropic", "claude-opus-4-7", "main")).toBe("adaptive");
    expect(await planAutomaticConfigRepair(after, undefined, state.env)).toBeNull();
  });
});
