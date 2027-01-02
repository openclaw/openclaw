import { expect, it } from "vitest";
import { controlUiSessionUrl, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { expandProvider } from "./model-providers.test-support.ts";

const HOUR = 3_600_000;
const now = Date.parse("2030-06-04T16:00:00Z");
const pageOptions = { locale: "en-US", timezoneId: "America/New_York" };
const suite = createControlUiE2eSuite({ name: "Quota run-out forecast" });

suite.define(() => {
  it("forecasts the run-out time in the context popover", async () => {
    await suite.withPage(
      { ...pageOptions, viewport: { width: 1440, height: 900 } },
      async ({ page }) => {
        await page.clock.install({ time: now });
        const sessionKey = "agent:main:quota-forecast";
        await installMockGateway(page, {
          sessionKey,
          sessions: [
            {
              key: sessionKey,
              kind: "direct" as const,
              label: "Refactor billing module",
              model: "claude-opus-5-5",
              modelProvider: "anthropic",
              contextTokens: 200_000,
              totalTokens: 61_400,
              totalTokensFresh: true,
              updatedAt: 1,
            },
          ],
          agentModel: "anthropic/claude-opus-5-5",
          models: [
            {
              id: "claude-opus-5-5",
              provider: "anthropic",
              name: "Claude Opus 5.5",
              contextWindow: 200_000,
            },
          ],
          historyMessages: [
            { role: "assistant", content: "Moved the invoice totals into one place." },
          ],
          methodResponses: {
            "models.list": {
              models: [
                {
                  id: "claude-opus-5-5",
                  provider: "anthropic",
                  name: "Claude Opus 5.5",
                  contextWindow: 200_000,
                },
              ],
              accountSelection: {
                kind: "shared",
                label: "Claude Max",
                authProfileId: "anthropic:max",
              },
            },
            "models.authStatus": {
              ts: now,
              providers: [
                {
                  provider: "anthropic",
                  displayName: "Anthropic",
                  status: "ok",
                  profiles: [{ profileId: "anthropic:max", type: "oauth", status: "ok" }],
                  usage: {
                    providerId: "anthropic",
                    authProfileId: "anthropic:max",
                    plan: "Max",
                    accountEmail: "sam@example.test",
                    updatedAt: now,
                    windows: [
                      {
                        label: "5h",
                        usedPercent: 72,
                        resetAt: now + 2 * HOUR,
                        durationMs: 5 * HOUR,
                      },
                      {
                        label: "Week",
                        usedPercent: 60,
                        resetAt: now + 4 * 24 * HOUR,
                        durationMs: 7 * 24 * HOUR,
                      },
                    ],
                  },
                },
              ],
            },
          },
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
        const ring = page.locator(".context-ring").filter({ visible: true });
        await ring.waitFor({ state: "visible" });
        await ring.focus();
        await page.keyboard.press("Enter");
        const panel = page.locator(".context-usage__popover");
        await panel.locator(".context-usage__limit-value").first().waitFor({ state: "visible" });
        const rows = panel.locator(".context-usage__limit");
        const tooltips = () =>
          rows.evaluateAll((elements) =>
            elements.map((element) => element.closest("openclaw-tooltip")?.content ?? null),
          );
        await expect.poll(tooltips).toEqual(["Runs out ~1:10 PM", "Runs out ~Thu 12:00 PM"]);
        expect(await rows.allInnerTexts()).toEqual([
          expect.stringMatching(/^5-hour\s+Jun 4, 2:00 PM\s+72%$/u),
          expect.stringMatching(/^Weekly\s+Jun 8, 12:00 PM\s+60%$/u),
        ]);
        expect(await rows.nth(0).getAttribute("aria-valuetext")).toBe(
          "72%. Runs out around 1:10 PM at this pace. Resets Jun 4, 2:00 PM.",
        );
        const rowFocused = () => rows.nth(0).evaluate((row) => row === document.activeElement);
        for (let tabs = 0; tabs < 6 && !(await rowFocused()); tabs++) {
          await page.keyboard.press("Tab");
        }
        expect(await rowFocused()).toBe(true);
        const shown = page.locator(".tooltip-content").filter({ visible: true });
        await expect.poll(() => shown.allTextContents()).toEqual(["Runs out ~1:10 PM"]);
        await rows.nth(0).blur();
        await rows.nth(0).hover();
        await expect.poll(() => shown.allTextContents()).toEqual(["Runs out ~1:10 PM"]);
        await page.mouse.move(0, 0);

        await page.clock.fastForward("01:11:00");
        await expect.poll(tooltips).toEqual(["", "Runs out ~Thu 12:00 PM"]);
        expect(await rows.nth(0).getAttribute("aria-valuetext")).toBe("72%");
        expect(await rows.nth(0).getAttribute("tabindex")).toBeNull();
      },
    );
  });

  it("forecasts the run-out time on the provider usage card", async () => {
    await suite.withPage(
      { ...pageOptions, viewport: { width: 1440, height: 1000 } },
      async ({ page }) => {
        await page.clock.setFixedTime(now);
        const windows = [
          {
            label: "5h",
            usedPercent: 20,
            resetAt: now + 4 * HOUR,
            durationMs: 5 * HOUR,
          },
          {
            label: "Week",
            usedPercent: 81,
            resetAt: now + 2 * 24 * HOUR,
            durationMs: 7 * 24 * HOUR,
          },
        ];
        await installMockGateway(page, {
          methodResponses: {
            "config.get": { config: {}, hash: "quota-forecast" },
            "models.list": { models: [] },
            "models.authStatus": {
              ts: now,
              providers: [
                {
                  provider: "openai",
                  displayName: "OpenAI",
                  status: "ok",
                  profiles: [{ profileId: "openai:pro", type: "oauth", status: "ok" }],
                  usage: { providerId: "openai", plan: "Pro", updatedAt: now, windows },
                },
              ],
            },
            "usage.status": {
              updatedAt: now,
              providers: [
                { provider: "openai", displayName: "OpenAI", plan: "Pro", updatedAt: now, windows },
              ],
            },
          },
        });
        await page.goto(`${suite.server.baseUrl}settings/model-providers`);
        const row = await expandProvider(page, "openai");
        const usage = row.locator(".provider-usage").first();
        await usage.locator(".provider-usage__window").first().waitFor();
        const details = await usage
          .locator(".provider-usage__window .provider-usage__reset")
          .allTextContents();
        expect(details).toHaveLength(2);
        expect(details[0]).not.toContain("Runs out");
        expect(details[1]).toMatch(/^Runs out around Wed 4:08 PM at this pace · Resets Jun 6, /);
      },
    );
  });
});
