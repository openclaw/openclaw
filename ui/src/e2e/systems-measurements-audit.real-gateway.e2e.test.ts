import { createHash, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, inject, it, vi } from "vitest";
import { validateSystemInfoResult } from "../../../packages/gateway-protocol/src/index.js";
import { resolveControlUiLinks } from "../../../src/gateway/control-ui-links.ts";
import type { GatewayServer } from "../../../src/gateway/server-public.ts";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../../src/test-utils/openclaw-test-state.ts";
import { getFreePort } from "../../../src/test-utils/ports.ts";
import { pairControlUiPage } from "../test-helpers/control-ui-browser-pairing.ts";
import {
  waitForControlUiGatewayReady,
  waitForControlUiGatewayReconnecting,
} from "../test-helpers/control-ui-e2e-readiness.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { deviceGatewayEnv } from "./device-gateway-env.test-support.ts";

const fixture = vi.hoisted(() => ({
  inventory: Promise.withResolvers<void>(),
  first: Promise.withResolvers<void>(),
  recovery: Promise.withResolvers<void>(),
  holdInventory: true,
  sample: "first" as "first" | "healthy" | "recovery" | "restored",
  collects: 0,
}));
const gib = 1024 ** 3;
const name = "Systems fixture host";
vi.mock("../../../src/infra/machine-name.ts", () => ({ getMachineDisplayName: async () => name }));
vi.mock("../../../src/infra/advertised-lan-host.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/infra/advertised-lan-host.ts")>()),
  resolveAdvertisedLanHostCore: async () => null,
}));
vi.mock("../../../src/infra/host-memory.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/infra/host-memory.ts")>()),
  readHostFreeMemoryBytes: () =>
    (fixture.sample === "recovery" || fixture.sample === "restored" ? 8 : 10) * gib,
}));
vi.mock("../../../src/infra/system-disks.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/infra/system-disks.ts")>()),
  readSystemDisks: async () => {
    fixture.collects++;
    const sample = fixture.sample;
    if (sample === "first") {
      await fixture.first.promise;
    }
    if (sample === "recovery") {
      await fixture.recovery.promise;
    }
    return [
      {
        path: "/fixture/archive",
        totalBytes: 100 * gib,
        availableBytes: (sample === "recovery" || sample === "restored" ? 12 : 10) * gib,
      },
      { path: "/fixture/data", totalBytes: 200 * gib, availableBytes: 80 * gib },
      { path: "/fixture/cache", totalBytes: 100 * gib, availableBytes: 55 * gib },
      { path: "/fixture/work", totalBytes: 100 * gib, availableBytes: 85 * gib },
    ];
  },
}));
// Systems requests desktop setup metadata alongside membership; don't probe the host.
vi.mock("../../../src/gateway/desktop/host-source.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/gateway/desktop/host-source.ts")>()),
  inspectHostDesktopSetup: async () => {
    if (fixture.holdInventory) {
      await fixture.inventory.promise;
    }
    return undefined;
  },
}));

let state: OpenClawTestState | undefined;
let gateway: GatewayServer | undefined;
const uiRoot = path.resolve(
  process.env.OPENCLAW_SYSTEMS_UI_ROOT ?? inject("controlUiE2eBuildRoot") ?? "dist/control-ui",
);
const suite = createControlUiE2eSuite({
  name: "Systems measurements against the private loopback Gateway",
  startServerBeforeBrowser: true,
  async startServer() {
    state = await createOpenClawTestState({
      label: "systems-measurements",
      env: {
        ...deviceGatewayEnv,
        OPENCLAW_GATEWAY_TOKEN: undefined,
        OPENCLAW_GATEWAY_PASSWORD: undefined,
        OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
      },
    });
    const release = () => {
      fixture.inventory.resolve();
      fixture.first.resolve();
      fixture.recovery.resolve();
    };
    const close = async () => {
      release();
      await gateway?.close();
      await state?.cleanup();
      vi.restoreAllMocks();
    };
    try {
      const port = await getFreePort();
      const token = randomUUID();
      const cpus = os.cpus();
      vi.spyOn(os, "cpus").mockImplementation(() =>
        Array.from({ length: 8 }, (_, index) => ({
          ...cpus[index % cpus.length]!,
          model: "Fixture CPU",
        })),
      );
      vi.spyOn(os, "loadavg").mockImplementation(() => [
        fixture.sample === "recovery" || fixture.sample === "restored" ? 2.25 : 1.25,
        1,
        0.5,
      ]);
      vi.spyOn(os, "totalmem").mockReturnValue(16 * gib);
      await state.writeConfig({
        gateway: {
          mode: "local",
          bind: "loopback",
          port,
          auth: { mode: "token", token },
          controlUi: { enabled: true, root: uiRoot },
        },
        agents: {
          defaults: { workspace: state.workspaceDir },
          entries: { main: { name: "Fixture assistant" } },
        },
        plugins: { enabled: false },
        browser: { enabled: false },
        cron: { enabled: false },
        discovery: { mdns: { mode: "off" } },
        update: { checkOnStart: false },
        models: { catalogRefresh: { enabled: false } },
      });
      const { startGatewayServer } = await import("../../../src/gateway/server.ts");
      gateway = await startGatewayServer(port, { bind: "loopback", sidecarStartup: "defer" });
      await gateway.startupSettled;
      return { baseUrl: "http://127.0.0.1:" + port + "/", close };
    } catch (error) {
      await close();
      throw error;
    }
  },
});

