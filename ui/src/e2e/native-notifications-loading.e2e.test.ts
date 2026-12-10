import path from "node:path";
import { expect, it } from "vitest";
import { waitForControlUiInitialRoster } from "../test-helpers/control-ui-e2e-readiness.ts";
import { installMockGateway, startControlUiE2eServer } from "../test-helpers/control-ui-e2e.ts";
import { requireRecord, requireString } from "./chat-flow.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

type NotificationProof = {
  type: string;
  event: string | null;
  userActivation: boolean;
};

const captureUiProof = process.env.OPENCLAW_CAPTURE_UI_PROOF === "1";
const suite = createControlUiE2eSuite({
  name: "Native notification loading",
  startServer: () => startControlUiE2eServer(undefined, { source: true }),
});

suite.define(() => {
  it.each([
    { native: false, route: "chat", background: false },
    { native: true, route: "chat", background: false },
    { native: true, route: "new", background: false },
    { native: true, route: "new", background: true },
  ] as const)(
    "preserves notification startup with native=$native route=$route background=$background",
    async ({ native, route, background }) => {
      const viewport = { width: 1360, height: 1000 };
      await suite.withPage(
        {
          locale: "en-US",
          serviceWorkers: "block",
          viewport,
          ...(captureUiProof ? { recordVideo: { dir: suite.artifactDir, size: viewport } } : {}),
        },
        async ({ context, page }) => {
          const notificationModules: string[] = [];
          const errors: string[] = [];
          page.on("pageerror", (error) => errors.push(error.message));
          page.on("request", (request) => {
            if (new URL(request.url()).pathname.endsWith("/app/native-notifications.ts")) {
              notificationModules.push(request.url());
            }
          });
          if (native) {
            await page.addInitScript(() => {
              const messages: NotificationProof[] = [];
              Object.assign(window, {
                notificationProof: messages,
                __OPENCLAW_NATIVE_NOTIFICATIONS__: { permission: "notDetermined" },
                webkit: {
                  messageHandlers: {
                    openclawNotifications: {
                      postMessage(message: { type: string }) {
                        messages.push({
                          type: message.type,
                          event: window.event?.type ?? null,
                          userActivation: navigator.userActivation.isActive,
                        });
                      },
                    },
                  },
                },
              });
            });
          }
          const createdRun = { key: "agent:main:notification-onboarding", runId: "first-reply" };
          const gateway = await installMockGateway(page, {
            // Observe gesture-free native startup before Playwright readiness evaluation.
            awaitInitialRoster: native ? false : undefined,
            historyMessages: [],
            methodResponses: {
              "sessions.create": { ...createdRun, runStarted: true },
            },
          });
          await page.goto(`${suite.server.baseUrl}${route}`);
          const composer = page.locator(
            route === "new"
              ? ".new-session-page__composer textarea"
              : ".agent-chat__composer-combobox textarea",
          );
          if (native) {
            // A warm composer can render before native startup. Playwright evaluate
            // grants activation, so observe through CDP before any page interaction.
            const protocol = await context.newCDPSession(page);
            try {
              await expect
                .poll(async () => {
                  const { result } = await protocol.send("Runtime.evaluate", {
                    expression: "window.notificationProof",
                    returnByValue: true,
                    userGesture: false,
                  });
                  return result.value;
                })
                .toContainEqual({ type: "status", event: null, userActivation: false });
            } finally {
              await protocol.detach();
            }
            await waitForControlUiInitialRoster(page);
          }
          await composer.fill("Check notification startup.");
          expect(notificationModules).toHaveLength(native ? 1 : 0);
          if (captureUiProof) {
            await page.screenshot({ path: path.join(suite.artifactDir, "ready.png") });
          }
          if (background) {
            await expect
              .poll(() =>
                page
                  .getByRole("button", { name: "Start session", exact: true })
                  .getAttribute("aria-disabled"),
              )
              .toBe("false");
            await composer.press("Control+Enter");
          } else {
            await page
              .getByRole("button", {
                name: route === "new" ? "Start session" : "Send message",
                exact: true,
              })
              .click();
          }
          const request = await gateway.waitForRequest(
            route === "new" ? "sessions.create" : "chat.send",
          );
          expect(request.params).toMatchObject({ message: "Check notification startup." });
          if (native) {
            const permissionRequests = () =>
              page.evaluate(() =>
                (
                  window as typeof window & { notificationProof: NotificationProof[] }
                ).notificationProof.filter((message) => message.type === "request-permission"),
              );
            if (background) {
              expect(await permissionRequests()).toEqual([
                { type: "request-permission", event: "keydown", userActivation: true },
              ]);
            } else {
              const params = requireRecord(request.params);
              const sessionKey =
                route === "new" ? createdRun.key : requireString(params.sessionKey, "session key");
              const runId =
                route === "new" ? createdRun.runId : requireString(params.idempotencyKey, "run id");
              await gateway.emitChatFinal({
                sessionKey,
                runId: "other-run",
                text: "Another reply.",
              });
              expect(await permissionRequests()).toHaveLength(0);
              await gateway.emitChatFinal({ sessionKey, runId, text: "First reply finished." });
              await expect.poll(permissionRequests).toHaveLength(1);
            }
          }
          expect(notificationModules).toHaveLength(native ? 1 : 0);
          expect(errors).toEqual([]);
          if (captureUiProof) {
            await page.screenshot({ path: path.join(suite.artifactDir, "sent.png") });
          }
        },
      );
    },
  );
  it("opens a completed background session in a new tab without leaving the draft", async () => {
    const viewport = { width: 1360, height: 1000 };
    await suite.withPage(
      {
        locale: "en-US",
        serviceWorkers: "block",
        viewport,
        ...(captureUiProof ? { recordVideo: { dir: suite.artifactDir, size: viewport } } : {}),
      },
      async ({ context, page }) => {
        const gateway = await installMockGateway(page, {
          deferredMethods: ["agent.wait"],
          methodResponses: {
            "sessions.create": {
              key: "agent:main:toast-completion",
              runStarted: true,
              runId: "toast-completion-run",
            },
          },
        });
        await page.goto(`${suite.server.baseUrl}new`);
        const composer = page.locator(".new-session-page__composer textarea");
        await composer.fill("Prepare a garden plan in the background.");
        await composer.press("Control+Shift+Enter");
        await gateway.waitForRequest("agent.wait");
        // Dismiss the creation notice before releasing the separate completion notice.
        await page.getByRole("button", { name: "Dismiss", exact: true }).click();
        await expect.poll(() => page.locator(".app-toast").count()).toBe(0);
        await composer.fill("Keep this unsent draft in the current tab.");
        await gateway.resolveDeferred("agent.wait", { status: "ok", endedAt: Date.now() });
        const action = page.getByRole("link", { name: "Open session", exact: true });
        await action.waitFor();
        await action.hover();
        if (captureUiProof) {
          await page.screenshot({ path: path.join(suite.artifactDir, "completion-toast.png") });
        }
        await action.click({ button: "right" });
        expect(new URL(page.url()).pathname).toBe("/new");
        expect(await action.isVisible()).toBe(true);
        // Escape on a focused toast dismisses it; close the context menu from outside.
        await action.blur();
        await page.keyboard.press("Escape");
        for (const activation of [
          { button: "middle" as const },
          { modifiers: ["ControlOrMeta" as const] },
        ]) {
          const popupPromise = context.waitForEvent("page");
          await action.click(activation);
          const popup = await popupPromise;
          await popup.waitForURL((url) => url.pathname === "/chat/main/toast-completion");
          expect(new URL(page.url()).pathname).toBe("/new");
          expect(await composer.inputValue()).toBe("Keep this unsent draft in the current tab.");
          expect(await action.isVisible()).toBe(true);
          await popup.close();
        }
        await action.click();
        await page.waitForURL((url) => url.pathname === "/chat/main/toast-completion");
        expect(await page.locator(".app-toast").count()).toBe(0);
        expect(await gateway.getRequests("sessions.create")).toHaveLength(1);
      },
      async ({ page }) => {
        const video = page.video();
        await page.close();
        if (captureUiProof && video) {
          await video.saveAs(path.join(suite.artifactDir, "completion-navigation.webm"));
        }
      },
    );
  });
  it("retires notification presentation before a held native acknowledgement", async () => {
    await suite.withPage(
      { locale: "en-US", serviceWorkers: "block", viewport: { width: 1360, height: 1000 } },
      async ({ page }) => {
        const errors: string[] = [];
        page.on("pageerror", (error) => errors.push(error.message));
        await page.addInitScript(() => {
          Object.assign(window, {
            __OPENCLAW_NATIVE_NOTIFICATIONS__: { permission: "granted", test: null },
            webkit: { messageHandlers: { openclawNotifications: { postMessage() {} } } },
          });
        });
        await installMockGateway(page, { awaitInitialRoster: false });
        await page.goto(`${suite.server.baseUrl}settings/notifications`);
        const send = page.getByRole("button", { name: "Send test", exact: true });
        await send.click();
        const pending = page.getByRole("button", { name: "Sending test…", exact: true });
        await expect.poll(() => pending.isDisabled()).toBe(true);
        await page.locator('a[href="/settings/appearance"]').first().click();
        // The title can advance while Solid still retains the old body.
        const themes = page.locator(".settings-theme-card").first();
        await themes.waitFor();
        await expect.poll(() => pending.count()).toBe(0);
        await page.evaluate(() => {
          for (const test of [{ state: "pending" }, { state: "sent" }]) {
            window.dispatchEvent(
              new CustomEvent("openclaw:native-notifications-status", {
                detail: { permission: "granted", test },
              }),
            );
          }
        });
        await themes.waitFor();
        expect(await send.count()).toBe(0);
        await page.locator('a[href="/settings/notifications"]').first().click();
        await expect.poll(() => send.isEnabled()).toBe(true);
        await page
          .locator(".settings-status")
          .getByText("Test notification queued", { exact: true })
          .waitFor();
        expect(errors).toEqual([]);
      },
    );
  });
});
