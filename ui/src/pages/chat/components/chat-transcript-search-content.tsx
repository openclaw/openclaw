import { onSettled } from "solid-js";
import {
  revealInlineInScrollRegion,
  revealInScrollRegion,
} from "../../../components/scroll-state.ts";
import type { SessionProgressHovercardProvider } from "../../../components/session-progress-hovercard.runtime.tsx";
import { Icon } from "../../../components/solid/icon.tsx";
import { registerChatSessionEnglish } from "../../../i18n/locales/en-chat-session.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import "../../../components/tooltip.ts";
import { compileTranscriptSearch } from "../chat-transcript-query.ts";
import { SearchTablePans } from "./chat-search-table-pans.ts";
import type { TranscriptSearchProps } from "./chat-transcript-search.tsx";

registerEnglishCatalog(registerChatSessionEnglish);

export function TranscriptSearchContent(props: TranscriptSearchProps & { query: string }) {
  const tablePans = new SearchTablePans();
  let input: HTMLInputElement | undefined;
  let pendingReveal: (() => void) | undefined;
  onSettled(() => {
    const search = props.search;
    const titleProvider = input?.closest<SessionProgressHovercardProvider>(
      "openclaw-session-progress-hovercard-provider",
    );
    const stopTitles = titleProvider?.subscribeSessionLinkTitles?.(() => {
      const query = search.snapshot.query;
      if (query.trim()) {
        search.setQuery(
          compileTranscriptSearch(query, (key, href) =>
            titleProvider.readSessionLinkTitle(key, href),
          ),
        );
      }
    });
    let reading = false;
    const resume = async () => {
      if (reading || !search.snapshot.query.trim()) {
        return;
      }
      reading = true;
      try {
        while (search.resumeEarlierHistory === resume && search.snapshot.query.trim()) {
          const page = props.chat.historyPagination;
          const visibility = props.chat.transcriptVisible;
          const presented =
            typeof visibility === "object" ? visibility.isPresented() : visibility !== false;
          if (!presented || !page?.connected || page.error || !(await page.onSearchEarlier?.())) {
            break;
          }
          if (pendingReveal) {
            onSettled(pendingReveal);
          }
        }
      } finally {
        reading = false;
      }
    };
    search.resumeEarlierHistory = resume;
    void resume();
    return () => {
      stopTitles?.();
      pendingReveal = undefined;
      if (search.resumeEarlierHistory === resume) {
        search.resumeEarlierHistory = undefined;
      }
    };
  });

  return (
    <>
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
          placeholder={t("chat.thread.searchPlaceholder")}
          aria-label={t("chat.thread.search")}
          value={props.query}
          ref={(element) => {
            input = element;
            props.search.focusInput(element);
          }}
          onInput={(event) => {
            const value = event.currentTarget.value;
            const query = value.trim();
            const search = props.search;
            const changed = query !== search.snapshot.query.trim();
            if (changed && query) {
              props.chat.transcript.trackSearchTables(tablePans);
            }
            const titleProvider = event.currentTarget.closest<SessionProgressHovercardProvider>(
              "openclaw-session-progress-hovercard-provider",
            );
            search.setQuery(
              compileTranscriptSearch(value, (key, href) =>
                titleProvider?.readSessionLinkTitle?.(key, href),
              ),
            );
            if (!query) {
              pendingReveal = undefined;
            } else if (changed) {
              void search.resumeEarlierHistory?.();
              // Reveal the first match after its filtered rows commit, not on Escape.
              const transcript = props.chat.transcript;
              const revealWhenReady = () => {
                if (
                  pendingReveal === revealWhenReady &&
                  transcript.scrollElement &&
                  search.snapshot.query.trim() === query
                ) {
                  // Rows for the new offset and sections Find opens can appear after it settles.
                  let frames = 0;
                  const reveal = () => {
                    const element = transcript.scrollElement;
                    const matcher = search.snapshot.highlightMatcher;
                    if (!element || !matcher || search.snapshot.query.trim() !== query) {
                      return;
                    }
                    const viewport = element.getBoundingClientRect();
                    let first: { rect: DOMRect; range: Range; clip: Element | null } | undefined;
                    let shown = false;
                    let hidden = false;
                    for (const bubble of transcript.messageElements?.elements.values() ?? []) {
                      const box = bubble.getBoundingClientRect();
                      if (box.bottom > viewport.top && box.top < viewport.bottom) {
                        shown = true;
                        const match = matcher.firstMatch(bubble);
                        if (match) {
                          const { range, clip } = match;
                          const rect = range.getBoundingClientRect();
                          hidden ||= !rect.height;
                          if (rect.height && (!first || rect.top < first.rect.top)) {
                            first = { rect, range, clip };
                          }
                        }
                      }
                    }
                    if ((!shown || hidden) && ++frames < 60) {
                      requestAnimationFrame(reveal);
                      return;
                    }
                    if (!first) {
                      matcher.onNextMatch(revealWhenReady);
                      return;
                    }
                    // A live reply can keep the viewport mounted before a matching page arrives.
                    pendingReveal = undefined;
                    const { range } = first;
                    let { rect, clip } = first;
                    while (clip) {
                      const before = clip.scrollLeft;
                      revealInlineInScrollRegion(clip, range);
                      if (clip instanceof HTMLElement && clip.scrollHeight > clip.clientHeight) {
                        revealInScrollRegion(clip, range);
                        rect = range.getBoundingClientRect();
                      }
                      if (clip.classList.contains("markdown-table__viewport")) {
                        tablePans.preview(clip, before);
                      }
                      clip = clip.parentElement?.closest(".markdown-table__viewport") ?? null;
                    }
                    if (rect.top < viewport.top || rect.bottom > viewport.bottom) {
                      // Measuring a newly mounted row can move its range during this scroll.
                      const height = element.scrollHeight;
                      transcript.scrollToOffset(
                        element.scrollTop +
                          rect.top -
                          viewport.top -
                          (viewport.height - rect.height) / 2,
                        () => {
                          if (++frames < 60) {
                            requestAnimationFrame(() => {
                              if (element.scrollHeight !== height) {
                                reveal();
                              }
                            });
                          }
                        },
                      );
                    }
                  };
                  transcript.scrollToOffset(0, () => requestAnimationFrame(reveal));
                }
              };
              pendingReveal = revealWhenReady;
              onSettled(revealWhenReady);
            }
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
    </>
  );
}
