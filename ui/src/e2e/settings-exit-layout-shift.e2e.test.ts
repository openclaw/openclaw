import { expect, it } from "vitest";
import { finishElementAnimations } from "../test-helpers/animations.ts";
import { installMockGateway, waitForControlUiRoute } from "../test-helpers/control-ui-e2e.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
  holdModuleResponse,
} from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Settings navigation layout shift",
  startServerBeforeBrowser: true,
});

const targets = [
  { pathname: "/usage", routeId: "usage" },
  { pathname: "/templates", routeId: "templates" },
] as const;
const settings = { pathname: "/settings/model-providers", routeId: "model-providers" };
const cases = targets.flatMap((target) => [
  { from: settings, to: target, width: 400 },
  { from: settings, to: target, width: 820 },
  { from: settings, to: target, width: 1280 },
  { from: target, to: settings, width: 1280 },
]);

suite.define(() => {
  it("keeps the Settings build label still when the code font finishes loading", () =>
    suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const font = await holdModuleResponse(page, /jetbrains-mono-latin[.]woff2/);
      await installMockGateway(page);
      await page.goto(`${suite.server.baseUrl}settings/model-providers`, {
        waitUntil: "domcontentloaded",
      });
      const label = page.locator(".settings-sidebar__footer .sidebar-footer-build__text");
      await label.waitFor();
      const textEdges = () =>
        label.evaluate((element) => {
          const range = document.createRange();
          range.selectNodeContents(element);
          const { left, right } = range.getBoundingClientRect();
          return [left, right];
        });
      const before = await textEdges();
      font.release();
      const loaded = await page.evaluate(
        async () => (await document.fonts.load('11px "JetBrains Mono"')).length,
      );
      expect(loaded).toBeGreaterThan(0);
      expect(await textEdges()).toEqual(before);
      // oxlint-disable-next-line unicorn/prefer-dom-node-text-content -- Only rendered text exposes line breaks between glyph boxes.
      expect(await label.innerText()).not.toContain("\n");
      const family = await label.evaluate((element) => getComputedStyle(element).fontFamily);
      expect(family).toMatch(/^"?JetBrains Mono/u);
    }));

  it.each([400, 820, 1280])(
    "keeps the agent trigger still as the roster arrives at %ipx",
    (width) =>
      suite.withPage(
        { ...createControlUiE2eContextOptions(), viewport: { width, height: 900 } },
        async ({ page }) => {
          const gateway = await installMockGateway(page, { heldMethods: ["agents.list"] });
          await page.goto(`${suite.server.baseUrl}settings/model-providers`);
          await waitForControlUiRoute(page, settings);
          const trigger = page.locator(".settings-sidebar__agent--header .agent-select__trigger");
          if (width < 1280) {
            await page.locator(".topbar-nav-toggle").click();
          }
          await trigger.waitFor();
          await page.locator(".shell-nav").evaluate(finishElementAnimations);
          await page.evaluate(() => document.fonts.ready);
          expect(await trigger.locator(".agent-select__avatar").count()).toBe(0);
          const before = await trigger.boundingBox();
          expect(before).not.toBeNull();
          const chevron = trigger.locator(".agent-select__chevron");
          const beforeChevron = await chevron.boundingBox();
          await gateway.waitForRequest("agents.list");
          await gateway.resolveDeferred("agents.list");
          await trigger.locator(".agent-select__avatar").waitFor();
          expect(await trigger.boundingBox()).toEqual(before);
          expect(await chevron.boundingBox()).toEqual(beforeChevron);
        },
      ),
  );

  it.each(cases)(
    "keeps the shell still from $from.pathname to $to.pathname at $width px",
    ({ from, to, width }) =>
      suite.withPage(
        { ...createControlUiE2eContextOptions(), viewport: { width, height: 900 } },
        async ({ page }) => {
          const config = { gateway: { controlUi: { experimental: { templates: true } } } };
          await installMockGateway(page, {
            methodResponses: {
              "config.get": {
                config,
                sourceConfig: config,
                hash: "settings-exit-templates-config",
                valid: true,
                issues: [],
              },
            },
          });
          await page.goto(`${suite.server.baseUrl}${from.pathname.slice(1)}`);
          await waitForControlUiRoute(page, from);
          const topbarGeometry = () =>
            page.evaluate(() =>
              [".topbar-nav-toggle", ".topbar-search"].map((selector) => {
                const rect = document.querySelector(selector)?.getBoundingClientRect();
                return rect && [rect.x, rect.y, rect.width, rect.height];
              }),
            );
          const settingsTopbar = await topbarGeometry();
          const phoneUsageActions = width === 400 && to.routeId === "usage";
          const settingsNewSession = phoneUsageActions
            ? await page.locator(".header-new-session").boundingBox()
            : null;
          const phoneHeaderAnchors = () =>
            page.evaluate(() => {
              const pill = document
                .querySelector(".topnav-shell__actions")!
                .getBoundingClientRect();
              const title = document.querySelector(".topbar-page-title")!.getBoundingClientRect();
              return {
                pill: [pill.right, pill.y, pill.height],
                title: [title.x + title.width / 2, title.y, title.height],
              };
            });
          const settingsAnchors = phoneUsageActions ? await phoneHeaderAnchors() : null;
          if (phoneUsageActions) {
            expect(settingsNewSession).not.toBeNull();
            expect(await page.locator(".usage-phone-actions__trigger").count()).toBe(0);
          }
          await page.evaluate(() => {
            const shifts: unknown[] = [];
            const timeline: unknown[] = [];
            const actions = document.querySelector(".topnav-shell__actions");
            const observe = (reason: string, sizes?: number[][]) => {
              if (timeline.length < 24) {
                timeline.push({
                  reason,
                  at: performance.now(),
                  pageActions: document.querySelector(".topnav-shell__page-actions")
                    ?.childElementCount,
                  buttons: actions?.querySelectorAll("button").length,
                  fontStatus: document.fonts.status,
                  sizes,
                });
              }
            };
            observe("start");
            // Observe published records without forcing layout inside mutation callbacks.
            const mutations = new MutationObserver(() => observe("actions"));
            const resizes = new ResizeObserver((entries) =>
              observe(
                "resize",
                entries
                  .slice(0, 4)
                  .map(({ contentRect }) => [contentRect.width, contentRect.height]),
              ),
            );
            if (actions) {
              mutations.observe(actions, { childList: true, subtree: true });
              resizes.observe(actions);
            }
            const fontsLoaded = () => observe("fonts-loaded");
            document.fonts.addEventListener("loadingdone", fontsLoaded);
            const record = (entries: PerformanceEntryList) => {
              for (const entry of entries) {
                const shift = entry as PerformanceEntry & {
                  value: number;
                  sources?: {
                    node?: Node | null;
                    previousRect: DOMRectReadOnly;
                    currentRect: DOMRectReadOnly;
                  }[];
                };
                shifts.push({
                  value: shift.value,
                  at: shift.startTime,
                  nodes: shift.sources?.map((source) =>
                    source.node instanceof Element ? source.node.className : source.node?.nodeName,
                  ),
                  rectangles: shift.sources?.slice(0, 4).map(({ previousRect, currentRect }) => ({
                    previous: [
                      previousRect.x,
                      previousRect.y,
                      previousRect.width,
                      previousRect.height,
                    ],
                    current: [currentRect.x, currentRect.y, currentRect.width, currentRect.height],
                  })),
                });
              }
            };
            const observer = new PerformanceObserver((list) => record(list.getEntries()));
            observer.observe({ type: "layout-shift" });
            Reflect.set(window, "__drainLayoutShifts", () => {
              record(observer.takeRecords());
              if (mutations.takeRecords().length) {
                observe("pending-actions");
              }
              observe("end");
              observer.disconnect();
              mutations.disconnect();
              resizes.disconnect();
              document.fonts.removeEventListener("loadingdone", fontsLoaded);
              Reflect.set(window, "__layoutShiftTimeline", timeline);
              return shifts;
            });
          });
          await page.evaluate((pathname) => {
            history.pushState(null, "", pathname);
            window.dispatchEvent(new PopStateEvent("popstate"));
          }, to.pathname);
          await waitForControlUiRoute(page, to);
          if (phoneUsageActions) {
            await page
              .locator(".topnav-shell__page-actions .usage-phone-actions__trigger")
              .waitFor();
          }
          await page.waitForFunction(
            () =>
              !document
                .querySelector(".shell")
                ?.getAnimations()
                .some(
                  (animation) =>
                    animation instanceof CSSTransition &&
                    animation.transitionProperty === "grid-template-columns",
                ),
          );
          const shifts = await page.evaluate(
            () =>
              new Promise<Array<{ value: number; nodes?: unknown[] }>>((resolve) => {
                // Layout-shift entries are queued once the frame that paints them ends.
                requestAnimationFrame(() =>
                  requestAnimationFrame(() =>
                    resolve(Reflect.get(window, "__drainLayoutShifts")()),
                  ),
                );
              }),
          );
          if (Array.isArray(shifts) && shifts.length) {
            console.info("settings-navigation-layout-shift", {
              shifts,
              timeline: await page.evaluate(() => Reflect.get(window, "__layoutShiftTimeline")),
            });
          }
          if (phoneUsageActions) {
            // Adding a page action may grow the pill, but must not move existing controls.
            expect(await page.locator(".header-new-session").boundingBox()).toEqual(
              settingsNewSession,
            );
            expect(await phoneHeaderAnchors()).toEqual(settingsAnchors);
            // Only the pill's background may grow left when Usage adds its action.
            for (const shift of shifts) {
              expect(shift.nodes).toEqual(["topnav-shell__actions"]);
            }
          } else {
            expect(shifts).toEqual([]);
          }
          expect(await topbarGeometry()).toEqual(settingsTopbar);
        },
      ),
  );
});
