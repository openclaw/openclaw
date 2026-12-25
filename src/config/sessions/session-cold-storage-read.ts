import type { SessionTranscriptReadScope } from "./session-accessor.sqlite-contract.js";
import type { ResolvedTranscriptReadScope } from "./session-accessor.sqlite-scope.js";
import type { SessionSourceValidation } from "./session-source-authority.js";
import { SessionTranscriptColdError } from "./session-transcript-cold-error.js";
import type { SessionColdMetadataWorkerResult } from "./session-transcript-inventory.types.js";

export type SessionColdReadPreparation = {
  target: ResolvedTranscriptReadScope;
  acceptSourceValidation?: (validation: SessionSourceValidation) => void;
  readMetadata: (phase: "initial" | "queued") => Promise<SessionColdMetadataWorkerResult>;
};

export function readRestoredSessionTranscriptInWorker<T>(
  source: {
    scope: SessionTranscriptReadScope;
    resolved: ResolvedTranscriptReadScope;
    owner: {
      readColdMetadata(input: {
        sessionId: string;
        env: NodeJS.ProcessEnv;
      }): Promise<SessionColdMetadataWorkerResult>;
    };
    assertCurrent: () => void;
  },
  read: () => T | Promise<T>,
): Promise<T> {
  return readRestoredSessionTranscript(source.scope, read, {
    assertCurrent: source.assertCurrent,
    coldRead: {
      target: source.resolved,
      readMetadata: async () => {
        const metadata = await source.owner.readColdMetadata({
          sessionId: source.resolved.sessionId,
          env: source.scope.env ?? {},
        });
        source.assertCurrent();
        return metadata;
      },
    },
  });
}

export async function readRestoredSessionTranscript<T>(
  scope: SessionTranscriptReadScope,
  read: () => T | Promise<T>,
  options?: {
    readOnly?: boolean;
    assertCurrent?: () => void;
    coldRead?: SessionColdReadPreparation;
  },
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  options?.assertCurrent?.();
  if (options?.readOnly) {
    return read();
  }
  try {
    return await read();
  } catch (error) {
    if (!(error instanceof SessionTranscriptColdError) || error.sessionId !== scope.sessionId) {
      throw error;
    }
    const { restoreSessionColdTranscript } = await import("./session-cold-storage.js");
    await restoreSessionColdTranscript(
      scope,
      options?.assertCurrent,
      options?.coldRead,
      undefined,
      signal,
    );
  }
  signal?.throwIfAborted();
  options?.assertCurrent?.();
  return read();
}
