export const toolingTsEntrypoints = {
  codeModeModelMatrix: {
    currentModuleUrl: import.meta.url,
    sourceWorkerName: "../../scripts/code-mode-model-matrix",
    distWorkerPath: "legacy-finalizer/scripts/code-mode-model-matrix.js",
  },
  sqliteReliabilityWriter: {
    currentModuleUrl: import.meta.url,
    sourceWorkerName: "../../scripts/lib/sqlite-reliability-writer",
    distWorkerPath: "legacy-finalizer/scripts/lib/sqlite-reliability-writer.js",
  },
  pluginPretagPackCheck: {
    currentModuleUrl: import.meta.url,
    sourceWorkerName: "../../scripts/plugin-release-pretag-pack-check",
    distWorkerPath: "legacy-finalizer/scripts/plugin-release-pretag-pack-check.js",
  },
  crossOsProcess: {
    currentModuleUrl: import.meta.url,
    sourceWorkerName: "../../scripts/lib/cross-os-release-checks/process",
    distWorkerPath: "legacy-finalizer/scripts/lib/cross-os-release-checks/process.js",
  },
  sparkleBuild: {
    currentModuleUrl: import.meta.url,
    sourceWorkerName: "../../scripts/sparkle-build",
    distWorkerPath: "legacy-finalizer/scripts/sparkle-build.js",
  },
  prepack: {
    currentModuleUrl: import.meta.url,
    sourceWorkerName: "../../scripts/openclaw-prepack",
    distWorkerPath: "legacy-finalizer/scripts/openclaw-prepack.js",
  },
  benchCli: {
    currentModuleUrl: import.meta.url,
    sourceWorkerName: "../../scripts/bench-cli-startup",
    distWorkerPath: "legacy-finalizer/scripts/bench-cli-startup.js",
  },
  processWait: {
    currentModuleUrl: import.meta.url,
    sourceWorkerName: "../helpers/process-wait",
    distWorkerPath: "legacy-finalizer/test/helpers/process-wait.js",
  },
} as const;
