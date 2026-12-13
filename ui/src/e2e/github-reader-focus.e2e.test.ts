import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import {
  defaultControlUiFeatureMethods,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { TEST_LINK_READER } from "../test-helpers/link-reader.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "GitHub reader focus" });
const issue = "https://github.com/example/reading-room/issues/42";
const pull = "https://github.com/example/reading-room/pull/43";
const detail = "forge.detail";
const response = (url: string) => ({
  url,
  title: url === issue ? "North review" : "South review",
  subtitle: url === issue ? "example/reading-room · #42" : "example/reading-room · #43",
  body: "A read-only record for the selected review.",
});
const unavailable = (message: string) => ({ code: "UNAVAILABLE", message, retryable: true });

async function setup(page: Page) {
  await page.route("https://github.com/**", (route) => route.abort());
  const gateway = await installMockGateway(page, {
    controlUiLinkReaders: [TEST_LINK_READER],
    featureMethods: [...defaultControlUiFeatureMethods, detail, "forge.preview"],
    heldMethods: [detail],
    methodResponses: {
      "forge.preview": {
        cases: [issue, pull].map((url) => ({ match: { url }, response: response(url) })),
      },
    },
    historyMessages: [
      {
        role: "assistant",
        content: [
          { type: "text", text: "Read the [review](" + issue + ") and [review](" + pull + ")." },
        ],
      },
    ],
  });
  await page.goto(suite.server.baseUrl + "chat");
  const panel = page.locator("openclaw-chat-pane .link-reader-panel:visible");
  const read = panel.locator(".lr-content:not([hidden])");
  const opener = (url: string) =>
    page.locator("a.markdown-github-link[href=" + JSON.stringify(url) + "]");
  return { gateway, opener, panel, read };
}

async function tabTo(page: Page, target: Locator) {
  await target.waitFor();
  for (let i = 0; i < 64; i++) {
    if (await target.evaluate((element) => element === document.activeElement)) {
      return;
    }
    await page.keyboard.press("Tab");
  }
  throw new Error("The trusted Tab sequence did not reach the requested control");
}

async function focused(locator: Locator) {
  await expect
    .poll(() => locator.evaluate((element) => element === document.activeElement))
    .toBe(true);
}

suite.define(() => {
  it("keeps first-read Retry focused through another refusal and opens the recovered reading surface", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page, context }) => {
      const { gateway, opener, read } = await setup(page);
      await opener(issue).click();
      const first = await gateway.waitForRequest(detail, { match: { url: issue } });
      expect.assert(isRecord(first.params) && first.params.refresh === undefined);
      await gateway.rejectDeferred(detail, unavailable("North was temporarily unavailable"), {
        match: { url: issue },
      });
      const retry = read.getByRole("button", { name: "Retry", exact: true });
      await read.getByText("North was temporarily unavailable", { exact: true }).waitFor();
      await tabTo(page, retry);
      await gateway.deferNext(detail, { url: issue });
      await page.keyboard.press("Enter");
      const second = await gateway.waitForRequest(detail, { match: { url: issue }, after: 1 });
      expect(second.params).toEqual({ ...first.params, refresh: true });
      await focused(retry);
      expect(await retry.getAttribute("aria-disabled")).toBe("true");
      await page.keyboard.press("Enter");
      expect(await gateway.getRequests(detail, { url: issue })).toHaveLength(2);
      await gateway.rejectDeferred(detail, unavailable("North is still unavailable"), {
        match: { url: issue },
      });
      await read.getByText("North is still unavailable", { exact: true }).waitFor();
      await focused(retry);
      await gateway.deferNext(detail, { url: issue });
      await page.keyboard.press("Enter");
      const third = await gateway.waitForRequest(detail, { match: { url: issue }, after: 2 });
      expect(third.params).toEqual(second.params);
      await gateway.resolveDeferred(detail, response(issue), { match: { url: issue } });
      await read.getByRole("heading", { name: "North review", exact: true }).waitFor();
      await focused(read);
      await page.keyboard.press("Tab");
      await focused(read.getByRole("button", { name: "Refresh item", exact: true }));
      expect(context.pages()).toHaveLength(1);
    });
  });

  it("enters the mobile reader from a keyboard link and returns to each exact opener", async () => {
    await suite.withPage(
      { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true },
      async ({ page }) => {
        const { gateway, opener, panel, read } = await setup(page);
        await tabTo(page, opener(issue));
        const first = await opener(issue).elementHandle();
        await page.keyboard.press("Enter");
        await gateway.waitForRequest(detail, { match: { url: issue } });
        await focused(read);
        await gateway.rejectDeferred(detail, unavailable("North was temporarily unavailable"), {
          match: { url: issue },
        });
        const retry = read.getByRole("button", { name: "Retry", exact: true });
        await retry.waitFor();
        await page.keyboard.press("Tab");
        await focused(retry);
        await page
          .locator(".chat-mobile-host")
          .getByRole("button", { name: "Close", exact: true })
          .tap();
        await panel.waitFor({ state: "hidden" });
        await focused(opener(issue));
        expect(await first?.evaluate((e) => e === document.activeElement)).toBe(true);

        await tabTo(page, opener(pull));
        const second = await opener(pull).elementHandle();
        await gateway.deferNext(detail, { url: pull });
        await page.keyboard.press("Enter");
        await gateway.waitForRequest(detail, { match: { url: pull } });
        await focused(read);
        await page.locator(".link-reader-hovercard:popover-open").waitFor({ state: "hidden" });
        await page.keyboard.press("Escape");
        await panel.waitFor({ state: "hidden" });
        await focused(opener(pull));
        expect(await second?.evaluate((e) => e === document.activeElement)).toBe(true);
      },
    );
  });

  it("lets a landscape touch press reach Retry without activating the GitHub preview", async () => {
    await suite.withPage(
      { viewport: { width: 1180, height: 820 }, hasTouch: true },
      async ({ page, context }) => {
        const { gateway, opener, read } = await setup(page);
        await opener(issue).tap();
        await gateway.waitForRequest(detail, { match: { url: issue } });
        await gateway.rejectDeferred(detail, unavailable("North was temporarily unavailable"), {
          match: { url: issue },
        });
        const retry = read.getByRole("button", { name: "Retry", exact: true });
        await gateway.deferNext(detail, { url: issue });
        await retry.tap();
        expect(
          (await gateway.waitForRequest(detail, { match: { url: issue }, after: 1 })).params,
        ).toMatchObject({ url: issue, refresh: true });
        expect(context.pages()).toHaveLength(1);
      },
    );
  });
});
