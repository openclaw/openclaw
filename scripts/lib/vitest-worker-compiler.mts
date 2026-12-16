// Native Node/Bun entry: the invocation parent never imports this compiler graph.
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runtimeProcessEntrypoints } from "../../src/infra/runtime-process-entrypoints.ts";
import { createCompactModuleLabelsPlugin } from "./compact-module-labels.mts";
import { createFsSafeWindowsHelperAssetPlugin } from "./fs-safe-windows-helper-asset.mts";
import { createManagedHandoffBuildConfigs } from "./managed-handoff-build-config.mts";
import { vitestWorkerRuntimeAssets } from "./package-root-modules.mts";
import { createPackageRuntimeUrlBuildPlugin } from "./package-runtime-url-build-plugin.mts";
import { createPublicSessionCardAssetsPlugin } from "./public-session-card-assets.mts";
import {
  createPublicSessionLocalesLoader,
  createPublicSessionLocalesPlugin,
} from "./public-session-locales.mts";
import { runtimeProcessBuildEntries } from "./runtime-process-build-entries.mts";
import {
  getSharedRuntimeProcessMinify,
  getStandaloneRuntimeProcessBundledDependencies,
  getStandaloneRuntimeProcessMinify,
  getStandaloneRuntimeProcessOutputOptions,
  sharedRuntimeChunkFileNames,
  sharedRuntimeProcessBuildEntries,
  shouldBundleRuntimeSqliteDependency,
  standaloneRuntimeProcessBuildGroups,
} from "./runtime-process-core-build-entries.mts";
import { createSqliteSchemaAssetsPlugin } from "./sqlite-schema-assets.mts";
import { createStateSchemaInlinePlugin } from "./state-schema-inline-plugin.mts";
import { isCiLikeEnv } from "./vitest-local-scheduling.mts";
import { batchVitestWork, sendVitestWork } from "./vitest-work-progress.mts";
import {
  hashVitestWorkerArtifact,
  verifyVitestWorkerArtifacts,
  type VitestWorkerManifest,
} from "./vitest-worker-artifacts.mts";
import {
  preservedModuleBuildAssets,
  preservedModuleBuildSources,
  vitestWorkerBuildEntries,
} from "./vitest-worker-build-entries.mts";
import { resolveVitestWorkerBuildInfo } from "./vitest-worker-build-info.mts";
import { useVitestWorkerCache } from "./vitest-worker-cache-policy.mts";
import {
  runtimeProcessDeclarationEntries,
  vitestWorkerDeclarationEntries,
} from "./vitest-worker-declarations.mts";
import type { VitestWorkerPreset } from "./vitest-worker-descriptor.mts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(import.meta.url);

