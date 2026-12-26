import { createMemo } from "solid-js";
import { readChatThreadMessageIdentity } from "../../../lib/chat/history-message-identity.ts";
import { createParkedProjection } from "../../../lib/reactive/parked-projection.ts";
import { projectPresentation } from "../../../lib/reactive/presentation.ts";
import { isTalkSpeech, talkAnswerRunId, talkProgressRunId } from "../chat-assistant-reply.ts";
import type { ChatAvatarProps } from "../chat-avatar-view.tsx";
import { resolveTalkRowAnchor, savedMessageIndex } from "../chat-talk-anchors.ts";
import { displayChatHistory } from "../chat-thread-facts.ts";
import { isPendingSendMessage, persistedMessageEntryId } from "../chat-thread-item-identity.ts";
import { isTalkConsultRun, transcriptRunId } from "../chat-thread-run-identity.ts";
import {
  endedTalkPlacements,
  visibleTalkCaptions,
  type RealtimeTalkConversationEntry,
} from "../talk/conversation-state.ts";
import type { ChatThreadProps, ChatThreadState } from "./chat-thread-interactions.ts";
import type { TranscriptRow } from "./chat-transcript-layout.ts";
import { createTranscriptMemo, transcriptArraysEqual } from "./chat-transcript-memo.ts";

const visibleSuccessors = createTranscriptMemo<Map<string | null, string>>();

const orderedTalkHistory = createTranscriptMemo<{
  messages: unknown[];
  displayedTails?: ReadonlyMap<string, string | null>;
}>();

// Keep a caption ahead of later messages and notices, including when its
// saved copy arrives after them. Only pass voice rows known to be later.
function savedCaptionPosition(
  result: readonly unknown[],
  from: number,
  anchor: string | null,
  anchors: ReadonlyMap<string, string | null>,
  positions: ReadonlyMap<string, number>,
  id: string,
) {
  const capturedAt = positions.get(id)!;
  const capturedLater = (previous: string | null | undefined) =>
    previous && (positions.get(previous) ?? -1) > capturedAt;
  let to = from;
  while (to > 0) {
    const row = result[to - 1];
    const previous = persistedMessageEntryId(row);
    if (previous && (previous === anchor || anchors.get(previous) === anchor)) {
      return to;
    }
    // A second call can finish saving while the first call is draining.
    if (capturedLater(previous)) {
      to--;
      continue;
    }
    if (previous && positions.has(previous)) {
      // As for live speech, follow adjacent earlier captions even when the
      // reply started before the question saved and has a different anchor.
      for (let index = to - 2; index >= 0; index--) {
        const before = persistedMessageEntryId(result[index]);
        if (before === anchor) {
          return to;
        }
        if (!before || (positions.get(before) ?? capturedAt) >= capturedAt) {
          return from;
        }
      }
      return anchor === null ? to : from;
    }
    if (previous?.startsWith("voice:")) {
      return from;
    }
    if (!previous) {
      // The typed bubble can still be waiting for its own history receipt.
      const input = readChatThreadMessageIdentity(row);
      if (input?.role === "user" && (input.id || isPendingSendMessage(row))) {
        to--;
        continue;
      }
    }
    if (isTalkConsultRun(transcriptRunId(row))) {
      const answerRun = previous ? talkAnswerRunId(row) : undefined;
      const runId = answerRun ?? talkProgressRunId(row);
      if (!runId) {
        return from;
      }
      if (answerRun) {
        to--;
      }
      const progressEnd = to;
      while (
        to > 0 &&
        persistedMessageEntryId(result[to - 1]) !== anchor &&
        talkProgressRunId(result[to - 1]) === runId
      ) {
        to--;
      }
      // An anchor inside existing activity follows its whole row.
      if (to > 0 && talkProgressRunId(result[to - 1]) === runId) {
        return anchor && (!answerRun || isTalkSpeech(result[from])) ? progressEnd : from;
      }
      // Keep the group intact. A later question can already have its own
      // tools and written reply by the time an earlier call finishes saving.
      const before = to ? persistedMessageEntryId(result[to - 1]) : null;
      if (!answerRun || capturedLater(before)) {
        continue;
      }
      // Only a spoken introduction can precede its own fast answer.
      return isTalkSpeech(result[from]) &&
        (before === anchor || (before && anchors.get(before) === anchor))
        ? to
        : from;
    }
    if (!previous) {
      return from;
    }
    to--;
  }
  // The typed prompt may itself be the anchor. Its reply can finish while
  // the new caption is already on screen.
  return anchor === null ? 0 : from;
}

