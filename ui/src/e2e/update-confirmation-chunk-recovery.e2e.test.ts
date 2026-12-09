import { createServer, request } from "node:http";
import path from "node:path";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { CONTROL_UI_BOOTSTRAP_CONFIG_PATH } from "../../../src/gateway/control-ui-bootstrap-contract.js";
import {
  type ControlUiMockGatewayScenario,
  createControlUiMockBootstrapConfig,
  createControlUiMockGatewayInitScript,
} from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

declare global {
  interface Window {
    recordUpdateError: (text: string) => Promise<void>;
  }
}

const suite = createControlUiE2eSuite({ name: "Click-time chunk recovery" });
const config = { update: { auto: { enabled: false }, channel: "stable" } };
const scenario: ControlUiMockGatewayScenario = {
  updateAvailable: { channel: "stable", currentVersion: "1.0.0", latestVersion: "2.0.0" },
  featureMethods: ["config.get", "config.set", "update.run", "update.status"],
  methodResponses: {
    "config.get": {
      config,
      hash: "synthetic-update",
      issues: [],
      raw: JSON.stringify(config),
      runtimeConfig: config,
      valid: true,
    },
    "update.status": {
      updateAvailable: { channel: "stable", currentVersion: "1.0.0", latestVersion: "2.0.0" },
    },
  },
};

// Playwright routing disables the browser HTTP cache, so a real proxy stands in for the edge.
async function startReleaseSwitchProxy(
  upstream: URL,
  missing: RegExp,
  bootstrap: ControlUiMockGatewayScenario,
) {
  const misses = new Map<string, number>();
  const state = { oldRelease: true };
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", upstream).pathname;
    if (pathname === CONTROL_UI_BOOTSTRAP_CONFIG_PATH) {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(createControlUiMockBootstrapConfig(bootstrap)));
      return;
    }
    if (missing.test(pathname)) {
      misses.set(pathname, (misses.get(pathname) ?? 0) + 1);
      if (state.oldRelease) {
        // The previous release lacks this chunk; the edge applies its default browser TTL.
        res.writeHead(404, { "content-type": "text/plain", "cache-control": "max-age=14400" });
        res.end("Not Found");
        return;
      }
    }
    const forwarded = request(
      new URL(req.url ?? "/", upstream),
      { method: req.method, headers: { ...req.headers, host: upstream.host } },
      (upstreamResponse) => {
        res.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
        upstreamResponse.pipe(res);
      },
    );
    forwarded.on("error", () => res.destroy());
    req.pipe(forwarded);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  expect.assert(address && typeof address !== "string");
  return {
    baseUrl: `http://127.0.0.1:${address.port}/`,
    state,
    misses,
    close: async () => {
      server.closeAllConnections();
      await server[Symbol.asyncDispose]();
    },
  };
}

async function clickUpdate(page: Page) {
  await page
    .locator(".updates-timeline")
    .getByRole("button", { name: "Update and restart", exact: true })
    .click();
}

const devicesScenario: ControlUiMockGatewayScenario = {
  methodResponses: {
    "device.pair.list": {
      pending: [],
      paired: [{ deviceId: "synthetic-workstation", displayName: "workstation.example.test" }],
    },
    "environments.list": { environments: [] },
    "exec.approvals.get": { exists: false, file: { version: 1 }, hash: "e2e", path: "" },
    "node.list": { nodes: [] },
    "system-presence": [],
  },
};

async function editAlias(page: Page) {
  const row = page.locator(".device-entry", { hasText: "workstation.example.test" });
  await row.waitFor();
  if (!(await row.evaluate((element) => (element as HTMLDetailsElement).open))) {
    await row.locator(":scope > summary").click();
  }
  await row.getByRole("button", { name: "Edit alias", exact: true }).click();
}

suite.define(() => {
  it("recovers the update dialog after an edge cached a missing chunk across a release switch", async () => {
    const proxy = await startReleaseSwitchProxy(
      new URL(suite.server.baseUrl),
      /\/assets\/update-(?:confirmation\.runtime|git-revisions)-[\w-]+\.(?:js|css)$/u,
      scenario,
    );
    try {
      await suite.withPage(
        { locale: "en-US", serviceWorkers: "block", viewport: { width: 1280, height: 900 } },
        async ({ context, page }) => {
          await context.addInitScript({ content: createControlUiMockGatewayInitScript(scenario) });
          const confirm = (target: Page) =>
            target
              .locator("openclaw-modal-dialog")
              .getByRole("button", { name: "Update and restart", exact: true });
          let message = "";
          await page.exposeFunction("recordUpdateError", (text: string) => {
            message ||= text;
          });
          await page.addInitScript(() => {
            const observer = new MutationObserver(() => {
              const alert = document.querySelector<HTMLElement>(".updates-layout [role=alert]");
              if (!alert?.checkVisibility() || !alert.textContent) {
                return;
              }
              observer.disconnect();
              void window.recordUpdateError(alert.textContent);
            });
            observer.observe(document, { childList: true, subtree: true, characterData: true });
          });
          await page.goto(`${proxy.baseUrl}settings/updates`);
          await Promise.all([page.waitForEvent("domcontentloaded"), clickUpdate(page)]);
          await expect
            .poll(() => message, { timeout: 30_000 })
            .toContain("Some interface files could not be downloaded.");
          expect(message).not.toContain("/assets/");
          expect(proxy.misses.size).toBeGreaterThan(0);

          // The new release now serves every chunk, but the browser still holds the cached 404s.
          proxy.state.oldRelease = false;
          const current = await context.newPage();
          const before = new Map(proxy.misses);
          await current.goto(`${proxy.baseUrl}settings/updates`);
          await expect
            .poll(
              async () => {
                if (!(await confirm(current).isVisible())) {
                  await clickUpdate(current).catch(() => undefined);
                }
                return confirm(current).isVisible();
              },
              { timeout: 30_000 },
            )
            .toBe(true);
          expect([...proxy.misses].some(([asset, count]) => count > (before.get(asset) ?? 0))).toBe(
            true,
          );
          await current.screenshot({
            path: path.join(suite.artifactDir, "update-chunk-recovered.png"),
            animations: "disabled",
          });
        },
      );
    } finally {
      await proxy.close();
    }
  });

  it("opens a click-time dialog once the serving release replaces a cached missing chunk", async () => {
    const proxy = await startReleaseSwitchProxy(
      new URL(suite.server.baseUrl),
      /\/assets\/input-dialog-[\w-]+\.(?:js|css)$/u,
      devicesScenario,
    );
    try {
      await suite.withPage(
        { locale: "en-US", serviceWorkers: "block", viewport: { width: 1280, height: 900 } },
        async ({ context, page }) => {
          await context.addInitScript({
            content: createControlUiMockGatewayInitScript(devicesScenario),
          });
          await page.goto(`${proxy.baseUrl}settings/devices`);
          await editAlias(page);
          await page.locator("[role=alert]").first().waitFor();
          expect(proxy.misses.size).toBeGreaterThan(0);

          proxy.state.oldRelease = false;
          const current = await context.newPage();
          const before = new Map(proxy.misses);
          await current.goto(`${proxy.baseUrl}settings/devices`);
          await editAlias(current);
          await current
            .locator("openclaw-modal-dialog")
            .locator('input[name="value"]')
            .waitFor({ timeout: 30_000 });
          expect([...proxy.misses].some(([asset, count]) => count > (before.get(asset) ?? 0))).toBe(
            true,
          );
        },
      );
    } finally {
      await proxy.close();
    }
  });
});
