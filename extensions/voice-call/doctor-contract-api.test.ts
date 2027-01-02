import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expectDefined } from "@openclaw/normalization-core";
import {
  createPluginStateKeyedStoreForTests,
  resetPluginStateStoreForTests,
} from "openclaw/plugin-sdk/plugin-state-test-runtime";
import type { PluginDoctorStateMigrationContext } from "openclaw/plugin-sdk/runtime-doctor-migrations";
import {
  closeOpenClawStateDatabaseAsync,
  withStateMigrationBackupForTest,
} from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  legacyConfigRules,
  normalizeCompatibilityConfig,
  resolveSessionStoreAgentIds,
  stateMigrations,
} from "./doctor-contract-api.js";
import { normalizeVoiceCallConfig, resolveVoiceCallEffectiveConfig } from "./src/config.js";
import { installVoiceCallStateRuntimeForTests } from "./src/manager.test-harness.js";
import { loadActiveCallsFromStore } from "./src/manager/store.js";
import { resolvePreferredTtsVoice } from "./src/tts-provider-voice.js";

const tempDirs = useAutoCleanupTempDirTracker((cleanup) => {
  afterEach(async () => {
    vi.doUnmock("openclaw/plugin-sdk/doctor-repair-runtime");
    await closeOpenClawStateDatabaseAsync();
    resetPluginStateStoreForTests();
    cleanup();
  });
});

function pluginConfig(config: Record<string, unknown>, id = "voice-call") {
  return { plugins: { entries: { [id]: { config } } } };
}

