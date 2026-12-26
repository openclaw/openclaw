import {
  deliverAgentHarnessUserInputPrompt,
  embeddedAgentLog,
  formatErrorMessage,
  projectAgentHarnessTranscriptMessageForDisplay,
  type AgentMessage,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  type ContextHandoffRecord,
  createNativeSessionBindingScope,
  withContextHandoff,
} from "openclaw/plugin-sdk/agent-harness-session-runtime";
import type { AssistantMessage } from "openclaw/plugin-sdk/llm";
import type {
  TranscriptEntryAnchor,
  SessionTranscriptWriteLockParams,
} from "openclaw/plugin-sdk/session-transcript-runtime";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { CodexRunAttemptParams } from "./attempt-params.js";
import type { AttemptSettlementWarning, EmbeddedRunAttemptResult } from "./attempt-terminal.js";
import type { CodexAsyncDeliverySettlement } from "./event-projector-options.js";
import type { CodexThread } from "./protocol.js";
import { projectBoundedCodexThreadHistory } from "./transcript-history-projection.js";
import {
  fingerprintCodexMirrorSourceMessage,
  isMirroredAgentMessage,
  readCodexMirrorSourceFingerprint,
  type MirroredAgentMessage,
} from "./transcript-mirror-attestation.js";
import {
  mirror,
  readMirroredAssistantText,
  type CodexAppServerTranscriptMirrorResult,
  type MirroredUserMessageReceipt,
} from "./transcript-mirror-write.js";
import {
  attachCodexMirrorIdentity,
  attachUpstreamUserText,
  readMirrorIdentity,
} from "./upstream-prompt-provenance.js";
import {
  buildResolvedCodexUserPromptMessage,
  resolveFinalCodexMirrorMessages,
} from "./user-prompt-message.js";

type UserMessagePersistenceNotifier = (receipt: MirroredUserMessageReceipt) => void;

export async function importCodexThreadHistoryToTranscript(params: {
  assertCurrent?: () => void;
  thread: CodexThread;
  throughTurnId: string | null;
  storePath: string;
  sessionId: string;
  sessionKey: string;
  agentId?: string;
  cwd?: string;
  modelProvider?: string | null;
  config?: SessionTranscriptWriteLockParams["config"];
}): Promise<void> {
  const { transcriptMessages } = projectBoundedCodexThreadHistory({
    thread: params.thread,
    throughTurnId: params.throughTurnId,
    importedAt: Date.now(),
    ...(params.modelProvider ? { modelProvider: params.modelProvider } : {}),
  });
  if (transcriptMessages.length > 0) {
    await mirror({
      assertCurrent: params.assertCurrent,
      storePath: params.storePath,
      sessionId: params.sessionId,
      sessionKey: params.sessionKey,
      ...(params.agentId ? { agentId: params.agentId } : {}),
      ...(params.cwd ? { cwd: params.cwd } : {}),
      ...(params.config ? { config: params.config } : {}),
      messages: transcriptMessages,
      idempotencyScope: `codex-app-server:${params.thread.id}:history`,
    });
  }
}

