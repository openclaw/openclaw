import { createMemo } from "solid-js";
import {
  isRealUserInput,
  normalizeRoleForGrouping,
  resolveMessageRole,
} from "../../../lib/chat/message-normalizer.ts";
import { createParkedProjection } from "../../../lib/reactive/parked-projection.ts";
import { projectPresentation } from "../../../lib/reactive/presentation.ts";
import type { ChatAvatarProps } from "../chat-avatar-view.tsx";
import { isChatHistoryEntryVisible } from "../chat-thread-facts.ts";
import { persistedMessageEntryId } from "../chat-thread-items.ts";
import type { ChatThreadProps, ChatThreadState } from "./chat-thread-interactions.ts";
import type { TranscriptRow } from "./chat-transcript-layout.ts";
import { createTranscriptMemo, transcriptArraysEqual } from "./chat-transcript-memo.ts";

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

export function placeTalkCaptions(
  props: Pick<ChatThreadProps, "messages" | "readRealtimeTalkConversation">,
  state: ChatThreadState,
) {
  const { messages } = props;
  // Keep placements only while the saved row or the live caption is present.
  if (state.talkCaptionAnchors?.size) {
    const saved = savedMessageAnchors(messages);
    for (const id of state.talkCaptionAnchors.keys()) {
      if (!saved.has(id)) {
        state.talkCaptionAnchors.delete(id);
      }
    }
  }
  for (const entry of props.readRealtimeTalkConversation?.() ?? []) {
    if (entry.transcriptId && entry.afterMessageId !== undefined) {
      (state.talkCaptionAnchors ??= new Map()).set(entry.transcriptId, entry.afterMessageId);
    }
  }
  const savedAnchors = state.talkCaptionAnchors;
  if (!savedAnchors?.size) {
    return { messages };
  }
  return orderedTalkHistory(messages, [...savedAnchors].flat(), () => {
    // Resolve siblings against their displayed positions without mutating the call's IDs.
    const anchors = new Map(savedAnchors);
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
      const to = beforeTypedFollowUp(result, from, anchor, anchors);
      if (to < from) {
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
  displayedTails?: ReadonlyMap<string, string>,
) {
  const presentation = createMemo(() => projectPresentation(props.transcriptVisible ?? true));
  const presented = () => presentation().read();
  const savedIds = () => savedMessageAnchors(props.messages);
  const captions = createParkedProjection(() => {
    const replaced = new Set<string>();
    const turns = (props.readRealtimeTalkConversation?.() ?? []).map((entry) => {
      const id = entry.transcriptId;
      const replacement = id && savedIds().has(id) ? id : undefined;
      if (replacement) {
        replaced.add(replacement);
      }
      return { entry, replacement };
    });
    return { turns, replaced };
  }, presented);
  const hasEntries = createMemo(() => captions().turns.some((turn) => !turn.replacement));
  return {
    hasEntries,
    presented,
    // Live content is placed between whole rows. Keep later messages from
    // joining the row above a pending caption until history contains it.
    pendingAnchors: createMemo(
      () =>
        captions().turns.flatMap(({ entry, replacement }) => {
          const anchor =
            !replacement &&
            entry.afterMessageId &&
            visibleTalkAnchor(props.messages, entry.afterMessageId, displayedTails);
          return anchor ? [anchor] : [];
        }),
      { equals: transcriptArraysEqual },
    ),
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
