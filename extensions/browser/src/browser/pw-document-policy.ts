import type { Page } from "playwright-core";
import { withCdpDocumentRead, type CurrentDocumentPolicy } from "./cdp-page-session.js";
import { withPageScopedCdpClient } from "./pw-session.page-cdp.js";
import { withSnapshotFrameGuard } from "./pw-snapshot-page.js";

/** Keep a reader's source and navigation lifetime together at the actual producer. */
export async function withPageDocumentRead<T>(
  page: Page,
  policy: CurrentDocumentPolicy,
  run: () => Promise<T>,
): Promise<T> {
  if (!policy.assertCurrentUrlAllowed) {
    return await run();
  }
  return await withSnapshotFrameGuard({
    page,
    frame: page.mainFrame(),
    signal: policy.signal,
    run: async (assertCurrent) => {
      const result = await withPageScopedCdpClient({
        page,
        signal: policy.signal,
        fn: async (send) =>
          await withCdpDocumentRead(send, policy, async () => {
            assertCurrent();
            const captured = await run();
            assertCurrent();
            return captured;
          }),
      });
      assertCurrent();
      return result;
    },
  });
}
