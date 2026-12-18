import { createTempDirTracker } from "../../test/helpers/temp-dir.js";

export function createTrackedTempDirs() {
  const tracker = createTempDirTracker();
  return {
    async make(prefix: string): Promise<string> {
      return tracker.make(prefix);
    },
    async cleanup(): Promise<void> {
      tracker.cleanup();
    },
  };
}
