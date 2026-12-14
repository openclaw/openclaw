import { expect, it } from "vitest";
import { logbookStatus, logbookTimeline } from "../pages/plugin/logbook.test-support.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Logbook Ask recovery" });
const today = "2026-11-29";
const prior = "2026-11-28";
const method = "logbook.ask";

suite.define(() => {
  it("keeps Ask discussion and pointer focus with their current request", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      await page.clock.setFixedTime(new Date(today + "T12:00:00Z"));
      const gateway = await installMockGateway(
        page,
        {
          communityInvite: false,
          controlUiTabs: [
            { group: "control", id: "logbook", label: "Logbook", pluginId: "logbook" },
          ],
          methodResponses: { "logbook.status": logbookStatus(today, { captureEnabled: false }) },
        },
        {
          requestHandlers: {
            "logbook.timeline": (params) => {
              const day = (params as { day: string }).day;
              return logbookTimeline(day, [
                { title: day === today ? "Today's notes" : "Prior notes" },
              ]);
            },
          },
        },
      );
      await page.goto(suite.server.baseUrl + "plugin?plugin=logbook&id=logbook");
      const view = page.locator(".logbook");
      const form = view.locator(".logbook-ask__form");
      const input = form.getByRole("textbox");
      const button = form.getByRole("button");
      const help = (name: string) => view.getByText(name, { exact: true });
      const goPrior = async () => {
        await view.getByRole("button", { name: "Previous day" }).click();
        await help("Prior notes").waitFor();
      };
      const returnToday = async () => {
        await view.getByRole("button", { name: "Next day" }).click();
        await help("Today's notes").waitFor();
      };
      const ask = async (day: string, question: string, pointer = false) => {
        const match = { day, question };
        const after = await gateway.deferNext(method, match, { exactParams: true });
        await input.fill(question);
        if (pointer) {
          await button.click();
        } else {
          await input.press("Enter");
        }
        const req = await gateway.waitForRequest(method, { after, match, exactParams: true });
        expect(req.params).toEqual(match);
        await expect.poll(() => button.isDisabled()).toBe(true);
        return req;
      };

      await help("Today's notes").waitFor();
      const first = await ask(today, "Review this date", true);
      const buttonHasFocus = () => button.evaluate((el) => el === document.activeElement);
      expect(await buttonHasFocus()).toBe(true);
      await page.keyboard.press("Enter");
      expect(await gateway.getRequests(method)).toHaveLength(1);
      await gateway.rejectDeferred(method, { code: "UNAVAILABLE", message: "Cannot answer yet." });
      await help("Cannot answer yet.").waitFor();
      expect(await buttonHasFocus()).toBe(true);
      await page.keyboard.press("Shift+Tab");
      expect(await input.evaluate((el) => el === document.activeElement)).toBe(true);
      await page.keyboard.press("Tab");
      expect(await buttonHasFocus()).toBe(true);
      const retry = await ask(today, "Review this date");
      expect(retry.id).not.toBe(first.id);
      expect(retry.params).toEqual(first.params);
      await goPrior();
      await returnToday();
      await input.fill("Unsent replacement");
      await input.press("Home");
      await gateway.resolveDeferred(
        method,
        { answer: "Retired answer" },
        { match: { question: "Review this date" } },
      );
      await expect.poll(() => button.isEnabled()).toBe(true);
      expect(await help("Retired answer").count()).toBe(0);
      expect(await input.evaluate((el: HTMLInputElement) => [el.value, el.selectionStart])).toEqual(
        ["Unsent replacement", 0],
      );

      await ask(today, "Old request");
      await goPrior();
      await ask(prior, "New request");
      await gateway.rejectDeferred(
        method,
        { code: "UNAVAILABLE", message: "Old refusal." },
        { match: { question: "Old request" } },
      );
      expect(await button.isDisabled()).toBe(true);
      expect(await view.getByRole("alert").count()).toBe(0);
      await gateway.resolveDeferred(
        method,
        { answer: "Prior date result" },
        { match: { question: "New request" } },
      );
      await help("Prior date result").waitFor();
      expect(await help("Prior notes").isVisible()).toBe(true);
      expect(await input.inputValue()).toBe("New request");
    });
  });
});
