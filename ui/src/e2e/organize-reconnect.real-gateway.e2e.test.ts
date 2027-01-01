import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import path from "node:path";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import type { GatewayFrame } from "../../../packages/gateway-protocol/src/schema/frames.js";
import { writeOpenAiResponsesText } from "../../../test/helpers/openai-responses-sse.ts";
import type { OpenClawTestInstance } from "../../../test/helpers/openclaw-test-instance.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { ControlUiWebSocketFrames } from "../test-helpers/control-ui-websocket-frames.ts";
import { listenChatProvider, startChatGatewayServer } from "./chat-gateway-server.test-support.ts";
import { pairFixture } from "./chat-lifecycle.test-support.ts";
import { callGateway, createChatGatewayInstance } from "./chat-real-gateway.test-support.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";
import { controlUiSessionUrl, openSessionMenuSubmenu } from "./session-management.test-support.ts";

let instance: OpenClawTestInstance;
const suite = createControlUiE2eSuite({
  name: "Organizing chats and projects while the answer is lost",
  startServerBeforeBrowser: true,
  async startServer() {
    const provider = await listenChatProvider((request, response) => {
      request.resume();
      request.once("end", () =>
        writeOpenAiResponsesText(response, {
          text: "Done.",
          messageId: "organize-message",
          responseId: "organize-response",
        }),
      );
    });
    const server = await startChatGatewayServer(
      () =>
        createChatGatewayInstance({
          name: "organize-reconnect",
          provider: "organize-fixture",
          identity: "Organize fixture",
          model: "echo",
          apiKey: "synthetic-unused-key",
          baseUrl: `http://127.0.0.1:${provider.port}/v1`,
          models: [{ id: "echo", name: "Echo" }],
        }),
      provider.cleanup,
    );
    instance = server.instance;
    return server;
  },
});

type Lost = "answer" | "connection" | "request";

async function loseOnce(page: Page, method: string, lost: Lost) {
  const state = { writes: 0, connections: 0 };
  await page.routeWebSocket(`ws://127.0.0.1:${instance.port}/**`, (socket) => {
    state.connections++;
    const server = socket.connectToServer();
    const frames = new ControlUiWebSocketFrames();
    let lostId: string | undefined;
    const drop = async () => {
      const loss = { code: 3999, reason: "fixture link loss" };
      await server.close(loss);
      await socket.close(loss);
    };
    socket.onMessage((message) => {
      frames.sent(message);
      const frame: GatewayFrame = JSON.parse(String(message));
      if (frame.type === "req" && frame.method === method && ++state.writes === 1) {
        lostId = frame.id;
        if (lost === "request") {
          void drop();
          return;
        }
      }
      server.send(message);
    });
    server.onMessage((message) => {
      const observed = frames.received(message);
      if (!lostId || observed?.responseId !== lostId) {
        socket.send(message);
      } else if (lost === "connection") {
        void drop();
      } else if (observed.complete) {
        socket.send(
          JSON.stringify({
            type: "res",
            id: lostId,
            ok: false,
            error: { code: "UNAVAILABLE", message: "The answer was lost." },
          }),
        );
      }
    });
  });
  return state;
}

async function settled(page: Page, state: { connections: number }, lost: Lost) {
  if (lost !== "answer") {
    await expect.poll(() => state.connections, { timeout: 60_000 }).toBeGreaterThan(1);
    await waitForControlUiGatewayReady(page);
  }
}

function watchUncertain(page: Page) {
  return page
    .getByText(/Couldn’t confirm/u)
    .filter({ visible: true })
    .first()
    .waitFor({ timeout: 15_000 })
    .then(
      () => true,
      () => false,
    );
}

const contextOptions = () => ({
  ...createControlUiE2eContextOptions(),
  serviceWorkers: "allow" as const,
  viewport: { width: 1280, height: 900 },
});

