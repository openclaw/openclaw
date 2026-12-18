import { fileURLToPath } from "node:url";
import { runtimeProcessEntrypoints } from "../../src/infra/runtime-process-entrypoints.ts";
import {
  pluginRuntimeProcessManifest,
  runtimeProcessScriptEntrypoints,
} from "../../src/infra/runtime-process-manifest.ts";
import { groupBy } from "./group-by.mts";
import { managedMemoryEntrypoint } from "./managed-memory-entrypoint.mts";
import { managedWindowsJobEntrypoint } from "./managed-windows-job-entrypoint.mts";

export function createRuntimeProcessBuildEntries(
  entries: readonly {
    currentModuleUrl: string;
    sourceWorkerName: string;
    distWorkerPath: string;
    sourceExtension?: ".ts" | ".mts" | ".mjs";
  }[],
) {
  return Object.fromEntries(
    entries.map((entry) => [
      entry.distWorkerPath.replace(/\.js$/u, ""),
      fileURLToPath(
        new URL(
          `./${entry.sourceWorkerName}${entry.sourceExtension ?? ".ts"}`,
          entry.currentModuleUrl,
        ),
      ),
    ]),
  );
}

export const runtimeProcessCoreEntrypoints = [
  ...Object.values(runtimeProcessEntrypoints).filter((entry) =>
    entry.distWorkerPath.endsWith(".js"),
  ),
  managedWindowsJobEntrypoint,
  managedMemoryEntrypoint,
];

const taskWorkerBuildEntries = createRuntimeProcessBuildEntries([
  runtimeProcessEntrypoints.attachmentProcessor,
  runtimeProcessEntrypoints.widgetScriptSyntax,
  runtimeProcessEntrypoints.codeModeNode,
  runtimeProcessEntrypoints.imageProcessor,
  runtimeProcessEntrypoints.identityFile,
  runtimeProcessEntrypoints.localAgentAvatar,
  runtimeProcessEntrypoints.execRealpath,
  runtimeProcessEntrypoints.secretFileRead,
  runtimeProcessEntrypoints.fileLog,
  runtimeProcessEntrypoints.controlUiFile,
  runtimeProcessEntrypoints.publicSessionCard,
  runtimeProcessEntrypoints.cronStreamMatcher,
  runtimeProcessEntrypoints.fileToolPlanning,
]);

const storageWorkerBuildEntries = createRuntimeProcessBuildEntries([
  runtimeProcessEntrypoints.cronReadOnly,
  runtimeProcessEntrypoints.sessionTranscriptReconcile,
]);

const bundledFileWorkerBuildEntries = createRuntimeProcessBuildEntries([
  runtimeProcessEntrypoints.sessionDiskBudget,
  runtimeProcessEntrypoints.fsSafeCopy,
]);

const privateChunkRuntimeProcessEntrypoints = [
  runtimeProcessEntrypoints.stateLeaseHeartbeat,
  runtimeProcessEntrypoints.pluginModelCatalogRead,
  runtimeProcessEntrypoints.serviceChildGroupAnchor,
  runtimeProcessEntrypoints.gitOperations,
  runtimeProcessEntrypoints.spawnBroker,
  {
    ...pluginRuntimeProcessManifest.codexCatalogPage,
    currentModuleUrl: new URL(
      `../../${pluginRuntimeProcessManifest.codexCatalogPage.ownerSource}`,
      import.meta.url,
    ).href,
  },
];

const individualRuntimeProcessBuildEntries = createRuntimeProcessBuildEntries([
  managedMemoryEntrypoint,
  ...Object.values(runtimeProcessScriptEntrypoints).flatMap((entry) =>
    "runtimeEntrypoint" in entry ? [runtimeProcessEntrypoints[entry.runtimeEntrypoint]] : [],
  ),
  runtimeProcessEntrypoints.pluginGenerationPreparation,
  runtimeProcessEntrypoints.sqliteReadOnly,
  runtimeProcessEntrypoints.sqliteSourceRevision,
  ...privateChunkRuntimeProcessEntrypoints,
  runtimeProcessEntrypoints.shellSnapshotEnvironment,
  runtimeProcessEntrypoints.nativeHookRelayClient,
  runtimeProcessEntrypoints.gatewayStateOwnerHeartbeat,
  runtimeProcessEntrypoints.serviceChildRelay,
]);

const sharedWorkerHostBuildEntries = createRuntimeProcessBuildEntries([
  runtimeProcessEntrypoints.sharedWorkerHost,
  runtimeProcessEntrypoints.stateRead,
  runtimeProcessEntrypoints.sessionTranscript,
]);

const brokerNativeResourceBuildEntries = createRuntimeProcessBuildEntries([
  runtimeProcessEntrypoints.containerEnvFileResource,
  runtimeProcessEntrypoints.pluginCaptureNativeResource,
  runtimeProcessEntrypoints.sqliteReadOnlyNativeResource,
]);

