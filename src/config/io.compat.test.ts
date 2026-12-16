import fs from "node:fs/promises";
import path from "node:path";
import { Type } from "typebox";
import { afterEach, expect, it, vi } from "vitest";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import type { AnyAgentTool } from "../agents/agent-tools.types.js";
import {
  filterLocalModelLeanTools,
  isLocalModelLeanEnabled,
  resolveLocalModelLeanPreserveToolNames,
} from "../agents/local-model-lean.js";
import { prepareCandidateModelProfile } from "../agents/model-profile-selection.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
} from "../state/openclaw-state-db.js";
import { createPathResolutionEnv, withEnvAsync } from "../test-utils/env.js";
import { VERSION } from "../version.js";
import { createConfigIO } from "./io.factory.js";
import type { ConfigIoFactoryOptions } from "./io.types.js";
import { hasRememberedNativeRuntimeConsent } from "./native-runtime-consent.js";
import { normalizeExecSafeBinProfilesInConfig } from "./normalize-exec-safe-bin.js";
import type { OpenClawConfig } from "./types.openclaw.js";

vi.mock("../commands/doctor/shared/legacy-config-compat.js", () => ({
  applyLegacyDoctorMigrations: () => {
    throw new Error("config IO compatibility tests must not enter recovery migration");
  },
}));

vi.mock("../plugins/plugin-metadata-snapshot.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/plugin-metadata-snapshot.js")>()),
  resolvePluginMetadataSnapshot: () => ({
    manifestRegistry: { plugins: [], diagnostics: [] },
  }),
}));

const roots = createTempDirTracker();
afterEach(() => roots.cleanup());

async function fixture(authored: unknown, extra: ConfigIoFactoryOptions = {}) {
  const home = roots.make("openclaw-config-compat-");
  const configPath = path.join(home, "openclaw.json");
  const logger = { error: vi.fn(), warn: vi.fn() };
  const options = {
    configPath,
    homedir: () => home,
    logger,
    ...extra,
    env: { HOME: home, ...extra.env },
  };
  const write = (config: unknown) => fs.writeFile(configPath, JSON.stringify(config, null, 2));
  await write(authored);
  return { configPath, logger, options, write, io: createConfigIO(options) };
}

it("loads saved native runtime IDs without granting consent to a replacement runtime or another agent", async () => {
  const consent = ["claude-cli", "acp-opencode"];
  const { io, configPath } = await fixture({
    agents: {
      ownership: "explicit",
      entries: { main: { nativeRuntimeConsent: consent }, other: {} },
    },
  });
  const before = await fs.readFile(configPath, "utf8");
  const { valid, runtimeConfig, issues } = await io.readConfigFileSnapshot();
  expect(issues).toEqual([]);
  expect(valid).toBe(true);
  expect(runtimeConfig.agents?.entries?.main?.nativeRuntimeConsent).toEqual(consent);
  expect(hasRememberedNativeRuntimeConsent(runtimeConfig, "main", "acp-opencode")).toBe(true);
  expect(hasRememberedNativeRuntimeConsent(runtimeConfig, "main", "claude-cli")).toBe(true);
  expect(hasRememberedNativeRuntimeConsent(runtimeConfig, "main", "claude")).toBe(false);
  expect(hasRememberedNativeRuntimeConsent(runtimeConfig, "other", "acp-opencode")).toBe(false);
  await expect(fs.readFile(configPath, "utf8")).resolves.toBe(before);
});

it("leaves retired context-budget shapes for Doctor instead of normalizing runtime reads", async () => {
  const provider = {
    contextTokens: 64_000,
    contextWindow: 128_000,
    models: [{ id: "gpt-5.4", name: "GPT-5.4" }],
  };
  const authored = {
    models: { providers: { openai: provider } },
    agents: {
      defaults: { contextTokens: 48_000 },
      entries: { ops: { contextTokens: 32_000 } },
    },
  };
  const { io, configPath } = await fixture(authored, { pluginValidation: "core-only" });
  const raw = await fs.readFile(configPath, "utf-8");
  expect(() => io.loadConfig()).toThrow(/contextTokens|contextWindow/);
  const snapshot = await io.readConfigFileSnapshot();
  expect(snapshot).toMatchObject({
    valid: false,
    sourceConfig: authored,
    sourceConfigBeforeMigrations: authored,
  });
  await expect(fs.readFile(configPath, "utf-8")).resolves.toBe(raw);
});

