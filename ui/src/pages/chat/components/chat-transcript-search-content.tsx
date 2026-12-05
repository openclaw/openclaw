import { onSettled } from "solid-js";
import { Icon } from "../../../components/solid/icon.tsx";
import { registerChatSessionEnglish } from "../../../i18n/locales/en-chat-session.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import "../../../components/tooltip.ts";
import { compileTranscriptSearch } from "../chat-transcript-query.ts";
import type { TranscriptSearchProps } from "./chat-transcript-search.tsx";

registerEnglishCatalog(registerChatSessionEnglish);

export function TranscriptSearchContent(props: TranscriptSearchProps & { query: string }) {
  let pendingReveal: (() => void) | undefined;
  onSettled(() => {
    const search = props.search;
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
          ref={(element) => props.search.focusInput(element)}
          onInput={(event) => {
            const value = event.currentTarget.value;
            const query = value.trim();
            const search = props.search;
            const changed = query !== search.snapshot.query.trim();
            search.setQuery(compileTranscriptSearch(value));
            if (!query) {
              pendingReveal = undefined;
            } else if (changed) {
              void search.resumeEarlierHistory?.();
              // Reveal the first match after its filtered rows commit, not on Escape.
              const transcript = props.chat.transcript;
              const revealWhenReady = () => {
                // An empty filtered transcript has no scroll element until a matching page commits.
                if (
                  pendingReveal === revealWhenReady &&
                  transcript.scrollElement &&
                  search.snapshot.query.trim() === query
                ) {
                  pendingReveal = undefined;
                  // Rows for the new offset and sections Find opens can appear after it settles.
                  let frames = 0;
                  const reveal = () => {
                    const element = transcript.scrollElement;
                    const matcher = search.snapshot.highlightMatcher;
                    if (!element || !matcher || search.snapshot.query.trim() !== query) {
                      return;
                    }
                    const viewport = element.getBoundingClientRect();
                    let first: DOMRect | undefined;
                    let clip: Element | null = null;
                    let shown = false;
                    let hidden = false;
                    for (const bubble of transcript.messageElements?.elements.values() ?? []) {
                      const box = bubble.getBoundingClientRect();
                      if (box.bottom > viewport.top && box.top < viewport.bottom) {
                        shown = true;
                        const entry = matcher.matchBlock(bubble).nodes[0];
                        const match = entry?.matches[0];
                        if (entry && match) {
                          const range = document.createRange();
                          range.setStart(entry.node, match.from);
                          range.setEnd(entry.node, match.to);
                          const rect = range.getBoundingClientRect();
                          hidden ||= !rect.height;
                          if (rect.height && (!first || rect.top < first.top)) {
                            first = rect;
                            clip = entry.clip;
                          }
                        }
                      }
                    }
                    if ((!shown || hidden) && ++frames < 60) {
                      requestAnimationFrame(reveal);
                      return;
                    }
                    if (!first) {
                      return;
                    }
                    if (clip) {
                      const bounds = clip.getBoundingClientRect();
                      if (first.left < bounds.left || first.right > bounds.right) {
                        clip.scrollLeft +=
                          first.left - bounds.left - Math.max(0, (bounds.width - first.width) / 2);
                      }
                    }
                    if (first.top < viewport.top || first.bottom > viewport.bottom) {
                      // Measuring a newly mounted row can move its range during this scroll.
                      const height = element.scrollHeight;
                      transcript.scrollToOffset(
                        element.scrollTop +
                          first.top -
                          viewport.top -
                          (viewport.height - first.height) / 2,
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
