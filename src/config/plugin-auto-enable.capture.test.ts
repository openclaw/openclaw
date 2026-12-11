import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import type { PluginManifestRecord } from "../plugins/manifest-registry.types.js";
import { createPluginCache, withPluginCache } from "../plugins/plugin-cache.js";
import {
  createPluginGenerationMetrics,
  withPluginGenerationMetrics,
} from "../plugins/plugin-generation-metrics.js";
import { createPluginManifestRecordFixture } from "../plugins/plugin-metadata.test-support.js";
import { withPluginSourceCaptureStorage } from "../plugins/plugin-source-capture-context.js";
import { withArtifactPreservingStateReads } from "../state/artifact-preserving-state-reads.js";
import { applyPluginAutoEnable } from "./plugin-auto-enable.js";
import { preparePluginAutoEnableSetup } from "./plugin-auto-enable.shared.js";
import type { OpenClawConfig } from "./types.openclaw.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);

function makeSetupPlugin(id: string, overrides: Partial<PluginManifestRecord> = {}) {
  const stateDir = fs.realpathSync(dirs.make("auto-enable-capture-"));
  const rootDir = path.join(stateDir, "plugin");
  const dependency = path.join(rootDir, "node_modules", "fixture-dependency");
  fs.mkdirSync(dependency, { recursive: true });
  fs.writeFileSync(
    path.join(rootDir, "package.json"),
    JSON.stringify({ name: id, dependencies: { "fixture-dependency": "1" } }),
  );
  fs.writeFileSync(path.join(dependency, "package.json"), '{"name":"fixture-dependency"}');
  for (let index = 0; index < 16; index++) {
    const directory = path.join(dependency, `branch-${index}`, "nested");
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, "data.txt"), "unneeded dependency bytes");
  }
  const source = path.join(rootDir, "setup-api.cjs");
  fs.writeFileSync(
    source,
    `module.exports = { id: ${JSON.stringify(id)}, register(api) { api.registerAutoEnableProbe(({env}) => env.FIXTURE_PROBE_MISS ? undefined : "fixture configured"); } };`,
  );
  const plugin = createPluginManifestRecordFixture({
    id,
    origin: "config",
    rootDir,
    source,
    setupSource: source,
    ...overrides,
  });
  return { stateDir, plugin };
}

async function measureAutoEnable(
  stateDir: string,
  config: OpenClawConfig,
  plugins: PluginManifestRecord[],
  env: NodeJS.ProcessEnv = {},
) {
  const params = {
    config,
    env: { OPENCLAW_STATE_DIR: stateDir, ...env },
    manifestRegistry: { plugins, diagnostics: [] },
  };
  const metrics = createPluginGenerationMetrics();
  await using cache = createPluginCache();
  const result = await withArtifactPreservingStateReads(() =>
    withPluginSourceCaptureStorage({ stateDir, placement: "temporary" }, () =>
      withPluginCache(cache, () =>
        withPluginGenerationMetrics(metrics, async () => {
          await preparePluginAutoEnableSetup(params);
          return applyPluginAutoEnable(params);
        }),
      ),
    ),
  );
  return { result, metrics };
}

it.each(["enabled", "readiness", "pending", "allowlist", "preference"] as const)(
  "captures dependencies only when the %s plugin's setup probe can matter",
  async (mode) => {
    const { stateDir, plugin } = makeSetupPlugin("browser", {
      channelCatalogMeta:
        mode === "preference" ? { id: "browser", preferOver: ["other"] } : undefined,
    });
    const config: OpenClawConfig = {
      plugins: {
        allow: mode === "allowlist" ? ["other"] : undefined,
        entries: {
          browser: {
            enabled: mode === "pending" ? undefined : true,
            config: mode === "readiness" ? undefined : {},
          },
        },
      },
    };
    const { result, metrics } = await measureAutoEnable(stateDir, config, [plugin]);
    expect(result.config.plugins?.entries?.browser?.enabled).toBe(true);
    if (mode === "allowlist") {
      expect(result.config.plugins?.allow).toContain("browser");
    }
    if (mode === "enabled" || mode === "readiness") {
      expect(metrics.dependencyFiles).toBe(0);
      expect(metrics.originalBytes).toBe(0);
    } else {
      // Worker capture and host reconstruction each count one dependency-file pass.
      expect(metrics.dependencyFiles).toBe(17 * 2);
    }
  },
);