it("logs each warning payload once until warnings clear", async () => {
  const { io, logger, options, write } = await fixture({});
  const load = () => createConfigIO(options).loadConfig();
  const removed = (pluginId: string) => ({
    plugins: { entries: { [pluginId]: { enabled: false } } },
  });
  const checkWarning = async (pluginId: string, count: number) => {
    await write(removed(pluginId));
    load();
    expect(logger.warn).toHaveBeenCalledTimes(count);
  };

  await write(removed("google-antigravity-auth"));
  load();
  load();
  expect(logger.warn).toHaveBeenCalledTimes(1);
  expect(logger.warn).toHaveBeenCalledWith(
    "Config warnings: plugins.entries.google-antigravity-auth: plugin removed: google-antigravity-auth (stale config entry ignored; remove it from plugins config)",
  );

  createConfigIO({ ...options, pluginValidation: "skip" }).loadConfig();
  load();
  expect(logger.warn).toHaveBeenCalledTimes(1);

  await write({ ...removed("google-antigravity-auth"), gateway: { port: "invalid" } });
  expect(load).toThrow();
  await checkWarning("google-antigravity-auth", 1);

  await checkWarning("google-gemini-cli-auth", 2);

  await write({});
  load();
  await checkWarning("google-gemini-cli-auth", 3);

  await write(null);
  expect(load).toThrow(expect.objectContaining({ code: "INVALID_CONFIG" }));
  expect(await io.readConfigFileSnapshot()).toMatchObject({ exists: true, valid: false });
  await checkWarning("google-gemini-cli-auth", 3);
});

it.each([undefined, "1"])("reports newer config unless update handoff is %s", async (handoff) => {
  const { io, logger } = await fixture(
    { meta: { lastTouchedVersion: "9999.1.1" }, gateway: { mode: "local" } },
    handoff ? { env: { OPENCLAW_UPDATE_POST_CORE: handoff } } : {},
  );
  io.loadConfig();
  if (handoff) {
    expect(logger.warn).not.toHaveBeenCalled();
  } else {
    expect(logger.warn).toHaveBeenCalledWith(
      `Your OpenClaw config was written by version 9999.1.1, but this command is running ${VERSION}.\nCheck: \`openclaw --version\`, \`which openclaw\`, and \`openclaw gateway status --deep\`.\nIf unexpected, update PATH so \`openclaw\` points to the version you want, or reinstall the Gateway service from that same OpenClaw install.`,
    );
  }
});

it("normalizes safe-bin config entries at config load time", () => {
  const globalExec = {
    safeBinTrustedDirs: [" /custom/bin ", "", "/custom/bin", "/agent/bin"],
    safeBinProfiles: { " MyFilter ": { allowedValueFlags: ["--limit", " --limit ", ""] } },
  };
  const agentExec = {
    safeBinTrustedDirs: [" /ops/bin ", "/ops/bin"],
    safeBinProfiles: { " Custom ": { deniedFlags: ["-f", " -f ", ""] } },
  };
  const cfg = {
    tools: { exec: globalExec },
    agents: { entries: { ops: { tools: { exec: agentExec } } } },
  };
  normalizeExecSafeBinProfilesInConfig(cfg);
  expect(cfg.tools.exec).toEqual({
    safeBinProfiles: { myfilter: { allowedValueFlags: ["--limit"] } },
    safeBinTrustedDirs: ["/custom/bin", "/agent/bin"],
  });
  expect(cfg.agents.entries.ops.tools.exec).toEqual({
    safeBinProfiles: { custom: { deniedFlags: ["-f"] } },
    safeBinTrustedDirs: ["/ops/bin"],
  });
});

