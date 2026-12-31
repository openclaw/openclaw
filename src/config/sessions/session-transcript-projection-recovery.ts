import type { SessionTranscriptReadScope } from "./session-accessor.sqlite-contract.js";
import {
  prepareSqliteTranscriptReadScope,
  toDatabaseOptions,
} from "./session-accessor.sqlite-scope.js";
import { captureSessionActorStorageOwner } from "./session-actor-storage-binding.js";
import {
  prepareReconcileParams,
  readSessionTranscriptProjectionStatus,
} from "./session-transcript-reconcile-readiness.js";
import {
  startSessionTranscriptIndexReconcile,
  waitForPreparedSessionTranscriptProjection,
} from "./session-transcript-reconcile.js";

async function prepareProjectionRecovery(
  scope: SessionTranscriptReadScope,
  abortSignal: AbortSignal | undefined,
  assertCurrent: () => void,
) {
  abortSignal?.throwIfAborted();
  if (captureSessionActorStorageOwner(scope, { assertCurrent, authorize() {} })) {
    return undefined;
  }
  const resolved = await prepareSqliteTranscriptReadScope(scope, abortSignal);
  assertCurrent();
  abortSignal?.throwIfAborted();
  return {
    sessionId: resolved.sessionId,
    prepared: prepareReconcileParams({
      ...toDatabaseOptions(resolved),
      preferredSessionId: resolved.sessionId,
    }),
  };
}

export async function recoverSessionTranscriptProjection(
  scope: SessionTranscriptReadScope,
  abortSignal: AbortSignal | undefined,
  assertCurrent: () => void,
): Promise<void> {
  const recovery = await prepareProjectionRecovery(scope, abortSignal, assertCurrent);
  if (!recovery) {
    return;
  }
  startSessionTranscriptIndexReconcile(recovery.prepared);
  await waitForPreparedSessionTranscriptProjection(
    recovery.sessionId,
    recovery.prepared,
    abortSignal,
  );
}

export async function waitForSessionTranscriptRebuild(
  scope: SessionTranscriptReadScope,
  assertCurrent: () => void,
  abortSignal?: AbortSignal,
): Promise<boolean> {
  const recovery = await prepareProjectionRecovery(scope, abortSignal, assertCurrent);
  if (
    !recovery ||
    !(await readSessionTranscriptProjectionStatus(
      recovery.prepared,
      recovery.sessionId,
      abortSignal,
    ))
  ) {
    return false;
  }
  assertCurrent();
  startSessionTranscriptIndexReconcile(recovery.prepared);
  await waitForPreparedSessionTranscriptProjection(
    recovery.sessionId,
    recovery.prepared,
    abortSignal,
  );
  assertCurrent();
  return true;
}
