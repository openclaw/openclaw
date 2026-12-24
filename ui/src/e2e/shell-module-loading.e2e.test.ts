import { Buffer } from "node:buffer";
import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import { ConnectErrorDetailCodes } from "../../../packages/gateway-protocol/src/connect-error-details.js";
import { createDeferredCore } from "../../../src/shared/deferred.ts";
import {
  controlUiSessionUrl,
  installMockGateway,
  startControlUiE2eServer,
  waitForControlUiRoute,
} from "../test-helpers/control-ui-e2e.ts";
import {
  compactCronJobFixture,
  createCronJob,
  cronJobsListResponse,
  cronListResponseFixture,
} from "../test-helpers/cron.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
  holdModuleResponse,
} from "./control-ui-e2e-suite.test-support.ts";
import { cronSidebarFeatureMethods } from "./cron-fixtures.test-support.ts";
import { waitForCommittedNewSessionDraft } from "./new-session-page.test-support.ts";
import { waitForCommittedComposerDraft } from "./settle.test-support.ts";
import { captureSidebarUiProof } from "./sidebar-customization.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI shell module loading",
  startServer: () => startControlUiE2eServer(undefined, { source: true }),
  startServerBeforeBrowser: true,
});
const draftStore = /\/lib\/chat\/composer-draft-store\.runtime\.ts(?:\?.*)?$/u;
const shellModule = /\/src\/app\/app-host\.tsx(?:\?.*)?$/u;

function trackDocuments(page: Page) {
  let count = 0;
  page.on("request", (request) => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
      count += 1;
    }
  });
  return () => count;
}

function visibleHitTarget(element: Locator) {
  return element.evaluate((node) => {
    const box = node.getBoundingClientRect();
    return (
      box.top >= 0 &&
      box.bottom <= innerHeight &&
      node.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
    );
  });
}

