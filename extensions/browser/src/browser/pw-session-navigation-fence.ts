import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import type { Page } from "playwright-core";
import { resolveBrowserNavigationTimeoutMs } from "./act-policy.js";
import type { BrowserNavigationPolicyOptions } from "./navigation-guard.js";
import {
  tabFences,
  createTabFence,
  type Invocation,
  type NavigationDocumentHandler,
  type NavigationAuthorityFenceDisposeOptions,
} from "./pw-session-navigation-tab-fence.js";
export type {
  NavigationDocumentRoute,
  NavigationDocumentRequest,
  NavigationAuthorityFenceDisposeOptions,
} from "./pw-session-navigation-tab-fence.js";
/** Fence every Chromium redirect hop, including separately hosted iframe targets. */
export async function installNavigationAuthorityFence(
  page: Page,
  policy: BrowserNavigationPolicyOptions,
  onError: (error: unknown) => void,
  handleDocument?: NavigationDocumentHandler,
): Promise<(options?: NavigationAuthorityFenceDisposeOptions) => Promise<unknown>> {
  const assertCurrent = policy.assertNavigationCurrent ?? (() => {});
  let tab = tabFences.get(page);
  if (!tab) {
    const session = await page.context().newCDPSession(page);
    // A concurrent invocation may have attached the tab meanwhile.
    tab = tabFences.get(page);
    if (tab) {
      void session.detach().catch(() => {});
    } else {
      tab = createTabFence(page, session);
      tabFences.set(page, tab);
    }
  }
  const { session, states, initialization, invocations, notify } = tab;
  const inFlight = new Set<Promise<void>>();
  let closing = false;
  let failed = false;
  const fail = (error: unknown) => {
    failed = true;
    onError(error);
    notify();
  };
  const assertTargetCurrent = () => {
    assertCurrent();
    if (closing || failed) {
      throw new Error("Browser navigation authority fence is no longer admitting targets");
    }
  };
  const invocation: Invocation = {
    policy,
    handleDocument,
    inFlight,
    isOpen: () => !closing && !failed,
    fail,
    assertTargetCurrent,
  };
  invocations.add(invocation);
  tab.standing.set(policy);
  const dispose = async (options: NavigationAuthorityFenceDisposeOptions = {}) => {
    const deadline = createDeferred<never>();
    const timer = setTimeout(() => {
      deadline.reject(new Error("Browser navigation did not settle before authority cleanup"));
    }, resolveBrowserNavigationTimeoutMs());
    // Bound each wait, not a detached cleanup coroutine that could later release
    // the claim after the timeout path has retained it.
    const bounded = <T>(operation: Promise<T>) => Promise.race([operation, deadline.promise]);
    const checkCurrent = () => {
      try {
        assertCurrent();
      } catch (error) {
        fail(error);
      }
    };
    const stopLoading = async () => {
      // Chromium accepts this command only on the top-level target. It stops
      // the WebContents' entire frame tree, including out-of-process iframes.
      if (!page.isClosed()) {
        await bounded(session.send("Page.stopLoading"));
        // The command acknowledgement is the terminal ownership boundary. CDP
        // does not consistently emit Network.loadingFailed for every committed
        // streaming document, so do not wait for an optional follow-up event.
        for (const state of states.values()) {
          state.documents.clear();
        }
        notify();
      }
    };
    const drain = async () => {
      while (!page.isClosed() && (inFlight.size > 0 || initialization.size > 0)) {
        await bounded(Promise.allSettled([...inFlight, ...initialization]));
      }
    };
    try {
      checkCurrent();
      // Actions such as `location.href = ...` can resolve in Playwright before
      // this independently attached session receives the queued document event.
      // A same-target round trip establishes an event-delivery barrier before
      // the first idle-state decision releases this invocation's claim.
      await bounded(session.send("Runtime.evaluate", { expression: "void 0" }));
      let loadingSettled = false;
      for (;;) {
        // Capture before reading state so a terminal event cannot notify
        // between the predicate and the wait and leave cleanup asleep.
        const changed = tab.changed();
        if (!loadingSettled && options.stopLoading) {
          await stopLoading();
          loadingSettled = true;
        }
        const activeDocuments = [...states.values()].some((state) => state.documents.size > 0);
        if (
          failed ||
          page.isClosed() ||
          (!activeDocuments && inFlight.size === 0 && initialization.size === 0)
        ) {
          break;
        }
        await bounded(changed);
      }
      closing = true;
      checkCurrent();
      if (failed) {
        await stopLoading();
      }
      await drain();
      checkCurrent();
      // Include frames registered while cancellation awaited protocol replies.
      if (failed) {
        await stopLoading();
        await drain();
      }
      invocations.delete(invocation);
      notify();
      if (invocations.size === 0) {
        // The next invocation's document tracking starts after this one's has stopped.
        await bounded(tab.release());
      }
      return undefined;
    } catch (error) {
      closing = true;
      if (page.isClosed()) {
        invocations.delete(invocation);
        notify();
        return undefined;
      }
      fail(error);
      // Unconfirmed cancellation must not release pending requests: the closed
      // claim stays and refuses every document. Only this genuinely failed
      // cleanup requires closing the selected tab to recover. Later invocations
      // have nothing of this one's left to wait for.
      for (const state of states.values()) {
        state.documents.clear();
      }
      notify();
      return error;
    } finally {
      clearTimeout(timer);
    }
  };
  let started = false;
  try {
    await tab.ready;
    await tab.untilReleased();
    started = true;
    await tab.claim();
    while (initialization.size > 0) {
      await Promise.all(initialization);
    }
    assertTargetCurrent();
  } catch (error) {
    fail(error);
    if (started) {
      await dispose();
    } else {
      // Nothing of this invocation started, so it only gives up its claim.
      invocations.delete(invocation);
      notify();
    }
    throw error;
  }
  return dispose;
}
