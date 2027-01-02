// tsdown config defines package build entrypoints and output options.
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { DtsOptions, TsdownPlugin, UserConfig } from "tsdown";
import {
  collectBundledPluginBuildEntries,
  collectRetainedDoctorBuildEntries,
  collectPluginDeclarationSourceEntries,
  collectSourceCheckoutPluginBuildEntries,
  createBundledPluginBuildInventory,
} from "./scripts/lib/bundled-plugin-build-entries.mjs";
import { createCompactModuleLabelsPlugin } from "./scripts/lib/compact-module-labels.mts";
import { createEmptyRuntimeChunksPlugin } from "./scripts/lib/empty-runtime-chunks.mts";
import { createFsSafeWindowsHelperAssetPlugin } from "./scripts/lib/fs-safe-windows-helper-asset.mts";
import { createGatewayRunChunkMetadataPlugin } from "./scripts/lib/gateway-run-chunk-metadata.mts";
import { createManagedHandoffBuildConfigs } from "./scripts/lib/managed-handoff-build-config.mts";
import { createPackageRuntimeUrlBuildPlugin } from "./scripts/lib/package-runtime-url-build-plugin.mts";
import { createPluginInventoryModuleRefsPlugin } from "./scripts/lib/plugin-inventory-module-refs.mts";
import {
  buildPluginSdkEntrySources,
  pluginSdkEntrypoints,
  privateQaPluginSdkEntrypoints,
  productionPluginSdkEntrypoints,
  publicPluginSdkEntrypoints,
} from "./scripts/lib/plugin-sdk-entries.mts";
import { createPublicSessionCardAssetsPlugin } from "./scripts/lib/public-session-card-assets.mts";
import { createPublicSessionLocalesPlugin } from "./scripts/lib/public-session-locales.mts";
import { isRecord } from "./scripts/lib/record-shared.mjs";
import { resolveRepoRoot } from "./scripts/lib/repo-root.mjs";
import { exactIdFilter } from "./scripts/lib/rolldown-id-filter.mts";
import { createRuntimeDependencyOwnershipBuildPlugin } from "./scripts/lib/runtime-dependency-ownership-build-plugin.mts";
import { createRootRuntimeProcessBuildEntries } from "./scripts/lib/runtime-process-build-entries.mts";
import {
  getSharedRuntimeProcessMinify,
  getStandaloneRuntimeProcessBundledDependencies,
  getStandaloneRuntimeProcessMinify,
  getStandaloneRuntimeProcessOutputOptions,
  sharedRuntimeChunkFileNames,
  sharedRuntimeProcessBuildEntries,
  shouldBundleRuntimeSqliteDependency,
  standaloneRuntimeProcessBuildEntries,
  standaloneRuntimeProcessBuildGroups,
} from "./scripts/lib/runtime-process-core-build-entries.mts";
import { createSqliteSchemaAssetsPlugin } from "./scripts/lib/sqlite-schema-assets.mts";
import { createStandaloneSourceModuleUrlPlugin } from "./scripts/lib/standalone-source-module-urls.mjs";
import {
  createStateSchemaInlinePlugin,
  STATE_SCHEMA_INLINE_PLUGIN_NAME,
} from "./scripts/lib/state-schema-inline-plugin.mts";
import {
  TSDOWN_PACKAGE_CONFIG_GROUP,
  TSDOWN_PLUGIN_SDK_DTS_CONFIG_GROUPS,
  TSDOWN_UNIFIED_CONFIG_GROUP,
  TSDOWN_UNIFIED_DTS_CONFIG_GROUPS,
} from "./scripts/lib/tsdown-config-groups.mts";
import { createDeclarationBoundaryHooks } from "./scripts/lib/tsdown-declaration-boundary.mts";
import { createDeclarationInputCapture } from "./scripts/lib/tsdown-declaration-inputs.mts";
import { tsdownPackageOutputRoot } from "./scripts/lib/tsdown-output-roots.mts";
import { cacheTsdownRuntimeConfigs } from "./scripts/lib/tsdown-runtime-cache.mts";
import { rootRuntimeProcessDeclarationEntries } from "./scripts/lib/vitest-worker-declarations.mts";
import {
  createWorkerDeployBuildPlugin,
  shouldBuildWorkerDeployBundle,
  WORKER_DEPLOY_OPTIONAL_NATIVE_MODULE_ID,
} from "./scripts/lib/worker-deploy-build-plugin.mts";
import { createWorkerDeployChunking } from "./scripts/lib/worker-deploy-chunks.mts";
import { buildPackageDistEntriesFromExports } from "./scripts/lib/workspace-package-entries.mts";
import {
  runtimeProcessDeployManifest,
  runtimeProcessHelperManifest,
  runtimeProcessWorkerDependencies,
} from "./src/infra/runtime-process-manifest.ts";
import { WORKER_BUNDLE_WINDOWS_SECURITY_HELPER_PATH } from "./src/shared/worker-bundle-hash.ts";

type OutputOptions = Exclude<NonNullable<UserConfig["outputOptions"]>, Function>;
type InputOptionsFactory = Extract<NonNullable<UserConfig["inputOptions"]>, Function>;
type InputOptionsArg = InputOptionsFactory extends (
  options: infer Options,
  format: infer _Format,
  context: infer _Context,
) => infer _Return
  ? Options
  : never;
type InputOptionsReturn = InputOptionsFactory extends (
  options: infer _Options,
  format: infer _Format,
  context: infer _Context,
) => infer Return
  ? Return
  : never;
type OnLogFunction = InputOptionsArg extends { onLog?: infer OnLog } ? NonNullable<OnLog> : never;
type ExternalOptionFunction = (
  id: string,
  parentId: string | undefined,
  isResolved: boolean,
) => boolean | null | undefined;

const repoRoot = resolveRepoRoot(import.meta.url);

const env = {
  NODE_ENV: "production",
};
const workerDeployVersion = (
  JSON.parse(fs.readFileSync("package.json", "utf8")) as { version: string }
).version;
const OUTPUT_SOURCE_MAPS = process.env.OUTPUT_SOURCE_MAPS === "1";
const RUN_NODE_SKIP_DTS_BUILD = process.env.OPENCLAW_RUN_NODE_SKIP_DTS_BUILD === "1";
const workerDeployEntries = shouldBuildWorkerDeployBundle()
  ? Object.entries(runtimeProcessDeployManifest)
  : [];
const sharedWorkerDeployEntries = workerDeployEntries.filter(
  ([, entry]) => entry.split === "shared",
);
const TSDOWN_DECLARATIONS = !RUN_NODE_SKIP_DTS_BUILD;
const TSDOWN_PACKAGE_DECLARATIONS = TSDOWN_DECLARATIONS
  ? { tsconfig: "tsconfig.packages.json" }
  : false;
export { createStateSchemaInlinePlugin, STATE_SCHEMA_INLINE_PLUGIN_NAME };

const SUPPRESSED_EVAL_WARNING_PATHS = [
  "@protobufjs/inquire/index.js",
  "bottleneck/lib/IORedisConnection.js",
  "bottleneck/lib/RedisConnection.js",
] as const;

function normalizedLogHaystack(log: { message?: string; id?: string; importer?: string }): string {
  return [log.message, log.id, log.importer].filter(Boolean).join("\n").replaceAll("\\", "/");
}

function matchesExternalOption(
  option: unknown,
  id: string,
  parentId: string | undefined,
  isResolved: boolean,
): boolean {
  if (!option) {
    return false;
  }
  if (typeof option === "function") {
    return (option as ExternalOptionFunction)(id, parentId, isResolved) === true;
  }
  if (typeof option === "string") {
    return option === id;
  }
  if (option instanceof RegExp) {
    return option.test(id);
  }
  if (Array.isArray(option)) {
    return option.some((entry) => matchesExternalOption(entry, id, parentId, isResolved));
  }
  return false;
}

