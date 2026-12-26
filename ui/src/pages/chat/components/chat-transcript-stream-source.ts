import { createMemo } from "solid-js";
import { createParkedProjection } from "../../../lib/reactive/parked-projection.ts";
import { createDocumentVisibility } from "../../../lib/reactive/platform.ts";
import {
  buildCachedChatItems,
  findLiveStreamIndex,
  getChatItemsGeneration,
} from "../chat-thread.ts";
import { prepareChatStreamRender } from "./chat-message-markdown-view.tsx";
import type { StreamGroupOptions } from "./chat-message-stream-view.tsx";
import { isVisibleChatStream } from "./chat-position-projection.ts";
import { projectThreadMediaMessages } from "./chat-thread-media-gallery.ts";

export function createTranscriptStreamSource(
  input: Parameters<typeof buildCachedChatItems>[0],
  searchFiltering: boolean,
) {
  const visible = createMemo(createDocumentVisibility);
  const source = createParkedProjection(
    () => {
      const currentInput = { ...input };
      const items = buildCachedChatItems(currentInput);
      const unfilteredItems = searchFiltering
        ? buildCachedChatItems(
            {
              ...currentInput,
              searchOpen: false,
              searchQuery: undefined,
              messageRecovery: undefined,
            },
            "unfiltered",
          )
        : items;
      const threadMediaMessages = projectThreadMediaMessages(unfilteredItems);
      return {
        items,
        unfilteredItems,
        generation: getChatItemsGeneration(items),
        threadMediaMessages,
      };
    },
    () => visible()(),
  );
  const snapshot = createMemo(source, {
    equals: (previous, next) =>
      previous.items === next.items &&
      previous.unfilteredItems === next.unfilteredItems &&
      previous.generation === next.generation,
  })();
  const liveIndex = findLiveStreamIndex(snapshot.items);
  const liveStreamKey = liveIndex >= 0 ? snapshot.items[liveIndex]?.key : undefined;
  const live = createMemo(() => {
    const candidate = source().items[liveIndex];
    const part = candidate?.kind === "stream" ? candidate : undefined;
    return { part, prepared: part ? prepareChatStreamRender(part) : undefined };
  });
  const liveVisibility = createMemo(() => {
    const part = live().part;
    return Boolean(part && isVisibleChatStream(part));
  });
  liveVisibility();
  const resolveLiveStream: NonNullable<StreamGroupOptions["resolveLiveStream"]> = (part) => {
    const current = live().part;
    return current?.key === part.key ? current : part;
  };
  const liveReplyMissesSearch = () =>
    live().part !== undefined &&
    !input.searchQuery?.matchesStreams?.(source().items, prepareChatStreamRender);
  return { snapshot, live, liveStreamKey, resolveLiveStream, liveReplyMissesSearch, visible };
}
