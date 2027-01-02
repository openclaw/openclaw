import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import { createControlUiMockSameOriginGatewayScript } from "../test-helpers/control-ui-e2e.ts";
import { navigationDrawerToggle } from "../test-helpers/control-ui-navigation.ts";
import { createControlUiSessionRow as sessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import {
  controlUiSessionUrl,
  createSessionManagementE2eSuite,
  installMockGateway,
  openSessionMenuSubmenu,
  waitForPatch,
  waitForMobileSidebarDrawerOpen,
} from "./session-management.test-support.ts";

const suite = createSessionManagementE2eSuite();
const expectFocus = (target: Locator) =>
  expect.poll(() => target.evaluate((element) => element === document.activeElement)).toBe(true);
const key = "agent:main:release-notes";
const otherKey = "agent:main:docs";

async function openCustomSnooze(page: Page, now: Date, width: number) {
  await page.clock.setFixedTime(now);
  const gateway = await installMockGateway(page, {
    sessionKey: key,
    sessions: [
      sessionRow(key, "Prepare release notes", now.getTime()),
      sessionRow(otherKey, "Review documentation", now.getTime() - 1000),
    ],
  });
  await page.addInitScript({ content: createControlUiMockSameOriginGatewayScript() });
  await page.goto(controlUiSessionUrl(suite.server.baseUrl, key));
  if (width === 390) {
    await navigationDrawerToggle(page).click();
    await waitForMobileSidebarDrawerOpen(page);
  }
  const openSnooze = async (sessionKey: string) => {
    const selector = `.sidebar-session-content [data-session-key="${sessionKey}"] .sidebar-recent-session__link`;
    await page.locator(selector).click({ button: "right" });
    if (width === 390) {
      await page.getByRole("menuitem", { name: "Snooze", exact: true }).click();
    } else {
      await openSessionMenuSubmenu(page, "Snooze");
    }
  };
  await openSnooze(key);
  const chooser = page.getByRole("menuitem", { name: "Choose another time", exact: true });
  await chooser.waitFor();
  await chooser.click();
  const picker = page.getByRole("dialog", { name: "Choose another time", exact: true });
  const field = picker.getByLabel("Date and time", { exact: true });
  await field.waitFor();
  return { gateway, openSnooze, chooser, picker, field };
}

suite.define(() => {
  it.each([
    {
      timezoneId: "America/New_York",
      now: "2026-11-01T05:30:00Z",
      local: "2026-11-01T01:30",
      wake: "2026-11-01T06:30:00Z",
    },
    {
      timezoneId: "Australia/Lord_Howe",
      now: "2026-04-04T14:15:37.850Z",
      local: "2026-04-05T01:45",
      wake: "2026-04-04T15:15:00Z",
    },
  ])(
    "keeps the generated and remembered minute across a rollback in $timezoneId",
    ({ timezoneId, now, local, wake }) =>
      suite.withPage(
        { locale: "en-US", timezoneId, viewport: { width: 1280, height: 900 } },
        async ({ page }) => {
          const { gateway, openSnooze, chooser, picker, field } = await openCustomSnooze(
            page,
            new Date(now),
            1280,
          );
          const submit = picker.getByRole("button", { name: "Snooze", exact: true });
          expect(await field.inputValue()).toBe(local);
          const inRange = await field.evaluate((input) => input.matches(":valid"));
          await submit.click();
          const undo = page.getByRole("button", { name: "Undo", exact: true });
          await undo.or(picker.getByRole("alert")).waitFor();
          const snoozedUntil = Date.parse(wake);
          expect((await gateway.getRequests("sessions.patch")).map(({ params }) => params)).toEqual(
            [{ key, agentId: "main", expectedSessionId: "session:" + key, snoozedUntil }],
          );
          expect(inRange).toBe(true);

          await page.clock.setFixedTime(new Date(Date.parse(now) + 60_000));
          await openSnooze(otherKey);
          await chooser.click();
          expect(await field.inputValue()).toBe(local);
          await submit.click();
          const next = await waitForPatch(gateway, (params) => params.key === otherKey);
          expect(next.params).toMatchObject({ snoozedUntil });
        },
      ),
  );

  it.each([1280, 390])(
    "edits native date segments, applies, and reuses custom snoozes at width %s",
    (width) =>
      suite.withPage(
        {
          viewport: { width, height: 900 },
          colorScheme: "dark",
          locale: "en-US",
          timezoneId: "America/New_York",
        },
        async ({ page }) => {
          const { gateway, openSnooze, chooser, picker, field } = await openCustomSnooze(
            page,
            new Date("2030-06-01T09:00:00Z"),
            width,
          );
          await expectFocus(field);
          const value = {
            input: "2031-07-02T07:01",
            timestamp: Date.parse("2031-07-02T07:01:00-04:00"),
          };
          const waitForSnooze = (sessionKey: string) =>
            waitForPatch(
              gateway,
              (p) => p.key === sessionKey && p.snoozedUntil === value.timestamp,
            );
          expect(await field.inputValue()).toBe("2030-06-01T06:00");
          for (let segment = 0; segment < 5; segment += 1) {
            await page.keyboard.press("ArrowUp");
            if (segment < 4) {
              await page.keyboard.press("Tab");
            }
          }
          expect(await field.inputValue()).toBe(value.input);
          const cancel = picker.getByRole("button", { name: "Cancel", exact: true });
          for (
            let step = 0;
            step < 6 && !(await cancel.evaluate((element) => element === document.activeElement));
            step += 1
          ) {
            await page.keyboard.press("Tab");
          }
          await expectFocus(cancel);
          await page.keyboard.press("Tab");
          await page.keyboard.press("Enter");
          const patch = await waitForSnooze(key);
          expect(patch.params).toMatchObject({
            key,
            agentId: "main",
            expectedSessionId: "session:" + key,
            snoozedUntil: value.timestamp,
          });
          await page.getByRole("button", { name: "Undo", exact: true }).waitFor();
          await openSnooze(otherKey);
          const custom = page.getByRole("menuitem", { name: /^Custom · / });
          await custom.waitFor();
          const menuRows = await chooser.evaluate((element) =>
            [...element.parentElement!.children]
              .filter((item) => item.matches('[role^="menuitem"]'))
              .map((item) => item.textContent?.trim()),
          );
          expect(menuRows.slice(-2)).toEqual([
            expect.stringMatching(/^Custom · /),
            "Choose another time",
          ]);
          expect(menuRows.filter((label) => label?.startsWith("Custom · "))).toHaveLength(1);
          expect(await custom.textContent()).toContain("7:01 AM");
          await custom.click();
          await waitForSnooze(otherKey);
        },
      ),
  );

  it("snoozes until tomorrow even when tomorrow skips the current hour", () =>
    suite.withPage(
      { viewport: { width: 1280, height: 900 }, locale: "en-US", timezoneId: "America/Nuuk" },
      async ({ page }) => {
        const nuukKey = "agent:main:docs";
        await page.clock.setFixedTime(new Date("2025-03-29T01:30:00Z"));
        const gateway = await installMockGateway(page, {
          sessionKey: nuukKey,
          sessions: [sessionRow(nuukKey, "Review documentation", Date.now())],
        });
        await page.addInitScript({ content: createControlUiMockSameOriginGatewayScript() });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, nuukKey));
        await page
          .locator(
            `.sidebar-session-content [data-session-key="${nuukKey}"] .sidebar-recent-session__link`,
          )
          .click({ button: "right" });
        await openSessionMenuSubmenu(page, "Snooze");
        await page.getByRole("menuitem", { name: /tomorrow/i }).click();
        const request = await waitForPatch(
          gateway,
          (p) => p.key === nuukKey && typeof p.snoozedUntil === "number",
        );
        expect(request.params).toMatchObject({ snoozedUntil: Date.parse("2025-03-29T11:00:00Z") });
      },
    ));
});
