import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import {
  messageRecoveryKey,
  resolveFullMessageRecovery,
  type AssistantMessageExpansionState,
} from "../chat-message-recovery.ts";
import {
  getExpansionStateVersion,
  pruneAssistantMessageExpansions,
  setExpansionState,
} from "../chat-thread.ts";
import type { ChatThreadProps } from "./chat-thread-interactions.ts";
import { createTranscriptMemo } from "./chat-transcript-memo.ts";

const expansionPrunes = createTranscriptMemo<void>();
const recoveredRows = createTranscriptMemo<unknown[]>();
const oversizedIndexes = createTranscriptMemo<number[]>();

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
    const currentLoad = () => expandedAssistantMessages.get(key) === pending;
    const read = async () => {
      const { recoverTranscriptMessage } = await import("../chat-full-message.ts");
      return recoverTranscriptMessage(props, messageId, currentLoad);
    };
    const completeLoad = (result?: Awaited<ReturnType<typeof read>>) => {
      if (expandedAssistantMessages.get(key) !== pending) {
        return;
      }
      setExpansionState(
        expandedAssistantMessages,
        key,
        !result
          ? { status: "error", revision: revision + 1 }
          : { status: "loaded", ...result, revision: revision + 1 },
      );
    };
    void read().then(completeLoad, () => completeLoad());
  };
  const revision = getExpansionStateVersion(expandedAssistantMessages);
  const get = (messageId: string) => expandedAssistantMessages.get(recoveryKey(messageId));
  const indexes = oversizedIndexes(props.messages, [], () => {
    const found: number[] = [];
    props.messages.forEach((source, index) => {
      const record = asNullableRecord(source);
      if (
        record?.role === "assistant" &&
        asNullableRecord(record["__openclaw"])?.reason === "oversized"
      ) {
        found.push(index);
      }
    });
    return found;
  });
  const parts = indexes.map((index) => {
    const source = props.messages[index];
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
        const rows = props.messages.slice();
        for (let i = indexes.length - 1; i >= 0; i--) {
          const group = parts[i];
          if (group) {
            rows.splice(indexes[i]!, 1, ...group);
          }
        }
        return rows;
      });
  return {
    messages,
    revision,
    get,
    expand,
  };
}
