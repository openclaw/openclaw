import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { logbookStatus, logbookTimeline } from "../pages/plugin/logbook.test-support.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Logbook refresh continuity" });
suite.define(() => {
  it.each([false, true])(
    "retains the accepted same-day timeline without leaking another day (populated=%s)",
    async (populated) => {
      await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
        const day = "2026-11-29";
        await page.clock.setFixedTime(new Date(day + "T12:00:00Z"));
        const timeline = logbookTimeline(
          day,
          populated
            ? [
                {
                  title: "Review the release notes",
                  summary: "Checked the changes for the next release.",
                  detail: "Reviewed the fixes and prepared the summary.",
                  startMs: Date.parse(day + "T09:00:00Z"),
                  endMs: Date.parse(day + "T09:45:00Z"),
                  appPrimary: "docs.example.com",
                },
                {
                  id: 2,
                  title: "Plan the next iteration",
                  summary: "Outlined the remaining work.",
                  category: "Planning",
                  startMs: Date.parse(day + "T10:00:00Z"),
                  endMs: Date.parse(day + "T10:30:00Z"),
                },
              ]
            : [],
          populated ? 4500000 : 0,
        );
        const gateway = await installMockGateway(page, {
          communityInvite: false,
          controlUiTabs: [
            { group: "control", id: "logbook", label: "Logbook", pluginId: "logbook" },
          ],
          deferredMethods: ["logbook.timeline"],
          methodResponses: {
            "logbook.status": logbookStatus(day, {
              todayCards: timeline.cards.length,
              nodeName: "Work laptop",
              visionModelSource: "config",
            }),
            "logbook.timeline": timeline,
          },
        });
        await page.goto(suite.server.baseUrl + "plugin?plugin=logbook&id=logbook");
        await gateway.waitForRequest("logbook.timeline");
        const view = page.locator(".logbook");
        const slot = view.locator(".logbook__timeline");
        const refresh = view.getByRole("button", { name: "Refresh", exact: true });
        await slot.getByText("Loading…", { exact: true }).waitFor();
        expect(await view.locator(".logbook__empty").count()).toBe(0);
        expect(await view.locator(".logbook-card").count()).toBe(0);
        const kind = populated ? "populated" : "empty";
        const observations: Record<string, unknown> = {};
        const capture = async (state: string) => {
          const frame = await takeControlUiScreenshotFrame(page, view, [slot, refresh], {
            animations: "disabled",
            elements: [slot, refresh],
          });
          await writeFile(path.join(suite.artifactDir, kind + "-" + state + ".png"), frame.png);
          observations[state] = {
            text: await slot.textContent(),
            bounds: frame.elements.map((el) => el.bounds),
            cards: await slot.locator(".logbook-card").count(),
            empty: await slot.locator(".logbook__empty").count(),
          };
        };
        await capture("cold");
        await gateway.resolveDeferred("logbook.timeline", timeline);
        await expect.poll(() => refresh.isDisabled()).toBe(false);
        await (
          populated ? view.locator(".logbook-card").first() : view.locator(".logbook__empty")
        ).waitFor();
        if (populated) {
          await view.locator(".logbook-card__header").first().click();
        }
        await capture("settled");
        const settledBounds = await slot.boundingBox();
        const settledText = await slot.textContent();
        const retainedNode = await (
          populated ? view.locator(".logbook-card").first() : view.locator(".logbook__empty")
        ).elementHandle();
        const after = await gateway.deferNext("logbook.timeline");
        await refresh.click();
        expect((await gateway.waitForRequest("logbook.timeline", { after })).params).toEqual({
          day,
        });
        await expect.poll(() => refresh.isDisabled()).toBe(true);
        await capture("held-refresh");
        expect.soft(await slot.textContent()).toBe(settledText);
        expect.soft(await slot.boundingBox()).toEqual(settledBounds);
        expect.soft(await retainedNode!.evaluate((node) => node.isConnected)).toBe(true);
        await gateway.resolveDeferred("logbook.timeline", timeline);
        await expect.poll(() => refresh.isDisabled()).toBe(false);
        await capture("resettled");
        await writeFile(
          path.join(suite.artifactDir, kind + "-observations.json"),
          JSON.stringify(observations, null, 2),
        );
        console.log("Logbook proof", suite.artifactDir, kind, observations);
        expect(await slot.textContent()).toBe(settledText);
        expect(await slot.boundingBox()).toEqual(settledBounds);
        // The next action changes request identity; never retain the previous day.
        const previousDay = "2026-11-28";
        const previous = await gateway.deferNext("logbook.timeline", { day: previousDay });
        await view.getByRole("button", { name: "Previous day" }).click();
        await gateway.waitForRequest("logbook.timeline", {
          after: previous,
          match: { day: previousDay },
        });
        await slot.getByText("Loading…", { exact: true }).waitFor();
        expect(await slot.locator(".logbook-card, .logbook__empty").count()).toBe(0);
        expect(await view.locator(".logbook__day").textContent()).toBe(previousDay);
        // Leave that request held, return to today, then deliver its stale result.
        await view.getByRole("button", { name: "Next day" }).click();
        await (
          populated ? slot.locator(".logbook-card").first() : slot.locator(".logbook__empty")
        ).waitFor();
        await gateway.resolveDeferred(
          "logbook.timeline",
          logbookTimeline(previousDay, [{ title: "Stale previous day" }]),
          { match: { day: previousDay } },
        );
        expect(await view.locator(".logbook__day").textContent()).toBe(day);
        expect(await slot.getByText("Stale previous day", { exact: true }).count()).toBe(0);
        if (populated) {
          await slot.locator(".logbook-card__header").first().click();
          await slot
            .getByText("Reviewed the fixes and prepared the summary.", { exact: true })
            .waitFor();
          // Reconnection retires the accepted snapshot, including a pending refresh.
          const oldAfter = await gateway.deferNext("logbook.timeline");
          await refresh.click();
          await gateway.waitForRequest("logbook.timeline", { after: oldAfter });
          const reconnectAfter = await gateway.deferNext("logbook.timeline");
          await gateway.closeLatest(1012, "Restarting fixture Gateway");
          await gateway.waitForRequest("logbook.timeline", { after: reconnectAfter });
          await slot.getByText("Loading…", { exact: true }).waitFor();
          expect(await slot.locator(".logbook-card, .logbook__empty").count()).toBe(0);
          await gateway.resolveDeferred(
            "logbook.timeline",
            logbookTimeline(day, [{ title: "Retired connection result" }]),
          );
          expect(await slot.locator(".logbook-card, .logbook__empty").count()).toBe(0);
          await gateway.resolveDeferred("logbook.timeline", timeline);
          await slot.getByText("Review the release notes", { exact: true }).waitFor();
          expect(await slot.getByText("Retired connection result", { exact: true }).count()).toBe(
            0,
          );
          await slot.locator(".logbook-card__header").first().click();
          await slot
            .getByText("Reviewed the fixes and prepared the summary.", { exact: true })
            .waitFor();
        }
      });
    },
  );
});