function buildInputOptions(
  options: InputOptionsArg,
  build?: { bundleAllDependencies?: boolean; bundleFsSafe?: boolean },
): Awaited<InputOptionsReturn> {
  if (process.env.OPENCLAW_BUILD_VERBOSE === "1") {
    return undefined;
  }

  const previousOnLog = typeof options.onLog === "function" ? options.onLog : undefined;
  const previousExternal = (options as { external?: unknown }).external;

  function isSuppressedLog(log: {
    code?: string;
    message?: string;
    id?: string;
    importer?: string;
    plugin?: string;
  }) {
    if (log.code === "PLUGIN_TIMINGS") {
      return true;
    }
    if (log.code === "UNRESOLVED_IMPORT") {
      return normalizedLogHaystack(log).includes("extensions/");
    }
    if (
      log.code === "PLUGIN_WARNING" &&
      log.plugin === "rolldown-plugin-dts:fake-js" &&
      typeof log.message === "string" &&
      log.message.includes("uses CommonJS dts syntax")
    ) {
      return true;
    }
    if (log.code !== "EVAL") {
      return false;
    }
    const haystack = normalizedLogHaystack(log);
    return SUPPRESSED_EVAL_WARNING_PATHS.some((pathLocal) => haystack.includes(pathLocal));
  }

  return {
    ...options,
    external(id: string, parentId: string | undefined, isResolved: boolean) {
      return (
        (!build?.bundleAllDependencies &&
          !(
            build?.bundleFsSafe &&
            (id === "@openclaw/fs-safe" || id.startsWith("@openclaw/fs-safe/"))
          ) &&
          shouldNeverBundleDependency(id)) ||
        matchesExternalOption(previousExternal, id, parentId, isResolved)
      );
    },
    onLog(...args: Parameters<OnLogFunction>) {
      const [level, log, defaultHandler] = args;
      if (isSuppressedLog(log)) {
        return;
      }
      if (typeof previousOnLog === "function") {
        previousOnLog(level, log, defaultHandler);
        return;
      }
      defaultHandler(level, log);
    },
  };
}

function createBashParserAssetsPlugin(): TsdownPlugin {
  const runtimePath = fs.realpathSync(
    path.resolve("src/infra/command-explainer/tree-sitter-runtime.ts"),
  );
  const grammarResolution = 'require.resolve("tree-sitter-bash/tree-sitter-bash.wasm")';
  return {
    name: "openclaw:bash-parser-assets",
    transform: {
      filter: exactIdFilter(runtimePath),
      handler(code, id) {
        if (path.normalize(id) !== runtimePath) {
          return undefined;
        }
        if (!code.includes(grammarResolution)) {
          this.error("tree-sitter bootstrap changed; update the packaged grammar transform");
        }
        const require = createRequire(import.meta.url);
        const grammarPath = require.resolve("tree-sitter-bash/tree-sitter-bash.wasm");
        const licensePath = path.join(path.dirname(grammarPath), "LICENSE");
        this.addWatchFile(grammarPath);
        this.addWatchFile(licensePath);
        const grammar = this.emitFile({
          type: "asset",
          fileName: "tree-sitter-bash.wasm",
          source: fs.readFileSync(grammarPath),
        });
        this.emitFile({
          type: "asset",
          fileName: "tree-sitter-bash.LICENSE",
          source: fs.readFileSync(licensePath),
        });
        // Let the bundler relocate the asset for root and nested chunks. Source
        // checkouts still resolve the dev dependency; sealed workers inline it.
        return {
          code: code.replace(grammarResolution, `new URL(import.meta.ROLLUP_FILE_URL_${grammar})`),
          map: null,
        };
      },
    },
  };
}

function createHighlightRuntimeChunkPlugin(): TsdownPlugin {
  const runtimePath = fs.realpathSync(path.resolve("src/agents/utils/syntax-highlight.ts"));
  const load = 'createRequire(import.meta.url)("highlight.js")';
  return {
    name: "openclaw:highlight-runtime-chunk",
    transform: {
      filter: exactIdFilter(runtimePath),
      handler(code, id) {
        if (path.normalize(id) !== runtimePath) {
          return undefined;
        }
        if (!code.includes(load)) {
          this.error("highlight.js loader changed; update the packaged highlighter transform");
        }
        const require = createRequire(import.meta.url);
        const entryPath = require.resolve("highlight.js");
        const licensePath = path.join(
          path.dirname(require.resolve("highlight.js/package.json")),
          "LICENSE",
        );
        this.addWatchFile(licensePath);
        // npm would otherwise install the package's 1,580 files, mostly unused ES,
        // CSS, and SCSS copies. Keep the lazy synchronous load as one bundled chunk.
        const runtime = this.emitFile({ type: "chunk", id: entryPath, name: "highlight-runtime" });
        this.emitFile({
          type: "asset",
          fileName: "highlight.js.LICENSE",
          source: fs.readFileSync(licensePath),
        });
        return {
          code: `import { fileURLToPath as highlightRuntimePath } from "node:url";\n${code.replace(
            load,
            `createRequire(import.meta.url)(highlightRuntimePath(import.meta.ROLLUP_FILE_URL_${runtime})).default`,
          )}`,
          map: null,
        };
      },
    },
  };
}

function nodeBuildConfig(
  config: UserConfig,
  declarations: UserConfig["dts"] = TSDOWN_DECLARATIONS,
  build?: Parameters<typeof buildInputOptions>[1],
): UserConfig {
  return {
    // Update compatibility and standalone codegen need module labels and top-level names.
    minify:
      typeof declarations === "object" && declarations.emitDtsOnly
        ? undefined
        : getSharedRuntimeProcessMinify(),
    ...config,
    // Recovery diagnostics must parse on Node 22; runtime admission still guards live writers.
    target: "node22",
    dts: declarations,
    hooks: createDeclarationBoundaryHooks(config.hooks),
    plugins: [
      !(typeof declarations === "object" && declarations.emitDtsOnly) && config.minify === undefined
        ? createCompactModuleLabelsPlugin()
        : undefined,
      typeof declarations === "object" && declarations.emitDtsOnly
        ? undefined
        : createBashParserAssetsPlugin(),
      typeof declarations === "object" && declarations.emitDtsOnly
        ? undefined
        : createHighlightRuntimeChunkPlugin(),
      typeof declarations === "object" && declarations.emitDtsOnly
        ? undefined
        : createPublicSessionCardAssetsPlugin(),
      typeof declarations === "object" && declarations.emitDtsOnly
        ? undefined
        : createPublicSessionLocalesPlugin(),
      typeof declarations === "object" && declarations.emitDtsOnly
        ? undefined
        : createSqliteSchemaAssetsPlugin(),
      config.plugins,
    ],
    env,
    define: { WORKER_DEPLOY_BUILD: "false", ...config.define },
    outExtensions: () => ({ js: ".js", dts: ".d.ts" }),
    fixedExtension: false,
    sourcemap: OUTPUT_SOURCE_MAPS,
    inputOptions: (options) => buildInputOptions(options, build),
  };
}

