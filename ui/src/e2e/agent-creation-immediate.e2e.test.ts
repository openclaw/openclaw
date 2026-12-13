import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { createControlUiE2eArtifactDir } from "../test-helpers/control-ui-e2e-artifacts.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import {
  controlUiBundledSettingsStorageKey,
  defaultControlUiFeatureMethods,
  installMockGateway,
  waitForControlUiRoute,
} from "../test-helpers/control-ui-e2e.ts";
import { getInitialHistoryRequests } from "./chat-initial-history.test-support.ts";
import { controlUiE2eBuiltModuleRequest } from "./control-ui-built-module.test-support.ts";
import {
  createControlUiE2eSuite,
  holdModuleResponse,
} from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Control UI immediate agent creation" });
const creationStatus = "Creating new agent";
const previousMessage = "Synthetic Harbor conversation before agent creation.";
const pendingSelector = 'openclaw-pending-session-create[aria-hidden="false"]';
const pageOptions = {
  locale: "en-US",
  serviceWorkers: "block" as const,
  viewport: { width: 1440, height: 1000 },
};

async function openCreationDialog(page: Page) {
  await page.goto(`${suite.server.baseUrl}chat`);
  await waitForControlUiRoute(page, { routeId: "chat" });
  const sidebar = page.locator("openclaw-app-sidebar");
  await sidebar.locator(".sidebar-agent-card__main").click();
  await sidebar.locator('[data-value="command:new-agent"]').click();
  const dialog = page.locator(".agent-create-dialog");
  await dialog.waitFor({ state: "visible" });
  return dialog;
}

