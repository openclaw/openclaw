import { readFileSync } from "node:fs";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core/expect";
import type { TsdownPluginOption, UserConfig } from "tsdown";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildPluginSdkPackageExports } from "../../scripts/lib/plugin-sdk-entries.mts";
import { importFreshModule } from "../../src/plugin-sdk/test-helpers/import-fresh.js";
import { OPENCLAW_STATE_SCHEMA_SQL } from "../../src/state/openclaw-state-schema.js";
import tsdownConfig, {
  createStateSchemaInlinePlugin,
  STATE_SCHEMA_INLINE_PLUGIN_NAME,
} from "../../tsdown.config.ts";

async function resolvePluginNames(plugins: TsdownPluginOption): Promise<string[]> {
  const resolved = await plugins;
  if (!resolved) {
    return [];
  }
  if (Array.isArray(resolved)) {
    return (await Promise.all(resolved.map(resolvePluginNames))).flat();
  }
  if (!("name" in resolved)) {
    throw new Error("expected a named plugin in build config assertions");
  }
  return [resolved.name];
}

function entrySources(config: UserConfig): Record<string, string | string[]> {
  if (!config.entry || typeof config.entry !== "object" || Array.isArray(config.entry)) {
    return {};
  }
  return config.entry;
}

function runtimeGraph(entry: string) {
  const graphs = tsdownConfig.filter(
    (config) =>
      !(typeof config.dts === "object" && config.dts.emitDtsOnly) &&
      Object.hasOwn(entrySources(config), entry),
  );
  expect(graphs).toHaveLength(1);
  return expectDefined(graphs[0], `${entry} runtime graph`);
}

async function inputOptions(config: UserConfig) {
  if (typeof config.inputOptions !== "function") {
    throw new Error("expected runtime input options factory");
  }
  return config.inputOptions({}, "es", { cjsDts: false });
}

afterEach(() => vi.unstubAllEnvs());

