import { createMemo, onSettled } from "solid-js";
import { observeIntersection } from "../../lib/reactive/observers.ts";

/** One mount belongs to one usable cursor. Keep the request and retry policy in the catalog. */
export function CatalogPageSentinel(props: { initialCount?: number; onLoadMore: () => void }) {
  let edge!: HTMLDivElement;
  const initialCount = createMemo(() => props.initialCount);
  onSettled(() => {
    const count = initialCount();
    if (
      count !== undefined &&
      count % 2 === 1 &&
      getComputedStyle(edge).getPropertyValue("--catalog-row-columns").trim() === "2"
    ) {
      // The first server page can lose a card to installed filtering or deduplication.
      props.onLoadMore();
      return undefined;
    }
    let requested = false;
    return observeIntersection(
      [edge],
      (entries) => {
        if (!requested && entries.some((entry) => entry.isIntersecting)) {
          requested = true;
          props.onLoadMore();
        }
      },
      { root: edge.closest(".content"), rootMargin: "0px 0px 320px" },
    );
  });
  return <div ref={(node) => (edge = node)} class="catalog-page-sentinel" aria-hidden="true" />;
}
