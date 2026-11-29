import type { Page } from "playwright";
import { expect, it } from "vitest";
import type { MentionInboxItem } from "../../../packages/gateway-protocol/src/index.js";
import { defaultControlUiFeatureMethods } from "../test-helpers/control-ui-e2e-defaults.ts";
import {
  controlUiSessionUrl,
  installMockGateway,
  reconnectMockGateway,
  waitForControlUiRoute,
} from "../test-helpers/control-ui-e2e.ts";
import {
  seedChatSettings,
  splitColumns,
  splitTranscripts,
} from "./chat-layout-fixtures.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Cross-session mention notifications",
  startServerBeforeBrowser: true,
});
const reviewKey = "agent:main:review";
const otherKey = "agent:main:other";
const rows = [
  {
    key: otherKey,
    kind: "direct" as const,
    label: "Planning",
    displayName: "Planning",
    updatedAt: 1,
  },
  {
    key: reviewKey,
    kind: "direct" as const,
    label: "Release review",
    displayName: "Release review",
    updatedAt: 1,
  },
];

async function fixture(page: Page) {
  const gatewayInstanceId = "mention-proof";
  let revision = 0;
  const items: MentionInboxItem[] = [];
  const gateway = await installMockGateway(page, {
    gatewayBootId: gatewayInstanceId,
    presenceUsers: [
      { self: true, id: "bob", name: "Bob", identity: { type: "profile", id: "bob" } },
    ],
    featureMethods: [...defaultControlUiFeatureMethods, "mentions.list", "mentions.dismiss"],
    sessionKey: otherKey,
    sessions: rows,
    sessionTranscripts: splitTranscripts(rows),
    methodResponses: { "mentions.list": { gatewayInstanceId, revision, items: [] } },
  });
  return {
    gateway,
    async arrive(
      this: void,
      id: string,
      sessionKey = reviewKey,
      sample: Partial<MentionInboxItem> = {},
    ) {
      const item = {
        id,
        senderProfileId: "alice",
        senderLabel: "Alice",
        sessionKey,
        agentId: "main",
        sessionTitle: sessionKey === reviewKey ? "Release review" : "Planning",
        messageId: id,
        createdAt: Date.now(),
        expiresAt: Date.now() + 60_000,
        excerpt: "@Bob can you sign off before we tag?",
        excerptMentions: [{ start: 0, end: 4, own: true }],
        ...sample,
      };
      items.unshift(item);
      revision += 1;
      const reads = (await gateway.getRequests("mentions.list")).length;
      await gateway.setMethodResponse("mentions.list", { gatewayInstanceId, revision, items });
      await gateway.emitGatewayEvent("mentions.changed", { gatewayInstanceId, revision });
      await gateway.waitForRequest("mentions.list", { after: reads });
      return item;
    },
  };
}

