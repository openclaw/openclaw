import { createLoadingBoundary } from "@solidjs/signals";
import { createMemo, isPending } from "solid-js";
import type { PageReadResult } from "../../lib/page-request.ts";

export function createSystemsRead(completion: () => Promise<PageReadResult> | null) {
  const receipt = createMemo(() => ({ promise: completion() }), {
    equals: (a, b) => a.promise === b.promise,
  });
  const read = createMemo(() =>
    receipt().promise?.then((result) => {
      if (result) {
        throw result.error;
      }
    }),
  );
  const pending = createLoadingBoundary(
    () => isPending(read),
    () => true,
  );
  return { receipt, read, pending };
}
