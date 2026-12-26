import { createMemo } from "solid-js";
import { readChatThreadMessageIdentity } from "../../../lib/chat/history-message-identity.ts";
import { createParkedProjection } from "../../../lib/reactive/parked-projection.ts";
import { projectPresentation } from "../../../lib/reactive/presentation.ts";
import type { ChatAvatarProps } from "../chat-avatar-view.tsx";
import { resolveTalkRowAnchor, savedMessageAnchors } from "../chat-talk-anchors.ts";
import { displayChatHistory } from "../chat-thread-facts.ts";
import { isPendingSendMessage, persistedMessageEntryId } from "../chat-thread-items.ts";
import { endedTalkPlacements, visibleTalkCaptions } from "../talk/conversation-state.ts";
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
  let to = from;
  while (to > 0) {
    const row = result[to - 1];
    const previous = persistedMessageEntryId(row);
    if (!previous) {
      // The typed bubble can still be waiting for its own history receipt.
      const input = readChatThreadMessageIdentity(row);
      if (input?.role === "user" && (input.id || isPendingSendMessage(row))) {
        to--;
        continue;
      }
      return from;
    }
    if (previous === anchor) {
      break;
    }
    // A second call can finish saving while the first call is draining.
    const position = positions.get(previous);
    if (position !== undefined && position > capturedAt) {
      to--;
      continue;
    }
    if (anchors.get(previous) === anchor) {
      break;
    }
    if (position !== undefined) {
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
    if (previous.startsWith("voice:")) {
      return from;
    }
    to--;
  }
  // The typed prompt may itself be the anchor. Its reply can finish while
  // the new caption is already on screen.
  return to > 0 || anchor === null ? to : from;
}

function visibleTalkAnchor(
  { messages, messagesWithContext }: Pick<ChatThreadProps, "messages" | "messagesWithContext">,
  anchor: string,
  displayedTails?: ReadonlyMap<string, string | null>,
) {
  const visible = savedMessageAnchors(messages);
  const start = visible.get(anchor);
  // Only a known hidden Side Chat predecessor belongs before the first local row.
  if (
    start === undefined &&
    messagesWithContext &&
    savedMessageAnchors(messagesWithContext).has(anchor)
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

export function placeTalkCaptions(
  props: Pick<
    ChatThreadProps,
    "messages" | "messagesWithContext" | "sessionKey" | "readRealtimeTalkConversation"
  >,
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
    if (entry.transcriptId && entry.afterMessageId !== undefined) {
      remember(entry.transcriptId, entry.afterMessageId);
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
      const to = savedCaptionPosition(result, from, anchor, anchors, positions, id);
      if (to < from) {
        // New captions reference the raw history tail. If this row moved up,
        // later speech follows the row that was already visible below it.
        displayedTails.set(id, persistedMessageEntryId(result[from - 1]));
        result.splice(to, 0, ...result.splice(from, 1));
      }
    }
    return { messages: result, displayedTails };
  });
}

export function projectRealtimeTalkConversation(
  props: Pick<
    ChatThreadProps,
    | "assistantName"
    | "userName"
    | "messages"
    | "messagesWithContext"
    | "readRealtimeTalkConversation"
    | "transcriptVisible"
  >,
  readAvatar?: () => {
    assistant: ChatAvatarProps["assistant"];
    mediaReadAllowed?: boolean;
    show: boolean;
  },
  place?: (
    read: NonNullable<ChatThreadProps["readRealtimeTalkConversation"]>,
  ) => ReturnType<typeof placeTalkCaptions>,
) {
  const presentation = createMemo(() => projectPresentation(props.transcriptVisible ?? true));
  const presented = () => presentation().read();
  const savedIds = () => savedMessageAnchors(props.messages);
  const captions = createParkedProjection(() => {
    const replaced = new Set<string>();
    const entries = props.readRealtimeTalkConversation?.() ?? [];
    const turns = visibleTalkCaptions(entries).map((entry) => {
      const id = entry.transcriptId;
      const replacement = id && savedIds().has(id) ? id : undefined;
      if (replacement) {
        replaced.add(replacement);
      }
      return { entry, replacement };
    });
    return { entries, turns, replaced };
  }, presented);
  // Placement and keyed rows must use the same snapshot while the pane is hidden.
  const history = createMemo(
    () =>
      place?.(() => captions().entries) ?? { messages: props.messages, displayedTails: undefined },
    {
      equals: (left, right) =>
        left.messages === right.messages && left.displayedTails === right.displayedTails,
    },
  )();
  const { displayedTails } = history;
  const hasEntries = createMemo(() => captions().turns.some((turn) => !turn.replacement));
  return {
    history,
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
            visibleTalkAnchor(props, entry.afterMessageId, displayedTails);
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
