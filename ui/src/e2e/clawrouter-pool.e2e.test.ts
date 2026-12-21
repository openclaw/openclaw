import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { defaultControlUiFeatureMethods } from "../test-helpers/control-ui-e2e.ts";
import { installNativePluginMockGateway } from "../test-helpers/control-ui-plugin-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "ClawRouter pool" });
const method = "clawrouter.pool.get";
const model = "fixture/planning-model";
const rootDir = fileURLToPath(new URL("../../../extensions/clawrouter/", import.meta.url));
const prefix = "North Harbor release planning and routing subscription";
const pool = {
  status: "ok",
  pool: {
    version: "clawrouter.pool.v1",
    policyId: "fixture-initial",
    models: [model, "fixture/unavailable-model"],
    grants: [
      {
        label: prefix + " — Inbound",
        enabled: true,
        kind: "subscription",
        windows: [],
        eligibility: { [model]: "eligible", "fixture/unavailable-model": "exhausted" },
      },
      {
        label: prefix + " — Outbound",
        enabled: true,
        kind: "subscription",
        windows: [],
        eligibility: { "fixture/unavailable-model": "exhausted" },
      },
    ],
    usage: { lanes: [], grants: [] },
  },
};

suite.define(() => {
  it("keeps keyboard Refresh usable across a held read, refusal, retry, and moved focus", async () => {
    await suite.withPage(
      { viewport: { width: 390, height: 844 }, locale: "en-US", serviceWorkers: "block" },
      async ({ page }) => {
        const gateway = await installNativePluginMockGateway(page, {
          nativePlugins: [{ pluginId: "clawrouter", rootDir, source: "src/control-ui.tsx" }],
          controlUiTabs: [{ pluginId: "clawrouter", id: "pool", label: "ClawRouter" }],
          operatorScopes: ["operator.read"],
          featureMethods: [...defaultControlUiFeatureMethods, method],
          methodResponses: { [method]: pool },
        });
        await page.goto(suite.server.baseUrl + "plugin?plugin=clawrouter&id=pool");
        const summary = page.getByRole("heading", { name: "Pool summary" });
        const poolPage = page.getByRole("region", { name: "ClawRouter", exact: true });
        const refresh = poolPage.getByRole("button", { name: "Refresh", exact: true });
        const pending = poolPage.getByRole("button", { name: "Refreshing", exact: true });
        await summary.waitFor();
        await page.evaluate(async () => {
          await document.fonts.ready;
        });
        const readyBox = await summary.boundingBox();
        for (
          let i = 0;
          i < 8 && !(await refresh.evaluate((el) => el === document.activeElement));
          i++
        ) {
          await page.keyboard.press("Tab");
        }
        expect(await refresh.evaluate((el) => el === document.activeElement)).toBe(true);
        const held = await gateway.deferNext(method);
        await page.keyboard.press("Enter");
        await gateway.waitForRequest(method, { after: held });
        await pending.waitFor();
        expect(await pending.evaluate((el) => el === document.activeElement)).toBe(true);
        expect(await pending.isDisabled()).toBe(true);
        expect((await summary.boundingBox())?.y).toBe(readyBox?.y);
        await page.keyboard.press("Enter");
        await page.keyboard.press("Space");
        const box = await pending.boundingBox();
        if (!box) {
          throw new Error("Missing pending Refresh bounds");
        }
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        expect(await gateway.getRequests(method)).toHaveLength(2);
        await gateway.rejectDeferred(method, {
          code: "UNAVAILABLE",
          message: "Synthetic pool read refusal",
        });
        await poolPage
          .getByRole("alert")
          .getByText("Couldn’t load the ClawRouter pool. Select Refresh to try again.")
          .waitFor();
        expect(await refresh.evaluate((el) => el === document.activeElement)).toBe(true);
        const retry = await gateway.deferNext(method);
        await page.keyboard.press("Enter");
        await gateway.waitForRequest(method, { after: retry });
        await pending.waitFor();
        await page.keyboard.press("Shift+Tab");
        const search = page.getByRole("button", { name: "Search", exact: true });
        expect(await search.evaluate((el) => el === document.activeElement)).toBe(true);
        await gateway.resolveDeferred(method, {
          ...pool,
          pool: { ...pool.pool, policyId: "fixture-updated" },
        });
        await poolPage.getByText(/Policy fixture-updated$/).waitFor();
        expect(await search.evaluate((el) => el === document.activeElement)).toBe(true);
        expect(await poolPage.getByRole("alert").count()).toBe(0);
        expect(await gateway.getRequests(method)).toHaveLength(3);
        await poolPage.getByText("Subscriptions with headroom: 0", { exact: true }).waitFor();
        await poolPage
          .getByText("Subscriptions with headroom: 1 · Unknown: 1", { exact: true })
          .waitFor();
        await page.setViewportSize({ width: 1440, height: 900 });
        const inbound = poolPage.getByRole("article", { name: prefix + " — Inbound" });
        const outbound = poolPage.getByRole("article", { name: prefix + " — Outbound" });
        // The shell can still move during the resize. Compare both cards in the same frame.
        const positions = await inbound
          .or(outbound)
          .evaluateAll((cards) => cards.map((card) => card.getBoundingClientRect().y));
        expect(positions).toHaveLength(2);
        expect(positions[0]).toBe(positions[1]);
        for (const grant of [inbound, outbound]) {
          expect(
            await grant.getByText("Enabled", { exact: true }).evaluate((el) => {
              const range = document.createRange();
              range.selectNodeContents(el);
              return range.getClientRects().length;
            }),
          ).toBe(1);
        }
      },
    );
  });
});
