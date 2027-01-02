import { isRecord } from "@openclaw/normalization-core/record-coerce";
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
const composerSession = {
  key: "agent:main:main",
  kind: "direct",
  model: "gpt-5.5",
  modelProvider: "openai",
};
type Model = NonNullable<ControlUiMockGatewayScenario["models"]>[number];
const modelFixture = (extra: Partial<Model> = {}): Model => ({
  id: "gpt-5.5",
  name: "GPT-5.5",
  provider: "openai",
  ...extra,
});

suite.define(() => {
  it.each([
    { width: 390, height: 844 },
    { width: 1280, height: 900 },
  ])("shows model provider, reasoning and speed in the composer at $width px", async (viewport) => {
    await suite.withPage({ viewport }, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        agentModel: "openai/gpt-5.5",
        historyMessages: [{ role: "assistant", content: "Ready to review the draft." }],
        sessions: [
          {
            ...composerSession,
            thinkingLevel: "high",
            agentRuntime: { id: "openclaw", source: "session" },
          },
        ],
        models: [
          modelFixture({
            reasoning: true,
            thinkingLevels: [
              { id: "low", label: "low" },
              { id: "high", label: "high" },
            ],
            thinkingDefault: "high",
            supportsFastMode: true,
            available: true,
            agentRuntime: { id: "openclaw", source: "model" },
            serviceTiers: ["priority", "ultrafast"],
          }),
        ],
      });
      await page.goto(suite.server.baseUrl + "chat");
      const composer = page.locator(".agent-chat__input--chat");
      const editor = composer.locator("textarea");
      await editor.fill("Keep this draft.");
      const model = composer.locator("[data-chat-model-select]");
      const effort = composer.locator("[data-chat-thinking-select]");
      await polledVisible(effort).toBe(true);
      const narrow = viewport.width === 390;
      const effortIndicator = narrow
        ? ".chat-controls__effort-gauge"
        : ".chat-controls__inline-select-label";
      const speedIndicator = narrow
        ? ".chat-controls__effort-fast-badge"
        : ".chat-controls__effort-zap";
      const providerIcon = model.locator('[data-provider-icon="codex"]');
      await polledCount(providerIcon).toBe(1);
      if (!narrow) {
        await polledVisible(providerIcon).toBe(true);
      }
      await polledVisible(effort.locator(effortIndicator)).toBe(true);
      await polledAttribute(effort, "aria-label").toContain("High");
      await effort.click();
      await composer.getByRole("radio", { name: "Fast", exact: true }).click();
      await polledAttribute(effort, "aria-label").toContain("Fast");
      await polledVisible(effort.locator(speedIndicator)).toBe(true);
      await composer.getByRole("radio", { name: "Ultrafast", exact: true }).click();
      await polledAttribute(effort, "aria-label").toContain("Ultrafast");
      await polledVisible(
        effort.locator(speedIndicator + ".chat-controls__effort-zap--ultrafast"),
      ).toBe(true);
      expect((await gateway.getRequests("sessions.patch")).map(({ params }) => params)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ fastMode: true }),
          expect.objectContaining({ fastMode: "ultrafast" }),
        ]),
      );
      expect(await editor.inputValue()).toBe("Keep this draft.");
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
    });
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
      const notice = page.locator(".chat-run-failure-row");
      await polledVisible(notice.getByText(message, { exact: true })).toBe(true);
      await polledText(notice.locator(".chat-run-failure__details")).toBe(
        "Provider: openai\nHTTP status: 401\nReason: refresh_token_reused\nType: invalid_request_error",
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

      // The pending effort control holds its place, so neither side of it may open a hole.
      const effort = composer.locator(".chat-controls__effort-picker--reserved");
      await polledVisible(effort).toBe(true);
      for (const [before, after] of [
        [model, effort],
        [effort, voice],
      ] as const) {
        const measureGap = async () => {
          const [beforeBox, afterBox] = await Promise.all([
            before.boundingBox(),
            after.boundingBox(),
          ]);
          return beforeBox && afterBox ? afterBox.x - right(beforeBox) : null;
        };
        await expect.poll(measureGap).toBeGreaterThanOrEqual(0);
        await expect.poll(measureGap).toBeLessThanOrEqual(16);
      }
    });
  });

  it("keeps mobile picker panels reachable with an attachment-expanded composer", async () => {
    await suite.withPage({ viewport: { width: 393, height: 852 } }, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        sessionTranscripts: {
          [composerSession.key]: {
            messages: [],
            defaults: {
              model: composerSession.model,
              modelProvider: composerSession.modelProvider,
              contextTokens: null,
            },
          },
        },
      });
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
      await composer.locator('[data-chat-model-select="true"]').click();
      const modelMenu = composer.locator(".chat-controls__model-menu");
      const search = modelMenu.locator("[data-chat-model-search]");
      const result = modelMenu.locator('[data-chat-model-option="openai/gpt-5.5"]').first();
      for (const offsetTop of [0, 48, 520]) {
        await page.evaluate((offset) => {
          for (const [key, value] of Object.entries({ height: 380, offsetTop: offset })) {
            Object.defineProperty(window.visualViewport!, key, { configurable: true, value });
          }
          window.visualViewport!.dispatchEvent(new Event("resize"));
          window.visualViewport!.dispatchEvent(new Event("scroll"));
        }, offsetTop);
        await search.fill("gpt-5.5");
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
      await polledVisible(modelMenu).toBe(false);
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
