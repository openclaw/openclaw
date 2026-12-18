import { createServer } from "node:http";
import { buffer } from "node:stream/consumers";
import { expect, it, onTestFinished, vi } from "vitest";
import { createModelGatewayFixture } from "./model-gateway.test-support.ts";
import { openTencentTokenHubKeyForm } from "./model-providers.test-support.ts";
import { openModelSetup } from "./model-setup.test-support.ts";
import { respondAsReasoningModel } from "./reasoning-upstream.test-support.js";

let inferenceRequests = 0;
const reasonCaps: unknown[] = [];
let upstreamMode: "error" | "hang" | "reason" = "error";
const fixture = createModelGatewayFixture({
  name: "Model setup check against a failing provider",
  instanceName: "model-setup-provider-errors",
  createUpstream: () =>
    createServer((request, response) => {
      if (request.url === "/v1/models") {
        request.resume();
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ data: [{ id: "hy4-preview" }] }));
        return;
      }
      void buffer(request).then((raw) => {
        const body = JSON.parse(raw.toString() || "{}");
        const inference = request.url?.endsWith("/chat/completions");
        inferenceRequests += inference ? 1 : 0;
        if (inference && upstreamMode === "reason") {
          reasonCaps.push(body.max_completion_tokens ?? body.max_tokens);
          respondAsReasoningModel(request.url ?? "", body, response, 300);
        } else if (!inference || upstreamMode === "error") {
          response.writeHead(500, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: { message: "Upstream overloaded", code: 500 } }));
        }
      });
    }),
  config: (base) => ({
    gateway: { controlUi: { enabled: true } },
    agents: { entries: { main: {} } },
    plugins: { allow: ["tencent"] },
    models: {
      providers: {
        "tencent-tokenhub": {
          baseUrl: `${base}/v1`,
          remote: true,
          api: "openai-completions",
        },
      },
    },
  }),
});
const { suite, open } = fixture;

suite.define(() => {
  it("reports failures promptly and passes a reasoning provider from Test & use", async () => {
    const cli = vi.spyOn(fixture.instance, "cli");
    onTestFinished(() => cli.mockRestore());
    await suite.withPage(
      { locale: "en-US", serviceWorkers: "block", viewport: { width: 1280, height: 900 } },
      async ({ page }) => {
        await page.goto(await open("settings/model-providers"));
        const form = await openTencentTokenHubKeyForm(page);
        await form.getByRole("textbox", { name: "API key" }).fill("sk-synthetic-setup-check");
        await form.getByRole("button", { name: "Save provider", exact: true }).click();
        await expect.poll(() => form.isVisible(), { timeout: 30_000 }).toBe(false);
        const setupUrl = new URL("model-setup", page.url()).href;
        expect(inferenceRequests).toBe(1);
        inferenceRequests = 0;
        const dialog = page.getByRole("dialog", { name: "Set up a model" });
        const startCheck = async () => {
          await page.goto(setupUrl);
          await openModelSetup(page);
          const test = page.getByRole("button", {
            name: "Test & use for this agent",
            exact: true,
          });
          await page
            .locator("li, article, section, div")
            .filter({ hasText: "Saved Tencent TokenHub sign-in", has: test })
            .last()
            .locator(test)
            .click({ timeout: 60_000 });
        };

        await startCheck();
        await dialog
          .getByText(/provider is busy or limiting requests/i)
          .waitFor({ timeout: 20_000 });
        expect(inferenceRequests).toBe(1);

        upstreamMode = "hang";
        await startCheck();
        await dialog.getByText(/Testing your AI connection… \d+s\. You can cancel/).waitFor();
        await dialog.getByText(/timed out/i).waitFor({ timeout: 45_000 });

        upstreamMode = "reason";
        await startCheck();
        await dialog.waitFor();
        const failure = dialog.getByText(/Your sign-in is saved/);
        await expect
          .poll(async () => (await failure.isVisible()) || !(await dialog.isVisible()), {
            timeout: 30_000,
          })
          .toBe(true);
        expect(await failure.isVisible()).toBe(false);
        expect(reasonCaps).not.toContain(256);
        expect(cli.mock.calls.filter(([args]) => args[0] === "dashboard")).toHaveLength(1);
      },
    );
  }, 180_000);
});
