import { activeSessions } from "./capture-startup.js";

export async function clearTranscriptCapturesForTest(): Promise<void> {
  await Promise.all(
    [...activeSessions.values()].map(async (entry) => {
      await entry.summaryUpdates?.stop();
      await entry.releaseProvider();
    }),
  );
  activeSessions.clear();
}
