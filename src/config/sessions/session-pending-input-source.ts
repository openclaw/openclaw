import type { AgentRunTerminalOutcome } from "../../agents/agent-run-terminal-outcome.types.js";
import type { PersistedUserTurnMessage } from "../../sessions/user-turn-input.types.js";
import { extractTextFromChatContent } from "../../shared/chat-content.js";
import { resolveSqliteSessionKey } from "./session-accessor.sqlite-scope.js";
import { withSessionActorStorage } from "./session-actor-storage-acquisition.js";
import { captureSessionActorStorageOwner } from "./session-actor-storage-binding.js";
import type { SessionPendingInputEndCause } from "./session-pending-input-end-cause.types.js";
import type { PendingInputSourceSnapshot } from "./session-pending-input-operations.types.js";
import type { RegisteredRunOccurrence } from "./session-pending-input-source.types.js";
import type { PendingInputScope } from "./session-pending-input-store.js";
import {
  parseSessionPendingInputMessage,
  readSessionPendingInputEndCause,
} from "./session-pending-input-value.js";
import type { SessionPendingInputRow } from "./session-pending-input.types.js";
import { withSessionTranscriptReadSource } from "./session-transcript-read-source.js";
import { sessionStoreLane } from "./session-transcript-worker-resources.js";
import { readMessageIdempotencyKey } from "./transcript-message-identity.js";
import type { InternalSessionEntry } from "./types.js";

async function readPendingInputSource<T>(
  scope: PendingInputScope,
  idempotencyKey: string,
  pendingOnly: boolean,
  includeCompletion: boolean,
  consume: (snapshot: PendingInputSourceSnapshot) => T,
  {
    registeredRun,
    requesterSettleOnly,
  }: {
    registeredRun?: RegisteredRunOccurrence;
    requesterSettleOnly?: true;
  } = {},
) {
  const sessionId = scope.sessionId;
  const sessionKey = scope.sessionKey;
  const memory = captureSessionActorStorageOwner(scope, { assertCurrent() {}, authorize() {} });
  if (memory) {
    if (registeredRun) {
      return undefined;
    }
    return withSessionActorStorage(
      scope,
      {
        lifetime: { assertCurrent() {}, assertReadable() {} },
        authority: memory.authority,
      },
      async (binding) => {
        const snapshot = await binding.actor.storage!.read(
          {
            type: "session.pendingInput.read",
            input: {
              kind: "source",
              sessionKey: binding.actor.target.sessionKey,
              sessionId,
              idempotencyKey,
              pendingOnly,
              includeCompletion,
              requesterSettleOnly,
            },
          },
          binding.authority,
        );
        if (snapshot.kind !== "source") {
          throw new Error("Submitted input returned a different operation");
        }
        const entry = binding.actor.snapshot(binding.authority)?.entry;
        const current =
          memory.binding?.actor.target.sessionKey === binding.actor.target.sessionKey
            ? memory.binding.actor.snapshot(memory.authority)
            : memory.owner?.readSession(binding.actor.target.sessionKey, memory.authority);
        if (
          snapshot.current &&
          (!current?.entry ||
            current.entry.sessionId !== entry?.sessionId ||
            current.entry.lifecycleRevision !== entry?.lifecycleRevision)
        ) {
          throw new Error("Submitted input session was closed or replaced");
        }
        return consume(snapshot);
      },
    );
  }
  return withSessionTranscriptReadSource(
    scope,
    async ({ scope: captured, resolved, owner, expectedIdentity, assertCurrent }) => {
      if (!expectedIdentity) {
        return undefined;
      }
      const snapshot = await owner.readPendingInputSource({
        input: {
          kind: "source",
          sessionKey: resolveSqliteSessionKey(sessionKey, resolved.agentId),
          registeredRun,
          requesterSettleOnly,
          sessionId,
          idempotencyKey,
          pendingOnly,
          includeCompletion,
        },
        env: captured.env,
        source: {
          agentId: resolved.databaseAgentId ?? resolved.agentId,
          path: captured.storePath,
          databaseIdentity: expectedIdentity.key.slice(5),
          databaseBirthtime: expectedIdentity.birthtime,
        },
      });
      assertCurrent();
      return consume(snapshot);
    },
    undefined,
    sessionStoreLane,
  );
}

export function hasRegisteredRunInput(
  scope: PendingInputScope,
  wireKey: string,
  registeredRun: RegisteredRunOccurrence,
) {
  return readPendingInputSource(
    scope,
    wireKey.trim(),
    false,
    false,
    ({ committed }) =>
      committed?.idempotencyKey === wireKey && committed["__openclaw"]?.steerTargetRunId == null,
    { registeredRun },
  );
}

