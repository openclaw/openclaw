import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "../../../test/helpers/openclaw-test-instance.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { assertServedUi } from "./chat-lifecycle.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const title = "Audit fixture: confirm inventory";
const notes = "Synthetic audit notes only.";
const missingCardId = "00000000-0000-4000-8000-000000000001";
let instance: OpenClawTestInstance;
let cardId: string;
const suite = createControlUiE2eSuite({
  name: "Workboard card links through the built Gateway",
  startServerBeforeBrowser: true,
  async startServer() {
    instance = await createOpenClawTestInstance({
      name: "workboard-card-links",
      entrypoint: [path.resolve("openclaw.mjs")],
      env: {
        NODE_ENV: undefined,
        OPENCLAW_DISABLE_BUNDLED_PLUGINS: undefined,
        OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
        VITEST: undefined,
      },
      config: {
        gateway: { mode: "local", bind: "loopback", controlUi: { enabled: true } },
        discovery: { mdns: { mode: "off" } },
        models: { catalogRefresh: { enabled: false } },
        plugins: { entries: { "memory-core": { enabled: false }, workboard: { enabled: true } } },
        update: { checkOnStart: false },
      },
    });
    try {
      const result = await instance.cli(["workboard", "create", title, "--notes", notes, "--json"]);
      expect(result.code, result.stderr).toBe(0);
      const created: { card: { id: string } } = JSON.parse(result.stdout);
      cardId = created.card.id;
      await instance.startGateway();
      return {
        baseUrl: "http://127.0.0.1:" + instance.port + "/",
        close: () => instance.cleanup(),
      };
    } catch (error) {
      await instance.cleanup();
      throw error;
    }
  },
});

suite.define(() => {
  it("explains an unavailable card link and lets the reader return to the board", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 900 }, locale: "en-US", serviceWorkers: "block" },
      async ({ page }) => {
        const board = new URL("workboard/default", suite.server.baseUrl);
        const known = new URL(board);
        known.searchParams.set("p.cardId", cardId);
        known.hash = new URLSearchParams({ token: instance.gatewayToken }).toString();
        await page.goto(known.href);
        await waitForControlUiGatewayReady(page);
        await page.getByText(notes, { exact: true }).waitFor();
        await assertServedUi(page, suite.server.baseUrl);

        const missing = new URL(board);
        missing.searchParams.set("p.cardId", missingCardId);
        await page.goto(missing.href);
        await waitForControlUiGatewayReady(page);
        const notice = page.getByText("Card unavailable", { exact: true });
        const tile = page.locator(".workboard-card").filter({ hasText: title });
        try {
          await notice.waitFor({ state: "visible", timeout: 5_000 });
        } finally {
          if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
            const target = (await notice.isVisible()) ? notice : tile;
            const frame = await takeControlUiScreenshotFrame(page, page.locator("body"), [target], {
              animations: "disabled",
            });
            await writeFile(path.join(suite.artifactDir, "workboard-card-link.png"), frame.png);
          }
        }
        expect(page.url()).toBe(missing.href);
        expect(await tile.isVisible()).toBe(false);

        await page.getByRole("link", { name: "View board", exact: true }).click();
        await tile.waitFor();
        expect(page.url()).toBe(board.href);
        expect(await notice.isVisible()).toBe(false);
      },
    );
  });
});
