import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { isToolAllowed, resolveSandboxToolPolicyForAgent } from "../agents/sandbox/tool-policy.js";
import { readConfigFileSnapshot } from "../config/config.js";
import { findLegacyConfigIssues } from "../config/legacy.js";
import { writeOpenClawConfig } from "../config/test-helpers.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveCronStoreSelectionInDatabase } from "../cron/store/paths.js";
import { readPersistedInstalledPluginIndexInstallRecordsAsync } from "../plugins/installed-plugin-index-records.js";
import { seedInstalledPluginIndex } from "../plugins/test-helpers/installed-plugin-index.js";
import { stageBundledPluginSourceRoot } from "../plugins/test-helpers/vitest-plugin-host-graph.js";
import * as fetchProviders from "../plugins/web-fetch-providers.runtime.js";
import {
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { withEnvAsync } from "../test-utils/env.js";
import { useHistoricalFetchOrders } from "../test-utils/historical-fetch-orders.test-helpers.js";
import { getFreePort } from "../test-utils/ports.js";
import { createWebFetchTestProvider } from "../test-utils/web-provider-runtime.test-helpers.js";
import {
  prepareDoctorContext,
  withDoctorConfigMaintenance,
} from "./doctor-config-flow.test-support.js";
import { withDoctorConfigPreflightHome } from "./doctor-config-preflight.test-support.js";

afterEach(() => closeOpenClawStateDatabaseForTest());

function withMigrationHome(run: (home: string) => Promise<void>, env: NodeJS.ProcessEnv = {}) {
  return withDoctorConfigPreflightHome((home) =>
    withEnvAsync(
      {
        OPENCLAW_UPDATE_IN_PROGRESS: undefined,
        OPENCLAW_UPDATE_POST_CORE_CONVERGENCE: undefined,
        OPENCLAW_UPDATE_DEFER_CONFIGURED_PLUGIN_INSTALL_REPAIR: undefined,
        OPENCLAW_UPDATE_PARENT_SUPPORTS_DOCTOR_CONFIG_WRITE: undefined,
        OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
        ...env,
      },
      () => run(home),
    ),
  );
}

async function runDoctor(configPath: string, repair?: boolean) {
  const ctx = await prepareDoctorContext(configPath, { options: { nonInteractive: true, repair } });
  await ctx[Symbol.asyncDispose]();
}

async function writeFixture(home: string, config: unknown) {
  const configPath = await writeOpenClawConfig(home, config);
  return { configPath, original: await fs.readFile(configPath, "utf8") };
}

it.each([
  { grant: true, repair: true },
  { grant: false, repair: true },
  { grant: true, repair: undefined },
  { grant: false, repair: undefined },
])("backs up the prompt grant $grant exactly once (repair=$repair)", ({ grant, repair }) =>
  withMigrationHome(async (home) => {
    const privateConfig = { allowPromptInjection: "plugin-owned; leave unchanged" };
    const { configPath, original } = await writeFixture(home, {
      gateway: { mode: "local" },
      plugins: {
        enabled: false,
        entries: {
          example: {
            hooks: { allowPromptInjection: grant, allowConversationAccess: false },
            config: privateConfig,
          },
          inherited: { hooks: { timeoutMs: 1234 } },
        },
      },
    });
    const before = await readConfigFileSnapshot();
    expect(before.valid).toBe(false);
    expect(before.legacyIssues).toContainEqual({
      path: "plugins.entries",
      message: expect.stringContaining("allowPromptModification"),
    });
    expect(await fs.readFile(configPath, "utf8")).toBe(original);
    await withDoctorConfigMaintenance(() => runDoctor(configPath, repair));
    const saved = await readConfigFileSnapshot();
    expect(saved.valid).toBe(true);
    expect(saved.sourceConfig.plugins?.entries).toEqual({
      example: {
        hooks: { allowPromptModification: grant, allowConversationAccess: false },
        config: privateConfig,
      },
      inherited: { hooks: { timeoutMs: 1234 } },
    });
    expect(await fs.readFile(configPath + ".bak", "utf8")).toBe(original);
    await withDoctorConfigMaintenance(() => runDoctor(configPath, repair));
    expect((await readConfigFileSnapshot()).raw).toBe(saved.raw);
    expect(await fs.readFile(configPath + ".bak", "utf8")).toBe(original);
  }),
);

it.each([true, false])(
  "does not write any prompt grant when old and new keys conflict (%s)",
  (grant) =>
    withMigrationHome(async (home) => {
      const { configPath, original } = await writeFixture(home, {
        gateway: { mode: "local" },
        plugins: {
          enabled: false,
          entries: {
            first: { hooks: { allowPromptInjection: false } },
            conflict: { hooks: { allowPromptInjection: grant, allowPromptModification: !grant } },
          },
        },
      });
      await expect(runDoctor(configPath, true)).rejects.toThrow(
        "Cannot migrate plugins.entries.conflict.hooks",
      );
      expect(await fs.readFile(configPath, "utf8")).toBe(original);
    }),
);

it("preserves included prompt policy bytes when the two permission keys conflict", () =>
  withMigrationHome(async (home) => {
    const { configPath, original } = await writeFixture(home, {
      gateway: { mode: "local" },
      plugins: { $include: "plugin-policy.json" },
    });
    const includePath = path.join(path.dirname(configPath), "plugin-policy.json");
    const included = JSON.stringify(
      {
        enabled: false,
        entries: {
          example: { hooks: { allowPromptInjection: false, allowPromptModification: true } },
        },
      },
      null,
      2,
    );
    await fs.writeFile(includePath, included);
    await expect(runDoctor(configPath, true)).rejects.toThrow(
      "Cannot migrate plugins.entries.example.hooks",
    );
    expect(await fs.readFile(configPath, "utf8")).toBe(original);
    expect(await fs.readFile(includePath, "utf8")).toBe(included);
  }));

function writeVoiceCallReviewFixture(home: string, config: unknown, tts?: unknown) {
  return writeFixture(home, {
    gateway: { mode: "local" },
    meta: {
      migrations: {
        skillWorkshopPlugin: true,
        modelPolicyAllowlist: true,
        skillLibraryToolSplit: true,
      },
    },
    agents: { entries: { main: {} } },
    tts,
    plugins: {
      allow: ["voice-call", "skill-workshop"],
      entries: { "voice-call": { enabled: true, config } },
    },
  });
}

function voiceCallMigrationEnv() {
  return {
    OPENCLAW_DISABLE_BUNDLED_PLUGINS: undefined,
    OPENCLAW_BUNDLED_PLUGINS_DIR: stageBundledPluginSourceRoot("voice-call"),
    OPENCLAW_TEST_TRUST_BUNDLED_PLUGINS_DIR: "1",
  };
}

it.each(["config", "shared state"])(
  "uses only surviving evidence for an environment-only fetch provider in Doctor (evidence: %s)",
  (evidence) =>
    withMigrationHome(
      async (home) => {
        const { configPath } = await writeFixture(home, {
          ...(evidence === "config" ? { meta: { lastTouchedVersion: "2026.12.16" } } : {}),
          gateway: { mode: "local" },
          tools: { web: { fetch: { maxChars: 4321 } } },
        });
        await withDoctorConfigMaintenance(async () => {
          if (evidence === "config") {
            const ctx = await prepareDoctorContext(configPath, {
              options: { nonInteractive: true, repair: true },
            });
            try {
              expect(ctx.configResult.warnings?.join(" ")).toMatch(
                /writer has advanced.*config set tools.web.fetch.provider firecrawl.*config unset/is,
              );
            } finally {
              await ctx[Symbol.asyncDispose]();
            }
            return;
          }
          if (evidence === "shared state") {
            const { db } = openOpenClawStateDatabase();
            expect(resolveCronStoreSelectionInDatabase(db, undefined).status).toBe("ready");
            db.prepare("UPDATE schema_meta SET app_version = ? WHERE meta_key = 'primary'").run(
              "2026.12.16",
            );
            useHistoricalFetchOrders({ other: 60, firecrawl: 50 });
            const competing = vi
              .spyOn(fetchProviders, "resolvePluginWebFetchProvidersAsync")
              .mockResolvedValue(
                ["other", "firecrawl"].map((id) =>
                  createWebFetchTestProvider({
                    id,
                    pluginId: id,
                    autoDetectOrder: id === "firecrawl" ? 50 : 60,
                    credentialPath: "",
                    getConfiguredCredentialValue: () => "fixture",
                  }),
                ),
              );
            try {
              await runDoctor(configPath, true);
              const saved = await fs.readFile(configPath, "utf8");
              expect(JSON.parse(saved).tools.web.fetch.provider).toBe("firecrawl");
              await runDoctor(configPath, true);
              expect(await fs.readFile(configPath, "utf8")).toBe(saved);
            } finally {
              competing.mockRestore();
            }
          }
          await runDoctor(configPath, true);
        });
        const repaired = await readConfigFileSnapshot();
        if (evidence === "config") {
          expect(repaired.sourceConfig.tools?.web?.fetch?.provider).toBeUndefined();
          expect(repaired.sourceConfig.meta?.migrations?.webFetchProvider).toBeUndefined();
          expect(repaired.sourceConfig.tools?.web?.fetch?.maxChars).toBe(4321);
          return;
        }
        expect(repaired.parsed).toMatchObject({
          tools: { web: { fetch: { provider: "firecrawl", maxChars: 4321 } } },
        });
        expect(repaired.raw).not.toContain("fixture-fetch-key");
        const optedOut = structuredClone(repaired.sourceConfig);
        delete optedOut.tools?.web?.fetch?.provider;
        await fs.writeFile(configPath, JSON.stringify(optedOut));
        await withDoctorConfigMaintenance(() => runDoctor(configPath, true));
        expect(
          (await readConfigFileSnapshot()).sourceConfig.tools?.web?.fetch?.provider,
        ).toBeUndefined();
      },
      {
        OPENCLAW_DISABLE_BUNDLED_PLUGINS: undefined,
        OPENCLAW_BUNDLED_PLUGINS_DIR: stageBundledPluginSourceRoot("firecrawl"),
        OPENCLAW_TEST_TRUST_BUNDLED_PLUGINS_DIR: "1",
        FIRECRAWL_API_KEY: "fixture-fetch-key",
      },
    ),
);

it.each([true, undefined])(
  "preserves Voice Call speakers with a blank destination template (repair=%s)",
  (repair) =>
    withMigrationHome(
      async (home) => {
        const primary = "${VOICE_CALL_TEST_PRIMARY:-}";
        const fallback = "${VOICE_CALL_TEST_FALLBACK}";
        const route = (name: string, settings: Record<string, string>) => ({
          tts: { provider: name, providers: { [name]: settings } },
        });
        const numbers = (name: string, id: string) => ({
          "+12": route("openai", { speakerVoice: name, voice: id }),
          "+13": route("elevenlabs", { speakerVoiceId: name, voiceId: id }),
        });
        const speakers = (name: string, id: string) => ({
          plugins: { entries: { "voice-call": { config: { numbers: numbers(name, id) } } } },
        });
        const { configPath, original } = await writeVoiceCallReviewFixture(home, {
          provider: "mock",
          numbers: { ...numbers(primary, fallback), "+14": route("openai", { voice: "marin" }) },
        });
        const before = await readConfigFileSnapshot();
        expect(before.valid).toBe(true);
        expect(before.sourceConfig).toMatchObject(speakers("", "coral"));
        await runDoctor(configPath, repair);
        const saved = await readConfigFileSnapshot();
        expect(saved.valid).toBe(true);
        expect(saved.parsed).toMatchObject(speakers(primary, fallback));
        expect(saved.raw).not.toContain("coral");
        expect(saved.sourceConfig).toMatchObject(speakers("", "coral"));
        expect(saved.sourceConfig.plugins?.entries?.["voice-call"]?.config).toMatchObject({
          numbers: { "+14": route("openai", { speakerVoice: "marin" }) },
        });
        await withEnvAsync(
          { VOICE_CALL_TEST_PRIMARY: "alloy", VOICE_CALL_TEST_FALLBACK: " " },
          async () => {
            await runDoctor(configPath, repair);
            const reread = await readConfigFileSnapshot();
            expect(reread.sourceConfig).toMatchObject(speakers("alloy", " "));
            expect(reread.raw).toBe(saved.raw);
          },
        );
        expect(await fs.readFile(`${configPath}.bak`, "utf8")).toBe(original);
      },
      {
        ...voiceCallMigrationEnv(),
        VOICE_CALL_TEST_PRIMARY: undefined,
        VOICE_CALL_TEST_FALLBACK: "coral",
      },
    ),
);

it("preserves Voice Call speakers across global, default and number aliases", () =>
  withMigrationHome(async (home) => {
    const tts = { providers: { openai: { voice: "coral" }, elevenlabs: { voiceId: "global" } } };
    const config = {
      provider: "mock",
      tts: { provider: "openai", providers: { openai: { voice: "alloy" } } },
      numbers: {
        "+12": {
          tts: { provider: "elevenlabs", providers: { elevenlabs: { voiceId: "number" } } },
        },
      },
    };
    const { configPath, original } = await writeVoiceCallReviewFixture(home, config, tts);
    const before = await readConfigFileSnapshot();
    expect(before.valid).toBe(true);
    expect(findLegacyConfigIssues(before.sourceConfig, before.parsed)).toContainEqual({
      path: "tts",
      reviewOnly: true,
      message: expect.stringContaining("streaming"),
    });
    await runDoctor(configPath);
    await runDoctor(configPath, true);
    expect(await fs.readFile(configPath, "utf8")).toBe(original);
    await expect(fs.stat(`${configPath}.bak`)).rejects.toMatchObject({ code: "ENOENT" });
  }, voiceCallMigrationEnv()));

it("preserves Voice Call speakers without a write for review-only settings", () =>
  withMigrationHome(async (home) => {
    const config = {
      provider: "mock",
      tts: {
        provider: "elevenlabs",
        providers: { elevenlabs: { voice: "native", voiceId: "stream" } },
      },
    };
    const { configPath, original } = await writeVoiceCallReviewFixture(home, config);
    await runDoctor(configPath, true);
    expect(await fs.readFile(configPath, "utf8")).toBe(original);
    await expect(fs.stat(`${configPath}.bak`)).rejects.toMatchObject({ code: "ENOENT" });
  }, voiceCallMigrationEnv()));

it.each([
  { repair: true, enabled: false },
  { repair: undefined, enabled: true },
])("preserves Voice Call speakers on upgrade (repair=$repair)", ({ repair, enabled }) =>
  withMigrationHome(
    async (home) => {
      const voice = "${VOICE_CALL_TEST_VOICE}";
      const apiKey = { source: "env", provider: "default", id: "VOICE_CALL_MIGRATION_TEST_KEY" };
      const config = {
        provider: "mock",
        tts: {
          provider: "openai",
          providers: {
            openai: { apiKey, voice },
            elevenlabs: { voice: "first", voiceId: "second" },
          },
        },
        numbers: {
          "+12": {
            tts: { provider: "microsoft", providers: { microsoft: { voice: "en-US-AvaNeural" } } },
          },
        },
      };
      const { configPath, original } = await writeFixture(home, {
        gateway: { mode: "local" },
        plugins: { allow: ["voice-call"], entries: { "voice-call": { enabled, config } } },
      });
      expect((await readConfigFileSnapshot()).valid).toBe(true);
      await runDoctor(configPath, repair);
      const saved = await readConfigFileSnapshot();
      expect(saved.valid).toBe(true);
      expect(saved.parsed).toMatchObject({
        plugins: {
          entries: {
            "voice-call": { config: { tts: { providers: { openai: { speakerVoice: voice } } } } },
          },
        },
      });
      expect(saved.raw).toContain(voice);
      expect(saved.raw).not.toContain("coral");
      expect(saved.sourceConfig.plugins?.entries?.["voice-call"]).toEqual({
        enabled,
        config: {
          provider: "mock",
          tts: {
            provider: "openai",
            providers: {
              openai: { apiKey, speakerVoice: " coral " },
              elevenlabs: { voice: "first", voiceId: "second" },
            },
          },
          numbers: {
            "+12": {
              tts: {
                provider: "microsoft",
                providers: { microsoft: { speakerVoice: "en-US-AvaNeural" } },
              },
            },
          },
        },
      });
      expect(await fs.readFile(`${configPath}.bak`, "utf8")).toBe(original);
      await runDoctor(configPath, repair);
      expect((await readConfigFileSnapshot()).raw).toBe(saved.raw);
      expect(await fs.readFile(`${configPath}.bak`, "utf8")).toBe(original);
    },
    { ...voiceCallMigrationEnv(), VOICE_CALL_TEST_VOICE: " coral " },
  ),
);

it("backs up and persists inherited Talk SecretRefs for an unmarked published updater", () =>
  withMigrationHome(async (home) => {
    const apiKey = { source: "env", provider: "default", id: "TALK_MIGRATION_TEST_KEY" } as const;
    const voiceConfig = {
      realtime: { provider: "openai", providers: { openai: { apiKey } } },
      streaming: { provider: "openai-realtime" },
    };
    const raw = {
      gateway: { mode: "local" as const },
      talk: { realtime: { speakerVoice: "marin" } },
      plugins: {
        enabled: false,
        entries: { "voice-call": { config: voiceConfig } },
      },
    };
    const { configPath, original } = await writeFixture(home, raw);
    const before = await readConfigFileSnapshot();
    expect(before).toMatchObject({ valid: true, raw: original });
    expect(before.sourceConfig.talk).toEqual(raw.talk);
    expect(findLegacyConfigIssues(before.sourceConfig, before.parsed)).toContainEqual({
      path: "plugins.entries.voice-call.config.realtime",
      message: expect.stringContaining("talk.realtime"),
    });

    await runDoctor(configPath);
    const saved = await readConfigFileSnapshot();
    expect(saved.valid).toBe(true);
    expect(saved.sourceConfig.talk?.realtime).toEqual({
      provider: "openai",
      providers: { openai: { apiKey } },
      speakerVoice: "marin",
    });
    expect(saved.sourceConfig.plugins?.entries?.["voice-call"]?.config).toEqual(voiceConfig);
    expect(await fs.readFile(`${configPath}.bak`, "utf8")).toBe(original);
    await runDoctor(configPath);
    expect((await readConfigFileSnapshot()).raw).toBe(saved.raw);
    expect(await fs.readFile(`${configPath}.bak`, "utf8")).toBe(original);
  }));

it.each([
  { extra: "session_status", repaired: true, sandbox: false },
  { extra: "exec", repaired: false, sandbox: false },
  { extra: "message", repaired: false, sandbox: true },
])(
  "preserves permissions during repair ($extra, sandbox=$sandbox)",
  ({ extra, repaired, sandbox }) =>
    withMigrationHome(async (home) => {
      const tools = sandbox
        ? { sandbox: { tools: { allow: ["read", "message"], alsoAllow: [extra] } } }
        : { profile: "minimal" as const, allow: ["session_status", "exec"], alsoAllow: [extra] };
      const raw: OpenClawConfig = {
        gateway: { mode: "local", port: await getFreePort() },
        plugins: { enabled: false },
        tools: sandbox ? { sandbox: { tools: { alsoAllow: ["exec"] } } } : { alsoAllow: ["exec"] },
        agents: { ownership: "explicit", entries: { restricted: { tools } } },
      };
      const { configPath, original } = await writeFixture(home, raw);
      const before = resolveSandboxToolPolicyForAgent(raw, "restricted");
      if (sandbox) {
        expect(isToolAllowed(before, "exec")).toBe(false);
      }
      await runDoctor(configPath, true);
      const saved = await readConfigFileSnapshot();
      expect(saved.valid).toBe(repaired);
      if (sandbox) {
        const after = resolveSandboxToolPolicyForAgent(saved.sourceConfig, "restricted");
        expect(isToolAllowed(after, "exec")).toBe(false);
        expect(after).toStrictEqual(before);
      } else {
        expect(saved.sourceConfig.agents?.entries?.restricted?.tools?.alsoAllow).toEqual(
          repaired ? [] : [extra],
        );
      }
      if (repaired) {
        expect(await fs.readFile(`${configPath}.bak`, "utf8")).toBe(original);
      } else {
        expect(saved.raw).toBe(original);
      }
    }),
);

it("normalizes retired metadata and Code Mode config for an unmarked npm updater without repair flags", () =>
  withMigrationHome(async (home) => {
    const { configPath, original } = await writeFixture(home, {
      meta: { lastTouchedVersion: "2026.3.31", lastTouchedAt: "2026-03-31T00:00:00.000Z" },
      gateway: { mode: "local", port: 19092 },
      tools: {
        codeMode: {
          enabled: true,
          runtime: "quickjs-wasi",
          languages: ["typescript"],
          timeoutMs: 2500,
        },
      },
      plugins: { enabled: false },
    });
    expect((await readConfigFileSnapshot()).valid).toBe(false);
    await using ctx = await prepareDoctorContext(configPath, { options: { nonInteractive: true } });
    expect(ctx.prompter.shouldRepair).toBe(false);
    const saved = await readConfigFileSnapshot();
    expect(saved.valid).toBe(true);
    expect(saved.sourceConfig).not.toHaveProperty("meta.lastTouchedAt");
    expect(saved.sourceConfig.gateway).toEqual({ mode: "local", port: 19092 });
    expect(saved.sourceConfig.tools?.codeMode).toEqual({
      enabled: true,
      executor: "quickjs",
      timeoutMs: 2500,
    });
    expect(await fs.readFile(`${configPath}.bak`, "utf8")).toBe(original);
  }));

it.each<[string, NodeJS.ProcessEnv?]>([
  ["legacy", { OPENCLAW_UPDATE_IN_PROGRESS: "legacy" }],
  ["include"],
  ["invalid"],
  ["future"],
  ["readonly", { OPENCLAW_CONFIG_READONLY: "1" }],
  ["nix", { OPENCLAW_NIX_MODE: "1" }],
  [
    "handoff",
    { OPENCLAW_UPDATE_IN_PROGRESS: "1", OPENCLAW_UPDATE_PARENT_SUPPORTS_DOCTOR_CONFIG_WRITE: "1" },
  ],
  ["missing-plugin", { OPENCLAW_UPDATE_IN_PROGRESS: "1" }],
])("preserves %s config bytes during ordinary Doctor", (kind, env) =>
  withMigrationHome(
    async (home) => {
      const legacy = kind === "legacy";
      const include = kind === "include";
      const canonical = { source: "path" as const, installPath: path.join(home, "canonical") };
      if (legacy) {
        await seedInstalledPluginIndex(
          { existing: canonical },
          { config: { plugins: { enabled: false } } },
        );
      }
      const configPath = await writeOpenClawConfig(home, {
        ...(legacy
          ? { agents: { list: [{ id: "main", name: "Operator" }, { id: "helper" }] } }
          : {}),
        meta: {
          lastTouchedAt: legacy ? "2026-02-15T00:00:00.000Z" : "2026-03-31T00:00:00.000Z",
          lastTouchedVersion: legacy ? "2026.2.15" : kind === "future" ? "9999.1.1" : "2026.3.31",
          ...(kind === "invalid" ? { unknownSetting: true } : {}),
        },
        gateway: include ? { $include: "gateway.json" } : { mode: "local" },
        plugins:
          kind === "missing-plugin"
            ? { load: { paths: [path.join(home, "missing-plugin")] } }
            : { enabled: false },
      });
      if (include) {
        await fs.writeFile(path.join(path.dirname(configPath), "gateway.json"), '{"mode":"local"}');
      }
      const original = await fs.readFile(configPath, "utf8");

      await runDoctor(configPath, legacy || undefined);
      expect(await fs.readFile(configPath, "utf8")).toBe(original);
      await expect(fs.access(`${configPath}.bak`)).rejects.toMatchObject({ code: "ENOENT" });
      if (legacy) {
        expect(await readPersistedInstalledPluginIndexInstallRecordsAsync()).toEqual({
          existing: canonical,
        });
      }
    },
    {
      OPENCLAW_CONFIG_READONLY: undefined,
      OPENCLAW_NIX_MODE: undefined,
      OPENCLAW_ALLOW_OLDER_BINARY_DESTRUCTIVE_ACTIONS: undefined,
      ...env,
    },
  ),
);
