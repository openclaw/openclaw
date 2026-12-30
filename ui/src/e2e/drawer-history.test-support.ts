import { expect, type CDPSession, type Page } from "playwright/test";
import { runQaGatewayFixture } from "../../../test/helpers/qa-gateway-cleanup.js";

type HistorySnapshot = {
  key: string;
  index: number;
  url: string;
  state: unknown;
  length: number;
  entries: Array<{ key: string; index: number; url: string }>;
};

type NavigationAttempt = {
  key: string;
  index: number;
  url: string;
  cancelable: boolean;
  userInitiated: boolean;
  sameDocument: boolean;
  prevented: boolean;
};

type NavigationObservation = {
  attempts: NavigationAttempt[];
  navigationErrors: string[];
  errors: string[];
  commits: number;
  popstates: number;
  overflow: boolean;
  cancellation: {
    event: NavigationAttempt;
    history: HistorySnapshot;
    commits: number;
    popstates: number;
  } | null;
};

const HISTORY_SNAPSHOT = `(() => {
  const navigation = window.navigation;
  const current = navigation?.currentEntry;
  if (!navigation || !current) throw new Error("This browser Back assertion requires the Navigation API");
  return {
    key: current.key, index: current.index, url: location.href, state: history.state,
    length: history.length,
    entries: navigation.entries().map(({ key, index, url }) => ({ key, index, url })),
  };
})()`;

// Browser-owned literal code avoids transformed callback helpers. The native
// binding is one-way: reporting must not grant activation between Back requests.
const INSTALL_OBSERVATION = `((destinationKey) => {
  const navigation = window.navigation;
  const send = window.openclawDrawerHistoryReceipt;
  if (!navigation || typeof send !== "function") throw new Error("Drawer history observation is unavailable");
  if (window.openclawStopDrawerHistoryObservation) throw new Error("A drawer history observer is already installed");
  const attempts = [];
  const result = { navigationErrors: [], errors: [], commits: 0, popstates: 0, overflow: false, cancellation: null };
  const describe = (event) => ({
    key: event.destination.key, index: event.destination.index, url: event.destination.url,
    cancelable: event.cancelable, userInitiated: event.userInitiated,
    sameDocument: event.destination.sameDocument,
    prevented: event.defaultPrevented,
  });
  const historySnapshot = () => ({
    key: navigation.currentEntry.key, index: navigation.currentEntry.index,
    url: location.href, state: history.state, length: history.length,
    entries: navigation.entries().map(({ key, index, url }) => ({ key, index, url })),
  });
  const report = () => send(JSON.stringify({ ...result, attempts: attempts.map(describe) }));
  const append = (target, value) => {
    if (target.length < 8) target.push(value);
    else result.overflow = true;
  };
  let firstAttempt;
  const attempt = (event) => {
    if (event.navigationType !== "traverse") return;
    if (!firstAttempt && event.destination.key === destinationKey) firstAttempt = event;
    append(attempts, event);
    report();
  };
  const navigationError = (event) => {
    append(result.navigationErrors, String(event.error?.name));
    if (!result.cancellation && firstAttempt) result.cancellation = {
      event: describe(firstAttempt), history: historySnapshot(),
      commits: result.commits, popstates: result.popstates,
    };
    report();
  };
  const error = (event) => { append(result.errors, event.message); report(); };
  const rejection = (event) => { append(result.errors, String(event.reason)); report(); };
  const commit = () => { result.commits++; report(); };
  const popstate = () => { result.popstates++; report(); };
  navigation.addEventListener("navigate", attempt);
  navigation.addEventListener("navigateerror", navigationError);
  navigation.addEventListener("currententrychange", commit);
  window.addEventListener("popstate", popstate);
  window.addEventListener("error", error);
  window.addEventListener("unhandledrejection", rejection);
  window.openclawStopDrawerHistoryObservation = () => {
    navigation.removeEventListener("navigate", attempt);
    navigation.removeEventListener("navigateerror", navigationError);
    navigation.removeEventListener("currententrychange", commit);
    window.removeEventListener("popstate", popstate);
    window.removeEventListener("error", error);
    window.removeEventListener("unhandledrejection", rejection);
    delete window.openclawStopDrawerHistoryObservation;
    delete window.openclawDrawerHistoryReceipt;
  };
})`;

async function evaluateWithoutGesture(browser: CDPSession, contextId: number, expression: string) {
  const response = await browser.send("Runtime.evaluate", {
    expression,
    contextId,
    returnByValue: true,
    userGesture: false,
  });
  if (response.exceptionDetails) {
    throw new Error(
      response.exceptionDetails.exception?.description ?? response.exceptionDetails.text,
    );
  }
  return response.result.value;
}

