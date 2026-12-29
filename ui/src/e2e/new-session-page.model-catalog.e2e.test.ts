import { expect, it } from "vitest";
import type { ModelCatalogEntry } from "../api/types.ts";
import { finishElementAnimations } from "../test-helpers/animations.ts";
import { observeLayoutShifts } from "../test-helpers/control-ui-layout-shift.ts";
import { revealChatModelOption } from "../test-helpers/select-picker-e2e.ts";
import { createControlUiE2eContextOptions } from "./control-ui-e2e-suite.test-support.ts";
import { catalogModel } from "./model-catalog-fixtures.test-support.ts";
import {
  NEW_SESSION_MODEL_CATALOG,
  captureUiProof,
  createNewSessionPageE2eSuite,
  installMockGateway,
  pollText,
  pollAttribute,
  pollCount,
} from "./new-session-page.test-support.ts";
import { unavailableError, pollVisible, pollFocused } from "./new-session-shard.test-support.ts";

const suite = createNewSessionPageE2eSuite();
const luna: ModelCatalogEntry = catalogModel("openai", "gpt-5.6-luna", "GPT-5.6 Luna");

suite.define(() => {
  it.each([400, 820, 1280])(
    "keeps the loading placeholders through staggered agent and catalog replies at %s px",
    async (width) => {
      await suite.withPage(
        { viewport: { width, height: 900 }, reducedMotion: "reduce" },
        async ({ page }) => {
          const gateway = await installMockGateway(page, {
            heldMethods: ["agents.list", "models.list"],
          });
          await page.goto(suite.server.baseUrl + "new");
          await gateway.waitForRequest("agents.list");
          const composer = page.locator(".new-session-page__composer");
          const trigger = composer.locator("[data-chat-model-select]");
          const label = trigger.locator(".chat-controls__inline-select-label");
          const effort = composer.locator(".chat-controls__effort-trigger");
          const chevrons = composer.locator(
            ".chat-controls__model-settings .chat-controls__inline-select-chevron:visible",
          );
          const actions = composer.locator(".agent-chat__composer-actions");
          await trigger.waitFor();
          await page.evaluate(() => document.fonts.ready);
          await captureUiProof(suite, page, `model-defaults-${width}-pending.png`);
          const pendingLabel = await label.textContent();
          const pendingEffort = await effort.boundingBox();
          const pendingChevrons = await chevrons.count();
          const actionsBefore = await actions.boundingBox();
          await gateway.resolveDeferred("agents.list");
          await page
            .locator(".agent-chat__welcome h2")
            .getByText("OpenClaw", { exact: true })
            .waitFor();
          await gateway.waitForRequest("models.list");
          await captureUiProof(suite, page, `model-defaults-${width}-catalog-pending.png`);
          const catalogPendingLabel = await label.textContent();
          const catalogPendingChevrons = await chevrons.count();
          await gateway.resolveDeferred("models.list");
          await pollText(trigger).toContain("gpt-5.5");
          await effort.waitFor();
          await captureUiProof(suite, page, `model-defaults-${width}-ready.png`);
          expect(await actions.boundingBox()).toEqual(actionsBefore);
          expect(pendingLabel).not.toContain("Default model");
          expect(catalogPendingLabel).toBe("");
          expect(pendingEffort).not.toBeNull();
          expect(pendingChevrons).toBe(0);
          expect(catalogPendingChevrons).toBe(0);
          await pollCount(chevrons).toBe(2);
        },
      );
    },
  );

  it.each([820, 1280])(
    "keeps the Effort trigger one width for every level at %s px",
    async (width) => {
      await suite.withPage(
        { locale: "en-US", serviceWorkers: "block", viewport: { width, height: 900 } },
        async ({ page }) => {
          await installMockGateway(page);
          await page.goto(`${suite.server.baseUrl}new`);
          const composer = page.locator(".new-session-page__composer");
          const effort = composer.locator(".chat-controls__effort-trigger");
          const label = effort.locator(".chat-controls__inline-select-label");
          await effort.waitFor();
          await page.evaluate(() => document.fonts.ready);
          const widths = new Map<string, number | undefined>();
          for (const name of [
            "Default",
            "Off",
            "Minimal",
            "Low",
            "Medium",
            "High",
            "Extra high",
            "Adaptive",
            "Max",
            "Ultra",
          ]) {
            await label.evaluate((element, text) => (element.textContent = text), name);
            widths.set(name, Math.round((await effort.boundingBox())?.width ?? 0));
          }
          expect(new Set(widths.values()).size, JSON.stringify([...widths])).toBe(1);
        },
      );
    },
  );

  it.each([820, 1280])(
    "holds the Effort slot while the model catalog is unavailable at %s px",
    async (width) => {
      await suite.withPage(
        { locale: "en-US", serviceWorkers: "block", viewport: { width, height: 900 } },
        async ({ page }) => {
          const gateway = await installMockGateway(page, {
            methodResponses: {
              "models.list": { __mockError: unavailableError("metadata request timed out") },
            },
          });
          await page.goto(`${suite.server.baseUrl}new`);
          const composer = page.locator(".new-session-page__composer");
          const model = composer.locator('[data-chat-model-select="true"]');
          await expect
            .poll(() => model.getByText("Models unavailable", { exact: true }).isVisible())
            .toBe(true);
          await page.evaluate(() => document.fonts.ready);
          const rightEdge = async () => {
            const box = await model.boundingBox();
            return Math.round((box?.x ?? 0) + (box?.width ?? 0));
          };
          const before = await rightEdge();
          await gateway.setMethodResponse("models.list", {
            commands: [],
            models: NEW_SESSION_MODEL_CATALOG,
          });
          await gateway.emitGatewayEvent("chat.metadata.changed", {});
          await pollVisible(
            composer.locator(
              ".chat-controls__effort-picker:not(.chat-controls__effort-picker--reserved)",
            ),
          ).toBe(true);
          expect(await rightEdge()).toBe(before);
        },
      );
    },
  );

  it.each([400, 820, 1280])(
    "keeps the Effort value in place in the open picker at %s px",
    async (width) => {
      await suite.withPage(
        { locale: "en-US", serviceWorkers: "block", viewport: { width, height: 900 } },
        async ({ page }) => {
          await installMockGateway(page, {
            agentModel: "openai/gpt-5.5",
            models: NEW_SESSION_MODEL_CATALOG,
          });
          await page.goto(`${suite.server.baseUrl}new`);
          const composer = page.locator(".new-session-page__composer");
          await composer.locator('[data-chat-thinking-select="true"]').click();
          await page.locator('[data-chat-thinking-slider="true"]').waitFor();
          const value = page.locator(".chat-controls__effort-value > span:not([hidden])");
          await value.waitFor();
          await page.evaluate(() => document.fonts.ready);
          await page.locator(".chat-controls__effort-menu").evaluate(finishElementAnimations);
          const starts = new Map<string, number | undefined>();
          for (const name of ["Default", "Medium", "High", "Extra high"]) {
            await value.evaluate((element, text) => (element.textContent = text), name);
            starts.set(name, await value.evaluate((element: HTMLElement) => element.offsetLeft));
          }
          expect(new Set(starts.values()).size, JSON.stringify([...starts])).toBe(1);
        },
      );
    },
  );

  it.each([320, 400, 560])(
    "keeps background model reads steady at %s px under CPU throttling",
    async (width) => {
      await suite.withPage(
        { locale: "en-US", serviceWorkers: "block", viewport: { width, height: 900 } },
        async ({ context, page }) => {
          const cpu = await context.newCDPSession(page);
          await cpu.send("Emulation.setCPUThrottlingRate", { rate: 6 });
          const gateway = await installMockGateway(page, { heldMethods: ["models.list"] });
          await page.goto(`${suite.server.baseUrl}new`);
          await gateway.waitForRequest("models.list");
          const trigger = page.locator('[data-chat-model-select="true"]');
          await pollAttribute(trigger, "aria-busy").not.toBe("true");
          await page.evaluate(() => document.fonts.ready);
          const controls = page.locator(
            ".new-session-page__composer .agent-chat__composer-controls",
          );
          const before = await controls.boundingBox();
          const chevron = trigger.locator(".chat-controls__inline-select-chevron");
          const chevronBefore = await chevron.boundingBox();
          const triggerPath = await trigger.evaluate((node) => `summary#${CSS.escape(node.id)}`);
          const shifts = await observeLayoutShifts(page);
          await gateway.resolveDeferred("models.list");
          await pollText(trigger).toContain("gpt-5.5");
          await pollAttribute(trigger, "aria-busy").toBe("false");
          await page.evaluate(
            () =>
              new Promise((resolve) => {
                requestAnimationFrame(() => requestAnimationFrame(resolve));
              }),
          );
          expect(await controls.boundingBox()).toEqual(before);
          expect(await chevron.boundingBox()).toEqual(chevronBefore);
          const result = await shifts.evaluate((probe) => probe.read());
          for (const entry of result.entries.filter((shift) => !shift.hadRecentInput)) {
            expect(entry.sources.length).toBeGreaterThan(0);
            for (const source of entry.sources) {
              expect(source.node).toBe(triggerPath);
              expect(source.currentRect.y).toBe(source.previousRect.y);
              expect(source.currentRect.height).toBe(source.previousRect.height);
              expect(source.currentRect.x + source.currentRect.width).toBeCloseTo(
                source.previousRect.x + source.previousRect.width,
                3,
              );
            }
          }
          await shifts.evaluate((probe) => probe.stop());
          await shifts.dispose();
          await cpu.detach();
        },
      );
    },
  );
  it("keeps picker geometry stable without numeric keycaps while focus moves", async () => {
    await suite.withPage(
      { locale: "en-US", serviceWorkers: "block", viewport: { height: 900, width: 1280 } },
      async ({ page }) => {
        await installMockGateway(page, { models: NEW_SESSION_MODEL_CATALOG });
        await page.goto(`${suite.server.baseUrl}new`);

        const modelSelect = page.locator('[data-chat-model-select="true"]');
        const picker = page.locator(".chat-controls__model-picker");
        const search = page.locator('[data-chat-model-search="true"]');
        const providerModel = page.locator(
          '[data-chat-model-option="anthropic/claude-sonnet-4-6"]',
        );

        await modelSelect.click();
        await pollAttribute(picker, "open").toBe("");
        await pollFocused(search).toBe(true);
        await picker.locator('[data-chat-model-provider-toggle="anthropic"]').click();
        await modelSelect.focus();
        await pollAttribute(providerModel, "aria-keyshortcuts").toBe("1");
        await pollCount(picker.locator("kbd")).toBe(0);
        await picker.locator(":scope > [data-anchored-overlay]").evaluate(finishElementAnimations);
        const menuGeometry = () =>
          page.evaluate(() => {
            const anchor = document.querySelector('[data-chat-model-select="true"]');
            const menu = document.querySelector(".chat-controls__model-menu");
            const action = document.querySelector(
              '[data-chat-model-option="anthropic/claude-sonnet-4-6"] .chat-controls__model-favorite-slot',
            );
            if (!anchor || !menu || !action) {
              return null;
            }
            const anchorBox = anchor.getBoundingClientRect();
            const menuBox = menu.getBoundingClientRect();
            const actionBox = action.getBoundingClientRect();
            return {
              anchorGap: Math.round(anchorBox.top - menuBox.bottom),
              menu: {
                dx: menuBox.x - anchorBox.x,
                dy: menuBox.y - anchorBox.y,
                width: menuBox.width,
                height: menuBox.height,
              },
              action: {
                dx: actionBox.x - menuBox.x,
                dy: actionBox.y - menuBox.y,
                width: actionBox.width,
                height: actionBox.height,
              },
            };
          });
        await expect.poll(async () => (await menuGeometry())?.anchorGap).toBe(8);
        const geometryBeforeFocus = await menuGeometry();
        expect(geometryBeforeFocus).not.toBeNull();

        await search.focus();
        await pollFocused(search).toBe(true);
        await pollCount(picker.locator("kbd")).toBe(0);
        await expect.poll(menuGeometry).toEqual(geometryBeforeFocus);
      },
    );
  });
  it("accepts a draft without a model loader while metadata arrives", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const gateway = await installMockGateway(page, {
        agentModel: "openai/gpt-5.6-luna",
        heldMethods: ["models.list"],
        models: [{ ...luna, reasoning: true }],
      });

      await page.goto(`${suite.server.baseUrl}new`);
      const modelTrigger = page.locator(
        '.new-session-page__composer [data-chat-model-select="true"]',
      );
      await gateway.waitForRequest("models.list");
      await captureUiProof(suite, page, "model-catalog-pending.png");
      await pollAttribute(modelTrigger, "aria-busy").not.toBe("true");
      expect(await modelTrigger.getAttribute("aria-label")).not.toContain("Loading models…");
      expect(await modelTrigger.textContent()).not.toContain("gpt-5.6-luna");
      await page
        .locator(".new-session-page__message")
        .fill("Start without waiting for the catalog");
      await expect
        .poll(() =>
          page.getByRole("button", { name: "Start session" }).getAttribute("aria-disabled"),
        )
        .toBe("false");
      const actions = page.locator(".new-session-page__composer .agent-chat__composer-actions");
      const loadingModelControls = await page
        .locator(".new-session-page__composer .chat-controls__model-settings")
        .boundingBox();
      const loadingActionsBox = await actions.boundingBox();
      expect(loadingModelControls).not.toBeNull();
      expect(loadingActionsBox).not.toBeNull();
      expect(
        (loadingActionsBox?.x ?? 0) -
          ((loadingModelControls?.x ?? 0) + (loadingModelControls?.width ?? 0)),
      ).toBeLessThan(16);

      await gateway.waitForRequest("models.list");
      await gateway.resolveDeferred("models.list");
      await pollText(modelTrigger.locator(".chat-controls__inline-select-label")).toBe("5.6 Luna");
      await captureUiProof(suite, page, "model-catalog-ready.png");
      expect(await modelTrigger.getAttribute("aria-busy")).toBe("false");
      const effortPicker = page.locator(
        ".new-session-page__composer .chat-controls__effort-picker:not(.chat-controls__effort-picker--reserved)",
      );
      await pollVisible(effortPicker).toBe(true);
      const readyActionsBox = await actions.boundingBox();
      expect(readyActionsBox).not.toBeNull();
      expect(readyActionsBox?.x).toBeCloseTo(loadingActionsBox?.x ?? 0, 0);
      expect(readyActionsBox?.width).toBeCloseTo(loadingActionsBox?.width ?? 0, 0);
      await modelTrigger.click();
      await page.keyboard.press("Escape");
      await modelTrigger.click();
      expect(await gateway.getRequests("models.list")).toHaveLength(1);
    });
  });

  it.each(["picker", "startup publication"] as const)(
    "recovers failed model metadata through %s",
    async (recovery) => {
      const startup = recovery === "startup publication";
      const recoveredModel = {
        available: true,
        id: "gpt-5.6-luna",
        name: "Recovered GPT-5.6 Luna",
        provider: "openai",
        reasoning: true,
      };
      const models = startup
        ? [recoveredModel]
        : ["luna", "sol", "terra"].map((model) => ({
            available: true,
            id: `gpt-5.6-${model}`,
            name: `GPT-5.6 ${model.slice(0, 1).toUpperCase()}${model.slice(1)}`,
            provider: "openai",
          }));
      await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
        const gateway = await installMockGateway(page, {
          ...(startup ? {} : { agentModel: "openai/gpt-5.6-luna", models }),
          methodResponses: {
            "models.list": {
              __mockError: startup
                ? {
                    code: "UNAVAILABLE",
                    details: { reason: "startup-sidecars" },
                    message: "gateway startup sidecars are still initializing",
                    retryable: true,
                    retryAfterMs: 100,
                  }
                : unavailableError("metadata request timed out"),
            },
          },
        });
        await page.goto(`${suite.server.baseUrl}new`);
        await gateway.waitForRequest("models.list");
        const modelSelect = page.locator(
          '.new-session-page__composer [data-chat-model-select="true"]',
        );
        await expect
          .poll(() => modelSelect.getByText("Models unavailable", { exact: true }).isVisible())
          .toBe(true);
        expect(await page.locator("[data-chat-model-option]").count()).toBe(0);
        if (startup) {
          await pollCount(page.getByText("Models unavailable", { exact: true })).toBeGreaterThan(0);
          expect(await gateway.getRequests("models.list")).toHaveLength(1);
        }
        await gateway.setMethodResponse("models.list", { commands: [], models });
        if (startup) {
          await gateway.emitGatewayEvent("chat.metadata.changed", {});
          await expect.poll(async () => (await gateway.getRequests("models.list")).length).toBe(2);
          await pollAttribute(modelSelect, "aria-disabled").toBe("false");
        }
        await modelSelect.click();
        await expect.poll(async () => (await gateway.getRequests("models.list")).length).toBe(2);
        await revealChatModelOption(page, "openai/gpt-5.6-luna");
        await page.locator(".chat-controls__model-menu:visible [data-chat-model-search]").fill("");
        await pollCount(page.locator("[data-chat-model-option]")).toBe(models.length);
        expect(await page.locator("[data-chat-model-catalog-state]").count()).toBe(0);
        if (startup) {
          await pollText(page.locator('[data-chat-model-option="openai/gpt-5.6-luna"]')).toContain(
            recoveredModel.name,
          );
          expect(await gateway.getRequests("models.list")).toHaveLength(2);
          for (const request of await gateway.getRequests("models.list")) {
            expect(request.params).toEqual({ view: "configured", agentId: "main" });
          }
        } else {
          expect((await gateway.getRequests("models.list"))[1]?.params).toMatchObject({
            agentId: "main",
          });
        }
      });
    },
  );
});