function workerDeployBuildConfig(
  entry: Record<string, string>,
  split: OutputOptions["codeSplitting"] = false,
): UserConfig {
  const chunking = Object.hasOwn(entry, "worker/worker") ? createWorkerDeployChunking() : undefined;
  return {
    name: TSDOWN_UNIFIED_CONFIG_GROUP,
    entry,
    outDir: "dist",
    platform: "node",
    dts: false,
    env,
    define: {
      WORKER_DEPLOY_BUILD: "true",
      SEALED_RUNTIME_BUILD: "true",
      WORKER_DEPLOY_VERSION: JSON.stringify(workerDeployVersion),
    },
    alias: {
      // Template portrait review runs on the Gateway, not in the portable worker.
      "@resvg/resvg-js": WORKER_DEPLOY_OPTIONAL_NATIVE_MODULE_ID,
      bufferutil: WORKER_DEPLOY_OPTIONAL_NATIVE_MODULE_ID,
      "chromium-bidi/lib/cjs/bidiMapper/BidiMapper": WORKER_DEPLOY_OPTIONAL_NATIVE_MODULE_ID,
      "chromium-bidi/lib/cjs/cdp/CdpConnection": WORKER_DEPLOY_OPTIONAL_NATIVE_MODULE_ID,
      "electron/index.js": WORKER_DEPLOY_OPTIONAL_NATIVE_MODULE_ID,
      fsevents: WORKER_DEPLOY_OPTIONAL_NATIVE_MODULE_ID,
      kerberos: WORKER_DEPLOY_OPTIONAL_NATIVE_MODULE_ID,
      "utf-8-validate": WORKER_DEPLOY_OPTIONAL_NATIVE_MODULE_ID,
    },
    deps: {
      // Rolldown's Node target owns builtin resolution, independently of the build host.
      alwaysBundle: () => true,
      onlyBundle: false,
    },
    fixedExtension: false,
    minify: { codegen: true, compress: true, mangle: { keepNames: true } },
    outExtensions: () => ({ js: ".mjs", dts: ".d.ts" }),
    outputOptions: {
      codeSplitting: chunking?.codeSplitting ?? split,
      strictExecutionOrder: true,
      // SQLite chunks are verified as one sealed inventory, so a changed backend
      // need not rename every importer. Root runtime updater chunk names stay hashed.
      chunkFileNames: Object.hasOwn(entry, "worker/sqlite-store.worker")
        ? (chunk) => {
            const modules = chunk.moduleIds.map((id) => {
              const portable = id.replaceAll("\\", "/");
              const dependency = portable.indexOf("/node_modules/");
              return dependency >= 0
                ? portable.slice(dependency + 1)
                : path.relative(repoRoot, id).split(path.sep).join("/");
            });
            return `worker/worker-chunk-${createHash("sha256")
              .update(
                JSON.stringify(
                  modules.toSorted((left, right) => (left < right ? -1 : left > right ? 1 : 0)),
                ),
              )
              .digest("base64url")
              .slice(0, 22)}.mjs`;
          }
        : "worker/worker-chunk-[hash].mjs",
      assetFileNames: "worker/[name][extname]",
    },
    plugins: [
      createStateSchemaInlinePlugin(),
      createPublicSessionLocalesPlugin(),
      createSqliteSchemaAssetsPlugin(undefined, undefined, { workerChunks: true }),
      createWorkerDeployBuildPlugin(),
      ...(chunking ? [chunking.plugin] : []),
    ],
    shims: true,
    sourcemap: OUTPUT_SOURCE_MAPS,
    inputOptions: (options) => ({
      ...(buildInputOptions(options, { bundleAllDependencies: true }) ?? options),
      ...(chunking || split ? { preserveEntrySignatures: "allow-extension" as const } : {}),
    }),
  };
}

function workerHelperBuildConfig(
  entry: Record<string, string>,
  define?: UserConfig["define"],
): UserConfig {
  return {
    name: TSDOWN_UNIFIED_CONFIG_GROUP,
    entry,
    outDir: "dist",
    platform: "node",
    dts: false,
    env,
    define,
    deps: {
      alwaysBundle: () => true,
      onlyBundle: false,
    },
    fixedExtension: false,
    outExtensions: () => ({ js: ".mjs", dts: ".d.ts" }),
    outputOptions: { codeSplitting: false },
    shims: true,
    sourcemap: OUTPUT_SOURCE_MAPS,
    inputOptions: (options) => buildInputOptions(options, { bundleAllDependencies: true }),
  };
}

function nodeWorkspacePackageBuildConfig(packageDir: string, config: UserConfig = {}): UserConfig {
  return {
    ...config,
    dts: TSDOWN_PACKAGE_DECLARATIONS,
    hooks: createDeclarationBoundaryHooks(config.hooks),
    entry: config.entry ?? buildPackageDistEntriesFromExports(packageDir),
    env,
    name: config.name ?? TSDOWN_PACKAGE_CONFIG_GROUP,
    outDir: config.outDir ?? tsdownPackageOutputRoot(packageDir),
    sourcemap: OUTPUT_SOURCE_MAPS,
    inputOptions: (options) => buildInputOptions(options),
  };
}

const bundledPluginBuildInventory = createBundledPluginBuildInventory();
const bundledPluginBuildEntries = collectBundledPluginBuildEntries(bundledPluginBuildInventory);
const shouldBuildPrivateQaEntries = process.env.OPENCLAW_BUILD_PRIVATE_QA === "1";
const selectedPluginSdkEntrypoints = shouldBuildPrivateQaEntries
  ? [...pluginSdkEntrypoints, ...privateQaPluginSdkEntrypoints]
  : productionPluginSdkEntrypoints;

function buildBundledHookEntries(): Record<string, string> {
  const hooksRoot = path.join(process.cwd(), "src", "hooks", "bundled");
  const entries: Record<string, string> = {};

  if (!fs.existsSync(hooksRoot)) {
    return entries;
  }

  for (const dirent of fs.readdirSync(hooksRoot, { withFileTypes: true })) {
    if (!dirent.isDirectory()) {
      continue;
    }

    const hookName = dirent.name;
    const handlerPath = path.join(hooksRoot, hookName, "handler.ts");
    if (!fs.existsSync(handlerPath)) {
      continue;
    }

    entries[`bundled/${hookName}/handler`] = handlerPath;
  }

  return entries;
}

const bundledHookEntries = buildBundledHookEntries();
const bundledPluginRoot = (pluginId: string) => ["extensions", pluginId].join("/");
const bundledPluginFile = (pluginId: string, relativePath: string) =>
  `${bundledPluginRoot(pluginId)}/${relativePath}`;
function withExternalPackageSubpaths(options: { neverBundle: string[] }) {
  return {
    neverBundle: options.neverBundle.flatMap((dependency) => [
      dependency,
      new RegExp(`^${dependency.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}/`, "u"),
    ]),
  } satisfies NonNullable<UserConfig["deps"]>;
}

const rootDependencyOptions = withExternalPackageSubpaths({
  neverBundle: [
    "@anthropic-ai/vertex-sdk",
    "@discordjs/voice",
    "@larksuiteoapi/node-sdk",
    "@matrix-org/matrix-sdk-crypto-nodejs",
    "@openclaw/ai",
    // Native loaders resolve optional platform packages from their package scopes.
    "@openclaw/fs-safe",
    "@openclaw/proc-safe",
    "@slack/bolt",
    "@slack/web-api",
    "@vitest/expect",
    // LanceDB's serializer and plugin schemas must share Arrow's CJS type identity.
    "apache-arrow",
    "jimp",
    "matrix-js-sdk",
    "prism-media",
    // Extensions and external tool validation must share Format and Settings registries.
    "typebox",
    "typescript",
    "vitest",
    // Selected plugin distributions install platform optionals beside bundled JavaScript.
    ...bundledPluginBuildEntries.flatMap(({ packageJson }) =>
      isRecord(packageJson) && isRecord(packageJson.optionalDependencies)
        ? Object.keys(packageJson.optionalDependencies)
        : [],
    ),
  ],
});

function shouldNeverBundleDependency(id: string): boolean {
  return matchesExternalOption(rootDependencyOptions.neverBundle, id, undefined, false);
}