describe("tsdown config", () => {
  it("builds the public runtime-artifacts export", () => {
    const manifest = JSON.parse(readFileSync("package.json", "utf8"));
    expect(manifest.exports["./runtime-artifacts"]).toEqual({
      types: "./dist/runtime-artifacts.d.ts",
      default: "./dist/runtime-artifacts.js",
    });
    expect(entrySources(runtimeGraph("runtime-artifacts"))["runtime-artifacts"]).toBe(
      "src/runtime-artifacts.ts",
    );
  });

  it("keeps isolated and unselected plugin workers out of the host build graph", async () => {
    vi.stubEnv("OPENCLAW_BUILD_PRIVATE_QA", "0");
    const { default: selectedConfigs } = await importFreshModule<
      typeof import("../../tsdown.config.ts")
    >(import.meta.url, "../../tsdown.config.ts?isolated-worker-build");
    const host = expectDefined(
      selectedConfigs.find((config) =>
        Object.hasOwn(entrySources(config), "plugins/runtime/index"),
      ),
      "host build graph",
    );
    const sources = Object.values(entrySources(host))
      .flat()
      .map((source) =>
        path.relative(process.cwd(), path.resolve(source)).replaceAll(path.sep, "/"),
      );
    for (const plugin of [
      "codex",
      "discord",
      "imessage",
      "memory-lancedb",
      "onnx",
      "team-reports",
      "qa-lab",
    ]) {
      expect(sources.filter((source) => source.startsWith(`extensions/${plugin}/`))).toEqual([]);
    }
  });

  it.each(["0", "1"])(
    "emits QA transport facades only for private QA builds (%s)",
    async (mode) => {
      vi.stubEnv("OPENCLAW_BUILD_PRIVATE_QA", mode);
      const { default: selectedConfigs } = await importFreshModule<
        typeof import("../../tsdown.config.ts")
      >(import.meta.url, `../../tsdown.config.ts?private-qa=${mode}`);
      const runtimeEntries = selectedConfigs
        .filter((config) => !(typeof config.dts === "object" && config.dts.emitDtsOnly))
        .flatMap((config) => Object.entries(entrySources(config)));
      const packageExports = buildPluginSdkPackageExports();
      for (const subpath of ["qa-channel", "qa-channel-protocol", "qa-lab", "qa-runtime"]) {
        const matches = runtimeEntries.filter(([name]) => name === `plugin-sdk/${subpath}`);
        expect(matches).toEqual(
          mode === "1" ? [[`plugin-sdk/${subpath}`, `src/plugin-sdk/${subpath}.ts`]] : [],
        );
        expect(Object.hasOwn(packageExports, `./plugin-sdk/${subpath}`)).toBe(false);
      }
    },
  );

  it("inlines canonical schema bytes and invalidates the transform cache", () => {
    const rootDir = process.cwd();
    const modulePath = path.resolve("src/state/openclaw-state-schema.ts");
    const schemaPath = path.resolve("src/state/openclaw-state-schema.sql");
    const watchedPaths: string[] = [];
    const plugin = createStateSchemaInlinePlugin(rootDir);
    let cacheKeyGenerator: ((context: { id: string }) => string | undefined) | undefined;
    plugin.configureVitest({
      defineCacheKeyGenerator: (generator) => {
        cacheKeyGenerator = generator;
      },
    });
    const result = plugin.load.handler.call(
      { addWatchFile: (filePath: string) => watchedPaths.push(filePath) },
      modulePath,
    );
    const canonicalSql = readFileSync(schemaPath, "utf8");

    const match = result?.code.match(/^export const OPENCLAW_STATE_SCHEMA_SQL = (.*);\n$/su);
    expect(match?.[1]).toBeDefined();
    expect(JSON.parse(match?.[1] ?? "null")).toBe(canonicalSql);
    expect(OPENCLAW_STATE_SCHEMA_SQL).toBe(canonicalSql);
    expect(watchedPaths).toEqual([schemaPath]);
    expect(cacheKeyGenerator?.({ id: modulePath })).toBe(canonicalSql);
    expect(cacheKeyGenerator?.({ id: path.resolve(rootDir, "src/index.ts") })).toBeUndefined();
  });

  it("installs schema inlining only on executable runtime graphs", async () => {
    for (const entry of [
      "plugins/runtime/index",
      "worker/worker",
      "managed-handoff-runtime",
      "package-update-activation-recovery",
      "native-hook-relay/entry",
      "infra/sqlite-readonly-location.worker",
      "config/sessions/session-transcript.worker",
    ]) {
      const inlinePlugins = (await resolvePluginNames(runtimeGraph(entry).plugins)).filter(
        (name) => name === STATE_SCHEMA_INLINE_PLUGIN_NAME,
      );
      expect(inlinePlugins, entry).toHaveLength(1);
    }
    for (const config of tsdownConfig.filter(
      (candidate) => typeof candidate.dts === "object" && candidate.dts.emitDtsOnly,
    )) {
      expect(await resolvePluginNames(config.plugins)).not.toContain(
        STATE_SCHEMA_INLINE_PLUGIN_NAME,
      );
    }
  });

  it("isolates relay startup from shared runtime chunks while retaining lazy fallback", async () => {
    const relay = runtimeGraph("native-hook-relay/entry");
    expect(entrySources(relay)).toEqual({
      "native-hook-relay/entry": "src/cli/native-hook-relay-entry.ts",
    });
    expect(relay).not.toBe(runtimeGraph("plugins/runtime/index"));
    expect(relay.dts).toBe(false);
    expect(relay.outputOptions).not.toHaveProperty("codeSplitting", false);
    expect(relay.outputOptions).toHaveProperty(
      "chunkFileNames",
      "native-hook-relay/[name]-[hash].mjs",
    );
    expect(await resolvePluginNames(relay.plugins)).not.toContain(
      "openclaw:runtime-dependency-ownership",
    );
    expect(await resolvePluginNames(relay.plugins)).toContain("openclaw:relay-shared-gateway-call");
    // The relay imports this path at runtime, so the shared graph must keep emitting it.
    expect(entrySources(runtimeGraph("plugins/runtime/index"))).toHaveProperty(
      ["gateway/call"],
      "src/gateway/call.ts",
    );
  });

  it("builds broker attachments together outside the shared Gateway graph", async () => {
    const envFile = "infra/container-env-file.resource";
    const sqlite = "infra/sqlite-readonly-native-resource";
    const plugin = "plugins/plugin-capture-native-resource";
    const graph = runtimeGraph(sqlite);
    expect(graph).toBe(runtimeGraph(envFile));
    expect(graph).toBe(runtimeGraph(plugin));
    expect(Object.keys(entrySources(graph)).toSorted()).toEqual([envFile, sqlite, plugin]);
    expect(graph.outputOptions).toMatchObject({
      codeSplitting: true,
      chunkFileNames: "native-resource-private/[name]-[hash].mjs",
    });
    expect(graph.minify).toEqual(runtimeGraph("plugins/runtime/index").minify);
    const plugins = await resolvePluginNames(graph.plugins);
    expect(plugins).toContain("openclaw:compact-module-labels");
    expect(plugins).toContain("openclaw:package-runtime-url:@openclaw/fs-safe");
    expect(plugins).not.toContain("openclaw:runtime-dependency-ownership");
  });

  it("shares worker chunks only between workers that stay cheap to start", () => {
    for (const [chunkFileNames, entries] of [
      [
        "infra/shared-worker-host-[name]-[hash].mjs",
        [
          "config/sessions/session-transcript.worker",
          "infra/shared-worker-host.worker",
          "state/openclaw-state-read.worker",
        ],
      ],
      [
        "infra/sqlite-readonly-location.worker-[name]-[hash].mjs",
        ["infra/sqlite-readonly-location.worker"],
      ],
      [
        "standalone-files/[name]-[hash].mjs",
        [
          "config/sessions/disk-budget.worker",
          "infra/fs-safe-copy.worker",
          "process/supervisor/service-child-group-anchor",
        ],
      ],
    ] as const) {
      const graph = runtimeGraph(entries[0]);
      expect(Object.keys(entrySources(graph)).toSorted()).toEqual(entries);
      expect(graph.outputOptions).toMatchObject({ codeSplitting: true, chunkFileNames });
    }
  });

  it.each(["plugins/plugin-generation-preparation.worker", "infra/sqlite-source-revision.worker"])(
    "emits %s once without sealing its package loaders",
    (entry) => {
      const child = runtimeGraph(entry);
      expect(entrySources(child)).toEqual({ [entry]: path.resolve(`src/${entry}.ts`) });
      expect(child.outputOptions).toMatchObject({
        codeSplitting: entry === "plugins/plugin-generation-preparation.worker",
      });
      if (entry === "plugins/plugin-generation-preparation.worker") {
        expect(child.outputOptions).toHaveProperty(
          "chunkFileNames",
          "plugins/plugin-preparation-[name]-[hash].mjs",
        );
      }
      expect(child.outExtensions?.({ options: {}, format: "es" })?.js).toBe(".js");
      expect(child.define?.SEALED_RUNTIME_BUILD).toBeUndefined();
    },
  );

  it.each([
    ["infra/device-identity", "src/infra/device-identity.ts"],
    [
      "process/supervisor/service-child-windows-task-launcher",
      "src/process/supervisor/service-child-windows-task-launcher.ts",
    ],
    [
      "config/sessions/session-transcript-reconcile",
      "src/config/sessions/session-transcript-reconcile.ts",
    ],
    [
      "telegram-ingress-worker.runtime",
      "extensions/telegram/src/telegram-ingress-worker.runtime.ts",
    ],
  ])("keeps %s behind its stable root dist entry", (entry, source) => {
    const actual = entrySources(runtimeGraph("plugins/runtime/index"))[entry];
    if (typeof actual !== "string") {
      throw new Error(`expected one source for ${entry}`);
    }
    expect(path.resolve(actual)).toBe(path.resolve(source));
  });

  it("builds the storage, model catalog and Git workers together", () => {
    const entries = [
      "agents/plugin-model-catalog-read.worker",
      "config/sessions/session-transcript-reconcile.worker",
      "cron/store/read-only.worker",
      "infra/git-operation.worker",
    ];
    const graph = runtimeGraph(entries[0]!);
    expect(Object.keys(entrySources(graph)).toSorted()).toEqual(entries);
    expect(graph.outputOptions).toMatchObject({
      codeSplitting: true,
      chunkFileNames: "standalone-storage/[name]-[hash].mjs",
    });
  });

  it("bundles SDK-owned helpers while retaining native package ownership", async () => {
    for (const [graph, bundleFsSafe, bundleHelpers] of [
      [runtimeGraph("plugins/runtime/index"), false, false],
      [runtimeGraph("plugins/plugin-capture-native-resource"), true, false],
      [runtimeGraph("state/openclaw-state-lease-heartbeat.worker"), true, false],
      [runtimeGraph("process/supervisor/service-child-group-anchor"), true, true],
      [runtimeGraph("config/sessions/disk-budget.worker"), true, true],
      [runtimeGraph("infra/fs-safe-copy.worker"), true, true],
      [runtimeGraph("infra/sqlite-readonly-location.worker"), true, true],
      [runtimeGraph("plugins/plugin-generation-preparation.worker"), true, true],
    ] as const) {
      const alwaysBundle = graph.deps?.alwaysBundle;
      const external = (await inputOptions(graph))?.external;
      if (typeof alwaysBundle !== "function" || typeof external !== "function") {
        throw new Error("expected runtime graph dependency predicates");
      }

      for (const specifier of ["@openclaw/fs-safe/advanced", "@openclaw/fs-safe/path"]) {
        expect(alwaysBundle(specifier, undefined)).toBe(bundleFsSafe);
        expect(external(specifier, undefined, false)).toBe(!bundleFsSafe);
      }
      for (const specifier of ["semver", "tslog"]) {
        expect(alwaysBundle(specifier, undefined)).toBe(bundleHelpers);
      }
      for (const specifier of ["@openclaw/proc-safe/windows-job"]) {
        expect(alwaysBundle(specifier.split("/").slice(0, 2).join("/"), undefined)).toBe(false);
        expect(alwaysBundle(specifier, undefined)).toBe(false);
        expect(external(specifier, undefined, false)).toBe(true);
      }
      expect(alwaysBundle("openclaw/plugin-sdk/ssrf-runtime-internal", undefined)).toBe(true);
      expect(alwaysBundle("openclaw/plugin-sdk/ssrf-runtime", undefined)).toBe(false);
      expect(alwaysBundle("zod", undefined)).toBe(true);
      expect(alwaysBundle("zod/v4/core", undefined)).toBe(true);
      for (const id of ["typebox", "typebox/schema"]) {
        expect(alwaysBundle(id, undefined)).toBe(false);
        expect(external(id, undefined, false)).toBe(true);
      }
      expect(alwaysBundle("not-a-runtime-dependency", undefined)).toBe(false);
    }
  });

  it("suppresses unresolved imports from extension source", async () => {
    const configured = (await inputOptions(runtimeGraph("plugins/runtime/index")))?.onLog;
    const handled: unknown[] = [];

    configured?.(
      "warn",
      {
        code: "UNRESOLVED_IMPORT",
        message: "Could not resolve '@azure/identity' in extensions/msteams/src/sdk.ts",
      },
      (_level, log) => handled.push(log),
    );

    expect(handled).toStrictEqual([]);
  });
});
