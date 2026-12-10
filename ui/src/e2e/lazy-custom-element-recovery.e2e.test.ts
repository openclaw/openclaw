import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import { ConnectErrorDetailCodes } from "../../../packages/gateway-protocol/src/connect-error-details.js";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import {
  controlUiSessionUrl,
  defaultControlUiFeatureMethods,
  installMockGateway,
  pauseVirtualClock,
} from "../test-helpers/control-ui-e2e.ts";
import { openChatSidePanelType } from "./chat-side-panel.test-support.ts";
import {
  controlUiE2eBuiltModuleRequest,
  controlUiE2eRouteStylesheetRequest,
  failControlUiModuleForDocuments,
} from "./control-ui-built-module.test-support.ts";
import {
  createControlUiE2eSuite,
  holdModuleResponse,
} from "./control-ui-e2e-suite.test-support.ts";
import { installNativeWebChrome } from "./native-nav.test-support.ts";

// New session lives in the Sessions panel header; open the panel when it is closed.
async function openNewSession(page: Page) {
  const create = page.locator(".sidebar-session-toolbar .sidebar-new-session");
  if (!(await create.isVisible())) {
    await page.locator('[data-navigation-view="sessions"]').click();
  }
  await create.click();
}

const nativeTitlebarModule = "ui/src/components/macos-titlebar-controls.runtime-solid.tsx";
const viewport = { height: 900, width: 1280 };
const pageOptions = { locale: "en-US", serviceWorkers: "block", viewport } as const;
const button = (host: Page | Locator, name: string) =>
  host.getByRole("button", { name, exact: true });

const suite = createControlUiE2eSuite({
  name: "Control UI lazy custom-element recovery",
});

function observeDocuments(page: Page) {
  let count = 0;
  page.on("request", (request) => {
    if (request.resourceType() === "document") {
      count += 1;
    }
  });
  return () => count;
}

async function traceProbeFrames(page: Page, success: boolean) {
  await page.addInitScript((expectSuccess) => {
    const observed = window as Window & { completedProbeFrames?: number };
    const originalFetch = window.fetch;
    window.fetch = async (...args) => {
      const response = await originalFetch(...args);
      if (
        new Headers(args[1]?.headers).get("X-OpenClaw-Reachability-Probe") === "1" &&
        (expectSuccess ? response.ok : response.status === 503)
      ) {
        requestAnimationFrame(() => {
          observed.completedProbeFrames = (observed.completedProbeFrames ?? 0) + 1;
        });
      }
      return response;
    };
  }, success);
  return () =>
    page.evaluate(
      () => (window as Window & { completedProbeFrames?: number }).completedProbeFrames ?? 0,
    );
}

async function withHeldModule(
  page: Page,
  module: RegExp,
  run: (held: Awaited<ReturnType<typeof holdModuleResponse>>) => Promise<void>,
) {
  const held = await holdModuleResponse(page, module);
  try {
    await run(held);
  } finally {
    held.release();
  }
}

async function installChunkFailure(
  page: Page,
  modulePath: string,
  options: { manualProbe?: Promise<void>; automaticReload?: boolean } = {},
) {
  const failure = await failControlUiModuleForDocuments(
    page,
    controlUiE2eBuiltModuleRequest(modulePath),
  );
  let probeCount = 0;
  let recoveryProbeCount = 0;
  let documentAvailable = options.automaticReload === true;
  await page.route("**/*", async (route) => {
    if (route.request().headers()["x-openclaw-reachability-probe"] !== "1") {
      await route.fallback();
      return;
    }
    probeCount += 1;
    // Automatic recovery keeps probing while offline. Manual-retry cases own
    // an outage phase, not a single failed request.
    if (!documentAvailable) {
      await route.fulfill({ status: 503 });
      return;
    }
    recoveryProbeCount += 1;
    await options.manualProbe;
    await route.fallback();
  });
  return {
    chunkDocumentCount: failure.documentCount,
    probeCount: () => probeCount,
    recoveryProbeCount: () => recoveryProbeCount,
    restoreDocument: () => {
      documentAvailable = true;
    },
  };
}

