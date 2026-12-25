import { createMemo } from "solid-js";
import { resolveMessageRole } from "../../../lib/chat/message-normalizer.ts";
import { createParkedProjection } from "../../../lib/reactive/parked-projection.ts";
import { projectPresentation } from "../../../lib/reactive/presentation.ts";
import { assistantMessageCanOwnTurnActions } from "../chat-assistant-reply.ts";
import type { ChatAvatarProps } from "../chat-avatar-view.tsx";
import { resolveTalkRowAnchor, savedMessageAnchors } from "../chat-talk-anchors.ts";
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
  let to = from;
  while (to > 0) {
    const row = result[to - 1];
    const previous = persistedMessageEntryId(row);
    if (!previous) {
      return from;
    }
    if (previous === anchor) {
      break;
    }
    // A second call can finish saving while the first call is draining.
    const position = positions.get(previous);
    if (position !== undefined && position > positions.get(id)!) {
      to--;
      continue;
    }
    if (anchors.get(previous) === anchor) {
      break;
    }
    if (previous.startsWith("voice:") || position !== undefined) {
      return from;
    }
    if (isTalkConsultRun(transcriptRunId(row))) {
      return from;
    }
    to--;
  }
  // The typed prompt may itself be the anchor. Its reply can finish while
  // the new caption is already on screen.
  return to > 0 || anchor === null ? to : from;
}

function visibleTalkAnchor(
  messages: readonly unknown[],
  anchor: string,
  displayedTails?: ReadonlyMap<string, string>,
) {
  const visible = savedMessageAnchors(messages);
  const start = visible.get(anchor);
  const tail = start && displayedTails?.get(start);
  return tail ? visible.get(tail) : start === undefined ? anchor : start;
}

// An acknowledgement can finish saving in the middle of tool activity. Keep
// it where its live caption started without changing the stored transcript.
export function placeTalkCaptions(
  props: Pick<ChatThreadProps, "messages" | "sessionKey" | "readRealtimeTalkConversation">,
  state: ChatThreadState,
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
    const saved = savedMessageAnchors(messages);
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
  for (const entry of captions) {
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
      const runId = transcriptRunId(result[from - 1]);
      if (
        to === from &&
        resolveMessageRole(result[from]) === "assistant" &&
        isTalkConsultRun(runId)
      ) {
        while (
          to > 0 &&
          persistedMessageEntryId(result[to - 1]) !== anchor &&
          transcriptRunId(result[to - 1]) === runId
        ) {
          const previous = result[to - 1];
          const role = resolveMessageRole(previous);
          if (
            role === "user" ||
            (role === "assistant" && assistantMessageCanOwnTurnActions(previous))
          ) {
            break;
          }
          to--;
        }
      }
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

function captionTurns(
  props: Pick<ChatThreadProps, "messages" | "readRealtimeTalkConversation">,
  liveAnswerRunId?: () => string | undefined,
) {
  const replaced = new Set<string>();
  let moved: { from: string | null | undefined; to: string | undefined } | undefined;
  const turns = (props.readRealtimeTalkConversation?.() ?? []).map((entry) => {
    const id = entry.transcriptId;
    const replacement = id && savedMessageAnchors(props.messages).has(id) ? id : undefined;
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
}

// Group history before resolving the live stream. Only saved rows can be
// split around a pending caption. The live stream is already a separate row.
export function pendingTalkAnchors(
  props: Pick<ChatThreadProps, "messages" | "readRealtimeTalkConversation">,
  displayedTails?: ReadonlyMap<string, string>,
) {
  return createMemo(
    () =>
      captionTurns(props).turns.flatMap(({ entry, replacement }) => {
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
) {
  const displayedTails = history?.displayedTails;
  const presentation = createMemo(() => projectPresentation(props.transcriptVisible ?? true));
  const presented = () => presentation().read();
  const savedIds = () => savedMessageAnchors(props.messages);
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
          !(entry.transcriptId && savedIds().has(entry.transcriptId))
        ) {
          speech.set(reply.id, entry);
        }
      }
      return speech;
    }).get(id);
  };
  const captions = createParkedProjection(() => captionTurns(props, liveAnswerRunId), presented);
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
    blocks(messageRowKeysById: ReadonlyMap<string, string>, rows: readonly TranscriptRow[]) {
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
