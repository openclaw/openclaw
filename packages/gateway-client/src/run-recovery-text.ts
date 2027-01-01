import { asRecord } from "@openclaw/normalization-core/record-coerce";
import { isGatewayProtocolResponseError } from "./protocol-request.js";

export type RecoveryRequest = (
  method: string,
  params: Record<string, unknown>,
  signal: AbortSignal,
) => Promise<unknown>;

export async function recoverTerminalReply(params: {
  runId: string;
  userTurnRunId?: string;
  followSteer?: boolean;
  scope: { sessionKey?: string; agentId?: string; sessionId?: string };
  result: unknown;
  request: RecoveryRequest;
  signal: AbortSignal;
  onMessage?: (message: Record<string, unknown>) => void;
  lastReplyOnly?: boolean;
}): Promise<{ outputText?: string; unavailable?: string; steerTargetRunId?: string }> {
  const { runId, scope, request, signal } = params;
  const result = asRecord(params.result);
  const disposition = asRecord(result.terminalReply).disposition;
  if (disposition === "silent" || disposition === "empty") {
    return { outputText: "" };
  }
  if (!scope.sessionKey) {
    return { unavailable: "session-unavailable" };
  }
  const receipt = asRecord(result.terminalReceipt);
  if (receipt.runId !== undefined && receipt.runId !== runId) {
    return { unavailable: "terminal-receipt-mismatch" };
  }
  const expectedSessionId =
    typeof receipt.sessionId === "string" ? receipt.sessionId : scope.sessionId;
  const idempotencyKey =
    typeof receipt.assistantTranscriptIdempotencyKey === "string"
      ? receipt.assistantTranscriptIdempotencyKey
      : undefined;
  const hasNativeToolResults = (content: unknown) =>
    Array.isArray(content) &&
    content.length > 0 &&
    content.every((block) => asRecord(block).type === "tool_result");
  const matches = (message: Record<string, unknown>, historyPage = false) => {
    const metadata = asRecord(message["__openclaw"]);
    const { role, content } = message;
    const toolResult =
      params.onMessage &&
      (role === "toolResult" ||
        (role === "custom" && message.customType === "openclaw.nested-tool.v1") ||
        (role === "user" &&
          (hasNativeToolResults(content) ||
            (historyPage &&
              metadata.truncated === true &&
              metadata.reason === "oversized" &&
              typeof metadata.id === "string"))));
    return (
      (role === "assistant" || toolResult) &&
      asRecord(message.openclawStreamFallback).source !== "segment" &&
      (metadata.runId === runId ||
        (idempotencyKey !== undefined && metadata.idempotencyKey === idempotencyKey))
    );
  };
  const target = {
    sessionKey: scope.sessionKey,
    ...(scope.agentId ? { agentId: scope.agentId } : {}),
  };
  const userTurnKey = `${params.userTurnRunId ?? runId}:user`;
  let offset: number | undefined;
  let sessionId = expectedSessionId;
  const pages: Record<string, unknown>[][] = [];
  let complete = false;
  try {
    for (let pageIndex = 0; pageIndex < 10; pageIndex += 1) {
      signal.throwIfAborted();
      const page = asRecord(
        await request(
          "chat.history",
          { ...target, limit: 200, ...(offset !== undefined ? { offset } : {}) },
          signal,
        ),
      );
      if (sessionId !== undefined && page.sessionId !== sessionId) {
        return { unavailable: "session-changed" };
      }
      if (typeof page.sessionId === "string") {
        sessionId = page.sessionId;
      }
      const messages = Array.isArray(page.messages) ? page.messages.map(asRecord) : [];
      const inputIndex = messages.findIndex(
        (message) =>
          message.role === "user" && asRecord(message["__openclaw"]).idempotencyKey === userTurnKey,
      );
      const steerTargetRunId = asRecord(messages[inputIndex]?.["__openclaw"]).steerTargetRunId;
      if (
        params.followSteer &&
        params.userTurnRunId === undefined &&
        typeof steerTargetRunId === "string" &&
        steerTargetRunId &&
        steerTargetRunId !== runId
      ) {
        return { steerTargetRunId };
      }
      pages.unshift(
        messages.filter((message, index) => index > inputIndex && matches(message, true)),
      );
      if (inputIndex !== -1 || page.hasMore !== true) {
        complete = true;
        break;
      }
      if (
        typeof page.nextOffset !== "number" ||
        !Number.isSafeInteger(page.nextOffset) ||
        page.nextOffset <= (offset ?? 0)
      ) {
        break;
      }
      offset = page.nextOffset;
    }
    if (!complete) {
      return { unavailable: "history-limit-reached" };
    }
    const messages = pages.flat();
    if (
      idempotencyKey !== undefined &&
      !messages.some(
        (message) =>
          message.role !== "user" &&
          asRecord(message["__openclaw"]).idempotencyKey === idempotencyKey,
      )
    ) {
      return { unavailable: "reply-not-found" };
    }
    // A hidden assistant row can leave a visible result for an outstanding
    // tool. Deliver matching results without inventing an empty assistant reply.
    let outputText: string | undefined;
    const seen = new Set<string>();
    for (let message of params.lastReplyOnly ? messages.toReversed() : messages) {
      signal.throwIfAborted();
      const metadata = asRecord(message["__openclaw"]);
      const needsFullMessage = message.role !== "user";
      if (typeof metadata.id === "string") {
        if (seen.has(metadata.id)) {
          continue;
        }
        seen.add(metadata.id);
        if (metadata.truncated === true) {
          let response: unknown;
          try {
            response = await request(
              "chat.message.get",
              { ...target, messageId: metadata.id },
              signal,
            );
          } catch (error) {
            if (needsFullMessage || signal.aborted || !isGatewayProtocolResponseError(error)) {
              throw error;
            }
          }
          const full = asRecord(response);
          const restored = asRecord(full.message);
          const restoredMetadata = asRecord(restored["__openclaw"]);
          if (
            full.ok === true &&
            restored.role === message.role &&
            restoredMetadata.id === metadata.id &&
            matches(restored) &&
            (!needsFullMessage || restoredMetadata.truncated !== true)
          ) {
            message = restored;
          } else if (needsFullMessage) {
            return { unavailable: "full-message-unavailable" };
          } else if (!hasNativeToolResults(message.content)) {
            continue;
          }
        }
      } else if (metadata.truncated === true && needsFullMessage) {
        return { unavailable: "message-identity-unavailable" };
      }
      params.onMessage?.(message);
      if (message.role !== "assistant") {
        continue;
      }
      const content = typeof message.text === "string" ? message.text : message.content;
      if (typeof content !== "string" && !Array.isArray(content)) {
        return { unavailable: "reply-text-unavailable" };
      }
      const text =
        typeof content === "string"
          ? content
          : content
              .flatMap((block) => {
                const part = asRecord(block);
                return (part.type === "text" ||
                  part.type === "input_text" ||
                  part.type === "output_text") &&
                  typeof part.text === "string"
                  ? [part.text]
                  : [];
              })
              .join("\n");
      if (params.lastReplyOnly && text.trim()) {
        return { outputText: text };
      }
      if (outputText && text) {
        const trailing = outputText.endsWith("\n\n") ? 2 : outputText.endsWith("\n") ? 1 : 0;
        const leading = text.startsWith("\n\n") ? 2 : text.startsWith("\n") ? 1 : 0;
        outputText += "\n".repeat(Math.max(0, 2 - trailing - leading));
      }
      outputText = (outputText ?? "") + text;
    }
    return outputText === undefined ? { unavailable: "reply-not-found" } : { outputText };
  } catch {
    signal.throwIfAborted();
    return { unavailable: "history-request-failed" };
  }
}
