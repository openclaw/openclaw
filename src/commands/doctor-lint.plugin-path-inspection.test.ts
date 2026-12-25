import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi, type MockInstance } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { writeFixtureJsonSync } from "../cli/cli-fixtures.test-support.js";
import { createPostCorePluginUpdateResult } from "../cli/update-cli/update-command-plugins-internals.js";
import { applyPostPluginUpdateReadiness } from "../cli/update-cli/update-command-post-plugin-readiness.js";
import { createConfigIO } from "../config/config.js";
import { applyPluginAutoEnable } from "../config/plugin-auto-enable.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { clearHealthChecksForTest } from "../flows/health-check-registry.js";
import { parseUpdateDoctorLintReport } from "../infra/update-doctor-lint.js";
import { discoverConfiguredPluginLoadPaths } from "../plugins/discovery.js";
import * as manifestRegistry from "../plugins/manifest-registry.js";
import * as pluginCacheFiles from "../plugins/plugin-cache-files.js";
import { resetPluginCache } from "../plugins/plugin-cache.js";
import * as exec from "../process/exec.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db-cache.js";
import { withEnvAsync } from "../test-utils/env.js";
import { createCommandResult } from "../test-utils/npm-spec-install-test-helpers.js";
import { runDoctorLintCli } from "./doctor-lint.js";
import { maybeRepairInvalidPluginConfig } from "./doctor/shared/invalid-plugin-config.js";
import { inspectPluginMigrationAvailability } from "./doctor/shared/plugin-migration-availability.js";
import { repairStaleAgentModelRefs } from "./doctor/shared/stale-agent-model-ref-repair.js";
import { maybeRepairStalePluginConfig } from "./doctor/shared/stale-plugin-config.js";
import { createTestRuntime } from "./test-runtime-config-helpers.js";

const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    await closeOpenClawStateDatabaseAsync();
    cleanup();
  }),
);
let stdout: MockInstance<typeof process.stdout.write>;
beforeEach(() => {
  clearHealthChecksForTest();
  stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
});
afterEach(() => {
  resetPluginCache();
  clearHealthChecksForTest();
  vi.restoreAllMocks();
});

function fixture(prefix: string, publishConfig = false) {
  const root = tempDirs.make(prefix);
  const configPath = path.join(root, "openclaw.json");
  const io = () => createConfigIO({ configPath, observe: false });
  const env = {
    OPENCLAW_STATE_DIR: path.join(root, "state"),
    OPENCLAW_BUNDLED_PLUGINS_DIR: path.join(root, "bundled"),
    OPENCLAW_UPDATE_IN_PROGRESS: "0",
    OPENCLAW_UPDATE_POST_CORE_CONVERGENCE: "1",
  };
  return {
    root,
    configPath,
    io,
    env,
    configEnv: {
      ...env,
      OPENCLAW_CONFIG_PATH: configPath,
      ...(publishConfig ? { OPENCLAW_UPDATE_PARENT_SUPPORTS_DOCTOR_CONFIG_WRITE: "1" } : {}),
    },
    config: (plugins: OpenClawConfig["plugins"]): OpenClawConfig => ({
      gateway: { mode: "local" },
      agents: { defaults: { workspace: root } },
      plugins,
    }),
    write: (config: OpenClawConfig) => {
      const authored = `// Preserve authored formatting.\n${JSON.stringify(config, null, 4)}\n`;
      fs.writeFileSync(configPath, authored);
      return authored;
    },
    snapshot: () => io().readConfigFileSnapshot(),
    expectAuthored: (authored: string) =>
      expect(fs.readFileSync(configPath, "utf8")).toBe(authored),
  };
}
function writePlugin(
  directory: string,
  manifest: object,
  source = "throw new Error('must not execute');\n",
) {
  fs.mkdirSync(directory);
  writeFixtureJsonSync(path.join(directory, "openclaw.plugin.json"), manifest);
  fs.writeFileSync(path.join(directory, "index.js"), source);
}
function expectUninspectedConfig(config: OpenClawConfig) {
  expect(maybeRepairStalePluginConfig(config).config).toEqual(config);
  expect(maybeRepairInvalidPluginConfig(config).config).toEqual(config);
  expect(applyPluginAutoEnable({ config }).config).toEqual(config);
}
function expectIncludes(values: unknown[], fields: object) {
  expect(values).toContainEqual(expect.objectContaining(fields));
}
async function lintFinalConfig() {
  expect(
    await runDoctorLintCli(createTestRuntime(), {
      json: true,
      severityMin: "error",
      onlyIds: ["core/doctor/final-config-validation"],
    }),
  ).toBe(0);
  const text = String(stdout.mock.calls.at(-1)?.[0]);
  expect(JSON.parse(text)).toMatchObject({ ok: true, checksRun: 1, findings: [] });
  return text;
}

