import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { devices } from "playwright";
import { expect, it } from "vitest";
import { waitForControlUiProofSurface } from "../test-helpers/control-ui-e2e-screenshot.ts";
import {
  installMockGateway,
  type ControlUiMockGatewayScenario,
} from "../test-helpers/control-ui-e2e.ts";
import { revealChatModelOption } from "../test-helpers/select-picker-e2e.ts";
import {
  bottom,
  layoutBox,
  right,
  exactButton,
  polledFocus,
  polledAttribute,
  polledCount,
  polledText,
  polledVisible,
} from "./chat-presentation.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI chat composer redesign",
});
type Model = NonNullable<ControlUiMockGatewayScenario["models"]>[number];
const modelFixture = (extra: Partial<Model> = {}): Model => ({
  id: "gpt-5.5",
  name: "GPT-5.5",
  provider: "openai",
  ...extra,
});

suite.define(() => {
  it("navigates keyboard-open mobile settings and model selection in two taps", async () => {
    await suite.withPage(
      { ...devices["iPhone 16 Pro"], viewport: { width: 320, height: 874 }, deviceScaleFactor: 1 },
      async ({ page }) => {
        const gateway = await installMockGateway(page, {
          models: [
            modelFixture({ thinkingOptions: ["off", "low"], thinkingDefault: "low" }),
            modelFixture({
              id: "gpt-5.4",
              name: "GPT-5.4",
              thinkingOptions: ["off", "medium", "high"],
              thinkingDefault: "medium",
            }),
          ],
        });
        await page.emulateMedia({ reducedMotion: "reduce" });
        await page.goto(suite.server.baseUrl + "chat");
        const composer = page.locator(".agent-chat__input--chat");
        const editor = composer.locator("textarea");
        const model = composer.locator("[data-chat-model-select]");
        const standalone = composer.locator("[data-chat-thinking-select]");
        await standalone.waitFor({ state: "attached" });
        await editor.tap();
        await page.evaluate(() => {
          const viewport = window.visualViewport!;
          for (const [key, value] of Object.entries({ height: 634, offsetTop: 0, scale: 1 })) {
            Object.defineProperty(viewport, key, { configurable: true, value });
          }
          viewport.dispatchEvent(new Event("resize"));
          viewport.dispatchEvent(new Event("scroll"));
        });
        await polledCount(standalone).toBe(0);
        const tap = async (control: typeof model, fraction = 0.5) => {
          await control.waitFor();
          await expect
            .poll(() =>
              control.evaluate((el, f) => {
                const b = el.getBoundingClientRect();
                return (
                  b.left >= 0 &&
                  b.right <= 320 &&
                  b.top >= 0 &&
                  b.bottom <= 634 &&
                  el.contains(document.elementFromPoint(b.left + b.width * f, b.top + b.height / 2))
                );
              }, fraction),
            )
            .toBe(true);
          const box = await layoutBox(control);
          await page.touchscreen.tap(box.x + box.width * fraction, box.y + box.height / 2);
        };
        await tap(model);
        const settings = composer.locator(".chat-controls__model-preferences");
        const summary = settings.locator(".chat-controls__model-summary-link");
        const slider = settings.getByRole("slider");
        const list = composer.locator(
          ".chat-controls__model-menu:not(.chat-controls__model-preferences)",
        );
        const search = list.locator("[data-chat-model-search]");
        const option = list.locator('[data-chat-model-option="openai/gpt-5.4"]').first();
        await polledAttribute(slider, "data-chat-thinking-values").toBe("off,low");
        await polledCount(search).toBe(0);
        await polledCount(composer.locator("[data-chat-model-option]")).toBe(0);
        await tap(summary);
        await polledVisible(search).toBe(true);
        await polledCount(settings).toBe(0);
        await polledCount(list.getByRole("slider")).toBe(0);
        await polledCount(list.locator("[data-chat-speed-state], [data-chat-speed-option]")).toBe(
          0,
        );
        await tap(list.getByRole("button", { name: "Back", exact: true }));
        await polledVisible(summary).toBe(true);
        await polledCount(list).toBe(0);
        await tap(summary);
        await tap(option);
        await polledAttribute(model, "data-chat-select-value").toBe("openai/gpt-5.4");
        await polledAttribute(slider, "data-chat-thinking-values").toBe("off,medium,high");
        await polledText(summary).toContain("GPT-5.4");
        await polledCount(list).toBe(0);
        await tap(slider, 0.98);
        await polledAttribute(slider, "aria-valuetext").toBe("High");
        const fast = settings.getByRole("button", { name: /^Speed:/ });
        await tap(fast);
        await polledAttribute(fast, "aria-pressed").toBe("true");
        await polledAttribute(fast, "data-chat-speed-state").toBe("on");
        await polledFocus(editor).toBe(true);
        const patches = (await gateway.getRequests("sessions.patch")).map(
          (request) => request.params,
        );
        expect(patches).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ model: "openai/gpt-5.4" }),
            expect.objectContaining({ thinkingLevel: "high" }),
            expect.objectContaining({ fastMode: true }),
          ]),
        );
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
        expect(await gateway.getRequests("chat.abort")).toHaveLength(0);
      },
    );
  });

  it.each([
    {
      reason: "auth-failed",
      blocked: true,
      message: "Authentication failed. Review the provider credential or sign-in, then retry.",
    },
    { reason: "cooldown", blocked: false, message: null },
  ] as const)(
    "keeps $reason model availability honest in the composer and picker",
    async ({ reason, blocked, message }) => {
      await suite.withPage(
        {
          viewport: { width: 1280, height: 900 },
        },
        async ({ page }) => {
          const gateway = await installMockGateway(page, {
            models: [modelFixture({ available: false, unavailableReason: reason })],
          });
          await page.goto(`${suite.server.baseUrl}chat`);
          await gateway.waitForRequest("sessions.messages.subscribe");
          const textarea = page.locator(".agent-chat__composer-combobox textarea");
          const sendButton = exactButton(page, "Send message");
          await expect.poll(() => textarea.isDisabled()).toBe(false);
          await textarea.fill("Send while availability recovers");
          await expect.poll(() => sendButton.isDisabled()).toBe(blocked);
          expect(await textarea.inputValue()).toBe("Send while availability recovers");
          const setupBanner = page.locator(".agent-chat__disabled-banner");
          await polledCount(page.locator(".agent-chat__composer-status-band")).toBe(0);
          if (message) {
            await polledText(setupBanner).toContain(message);
            const setupAction = setupBanner.getByRole("button", { name: "Open Models" });
            await polledVisible(setupAction).toBe(true);
            expect(await gateway.getRequests("chat.send")).toHaveLength(0);
          } else {
            await sendButton.click();
            const send = await gateway.waitForRequest("chat.send");
            expect(send.params).toMatchObject({ message: "Send while availability recovers" });
            const runId =
              isRecord(send.params) && "idempotencyKey" in send.params
                ? String(send.params.idempotencyKey)
                : "";
            await gateway.emitChatFinal({ runId, text: "The run succeeded." });
            await polledCount(page.getByText("The run succeeded.")).toBeGreaterThan(0);
          }
          await page.locator('[data-chat-model-select="true"]').click();
          const option = page.locator('[data-chat-model-option="openai/gpt-5.5"]');
          await revealChatModelOption(page, "openai/gpt-5.5");
          await polledVisible(option).toBe(true);
          if (blocked) {
            expect(await option.isDisabled()).toBe(true);
            await page.locator("[data-chat-model-search]").fill("");
            await page
              .locator('[data-chat-model-auth-state] [data-chat-model-setup="true"]')
              .click();
            await page.waitForURL("**/settings/model-providers?provider=openai&connect=1");
          } else {
            expect(await option.isDisabled()).toBe(true);
            expect(await page.locator(".chat-controls__model-menu").textContent()).not.toContain(
              "Authentication failed",
            );
            expect(await option.textContent()).not.toContain("Sign-in needed");
          }
        },
      );
    },
  );

  it("opens Models from an auth-refresh failure without repeating the composer warning", async () => {
    await suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
      const message =
        "Your refresh token has already been used to generate a new access token. Please try signing in again.";
      const gateway = await installMockGateway(page, {
        sessions: [
          {
            key: "agent:main:main",
            sessionId: "auth-failed-session",
            status: "running",
            hasActiveRun: true,
            activeRunIds: ["auth-failed-run"],
          },
        ],
        inFlightRun: { runId: "auth-failed-run", text: "" },
        models: [modelFixture({ available: false, unavailableReason: "auth-failed" })],
      });

      await page.goto(`${suite.server.baseUrl}chat`);
      await exactButton(page, "Stop").waitFor();
      await gateway.emitGatewayEvent("chat", {
        errorDetail: {
          provider: "openai",
          failoverReason: "refresh_token_reused",
          providerRuntimeFailureKind: "auth_refresh",
          providerErrorType: "invalid_request_error",
          httpStatus: 401,
        },
        errorMessage: `⚠️ ${message}`,
        runId: "auth-failed-run",
        sessionKey: "main",
        state: "error",
      });
      const notice = page.locator(".chat-error--reply");
      await polledText(notice.locator(".app-toast__message")).toBe(
        `${message}\n\nProvider: openai\nHTTP status: 401\nReason: refresh_token_reused\nType: invalid_request_error`,
      );
      const openModels = notice.getByRole("button", { name: "Open Models", exact: true });
      await polledVisible(openModels).toBe(true);
      expect(await notice.getByRole("button", { name: "Refresh", exact: true }).count()).toBe(0);
      expect(await notice.locator("details, [aria-expanded]").count()).toBe(0);
      await polledCount(page.locator(".agent-chat__composer-status-band")).toBe(0);
      const textarea = page.locator(".agent-chat__input textarea");
      await expect.poll(() => textarea.isDisabled()).toBe(false);
      await textarea.fill("Try the message again.");
      await expect.poll(() => exactButton(page, "Send message").isDisabled()).toBe(true);
      expect(await textarea.inputValue()).toBe("Try the message again.");
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
      await openModels.click();
      await page.waitForURL("**/settings/model-providers?provider=openai");
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
    });
  });

  it("keeps the model picker beside the microphone while the catalog is pending", async () => {
    await suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        subscriptionInitialHistory: false,
        deferredMethods: ["chat.startup", "models.list"],
      });
      await page.goto(`${suite.server.baseUrl}chat`);
      await gateway.waitForRequest("chat.startup");

      const composer = page.locator(".agent-chat__input");
      const model = composer.locator('[data-chat-model-select="true"]');
      const voice = page.getByRole("button", { name: "Dictation" });
      await polledAttribute(model, "aria-busy").toBe("false");
      await polledVisible(voice).toBe(true);

      const measureGap = async () => {
        const [modelBox, voiceBox] = await Promise.all([model.boundingBox(), voice.boundingBox()]);
        return modelBox && voiceBox ? voiceBox.x - right(modelBox) : null;
      };
      await expect.poll(measureGap).toBeGreaterThanOrEqual(0);
      await expect.poll(measureGap).toBeLessThanOrEqual(16);
    });
  });

  it("keeps mobile picker panels reachable with an attachment-expanded composer", async () => {
    await suite.withPage({ viewport: { width: 393, height: 852 } }, async ({ page }) => {
      const gateway = await installMockGateway(page);
      await page.goto(`${suite.server.baseUrl}chat`);
      await gateway.waitForRequest("sessions.messages.subscribe");

      const composer = page.locator(".agent-chat__input");
      await composer.waitFor({ state: "visible" });
      await composer.locator(".agent-chat__file-input").setInputFiles({
        name: "mobile-composer-proof.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("mobile composer attachment"),
      });
      await composer.locator(".chat-attachments-preview").waitFor({ state: "visible" });
      await composer.locator("textarea").click();
      for (const [kind, trigger] of [
        ["model", '[data-chat-model-select="true"]'],
        ["effort", '[data-chat-thinking-select="true"]'],
      ] as const) {
        const menu = `.chat-controls__${kind}-menu`;
        const popup = composer.locator(`.chat-controls__${kind}-picker > [data-anchored-overlay]`);
        const visibleTrigger = composer.locator(trigger);
        await polledVisible(visibleTrigger).toBe(true);
        await visibleTrigger.click();
        // The popup scales while opening; measure its settled viewport bounds.
        await waitForControlUiProofSurface(popup, [page.locator(menu)]);
        const [composerBox, footerBox, menuBox, triggerBox] = await Promise.all([
          layoutBox(composer),
          layoutBox(composer.locator(".agent-chat__composer-footer")),
          layoutBox(page.locator(menu)),
          layoutBox(visibleTrigger),
        ]);
        expect(menuBox.y).toBeGreaterThanOrEqual(0);
        expect(bottom(menuBox)).toBeLessThanOrEqual(853);
        if (kind === "model") {
          expect(menuBox.x).toBeGreaterThanOrEqual(0);
          expect(right(menuBox)).toBeLessThanOrEqual(394);
        } else {
          // The effort menu remains anchored above the composer.
          expect(menuBox.x).toBeCloseTo(16, 0);
          expect(right(menuBox)).toBeCloseTo(393 - 16, 0);
          expect(menuBox.width).toBeCloseTo(393 - 2 * 16, 0);
          expect(bottom(menuBox)).toBeLessThanOrEqual(composerBox.y + 1);
        }
        expect(bottom(triggerBox)).toBeLessThanOrEqual(853);
        expect(bottom(footerBox)).toBeLessThanOrEqual(853);
        await page.keyboard.press("Escape");
      }
      const effort = composer.locator('[data-chat-thinking-select="true"]');
      await effort.press("Enter");
      await polledVisible(composer.locator(".chat-controls__effort-menu")).toBe(true);
      await effort.press("Tab");
      const focusedEffortControl = composer.locator(
        "[data-chat-thinking-slider]:not([disabled]), [data-chat-speed-option]:not([disabled])",
      );
      await polledFocus(focusedEffortControl.first()).toBe(true);
      await page.keyboard.press("Escape");
      await polledFocus(effort).toBe(true);

      await page.setViewportSize({ width: 390, height: 900 });
      const editor = composer.locator("textarea");
      await editor.click();
      await page.evaluate(() => {
        Object.defineProperty(window.visualViewport!, "height", { configurable: true, value: 380 });
        window.visualViewport!.dispatchEvent(new Event("resize"));
      });
      await polledCount(effort).toBe(0);
      await composer.locator('[data-chat-model-select="true"]').click();
      await composer.locator(".chat-controls__model-summary-link").click();
      const modelMenu = composer.locator(
        ".chat-controls__model-menu:not(.chat-controls__model-preferences)",
      );
      const search = modelMenu.locator("[data-chat-model-search]");
      const result = modelMenu.locator('[data-chat-model-option="openai/gpt-5.5"]').first();
      // A mobile keyboard reduces and may pan the visual viewport without resizing layout.
      for (const offsetTop of [0, 48, 520]) {
        await page.evaluate((offset) => {
          for (const [key, value] of Object.entries({ height: 380, offsetTop: offset })) {
            Object.defineProperty(window.visualViewport!, key, { configurable: true, value });
          }
          window.visualViewport!.dispatchEvent(new Event("resize"));
          window.visualViewport!.dispatchEvent(new Event("scroll"));
        }, offsetTop);
        await waitForControlUiProofSurface(modelMenu, [search, result]);
        await expect
          .poll(async () => {
            const boxes = await Promise.all([search.boundingBox(), result.boundingBox()]);
            return boxes.every(
              (box) => box && box.y >= offsetTop && bottom(box) <= offsetTop + 380,
            );
          })
          .toBe(true);
      }
      await result.click();
      // When the viewport shrinks, model selection returns to the settings level.
      await polledVisible(composer.locator(".chat-controls__model-preferences")).toBe(true);
    });
  });

  it("keeps the microphone picker aligned during hover and keyboard focus", async () => {
    await suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
      const gateway = await installMockGateway(page);
      await page.goto(suite.server.baseUrl + "chat");
      await gateway.waitForRequest("sessions.messages.subscribe");
      const textarea = page.locator(".agent-chat__input textarea");
      const voice = page.getByRole("button", { name: "Dictation" });
      const microphonePicker = page.getByRole("button", { name: "Microphone input" });
      const microphonePickerShell = page.locator(".chat-talk-input-picker");
      const shellWidth = () =>
        microphonePickerShell.evaluate((node) => node.getBoundingClientRect().width);
      await polledVisible(voice).toBe(true);
      const pickerWidth = () =>
        microphonePicker.evaluate((node) => node.getBoundingClientRect().width);
      await expect.poll(pickerWidth).toBe(0);
      await page.emulateMedia({ reducedMotion: "no-preference" });
      // Probe the actual hover transition inside its delay, independent of
      // browser round trips that can outlast the dwell time on a loaded host.
      const hoverDelay = await microphonePickerShell.evaluateHandle((node) => ({
        proof: new Promise<{ delay: number; width: number }>((resolve, reject) => {
          const onTransition = (event: Event) => {
            if (
              !(event instanceof TransitionEvent) ||
              event.target !== node ||
              event.propertyName !== "width"
            ) {
              return;
            }
            node.removeEventListener("transitionrun", onTransition);
            const transition = node
              .getAnimations()
              .find(
                (animation) =>
                  animation instanceof CSSTransition && animation.transitionProperty === "width",
              );
            if (!transition?.effect) {
              reject(new Error("Missing microphone width transition"));
              return;
            }
            transition.pause();
            const delay = transition.effect.getTiming().delay ?? 0;
            transition.currentTime = delay / 2;
            const width = node.getBoundingClientRect().width;
            transition.play();
            resolve({ delay, width });
          };
          node.addEventListener("transitionrun", onTransition);
        }),
      }));
      await voice.hover();
      const dwell = await hoverDelay.evaluate(({ proof }) => proof);
      await hoverDelay.dispose();
      expect(dwell.delay).toBeGreaterThan(0);
      expect(dwell.width).toBe(0);
      await expect.poll(pickerWidth).toBeGreaterThanOrEqual(27.5);
      const [voiceOnHover, pickerOnHover] = await Promise.all([
        voice.boundingBox(),
        microphonePicker.boundingBox(),
      ]);
      expect(voiceOnHover).not.toBeNull();
      expect(pickerOnHover).not.toBeNull();
      expect(
        Math.abs((voiceOnHover?.x ?? 0) - ((pickerOnHover?.x ?? 0) + (pickerOnHover?.width ?? 0))),
      ).toBeLessThanOrEqual(0.5);
      await page.mouse.move(0, 0);
      await expect.poll(pickerWidth).toBe(0);
      await voice.hover();
      await voice.press("Tab");
      await polledFocus(microphonePicker).toBe(true);
      await expect.poll(pickerWidth).toBeGreaterThanOrEqual(27.5);
      await textarea.click();
      await expect.poll(pickerWidth).toBe(0);
      await gateway.setOnline(false);
      await expect.poll(() => voice.isDisabled()).toBe(true);
      await page.mouse.move(0, 0);
      await polledCount(page.locator(".tooltip-surface[popover]:popover-open")).toBe(0);
      await expect.poll(shellWidth).toBe(0);

      await voice.hover();
      // Assert the settled hover reveal, including its delayed CSS transitions.
      await microphonePickerShell.evaluate((node) => {
        for (const animation of node.getAnimations({ subtree: true })) {
          animation.finish();
        }
      });
      await expect.poll(shellWidth).toBe(0);
      await polledVisible(microphonePicker).toBe(false);
    });
  });
});