async function expectRealChunkFailure(page: Page, label: string) {
  const error = page.locator(".lazy-view-error");
  await error.waitFor();
  const text = await error.textContent();
  expect(text).toContain(label);
  expect(text).toContain("Failed to fetch dynamically imported module");
  await button(error, "Retry").waitFor();
  await button(error, "Close").waitFor();
  return error;
}

async function retryThroughReload(
  page: Page,
  error: ReturnType<Page["locator"]>,
  failure: Awaited<ReturnType<typeof installChunkFailure>>,
  action = "Retry",
): Promise<void> {
  const reloaded = page.waitForEvent("domcontentloaded");
  await button(error, action).click();
  // Admit recovery only after the user action: restoring before click lets
  // the automatic probe navigate away before Playwright dispatches it.
  failure.restoreDocument();
  await reloaded;
}

const systemBusyness = {
  name: "System busyness",
  label: "System busyness",
  tag: "openclaw-debug-overlay-content",
  modulePath: "ui/src/pages/debug/debug-overlay-content.ts",
  dock: undefined,
  frame: (page: Page) => page.locator(".debug-overlay"),
  close: (page: Page) =>
    page.locator(".debug-overlay__header").getByRole("button", { name: "Close", exact: true }),
  open: async (page: Page) => {
    await page.locator(".sidebar-identity-card").click();
    await page.locator('.sidebar-identity-menu [data-value="command:debug-overlay"]').click();
  },
  ready: (page: Page) =>
    page
      .locator('openclaw-debug-overlay-content .debug-overlay__section[aria-busy="false"]')
      .first(),
};

const dockedCases = [
  ...(["right", "bottom"] as const).map((dock) => ({
    name: `Home ${dock}`,
    label: "Assistant sidebar",
    tag: "openclaw-assistant-panel-content",
    modulePath: "ui/src/components/assistant-panel-content-solid.tsx",
    dock,
    frame: (page: Page) => page.locator(".assistant-panel"),
    close: (page: Page) => button(page, "Close assistant sidebar"),
    open: async (page: Page) => {
      await page.locator(".sidebar-footer-bar__home").click();
    },
    ready: (page: Page) =>
      page.locator("openclaw-assistant-panel .agent-chat__composer-combobox textarea"),
  })),
  systemBusyness,
];

async function installDockedScenario(
  page: Page,
  dock?: "right" | "bottom",
  route: "chat" | "new" = "chat",
) {
  if (dock) {
    await page.addInitScript((side) => {
      const key = "openclaw.custodian.panel.v1";
      if (!localStorage.getItem(key)) {
        localStorage.setItem(
          key,
          JSON.stringify({ open: false, dock: side, height: 360, width: 520 }),
        );
      }
    }, dock);
  }
  const workKey = "agent:main:loading-proof";
  await installMockGateway(page, {
    sessionKey: workKey,
    sessions: [workKey, "agent:main:main"].map((key) => ({
      key,
      kind: "direct",
      label: key === workKey ? "Workspace" : "Home",
      updatedAt: 1,
    })),
    featureMethods: [...defaultControlUiFeatureMethods, "chat.history", "chat.send"],
    historyMessages: [{ role: "assistant", content: "The workspace is ready." }],
    methodResponses: {
      "diagnostics.lanes": {
        lanes: [],
        dynamic: null,
      },
    },
  });
  await page.goto(
    route === "new"
      ? `${suite.server.baseUrl}new`
      : controlUiSessionUrl(suite.server.baseUrl, workKey),
  );
  await waitForControlUiGatewayReady(page);
  const composer = page.locator(
    route === "new"
      ? ".new-session-page__message"
      : "openclaw-chat-page .agent-chat__composer-combobox textarea",
  );
  await composer.fill("Keep working");
  return composer;
}