async function mirrorBestEffort(params: {
  assertWriteCurrent?: () => void;
  /** The switch view this turn seeded; the terminal reply records it. */
  contextHandoff?: ContextHandoffRecord;
  settlementWarning?: AttemptSettlementWarning;
  params: CodexRunAttemptParams;
  agentId?: string;
  notifyUserMessagePersisted: UserMessagePersistenceNotifier;
  result: EmbeddedRunAttemptResult;
  part?: "work" | "terminal";
  sessionKey?: string;
  cwd: string;
  threadId: string;
  turnId: string;
  omittedMirrorIdentities?: Set<string>;
}): Promise<{
  assistantTranscriptOwned: boolean;
  assistantTranscriptIdempotencyKey?: string;
  terminalAnchor?: TranscriptEntryAnchor;
  mirroredMessages: MirroredAgentMessage[];
}> {
  if (!params.params.sessionTarget) {
    return { assistantTranscriptOwned: false, mirroredMessages: [] };
  }
  try {
    const normalized = await resolveFinalCodexMirrorMessages({
      params: params.params,
      messagesSnapshot: params.result.messagesSnapshot,
      turnId: params.turnId,
    });
    const assistantMirrorIdentity = `${params.turnId}:assistant`;
    const messages = params.part
      ? normalized.filter(
          (message) =>
            (readMirrorIdentity(message) === assistantMirrorIdentity) ===
            (params.part === "terminal"),
        )
      : normalized;
    const recorder = params.params.userTurnTranscriptRecorder;
    const { contextHandoff } = params;
    const prepare = params.params.prepareAssistantTranscriptMessage;
    const admittedPromptIdentity = recorder?.getAdmissionReceipt()
      ? `${params.turnId}:prompt`
      : undefined;
    const admittedPrompt = admittedPromptIdentity ? recorder?.getPersistedMessage?.() : undefined;
    params.assertWriteCurrent?.();
    const mirrorResult = await mirror({
      assertWriteCurrent: params.assertWriteCurrent,
      agentId: params.agentId,
      sessionKey: params.sessionKey,
      sessionId: params.params.sessionId,
      storePath: params.params.sessionTarget?.storePath,
      cwd: params.cwd,
      messages: admittedPromptIdentity
        ? messages.filter((message) => readMirrorIdentity(message) !== admittedPromptIdentity)
        : messages,
      idempotencyScope: `codex-app-server:${params.threadId}`,
      runId: params.params.runId,
      runMirrorIdentityPrefix: `${params.turnId}:`,
      omittedMirrorIdentities: params.omittedMirrorIdentities,
      terminalAssistantOwner:
        params.params.deferTerminalLifecycle && params.result.terminal.kind === "failed"
          ? undefined
          : {
              mirrorIdentity: `${params.turnId}:assistant`,
              runId: params.params.runId,
              settlementWarning: params.settlementWarning,
            },
      prepareAssistantTranscriptMessage: contextHandoff
        ? (message, sourceText) =>
            withContextHandoff(prepare ? prepare(message, sourceText) : message, contextHandoff)
        : prepare,
      config: params.params.config,
    });
    for (const receipt of mirrorResult.userMessageReceipts) {
      try {
        params.notifyUserMessagePersisted(receipt);
      } catch (error) {
        embeddedAgentLog.warn("failed to notify codex app-server user-message persistence", {
          error: formatErrorMessage(error),
        });
      }
    }
    const expectedFingerprints = new Map(
      messages.flatMap((message) => {
        if (!isMirroredAgentMessage(message)) {
          return [];
        }
        const identity = readMirrorIdentity(message);
        return identity && !mirrorResult.omittedMirrorIdentities?.has(identity)
          ? [[identity, fingerprintCodexMirrorSourceMessage(message)] as const]
          : [];
      }),
    );
    const mirroredMessages = [
      ...(admittedPrompt ? [admittedPrompt] : []),
      ...mirrorResult.messagesPresent,
    ].filter((message) => {
      const identity = readMirrorIdentity(message);
      const expectedFingerprint = identity ? expectedFingerprints.get(identity) : undefined;
      return (
        expectedFingerprint !== undefined &&
        readCodexMirrorSourceFingerprint(message) === expectedFingerprint
      );
    });
    const assistantTranscriptMessage = mirroredMessages.find(
      (message) => readMirrorIdentity(message) === assistantMirrorIdentity,
    );
    const assistantTranscriptOwned = Boolean(
      assistantTranscriptMessage &&
      mirrorResult.assistantMirrorIdentitiesOwned.includes(assistantMirrorIdentity),
    );
    const assistantTranscriptIdempotencyKey = normalizeOptionalString(
      (assistantTranscriptMessage as { idempotencyKey?: unknown } | undefined)?.idempotencyKey,
    );
    const terminalMessage = mirroredMessages.at(-1);
    const terminalMirrorIdentity = terminalMessage
      ? readMirrorIdentity(terminalMessage)
      : undefined;
    const terminalAnchor =
      (terminalMirrorIdentity
        ? mirrorResult.anchorsByMirrorIdentity.get(terminalMirrorIdentity)
        : undefined) ?? (params.part === "terminal" ? undefined : recorder?.getAdmissionReceipt());
    return {
      assistantTranscriptOwned,
      ...(assistantTranscriptIdempotencyKey ? { assistantTranscriptIdempotencyKey } : {}),
      ...(terminalAnchor ? { terminalAnchor } : {}),
      mirroredMessages,
    };
  } catch (error) {
    embeddedAgentLog.warn("failed to mirror codex app-server transcript", {
      error: formatErrorMessage(error),
      runId: params.params.runId,
      sessionId: params.params.sessionId,
    });
    return { assistantTranscriptOwned: false, mirroredMessages: [] };
  }
}

