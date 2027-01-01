import { withCurrentProjectionSnapshot } from "../config/sessions/session-accessor.sqlite-active-projection.js";
import { readRestoredSessionTranscript } from "../config/sessions/session-cold-storage-read.js";
import { createSessionTranscriptReader } from "./session-transcript-read-kernel.js";
import {
  resolveTranscriptReadTarget,
  toTranscriptReadScope,
} from "./session-transcript-read-target.js";

export const { visitSessionMessagesAsync, readSessionMessagesPageWithStatsAsync } =
  createSessionTranscriptReader({
    resolveTarget: resolveTranscriptReadTarget,
    readSnapshot: async (target, read, options) => {
      const scope = toTranscriptReadScope(target);
      return readRestoredSessionTranscript(
        scope,
        () => withCurrentProjectionSnapshot(scope, read, options),
        options,
      );
    },
  });
