import { createServer } from "node:http";
import path from "node:path";
import { buffer } from "node:stream/consumers";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { buildControlUiSessionEntryUrl } from "../../../src/gateway/control-ui-session-entry-path.js";
import { reserveTestPortListener } from "../../../src/test-utils/port-claims.js";
import type { OpenClawTestInstance } from "../../../test/helpers/openclaw-test-instance.js";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.js";
import { controlUiSessionUrl } from "../test-helpers/control-ui-e2e.ts";
import {
  openChatModelPicker,
  revealChatModelOption,
  selectChatModelOption,
} from "../test-helpers/select-picker-e2e.ts";
import { pairFixture } from "./chat-lifecycle.test-support.ts";
import { callGateway, createChatGatewayInstance } from "./chat-real-gateway.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.js";

let instance: OpenClawTestInstance;
let upstreamBaseUrl: string;
let upstreamRequests = 0;
let blankToolStream = false;
const opaqueDiagnostic = "Private provider diagnostic fixture-marker /fixture/internal";
let providerFailure:
  | { status: number; code?: string; message: string; retryAfter?: string }
  | undefined;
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
              response.end(JSON.stringify({ data: [{ id: "current" }, { id: "alternate" }] }));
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
            const { status, code, message, retryAfter } = providerFailure ?? {
              status: 401,
              code: "invalid_api_key",
              message: "Incorrect API key provided",
            };
            response.writeHead(status, {
              "content-type": "application/json",
              ...(retryAfter && { "retry-after": retryAfter }),
            });
            response.end(JSON.stringify({ error: { message, code } }));
          });
        }),
    });
    const baseUrl = `http://127.0.0.1:${upstream.claim.port}/v1`;
    upstreamBaseUrl = baseUrl;
    const provider = {
      api: "openai-completions",
      apiKey: "sk-synthetic-revoked",
      baseUrl,
      models: [
        { id: "current", name: "Fixture model" },
        { id: "alternate", name: "Alternate fixture model" },
      ],
    };
    instance = await createChatGatewayInstance({
      name: "chat-provider-failure-cause",
      provider: "fixture",
      identity: "Assistant",
      model: "current",
      ...provider,
      defaults: {
        modelPolicy: {
          allow: [
            "fixture/*",
            "rtx-pro-workstation/*",
            "failure-variants/*",
            "route-fixture/*",
            "rate-limit-reset/*",
          ],
        },
      },
      config: {
        update: { checkOnStart: false },
        browser: { enabled: false },
        models: {
          catalogRefresh: { enabled: false },
          providers: {
            fixture: provider,
            "failure-variants": provider,
            "rtx-pro-workstation": { ...provider, name: "Workstation" },
            "route-fixture": provider,
            "rate-limit-reset": provider,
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

async function openSession(page: Page, name: string, model?: string) {
  const key = "agent:main:" + name;
  await callGateway(instance, "sessions.create", { key, agentId: "main", model });
  await pairFixture(page, instance);
  const chatUrl = new URL(controlUiSessionUrl(suite.server.baseUrl, key));
  const entryUrl = new URL(buildControlUiSessionEntryUrl(chatUrl.pathname, ""), chatUrl);
  await openPrivateChatDocument(page, entryUrl);
  return entryUrl;
}

async function openPrivateChatDocument(page: Page, entryUrl: URL) {
  const document = await page.goto(entryUrl.href);
  expect(document?.status(), "private chat document").toBe(200);
  await waitForControlUiGatewayReady(page);
}

suite.define(() => {
  it.skipIf(!process.env.OPENCLAW_E2E_BASELINE_ENTRYPOINT)(
    "loads a failure written before upgrading and keeps the next diagnostic",
    async () => {
      const entrypoint = [process.env.OPENCLAW_E2E_BASELINE_ENTRYPOINT!];
      providerFailure = { status: 418, message: "Upgrade provider failure fixture-marker" };
      const upgrade = await createChatGatewayInstance({
        name: "saved-model-failure-upgrade",
        provider: "upgrade-fixture",
        identity: "Assistant",
        model: "current",
        api: "openai-completions",
        baseUrl: upstreamBaseUrl,
        apiKey: "fixture-key",
        models: [{ id: "current", name: "Upgrade fixture model" }],
        entrypoint,
        config: { update: { checkOnStart: false }, browser: { enabled: false } },
      });
      try {
        await upgrade.startGateway();
        await suite.withPage(
          { locale: "en-US", serviceWorkers: "block", viewport: { width: 1280, height: 900 } },
          async ({ page }) => {
            const key = "agent:main:upgrade-failure";
            await callGateway(upgrade, "sessions.create", { key, agentId: "main" });
            await pairFixture(page, upgrade);
            const base = new URL(upgrade.url);
            base.protocol = "http:";
            const chatUrl = new URL(controlUiSessionUrl(base.href, key));
            const entryUrl = new URL(buildControlUiSessionEntryUrl(chatUrl.pathname, ""), chatUrl);
            await openPrivateChatDocument(page, entryUrl);
            const composer = page.getByRole("textbox", { name: "Chat composer", exact: true });
            const send = page.getByRole("button", { name: "Send message", exact: true });
            await composer.fill("Read the saved project overview.");
            await send.click();
            const notices = page.locator(".chat-run-failure");
            await expect.poll(() => notices.count(), { timeout: 90_000 }).toBe(1);
            await openPrivateChatDocument(page, entryUrl);
            await page.getByText("Read the saved project overview.", { exact: true }).waitFor();
            const previousMessages: unknown = JSON.parse(
              await callGateway(upgrade, "chat.history", { sessionKey: key }),
            ).messages;
            expect(Array.isArray(previousMessages)).toBe(true);
            await expect
              .poll(() => notices.first().locator(".chat-run-failure__title").textContent())
              .toBe("Couldn’t finish this reply");
            expect(await notices.first().textContent()).not.toContain(
              "Upgrade provider failure fixture-marker",
            );
            const shot = process.env.OPENCLAW_E2E_SHOT;
            if (shot) {
              await page.screenshot({ path: `${shot}-pre-upgrade.png`, animations: "disabled" });
            }
            await page.goto("about:blank");
            await upgrade.stopGateway();
            entrypoint.splice(0, entrypoint.length, path.resolve("dist/index.js"));
            await upgrade.startGateway();
            await openPrivateChatDocument(page, entryUrl);
            await page.getByText("Read the saved project overview.", { exact: true }).waitFor();
            await expect
              .poll(() => notices.first().locator(".chat-run-failure__title").textContent())
              .toBe("Couldn’t finish this reply");
            const upgradedMessages: unknown = JSON.parse(
              await callGateway(upgrade, "chat.history", { sessionKey: key }),
            ).messages;
            expect(upgradedMessages).toEqual(previousMessages);
            expect(await notices.first().textContent()).not.toContain(
              "Upgrade provider failure fixture-marker",
            );
            if (shot) {
              await page.screenshot({ path: `${shot}-post-upgrade.png`, animations: "disabled" });
            }
            await composer.fill("Read the project overview after the upgrade.");
            await send.click();
            await expect
              .poll(() => notices.last().textContent(), { timeout: 90_000 })
              .toContain("Upgrade provider failure fixture-marker");
            expect(await notices.last().textContent()).toContain("upgrade-fixture/current");
            await openPrivateChatDocument(page, entryUrl);
            await page
              .getByText("Read the project overview after the upgrade.", { exact: true })
              .waitFor();
            await expect
              .poll(() => notices.last().textContent())
              .toContain("Upgrade provider failure fixture-marker");
            if (shot) {
              await page.screenshot({
                path: `${shot}-upgraded-new-error.png`,
                animations: "disabled",
              });
            }
          },
        );
      } finally {
        providerFailure = undefined;
        await upgrade.cleanup();
      }
    },
  );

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
          const entryUrl = await openSession(page, "blank-tool-stream");
          await page
            .getByRole("textbox", { name: "Chat composer", exact: true })
            .fill("Read the project overview.");
          const failures = page.locator(".chat-run-failure");
          const priorFailures = await failures.count();
          await page.getByRole("button", { name: "Send message", exact: true }).click();
          await expect.poll(() => failures.count(), { timeout: 60_000 }).toBe(priorFailures + 1);
          const failure = failures.last();
          await openPrivateChatDocument(page, entryUrl);
          await failure.waitFor();
          const shot = process.env.OPENCLAW_E2E_SHOT;
          if (shot) {
            await page.screenshot({ path: `${shot}-collapsed.png`, animations: "disabled" });
          }
          expect(terminalCodes).toContain("degenerate_output");
          await expect.poll(() => failure.textContent()).toContain("returned only blank output");
          expect(await failure.textContent()).not.toContain("Tool-call argument stream exceeded");
        },
      );
    } finally {
      blankToolStream = false;
    }
  });

  it("shows a rejected key’s cause and opens Models without starting sign-in", async () => {
    await suite.withPage(
      { locale: "en-US", serviceWorkers: "block", viewport: { width: 1280, height: 900 } },
      async ({ page }) => {
        const mutationMethods = new Set([
          "models.authLogin",
          "models.authSetApiKey",
          "config.patch",
          "config.apply",
          "sessions.patch",
          "chat.send",
        ]);
        const writes: string[] = [];
        page.on("websocket", (socket) => {
          socket.on("framesent", ({ payload }) => {
            const { method, params } = JSON.parse(payload.toString()) as {
              method?: string;
              params?: Record<string, unknown>;
            };
            if (!method || !mutationMethods.has(method)) {
              return;
            }
            if (
              method === "sessions.patch" &&
              params?.unread === false &&
              Object.keys(params).every((key) =>
                ["key", "agentId", "unread", "expectedMarkedUnreadAt"].includes(key),
              )
            ) {
              return;
            }
            writes.push(method);
          });
        });
        const entryUrl = await openSession(page, "rejected-key");
        await page.getByRole("textbox", { name: "Chat composer", exact: true }).fill("Hello");
        await page.getByRole("button", { name: "Send message", exact: true }).click();
        const failure = page.locator("[data-run-failure] .chat-run-failure").first();
        await failure.waitFor({ timeout: 60_000 });
        expect(upstreamRequests).toBeGreaterThan(0);
        const shot = process.env.OPENCLAW_E2E_SHOT;
        if (shot) {
          await page.screenshot({ path: shot });
        }
        // The heading and explanation are visible without opening anything.
        expect(await failure.locator(".chat-run-failure__title").textContent()).toBe(
          "API key rejected",
        );
        const description = failure.locator(".chat-run-failure__description");
        expect(await description.isVisible()).toBe(true);
        expect(await description.textContent()).toContain(
          "Check or replace the key OpenClaw uses.",
        );
        expect(await description.textContent()).toContain("Incorrect API key provided");
        expect(await failure.textContent()).not.toContain("openclaw configure");
        expect(await failure.getByRole("button", { name: "Try again", exact: true }).count()).toBe(
          0,
        );
        expect(await page.locator("[data-run-failure]").count()).toBe(1);
        expect(await page.locator(".chat-error--reply").count()).toBe(0);
        await openPrivateChatDocument(page, entryUrl);
        const stored = page.locator("[data-run-failure] .chat-run-failure").first();
        await stored.waitFor({ timeout: 30_000 });
        expect(await stored.locator(".chat-run-failure__title").textContent()).toBe(
          "API key rejected",
        );
        expect(await stored.locator(".chat-run-failure__description").textContent()).toContain(
          "Check or replace the key OpenClaw uses.",
        );
        expect(await stored.textContent()).not.toContain("openclaw configure");
        expect(await page.locator("[data-run-failure]").count()).toBe(1);
        const models = stored.getByRole("button", { name: "Open Models", exact: true });
        expect(await stored.locator("a[href]").count()).toBe(0);
        expect(writes).toEqual(["chat.send"]);
        await models.click();
        await page.waitForURL((url) => url.pathname.endsWith("/settings/model-providers"));
        await page.getByRole("heading", { name: "Models", exact: true }).first().waitFor();
        expect(new URL(page.url()).searchParams.get("provider")).toBe("fixture");
        expect(new URL(page.url()).searchParams.has("connect")).toBe(false);
        expect(writes).toEqual(["chat.send"]);
      },
    );
  });

  it("turns a provider model-load failure into model selection, not a resend", async () => {
    providerFailure = {
      status: 500,
      message: "model requires more system memory (10.2 GiB) than is available (5.1 GiB)",
    };
    try {
      await suite.withPage({ locale: "en-US", serviceWorkers: "block" }, async ({ page }) => {
        let sessionKey: string | undefined;
        let runId: string | undefined;
        let sends = 0;
        const terminalDetails: unknown[] = [];
        page.on("websocket", (socket) => {
          socket.on("framesent", ({ payload }) => {
            const frame = JSON.parse(payload.toString()) as {
              method?: string;
              params?: { sessionKey?: string; idempotencyKey?: string };
            };
            if (frame.method === "chat.send") {
              sends += 1;
              sessionKey = frame.params?.sessionKey;
              runId = frame.params?.idempotencyKey;
            }
          });
          socket.on("framereceived", ({ payload }) => {
            const event = JSON.parse(payload.toString());
            if (
              event.event === "chat" &&
              event.payload?.state === "error" &&
              event.payload.runId === runId
            ) {
              terminalDetails.push(event.payload.errorDetail);
            }
          });
        });
        const entryUrl = await openSession(page, "unavailable-route", "route-fixture/current");
        const initialRequests = upstreamRequests;
        await page.getByRole("textbox", { name: "Chat composer", exact: true }).fill("Hello");
        await page.getByRole("button", { name: "Send message", exact: true }).click();
        const notice = page.locator("[data-run-failure]");
        await notice.waitFor({ timeout: 60_000 });
        expect(upstreamRequests - initialRequests, "requests sent to model-load fixture").toBe(1);
        expect(sessionKey).toBeDefined();
        const { messages } = JSON.parse(
          await callGateway(instance, "chat.history", { sessionKey }),
        ) as {
          messages: Array<{ openclawRunError?: { cause?: unknown } }>;
        };
        const cause = {
          provider: "route-fixture",
          model: "current",
          failoverReason: "route_unavailable",
        };
        expect({
          terminalDetails,
          savedCauses: messages.flatMap((message) => message.openclawRunError?.cause ?? []),
        }).toEqual({ terminalDetails: [expect.objectContaining(cause)], savedCauses: [cause] });
        const choose = notice.getByRole("button", { name: "Choose another model", exact: true });
        await choose.waitFor();
        await openPrivateChatDocument(page, entryUrl);
        await choose.waitFor();
        expect(await notice.locator(".chat-run-failure__title").textContent()).toBe(
          "Model unavailable",
        );
        expect(await notice.locator(".chat-run-failure__description").textContent()).toContain(
          "The model provider cannot serve the selected model right now.",
        );
        expect(await notice.locator(".chat-run-failure__action").allTextContents()).toEqual([
          "Choose another model",
        ]);
        await choose.click();
        await revealChatModelOption(page, "route-fixture/alternate");
        expect(sends).toBe(1);
        expect(upstreamRequests - initialRequests).toBe(1);
      });
    } finally {
      providerFailure = undefined;
    }
  });

  it("shows a configured provider name in Models, the picker and the failed reply", async () => {
    providerFailure = { status: 429, message: "Daily request limit reached" };
    try {
      await suite.withPage(
        { locale: "en-US", serviceWorkers: "block", viewport: { width: 1280, height: 900 } },
        async ({ page }) => {
          const chatUrl = await openSession(page, "configured-provider-name");
          await page.goto(new URL("settings/model-providers", suite.server.baseUrl).href);
          await waitForControlUiGatewayReady(page);
          const row = page.locator('li.provider-row[data-provider-id="rtx-pro-workstation"]');
          await expect
            .poll(() => row.locator(".provider-row__name").textContent())
            .toBe("Workstation");

          await openPrivateChatDocument(page, chatUrl);
          await openChatModelPicker(page);
          const toggle = page.locator('[data-chat-model-provider-toggle="rtx-pro-workstation"]');
          expect(await toggle.getAttribute("aria-label")).toBe("Workstation");
          await selectChatModelOption(page, "rtx-pro-workstation/current");
          await page.getByRole("textbox", { name: "Chat composer", exact: true }).fill("Hello");
          await page.getByRole("button", { name: "Send message", exact: true }).click();
          const description = page.locator(".chat-run-failure__description");
          await expect
            .poll(() => description.textContent(), { timeout: 60_000 })
            .toContain("Workstation is limiting requests to Fixture model.");
        },
      );
    } finally {
      providerFailure = undefined;
    }
  });

  it.each([
    {
      name: "no recognized cause",
      status: 418,
      code: "418",
      expected: "Couldn’t finish this reply",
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
      expected: "Billing problem",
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
          const entryUrl = await openSession(page, "failure-" + status, "failure-variants/current");
          const prompt =
            status === 418
              ? "Check the project summary."
              : status === 404
                ? "Find the project overview."
                : "Summarize the project notes.";
          await page.getByRole("textbox", { name: "Chat composer", exact: true }).fill(prompt);
          await page.getByRole("button", { name: "Send message", exact: true }).click();
          await expect.poll(() => observations.length, { timeout: 90_000 }).toBeGreaterThan(0);
          await openPrivateChatDocument(page, entryUrl);
          await page.getByText(prompt, { exact: true }).waitFor();
          const failure = page.locator(`[data-run-failure="${runId}"] .chat-run-failure`);
          await failure.waitFor();
          const shot = process.env.OPENCLAW_E2E_SHOT;
          if (shot) {
            await page.screenshot({ path: `${shot}-${status}.png`, animations: "disabled" });
          }
          expect(observations).toEqual([expect.objectContaining({ httpStatus: status })]);
          expect(observations[0]).toHaveProperty("providerRuntimeFailureKind");
          expect((observations[0] as { failoverReason?: string }).failoverReason).toBe(reason);
          await expect.poll(() => failure.textContent(), { message: name }).toContain(expected);
          expect(await failure.textContent()).toContain("fixture-marker");
          expect(await failure.textContent()).toContain("failure-variants/current");
        },
      );
    } finally {
      providerFailure = undefined;
    }
  });

  it("restores a known rate limit with an explicit scheduled retry, not an armed timer", async () => {
    providerFailure = { status: 429, message: "Rate limit exceeded", retryAfter: "3600" };
    try {
      await suite.withPage(
        { locale: "en-US", timezoneId: "UTC", serviceWorkers: "block" },
        async ({ page }) => {
          const entryUrl = await openSession(page, "known-rate-limit", "rate-limit-reset/current");
          await page
            .getByRole("textbox", { name: "Chat composer", exact: true })
            .fill("Summarize the rate-limit fixture.");
          await page.getByRole("button", { name: "Send message", exact: true }).click();
          const descriptionPattern =
            /is limiting requests to Fixture model until \d{1,2}:\d{2} [AP]M UTC\./u;
          const row = page.locator("[data-run-failure]").filter({ hasText: descriptionPattern });
          await row.waitFor({ timeout: 60_000 });
          expect(upstreamRequests).toBeGreaterThan(0);
          const title = row.locator(".chat-run-failure__title");
          const description = row.locator(".chat-run-failure__description");
          const originalDescription = await description.textContent();
          expect(await title.textContent()).toBe("Rate limit reached");
          expect(await description.isVisible()).toBe(true);
          expect(originalDescription).toMatch(descriptionPattern);
          expect(await row.getByRole("button", { name: "Continue", exact: true }).count()).toBe(0);
          const offer = row.getByRole("button", { name: /^Try at / });
          await offer.waitFor();
          expect(await row.getByRole("button", { name: "Try again", exact: true }).count()).toBe(0);
          expect(await offer.evaluate((button) => button.classList.contains("primary"))).toBe(true);
          await offer.click();
          await row.getByText(/^Trying again at /).waitFor();
          await openPrivateChatDocument(page, entryUrl);
          await row.waitFor({ timeout: 30_000 });
          expect(await title.textContent()).toBe("Rate limit reached");
          expect(await description.textContent()).toBe(originalDescription);
          expect(await row.getByRole("button", { name: "Continue", exact: true }).count()).toBe(0);
          await offer.waitFor();
          expect(await row.getByRole("button", { name: "Try again", exact: true }).count()).toBe(0);
          expect(await offer.evaluate((button) => button.classList.contains("primary"))).toBe(true);
          expect(await row.getByRole("button", { name: "Cancel", exact: true }).count()).toBe(0);
        },
      );
    } finally {
      providerFailure = undefined;
    }
  });

  it("offers only another model and never resends after a rate limit with no reset", async () => {
    providerFailure = { status: 429, message: "Daily request limit reached" };
    try {
      await suite.withPage(
        { locale: "en-US", timezoneId: "UTC", serviceWorkers: "block" },
        async ({ page }) => {
          const sends: string[] = [];
          page.on("websocket", (socket) => {
            socket.on("framesent", ({ payload }) => {
              const frame = JSON.parse(payload.toString()) as {
                method?: string;
                params?: { sessionKey?: string };
              };
              if (frame.method === "chat.send" && frame.params?.sessionKey) {
                sends.push(frame.params.sessionKey);
              }
            });
          });
          const entryUrl = await openSession(page, "unknown-rate-limit");
          const requestsBeforeSend = upstreamRequests;
          await page.getByRole("textbox", { name: "Chat composer", exact: true }).fill("Hello");
          await page.getByRole("button", { name: "Send message", exact: true }).click();
          const notice = page.locator("[data-run-failure]");
          const title = notice.locator(".chat-run-failure__title");
          const description = notice.locator(".chat-run-failure__description");
          const actions = notice.locator(".chat-run-failure__action");
          const chooseModel = notice.getByRole("button", {
            name: "Choose another model",
            exact: true,
          });
          await chooseModel.waitFor({ timeout: 60_000 });
          expect(await title.textContent()).toBe("Rate limit reached");
          await expect
            .poll(() => description.textContent())
            .toMatch(/is limiting requests to Fixture model\./u);
          expect(await actions.allTextContents()).toEqual(["Choose another model"]);
          expect(upstreamRequests).toBeGreaterThan(requestsBeforeSend);
          const requestsAfterFailure = upstreamRequests;
          expect(sends).toHaveLength(1);
          const sessionKey = sends[0]!;

          await openPrivateChatDocument(page, entryUrl);
          await chooseModel.waitFor({ timeout: 30_000 });
          expect(await title.textContent()).toBe("Rate limit reached");
          await expect
            .poll(() => description.textContent())
            .toMatch(/is limiting requests to Fixture model\./u);
          expect(await actions.allTextContents()).toEqual(["Choose another model"]);
          const { messages } = JSON.parse(
            await callGateway(instance, "chat.history", { sessionKey }),
          ) as {
            messages: Array<{
              openclawRunError?: { cause?: unknown; presentation?: { description?: string } };
            }>;
          };
          const failures = messages.flatMap((message) => message.openclawRunError ?? []);
          expect(failures.map((failure) => failure.cause)).toEqual([
            { provider: "fixture", model: "current", failoverReason: "rate_limit" },
          ]);
          expect(failures[0]?.presentation?.description).toMatch(
            /is limiting requests to Fixture model\.$/u,
          );
          expect(sends).toEqual([sessionKey]);
          expect(upstreamRequests).toBe(requestsAfterFailure);
        },
      );
    } finally {
      providerFailure = undefined;
    }
  });
});