export function createCodexAppServerUserMessagePersistenceNotifier(
  runParams: CodexRunAttemptParams,
): UserMessagePersistenceNotifier {
  let notified = false;
  return (receipt) => {
    if (notified) {
      return;
    }
    notified = true;
    runParams.userTurnTranscriptRecorder?.markRuntimePersisted(
      receipt.message,
      receipt.anchor,
      receipt,
    );
    runParams.userTurnTranscriptRecorder?.markSentToProvider?.();
    try {
      runParams.onUserMessagePersisted?.(receipt.message);
    } catch (error) {
      embeddedAgentLog.warn("codex app-server user persistence notification failed", {
        error: formatErrorMessage(error),
      });
    }
  };
}

export async function mirrorPromptAtTurnStartBestEffort(params: {
  params: CodexRunAttemptParams;
  agentId?: string;
  notifyUserMessagePersisted: UserMessagePersistenceNotifier;
  sessionKey?: string;
  cwd: string;
  threadId: string;
  turnId: string;
  upstreamUserText: string;
}): Promise<void> {
  if (params.params.suppressNextUserMessagePersistence || !params.params.sessionTarget) {
    return;
  }
  try {
    const mirrorPromise = (async () => {
      const userPromptMessage = projectAgentHarnessTranscriptMessageForDisplay({
        hidden: params.params.privateCompletion === true || params.params.trigger === "memory",
        inputProvenance: params.params.inputProvenance,
        message: attachUpstreamUserText(
          attachCodexMirrorIdentity(
            await buildResolvedCodexUserPromptMessage(params.params),
            `${params.turnId}:prompt`,
          ),
          params.upstreamUserText,
        ),
      });
      const recorder = params.params.userTurnTranscriptRecorder;
      const annotate = params.params.hostCapabilities.annotateCurrentUserTurn;
      if (annotate) {
        const entryId = recorder?.getAdmissionReceipt()?.entryId;
        try {
          await annotate({
            mirrorIdentity: `${params.turnId}:prompt`,
            upstreamUserText: params.upstreamUserText,
            mirrorOrigin: "codex-app-server",
            mirrorSourceFingerprint: fingerprintCodexMirrorSourceMessage(userPromptMessage),
          });
        } catch (error) {
          if (
            !entryId ||
            recorder !== params.params.userTurnTranscriptRecorder ||
            recorder?.isBlocked() ||
            recorder?.getAdmissionReceipt()?.entryId !== entryId
          ) {
            throw error;
          }
          embeddedAgentLog.warn("failed to annotate codex app-server prompt at turn start", {
            error: formatErrorMessage(error),
            runId: params.params.runId,
            sessionId: params.params.sessionId,
          });
        }
      }
      const admission = recorder?.getAdmissionReceipt();
      if (admission) {
        const message = recorder?.getPersistedMessage?.();
        if (message) {
          params.params.hostCapabilities.assertActive();
          params.notifyUserMessagePersisted({ anchor: admission, appended: false, message });
        }
        return;
      }
      const mirrorResult = await mirror({
        assertCurrent: createNativeSessionBindingScope(params.params.hostCapabilities.assertActive)
          .assertLegacyCurrent,
        agentId: params.agentId,
        sessionKey: params.sessionKey,
        sessionId: params.params.sessionId,
        storePath: params.params.sessionTarget?.storePath,
        cwd: params.cwd,
        messages: [userPromptMessage],
        idempotencyScope: `codex-app-server:${params.threadId}`,
        runId: params.params.runId,
        runMirrorIdentityPrefix: `${params.turnId}:`,
        config: params.params.config,
      });
      for (const receipt of mirrorResult.userMessageReceipts) {
        params.notifyUserMessagePersisted(receipt);
      }
    })();
    params.params.userTurnTranscriptRecorder?.markRuntimePersistencePending(mirrorPromise);
    await mirrorPromise;
    const recorder = params.params.userTurnTranscriptRecorder;
    if (recorder?.getPersistedMessage?.()?.["__openclaw"]?.chatSendRuntime?.recordingRevision) {
      await recorder.waitForRuntimePersistence();
    }
  } catch (error) {
    embeddedAgentLog.warn("failed to mirror codex app-server prompt at turn start", {
      error: formatErrorMessage(error),
      runId: params.params.runId,
      sessionId: params.params.sessionId,
    });
  }
}

