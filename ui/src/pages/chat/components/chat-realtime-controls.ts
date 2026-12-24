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
  const entries = createParkedProjection(() => {
    // A live caption sits after the later of its own anchor and any earlier caption's
    // saved message, so a saved turn never lands under captions spoken after it.
    let saved: { id: string; index: number } | undefined;
    return (props.readRealtimeTalkConversation?.() ?? []).flatMap((entry) => {
      const id = entry.transcriptId;
      const index = id ? indexes().get(id) : undefined;
      const replacement =
        id && index !== undefined ? { id, index } : entry.findConsultReply?.(props.messages);
      if (replacement) {
        if (!saved || replacement.index > saved.index) {
          saved = replacement;
        }
        return [];
      }
      if (entry.afterMessageId === undefined) {
        return [entry];
      }
      const anchor = entry.afterMessageId === null ? -1 : indexes().get(entry.afterMessageId);
      return saved && saved.index > (anchor ?? -1)
        ? [{ ...entry, afterMessageId: saved.id }]
        : [entry];
    });
  }, presented);
  const replacedCaptionIds = createParkedProjection(
    () =>
      new Set(
        (props.readRealtimeTalkConversation?.() ?? []).flatMap((entry) =>
          entry.transcriptId && indexes().has(entry.transcriptId) ? [entry.transcriptId] : [],
        ),
      ),
    presented,
  );
  const anchors = createMemo(() => [...new Set(entries().map((entry) => entry.afterMessageId))], {
    equals: transcriptArraysEqual,
  });
  const hasEntries = createMemo(() => entries().length > 0);
  return {
    hasEntries,
    hasVisibleEntries: createMemo(() => presented() && hasEntries()),
    replacedCaptionIds: createMemo(replacedCaptionIds, {
      equals: (left, right) => left.size === right.size && [...left].every((id) => right.has(id)),
    }),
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
