export const workspaceProcessTestEntrypoints = {
  rsyncReceiver: {
    currentModuleUrl: import.meta.url,
    sourceWorkerName: "../../worker/workspace-rsync-receiver",
    distWorkerPath: "worker/workspace-rsync-receiver.js",
  },
  manifestWorker: {
    currentModuleUrl: import.meta.url,
    sourceWorkerName: "workspace-manifest-worker",
    distWorkerPath: "gateway/worker-environments/workspace-manifest-worker.js",
  },
  hashMemo: {
    currentModuleUrl: import.meta.url,
    sourceWorkerName: "workspace-hash-memo",
    distWorkerPath: "gateway/worker-environments/workspace-hash-memo.js",
  },
  inventoryLimits: {
    currentModuleUrl: import.meta.url,
    sourceWorkerName: "workspace-inventory-limits",
    distWorkerPath: "gateway/worker-environments/workspace-inventory-limits.js",
  },
  resultStaging: {
    currentModuleUrl: import.meta.url,
    sourceWorkerName: "workspace-result-staging",
    distWorkerPath: "gateway/worker-environments/workspace-result-staging.js",
  },
  nodeWorkspace: {
    currentModuleUrl: import.meta.url,
    sourceWorkerName: "../../node-host/node-worker-workspace",
    distWorkerPath: "node-host/node-worker-workspace.js",
  },
  ownedStdio: {
    currentModuleUrl: import.meta.url,
    sourceWorkerName: "../../process/owned-stdio",
    distWorkerPath: "process/owned-stdio.js",
  },
  bundleInstaller: {
    currentModuleUrl: import.meta.url,
    sourceWorkerName: "../../node-host/node-worker-bundle-installer",
    distWorkerPath: "node-host/node-worker-bundle-installer.js",
  },
  serviceInspection: {
    currentModuleUrl: import.meta.url,
    sourceWorkerName: "../../cli/run-main-service-installation",
    distWorkerPath: "cli/run-main-service-installation.js",
  },
} as const;
