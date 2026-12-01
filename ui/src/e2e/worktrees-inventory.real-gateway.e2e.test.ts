import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import type { WorktreesListResult } from "../../../packages/gateway-protocol/src/index.js";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "../../../test/helpers/openclaw-test-instance.ts";
import { runQaGatewayFixture } from "../../../test/helpers/qa-gateway-cleanup.ts";
import {
  waitForControlUiGatewayReady,
  waitForControlUiGatewayReconnecting,
} from "../test-helpers/control-ui-e2e-readiness.ts";
import { takeControlUiViewportScreenshot } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const execFileAsync = promisify(execFile);
let instance: OpenClawTestInstance;
const suite = createControlUiE2eSuite({
  name: "Control UI Worktrees inventory with a real Gateway",
  startServerBeforeBrowser: true,
  async startServer() {
    instance = await createOpenClawTestInstance({
      name: "worktrees-inventory",
      env: {
        OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
        VITEST: undefined,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      },
      config: {
        gateway: { mode: "local", bind: "loopback", controlUi: { enabled: true } },
        agents: { defaults: { skipBootstrap: true, heartbeat: { every: "0m" } } },
        cron: { enabled: false },
        hooks: { enabled: false },
        plugins: { enabled: false },
        update: { checkOnStart: false },
      },
    });
    try {
      const repo = path.join(instance.stateDir, "workspace");
      await mkdir(repo, { recursive: true });
      await execFileAsync("git", ["init", "--initial-branch=main"], {
        cwd: repo,
        env: instance.env,
      });
      await instance.startGateway();
      return { baseUrl: `http://127.0.0.1:${instance.port}/`, close: () => instance.cleanup() };
    } catch (error) {
      return await runQaGatewayFixture(
        async () => {
          throw error;
        },
        () => instance.cleanup(),
      );
    }
  },
});

type InventoryRead = {
  connection: number;
  id: string;
  ok?: boolean;
  count?: number;
  delivered?: boolean;
};

suite.define(() => {
  it("does not call the inventory empty before a list result, and recovers after reconnect without reloading", () =>
    suite.withPage(
      { viewport: { width: 1280, height: 900 }, reducedMotion: "reduce", serviceWorkers: "block" },
      async ({ context, page }) => {
        const handoff = await instance.cli(["dashboard", "--json"]);
        if (handoff.code !== 0) {
          throw new Error("Private dashboard handoff failed");
        }
        const browserUrl = new URL(JSON.parse(handoff.stdout).browserUrl);
        expect(browserUrl.origin).toBe(new URL(suite.server.baseUrl).origin);
        browserUrl.pathname = "/worktrees";
        const gatewayUrl = new URL(instance.url);
        const reconnect = Promise.withResolvers<void>();
        const reads: InventoryRead[] = [];
        const otherWorktreeMethods: string[] = [];
        let offline = false;
        let sockets = 0;
        let documentRequests = 0;
        let drop: (() => Promise<void>) | undefined;
        await context.route("**/*", async (route) => {
          const request = route.request();
          if (new URL(request.url()).origin !== browserUrl.origin) {
            await route.abort();
            return;
          }
          documentRequests += Number(request.resourceType() === "document");
          await route.continue();
        });
        await page.routeWebSocket(gatewayUrl.origin + "/**", async (socket) => {
          const connection = ++sockets;
          if (offline) {
            await reconnect.promise;
          }
          const server = socket.connectToServer();
          socket.onMessage((message) => {
            const frame: { method?: string; id: string } = JSON.parse(message.toString());
            if (frame.method === "worktrees.list") {
              reads.push({ connection, id: frame.id });
            } else if (frame.method?.startsWith("worktrees.")) {
              otherWorktreeMethods.push(frame.method);
            }
            server.send(message);
          });
          server.onMessage((message) => {
            const frame: { id?: string; ok?: boolean; payload?: WorktreesListResult } = JSON.parse(
              message.toString(),
            );
            const read = reads.find(
              (candidate) => candidate.connection === connection && candidate.id === frame.id,
            );
            if (read) {
              read.ok = frame.ok;
              read.count = frame.payload?.worktrees?.length;
              if (read === reads[0]) {
                // Drop the browser link after the actual Gateway answers, but before the browser sees that answer.
                drop = () => socket.close({ code: 1012, reason: "Fixture transport interrupted" });
                return;
              }
              read.delivered = true;
            }
            socket.send(message);
          });
        });

        const surface = page.locator("openclaw-worktrees-page");
        const status = surface.locator(".settings-empty");
        const capture = async (file: string) => {
          if (process.env.OPENCLAW_CAPTURE_UI_PROOF !== "1") {
            return;
          }
          const png = await takeControlUiViewportScreenshot(page, surface, [status]);
          await writeFile(path.join(suite.artifactDir, file), png);
        };
        try {
          const response = await page.goto(browserUrl.href);
          expect(response?.ok()).toBe(true);
          await waitForControlUiGatewayReady(page);
          await expect.poll(() => reads[0]?.count).toBe(0);
          expect(reads[0]?.ok).toBe(true);
          await status.waitFor();
          expect
            .soft(await status.textContent(), "before any list reply is delivered")
            .toBe("Loading…");
          await capture("01-first-read-pending.png");

          offline = true;
          if (!drop) {
            throw new Error("No in-flight list to interrupt");
          }
          await drop();
          await waitForControlUiGatewayReconnecting(page);
          expect
            .soft(await status.textContent(), "disconnected before the first inventory snapshot")
            .toBe("Reconnect to load managed worktrees.");
          await capture("02-disconnected.png");

          offline = false;
          reconnect.resolve();
          await waitForControlUiGatewayReady(page);
          await expect
            .poll(() => reads.filter((read) => read.delivered))
            .toEqual([expect.objectContaining({ delivered: true, ok: true, count: 0 })]);
          expect(reads).toHaveLength(2);
          expect(reads[1]?.connection).not.toBe(reads[0]?.connection);
          await surface.getByText("No managed worktrees.", { exact: true }).waitFor();
          expect(documentRequests).toBe(1);
          expect(otherWorktreeMethods).toEqual([]);
          await capture("03-empty-after-reconnect.png");
        } finally {
          reconnect.resolve();
        }
      },
    ));
});
