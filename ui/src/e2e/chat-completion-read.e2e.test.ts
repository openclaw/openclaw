import { expect, it } from "vitest";
import { webPushCompletionKey } from "../../../src/shared/web-push-completion.js";
import { chatFixture } from "./chat-flow-fixtures.test-support.ts";
import { createChatFlowE2eSuite, waitForChatScrollIdle } from "./chat-flow.test-support.ts";

const suite = createChatFlowE2eSuite();

suite.define(() => {
  it.each(["scroll", "drawer"])("dismisses after %s reveals its reply", async (scenario) => {
    const completion = {
      agentId: "main",
      sessionKey: "agent:main:main",
      runId: "scroll-completion",
      messageId: "key:scroll-final",
      profileId: "scroll-reader",
    };
    const historyMessages = Array.from({ length: 50 }, (_, index) => ({
      role: index % 2 === 0 ? "user" : "assistant",
      content: [
        { type: "text", text: `Scroll history ${index}\n${"Transcript line\n".repeat(4)}` },
      ],
      timestamp: Date.now() - 100_000 + index,
      ...(index === 49
        ? {
            stopReason: "stop",
            __openclaw: { runId: completion.runId, idempotencyKey: "scroll-final" },
          }
        : {}),
    }));
    const { page } = await chatFixture(
      suite,
      { historyMessages, presenceUsers: [{ id: completion.profileId, self: true }] },
      {
        serviceWorkers: "allow",
        permissions: ["notifications"],
        viewport: { width: scenario === "drawer" ? 390 : 1280, height: 900 },
      },
    );
    await page.goto(`${suite.server.baseUrl}chat`);
    const bubble = page.locator(".chat-pane-cache__pane--active .chat-bubble", {
      hasText: "Scroll history 49",
    });
    await bubble.waitFor();
    await waitForChatScrollIdle(page);
    const target = await bubble.elementHandle();
    if (!target) {
      throw new Error("Final reply is missing");
    }
    await target.evaluate((element) => {
      const thread = element.closest(".chat-thread");
      if (!(thread instanceof HTMLElement)) {
        throw new Error("Chat scroller is missing");
      }
      thread.scrollTop +=
        element.getBoundingClientRect().top -
        (thread.getBoundingClientRect().top + thread.clientTop + thread.clientHeight);
    });
    await waitForChatScrollIdle(page);
    const clipped = await target.evaluate(
      (element) =>
        new Promise<{ intersecting: boolean; area: number }>((resolve) => {
          const observer = new IntersectionObserver(([entry]) => {
            if (!entry) {
              return;
            }
            observer.disconnect();
            resolve({
              intersecting: entry.isIntersecting,
              area: entry.intersectionRect.width * entry.intersectionRect.height,
            });
          });
          observer.observe(element);
        }),
    );
    expect(clipped).toEqual({ intersecting: true, area: 0 });
    if (scenario === "drawer") {
      await page.locator(".mobile-nav-toggle:visible").first().click();
      await expect.poll(() => page.locator(".shell--nav-drawer-open").count()).toBe(1);
    }
    await page.evaluate(
      async (identity) => {
        await navigator.serviceWorker.register("/sw.js");
        const registration = await navigator.serviceWorker.ready;
        await registration.showNotification("Matching completion", {
          tag: "matching",
          data: { completion: identity.matching },
        });
        await registration.showNotification("Unread completion", {
          tag: "unread",
          data: { completion: identity.unread },
        });
      },
      {
        matching: { v: 1, key: await webPushCompletionKey(completion, completion.profileId) },
        unread: {
          v: 1,
          key: await webPushCompletionKey(
            { ...completion, runId: "unread-run", messageId: "key:unread" },
            completion.profileId,
          ),
        },
      },
    );
    const notificationTags = () =>
      page.evaluate(async () => {
        const registration = await navigator.serviceWorker.ready;
        return (await registration.getNotifications())
          .map((notification) => notification.tag)
          .toSorted();
      });
    expect(await notificationTags()).toEqual(["matching", "unread"]);
    await target.evaluate((element) => {
      if (!element.isConnected) {
        throw new Error("Reply was remounted before scrolling");
      }
      const thread = element.closest(".chat-thread");
      if (thread) {
        thread.scrollTop += 60;
      }
    });
    await waitForChatScrollIdle(page);
    expect(await target.evaluate((element) => element.isConnected)).toBe(true);
    if (scenario === "drawer") {
      await page.evaluate(
        () =>
          new Promise<void>((resolve) => {
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
          }),
      );
      expect(await notificationTags()).toEqual(["matching", "unread"]);
      await page.keyboard.press("Escape");
      await expect.poll(() => page.locator(".shell--nav-drawer-open").count()).toBe(0);
    }
    await expect.poll(notificationTags).toEqual(["unread"]);
    await page.evaluate(async () => {
      const registration = await navigator.serviceWorker.ready;
      for (const notification of await registration.getNotifications()) {
        notification.close();
      }
    });
  });
});
