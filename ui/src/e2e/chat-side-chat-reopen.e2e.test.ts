import type { Page } from "playwright";
import { expect, it } from "vitest";
import {
  controlUiSessionPath,
  installMockGateway,
  type MockGatewayControls,
} from "../test-helpers/control-ui-e2e.ts";
import { seedChatSettings, splitColumns } from "./chat-layout-fixtures.test-support.ts";
import { chatInputs, sideDraftPane, visibleChats } from "./chat-side-fork.test-support.ts";
import { openChatSidePanelType } from "./chat-side-panel.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Reopen side chats" });
const now = Date.now();
const parentKey = "agent:main:main";
const side = (id: string, label: string, minutesAgo: number) => ({
  key: `agent:main:dashboard:${id}`,
  kind: "direct" as const,
  label,
  createdSurface: "side-chat",
  parentSessionKey: parentKey,
  createdAt: now - minutesAgo * 60_000,
  lastInteractionAt: now - minutesAgo * 60_000,
  updatedAt: now - minutesAgo * 60_000,
});
const sessions = [
  { key: parentKey, kind: "direct" as const, lastInteractionAt: now, updatedAt: now },
  side("older", "Older question", 20),
  side("latest", "Latest question", 10),
];
const list = (rows: readonly object[]) => ({
  ts: now,
  path: "",
  count: rows.length,
  defaults: { model: null, contextTokens: null },
  sessions: rows,
});
const newButton = (page: Page) =>
  page.getByRole("button", { name: "New side chat", exact: true }).last();
const pick = async (page: Page, title: string) => {
  await page.locator(".side-chat-switcher__trigger:visible").last().click();
  await page.getByRole("menuitem").filter({ hasText: title }).click();
};
const shown = (page: Page, title: string) =>
  visibleChats(page).last().getByText(title).first().waitFor();

const lookups = async (gateway: MockGatewayControls) =>
  (await gateway.getRequests("sessions.list")).filter((request) => {
    const params = request.params as { limit?: number; spawnedBy?: string };
    return params.limit === 200 && params.spawnedBy === parentKey;
  }).length;