function shouldNeverBundleDeclarationDependency(id: string): boolean {
  // Keep dependency declarations beside their package modules.
  return (
    shouldNeverBundleDependency(id) ||
    ["zod", "kysely"].some((name) => id === name || id.startsWith(`${name}/`))
  );
}

function shouldAlwaysBundleDependency(id: string): boolean {
  return (
    // Ship the lazy QR renderer without installing its command-line tool and argument parser.
    id === "qrcode" ||
    id === "tar" ||
    id.startsWith("tar/") ||
    // Bundle each HTML decoder from its importer: core and the HTML parsers use different majors.
    id === "entities" ||
    id === "entities/decode" ||
    id === "openclaw/plugin-sdk/ssrf-runtime-internal" ||
    id === "@openclaw/normalization-core" ||
    id.startsWith("@openclaw/normalization-core/") ||
    id === "@openclaw/retry" ||
    id === "@openclaw/worker-runtime" ||
    id.startsWith("@openclaw/worker-runtime/") ||
    id === "@openclaw/media-core" ||
    id.startsWith("@openclaw/media-core/") ||
    [
      "@openclaw/acp-core",
      "@openclaw/session-url-contract",
      "@openclaw/workboard-contract",
    ].includes(id) ||
    id.startsWith("@openclaw/acp-core/") ||
    id === "zod" ||
    id.startsWith("zod/")
  );
}

// Single-file relays keep some external imports after their last binding is removed.
// These audited subpaths belong to packages that declare sideEffects: false.
const RELAY_UNUSED_IMPORT_RULES = [
  /^@openclaw\/fs-safe\/(?:advanced|durability|errors|output|root|secure-file|walk)$/u,
  /^@openclaw\/proc-safe\/(?:errors|identity|inspect|reaper)$/u,
].map((test) => ({ test, external: true, sideEffects: false }));

