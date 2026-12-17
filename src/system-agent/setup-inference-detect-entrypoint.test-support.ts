export const setupInferenceDetectionEntrypoint = {
  currentModuleUrl: import.meta.url,
  sourceWorkerName: "setup-inference-detect",
  distWorkerPath: "legacy-finalizer/src/system-agent/setup-inference-detect.js",
} as const;
