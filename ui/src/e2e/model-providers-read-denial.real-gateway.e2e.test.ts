import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Page } from "playwright";
import type { ViteDevServer } from "vite";
import { expect, it } from "vitest";
import type { GatewayServer } from "../../../src/gateway/server-public.ts";
import { setDisplayName } from "../../../src/state/user-profile-writes.worker.ts";
import { ensureProfileForEmail } from "../../../src/state/user-profiles.ts";
import { createOpenClawTestState } from "../../../src/test-utils/openclaw-test-state.ts";
import { getFreePort } from "../../../src/test-utils/ports.ts";
import { runQaGatewayFixture } from "../../../test/helpers/qa-gateway-cleanup.ts";
import { evaluateControlUiContext } from "../test-helpers/control-ui-e2e-context.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { observeLayoutShifts } from "../test-helpers/control-ui-layout-shift.ts";
import {
  armControlUiRendererReadinessNavigation,
  CONTROL_UI_RENDERER_READY_BUDGET_MS,
  installControlUiRendererReadinessProbe,
  readControlUiRendererReadiness,
  type ControlUiRendererReadinessSample,
} from "../test-helpers/control-ui-renderer-readiness.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { deviceGatewayEnv } from "./device-gateway-env.test-support.ts";
import { createGatewayProxy, gatewayProxyRoute } from "./gateway-proxy.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Model providers read-access denial through a real Gateway",
  startServerBeforeBrowser: true,
});

const operator = { name: "Session Writer", email: "session-writer@example.test" };
const deniedScopes = ["operator.sessions.write"] as const;
const grantedScopes = ["operator.read", "operator.sessions.write"] as const;
const noticeText = "read access to model providers";
const denialMessage =
  "This connection doesn’t have read access to model providers. Ask the person who manages your access to grant it.";
const widths = [400, 820, 1280] as const;
// The Models page custom element: the loading boundary this change owns. Scoping layout-shift
// observation to it measures the skeleton→notice→panel transitions and excludes unrelated shell
// chrome (settings sidebar / rail) that settles during app boot identically on main.
const modelProvidersScope = "openclaw-model-providers-page";

/** Fails with the measured boundaries when a readiness window never closed. */
function requireRendererReadyMs(sample: ControlUiRendererReadinessSample, label: string): number {
  if (sample.readyMs === null) {
    throw new Error(
      `${label}: renderer readiness window was not measured: ${JSON.stringify(sample)}`,
    );
  }
  return sample.readyMs;
}

async function connectThroughProxy(page: Page, gatewayUrl: string) {
  const url = new URL("settings/model-providers", suite.server.baseUrl);
  url.hash = new URLSearchParams({ gatewayUrl }).toString();
  await page.goto(url.href);
  await page
    .locator("openclaw-gateway-url-confirmation")
    .getByRole("button", { name: `Switch to ${new URL(gatewayUrl).host}`, exact: true })
    .click();
  await waitForControlUiGatewayReady(page);
}

type DenialMetrics = {
  width: number;
  loadShift: number;
  navigationShift: number;
  loadReadyMs: number | null;
  navigationReadyMs: number | null;
  // Renderer-only readiness (ui/AGENTS.md: Models must finish in < 200 ms): the load window runs
  // from mount+connected to the settled notice visible for two animation frames, the navigation
  // window from the click dispatch to the same end condition. Long-task totals are the renderer
  // main-thread work inside each window.
  loadRendererReadyMs: number | null;
  navigationRendererReadyMs: number | null;
  loadLongestTaskMs: number;
  navigationLongestTaskMs: number;
};