// Chromium's protocol sends the same browser traversal as page.goBack without
// its commit waiter: a deliberately canceled navigation never commits.
async function browserBackThroughDrawer(page: Page, steps: number, returned?: () => Promise<void>) {
  expect(page.context().browser()?.browserType().name()).toBe("chromium");
  const browser = await page.context().newCDPSession(page);
  const contexts = new Set<number>();
  let mainFrame = "";
  let mainContext: number | undefined;
  let installed = false;
  let binding = false;
  let observed: NavigationObservation | undefined;
  let observationError: Error | undefined;
  const onContext = ({
    context,
  }: {
    context: { id: number; auxData?: { isDefault?: boolean; frameId?: string } };
  }) => {
    if (context.auxData?.isDefault && context.auxData.frameId === mainFrame) {
      contexts.add(context.id);
      mainContext = context.id;
    }
  };
  const onDestroyed = ({ executionContextId }: { executionContextId: number }) => {
    contexts.delete(executionContextId);
    if (mainContext === executionContextId) {
      mainContext = undefined;
    }
  };
  const onBinding = (event: { name: string; payload: string; executionContextId: number }) => {
    if (event.name !== "openclawDrawerHistoryReceipt" || !contexts.has(event.executionContextId)) {
      return;
    }
    try {
      if (event.payload.length > 65_536) {
        throw new Error("Drawer history receipt exceeds its bound");
      }
      observed = JSON.parse(event.payload) as NavigationObservation;
    } catch (error) {
      observationError =
        error instanceof Error
          ? error
          : new Error("Invalid drawer history receipt", { cause: error });
    }
  };
  const observation = () => {
    if (observationError) {
      throw observationError;
    }
    return observed;
  };
  const contextId = () => {
    if (mainContext === undefined) {
      throw new Error("The main browser execution context is unavailable");
    }
    return mainContext;
  };
  browser.on("Runtime.executionContextCreated", onContext);
  browser.on("Runtime.executionContextDestroyed", onDestroyed);
  browser.on("Runtime.bindingCalled", onBinding);
  return runQaGatewayFixture(
    async () => {
      await browser.send("Page.enable");
      mainFrame = (await browser.send("Page.getFrameTree")).frameTree.frame.id;
      await browser.send("Runtime.enable");
      await expect.poll(() => mainContext).not.toBeUndefined();
      const before = (await evaluateWithoutGesture(
        browser,
        contextId(),
        HISTORY_SNAPSHOT,
      )) as HistorySnapshot;
      const previous = before.entries.find(({ index }) => index === before.index - 1);
      if (!previous) {
        throw new Error("No preceding top-level history entry");
      }
      await browser.send("Runtime.addBinding", {
        name: "openclawDrawerHistoryReceipt",
        executionContextId: contextId(),
      });
      binding = true;
      await evaluateWithoutGesture(
        browser,
        contextId(),
        `${INSTALL_OBSERVATION}(${JSON.stringify(previous.key)})`,
      );
      installed = true;
      const { currentIndex, entries } = await browser.send("Page.getNavigationHistory");
      if (!Number.isInteger(steps) || steps <= 0) {
        throw new Error("Browser Back step count must be a positive integer");
      }
      const target = entries[currentIndex - steps];
      if (!target) {
        throw new Error("No browser history entry at the requested offset");
      }
      await browser.send("Page.navigateToHistoryEntry", { entryId: target.id });
      await expect.poll(() => observation()?.cancellation != null).toBe(true);
      const first = observation()!.cancellation!;
      const expected = {
        key: previous.key,
        index: previous.index,
        url: previous.url,
        cancelable: true,
        userInitiated: true,
        sameDocument: true,
        prevented: true,
      };
      expect(first.event).toEqual(expected);
      expect(first.history).toEqual(before);
      expect({ commits: first.commits, popstates: first.popstates }).toEqual({
        commits: 0,
        popstates: 0,
      });
      expect(observation()!.navigationErrors).toEqual(["AbortError"]);
      expect(observation()!.errors).toEqual([]);
      const second = { ...expected, cancelable: false, prevented: false };
      if (returned) {
        // Cancellation consumes history-action activation. Do not renew it while
        // delivering the receipt or observing the subsequent ordinary Back.
        await page.goBack();
        await expect.poll(() => observation()?.attempts).toEqual([expected, second]);
        await returned();
      }
      await expect
        .poll(() => observation()?.attempts)
        .toEqual(returned ? [expected, second] : [expected]);
      expect(observation()!.navigationErrors).toEqual(["AbortError"]);
      expect(observation()!.errors).toEqual([]);
      expect(observation()!.overflow).toBe(false);
      expect({ commits: observation()!.commits, popstates: observation()!.popstates }).toEqual({
        commits: returned ? 1 : 0,
        popstates: returned ? 1 : 0,
      });
      const after = (await evaluateWithoutGesture(
        browser,
        contextId(),
        HISTORY_SNAPSHOT,
      )) as HistorySnapshot;
      if (returned) {
        expect(after).toMatchObject({
          key: previous.key,
          index: previous.index,
          url: previous.url,
          length: before.length,
          entries: before.entries,
        });
      } else {
        expect(after).toEqual(before);
      }
      return { before, after };
    },
    async () => {
      if (installed) {
        await evaluateWithoutGesture(
          browser,
          contextId(),
          "window.openclawStopDrawerHistoryObservation()",
        );
      }
    },
    async () => {
      if (binding) {
        await browser.send("Runtime.removeBinding", { name: "openclawDrawerHistoryReceipt" });
      }
    },
    () => {
      browser.off("Runtime.executionContextCreated", onContext);
      browser.off("Runtime.executionContextDestroyed", onDestroyed);
      browser.off("Runtime.bindingCalled", onBinding);
    },
    () => browser.detach(),
  );
}

export function closeDrawerWithBrowserBack(page: Page, steps = 1) {
  return browserBackThroughDrawer(page, steps);
}

// Request the real second Back directly from the first cancellation receipt.
// Natural Activity restoration must win over any pending drawer-return focus.
export function returnThroughDrawerWithBrowserBack(page: Page, returned: () => Promise<void>) {
  return browserBackThroughDrawer(page, 1, returned);
}
