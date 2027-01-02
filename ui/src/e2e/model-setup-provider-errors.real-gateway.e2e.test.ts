import { createServer } from "node:http";
import { buffer } from "node:stream/consumers";
import { expect, it } from "vitest";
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
    await suite.withPage(
      { locale: "en-US", serviceWorkers: "block", viewport: { width: 1280, height: 900 } },
      async ({ page }) => {
        await page.goto(await open("settings/model-providers"));
        const form = await openTencentTokenHubKeyForm(page);
        await form.getByRole("textbox", { name: "API key" }).fill("sk-synthetic-setup-check");
        await form.getByRole("button", { name: "Save provider", exact: true }).click();
        const warning = form.getByText(/API key saved, but/i);
        const retry = form.getByRole("button", { name: "Test & use for this agent", exact: true });
        await warning.waitFor({ timeout: 30_000 });
        expect(inferenceRequests).toBe(1);
        expect(await form.getByRole("textbox", { name: "API key" }).count()).toBe(0);
        await retry.click();
        await expect.poll(() => inferenceRequests, { timeout: 30_000 }).toBe(2);
        await warning.waitFor({ timeout: 30_000 });
        expect(await retry.isEnabled()).toBe(true);
        await form
          .locator("openclaw-modal-actions")
          .getByRole("button", { name: "Close", exact: true })
          .click();
        const catalog = page.getByRole("dialog", { name: "Add a provider", exact: true });
        await catalog.waitFor({ timeout: 30_000 });
        expect(await form.isVisible()).toBe(false);
        expect(await catalog.getByRole("searchbox").inputValue()).toBe("tencent-tokenhub");
        expect(inferenceRequests).toBe(2);
        inferenceRequests = 0;
        const activation = page.getByRole("dialog", { name: "Set up a model", exact: true });
        await page.goto(await open("settings/model-setup"));
        await openModelSetup(page);
        const testModel = catalog
          .getByRole("article")
          .filter({ hasText: "Saved Tencent TokenHub sign-in" })
          .getByRole("button", {
            name: "Test & use for this agent: tencent-tokenhub/hy4-preview",
            exact: true,
          });
        const back = activation.getByRole("button", { name: "Add a provider", exact: true });

        await testModel.click({ timeout: 60_000 });
        await activation
          .getByText(/provider is busy or limiting requests/i)
          .waitFor({ timeout: 20_000 });
        expect(inferenceRequests).toBe(1);

        upstreamMode = "hang";
        await back.click();
        await testModel.click();
        await activation.getByText(/Testing your AI connection… \d+s\. You can cancel/).waitFor();
        await activation.getByText(/timed out/i).waitFor({ timeout: 45_000 });

        upstreamMode = "reason";
        await back.click();
        await testModel.click();
        const success = page.getByRole("dialog", { name: "Model verified", exact: true });
        await success.waitFor({ timeout: 30_000 });
        const summary = success.getByRole("status");
        await summary.getByText("Active model", { exact: true }).waitFor();
        await summary.getByText("tencent-tokenhub/hy4-preview", { exact: true }).waitFor();
        expect(reasonCaps.length).toBeGreaterThan(0);
        expect(reasonCaps).not.toContain(256);
      },
    );
  }, 180_000);
});