it("preserves selector-free config and Lean behavior when model profile selection is added", async () => {
  const authored = {
    gateway: { mode: "local", port: 18789 },
    logging: { level: "warn" },
    agents: {
      ownership: "explicit",
      defaults: {
        model: { primary: "openai/gpt-5.4" },
        experimental: { localModelLean: true },
      },
      entries: {
        main: { name: "Main", experimental: { localModelLean: false } },
        worker: { name: "Worker", experimental: { localModelLean: true } },
        inherited: { name: "Inherited" },
      },
    },
  } satisfies OpenClawConfig;
  const { configPath, options } = await fixture(authored, {
    observe: false,
    pluginValidation: "core-only",
  });
  const env = createPathResolutionEnv(path.dirname(configPath), {
    OPENCLAW_CONFIG_PATH: configPath,
  });
  const tools: AnyAgentTool[] = ["read", "browser", "message"].map((name) => ({
    name,
    label: name,
    description: name,
    parameters: Type.Object({}),
    execute: async () => ({ content: [], details: {} }),
  }));
  const assertBehavior = (config: OpenClawConfig, hasSelection: boolean) => {
    for (const [agentId, lean] of [
      ["main", false],
      ["worker", true],
      ["inherited", true],
    ] as const) {
      const prepared = prepareCandidateModelProfile({
        config,
        agentId,
        provider: "openai",
        modelId: "gpt-5.4",
        wireModelId: "gpt-5.4",
        runtime: "openclaw",
      });
      const automatic = !hasSelection || agentId === "worker";
      expect(prepared.modelProfile.resolved.profileId).toBe(
        automatic ? "openclaw/gpt-5" : "openclaw/base",
      );
      expect(prepared.modelProfile.resolved.selection.source).toBe(
        automatic ? "class" : "defaults-explicit",
      );
      expect(prepared.selection).toEqual(
        hasSelection
          ? { defaults: "openclaw/base", agent: agentId === "worker" ? "auto" : undefined }
          : undefined,
      );
      expect(isLocalModelLeanEnabled({ config, agentId })).toBe(lean);
      expect(
        filterLocalModelLeanTools({
          config,
          agentId,
          tools,
          preserveToolNames: resolveLocalModelLeanPreserveToolNames({ forceMessageTool: true }),
        }).map((tool) => tool.name),
      ).toEqual(lean ? ["read", "message"] : ["read", "browser", "message"]);
    }
  };
  await withEnvAsync(env, async () => {
    try {
      const io = createConfigIO({ ...options, env });
      const raw = await fs.readFile(configPath, "utf-8");
      const before = await io.readConfigFileSnapshot();
      expect(before.valid).toBe(true);
      expect(before.sourceConfig).toEqual(authored);
      expect(before.sourceConfigBeforeMigrations).toEqual(authored);
      expect(before.config.agents?.defaults).not.toHaveProperty("modelProfile");
      for (const agent of Object.values(before.config.agents?.entries ?? {})) {
        expect(agent).not.toHaveProperty("modelProfile");
      }
      assertBehavior(before.config, false);
      await expect(fs.readFile(configPath, "utf-8")).resolves.toBe(raw);

      const next = {
        ...authored,
        agents: {
          ...authored.agents,
          defaults: { ...authored.agents.defaults, modelProfile: "openclaw/base" },
          entries: {
            ...authored.agents.entries,
            worker: { ...authored.agents.entries.worker, modelProfile: "auto" },
          },
        },
      };
      await io.writeConfigFile(next, { inputBase: "source", observe: false });
      const after = await createConfigIO({ ...options, env }).readConfigFileSnapshot();
      expect(after.valid).toBe(true);
      expect(after.sourceConfig.agents).toEqual(next.agents);
      expect(after.sourceConfig.gateway).toEqual(authored.gateway);
      expect(after.sourceConfig.logging).toEqual(authored.logging);
      expect(Object.keys(after.sourceConfig).toSorted()).toEqual([
        "agents",
        "gateway",
        "logging",
        "meta",
      ]);
      assertBehavior(after.config, true);
    } finally {
      await closeOpenClawStateDatabaseAsync();
      closeOpenClawStateDatabaseForTest();
    }
  });
});