suite.define(() => {
  it("keeps the creation dialog stable when selecting Blobster presets", async () => {
    await suite.withPage(pageOptions, async ({ page }) => {
      await page.addInitScript(() => {
        // oxlint-disable-next-line typescript/unbound-method -- The intercepted image remains the receiver via .call(this).
        const decode = HTMLImageElement.prototype.decode;
        HTMLImageElement.prototype.decode = function () {
          const result = decode.call(this);
          return this.src.startsWith("data:image/svg+xml")
            ? result.then(
                () =>
                  new Promise<void>((resolve) => {
                    setTimeout(resolve, 500);
                  }),
              )
            : result;
        };
      });
      await installMockGateway(page, {
        assistantName: "Harbor",
        methodResponses: { "config.get": { exists: true, valid: true, sourceConfig: {} } },
      });
      const dialog = await openCreationDialog(page);
      expect(await dialog.evaluate((form) => form.closest("dialog")?.open)).toBe(true);
      const name = dialog.locator('input[name="name"]');
      await name.fill("Harbor guide");
      const presets = dialog.locator(".avatar-picker__preset");
      await presets.first().click();
      await expect.poll(() => presets.first().getAttribute("aria-pressed")).toBe("true");
      await page.waitForTimeout(250); // Let the opening animation finish before measuring selection.

      const bounds = () =>
        dialog.evaluate((modal) => {
          const rect = modal.getBoundingClientRect();
          return { top: Math.round(rect.top), height: Math.round(rect.height) };
        });
      const before = await bounds();
      await presets.nth(1).click();
      await dialog.locator('.avatar-picker__status[role="status"]').waitFor({ state: "attached" });
      const during = await bounds();
      await expect.poll(() => presets.nth(1).getAttribute("aria-pressed")).toBe("true");
      const after = await bounds();
      expect(await name.inputValue()).toBe("Harbor guide");
      const frames = [before, during, after];
      for (const dimension of ["height", "top"] as const) {
        const values = frames.map((frame) => frame[dimension]);
        expect(Math.max(...values) - Math.min(...values)).toBeLessThanOrEqual(1);
      }
    });
  });

  it("keeps a refused inheritance choice editable and retries with an explicit restricted preset", async () => {
    await suite.withPage(pageOptions, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        assistantName: "Harbor",
        methodResponses: { "config.get": { exists: true, valid: true, sourceConfig: {} } },
      });
      const dialog = await openCreationDialog(page);
      const name = dialog.locator('input[name="name"]');
      const access = dialog.getByRole("combobox");
      const submit = dialog.locator('button[type="submit"]');
      await name.fill("Contributor");
      expect(await access.inputValue()).toBe("");
      if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
        const dir = createControlUiE2eArtifactDir("agent-create-gateway-defaults");
        await writeFile(
          path.join(dir, "omitted.png"),
          await dialog.screenshot({ animations: "disabled" }),
        );
      }
      await access.selectOption("inherit-main");
      await gateway.deferNext("agents.create");
      await submit.click();
      const first = await gateway.waitForRequest("agents.create");
      expect(first.params).toMatchObject({ accessPreset: "inherit-main" });
      const message = "Cannot inherit tools.elevated; create restricted and configure explicitly.";
      await gateway.rejectDeferred("agents.create", { code: "INVALID_REQUEST", message });
      await dialog.getByRole("alert").getByText(message, { exact: true }).waitFor();
      expect(await name.inputValue()).toBe("Contributor");
      if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
        const artifacts = createControlUiE2eArtifactDir("agent-create-portability");
        const frame = await takeControlUiScreenshotFrame(page, page.locator(".shell"), [dialog], {
          animations: "disabled",
          elements: [dialog],
        });
        await writeFile(path.join(artifacts, "refused.png"), frame.elements[0]!.png);
      }
      await access.selectOption("restricted");
      await gateway.deferNext("agents.create");
      await submit.click();
      await expect.poll(async () => (await gateway.getRequests("agents.create")).length).toBe(2);
      const retry = (await gateway.getRequests("agents.create"))[1];
      expect(retry?.params).toMatchObject({ name: "Contributor", accessPreset: "restricted" });
      await dialog.waitFor({ state: "hidden" });
    });
  });

  it.each(["dismissed", "uncertain"] as const)(
    "keeps a %s creation error visible as a toast",
    async (scenario) => {
      await suite.withPage(pageOptions, async ({ page }) => {
        const gateway = await installMockGateway(page, {
          assistantName: "Harbor",
          methodResponses: { "config.get": { exists: true, valid: true, sourceConfig: {} } },
        });
        const dialog = await openCreationDialog(page);
        await dialog.locator('input[name="name"]').fill("Contributor");
        await dialog.getByRole("combobox").selectOption("inherit-main");
        await gateway.deferNext("agents.create");
        const submit = dialog.locator('button[type="submit"]');
        await submit.click();
        await gateway.waitForRequest("agents.create");
        expect(await submit.isDisabled()).toBe(true);
        if (scenario === "dismissed") {
          await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
          await dialog.waitFor({ state: "hidden" });
        } else {
          await gateway.setMethodResponse("config.get", { exists: false, valid: false });
        }
        const message =
          "Cannot inherit tools.elevated; create restricted and configure explicitly.";
        await gateway.rejectDeferred("agents.create", { code: "INVALID_REQUEST", message });
        const toast = page.locator(".app-toast").filter({
          hasText:
            scenario === "dismissed" ? message : "hasn’t confirmed whether your agent was saved",
        });
        await toast.waitFor({ state: "visible" });
        await dialog.waitFor({ state: "hidden" });
        expect(await gateway.getRequests("agents.create")).toHaveLength(1);
        if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
          const artifacts = createControlUiE2eArtifactDir("creation-toast-" + scenario);
          await writeFile(
            path.join(artifacts, "toast.png"),
            await toast.screenshot({ animations: "disabled" }),
          );
        }
      });
    },
  );
  it("keeps its height as avatar tabs change and generates through the footer", async () => {
    await suite.withPage(pageOptions, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        assistantName: "Harbor",
        featureMethods: [...defaultControlUiFeatureMethods, "agents.avatar.generate"],
        methodResponses: {
          "config.get": { exists: true, valid: true, sourceConfig: {} },
          "agents.avatar.generate": {
            name: "Sky helper",
            description: "A friendly blue avatar.",
            svg: '<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96"><circle cx="48" cy="48" r="44" fill="#4488ff"/></svg>',
          },
        },
      });
      const dialog = await openCreationDialog(page);
      await expect
        .poll(() => dialog.evaluate((element) => element.closest("dialog")?.dataset.phase))
        .toBe("open");
      const initialHeight = await dialog.evaluate(
        (element) => element.getBoundingClientRect().height,
      );
      const assertStableHeight = async () => {
        const height = await dialog.evaluate((element) => element.getBoundingClientRect().height);
        expect(Math.abs(height - initialHeight)).toBeLessThanOrEqual(1);
      };

      await dialog.getByRole("button", { name: "Generate", exact: true }).first().click();
      await assertStableHeight();
      expect(await dialog.locator(".avatar-picker__preview").count()).toBe(0);
      const action = dialog.locator(".agent-create-dialog__actions button").last();
      await expect.poll(() => action.textContent()).toBe("Generate");
      await dialog.locator("textarea").fill("A friendly blue guide");
      await action.click();
      await expect
        .poll(async () => (await gateway.getRequests("agents.avatar.generate")).length)
        .toBe(1);
      await expect.poll(() => action.textContent()).toBe("Save");
      const reset = dialog.locator(".agent-create-dialog__actions button").first();
      const preview = dialog.locator(".agent-create-dialog__preview img");
      await expect.poll(() => reset.textContent()).toBe("Reset");
      await expect.poll(() => preview.count()).toBe(1);
      await assertStableHeight();

      await reset.click();
      await expect.poll(() => dialog.locator("textarea").inputValue()).toBe("");
      await expect.poll(() => preview.count()).toBe(0);
      await expect.poll(() => action.textContent()).toBe("Generate");
      await assertStableHeight();

      await dialog.getByRole("button", { name: "Upload", exact: true }).click();
      await assertStableHeight();
      await dialog.getByRole("button", { name: "Blobster", exact: true }).click();
      await assertStableHeight();
    });
  });

  it("prepares creation from the cold selector and immediately paints its own pending chat before admission", async () => {
    await suite.withPage(pageOptions, async ({ page }) => {
      await page.addInitScript(
        ({ key }) => localStorage.setItem(key, JSON.stringify({ sidebarAgentsMode: "chip" })),
        { key: controlUiBundledSettingsStorageKey(suite.server.baseUrl) },
      );
      const gateway = await installMockGateway(page, {
        assistantName: "Harbor",
        historyMessages: [{ role: "assistant", content: previousMessage }],
        methodResponses: {
          "config.get": { exists: true, valid: true, sourceConfig: {} },
        },
      });
      const renderer = await holdModuleResponse(
        page,
        controlUiE2eBuiltModuleRequest("ui/src/pages/chat/pending-session-create.tsx"),
      );
      await page.goto(`${suite.server.baseUrl}chat`);
      await waitForControlUiRoute(page, { routeId: "chat" });
      const originalPane = page.locator('openclaw-chat-pane[aria-hidden="false"]');
      await originalPane.getByText(previousMessage, { exact: true }).waitFor();
      const originalUrl = page.url();
      const historySubscriptions = await getInitialHistoryRequests(gateway);
      const sidebar = page.locator("openclaw-app-sidebar");
      const selectorButton = sidebar.locator(".sidebar-agent-card__main");
      await selectorButton.click();
      await renderer.request;
      const selector = sidebar.locator(".sidebar-agent-menu");
      const create = selector.locator('[data-value="command:new-agent"]');
      // A ready Create action must already own the renderer; clicking cannot wait on this chunk.
      expect(await create.count()).toBe(0);
      renderer.release();
      await create.waitFor({ state: "visible" });
      await gateway.deferNext("agents.create");

      await create.click();
      const dialog = page.locator(".agent-create-dialog");
      await dialog.waitFor({ state: "visible" });
      await dialog.locator('input[name="name"]').fill("New agent");
      const submit = dialog.locator('button[type="submit"]');
      const proofTime = Date.now();
      if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
        await page.clock.setFixedTime(proofTime);
      }

      const [firstPaint] = await Promise.all([
        page.evaluate(
          ({ pending, text, originalPath }) =>
            new Promise<{ elapsedMs: number; previousPanePresented: boolean }>((resolve) => {
              const started = performance.now();
              const sample = () => {
                const host = document.querySelector(pending);
                const status = host?.querySelector(".chat-working-indicator__status > span");
                const elapsedMs = performance.now() - started;
                const presented =
                  host &&
                  getComputedStyle(host).opacity === "1" &&
                  status?.textContent?.trim() === text &&
                  status.getBoundingClientRect().height > 0 &&
                  location.pathname !== originalPath &&
                  !document.querySelector(".sidebar-agent-menu");
                if (presented || elapsedMs >= 5_000) {
                  resolve({
                    elapsedMs: presented ? elapsedMs : -1,
                    previousPanePresented:
                      document.querySelector('openclaw-chat-pane[aria-hidden="false"]') !== null,
                  });
                  return;
                }
                requestAnimationFrame(sample);
              };
              sample();
            }),
          {
            pending: pendingSelector,
            text: creationStatus,
            originalPath: new URL(originalUrl).pathname,
          },
        ),
        submit.click(),
      ]);
      // This bounds automation-to-painted-pending-state time, before provider/persistence work.
      expect(firstPaint.elapsedMs).toBeGreaterThanOrEqual(0);
      expect(firstPaint.elapsedMs).toBeLessThan(5_000);
      expect(firstPaint.previousPanePresented).toBe(false);
      if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
        await page.clock.setFixedTime(proofTime + 4_000);
        const pending = page.locator(pendingSelector);
        const status = pending.locator(".chat-working-indicator__status");
        await expect.poll(() => status.textContent()).toContain("4s");
        const artifacts = createControlUiE2eArtifactDir("agent-creation-status-copy");
        const frame = await takeControlUiScreenshotFrame(page, page.locator(".shell"), [status], {
          animations: "disabled",
          elements: [pending.locator(".chat-working-indicator")],
        });
        await writeFile(path.join(artifacts, "creation.png"), frame.png);
        await writeFile(path.join(artifacts, "creation-status.png"), frame.elements[0]!.png);
        console.log("Creation copy proof:", artifacts);
      }
      const request = await gateway.waitForRequest("agents.create");
      if (
        !request.params ||
        typeof request.params !== "object" ||
        !("agentId" in request.params) ||
        typeof request.params.agentId !== "string"
      ) {
        throw new Error("Expected the pending agent's stable identity");
      }
      expect(request.params).toEqual({
        name: "New agent",
        agentId: request.params.agentId,
        onboarding: true,
        locale: "en",
      });
      const agentId = request.params.agentId;
      expect(new URL(page.url()).pathname).toBe(`/chat/${agentId}`);
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
      expect(await getInitialHistoryRequests(gateway)).toEqual(historySubscriptions);
      await selectorButton.click();
      const firstAgent = selector.locator('[data-value^="agent:"]').first();
      await expect.poll(() => firstAgent.getAttribute("data-value")).toBe(`agent:${agentId}`);
      expect(await firstAgent.textContent()).toContain("New agent");
      expect(await firstAgent.textContent()).not.toContain(agentId);
      expect(await firstAgent.getAttribute("aria-disabled")).toBe("true");
      await page.keyboard.press("Escape");
      await gateway.rejectDeferred("agents.create", {
        code: "UNAVAILABLE",
        message: "Synthetic inference unavailable",
      });
      await expect.poll(() => page.url()).toBe(originalUrl);
      await originalPane.getByText(previousMessage, { exact: true }).waitFor();
      expect(await page.locator("openclaw-pending-session-create").count()).toBe(0);
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
      expect(await getInitialHistoryRequests(gateway)).toEqual(historySubscriptions);
      await selectorButton.click();
      await selector.waitFor({ state: "visible" });
      expect(await selector.locator(`[data-value="agent:${agentId}"]`).count()).toBe(0);
    });
  });
});
