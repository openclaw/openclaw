import { expect, it } from "vitest";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import {
  controlUiE2eBuiltAssetRequest,
  controlUiE2eBuiltModuleRequest,
} from "./control-ui-built-module.test-support.ts";
import { fulfillWithControlUiCsp } from "./control-ui-csp.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Mermaid asset load errors" });
const source = `flowchart LR
  A[Idea] --> B{Worth pursuing?}
  B -- No --> C[Park it]
  B -- Yes --> D[Small experiment]
  D --> E{Evidence of value?}
  E -- No --> F[Learn & adjust]
  F --> D
  E -- Yes --> G[Build a repeatable system]
  G --> H[More time for creative work]`;

suite.define(() => {
  it("renders under the Gateway policy without requests from the opaque renderer frame", async () => {
    await suite.withPage({ locale: "en-US", serviceWorkers: "block" }, async ({ page }) => {
      const frameRequests: string[] = [];
      page.on("request", (request) => {
        if (request.frame().url() === "about:srcdoc") {
          frameRequests.push(request.url());
        }
      });
      const gateway = await installMockGateway(page, {
        historyMessages: [
          {
            role: "assistant",
            content: [{ type: "text", text: `\`\`\`mermaid\n${source}\n\`\`\`` }],
          },
        ],
      });
      await page.route(`${suite.server.baseUrl}chat`, (route) => fulfillWithControlUiCsp(route));
      const response = await page.goto(`${suite.server.baseUrl}chat`);
      expect(response?.headers()["content-security-policy"]).toMatch(/script-src [^;]*'sha256-/u);
      await gateway.waitForRequest("sessions.messages.subscribe");
      const image = page.locator("openclaw-mermaid img");
      const failure = page.getByText(/check proxy or authentication rules/u);
      await image.or(failure).waitFor({ timeout: 25_000 });
      expect(frameRequests).toEqual([]);
      await image.evaluate((element: HTMLImageElement) => element.decode());
    });
  });

  it.each(["frame", "markdown-mermaid"])(
    "reports a blocked %s script as a renderer failure and recovers after reload",
    async (asset) => {
      await suite.withPage({ locale: "en-US", serviceWorkers: "block" }, async ({ page }) => {
        if (asset === "frame") {
          await page.clock.install();
        }
        // frame.js is a classic-script ?url asset; it has no bundled module sourcemap.
        const blockedScript =
          asset === "frame"
            ? controlUiE2eBuiltAssetRequest("packages/mermaid-renderer/src/frame.js")
            : controlUiE2eBuiltModuleRequest("ui/src/components/markdown-mermaid.tsx");
        let blocked = 0;
        await page.route(blockedScript, (route) => {
          blocked += 1;
          return route.abort();
        });
        const gateway = await installMockGateway(page, {
          historyMessages: [
            {
              role: "assistant",
              content: [{ type: "text", text: `\`\`\`mermaid\n${source}\n\`\`\`` }],
            },
          ],
        });
        await page.goto(`${suite.server.baseUrl}chat`);
        await gateway.waitForRequest("sessions.messages.subscribe");
        if (asset === "frame") {
          // The renderer arms its deadline before requesting this script.
          await expect.poll(() => blocked).toBeGreaterThan(0);
          await page.clock.runFor(15_001);
        }
        const failure = page.getByText(/check proxy or authentication rules/u);
        await failure.waitFor({ timeout: 25_000 });
        expect(blocked).toBeGreaterThan(0);
        expect(await page.getByText("Check the source or simplify", { exact: false }).count()).toBe(
          0,
        );
        expect(await page.locator("pre code").last().textContent()).toContain(source);

        await page.unroute(blockedScript);
        await page.reload();
        const image = page.locator("openclaw-mermaid img");
        await image.waitFor({ timeout: 25_000 });
        await image.evaluate((element: HTMLImageElement) => element.decode());
        expect(await failure.count()).toBe(0);
      });
    },
  );
});
