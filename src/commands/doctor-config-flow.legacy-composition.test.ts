import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, afterEach, assert, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { getCliProcessTestTimeout } from "../cli/cli-process-child.test-helpers.js";
import { readConfigFileSnapshot } from "../config/io.runtime.js";
import { writeOpenClawConfig } from "../config/test-helpers.js";
import { runInitialConfigWriteHealth } from "../flows/doctor-health-contribution-runners.config.js";
import { recordDeferredPluginMigrations } from "../infra/deferred-plugin-migrations.js";
import { readConfigMachineState } from "../state/config-machine-state.js";
import { closeOpenClawStateDatabaseForTest } from "../state/openclaw-state-db.js";
import { withEnvAsync } from "../test-utils/env.js";
import { getFreePort } from "../test-utils/ports.js";
import { prepareDoctorContext } from "./doctor-config-flow.test-support.js";
import {
  createBuiltRuntime,
  runBuiltRuntime,
} from "./doctor-config-preflight.process.test-support.js";
import { useDoctorConfigPreflightHome } from "./doctor-config-preflight.test-support.js";

const CLI_TIMEOUT = 60_000;
const runtimeDirs = useAutoCleanupTempDirTracker(afterAll);
const withDoctorConfigPreflightHome = useDoctorConfigPreflightHome();
const read = (file: string | URL) => fs.readFile(file, "utf8");
const writeCoreConfig = (home: string, config: Record<string, unknown>) =>
  writeOpenClawConfig(home, { gateway: { mode: "local" }, plugins: { enabled: false }, ...config });