describe("Voice Call speaker migration", () => {
  it.each([
    ["openai", { voice: " coral " }, { speakerVoice: " coral " }],
    ["microsoft", { voice: "new", rate: "+4%" }, { speakerVoice: "new", rate: "+4%" }],
    ["edge", { voice: "other" }, { speakerVoice: "other" }],
    ["elevenlabs", { voiceId: "id" }, { speakerVoiceId: "id" }],
  ] as const)(
    "maps %s aliases without changing the selected voice (%j)",
    (id, previous, expected) => {
      const input = { tts: { provider: id, providers: { [id]: previous } } };
      const cfg = pluginConfig(input);
      const original = structuredClone(cfg);
      const rule = expectDefined(legacyConfigRules[0], "speaker rule");
      expect(rule.match(input, cfg)).toBe(true);
      const { config, changes } = normalizeCompatibilityConfig({ cfg });
      expect(changes).toHaveLength(1);
      expect(config).toEqual(
        pluginConfig({ tts: { provider: id, providers: { [id]: expected } } }),
      );
      expect(cfg).toEqual(original);
      const saved = config.plugins?.entries?.["voice-call"]?.config;
      expect(resolvePreferredTtsVoice(normalizeVoiceCallConfig(saved))).toBe(
        resolvePreferredTtsVoice(normalizeVoiceCallConfig(input)),
      );
      expect(legacyConfigRules.some((item) => item.match(saved, config))).toBe(false);
      expect(normalizeCompatibilityConfig({ cfg: config })).toEqual({ config, changes: [] });
    },
  );

  it.each([
    ["openai", { speakerVoice: "kept", voice: "old" }],
    ["elevenlabs", { speakerVoiceId: "kept", voiceId: "old" }],
    ["xai", { speakerVoiceId: "  ", voiceId: "sal" }],
    ["elevenlabs", { voice: "native", voiceId: "stream" }],
    ["elevenlabs", { voice: "native" }],
    ["openai", { voiceId: "native" }],
    ["microsoft", { voiceId: "native" }],
    ["xai", { speakerVoiceId: "female", voice: "male" }],
    ["google", { voiceName: "Kore" }],
    ["openai", { voice: " " }],
  ] as const)("leaves ambiguous %s fields for review (%j)", (id, previous) => {
    const input = { tts: { provider: id, providers: { [id]: previous } } };
    for (const pluginId of ["voice-call", "@openclaw/voice-call"]) {
      const cfg = pluginConfig(input, pluginId);
      const original = structuredClone(cfg);
      const matching = legacyConfigRules.filter(
        (rule) => rule.path[2] === pluginId && rule.match(input, cfg),
      );
      expect(matching).toEqual([
        expect.objectContaining({
          path: ["plugins", "entries", pluginId, "config"],
          reviewOnly: true,
          message: expect.stringContaining("streaming"),
        }),
      ]);
      expect(normalizeCompatibilityConfig({ cfg })).toEqual({ config: original, changes: [] });
    }
  });

  it("repairs sibling speakers independently and keeps provider collisions local", () => {
    const route = (openai: Record<string, string>, extra = {}) => ({
      tts: { provider: "openai", providers: { openai, ...extra } },
    });
    const conflict = { edge: { voice: "a" }, microsoft: { voice: "b" } };
    const input = {
      numbers: {
        "+12": route({ voice: "coral" }, conflict),
        "+13": route({ voice: "marin" }, { microsoft: { voice: "other" } }),
      },
    };
    const { config } = normalizeCompatibilityConfig({ cfg: pluginConfig(input) });
    expect(config).toEqual(
      pluginConfig({
        numbers: {
          "+12": route({ speakerVoice: "coral" }, conflict),
          "+13": route({ speakerVoice: "marin" }, { microsoft: { speakerVoice: "other" } }),
        },
      }),
    );
    const saved = config.plugins?.entries?.["voice-call"]?.config;
    const defaults = normalizeVoiceCallConfig(saved);
    for (const [number, voice] of Object.entries({ "+12": "coral", "+13": "marin" })) {
      expect(
        resolvePreferredTtsVoice(resolveVoiceCallEffectiveConfig(defaults, number).config),
      ).toBe(voice);
    }
    const matches = legacyConfigRules.filter((rule) => rule.match(saved, config));
    expect(matches.length).toBeGreaterThan(0);
    expect(matches.every((rule) => rule.reviewOnly)).toBe(true);
    expect(normalizeCompatibilityConfig({ cfg: config })).toEqual({ config, changes: [] });
  });

  it("keeps a number's inherited voice when only the route uses an alias", () => {
    const input = {
      tts: { provider: "openai", providers: { openai: { speakerVoice: "coral", speed: 1 } } },
      numbers: { "+12": { tts: { providers: { openai: { voiceId: "alloy" } } } } },
    };
    const cfg = pluginConfig(input);
    const { config, changes } = normalizeCompatibilityConfig({ cfg });
    expect(changes).toEqual([]);
    const defaults = normalizeVoiceCallConfig(config.plugins?.entries?.["voice-call"]?.config);
    const route = resolveVoiceCallEffectiveConfig(defaults, "+12").config;
    expect(resolvePreferredTtsVoice(defaults)).toBe("coral");
    expect(resolvePreferredTtsVoice(route)).toBe("coral");
    expect(route.tts?.providers?.openai).toEqual({
      speakerVoice: "coral",
      voiceId: "alloy",
      speed: 1,
    });
  });

  it("leaves a shared default in place when the number or global config supplies the other layer", () => {
    const input = { tts: { provider: "openai", providers: { openai: { voice: "marin" } } } };
    const override = { tts: { providers: { openai: { speakerVoice: "coral" } } } };
    for (const cfg of [
      { ...pluginConfig(input), ...override },
      pluginConfig({ ...input, numbers: { "+12": override } }, "@openclaw/voice-call"),
    ]) {
      const original = structuredClone(cfg);
      expect(normalizeCompatibilityConfig({ cfg })).toEqual({ config: original, changes: [] });
    }
  });
});

function migrationParams(stateDir: string, store?: string, home = stateDir) {
  const env = { ...process.env, HOME: home, OPENCLAW_STATE_DIR: stateDir };
  return {
    config: store ? pluginConfig({ store }) : {},
    env,
    stateDir,
    oauthDir: path.join(stateDir, "oauth"),
    context: {
      openPluginStateKeyedStore: (options) =>
        createPluginStateKeyedStoreForTests("voice-call", { ...options, env: options.env ?? env }),
    } satisfies PluginDoctorStateMigrationContext,
  };
}

it.each(["detectLegacyState", "migrateLegacyState"] as const)(
  "%s leaves absent state untouched without loading repair machinery",
  async (method) => {
    const root = tempDirs.make("openclaw-voice-call-absent-");
    vi.doMock("openclaw/plugin-sdk/doctor-repair-runtime", () => {
      throw new Error("absent Voice Call state must not load repair machinery");
    });
    const migration = expectDefined(stateMigrations[1], "voice-call schema migration");
    const result = await migration[method](migrationParams(root));
    expect(result).toEqual(method === "detectLegacyState" ? null : { changes: [], warnings: [] });
    expect(await fs.readdir(root)).toEqual([]);
  },
);

