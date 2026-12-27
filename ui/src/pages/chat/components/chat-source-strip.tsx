import { lazy, Show } from "solid-js";
import type { extractChatSourcePreviews } from "../../../lib/chat/source-previews.ts";
import type { LinkFaviconFetcher } from "../link-favicon-cache.ts";
import { ChatLazyBoundary } from "./chat-lazy-boundary.tsx";

const ChatSourcePreviews = lazy(() => import("./chat-source-previews.tsx"), {
  export: "ChatSourcePreviews",
});

export function ChatSourceStrip(props: {
  sources: ReturnType<typeof extractChatSourcePreviews>;
  fetchFavicon?: LinkFaviconFetcher;
}) {
  return (
    <Show when={props.sources.length > 0}>
      <ChatLazyBoundary>
        <ChatSourcePreviews sources={props.sources} fetchFavicon={props.fetchFavicon} />
      </ChatLazyBoundary>
    </Show>
  );
}
