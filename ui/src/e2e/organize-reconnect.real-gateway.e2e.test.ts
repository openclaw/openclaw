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

async function gatewayCall(method: string, params: object) {
  const result = await instance.cli([
    "gateway",
    "call",
    method,
    "--json",
    "--params",
    JSON.stringify(params),
  ]);
  expect(result.code, result.stdout + result.stderr).toBe(0);
  return JSON.parse(result.stdout);
}

async function savedCategory(key: string): Promise<unknown> {
  return (await gatewayCall("sessions.describe", { key })).session?.category;
}

async function registerProject(directory: string, name: string) {
  const checkout = path.join(instance.homeDir, `checkout-${directory}`);
  mkdirSync(checkout, { recursive: true });
  execFileSync("git", ["init", "-q", checkout]);
  const author = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"];
  execFileSync("git", [
    "-C",
    checkout,
    ...author,
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "initial",
  ]);
  await gatewayCall("projects.register", { path: checkout, name });
}

const contextOptions = () => ({
  ...createControlUiE2eContextOptions(),
  serviceWorkers: "allow" as const,
  viewport: { width: 1280, height: 900 },
});

suite.define(() => {
  it.each(["answer", "connection", "request"] as const)(
    "finishes a chat move after losing the %s",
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
          await moved.first().waitFor({ timeout: 30_000 });
          await expect
            .poll(() => state.writes, { timeout: 30_000 })
            .toBe(lost === "connection" ? 1 : 2);
          await expect.poll(() => savedCategory(key), { timeout: 30_000 }).toBe("Later");
          expect(await moved.count()).toBe(1);
          expect(await failed.count()).toBe(0);
          expect(await uncertain).toBe(false);
        } finally {
          await page.screenshot({
            path: path.join(suite.artifactDir, `move-${lost}.png`),
            animations: "disabled",
          });
        }
        expect(state.writes).toBe(lost === "connection" ? 1 : 2);
      });
    },
  );

  it.each(["answer", "connection", "request"] as const)(
    "finishes a project rename after losing the %s",
    async (lost) => {
      await suite.withPage(contextOptions(), async ({ page }) => {
        const before = `Garden ${lost}`;
        const after = `Orchard ${lost}`;
        await registerProject(`rename-${lost}`, before);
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
        const failed = page.getByText(/Couldn’t rename/u).filter({ visible: true });
        try {
          await page
            .getByRole("button", { name: `Project actions: ${after}` })
            .waitFor({ timeout: 30_000 });
          await expect
            .poll(() => state.writes, { timeout: 30_000 })
            .toBe(lost === "request" ? 2 : 1);
          expect(await failed.count()).toBe(0);
          await page.reload();
          await waitForControlUiGatewayReady(page);
          await page
            .getByRole("button", { name: `Project actions: ${after}` })
            .waitFor({ timeout: 30_000 });
          expect(await uncertain).toBe(false);
        } finally {
          await page.screenshot({
            path: path.join(suite.artifactDir, `rename-${lost}.png`),
            animations: "disabled",
          });
        }
        expect(state.writes).toBe(lost === "request" ? 2 : 1);
      });
    },
  );

  it.each(["answer", "connection", "request"] as const)(
    "finishes removing a project after losing the %s",
    async (lost) => {
      await suite.withPage(contextOptions(), async ({ page }) => {
        const name = `Shed ${lost}`;
        await registerProject(`remove-${lost}`, name);
        const state = await loseOnce(page, "projects.remove", lost);
        await pairFixture(page, instance);
        await page.goto(`${suite.server.baseUrl}projects`);
        await waitForControlUiGatewayReady(page);
        const row = page.getByRole("button", { name: `Project actions: ${name}` });
        await row.click();
        await page.getByRole("menuitem", { name: /^Remove/u }).click();
        await page
          .getByRole("alertdialog")
          .or(page.getByRole("dialog"))
          .getByRole("button", { name: "Remove", exact: true })
          .click();
        await expect.poll(() => state.writes, { timeout: 30_000 }).toBeGreaterThan(0);
        await settled(page, state, lost);
        try {
          await expect
            .poll(() => state.writes, { timeout: 30_000 })
            .toBe(lost === "request" ? 2 : 1);
          await row.waitFor({ state: "detached", timeout: 30_000 });
          expect(
            await page
              .getByText(/Couldn’t (?:remove|confirm)/u)
              .filter({ visible: true })
              .count(),
          ).toBe(0);
          await page.reload();
          await waitForControlUiGatewayReady(page);
          await page.getByText("Agent workspaces").first().waitFor({ timeout: 30_000 });
          expect(await row.count()).toBe(0);
        } finally {
          await page.screenshot({
            path: path.join(suite.artifactDir, `remove-${lost}.png`),
            animations: "disabled",
          });
        }
        expect(state.writes).toBe(lost === "request" ? 2 : 1);
      });
    },
  );
});