suite.define(() => {
  it.each(["answer", "connection", "request"] as const)(
    "says what became of a chat move after losing the %s",
    async (lost) => {
      await suite.withPage(contextOptions(), async ({ page }) => {
        const key = `agent:main:dashboard:move-${lost}`;
        const label = `Trip plan ${lost}`;
        await callGateway(instance, "sessions.groups.put", { names: ["Later"] });
        await callGateway(instance, "sessions.create", { key, agentId: "main", label });
        const state = await loseOnce(page, "sessions.patch", lost);
        await pairFixture(page, instance);
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, key));
        await waitForControlUiGatewayReady(page);
        const header = page.locator(".chat-pane-cache__pane--visible .chat-pane__header");
        await header.getByRole("button", { name: `Actions for ${label}` }).click();
        await openSessionMenuSubmenu(page, "Move to group");
        const uncertain = watchUncertain(page);
        await header
          .locator("openclaw-chat-header-session-menu")
          .getByRole("menuitemradio", { name: "Later", exact: true })
          .click();
        await expect.poll(() => state.writes, { timeout: 30_000 }).toBeGreaterThan(0);
        if (await Promise.race([uncertain, settled(page, state, lost)])) {
          await page.screenshot({
            path: path.join(suite.artifactDir, `uncertain-${lost}-${Date.now()}.png`),
            animations: "disabled",
          });
        }
        await settled(page, state, lost);
        const moved = page.locator(
          `[data-session-section="category:Later"] [data-session-key="${key}"]`,
        );
        const failed = page.getByText(/Couldn’t move/u).filter({ visible: true });
        try {
          await (lost === "request" ? failed : moved).first().waitFor({ timeout: 30_000 });
          expect(await moved.count()).toBe(lost === "request" ? 0 : 1);
          expect(await failed.count()).toBe(lost === "request" ? 1 : 0);
          expect(await uncertain).toBe(false);
        } finally {
          await page.screenshot({
            path: path.join(suite.artifactDir, `move-${lost}.png`),
            animations: "disabled",
          });
        }
        expect(state.writes).toBe(1);
      });
    },
  );

  it.each(["answer", "connection", "request"] as const)(
    "says what became of a project rename after losing the %s",
    async (lost) => {
      await suite.withPage(contextOptions(), async ({ page }) => {
        const checkout = path.join(instance.homeDir, `checkout-${lost}`);
        mkdirSync(checkout, { recursive: true });
        execFileSync("git", ["init", "-q", checkout]);
        execFileSync("git", [
          "-C",
          checkout,
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=fixture@example.invalid",
          "commit",
          "-q",
          "--allow-empty",
          "-m",
          "initial",
        ]);
        const before = `Garden ${lost}`;
        const after = `Orchard ${lost}`;
        const registered = await instance.cli([
          "gateway",
          "call",
          "projects.register",
          "--json",
          "--params",
          JSON.stringify({ path: checkout, name: before }),
        ]);
        expect(registered.code, registered.stdout + registered.stderr).toBe(0);
        const state = await loseOnce(page, "projects.rename", lost);
        await pairFixture(page, instance);
        await page.goto(`${suite.server.baseUrl}projects`);
        await waitForControlUiGatewayReady(page);
        await page.getByRole("button", { name: `Project actions: ${before}` }).click();
        await page.getByRole("menuitem", { name: "Rename" }).click();
        const field = page.locator(".input-dialog").getByRole("textbox");
        await field.fill(after);
        const uncertain = watchUncertain(page);
        await field.press("Enter");
        await expect.poll(() => state.writes, { timeout: 30_000 }).toBeGreaterThan(0);
        if (await Promise.race([uncertain, settled(page, state, lost)])) {
          await page.screenshot({
            path: path.join(suite.artifactDir, `uncertain-${lost}-${Date.now()}.png`),
            animations: "disabled",
          });
        }
        await settled(page, state, lost);
        const expected = lost === "request" ? before : after;
        const failed = page.getByText(/Couldn’t rename/u).filter({ visible: true });
        try {
          await page
            .getByRole("button", { name: `Project actions: ${expected}` })
            .waitFor({ timeout: 30_000 });
          if (lost === "request") {
            await failed.first().waitFor({ timeout: 30_000 });
          }
          expect(await failed.count()).toBe(lost === "request" ? 1 : 0);
          expect(await uncertain).toBe(false);
        } finally {
          await page.screenshot({
            path: path.join(suite.artifactDir, `rename-${lost}.png`),
            animations: "disabled",
          });
        }
        expect(state.writes).toBe(1);
      });
    },
  );
});
