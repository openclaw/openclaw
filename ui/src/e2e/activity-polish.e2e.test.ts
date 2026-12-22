import path from "node:path";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { CONTROL_UI_SESSION_PULL_REQUESTS_CHANGED_EVENT } from "../../../src/gateway/control-ui-contract.js";
import { installMockGateway, pauseVirtualClock } from "../test-helpers/control-ui-e2e.ts";
import { TEST_LINK_READER } from "../test-helpers/link-reader.ts";
import { expectCount, expectText } from "./activity-assertions.test-support.ts";
import {
  activityPolishFixture,
  activityPolishKeys as keys,
  activityPolishPullRequest,
} from "./activity-polish.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Activity recap and preview states" });
const captureUiProof = process.env.OPENCLAW_CAPTURE_UI_PROOF === "1";
const screenshot = async (page: Page, name: string) => {
  if (captureUiProof) {
    await page.screenshot({ path: path.join(suite.artifactDir, `${name}.png`) });
  }
};

suite.define(() => {
  it("searches Activity only for the final query after a typing burst", async () => {
    await suite.withPage({ locale: "en-US" }, async ({ page }) => {
      const fixture = activityPolishFixture();
      const gateway = await installMockGateway(page, {
        ...fixture.scenario,
        heldMethods: [],
        methodResponses: {
          ...fixture.scenario.methodResponses,
          "sessions.list": {
            cases: [
              {
                match: { search: "release" },
                response: {
                  ...fixture.list,
                  count: 1,
                  sessions: fixture.list.sessions.filter(({ key }) => key === keys.initial),
                },
              },
              { response: fixture.list },
            ],
          },
        },
      });
      await page.goto(`${suite.server.baseUrl}activity`);
      const activity = page.locator("openclaw-activity-page");
      const rows = activity.locator("[data-activity-session]");
      await expectCount(rows).toBe(4);
      const input = activity.getByRole("searchbox", { name: "Search sessions…" });
      await page.clock.install();
      await pauseVirtualClock(page);
      for (const query of ["r", "re", "rel", "rele", "relea", "releas", "release"]) {
        await input.fill(query);
        await page.clock.runFor(20);
      }
      await page.clock.runFor(250);
      await gateway.waitForRequest("sessions.list", {
        match: { search: "release", includeActivitySummary: true },
      });
      await expectCount(rows).toBe(1);
      expect(await rows.first().getAttribute("data-activity-session")).toBe(keys.initial);
      const requests = await gateway.getRequests("sessions.list");
      expect(
        requests.flatMap((request) => {
          const params = asOptionalRecord(request.params);
          return params?.includeActivitySummary && params?.search
            ? [{ search: params.search, activeOnly: params.activeOnly === true }]
            : [];
        }),
      ).toEqual([
        { search: "release", activeOnly: false },
        { search: "release", activeOnly: true },
      ]);
    });
  });

  it.each([
    { width: 1440, height: 1100, colorScheme: "light" as const },
    { width: 390, height: 844, colorScheme: "dark" as const },
  ])(
    "keeps Activity understandable during loading and refresh failure at $width px",
    async ({ width, height, colorScheme }) => {
      await suite.withPage(
        { viewport: { width, height }, colorScheme, locale: "en-US" },
        async ({ page }) => {
          const fixture = activityPolishFixture();
          const gateway = await installMockGateway(page, fixture.scenario);
          await page.goto(`${suite.server.baseUrl}activity`);
          await gateway.waitForRequest("sessions.list", {
            match: { includeActivitySummary: true },
          });
          const loading = page.locator(".activity-feed__loading");
          await loading.waitFor();
          expect(await loading.getAttribute("aria-busy")).toBe("true");
          expect(await loading.locator(".skeleton").count()).toBeGreaterThan(0);
          await screenshot(page, `01-loading-${width}`);

          await gateway.resolveDeferred("sessions.list", fixture.list);
          const activity = page.locator("openclaw-activity-page");
          const recap = (key: string) => activity.locator(`[data-activity-recap="${key}"]`);
          const row = (key: string) =>
            activity
              .locator(".activity-feed__session-row")
              .filter({ has: page.locator(`[data-activity-session="${key}"]`) });
          const sessions = activity.locator("[data-activity-session]");
          await expectCount(sessions).toBe(4);
          expect(
            await sessions.evaluateAll((links) =>
              links.map((link) => link.getAttribute("data-activity-session")),
            ),
          ).toEqual(Object.values(keys));
          const listRequest = await gateway.waitForRequest("sessions.list", {
            match: { includeActivitySummary: true },
          });
          expect(listRequest.params).toMatchObject({
            sortBy: "activity",
            includeLastMessage: true,
          });
          const currentRow = row(keys.current);
          expect(await currentRow.locator(".session-row__time").textContent()).toContain("1m");
          expect(await currentRow.locator(".session-row__agent").getAttribute("aria-label")).toBe(
            "Roboclaw",
          );
          expect(
            await currentRow.locator(".session-owner-chip").getAttribute("aria-label"),
          ).toContain("Alex Morgan");
          const updating = recap(keys.updating);
          expect(await updating.getAttribute("aria-busy")).toBe("true");
          expect(await updating.locator("p").textContent()).toContain("Testing focus behavior");
          expect(await updating.locator(".activity-feed__note").count()).toBe(0);
          const unavailable = await recap(keys.unavailable).textContent();
          expect(unavailable).toContain("Cache repair ready for review.");
          expect(unavailable).not.toContain("Couldn’t refresh the recap");
          await recap(keys.initial).getByText("Updating recap…", { exact: true }).waitFor();
          expect(await gateway.getRequests("chat.history")).toEqual([]);
          await gateway.emitGatewayEvent(
            CONTROL_UI_SESSION_PULL_REQUESTS_CHANGED_EVENT,
            fixture.pullRequests,
          );
          const pr = currentRow.locator(".activity-feed__pr");
          await pr.waitFor();
          await screenshot(page, `02-recaps-${width}`);
          await pr.focus();
          const card = page.locator(".link-reader-hovercard");
          await expectText(card).toContain(activityPolishPullRequest.title);
          await gateway.waitForRequest(TEST_LINK_READER.linkReader.previewMethod!);
          await gateway.rejectDeferred(TEST_LINK_READER.linkReader.previewMethod!, {
            code: "UNAVAILABLE",
            message: "Preview enrichment unavailable",
          });
          await expectText(card).toContain(activityPolishPullRequest.title);
          await screenshot(page, `03-hover-${width}`);
          await page.keyboard.press("Escape");
          expect(
            await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          ).toBe(true);
        },
      );
    },
  );
});
