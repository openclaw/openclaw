import type { Page } from "playwright";
import { expect, it } from "vitest";
import { controlUiSessionPath, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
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

suite.define(() => {
  it("reopens the latest side chat and switches to another without creating one", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const gateway = await installMockGateway(page, { sessionKey: parentKey, sessions });
      await page.goto(`${suite.server.baseUrl}chat`);
      await openChatSidePanelType(page, "Side chat");
      await shown(page, "Latest question");
      await page.getByText("The main chat has moved on.").waitFor();
      expect(await page.locator(".chat-pane__parent-session:visible").count()).toBe(0);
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
      const lookups = async () =>
        (await gateway.getRequests("sessions.list")).filter(
          (request) =>
            (request.params as { limit?: number }).limit === 200 &&
            (request.params as { spawnedBy?: string }).spawnedBy === parentKey,
        ).length;
      await page.keyboard.press("ControlOrMeta+Shift+S");
      await expect.poll(lookups).toBe(1);
      await page.keyboard.press("ControlOrMeta+Shift+S");
      await expect.poll(lookups).toBe(2);
      await gateway.resolveDeferred("sessions.list", list(sessions.slice(1)));
      await page.waitForTimeout(300);
      expect(await visibleChats(page).count()).toBe(1);
      await gateway.resolveDeferred("sessions.list", list(sessions.slice(1)));
      await expect.poll(() => visibleChats(page).count()).toBe(2);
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
