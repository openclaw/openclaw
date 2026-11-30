import { once } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import type { Page, Response } from "playwright";
import { expect, it } from "vitest";
import type { GatewayClient } from "../../../src/gateway/client.ts";
import { acquireGatewayTestClient } from "../../../test/helpers/gateway-client.ts";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "../../../test/helpers/openclaw-test-instance.ts";
import { runQaGatewayFixture } from "../../../test/helpers/qa-gateway-cleanup.ts";
import { createRequireRecord } from "../../../test/helpers/record.js";
import type { ConfigSnapshot } from "../api/types.ts";
import { modelCatalogEventInvalidation } from "../lib/model-catalog-cache.ts";
import { getControlUiContextHandle } from "../test-helpers/control-ui-e2e-context.ts";
import {
  waitForControlUiGatewayReady,
  waitForControlUiInitialRoster,
} from "../test-helpers/control-ui-e2e-readiness.ts";
import { takeControlUiViewportScreenshot } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { pickerValue } from "../test-helpers/select-picker-e2e.ts";
import { createCatalogAcquisitionDiagnostics } from "./catalog-acquisition.test-support.ts";
import { connectChatGateway } from "./chat-real-gateway.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const requireRecord = createRequireRecord("record", "expected-object-value");
const captureEnabled = process.env.OPENCLAW_CAPTURE_UI_PROOF === "1";
const models = (id: string) => [
  { id: "anchor", name: "Anchor" },
  { id, name: id },
];
let instance: OpenClawTestInstance;
let readback: GatewayClient;
let providerMode: "ready" | "failed" | "empty" = "ready";
let providerModel = "refresh-fixture:latest";
const providerTraffic: Array<{ path: string; status: number }> = [];
const acquisitionDiagnostics = createCatalogAcquisitionDiagnostics();
const suite = createControlUiE2eSuite({
  name: "Control UI catalog publication with a real Gateway",
  startServerBeforeBrowser: true,
  async startServer() {
    const provider = http.createServer((req, res) => {
      const status = providerMode === "failed" ? 503 : 200;
      providerTraffic.push({ path: req.url ?? "", status });
      if (req.url === "/api/tags") {
        acquisitionDiagnostics.acquired(status);
      }
      const body =
        status === 503
          ? { error: "private upstream error body" }
          : req.url === "/api/tags"
            ? { models: providerMode === "empty" ? [] : [{ name: providerModel }] }
            : {
                capabilities: ["completion", "tools"],
                model_info: { "llama.context_length": 8192 },
              };
      req.resume();
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    });
    const closeProvider = async () => {
      provider.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        provider.close((error) => (error ? reject(error) : resolve()));
      });
    };
    provider.listen(0, "127.0.0.1");
    await once(provider, "listening");
    const address = provider.address();
    if (!address || typeof address === "string") {
      throw new Error("Ollama fixture did not bind a TCP port");
    }
    try {
      instance = await createOpenClawTestInstance({
        name: "palette-catalog-publication",
        env: { OPENCLAW_TEST_MINIMAL_GATEWAY: undefined, VITEST: undefined, OLLAMA_API_KEY: "" },
        config: {
          gateway: { controlUi: { enabled: true } },
          cron: { enabled: false },
          agents: {
            ownership: "explicit",
            defaults: {
              model: "fixture/anchor",
              modelPolicy: { allow: ["fixture/*", "ollama/*"] },
            },
            entries: {
              main: { identity: { name: "Main fixture" } },
              reviewer: { identity: { name: "Reviewer fixture" } },
            },
          },
          models: {
            catalogRefresh: { enabled: false },
            providers: {
              fixture: {
                api: "openai-completions",
                apiKey: "synthetic-catalog-key",
                baseUrl: "http://127.0.0.1:9/v1",
                models: models("palette-retiring"),
              },
              ollama: { api: "ollama", baseUrl: `http://127.0.0.1:${address.port}`, models: [] },
            },
          },
          plugins: { allow: ["ollama"], entries: { ollama: { enabled: true } } },
        },
      });
      try {
        await instance.startGateway();
        readback = await acquireGatewayTestClient(
          {
            url: instance.url,
            token: instance.gatewayToken,
            env: instance.env,
            clientName: "cli",
            mode: "cli",
            scopes: ["operator.read"],
            deviceIdentity: null,
            deviceAuthScope: instance.url,
            sharedStateMode: "read-only",
            requestTimeoutMs: 30_000,
          },
          {
            timeoutMs: 10_000,
            timeoutMessage: "Catalog readback client did not connect",
            closeMessage: "Catalog readback client closed during connect",
          },
        );
        return {
          baseUrl: `http://127.0.0.1:${instance.port}/`,
          close: () =>
            runQaGatewayFixture(
              () => readback.stopAndWait(),
              () => instance.cleanup(),
              closeProvider,
            ),
        };
      } catch (error) {
        await instance.cleanup();
        throw error;
      }
    } catch (error) {
      return await runQaGatewayFixture(async (): Promise<never> => {
        throw error;
      }, closeProvider);
    }
  },
});