suite.define(() => {
  it("aligns the Automations loading rows with the navigation items they replace", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 800 }, colorScheme: "dark" },
      async ({ page }) => {
        const job = createCronJob("digest", "Weekly digest");
        const list = cronJobsListResponse([job]);
        const match = { compact: true };
        const gateway = await installMockGateway(page, {
          featureMethods: cronSidebarFeatureMethods,
          heldRequests: [{ method: "cron.list", match }],
          methodResponses: { "cron.list": cronListResponseFixture(list) },
        });
        const sidebar = page.locator("openclaw-app-sidebar:visible");
        const anchors = (items: Locator) =>
          items.evaluateAll((nodes) =>
            nodes.map((node) => {
              const box = node.getBoundingClientRect();
              return { x: box.left, y: box.top + box.height / 2 };
            }),
          );
        await page.goto(suite.server.baseUrl + "new");
        await sidebar.getByRole("link", { name: "Automations", exact: true }).click();
        const lines = sidebar.locator('.sidebar-view-loading[aria-busy="true"] .skeleton-line');
        await lines.first().waitFor({ timeout: 10000 });
        const loading = (await anchors(lines)).slice(0, 2);
        await captureSidebarUiProof(suite, page, "automations-loading.png");
        await gateway.resolveDeferred(
          "cron.list",
          { ...list, jobs: [compactCronJobFixture(job)] },
          { match },
        );
        const actions = sidebar.locator(".sidebar-automations > .nav-item .nav-item__icon");
        await actions.nth(1).waitFor();
        expect(loading).toEqual(await anchors(actions));
      },
    );
  });
  it("insets pairing fallback content and recovers the real lazy dialog", async () => {
    await suite.withPage(
      { ...createControlUiE2eContextOptions(), viewport: { width: 390, height: 360 } },
      async ({ page }) => {
        const failure = createDeferredCore();
        let fail = true;
        await page.route("**/src/pages/devices/view-pairing.tsx*", async (route) => {
          await failure.promise;
          await (fail ? route.abort() : route.fallback());
        });
        const gateway = await installMockGateway(page, {
          operatorScopes: ["operator.admin"],
          methodResponses: {
            "device.pair.list": { paired: [], pending: [] },
            "node.list": { nodes: [] },
          },
        });
        try {
          await page.goto(suite.server.baseUrl + "settings/devices");
          await page.getByRole("button", { name: "Connect a device", exact: true }).click();
          const dialog = page.getByRole("dialog", { name: "Connect a device" });
          await dialog.locator('[aria-busy="true"]').waitFor();
          for (const failed of [false, true]) {
            if (failed) {
              failure.resolve();
              await dialog.getByRole("button", { name: "Retry", exact: true }).waitFor();
            }
            const insets = await dialog.evaluate((element) => {
              const box = element.getBoundingClientRect();
              const title = element.querySelector("h2")!.getBoundingClientRect();
              const actions = [...element.querySelectorAll("button")].map((button) =>
                button.getBoundingClientRect(),
              );
              return {
                left: title.left - box.left,
                right: box.right - Math.max(...actions.map((r) => r.right)),
                bottom: box.bottom - Math.max(...actions.map((r) => r.bottom)),
              };
            });
            expect.soft(insets.left).toBeGreaterThanOrEqual(16);
            expect.soft(insets.right).toBeGreaterThanOrEqual(16);
            expect.soft(insets.bottom).toBeGreaterThanOrEqual(16);
          }
          fail = false;
          await dialog.getByRole("button", { name: "Retry", exact: true }).click();
          await dialog.getByRole("button", { name: "Create setup code", exact: true }).waitFor();
          expect(await gateway.getRequests("device.pair.setupCode")).toHaveLength(0);
          await dialog.getByRole("button", { name: "Dismiss", exact: true }).click();
          await dialog.waitFor({ state: "hidden" });
        } finally {
          failure.resolve();
        }
      },
    );
  });

  it("keeps the connecting presentation until the shell module can commit", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const held = await holdModuleResponse(page, shellModule);
      const gateway = await installMockGateway(page, { awaitInitialRoster: false });
      try {
        await page.goto(`${suite.server.baseUrl}new`);
        await held.request;
        await gateway.waitForRequest("connect");
        await page.waitForFunction(
          () => window.openclawControlUi?.snapshot().gatewayPhase === "connected",
        );
        await page.locator(".connect-splash").waitFor();
        expect(await page.locator("openclaw-app-shell").count()).toBe(0);
        expect(await page.evaluate(() => window.openclawControlUi?.snapshot().ready)).toBe(false);

        held.release();
        await waitForControlUiRoute(page, { routeId: "new-session" });
        expect(await page.locator("openclaw-app-shell").count()).toBe(1);
        expect(await page.locator(".connect-splash").count()).toBe(0);
        expect(held.requests()).toBe(1);
      } finally {
        held.release();
      }
    });
  });

  it("opens an empty chat without the draft store and shows saved text while it loads on reload", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const sessionKey = "agent:main:draft-startup";
      const initial = await holdModuleResponse(page, draftStore);
      initial.release();
      const scenario = {
        sessionKey,
        sessions: [{ key: sessionKey, kind: "direct" as const, sessionId: "draft-startup" }],
        historyMessages: [{ role: "assistant", content: "The itinerary is ready.", timestamp: 1 }],
      };
      await installMockGateway(page, scenario);
      const url = controlUiSessionUrl(suite.server.baseUrl, sessionKey);
      await page.goto(url);
      await waitForControlUiRoute(page, { routeId: "chat" });
      const composer = page.locator(".agent-chat__composer-combobox textarea");
      await composer.waitFor();
      expect(initial.requests()).toBe(0);

      const draft = "Please check the revised itinerary.";
      const scopeKey = `chat:v3:${sessionKey}\u0000agent:main`;
      const file = "itinerary.txt";
      await composer.fill(draft);
      await page.locator(".agent-chat__file-input").setInputFiles({
        name: file,
        mimeType: "text/plain",
        buffer: Buffer.from("Morning walk"),
      });
      await waitForCommittedComposerDraft(page, scopeKey, draft, [file]);
      const held = await holdModuleResponse(page, draftStore);
      try {
        await page.reload({ waitUntil: "commit" });
        await held.request;
        await composer.waitFor();
        expect(await composer.inputValue()).toBe(draft);
        await composer.fill(draft + " Thanks!");
      } finally {
        held.release();
      }
      await waitForCommittedComposerDraft(page, scopeKey, draft + " Thanks!", [file]);

      const fresh = await page.context().newPage();
      await installMockGateway(fresh, scenario);
      const pending = await holdModuleResponse(fresh, draftStore);
      const restored = fresh.locator(".agent-chat__composer-combobox textarea");
      try {
        await fresh.goto(url, { waitUntil: "commit" });
        await pending.request;
        await fresh.getByText("The itinerary is ready.", { exact: true }).waitFor();
        expect(await restored.inputValue()).toBe(draft + " Thanks!");
        await restored.fill(draft);
        expect(await restored.inputValue()).toBe(draft);
      } finally {
        pending.release();
      }
      await waitForCommittedComposerDraft(fresh, scopeKey, draft, [file]);
    });
  });

  it("opens Chat when the browser cannot decode the initial draft result", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      await installMockGateway(page, { awaitInitialRoster: false });
      await page.addInitScript(() => {
        // oxlint-disable-next-line typescript/unbound-method -- call below preserves the native store receiver.
        const get = IDBObjectStore.prototype.get;
        IDBObjectStore.prototype.get = function (key) {
          const request = get.call(this, key);
          if (
            this.name === "composerDrafts" &&
            typeof key === "string" &&
            key.includes("chat:v3:")
          ) {
            Object.defineProperty(request, "result", {
              get() {
                performance.mark("unreadable-draft");
                throw new DOMException("Unreadable draft", "DataCloneError");
              },
            });
          }
          return request;
        };
      });
      await page.goto(suite.server.baseUrl + "chat/main", { waitUntil: "commit" });
      await page.waitForFunction(() => performance.getEntriesByName("unreadable-draft").length > 0);
      const composer = page.locator(".agent-chat__composer-combobox textarea");
      await composer.waitFor({ timeout: 10000 });
      expect(await composer.isEditable()).toBe(true);
    });
  });

  it("retries a failed store download and saves the text without another edit or warning", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      await installMockGateway(page);
      await page.goto(suite.server.baseUrl + "new");
      await page.route(draftStore, (route) => route.abort("failed"), { times: 1 });
      const composer = page.locator(".new-session-page__message");
      const draft = "Check the route after lunch.";
      await composer.fill(draft);
      await waitForCommittedNewSessionDraft(page, draft, 0);
      expect(await composer.inputValue()).toBe(draft);
      expect(await page.getByText(/Couldn’t save the previous draft/).count()).toBe(0);
    });
  });

  it("keeps the text and warns when the first New Session draft cannot load storage", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      await installMockGateway(page);
      await page.goto(suite.server.baseUrl + "new");
      await page.route(draftStore, (route) => route.abort("failed"));
      const composer = page.locator(".new-session-page__message");
      await composer.fill("Please check this route.");
      await page
        .getByText(/Couldn’t save the previous draft/)
        .first()
        .waitFor();
      expect(await composer.inputValue()).toBe("Please check this route.");
    });
  });

  it("opens the accepted chat when draft cleanup cannot download the store", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const sessionKey = "agent:main:itinerary";
      const key = "agent:main:weather";
      const gateway = await installMockGateway(page, {
        sessionKey,
        sessions: [{ key: sessionKey, kind: "direct", sessionId: "itinerary" }],
        methodResponses: { "sessions.create": { key, runId: "weather", runStarted: true } },
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      await page.locator(".agent-chat__composer-combobox textarea").fill("Visit the market");
      await waitForCommittedComposerDraft(
        page,
        `chat:v3:${sessionKey}\u0000agent:main`,
        "Visit the market",
        0,
      );
      const download = page.waitForRequest(draftStore);
      await page.route(draftStore, (route) => route.abort("failed"));
      await page.goto(suite.server.baseUrl + "new");
      await download;
      const composer = page.locator(".new-session-page__message");
      await composer.fill("Check the weather");
      await composer.press("Enter");
      await waitForControlUiRoute(page, { routeId: "chat", pathname: "/chat/main/weather" });
      expect(await gateway.getRequests("sessions.create")).toHaveLength(1);
      expect(
        await page
          .getByText(
            /Failed to fetch dynamically imported module|Couldn’t access your saved messages/,
          )
          .count(),
      ).toBe(0);
    });
  });

  it("recovers a failed source shell import once and restores the same conversation draft", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const gateway = await installMockGateway(page, { awaitInitialRoster: false });
      const documents = trackDocuments(page);
      const target = `${suite.server.baseUrl}chat/main`;
      await page.goto(target);
      const composer = page.locator(".agent-chat__composer-combobox textarea");
      const draft = "Keep this unsent draft through shell recovery.";
      await composer.fill(draft);

      const reachable = createDeferredCore();
      let probes = 0;
      await page.route("**/index.html", async (route) => {
        if (route.request().headers()["x-openclaw-reachability-probe"] !== "1") {
          await route.fallback();
          return;
        }
        probes += 1;
        await reachable.promise;
        await route.fallback();
      });
      await page.route(shellModule, (route) => route.abort("internetdisconnected"), { times: 1 });
      try {
        await page.reload();
        await page.locator(".lazy-view-error--stale").waitFor();
        await expect.poll(() => probes).toBe(1);
        expect(documents()).toBe(2);
        reachable.resolve();
        await expect.poll(() => composer.inputValue()).toBe(draft);
        await waitForControlUiRoute(page, { routeId: "chat" });
        expect(documents()).toBe(3);
        expect(page.url()).toBe(target);
        expect(await page.locator(".lazy-view-error").count()).toBe(0);
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
      } finally {
        reachable.resolve();
      }
    });
  });

  it("keeps early typed input accessible when a failed shell cannot safely reload", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const gateway = await installMockGateway(page, { awaitInitialRoster: false });
      const documents = trackDocuments(page);
      const failShell = createDeferredCore();
      await page.route(shellModule, async (route) => {
        if (documents() === 1) {
          await failShell.promise;
          await route.abort("internetdisconnected");
        } else {
          await route.fallback();
        }
      });
      try {
        await page.goto(`${suite.server.baseUrl}chat/main`, { waitUntil: "domcontentloaded" });
        const boot = page.locator("#openclaw-boot-composer");
        const draft = "Keep my early input until I can recover it.";
        await boot.fill(draft);
        await boot.press("Enter");
        failShell.resolve();
        const error = page.locator(".lazy-view-error--stale");
        await error.waitFor();
        expect(await boot.isVisible()).toBe(true);
        expect(await boot.inputValue()).toBe(draft);
        expect(await boot.getAttribute("data-submit-queued")).toBe("");
        expect(await error.textContent()).toContain("Copy the draft below");
        const dragCalls = await page.evaluateHandle(() => {
          const calls: unknown[] = [];
          Object.assign(window, {
            webkit: {
              messageHandlers: {
                openclawWindowDrag: {
                  postMessage: (message: unknown) => {
                    calls.push(message);
                  },
                },
              },
            },
          });
          return calls;
        });
        await page.locator(".loading-skeleton__header").click();
        expect(await dragCalls.evaluate((calls) => calls.splice(0))).toEqual([
          { type: "window-drag" },
        ]);
        await error.locator("summary").click();
        await error.locator(".lazy-view-error__subtitle").click();
        expect(await dragCalls.jsonValue()).toEqual([]);
        await dragCalls.dispose();
        await page.setViewportSize({ width: 400, height: 360 });
        await expect.poll(() => visibleHitTarget(boot)).toBe(true);
        await boot.click();
        await expect.poll(() => visibleHitTarget(boot)).toBe(true);
        const recovery = error.getByRole("button", { name: "Reload", exact: true });
        await page.locator(".loading-skeleton__content").hover();
        await page.mouse.wheel(0, 500);
        await expect.poll(() => visibleHitTarget(recovery)).toBe(true);
        expect(await visibleHitTarget(boot)).toBe(true);
        await recovery.click();
        await error.waitFor();
        expect(documents()).toBe(1);
        expect(await boot.inputValue()).toBe(draft);
        await expect
          .poll(() => boot.evaluate((node) => document.activeElement === node))
          .toBe(true);
        await boot.fill("");
        await error.getByRole("button", { name: "Reload", exact: true }).click();
        await waitForControlUiRoute(page, { routeId: "chat" });
        expect(documents()).toBe(2);
        expect(await page.locator("#openclaw-boot-composer").count()).toBe(0);
        expect(await page.locator(".agent-chat__composer-combobox textarea").inputValue()).toBe("");
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
      } finally {
        failShell.resolve();
      }
    });
  });

  it("leaves a shell evaluation error on its ordinary manual recovery surface", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const documents = trackDocuments(page);
      let probes = 0;
      page.on("request", (request) => {
        if (request.headers()["x-openclaw-reachability-probe"] === "1") {
          probes += 1;
        }
      });
      await page.route(shellModule, (route) =>
        route.fulfill({
          contentType: "application/javascript",
          body: 'throw new Error("Shell initialization failed");',
        }),
      );
      await installMockGateway(page, { awaitInitialRoster: false });
      await page.goto(`${suite.server.baseUrl}chat/main`);
      const error = page.locator(".lazy-view-error");
      await error.getByText("Couldn’t load this panel.", { exact: true }).waitFor();
      expect(await error.getByRole("button", { name: "Retry", exact: true }).isVisible()).toBe(
        true,
      );
      expect(await error.locator(".lazy-view-error__detail").textContent()).toContain(
        "Shell initialization failed",
      );
      expect(documents()).toBe(1);
      expect(probes).toBe(0);
    });
  });

  it.each([false, true])(
    "dismisses a failed sidebar import without losing chat or bypassing unsaved work (dirty config: %s)",
    async (dirtyConfig) => {
      await suite.withPage(
        { ...createControlUiE2eContextOptions(), viewport: { width: 1440, height: 900 } },
        async ({ page }) => {
          const sidebarModule = "**/src/pages/chat/components/chat-sidebar-region.runtime.tsx*";
          let failedImports = 0;
          const documents = trackDocuments(page);
          await page.route(sidebarModule, async (route) => {
            failedImports += 1;
            await route.fulfill({
              contentType: "application/javascript",
              body: 'throw new SyntaxError("Synthetic sidebar module export failure");',
            });
          });
          const gateway = await installMockGateway(page, {
            historyMessages: [
              { role: "assistant", content: "The conversation remains available." },
              { role: "assistant", content: "[Recovery file](notes.txt)" },
            ],
            methodResponses: {
              "sessions.files.get": {
                sessionKey: "agent:main:main",
                root: "/workspace",
                file: {
                  path: "notes.txt",
                  name: "notes.txt",
                  kind: "read",
                  previewKind: "text",
                  contentEncoding: "utf8",
                  content: "The file remains available after recovery.",
                  missing: false,
                },
              },
            },
          });
          if (dirtyConfig) {
            await page.goto(suite.server.baseUrl + "settings/advanced");
            await page.getByRole("button", { name: "Raw", exact: true }).click();
            await page
              .locator(".config-raw-field textarea")
              .fill('{ logging: { level: "debug" } }');
            await page.evaluate(() =>
              window.openclawControlUi?.navigate("chat", { pathname: "/chat/main" }),
            );
          } else {
            await page.goto(suite.server.baseUrl + "chat/main");
          }
          const composer = page.locator(".agent-chat__composer-combobox textarea");
          const draft = "Keep this draft while the panel is unavailable.";
          const conversation = page.getByText("The conversation remains available.", {
            exact: true,
          });
          await composer.fill(draft);
          await page.locator('a.markdown-file-link[data-file-path="notes.txt"]').click();
          const failure = page.locator(".sidebar-region__right-runtime .lazy-view-error");
          await failure.getByText("Couldn’t load this panel.", { exact: true }).waitFor();
          expect(failedImports).toBe(1);
          const close = page.getByRole("button", { name: "Close Files", exact: true });
          expect(await close.count()).toBe(1);
          if (dirtyConfig) {
            await failure.getByRole("button", { name: "Retry", exact: true }).click();
            await page
              .getByText("Finish saving or discard pending config changes before reloading.", {
                exact: true,
              })
              .waitFor();
            expect(documents()).toBe(1);
          }
          await close.click();
          await expect.poll(() => failure.count()).toBe(0);
          expect(await composer.inputValue()).toBe(draft);
          expect(await conversation.isVisible()).toBe(true);
          expect(documents()).toBe(1);
          expect(await gateway.getRequests("chat.send")).toHaveLength(0);
          if (!dirtyConfig) {
            await page.locator('a.markdown-file-link[data-file-path="notes.txt"]').click();
            await failure.waitFor();
            await page.unroute(sidebarModule);
            await failure.getByRole("button", { name: "Retry", exact: true }).click();
            await page.locator('.sidebar-region [data-panel-slot="workspace"]').waitFor();
            expect(documents()).toBe(2);
            expect(await composer.inputValue()).toBe(draft);
            await page.getByRole("button", { name: "Close Files", exact: true }).click();
            expect(await page.locator(".sidebar-region--open").count()).toBe(0);
          }
        },
      );
    },
  );

  it.each(["login", "focus"] as const)(
    "keeps %s outside the shell after admission",
    async (mode) => {
      await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
        const shellRequests: string[] = [];
        page.on("request", (request) => {
          if (shellModule.test(request.url())) {
            shellRequests.push(request.url());
          }
        });
        const gateway = await installMockGateway(page, {
          awaitInitialRoster: false,
          terminalEnabled: false,
          ...(mode === "login" ? { deferredMethods: ["connect"] } : {}),
        });
        await page.goto(`${suite.server.baseUrl}${mode === "focus" ? "focus/terminal" : "new"}`);
        await gateway.waitForRequest("connect");
        if (mode === "login") {
          await page.locator("openclaw-app-shell").waitFor();
          expect(shellRequests).toHaveLength(1);
          await gateway.rejectDeferred("connect", {
            code: "INVALID_REQUEST",
            message: "token missing",
            details: { code: ConnectErrorDetailCodes.AUTH_TOKEN_MISSING },
          });
          await page.locator('.login-gate__failure[data-kind="auth-required"]').waitFor();
        } else {
          await page.locator(".terminal-view-unavailable").waitFor();
        }
        expect(await page.locator("openclaw-app-shell").count()).toBe(0);
        expect(shellRequests).toHaveLength(mode === "login" ? 1 : 0);
      });
    },
  );
});
