import type { SessionTranscriptRuntimeTarget } from "../../../config/sessions/session-accessor.js";
import {
  resolveSqliteReadScope,
  toDatabaseOptions,
} from "../../../config/sessions/session-accessor.sqlite-scope.js";
import { assertSessionEntryCohortScope } from "../../../config/sessions/session-entry-cohort-scope.js";
import { composeSessionSourceAssertion } from "../../../config/sessions/session-source-authority.js";
import { acquireCronRootTranscriptLease } from "../../../config/sessions/transcript-lease.js";
import type { OwnedSessionTranscriptWriteContext } from "../../../config/sessions/transcript-write-context-store.js";
import {
  getOwnedSessionTranscriptInitialWriter,
  SessionTranscriptWriterClaimReboundError,
  withOwnedSessionTranscriptWrites,
} from "../../../config/sessions/transcript-write-context.js";
import { captureAgentRunTerminalPersistence } from "../../../infra/agent-run-terminal-writes.js";
import { chatRef } from "../../../sessions/chat-ref.js";
import { getReplyOperationSessionReader } from "../../../sessions/session-controller.session-reader.js";
import { IncognitoSessionMissingError } from "../../../state/incognito-session-error.js";
import { resolveOpenClawAgentSqlitePath } from "../../../state/openclaw-agent-db.paths.js";
import { resolveAdmittedRunActiveAssertion } from "../../admitted-run-context.js";
import { resolveAgentRunSessionTarget } from "../../run-session-target.js";
import { isAgentRunRestartAbortReason } from "../../run-termination.js";
import { captureSessionManagerIncognitoBinding } from "../../sessions/session-manager-incognito-scope.js";
import { resolveCompactionTimeoutMs } from "../compaction-safety-timeout.js";
import { createEmbeddedAttemptTranscriptLifecycle } from "./attempt-transcript-lifecycle.js";
import type { EmbeddedRunAttemptInternalParams } from "./internal-params.js";
import { createStorageWait } from "./storage-wait-notice.js";
import type { EmbeddedRunAttemptParams } from "./types.js";

type WithOwnedTranscriptWrite = <T>(operation: () => Promise<T> | T) => Promise<T>;

