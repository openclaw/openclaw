import { expect, type Disposable, type JSHandle, type Page } from "playwright/test";
import { runQaGatewayFixture } from "../../../test/helpers/qa-gateway-cleanup.js";

type NavigationAttempt = {
  key: string;
  index: number;
  url: string;
  cancelable: boolean;
  sameDocument: boolean;
  prevented: boolean;
};

type NavigationObservation = {
  attempts: NavigationAttempt[];
  navigationErrors: string[];
  errors: string[];
  commits: number;
  popstates: number;
  cancellation: {
    event: NavigationAttempt;
    history: Awaited<ReturnType<typeof historySnapshot>>;
    commits: number;
    popstates: number;
  } | null;
};

async function historySnapshot(page: Page) {
  return page.evaluate(() => {
    const navigation = window.navigation;
    const current = navigation?.currentEntry;
    if (!navigation || !current) {
      throw new Error("This browser Back assertion requires the Navigation API");
    }
    return {
      key: current.key,
      index: current.index,
      url: location.href,
      state: history.state,
      length: history.length,
      entries: navigation.entries().map(({ key, index, url }) => ({ key, index, url })),
    };
  });
}

// Chromium's protocol sends the same browser traversal as page.goBack without
// its commit waiter: a deliberately canceled navigation never commits.
async function browserBackThroughDrawer(page: Page, steps: number, returned?: () => Promise<void>) {
  expect(page.context().browser()?.browserType().name()).toBe("chromium");
  const before = await historySnapshot(page);
  const previous = before.entries.find(({ index }) => index === before.index - 1);
  if (!previous) {
    throw new Error("No preceding top-level history entry");
  }
  const browser = await page.context().newCDPSession(page);
  let stopObservation: JSHandle<() => void> | undefined;
  let binding: Disposable | undefined;
  let observed: NavigationObservation | undefined;
  return runQaGatewayFixture(
    async () => {
      binding = await page.exposeBinding(
        "__openclawDrawerHistoryReceipt",
        ({ frame }, value: NavigationObservation) => {
          expect(frame).toBe(page.mainFrame());
          observed = value;
        },
      );
      stopObservation = await page.evaluateHandle(
        ({ destinationKey }) => {
          const navigation = window.navigation;
          if (!navigation) {
            throw new Error("Navigation API disappeared before traversal");
          }
          const send = (
            window as Window & {
              __openclawDrawerHistoryReceipt?: (value: NavigationObservation) => Promise<void>;
            }
          ).__openclawDrawerHistoryReceipt;
          if (typeof send !== "function") {
            throw new Error("Drawer history receipt binding is unavailable");
          }
          const result: NavigationObservation = {
            attempts: [],
            navigationErrors: [],
            errors: [],
            commits: 0,
            popstates: 0,
            cancellation: null,
          };
          const report = () => {
            void send.call(window, result);
          };
          const describe = (event: NavigateEvent): NavigationAttempt => ({
            key: event.destination.key,
            index: event.destination.index,
            url: event.destination.url,
            cancelable: event.cancelable,
            sameDocument: event.destination.sameDocument,
            prevented: event.defaultPrevented,
          });
          let firstAttempt: NavigateEvent | undefined;
          const attempt = (event: NavigateEvent) => {
            if (event.navigationType === "traverse") {
              if (!firstAttempt && event.destination.key === destinationKey) {
                firstAttempt = event;
              }
              queueMicrotask(() => {
                result.attempts.push(describe(event));
                report();
              });
            }
          };
          const navigationError = (event: ErrorEvent) => {
            result.navigationErrors.push(String(event.error?.name));
            if (!result.cancellation && firstAttempt) {
              result.cancellation = {
                event: describe(firstAttempt),
                history: {
                  key: navigation.currentEntry!.key,
                  index: navigation.currentEntry!.index,
                  url: location.href,
                  state: history.state,
                  length: history.length,
                  entries: navigation.entries().map(({ key, index, url }) => ({ key, index, url })),
                },
                commits: result.commits,
                popstates: result.popstates,
              };
            }
            report();
          };
          const error = (event: ErrorEvent) => {
            result.errors.push(event.message);
            report();
          };
          const rejection = (event: PromiseRejectionEvent) => {
            result.errors.push(String(event.reason));
            report();
          };
          const commit = () => {
            result.commits++;
            report();
          };
          const popstate = () => {
            result.popstates++;
            report();
          };
          navigation.addEventListener("navigate", attempt);
          navigation.addEventListener("navigateerror", navigationError);
          navigation.addEventListener("currententrychange", commit);
          window.addEventListener("popstate", popstate);
          window.addEventListener("error", error);
          window.addEventListener("unhandledrejection", rejection);
          return () => {
            navigation.removeEventListener("navigate", attempt);
            navigation.removeEventListener("navigateerror", navigationError);
            navigation.removeEventListener("currententrychange", commit);
            window.removeEventListener("popstate", popstate);
            window.removeEventListener("error", error);
            window.removeEventListener("unhandledrejection", rejection);
          };
        },
        { destinationKey: previous.key },
      );
      const { currentIndex, entries } = await browser.send("Page.getNavigationHistory");
      if (!Number.isInteger(steps) || steps <= 0) {
        throw new Error("Browser Back step count must be a positive integer");
      }
      const target = entries[currentIndex - steps];
      if (!target) {
        throw new Error("No browser history entry at the requested offset");
      }
      await browser.send("Page.navigateToHistoryEntry", { entryId: target.id });
      await expect
        .poll(() => observed?.cancellation !== null && observed?.cancellation !== undefined)
        .toBe(true);
      const first = observed!.cancellation!;
      const expected = {
        key: previous.key,
        index: previous.index,
        url: previous.url,
        cancelable: true,
        sameDocument: true,
        prevented: true,
      };
      expect(first.event).toEqual(expected);
      expect(first.history).toEqual(before);
      expect({ commits: first.commits, popstates: first.popstates }).toEqual({
        commits: 0,
        popstates: 0,
      });
      expect(observed!.navigationErrors).toEqual(["AbortError"]);
      expect(observed!.errors).toEqual([]);
      if (returned) {
        // Avoid issuing another traversal reentrantly from navigateerror.
        // Send the next Back after copying the cancellation receipt to Node.
        await page.goBack();
        await expect
          .poll(() => observed?.attempts)
          .toEqual([expected, { ...expected, prevented: false }]);
        await returned();
      }
      await expect
        .poll(() => observed?.attempts)
        .toEqual(returned ? [expected, { ...expected, prevented: false }] : [expected]);
      expect(observed!.navigationErrors).toEqual(["AbortError"]);
      expect(observed!.errors).toEqual([]);
      expect({ commits: observed!.commits, popstates: observed!.popstates }).toEqual({
        commits: returned ? 1 : 0,
        popstates: returned ? 1 : 0,
      });
      const after = await historySnapshot(page);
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
    () => stopObservation?.evaluate((stop) => stop()),
    () => stopObservation?.dispose(),
    () => binding?.dispose(),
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