suite.define(() => {
  it("reopens the latest side chat and switches to another without creating one", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const gateway = await installMockGateway(page, { sessionKey: parentKey, sessions });
      await page.goto(`${suite.server.baseUrl}chat`);
      await openChatSidePanelType(page, "Side chat");
      await shown(page, "Latest question");
      await page.getByText("The main chat has moved on.").waitFor();
      expect(await page.locator(".chat-pane__parent-session:visible").count()).toBe(0);
      const history = await page
        .locator(".side-chat-switcher__trigger:visible")
        .last()
        .boundingBox();
      const add = await newButton(page).boundingBox();
      expect(add!.x).toBeGreaterThanOrEqual(history!.x + history!.width);
      expect(Math.abs(add!.y + add!.height / 2 - history!.y - history!.height / 2)).toBeLessThan(2);
      await pick(page, "Older question");
      await shown(page, "Older question");
      expect(await visibleChats(page).count()).toBe(2);
      expect(await gateway.getRequests("sessions.create")).toHaveLength(0);
    });
  });

  it("keeps an unsent new side chat while looking at another", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const gateway = await installMockGateway(page, { sessionKey: parentKey, sessions });
      await page.goto(`${suite.server.baseUrl}chat`);
      await openChatSidePanelType(page, "Side chat");
      await shown(page, "Latest question");
      await newButton(page).click();
      const draft = sideDraftPane(page).getByRole("textbox", {
        name: "Chat composer",
        exact: true,
      });
      await draft.fill("Unsent thought");
      await pick(page, "Older question");
      await shown(page, "Older question");
      await expect.poll(() => sideDraftPane(page).count()).toBe(0);
      expect(await chatInputs(page).last().inputValue()).toBe("");
      await newButton(page).click();
      await expect.poll(() => draft.inputValue()).toBe("Unsent thought");
      await sideDraftPane(page).getByRole("button", { name: "Close pane", exact: true }).click();
      await expect.poll(() => sideDraftPane(page).count()).toBe(0);
      await openChatSidePanelType(page, "Side chat");
      await shown(page, "Latest question");
      await newButton(page).click();
      await expect.poll(() => draft.inputValue()).toBe("");
      expect(await gateway.getRequests("sessions.create")).toHaveLength(0);
    });
  });

  it("switches away from a new side chat every time", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      await installMockGateway(page, { sessionKey: parentKey, sessions });
      await page.goto(`${suite.server.baseUrl}chat`);
      await openChatSidePanelType(page, "Side chat");
      await shown(page, "Latest question");
      for (const title of ["Older question", "Latest question", "Older question"]) {
        await newButton(page).click();
        await sideDraftPane(page).waitFor();
        await pick(page, title);
        await expect.poll(() => sideDraftPane(page).count()).toBe(0);
        await shown(page, title);
      }
      const kept = await page
        .locator("openclaw-chat-pane")
        .evaluateAll((panes) =>
          panes.map((pane) => (pane as HTMLElement & { sessionKey: string }).sessionKey),
        );
      expect(kept.filter((key) => !sessions.some((session) => session.key === key))).toEqual([]);
    });
  });

  it("offers every side chat the Gateway found when the loaded list has none", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        sessionKey: parentKey,
        sessions,
        methodResponses: {
          "sessions.list": {
            cases: [
              {
                match: { spawnedBy: parentKey, rowMode: "compact", limit: 200 },
                response: list(sessions.slice(1)),
              },
              { match: {}, response: list(sessions.slice(0, 1)) },
            ],
          },
        },
      });
      await page.goto(`${suite.server.baseUrl}chat`);
      await openChatSidePanelType(page, "Side chat");
      await expect.poll(() => visibleChats(page).count()).toBe(2);
      await newButton(page).click();
      await sideDraftPane(page).waitFor();
      await pick(page, "Older question");
      await expect.poll(() => sideDraftPane(page).count()).toBe(0);
      expect(await gateway.getRequests("sessions.create")).toHaveLength(0);
      await gateway.emitGatewayEvent("sessions.changed", {
        ...side("latest", "Latest question", 10),
        archived: true,
        agentId: "main",
        sessionKey: "agent:main:dashboard:latest",
        reason: "patch",
      });
      await newButton(page).click();
      await sideDraftPane(page).waitFor();
      await page.locator(".side-chat-switcher__trigger:visible").last().click();
      await page.getByRole("menuitem").filter({ hasText: "Older question" }).waitFor();
      expect(await page.getByRole("menuitem").filter({ hasText: "Latest question" }).count()).toBe(
        0,
      );
    });
  });

  it("says so when it cannot load side chats, and tries again next time", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        sessionKey: parentKey,
        sessions: sessions.slice(0, 1),
        deferredRequests: [
          { method: "sessions.list", match: { spawnedBy: parentKey, limit: 200 } },
          { method: "sessions.list", match: { spawnedBy: parentKey, limit: 200 } },
        ],
      });
      await page.goto(`${suite.server.baseUrl}chat`);
      await openChatSidePanelType(page, "Side chat");
      await expect.poll(() => lookups(gateway)).toBe(1);
      await gateway.rejectDeferred("sessions.list", {
        code: "INVALID_REQUEST",
        message: "No list",
      });
      await page.getByText("No list").first().waitFor();
      expect(await sideDraftPane(page).count()).toBe(0);
      await openChatSidePanelType(page, "Side chat");
      await expect.poll(() => lookups(gateway)).toBe(2);
      await gateway.resolveDeferred("sessions.list", list(sessions.slice(1)));
      await expect.poll(() => visibleChats(page).count()).toBe(2);
    });
  });

  it("keeps the saved split when the page reloads with a new side chat open", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      await installMockGateway(page, { sessionKey: parentKey, sessions });
      await page.goto(`${suite.server.baseUrl}chat`);
      await openChatSidePanelType(page, "Side chat");
      await shown(page, "Latest question");
      await newButton(page).click();
      await sideDraftPane(page).waitFor();
      await page.reload();
      await expect.poll(() => visibleChats(page).count()).toBe(2);
      await shown(page, "Latest question");
    });
  });

  it("keeps the unsent text of two new side chats", async () => {
    await suite.withPage({ viewport: { width: 1800, height: 900 } }, async ({ page }) => {
      await seedChatSettings(page, suite.server.baseUrl, {
        chatSplitLayout: splitColumns(sessions, 1),
      });
      await installMockGateway(page, { sessionKey: parentKey, sessions });
      await page.goto(new URL(controlUiSessionPath(sessions[1]!.key), suite.server.baseUrl).href);
      await expect.poll(() => visibleChats(page).count()).toBe(3);
      const drafts = sideDraftPane(page).getByRole("textbox", {
        name: "Chat composer",
        exact: true,
      });
      const news = page.locator(".side-chat-switcher__new:visible");
      await chatInputs(page).nth(1).click();
      await news.first().click();
      await drafts.first().fill("First thought");
      await chatInputs(page).nth(2).click();
      await news.last().click();
      await expect.poll(() => drafts.count()).toBe(2);
      await drafts.last().fill("Second thought");
      const triggers = page.locator(".side-chat-switcher__trigger:visible");
      for (const title of ["Latest question", "Older question"]) {
        await triggers.last().click();
        await page.getByRole("menuitem").filter({ hasText: title }).click();
        await expect.poll(() => drafts.count()).toBe(title === "Latest question" ? 1 : 0);
        if (title === "Latest question") {
          await chatInputs(page).nth(1).click();
          await triggers.first().click();
          await page.getByRole("menuitem").filter({ hasText: "Older question" }).click();
          await expect.poll(() => drafts.count()).toBe(0);
          break;
        }
      }
      await news.first().click();
      await expect.poll(() => drafts.count()).toBe(1);
      const first = await drafts.first().inputValue();
      await chatInputs(page).nth(2).click();
      await news.last().click();
      await expect.poll(() => drafts.count()).toBe(2);
      const both = await Promise.all([drafts.first().inputValue(), drafts.last().inputValue()]);
      expect(first).not.toBe("");
      expect(both.toSorted()).toEqual(["First thought", "Second thought"]);
    });
  });

  for (const [visible, focused] of [
    [sessions, "latest"],
    [sessions.slice(0, 2), "older"],
  ] as const) {
    it(`goes to the ${focused} side chat when ${visible.length - 1} can be seen`, async () => {
      await suite.withPage({ viewport: { width: 1800, height: 900 } }, async ({ page }) => {
        await seedChatSettings(page, suite.server.baseUrl, {
          chatSplitLayout: splitColumns(visible, 0),
        });
        await installMockGateway(page, { sessionKey: parentKey, sessions });
        await page.goto(new URL(controlUiSessionPath(parentKey), suite.server.baseUrl).href);
        await expect.poll(() => visibleChats(page).count()).toBe(visible.length);
        await chatInputs(page).first().click();
        await page.keyboard.press("ControlOrMeta+Shift+S");
        await expect.poll(() => page.url()).toContain(focused);
        await expect
          .poll(() =>
            chatInputs(page)
              .last()
              .evaluate((input) => input === document.activeElement),
          )
          .toBe(true);
        expect(await visibleChats(page).count()).toBe(visible.length);
      });
    });
  }

  it("warns about old context when the main chat is not in the loaded list", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      await installMockGateway(page, {
        sessionKey: sessions[2]!.key,
        sessions,
        methodResponses: { "sessions.list": list(sessions.slice(1)) },
      });
      await page.goto(new URL(controlUiSessionPath(sessions[2]!.key), suite.server.baseUrl).href);
      await page.getByText("The main chat has moved on.").waitFor();
    });
  });

  it("puts the cursor in the side chat when Side chat is chosen from one", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      await installMockGateway(page, { sessionKey: parentKey, sessions });
      await page.goto(`${suite.server.baseUrl}chat`);
      await openChatSidePanelType(page, "Side chat");
      await shown(page, "Latest question");
      await newButton(page).focus();
      await page.keyboard.press("ControlOrMeta+Shift+S");
      const composer = chatInputs(page).last();
      await expect
        .poll(() => composer.evaluate((input) => input === document.activeElement))
        .toBe(true);
      expect(await visibleChats(page).count()).toBe(2);
    });
  });

  it("does not take focus back when a repeated shortcut finishes late", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const lookup = { spawnedBy: parentKey, limit: 200 };
      const gateway = await installMockGateway(page, {
        sessionKey: parentKey,
        sessions: sessions.slice(0, 1),
        deferredRequests: [
          { method: "sessions.list", match: lookup },
          { method: "sessions.list", match: lookup },
        ],
      });
      await page.goto(`${suite.server.baseUrl}chat`);
      await chatInputs(page).first().click();
      await page.keyboard.press("ControlOrMeta+Shift+S");
      await expect.poll(() => lookups(gateway)).toBe(1);
      await page.keyboard.press("ControlOrMeta+Shift+S");
      await expect.poll(() => lookups(gateway)).toBe(2);
      await gateway.resolveDeferred("sessions.list", list(sessions.slice(1)));
      await page.evaluate(
        () =>
          new Promise<void>((done) => {
            requestAnimationFrame(() => requestAnimationFrame(() => done()));
          }),
      );
      expect(await visibleChats(page).count()).toBe(1);
      expect(
        await chatInputs(page)
          .first()
          .evaluate((input) => input === document.activeElement),
      ).toBe(true);
      await gateway.resolveDeferred("sessions.list", list(sessions.slice(1)));
      await expect.poll(() => visibleChats(page).count()).toBe(2);
      await expect
        .poll(() =>
          chatInputs(page)
            .last()
            .evaluate((input) => input === document.activeElement),
        )
        .toBe(true);
    });
  });

  it("shows the new incognito side chat it creates", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const parent = "agent:main:dashboard:incognito-parent";
      const created = "agent:main:dashboard:incognito-second";
      const first = { ...side("incognito-first", "First private", 5), parentSessionKey: parent };
      const gateway = await installMockGateway(page, {
        sessionKey: parent,
        sessions: [{ key: parent, kind: "direct", incognito: true, updatedAt: now }, first],
        methodResponses: { "sessions.create": { key: created } },
      });
      await page.goto(new URL(controlUiSessionPath(parent), suite.server.baseUrl).href);
      await openChatSidePanelType(page, "Side chat");
      await shown(page, "First private");
      await newButton(page).click();
      const request = await gateway.waitForRequest("sessions.create");
      expect(request.params).toMatchObject({ incognito: true, parentSessionKey: parent });
      await expect.poll(() => page.url()).toContain("incognito-second");
      await expect.poll(() => visibleChats(page).count()).toBe(2);
    });
  });
});