async function deliverAsyncMessageBestEffort(params: {
  cwd: string;
  params: CodexRunAttemptParams;
  itemId: string;
  message: AgentMessage;
  text: string;
  threadId: string;
  turnId: string;
  omittedMirrorIdentities?: Set<string>;
}): Promise<CodexAsyncDeliverySettlement> {
  const mirrorIdentity = `${params.turnId}:async:${params.itemId}`;
  const deliveryIntentId = `block-reply:v1:codex-app-server:${[
    params.threadId,
    params.turnId,
    params.itemId,
  ]
    .map(encodeURIComponent)
    .join(":")}`;
  const target = params.params.sessionTarget;
  let text: string | undefined;
  let savedDelivery: AssistantMessage["openclawDelivery"];
  let unreadable = false;
  let omitted = params.omittedMirrorIdentities?.has(mirrorIdentity) === true;
  if (target && !omitted) {
    let result: CodexAppServerTranscriptMirrorResult;
    try {
      result = await mirror({
        agentId: target.agentId ?? params.params.agentId,
        sessionId: target.sessionId ?? params.params.sessionId,
        sessionKey: target.sessionKey ?? params.params.sessionKey,
        storePath: target.storePath,
        cwd: params.cwd,
        config: params.params.config,
        messages: [attachCodexMirrorIdentity(params.message, mirrorIdentity)],
        idempotencyScope: `codex-app-server:${params.threadId}`,
        runId: params.params.runId,
        runMirrorIdentityPrefix: `${params.turnId}:`,
        omittedMirrorIdentities: params.omittedMirrorIdentities,
      });
    } catch (error) {
      embeddedAgentLog.warn("failed to persist codex async agent message", {
        error: formatErrorMessage(error),
        itemId: params.itemId,
        runId: params.params.runId,
        threadId: params.threadId,
        turnId: params.turnId,
      });
      return "retry";
    }

    omitted = result.omittedMirrorIdentities?.has(mirrorIdentity) === true;
    unreadable = result.unreadableMirrorIdentities?.has(mirrorIdentity) === true;
    if (!omitted && !result.assistantMirrorIdentitiesOwned.includes(mirrorIdentity)) {
      return "retry";
    }
    const persisted = result.messagesPresent.find(
      (message) => readMirrorIdentity(message) === mirrorIdentity,
    );
    savedDelivery = persisted?.role === "assistant" ? persisted.openclawDelivery : undefined;
    text = readMirroredAssistantText(persisted) ?? (savedDelivery ? "" : undefined);
  } else if (!omitted) {
    if (!params.params.onBlockReply) {
      return "retry";
    }
    text = params.text;
  }

  const replyText = omitted
    ? "OpenClaw couldn’t deliver a Codex update after a problem saving it to chat history."
    : unreadable
      ? "OpenClaw couldn’t load a saved Codex update to send it here."
      : text;
  const onBlockReply = params.params.onBlockReply;
  if (onBlockReply && replyText !== undefined) {
    try {
      await deliverAgentHarnessUserInputPrompt(
        { onBlockReply: (payload) => onBlockReply(payload, { deliveryIntentId }) },
        [],
        { intro: replyText, delivery: savedDelivery },
      );
    } catch (error) {
      const warning = target
        ? "failed to deliver persisted codex async agent message"
        : "failed to deliver codex async agent message";
      embeddedAgentLog.warn(
        omitted || unreadable ? "failed to deliver codex async storage notice" : warning,
        {
          error: formatErrorMessage(error),
          itemId: params.itemId,
          runId: params.params.runId,
          threadId: params.threadId,
          turnId: params.turnId,
        },
      );
      return "retry";
    }
  }
  return "settled";
}

export const codexTranscriptMirrorRuntime = {
  deliverAsyncMessageBestEffort,
  mirror,
  mirrorBestEffort,
};
