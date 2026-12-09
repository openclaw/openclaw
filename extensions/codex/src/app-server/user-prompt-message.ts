import type { AgentMessage } from "openclaw/plugin-sdk/agent-harness-runtime";
import { projectAgentHarnessTranscriptMessageForDisplay } from "openclaw/plugin-sdk/agent-harness-runtime";
import { asDateTimestampMs } from "openclaw/plugin-sdk/number-runtime";
import {
  asOptionalRecord,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import type { CodexRunAttemptParams } from "./attempt-params.js";
import {
  attachCodexMirrorIdentity,
  attachUpstreamUserText,
  readMirrorIdentity,
  readUpstreamUserText,
} from "./upstream-prompt-provenance.js";

type MirroredUserMessage = Extract<AgentMessage, { role: "user" }>;

function buildFromPrepared(
  params: CodexRunAttemptParams,
  preparedUserMessage: MirroredUserMessage | undefined,
): MirroredUserMessage {
  const senderId = normalizeOptionalString(params.senderId);
  const senderName = normalizeOptionalString(params.senderName);
  const senderUsername = normalizeOptionalString(params.senderUsername);
  const senderE164 = normalizeOptionalString(params.senderE164);
  const label = senderName ?? senderUsername ?? senderE164 ?? senderId;
  const senderLabel =
    label && senderId && !label.includes(senderId) ? `${label} (${senderId})` : label;
  const sourceChannel = normalizeOptionalString(
    params.inputProvenance?.sourceChannel ?? params.messageChannel ?? params.messageProvider,
  );
  const metadata = {
    timestamp: Date.now(),
    ...(params.inputProvenance ? { provenance: params.inputProvenance } : {}),
    ...(sourceChannel ? { sourceChannel } : {}),
    ...(senderId ? { senderId } : {}),
    ...(senderName ? { senderName } : {}),
    ...(senderUsername ? { senderUsername } : {}),
    ...(senderE164 ? { senderE164 } : {}),
    ...(senderLabel ? { senderLabel } : {}),
  };
  return {
    role: "user",
    ...metadata,
    ...(preparedUserMessage ?? { content: params.transcriptPrompt ?? params.prompt }),
  };
}

export function buildCodexUserPromptMessage(params: CodexRunAttemptParams): MirroredUserMessage {
  return buildFromPrepared(params, params.userTurnTranscriptRecorder?.message);
}

export function promptSnapshot(
  params: CodexRunAttemptParams,
  turnId: string,
  upstreamUserText?: string,
): AgentMessage[] {
  if (params.suppressNextUserMessagePersistence) {
    return [];
  }
  const message = attachCodexMirrorIdentity(
    buildCodexUserPromptMessage(params),
    `${turnId}:prompt`,
  );
  return [upstreamUserText ? attachUpstreamUserText(message, upstreamUserText) : message];
}

export async function buildResolvedCodexUserPromptMessage(
  params: CodexRunAttemptParams,
): Promise<MirroredUserMessage> {
  const recorder = params.userTurnTranscriptRecorder;
  const resolvedMessage = recorder?.getPersistedMessage?.() ?? (await recorder?.resolveMessage());
  return buildFromPrepared(params, resolvedMessage ?? recorder?.message);
}

export async function resolveFinalCodexMirrorMessages(params: {
  params: CodexRunAttemptParams;
  messagesSnapshot: AgentMessage[];
  turnId: string;
}): Promise<AgentMessage[]> {
  if (
    params.params.suppressNextUserMessagePersistence ||
    !params.params.userTurnTranscriptRecorder
  ) {
    return params.messagesSnapshot;
  }
  const previousPrompt = params.messagesSnapshot.find((message) => message.role === "user");
  const resolvedBase = attachCodexMirrorIdentity(
    await buildResolvedCodexUserPromptMessage(params.params),
    `${params.turnId}:prompt`,
  );
  const upstreamUserText = readUpstreamUserText(previousPrompt);
  const resolvedPrompt = upstreamUserText
    ? attachUpstreamUserText(resolvedBase, upstreamUserText)
    : resolvedBase;
  const firstUserIndex = params.messagesSnapshot.findIndex((message) => message.role === "user");
  if (firstUserIndex === -1) {
    return [resolvedPrompt, ...params.messagesSnapshot];
  }
  const messages = params.messagesSnapshot.slice();
  messages[firstUserIndex] = resolvedPrompt;
  return messages;
}

/** Restore host-persisted input to observers without adding a second transcript write. */
export function buildCodexAgentEndMessages(
  params: CodexRunAttemptParams,
  messagesSnapshot: AgentMessage[],
  turnId?: string,
  acceptedSteeringMessages?: readonly AgentMessage[],
): AgentMessage[] {
  let messages = messagesSnapshot;
  // Hook observers need accepted mid-turn inputs even though the model-result
  // snapshot keeps the original transcript read fence. Do not change replay input.
  if (acceptedSteeringMessages?.length) {
    const terminalAssistant = messages.at(-1);
    const work = terminalAssistant?.role === "assistant" ? messages.slice(0, -1) : messages;
    messages = [
      ...work,
      ...acceptedSteeringMessages.map((message) =>
        projectAgentHarnessTranscriptMessageForDisplay({
          hidden: params.privateCompletion === true || params.trigger === "memory",
          inputProvenance: params.inputProvenance,
          message,
        }),
      ),
    ].toSorted(
      (left, right) =>
        (asDateTimestampMs(left.timestamp) ?? 0) - (asDateTimestampMs(right.timestamp) ?? 0),
    );
    if (terminalAssistant?.role === "assistant") {
      messages.push(terminalAssistant);
    }
  }
  if (!params.suppressNextUserMessagePersistence || !params.userTurnTranscriptRecorder) {
    return messages;
  }
  const persisted = params.userTurnTranscriptRecorder.getPersistedMessage?.();
  if (!persisted) {
    return messages;
  }
  const promptMirrorIdentity = turnId ? `${turnId}:prompt` : undefined;
  const persistedAlreadyObserved = messages.some((message) => {
    if (message.role !== "user") {
      return false;
    }
    const messageIdempotencyKey = asOptionalRecord(message)?.idempotencyKey;
    return (
      (typeof messageIdempotencyKey === "string" &&
        persisted.idempotencyKey !== undefined &&
        messageIdempotencyKey === persisted.idempotencyKey) ||
      (promptMirrorIdentity !== undefined && readMirrorIdentity(message) === promptMirrorIdentity)
    );
  });
  if (persistedAlreadyObserved) {
    return messages;
  }
  return [
    projectAgentHarnessTranscriptMessageForDisplay({
      hidden: params.privateCompletion === true || params.trigger === "memory",
      inputProvenance: params.inputProvenance,
      message: persisted,
    }),
    ...messages,
  ];
}
