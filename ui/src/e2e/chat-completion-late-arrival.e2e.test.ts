import { expect, it } from "vitest";
import { webPushCompletionKey } from "../../../src/shared/web-push-completion.js";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { closeChatDetails, openChatDetails } from "./chat-details.test-support.ts";
import { chatFixture, sendChat } from "./chat-flow-fixtures.test-support.ts";
import { createChatFlowE2eSuite, waitForChatScrollIdle } from "./chat-flow.test-support.ts";

const suite = createChatFlowE2eSuite();

suite.define(() => {
  it.each(["persisted", "live-final"])("rechecks late %s alerts", async (kind) => {
    const completion = {
      agentId: "main",
      sessionKey: "agent:main:main",
      runId: "late-completion",
      messageId: kind === "live-final" ? "id:late-final" : "key:late-final",
    };
    const profileId = "late-reader";
    const message = {
      role: "assistant",
      content: [
        { type: "text", text: "Already visible final reply" },
        {
          type: "image",
          url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAL0lEQVR4nO3OIQEAAAgDMCISlhC0ghg3E/Or7bmkEhAQEBAQEBAQEBAQEBAQSAceBWosput3/0gAAAAASUVORK5CYII=",
          alt: "Completion preview",
        },
      ],
      timestamp: Date.now() - 1_000,
      ...(kind === "persisted" ? { stopReason: "stop" } : {}),
      __openclaw: {
        runId: completion.runId,
        ...(kind === "persisted" ? { idempotencyKey: "late-final" } : { id: "late-final" }),
      },
    };
    const { page, gateway } = await chatFixture(
      suite,
      {
        historyMessages: kind === "persisted" ? [message] : [],
        presenceUsers: [{ id: profileId, self: true }],
      },
      {
        serviceWorkers: "allow",
        permissions: ["notifications"],
        viewport: { width: 390, height: 900 },
      },
    );
    await page.goto(`${suite.server.baseUrl}chat`);
    await waitForControlUiGatewayReady(page);
    await page.evaluate(async () => {
      await navigator.serviceWorker.register("/sw.js");
      await navigator.serviceWorker.ready;
    });
    if (!(await page.evaluate(() => Boolean(navigator.serviceWorker.controller)))) {
      await page.reload();
      await waitForControlUiGatewayReady(page);
    }
    const groupSheet = page.locator('.chat-mobile-host[data-mobile-page="session-group"]');
    const openGroupSheet = async () => {
      await page.locator(".chat-header-session-menu__trigger:visible").click();
      await page.getByRole("menuitem", { name: "Move to group", exact: true }).click();
      await groupSheet.waitFor({ state: "visible" });
    };
    if (kind === "live-final") {
      const request = await sendChat(page, gateway, "Synthetic live-final notification proof");
      expect(typeof request.idempotencyKey).toBe("string");
      completion.runId = String(request.idempotencyKey);
      message["__openclaw"].runId = completion.runId;
      await openGroupSheet();
      await gateway.emitGatewayEvent("chat", {
        runId: completion.runId,
        sessionKey: completion.sessionKey,
        state: "final",
        message,
      });
    }
    await page.locator(".chat-bubble", { hasText: "Already visible final reply" }).waitFor();
    await waitForChatScrollIdle(page);
    if (kind === "persisted") {
      await openGroupSheet();
    }
    const chatUrl = page.url();
    const cdp = await page.context().newCDPSession(page);
    let registrationId: string | undefined;
    cdp.on("ServiceWorker.workerRegistrationUpdated", ({ registrations }) => {
      registrationId =
        registrations.find((entry) => entry.scopeURL === suite.server.baseUrl && !entry.isDeleted)
          ?.registrationId ?? registrationId;
    });
    await cdp.send("ServiceWorker.enable");
    await expect.poll(() => registrationId).toBeTruthy();
    const tags = () =>
      page.evaluate(async () => {
        const registration = await navigator.serviceWorker.ready;
        return (await registration.getNotifications()).map((entry) => entry.tag).toSorted();
      });
    const send = async (tag: string, key: string) => {
      if (!registrationId) {
        throw new Error("Service worker registration is missing");
      }
      const delivered = page.evaluate(
        () =>
          new Promise<void>((resolve) => {
            navigator.serviceWorker.addEventListener(
              "message",
              () => requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
              { once: true },
            );
          }),
      );
      await cdp.send("ServiceWorker.deliverPushMessage", {
        origin: new URL(page.url()).origin,
        registrationId,
        data: JSON.stringify({ title: `Synthetic ${tag}`, tag, completion: { v: 1, key } }),
      });
      await delivered;
    };
    const matching = await webPushCompletionKey(completion, profileId);
    try {
      await page.evaluate(
        async (keys) => {
          const registration = await navigator.serviceWorker.ready;
          await registration.showNotification("Other profile control", {
            tag: "other-profile",
            data: { completion: { v: 1, key: keys.other } },
          });
          await registration.showNotification("Unread control", {
            tag: "unread",
            data: { completion: { v: 1, key: keys.unread } },
          });
        },
        {
          other: await webPushCompletionKey(completion, "another-profile"),
          unread: await webPushCompletionKey({ ...completion, runId: "unread" }, profileId),
        },
      );
      await expect.poll(tags).toEqual(["other-profile", "unread"]);
      await page.evaluate(async (key) => {
        const registration = await navigator.serviceWorker.ready;
        await registration.showNotification("Spoofed wake control", {
          tag: "spoofed",
          data: { completion: { v: 1, key } },
        });
        navigator.serviceWorker.dispatchEvent(
          new MessageEvent("message", {
            source: window,
            data: { type: "openclaw-completion-delivered" },
          }),
        );
        await new Promise<void>((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        });
      }, matching);
      expect(await tags()).toEqual(["other-profile", "spoofed", "unread"]);
      await page.evaluate(async () => {
        const registration = await navigator.serviceWorker.ready;
        for (const notification of await registration.getNotifications({ tag: "spoofed" })) {
          notification.close();
        }
      });
      await send("matching", matching);
      expect(await tags()).toEqual(["matching", "other-profile", "unread"]);
      await groupSheet.getByRole("button", { name: "Close", exact: true }).click();
      await groupSheet.waitFor({ state: "hidden" });
      await expect.poll(tags).toEqual(["other-profile", "unread"]);

      await send("visible", matching);
      await expect.poll(tags).toEqual(["other-profile", "unread"]);

      await openChatDetails(page);
      const mobilePanel = page.locator(".chat-mobile-host:visible");
      expect(await mobilePanel.getAttribute("data-mode")).toBe("dock");
      await send("docked", matching);
      await expect.poll(tags).toEqual(["other-profile", "unread"]);
      const panelHeader = mobilePanel.locator(".chat-mobile-host__header");
      await panelHeader.getByRole("button", { name: /^Expand / }).click();
      await expect.poll(() => mobilePanel.getAttribute("data-mode")).toBe("expanded");
      await send("expanded", matching);
      expect(await tags()).toEqual(["expanded", "other-profile", "unread"]);
      await panelHeader.getByRole("button", { name: "Restore", exact: true }).click();
      await expect.poll(tags).toEqual(["other-profile", "unread"]);
      await closeChatDetails(page);

      await page.locator(".mobile-nav-toggle:visible").first().click();
      await expect.poll(() => page.locator(".shell--nav-drawer-open").count()).toBe(1);
      await send("covered", matching);
      await expect.poll(tags).toEqual(["covered", "other-profile", "unread"]);
      await page.keyboard.press("Escape");
      await expect.poll(tags).toEqual(["other-profile", "unread"]);

      await page
        .getByRole("button", { name: "Open image Completion preview", exact: true })
        .click();
      const preview = page.getByRole("dialog", { name: "Image preview: Completion preview" });
      await preview.waitFor({ state: "visible" });
      await send("preview", matching);
      expect(await tags()).toEqual(["other-profile", "preview", "unread"]);
      await page.getByRole("button", { name: "Close image preview", exact: true }).click();
      await preview.waitFor({ state: "hidden" });
      await expect.poll(tags).toEqual(["other-profile", "unread"]);

      for (const id of ["first", "second"]) {
        await gateway.emitGatewayEvent("exec.approval.requested", {
          id,
          createdAtMs: Date.now(),
          expiresAtMs: Date.now() + 60_000,
          request: {
            command: `Preview ${id} report`,
            agentId: "main",
            sessionKey: completion.sessionKey,
          },
        });
      }
      await page.getByRole("button", { name: "1 more pending", exact: true }).click();
      const approval = page.locator("openclaw-exec-approval").getByRole("dialog");
      await approval.waitFor({ state: "visible" });
      await send("approval", matching);
      expect(await tags()).toEqual(["approval", "other-profile", "unread"]);
      await page.keyboard.press("Escape");
      await approval.waitFor({ state: "hidden" });
      await expect.poll(tags).toEqual(["other-profile", "unread"]);

      await page.goto(`${suite.server.baseUrl}settings/notifications`);
      await send("away", matching);
      await expect.poll(tags).toEqual(["away", "other-profile", "unread"]);
      if (kind === "persisted") {
        await page.goto(chatUrl);
        await page.locator(".chat-bubble", { hasText: "Already visible final reply" }).waitFor();
        await expect.poll(tags).toEqual(["other-profile", "unread"]);
      }
    } finally {
      await page.evaluate(async () => {
        const registration = await navigator.serviceWorker.ready;
        for (const notification of await registration.getNotifications()) {
          notification.close();
        }
      });
      await cdp.detach();
    }
  });
});
