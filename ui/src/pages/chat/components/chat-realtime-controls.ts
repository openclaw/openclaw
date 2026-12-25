import { createMemo } from "solid-js";
import {
  isRealUserInput,
  normalizeRoleForGrouping,
  resolveMessageRole,
} from "../../../lib/chat/message-normalizer.ts";
import { createParkedProjection } from "../../../lib/reactive/parked-projection.ts";
import { projectPresentation } from "../../../lib/reactive/presentation.ts";
import {
  isStandaloneTalkSpeech,
  talkAnswerRunId,
  talkProgressRunId,
} from "../chat-assistant-reply.ts";
import type { ChatAvatarProps } from "../chat-avatar-view.tsx";
import { isChatHistoryEntryVisible } from "../chat-thread-facts.ts";
import { persistedMessageEntryId } from "../chat-thread-items.ts";
import { isTalkConsultRun, transcriptRunId } from "../chat-thread-run-identity.ts";
import type { RealtimeTalkConversationEntry } from "../talk/conversation-state.ts";
import type { ChatThreadProps, ChatThreadState } from "./chat-thread-interactions.ts";
import type { TranscriptRow } from "./chat-transcript-layout.ts";
import { createTranscriptMemo, transcriptArraysEqual } from "./chat-transcript-memo.ts";

const linkedSpeech = createTranscriptMemo<Map<string, RealtimeTalkConversationEntry>>();
const historyAnchors = createTranscriptMemo<Map<string, string | null>>();
const visibleSuccessors = createTranscriptMemo<Map<string | null, string>>();

const orderedTalkHistory = createTranscriptMemo<{
  messages: unknown[];
  displayedTails?: ReadonlyMap<string, string>;
}>();

// A typed follow-up can reach history before a caption already visible above it.
// Preserve that position in this pane without rewriting storage or crossing a divider.
function beforeTypedFollowUp(
  result: readonly unknown[],
  from: number,
  anchor: string | null,
  anchors: ReadonlyMap<string, string | null>,
) {
  let to = from;
  while (to > 0) {
    const row = result[to - 1];
    const previous = persistedMessageEntryId(row);
    if (!previous) {
      return from;
    }
    if (previous === anchor || anchors.get(previous) === anchor) {
      break;
    }
    if (previous.startsWith("voice:") || anchors.has(previous)) {
      return from;
    }
    if (isTalkConsultRun(transcriptRunId(row))) {
      return from;
    }
    const role = normalizeRoleForGrouping(resolveMessageRole(row));
    if (role !== "assistant" && role !== "tool" && !isRealUserInput(row)) {
      return from;
    }
    to--;
  }
  // The typed prompt may itself be the anchor. Its reply can finish while
  // the new caption is already on screen.
  return to > 0 || anchor === null ? to : from;
}

function savedMessageAnchors(messages: readonly unknown[]) {
  return historyAnchors(messages, [], () => {
    // Keep the saved ID for reconciliation, but place live speech at the
    // preceding visible entry when Chat filters that ID out of history.
    const anchors = new Map<string, string | null>();
    let previous: string | null = null;
    for (const [index, id] of messages.map(persistedMessageEntryId).entries()) {
      if (id) {
        if (isChatHistoryEntryVisible(messages[index])) {
          previous = id;
        }
        anchors.set(id, previous);
      }
    }
    return anchors;
  });
}

