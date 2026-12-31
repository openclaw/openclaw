import { onSettled } from "solid-js";
import {
  revealInlineInScrollRegion,
  revealInScrollRegion,
} from "../../../components/scroll-state.ts";
import type { SessionProgressHovercardProvider } from "../../../components/session-progress-hovercard.runtime.tsx";
import { listen } from "../../../lib/reactive/listener.ts";
import { compileTranscriptSearch } from "../chat-transcript-query.ts";
import { SearchTablePans } from "./chat-search-table-pans.ts";
import type { TranscriptSearchProps } from "./chat-transcript-search.tsx";

export function TranscriptSearchContent(
  props: TranscriptSearchProps & { readInput: () => HTMLInputElement },
) {
  const tablePans = new SearchTablePans();
  let pendingReveal: (() => void) | undefined;
  const applyInput = (input: HTMLInputElement) => {
    const value = input.value;
    const query = value.trim();
    const search = props.search;
    const changed = query !== search.snapshot.query.trim();
    if (changed && query) {
      props.chat.transcript.trackSearchTables(tablePans);
    }
    const titles = input.closest<SessionProgressHovercardProvider>(
      "openclaw-session-progress-hovercard-provider",
    );
    search.setQuery(
      compileTranscriptSearch(value, (key, href) => titles?.readSessionLinkTitle?.(key, href)),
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
              const height = element.scrollHeight;
              transcript.scrollToOffset(
                element.scrollTop + rect.top - viewport.top - (viewport.height - rect.height) / 2,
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
  };
  onSettled(() => {
    const search = props.search;
    const input = props.readInput();
    const onInput = () => applyInput(input);
    const stopInput = listen(input, "input", onInput);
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
    if (input.value !== search.snapshot.query) {
      onInput();
    }
    void resume();
    return () => {
      stopInput();
      pendingReveal = undefined;
      if (search.resumeEarlierHistory === resume) {
        search.resumeEarlierHistory = undefined;
      }
    };
  });

  return null;
}