async function compileVitestWorkerArtifacts(
  directory: string,
  preset: VitestWorkerPreset,
  onProgress?: () => void,
): Promise<void> {
  const started = performance.now();
  const reportPhase = (phase: string) => {
    if (process.env.OPENCLAW_VITEST_PRINT_IMPORT_BREAKDOWN === "1") {
      console.error(`[vitest-workers] ${phase} after ${Math.round(performance.now() - started)}ms`);
    }
  };
  const cache = useVitestWorkerCache(process.env, process.execArgv)
    ? await (
        await import("./vitest-worker-cache.mts")
      ).createVitestWorkerCache(root, directory, preset, onProgress)
    : undefined;
  const restored = await cache?.restore();
  if (cache) {
    console.error(
      `[vitest-workers] local cache ${restored ? "hit" : "miss"} after ${Math.round(performance.now() - started)}ms`,
    );
  }
  if (restored) {
    const manifest = await prepareVitestWorkerManifest(
      directory,
      restored.inputs,
      restored.outputs,
      started,
      { restored: true, cacheSignature: restored.cacheSignature },
    );
    fs.writeFileSync(path.join(directory, "manifest.json"), `${JSON.stringify(manifest)}\n`);
    console.error("[vitest-workers] reused local compiler outputs");
    return;
  }
  const { collectRuntimeImportClosure } = await import("./runtime-import-closure.mts");
  const { readNativeTypeScriptConfig } = await import("./native-typescript-config.mts");
  // Keep input capture conservative across presets; only the emitted graphs differ.
  const compilerInputs = collectRuntimeImportClosure(
    root,
    [
      "scripts/lib/vitest-worker-compiler.mts",
      "scripts/lib/vitest-worker-run.mts",
      "scripts/lib/vitest-cli-mode.mts",
    ],
    { includeDynamicImports: true },
  );
  const { configFiles } = readNativeTypeScriptConfig({
    cwd: root,
    configFileName: "tsconfig.json",
  });
  // The native child owns the compiler module graph for this one preparation.
  const { build }: typeof import("tsdown") = require("tsdown");
  const inputs: Record<string, string> = {};
  const outputs: Record<string, string> = {};
  const packageDirectories = new Set<string>();
  const legacyOutputPrefix = "legacy-finalizer/";
  const recordInput = (id: string) => {
    const normalized = id.replaceAll("\\", "/");
    if (!path.isAbsolute(normalized)) {
      return;
    }
    const filename = path.normalize(normalized);
    const installed = normalized.split("/").includes("node_modules");
    if (installed && !cache) {
      return;
    }
    if (!installed && normalized.split("/").includes("dist")) {
      throw new Error(`Compiled subprocess build tried to read dist: ${id}`);
    }
    if (Object.hasOwn(inputs, filename)) {
      return;
    }
    if (fs.statSync(filename).isFile()) {
      inputs[filename] = hashVitestWorkerArtifact(fs.readFileSync(filename));
      onProgress?.();
    }
  };
  for (const name of [
    ...configFiles,
    "package.json",
    "pnpm-lock.yaml",
    // Pin compiler, lifetime, and source-versus-compiled selection code, including lazy platforms.
    ...compilerInputs,
  ]) {
    recordInput(path.resolve(root, name));
  }
  const entry: Record<string, string> =
    preset === "tooling"
      ? {
          "infra/runtime-process-entrypoints":
            runtimeProcessDeclarationEntries["infra/runtime-process-entrypoints"],
          "scripts/script-module-runtime.test-support":
            vitestWorkerDeclarationEntries["scripts/script-module-runtime.test-support"],
          "test/scripts/tooling-probe-runtime.test-support":
            vitestWorkerDeclarationEntries["test/scripts/tooling-probe-runtime.test-support"],
        }
      : preset === "runtime"
        ? { ...runtimeProcessBuildEntries, ...runtimeProcessDeclarationEntries }
        : { ...vitestWorkerBuildEntries, ...vitestWorkerDeclarationEntries };
  const preservedSources =
    preset === "tooling"
      ? [
          "scripts/lib/vitest-batch-runner.mts",
          "scripts/test-projects.mts",
          "scripts/ci-failed-tests.mts",
          "scripts/ci-refit-test-timings.mts",
        ]
      : preset === "runtime"
        ? []
        : preservedModuleBuildSources;
  const preservedAssets =
    preset === "tooling"
      ? [
          "scripts/lib/vitest-worker-bootstrap.mts",
          "scripts/lib/vitest-worker-descriptor.mts",
          "scripts/lib/vitest-outcome.mts",
        ]
      : preset === "runtime"
        ? []
        : preservedModuleBuildAssets;
  const outDir = path.join(directory, "dist");
  const shouldBundleWorkspaceDependency = (id: string) =>
    (id.startsWith("@openclaw/") || id.startsWith("openclaw/")) &&
    id !== "@openclaw/fs-safe" &&
    !id.startsWith("@openclaw/fs-safe/") &&
    id !== "@openclaw/proc-safe" &&
    !id.startsWith("@openclaw/proc-safe/");
  const shouldBundleWorkerDependency = (id: string) =>
    shouldBundleWorkspaceDependency(id) || shouldBundleRuntimeSqliteDependency(id);
  const shouldBundleRuntimeDependency = (id: string) =>
    shouldBundleWorkerDependency(id) || id === "zod" || id.startsWith("zod/");
  const loadLocales = createPublicSessionLocalesLoader(root);
  const createInputPlugins = (outputPrefix: string) => {
    const schemaPlugin = createStateSchemaInlinePlugin(root);
    return [
      createPublicSessionCardAssetsPlugin(root, recordInput),
      createPublicSessionLocalesPlugin(root, recordInput, loadLocales),
      createSqliteSchemaAssetsPlugin(root, recordInput),
      {
        ...schemaPlugin,
        name: "openclaw:worker-build-inputs",
        load(id) {
          recordInput(id);
          // Keep schema loading in this callback instead of crossing into JS twice per input.
          return schemaPlugin.load.handler.call(
            {
              addWatchFile: (file) => {
                recordInput(file);
                this.addWatchFile(file);
              },
            },
            id,
          );
        },
        generateBundle(_options, bundle) {
          for (const input of Object.keys(inputs)) {
            let packageDirectory = path.dirname(input);
            while (packageDirectory.startsWith(root)) {
              // A visited ancestor already contributed its nearest package manifest.
              if (packageDirectories.has(packageDirectory)) {
                break;
              }
              packageDirectories.add(packageDirectory);
              const manifest = path.join(packageDirectory, "package.json");
              if (fs.existsSync(manifest)) {
                recordInput(manifest);
                break;
              }
              packageDirectory = path.dirname(packageDirectory);
            }
          }
          for (const [name, output] of Object.entries(bundle)) {
            outputs[outputPrefix + name] = hashVitestWorkerArtifact(
              output.type === "chunk" ? output.code : Buffer.from(output.source),
            );
            onProgress?.();
          }
        },
      },
    ] satisfies NonNullable<Parameters<typeof build>[0]>["plugins"];
  };
  const commonPlugins = createInputPlugins("");
  const sourceHostWorkerEntries = new Set(
    [
      runtimeProcessEntrypoints.preparedModelCatalog,
      runtimeProcessEntrypoints.sqliteStore,
      runtimeProcessEntrypoints.sharedStateStore,
      runtimeProcessEntrypoints.doctorDatabaseEngineInspection,
      runtimeProcessEntrypoints.databaseBackup,
      runtimeProcessEntrypoints.databasePortCommand,
    ].map((workerEntry) =>
      path.normalize(fs.realpathSync(path.join(root, workerEntry.sourceModulePath))),
    ),
  );
  // The private handoff fixture also loads configured plugins from the source host.
  sourceHostWorkerEntries.add(
    path.normalize(fs.realpathSync(path.join(root, "src/cli/daemon-cli.ts"))),
  );
  const fixtureModuleBoundaries = new Map([
    [path.join(root, "src/daemon/service.ts"), "triage-maintenance/service.js"],
    [
      path.join(root, "src/daemon/service-process-membership.ts"),
      "daemon/service-process-membership.js",
    ],
    [path.join(root, "src/daemon/systemd-maintenance.ts"), "daemon/systemd-maintenance.js"],
    [
      path.join(root, "src/cli/update-cli/update-command-service-drain.ts"),
      "cli/update-cli/update-command-service-drain.js",
    ],
    // Doctor fixtures disable passive observation without replacing discovery or repair.
    [
      path.join(root, "src/infra/owned-directory-observation.ts"),
      "infra/owned-directory-observation.js",
    ],
  ]);
  const config: NonNullable<Parameters<typeof build>[0]> = {
    config: false,
    cwd: root,
    entry: sharedRuntimeProcessBuildEntries(entry),
    outDir,
    format: "esm",
    platform: "node",
    tsconfig: path.join(root, "tsconfig.json"),
    dts: false,
    envPrefix: [],
    clean: false,
    outExtensions: () => ({ js: ".js" }),
    deps: {
      alwaysBundle:
        preset === "tooling" ? shouldBundleWorkerDependency : shouldBundleRuntimeDependency,
      // Installed tooling resolves native bindings and assets from its own package directory.
      neverBundle: [/^(?:vitest|vite|tsdown|rolldown|esbuild|typescript)(?:\/|$)/u],
    },
    logLevel: "warn",
    plugins: [
      {
        name: "openclaw:source-host-worker-loader",
        banner(chunk) {
          if (
            !chunk.facadeModuleId ||
            !sourceHostWorkerEntries.has(path.normalize(chunk.facadeModuleId))
          ) {
            return "";
          }
          // These private workers inspect source-host plugins. Their native SDK
          // imports need the same TypeScript loader as the source worker entry.
          const loader = require.resolve("tsx/esm");
          recordInput(loader);
          return `import ${JSON.stringify(pathToFileURL(loader).href)};`;
        },
      },
      {
        name: "openclaw:message-command-boundary",
        resolveId: {
          filter: [
            {
              kind: "include",
              expr: {
                kind: "importerId",
                pattern: /[\\/]src[\\/]cli[\\/]program[\\/]register\.message\.ts$/,
                params: { cleanUrl: false },
              },
            },
          ],
          handler(id, importer) {
            if (preset !== "full") {
              return null;
            }
            // Preserve the broadcast fixture's exact native command substitution.
            if (
              importer &&
              path.normalize(importer) === path.join(root, "src/cli/program/register.message.ts") &&
              id.startsWith(".") &&
              path.resolve(path.dirname(importer), id).replace(/\.js$/u, ".ts") ===
                path.join(root, "src/commands/message.ts")
            ) {
              return {
                id: pathToFileURL(path.join(outDir, "commands/message.js")).href,
                external: "absolute",
              };
            }
            return null;
          },
        },
      },
      {
        name: "openclaw:fixture-module-boundary",
        resolveId: {
          // Keep normalization aliases: the target component can come from either operand.
          filter: [
            {
              kind: "include",
              expr: {
                kind: "or",
                args: [
                  {
                    kind: "id",
                    pattern:
                      /(?:service(?:-process-membership|-drain)?|systemd-maintenance|owned-directory-observation)\.[jt]s/,
                    params: { cleanUrl: false },
                  },
                  {
                    kind: "importerId",
                    pattern:
                      /(?:service(?:-process-membership|-drain)?|systemd-maintenance|owned-directory-observation)\.[jt]s/,
                    params: { cleanUrl: false },
                  },
                ],
              },
            },
          ],
          handler(id, importer) {
            if (preset !== "full" || !importer || !id.startsWith(".")) {
              return null;
            }
            const source = path.resolve(path.dirname(importer), id).replace(/\.js$/u, ".ts");
            const boundary = fixtureModuleBoundaries.get(source);
            return boundary
              ? {
                  id: pathToFileURL(path.join(outDir, boundary)).href,
                  external: "absolute",
                }
              : null;
          },
        },
      },
      {
        name: "openclaw:fs-safe-fixture-state",
        resolveId: {
          filter: { id: /^\.\/(?:native-config|test-hooks)\.js$/u },
          handler(id, importer) {
            if (!importer) {
              return null;
            }
            const dependency = path.resolve(path.dirname(importer), id);
            if (
              path.dirname(dependency) !== path.dirname(require.resolve("@openclaw/fs-safe/config"))
            ) {
              return null;
            }
            recordInput(dependency);
            return { id: pathToFileURL(dependency).href, external: "absolute" };
          },
        },
      },
      {
        name: "openclaw:quickjs-package-boundary",
        resolveId(id, importer) {
          if (
            id !== "quickjs-wasi" ||
            !importer ||
            path.resolve(importer) !==
              path.join(root, "extensions/code-mode-quickjs/src/code-mode.worker.ts")
          ) {
            return null;
          }
          // Native snapshot fixtures patch this same package instance before loading the worker.
          const dependency = createRequire(importer).resolve(id);
          recordInput(dependency);
          return { id: pathToFileURL(dependency).href, external: "absolute" };
        },
      },
      {
        name: "openclaw:lancedb-package-boundary",
        resolveId(id, importer) {
          if (id !== "@lancedb/lancedb" || !importer) {
            return null;
          }
          // Keep native package loading in the plugin's installed dependency scope.
          const dependency = createRequire(importer).resolve(id);
          recordInput(dependency);
          return { id: pathToFileURL(dependency).href, external: "absolute" };
        },
      },
      {
        name: "openclaw:discord-voice-package-boundary",
        resolveId(id, importer) {
          if (!importer || !id.startsWith(".")) {
            return null;
          }
          const source = path.resolve(path.dirname(importer), id).replace(/\.js$/u, ".ts");
          if (source !== path.join(root, "extensions/discord/src/voice/sdk-runtime.ts")) {
            return null;
          }
          // This small native TypeScript module uses createRequire(import.meta.url)
          // to resolve Discord's own voice dependency; shared chunks lose that owner.
          recordInput(source);
          return { id: pathToFileURL(source).href, external: "absolute" };
        },
      },
      ...commonPlugins,
    ],
  };
  const compileShared = async () => {
    await build({
      ...config,
      ...(preset === "tooling"
        ? {}
        : {
            minify: getSharedRuntimeProcessMinify(),
            plugins: [createCompactModuleLabelsPlugin(), config.plugins],
          }),
      outputOptions: { chunkFileNames: sharedRuntimeChunkFileNames },
    });
    reportPhase("shared entries compiled");
    if (preset === "tooling") {
      return;
    }
    for (const group of standaloneRuntimeProcessBuildGroups(entry)) {
      const bundledDependencies = getStandaloneRuntimeProcessBundledDependencies(
        Object.keys(group),
      );
      await build({
        ...config,
        entry: group,
        minify: getStandaloneRuntimeProcessMinify(Object.keys(group)[0]!),
        deps: {
          ...config.deps,
          alwaysBundle: (id) =>
            shouldBundleRuntimeDependency(id) ||
            bundledDependencies.some(
              (packageName) => id === packageName || id.startsWith(`${packageName}/`),
            ),
        },
        plugins: [
          config.plugins,
          ...(bundledDependencies.includes("@openclaw/fs-safe")
            ? [createPackageRuntimeUrlBuildPlugin("@openclaw/fs-safe")]
            : []),
        ],
        outputOptions: getStandaloneRuntimeProcessOutputOptions(Object.keys(group)[0]!),
      });
    }
    reportPhase("standalone workers compiled");
    for (const sealedConfig of createManagedHandoffBuildConfigs()) {
      await build({
        ...sealedConfig,
        config: false,
        cwd: root,
        outDir,
        clean: false,
        logLevel: config.logLevel,
        // Keep the invocation's loader boundaries while recording the binary
        // input and output alongside its sealed JavaScript consumers.
        plugins: [
          createFsSafeWindowsHelperAssetPlugin(root, undefined, recordInput),
          config.plugins,
        ],
      });
    }
    reportPhase("managed handoff compiled");
  };
  const compilePreservedModules = async () => {
    const fixtureBoundaries = new Set(preservedSources.map((source) => path.join(root, source)));
    await build({
      ...config,
      // Array entries honor root; object entries infer src/ and break import.meta paths.
      entry: preservedSources,
      outDir: path.join(outDir, "legacy-finalizer"),
      root,
      // Load hooks forward the complete original namespaces through query imports.
      unbundle: true,
      deps: { ...config.deps, alwaysBundle: shouldBundleWorkerDependency },
      treeshake: false,
      inputOptions: { preserveEntrySignatures: "strict" },
      outputOptions: { entryFileNames: "[name].js", chunkFileNames: "[name].js" },
      // Hooked owners must stay in this single preserved graph.
      plugins: [
        {
          name: "openclaw:fixture-module-boundaries",
          resolveId(id, importer) {
            if (!importer || !id.startsWith(".")) {
              return null;
            }
            const source = path
              .resolve(path.dirname(importer), id)
              .replace(/\.([cm]?)js$/u, ".$1ts");
            if (!fixtureBoundaries.has(source)) {
              return null;
            }
            // Keep hookable barrels intact instead of redirecting imports to their leaf owners.
            return {
              id: pathToFileURL(
                path.join(
                  outDir,
                  legacyOutputPrefix,
                  path.relative(root, source).replace(/\.[cm]?ts$/u, ".js"),
                ),
              ).href,
              external: "absolute",
            };
          },
        },
        ...createInputPlugins(legacyOutputPrefix),
      ],
    });
    reportPhase("preserved fixture modules compiled");
  };
  // Serial preparation measured about 3 GiB RSS; leave headroom for both graphs.
  if (preset === "runtime") {
    await compileShared();
  } else if (
    preset === "full" &&
    cache &&
    !isCiLikeEnv(process.env) &&
    process.availableMemory() >= 8 * 1024 ** 3
  ) {
    // CI cache opt-in must not also enable the larger overlapping compiler graphs.
    // These outputs occupy separate subtrees. Join both writers even if one fails.
    const completed = await Promise.allSettled([compileShared(), compilePreservedModules()]);
    const failed = completed.find((result) => result.status === "rejected");
    if (failed?.status === "rejected") {
      throw failed.reason;
    }
  } else {
    await compileShared();
    await compilePreservedModules();
  }
  for (const source of preservedSources) {
    fs.accessSync(path.join(outDir, legacyOutputPrefix, source.replace(/\.[cm]?ts$/u, ".js")));
  }
  for (const name of Object.keys(entry)) {
    fs.accessSync(path.join(directory, "dist", `${name}.js`));
  }
  for (const [asset, relativeDestination] of [
    ...vitestWorkerRuntimeAssets.map((sourceAsset) => [sourceAsset, sourceAsset] as const),
    ...preservedAssets.map(
      (sourceAsset) => [sourceAsset, path.join("dist", legacyOutputPrefix, sourceAsset)] as const,
    ),
  ]) {
    const source = path.join(root, asset);
    const destination = path.join(directory, relativeDestination);
    const contents = fs.readFileSync(source);
    const hash = hashVitestWorkerArtifact(contents);
    inputs[source] ??= hash;
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, contents, { flag: "wx" });
    // Output paths stay relative to dist, including package-root runtime assets.
    outputs[path.relative(outDir, destination).replaceAll("\\", "/")] = hash;
  }
  const manifest = await prepareVitestWorkerManifest(directory, inputs, outputs, started, {
    onProgress,
  });
  reportPhase("compiler outputs verified");
  if (cache) {
    manifest.cacheSignature = await cache.seal(manifest);
    reportPhase("compiler cache inputs sealed");
  }
  manifest.durationMs = performance.now() - started;
  fs.writeFileSync(path.join(directory, "manifest.json"), `${JSON.stringify(manifest)}\n`, {
    flag: "wx",
  });
}