function visibleTalkAnchor(
  { messages, messagesWithContext }: Pick<ChatThreadProps, "messages" | "messagesWithContext">,
  anchor: string,
  displayedTails?: ReadonlyMap<string, string | null>,
) {
  const { anchors: visible, firstSeq } = savedMessageIndex(messages);
  const start = visible.get(anchor);
  // Anchors come from loaded rows. A hidden Side Chat predecessor or one
  // evicted from the front of the window precedes the remaining messages.
  if (
    start === undefined &&
    ((firstSeq !== null && firstSeq > 1) ||
      (messagesWithContext && savedMessageIndex(messagesWithContext).anchors.has(anchor)))
  ) {
    return null;
  }
  const tail = start ? displayedTails?.get(start) : undefined;
  // A provisional input has no saved ID yet. Keep new speech at the end.
  if (tail === null) {
    return undefined;
  }
  return tail ? visible.get(tail) : start === undefined ? anchor : start;
}

function resolveTalkTurns(
  entries: readonly RealtimeTalkConversationEntry[],
  messages: readonly unknown[],
  savedCaptions?: Map<string, number>,
) {
  const replaced = new Set<string>();
  const turns = visibleTalkCaptions(entries).filter(hasCaptionText);
  // Keep receipts only for the active captions. A saved message can leave the
  // loaded history window while the call is still on screen.
  const previous = savedCaptions?.size ? new Map(savedCaptions) : undefined;
  savedCaptions?.clear();
  for (const { transcriptId: id } of turns) {
    if (!id) {
      continue;
    }
    const { anchors, sequences, firstSeq } = savedMessageIndex(messages);
    const seq = anchors.has(id) ? sequences.get(id) : previous?.get(id);
    if (anchors.has(id) || (seq !== undefined && firstSeq !== null && seq < firstSeq)) {
      replaced.add(id);
      if (seq !== undefined) {
        savedCaptions?.set(id, seq);
      }
    }
  }
  return { entries, turns, replaced };
}

// A spoken question or acknowledgement can finish saving in the middle of tool activity. Keep
// it where its live caption started without changing the stored transcript.
export function placeTalkCaptions(
  props: Pick<
    ChatThreadProps,
    "messages" | "messagesWithContext" | "sessionKey" | "readRealtimeTalkConversation"
  >,
  state: ChatThreadState,
  savedCaptions?: Map<string, number>,
  snapshot = resolveTalkTurns(
    props.readRealtimeTalkConversation?.() ?? [],
    props.messages,
    savedCaptions,
  ),
) {
  const { messages } = props;
  const { entries: captions, turns } = snapshot;
  const ended = endedTalkPlacements(captions, props.sessionKey);
  // Refresh insertion order from the call owner, independent of write order.
  const remember = (id: string, after: string | null) => {
    const anchors = (state.talkCaptionAnchors ??= new Map());
    anchors.delete(id);
    anchors.set(id, after);
  };
  if (state.talkCaptionAnchors?.size || ended) {
    const saved = savedMessageIndex(messages).anchors;
    for (const id of state.talkCaptionAnchors?.keys() ?? []) {
      if (!saved.has(id)) {
        state.talkCaptionAnchors?.delete(id);
      }
    }
    for (const { transcriptId, afterMessageId } of ended ?? []) {
      if (transcriptId && saved.has(transcriptId)) {
        remember(transcriptId, afterMessageId);
      }
    }
  }
  for (const { transcriptId, afterMessageId } of turns) {
    if (transcriptId && afterMessageId !== undefined) {
      remember(transcriptId, afterMessageId);
    }
  }
  const savedAnchors = state.talkCaptionAnchors;
  if (!savedAnchors?.size && !captions.length) {
    return { messages };
  }
  return orderedTalkHistory(messages, savedAnchors ? [...savedAnchors].flat() : [], () => {
    // Resolve siblings against their displayed positions without mutating the call's IDs.
    const anchors = new Map(savedAnchors);
    const positions = new Map(Array.from(anchors.keys(), (id, index) => [id, index]));
    // Gateway activity placement needs the original sequence. Moving a saved
    // caption first can make an entire source look out of order.
    const result = displayChatHistory({ messages });
    const displayedTails = new Map<string, string | null>();
    // Before the first transcript ID arrives, grouping and live captions
    // already need the same displayed predecessors that a save will use.
    if (!anchors.size) {
      return { messages: result, displayedTails };
    }
    for (const [id, anchor] of anchors) {
      if (anchor) {
        anchors.set(id, visibleTalkAnchor(props, anchor) ?? null);
      }
    }
    for (let from = 1; from < result.length; from++) {
      const id = persistedMessageEntryId(result[from]);
      if (!id) {
        continue;
      }
      let anchor = anchors.get(id);
      if (anchor && displayedTails.has(anchor)) {
        anchor = displayedTails.get(anchor) ?? undefined;
        if (anchor) {
          anchors.set(id, anchor);
        }
      }
      if (anchor === undefined) {
        continue;
      }
      let to = savedCaptionPosition(result, from, anchor, anchors, positions, id);
      // Never cross a different anchor, a divider or a written reply.
      while (to > 0) {
        const sibling = persistedMessageEntryId(result[to - 1]);
        if (
          !sibling ||
          anchors.get(sibling) !== anchor ||
          positions.get(sibling)! < positions.get(id)!
        ) {
          break;
        }
        to--;
      }
      if (to !== from) {
        // New captions reference the raw history tail. If this row moved up,
        // later speech follows the row that was already visible below it.
        displayedTails.set(id, persistedMessageEntryId(result[from - 1]));
        result.splice(to, 0, ...result.splice(from, 1));
      }
    }
    return { messages: result, displayedTails };
  });
}