suite.define(() => {
  it("settles the read-access denial without retry controls and restores the panel when read access is granted", async (test) => {
    let state: Awaited<ReturnType<typeof createOpenClawTestState>> | undefined;
    let gateway: GatewayServer | undefined;
    const proxies: ViteDevServer[] = [];
    const metrics: DenialMetrics[] = [];
    await suite.runScenario(test, {
      retainedState: () => state?.stateDir,
      async run() {
        state = await createOpenClawTestState({
          label: "models-read-denial",
          layout: "home",
          env: {
            ...deviceGatewayEnv,
            OPENCLAW_GATEWAY_PASSWORD: undefined,
            OPENCLAW_GATEWAY_TOKEN: undefined,
          },
        });
        const profile = ensureProfileForEmail(operator.email);
        setDisplayName(profile.id, operator.name);
        const port = await getFreePort();
        const trustedProxy = {
          allowLoopback: true,
          allowUsers: [operator.email],
          deviceAutoApprove: {
            enabled: true,
            scopes: ["operator.read", "operator.sessions.write"],
          },
          requiredHeaders: ["x-forwarded-proto"],
          userHeader: "x-forwarded-user",
        };
        await state.writeConfig({
          agents: {
            ownership: "explicit",
            defaults: {
              workspace: state.workspaceDir,
              model: { primary: "fixture/echo" },
              modelPolicy: { allow: ["fixture/echo"] },
            },
            entries: { main: {} },
          },
          models: {
            catalogRefresh: { enabled: false },
            providers: {
              fixture: {
                api: "openai-responses",
                baseUrl: "http://127.0.0.1:9/v1",
                apiKey: "synthetic-fixture-key",
                models: [{ id: "echo", name: "Fixture model" }],
              },
            },
          },
          gateway: {
            port,
            auth: { mode: "trusted-proxy", trustedProxy },
            trustedProxies: ["127.0.0.1", "::1"],
            controlUi: {
              enabled: false,
              allowedOrigins: [new URL(suite.server.baseUrl).origin],
            },
          },
        });
        const { startGatewayServer } = await import("../../../src/gateway/server.js");
        gateway = await startGatewayServer(port, {
          auth: { mode: "trusted-proxy", trustedProxy },
          bind: "loopback",
          controlUiEnabled: false,
          sidecarStartup: "defer",
        });
        const urls: string[] = [];
        for (const [index, scopes] of [deniedScopes, grantedScopes].entries()) {
          const route = gatewayProxyRoute(port, operator.email, `192.0.2.${10 + index}`);
          const proxy = await createGatewayProxy(state.workspaceDir, {
            "/": {
              ...route,
              headers: { ...route.headers, "x-openclaw-scopes": scopes.join(",") },
            },
          });
          proxies.push(proxy);
          await proxy.listen();
          const url = new URL(proxy.resolvedUrls!.local[0]!);
          url.protocol = "ws:";
          urls.push(url.href);
        }

        const context = await suite.newBrowserContext({
          reducedMotion: "reduce",
          viewport: { width: 1280, height: 900 },
        });
        const page = await context.newPage();
        await page.addInitScript(() => {
          localStorage.setItem(
            "openclaw:control-ui:community-invite:v2",
            JSON.stringify({ dismissedAtMs: 1770000000000 }),
          );
        });
        await installControlUiRendererReadinessProbe(page, {
          scope: modelProvidersScope,
          settledText: noticeText,
          loadingSelector: ".settings-loading-skeleton",
        });
        await connectThroughProxy(page, urls[0]!);
        expect(
          await evaluateControlUiContext(page, (app) =>
            app.gateway.snapshot.hello?.auth?.scopes?.toSorted(),
          ),
        ).toEqual([...deniedScopes]);
        const list = page.locator(".model-providers__provider-list");
        const notice = page.getByText(noticeText, { exact: false });
        await notice.first().waitFor({ state: "visible", timeout: 30_000 });

        for (const width of widths) {
          await page.setViewportSize({ width, height: 900 });
          await notice.first().waitFor({ state: "visible" });
          // Load: a fresh document load at this width settles the denial's loading boundary
          // (skeleton in, notice out). The observer is scoped to the Models page subtree, so the
          // measurement covers the boundary this change owns and excludes unrelated shell chrome
          // (the settings sidebar settling during app boot, identical on main).
          const loadStart = Date.now();
          const loadShifts = await page
            .reload({ waitUntil: "domcontentloaded" })
            .then(() => observeLayoutShifts(page, modelProvidersScope));
          await waitForControlUiGatewayReady(page);
          await notice.first().waitFor({ state: "visible", timeout: 30_000 });
          const loadReadyMs = Date.now() - loadStart;
          const loadShift = (await loadShifts.evaluate((probe) => probe.read())).value;
          await loadShifts.evaluate((probe) => probe.stop());
          const loadReadiness = await readControlUiRendererReadiness(page, "load");
          const loadRendererReadyMs = requireRendererReadyMs(
            loadReadiness,
            `Models load readiness at ${width}px`,
          );
          // Navigation: entering Models from another settings route at this width keeps the panel
          // still while the denial data arrives. Programmatic clicks carry no user activation, so
          // the PerformanceObserver counts the transition's in-scope shifts.
          const appearance = page.locator('.settings-sidebar__item[href="/settings/appearance"]');
          const models = page.locator('.settings-sidebar__item[href="/settings/model-providers"]');
          const shifts = await observeLayoutShifts(page, modelProvidersScope);
          const navigationStart = Date.now();
          await appearance.evaluate((element) => (element as HTMLElement).click());
          await page.waitForURL("**/settings/appearance");
          // Arm once the Models page has left the DOM: the next click opens the measured window,
          // so the Appearance click above cannot be mistaken for it.
          await armControlUiRendererReadinessNavigation(page);
          await models.evaluate((element) => (element as HTMLElement).click());
          await notice.first().waitFor({ state: "visible", timeout: 30_000 });
          const navigationReadyMs = Date.now() - navigationStart;
          const navigationReadiness = await readControlUiRendererReadiness(page, "navigation");
          const navigationRendererReadyMs = requireRendererReadyMs(
            navigationReadiness,
            `Models navigation readiness at ${width}px`,
          );
          const observed = await shifts.evaluate((probe) => probe.read());
          await shifts.evaluate((probe) => probe.stop());
          const navigationShift = observed.value;
          metrics.push({
            width,
            loadShift,
            navigationShift,
            loadReadyMs,
            navigationReadyMs,
            loadRendererReadyMs,
            navigationRendererReadyMs,
            loadLongestTaskMs: loadReadiness.longestTaskMs,
            navigationLongestTaskMs: navigationReadiness.longestTaskMs,
          });
          await expect.poll(() => page.locator(".settings-loading-skeleton").count()).toBe(0);
          await expect
            .poll(() => page.getByRole("button", { name: "Retry", exact: true }).count())
            .toBe(0);
          await expect.poll(() => page.locator(".model-providers__refresh-button").count()).toBe(0);
          // ui/AGENTS.md: prove zero layout-shift on load and on navigation from another route at
          // 400/820/1280 px. Scoped to the Models boundary the change owns.
          expect(loadShift, `layout shift on load at ${width}px`).toBeLessThan(0.01);
          expect(navigationShift, `layout shift on navigation at ${width}px`).toBeLessThan(0.01);
          // ui/AGENTS.md: "Models and Usage must also finish in < 200 ms." Both windows exclude
          // wire and resource I/O: the load window starts at the later of the page element
          // mounting and the connection reporting its scopes, the navigation window starts at the
          // click dispatch, and each ends when the settled notice has been visible for two
          // animation frames (scripts/README.md route-ready end condition).
          expect(
            loadRendererReadyMs,
            `renderer-only Models readiness on load at ${width}px`,
          ).toBeLessThan(CONTROL_UI_RENDERER_READY_BUDGET_MS);
          expect(
            navigationRendererReadyMs,
            `renderer-only Models readiness on navigation at ${width}px`,
          ).toBeLessThan(CONTROL_UI_RENDERER_READY_BUDGET_MS);
          // The settled end condition is two painted frames, never a single mutation.
          expect(loadReadiness.framesAfterNotice).toBe(2);
          expect(navigationReadiness.framesAfterNotice).toBe(2);
          if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
            const frame = await takeControlUiScreenshotFrame(page, list, [notice.first()], {
              animations: "disabled",
              elements: [list],
              scrollTo: notice.first(),
            });
            await writeFile(path.join(suite.artifactDir, `denied-${width}.png`), frame.png);
          }
        }
        expect(await page.getByText(denialMessage, { exact: true }).count()).toBe(1);
        const alert = page.locator('[role="alert"]').filter({ hasText: noticeText });
        expect(await alert.count()).toBe(1);
        expect(await alert.textContent()).not.toContain("Refresh and try again");

        // Grant operator.read: switch the SAME mounted page's gateway connection in place to the
        // read-granted proxy for the same operator (no new context, no different reader, no
        // document reload) and let it re-handshake. This is the connection page's own
        // gateway.connect({ gatewayUrl }) reconnect path.
        const reconnectShifts = await observeLayoutShifts(page, modelProvidersScope);
        const reconnectStart = Date.now();
        const grantedHost = new URL(urls[1]!).host;
        const confirmSwitch = page
          .locator("openclaw-gateway-url-confirmation")
          .getByRole("button", { name: `Switch to ${grantedHost}`, exact: true });
        const restoredRow = page.locator(".provider-row[data-provider-id]").first();
        await evaluateControlUiContext(
          page,
          (app, grantedUrl) => app.gateway.connect({ gatewayUrl: grantedUrl }),
          urls[1]!,
        );
        // The switch either reconnects directly or surfaces the gateway confirmation; accept
        // whichever happens, then wait for the provider panel to come back on the same page.
        await Promise.race([
          confirmSwitch
            .waitFor({ state: "visible", timeout: 30_000 })
            .then(() => confirmSwitch.click()),
          restoredRow.waitFor({ state: "visible", timeout: 30_000 }),
        ]);
        const reconnectReadyMs = Date.now() - reconnectStart;
        await waitForControlUiGatewayReady(page);
        expect(
          await evaluateControlUiContext(page, (app) =>
            app.gateway.snapshot.hello?.auth?.scopes?.toSorted(),
          ),
        ).toEqual([...grantedScopes]);
        await restoredRow.waitFor({ state: "visible", timeout: 30_000 });
        const reconnectObserved = await reconnectShifts.evaluate((probe) => probe.read());
        await reconnectShifts.evaluate((probe) => probe.stop());
        await expect.poll(() => page.getByText(noticeText, { exact: false }).count()).toBe(0);
        await expect.poll(() => page.locator(".settings-loading-skeleton").count()).toBe(0);
        metrics.push({
          width: -1,
          loadShift: -1,
          navigationShift: reconnectObserved.value,
          loadReadyMs: null,
          navigationReadyMs: reconnectReadyMs,
          loadRendererReadyMs: null,
          navigationRendererReadyMs: null,
          loadLongestTaskMs: -1,
          navigationLongestTaskMs: -1,
        });
        if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
          const panel = page.locator(".model-providers__provider-list");
          const frame = await takeControlUiScreenshotFrame(
            page,
            panel,
            [page.locator(".provider-row[data-provider-id]").first()],
            { animations: "disabled", elements: [panel] },
          );
          await writeFile(path.join(suite.artifactDir, "reader-restored.png"), frame.png);
          await writeFile(
            path.join(suite.artifactDir, "denial-metrics.json"),
            JSON.stringify(metrics, null, 2),
          );
        }
        for (const metric of metrics) {
          if (metric.width === -1) {
            continue;
          }
          expect(metric.loadShift).toBeGreaterThanOrEqual(0);
          expect(metric.navigationShift).toBeGreaterThanOrEqual(0);
        }
        // Always surface the measured numbers in the run log as inspectable evidence.
        console.log("DENIAL_METRICS", JSON.stringify(metrics));
      },
      async close() {
        await runQaGatewayFixture(
          async () => {},
          ...proxies.map((proxy) => () => proxy.close()),
          () => gateway?.close({ reason: "Models read-denial proof cleanup" }),
          () => state?.cleanup(),
        );
      },
    });
  }, 300_000);
});
