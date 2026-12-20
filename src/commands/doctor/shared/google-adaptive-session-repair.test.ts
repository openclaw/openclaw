import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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
  it("rewrites adaptive and auto thinkingLevel only for removed Google models", () => {
    const cases: Array<{
      entry: SessionEntry;
      defaultModel?: { provider?: string; model?: string };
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
          sessionId: "pro-latest",
          updatedAt: 1,
          modelProvider: "google",
          model: "gemini-pro-latest",
          thinkingLevel: "adaptive",
        },
        expectedChanged: true,
        expectedLevel: "high",
      },
      {
        entry: {
          sessionId: "lite",
          updatedAt: 1,
          modelProvider: "google",
          model: "gemini-3.5-flash-lite",
          thinkingLevel: "adaptive",
        },
        expectedChanged: true,
        expectedLevel: "minimal",
      },
      {
        entry: {
          sessionId: "carbon",
          updatedAt: 1,
          thinkingLevel: "adaptive",
        },
        defaultModel: { provider: "google", model: "gemini-4-carbon" },
        expectedChanged: true,
        expectedLevel: "medium",
      },
      {
        entry: {
          sessionId: "gemma4",
          updatedAt: 1,
          providerOverride: "google-vertex",
          modelOverride: "gemma-4-26b-a4b-it",
          thinkingLevel: "adaptive",
        },
        expectedChanged: true,
        expectedLevel: "high",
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
      expect(repairGoogleAdaptiveSessionEntry(testCase.entry, testCase.defaultModel)).toBe(
        testCase.expectedChanged,
      );
      expect(testCase.entry.thinkingLevel).toBe(testCase.expectedLevel);
    }
  });

  it("migrates persisted session records on disk via doctor repair and stays idempotent", async () => {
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
          model: "google/gemini-4-neon",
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
    await replaceSessionEntry(scope("flash-lite"), {
      sessionId: "s-lite",
      updatedAt: 1_700_000_000_000,
      modelProvider: "google",
      model: "gemini-3.5-flash-lite",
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
    expect(loadSessionEntryReadOnly(scope("flash-lite"))?.thinkingLevel).toBe("minimal");
    expect(loadSessionEntryReadOnly(scope("gemini25"))?.thinkingLevel).toBe("adaptive");
    expect(loadSessionEntryReadOnly(scope("claude"))?.thinkingLevel).toBe("adaptive");

    const rerun = await maybeRepairCodexSessionRoutes({
      cfg,
      env: state.env,
      shouldRepair: true,
    });
    expect(rerun.changes).toEqual([]);
  });

  it("discovers google doctor contract and migrates persisted openclaw.json on disk idempotently", async () => {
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
            fallbacks: ["google/gemini-3.5-flash-lite"],
          },
          thinkingDefault: "adaptive",
          models: {
            "google/gemini-4-carbon": { params: { thinking: "adaptive" } },
            "google/gemini-2.5-flash": { params: { thinking: "adaptive" } },
            "anthropic/claude-opus-4-7": { params: { thinking: "adaptive" } },
          },
        },
        entries: {
          main: {},
          lite: {
            model: "google/gemini-3.5-flash-lite",
            thinkingDefault: "adaptive",
          },
          claude: {
            model: "anthropic/claude-opus-4-7",
            thinkingDefault: "adaptive",
          },
        },
      },
    };
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    await fs.writeFile(
      configPath,
      `${JSON.stringify(legacyConfig, null, 2)}
`,
      "utf8",
    );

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
    expect(plan?.changes.length).toBeGreaterThanOrEqual(4);

    await commitAutomaticConfigRepair(plan!, before);

    const after = await readSnapshot();
    expect(after.valid).toBe(true);
    expect(after.config.agents?.defaults?.thinkingDefault).toBe("adaptive");
    expect(after.config.agents?.defaults?.models?.["google/gemini-4-neon"]?.params?.thinking).toBe(
      "high",
    );
    expect(
      after.config.agents?.defaults?.models?.["google/gemini-3.5-flash-lite"]?.params?.thinking,
    ).toBe("minimal");
    expect(
      after.config.agents?.defaults?.models?.["google/gemini-4-carbon"]?.params?.thinking,
    ).toBe("medium");
    expect(
      after.config.agents?.defaults?.models?.["google/gemini-2.5-flash"]?.params?.thinking,
    ).toBe("adaptive");
    expect(
      after.config.agents?.defaults?.models?.["anthropic/claude-opus-4-7"]?.params?.thinking,
    ).toBe("adaptive");
    expect(after.config.agents?.entries?.lite?.thinkingDefault).toBe("minimal");
    expect(after.config.agents?.entries?.claude?.thinkingDefault).toBe("adaptive");

    const secondPlan = await planAutomaticConfigRepair(after, undefined, state.env);
    expect(secondPlan).toBeNull();
  });
});
