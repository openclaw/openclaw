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
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { deviceGatewayEnv } from "./device-gateway-env.test-support.ts";
import { createGatewayProxy, gatewayProxyRoute } from "./gateway-proxy.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Model providers read-access denial through a real Gateway",
  startServerBeforeBrowser: true,
});

const people = [
  {
    name: "Session Writer",
    email: "session-writer@example.test",
    scopes: ["operator.sessions.write"],
  },
  {
    name: "Provider Reader",
    email: "provider-reader@example.test",
    scopes: ["operator.read", "operator.sessions.write"],
  },
] as const;
const noticeText = "read access to model providers";
const denialMessage =
  "This connection doesn’t have read access to model providers. Ask the person who manages your access to grant it.";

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

suite.define(() => {
  it("settles the missing read-access notice for a session-only operator and restores the panel on a read-granted reconnect", async (test) => {
    let state: Awaited<ReturnType<typeof createOpenClawTestState>> | undefined;
    let gateway: GatewayServer | undefined;
    const proxies: ViteDevServer[] = [];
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
        for (const person of people) {
          const profile = ensureProfileForEmail(person.email);
          setDisplayName(profile.id, person.name);
        }
        const port = await getFreePort();
        const trustedProxy = {
          allowLoopback: true,
          allowUsers: people.map((person) => person.email),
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
        for (const [index, person] of people.entries()) {
          const route = gatewayProxyRoute(port, person.email, `192.0.2.${10 + index}`);
          const proxy = await createGatewayProxy(state.workspaceDir, {
            "/": {
              ...route,
              headers: { ...route.headers, "x-openclaw-scopes": person.scopes.join(",") },
            },
          });
          proxies.push(proxy);
          await proxy.listen();
          const url = new URL(proxy.resolvedUrls!.local[0]!);
          url.protocol = "ws:";
          urls.push(url.href);
        }

        const writer = await suite.newBrowserContext({
          reducedMotion: "reduce",
          viewport: { width: 1280, height: 900 },
        });
        const writerPage = await writer.newPage();
        await writerPage.addInitScript(() =>
          localStorage.setItem(
            "openclaw:control-ui:community-invite:v2",
            JSON.stringify({ dismissedAtMs: 1770000000000 }),
          ),
        );
        await connectThroughProxy(writerPage, urls[0]!);
        expect(
          await evaluateControlUiContext(writerPage, (app) =>
            app.gateway.snapshot.hello?.auth?.scopes?.toSorted(),
          ),
        ).toEqual([...people[0]!.scopes]);
        const list = writerPage.locator(".model-providers__provider-list");
        const notice = writerPage.getByText(noticeText, { exact: false });
        await notice.first().waitFor({ state: "visible", timeout: 30_000 });
        for (const width of [400, 820, 1280]) {
          await writerPage.setViewportSize({ width, height: 900 });
          await notice.first().waitFor({ state: "visible" });
          await expect.poll(() => writerPage.locator(".settings-loading-skeleton").count()).toBe(0);
          await expect
            .poll(() => writerPage.getByRole("button", { name: "Retry", exact: true }).count())
            .toBe(0);
          await expect
            .poll(() => writerPage.locator(".model-providers__refresh-button").count())
            .toBe(0);
          if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
            const frame = await takeControlUiScreenshotFrame(writerPage, list, [notice.first()], {
              animations: "disabled",
              elements: [list],
              scrollTo: notice.first(),
            });
            await writeFile(path.join(suite.artifactDir, `denied-${width}.png`), frame.png);
          }
        }
        expect(await writerPage.getByText(denialMessage, { exact: true }).count()).toBe(1);

        const reader = await suite.newBrowserContext({
          reducedMotion: "reduce",
          viewport: { width: 1280, height: 900 },
        });
        const readerPage = await reader.newPage();
        await readerPage.addInitScript(() =>
          localStorage.setItem(
            "openclaw:control-ui:community-invite:v2",
            JSON.stringify({ dismissedAtMs: 1770000000000 }),
          ),
        );
        await connectThroughProxy(readerPage, urls[1]!);
        expect(
          await evaluateControlUiContext(readerPage, (app) =>
            app.gateway.snapshot.hello?.auth?.scopes?.toSorted(),
          ),
        ).toEqual([...people[1]!.scopes]);
        await readerPage.locator(".provider-row[data-provider-id]").first().waitFor({
          state: "visible",
          timeout: 30_000,
        });
        await expect.poll(() => readerPage.getByText(noticeText, { exact: false }).count()).toBe(0);
        await expect.poll(() => readerPage.locator(".settings-loading-skeleton").count()).toBe(0);
        if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
          const panel = readerPage.locator(".model-providers__provider-list");
          const frame = await takeControlUiScreenshotFrame(
            readerPage,
            panel,
            [readerPage.locator(".provider-row[data-provider-id]").first()],
            { animations: "disabled", elements: [panel] },
          );
          await writeFile(path.join(suite.artifactDir, "reader-restored.png"), frame.png);
        }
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