suite.define(() => {
  it("opens Settings pickers from publication and acquires only on Refresh or Retry", async () => {
    const frames: unknown[] = [];
    const requests: Array<{ id: string; params: Record<string, unknown> }> = [];
    const replies = new Map<string, Record<string, unknown>>();
    let catalogPublicationPending = false;
    const stages: unknown[] = [];
    const assets: Array<{ path: string; sha256: string }> = [];
    const acquisitions = () => providerTraffic.filter((entry) => entry.path === "/api/tags").length;
    const publish = async (agentId = "main") => {
      acquisitionDiagnostics.trigger("publication");
      acquisitionDiagnostics.request("readback", "readback", "models.list", true);
      try {
        const result = requireRecord(
          await readback.request("models.list", {
            agentId,
            view: "configured",
            refresh: true,
          }),
        );
        acquisitionDiagnostics.reply("readback", true, result);
        return result;
      } catch (error) {
        acquisitionDiagnostics.reply("readback", false);
        throw error;
      }
    };
    const handoff = await instance.cli(["dashboard", "--json"]);
    expect(handoff.code, handoff.stderr).toBe(0);
    const browserUrl = requireRecord(JSON.parse(handoff.stdout)).browserUrl;
    if (typeof browserUrl !== "string") {
      throw new Error("Dashboard did not return a browser handoff");
    }
    const url = new URL("/settings/model-providers", browserUrl);
    url.hash = new URL(browserUrl).hash;
    const collectAsset = async (response: Response) => {
      const asset = new URL(response.url());
      if (asset.origin === url.origin && /\/assets\/.*\.(?:js|css)$/u.test(asset.pathname)) {
        const body = await response.body();
        assets.push({
          path: asset.pathname,
          sha256: createHash("sha256").update(body).digest("hex"),
        });
      }
    };
    try {
      // The provider counter spans both owners; settle each before measuring page-owned requests.
      for (const agentId of ["main", "reviewer"]) {
        expect((await publish(agentId)).providerOutcomes).toContainEqual({
          provider: "ollama",
          status: "ready",
        });
      }
      await suite.withPage(
        { serviceWorkers: "block", locale: "en-US", viewport: { width: 1280, height: 900 } },
        async ({ page }) => {
          acquisitionDiagnostics.observe(page);
          page.on("response", collectAsset);
          page.on("websocket", (socket) => {
            // Reload can abandon an old socket's request without a reply.
            // Idle assertions track the current connection's request lifetime.
            requests.length = 0;
            replies.clear();
            catalogPublicationPending = false;
            socket.on("framesent", ({ payload }) => {
              const frame = requireRecord(JSON.parse(payload.toString()));
              if (
                frame.type === "req" &&
                frame.method === "models.list" &&
                typeof frame.id === "string"
              ) {
                catalogPublicationPending = false;
                requests.push({ id: frame.id, params: requireRecord(frame.params) });
                frames.push({ direction: "sent", frame });
              }
            });
            socket.on("framereceived", ({ payload }) => {
              const frame = requireRecord(JSON.parse(payload.toString()));
              if (
                frame.type === "event" &&
                typeof frame.event === "string" &&
                modelCatalogEventInvalidation(
                  { event: frame.event, payload: frame.payload },
                  { agentId: "main" },
                )
              ) {
                // Publication reloads are coalesced before their request starts.
                catalogPublicationPending = true;
              }
              if (
                frame.type === "res" &&
                typeof frame.id === "string" &&
                requests.some(({ id }) => id === frame.id)
              ) {
                replies.set(frame.id, frame);
                frames.push({ direction: "received", frame });
              }
            });
          });
          const initialAcquisitions = acquisitions();
          acquisitionDiagnostics.trigger("prefetch");
          await page.goto(url.href);
          await waitForControlUiGatewayReady(page);
          const settings = page.locator("openclaw-model-providers-page");
          const refreshButton = settings.locator(".model-providers__refresh-button");
          const catalogProgress = settings.locator(
            '.model-providers__catalog-progress[role="status"]',
          );
          const pickers = settings.locator(".model-providers__defaults openclaw-select-picker");
          const primary = pickers.first();
          const trigger = primary.locator(".picker-select__trigger");
          const capture = async (name: string) => {
            if (captureEnabled) {
              await fs.writeFile(
                path.join(suite.artifactDir, name),
                await takeControlUiViewportScreenshot(page, settings, [primary]),
              );
            }
          };
          await trigger.waitFor({ state: "visible" });
          await expect.poll(() => pickerValue(primary)).toBe("fixture/anchor");
          expect(acquisitions()).toBe(initialAcquisitions);
          stages.push({ stage: "initial", acquisitions: acquisitions() });

          const catalogRefresh = async (action: () => Promise<void>) => {
            // Publication can add passive reads; this action owns the explicit acquisition.
            const refreshRequests = () => requests.filter(({ params }) => params.refresh === true);
            const before = refreshRequests().length;
            await action();
            await expect.poll(() => refreshRequests().length).toBe(before + 1);
            const request = refreshRequests().at(-1)!;
            await expect.poll(() => replies.has(request.id)).toBe(true);
            expect(request.params).toEqual({
              view: "configured",
              agentId: "main",
              refresh: true,
            });
            expect(replies.get(request.id)?.ok).toBe(true);
            return requireRecord(replies.get(request.id)?.payload);
          };
          const catalogIdle = async () =>
            !catalogPublicationPending &&
            (await refreshButton.isEnabled()) &&
            (await catalogProgress.count()) === 0 &&
            requests.every(({ id }) => replies.has(id));
          const waitForCatalogIdle = async () => {
            await expect
              .poll(async () => {
                const requestCount = requests.length;
                if (!(await catalogIdle())) {
                  return false;
                }
                await page.evaluate(() => {
                  return new Promise(requestAnimationFrame);
                });
                return requests.length === requestCount && (await catalogIdle());
              })
              .toBe(true);
          };
          const open = async () => {
            await waitForCatalogIdle();
            acquisitionDiagnostics.trigger("picker-open");
            const requestsBeforeOpen = requests.length;
            const acquisitionsBeforeOpen = acquisitions();
            if ((await trigger.getAttribute("aria-expanded")) === "true") {
              await trigger.click();
            }
            await trigger.click();
            await primary.getByRole("listbox").waitFor({ state: "visible" });
            // A queued publication may overlap opening, but cannot acquire a provider.
            for (const { params } of requests.slice(requestsBeforeOpen)) {
              expect(params).toEqual({ view: "configured", agentId: "main" });
            }
            expect(acquisitions()).toBe(acquisitionsBeforeOpen);
          };
          const requestsBeforeFirstOpen = requests.length;
          await open();
          expect(requests).toHaveLength(requestsBeforeFirstOpen);
          await primary
            .locator('[role="option"][data-value="ollama/refresh-fixture:latest"]')
            .waitFor({ state: "visible" });
          expect(acquisitions()).toBe(initialAcquisitions);
          expect(await pickerValue(primary)).toBe("fixture/anchor");
          stages.push({ stage: "first-open", acquisitions: acquisitions() });
          await capture("settings-first-open.png");

          providerModel = "published-fixture:latest";
          const publicationStart = requests.length;
          expect((await publish()).providerOutcomes).toContainEqual({
            provider: "ollama",
            status: "ready",
          });
          expect(acquisitions()).toBe(initialAcquisitions + 1);
          await expect
            .poll(() =>
              requests
                .slice(publicationStart)
                .filter(({ params }) => params.refresh === undefined)
                .map(({ id }) => replies.get(id)?.payload),
            )
            .toContainEqual(
              expect.objectContaining({
                models: expect.arrayContaining([
                  expect.objectContaining({
                    provider: "ollama",
                    id: "published-fixture:latest",
                  }),
                ]),
              }),
            );
          await primary
            .locator('[role="option"][data-value="ollama/published-fixture:latest"]')
            .waitFor({ state: "visible" });
          expect(
            await primary
              .locator('[role="option"][data-value="ollama/refresh-fixture:latest"]')
              .count(),
          ).toBe(0);
          await open();
          expect(acquisitions()).toBe(initialAcquisitions + 1);
          expect(await pickerValue(primary)).toBe("fixture/anchor");
          stages.push({ stage: "published-reopen", acquisitions: acquisitions() });
          await capture("settings-published-reopen.png");

          await trigger.click();
          acquisitionDiagnostics.trigger("refresh");
          await catalogRefresh(() =>
            settings.getByRole("button", { name: "Refresh", exact: true }).click(),
          );
          expect(acquisitions()).toBe(initialAcquisitions + 2);
          await open();
          expect(acquisitions()).toBe(initialAcquisitions + 2);
          expect(await pickerValue(primary)).toBe("fixture/anchor");
          stages.push({ stage: "core-replacement-open", acquisitions: acquisitions() });

          // A new page starts its own request lifetime and keeps the published rows on failure.
          acquisitionDiagnostics.trigger("reconnect");
          // Chromium releases the old document's response bodies on navigation.
          await page.removeAllListeners("response", { behavior: "wait" });
          page.on("response", collectAsset);
          await page.reload();
          await waitForControlUiGatewayReady(page);
          await trigger.waitFor({ state: "visible" });
          await expect.poll(() => pickerValue(primary)).toBe("fixture/anchor");
          providerMode = "failed";
          acquisitionDiagnostics.trigger("refresh");
          const failed = await catalogRefresh(() =>
            settings.getByRole("button", { name: "Refresh", exact: true }).click(),
          );
          const providerStatus = settings.locator(
            '[data-provider-id="ollama"] .model-providers__head',
          );
          await expect.poll(() => providerStatus.textContent()).toContain("Models unavailable");
          const retry = settings
            .locator('.model-providers__catalog-progress[role="alert"]')
            .getByRole("button", { name: "Retry", exact: true });
          await retry.waitFor({ state: "visible" });
          expect(await settings.textContent()).not.toContain("Open Models to try again.");
          expect(acquisitions()).toBe(initialAcquisitions + 3);
          await open();
          await primary
            .locator('[role="option"][data-value="ollama/published-fixture:latest"]')
            .waitFor({ state: "visible" });
          expect(failed.refreshFailed).toBe(true);
          expect(failed.providerOutcomes).toContainEqual({
            provider: "ollama",
            status: "unavailable",
          });
          expect(await pickerValue(primary)).toBe("fixture/anchor");
          stages.push({ stage: "failed-refresh", acquisitions: acquisitions() });
          await providerStatus.scrollIntoViewIfNeeded();
          await capture("settings-refresh-failed.png");

          providerMode = "ready";
          providerModel = "recovered-fixture:latest";
          acquisitionDiagnostics.trigger("retry");
          await catalogRefresh(() => retry.click());
          await retry.waitFor({ state: "hidden" });
          await expect.poll(() => providerStatus.textContent()).not.toContain("Models unavailable");
          await open();
          await primary
            .locator('[role="option"][data-value="ollama/recovered-fixture:latest"]')
            .waitFor({ state: "visible" });
          expect(acquisitions()).toBe(initialAcquisitions + 4);
          expect(await pickerValue(primary)).toBe("fixture/anchor");
          stages.push({ stage: "retry", acquisitions: acquisitions() });
          await capture("settings-retry.png");
        },
        async ({ page }) => {
          await page.removeAllListeners("response", { behavior: "wait" });
        },
      );
    } catch (error) {
      console.error(
        "catalog-acquisition-failure",
        JSON.stringify(acquisitionDiagnostics.snapshot()),
      );
      throw error;
    } finally {
      providerMode = "ready";
      providerModel = "refresh-fixture:latest";
      await fs.writeFile(
        path.join(suite.artifactDir, "settings-acquisition.json"),
        JSON.stringify(
          {
            frames,
            stages,
            providerTraffic,
            assets,
          },
          null,
          2,
        ),
      );
    }
  }, 120_000);

  it("keeps automation editors and model search quiet and usable after acquisition failures", async () => {
    const outcomes: unknown[] = [];
    const refresh = async () => {
      const payload = requireRecord(
        await readback.request("models.list", {
          agentId: "main",
          view: "configured",
          refresh: true,
        }),
      );
      outcomes.push(payload);
      return payload;
    };
    const handoff = await instance.cli(["dashboard", "--json"]);
    expect(handoff.code, handoff.stderr).toBe(0);
    const browserUrl = requireRecord(JSON.parse(handoff.stdout)).browserUrl;
    if (typeof browserUrl !== "string") {
      throw new Error("Dashboard did not return a browser handoff");
    }
    try {
      await suite.withPage({ serviceWorkers: "block" }, async ({ page }) => {
        await page.goto(browserUrl);
        await waitForControlUiGatewayReady(page);
        providerMode = "ready";
        expect((await refresh()).providerOutcomes).toContainEqual({
          provider: "ollama",
          status: "ready",
        });
        await page.goto(new URL("/automations", browserUrl).href);
        await waitForControlUiGatewayReady(page);
        const automations = page.locator("openclaw-cron-page");
        await automations.waitFor({ state: "visible" });

        providerMode = "failed";
        const failed = await refresh();
        expect(failed.refreshFailed).toBe(true);
        expect(failed.providerOutcomes).toContainEqual({
          provider: "ollama",
          status: "unavailable",
        });
        expect(failed.models).toContainEqual(
          expect.objectContaining({ provider: "ollama", id: "refresh-fixture:latest" }),
        );
        expect(JSON.stringify(failed)).not.toContain("private upstream error body");
        // Without an automation, the page's empty state offers New automation.
        const create = automations.locator('[data-test-id="cron-new-task"]');
        const editorError = automations.locator('.callout[role="alert"]');
        const openEditorAndSelectRetainedModel = async () => {
          await create.click();
          const select = automations.locator("[data-chat-model-select]");
          await select.click();
          await automations.locator("[data-chat-model-search]").fill("refresh-fixture");
          const retainedModel = "ollama/refresh-fixture:latest";
          await automations.locator(`[data-chat-model-option="${retainedModel}"]`).click();
          await expect
            .poll(() => select.getAttribute("data-chat-select-value"))
            .toBe(retainedModel);
          expect(await editorError.count()).toBe(0);
        };
        await openEditorAndSelectRetainedModel();
        await automations
          .locator(".cron-editor-actions")
          .getByRole("button", { name: "Cancel", exact: true })
          .click();
        await automations.locator(".cron-overview-empty").waitFor({ state: "visible" });
        expect(await editorError.count()).toBe(0);
        await openEditorAndSelectRetainedModel();
        await page.keyboard.press("ControlOrMeta+K");
        const palette = page.locator(".cmd-palette");
        await palette.locator(".cmd-palette__input").fill("refresh-fixture");
        const model = palette.getByRole("option", {
          name: "refresh-fixture:latest ollama",
          exact: true,
        });
        await model.waitFor({ state: "visible" });
        expect(await model.count()).toBe(1);
        expect(await editorError.count()).toBe(0);
        const searchError = palette.locator(".cmd-palette__source-error");
        expect(await searchError.count()).toBe(0);
        if (captureEnabled) {
          await page.screenshot({ path: path.join(suite.artifactDir, "acquisition-failed.png") });
        }

        providerMode = "empty";
        expect((await refresh()).providerOutcomes).toContainEqual({
          provider: "ollama",
          status: "ready",
        });
        await model.waitFor({ state: "hidden" });
        await palette.locator(".cmd-palette__no-results").waitFor({ state: "visible" });
        expect(await editorError.count()).toBe(0);
        expect(await searchError.count()).toBe(0);
        if (captureEnabled) {
          await page.screenshot({ path: path.join(suite.artifactDir, "acquisition-empty.png") });
        }
        console.log(
          "catalog-refresh-consumer-proof",
          JSON.stringify({
            providerTraffic,
            outcomes,
            automationEditorWarning: false,
            paletteWarning: false,
            retainedModelCount: 1,
            successfulEmptyClearedModelAndWarnings: true,
          }),
        );
      });
    } finally {
      providerMode = "ready";
      await fs.writeFile(
        path.join(suite.artifactDir, "acquisition-outcomes.json"),
        JSON.stringify({ providerTraffic, outcomes }, null, 2),
      );
    }
  }, 120_000);

  it("refreshes open search after publication and retains results through a failed read", async (t) => {
    const handoff = await instance.cli(["dashboard", "--json"]);
    expect(handoff.code).toBe(0);
    const browserUrl = requireRecord(JSON.parse(handoff.stdout)).browserUrl;
    if (typeof browserUrl !== "string") {
      throw new Error("Dashboard did not return a browser handoff");
    }
    const publisher = await connectChatGateway(instance, t.signal);
    t.onTestFinished(() => publisher.stopAndWait());
    const frames: Array<{
      direction: "sent" | "received";
      frame: Record<string, unknown>;
      transportFailure?: boolean;
    }> = [];
    const commands: Array<Record<string, unknown>> = [];
    const catalogRequests = new Set<string>();
    const catalogParams: unknown[] = [];
    let rejectCatalogReplies = false;
    let rejectedCatalogReplies = 0;
    const redact = (text: string) =>
      text
        .replaceAll(instance.gatewayToken, "[synthetic token]")
        .replaceAll(instance.hookToken, "[synthetic token]")
        .replaceAll(instance.homeDir, "[fixture-home]");
    const publish = async (page: Page, id: string) => {
      const applicationHandle = await getControlUiContextHandle(page);
      try {
        const publication = await applicationHandle.evaluateHandle((application) => {
          const observed = { committed: false };
          const stop = application.gateway.subscribeEvents((event) => {
            if (event.event === "config.changed") {
              observed.committed = true;
            }
          });
          return { observed, stop };
        });
        try {
          const startedAt = Date.now();
          const { hash } = await publisher.request<ConfigSnapshot>("config.get", {});
          expect(typeof hash).toBe("string");
          await publisher.request("config.patch", {
            baseHash: hash,
            raw: JSON.stringify({ models: { providers: { fixture: { models: models(id) } } } }),
            replacePaths: ["models.providers.fixture.models"],
            response: "summary",
          });
          commands.push({ method: "config.patch", model: id, elapsedMs: Date.now() - startedAt });
          // Runtime rows can arrive before this accepted-config event retires them.
          await expect
            .poll(() => publication.evaluate(({ observed }) => observed.committed))
            .toBe(true);
        } finally {
          await publication.evaluate(({ stop }) => stop());
          await publication.dispose();
        }
      } finally {
        await applicationHandle.dispose();
      }
    };
    try {
      await suite.withPage(
        { serviceWorkers: "block", viewport: { width: 1280, height: 900 } },
        async ({ page }) => {
          await page.routeWebSocket(`ws://127.0.0.1:${instance.port}/**`, (socket) => {
            const server = socket.connectToServer();
            socket.onMessage((message) => {
              const frame = requireRecord(JSON.parse(message.toString()));
              if (frame.type === "req" && frame.method !== "connect") {
                frames.push({ direction: "sent", frame });
                if (frame.method === "models.list" && typeof frame.id === "string") {
                  catalogRequests.add(frame.id);
                  catalogParams.push(frame.params);
                }
              }
              server.send(message);
            });
            server.onMessage((message) => {
              const frame = requireRecord(JSON.parse(message.toString()));
              const catalogReply = typeof frame.id === "string" && catalogRequests.has(frame.id);
              if (
                catalogReply ||
                frame.event === "config.changed" ||
                frame.event === "chat.metadata.changed"
              ) {
                frames.push({
                  direction: "received",
                  frame,
                  transportFailure: catalogReply && rejectCatalogReplies,
                });
              }
              if (catalogReply && rejectCatalogReplies) {
                rejectedCatalogReplies += 1;
                socket.send(
                  JSON.stringify({
                    type: "res",
                    id: frame.id,
                    ok: false,
                    error: { code: "UNAVAILABLE", message: "Catalog transport unavailable" },
                  }),
                );
              } else {
                socket.send(message);
              }
            });
          });
          await page.goto(browserUrl);
          await waitForControlUiGatewayReady(page);
          // The handshake can precede the lazy shell and its shortcut listener.
          await waitForControlUiInitialRoster(page);
          await page.keyboard.press("ControlOrMeta+K");
          const input = page.locator(".cmd-palette__input");
          await input.fill("palette-");
          const retiring = page.getByRole("option", {
            name: "palette-retiring fixture",
            exact: true,
          });
          const published = page.getByRole("option", {
            name: "palette-published fixture",
            exact: true,
          });
          await retiring.waitFor({ state: "visible" });
          if (captureEnabled) {
            await page.screenshot({ path: path.join(suite.artifactDir, "initial.png") });
          }
          await publish(page, "palette-published");
          await expect.poll(() => published.count()).toBe(1);
          expect(await retiring.count()).toBe(0);
          if (captureEnabled) {
            await page.screenshot({ path: path.join(suite.artifactDir, "published.png") });
          }

          rejectCatalogReplies = true;
          // Refresh the same catalog owner; a config write retires its display facts.
          providerModel = "read-failure-fixture:latest";
          const refreshParams = { agentId: "main", view: "configured", refresh: true };
          const refreshed = requireRecord(await readback.request("models.list", refreshParams));
          commands.push({ method: "models.list", params: refreshParams, result: refreshed });
          expect(refreshed.providerOutcomes).toContainEqual({
            provider: "ollama",
            status: "ready",
          });
          expect(refreshed.models).toContainEqual(
            expect.objectContaining({ provider: "ollama", id: "read-failure-fixture:latest" }),
          );
          await expect.poll(() => rejectedCatalogReplies).toBeGreaterThan(0);
          const status = page
            .locator(".cmd-palette [role=status]")
            .filter({ hasText: "Couldn’t search models" });
          await status.waitFor({ state: "visible" });
          expect(await published.count()).toBe(1);
          if (captureEnabled) {
            await page.screenshot({ path: path.join(suite.artifactDir, "read-failure.png") });
          }
          rejectCatalogReplies = false;
          await publish(page, "palette-held");
          await input.fill("palette-held");
          const recovered = page.getByRole("option", { name: "palette-held fixture", exact: true });
          await recovered.waitFor({ state: "visible" });
          await status.waitFor({ state: "hidden" });
          await input.press("Enter");
          await expect.poll(() => new URL(page.url()).pathname).toBe("/settings/model-providers");
          // History changes before the new view commits; capture must not supply that wait.
          const settings = page.locator("openclaw-model-providers-page");
          await settings.waitFor({ state: "visible" });
          if (captureEnabled) {
            await page.screenshot({ path: path.join(suite.artifactDir, "recovered.png") });
          }
          await page.goBack();
          await settings.waitFor({ state: "hidden" });
          rejectCatalogReplies = true;
          const sidebar = page.locator("openclaw-app-sidebar");
          await sidebar.getByRole("button", { name: /Switch agent/ }).click();
          await sidebar.getByRole("menuitem", { name: "Reviewer fixture", exact: true }).click();
          await expect.poll(() => new URL(page.url()).pathname).toBe("/chat/reviewer");
          const requestsBeforeOpen = catalogParams.length;
          await page.keyboard.press("ControlOrMeta+K");
          await input.fill("palette");
          await status.waitFor({ state: "visible" });
          // The selected Chat can issue its session-scoped read on this connection too.
          expect(catalogParams.slice(requestsBeforeOpen)).toContainEqual({
            view: "configured",
            agentId: "reviewer",
          });
          expect(await recovered.count()).toBe(0);
          if (captureEnabled) {
            await page.screenshot({
              path: path.join(suite.artifactDir, "selected-agent-failure.png"),
            });
          }
          rejectCatalogReplies = false;
          await input.fill("palette-held");
          await recovered.waitFor({ state: "visible" });
          await status.waitFor({ state: "hidden" });
        },
      );
    } catch (error) {
      const gatewayLog = redact(instance.logs());
      const catalogFrames = frames.filter(
        ({ direction, frame }) => direction === "received" || frame.method === "models.list",
      );
      console.log(
        "catalog-publication-failure",
        redact(
          JSON.stringify({
            rejectCatalogReplies,
            commands: commands.map(({ method, model, elapsedMs }) => ({
              method,
              model,
              elapsedMs,
            })),
            gatewayLogLength: gatewayLog.length,
            gatewayLogTail: gatewayLog.slice(-48_000),
            frameCount: catalogFrames.length,
            frames: catalogFrames.slice(-100).map(({ direction, frame, transportFailure }) => ({
              direction,
              id: typeof frame.id === "string" ? frame.id.slice(0, 128) : undefined,
              method: typeof frame.method === "string" ? frame.method.slice(0, 128) : undefined,
              event: typeof frame.event === "string" ? frame.event.slice(0, 128) : undefined,
              ok: typeof frame.ok === "boolean" ? frame.ok : undefined,
              transportFailure,
            })),
          }),
        ),
      );
      throw error;
    } finally {
      await fs.writeFile(
        path.join(suite.artifactDir, "publication.json"),
        redact(JSON.stringify({ frames, commands }, null, 2)),
      );
      await fs.writeFile(path.join(suite.artifactDir, "gateway.log"), redact(instance.logs()));
    }
  }, 120_000);
});
import { createHash } from "node:crypto";