suite.define(() => {
  it("keeps Inbox independent, honors whole-card navigation and does not replay on reconnect", async () => {
    const context = await suite.browser.newContext({ viewport: { width: 1440, height: 1000 } });
    const page = await context.newPage();
    const { gateway, arrive } = await fixture(page);
    const card = page.locator(".app-toast").filter({ hasText: "Release review" });
    try {
      await page.goto(`${suite.server.baseUrl}new`);
      await waitForControlUiRoute(page, { pathname: "/new", routeId: "new-session" });
      await gateway.waitForRequest("mentions.list");
      await arrive("mention-proof-1");
      await expect.poll(() => card.count()).toBe(1);
      await card.hover();
      await page.mouse.move(1, 1);
      const link = card.getByRole("link", {
        name: /Open session: Alice mentioned you in Release review/,
      });
      await link.focus();
      await page.keyboard.press("Shift+Tab");
      await page.keyboard.press("Tab");
      await expect.poll(() => link.evaluate((a) => a.matches(":focus-visible"))).toBe(true);
      await card.getByRole("button", { name: "Dismiss", exact: true }).click();
      await expect.poll(() => card.count()).toBe(0);
      expect(await gateway.getRequests("mentions.dismiss")).toEqual([]);
      const inbox = page.locator("openclaw-app-sidebar .sidebar-issues-button");
      await inbox.click();
      await expect.poll(() => page.locator('[data-mention-id="mention-proof-1"]').count()).toBe(1);
      await inbox.click();

      await arrive("mention-proof-3");
      await expect.poll(() => card.count()).toBe(1);
      const readsBeforeReconnect = (await gateway.getRequests("mentions.list")).length;
      await reconnectMockGateway(page, gateway);
      await gateway.waitForRequest("mentions.list", { after: readsBeforeReconnect });
      await expect.poll(() => card.count()).toBe(0);
      await inbox.click();
      await expect.poll(() => page.locator('[data-mention-id="mention-proof-3"]').count()).toBe(1);
      await expect.poll(() => page.getByText("Loading mentions…", { exact: true }).count()).toBe(0);
      await inbox.click();
      await arrive("mention-proof-4");
      await expect.poll(() => card.count()).toBe(1);
      const view = card.getByRole("link", { name: /Open session/ });
      const href = await view.getAttribute("href");
      await card.click({ position: { x: 18, y: 18 } });
      await waitForControlUiRoute(page, {
        pathname: new URL(href!, suite.server.baseUrl).pathname,
        routeId: "chat",
      });
      await expect
        .poll(() =>
          page
            .locator("openclaw-chat-pane")
            .filter({ hasText: "Conversation Release review" })
            .count(),
        )
        .toBe(1);
      expect(await gateway.getRequests("mentions.dismiss")).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it("opens the exact live question from Requests, without turning a dismissed toast into an answer", async () => {
    const context = await suite.browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    const question = {
      id: "release-question",
      questions: [
        {
          questionId: "ship",
          header: "Release",
          question: "Which release channel should we use?",
          options: [{ label: "Stable" }, { label: "Beta" }],
        },
      ],
      agentId: "main",
      sessionKey: reviewKey,
      status: "pending",
      createdAtMs: Date.now(),
      expiresAtMs: Date.now() + 600_000,
    };
    const gateway = await installMockGateway(page, {
      sessionKey: otherKey,
      sessions: rows,
      featureMethods: [
        ...defaultControlUiFeatureMethods,
        "question.list",
        "question.get",
        "question.resolve",
      ],
      methodResponses: {
        "question.list": { questions: [] },
        "question.get": { question },
        "question.resolve": { status: "answered", answers: { answers: { ship: ["Stable"] } } },
      },
    });
    try {
      await page.goto(suite.server.baseUrl + "new");
      await waitForControlUiRoute(page, { pathname: "/new", routeId: "new-session" });
      await gateway.waitForRequest("question.list");
      const approval = {
        id: "review-release",
        canDecide: true,
        createdAtMs: Date.now(),
        expiresAtMs: Date.now() + 60_000,
        request: { agentId: "main", sessionKey: reviewKey, command: "git status" },
      };
      await gateway.emitGatewayEvent("exec.approval.requested", approval);
      const review = page.locator('.app-toast a[href="/approve/review-release"]');
      await expect.poll(() => review.isVisible()).toBe(true);
      await gateway.emitGatewayEvent("exec.approval.resolved", {
        id: approval.id,
        decision: "deny",
      });
      await expect.poll(() => review.count()).toBe(0);
      expect(await gateway.getRequests("exec.approval.resolve")).toHaveLength(0);
      await gateway.emitGatewayEvent("question.requested", question);
      const toast = page.locator(".app-toast").filter({ hasText: "An agent needs your answer" });
      await expect.poll(() => toast.isVisible()).toBe(true);
      expect(await toast.getByRole("link", { name: "Answer question" }).getAttribute("href")).toBe(
        "/ask/release-question",
      );
      await toast.getByRole("button", { name: "Dismiss" }).click();
      await page.locator("openclaw-app-sidebar .sidebar-issues-button").click();
      await page.getByRole("tab", { name: /Requests/ }).click();
      await page.locator("summary").filter({ hasText: "Which release channel" }).click();
      const answer = page.getByRole("link", { name: "Answer question" });
      await expect.poll(() => answer.isVisible()).toBe(true);
      await page.screenshot({
        path: suite.artifactDir + "/inbox-requests.png",
        animations: "disabled",
      });
      expect(await gateway.getRequests("question.resolve")).toHaveLength(0);
      await answer.click();
      await page.waitForURL("**/ask/release-question");
      await expect
        .poll(() =>
          page
            .getByText("Which release channel should we use?", { exact: true })
            .first()
            .isVisible(),
        )
        .toBe(true);
    } finally {
      await context.close();
    }
  });

  it("suppresses either visible desktop pane but allows a hidden mobile pane", async () => {
    const context = await suite.browser.newContext({ viewport: { width: 1440, height: 1000 } });
    const page = await context.newPage();
    await seedChatSettings(page, suite.server.baseUrl, { chatSplitLayout: splitColumns(rows, 0) });
    const { gateway, arrive } = await fixture(page);
    const reviewPane = page
      .locator(".chat-split-view__pane")
      .filter({ hasText: "Conversation Release review" });
    try {
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, otherKey));
      await expect.poll(() => reviewPane.isVisible()).toBe(true);
      await gateway.waitForRequest("mentions.list");
      await arrive("desktop-review");
      await arrive("desktop-planning", otherKey);
      await page.waitForTimeout(200);
      expect(await page.locator(".app-toast").count()).toBe(0);

      await page.setViewportSize({ width: 390, height: 844 });
      await expect.poll(() => reviewPane.isVisible()).toBe(false);
      await arrive("mobile-planning", otherKey);
      await page.waitForTimeout(200);
      expect(await page.locator(".app-toast").count()).toBe(0);
      await arrive("mobile-hidden-review");
      const card = page.locator(".app-toast").filter({ hasText: "Release review" });
      await expect.poll(() => card.count()).toBe(1);
      expect(await card.getByRole("button", { name: "Dismiss" }).isVisible()).toBe(false);
      const href = await card.getByRole("link").getAttribute("href");
      await arrive("long-preview", reviewKey, {
        senderLabel: "Alexandra Montgomery-Whitfield",
        sessionTitle: "Q4 infrastructure migration plan and rollout review",
        excerpt:
          "…before the cut, @Bob can you double-check the staging database credentials and share the results with the release team?",
        excerptMentions: [{ start: 17, end: 21, own: true }],
      });
      const long = page.locator(".app-toast").filter({ hasText: "Alexandra Montgomery-Whitfield" });
      await expect.poll(() => long.isVisible()).toBe(true);
      const heading = long.locator(".mention-heading");
      const geometry = await heading.evaluate((el) => {
        const [name, session] = Array.from(el.children);
        return {
          name: name!.getBoundingClientRect().top,
          session: session!.getBoundingClientRect().top,
          clipped: session!.scrollWidth > session!.clientWidth,
        };
      });
      expect(geometry.session).toBeGreaterThan(geometry.name);
      expect(geometry.clipped).toBe(true);
      const snippet = long.locator(".mention-snippet");
      expect(
        await snippet.evaluate(
          (el) =>
            el.clientHeight <= Math.ceil(Number.parseFloat(getComputedStyle(el).lineHeight) * 2) &&
            el.scrollHeight > el.clientHeight,
        ),
      ).toBe(true);

      await arrive("rich-mobile", reviewKey, {
        senderLabel: "Rafael Duarte",
        sessionTitle: "Design QA",
        excerpt:
          "@Mina and @Bob, final specs are up at figma.com/file/release-42. Leave notes before we ship.",
        excerptMentions: [
          { start: 0, end: 5, own: false },
          { start: 10, end: 14, own: true },
        ],
      });
      const rich = page.locator('.app-toast[data-depth="0"]').filter({ hasText: "Rafael Duarte" });
      await expect.poll(() => rich.locator("mark").textContent()).toBe("@Bob");
      expect(await rich.locator(".mention-snippet strong").textContent()).toBe("@Mina");
      expect(await rich.locator(".mention-snippet__url").textContent()).toContain("figma.com");
      expect(await rich.getByRole("link").getAttribute("href")).toBe(href);
      const box = await rich.boundingBox();
      if (!box) {
        throw new Error("Expected the mobile mention banner");
      }
      const touch = await context.newCDPSession(page);
      const point = { x: box.x + 34, y: box.y + 65 };
      await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
      await touch.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [{ ...point, y: point.y - 55 }],
      });
      await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await expect.poll(() => rich.count()).toBe(0);
      expect(await gateway.getRequests("mentions.dismiss")).toEqual([]);
    } finally {
      await context.close();
    }
  });
});