// A repeated fallback or late handoff reason has no row of its own. Resolve
// it the same way before grouping system events and when placing a caption.
export function resolveTalkRowAnchor(
  messages: readonly unknown[],
  anchor: string,
  rows: Pick<ReadonlySet<string>, "has">,
): string | null {
  if (rows.has(anchor)) {
    return anchor;
  }
  let previous: string | null = null;
  for (const id of savedMessageAnchors(messages).keys()) {
    if (id === anchor) {
      return previous;
    }
    if (rows.has(id)) {
      previous = id;
    }
  }
  return anchor;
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

function resolveTalkTurns(
  entries: readonly RealtimeTalkConversationEntry[],
  messages: readonly unknown[],
  liveAnswerRunId?: () => string | undefined,
) {
  const replaced = new Set<string>();
  let moved: { from: string | null | undefined; to: string | undefined } | undefined;

  const turns = entries.filter(hasCaptionText).map((entry) => {
    const id = entry.transcriptId;
    const replacement = id && savedMessageAnchors(messages).has(id) ? id : undefined;
    if (replacement) {
      replaced.add(replacement);
    }

    const reply = entry.findConsultReply?.(messages, liveAnswerRunId?.());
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

// A spoken question or acknowledgement can finish saving in the middle of tool activity. Keep
// it where its live caption started without changing the stored transcript.
export function placeTalkCaptions(
  props: Pick<ChatThreadProps, "messages" | "readRealtimeTalkConversation">,
  state: ChatThreadState,
) {
  const { messages, readRealtimeTalkConversation } = props;
  // Keep placements only while the saved row or the live caption is present.
  if (state.talkCaptionAnchors?.size) {
    const saved = savedMessageAnchors(messages);
    for (const id of state.talkCaptionAnchors.keys()) {
      if (!saved.has(id)) {
        state.talkCaptionAnchors.delete(id);
      }
    }
  }
  const captions = readRealtimeTalkConversation?.();
  // End Talk clears the call owner. Keep only row IDs for this session so
  // the next history update does not undo a placement the user already saw.
  const turns = captions?.length ? resolveTalkTurns(captions, messages).turns : [];
  for (const { entry } of turns) {
    if (entry.transcriptId && !entry.findConsultReply && entry.afterMessageId !== undefined) {
      // IDs can arrive after first paint, even in reverse. Keep the map in
      // caption order so saved siblings inherit their visible positions.
      const visible = (state.talkCaptionAnchors ??= new Map());
      visible.delete(entry.transcriptId);
      visible.set(entry.transcriptId, entry.afterMessageId);
    }
  }
  const savedAnchors = state.talkCaptionAnchors;
  if (!savedAnchors?.size) {
    return { messages };
  }
  return orderedTalkHistory(messages, [...savedAnchors].flat(), () => {
    // Resolve siblings against their displayed positions without mutating the call's IDs.
    const anchors = new Map(savedAnchors);
    const positions = new Map(Array.from(anchors.keys(), (id, index) => [id, index]));
    let result = messages;
    const displayedTails = new Map<string, string>();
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
      const previous = result[from - 1];
      const previousId = persistedMessageEntryId(previous);
      if (previousId === anchor) {
        continue;
      }
      // A fast answer may commit before its spoken introduction finishes.
      // Only the introduction can cross that answer, never a user interruption.
      const answerRun =
        previousId && isStandaloneTalkSpeech(result[from]) ? talkAnswerRunId(previous) : undefined;
      const runId = answerRun ?? talkProgressRunId(previous);
      const progressEnd = answerRun ? from - 1 : from;
      let to = runId ? progressEnd : beforeTypedFollowUp(result, from, anchor, anchors);
      if (runId) {
        while (
          to > 0 &&
          persistedMessageEntryId(result[to - 1]) !== anchor &&
          talkProgressRunId(result[to - 1]) === runId
        ) {
          to--;
        }
        // A caption anchored inside an earlier run's activity follows the whole
        // row, including tool results added while the caption was saving.
        if (to < progressEnd && to > 0 && talkProgressRunId(result[to - 1]) === runId) {
          continue;
        }
      }
      if (answerRun && previousId) {
        const before = to ? persistedMessageEntryId(result[to - 1]) : null;
        if (before !== anchor && !(before && anchors.get(before) === anchor)) {
          continue;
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
        if (result === messages) {
          result = messages.slice();
        }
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
) {
  return createMemo(
    () =>
      resolveTalkTurns(props.readRealtimeTalkConversation?.() ?? [], props.messages).turns.flatMap(
        ({ entry, replacement }) => {
          const anchor =
            !replacement &&
            entry.afterMessageId &&
            visibleTalkAnchor(props.messages, entry.afterMessageId, displayedTails);
          return anchor ? [anchor] : [];
        },
      ),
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
  displayedTails?: ReadonlyMap<string, string>,
) {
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
          !(entry.transcriptId && savedMessageAnchors(messages).has(entry.transcriptId))
        ) {
          speech.set(reply.id, entry);
        }
      }
      return speech;
    }).get(id);
  };
  const captions = createParkedProjection(() => {
    const entries = props.readRealtimeTalkConversation?.() ?? [];
    return resolveTalkTurns(entries, props.messages, liveAnswerRunId);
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
              anchor = resolveTalkRowAnchor(props.messages, anchor, messageRowKeysById);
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
