const currentModuleUrl = import.meta.url;

export const acpxGeminiFallbackEntrypoints = {
  host: {
    currentModuleUrl,
    sourceWorkerName: "acpx-gemini-fallback-host.test-support",
    distWorkerPath: "agents/command/acpx-gemini-fallback-host.test-support.js",
  },
  pluginRuntime: {
    currentModuleUrl,
    sourceWorkerName: "../../plugins/runtime/index",
    distWorkerPath: "plugins/runtime/index.js",
  },
  acpx: {
    currentModuleUrl,
    sourceWorkerName: "../../../extensions/acpx/index",
    distWorkerPath: "extensions/acpx/index.js",
  },
  google: {
    currentModuleUrl,
    sourceWorkerName: "../../../extensions/google/index",
    distWorkerPath: "extensions/google/index.js",
  },
} as const;