const withCoreHome = (run: (home: string) => Promise<void>) =>
  withDoctorConfigPreflightHome((home) =>
    withEnvAsync({ OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" }, () => run(home)),
  );
const search = (enabled: boolean, maxResults: number, extra: Record<string, unknown> = {}) => ({
  enabled,
  query: { maxResults },
  ...extra,
});
const bypass = (allowCrossContextSend: boolean, crossContext?: Record<string, unknown>) => ({
  tools: { message: { allowCrossContextSend, ...(crossContext ? { crossContext } : {}) } },
});
const roster = (entries: Record<string, unknown>) => ({ ownership: "explicit", entries });
const memoryEnv = (prefix = "") => ({
  DOCTOR_MEMORY_KEY: `${prefix}memory-secret-canary`,
  DOCTOR_MEMORY_PROVIDER: "auto",
  DOCTOR_CANONICAL_MEMORY_KEY: `${prefix}canonical-secret-canary`,
});

async function repairConfig(configPath: string) {
  await using ctx = await prepareDoctorContext(configPath);
  await runInitialConfigWriteHealth(ctx);
  return {
    shouldWriteConfig: ctx.configResult.shouldWriteConfig,
    configWriteRefusal: ctx.configWriteRefusal,
  };
}

afterEach(() => closeOpenClawStateDatabaseForTest());

it("preserves legacy X Search preferences and explicit plugin policy on repair", () =>
  withDoctorConfigPreflightHome(async (home) => {
    const options = {
      enabled: false,
      model: "legacy",
      inlineCitations: false,
      maxTurns: 4,
      timeoutSeconds: 17,
      cacheTtlMinutes: 0,
    };
    const configPath = await writeOpenClawConfig(home, {
      gateway: { mode: "local" },
      tools: { web: { x_search: options } },
      plugins: {
        entries: { xai: { enabled: false, config: { xSearch: { model: "selected" } } } },
      },
    });
    const original = await read(configPath);
    await repairConfig(configPath);
    const first = await read(configPath);
    const saved = JSON.parse(first);
    expect(saved).toHaveProperty("plugins.entries.xai", {
      enabled: false,
      config: { xSearch: { ...options, model: "selected" } },
    });
    expect(saved).not.toHaveProperty("tools.web.x_search");
    expect((await readConfigFileSnapshot()).valid).toBe(true);
    expect((await repairConfig(configPath)).shouldWriteConfig).toBe(false);
    expect(await read(configPath)).toBe(first);
    // Doctor may rotate the original during a subsequent, independent config write.
    const backups = (await fs.readdir(path.dirname(configPath))).filter((name) =>
      name.startsWith(path.basename(configPath) + ".bak"),
    );
    const copies = await Promise.all(
      backups.map((name) => read(path.join(path.dirname(configPath), name))),
    );
    const backup = copies.find((copy) => copy === original);
    assert.isDefined(backup);
    await fs.writeFile(configPath, backup);
    expect(await read(configPath)).toBe(original);
    await repairConfig(configPath);
    expect(JSON.parse(await read(configPath))).toEqual({
      ...saved,
      wizard: { ...saved.wizard, lastRunAt: expect.any(String) },
    });
  }));

it("refuses to overwrite a malformed X Search destination on repair", () =>
  withDoctorConfigPreflightHome(async (home) => {
    const configPath = await writeOpenClawConfig(home, {
      tools: { web: { x_search: { enabled: false } } },
      plugins: { entries: { xai: { config: { xSearch: false } } } },
    });
    const original = await read(configPath);
    await expect(repairConfig(configPath)).rejects.toThrow("plugins.entries.xai.config.xSearch");
    expect(await read(configPath)).toBe(original);
  }));

it("preserves the July TTS preference locator before retiring its config keys", () =>
  withCoreHome(async (home) => {
    const prefsPath = path.join(home, "speech-preferences.json");
    const preferences = '{"tts":{"auto":"off","maxLength":1200}}\n';
    await fs.writeFile(prefsPath, preferences);
    const configPath = await writeCoreConfig(home, {
      agents: { list: [{ id: "main" }] },
      messages: { tts: { prefsPath, personas: { narrator: { prompt: { style: "calm" } } } } },
    });
    await repairConfig(configPath);
    expect((await readConfigFileSnapshot()).valid).toBe(true);
    expect(readConfigMachineState("tts.prefsPath")).toBe(prefsPath);
    expect(await read(prefsPath)).toBe(preferences);
    const first = await read(configPath);
    expect(JSON.parse(first)).not.toHaveProperty("messages.tts");
    expect(JSON.parse(first)).not.toHaveProperty("tts.prefsPath");
    expect((await repairConfig(configPath)).shouldWriteConfig).toBe(false);
    expect(await read(configPath)).toBe(first);
  }));

it(
  "converges the July upgrade fixture with an explicit local model",
  () =>
    withDoctorConfigPreflightHome(async (home) => {
      const raw = JSON.parse(
        await read(new URL("../../test/fixtures/doctor-2026.7.1.json", import.meta.url)),
      );
      raw.agents.defaults.memorySearch.local = { modelPath: "/synthetic/embedding.gguf" };
      raw.gateway.port = await getFreePort();
      const configPath = await writeOpenClawConfig(home, raw);
      const cliRuntime = createBuiltRuntime(runtimeDirs.make("openclaw-doctor-legacy-runtime-"));
      await fs.unlink(path.join(cliRuntime, "src"));
      const env: NodeJS.ProcessEnv = {
        ...Object.fromEntries(
          ["PATH", "SystemRoot", "WINDIR", "ComSpec"].map((key) => [key, process.env[key]]),
        ),
        HOME: home,
        USERPROFILE: home,
        TMPDIR: home,
        OPENCLAW_STATE_DIR: path.dirname(configPath),
        OPENCLAW_CONFIG_PATH: configPath,
        NODE_COMPILE_CACHE: path.join(cliRuntime, "node-compile-cache"),
        NO_COLOR: "1",
      };
      const run = async (args: string[], expected = 0) => {
        const result = await runBuiltRuntime(cliRuntime, env, args, CLI_TIMEOUT);
        expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(expected);
      };
      const doctorArgs = ["doctor", "--fix", "--non-interactive", "--no-workspace-suggestions"];
      await run(["config", "validate"], 1);
      await run(doctorArgs);
      const first = await read(configPath);
      const saved = JSON.parse(first);
      await run(["config", "validate"]);
      expect(saved.agents).not.toHaveProperty("list");
      expect(saved.agents.ownership).toBe("explicit");
      expect(Object.keys(saved.agents.entries)).toEqual(["main", "research"]);
      expect(saved.agents.defaults.systemAgent.agentId).toBe("main");
      expect(saved.meta.migrations.modelPolicyAllowlist).toBe(true);
      // Preserve the fixture's pinned choices without model-retirement evidence.
      const allowedModels = ["anthropic/claude-sonnet-4-5", "anthropic/claude-opus-4-5"];
      expect(saved.agents.defaults.modelPolicy.allow).toEqual(allowedModels);
      expect(saved.memory.search).toEqual({ ...raw.agents.defaults.memorySearch });
      expect(saved.tools.media.models).toEqual([
        { ...raw.tools.media.audio.models[0], capabilities: ["audio"] },
      ]);
      expect(saved.gateway.nodes.commands.deny).toEqual(["system.run"]);
      expect(saved.channels.telegram.groupAllowFrom).toEqual(["123456789"]);
      expect(saved.channels.telegram.accounts.secondary.groupAllowFrom).toEqual(["987654321"]);
      expect(saved.plugins.entries.browser.enabled).toBe(true);
      expect(saved.meta).not.toHaveProperty("lastTouchedAt");
      expect(saved.gateway.tailscale).not.toHaveProperty("resetOnExit");
      await run(doctorArgs);
      expect(await read(configPath)).toBe(first);
    }),
  getCliProcessTestTimeout(CLI_TIMEOUT, CLI_TIMEOUT, CLI_TIMEOUT, CLI_TIMEOUT),
);

it("repairs unowned keys after update migrations while preserving legacy settings", () =>
  withCoreHome(async (home) => {
    const configPath = await writeCoreConfig(home, {
      meta: { lastTouchedAt: "2026-05-01T00:00:00.000Z" },
      agents: {
        entries: {
          main: { memorySearch: { enabled: false } },
          research: { memorySearch: { enabled: false } },
          writer: { memorySearch: { enabled: false } },
        },
      },
      gateway: {
        mode: "local",
        port: await getFreePort(),
        tailscale: { mode: "off", resetOnExit: false },
        nodes: { denyCommands: ["camera.snap"] },
      },
      commands: { ownerDisplay: "raw" },
      tools: { media: { audio: { models: [{ provider: "openai", model: "whisper-1" }] } } },
      obsoleteUpdateSetting: true,
    });
    const original = await read(configPath);
    await withEnvAsync(
      {
        OPENCLAW_UPDATE_IN_PROGRESS: "1",
        OPENCLAW_UPDATE_PARENT_SUPPORTS_DOCTOR_CONFIG_WRITE: "1",
      },
      async () => {
        await repairConfig(configPath);
        const saved = await readConfigFileSnapshot();
        expect(saved.valid, JSON.stringify(saved.issues)).toBe(true);
        expect(saved.sourceConfig).not.toHaveProperty("obsoleteUpdateSetting");
        expect(saved.sourceConfig).not.toHaveProperty("meta.lastTouchedAt");
        expect(saved.sourceConfig).not.toHaveProperty("commands.ownerDisplay");
        expect(saved.sourceConfig).not.toHaveProperty("gateway.tailscale.resetOnExit");
        expect(saved.sourceConfig.agents?.ownership).toBe("explicit");
        expect(saved.sourceConfig.agents?.defaults?.systemAgent?.agentId).toBe("main");
        for (const entry of Object.values(saved.sourceConfig.agents?.entries ?? {})) {
          expect(entry).toHaveProperty("memory.search.enabled", false);
          expect(entry).not.toHaveProperty("memorySearch");
        }
        expect(saved.sourceConfig.gateway?.nodes?.commands?.deny).toEqual(["camera.snap"]);
        expect(saved.sourceConfig.tools?.media?.models).toEqual([
          { provider: "openai", model: "whisper-1", capabilities: ["audio"] },
        ]);
        expect(await read(`${configPath}.bak`)).toBe(original);
        const repaired = await read(configPath);
        expect((await repairConfig(configPath)).shouldWriteConfig).toBe(false);
        expect(await read(configPath)).toBe(repaired);
      },
    );
  }));

it("keeps deferred plugin input while repairing an unowned update key", () =>
  withCoreHome(async (home) => {
    const retainedInput = { source: "synthetic-plugin-data" };
    const configPath = await writeCoreConfig(home, { retainedInput, obsoleteUpdateSetting: true });
    await recordDeferredPluginMigrations({
      env: process.env,
      pending: [
        {
          pluginId: "pending-owner",
          reason: "Plugin repair is deferred.",
          command: "openclaw doctor --fix",
          configPaths: [["retainedInput"]],
          validationExcludedPaths: [["retainedInput"]],
        },
      ],
    });
    await withEnvAsync(
      {
        OPENCLAW_UPDATE_IN_PROGRESS: "1",
        OPENCLAW_UPDATE_PARENT_SUPPORTS_DOCTOR_CONFIG_WRITE: "1",
      },
      async () => {
        await repairConfig(configPath);
        const saved = JSON.parse(await read(configPath));
        expect(saved.retainedInput).toEqual(retainedInput);
        expect(saved).not.toHaveProperty("obsoleteUpdateSetting");
      },
    );
  }));

it.each(["duplicate ids", "whole-entry include"])(
  "refuses ambiguous legacy roster persistence for %s",
  (shape) =>
    withCoreHome(async (home) => {
      const duplicate = shape === "duplicate ids";
      const identity = { name: "Second agent" };
      const included = { $include: "included.json" };
      const includedConfig = duplicate ? identity : { identity, memorySearch: { enabled: false } };
      const includeRaw = `${JSON.stringify(includedConfig, null, 3)}\n`;
      const configPath = await writeCoreConfig(home, {
        agents: {
          list: duplicate
            ? [
                { id: "worker", name: "First agent" },
                { id: "worker", name: "Second agent", identity: included },
              ]
            : [{ id: "worker", ...included }],
          ...(duplicate ? { defaults: { memorySearch: { enabled: false } } } : {}),
        },
      });
      const includePath = path.join(path.dirname(configPath), "included.json");
      await fs.writeFile(includePath, includeRaw);
      const rootRaw = await read(configPath);
      expect((await readConfigFileSnapshot()).valid).toBe(false);
      const refusal = await repairConfig(configPath).then(
        (result) => result.configWriteRefusal,
        (error: unknown) => {
          expect(error).toMatchObject({ message: expect.stringContaining("$include-owned") });
          return "include-ownership";
        },
      );
      expect(["validation", "include-ownership"]).toContain(refusal);
      expect(await read(configPath)).toBe(rootRaw);
      expect(await read(includePath)).toBe(includeRaw);
      expect((await readConfigFileSnapshot()).valid).toBe(false);
    }),
);

it.each([
  ["$${DOCTOR_MEMORY_KEY}", "auto", undefined],
  ["${DOCTOR_MEMORY_KEY}", "${DOCTOR_MEMORY_PROVIDER}", undefined],
  ["${DOCTOR_MEMORY_KEY}", "auto", "${DOCTOR_CANONICAL_MEMORY_KEY}"],
] satisfies Array<[string, string, string | undefined]>)(
  "preserves migrated %s references while canonicalizing %s with canonical key %s",
  (apiKey, provider, canonicalApiKey) =>
    withCoreHome(async (home) => {
      await withEnvAsync(memoryEnv(), async () => {
        const expectedKey = apiKey.startsWith("$$")
          ? "${DOCTOR_MEMORY_KEY}"
          : `${canonicalApiKey ? "canonical" : "memory"}-secret-canary`;
        const rotatedKey = apiKey.startsWith("$$") ? expectedKey : `rotated-${expectedKey}`;
        const remote = canonicalApiKey ? { remote: { apiKey: canonicalApiKey } } : {};
        const configPath = await writeCoreConfig(home, {
          memory: { search: search(false, 9, remote) },
          agents: {
            defaults: {
              memorySearch: search(true, 7, { provider, remote: { apiKey } }),
            },
            entries: {
              ops: {
                memorySearch: { ...search(true, 3), provider: "auto" },
                memory: { search: search(false, 5) },
              },
            },
          },
        });
        await using ctx = await prepareDoctorContext(configPath);
        await withEnvAsync(memoryEnv("rotated-"), async () => {
          await runInitialConfigWriteHealth(ctx);
          const snapshot = await readConfigFileSnapshot();
          expect(snapshot.valid).toBe(true);
          expect(snapshot.sourceConfig.memory?.search?.remote?.apiKey).toBe(rotatedKey);
        });
        expect(ctx.configWriteRefusal).toBeUndefined();
        expect(ctx.configResult.cfg.memory?.search?.remote?.apiKey).toBe(expectedKey);
        const saved = JSON.parse(await read(configPath));
        expect(saved.memory.search).toEqual(
          search(false, 9, { provider: "openai", remote: { apiKey: canonicalApiKey ?? apiKey } }),
        );
        expect(saved.agents.defaults).not.toHaveProperty("memorySearch");
        const ops = saved.agents.entries.ops;
        expect(ops.memory.search).toEqual(search(false, 5, { provider: "openai" }));
        expect(ops).not.toHaveProperty("memorySearch");
        expect((await readConfigFileSnapshot()).valid).toBe(true);
        expect((await repairConfig(configPath)).shouldWriteConfig).toBe(false);
      });
    }),
);

it.each([undefined, true, false])(
  "preserves message bypass inheritance and precedence with explicit root denial %s",
  (rootBypass) =>
    withCoreHome(async (home) => {
      const globalBypass = rootBypass ?? true;
      const denied = { allowWithinProvider: false, allowAcrossProviders: false };
      const configPath = await writeCoreConfig(home, {
        ...bypass(globalBypass, rootBypass === undefined ? undefined : denied),
        agents: roster({
          restricted: bypass(false),
          ...(rootBypass === undefined
            ? { inherited: {} }
            : {
                allowed: bypass(true, { ...denied, marker: { enabled: false } }),
                inherited: { tools: { message: { crossContext: denied } } },
              }),
        }),
      });
      await repairConfig(configPath);
      const snapshot = await readConfigFileSnapshot();
      expect(snapshot.valid).toBe(true);
      if (rootBypass === undefined) {
        const saved = JSON.parse(await read(configPath));
        expect(saved.agents.entries.restricted.tools.message).toEqual({
          crossContext: { allowWithinProvider: true, allowAcrossProviders: false },
        });
        expect(saved.tools.message).toEqual({
          crossContext: { allowWithinProvider: true, allowAcrossProviders: true },
        });
      } else {
        const { resolveEffectiveMessageToolsConfig } =
          await import("../infra/outbound/outbound-policy.js");
        const effective = (agentId: string) =>
          resolveEffectiveMessageToolsConfig({ cfg: snapshot.config, agentId });
        expect(effective("restricted")?.crossContext).toMatchObject(denied);
        expect(effective("allowed")?.crossContext).toEqual({
          allowWithinProvider: true,
          allowAcrossProviders: true,
          marker: { enabled: false },
        });
        expect(effective("inherited")?.crossContext).toEqual({
          allowWithinProvider: globalBypass,
          allowAcrossProviders: globalBypass,
        });
        expect(await read(configPath)).not.toContain("allowCrossContextSend");
      }
      expect((await repairConfig(configPath)).shouldWriteConfig).toBe(false);
    }),
);
