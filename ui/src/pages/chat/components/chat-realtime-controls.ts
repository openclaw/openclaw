import { createMemo } from "solid-js";
import { createParkedProjection } from "../../../lib/reactive/parked-projection.ts";
import { projectPresentation } from "../../../lib/reactive/presentation.ts";
import {
  isStandaloneTalkSpeech,
  talkAnswerRunId,
  talkProgressRunId,
} from "../chat-assistant-reply.ts";
import type { ChatAvatarProps } from "../chat-avatar-view.tsx";
import { resolveTalkRowAnchor, savedMessageIndex } from "../chat-talk-anchors.ts";
import { displayChatHistory } from "../chat-thread-facts.ts";
import { persistedMessageEntryId } from "../chat-thread-items.ts";
import { isTalkConsultRun, transcriptRunId } from "../chat-thread-run-identity.ts";
import {
  endedTalkPlacements,
  type RealtimeTalkConversationEntry,
} from "../talk/conversation-state.ts";
import type { ChatThreadProps, ChatThreadState } from "./chat-thread-interactions.ts";
import type { TranscriptRow } from "./chat-transcript-layout.ts";
import { createTranscriptMemo, transcriptArraysEqual } from "./chat-transcript-memo.ts";

const linkedSpeech = createTranscriptMemo<Map<string, RealtimeTalkConversationEntry>>();
const visibleSuccessors = createTranscriptMemo<Map<string | null, string>>();

const orderedTalkHistory = createTranscriptMemo<{
  messages: unknown[];
  displayedTails?: ReadonlyMap<string, string>;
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
  const capturedLater = (previous: string | null | undefined) =>
    previous && (positions.get(previous) ?? -1) > positions.get(id)!;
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
    if (previous && (previous.startsWith("voice:") || positions.has(previous))) {
      return from;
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
        return anchor && (!answerRun || isStandaloneTalkSpeech(result[from])) ? progressEnd : from;
      }
      // Keep the group intact. A later question can already have its own
      // tools and written reply by the time an earlier call finishes saving.
      const before = to ? persistedMessageEntryId(result[to - 1]) : null;
      if (!answerRun || capturedLater(before)) {
        continue;
      }
      // Only a spoken introduction can precede its own fast answer.
      return isStandaloneTalkSpeech(result[from]) &&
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
  messages: readonly unknown[],
  anchor: string,
  displayedTails?: ReadonlyMap<string, string>,
) {
  const visible = savedMessageIndex(messages).anchors;
  const start = visible.get(anchor);
  const tail = start && displayedTails?.get(start);
  return tail ? visible.get(tail) : start === undefined ? anchor : start;
}

function resolveTalkTurns(
  entries: readonly RealtimeTalkConversationEntry[],
  messages: readonly unknown[],
  savedCaptions?: ReadonlyMap<string, number>,
  liveAnswerRunId?: () => string | undefined,
) {
  const replaced = new Set<string>();
  let moved: { from: string | null | undefined; to: string | undefined } | undefined;

  const turns = entries.filter(hasCaptionText).map((entry) => {
    const id = entry.transcriptId;
    const history = id ? savedMessageIndex(messages) : undefined;
    const replacement = id && history?.anchors.has(id) ? id : undefined;
    if (replacement) {
      replaced.add(replacement);
    }

    const reply = entry.findConsultReply?.(messages, liveAnswerRunId?.());
    const savedId = replacement ?? (reply?.hasSpeech ? reply.id : undefined);
    const savedSeq = savedId && !entry.isStreaming ? history?.sequences.get(savedId) : undefined;
    const previous = id && !entry.isStreaming ? savedCaptions?.get(id) : undefined;
    // A missing row inside the current window may still need its live fallback.
    const retired =
      previous !== undefined && history && history.firstSeq !== null && previous < history.firstSeq;
    if (reply && !replacement) {
      // An interruption recorded against the same history must follow this answer too.
      moved = { from: entry.afterMessageId, to: reply.id };
    } else if (entry.afterMessageId !== moved?.from) {
      moved = undefined;
    }
    return {
      entry: moved ? { ...entry, afterMessageId: moved.to } : entry,
      savedSeq: savedSeq ?? (retired ? previous : undefined),
      replacement: replacement ?? reply?.id ?? (retired ? id : undefined),
    };
  });
  return { turns, replaced };
}

