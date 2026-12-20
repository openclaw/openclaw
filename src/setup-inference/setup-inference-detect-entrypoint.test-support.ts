export const setupInferenceDetectionEntrypoint = {
  currentModuleUrl: import.meta.url,
  sourceWorkerName: "setup-inference-detect",
  distWorkerPath: "legacy-finalizer/src/setup-inference/setup-inference-detect.js",
} as const;