it.each([{ allow: undefined }, { allow: ["feishu"] }, { allow: [" FEISHU "] }])(
  "skips discarded external channel setup capture with allow=$allow",
  async ({ allow }) => {
    const { stateDir, plugin } = makeSetupPlugin("feishu", { channels: ["feishu"] });
    const config = {
      plugins: { allow, entries: { feishu: { enabled: true, config: {} } } },
    };
    const { result, metrics } = await measureAutoEnable(stateDir, config, [plugin]);
    expect(result.config).toBe(config);
    expect(result.changes).toEqual([]);
    expect(result.autoEnabledReasons).toEqual({});
    expect({ files: metrics.dependencyFiles, bytes: metrics.originalBytes }).toEqual({
      files: 0,
      bytes: 0,
    });
  },
);

it.each(["manifest", "default catalog"] as const)(
  "honors a satisfied channel's %s preference only on a positive, eligible probe",
  async (preference) => {
    const { stateDir, plugin } = makeSetupPlugin("feishu", {
      channels: ["feishu"],
      channelConfigs: {
        feishu: { schema: {}, preferOver: preference === "manifest" ? ["rival"] : [] },
      },
    });
    if (preference === "default catalog") {
      const catalogDir = path.join(stateDir, "plugins");
      fs.mkdirSync(catalogDir, { recursive: true });
      fs.writeFileSync(
        path.join(catalogDir, "catalog.json"),
        JSON.stringify({
          entries: [{ openclaw: { channel: { id: "feishu", preferOver: ["rival"] } } }],
        }),
      );
    }
    const rival = createPluginManifestRecordFixture({
      id: "rival",
      contracts: { webSearchProviders: ["brave"] },
    });
    for (const outcome of ["match", "miss", "denied"] as const) {
      const config: OpenClawConfig = {
        tools: { web: { search: { provider: "brave" } } },
        plugins: {
          allow: ["feishu"],
          entries: { feishu: { enabled: true, config: {} } },
          deny: outcome === "denied" ? ["feishu"] : [],
        },
      };
      const { result, metrics } = await measureAutoEnable(
        stateDir,
        config,
        [plugin, rival],
        outcome === "miss" ? { FIXTURE_PROBE_MISS: "1" } : {},
      );
      expect(result.config.plugins?.entries?.rival?.enabled).toBe(outcome !== "match");
      expect(result.config.plugins?.allow).toEqual(
        outcome === "match" ? ["feishu"] : ["feishu", "rival"],
      );
      if (outcome !== "denied") {
        expect(metrics.dependencyFiles).toBe(17 * 2);
      }
    }
  },
);

it.each(["other", " "])(
  "preserves the probe reason when an enabled external channel needs allowlist repair with %j",
  async (existing) => {
    const { stateDir, plugin } = makeSetupPlugin("feishu", { channels: ["feishu"] });
    const config = {
      plugins: { allow: [existing], entries: { feishu: { enabled: true, config: {} } } },
    };
    const { result } = await measureAutoEnable(stateDir, config, [plugin]);
    expect(result.config.plugins?.allow).toEqual([existing, "feishu"]);
    expect(result.autoEnabledReasons).toEqual({ feishu: ["fixture configured"] });
  },
);

it("retains setup selection for a bundled channel whose plugin entry but not channel is enabled", async () => {
  const { stateDir, plugin } = makeSetupPlugin("feishu", {
    channels: ["feishu"],
    origin: "bundled",
  });
  const config = {
    plugins: { allow: ["feishu"], entries: { feishu: { enabled: true, config: {} } } },
  };
  const { result } = await measureAutoEnable(stateDir, config, [plugin]);
  expect(result.config.channels?.feishu?.enabled).toBe(true);
});
