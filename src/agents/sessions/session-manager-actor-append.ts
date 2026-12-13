import { randomUUID } from "node:crypto";
import { toErrorObject } from "@openclaw/normalization-core/error-coercion";
import type {
  SessionActor,
  SessionActorAppend,
  SessionActorAppendCommitted,
  SessionActorOutcome,
  SessionActorPhaseResults,
} from "../../config/sessions/session-actor-contract.js";
import { SqliteTranscriptMutationConflictError } from "../../config/sessions/session-mutation-conflict-error.js";
import { SessionTranscriptWriterClaimReboundError } from "../../config/sessions/session-transcript-writer-claim-error.js";
import {
  hasSqliteWorkerOutcomeUnknown,
  SqliteWorkerError,
  wrapSqliteWorkerError,
} from "../../infra/sqlite-worker-contract.js";
import { recordModelFallbackStop } from "../model-fallback-stop.js";
import type { RunToolUsageRecorder } from "../tool-usage-recorder.js";
import { captureSessionMessageAdmission } from "./session-manager-message-admission.js";
import { SessionManagerActorCommittedError } from "./session-manager-persistence-error.js";
import { unwrapSessionManagerPublication } from "./session-manager-publication.js";

type AppendValue =
  | SessionActorPhaseResults["appendTranscriptEvent"]
  | SessionActorPhaseResults["appendToolResult"];
type CommittedAppend = Extract<SessionActorOutcome<AppendValue>, { kind: "committed" }>;

/** One prepared append, with native commit evidence retained before caller publication. */
export async function appendSessionManagerActor(input: {
  actor: SessionActor;
  toolUsageRecorder?: RunToolUsageRecorder;
  append: SessionActorAppend;
  toolResult: boolean;
  message: { role: string; idempotencyKey?: unknown } | null;
  preparedMessage?: object;
  assertCurrent(this: void): void;
  beforeFreshMessageCommit?: () => void;
  onCommitted?(committed: SessionActorAppendCommitted): void;
}): Promise<{
  committed: SessionActorAppendCommitted;
  failure?: SessionManagerActorCommittedError;
}> {
  const { actor, assertCurrent, toolUsageRecorder: recorder } = input;
  const admission = captureSessionMessageAdmission(assertCurrent, input, input.message);
  const append: SessionActorAppend =
    input.append.kind === "message"
      ? { ...input.append, input: { ...input.append.input, ...admission.control } }
      : {
          ...input.append,
          input: {
            ...input.append.input,
            ...(input.append.input.message
              ? { message: { ...input.append.input.message, ...admission.control } }
              : {}),
          },
        };
  const authority = {
    assertCurrent,
    authorize: (stage: "transaction" | "commit", _facts: unknown, nativeFacts?: unknown) => {
      admission.assertAdmission(unwrapSessionManagerPublication({ stage, facts: nativeFacts }));
      assertCurrent();
    },
  };
  assertCurrent();
  const toolUsage = recorder?.takeAppend();
  if (toolUsage) {
    append.toolUsage = toolUsage;
  }
  let captured: CommittedAppend | undefined;
  let outcome: SessionActorOutcome<AppendValue>;
  try {
    const observer = {
      preparedAppendMessage: input.preparedMessage,
      committed: (value: CommittedAppend) => {
        captured = value;
        if (value.receipt.transcript.append) {
          const generation = value.receipt.transcript.append.toolUsageGeneration;
          if (generation !== undefined) {
            recorder?.committed(generation);
          }
          input.onCommitted?.(value.receipt.transcript.append);
        }
      },
    };
    // The worker selects the current actor version under its writer FIFO;
    // the prepared append carries its own transcript and live-authority predicates.
    const run = async () => {
      const command = { commandId: randomUUID(), phaseId: "session-manager.append", append };
      return input.toolResult
        ? await actor.appendToolResult(command, authority, observer)
        : await actor.appendTranscriptEvent(command, authority, observer);
    };
    outcome = await run();
    if (!captured && isForeignTranscriptAppendRefusal(outcome)) {
      // Another process appended to this session (for example a tool that ran
      // `openclaw message send` into its own conversation on a channel whose send runs
      // locally). The worker rolled back and rehydrated from storage; this append
      // selects no version, so it runs once more as a new command on that state.
      outcome = await run();
    }
  } catch (cause) {
    if (!captured) {
      if (hasSqliteWorkerOutcomeUnknown(cause)) {
        const error =
          cause instanceof Error
            ? cause
            : new Error("Session actor append outcome is unknown", { cause });
        recordModelFallbackStop(error);
        throw error;
      }
      throw cause;
    }
    return finish(captured, cause);
  }
  if (captured && outcome.kind !== "committed") {
    return finish(captured, new Error("Session actor reply contradicted its captured commit"));
  }
  if (outcome.kind === "unknown") {
    const error = wrapSqliteWorkerError(outcome.error.message, "outcome-unknown", outcome.error);
    recordModelFallbackStop(error);
    throw error;
  }
  if (outcome.kind === "rolled-back" || outcome.kind === "stale-version") {
    if (outcome.error.name === "SessionTranscriptWriterClaimReboundError") {
      throw new SessionTranscriptWriterClaimReboundError();
    }
    if (outcome.error.name === "SqliteTranscriptMutationConflictError") {
      throw new SqliteTranscriptMutationConflictError(append.input.scope.sessionId);
    }
    throw toErrorObject(outcome.error, outcome.error.message);
  }
  return finish(
    outcome,
    outcome.failure &&
      Object.assign(new Error(outcome.failure.message), { name: outcome.failure.name }),
  );

  function finish(committedOutcome: CommittedAppend, cause?: unknown) {
    const committed = committedOutcome.receipt.transcript.append;
    if (!committed) {
      const error = new SqliteWorkerError(
        "Session actor omitted its committed append snapshot",
        "outcome-unknown",
      );
      recordModelFallbackStop(error);
      throw error;
    }
    let failure = cause;
    if (committed.toolUsageGeneration !== undefined) {
      recorder?.committed(committed.toolUsageGeneration);
    }
    try {
      admission.publish(committed.value.pendingInputReceipt);
    } catch (error) {
      failure =
        failure === undefined
          ? error
          : new AggregateError([failure, error], "Committed append publication failed", {
              cause: failure,
            });
    }
    return {
      committed,
      ...(failure !== undefined
        ? {
            failure: new SessionManagerActorCommittedError(
              committed.kind === "metadata"
                ? "session.metadata.append"
                : "session.transcript.appendMessage",
              { ok: true, value: committed.value },
              failure,
            ),
          }
        : {}),
    };
  }
}

const FOREIGN_TRANSCRIPT_APPEND_COLLISION =
  "UNIQUE constraint failed: transcript_events.session_id, transcript_events.seq";

function isForeignTranscriptAppendRefusal(outcome: SessionActorOutcome<AppendValue>): boolean {
  return (
    outcome.kind === "stale-version" &&
    outcome.error?.message?.includes(FOREIGN_TRANSCRIPT_APPEND_COLLISION) === true
  );
}
