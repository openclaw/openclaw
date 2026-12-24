import { createMemo } from "solid-js";
import { createParkedProjection } from "../../../lib/reactive/parked-projection.ts";
import { projectPresentation } from "../../../lib/reactive/presentation.ts";
import type { ChatAvatarProps } from "../chat-avatar-view.tsx";
import { persistedMessageEntryId } from "../chat-thread-items.ts";
import type { ChatThreadProps } from "./chat-thread-interactions.ts";
import { createTranscriptMemo, transcriptArraysEqual } from "./chat-transcript-memo.ts";

const persistedMessageIndexes = createTranscriptMemo<Map<string | null, number>>();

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
  const presented = () => presentation().read();
  const indexes = () =>
    persistedMessageIndexes(
      props.messages,
      [],
      () => new Map(props.messages.map(persistedMessageEntryId).map((id, index) => [id, index])),
    );
  const captions = createParkedProjection(() => {
    const replaced = new Set<string>();
    const turns = (props.readRealtimeTalkConversation?.() ?? []).map((entry) => {
      const id = entry.transcriptId;
      const index = id ? indexes().get(id) : undefined;
      const replacement =
        id && index !== undefined ? { id, index } : entry.findConsultReply?.(props.messages);
      if (id && index !== undefined) {
        replaced.add(id);
      }
      const anchor = entry.afterMessageId ? indexes().get(entry.afterMessageId) : undefined;
      return { entry, replacement, anchor };
    });
    return { turns, replaced };
  }, presented);
  const hasEntries = createMemo(() => captions().turns.some((turn) => !turn.replacement));
  return {
    hasEntries,
    hasVisibleEntries: createMemo(() => presented() && hasEntries()),
    userCaptionIds: createMemo(
      () =>
        captions().turns.flatMap(({ entry, replacement }) =>
          !replacement && entry.role === "user" ? [entry.id] : [],
        ),
      { equals: transcriptArraysEqual },
    ),
    replacedCaptionIds: createMemo(() => captions().replaced, {
      equals: (left, right) => left.size === right.size && [...left].every((id) => right.has(id)),
    }),
    blocks(messageRowKeysById: ReadonlyMap<string, string>) {
      const entries = createMemo(() => {
        // Raw history retires a caption, but only rendered rows can anchor later speech.
        let saved: { id: string; index: number } | undefined;
        return captions().turns.flatMap(({ entry, replacement, anchor }) => {
          if (replacement) {
            if (
              (!saved || replacement.index > saved.index) &&
              messageRowKeysById.has(replacement.id)
            ) {
              saved = replacement;
            }
            return [];
          }
          return entry.afterMessageId !== undefined && saved && saved.index > (anchor ?? -1)
            ? [{ ...entry, afterMessageId: saved.id }]
            : [entry];
        });
      });
      const anchors = createMemo(
        () => [...new Set(entries().map((entry) => entry.afterMessageId))],
        {
          equals: transcriptArraysEqual,
        },
      );
      return anchors().map((afterMessageId) => ({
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
      }));
    },
  };
}