suite.define(() => {
  it.each(["Files", "Where"] as const)(
    "recovers %s in place after a failed download",
    async (view) => {
      await suite.withPage(pageOptions, async ({ page }) => {
        const files = view === "Files";
        const composer = await installDockedScenario(page, undefined, files ? "chat" : "new");
        const documents = observeDocuments(page);
        const chunk = controlUiE2eBuiltModuleRequest(
          files
            ? "ui/src/pages/chat/chat-pane-files-panel.tsx"
            : "ui/src/pages/new-session/where-picker-content.tsx",
        );
        const failed = page.waitForEvent("requestfailed", (request) => chunk.test(request.url()));
        await page.route(chunk, (route) => route.abort("internetdisconnected"), { times: 1 });
        if (files) {
          await openChatSidePanelType(page, "Files");
        } else {
          await page.locator("#new-session-where-trigger").click();
        }
        await failed;
        await page
          .locator(files ? "openclaw-chat-files-panel" : ".new-session-page__environment-list")
          .waitFor();
        expect(await composer.inputValue()).toBe("Keep working");
        expect(documents()).toBe(0);
      });
    },
  );

  it("recovers the login gate after its chunk fails without loading it during admission", async () => {
    await suite.withPage(pageOptions, async ({ page }) => {
      const failure = await installChunkFailure(page, "ui/src/components/login-gate-solid.tsx");
      const gateway = await installMockGateway(page, { deferredMethods: ["connect"] });
      const rejectLogin = async () => {
        await gateway.waitForRequest("connect");
        await gateway.rejectDeferred("connect", {
          code: "INVALID_REQUEST",
          message: "token missing",
          details: { code: ConnectErrorDetailCodes.AUTH_TOKEN_MISSING },
        });
      };
      await page.goto(suite.server.baseUrl);
      await gateway.waitForRequest("connect");
      await page.locator(".gateway-connection-view").waitFor();
      expect(failure.chunkDocumentCount()).toBe(0);
      await rejectLogin();
      const error = page.locator(".lazy-view-error");
      await error.waitFor();
      expect(await error.textContent()).toContain("Failed to fetch dynamically imported module");
      expect(failure.chunkDocumentCount()).toBe(1);
      await expect.poll(failure.probeCount).toBeGreaterThanOrEqual(1);
      await retryThroughReload(page, error, failure, "Reload");
      await rejectLogin();
      await page.locator('.login-gate__failure[data-kind="auth-required"]').waitFor();
      expect(failure.chunkDocumentCount()).toBe(2);
      expect(await error.count()).toBe(0);
      const connectCount = (await gateway.getRequests("connect")).length;
      await gateway.deferNext("connect");
      await button(page, "Connect").click();
      await gateway.waitForRequest("connect", { after: connectCount });
      await gateway.resolveDeferred("connect");
      await waitForControlUiGatewayReady(page);
      expect(await page.locator("openclaw-login-gate").count()).toBe(0);
    });
  });

  it("reloads a focused document after its real hashed chunk fails", async () => {
    await suite.withPage(pageOptions, async ({ page }) => {
      const failure = await installChunkFailure(
        page,
        "ui/src/components/terminal/terminal-panel-registration.tsx",
      );
      await installMockGateway(page, {
        featureMethods: [...defaultControlUiFeatureMethods, "terminal.open"],
        terminalEnabled: true,
      });
      const documentRequests = observeDocuments(page);

      expect(
        (await page.goto(new URL("focus/terminal", suite.server.baseUrl).href))?.status(),
      ).toBe(200);
      const error = await expectRealChunkFailure(page, "terminal panel");
      const failedPathname = new URL(page.url()).pathname;
      expect(failure.chunkDocumentCount()).toBe(1);
      await expect.poll(failure.probeCount).toBeGreaterThanOrEqual(1);
      expect(documentRequests()).toBe(1);

      await retryThroughReload(page, error, failure);
      await page.locator("openclaw-terminal-panel .tp-header").waitFor();

      await expect.poll(failure.chunkDocumentCount).toBe(2);
      expect(new URL(page.url()).pathname).toBe(failedPathname);
      expect(documentRequests()).toBe(2);
    });
  });

  it.each(["new", "chat"] as const)(
    "keeps the outer System busyness frame nonmodal and transfers its current mode on %s",
    async (route) => {
      await suite.withPage(pageOptions, async ({ page }) => {
        await withHeldModule(
          page,
          controlUiE2eBuiltModuleRequest("ui/src/pages/debug/debug-overlay.tsx"),
          async (held) => {
            const composer = await installDockedScenario(page, undefined, route);
            expect(
              await page.evaluate(() => customElements.get("openclaw-debug-overlay") === undefined),
            ).toBe(true);
            expect(held.requests()).toBe(0);
            await systemBusyness.open(page);
            await held.request;
            const frame = page.locator(".debug-overlay");
            await frame.waitFor();
            expect(await page.locator("openclaw-modal-dialog").count()).toBe(0);
            await composer.fill("Still editable during the outer load");
            await button(frame, "Minimize system busyness").click();
            await expect
              .poll(() => frame.getAttribute("class"))
              .toContain("debug-overlay--minimized");
            await composer.press("Escape");
            expect(await frame.isVisible()).toBe(true);
            held.release();
            await page.locator("openclaw-debug-overlay .debug-overlay--minimized").waitFor();
            expect(await composer.inputValue()).toBe("Still editable during the outer load");
            await button(frame, "Expand system busyness").click();
            await systemBusyness.ready(page).waitFor();
            await button(frame, "Minimize system busyness").click();
            await button(frame, "Close").press("Escape");
            await frame.waitFor({ state: "hidden" });
            expect(await page.locator("openclaw-modal-dialog").count()).toBe(0);
          },
        );
      });
    },
  );

  it("keeps Home header controls aligned on a cold New session while its body loads", async () => {
    await suite.withPage(pageOptions, async ({ page }) => {
      // Home preloads Chat styles before importing its body. Delay that dependency
      // so a warm stylesheet cannot conceal missing eager frame styles.
      await withHeldModule(
        page,
        controlUiE2eRouteStylesheetRequest("chat", "new"),
        async (held) => {
          const composer = await installDockedScenario(page, "right", "new");
          await page.locator(".sidebar-footer-bar__home").click();
          await held.request;
          const header = page.locator(".assistant-panel-header");
          const headerBounds = await header.boundingBox();
          const titleBounds = await header.locator(".assistant-panel-title").boundingBox();
          expect(titleBounds).not.toBeNull();
          for (const control of await header.locator(".assistant-panel-actions button").all()) {
            const bounds = await control.boundingBox();
            expect(bounds!.x).toBeGreaterThanOrEqual(titleBounds!.x + titleBounds!.width);
            expect(bounds!.y).toBeGreaterThanOrEqual(headerBounds!.y);
            expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(
              headerBounds!.y + headerBounds!.height,
            );
          }
          await composer.fill("Keep working while Home loads");
          await button(page, "Close assistant sidebar").click();
          await page.locator(".assistant-panel").waitFor({ state: "hidden" });
          expect(await composer.inputValue()).toBe("Keep working while Home loads");
        },
      );
    });
  });

  it.each(dockedCases)(
    "loads $name in place and keeps dismissal authoritative",
    async (testCase) => {
      await suite.withPage(pageOptions, async ({ page }) => {
        await withHeldModule(
          page,
          controlUiE2eBuiltModuleRequest(testCase.modulePath),
          async (held) => {
            const composer = await installDockedScenario(page, testCase.dock);
            expect(held.requests()).toBe(0);
            await testCase.open(page);
            await held.request;
            const frame = testCase.frame(page);
            expect(await page.locator("openclaw-modal-dialog").count()).toBe(0);
            await frame.getByRole("status", { name: "Loading…", exact: true }).first().waitFor();
            expect(await frame.getAttribute("aria-label")).toBe(testCase.label);
            const loadingBounds = await frame.boundingBox();
            expect(loadingBounds).not.toBeNull();
            if (testCase.dock) {
              expect(loadingBounds?.[testCase.dock === "right" ? "width" : "height"]).toBe(
                testCase.dock === "right" ? 520 : 360,
              );
              await expect
                .poll(async () => {
                  const bounds = await composer.boundingBox();
                  if (!bounds || !loadingBounds) {
                    return false;
                  }
                  return testCase.dock === "right"
                    ? bounds.x + bounds.width <= loadingBounds.x + 1
                    : bounds.y + bounds.height <= loadingBounds.y + 1;
                })
                .toBe(true);
            }
            expect(await composer.inputValue()).toBe("Keep working");
            await composer.click({ position: { x: 8, y: 8 } });
            await composer.press("ControlOrMeta+a");
            await page.keyboard.type("Keep working while the panel loads");
            expect(await composer.inputValue()).toBe("Keep working while the panel loads");
            await testCase.close(page).click();
            await frame.waitFor({ state: "hidden" });

            held.release();
            await page.evaluate(
              (tag) => customElements.whenDefined(tag).then(() => undefined),
              testCase.tag,
            );
            expect(await frame.isVisible()).toBe(false);
            expect(await testCase.ready(page).isVisible()).toBe(false);
            await testCase.open(page);
            await testCase.ready(page).waitFor();
            await expect.poll(() => frame.boundingBox()).toEqual(loadingBounds);
            expect(await composer.inputValue()).toBe("Keep working while the panel loads");
            expect(await page.locator("openclaw-modal-dialog").count()).toBe(0);
          },
        );
      });
    },
  );

  it.each([
    { ...dockedCases[0]!, automaticReload: false, recovery: "manual Retry" },
    { ...systemBusyness, automaticReload: true, recovery: "automatic reload" },
  ])("recovers $name from its in-place stale-chunk error via $recovery", async (testCase) => {
    await suite.withPage(pageOptions, async ({ page }) => {
      const failure = await installChunkFailure(page, testCase.modulePath, {
        automaticReload: testCase.automaticReload,
      });
      const composer = await installDockedScenario(page, testCase.dock);
      const automaticReload = testCase.automaticReload
        ? page.waitForEvent("domcontentloaded")
        : undefined;
      await testCase.open(page);
      const frame = testCase.frame(page);
      const error = frame.locator(".lazy-view-error");
      if (automaticReload) {
        await automaticReload;
        await waitForControlUiGatewayReady(page);
      } else {
        await error.waitFor();
        expect(await page.locator("openclaw-modal-dialog").count()).toBe(0);
        expect(await error.textContent()).toContain(testCase.label);
        expect(await error.textContent()).toContain("Failed to fetch dynamically imported module");
        expect(await testCase.close(page).isVisible()).toBe(true);
        await composer.click({ position: { x: 8, y: 8 } });
        expect(await composer.inputValue()).toBe("Keep working");
        await expect.poll(failure.probeCount).toBeGreaterThanOrEqual(1);

        await retryThroughReload(page, error, failure);
      }
      await testCase.ready(page).waitFor();
      expect(failure.chunkDocumentCount()).toBe(2);
      expect(await page.locator(".lazy-view-error, openclaw-modal-dialog").count()).toBe(0);
      expect(await composer.inputValue()).toBe("Keep working");
      if (!testCase.dock) {
        await page.reload();
        await waitForControlUiGatewayReady(page);
        expect(await frame.isVisible()).toBe(false);
        expect(await composer.inputValue()).toBe("Keep working");
      }
    });
  });

  it("keeps native titlebar state and actions current while its chunk is loading", async () => {
    await suite.withPage(pageOptions, async ({ page }) => {
      await installNativeWebChrome(page);
      await installMockGateway(page, {
        featureMethods: ["chat.metadata", "chat.startup", "sessions.create"],
      });
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await withHeldModule(
        page,
        controlUiE2eBuiltModuleRequest(nativeTitlebarModule),
        async (held) => {
          const response = await page.goto(suite.server.baseUrl, { waitUntil: "domcontentloaded" });
          expect(response?.status()).toBe(200);
          await page.locator(".sidebar-rail").waitFor({ state: "attached" });
          await held.request;
          const element = page.locator("openclaw-macos-titlebar-controls");
          expect(await element.count()).toBe(0);
          expect(
            await page.evaluate(
              () => customElements.get("openclaw-macos-titlebar-controls") === undefined,
            ),
          ).toBe(true);
          await page.evaluate(() => {
            window.dispatchEvent(
              new CustomEvent("openclaw:native-history-state", {
                detail: { canGoBack: true, canGoForward: false },
              }),
            );
            window.dispatchEvent(new CustomEvent("openclaw:native-toggle-sidebar"));
          });
          await expect
            .poll(() => page.locator(".shell").getAttribute("class"))
            .toContain("shell--nav-collapsed");

          held.release();
          const toolbar = page.locator(".macos-titlebar-controls");
          await toolbar.waitFor({ state: "visible" });
          await expect
            .poll(() => toolbar.getByRole("button", { name: "Back" }).isDisabled())
            .toBe(false);
          await expect
            .poll(() => toolbar.getByRole("button", { name: "Forward" }).isDisabled())
            .toBe(true);
          await openNewSession(page);
          await expect.poll(() => new URL(page.url()).pathname).toBe("/new");
          await page.locator(".new-session-page__message").waitFor({ state: "visible" });
          expect(held.requests()).toBe(1);
          expect(errors).toEqual([]);
        },
      );
    });
  });

  it("recovers the native titlebar visibly after its chunk fails", async () => {
    await suite.withPage(pageOptions, async ({ page }) => {
      await page.clock.install();
      const completedProbeFrames = await traceProbeFrames(page, false);
      await installNativeWebChrome(page);
      const failure = await installChunkFailure(page, nativeTitlebarModule);
      await installMockGateway(page, {
        featureMethods: ["chat.metadata", "chat.startup", "sessions.create"],
      });
      const documentRequests = observeDocuments(page);
      const response = await page.goto(suite.server.baseUrl, {
        waitUntil: "domcontentloaded",
      });
      expect(response?.status()).toBe(200);
      await page.locator(".sidebar-rail").waitFor({ state: "attached" });
      const error = await expectRealChunkFailure(page, "openclaw-macos-titlebar-controls");
      await expect.poll(failure.probeCount).toBeGreaterThanOrEqual(1);
      expect(failure.chunkDocumentCount()).toBe(1);
      await expect.poll(completedProbeFrames).toBeGreaterThanOrEqual(1);
      await pauseVirtualClock(page);
      const failedProbes = await completedProbeFrames();
      // Cross the recovery owner's maximum backoff so another real document probe
      // fails while the error and its dismissal action remain available.
      await page.clock.runFor(15_001);
      await expect
        .poll(async () => {
          await page.clock.runFor(17);
          return completedProbeFrames();
        })
        .toBeGreaterThan(failedProbes);
      expect(documentRequests()).toBe(1);
      await button(error, "Close").waitFor();

      await page.clock.resume();
      await retryThroughReload(page, error, failure);
      const toolbar = page.locator(".macos-titlebar-controls");
      await toolbar.waitFor({ state: "visible" });
      await toolbar.getByRole("button", { name: "Collapse sidebar" }).click();
      await openNewSession(page);
      await expect.poll(() => new URL(page.url()).pathname).toBe("/new");
      await page.locator(".new-session-page__message").waitFor({ state: "visible" });
      expect(await error.count()).toBe(0);
      expect(failure.chunkDocumentCount()).toBe(2);
      expect(documentRequests()).toBe(2);
    });
  });
});
