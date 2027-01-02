import path from "node:path";
import {
  matchesCurrentBranchOnly,
  type SessionTranscriptEventMatch,
} from "../../sessions/transcript-visible-record.js";
import { resolveOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import type {
  SessionTranscriptReadScope,
  TranscriptEvent,
} from "./session-accessor.sqlite-contract.js";
import {
  prepareSqliteTranscriptReadScope,
  toDatabaseOptions,
} from "./session-accessor.sqlite-scope.js";
import { captureSessionActorTranscriptRead } from "./session-actor-transcript-read.js";
import { readRestoredSessionTranscriptInWorker } from "./session-cold-storage-read.js";
import type { SessionTranscriptMatchCaller } from "./session-history-read.types.js";
import { isSessionTranscriptProjectionUnavailableError } from "./session-transcript-projection-error.js";
import { withSessionHistoryWorkerDatabase } from "./session-transcript-worker-runtime.js";
import { captureSessionTranscriptStorageEnvironment } from "./transcript-target-binding.js";

export async function findTranscriptEvent(
  scope: SessionTranscriptReadScope,
  match: SessionTranscriptEventMatch,
  signal?: AbortSignal,
  caller?: SessionTranscriptMatchCaller,
): Promise<{ event: TranscriptEvent } | undefined> {
  signal?.throwIfAborted();
  const selection = { ...match };
  const memory = captureSessionActorTranscriptRead(scope, signal);
  if (memory) {
    const result = memory.missing
      ? undefined
      : (await memory.read("session.history.match", { match: selection })).result;
    memory.assertCurrent();
    return result;
  }
  const captured = {
    ...scope,
    ...(scope.storePath ? { storePath: path.resolve(scope.storePath) } : {}),
    env: captureSessionTranscriptStorageEnvironment(scope.env ?? process.env),
  };
  const context = captureOpenClawStateWorkerContext({ env: captured.env });
  const { assertGenerationCurrent, ...target } = await prepareSqliteTranscriptReadScope(
    captured,
    signal,
  );
  const assertStateCurrent = () => {
    assertGenerationCurrent?.();
    signal?.throwIfAborted();
    context.maintenanceScope?.assertAdmission();
    context.admission.assertCurrent();
  };
  assertStateCurrent();
  const options = toDatabaseOptions(target);
  target.path = resolveOpenClawAgentSqlitePath(options);
  return await withSessionHistoryWorkerDatabase(options, async (owner) => {
    const assertCurrent = () => {
      assertStateCurrent();
      owner.assertCurrent();
    };
    try {
      return await readRestoredSessionTranscriptInWorker(
        { scope: captured, resolved: target, owner, assertCurrent },
        () => owner.findTranscriptEvent({ target, match: selection, caller }, signal),
      );
    } catch (error) {
      if (
        matchesCurrentBranchOnly(selection) &&
        isSessionTranscriptProjectionUnavailableError(error)
      ) {
        const { startSessionTranscriptIndexReconcile } =
          await import("./session-transcript-reconcile.js");
        assertCurrent();
        startSessionTranscriptIndexReconcile({ ...options, preferredSessionId: target.sessionId });
      }
      throw error;
    } finally {
      assertCurrent();
    }
  });
}