type Frame = {
  id?: string;
  type?: string;
  method?: string;
  params?: { includeDesktopSetup?: boolean };
  ok?: boolean;
  payload?: unknown;
};
const methods = new Set(["environments.list", "system.info", "node.list"]);

suite.define(() => {
  it("renders unread, fresh, last-reported and restored measurements without reloading", async (test) => {
    await suite.runScenario(test, {
      retainedState: () => state?.stateDir,
      async run() {
        const context = await suite.newBrowserContext({
          viewport: { width: 1280, height: 900 },
          locale: "en-US",
          serviceWorkers: "block",
          reducedMotion: "reduce",
        });
        const page = await context.newPage();
        let stage = "pair";
        let connection = 0;
        let holdReconnect = false;
        let documents = 0;
        const allowed = new URL(suite.server.baseUrl);
        const pending = new Map<string, string>();
        const rpc: { connection: number; method: string; ok?: boolean; valid?: boolean }[] = [];
        const summaries: Record<string, unknown> = {};
        const pageErrorNames: string[] = [];
        const unexpectedMethods = new Set<string>();
        const gate = Promise.withResolvers<void>();
        const stageNames: string[] = [];
        let drop: (() => Promise<void>) | undefined;
        try {
          await context.route("**/*", (route) => {
            if (new URL(route.request().url()).origin !== allowed.origin) {
              return route.abort();
            }
            if (
              route.request().isNavigationRequest() &&
              route.request().resourceType() === "document"
            ) {
              documents++;
            }
            return route.continue();
          });
          page.on("pageerror", (error) => pageErrorNames.push(error.name));
          const ws = new URL(allowed);
          ws.protocol = "ws:";
          await page.routeWebSocket(ws.origin + "/**", async (socket) => {
            const number = ++connection;
            if (holdReconnect) {
              await gate.promise;
            }
            const server = socket.connectToServer();
            socket.onMessage((raw) => {
              const frame = JSON.parse(raw.toString()) as Frame;
              if (
                frame.type === "req" &&
                frame.id &&
                frame.method &&
                methods.has(frame.method) &&
                (frame.method !== "environments.list" || frame.params?.includeDesktopSetup === true)
              ) {
                const method = frame.method;
                pending.set(number + ":" + frame.id, method);
                rpc.push({ connection: number, method });
              }
              if (
                frame.method &&
                /^(backup.(?!status$)|storage.locations.probe|config.(patch|apply|set)|desktop.(connect|observe)|environments.(create|update|delete))/.test(
                  frame.method,
                )
              ) {
                unexpectedMethods.add(frame.method);
              }
              server.send(raw);
            });
            server.onMessage((raw) => {
              const frame = JSON.parse(raw.toString()) as Frame;
              const method = pending.get(number + ":" + frame.id);
              if (frame.type === "res" && method) {
                pending.delete(number + ":" + frame.id);
                rpc.push({
                  connection: number,
                  method,
                  ok: frame.ok,
                  ...(method === "system.info" && frame.ok
                    ? { valid: validateSystemInfoResult(frame.payload) }
                    : {}),
                });
              }
              socket.send(raw);
            });
            drop = () => socket.close({ code: 1012, reason: "fixture transport disconnected" });
          });
          const { issueControlUiBrowserHandoff } =
            await import("../../../src/commands/control-ui-handoff.ts");
          const built = page.waitForResponse((response) => {
            const asset = new URL(response.url()).pathname;
            return asset.startsWith("/assets/index-") && asset.endsWith(".js") && response.ok();
          });
          await pairControlUiPage(page, async () =>
            JSON.stringify({
              ok: true,
              ...(await issueControlUiBrowserHandoff(
                resolveControlUiLinks({ port: Number(allowed.port), bind: "loopback" }),
              )),
            }),
          );
          const initialConnection = connection;
          const bundle = await built;
          const relativePath = new URL(bundle.url()).pathname.slice(1);
          const digest = (value: Buffer) => createHash("sha256").update(value).digest("hex");
          const sha = digest(await bundle.body());
          expect(sha).toBe(digest(await readFile(path.join(uiRoot, relativePath))));
          summaries.bundle = { relativePath, sha256: sha, chromium: suite.browser.version() };
          const shell = page.locator("openclaw-app-shell");
          const documentMark = await page.evaluate(() => performance.timeOrigin);
          const documentCount = documents;
          const workspace = page.locator(".systems-workspace");
          const toolbar = workspace.locator(".systems-toolbar");
          const overview = workspace.locator(".systems-overview__telemetry");
          const details = workspace.locator(".systems-details");
          const screenshot = async (label: string, target = overview) => {
            const frame = await takeControlUiScreenshotFrame(page, workspace, [target], {
              elements: [target],
              animations: "disabled",
            });
            await writeFile(path.join(suite.artifactDir, label + ".png"), frame.png);
            stageNames.push(label);
          };
          const request = (method: string, conn: number, ok?: boolean) =>
            rpc.some(
              (frame) => frame.connection === conn && frame.method === method && frame.ok === ok,
            );
          const metrics = overview.locator(".systems-metrics[data-stale]");
          const heading = toolbar.getByRole("heading");
          stage = "unread inventory";
          await shell.getByRole("button", { name: "Pages", exact: true }).click();
          await shell.getByRole("link", { name: "Systems", exact: true }).click();
          await expect.poll(() => request("environments.list", initialConnection)).toBe(true);
          await expect.poll(() => fixture.collects > 0).toBe(true);
          await overview.locator(".skeleton").first().waitFor({ state: "visible" });
          expect(await overview.locator(".skeleton").count()).toBe(3);
          expect(await metrics.count()).toBe(0);
          summaries.unread = { skeletons: 3, metrics: 0 };
          stage = "inventory ready, measurements pending";
          fixture.holdInventory = false;
          fixture.inventory.resolve();
          await toolbar.getByRole("heading", { name: "Gateway local", exact: true }).waitFor();
          const loading = overview.locator(".systems-no-telemetry");
          await loading.filter({ hasText: /Loading/ }).waitFor();
          await toolbar.getByRole("button", { name: "Device details" }).click();
          await details
            .locator(".systems-no-telemetry")
            .filter({ hasText: /Loading/ })
            .waitFor();
          await screenshot("01-initial-measurements-pending", loading);
          expect(request("system.info", initialConnection, true)).toBe(false);
          summaries.pending = {
            heading: await heading.textContent(),
            overview: await loading.textContent(),
            details: await details.locator(".systems-no-telemetry").textContent(),
          };
          stage = "first populated read";
          fixture.sample = "healthy";
          fixture.first.resolve();
          await overview.getByText("10 GB / 100 GB", { exact: true }).waitFor();
          await expect.poll(() => metrics.getAttribute("data-stale")).toBe("false");
          await details.locator(".systems-vital--disk").first().waitFor();
          expect(await details.locator(".systems-vital--disk").count()).toBe(4);
          expect(await heading.textContent()).toBe(name);
          const volumes = overview.locator(".systems-volume-summary li:not([aria-hidden])");
          expect(await volumes.count()).toBe(3);
          expect(await details.locator(".systems-vital--memory").textContent()).toContain("6.0 GB");
          expect(await details.locator(".systems-vital--load").textContent()).toContain("1.25");
          await screenshot("02-populated");
          summaries.healthy = {
            heading: await heading.textContent(),
            volumes: await volumes.allInnerTexts(),
            stale: await metrics.getAttribute("data-stale"),
            detailsVolumeCount: 4,
            memory: await details.locator(".systems-vital--memory").textContent(),
            load: await details.locator(".systems-vital--load").textContent(),
          };
          stage = "browser WebSocket offline";
          expect(drop).toBeDefined();
          holdReconnect = true;
          await drop!();
          await waitForControlUiGatewayReconnecting(page);
          await desktopRecovery(workspace).waitFor();
          await overview.getByText("10 GB / 100 GB", { exact: true }).waitFor();
          await expect.poll(() => metrics.getAttribute("data-stale")).toBe("true");
          await details.locator("dd").getByText("Offline", { exact: true }).waitFor();
          const last = overview.getByText(/^Last reported/);
          await last.waitFor();
          await screenshot("03-reconnecting-last-reported");
          summaries.offline = {
            stale: await metrics.getAttribute("data-stale"),
            caption: await last.textContent(),
            volume: await overview.getByText("10 GB / 100 GB", { exact: true }).textContent(),
            status: "Offline",
          };
          stage = "real reconnect with fresh response paused";
          fixture.sample = "recovery";
          gate.resolve();
          await waitForControlUiGatewayReady(page);
          await expect.poll(() => request("system.info", connection)).toBe(true);
          await expect.poll(() => fixture.collects > 1).toBe(true);
          summaries.revalidation = {
            stale: await metrics.getAttribute("data-stale"),
            caption: await overview.locator(".systems-sample-time").textContent(),
            volume: await overview.getByText("10 GB / 100 GB", { exact: true }).textContent(),
          };
          await screenshot("04-reconnected-fresh-read-pending");
          expect(request("system.info", connection, true), "a fresh sample has not arrived").toBe(
            false,
          );
          expect
            .soft(
              summaries.revalidation,
              "retained measurements must remain last-reported until a new connection sample arrives",
            )
            .toMatchObject({ stale: "true", caption: expect.stringMatching(/^Last reported /) });
          stage = "restored different accepted sample";
          fixture.sample = "restored";
          fixture.recovery.resolve();
          await overview.getByText("12 GB / 100 GB", { exact: true }).waitFor();
          await expect.poll(() => metrics.getAttribute("data-stale")).toBe("false");
          await details.locator("dd").getByText("Online", { exact: true }).waitFor();
          expect(await details.locator(".systems-vital--memory").textContent()).toContain("8.0 GB");
          expect(await details.locator(".systems-vital--load").textContent()).toContain("2.25");
          expect(await page.evaluate(() => performance.timeOrigin)).toBe(documentMark);
          expect(documents).toBe(documentCount);
          expect(new URL(page.url()).pathname).toBe("/systems");
          expect(
            rpc
              .filter((frame) => frame.method === "system.info" && frame.ok === true)
              .every((frame) => frame.valid),
          ).toBe(true);
          expect([...unexpectedMethods]).toEqual([]);
          await screenshot("05-recovered");
          summaries.restored = {
            stale: await metrics.getAttribute("data-stale"),
            volume: await overview.getByText("12 GB / 100 GB", { exact: true }).textContent(),
            detailsVolumeCount: await details.locator(".systems-vital--disk").count(),
            memory: await details.locator(".systems-vital--memory").textContent(),
            load: await details.locator(".systems-vital--load").textContent(),
            sameDocument: true,
          };
          stage = "complete";
        } finally {
          gate.resolve();
          fixture.inventory.resolve();
          fixture.first.resolve();
          fixture.recovery.resolve();
          await writeFile(
            path.join(suite.artifactDir, "audit.json"),
            JSON.stringify(
              {
                stage,
                connection,
                documents,
                summaries,
                rpc,
                pageErrorNames,
                unexpectedMethods: [...unexpectedMethods],
                stageNames,
              },
              null,
              2,
            ) + "\n",
          );
          await suite.closeBrowserContext(context);
        }
      },
    });
  }, 60_000);
});

function desktopRecovery(workspace: import("playwright").Locator) {
  return workspace
    .locator(".systems-desktop")
    .getByRole("heading", { name: "Reconnect to refresh devices or open a desktop.", exact: true });
}
