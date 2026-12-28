import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { CHAT_MESSAGE_MAX_CHARS } from "../../../../../packages/gateway-protocol/src/schema/chat-history-constants.js";
import { extractTextCached } from "../../../lib/chat/message-extract.ts";
import { removePrivateChatDisplay } from "../../../lib/chat/private-command-display.ts";
import {
  isOversized,
  recoveredPart,
  resolveFullMessageRecovery,
  savedReplyIdentity,
  messageRecoveryKey,
  resolveCappedMessageId,
  type AssistantMessageExpansionState,
} from "../chat-message-recovery.ts";
import { persistedMessageEntryId } from "../chat-thread-item-identity.ts";
import {
  getExpansionStateVersion,
  pruneAssistantMessageExpansions,
  setExpansionState,
} from "../chat-thread.ts";
import type { ChatThreadProps } from "./chat-thread-interactions.ts";
import { createTranscriptMemo } from "./chat-transcript-memo.ts";

const expansionPrunes = createTranscriptMemo<void>();
const recoveredRows = createTranscriptMemo<unknown[]>();
const oversizedReplies = createTranscriptMemo<unknown[]>();

function retainMessage(value: unknown) {
  const { openclawResponsesInputReplay: _replay, ...display } = asNullableRecord(value) ?? {};
  return removePrivateChatDisplay(display);
}

export function projectTranscriptRecovery(
  expandedAssistantMessages: Map<string, AssistantMessageExpansionState>,
  props: Pick<
    ChatThreadProps,
    | "fullMessageAgentId"
    | "messages"
    | "toolMessages"
    | "pendingInputs"
    | "sessionKey"
    | "loadFullAssistantMessage"
    | "displayFacts"
  >,
) {
  if (expandedAssistantMessages.size > 0) {
    expansionPrunes(
      expandedAssistantMessages,
      [
        props.fullMessageAgentId,
        props.messages,
        props.toolMessages,
        getExpansionStateVersion(expandedAssistantMessages),
        ...(props.pendingInputs ?? []),
      ],
      () =>
        pruneAssistantMessageExpansions(expandedAssistantMessages, props.fullMessageAgentId, [
          ...props.messages,
          ...props.toolMessages,
          ...(props.pendingInputs ?? []).map((input) => input.message),
        ]),
    );
  }
  const recoveryKey = (id: string) => messageRecoveryKey(props.fullMessageAgentId, id);
  const expand = (messageId: string) => {
    const key = recoveryKey(messageId);
    const current = expandedAssistantMessages.get(key);
    const loader = props.loadFullAssistantMessage;
    if (!loader || current?.status === "loading") {
      return;
    }
    const revision = (current?.revision ?? 0) + 1;
    const pending = { status: "loading", revision } as const;
    setExpansionState(expandedAssistantMessages, key, pending);
    const candidates = props.messages.filter((entry) => {
      const role = asNullableRecord(entry)?.role;
      return typeof role === "string" && resolveCappedMessageId(entry, role) === messageId;
    });
    const oversized = candidates.find(isOversized);
    const source = oversized ?? candidates[0];
    const role = asNullableRecord(source)?.role;
    const persisted = persistedMessageEntryId(source) === messageId;
    const anchored = oversized && persisted && (role === "user" || savedReplyIdentity(source));
    const completeLoad = (result: Awaited<ReturnType<typeof loader>>) => {
      if (expandedAssistantMessages.get(key) !== pending) {
        return;
      }
      const body = result?.ok ? result.message : null;
      const parts = anchored && Array.isArray(body) ? body : undefined;
      const row = asNullableRecord(parts ? parts.at(-1) : body);
      const message = role === "user" && row?.role !== role ? null : row;
      const markdown = message ? (extractTextCached(message) ?? "") : null;
      setExpansionState(
        expandedAssistantMessages,
        key,
        markdown === null
          ? { status: "error", revision: revision + 1 }
          : { status: "loaded", markdown, message: parts ?? message, revision: revision + 1 },
      );
      const storable = persisted && (role === "user" || role === "assistant");
      if (message && storable && role === message.role) {
        props.displayFacts?.forRow(messageId)?.write({
          recoveredMessage: {
            source: extractTextCached(source) ?? "",
            message: parts ? parts.map(retainMessage) : retainMessage(message),
          },
        });
      }
    };
    void loader({
      sessionKey: props.sessionKey,
      ...(props.fullMessageAgentId ? { agentId: props.fullMessageAgentId } : {}),
      messageId,
      ...(oversized ? { maxChars: CHAT_MESSAGE_MAX_CHARS } : {}),
      ...(anchored ? { source } : {}),
    }).then(completeLoad, () => completeLoad(null));
  };
  const revision = getExpansionStateVersion(expandedAssistantMessages);
  const get = (messageId: string) => expandedAssistantMessages.get(recoveryKey(messageId));
  const markers = oversizedReplies(props.messages, [], () => props.messages.filter(isOversized));
  const parts = markers.map((source) => {
    const state = resolveFullMessageRecovery(source, "assistant", {
      displayFacts: props.displayFacts,
      canFetchFullMessage: Boolean(props.loadFullAssistantMessage),
      getAssistantMessageExpansion: get,
    })?.state;
    const rows = state?.status === "loaded" && state.message;
    return Array.isArray(rows) ? rows : undefined;
  });
  const messages = !parts.some(Boolean)
    ? props.messages
    : recoveredRows(expandedAssistantMessages, [props.messages, ...parts], () => {
        const groups = new Map(markers.map((source, i) => [savedReplyIdentity(source), parts[i]]));
        const projected: unknown[] = [];
        for (const row of props.messages) {
          const id = savedReplyIdentity(row);
          const siblings = groups.get(id);
          if (!siblings) {
            projected.push(row);
            continue;
          }
          groups.set(id, []);
          for (const part of siblings) {
            projected.push({ ...asNullableRecord(part), [recoveredPart]: true });
          }
        }
        return projected;
      });
  return {
    messages,
    revision,
    get,
    expand,
  };
}
