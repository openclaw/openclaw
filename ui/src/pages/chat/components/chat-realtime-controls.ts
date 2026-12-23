import { createMemo } from "solid-js";
import { createParkedProjection } from "../../../lib/reactive/parked-projection.ts";
import { projectPresentation } from "../../../lib/reactive/presentation.ts";
import type { ChatAvatarProps } from "../chat-avatar-view.tsx";
import { persistedMessageEntryId } from "../chat-thread-items.ts";
import { transcriptRunId } from "../chat-thread-run-identity.ts";
import type { ChatThreadProps } from "./chat-thread-interactions.ts";
import { createTranscriptMemo, transcriptArraysEqual } from "./chat-transcript-memo.ts";

const persistedMessageIndexes = createTranscriptMemo<Map<string | null, number>>();

function isAgentRunOutput(message: unknown): boolean {
  return (
    message !== undefined &&
    (message as { role?: unknown }).role !== "user" &&
    transcriptRunId(message) !== undefined
  );
}

export function projectRealtimeTalkConversation(
  props: Pick<
    ChatThreadProps,
    "assistantName" | "userName" | "messages" | "readRealtimeTalkConversation" | "transcriptVisible"
  >,
  readAvatar?: () => {
    assistant: ChatAvatarProps["assistant"];
    mediaReadAllowed?: boolean;
    show: boolean;
  },
) {
  const presentation = createMemo(() => projectPresentation(props.transcriptVisible ?? true));
  const entries = createParkedProjection(
    () => {
      const indexes = () =>
        persistedMessageIndexes(
          props.messages,
          [],
          () =>
            new Map(props.messages.map(persistedMessageEntryId).map((id, index) => [id, index])),
        );
      // A live caption sits after the later of its own anchor and any earlier caption's
      // saved message, so a saved turn never lands under captions spoken after it.
      let saved: { id: string; index: number } | undefined;
      return (props.readRealtimeTalkConversation?.() ?? []).flatMap((entry) => {
        const index = entry.transcriptId ? indexes().get(entry.transcriptId) : undefined;
        if (index !== undefined) {
          if (!saved || index > saved.index) {
            saved = { id: entry.transcriptId!, index };
          }
          return [];
        }
        if (entry.afterMessageId === undefined) {
          return [entry];
        }
        let anchor = entry.afterMessageId === null ? -1 : indexes().get(entry.afterMessageId);
        let afterMessageId = entry.afterMessageId;
        if (saved && saved.index > (anchor ?? -1)) {
          anchor = saved.index;
          afterMessageId = saved.id;
        }
        // Agent run output saved after the anchor is appended before this caption's own
        // save, so the caption sits below it rather than jumping there once saved.
        while (anchor !== undefined && isAgentRunOutput(props.messages[anchor + 1])) {
          const id = persistedMessageEntryId(props.messages[anchor + 1]);
          if (!id) {
            break;
          }
          anchor += 1;
          afterMessageId = id;
        }
        return afterMessageId === entry.afterMessageId ? [entry] : [{ ...entry, afterMessageId }];
      });
    },
    () => presentation().read(),
  );
  const anchors = createMemo(() => [...new Set(entries().map((entry) => entry.afterMessageId))], {
    equals: transcriptArraysEqual,
  });
  return {
    hasEntries: createMemo(() => entries().length > 0),
    // Includes captions already replaced by their saved messages.
    hasConversation: createMemo(() => (props.readRealtimeTalkConversation?.() ?? []).length > 0),
    captionIds: () =>
      new Set(
        (props.readRealtimeTalkConversation?.() ?? []).flatMap((entry) =>
          entry.transcriptId ? [entry.transcriptId] : [],
        ),
      ),
    blocks: createMemo(() =>
      anchors().map((afterMessageId) => ({
        afterMessageId,
        content: {
          kind: "realtime" as const,
          assistantName: props.assistantName,
          userName: props.userName,
          get avatar() {
            return readAvatar?.();
          },
          get entries() {
            return entries().filter((entry) => entry.afterMessageId === afterMessageId);
          },
        },
      })),
    ),
  };
}
