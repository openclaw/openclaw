import { expect, it } from "vitest";
import { openChatPanels, selectChatLayoutAction } from "../test-helpers/chat-layout-menu.ts";
import {
  controlUiBundledSettingsStorageKey,
  defaultControlUiFeatureMethods,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Retained process output",
  startServerBeforeBrowser: true,
});
const name =
  "/workspace/coastal-survey/release-tools/retained-output-verification/field-equipment-calibration/portable-monitoring-station/bin/verify-sampling-manifest";
suite.define(() => {
  it("returns focus to Retry after a held refusal, then tabs into the recovered Processes list", () =>
    suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const method = "sessions.processes.list";
      const target = { key: "agent:main:main", agentId: "main" };
      const exact = { match: target, exactParams: true };
      const gateway = await installMockGateway(page, {
        sessionKey: target.key,
        sessions: [
          { key: target.key, sessionId: "review", kind: "direct", label: "Station review" },
        ],
        featureMethods: [...defaultControlUiFeatureMethods, method],
        methodResponses: {
          [method]: { __mockError: { code: "UNAVAILABLE", message: "Initial read failed" } },
        },
      });
      const base = suite.server.baseUrl;
      await page.route("**/*", (route) =>
        new URL(route.request().url()).origin === new URL(base).origin
          ? route.continue()
          : route.abort(),
      );
      await page.goto(base + "chat/main");
      await selectChatLayoutAction(page, "Processes");
      const panel = page.locator("openclaw-chat-processes-panel:visible");
      const list = panel.locator(".chat-processes__list");
      const retry = panel.getByRole("button", { name: "Retry", exact: true });
      const focused = (element: Element) => element === element.ownerDocument.activeElement;
      const submit = async () => {
        const after = await gateway.deferNext(method, target, { exactParams: true });
        await page.keyboard.press("Enter");
        expect((await gateway.waitForRequest(method, { ...exact, after })).params).toEqual(target);
        await expect.poll(() => list.getAttribute("aria-busy")).toBe("true");
        expect(await panel.evaluate(focused)).toBe(true);
        expect(await retry.count()).toBe(0);
      };
      await retry.focus();
      await submit();
      await gateway.rejectDeferred(
        method,
        { code: "UNAVAILABLE", message: "Retry refused" },
        exact,
      );
      await expect.poll(() => panel.getByRole("alert").textContent()).toContain("Retry refused");
      await expect.poll(() => retry.evaluate(focused)).toBe(true);
      await submit();
      await gateway.resolveDeferred(
        method,
        {
          sessionId: "review",
          truncated: false,
          processes: [
            {
              processId: "amber",
              instanceId: "amber-instance",
              name: "Read-only station calibration",
              status: "running",
              startedAt: Date.now() - 1000,
              canStop: false,
              truncated: false,
            },
          ],
        },
        exact,
      );
      await expect.poll(() => list.evaluate(focused)).toBe(true);
      await page.keyboard.press("Tab");
      const row = panel.getByRole("button", { name: "Read-only station calibration", exact: true });
      expect(await row.evaluate(focused)).toBe(true);
      expect(await gateway.getRequests(method)).toHaveLength(3);
      expect(await gateway.getRequests("sessions.processes.stop")).toHaveLength(0);
    }));

  it.each([
    { width: 390, height: 844, mobile: true },
    { width: 1440, height: 900, mobile: false },
  ])("returns focus to the exact same-name Details row at $width px", async (viewport) => {
    const { width, height, mobile } = viewport;
    await suite.withPage(
      { viewport: { width, height }, isMobile: mobile, hasTouch: mobile },
      async ({ page }) => {
        const method = "sessions.processes.list";
        const label = "Station calibration";
        const sessionKey = "agent:main:main";
        const gateway = await installMockGateway(page, {
          sessionKey,
          sessions: [
            { key: sessionKey, sessionId: "review", kind: "direct", label: "Station review" },
          ],
          featureMethods: [...defaultControlUiFeatureMethods, method],
          methodResponses: {
            [method]: {
              sessionId: "review",
              truncated: false,
              processes: ["amber", "violet"].map((id) => ({
                processId: id,
                instanceId: id + "-instance",
                name: label,
                status: "running",
                startedAt: 1000,
                canStop: false,
                truncated: false,
                tail: "Synthetic " + id + " retained output",
              })),
            },
          },
        });
        const base = suite.server.baseUrl;
        await page.route("**/*", (route) =>
          new URL(route.request().url()).origin === new URL(base).origin
            ? route.continue()
            : route.abort(),
        );
        await page.goto(base + "chat/main");
        const pane = page.locator("openclaw-chat-pane.chat-pane-cache__pane--active");
        const group = pane.locator('[data-details-group="processes"]:visible');
        if (!(await group.isVisible())) {
          await pane
            .locator(".mobile-header__title:visible,.chat-details-toggle:visible")
            .first()
            .click();
        }
        const opener = (id: string) =>
          group.locator('[data-process-id="' + id + '"]').getByRole("button", {
            name: label + ". Running",
            exact: true,
          });
        const violet = opener("violet");
        await violet.waitFor();
        await opener("amber").waitFor();
        const scrollport = pane.locator(
          mobile
            ? '[data-details-page="root"]:visible .chat-mobile-details-page__body'
            : ".chat-details-desktop-body:visible",
        );
        await violet.focus();
        const scrollTop = await scrollport.evaluate((el) => el.scrollTop);
        const url = page.url();
        const panel = pane.locator("openclaw-chat-processes-panel:visible");
        const output = panel.locator("pre");
        const openViolet = async () => {
          await page.keyboard.press("Enter");
          await expect.poll(() => output.textContent()).toBe("Synthetic violet retained output");
          await expect
            .poll(() =>
              panel
                .getByRole("button", { name: "Back to details" })
                .evaluate((el) => el === el.ownerDocument.activeElement),
            )
            .toBe(true);
        };
        await openViolet();
        await page.keyboard.press("Enter");
        await expect
          .poll(() => violet.evaluate((el) => el === el.ownerDocument.activeElement))
          .toBe(true);
        expect(await opener("amber").evaluate((el) => el === el.ownerDocument.activeElement)).toBe(
          false,
        );
        expect(await scrollport.evaluate((el) => el.scrollTop)).toBeCloseTo(scrollTop, 0);
        expect(page.url()).toBe(url);
        await openViolet();
        const other = mobile
          ? pane
              .locator(".chat-mobile-host__header:visible")
              .getByRole("button", { name: "Close", exact: true })
          : pane.locator(".agent-chat__composer-combobox textarea:visible");
        await other.evaluate((el) => {
          // Move focus after handling the actual Back click, before Details settles.
          window.addEventListener("click", () => el.focus({ preventScroll: true }), { once: true });
        });
        await page.keyboard.press("Enter");
        await violet.waitFor();
        expect(await other.evaluate((el) => el === el.ownerDocument.activeElement)).toBe(true);
        expect(page.url()).toBe(url);
        expect((await gateway.waitForRequest(method)).params).toEqual({
          key: sessionKey,
          agentId: "main",
        });
        expect(await gateway.getRequests("sessions.processes.stop")).toHaveLength(0);
      },
    );
  });

  it("reads the first and last lines of a completed process at enlarged text in a phone sheet", async () =>
    suite.withPage(
      { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
      async ({ page }) => {
        const base = suite.server.baseUrl;
        const gateway = await installMockGateway(
          page,
          {
            sessionKey: "agent:main:main",
            featureMethods: [...defaultControlUiFeatureMethods, "sessions.processes.list"],
            methodResponses: {
              "sessions.processes.list": {
                sessionId: "review",
                truncated: false,
                processes: [
                  {
                    processId: "survey",
                    instanceId: "survey-1",
                    name,
                    status: "failed",
                    startedAt: 1000,
                    endedAt: 2000,
                    canStop: false,
                    truncated: true,
                    exitCode: 1,
                    exitReason: "overall-timeout",
                    tail: Array.from({ length: 28 }, (_, i) => "Survey line " + (i + 1)).join("\n"),
                  },
                ],
              },
            },
          },
          {
            afterInitScript:
              ";localStorage.setItem(" +
              JSON.stringify(controlUiBundledSettingsStorageKey(base)) +
              "," +
              JSON.stringify(JSON.stringify({ textScale: 140 })) +
              ");",
          },
        );
        await page.goto(base + "chat/main");
        await openChatPanels(page, "mobile");
        await page
          .locator(".chat-mobile-host:not([hidden])")
          .getByRole("button", { name: "Processes", exact: true })
          .click();
        const panel = page.locator("openclaw-chat-processes-panel:visible");
        await panel.getByRole("button", { name: /Finished/ }).tap();
        const open = panel.getByRole("button", { name, exact: true });
        await open.press("Enter");
        const output = panel.getByLabel("Recent output", { exact: true });
        await output.waitFor();
        const identity = panel.locator(".chat-processes__identity");
        expect(await identity.getAttribute("title")).toBe(name);
        const inspect = () =>
          identity.evaluate((el) => {
            const text = el.querySelector("bdi")!.firstChild!;
            const range = document.createRange();
            const value = text.textContent!;
            const box = el.getBoundingClientRect();
            const fits = (start: number, end: number) => {
              range.setStart(text, start);
              range.setEnd(text, end);
              const rect = range.getBoundingClientRect();
              return rect.left >= box.left - 1 && rect.right <= box.right + 1;
            };
            return {
              ending: fits(value.lastIndexOf("/") + 1, value.length),
              prefix: fits(0, 10),
              height: box.height,
              line: Number.parseFloat(getComputedStyle(el).lineHeight),
            };
          });
        const initial = await inspect();
        expect(initial.ending).toBe(true);
        expect(initial.height).toBeLessThanOrEqual(initial.line + 1);
        await identity.hover();
        await page.mouse.wheel(-2000, 0);
        await expect.poll(async () => (await inspect()).prefix).toBe(true);
        await page.mouse.wheel(2000, 0);
        await expect.poll(async () => (await inspect()).ending).toBe(true);

        for (const line of ["Survey line 1", "Survey line 28"]) {
          if (line === "Survey line 28") {
            await output.focus();
            await output.press("End");
          }
          await expect
            .poll(() =>
              output.evaluate((e, expected) => {
                const pre = e.querySelector("pre")!;
                const node = pre.firstChild!;
                const start = node.textContent!.indexOf(expected);
                const range = document.createRange();
                range.setStart(node, start);
                range.setEnd(node, start + expected.length);
                const rect = range.getBoundingClientRect();
                return pre.contains(
                  document.elementFromPoint(rect.left + 2, rect.top + rect.height / 2),
                );
              }, line),
            )
            .toBe(true);
        }
        await panel.getByRole("button", { name: "Back to processes" }).press("Enter");
        expect(await open.evaluate((e) => e === document.activeElement)).toBe(true);
        expect(await gateway.getRequests("sessions.processes.stop")).toHaveLength(0);
      },
    ));
});