export const standaloneRuntimeProcessBuildEntries = {
  ...individualRuntimeProcessBuildEntries,
  ...taskWorkerBuildEntries,
  ...storageWorkerBuildEntries,
  ...bundledFileWorkerBuildEntries,
  ...sharedWorkerHostBuildEntries,
  ...brokerNativeResourceBuildEntries,
};

const sharedBuildGroups = [
  {
    entries: taskWorkerBuildEntries,
    chunkFileNames: "standalone-workers/[name]-[hash].mjs",
  },
  {
    entries: storageWorkerBuildEntries,
    chunkFileNames: "standalone-storage/[name]-[hash].mjs",
  },
  {
    entries: bundledFileWorkerBuildEntries,
    chunkFileNames: "standalone-files/[name]-[hash].mjs",
  },
  {
    entries: sharedWorkerHostBuildEntries,
    chunkFileNames: "infra/shared-worker-host-[name]-[hash].mjs",
  },
  {
    entries: brokerNativeResourceBuildEntries,
    chunkFileNames: "native-resource-private/[name]-[hash].mjs",
  },
];

export function getStandaloneRuntimeProcessBundledDependencies(names: readonly string[]) {
  const bundleWorkerHelpers = names.some((name) =>
    [
      "config/sessions/disk-budget.worker",
      "infra/fs-safe-copy.worker",
      "infra/sqlite-readonly-location.worker",
      "plugins/plugin-generation-preparation.worker",
      "process/supervisor/service-child-group-anchor",
      "state/openclaw-state-read.worker",
      "infra/shared-worker-host.worker",
    ].includes(name),
  );
  const bundleFsSafe =
    bundleWorkerHelpers ||
    names.some(
      (name) =>
        Object.hasOwn(brokerNativeResourceBuildEntries, name) ||
        name === "state/openclaw-state-lease-heartbeat.worker",
    );
  return [
    ...(names.includes("gateway/control-ui-file.worker") ? ["libdeflate"] : []),
    ...(bundleFsSafe ? ["@openclaw/fs-safe"] : []),
    ...(bundleWorkerHelpers ? ["semver", "tslog"] : []),
  ];
}

export function getSharedRuntimeProcessMinify() {
  return { codegen: true, compress: false, mangle: { toplevel: false, keepNames: true } };
}

export function getStandaloneRuntimeProcessMinify(name: string) {
  return Object.hasOwn(brokerNativeResourceBuildEntries, name)
    ? undefined
    : { codegen: true, compress: true, mangle: { keepNames: true } };
}

function sharedBuildGroup(name: string) {
  return sharedBuildGroups.find(({ entries }) => Object.hasOwn(entries, name));
}

export function getStandaloneRuntimeProcessOutputOptions(name: string) {
  if (
    privateChunkRuntimeProcessEntrypoints.some(
      (entry) => entry.distWorkerPath.replace(/\.js$/u, "") === name,
    )
  ) {
    return { codeSplitting: true, chunkFileNames: `${name}-[name]-[hash].mjs` };
  }
  const pluginPreparationEntry =
    runtimeProcessEntrypoints.pluginGenerationPreparation.distWorkerPath.replace(/\.js$/u, "");
  const sqliteReadEntry = runtimeProcessEntrypoints.sqliteReadOnly.distWorkerPath.replace(
    /\.js$/u,
    "",
  );
  if (name === pluginPreparationEntry) {
    return { codeSplitting: true, chunkFileNames: "plugins/plugin-preparation-[name]-[hash].mjs" };
  }
  if (name === sqliteReadEntry) {
    return { codeSplitting: true, chunkFileNames: "infra/sqlite-readonly-[name]-[hash].mjs" };
  }
  const shared = sharedBuildGroup(name);
  if (shared) {
    return { codeSplitting: true, chunkFileNames: shared.chunkFileNames };
  }
  return { codeSplitting: false };
}

export function standaloneRuntimeProcessBuildGroups(entries: Record<string, string>) {
  const standalone = Object.entries(entries).filter(([name]) =>
    Object.hasOwn(standaloneRuntimeProcessBuildEntries, name),
  );
  return Array.from(
    groupBy(standalone, ([name]) => sharedBuildGroup(name) ?? name).values(),
    (group) => Object.fromEntries(group),
  );
}

export function shouldBundleRuntimeSqliteDependency(id: string): boolean {
  return id === "kysely" || id.startsWith("kysely/");
}

export const sharedRuntimeChunkFileNames = "[name]-[hash].mjs";

export function sharedRuntimeProcessBuildEntries(entries: Record<string, string>) {
  return Object.fromEntries(
    Object.entries(entries).filter(
      ([name]) => !Object.hasOwn(standaloneRuntimeProcessBuildEntries, name),
    ),
  );
}
