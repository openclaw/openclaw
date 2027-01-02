import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { isSubagentSessionFromEntry } from "../agents/subagents/spawn/subagent-depth-policy.js";
import type { SessionActorMemoryHistoryReads } from "../config/sessions/session-actor-memory-history-contract.js";
import type { captureSessionActorTranscriptRead } from "../config/sessions/session-actor-transcript-read.js";
import { readSessionTranscriptRunId } from "../sessions/transcript-events.js";
import { buildRunUserTurnIdempotencyKey } from "../sessions/user-turn-transcript.metadata.js";
import { createChatHistoryRecoveryProjection } from "./chat-display-projection.core.js";
import { isSubagentCoordinationHistoryInput } from "./chat-display-projection.history.js";
import { prepareSessionHistorySubagentFacts } from "./session-history-delta-visibility.js";
import {
  createExactMessageProjector,
  filterSessionMessageHistoryVisibility,
} from "./session-transcript-read-kernel.js";
import type {
  ReadSessionMessageByIdResult,
  SessionTranscriptReader,
  SessionTranscriptVisitor,
  SubagentCoordinationDisplayResolver,
} from "./session-transcript-read.types.js";

type MemoryTranscriptReader = SessionTranscriptReader &
  SessionTranscriptVisitor & {
    subagentCoordination: SubagentCoordinationDisplayResolver;
    prepareVisibility(messages: unknown[]): Promise<void>;
  };

