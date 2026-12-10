import { createServer } from "node:http";
import { buffer } from "node:stream/consumers";
import { expect, it } from "vitest";
import { reserveTestPortListener } from "../../../src/test-utils/port-claims.js";
import type { OpenClawTestInstance } from "../../../test/helpers/openclaw-test-instance.js";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.js";
import { openChatModelPicker, selectChatModelOption } from "../test-helpers/select-picker-e2e.ts";
import { createChatGatewayInstance } from "./chat-real-gateway.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.js";

let instance: OpenClawTestInstance;
let upstreamRequests = 0;
let blankToolStream = false;
const opaqueDiagnostic = "Private provider diagnostic fixture-marker /fixture/internal";
let providerFailure: { status: number; code?: string; message: string } | undefined;
const suite = createControlUiE2eSuite({
  name: "A failed reply says why",
  startServerBeforeBrowser: true,
  async startServer() {
    const upstream = await reserveTestPortListener({
      offsets: [0],
      createListener: () =>
        createServer((request, response) => {
          void buffer(request).then(() => {
            if (request.url === "/v1/models") {
              response.writeHead(200, { "content-type": "application/json" });
              response.end(JSON.stringify({ data: [{ id: "current" }] }));
              return;
            }
            upstreamRequests += 1;
            if (blankToolStream) {
              response.writeHead(200, { "content-type": "text/event-stream" });
              response.end(
                `data: ${JSON.stringify({
                  id: "chatcmpl-blank-tool",
                  object: "chat.completion.chunk",
                  model: "current",
                  created: 1,
                  choices: [
                    {
                      index: 0,
                      delta: {
                        role: "assistant",
                        tool_calls: [
                          {
                            index: 0,
                            id: "call_blank",
                            type: "function",
                            function: { name: "read", arguments: " ".repeat(2048) },
                          },
                        ],
                      },
                      finish_reason: "tool_calls",
                    },
                  ],
                })}\n\ndata: [DONE]\n\n`,
              );
              return;
            }
            const { status, code, message } = providerFailure ?? {
              status: 401,
              code: "invalid_api_key",
              message: "Incorrect API key provided",
            };
            response.writeHead(status, { "content-type": "application/json" });
            response.end(JSON.stringify({ error: { message, code } }));
          });
        }),
    });
    const baseUrl = `http://127.0.0.1:${upstream.claim.port}/v1`;
    const provider = {
      api: "openai-completions",
      apiKey: "sk-synthetic-revoked",
      baseUrl,
      models: [
        { id: "current", name: "Fixture model" },
        { id: "alternate", name: "Fixture alternate" },
      ],
    };
    instance = await createChatGatewayInstance({
      name: "chat-provider-failure-cause",
      provider: "fixture",
      identity: "Assistant",
      model: "current",
      ...provider,
      defaults: {
        modelPolicy: { allow: ["fixture/*", "rtx-pro-workstation/*", "failure-variants/*"] },
      },
      config: {
        update: { checkOnStart: false },
        browser: { enabled: false },
        // Without a name a provider shows its id; with one, the name the user gave it.
        models: {
          catalogRefresh: { enabled: false },
          providers: {
            fixture: provider,
            "failure-variants": provider,
            "rtx-pro-workstation": { ...provider, name: "Workstation" },
          },
        },
      },
    });
    const close = async () => {
      try {
        await instance.cleanup();
      } finally {
        upstream.listener.closeAllConnections();
        await upstream.releaseListener();
        await upstream.claim.release();
      }
    };
    await instance.startGateway().catch(async (error: unknown) => {
      await close();
      throw error;
    });
    return { baseUrl: `http://127.0.0.1:${instance.port}/`, close };
  },
});

async function open(route: string) {
  // A fresh Gateway answers "assets are still preparing" until it has published the UI.
  let handoff = await instance.cli(["dashboard", "--json"]);
  await expect
    .poll(
      async () => {
        if (handoff.code !== 0 && /still preparing/u.test(handoff.stderr)) {
          handoff = await instance.cli(["dashboard", "--json"]);
        }
        return /still preparing/u.test(handoff.stderr);
      },
      { timeout: 120_000, interval: 1_000 },
    )
    .toBe(false);
  expect(handoff.code, handoff.stderr).toBe(0);
  const { browserUrl }: { browserUrl: string } = JSON.parse(handoff.stdout);
  const url = new URL(route, browserUrl);
  url.hash = new URL(browserUrl).hash;
  return url.href;
}

