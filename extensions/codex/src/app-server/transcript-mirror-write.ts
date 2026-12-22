import { Buffer } from "node:buffer";
import {
  embeddedAgentLog,
  formatErrorMessage,
  projectAgentHarnessTranscriptMessageForDisplay,
  restorePreparedUserTurnOperationalMetaForRuntime,
  runAgentHarnessBeforeMessageWriteHook,
  type AgentMessage,
  type EmbeddedRunAttemptParamsV2 as EmbeddedRunAttemptParams,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { withCodexSessionTranscriptMirrorWrite } from "openclaw/plugin-sdk/codex-session-transcript-runtime";
import { collectErrorGraphCandidates } from "openclaw/plugin-sdk/error-runtime";
import {
  composeSessionTranscriptWriteAssertion,
  publishSessionTranscriptUpdateByIdentity,
  type TranscriptEntryAnchor,
  type SessionTranscriptTargetParams,
  type SessionTranscriptWriteLockParams,
} from "openclaw/plugin-sdk/session-transcript-runtime";
import {
  asOptionalRecord,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { readCodexAsyncQuestions } from "./async-questions.js";
import type { AttemptSettlementWarning } from "./attempt-terminal.js";
import {
  applyCodexTranscriptTaint,
  attachCodexMirrorAttestation,
  attachCodexMirrorRunId,
  buildCodexMirrorDedupeIdentity,
  buildCodexMirrorIdempotencyKey,
  fingerprintCodexMirrorSourceMessage,
  isMirroredAgentMessage,
  readCodexMirrorSourceFingerprint,
  type MirroredAgentMessage,
} from "./transcript-mirror-attestation.js";
import {
  attachCodexMirrorIdentity,
  readMirrorIdentity,
  takeCodexAssistantItemIds,
} from "./upstream-prompt-provenance.js";

type MirroredUserMessage = Extract<AgentMessage, { role: "user" }>;
export type MirroredUserMessageReceipt = {
  anchor: TranscriptEntryAnchor;
  appended: boolean;
  message: MirroredUserMessage;
};
export type CodexAppServerTranscriptMirrorResult = {
  assistantMirrorIdentitiesOwned: string[];
  anchorsByMirrorIdentity: Map<string, TranscriptEntryAnchor>;
  messagesPresent: MirroredAgentMessage[];
  unreadableMirrorIdentities?: Set<string>;
  omittedMirrorIdentities?: ReadonlySet<string>;
  userMessageReceipts: MirroredUserMessageReceipt[];
};

export function readMirroredAssistantText(
  message: MirroredAgentMessage | undefined,
): string | undefined {
  return message?.role === "assistant"
    ? message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n") ||
        undefined
    : undefined;
}

const MAX_MIRROR_BATCH_BYTES = 8 * 1024 * 1024;
const MAX_MIRROR_MESSAGE_BYTES = 32 * 1024 * 1024;
const MAX_MIRROR_BATCH_MESSAGES = 32;

class CodexMirrorPayloadTooLargeError extends Error {}

function readMirrorCapacityFailure(error: unknown): "worker-oom" | "too-large" | undefined {
  const candidates = collectErrorGraphCandidates(error, ({ cause, errors }) =>
    Array.isArray(errors) ? [cause, ...errors] : [cause],
  );
  for (const cause of candidates) {
    const fields = asOptionalRecord(cause);
    if (
      cause instanceof CodexMirrorPayloadTooLargeError ||
      fields?.code === "TRANSCRIPT_MIRROR_READ_TOO_LARGE" ||
      fields?.code === "SQLITE_TOOBIG" ||
      fields?.errcode === 18 ||
      (cause instanceof RangeError && cause.message === "Invalid string length")
    ) {
      return "too-large";
    }
    if (fields?.code === "ERR_WORKER_OUT_OF_MEMORY") {
      return "worker-oom";
    }
  }
  return undefined;
}

export type CodexCheckpointMirrorState = {
  tainted: boolean;
  maxBatchMessages?: number;
  retryingSingleton?: boolean;
};

type MirrorParams = {
  assertCurrent?: () => void;
  assertWriteCurrent?: () => void;
  sessionId: string;
  cwd?: string;
  sessionKey?: string;
  agentId?: string;
  storePath?: string;
  messages: AgentMessage[];
  idempotencyScope?: string;
  runId?: string;
  runMirrorIdentityPrefix?: string;
  onAssistantMessageOwned?: (mirrorIdentity: string) => void;
  terminalAssistantOwner?: {
    mirrorIdentity: string;
    runId: string;
    settlementWarning?: AttemptSettlementWarning;
  };
  prepareAssistantTranscriptMessage?: EmbeddedRunAttemptParams["prepareAssistantTranscriptMessage"];
  config?: SessionTranscriptWriteLockParams["config"];
  skipBeforeMessageWriteHooks?: boolean;
  omittedMirrorIdentities?: Set<string>;
  checkpoint?: {
    state: CodexCheckpointMirrorState;
    advance: (count: number) => void;
  };
};

export async function mirror(params: MirrorParams): Promise<CodexAppServerTranscriptMirrorResult> {
  const owned = new Set<string>();
  const result: CodexAppServerTranscriptMirrorResult = {
    assistantMirrorIdentitiesOwned: [],
    anchorsByMirrorIdentity: new Map(),
    messagesPresent: [],
    userMessageReceipts: [],
  };
  const state: CodexCheckpointMirrorState = params.checkpoint?.state ?? { tainted: false };
  const omittedMirrorIdentities = params.omittedMirrorIdentities ?? new Set<string>();
  let omitted = 0;
  const advanceOmission = (message: MirroredAgentMessage) => {
    applyCodexTranscriptTaint(message, state);
    state.retryingSingleton = false;
    params.checkpoint?.advance(1);
  };
  const skip = (message: MirroredAgentMessage) => {
    const identity = readMirrorIdentity(message);
    if (identity) {
      omittedMirrorIdentities.add(identity);
    }
    omitted++;
    advanceOmission(message);
  };
  const write = async (batch: MirroredAgentMessage[]): Promise<void> => {
    const [first] = batch;
    if (!first) {
      return;
    }
    const limit = state.maxBatchMessages ?? MAX_MIRROR_BATCH_MESSAGES;
    if (batch.length > limit) {
      await write(batch.slice(0, limit));
      await write(batch.slice(limit));
      return;
    }
    const nextTaint = { tainted: state.tainted };
    let committed: CodexAppServerTranscriptMirrorResult;
    try {
      committed = await mirrorBatch(params, batch, nextTaint);
    } catch (error) {
      const failure = readMirrorCapacityFailure(error);
      if (!failure) {
        throw error;
      }
      if (batch.length === 1) {
        if (failure === "worker-oom" && !state.retryingSingleton) {
          state.retryingSingleton = true;
          state.maxBatchMessages = 1;
          await write(batch);
          return;
        }
        skip(first);
        return;
      }
      state.maxBatchMessages = Math.floor(batch.length / 2);
      await write(batch);
      return;
    }
    state.tainted = nextTaint.tainted;
    state.retryingSingleton = false;
    if (params.checkpoint) {
      params.checkpoint.advance(batch.length);
    } else {
      for (const identity of committed.assistantMirrorIdentitiesOwned) {
        owned.add(identity);
      }
      for (const [identity, anchor] of committed.anchorsByMirrorIdentity) {
        result.anchorsByMirrorIdentity.set(identity, anchor);
      }
      result.messagesPresent.push(...committed.messagesPresent);
      if (committed.unreadableMirrorIdentities) {
        result.unreadableMirrorIdentities ??= new Set();
        for (const identity of committed.unreadableMirrorIdentities) {
          result.unreadableMirrorIdentities.add(identity);
        }
      }
      result.userMessageReceipts.push(...committed.userMessageReceipts);
    }
  };

  let batch: MirroredAgentMessage[] = [];
  let batchBytes = 0;
  const flush = async () => {
    await write(batch);
    batch = [];
    batchBytes = 0;
  };
  try {
    for (const message of params.messages) {
      if (!isMirroredAgentMessage(message)) {
        continue;
      }
      const identity = readMirrorIdentity(message);
      if (identity && omittedMirrorIdentities.has(identity)) {
        await flush();
        advanceOmission(message);
        continue;
      }
      let bytes: number;
      try {
        bytes = Buffer.byteLength(JSON.stringify(message), "utf8");
      } catch (error) {
        if (readMirrorCapacityFailure(error) !== "too-large") {
          throw error;
        }
        bytes = Infinity;
      }
      if (
        batch.length >= (state.maxBatchMessages ?? MAX_MIRROR_BATCH_MESSAGES) ||
        batchBytes + bytes > MAX_MIRROR_BATCH_BYTES
      ) {
        await flush();
      }
      batch.push(message);
      batchBytes += bytes;
    }
    await write(batch);
  } finally {
    if (omitted > 0) {
      embeddedAgentLog.warn("omitted oversized codex app-server transcript messages", {
        runId: params.runId,
        sessionId: params.sessionId,
        omitted,
      });
    }
  }
  result.assistantMirrorIdentitiesOwned = [...owned];
  if (omittedMirrorIdentities.size > 0) {
    result.omittedMirrorIdentities = omittedMirrorIdentities;
  }
  return result;
}

async function mirrorBatch(
  params: MirrorParams,
  messages: MirroredAgentMessage[],
  taint: { tainted: boolean },
): Promise<CodexAppServerTranscriptMirrorResult> {
  const candidates = messages.map((source) => {
    const message = { ...source };
    const assistantItemIds = takeCodexAssistantItemIds(message);
    const dedupeIdentity = buildCodexMirrorDedupeIdentity(message);
    const sourceFingerprint = fingerprintCodexMirrorSourceMessage(message);
    const sourceUserIdempotencyKey =
      message.role === "user"
        ? normalizeOptionalString("idempotencyKey" in message ? message.idempotencyKey : undefined)
        : undefined;
    // Gateway-owned user keys keep optimistic client rows stable. Other rows use
    // the provider mirror identity so retries find the exact logical message.
    const idempotencyKey =
      sourceUserIdempotencyKey ??
      (params.idempotencyScope
        ? buildCodexMirrorIdempotencyKey(params.idempotencyScope, dedupeIdentity)
        : undefined);
    return { dedupeIdentity, idempotencyKey, message, sourceFingerprint, assistantItemIds };
  });
  const candidateIdempotencyKeys = candidates.flatMap(({ idempotencyKey }) =>
    idempotencyKey ? [idempotencyKey] : [],
  );
  const transcriptTarget = resolveCodexMirrorTranscriptTarget(params);
  const publishCommitted = async (update: {
    lifecycleRevision?: string;
    messageId: string;
    message: AgentMessage;
    messageSeq?: number;
    assistantItemIds?: readonly string[];
  }) => {
    try {
      // Commentary and tool rows share the turn but cannot claim terminal ownership.
      const terminalOwner = params.terminalAssistantOwner;
      const terminalRunId =
        update.message.role === "assistant" &&
        terminalOwner &&
        readMirrorIdentity(update.message) === terminalOwner.mirrorIdentity
          ? terminalOwner.runId
          : undefined;
      await publishSessionTranscriptUpdateByIdentity({
        ...transcriptTarget,
        update: {
          ...update,
          ...(params.agentId ? { agentId: params.agentId } : {}),
          ...(terminalRunId ? { runId: terminalRunId } : {}),
          sessionKey: transcriptTarget.sessionKey,
        },
      });
    } catch (error) {
      // A failed notification cannot turn a committed row into a retryable write.
      embeddedAgentLog.warn("failed to publish codex app-server transcript update", {
        error: formatErrorMessage(error),
      });
    }
  };
  // A queued terminal must still match its prepared outcome before committing.
  // Publication may trigger Stop afterward; that cannot erase a committed receipt.
  const assertWritable = composeSessionTranscriptWriteAssertion([
    params.assertCurrent,
    params.assertWriteCurrent,
  ]);
  assertWritable();
  const result = await withCodexSessionTranscriptMirrorWrite(
    {
      ...transcriptTarget,
      config: params.config,
      ...(params.assertCurrent || params.assertWriteCurrent
        ? { assertCurrent: assertWritable }
        : {}),
    },
    async (transcript) => {
      assertWritable();
      const nextAssistantMirrorIdentitiesOwned = new Set<string>();
      const recordAssistantOwnership = (identity: string) => {
        nextAssistantMirrorIdentitiesOwned.add(identity);
        params.onAssistantMessageOwned?.(identity);
      };
      const nextAnchorsByMirrorIdentity = new Map<string, TranscriptEntryAnchor>();
      const nextMessagesPresent: MirroredAgentMessage[] = [];
      const unreadableMirrorIdentities = new Set<string>();
      const nextUserMessageReceipts: MirroredUserMessageReceipt[] = [];
      const mirrorFacts = await transcript.readMessageFacts({
        idempotencyKeys: candidateIdempotencyKeys,
      });
      assertWritable();
      for (const {
        dedupeIdentity,
        idempotencyKey,
        message,
        sourceFingerprint,
        assistantItemIds,
      } of candidates) {
        const sourceMessage = applyCodexTranscriptTaint(message, taint);
        const mirrorIdentity = readMirrorIdentity(message);
        const ownsRun = Boolean(
          params.runId &&
          (!params.runMirrorIdentityPrefix ||
            mirrorIdentity?.startsWith(params.runMirrorIdentityPrefix)),
        );
        const terminalOwner = params.terminalAssistantOwner;
        const ownsTerminal = Boolean(
          ownsRun && terminalOwner && mirrorIdentity === terminalOwner.mirrorIdentity,
        );
        const withRunOwnership = (candidate: AgentMessage) =>
          ownsRun && params.runId
            ? attachCodexMirrorRunId(
                candidate,
                params.runId,
                ownsTerminal,
                terminalOwner?.settlementWarning,
              )
            : candidate;
        const withAttestation = (candidate: AgentMessage) => ({
          ...attachCodexMirrorAttestation(candidate, sourceFingerprint),
          ...(idempotencyKey ? { idempotencyKey } : {}),
        });
        const transcriptMessage = withAttestation(withRunOwnership(sourceMessage));
        if (idempotencyKey && mirrorFacts.existingIdempotencyKeys.has(idempotencyKey)) {
          const persistedMessage = mirrorFacts.messagesByIdempotencyKey.get(idempotencyKey);
          const persistedAnchor = mirrorFacts.anchorsByIdempotencyKey.get(idempotencyKey);
          if (persistedMessage === undefined) {
            unreadableMirrorIdentities.add(dedupeIdentity);
          }
          if (persistedMessage && isMirroredAgentMessage(persistedMessage)) {
            nextMessagesPresent.push(persistedMessage);
            if (
              assistantItemIds &&
              persistedAnchor &&
              readCodexMirrorSourceFingerprint(persistedMessage) === sourceFingerprint
            ) {
              await publishCommitted({
                messageId: persistedAnchor.entryId,
                messageSeq: persistedAnchor.activeMessagePosition + 1,
                message: persistedMessage,
                assistantItemIds,
              });
            }
            if (persistedMessage.role === "user" && persistedAnchor) {
              nextUserMessageReceipts.push({
                anchor: persistedAnchor,
                appended: false,
                message: persistedMessage,
              });
            }
          }
          if (persistedAnchor) {
            nextAnchorsByMirrorIdentity.set(dedupeIdentity, persistedAnchor);
          }
          if (message.role === "assistant") {
            recordAssistantOwnership(dedupeIdentity);
          }
          continue;
        }
        assertWritable();
        const preparedUserMessage =
          transcriptMessage.role === "user"
            ? {
                ...transcriptMessage,
                __openclaw: { ...Reflect.get(transcriptMessage, "__openclaw") },
              }
            : undefined;
        if (preparedUserMessage?.["__openclaw"].humanMentions !== undefined) {
          // Hooks cannot move a selection by mutating the original text or spans in place.
          preparedUserMessage.content = structuredClone(preparedUserMessage.content);
          preparedUserMessage["__openclaw"].humanMentions = structuredClone(
            preparedUserMessage["__openclaw"].humanMentions,
          );
        }
        const asyncSourceText =
          message.role === "assistant" && message.openclawAsyncDelivery
            ? readMirroredAssistantText(message)
            : undefined;
        const nextMessage = runAgentHarnessBeforeMessageWriteHook({
          message: transcriptMessage,
          agentId: params.agentId,
          sessionKey: params.sessionKey,
          skipBeforeMessageWriteHooks: params.skipBeforeMessageWriteHooks,
          // Only this turn's terminal row belongs to the outer attachment dispatcher.
          prepareAssistantTranscriptMessage: ownsTerminal
            ? params.prepareAssistantTranscriptMessage
            : undefined,
        });
        if (!nextMessage) {
          if (message.role === "assistant") {
            // A transcript hook deliberately blocked this logical assistant row.
            // Treat that as an authoritative persistence decision so delivery
            // does not bypass the hook with a fallback mirror.
            recordAssistantOwnership(dedupeIdentity);
          }
          continue;
        }
        const restoredMessage = restorePreparedUserTurnOperationalMetaForRuntime({
          runtimeMessage: nextMessage,
          preparedMessage: preparedUserMessage,
        });
        let messageToAppend = withAttestation(restoredMessage);
        if (mirrorIdentity) {
          // Hooks may replace the whole message. Restore the provider-owned
          // identity so retries cannot turn a stale idempotency hit into evidence.
          messageToAppend = attachCodexMirrorIdentity(messageToAppend, mirrorIdentity);
        }
        messageToAppend = withRunOwnership(messageToAppend);
        if (message.role === "assistant" && message.openclawAsyncDelivery) {
          // Async delivery ownership is provider-authored. Whole-message hooks may
          // rewrite content, but must not turn the durable row into a terminal answer.
          // Controls must not re-expose source text that a hook rewrote or redacted.
          const questions =
            isMirroredAgentMessage(messageToAppend) &&
            readMirroredAssistantText(messageToAppend) === asyncSourceText
              ? readCodexAsyncQuestions(messageToAppend.openclawAsyncDelivery?.questions)
              : undefined;
          messageToAppend = Object.assign(messageToAppend, {
            openclawAsyncDelivery: {
              itemId: message.openclawAsyncDelivery.itemId,
              ...(questions ? { questions } : {}),
            },
          });
        }
        // Whole-message hooks can replace metadata, but cannot erase source-owned taint.
        messageToAppend = applyCodexTranscriptTaint(messageToAppend, taint);
        messageToAppend = projectAgentHarnessTranscriptMessageForDisplay({
          hidden: message.display === false,
          message: messageToAppend,
        });
        if (Buffer.byteLength(JSON.stringify(messageToAppend), "utf8") > MAX_MIRROR_MESSAGE_BYTES) {
          throw new CodexMirrorPayloadTooLargeError();
        }
        assertWritable();
        const {
          lifecycleRevision,
          messageSeq,
          result: appended,
        } = await transcript.appendMessageWithMessageSequence({
          message: messageToAppend,
          // Preliminary facts avoid hooks and payload work on normal retries.
          // SQLite repeats this lookup under BEGIN IMMEDIATE for cross-process safety.
          idempotencyLookup: "scan",
          cwd: params.cwd,
        });
        // A committed candidate remains owned even if the post-write authority check fails.
        if (appended && message.role === "assistant") {
          recordAssistantOwnership(dedupeIdentity);
        }
        if (!appended) {
          params.assertCurrent?.();
          continue;
        }
        const { messageId, message: appendedMessage } = appended;
        if (isMirroredAgentMessage(appendedMessage)) {
          nextMessagesPresent.push(appendedMessage);
          if (idempotencyKey) {
            mirrorFacts.messagesByIdempotencyKey.set(idempotencyKey, appendedMessage);
          }
        }
        if (appended.anchor) {
          nextAnchorsByMirrorIdentity.set(dedupeIdentity, appended.anchor);
        }
        if (appendedMessage.role === "user" && appended.anchor) {
          nextUserMessageReceipts.push({
            anchor: appended.anchor,
            appended: appended.appended,
            message: appendedMessage,
          });
        }
        const committedItemIds =
          isMirroredAgentMessage(appendedMessage) &&
          readCodexMirrorSourceFingerprint(appendedMessage) === sourceFingerprint
            ? assistantItemIds
            : undefined;
        if (appended.appended || committedItemIds) {
          await publishCommitted({
            lifecycleRevision,
            messageId,
            message: appendedMessage,
            ...(messageSeq !== undefined ? { messageSeq } : {}),
            ...(committedItemIds ? { assistantItemIds: committedItemIds } : {}),
          });
        }
        params.assertCurrent?.();
        if (idempotencyKey) {
          mirrorFacts.existingIdempotencyKeys.add(idempotencyKey);
          if (appended.anchor) {
            mirrorFacts.anchorsByIdempotencyKey.set(idempotencyKey, appended.anchor);
          }
        }
      }
      return {
        assistantMirrorIdentitiesOwned: [...nextAssistantMirrorIdentitiesOwned],
        anchorsByMirrorIdentity: nextAnchorsByMirrorIdentity,
        messagesPresent: nextMessagesPresent,
        ...(unreadableMirrorIdentities.size > 0 ? { unreadableMirrorIdentities } : {}),
        userMessageReceipts: nextUserMessageReceipts,
      };
    },
  );
  params.assertCurrent?.();
  return result;
}

function resolveCodexMirrorTranscriptTarget(params: {
  agentId?: string;
  sessionId: string;
  sessionKey?: string;
  storePath?: string;
}): SessionTranscriptTargetParams {
  const sessionKey = params.sessionKey?.trim();
  const storePath = params.storePath?.trim();
  if (!sessionKey || !storePath) {
    throw new Error("Codex transcript mirror requires a runtime session identity");
  }
  return {
    ...(params.agentId ? { agentId: params.agentId } : {}),
    sessionId: params.sessionId,
    sessionKey,
    storePath,
  };
}
