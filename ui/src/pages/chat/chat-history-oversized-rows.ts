import { GatewayProtocolRequestTimeoutError } from "@openclaw/gateway-client/browser";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { CHAT_PENDING_INPUT_MESSAGE_PREFIX } from "../../../../packages/gateway-protocol/src/schema/chat-history-constants.js";
import { nativeHistoryMessageSourceId } from "../../lib/chat/history-message-identity.ts";
import { extractText } from "../../lib/chat/message-extract.ts";
import {
  captureChatHistoryRun,
  isOversizedHistoryRow,
  requestOlderChatHistoryPage,
} from "./chat-history-request.ts";
import {
  type ChatHistoryResult,
  commitCurrentChatHistorySnapshot,
  historySessionId,
} from "./chat-history-snapshot.ts";
import { reconcileNativeToolPreambles } from "./chat-history-tool-reconciliation.ts";
import { failedOversizedInputs } from "./chat-message-recovery.ts";
import type { ChatState } from "./chat-state-contract.ts";
import { publishChatSessionProjectionMessages } from "./history-merge.ts";
import { bindTextBeforeRootTool } from "./tool-stream-preamble.ts";

export function recoverOversizedRows(
  state: ChatState,
  messages: unknown[],
  sessionId: string,
  agentId: string | undefined,
  isCurrent: () => boolean,
  signal: AbortSignal,
  opening?: Pick<ChatHistoryResult, "messages" | "inFlightRun">,
) {
  const run = opening?.inFlightRun;
  const source = run?.textFromMessage;
  const indexes = source === undefined ? [] : Array.isArray(source) ? source : [source];
  const owner =
    run && state.chatRunId === run.runId ? captureChatHistoryRun(state, isCurrent) : undefined;
  const wire = owner && opening?.messages?.slice();
  const prefix = () => indexes.map((index) => extractText(wire?.[index]) ?? "").join("\n\n");
  const requested = new Map<string, () => Promise<unknown>>();
  let done = Promise.resolve();
  for (let index = messages.length - 1; index >= 0 && requested.size < 80; index--) {
    const placeholder = messages[index];
    if (!isOversizedHistoryRow(placeholder)) {
      continue;
    }
    const messageId = nativeHistoryMessageSourceId(placeholder);
    if (messageId && !requested.has(messageId)) {
      let pending: Promise<unknown> | undefined;
      const read = () =>
        (pending ??= restore(placeholder, messageId).finally(() => {
          requested.delete(messageId);
        }));
      requested.set(messageId, read);
      done = done.then(read).then(() => undefined);
    }
  }
  return {
    done,
    read: (messageId: string) =>
      isCurrent() && state.currentSessionId === sessionId
        ? requested.get(messageId)?.()
        : undefined,
  };

  async function restore(placeholder: unknown, messageId: string) {
    const current = () =>
      isCurrent() &&
      state.currentSessionId === sessionId &&
      state.chatMessages.includes(placeholder);
    if (!state.client || !current()) {
      return undefined;
    }
    const result = await requestOlderChatHistoryPage(
      state.client,
      state.sessionKey,
      agentId,
      { messageId, sessionId },
      current,
      signal,
      true,
    ).catch((error: unknown) => {
      const row = asOptionalRecord(placeholder);
      if (
        error instanceof GatewayProtocolRequestTimeoutError &&
        current() &&
        row?.role === "user" &&
        !messageId.startsWith(CHAT_PENDING_INPUT_MESSAGE_PREFIX) &&
        !row.openclawMessageToolMirror &&
        asOptionalRecord(row["__openclaw"])?.truncated === true
      ) {
        const failed = { ...row };
        failedOversizedInputs.set(failed, messageId);
        publishChatSessionProjectionMessages(
          state,
          state.chatMessages.with(state.chatMessages.indexOf(placeholder), failed),
        );
      }
      return undefined;
    });
    if (!result || !current() || result.windowReset || historySessionId(result) !== sessionId) {
      return undefined;
    }
    const rows = result.messages?.filter((row) => nativeHistoryMessageSourceId(row) === messageId);
    if (rows?.length) {
      publishChatSessionProjectionMessages(
        state,
        state.chatMessages.toSpliced(state.chatMessages.indexOf(placeholder), 1, ...rows),
      );
      if (
        run &&
        wire &&
        owner?.isCurrent() &&
        rows.length === 1 &&
        !isOversizedHistoryRow(rows[0])
      ) {
        const matched = indexes.filter(
          (wireIndex) =>
            isOversizedHistoryRow(wire[wireIndex]) &&
            nativeHistoryMessageSourceId(wire[wireIndex]) === messageId,
        );
        if (matched.length) {
          const previous = prefix();
          for (const wireIndex of matched) {
            wire[wireIndex] = rows[0];
          }
          const recovered = prefix();
          if (previous && recovered !== previous) {
            const snapshot = previous + (run.text ?? "");
            const stream = state.chatStream?.startsWith(snapshot) ? state.chatStream : undefined;
            const priorText = stream ?? snapshot;
            const recoveredText = recovered + priorText.slice(previous.length);
            const roots = [...state.toolStreamById.values()].filter(
              (entry) =>
                entry.runId === run.runId &&
                !entry.parentToolCallId &&
                !entry.retainedAfterSend &&
                entry.textLengthBeforeTool !== undefined,
            );
            state.chatStreamSegments = state.chatStreamSegments.map((part) => {
              if (part.runId !== run.runId || part.itemId) {
                return part;
              }
              const end = roots.find(
                (entry) => entry.toolCallId === part.toolCallId,
              )?.textLengthBeforeTool;
              if (
                end !== undefined &&
                end > 0 &&
                end <= priorText.length &&
                part.text === priorText.slice(0, end)
              ) {
                return { ...part, text: recoveredText.slice(0, end) };
              }
              return part.text.startsWith(previous)
                ? { ...part, text: recovered + part.text.slice(previous.length) }
                : part;
            });
            if (stream) {
              state.chatStream = recoveredText;
              for (const entry of roots) {
                bindTextBeforeRootTool(state, entry, entry.textLengthBeforeTool);
              }
              reconcileNativeToolPreambles(state, run.runId);
            }
          }
        }
      }
      commitCurrentChatHistorySnapshot(state);
      if (
        rows.length === 1 &&
        (isOversizedHistoryRow(rows[0]) ||
          asOptionalRecord(asOptionalRecord(rows[0])?.["__openclaw"])?.truncated !== true)
      ) {
        return rows[0];
      }
    }
    return undefined;
  }
}