function listBundledPluginEntrySources(
  entries: Array<{
    id: string;
    sourceEntries: string[];
  }>,
): Record<string, string> {
  const sources: Record<string, string> = {};
  for (const { id, sourceEntries } of entries) {
    for (const entry of sourceEntries) {
      const normalizedEntry = entry.replace(/^\.\//u, "");
      const entryKey = bundledPluginFile(id, normalizedEntry.replace(/\.[^.]+$/u, ""));
      const source = normalizedEntry ? `extensions/${id}/${normalizedEntry}` : `extensions/${id}`;
      if (sources[entryKey] && sources[entryKey] !== source) {
        throw new Error(
          `Plugin build entries share output ${entryKey}: ${sources[entryKey]}, ${source}`,
        );
      }
      sources[entryKey] = source;
    }
  }
  return sources;
}

// The retry-after failover e2e (embedded-agent-runner.retry-after-failover)
// imports these built runtime entries so it exercises the compiled plugin
// runtime rather than transpiling every bundled plugin through Jiti per worker.
// They are runtime entrypoints and so fall outside the default declaration set;
// their declarations are emitted (see buildUnifiedDeclarationGroups) so the
// suite typechecks against real types instead of allowJs inference. This map is
// the single source of truth for both the build entries and the declaration set.
const E2E_TYPED_RUNTIME_ENTRIES = {
  "agents/embedded-agent-runner": "src/agents/embedded-agent-runner.ts",
  "agents/model-fallback-runner": "src/agents/model-fallback-runner.ts",
  "agents/admitted-run-context": "src/agents/admitted-run-context.ts",
  "state/openclaw-agent-db-disposal": "src/state/openclaw-agent-db-disposal.ts",
  // The suite publishes its config the way Gateway startup does before a run reads it.
  "config/runtime-snapshot": "src/config/runtime-snapshot.ts",
} as const;

const E2E_TYPED_RUNTIME_ENTRY_NAMES = new Set<string>(Object.keys(E2E_TYPED_RUNTIME_ENTRIES));

// The declaration sources these entries add to the unified declaration group,
// exported so the tsdown-config declaration-boundary test asserts against one
// source of truth.
export const E2E_TYPED_RUNTIME_DECLARATION_SOURCES: readonly string[] =
  Object.values(E2E_TYPED_RUNTIME_ENTRIES);

function buildCoreDistEntries(pluginIds: readonly string[]): Record<string, string> {
  return {
    index: "src/index.ts",
    entry: "src/entry.ts",
    "cli/profile-launcher": "src/cli/profile-launcher.ts",
    "runtime-artifacts": "src/runtime-artifacts.ts",
    "gateway-prewarm": "src/gateway/server-start.ts",
    "infra/package-lifecycle": "src/infra/package-lifecycle.ts",
    "commands/doctor-update-schema-guard": "src/commands/doctor-update-schema-guard.ts",
    // Preserve the cleanup binding imported after replacement by the 2026.11.11 updater.
    "commands/doctor-retained-runtime": "src/commands/doctor-retained-runtime.ts",
    "crabbox-wrapper": "scripts/crabbox-wrapper.mts",
    "crabbox-staging-writer-owner": "scripts/crabbox-staging-writer-owner.mts",
    "docker-healthcheck": "src/docker-healthcheck.ts",
    // Ensure this module is bundled as an entry so legacy CLI shims can resolve its exports.
    "cli/daemon-cli": "src/cli/daemon-cli.ts",
    // Keep recorded post-swap imports of this binding out of the shared updater graph.
    "cli/update-cli/node-runner": "src/cli/update-cli/node-runner.ts",
    // Preserve the staged finalization export imported by shipped updater chunks.
    "cli/update-cli/update-command-finalize": "src/cli/update-cli/update-command-finalize.ts",
    // Keep long-lived lazy runtime boundaries on stable filenames so rebuilt
    // dist/ trees do not strand already-running gateways on stale hashed chunks.
    "agents/agent-bundle-mcp-runtime": "src/agents/agent-bundle-mcp-runtime.ts",
    // Published builds lazily import these lifecycle facts from a hashed chunk; update
    // compatibility bridges need a current chunk that still exports them.
    "agents/provider-runtime-lifecycle": "src/agents/provider-runtime-lifecycle.ts",
    "agents/mcp-auth-profile.runtime": "src/agents/mcp-auth-profile.runtime.ts",
    "agents/auth-profiles.runtime": "src/agents/auth-profiles.runtime.ts",
    "agents/model-catalog.runtime": "src/agents/model-catalog.runtime.ts",
    // The catalog publish gate runs each release's own refresh from this file
    // (RELEASED_READER_ENTRIES in scripts/lib/catalog-compare-released-gate.mts).
    "model-catalog/remote-refresh": "src/model-catalog/remote-refresh.ts",
    "agents/models-config.runtime": "src/agents/models-config.runtime.ts",
    "agents/tool-images.runtime": "src/agents/tool-images.runtime.ts",
    "infra/device-identity": "src/infra/device-identity.ts",
    "process/supervisor/service-child-windows-task-launcher":
      "src/process/supervisor/service-child-windows-task-launcher.ts",
    // The retry-after failover e2e drives these internals directly. Stable entries
    // let that suite load the built runtime, so plugin artifacts resolve as built
    // instead of being transpiled from source by Jiti on every worker.
    ...E2E_TYPED_RUNTIME_ENTRIES,
    "config/sessions/session-transcript-reconcile":
      "src/config/sessions/session-transcript-reconcile.ts",
    ...createRootRuntimeProcessBuildEntries(pluginIds),
    ...rootRuntimeProcessDeclarationEntries,
    "acp/control-plane/manager": "src/acp/control-plane/manager.ts",
    "cli/gateway-lifecycle.runtime": "src/cli/gateway-cli/lifecycle.runtime.ts",
    "provider-dispatcher.runtime": "src/auto-reply/reply/provider-dispatcher.runtime.ts",
    "server-close.runtime": "src/gateway/server-close.runtime.ts",
    // The native hook relay loads its Gateway fallback from this stable path.
    "gateway/call": "src/gateway/call.ts",
    "gateway/plugin-channel-reload-targets": "src/gateway/plugin-channel-reload-targets.ts",
    "gateway/worker-environments/runtime": "src/gateway/worker-environments/runtime.ts",
    "plugins/hook-runner-global": "src/plugins/hook-runner-global.ts",
    "plugins/memory-state": "src/plugins/memory-state.ts",
    "plugins/synthetic-auth.runtime": "src/plugins/synthetic-auth.runtime.ts",
    "subagent-registry.runtime": "src/agents/subagents/registry/subagent-registry.runtime.ts",
    "link-understanding/apply.runtime": "src/link-understanding/apply.runtime.ts",
    "media-understanding/apply.runtime": "src/media-understanding/apply.runtime.ts",
    "commands/status.summary.runtime": "src/status/summary.runtime.ts",
    "infra/boundary-file-read": "src/infra/boundary-file-read.ts",
    "plugins/provider-discovery.runtime": "src/plugins/provider-discovery.runtime.ts",
    "plugins/provider-runtime.runtime": "src/plugins/provider-runtime.runtime.ts",
    "web-fetch/runtime": "src/web-fetch/runtime.ts",
    "plugins/public-surface-runtime": "src/plugins/public-surface-runtime.ts",
    "plugins/loader": "src/plugins/loader.ts",
    "plugins/sdk-alias": "src/plugins/sdk-alias.ts",
    "facade-activation-check.runtime": "src/plugin-sdk/facade-activation-check.runtime.ts",
    "legacy-config-binding-repair.runtime":
      "src/commands/doctor/shared/legacy-config-binding-repair.runtime.ts",
    "infra/warning-filter": "src/infra/warning-filter.ts",
    "telegram-ingress-worker.runtime": bundledPluginFile(
      "telegram",
      "src/telegram-ingress-worker.runtime.ts",
    ),
    "telegram/audit": bundledPluginFile("telegram", "src/audit.ts"),
    "telegram/token": bundledPluginFile("telegram", "src/token.ts"),
    "plugins/build-smoke-entry": "src/plugins/build-smoke-entry.ts",
    "plugins/runtime/index": "src/plugins/runtime/index.ts",
    "mcp/plugin-tools-serve": "src/mcp/plugin-tools-serve.ts",
    "mcp/openclaw-tools-serve": "src/mcp/openclaw-tools-serve.ts",
    "mcp/loopback-stdio-bridge": "src/mcp/loopback-stdio-bridge.ts",
  };
}

function buildDockerE2eHarnessEntries(): Record<string, string> {
  return {
    // Mounted Docker harnesses need stable package dist entries for asserted internal modules.
    "agents/agent-bundle-mcp-manager-api": "src/agents/agent-bundle-mcp-manager-api.ts",
    "agents/agent-bundle-mcp-materialize": "src/agents/agent-bundle-mcp-materialize.ts",
    "agents/agent-tool-definition-adapter": "src/agents/agent-tool-definition-adapter.ts",
    "agents/conversation-capability-profile": "src/agents/conversation-capability-profile.ts",
    "agents/embedded-agent-runner/effective-tool-policy":
      "src/agents/embedded-agent-runner/effective-tool-policy.ts",
    "agents/embedded-agent-runner/run/runtime-context-prompt":
      "src/agents/embedded-agent-runner/run/runtime-context-prompt.ts",
    "auto-reply/reply/commands-system-agent": "src/auto-reply/reply/commands-system-agent.ts",
    "cli/run-main": "src/cli/run-main.ts",
    "commands/onboard-guided": "src/commands/onboard-guided.ts",
    "config/config": "src/config/config.ts",
    "infra/gateway-scheduler": "src/infra/gateway-scheduler.ts",
    "infra/sqlite-audit-record-store": "src/infra/sqlite-audit-record-store.ts",
    "state/local-onboarding-state": "src/state/local-onboarding-state.ts",
    "system-agent/audit": "src/system-agent/audit.ts",
    "system-agent/system-agent": "src/system-agent/system-agent.ts",
    "system-agent/rescue-message": "src/system-agent/rescue-message.ts",
    "system-agent/setup-inference": "src/system-agent/setup-inference.ts",
    "gateway/protocol/index": "packages/gateway-protocol/src/index.ts",
    "infra/errors": "src/infra/errors.ts",
    "infra/ws": "src/infra/ws.ts",
    "plugin-sdk/provider-onboard": "src/plugin-sdk/provider-onboard.ts",
    "plugins/tool-metadata": "src/plugins/tool-metadata.ts",
    "normalization-core/string-coerce": "packages/normalization-core/src/string-coerce.ts",
  };
}

function buildAgentCoreDistEntries(): Record<string, string> {
  return {
    index: "packages/agent-core/src/index.ts",
    agent: "packages/agent-core/src/agent.ts",
    "agent-loop": "packages/agent-core/src/agent-loop.ts",
    llm: "packages/agent-core/src/llm.ts",
    "runtime-deps": "packages/agent-core/src/runtime-deps.ts",
    types: "packages/agent-core/src/types.ts",
    validation: "packages/agent-core/src/validation.ts",
    "harness/messages": "packages/agent-core/src/harness/messages.ts",
    "harness/env/kill-tree": "packages/agent-core/src/harness/env/kill-tree.ts",
    "harness/compaction": "packages/agent-core/src/harness/compaction/compaction.ts",
    "harness/branch-summarization":
      "packages/agent-core/src/harness/compaction/branch-summarization.ts",
    "harness/prompt-template-arguments":
      "packages/agent-core/src/harness/prompt-template-arguments.ts",
    "harness/utils/truncate": "packages/agent-core/src/harness/utils/truncate.ts",
  };
}

function buildLlmCoreDistEntries(): Record<string, string> {
  return {
    index: "packages/llm-core/src/index.ts",
    "model-contracts/anthropic": "packages/llm-core/src/model-contracts/anthropic.ts",
    types: "packages/llm-core/src/types.ts",
    "utils/diagnostics": "packages/llm-core/src/utils/diagnostics.ts",
    "utils/event-stream": "packages/llm-core/src/utils/event-stream.ts",
    validation: "packages/llm-core/src/validation.ts",
  };
}

function shouldExternalizeAgentCoreDependency(id: string): boolean {
  return (
    id === "@openclaw/ai" ||
    id.startsWith("@openclaw/ai/") ||
    id === "@openclaw/llm-core" ||
    id.startsWith("@openclaw/llm-core/") ||
    id === "ignore" ||
    id === "openclaw" ||
    id.startsWith("openclaw/") ||
    id === "typebox" ||
    id.startsWith("typebox/") ||
    id === "yaml" ||
    id.startsWith("yaml/")
  );
}

function shouldExternalizeGatewayProtocolDependency(id: string): boolean {
  return id === "typebox" || id.startsWith("typebox/");
}

function shouldExternalizeGatewayClientDependency(id: string): boolean {
  return ["ws", "@openclaw/gateway-protocol", "ipaddr.js"].some(
    (dependency) => id === dependency || id.startsWith(`${dependency}/`),
  );
}

function shouldExternalizeNetPolicyDependency(id: string): boolean {
  return id === "ipaddr.js" || id.startsWith("ipaddr.js/");
}

function shouldExternalizeLlmCoreDependency(id: string): boolean {
  return id === "typebox" || id.startsWith("typebox/");
}

function shouldExternalizeMarkdownCoreDependency(id: string): boolean {
  return (
    id === "markdown-it" || id.startsWith("markdown-it/") || id === "yaml" || id.startsWith("yaml/")
  );
}

function shouldExternalizeTerminalCoreDependency(id: string): boolean {
  return id === "@clack/prompts" || id.startsWith("@clack/prompts/") || id === "chalk";
}

const rootBundledPluginBuildEntries = collectSourceCheckoutPluginBuildEntries(
  bundledPluginBuildInventory,
).filter(({ isolated }) => !isolated);
const coreDistEntries = buildCoreDistEntries(rootBundledPluginBuildEntries.map(({ id }) => id));
const dockerE2eHarnessEntries = buildDockerE2eHarnessEntries();
const bundledInventoryEntries = rootBundledPluginBuildEntries.flatMap((plugin) => {
  const openclaw =
    isRecord(plugin.packageJson) && isRecord(plugin.packageJson.openclaw)
      ? plugin.packageJson.openclaw
      : undefined;
  const sourceEntries = plugin.sourceEntries.filter(
    (source) =>
      source === openclaw?.setupEntry ||
      plugin.catalogSourceEntries.includes(source) ||
      /^\.\/setup-api\.[cm]?[jt]s$/u.test(source),
  );
  if (!sourceEntries.length) {
    return [];
  }
  const entries = [{ id: plugin.id, sourceEntries }];
  const extensions = openclaw?.extensions;
  if (
    extensions !== undefined &&
    (!Array.isArray(extensions) || extensions.some((entry) => typeof entry !== "string"))
  ) {
    throw new Error(`Plugin ${plugin.id} extensions must be an array of strings`);
  }
  const runtime = listBundledPluginEntrySources([
    { id: plugin.id, sourceEntries: extensions?.length ? extensions : ["./index.ts"] },
  ]);
  const runtimeSources = new Set(Object.values(runtime).map((source) => fs.realpathSync(source)));
  for (const [name, source] of Object.entries(listBundledPluginEntrySources(entries))) {
    // One public artifact cannot carry both native runtime and reloadable inventory ownership.
    if (Object.hasOwn(runtime, name) || runtimeSources.has(fs.realpathSync(source))) {
      throw new Error(`Plugin ${plugin.id} inventory entry overlaps its runtime: ${source}`);
    }
  }
  return entries;
});
const bundledInventoryEntryNames = new Set(
  Object.keys(listBundledPluginEntrySources(bundledInventoryEntries)),
);

function buildUnifiedDistEntries(): Record<string, string> {
  return {
    ...coreDistEntries,
    ...dockerE2eHarnessEntries,
    // Private app protocol entry shares chunks with the SDK needed by node-host plugins.
    "mac-node-worker": "src/node-host/mac-worker-entry.ts",
    "mac-remote-credentials": "src/gateway/mac-remote-credentials.ts",
    ...Object.fromEntries(
      Object.entries(buildPackageDistEntriesFromExports("normalization-core")).map(
        ([entry, source]) => [`normalization-core/${entry}`, source],
      ),
    ),
    ...Object.fromEntries(
      Object.entries(buildPackageDistEntriesFromExports("retry")).map(([entry, source]) => [
        `retry/${entry}`,
        source,
      ]),
    ),
    ...Object.fromEntries(
      Object.entries(buildPackageDistEntriesFromExports("worker-runtime")).map(
        ([entry, source]) => [`worker-runtime/${entry}`, source],
      ),
    ),
    ...Object.fromEntries(
      Object.entries(buildPackageDistEntriesFromExports("media-core")).map(([entry, source]) => [
        `media-core/${entry}`,
        source,
      ]),
    ),
    ...Object.fromEntries(
      Object.entries(buildPackageDistEntriesFromExports("acp-core")).map(([entry, source]) => [
        `acp-core/${entry}`,
        source,
      ]),
    ),
    ...Object.fromEntries(
      Object.entries(buildPackageDistEntriesFromExports("terminal-core")).map(([entry, source]) => [
        `terminal-core/${entry}`,
        source,
      ]),
    ),
    // Private bundled Codex helper for app-server user MCP config projection.
    "plugin-sdk/codex-mcp-projection": "src/plugin-sdk/codex-mcp-projection.ts",
    // Private bundled Codex helper for app-server transcript mirroring.
    "plugin-sdk/codex-session-transcript-runtime":
      "src/plugin-sdk/codex-session-transcript-runtime.ts",
    ...Object.fromEntries(
      Object.entries(buildPluginSdkEntrySources(selectedPluginSdkEntrypoints)).map(
        ([entry, source]) => [`plugin-sdk/${entry}`, source],
      ),
    ),
    ...listBundledPluginEntrySources(rootBundledPluginBuildEntries),
    ...bundledHookEntries,
  };
}

function normalizeDeclarationEntrySource(source: string): string {
  const relativeSource = path.isAbsolute(source) ? path.relative(process.cwd(), source) : source;
  return relativeSource.replaceAll(path.sep, "/");
}

function buildUnifiedDeclarationGroups(
  entries: Record<string, string>,
): Array<{ name: string; sources: string[] }> {
  const publicPluginSdkEntryNames = new Set(
    publicPluginSdkEntrypoints.map((entry) => `plugin-sdk/${entry}`),
  );
  const pluginContracts = listBundledPluginEntrySources(
    rootBundledPluginBuildEntries.map((plugin) => ({
      id: plugin.id,
      sourceEntries: collectPluginDeclarationSourceEntries(
        plugin.packageJson,
        plugin.sourceEntries,
      ),
    })),
  );
  // Runtime entrypoints include workers, lazy loaders, and private implementation
  // sidecars. Only public library entrypoints, typed SDK, and plugin contracts own declarations.
  const sortedEntries = Object.entries(entries)
    .filter(([name]) =>
      name.startsWith("plugin-sdk/")
        ? shouldBuildPrivateQaEntries || publicPluginSdkEntryNames.has(name)
        : name === "index" ||
          name === "runtime-artifacts" ||
          E2E_TYPED_RUNTIME_ENTRY_NAMES.has(name) ||
          Object.hasOwn(pluginContracts, name),
    )
    .toSorted(([left], [right]) => left.localeCompare(right));
  // These entrypoints share most of their compiler inputs. Partitioning them
  // repeats whole-program checking and emission, even when bundles are small.
  const groups = [
    { name: TSDOWN_UNIFIED_DTS_CONFIG_GROUPS[0], entries: sortedEntries },
    {
      name: TSDOWN_PLUGIN_SDK_DTS_CONFIG_GROUPS[0],
      entries: sortedEntries.filter(([name]) => name.startsWith("plugin-sdk/")),
    },
  ];
  return groups.map(({ name, entries: declarationEntries }) => {
    return {
      name,
      // The compiler's TypeScript-only policy leaves JavaScript runtime assets
      // without declarations; they remain in the unified runtime entry graph.
      sources: declarationEntries
        .filter(([, source]) => /\.[cm]?tsx?$/u.test(source))
        .map(([, source]) => normalizeDeclarationEntrySource(source)),
    };
  });
}

const unifiedDistEntries = buildUnifiedDistEntries();
const unifiedDeps = {
  ...rootDependencyOptions,
  alwaysBundle: shouldAlwaysBundleDependency,
  // Keep dependency-owned types canonical across independently emitted declaration graphs.
  dts: { neverBundle: shouldNeverBundleDeclarationDependency },
};

// TypeScript supports this hidden flag before get-tsconfig's option type does.
const unifiedDeclarationCompilerOptions: NonNullable<DtsOptions["compilerOptions"]> & {
  stableTypeOrdering: true;
} = { stableTypeOrdering: true };

const configs: UserConfig[] = [
  nodeBuildConfig(
    {
      name: TSDOWN_PACKAGE_CONFIG_GROUP,
      entry: buildAgentCoreDistEntries(),
      outDir: tsdownPackageOutputRoot("agent-core"),
      deps: {
        neverBundle: shouldExternalizeAgentCoreDependency,
      },
    },
    TSDOWN_PACKAGE_DECLARATIONS,
  ),
  nodeWorkspacePackageBuildConfig("gateway-protocol", {
    deps: {
      neverBundle: shouldExternalizeGatewayProtocolDependency,
    },
  }),
  nodeWorkspacePackageBuildConfig("gateway-client", {
    deps: {
      neverBundle: shouldExternalizeGatewayClientDependency,
    },
  }),
  nodeWorkspacePackageBuildConfig("net-policy", {
    deps: {
      neverBundle: shouldExternalizeNetPolicyDependency,
    },
  }),
  nodeWorkspacePackageBuildConfig("media-generation-core"),
  nodeWorkspacePackageBuildConfig("media-understanding-common"),
  nodeWorkspacePackageBuildConfig("markdown-core", {
    deps: {
      neverBundle: shouldExternalizeMarkdownCoreDependency,
    },
  }),
  nodeWorkspacePackageBuildConfig("normalization-core"),
  nodeWorkspacePackageBuildConfig("retry"),
  nodeWorkspacePackageBuildConfig("worker-runtime"),
  nodeWorkspacePackageBuildConfig("sdk", {
    deps: withExternalPackageSubpaths({
      neverBundle: [
        "@openclaw/gateway-client",
        "@openclaw/gateway-protocol",
        "@openclaw/normalization-core",
      ],
    }),
  }),
  nodeWorkspacePackageBuildConfig("media-core"),
  nodeWorkspacePackageBuildConfig("acp-core", {
    entry: {
      ...buildPackageDistEntriesFromExports("acp-core"),
      // Preserve the standalone package build's non-exported redactor artifact.
      "error-format": "packages/acp-core/src/error-format.ts",
    },
  }),
  nodeWorkspacePackageBuildConfig("terminal-core", {
    deps: {
      neverBundle: shouldExternalizeTerminalCoreDependency,
    },
  }),
  nodeWorkspacePackageBuildConfig("llm-core", {
    entry: buildLlmCoreDistEntries(),
    deps: {
      neverBundle: shouldExternalizeLlmCoreDependency,
    },
  }),
  nodeWorkspacePackageBuildConfig("model-catalog-core"),
  nodeBuildConfig(
    {
      name: TSDOWN_UNIFIED_CONFIG_GROUP,
      // Build core entrypoints, plugin-sdk subpaths, bundled plugin entrypoints,
      // and bundled hooks in one graph so runtime singletons are emitted once.
      entry: Object.fromEntries(
        Object.entries(sharedRuntimeProcessBuildEntries(unifiedDistEntries)).filter(
          ([name]) => !bundledInventoryEntryNames.has(name),
        ),
      ),
      deps: {
        ...unifiedDeps,
        alwaysBundle: (id) =>
          shouldAlwaysBundleDependency(id) || shouldBundleRuntimeSqliteDependency(id),
      },
      outputOptions: { chunkFileNames: sharedRuntimeChunkFileNames },
      plugins: [
        createStateSchemaInlinePlugin(),
        createGatewayRunChunkMetadataPlugin(),
        createRuntimeDependencyOwnershipBuildPlugin(),
      ],
    },
    false,
  ),
  nodeBuildConfig(
    {
      name: TSDOWN_UNIFIED_CONFIG_GROUP,
      // One-shot relays must not load shared Gateway/SDK chunks just to read a locator.
      // The lazy Gateway fallback uses the shared graph's copy instead of packaging another.
      entry: { "native-hook-relay/entry": "src/cli/native-hook-relay-entry.ts" },
      deps: unifiedDeps,
      outputOptions: { chunkFileNames: "native-hook-relay/[name]-[hash].mjs" },
      plugins: [
        createStateSchemaInlinePlugin(),
        {
          name: "openclaw:relay-shared-gateway-call",
          resolveId: {
            order: "pre",
            handler(id, importer) {
              return id === "../gateway/call.js" &&
                importer?.replaceAll("\\", "/").endsWith("/src/cli/native-hook-relay-cli.ts")
                ? { id, external: true }
                : null;
            },
          },
        },
      ],
    },
    false,
  ),
  ...bundledInventoryEntries.map((plugin) => {
    const entry = listBundledPluginEntrySources([plugin]);
    const privateChunks = `${bundledPluginRoot(plugin.id)}/.setup/[name]-[hash].mjs`;
    return nodeBuildConfig(
      {
        name: TSDOWN_UNIFIED_CONFIG_GROUP,
        // Inventory generations own their lazy chunks; host SDK singletons stay native.
        // A release under releases/<id>/openclaw has no node_modules/openclaw above it,
        // so the SDK it ships is imported by path.
        entry,
        plugins: [
          createPluginInventoryModuleRefsPlugin(bundledPluginRoot(plugin.id)),
          {
            name: "openclaw:inventory-sdk-paths",
            renderChunk(code, chunk) {
              let output = code;
              for (const statement of this.parse(code).body.toReversed()) {
                if (
                  statement.type !== "ImportDeclaration" &&
                  statement.type !== "ExportNamedDeclaration" &&
                  statement.type !== "ExportAllDeclaration"
                ) {
                  continue;
                }
                const source = statement.source;
                const sdk = /^openclaw\/(plugin-sdk\/.+)$/u.exec(source?.value ?? "")?.[1];
                if (source && sdk) {
                  const target = path.posix.relative(path.posix.dirname(chunk.fileName), sdk);
                  output = `${output.slice(0, source.start)}"${target}.js"${output.slice(source.end)}`;
                }
              }
              return output === code ? null : { code: output, map: null };
            },
          },
        ],
        deps: {
          ...unifiedDeps,
          neverBundle: [...rootDependencyOptions.neverBundle, /^openclaw(?:\/|$)/u],
          alwaysBundle: (id) => !/^openclaw(?:\/|$)/u.test(id) && shouldAlwaysBundleDependency(id),
        },
        outputOptions: {
          entryFileNames: (chunk) =>
            Object.hasOwn(entry, chunk.name) ? "[name].js" : privateChunks,
          chunkFileNames: privateChunks,
          assetFileNames: `${bundledPluginRoot(plugin.id)}/.setup/[name]-[hash][extname]`,
        },
      },
      false,
    );
  }),
  ...standaloneRuntimeProcessBuildGroups(
    Object.fromEntries(
      Object.entries(standaloneRuntimeProcessBuildEntries).filter(([name]) =>
        Object.hasOwn(unifiedDistEntries, name),
      ),
    ),
  ).map((entry) => {
    const firstEntry = Object.keys(entry)[0]!;
    const minify = getStandaloneRuntimeProcessMinify(firstEntry);
    const bundledDependencies = getStandaloneRuntimeProcessBundledDependencies(Object.keys(entry));
    const bundleFsSafe = bundledDependencies.includes("@openclaw/fs-safe");
    const isFsSafe = (id: string) =>
      id === "@openclaw/fs-safe" || id.startsWith("@openclaw/fs-safe/");
    return nodeBuildConfig(
      {
        name: TSDOWN_UNIFIED_CONFIG_GROUP,
        entry,
        // Attached modules retain ordinary runtime codegen and module ownership labels.
        ...(minify ? { minify } : {}),
        deps: {
          ...unifiedDeps,
          neverBundle: bundleFsSafe
            ? (id) => shouldNeverBundleDependency(id) && !isFsSafe(id)
            : unifiedDeps.neverBundle,
          alwaysBundle: (id) =>
            shouldAlwaysBundleDependency(id) ||
            shouldBundleRuntimeSqliteDependency(id) ||
            bundledDependencies.some(
              (packageName) => id === packageName || id.startsWith(`${packageName}/`),
            ),
        },
        outputOptions: getStandaloneRuntimeProcessOutputOptions(firstEntry),
        ...(Object.keys(entry).length === 1 &&
        [
          "process/supervisor/service-child-relay",
          "agents/harness/native-hook-relay-client.worker",
        ].includes(firstEntry)
          ? { treeshake: { moduleSideEffects: RELAY_UNUSED_IMPORT_RULES } }
          : {}),
        plugins: [
          createStateSchemaInlinePlugin(),
          ...(bundleFsSafe ? [createPackageRuntimeUrlBuildPlugin("@openclaw/fs-safe")] : []),
        ],
      },
      false,
      { bundleFsSafe },
    );
  }),
  nodeBuildConfig(
    {
      name: TSDOWN_UNIFIED_CONFIG_GROUP,
      entry: { "node-host-launcher-bootstrap": "src/node-host/launcher-bootstrap.ts" },
      deps: unifiedDeps,
      outputOptions: { codeSplitting: false },
    },
    false,
  ),
  ...(sharedWorkerDeployEntries.length > 0
    ? [
        workerDeployBuildConfig(
          Object.fromEntries(
            sharedWorkerDeployEntries.map(([name, entry]) => ["worker/" + name, entry.source]),
          ),
          true,
        ),
      ]
    : []),
  ...workerDeployEntries
    .filter(([name, entry]) => name !== "sqlite-store.worker" && entry.split !== "shared")
    .map(([name, entry]) =>
      workerDeployBuildConfig(
        {
          ["worker/" + name]: entry.source,
          ...(name === "worker"
            ? {
                "worker/sqlite-store.worker":
                  runtimeProcessDeployManifest["sqlite-store.worker"].source,
                ...Object.fromEntries(
                  Object.entries(runtimeProcessWorkerDependencies).map(([key, source]) => [
                    "worker/" + key,
                    // Bare node_modules paths can resolve against an enclosing checkout.
                    path.resolve(repoRoot, source),
                  ]),
                ),
              }
            : {}),
        },
        name === "openclaw-state-read.worker"
          ? {
              // Keep lazy owners separate without capturing their shared dependencies.
              groups: [
                {
                  name: "state-read-handlers",
                  test: /(?:^|[\\/])src[\\/]state[\\/]openclaw-state-read-handlers\.ts$/u,
                  includeDependenciesRecursively: false,
                },
                {
                  name: "state-read-subagent-store",
                  test: /(?:^|[\\/])src[\\/]agents[\\/]subagents[\\/]registry[\\/]subagent-registry\.store\.worker\.ts$/u,
                  includeDependenciesRecursively: false,
                },
                {
                  name: "state-read-subagent-restore",
                  test: /(?:^|[\\/])src[\\/]agents[\\/]subagents[\\/]registry[\\/]subagent-registry\.store\.restore\.worker\.ts$/u,
                  includeDependenciesRecursively: false,
                },
                {
                  name: "state-read-transcript-export",
                  test: /(?:^|[\\/])src[\\/]transcripts[\\/]store-export\.worker\.ts$/u,
                  includeDependenciesRecursively: false,
                },
              ],
            }
          : entry.split === true,
      ),
    ),
  ...createManagedHandoffBuildConfigs().map((config) =>
    Object.assign(config, { name: TSDOWN_UNIFIED_CONFIG_GROUP, env }),
  ),
  ...["config-doctor", "state-retention"].flatMap((surface) => {
    const entries = collectRetainedDoctorBuildEntries({ ...bundledPluginBuildInventory, surface });
    // Pre-activation retention checks only inspect retired sources. Build each on its
    // own so unused dynamic cycles from the migration SDK don't become chunk roots.
    const retention = surface === "state-retention";
    const groups = retention
      ? Object.entries(entries).map(([name, source]) => ({ [name]: source }))
      : [entries];
    return groups.map((entry) =>
      nodeBuildConfig(
        {
          name: TSDOWN_UNIFIED_CONFIG_GROUP,
          // Config repairs still share their own graph, never the public plugin SDK graph.
          entry,
          outDir: `dist/${surface}`,
          deps: unifiedDeps,
          ...(!retention && {
            treeshake: {
              moduleSideEffects: [
                {
                  test: /[\\/]src[\\/]plugin-sdk[\\/]doctor-migration-plan-adapter\.ts$/u,
                  sideEffects: false,
                },
              ],
            },
          }),
          ...(retention && { outputOptions: { codeSplitting: false } }),
          plugins: [
            {
              name: "openclaw:retained-doctor-chunks",
              generateBundle(_options, bundle) {
                const chunks = Object.values(bundle).filter((file) => file.type === "chunk");
                const live = new Set(
                  chunks
                    .filter(
                      (chunk) =>
                        chunk.isEntry ||
                        (retention && (chunk.isDynamicEntry || chunk.facadeModuleId)),
                    )
                    .map((chunk) => chunk.fileName),
                );
                for (const name of live) {
                  const chunk = bundle[name];
                  if (chunk?.type === "chunk") {
                    for (const dep of [...chunk.imports, ...chunk.dynamicImports]) {
                      live.add(dep);
                    }
                  }
                }
                for (const chunk of chunks) {
                  if (!live.has(chunk.fileName)) {
                    delete bundle[chunk.fileName];
                    if (chunk.sourcemapFileName) {
                      delete bundle[chunk.sourcemapFileName];
                    }
                  }
                }
                // Schema catalogs are emitted while transforming, before their readers are dropped.
                const code = chunks.filter((chunk) => live.has(chunk.fileName)).map((c) => c.code);
                for (const name of Object.keys(bundle)) {
                  if (
                    name.startsWith("assets/sqlite-schema/") &&
                    !code.some((source) => source.includes(path.posix.basename(name)))
                  ) {
                    delete bundle[name];
                  }
                }
              },
            } satisfies TsdownPlugin,
          ],
        },
        false,
      ),
    );
  }),
  ...Object.entries(runtimeProcessHelperManifest).map(([name, entry]) => {
    const helperConfig = workerHelperBuildConfig(
      { ["worker/" + name]: entry.source },
      entry.sealed ? { WORKER_DEPLOY_BUILD: "true", SEALED_RUNTIME_BUILD: "true" } : undefined,
    );
    if (name === "github-exec-launcher") {
      // Credential reads need fs-safe's relocated metadata/helper, but no runtime state schemas.
      helperConfig.plugins = [
        createFsSafeWindowsHelperAssetPlugin(
          process.cwd(),
          `worker/${WORKER_BUNDLE_WINDOWS_SECURITY_HELPER_PATH}`,
        ),
      ];
    }
    return helperConfig;
  }),
  // The build wrapper must select exactly one of the full and SDK-only declaration groups.
  ...(TSDOWN_DECLARATIONS
    ? buildUnifiedDeclarationGroups(unifiedDistEntries).map(({ name, sources }) =>
        nodeBuildConfig(
          {
            name,
            entry: unifiedDistEntries,
            deps: unifiedDeps,
            hooks: { "build:done": createDeclarationInputCapture(name) },
          },
          {
            emitDtsOnly: true,
            entry: sources,
            compilerOptions: unifiedDeclarationCompilerOptions,
          },
        ),
      )
    : []),
];

for (const config of configs) {
  if (typeof config.dts === "object" && config.dts.emitDtsOnly) {
    continue;
  }
  config.plugins = [
    config.plugins,
    createEmptyRuntimeChunksPlugin(),
    createStandaloneSourceModuleUrlPlugin({ rootDir: repoRoot }),
  ]
    .flat()
    .filter(Boolean);
}

export default cacheTsdownRuntimeConfigs(configs);
