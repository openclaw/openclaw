import { resolveGlobalSet } from "../../shared/global-singleton.js";

type TrackedDispatcher = {
  pending: number;
};

const activeDispatchers = resolveGlobalSet<TrackedDispatcher>(
  Symbol.for("openclaw.activeReplyDispatchers"),
  "close-only",
);

export function registerDispatcher(tracked: TrackedDispatcher): () => void {
  activeDispatchers.add(tracked);

  return () => {
    activeDispatchers.delete(tracked);
  };
}

export function getTotalPendingReplies(): number {
  let total = 0;
  for (const dispatcher of activeDispatchers) {
    total += dispatcher.pending;
  }
  return total;
}
