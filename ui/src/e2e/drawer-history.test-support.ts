import { expect, type JSHandle, type Page } from "playwright/test";
import { runQaGatewayFixture } from "../../../test/helpers/qa-gateway-cleanup.js";

type NavigationObservation = {
  event: {
    key: string;
    cancelable: boolean;
    sameDocument: boolean;
    prevented: boolean;
  } | null;
  navigationErrors: string[];
  errors: string[];
  commits: number;
  popstates: number;
  continued: boolean;
  stop(): void;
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
  let observation: JSHandle<NavigationObservation> | undefined;
  return runQaGatewayFixture(
    async () => {
      observation = await page.evaluateHandle(
        ({ destinationKey, continueAfterCancellation }) => {
          const navigation = window.navigation;
          if (!navigation) {
            throw new Error("Navigation API disappeared before traversal");
          }
          const result: NavigationObservation = {
            event: null,
            navigationErrors: [],
            errors: [],
            commits: 0,
            popstates: 0,
            continued: false,
            stop() {
              navigation.removeEventListener("navigate", attempt);
              navigation.removeEventListener("navigateerror", navigationError);
              navigation.removeEventListener("currententrychange", commit);
              window.removeEventListener("popstate", popstate);
              window.removeEventListener("error", error);
              window.removeEventListener("unhandledrejection", rejection);
            },
          };
          let observed: NavigateEvent | undefined;
          const attempt = (event: NavigateEvent) => {
            if (
              !observed &&
              event.navigationType === "traverse" &&
              event.destination.key === destinationKey
            ) {
              observed = event;
              queueMicrotask(() => {
                result.event = {
                  key: event.destination.key,
                  cancelable: event.cancelable,
                  sameDocument: event.destination.sameDocument,
                  prevented: event.defaultPrevented,
                };
              });
            }
          };
          const navigationError = (event: ErrorEvent) => {
            result.navigationErrors.push(String(event.error?.name));
            if (
              continueAfterCancellation &&
              !result.continued &&
              event.error?.name === "AbortError" &&
              observed?.defaultPrevented &&
              observed.cancelable &&
              observed.destination.sameDocument &&
              observed.destination.key === destinationKey
            ) {
              result.continued = true;
              history.back();
            }
          };
          const error = (event: ErrorEvent) => result.errors.push(event.message);
          const rejection = (event: PromiseRejectionEvent) =>
            result.errors.push(String(event.reason));
          const commit = () => result.commits++;
          const popstate = () => result.popstates++;
          navigation.addEventListener("navigate", attempt);
          navigation.addEventListener("navigateerror", navigationError);
          navigation.addEventListener("currententrychange", commit);
          window.addEventListener("popstate", popstate);
          window.addEventListener("error", error);
          window.addEventListener("unhandledrejection", rejection);
          return result;
        },
        {
          destinationKey: previous.key,
          continueAfterCancellation: returned !== undefined,
        },
      );
      const observed = observation;
      const { currentIndex, entries } = await browser.send("Page.getNavigationHistory");
      if (!Number.isInteger(steps) || steps <= 0) {
        throw new Error("Browser Back step count must be a positive integer");
      }
      const target = entries[currentIndex - steps];
      if (!target) {
        throw new Error("No browser history entry at the requested offset");
      }
      await browser.send("Page.navigateToHistoryEntry", { entryId: target.id });
      await expect.poll(() => observed.evaluate(({ event }) => event !== null)).toBe(true);
      expect(await observed.evaluate(({ event }) => event)).toEqual({
        key: previous.key,
        cancelable: true,
        sameDocument: true,
        prevented: true,
      });
      await expect
        .poll(() => observed.evaluate(({ navigationErrors }) => navigationErrors))
        .toEqual(["AbortError"]);
      if (returned) {
        expect(await observed.evaluate(({ continued }) => continued)).toBe(true);
        await returned();
      }
      expect(await observed.evaluate(({ navigationErrors }) => navigationErrors)).toEqual([
        "AbortError",
      ]);
      expect(await observed.evaluate(({ errors }) => errors)).toEqual([]);
      expect(await observed.evaluate(({ commits, popstates }) => ({ commits, popstates }))).toEqual(
        {
          commits: returned ? 1 : 0,
          popstates: returned ? 1 : 0,
        },
      );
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
    () => observation?.evaluate((value) => value.stop()),
    () => observation?.dispose(),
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