describe("voice-call doctor state migration", () => {
  let stateDir = "";
  let storePath = "";
  beforeEach(() => {
    resetPluginStateStoreForTests();
    stateDir = tempDirs.make("openclaw-voice-call-doctor-");
    storePath = path.join(stateDir, "custom-store");
    installVoiceCallStateRuntimeForTests();
  });

  it.each([
    [
      pluginConfig({ agentId: "Voice", numbers: { a: { agentId: "Cards" }, b: {} } }),
      ["cards", "voice"],
    ],
    [pluginConfig({}, "@openclaw/voice-call"), ["main"]],
    [{ plugins: { entries: { "voice-call": { enabled: true } } } }, ["main"]],
  ] as const)("reports session-store agents for %j", (cfg, expected) => {
    expect(resolveSessionStoreAgentIds({ cfg })).toEqual(expected);
  });

  it.each(["voice-calls", "custom-store", "home$&d/dollar-store"])(
    "keeps the retired %s call log aside without changing its bytes or creating SQLite state",
    async (location) => {
      const store = path.join(stateDir, location);
      await fs.mkdir(store, { recursive: true });
      const source = path.join(store, "calls.jsonl");
      const bytes = Buffer.from('{"callId":"unmigrated"}\n{invalid retained bytes\n');
      await fs.writeFile(source, bytes);
      const migration = expectDefined(stateMigrations[0], "retired call-log migration");
      const params = migrationParams(
        stateDir,
        location === "voice-calls"
          ? undefined
          : location === "custom-store"
            ? store
            : "~/dollar-store",
        path.join(stateDir, "home$&d"),
      );
      await expect(migration.detectLegacyState(params)).resolves.toMatchObject({
        preview: [expect.stringContaining(source)],
      });
      await expect(migration.migrateLegacyState(params)).resolves.toMatchObject({
        changes: [expect.stringContaining("2026.9.7")],
        warnings: [],
      });
      const kept = path.join(store, "retired-before-july-2026");
      expect(await fs.readFile(path.join(kept, "calls.jsonl"))).toEqual(bytes);
      expect(await fs.readdir(kept)).toEqual(["calls.jsonl"]);
      expect(await fs.readdir(store)).toEqual(["retired-before-july-2026"]);
    },
  );

  it("repairs the plugin-local SQLite schema without a legacy call log", async () => {
    const databasePath = path.join(storePath, "state", "openclaw.sqlite");
    await fs.mkdir(path.dirname(databasePath), { recursive: true });
    const db = new DatabaseSync(databasePath);
    try {
      db.exec(`
        PRAGMA user_version = 1;
        CREATE TABLE audit_events (
          sequence INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL UNIQUE,
          source_id TEXT NOT NULL UNIQUE, source_sequence INTEGER NOT NULL, occurred_at INTEGER NOT NULL,
          kind TEXT NOT NULL, action TEXT NOT NULL, status TEXT NOT NULL, error_code TEXT,
          actor_type TEXT NOT NULL, actor_id TEXT NOT NULL, agent_id TEXT NOT NULL,
          session_key TEXT, session_id TEXT, run_id TEXT NOT NULL, tool_call_id TEXT, tool_name TEXT
        );
      `);
    } finally {
      db.close();
    }
    const migration = expectDefined(stateMigrations[1], "voice-call schema migration");
    const params = migrationParams(stateDir, storePath);

    await expect(migration.detectLegacyState(params)).resolves.toMatchObject({
      preview: expect.arrayContaining([
        "- Voice Call SQLite schema: audit event ledger -> versioned message lifecycle schema",
        "- Voice Call SQLite schema: tables -> SQLite STRICT typing",
      ]),
    });
    await expect(
      withStateMigrationBackupForTest({ env: params.env }, () =>
        migration.migrateLegacyState(params),
      ),
    ).resolves.toEqual({
      changes: expect.arrayContaining([
        "Migrated Voice Call SQLite audit event ledger -> versioned message lifecycle schema",
        expect.stringMatching(
          /^Migrated Voice Call SQLite tables to SQLite STRICT typing \(\d+\)$/,
        ),
      ]),
      warnings: [],
    });
    await expect(migration.detectLegacyState(params)).resolves.toBeNull();
    expect((await loadActiveCallsFromStore(storePath)).activeCalls.size).toBe(0);
  });
});