// A spoken question or acknowledgement can finish saving in the middle of tool activity. Keep
// it where its live caption started without changing the stored transcript.
export function placeTalkCaptions(
  props: Pick<ChatThreadProps, "messages" | "sessionKey" | "readRealtimeTalkConversation">,
  state: ChatThreadState,
  savedCaptions?: Map<string, number>,
) {
  const { messages } = props;
  const captions = props.readRealtimeTalkConversation?.() ?? [];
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
  // A history refresh can drop the oldest saved rows while the call still
  // holds their captions. Remember only confirmed saves still in this call.
  const turns = captions.length ? resolveTalkTurns(captions, messages, savedCaptions).turns : [];
  savedCaptions?.clear();
  for (const { entry, savedSeq } of turns) {
    if (entry.transcriptId && savedSeq !== undefined) {
      savedCaptions?.set(entry.transcriptId, savedSeq);
    }
    if (entry.transcriptId && !entry.findConsultReply && entry.afterMessageId !== undefined) {
      remember(entry.transcriptId, entry.afterMessageId);
    }
  }
  const savedAnchors = state.talkCaptionAnchors;
  if (!savedAnchors?.size && !captions?.length) {
    return { messages };
  }
  return orderedTalkHistory(messages, savedAnchors ? [...savedAnchors].flat() : [], () => {
    // Resolve siblings against their displayed positions without mutating the call's IDs.
    const anchors = new Map(savedAnchors);
    const positions = new Map(Array.from(anchors.keys(), (id, index) => [id, index]));
    // Gateway activity placement needs the original sequence. Moving a saved
    // caption first can make an entire source look out of order.
    const result = displayChatHistory({ messages });
    const displayedTails = new Map<string, string>();
    // Before the first transcript ID arrives, grouping and live captions
    // already need the same displayed predecessors that a save will use.
    if (!anchors.size) {
      return { messages: result, displayedTails };
    }
    for (const [id, anchor] of anchors) {
      if (anchor) {
        anchors.set(id, visibleTalkAnchor(messages, anchor) ?? null);
      }
    }
    for (let from = 1; from < result.length; from++) {
      const id = persistedMessageEntryId(result[from]);
      if (!id) {
        continue;
      }
      let anchor = anchors.get(id);
      if (anchor && displayedTails.has(anchor)) {
        anchor = displayedTails.get(anchor)!;
        anchors.set(id, anchor);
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
        const tail = persistedMessageEntryId(result[from - 1]);
        if (tail) {
          displayedTails.set(id, tail);
        }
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

// Group history before resolving the live stream. Only saved rows can be
// split around a pending caption. The live stream is already a separate row.
export function pendingTalkAnchors(
  props: Pick<ChatThreadProps, "messages" | "readRealtimeTalkConversation">,
  displayedTails?: ReadonlyMap<string, string>,
  savedCaptions?: ReadonlyMap<string, number>,
) {
  return createMemo(
    () =>
      resolveTalkTurns(
        props.readRealtimeTalkConversation?.() ?? [],
        props.messages,
        savedCaptions,
      ).turns.flatMap(({ entry, replacement }) => {
        const anchor =
          !replacement &&
          entry.afterMessageId &&
          visibleTalkAnchor(props.messages, entry.afterMessageId, displayedTails);
        return anchor ? [anchor] : [];
      }),
    { equals: transcriptArraysEqual },
  )();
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
  liveAnswerRunId?: () => string | undefined,
  history?: ReturnType<typeof placeTalkCaptions>,
  savedCaptions?: ReadonlyMap<string, number>,
) {
  const displayedTails = history?.displayedTails;
  const presentation = createMemo(() => projectPresentation(props.transcriptVisible ?? true));
  const presented = () => presentation().read();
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
          hasCaptionText(entry) &&
          !reply.hasSpeech &&
          !(entry.transcriptId && savedMessageIndex(messages).anchors.has(entry.transcriptId))
        ) {
          speech.set(reply.id, entry);
        }
      }
      return speech;
    }).get(id);
  };
  const captions = createParkedProjection(() => {
    const entries = props.readRealtimeTalkConversation?.() ?? [];
    return resolveTalkTurns(entries, props.messages, savedCaptions, liveAnswerRunId);
  }, presented);
  const hasEntries = createMemo(() => captions().turns.some((turn) => !turn.replacement));
  return {
    hasEntries,
    liveSpeech,
    // Only a linked readback leaves the standalone Talk log. Never replay saved
    // speech when the written answer is refreshed or history is reopened.
    spokenAnnouncement: () => {
      // A user interruption can precede the final words of the current readback.
      const turn = captions().turns.findLast(
        ({ entry }) => entry.role === "assistant" && !entry.isLateFinal,
      );
      if (!turn?.replacement || !turn.entry.findConsultReply) {
        return "";
      }
      const live = liveSpeech(turn.replacement);
      return live?.id === turn.entry.id ? live.text.trim() : "";
    },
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
        return captions().turns.flatMap(({ entry, replacement }) => {
          if (replacement) {
            saved.add(replacement);
            return [];
          }
          // Advance only across earlier captions. A late save must never pull
          // pending speech past an intervening typed message.
          let anchor = entry.afterMessageId;
          if (anchor) {
            anchor = visibleTalkAnchor(props.messages, anchor, displayedTails);
            if (anchor) {
              anchor = resolveTalkRowAnchor(
                history?.messages ?? props.messages,
                anchor,
                messageRowKeysById,
              );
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