export async function prepareEmbeddedAttemptTranscriptLifecycle({
  runAbortController,
  attempt: {
    abortSignal,
    admittedRunContext,
    config,
    runId,
    replyOperation,
    sessionFile,
    sessionId,
    sessionKey,
    sessionManager,
    sessionPersistence,
    toolUsageRecorder,
    sessionTarget: originalSessionTarget,
    preparedSessionTarget: preparedTarget,
    onAgentEvent,
    messageChannel,
    messageProvider,
  },
  externalAbortController,
}: {
  runAbortController?: AbortController;
  attempt: Pick<
    EmbeddedRunAttemptInternalParams,
    | "abortSignal"
    | "config"
    | "runId"
    | "replyOperation"
    | "sessionFile"
    | "sessionId"
    | "sessionKey"
    | "sessionManager"
    | "sessionPersistence"
    | "sessionTarget"
    | "preparedSessionTarget"
    | "toolUsageRecorder"
    | "onAgentEvent"
    | "messageChannel"
    | "messageProvider"
  > & { admittedRunContext?: EmbeddedRunAttemptParams["admittedRunContext"] };
  externalAbortController: {
    arm: () => void;
    throwIfFiredAfterPrepCleanup: () => Promise<void>;
  };
}): Promise<{
  compactionTimeoutMs: number;
  assertCronRootCurrent?: () => void;
  ownedTranscriptWriteContext: OwnedSessionTranscriptWriteContext & {
    sessionTarget: SessionTranscriptRuntimeTarget;
  };
  transcriptLifecycle: ReturnType<typeof createEmbeddedAttemptTranscriptLifecycle>;
  withOwnedTranscriptWrite: WithOwnedTranscriptWrite;
}> {
  preparedTarget?.assertCurrent();
  const initialWriter = getOwnedSessionTranscriptInitialWriter({
    sessionFile,
    sessionKey,
    sessionTarget: sessionManager?.getSessionTarget() ?? originalSessionTarget,
  });
  const sessionTarget =
    preparedTarget?.target ??
    (await resolveAgentRunSessionTarget({
      agentId: originalSessionTarget?.agentId,
      config,
      missingSessionKey: "resolve-existing",
      sessionFile,
      sessionId,
      sessionKey,
      sessionPersistence,
      sessionTarget: originalSessionTarget,
    }));
  await externalAbortController.throwIfFiredAfterPrepCleanup();
  preparedTarget?.assertCurrent();
  initialWriter?.assertActive();

  const fencedSessionTarget = {
    ...sessionTarget,
    expectedLifecycleRevision: originalSessionTarget?.expectedLifecycleRevision,
    expectedWriterRunId: originalSessionTarget?.expectedWriterRunId,
  };
  const generation = await acquireCronRootTranscriptLease(
    chatRef({ ...sessionTarget, sessionKey: sessionKey ?? sessionTarget.sessionKey }),
    {
      sessionId: sessionTarget.sessionId,
      lifecycleRevision: fencedSessionTarget.expectedLifecycleRevision,
    },
    runAbortController ? (reason) => runAbortController.abort(reason) : undefined,
  );
  const transcriptLifecycle = createEmbeddedAttemptTranscriptLifecycle({
    runId,
    sessionId,
    onDrained: async () => {
      const binding = ownedTranscriptWriteContext.sessionActor;
      try {
        await binding?.actor.release();
      } finally {
        if (binding) {
          binding.storageWait = undefined;
        }
        generation?.release();
      }
    },
  });
  const assertAdmittedActive =
    preparedTarget?.assertCurrent ??
    (admittedRunContext
      ? resolveAdmittedRunActiveAssertion(admittedRunContext, abortSignal)
      : undefined);
  const { writeContext: terminalWriter } = captureAgentRunTerminalPersistence(runId);
  const assertTerminalCurrent = composeSessionSourceAssertion([
    terminalWriter?.assertCurrent,
    generation?.assertCurrent,
  ]);
  const withTranscriptWrite: WithOwnedTranscriptWrite = (operation) =>
    initialWriter
      ? initialWriter.withTranscriptWrite(() => transcriptLifecycle.withTranscriptWrite(operation))
      : transcriptLifecycle.withTranscriptWrite(operation);
  const ownedTranscriptWriteContext: OwnedSessionTranscriptWriteContext & {
    sessionTarget: SessionTranscriptRuntimeTarget;
  } = {
    sessionFile,
    sessionKey,
    sessionTarget: fencedSessionTarget,
    sessionReader: getReplyOperationSessionReader(replyOperation),
    ...(initialWriter ? { initialWriter } : {}),
    assertCommitAllowed: composeSessionSourceAssertion(
      [assertAdmittedActive, generation?.assertCurrent],
      (assertSources) => {
        abortSignal?.throwIfAborted();
        assertSources();
      },
    ),
    withTranscriptWrite,
    withRestartAbortWrite: terminalWriter
      ? async (write) => {
          if (
            !isAgentRunRestartAbortReason(abortSignal?.reason) &&
            !isAgentRunRestartAbortReason(runAbortController?.signal.reason)
          ) {
            throw new Error("Interrupted transcript write requires a restart abort");
          }
          const fence = initialWriter?.committedFence ?? fencedSessionTarget;
          if (!fence.expectedWriterRunId || (initialWriter && !initialWriter.committedFence)) {
            throw new SessionTranscriptWriterClaimReboundError();
          }
          return await transcriptLifecycle.withTranscriptWrite(() =>
            terminalWriter.run(() =>
              withOwnedSessionTranscriptWrites(
                {
                  ...ownedTranscriptWriteContext,
                  sessionTarget: { ...fencedSessionTarget, ...fence },
                  initialWriter: undefined,
                  settledInitialWriter: initialWriter,
                  sessionReader: undefined,
                  assertCommitAllowed: assertTerminalCurrent,
                  withTranscriptWrite: (operation) =>
                    transcriptLifecycle.withTranscriptWrite(operation),
                  withRestartAbortWrite: undefined,
                },
                write,
              ),
            ),
          );
        }
      : undefined,
  };
  try {
    const assertCurrent = () => {
      initialWriter?.assertActive();
      ownedTranscriptWriteContext.assertCommitAllowed?.();
    };
    assertCurrent();
    if (sessionPersistence !== "detached") {
      const reader = ownedTranscriptWriteContext.sessionReader;
      if (reader) {
        assertSessionEntryCohortScope(reader, fencedSessionTarget);
      }
      const assertActorCurrent = terminalWriter ? assertTerminalCurrent : assertCurrent;
      const lifetime = { assertCurrent: assertActorCurrent, assertReadable: assertActorCurrent };
      const incognito = captureSessionManagerIncognitoBinding(fencedSessionTarget, sessionManager);
      if (incognito) {
        const actor = await incognito.acquire(false, lifetime);
        if (!actor) {
          throw new IncognitoSessionMissingError();
        }
        ownedTranscriptWriteContext.sessionActor = {
          actor,
          database: incognito.database,
        };
      } else {
        const options =
          reader?.database ?? toDatabaseOptions(resolveSqliteReadScope(fencedSessionTarget));
        const database = {
          ...options,
          env: Object.freeze({ ...(options.env ?? process.env) }),
          path: resolveOpenClawAgentSqlitePath(options),
        };
        const { createSessionActorFactory } =
          await import("../../../config/sessions/session-actor-durable.js");
        assertCurrent();
        const actor = await createSessionActorFactory(database).acquire(
          {
            database: { kind: "file" },
            sessionKey: sessionTarget.sessionKey,
          },
          lifetime,
        );
        if ("kind" in actor) {
          throw new Error("Durable session actor acquisition was declined");
        }
        ownedTranscriptWriteContext.sessionActor = {
          actor,
          database,
        };
      }
    }
    await toolUsageRecorder?.bindTranscript(ownedTranscriptWriteContext.sessionActor?.database);
    if (ownedTranscriptWriteContext.sessionActor) {
      ownedTranscriptWriteContext.sessionActor.toolUsageRecorder = toolUsageRecorder;
      ownedTranscriptWriteContext.sessionActor.storageWait = createStorageWait(
        { runId, sessionKey, replyOperation, onAgentEvent, messageChannel, messageProvider },
        [abortSignal, runAbortController?.signal],
      );
      // oxlint-disable-next-line eslint/no-param-reassign -- Bun closures keep async function parameters alive.
      onAgentEvent = undefined;
    }
    externalAbortController.arm();
    await externalAbortController.throwIfFiredAfterPrepCleanup();
    preparedTarget?.assertCurrent();
  } catch (error) {
    await transcriptLifecycle.dispose();
    throw error;
  }

  return {
    compactionTimeoutMs: resolveCompactionTimeoutMs(config),
    assertCronRootCurrent: generation ? ownedTranscriptWriteContext.assertCommitAllowed : undefined,
    ownedTranscriptWriteContext,
    transcriptLifecycle,
    withOwnedTranscriptWrite: (operation) =>
      withOwnedSessionTranscriptWrites(ownedTranscriptWriteContext, async () =>
        withTranscriptWrite(operation),
      ),
  };
}
