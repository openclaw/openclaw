import { resolveGlobalSingleton } from "../../shared/global-singleton.js";

const MIGRATION_GUIDE = "https://docs.openclaw.ai/plugins/sdk-migration/sqlite-async";

/** Shared by the host and SDK graphs so plugins can recognize the refusal. */
export const SharedTranscriptSyncAccessError = resolveGlobalSingleton(
  Symbol.for("openclaw.sharedTranscriptSyncAccessError"),
  () =>
    class SharedTranscriptAccessError extends Error {
      readonly code = "SHARED_TRANSCRIPT_SYNC_ACCESS";

      constructor(method?: string, replacement?: string) {
        super(
          method && replacement
            ? `${method} cannot access a chat that uses V2 transcript storage. Await ${replacement} instead. See ${MIGRATION_GUIDE}`
            : `A chat that uses V2 transcript storage cannot be read or changed synchronously in the Gateway. Use the async session APIs. See ${MIGRATION_GUIDE}`,
        );
        this.name = "SharedTranscriptSyncAccessError";
      }
    },
);