it.each([
  { pluginApi: "=2026.9.5", phase: "discovery" },
  { pluginApi: 20260905, phase: "discovery" },
  { pluginApi: "=2026.9.5", phase: "manifest registry" },
])("preserves rejected plugin policy ($phase, $pluginApi)", async ({ pluginApi, phase }) => {
  const { root, env } = fixture("openclaw-plugin-compatibility-");
  const pluginPath = path.join(root, "local-plugin");
  const pluginId = "compatibility-fixture";
  writePlugin(pluginPath, { id: pluginId, configSchema: { type: "object" } });
  writeFixtureJsonSync(path.join(pluginPath, "package.json"), {
    name: pluginId,
    version: "1.0.0",
    type: "module",
    openclaw: { extensions: ["./index.js"], compat: { pluginApi } },
  });
  const config: OpenClawConfig = {
    plugins: {
      allow: [pluginId],
      load: { paths: [pluginPath] },
      entries: { [pluginId]: { enabled: true, config: { retained: "authored" } } },
    },
  };
  await withEnvAsync({ ...env, OPENCLAW_COMPATIBILITY_HOST_VERSION: "2026.9.6" }, async () => {
    const discovery = discoverConfiguredPluginLoadPaths({ loadPaths: [pluginPath] });
    let diagnostics = discovery.diagnostics;
    if (phase === "manifest registry") {
      const previous = discoverConfiguredPluginLoadPaths({
        loadPaths: [pluginPath],
        env: { ...process.env, OPENCLAW_COMPATIBILITY_HOST_VERSION: "2026.9.5" },
      });
      const registry = manifestRegistry.loadPluginManifestRegistryCore({
        candidates: previous.candidates,
        installRecords: {},
      });
      vi.spyOn(manifestRegistry, "loadPluginManifestRegistryCore").mockReturnValue(registry);
      diagnostics = registry.diagnostics;
    }
    expect(maybeRepairStalePluginConfig(config)).toEqual({ config, changes: [] });
    expectIncludes(diagnostics, { pluginId, level: "warn", configDisposition: "preserve" });
  });
});

const blockedPaths = ["world-writable"];
if (process.getuid && process.getuid() !== 0) {
  blockedPaths.push("suspicious ownership");
}
it.skipIf(process.platform === "win32").each(blockedPaths)(
  "preserves blocked plugin policy through publication (%s)",
  async (block) => {
    const f = fixture("openclaw-blocked-plugin-publication-");
    const pluginId = "blocked-fixture";
    const pluginPath = path.join(f.root, "directory-alias");
    writePlugin(pluginPath, { id: pluginId, configSchema: { type: "object" } });
    const entry = {
      enabled: true,
      hooks: { allowPromptModification: false },
      config: { nested: { retained: "authored" } },
    };
    const config = f.config({
      allow: [pluginId, "genuinely-absent"],
      deny: [pluginId, "genuinely-absent"],
      load: { paths: [pluginPath] },
      entries: { [pluginId]: entry, "genuinely-absent": { enabled: true } },
    });
    f.write(config);
    const ownerUid = fs.statSync(pluginPath).uid;
    if (block === "world-writable") {
      fs.chmodSync(pluginPath, 0o777);
    } else {
      // Keep unrelated secure-temp authority real while observing a foreign-owned plugin.
      const pluginRealPath = fs.realpathSync(pluginPath);
      const stat = pluginCacheFiles.pluginCacheStatSync;
      vi.spyOn(pluginCacheFiles, "pluginCacheStatSync").mockImplementation((...args) => {
        const observed = stat(...args);
        if (observed && (args[0] === pluginPath || args[0] === pluginRealPath)) {
          observed.uid = ownerUid + 1;
        }
        return observed;
      });
      resetPluginCache();
    }
    try {
      await withEnvAsync(f.configEnv, async () => {
        const migration = await inspectPluginMigrationAvailability({
          cfg: { ...config, plugins: { ...config.plugins, deny: [] } },
          env: process.env,
          installRecords: {},
          deferInstallation: false,
        });
        expectIncludes(migration.pending, {
          pluginId,
          reason: expect.stringContaining("blocked"),
          command: "openclaw doctor --fix",
        });
        const repaired = maybeRepairStalePluginConfig(config);
        const expectPolicy = (plugins: OpenClawConfig["plugins"]) => {
          expect(plugins).toMatchObject({ allow: [pluginId], deny: [pluginId] });
          expect(plugins?.entries?.[pluginId]).toEqual(entry);
          expect(plugins?.entries?.["genuinely-absent"]).toBeUndefined();
        };
        expectPolicy(repaired.config.plugins);
        const slots = { memory: pluginId, contextEngine: pluginId };
        const slotted = { ...config, plugins: { ...config.plugins, slots } };
        expect(maybeRepairStalePluginConfig(slotted).config.plugins?.slots).toEqual(slots);
        await f.io().writeConfigFile(repaired.config);
        expectPolicy(JSON.parse(fs.readFileSync(f.configPath, "utf8")).plugins);
      });
    } finally {
      fs.chmodSync(pluginPath, 0o755);
    }
  },
);

