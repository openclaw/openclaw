import { createMemo, lazy, Show } from "solid-js";
import { Icon } from "../../../components/solid/icon.tsx";
import { registerChatSessionEnglish } from "../../../i18n/locales/en-chat-session.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import "../../../components/tooltip.ts";
import { projectOwner } from "../../../lib/reactive/projection.ts";
import type { ChatProps } from "../chat-view-frame.ts";
import { ChatLazyBoundary } from "./chat-lazy-boundary.tsx";
import type { TranscriptSearchState } from "./chat-transcript-search-state.ts";

registerEnglishCatalog(registerChatSessionEnglish);

const TranscriptSearchContent = lazy(() => import("./chat-transcript-search-content.tsx"), {
  export: "TranscriptSearchContent",
});

export type TranscriptSearchProps = {
  search: TranscriptSearchState;
  chat: Pick<ChatProps, "historyPagination" | "transcriptVisible" | "transcript">;
};

export function TranscriptSearch(props: TranscriptSearchProps) {
  const source = createMemo(() => projectOwner(props.search, (owner) => owner.snapshot, Object.is));
  let input!: HTMLInputElement;
  return (
    <Show when={source().read().open}>
      <div
        class="agent-chat__search-bar"
        onKeyDown={(event) => {
          if (
            event.key !== "Escape" ||
            event.defaultPrevented ||
            event.isComposing ||
            event.keyCode === 229
          ) {
            return;
          }
          event.preventDefault();
          event.stopPropagation();
          props.search.close();
        }}
      >
        <Icon name="search" />
        <input
          type="text"
          autocorrect="off"
          autocapitalize="off"
          spellcheck="false"
          placeholder={t("chat.thread.searchPlaceholder")}
          aria-label={t("chat.thread.search")}
          ref={(element) => {
            input = element;
            element.value = props.search.snapshot.query;
            props.search.focusInput(element);
          }}
        />
        <openclaw-tooltip prop:content={t("chat.thread.closeSearch")}>
          <button
            class="btn btn--ghost"
            aria-label={t("chat.thread.closeSearch")}
            onClick={() => props.search.close()}
          >
            <Icon name="x" />
          </button>
        </openclaw-tooltip>
      </div>
      <ChatLazyBoundary>
        <TranscriptSearchContent search={props.search} chat={props.chat} readInput={() => input} />
      </ChatLazyBoundary>
    </Show>
  );
}