// Keep whitespace deltas for word boundaries without creating empty bubbles.
function hasCaptionText(entry: RealtimeTalkConversationEntry) {
  return entry.text.trim().length > 0;
}

export function projectRealtimeTalkConversation(
  props: Pick<
    ChatThreadProps,
    | "sessionKey"
    | "assistantName"
    | "userName"
    | "messages"
    | "messagesWithContext"
    | "readRealtimeTalkConversation"
    | "transcriptVisible"
  >,
  state: ChatThreadState,
  readAvatar?: () => {
    assistant: ChatAvatarProps["assistant"];
    mediaReadAllowed?: boolean;
    show: boolean;
  },
  savedCaptions?: Map<string, number>,
) {
  const presentation = createMemo(() => projectPresentation(props.transcriptVisible ?? true));
  const presented = () => presentation().read();
  const captions = createParkedProjection(
    () =>
      resolveTalkTurns(props.readRealtimeTalkConversation?.() ?? [], props.messages, savedCaptions),
    presented,
  );
  // Placement and keyed rows must use the same snapshot while the pane is hidden.
  const history = createMemo(() => placeTalkCaptions(props, state, savedCaptions, captions()), {
    equals: (left, right) =>
      left.messages === right.messages && left.displayedTails === right.displayedTails,
  })();
  const { displayedTails } = history;
  const isSaved = (entry: RealtimeTalkConversationEntry) =>
    entry.transcriptId && captions().replaced.has(entry.transcriptId);
  const hasEntries = createMemo(() => captions().turns.some((entry) => !isSaved(entry)));
  return {
    history,
    hasEntries,
    presented,
    // Live content is placed between whole rows. Keep later messages from
    // joining the row above a pending caption until history contains it.
    pendingAnchors: createMemo(
      () =>
        captions().turns.flatMap((entry) => {
          const anchor =
            !isSaved(entry) &&
            entry.afterMessageId &&
            visibleTalkAnchor(props, entry.afterMessageId, displayedTails);
          return anchor ? [anchor] : [];
        }),
      { equals: transcriptArraysEqual },
    ),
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
          // Rows without a saved ID also break adjacency.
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
        return captions().turns.flatMap((entry) => {
          if (entry.transcriptId && isSaved(entry)) {
            saved.add(entry.transcriptId);
            return [];
          }
          // Advance only across earlier captions. A late save must never pull
          // pending speech past an intervening typed message.
          let anchor = entry.afterMessageId;
          if (anchor) {
            anchor = visibleTalkAnchor(props, anchor, displayedTails);
            if (anchor) {
              anchor = resolveTalkRowAnchor(history.messages, anchor, messageRowKeysById);
            }
          }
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