const pathFailures = process.platform === "win32" ? ["missing"] : ["missing", "unreadable"];
it.each(pathFailures)("preserves custom settings through a %s load path", async (mode) => {
  const f = fixture("openclaw-missing-load-path-", true);
  const missingPath = path.join(f.root, "unmounted-plugins");
  const unreadable = mode === "unreadable";
  const code = unreadable
    ? "configured-plugin-path-inspection-failed"
    : "configured-plugin-path-unavailable";
  const guidance = unreadable
    ? `Fix permissions on ${missingPath}, then run \`openclaw doctor --fix\`.`
    : "openclaw doctor --fix";
  const fallback = path.join(f.root, "fallback-owner");
  writePlugin(
    fallback,
    {
      id: "custom-owner",
      contracts: { tools: ["custom-tool"] },
      configSchema: {
        type: "object",
        properties: { trigger: { type: "object" } },
        additionalProperties: false,
      },
    },
    "export default { register() {} };\n",
  );
  const config = f.config({
    load: { paths: [missingPath, missingPath, fallback] },
    allow: ["custom-owner"],
    deny: ["custom-disabled"],
    entries: {
      "custom-owner": { config: { nested: { retained: "verbatim" }, trigger: {} } },
    },
    slots: { memory: "custom-memory" },
  });
  config.channels = { "custom-channel": { enabled: true, retained: "verbatim" } };
  config.agents!.defaults!.model = { primary: "custom-provider/model" };
  config.agents!.defaults!.models = { "custom-provider/model": {} };
  config.tools = { web: { search: { provider: "custom-search" } } };
  const authored = f.write(config);
  if (unreadable) {
    fs.mkdirSync(missingPath);
    fs.chmodSync(missingPath, 0);
  }
  try {
    await withEnvAsync(
      {
        ...f.configEnv,
        OPENCLAW_UPDATE_POST_CORE_CONVERGENCE: unreadable ? "1" : "0",
      },
      async () => {
        const [diagnostic] = discoverConfiguredPluginLoadPaths({
          loadPaths: [missingPath],
        }).diagnostics;
        assert(diagnostic, "Discovery must report the failed inspection");
        const failure = unreadable ? { errorCode: "EACCES", message: diagnostic.message } : {};
        const read = await f.snapshot();
        expect(read).toMatchObject({ issues: [], valid: true });
        expectIncludes(read.warnings, {
          path: "plugins.load.paths",
          code,
          source: missingPath,
          ...failure,
        });
        expectUninspectedConfig(config);
        expect(repairStaleAgentModelRefs(config).config).toEqual(config);
        const reportText = await lintFinalConfig();
        const report = parseUpdateDoctorLintReport(reportText);
        expectIncludes(report.warnings, {
          requirement: code,
          severity: "warning",
          source: missingPath,
          fixHint: guidance,
          ...failure,
        });
        expect(report.warnings.map((warning) => warning.message).join("\n")).toContain(
          "Uninspected plugin configuration is preserved",
        );
        if (unreadable) {
          vi.spyOn(exec, "runUtf8CommandWithTimeout").mockResolvedValue(
            createCommandResult({ stdout: reportText }),
          );
          expect(
            await applyPostPluginUpdateReadiness({
              root: f.root,
              entryPath: path.join(f.root, "openclaw.mjs"),
              timeoutMs: 1_000,
              pluginUpdate: createPostCorePluginUpdateResult({ status: "ok" }),
            }),
          ).toMatchObject({
            status: "warning",
            warnings: [expect.objectContaining({ reason: code, ...failure, guidance: [guidance] })],
          });
        }
        f.expectAuthored(authored);
      },
    );
  } finally {
    if (unreadable) {
      fs.chmodSync(missingPath, 0o700);
    }
  }
});