async function prepareVitestWorkerManifest(
  directory: string,
  inputs: Record<string, string>,
  outputs: Record<string, string>,
  started: number,
  {
    restored = false,
    cacheSignature,
    onProgress,
  }: { restored?: boolean; cacheSignature?: string; onProgress?: () => void } = {},
): Promise<VitestWorkerManifest> {
  const outDir = path.join(directory, "dist");
  const buildInfo = `${JSON.stringify(resolveVitestWorkerBuildInfo(root), null, 2)}\n`;
  fs.writeFileSync(path.join(outDir, "build-info.json"), buildInfo, restored ? {} : { flag: "wx" });
  outputs["build-info.json"] = hashVitestWorkerArtifact(buildInfo);
  const sortedInputs = Object.fromEntries(
    Object.entries(inputs).toSorted(([a], [b]) => a.localeCompare(b)),
  );
  const sortedOutputs = Object.fromEntries(
    Object.entries(outputs).toSorted(([a], [b]) => a.localeCompare(b)),
  );
  const manifest: VitestWorkerManifest = {
    identity: hashVitestWorkerArtifact(JSON.stringify([sortedInputs, sortedOutputs])),
    inputs: sortedInputs,
    outputs: sortedOutputs,
    durationMs: performance.now() - started,
    ...(cacheSignature ? { cacheSignature } : {}),
  };
  // Restoration verified these bytes before transferring exclusive ownership.
  // The borrower boundary still verifies the refreshed manifest before lending.
  if (!restored) {
    await verifyVitestWorkerArtifacts(directory, manifest, { onVerified: onProgress });
  }
  manifest.durationMs = performance.now() - started;
  return manifest;
}

if (import.meta.main) {
  const progress = process.connected ? batchVitestWork(sendVitestWork) : undefined;
  try {
    const preset =
      process.argv[3] === "--preset=tooling"
        ? "tooling"
        : process.argv[3] === "--preset=runtime"
          ? "runtime"
          : "full";
    const directory = fs.realpathSync(process.argv[2]!);
    const parent = fs.realpathSync(path.join(root, ".artifacts/vitest-workers"));
    if (
      process.argv.length !== (preset === "full" ? 3 : 4) ||
      path.dirname(directory) !== parent ||
      !path.basename(directory).startsWith("run-") ||
      fs.readdirSync(directory).some((name) => name !== "package.json")
    ) {
      throw new Error("Compiled subprocess compiler requires a fresh invocation directory");
    }
    await compileVitestWorkerArtifacts(directory, preset, progress?.record);
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    progress?.stop();
  }
}
