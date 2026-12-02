import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { createOpenClawTestState } from "../../../src/test-utils/openclaw-test-state.ts";
import { getFreePort } from "../../../src/test-utils/ports.ts";
import { runQaGatewayFixture } from "../../../test/helpers/qa-gateway-cleanup.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { deviceGatewayEnv } from "./device-gateway-env.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Meetings library real Gateway",
  startServerBeforeBrowser: true,
  async startServer() {
    const state = await createOpenClawTestState({
      label: "meetings-library",
      layout: "home",
      env: {
        ...deviceGatewayEnv,
        OPENCLAW_GATEWAY_PASSWORD: undefined,
        OPENCLAW_GATEWAY_TOKEN: undefined,
      },
    });
    try {
      const port = await getFreePort();
      await state.writeConfig({
        gateway: {
          mode: "local",
          auth: { mode: "none" },
          controlUi: { enabled: true, communityInvite: false },
        },
        discovery: { mdns: { mode: "off" } },
        plugins: { enabled: false },
        cron: { enabled: false },
        update: { checkOnStart: false },
        models: { catalogRefresh: { enabled: false } },
        transcripts: { enabled: false },
      });
      const { startGatewayServer } = await import("../../../src/gateway/server.ts");
      const gateway = await startGatewayServer(port, { bind: "loopback", sidecarStartup: "defer" });
      return {
        baseUrl: "http://127.0.0.1:" + port + "/",
        close: () =>
          runQaGatewayFixture(
            () => gateway.close(),
            () => state.cleanup(),
          ),
      };
    } catch (error) {
      return await runQaGatewayFixture(
        async () => {
          throw error;
        },
        () => state.cleanup(),
      );
    }
  },
});

suite.define(() => {
  it("loads before the first connection and reserves reconnect guidance for an interrupted connection", async () => {
    await suite.withPage(
      {
        viewport: { width: 1280, height: 900 },
        locale: "en-US",
        colorScheme: "light",
        serviceWorkers: "block",
      },
      async ({ context, page }) => {
        const base = new URL(suite.server.baseUrl);
        await context.route("**/*", (route) =>
          new URL(route.request().url()).origin === base.origin ? route.continue() : route.abort(),
        );
        const initial = Promise.withResolvers<void>();
        const reconnect = Promise.withResolvers<void>();
        let connections = 0;
        let drop: (() => Promise<void>) | undefined;
        const socketOrigin = new URL(base);
        socketOrigin.protocol = "ws:";
        // Delay the real transport long enough to observe both connection states. No RPC is mocked.
        await page.routeWebSocket(socketOrigin.origin + "/**", async (socket) => {
          const first = ++connections === 1;
          await (first ? initial.promise : reconnect.promise);
          socket.connectToServer();
          if (first) {
            drop = () => socket.close({ code: 1012, reason: "fixture transport interrupted" });
          }
        });
        const view = page.locator("openclaw-meetings-page");
        const empty = view.getByRole("heading", { name: "No meetings yet.", exact: true });
        const disconnected = view.getByText("Reconnect to read meeting transcripts.", {
          exact: true,
        });
        const firstStatus = view.getByText(
          /^(?:Loading meetings…|Reconnect to read meeting transcripts[.])$/u,
        );
        try {
          await page.goto(new URL("meetings", base).href);
          await firstStatus.waitFor();
          const firstCopy = await firstStatus.textContent();
          if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
            const frame = await takeControlUiScreenshotFrame(
              page,
              page.locator("body"),
              [firstStatus],
              { animations: "disabled" },
            );
            await writeFile(path.join(suite.artifactDir, "first-connection.png"), frame.png);
          }
          expect(await empty.count()).toBe(0);
          initial.resolve();
          await empty.waitFor();
          if (!drop) {
            throw new Error("The first real Gateway connection was not observed");
          }
          await drop();
          await disconnected.waitFor();
          expect(await empty.count()).toBe(0);
          reconnect.resolve();
          await empty.waitFor();
          expect(new URL(page.url()).pathname).toBe("/meetings");
          if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
            const frame = await takeControlUiScreenshotFrame(page, page.locator("body"), [empty], {
              animations: "disabled",
            });
            await writeFile(path.join(suite.artifactDir, "recovered-empty.png"), frame.png);
          }
          expect(firstCopy).toBe("Loading meetings…");
        } finally {
          initial.resolve();
          reconnect.resolve();
        }
      },
    );
  }, 90_000);
});