suite.define(() => {
  it("switches a failed chat to the configured default without sending another message", async () => {
    providerFailure = { status: 404, code: "model_not_found", message: "Model not found" };
    try {
      await suite.withPage(
        {
          locale: "en-US",
          colorScheme: "light",
          serviceWorkers: "block",
          viewport: { width: 1280, height: 900 },
        },
        async ({ page }) => {
          const sends: unknown[] = [];
          const modelPatches: unknown[] = [];
          page.on("websocket", (socket) => {
            socket.on("framesent", ({ payload }) => {
              const request = JSON.parse(payload.toString());
              if (request.method === "chat.send") {
                sends.push(request.params);
              } else if (request.method === "sessions.patch" && "model" in request.params) {
                modelPatches.push(request.params.model);
              }
            });
          });
          await page.goto(await open("chat"));
          await waitForControlUiGatewayReady(page);
          await openChatModelPicker(page);
          await selectChatModelOption(page, "fixture/alternate");
          await page
            .getByRole("textbox", { name: "Chat composer", exact: true })
            .fill("Summarize the project notes.");
          await page.getByRole("button", { name: "Send message", exact: true }).click();
          const failure = page.locator(".chat-run-failure").last();
          await failure.waitFor({ timeout: 60_000 });
          await failure.locator(".chat-run-failure__toggle").click();
          await failure.locator(".chat-run-failure__log:visible").waitFor();
          if (process.env.OPENCLAW_E2E_SHOT) {
            await page.screenshot({ path: process.env.OPENCLAW_E2E_SHOT, animations: "disabled" });
          }
          const upstreamBeforeSwitch = upstreamRequests;
          const action = failure.getByRole("button", {
            name: "Switch to configured default",
            exact: true,
          });
          await action.click({ timeout: 5_000 });
          await expect.poll(() => modelPatches).toEqual(["fixture/alternate", "fixture/current"]);
          await expect
            .poll(() => page.locator('[data-chat-model-select="true"]').textContent())
            .toContain("Fixture model");
          await action.waitFor({ state: "hidden" });
          expect(sends).toHaveLength(1);
          expect(upstreamRequests).toBe(upstreamBeforeSwitch);
        },
      );
    } finally {
      providerFailure = undefined;
    }
  });

  it("keeps the blank tool call explanation in the saved chat", async () => {
    blankToolStream = true;
    try {
      await suite.withPage(
        { locale: "en-US", serviceWorkers: "block", viewport: { width: 1280, height: 900 } },
        async ({ page }) => {
          const terminalCodes: unknown[] = [];
          page.on("websocket", (socket) => {
            socket.on("framereceived", ({ payload }) => {
              const event = JSON.parse(payload.toString());
              if (event.event === "chat" && event.payload?.state === "error") {
                terminalCodes.push(event.payload.errorDetail?.providerErrorCode);
              }
            });
          });
          await page.goto(await open("chat"));
          await waitForControlUiGatewayReady(page);
          await page
            .getByRole("textbox", { name: "Chat composer", exact: true })
            .fill("Read the project overview.");
          const failures = page.locator(".chat-run-failure");
          const priorFailures = await failures.count();
          await page.getByRole("button", { name: "Send message", exact: true }).click();
          await expect.poll(() => failures.count(), { timeout: 60_000 }).toBe(priorFailures + 1);
          const failure = failures.last();
          await page.reload();
          await waitForControlUiGatewayReady(page);
          await failure.waitFor();
          const shot = process.env.OPENCLAW_E2E_SHOT;
          if (shot) {
            await page.screenshot({ path: `${shot}-collapsed.png`, animations: "disabled" });
          }
          await failure.locator(".chat-run-failure__toggle").click();
          const detail = page.locator(".chat-run-failure__log:visible");
          if (shot) {
            await detail.waitFor();
            await page.screenshot({ path: `${shot}-expanded.png`, animations: "disabled" });
          }
          expect(terminalCodes).toContain("degenerate_output");
          await expect.poll(() => detail.textContent()).toContain("returned only blank output");
          expect(await detail.textContent()).not.toContain("Tool-call argument stream exceeded");
        },
      );
    } finally {
      blankToolStream = false;
    }
  });

  it("shows a rejected key's cause on the failed reply and links to Models", async () => {
    await suite.withPage(
      { locale: "en-US", serviceWorkers: "block", viewport: { width: 1280, height: 900 } },
      async ({ page }) => {
        await page.goto(await open("chat"));
        await waitForControlUiGatewayReady(page);
        await page.getByRole("textbox", { name: "Chat composer", exact: true }).fill("Hello");
        const failures = page.locator(".chat-run-failure");
        const priorFailures = await failures.count();
        await page.getByRole("button", { name: "Send message", exact: true }).click();
        await expect.poll(() => failures.count(), { timeout: 60_000 }).toBe(priorFailures + 1);
        const failure = failures.last();
        expect(upstreamRequests).toBeGreaterThan(0);
        const shot = process.env.OPENCLAW_E2E_SHOT;
        if (shot) {
          await page.screenshot({ path: shot });
        }
        // The cause is on the line itself, without opening the details.
        expect(await failure.locator(".chat-run-failure__title").textContent()).toBe(
          "fixture didn’t accept the saved credentials",
        );
        // Reloading reads the same cause back from the stored transcript.
        await page.reload();
        await waitForControlUiGatewayReady(page);
        const stored = failures.last();
        await stored.waitFor({ timeout: 30_000 });
        expect(await stored.locator(".chat-run-failure__title").textContent()).toBe(
          "fixture didn’t accept the saved credentials",
        );
        await stored.getByRole("button", { name: "Open Models", exact: true }).click();
        await page.waitForURL((url) => url.pathname.endsWith("/settings/model-providers"));
        expect(new URL(page.url()).searchParams.get("provider")).toBe("fixture");
      },
    );
  });

  it("shows a configured provider name in Models, the model picker and the failed reply", async () => {
    await suite.withPage(
      { locale: "en-US", serviceWorkers: "block", viewport: { width: 1280, height: 900 } },
      async ({ page }) => {
        await page.goto(await open("settings/model-providers"));
        await waitForControlUiGatewayReady(page);
        const row = page.locator('li.provider-row[data-provider-id="rtx-pro-workstation"]');
        await expect
          .poll(() => row.locator(".provider-row__name").textContent())
          .toBe("Workstation");

        await page.goto(await open("chat"));
        await waitForControlUiGatewayReady(page);
        await openChatModelPicker(page);
        const toggle = page.locator('[data-chat-model-provider-toggle="rtx-pro-workstation"]');
        expect(await toggle.getAttribute("aria-label")).toBe("Workstation");
        await selectChatModelOption(page, "rtx-pro-workstation/current");
        await page.getByRole("textbox", { name: "Chat composer", exact: true }).fill("Hello");
        await page.getByRole("button", { name: "Send message", exact: true }).click();
        // The newest failure is this send's; an earlier case may have left one above it.
        const failure = page.locator(".chat-run-failure__title").last();
        await expect
          .poll(() => failure.textContent(), { timeout: 60_000 })
          .toBe("Workstation didn’t accept the saved credentials");
      },
    );
  });

  it.each([
    {
      name: "no recognized cause",
      status: 418,
      code: "418",
      expected: "Your request couldn't be completed.",
    },
    {
      name: "model unavailable",
      status: 404,
      code: "model_not_found",
      reason: "model_not_found",
      expected: "This model was not found.",
    },
    {
      name: "billing without an error code",
      status: 402,
      reason: "billing",
      expected: "The AI service reported a billing problem.",
    },
  ])("keeps safe details after reload: $name", async ({ name, status, code, reason, expected }) => {
    providerFailure = { status, code, message: opaqueDiagnostic };
    try {
      await suite.withPage(
        { locale: "en-US", serviceWorkers: "block", viewport: { width: 1280, height: 900 } },
        async ({ page }) => {
          const observations: unknown[] = [];
          let runId: string | undefined;
          page.on("websocket", (socket) => {
            socket.on("framesent", ({ payload }) => {
              const request = JSON.parse(payload.toString());
              if (request.method === "chat.send") {
                runId = request.params.idempotencyKey;
              }
            });
            socket.on("framereceived", ({ payload }) => {
              const event = JSON.parse(payload.toString());
              if (
                event.event === "chat" &&
                event.payload?.state === "error" &&
                event.payload.runId === runId
              ) {
                observations.push(event.payload.errorDetail);
              }
            });
          });
          await page.goto(await open("chat"));
          await waitForControlUiGatewayReady(page);
          await openChatModelPicker(page);
          await selectChatModelOption(page, "failure-variants/current");
          const prompt =
            status === 418
              ? "Check the project summary."
              : status === 404
                ? "Find the project overview."
                : "Summarize the project notes.";
          await page.getByRole("textbox", { name: "Chat composer", exact: true }).fill(prompt);
          await page.getByRole("button", { name: "Send message", exact: true }).click();
          await expect.poll(() => observations.length, { timeout: 90_000 }).toBeGreaterThan(0);
          await page.reload();
          await waitForControlUiGatewayReady(page);
          await page.getByText(prompt, { exact: true }).waitFor();
          const failure = page.locator(`[data-run-failure="${runId}"] .chat-run-failure`);
          await failure.locator(".chat-run-failure__toggle").click();
          const detail = failure.locator(".chat-run-failure__log:visible");
          await detail.waitFor();
          const shot = process.env.OPENCLAW_E2E_SHOT;
          if (shot) {
            await page.screenshot({ path: `${shot}-${status}.png`, animations: "disabled" });
          }
          if (reason) {
            expect(observations).toContainEqual(
              expect.objectContaining({ failoverReason: reason }),
            );
          }
          if (code) {
            expect(observations).toContainEqual(
              expect.objectContaining({ providerErrorCode: code }),
            );
          }
          expect(await detail.textContent(), name).toContain(expected);
          expect(await detail.textContent()).not.toContain("fixture-marker");
        },
      );
    } finally {
      providerFailure = undefined;
    }
  });
});