export async function hasCommittedRequesterSettleInput(
  scope: PendingInputScope,
  idempotencyKey: string,
): Promise<boolean> {
  return (
    (await readPendingInputSource(
      scope,
      idempotencyKey,
      false,
      false,
      ({ current, pending, committed, committedRequesterSettle }) =>
        current &&
        !pending &&
        (committedRequesterSettle === true ||
          (committed?.provenance?.sourceTool === "subagent_settle" &&
            readMessageIdempotencyKey(committed) === idempotencyKey)),
      { requesterSettleOnly: true },
    )) ?? false
  );
}

export async function readQueuedWriterInputForYieldedSession(
  scope: Omit<PendingInputScope, "sessionId">,
  entry: InternalSessionEntry,
) {
  const writer = entry.activeWriterRunId;
  if (
    !writer ||
    !entry.lifecycleRunId ||
    writer === entry.lifecycleRunId ||
    entry.status !== undefined ||
    !Number.isFinite(entry.endedAt) ||
    entry.pendingFinalDelivery
  ) {
    return undefined;
  }
  return readQueuedRunInput({ ...scope, sessionId: entry.sessionId }, writer);
}

function readQueuedRunInput(scope: PendingInputScope, runId: string) {
  return readPendingInputSource(scope, `${runId}:user`, true, false, ({ current, pending }) =>
    current &&
    pending?.run_id === runId &&
    pending.state === "queued" &&
    pending.consumed_event_id === null
      ? pending
      : undefined,
  );
}

export function assertFailedSubagentInput(
  row: SessionPendingInputRow,
  sessionId: string,
  message: string,
) {
  if (
    row.session_id !== sessionId ||
    parseSessionPendingInputMessage(row.message_json).content !== message
  ) {
    throw new Error("Retry requires the original unread task input in this conversation.");
  }
}

export async function readUnreadSubagentTask(
  scope: PendingInputScope,
  taskRunId: string,
  mode: "queued" | "failed" = "queued",
) {
  const row =
    mode === "queued"
      ? await readQueuedRunInput(scope, taskRunId)
      : await readPendingInputSource(
          scope,
          taskRunId + ":user",
          true,
          true,
          ({ current, pending, completion }) =>
            current &&
            !completion &&
            pending?.run_id === taskRunId &&
            pending.state === "cancelled" &&
            pending.end_cause === "failed" &&
            pending.consumed_event_id === null
              ? pending
              : undefined,
        );
  if (!row) {
    return undefined;
  }
  const message = parseSessionPendingInputMessage(row.message_json);
  const { content, provenance } = message;
  if (
    mode === "failed" &&
    (typeof content !== "string" ||
      readMessageIdempotencyKey(message) !== row.idempotency_key ||
      message["__openclaw"]?.media !== undefined)
  ) {
    return undefined;
  }
  if (
    provenance?.sourceTool
      ? provenance.sourceTool !== "sessions_spawn"
      : row.origin_source_json !== null
  ) {
    return undefined;
  }
  const text = extractTextFromChatContent(content, {
    joinWith: "\n",
    normalizeText: (value) => value,
  });
  return text ? { row, text } : undefined;
}

export function readSessionSubmittedInput(
  scope: PendingInputScope,
  idempotencyKey: string,
  options: { includeSource: true; includeCompletion?: boolean },
): Promise<
  | {
      message: PersistedUserTurnMessage;
      source: "pending" | "transcript";
      messageSeq?: number;
      state?: string;
      endCause?: SessionPendingInputEndCause;
      completion?: AgentRunTerminalOutcome;
    }
  | undefined
>;
export function readSessionSubmittedInput(
  scope: PendingInputScope,
  idempotencyKey: string,
): Promise<PersistedUserTurnMessage | undefined>;
export async function readSessionSubmittedInput(
  scope: PendingInputScope,
  idempotencyKey: string,
  options?: { includeSource: true; includeCompletion?: boolean },
) {
  return readPendingInputSource(
    scope,
    idempotencyKey,
    false,
    options?.includeCompletion === true,
    (snapshot) => {
      if (!snapshot.current) {
        return undefined;
      }
      const { pending, committed, committedMessageSeq } = snapshot;
      const message = pending ? parseSessionPendingInputMessage(pending.message_json) : committed;
      if (!message || readMessageIdempotencyKey(message) !== idempotencyKey) {
        return undefined;
      }
      return options?.includeSource
        ? {
            message,
            ...(snapshot.completion ? { completion: snapshot.completion } : {}),
            source: pending ? ("pending" as const) : ("transcript" as const),
            ...(pending && pending.consumed_event_id == null
              ? { state: pending.state, endCause: readSessionPendingInputEndCause(pending) }
              : {}),
            ...(committedMessageSeq !== undefined ? { messageSeq: committedMessageSeq } : {}),
          }
        : message;
    },
  );
}
