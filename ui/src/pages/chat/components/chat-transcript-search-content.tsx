import { onSettled } from "solid-js";
import {
  type InlineScrollTarget,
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

function revealSearchTarget(
  region: Element,
  first: InlineScrollTarget,
  others?: readonly InlineScrollTarget[],
) {
  if (others?.length) {
    let { left, right } = first.getBoundingClientRect();
    for (const target of others) {
      const rect = target.getBoundingClientRect();
      left = Math.min(left, rect.left);
      right = Math.max(right, rect.right);
    }
    const style = getComputedStyle(region);
    const viewportLeft = region.getBoundingClientRect().left + region.clientLeft;
    const start = viewportLeft + (Number.parseFloat(style.scrollPaddingLeft) || 0);
    const end =
      viewportLeft + region.clientWidth - (Number.parseFloat(style.scrollPaddingRight) || 0);
    const offset = region.scrollLeft;
    const extent = region.scrollWidth - region.clientWidth;
    const rtl = style.direction === "rtl";
    const min = Math.ceil(Math.max(rtl ? -extent : 0, offset + right - end));
    const max = Math.floor(Math.min(rtl ? 0 : extent, offset + left - start));
    if (min <= max) {
      if (offset < min || offset > max) {
        region.scrollLeft = Math.max(min, Math.min(max, offset));
      }
      return;
    }
  }
  revealInlineInScrollRegion(region, first);
}

export function TranscriptSearchContent(props: TranscriptSearchProps & { query: string }) {
  const tablePans = new SearchTablePans();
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
            if (changed && query) {
              props.chat.transcript.trackSearchTables(tablePans);
            }
            const titles = event.currentTarget.closest<SessionProgressHovercardProvider>(
              "openclaw-session-progress-hovercard-provider",
            );
            search.setQuery(
              compileTranscriptSearch(value, (key, href) =>
                titles?.readSessionLinkTitle?.(key, href),
              ),
            );
            if (!query) {
              pendingReveal = undefined;
            } else if (changed) {
              void search.resumeEarlierHistory?.();
              const transcript = props.chat.transcript;
              const revealWhenReady = () => {
                if (
                  pendingReveal === revealWhenReady &&
                  transcript.scrollElement &&
                  search.snapshot.query.trim() === query
                ) {
                  let frames = 0;
                  const reveal = () => {
                    const element = transcript.scrollElement;
                    const matcher = search.snapshot.highlightMatcher;
                    if (!element || !matcher || search.snapshot.query.trim() !== query) {
                      return;
                    }
                    const viewport = element.getBoundingClientRect();
                    let first:
                      | { rect: DOMRect; match: NonNullable<ReturnType<typeof matcher.firstMatch>> }
                      | undefined;
                    let shown = false;
                    let hidden = false;
                    for (const bubble of transcript.messageElements?.elements.values() ?? []) {
                      const box = bubble.getBoundingClientRect();
                      if (box.bottom > viewport.top && box.top < viewport.bottom) {
                        shown = true;
                        const match = matcher.firstMatch(bubble);
                        if (match) {
                          const rect = match.range.getBoundingClientRect();
                          hidden ||= !rect.height;
                          if (rect.height && (!first || rect.top < first.rect.top)) {
                            first = { rect, match };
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
                    pendingReveal = undefined;
                    const { match } = first;
                    const { range, inlineTarget = range } = match.mathClips?.[0] ?? match;
                    let { clip } = match;
                    let { rect } = first;
                    if (match.mathClips) {
                      for (const part of match.mathClips) {
                        revealInlineInScrollRegion(part.clip, part.inlineTarget ?? part.range);
                      }
                      clip = clip?.parentElement?.closest(".markdown-table__viewport") ?? null;
                      rect = range.getBoundingClientRect();
                    }
                    const otherMathClips = match.mathClips?.slice(1);
                    while (clip) {
                      const region = clip;
                      const before = region.scrollLeft;
                      const otherTargets = otherMathClips
                        ?.filter((part) => region.contains(part.clip))
                        .map((part) => part.inlineTarget ?? part.range);
                      revealSearchTarget(region, inlineTarget, otherTargets);
                      if (
                        region instanceof HTMLElement &&
                        region.scrollHeight > region.clientHeight
                      ) {
                        revealInScrollRegion(region, range);
                        rect = range.getBoundingClientRect();
                      }
                      if (region.classList.contains("markdown-table__viewport")) {
                        tablePans.preview(region, before);
                      }
                      clip = region.parentElement?.closest(".markdown-table__viewport") ?? null;
                    }
                    if (rect.top < viewport.top || rect.bottom > viewport.bottom) {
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
