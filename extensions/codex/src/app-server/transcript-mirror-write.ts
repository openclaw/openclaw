import { Buffer } from "node:buffer";
import {
  embeddedAgentLog,
  projectAgentHarnessTranscriptMessageForDisplay,
  restorePreparedUserTurnOperationalMetaForRuntime,
  runAgentHarnessBeforeMessageWriteHook,
  type AgentMessage,
  type EmbeddedRunAttemptParamsV2 as EmbeddedRunAttemptParams,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { applyAssistantDeliveryDirectives } from "openclaw/plugin-sdk/codex-session-transcript-runtime";
import { collectErrorGraphCandidates } from "openclaw/plugin-sdk/error-runtime";
import { getGlobalHookRunner } from "openclaw/plugin-sdk/plugin-runtime";
import {
  composeSessionTranscriptWriteAssertion,
  createSessionTurnHistory,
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
  anchorsByMirrorIdentity: Map<string, TranscriptEntryAnchor>;
  messagesPresent: MirroredAgentMessage[];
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
/** Up to eight chats share one save, so a full group stays within one ordinary batch. */
const MAX_GROUPED_CHAT_BYTES = MAX_MIRROR_BATCH_BYTES / 8;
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
  alone?: boolean;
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
  idempotencyScope: string;
  runId?: string;
  runMirrorIdentityPrefix?: string;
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
  const result: CodexAppServerTranscriptMirrorResult = {
    anchorsByMirrorIdentity: new Map(),
    messagesPresent: [],
    userMessageReceipts: [],
  };
  const state: CodexCheckpointMirrorState = params.checkpoint?.state ?? { tainted: false };
  const omittedMirrorIdentities = params.omittedMirrorIdentities ?? new Set<string>();
  let omitted = 0;
  const advance = (count: number) => {
    state.retryingSingleton = false;
    state.alone = false;
    params.checkpoint?.advance(count);
  };
  const advanceOmission = (message: MirroredAgentMessage) => {
    applyCodexTranscriptTaint(message, state);
    advance(1);
  };
  const skip = (message: MirroredAgentMessage) => {
    const identity = readMirrorIdentity(message);
    if (identity) {
      omittedMirrorIdentities.add(identity);
    }
    omitted++;
    advanceOmission(message);
  };
  const write = async (batch: MirroredAgentMessage[], bytes = Infinity): Promise<void> => {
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
    try {
      // A write hook must run once per message, after the lookup for one that is already saved.
      const grouped = Boolean(
        params.checkpoint &&
        !state.alone &&
        bytes <= MAX_GROUPED_CHAT_BYTES &&
        (params.skipBeforeMessageWriteHooks ||
          !getGlobalHookRunner()?.hasHooks("before_message_write")),
      );
      state.alone = true;
      for (const { anchor, appended, message } of await save(params, batch, nextTaint, grouped)) {
        if (!isMirroredAgentMessage(message)) {
          continue;
        }
        result.messagesPresent.push(message);
        const identity = readMirrorIdentity(message);
        if (identity && anchor) {
          result.anchorsByMirrorIdentity.set(identity, anchor);
        }
        if (message.role === "user" && anchor) {
          result.userMessageReceipts.push({ anchor, appended, message });
        }
      }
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
    advance(batch.length);
  };

  let batch: MirroredAgentMessage[] = [];
  let batchBytes = 0;
  const flush = async () => {
    await write(batch, batchBytes);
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
    await flush();
  } finally {
    if (omitted > 0) {
      embeddedAgentLog.warn("omitted oversized codex app-server transcript messages", {
        runId: params.runId,
        sessionId: params.sessionId,
        omitted,
      });
    }
  }
  if (omittedMirrorIdentities.size > 0) {
    result.omittedMirrorIdentities = omittedMirrorIdentities;
  }
  return result;
}

type MirrorCandidate = ReturnType<typeof createMirrorCandidate>;

function createMirrorCandidate(params: MirrorParams, source: MirroredAgentMessage) {
  const message = { ...source };
  const assistantItemIds = takeCodexAssistantItemIds(message);
  const sourceFingerprint = fingerprintCodexMirrorSourceMessage(message);
  const idempotencyKey =
    (message.role === "user"
      ? normalizeOptionalString("idempotencyKey" in message ? message.idempotencyKey : undefined)
      : undefined) ??
    buildCodexMirrorIdempotencyKey(
      params.idempotencyScope,
      buildCodexMirrorDedupeIdentity(message),
    );
  return { idempotencyKey, message, sourceFingerprint, assistantItemIds };
}

export function isSavedAnswerIdentity(identity: string | undefined, prefix = ""): boolean {
  return Boolean(prefix && identity?.startsWith(`${prefix}assistant:`));
}

function prepareMirrorMessage(
  params: MirrorParams,
  { idempotencyKey, message, sourceFingerprint }: MirrorCandidate,
  sourceMessage: AgentMessage,
  taint: { tainted: boolean },
): (AgentMessage & { idempotencyKey: string }) | undefined {
  const mirrorIdentity = readMirrorIdentity(message);
  const ownsRun = Boolean(
    params.runId &&
    (!params.runMirrorIdentityPrefix || mirrorIdentity?.startsWith(params.runMirrorIdentityPrefix)),
  );
  const terminalOwner = params.terminalAssistantOwner;
  const ownsTerminal = Boolean(
    ownsRun && terminalOwner && mirrorIdentity === terminalOwner.mirrorIdentity,
  );
  const prepare = params.prepareAssistantTranscriptMessage;
  const prepareAnswer: typeof prepare =
    ownsRun && isSavedAnswerIdentity(mirrorIdentity, params.runMirrorIdentityPrefix)
      ? prepare &&
        ((answer, sourceText) => ({
          ...prepare({ ...answer, stopReason: "stop", endTurn: false }, sourceText),
          stopReason: answer.stopReason,
          endTurn: answer.endTurn,
          display: Reflect.get(answer, "display"),
        }))
      : undefined;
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
    idempotencyKey,
  });
  const transcriptMessage = withAttestation(withRunOwnership(sourceMessage));
  const preparedUserMessage =
    transcriptMessage.role === "user"
      ? {
          ...transcriptMessage,
          __openclaw: { ...Reflect.get(transcriptMessage, "__openclaw") },
        }
      : undefined;
  if (preparedUserMessage?.["__openclaw"].humanMentions !== undefined) {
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
    prepareAssistantTranscriptMessage: ownsTerminal ? prepare : prepareAnswer,
  });
  if (!nextMessage) {
    return undefined;
  }
  const restoredMessage = restorePreparedUserTurnOperationalMetaForRuntime({
    runtimeMessage: nextMessage,
    preparedMessage: preparedUserMessage,
  });
  let messageToAppend: AgentMessage = withAttestation(restoredMessage);
  if (mirrorIdentity) {
    messageToAppend = attachCodexMirrorIdentity(messageToAppend, mirrorIdentity);
  }
  messageToAppend = withRunOwnership(messageToAppend);
  if (message.role === "assistant" && message.openclawAsyncDelivery) {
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
  messageToAppend = applyCodexTranscriptTaint(messageToAppend, taint);
  messageToAppend = projectAgentHarnessTranscriptMessageForDisplay({
    hidden: message.display === false,
    // A write hook may rebuild the message without the projector's marker.
    privateCompletion: Reflect.get(message, "excludeFromContext") === true,
    message: messageToAppend,
  });
  if (messageToAppend.role === "assistant") {
    messageToAppend = applyAssistantDeliveryDirectives(structuredClone(messageToAppend));
  }
  if (Buffer.byteLength(JSON.stringify(messageToAppend), "utf8") > MAX_MIRROR_MESSAGE_BYTES) {
    throw new CodexMirrorPayloadTooLargeError();
  }
  return { ...messageToAppend, idempotencyKey };
}

