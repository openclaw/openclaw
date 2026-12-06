// Compile the runtime root before the retention child's bounded heap measurement.
const currentModuleUrl = import.meta.url;

export const sessionTitleRetentionEntrypoints = {
  titleReader: {
    currentModuleUrl,
    sourceWorkerName: "session-transcript-title-reader.worker",
    distWorkerPath: "gateway/session-transcript-title-reader.worker.js",
  },
} as const;
