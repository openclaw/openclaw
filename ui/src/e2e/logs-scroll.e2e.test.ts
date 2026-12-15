import { webkit, type Browser, type BrowserContextOptions } from "playwright";
import { expect, it } from "vitest";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

let webkitBrowser: Browser;
const suite = createControlUiE2eSuite({
  name: "Logs wheel reachability",
  resources: {
    async run() {
      webkitBrowser = await webkit.launch({ headless: true });
    },
    async close() {
      await webkitBrowser?.close();
    },
  },
});

function tail(start: number, count: number) {
  return {
    file: "/synthetic/gateway.log",
    cursor: start + count,
    lines: Array.from({ length: count }, (_, offset) => {
      const index = start + offset;
      return JSON.stringify({
        time: new Date(1_800_000_000_000 + index * 10).toISOString(),
        level: ["info", "info", "info", "warn", "error"][index % 5],
        subsystem: `data-lane-${index % 20}`,
        message: `Data log ${String(index).padStart(6, "0")} ${index % 100 === 0 ? "needle" : "routine"}: synthetic structured detail for stream profiling.`,
      });
    }),
  };
}

suite.define(() => {
  it.each([
    { engine: "chromium", width: 1440, height: 900 },
    { engine: "chromium", width: 390, height: 844 },
    { engine: "webkit", width: 1440, height: 900 },
    { engine: "webkit", width: 390, height: 844 },
  ])(
    "restores the Logs reader on Back and Forward but follows on a fresh entry ($engine, $width px)",
    async ({ engine, width, height }) => {
      const mobile = width === 390;
      const mobileInput = mobile && engine === "chromium";
      const options: BrowserContextOptions = {
        viewport: { width, height },
        isMobile: mobileInput,
        hasTouch: mobileInput,
        serviceWorkers: "block",
      };
      const context =
        engine === "chromium"
          ? await suite.newBrowserContext(options)
          : await webkitBrowser.newContext(options);
      try {
        const page = await context.newPage();
        page.setDefaultTimeout(10_000);
        page.setDefaultNavigationTimeout(10_000);
        await installMockGateway(page, {
          methodResponses: {
            "logs.tail": {
              cases: [
                { match: { cursor: 500 }, response: tail(500, 0) },
                { response: tail(0, 500) },
              ],
            },
          },
        });
        const stream = page.getByRole("region", { name: "Logs", exact: true });
        const follow = page.getByRole("switch", { name: "Auto-follow", includeHidden: true });
        const readingPosition = () =>
          stream.evaluate((element) => {
            const top = element.getBoundingClientRect().top;
            const row = Array.from(element.querySelectorAll(".log-row")).find(
              (candidate) => candidate.getBoundingClientRect().bottom > top,
            );
            return (
              row && {
                text: row.textContent,
                offset: row.getBoundingClientRect().top - top,
                scrollTop: element.scrollTop,
              }
            );
          });
        const beginReading = async () => {
          await page.getByText(/Data log 000499 routine:/).waitFor({ state: "visible" });
          await expect.poll(() => follow.isChecked()).toBe(true);
          await stream.hover();
          const tailRow = await readingPosition();
          const wheel = await stream.evaluateHandle((element) => {
            const state = { settled: false };
            element.addEventListener(
              "wheel",
              () => {
                const start = element.scrollTop;
                const onScrollEnd = () => {
                  if (element.scrollTop < start) {
                    state.settled = true;
                    element.removeEventListener("scrollend", onScrollEnd);
                  }
                };
                element.addEventListener("scrollend", onScrollEnd);
              },
              { once: true },
            );
            return state;
          });
          try {
            await page.mouse.wheel(0, -1200);
            await expect.poll(() => wheel.evaluate((state) => state.settled)).toBe(true);
          } finally {
            await wheel.dispose();
          }
          await expect.poll(() => follow.isChecked()).toBe(false);
          let previous: Awaited<ReturnType<typeof readingPosition>>;
          await expect
            .poll(async () => {
              const row = await readingPosition();
              const settled =
                row &&
                row.text !== tailRow?.text &&
                row.text === previous?.text &&
                row.offset === previous.offset &&
                row.scrollTop === previous.scrollTop;
              previous = row;
              return Boolean(settled);
            })
            .toBe(true);
          return previous!;
        };
        const openSettingsLink = async (route: string) => {
          if (mobile) {
            await page
              .locator(".topbar .mobile-nav-toggle:not(.topbar-back):visible")
              .first()
              .click();
          }
          await page.locator(`.settings-sidebar__item[href="${route}"]`).click();
        };
        const expectReader = async (
          expected: NonNullable<Awaited<ReturnType<typeof readingPosition>>>,
        ) => {
          await expect
            .poll(async () => {
              const actual = await readingPosition();
              return actual?.text === expected.text && actual.scrollTop === expected.scrollTop
                ? Math.abs(actual.offset - expected.offset)
                : Infinity;
            })
            .toBeLessThanOrEqual(1);
          await expect.poll(() => follow.isChecked()).toBe(false);
        };

        await page.goto(`${suite.server.baseUrl}logs`, { waitUntil: "commit" });
        const beforeBack = await beginReading();
        await openSettingsLink("/settings/about");
        await page.waitForURL("**/settings/about", { waitUntil: "commit" });
        await page.locator("openclaw-about-page").waitFor();
        await stream.waitFor({ state: "detached" });
        await page.requestGC();
        await page.goBack({ waitUntil: "commit" });
        await page.waitForURL("**/logs", { waitUntil: "commit" });
        await expectReader(beforeBack);

        await page.goForward({ waitUntil: "commit" });
        await page.waitForURL("**/settings/about", { waitUntil: "commit" });
        await page.locator("openclaw-about-page").waitFor();
        await stream.waitFor({ state: "detached" });
        await openSettingsLink("/logs");
        const beforeForward = await beginReading();
        await page.goBack({ waitUntil: "commit" });
        await page.waitForURL("**/settings/about", { waitUntil: "commit" });
        await page.locator("openclaw-about-page").waitFor();
        await stream.waitFor({ state: "detached" });
        await page.requestGC();
        await page.goForward({ waitUntil: "commit" });
        await page.waitForURL("**/logs", { waitUntil: "commit" });
        await expectReader(beforeForward);
      } finally {
        await (engine === "chromium" ? suite.closeBrowserContext(context) : context.close());
      }
    },
  );

  it.each([
    { engine: "chromium", width: 390, height: 844, action: "wheel" },
    { engine: "webkit", width: 1440, height: 1000, action: "wheel" },
    { engine: "webkit", width: 390, height: 844, action: "refresh" },
  ] as const)(
    "keeps the newest log reachable after $action in $engine ($width px)",
    async ({ engine, width, height, action }) => {
      const options = {
        viewport: { width, height },
        isMobile: width < 600,
        hasTouch: width < 600,
        serviceWorkers: "block" as const,
      };
      const context =
        engine === "chromium"
          ? await suite.newBrowserContext(options)
          : await webkitBrowser.newContext(options);
      try {
        const page = await context.newPage();
        const errors: string[] = [];
        page.on("pageerror", (error) => errors.push(error.message));
        const gateway = await installMockGateway(page, {
          methodResponses: {
            "logs.tail": {
              sequence: [0, 500, 1_000, 1_500, 2_000].map((start) =>
                tail(start, start === 2_000 ? 0 : 500),
              ),
            },
          },
        });
        await page.goto(`${suite.server.baseUrl}logs`);
        await page
          .getByText(/Data log 001999 routine:/)
          .waitFor()
          .catch(async (cause: unknown) => {
            const state = await page.locator(".log-stream").evaluate((element) => ({
              top: element.scrollTop,
              height: element.scrollHeight,
              viewport: element.clientHeight,
              first: element.querySelector(".log-row")?.textContent,
              last: element.querySelector(".log-row:last-child")?.textContent,
              retained: element.querySelector(".log-row")?.getAttribute("aria-setsize"),
            }));
            throw new Error(
              `Initial log window: ${JSON.stringify({ state, errors, reads: (await gateway.getRequests("logs.tail")).length })}`,
              { cause },
            );
          });
        const stream = page.getByRole("region", { name: "Logs", exact: true });
        await stream.scrollIntoViewIfNeeded();
        if (action === "refresh") {
          await gateway.setMethodResponse("logs.tail", tail(10_000, 500));
          await page.getByRole("button", { name: "More actions", exact: true }).click();
          await page.getByRole("menuitem", { name: "Refresh", exact: true }).click();
          await page.getByText(/Data log 010499 routine:/).waitFor();
          await stream.scrollIntoViewIfNeeded();
          await expect
            .poll(() => stream.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight))
            .toBeLessThan(2);
          expect(errors).toEqual([]);
          return;
        }
        const autoFollow = page.getByRole("switch", {
          name: "Auto-follow",
          exact: true,
          includeHidden: true,
        });
        await autoFollow.uncheck();
        await gateway.setMethodResponse("logs.tail", tail(2_000, 0));
        const after = await gateway.deferNext("logs.tail");
        await gateway.waitForRequest("logs.tail", { after });
        await stream.hover();
        await page.mouse.wheel(0, -1_000_000);
        await expect.poll(() => stream.evaluate((element) => element.scrollTop)).toBe(0);
        await gateway.resolveDeferred("logs.tail", tail(2_000, 500));
        await page.getByText(/Data log 000500 needle:/).waitFor();
        expect(await stream.evaluate((element) => element.scrollTop)).toBe(0);
        await stream.scrollIntoViewIfNeeded();

        await page.mouse.wheel(0, 1_000_000);
        await expect
          .poll(() => stream.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight))
          .toBeLessThan(2);
        const last = page.getByText(/Data log 002499 routine:/);
        await expect
          .poll(async () => {
            const [row, clip] = await Promise.all([last.boundingBox(), stream.boundingBox()]);
            return Boolean(
              row &&
              clip &&
              row.y >= clip.y &&
              row.y + row.height <= clip.y + clip.height &&
              row.y >= 0 &&
              row.y + row.height <= height,
            );
          })
          .toBe(true);
        expect(await page.locator(".log-row").count()).toBeLessThan(100);
        await expect.poll(() => autoFollow.isChecked()).toBe(true);
        expect(errors).toEqual([]);
      } finally {
        await (engine === "chromium" ? suite.closeBrowserContext(context) : context.close());
      }
    },
  );
});