async function save(
  params: MirrorParams,
  messages: MirroredAgentMessage[],
  taint: { tainted: boolean },
  grouped: boolean,
) {
  const target = resolveCodexMirrorTranscriptTarget(params);
  const source = composeSessionTranscriptWriteAssertion([
    params.assertCurrent,
    params.assertWriteCurrent,
  ]);
  source();
  const candidates: MirrorCandidate[] = [];
  const positions = new Map<unknown, number>();
  for (const message of messages) {
    const candidate = createMirrorCandidate(params, message);
    if (!positions.has(candidate.idempotencyKey)) {
      positions.set(candidate.idempotencyKey, candidates.push(candidate) - 1);
    }
  }
  const read = (message: unknown) => {
    const index = positions.get(asOptionalRecord(message)?.idempotencyKey);
    return index === undefined ? undefined : { index, candidate: candidates[index]! };
  };
  let tainted = 0;
  const taintThrough = (end: number) => {
    let message: AgentMessage | undefined;
    for (; tainted < end; tainted++) {
      message = applyCodexTranscriptTaint(candidates[tainted]!.message, taint);
    }
    return message;
  };
  const prepare = (message: AgentMessage & { idempotencyKey: string }) => {
    const { index, candidate } = read(message)!;
    const prepared = prepareMirrorMessage(
      params,
      candidate,
      taintThrough(index + 1) ?? candidate.message,
      taint,
    );
    const identity = readMirrorIdentity(candidate.message);
    if (!prepared && identity && isSavedAnswerIdentity(identity, params.runMirrorIdentityPrefix)) {
      params.omittedMirrorIdentities?.add(identity);
    }
    return prepared;
  };
  const itemIds = (message: unknown) => {
    const candidate = read(message)?.candidate;
    return candidate &&
      // SAFETY: The shared history only reports the messages this call supplied.
      readCodexMirrorSourceFingerprint(message as AgentMessage) === candidate.sourceFingerprint
      ? (candidate.assistantItemIds ?? (params.checkpoint ? [] : undefined))
      : undefined;
  };
  const owner = params.terminalAssistantOwner;
  const history = createSessionTurnHistory({
    ...target,
    config: params.config,
    cwd: params.cwd,
    source,
    runId: messages.some((message) => readMirrorIdentity(message) === owner?.mirrorIdentity)
      ? owner?.runId
      : undefined,
  });
  const keyed = candidates.map(({ idempotencyKey, message }) =>
    Object.assign({}, message, { idempotencyKey }),
  );
  const saved = grouped
    ? await history.append(
        keyed.flatMap((message) => prepare(message) ?? []),
        { itemIds, onlyUnsaved: true },
      )
    : await history.append<AgentMessage & { idempotencyKey: string }>(keyed, {
        itemIds,
        prepare,
        independent: true,
      });
  taintThrough(candidates.length);
  params.assertCurrent?.();
  return saved;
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
