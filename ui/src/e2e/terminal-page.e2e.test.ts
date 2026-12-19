import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { createControlUiE2eArtifactDir } from "../test-helpers/control-ui-e2e-artifacts.ts";
import { defaultControlUiFeatureMethods } from "../test-helpers/control-ui-e2e-defaults.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { rasterizeProofAnnotations } from "../test-helpers/proof-annotations.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { nativeAuth, terminalSession } from "./workspace-terminal.test-support.ts";

const suite = createControlUiE2eSuite({ name: "main terminal page" });

suite.define(() => {
  it("scrolls retained terminal output with a touch drag without sending input", async () => {
    await suite.withPage(
      { hasTouch: true, viewport: { width: 390, height: 844 } },
      async ({ page }) => {
        const session = terminalSession("replay", { title: "Replay" });
        const gateway = await installMockGateway(page, {
          terminalEnabled: true,
          featureMethods: [...defaultControlUiFeatureMethods, "terminal.open"],
          methodResponses: {
            "terminal.attach": { ...session, buffer: "", seq: 0 },
            "terminal.list": { sessions: [{ ...session, attached: true, createdAtMs: 1 }] },
          },
        });
        await page.goto(new URL("terminal/replay", suite.server.baseUrl).href);
        const terminal = page.locator("openclaw-terminal-page");
        const canvas = terminal.locator(".tp-host canvas:visible").first();
        await canvas.waitFor();
        const bounds = await canvas.boundingBox();
        if (!bounds) {
          throw new Error("Missing retained output canvas");
        }
        const clip = { x: bounds.x + 4, y: bounds.y + 2, width: 190, height: 160 };
        const capture = () => page.screenshot({ clip, animations: "disabled" });
        const empty = await capture();
        const data = Array.from(
          { length: 180 },
          (_, i) => "Retained line " + String(i + 1).padStart(3, "0"),
        ).join("\r\n");
        await gateway.emitGatewayEvent("terminal.data", {
          sessionId: session.sessionId,
          seq: data.length,
          data,
        });
        await gateway.emitGatewayEvent("terminal.exit", {
          sessionId: session.sessionId,
          reason: "process_exit",
          exitCode: 17,
          signal: null,
        });
        await terminal.getByText("exited (17)", { exact: true }).waitFor();
        await expect.poll(async () => (await capture()).equals(empty)).toBe(false);
        const before = await capture();
        const touch = await page.context().newCDPSession(page);
        const x = Math.round(bounds.x + bounds.width / 2);
        const y = Math.round(bounds.y + bounds.height / 3);
        const swipe = async (direction: 1 | -1) => {
          const start = direction === 1 ? y : y + 180;
          await touch.send("Input.dispatchTouchEvent", {
            type: "touchStart",
            touchPoints: [{ x, y: start }],
          });
          for (const offset of [30, 60, 90, 120, 150, 180]) {
            await touch.send("Input.dispatchTouchEvent", {
              type: "touchMove",
              touchPoints: [{ x, y: start + offset * direction }],
            });
          }
          await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        };
        try {
          await swipe(1);
          await expect.poll(async () => (await capture()).equals(before)).toBe(false);
          await swipe(-1);
          await expect.poll(async () => (await capture()).equals(before)).toBe(true);
        } finally {
          await touch.detach();
        }
        expect(await gateway.getRequests("terminal.input")).toHaveLength(0);
      },
    );
  });

  it("returns to the sessions button on a phone and keeps the desktop picker on resize", async () => {
    await suite.withPage(
      { serviceWorkers: "block", viewport: { width: 390, height: 844 } },
      async ({ page }) => {
        const current = terminalSession("workspace", {
          title: "Workspace",
          cwd: "/workspace/site",
        });
        const previewName = "Preview · international release documentation · German";
        const other = terminalSession("preview", {
          title: previewName,
          agentId: "preview-worker",
          cwd: "/workspace/preview",
        });
        const gateway = await installMockGateway(page, {
          terminalEnabled: true,
          featureMethods: [...defaultControlUiFeatureMethods, "terminal.open"],
          methodResponses: {
            "agents.list": {
              defaultId: "main",
              mainKey: "main",
              scope: "per-sender",
              agents: [
                { id: "main", name: "Workspace Assistant" },
                { id: "preview-worker", name: "Release Engineering" },
                { id: "release-worker", name: "Release Engineering" },
              ],
            },
            "terminal.open": current,
            "terminal.list": {
              sessions: [
                { ...current, attached: true, createdAtMs: 1 },
                { ...other, attached: false, createdAtMs: 2 },
                {
                  ...terminalSession("release", { agentId: "release-worker" }),
                  attached: false,
                  createdAtMs: 3,
                },
                {
                  ...terminalSession("archive", { agentId: "retired-worker" }),
                  attached: false,
                  createdAtMs: 4,
                },
              ],
            },
            "terminal.attach": { ...other, buffer: "Preview ready.\r\n", seq: 16 },
          },
        });
        await page.goto(`${suite.server.baseUrl}terminal`);
        const terminal = page.locator("openclaw-terminal-page");
        await gateway.waitForRequest("terminal.open");
        const sessions = terminal.getByRole("button", { name: "Terminal sessions", exact: true });
        const picker = terminal.getByRole("region", { name: "Terminal sessions" });
        const back = picker.getByRole("button", { name: "Back", exact: true });
        await sessions.click();
        const name = picker.getByText(previewName, { exact: true });
        await name.waitFor();
        await picker.getByText("Workspace Assistant · /workspace/site", { exact: true }).waitFor();
        await picker
          .getByText("Release Engineering (preview-worker) · /workspace/preview", { exact: true })
          .waitFor();
        await picker
          .getByText("Release Engineering (release-worker) · /workspace", { exact: true })
          .waitFor();
        await picker.getByText("retired-worker · /workspace", { exact: true }).waitFor();
        await page.evaluate(() => document.fonts.ready.then(() => {}));
        expect(
          await name.evaluate((label) => {
            const text = document.createRange();
            text.selectNodeContents(label);
            const bounds = label.getBoundingClientRect();
            return [...text.getClientRects()].every(
              (line) => line.left >= bounds.left - 1 && line.right <= bounds.right + 1,
            );
          }),
          "the distinguishing end of the terminal title stays inside the picker row",
        ).toBe(true);
        await page.keyboard.press("Escape");
        expect(await picker.isVisible()).toBe(false);
        expect(await sessions.evaluate((el) => el === document.activeElement)).toBe(true);
        await sessions.click();
        await back.click();
        expect(await sessions.evaluate((el) => el === document.activeElement)).toBe(true);
        await sessions.click();
        await picker.getByRole("button", { name: /Preview/ }).click();
        expect((await gateway.waitForRequest("terminal.attach")).params).toMatchObject({
          sessionId: other.sessionId,
        });
        await terminal.getByRole("tab", { name: previewName, selected: true }).waitFor();
        expect(await picker.isVisible()).toBe(false);
        await page.setViewportSize({ width: 1440, height: 900 });
        await sessions.click();
        await picker.locator("summary").waitFor();
        expect(await back.count()).toBe(0);
        expect(await gateway.getRequests("terminal.input")).toHaveLength(0);
      },
    );
  });
  it("lists the current shell on connection and keeps it visible during refresh", async () => {
    await suite.withPage(
      { serviceWorkers: "block", viewport: { width: 1280, height: 900 } },
      async ({ page }) => {
        await nativeAuth(page, "synthetic-terminal-auth");
        const gateway = await installMockGateway(page, {
          deferredMethods: ["connect", "terminal.open"],
          terminalEnabled: true,
          featureMethods: [...defaultControlUiFeatureMethods, "terminal.open"],
        });
        await page.goto(new URL("/terminal", suite.server.baseUrl).toString());
        await gateway.waitForRequest("connect");
        const content = page.locator("openclaw-terminal-page");
        expect(
          await page
            .getByText("The terminal is unavailable.", { exact: true })
            .filter({ visible: true })
            .count(),
        ).toBe(0);
        expect(await gateway.getRequests("terminal.open")).toHaveLength(0);
        expect(
          await content.getByRole("button", { name: "New session", exact: true }).count(),
        ).toBe(0);
        expect(await content.locator(":scope > openclaw-panel-loading-skeleton").count()).toBe(1);
        await gateway.resolveDeferred("connect");
        await gateway.waitForRequest("terminal.open");
        expect(
          await page
            .getByText("The terminal is unavailable.", { exact: true })
            .filter({ visible: true })
            .count(),
        ).toBe(0);
        expect(await gateway.getRequests("terminal.open")).toHaveLength(1);
        await page.locator("openclaw-terminal-page .tp").waitFor();
        expect(
          await page.locator("openclaw-terminal-page > openclaw-panel-loading-skeleton").count(),
        ).toBe(0);
        await gateway.resolveDeferred("terminal.open");
        const current = content.locator(".tp-session.is-current");
        await current.waitFor({ timeout: 5_000 });
        expect(await content.locator(".tp-session-empty").count()).toBe(0);
        const after = await gateway.deferNext("terminal.list");
        await content.getByRole("button", { name: "Refresh", exact: true }).click();
        await gateway.waitForRequest("terminal.list", { after });
        expect(await current.isVisible()).toBe(true);
        expect(await content.locator(".tp-session-menu [data-panel-skeleton]").count()).toBe(0);
        await gateway.resolveDeferred("terminal.list");
        await current.click();
        await content.locator(".tp-composer input").waitFor();
      },
    );
  });
  it("shows composer focus on its frame instead of an input outline", async () => {
    await suite.withPage({ viewport: { width: 1280, height: 800 } }, async ({ page }) => {
      const session = terminalSession("replay", { title: "Replay" });
      await installMockGateway(page, {
        terminalEnabled: true,
        featureMethods: [...defaultControlUiFeatureMethods, "terminal.open"],
        methodResponses: {
          "terminal.attach": { ...session, buffer: "", seq: 0 },
          "terminal.list": { sessions: [{ ...session, attached: true, createdAtMs: 1 }] },
        },
      });
      await page.goto(new URL("terminal/replay", suite.server.baseUrl).href);
      const composer = page.locator("openclaw-terminal-page .tp-composer");
      const input = composer.locator("input");
      await input.waitFor();
      const restingBorder = await composer.evaluate((form) => getComputedStyle(form).borderColor);
      await input.click();
      await expect.poll(() => input.evaluate((el) => el.matches(":focus-visible"))).toBe(true);

      if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
        const surface = page.locator("openclaw-terminal-page");
        const viewport = page.viewportSize()!;
        for (const scheme of ["light", "dark"] as const) {
          await page.emulateMedia({ colorScheme: scheme });
          const frame = await takeControlUiScreenshotFrame(page, surface, [composer], {
            animations: "disabled",
            elements: [composer],
          });
          const rect = frame.elements[0]!.bounds;
          const annotation = {
            viewport,
            scale: await page.evaluate(() => window.devicePixelRatio),
            annotations: [
              {
                kind: "outline" as const,
                rect,
                text: "Focused terminal composer",
                labelAt: { x: rect.x, y: rect.y - 72 },
                color: "#2563eb",
              },
            ],
          };
          const prefix = path.join(suite.artifactDir, `composer-focus-${scheme}`);
          await writeFile(`${prefix}-clean.png`, frame.png);
          await writeFile(
            `${prefix}-annotated.png`,
            await rasterizeProofAnnotations(suite.browser, { ...annotation, image: frame.png }),
          );
        }
        await page.emulateMedia({ colorScheme: "light" });
        console.log(`Terminal composer proof: ${suite.artifactDir}`);
      }

      expect(await input.evaluate((el) => getComputedStyle(el).outlineStyle)).toBe("none");
      expect(await composer.evaluate((form) => getComputedStyle(form).borderColor)).not.toBe(
        restingBorder,
      );
    });
  });
  it.each([
    { reason: "disabled", terminalEnabled: false, operatorScopes: ["operator.admin"] },
    { reason: "non-admin", terminalEnabled: true, operatorScopes: ["operator.read"] },
  ])("shows recovery when the terminal is $reason", async (scenario) => {
    await suite.withPage({ serviceWorkers: "block" }, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        ...scenario,
        featureMethods: [...defaultControlUiFeatureMethods, "terminal.open"],
      });
      await page.goto(`${suite.server.baseUrl}terminal`);
      await waitForControlUiGatewayReady(page);
      await page.locator("openclaw-terminal-page").waitFor();
      const artifactDir = createControlUiE2eArtifactDir(`terminal-page-${scenario.reason}`);
      await page.screenshot({ path: path.join(artifactDir, "unavailable.png") });

      const content = page.locator("openclaw-terminal-page");
      await content.getByText("The terminal is unavailable.").waitFor();
      expect(await gateway.getRequests("terminal.open")).toHaveLength(0);
      await content.getByRole("button", { name: "New session", exact: true }).click();
      await page.waitForURL(`${suite.server.baseUrl}new`);
      await page.locator(".agent-chat__composer-combobox textarea").waitFor();
    });
  });
});
