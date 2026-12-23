import { createMemo } from "solid-js";
import { createParkedProjection } from "../../../lib/reactive/parked-projection.ts";
import { projectPresentation } from "../../../lib/reactive/presentation.ts";
import { persistedMessageEntryId } from "../chat-thread-items.ts";
import type { ChatThreadProps } from "./chat-thread-interactions.ts";
import { createTranscriptMemo, transcriptArraysEqual } from "./chat-transcript-memo.ts";

const persistedMessageIds = createTranscriptMemo<Set<string | null>>();

export function projectRealtimeTalkConversation(
  props: Pick<
    ChatThreadProps,
    "assistantName" | "userName" | "messages" | "readRealtimeTalkConversation" | "transcriptVisible"
  >,
) {
  const presentation = createMemo(() => projectPresentation(props.transcriptVisible ?? true));
  const entries = createParkedProjection(
    () => {
      // Live captions that follow a saved turn move below its message, so the saved
      // turn does not land under captions that were spoken after it.
      let saved: { from: string | null | undefined; to: string } | undefined;
      return (props.readRealtimeTalkConversation?.() ?? []).flatMap((entry) => {
        if (
          entry.transcriptId &&
          persistedMessageIds(
            props.messages,
            [],
            () => new Set(props.messages.map(persistedMessageEntryId)),
          ).has(entry.transcriptId)
        ) {
          saved = { from: entry.afterMessageId, to: entry.transcriptId };
          return [];
        }
        return saved && entry.afterMessageId !== undefined && saved.from === entry.afterMessageId
          ? [{ ...entry, afterMessageId: saved.to }]
          : [entry];
      });
    },
    () => presentation().read(),
  );
  const anchors = createMemo(() => [...new Set(entries().map((entry) => entry.afterMessageId))], {
    equals: transcriptArraysEqual,
  });
  return {
    hasEntries: createMemo(() => entries().length > 0),
    blocks: createMemo(() =>
      anchors().map((afterMessageId) => ({
        afterMessageId,
        content: {
          kind: "realtime" as const,
          assistantName: props.assistantName,
          userName: props.userName,
          get entries() {
            return entries().filter((entry) => entry.afterMessageId === afterMessageId);
          },
        },
      })),
    ),
  };
}
