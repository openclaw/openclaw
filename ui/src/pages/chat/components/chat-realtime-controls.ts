import { createMemo } from "solid-js";
import { createParkedProjection } from "../../../lib/reactive/parked-projection.ts";
import { projectPresentation } from "../../../lib/reactive/presentation.ts";
import type { ChatAvatarProps } from "../chat-avatar-view.tsx";
import { persistedMessageEntryId } from "../chat-thread-items.ts";
import type { RealtimeTalkConversationEntry } from "../talk/conversation-state.ts";
import type { ChatThreadProps } from "./chat-thread-interactions.ts";
import type { TranscriptRow } from "./chat-transcript-layout.ts";
import { createTranscriptMemo, transcriptArraysEqual } from "./chat-transcript-memo.ts";

const linkedSpeech = createTranscriptMemo<Map<string, RealtimeTalkConversationEntry>>();
const persistedMessageIds = createTranscriptMemo<Set<string | null>>();
const visibleSuccessors = createTranscriptMemo<Map<string | null, string>>();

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
  liveAnswerRunId?: () => string | undefined,
) {
  const presentation = createMemo(() => projectPresentation(props.transcriptVisible ?? true));
  const presented = () => presentation().read();
  const savedIds = () =>
    persistedMessageIds(
      props.messages,
      [],
      () => new Set(props.messages.map(persistedMessageEntryId)),
    );
  // A virtualized answer can outlive the projection that created it. Read from
  // the call owner directly so a history refresh cannot freeze its caption.
  const { readRealtimeTalkConversation } = props;
  const liveSpeech = (id: string | null) => {
    const entries = readRealtimeTalkConversation?.();
    if (!id || !entries?.length) {
      return undefined;
    }
    const messages = props.messages;
    return linkedSpeech(entries, [messages], () => {
      const speech = new Map<string, RealtimeTalkConversationEntry>();
      for (const entry of entries) {
        const reply = entry.findConsultReply?.(messages);
        if (
          reply?.id &&
          !reply.hasSpeech &&
          !(entry.transcriptId && savedIds().has(entry.transcriptId))
        ) {
          speech.set(reply.id, entry);
        }
      }
      return speech;
    }).get(id);
  };
  const captions = createParkedProjection(() => {
    const replaced = new Set<string>();
    let moved: { from: string | null | undefined; to: string | undefined } | undefined;
    const turns = (props.readRealtimeTalkConversation?.() ?? []).map((entry) => {
      const id = entry.transcriptId;
      const replacement = id && savedIds().has(id) ? id : undefined;
      if (replacement) {
        replaced.add(replacement);
      }
      const reply = entry.findConsultReply?.(props.messages, liveAnswerRunId?.());
      if (reply && !replacement) {
        // An interruption recorded against the same history must follow this answer too.
        moved = { from: entry.afterMessageId, to: reply.id };
      } else if (entry.afterMessageId !== moved?.from) {
        moved = undefined;
      }
      return {
        entry: moved ? { ...entry, afterMessageId: moved.to } : entry,
        replacement: replacement ?? reply?.id,
      };
    });
    return { turns, replaced };
  }, presented);
  const hasEntries = createMemo(() => captions().turns.some((turn) => !turn.replacement));
  return {
    hasEntries,
    liveSpeech,
    presented,
    replacedCaptionIds: createMemo(() => captions().replaced, {
      equals: (left, right) => left.size === right.size && [...left].every((id) => right.has(id)),
    }),
    blocks(
      messageRowKeysById: ReadonlyMap<string, string>,
      rows: readonly TranscriptRow[],
      onTurnChange?: () => void,
    ) {
      const successors = () =>
        visibleSuccessors(messageRowKeysById, [rows], () => {
          const positions = new Map(rows.map((row, index) => [row.key, index]));
          const next = new Map<string | null, string>();
          let previous: string | null = null;
          // Rows without a message ID, such as compaction markers, also break adjacency.
          let previousIndex: number | undefined = -1;
          for (const [id, key] of messageRowKeysById) {
            const index = positions.get(key);
            if (
              previousIndex !== undefined &&
              (index === previousIndex || index === previousIndex + 1)
            ) {
              next.set(previous, id);
            }
            previousIndex = index;
            previous = id;
          }
          return next;
        });
      const entries = createMemo(() => {
        const saved = new Set<string>();
        return captions().turns.flatMap(({ entry, replacement }) => {
          if (replacement) {
            saved.add(replacement);
            return [];
          }
          // Advance only across earlier captions. A late save must never pull
          // pending speech past an intervening typed message.
          let anchor = entry.afterMessageId;
          if (anchor !== undefined && saved.size) {
            const next = successors();
            let id = next.get(anchor);
            while (id && saved.has(id)) {
              anchor = id;
              id = next.get(id);
            }
          }
          return [anchor === entry.afterMessageId ? entry : { ...entry, afterMessageId: anchor }];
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
          onTurnChange,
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