export function createSessionActorTranscriptReader(
  memory: NonNullable<ReturnType<typeof captureSessionActorTranscriptRead>>,
  visitorPurpose: SessionActorMemoryHistoryReads["session.history.visitor-source"]["input"]["purpose"] = "source",
): MemoryTranscriptReader {
  const read = async <Key extends keyof SessionActorMemoryHistoryReads>(
    type: Key,
    input: SessionActorMemoryHistoryReads[Key]["input"],
    missing: SessionActorMemoryHistoryReads[Key]["output"],
    signal?: AbortSignal,
  ): Promise<SessionActorMemoryHistoryReads[Key]["output"]> => {
    signal?.throwIfAborted();
    const value = memory.missing ? missing : await memory.read(type, structuredClone(input));
    signal?.throwIfAborted();
    memory.assertCurrent();
    return value;
  };
  const sources = new Map<string, boolean>();
  const runs = new Map<string, Map<number | undefined, boolean>>();
  const subagentCoordination: SubagentCoordinationDisplayResolver = {
    assertCurrent: memory.assertCurrent,
    isSubagentSession(sessionKey) {
      const hidden = sources.get(sessionKey);
      if (hidden === undefined) {
        throw new Error("Session history source visibility was not prepared");
      }
      return hidden;
    },
    isSubagentRunMessage(runId, seq) {
      if (seq === undefined) {
        return false;
      }
      const hidden = runs.get(runId)?.get(seq);
      if (hidden === undefined) {
        throw new Error("Session history run visibility was not prepared");
      }
      return hidden;
    },
  };
  const resolveSourceSessions = async (keys: Iterable<string>) => {
    const unresolved = new Set<string>();
    for (const sessionKey of keys) {
      if (sources.has(sessionKey)) {
        continue;
      }
      if (isSubagentSessionFromEntry(sessionKey, undefined)) {
        sources.set(sessionKey, true);
      } else {
        unresolved.add(sessionKey);
      }
    }
    if (!unresolved.size) {
      return;
    }
    const [{ readAcpSessionEntryAsync }, { getRuntimeConfig }] = await Promise.all([
      import("../acp/runtime/session-meta-read.js"),
      import("../config/io.runtime.js"),
    ]);
    const cfg = getRuntimeConfig();
    await Promise.all(
      Array.from(unresolved, async (sessionKey) => {
        const source = await readAcpSessionEntryAsync({
          sessionKey,
          cfg,
          env: memory.target.env,
          assertCurrent: memory.assertCurrent,
        });
        sources.set(sessionKey, isSubagentSessionFromEntry(sessionKey, source?.entry, source?.acp));
      }),
    );
  };
  const prepareHiddenThrough = async (
    inputs: SessionActorMemoryHistoryReads["session.history.visibility-inputs"]["output"],
  ) => {
    const inputSourceKeys = new Set<string>();
    for (const { message } of inputs) {
      isSubagentCoordinationHistoryInput(message, (key) => {
        inputSourceKeys.add(key);
        return false;
      });
    }
    await resolveSourceSessions(inputSourceKeys);
    const hiddenThrough = new Map<string, number>();
    for (const { seq, message } of inputs) {
      const metadata = message["__openclaw"];
      const key = message.idempotencyKey ?? metadata.idempotencyKey;
      const coordination = isSubagentCoordinationHistoryInput(
        message,
        subagentCoordination.isSubagentSession,
      );
      if (!coordination) {
        for (const id of [metadata.steerTargetRunId, readSessionTranscriptRunId(message)]) {
          if (typeof id === "string") {
            const inputKey = buildRunUserTurnIdempotencyKey(id);
            if (hiddenThrough.get(inputKey) === Infinity) {
              hiddenThrough.set(inputKey, seq - 1);
            }
          }
        }
      }
      if (typeof key === "string" && !metadata.steerTargetRunId && !hiddenThrough.has(key)) {
        hiddenThrough.set(key, coordination ? Infinity : -1);
      }
    }
    return hiddenThrough;
  };
  const prepareVisibility = async (
    messages: unknown[],
    preparedHiddenThrough?: Map<string, number>,
  ) => {
    const requested = prepareSessionHistorySubagentFacts(
      { isSubagentSession: () => false, isSubagentRunMessage: () => false },
      (recording) => {
        for (const message of messages) {
          createChatHistoryRecoveryProjection({ subagentCoordination: recording }).append([
            message,
          ]);
        }
      },
    );
    await resolveSourceSessions(requested.sessions.map(([key]) => key));
    const hiddenThrough =
      preparedHiddenThrough ??
      (await prepareHiddenThrough(
        requested.runMessages.length && !memory.missing
          ? await memory.read("session.history.visibility-inputs", {
              runIds: [...new Set(requested.runMessages.map(([runId]) => runId))],
            })
          : [],
      ));
    for (const [runId, messageSeq] of requested.runMessages) {
      const through = hiddenThrough.get(buildRunUserTurnIdempotencyKey(runId));
      const hidden = messageSeq !== undefined && through !== undefined && messageSeq <= through;
      let bySequence = runs.get(runId);
      if (!bySequence) {
        bySequence = new Map();
        runs.set(runId, bySequence);
      }
      bySequence.set(messageSeq, hidden);
    }
    memory.assertCurrent();
  };
  const readMessages = async <T extends { messages: unknown[] }>(operation: Promise<T>) => {
    const value = await operation;
    await prepareVisibility(value.messages);
    return value;
  };
  const reader: MemoryTranscriptReader = {
    subagentCoordination,
    prepareVisibility,
    readSessionMessageCountAsync: () => read("session.history.count", {}, 0),
    readSessionMessagesWithSourceAsync: (_scope, options, signal) =>
      readMessages(read("session.history.source", { options }, { messages: [] }, signal)),
    readRecentSessionMessagesWithStatsAsync: (_scope, options) =>
      readMessages(read("session.history.recent", { options }, { messages: [], totalMessages: 0 })),
    readSessionMessagesPageWithStatsAsync: (_scope, options, signal) =>
      readMessages(
        read("session.history.page", { options }, { messages: [], totalMessages: 0 }, signal),
      ),
    readSessionMessagesAroundIdWithStatsAsync: (_scope, options, signal) =>
      readMessages(
        read(
          "session.history.around-id",
          { options },
          { found: false, messages: [], totalMessages: 0, hasOverreadContext: false, offset: 0 },
          signal,
        ),
      ),
    async readSessionMessageByIdAsync(scope, messageId, options, signal) {
      const captured = options && structuredClone(options);
      const selected = await read(
        "session.history.by-id",
        { messageId, options: captured },
        { found: false, oversized: false },
        signal,
      );
      await prepareVisibility(
        [selected.message, selected.historyContext?.precedingMessage].filter(
          (message) => asOptionalRecord(message) !== undefined,
        ),
      );
      const value = await filterSessionMessageHistoryVisibility(
        selected,
        scope,
        messageId,
        captured?.historyVisibility,
        reader,
      );
      signal?.throwIfAborted();
      memory.assertCurrent();
      return value;
    },
    async readSessionMessagesByIdsAsync(scope, batch, signal) {
      signal?.throwIfAborted();
      if (memory.missing) {
        memory.assertCurrent();
        return batch.messageIds.map(() => ({ found: false, oversized: false }));
      }
      const captured = structuredClone(batch);
      const selected = await memory.read("session.history.by-ids", { batch: captured });
      const project = createExactMessageProjector(scope, captured, reader);
      const preparedHiddenThrough = await prepareHiddenThrough(selected.inputs);
      const results: ReadSessionMessageByIdResult[] = [];
      for (const group of selected.groups()) {
        signal?.throwIfAborted();
        memory.assertCurrent();
        const messages: unknown[] = [];
        for (const result of group) {
          if (result.message) {
            messages.push(result.message);
          }
          if (result.historyContext?.precedingMessage) {
            messages.push(result.historyContext.precedingMessage);
          }
        }
        await prepareVisibility(messages, preparedHiddenThrough);
        for (const result of group) {
          results.push(await project(result, captured.messageIds[results.length]!));
        }
      }
      signal?.throwIfAborted();
      memory.assertCurrent();
      return results;
    },
    async readSessionMessagesMatchingIdAsync(_scope, messageId) {
      return (
        await readMessages(
          read(
            "session.history.lookup",
            { messageId },
            { messages: [], hasDisplayMessages: false },
          ),
        )
      ).messages;
    },
    async visitSessionMessagesAsync(_scope, visit, isDone) {
      let count = 0;
      let offset: number | undefined;
      do {
        const page = await read(
          "session.history.visitor-source",
          { offset, purpose: visitorPurpose },
          { messages: [] },
        );
        for (const { message, seq } of page.messages) {
          memory.assertCurrent();
          visit(message, seq);
          count++;
          if (isDone?.()) {
            return count;
          }
        }
        offset = page.nextOffset;
      } while (offset !== undefined);
      return count;
    },
  };
  return reader;
}
