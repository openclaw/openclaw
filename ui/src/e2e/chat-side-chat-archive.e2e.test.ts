import type { Page } from "playwright";
import { expect, it } from "vitest";
import { controlUiSessionPath, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { sideDraftPane, visibleChats } from "./chat-side-fork.test-support.ts";
import { openChatSidePanelType } from "./chat-side-panel.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Archive side chats" });
const now = Date.now();
const parentKey = "agent:main:main";
const side = (id: string, label: string, minutesAgo: number) => ({
  key: `agent:main:dashboard:${id}`,
  sessionId: `session-${id}`,
  kind: "direct" as const,
  label,
  createdSurface: "side-chat",
  parentSessionKey: parentKey,
  createdAt: now - minutesAgo * 60_000,
  lastInteractionAt: now - minutesAgo * 60_000,
  updatedAt: now - minutesAgo * 60_000,
});
const parent = {
  key: parentKey,
  sessionId: "session-main",
  kind: "direct" as const,
  lastInteractionAt: now,
  updatedAt: now,
};
const latest = side("latest", "Latest question", 10);
const older = side("older", "Older question", 20);
const oldest = side("oldest", "Oldest question", 30);
const archiveCurrent = (page: Page) => page.locator(".side-chat-switcher__archive:visible").last();
const openMenu = (page: Page) =>
  page.locator(".side-chat-switcher__trigger:visible").last().click();
const rowArchive = (page: Page, title: string) =>
  page
    .locator(".side-chat-switcher__archive-item:visible")
    .and(page.getByLabel(`Archive ${title}`));
const undo = (page: Page) => page.locator(".app-toast__action:visible").last();
const dismiss = (page: Page) => page.locator(".app-toast__dismiss:visible").last();
const attachNotes = async (page: Page) => {
  await page
    .locator(".agent-chat__file-input")
    .last()
    .setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("Notes") });
  const file = page.getByText("notes.txt").filter({ visible: true }).first();
  await file.waitFor();
  return file;
};
const sessionList = (sessions: unknown[]) => ({
  count: sessions.length,
  defaults: { contextTokens: null, model: "gpt-5.5", modelProvider: "openai" },
  path: "",
  sessions,
  ts: now,
});
const titled = (page: Page, title: string) =>
  page.locator(".chat-pane__session-title:visible", { hasText: title }).first();

suite.define(() => {
  it("archives the open side chat, brings it back with Undo, and then reopens the next one", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        sessionKey: parentKey,
        sessions: [parent, latest, older],
      });
      await page.goto(`${suite.server.baseUrl}chat`);
      await openChatSidePanelType(page, "Side chat");
      await expect.poll(() => page.url()).toContain("latest");
      await archiveCurrent(page).click();
      await expect.poll(() => visibleChats(page).count()).toBe(1);
      expect(page.url()).not.toContain("latest");
      await undo(page).click();
      await expect.poll(() => visibleChats(page).count()).toBe(2);
      await expect.poll(() => page.url()).toContain("latest");
      expect(await gateway.getRequests("sessions.patch")).toHaveLength(0);

      await archiveCurrent(page).click();
      await expect.poll(() => visibleChats(page).count()).toBe(1);
      await openChatSidePanelType(page, "Side chat");
      await expect.poll(() => page.url()).toContain("older");
      await dismiss(page).click();
      await expect.poll(async () => (await gateway.getRequests("sessions.patch")).length).toBe(1);
      expect((await gateway.getRequests("sessions.patch"))[0]?.params).toMatchObject({
        key: latest.key,
        archived: true,
      });
      expect(page.url()).toContain("older");
    });
  });

  it("archives several from the menu without leaving the open side chat", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      await installMockGateway(page, {
        sessionKey: parentKey,
        sessions: [parent, latest, older, oldest],
      });
      await page.goto(`${suite.server.baseUrl}chat`);
      await openChatSidePanelType(page, "Side chat");
      await expect.poll(() => page.url()).toContain("latest");
      await openMenu(page);
      await rowArchive(page, "Older question").click();
      await expect.poll(() => rowArchive(page, "Older question").count()).toBe(0);
      expect(await rowArchive(page, "Oldest question").count()).toBe(1);
      expect(await visibleChats(page).count()).toBe(2);
      expect(page.url()).toContain("latest");
      await rowArchive(page, "Oldest question").click();
      await expect.poll(() => rowArchive(page, "Oldest question").count()).toBe(0);
      expect(page.url()).toContain("latest");
    });
  });

  it("starts a new side chat once every one is archived", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      await installMockGateway(page, { sessionKey: parentKey, sessions: [parent, latest] });
      await page.goto(`${suite.server.baseUrl}chat`);
      await openChatSidePanelType(page, "Side chat");
      await expect.poll(() => page.url()).toContain("latest");
      await archiveCurrent(page).click();
      await expect.poll(() => visibleChats(page).count()).toBe(1);
      await openChatSidePanelType(page, "Side chat");
      await sideDraftPane(page).waitFor();
    });
  });

  it("returns to the main chat from a side chat opened on its own", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      await installMockGateway(page, { sessionKey: parentKey, sessions: [parent, latest, older] });
      await page.goto(new URL(controlUiSessionPath(latest.key), suite.server.baseUrl).href);
      await archiveCurrent(page).click();
      await expect.poll(() => page.url()).not.toContain("latest");
      expect(await visibleChats(page).count()).toBe(1);
      await undo(page).click();
      await expect.poll(() => page.url()).toContain("latest");
      await titled(page, "Latest question").waitFor();
    });
  });

  it("does not pull you back when Undo comes after you moved on", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      await installMockGateway(page, { sessionKey: parentKey, sessions: [parent, latest, older] });
      await page.goto(`${suite.server.baseUrl}chat`);
      await openChatSidePanelType(page, "Side chat");
      await expect.poll(() => page.url()).toContain("latest");
      await archiveCurrent(page).click();
      await expect.poll(() => visibleChats(page).count()).toBe(1);
      await openChatSidePanelType(page, "Side chat");
      await expect.poll(() => page.url()).toContain("older");
      await undo(page).click();
      await openMenu(page);
      await rowArchive(page, "Latest question").waitFor();
      expect(page.url()).toContain("older");
    });
  });

  it("does not reopen it behind another page when Undo comes after you left Chat", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      await installMockGateway(page, { sessionKey: parentKey, sessions: [parent, latest, older] });
      await page.goto(`${suite.server.baseUrl}chat`);
      await openChatSidePanelType(page, "Side chat");
      await expect.poll(() => page.url()).toContain("latest");
      await archiveCurrent(page).click();
      await expect.poll(() => visibleChats(page).count()).toBe(1);
      await page.evaluate(() => {
        history.pushState({}, "", "/usage");
        dispatchEvent(new PopStateEvent("popstate"));
      });
      await expect.poll(() => visibleChats(page).count()).toBe(0);
      await undo(page).click();
      await page.goBack();
      await expect.poll(() => visibleChats(page).count()).toBe(1);
      expect(page.url()).not.toContain("latest");
    });
  });

  it("keeps an attached file when the archive is undone", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      await installMockGateway(page, { sessionKey: parentKey, sessions: [parent, latest] });
      await page.goto(`${suite.server.baseUrl}chat`);
      await openChatSidePanelType(page, "Side chat");
      await expect.poll(() => page.url()).toContain("latest");
      await page
        .locator(".agent-chat__file-input")
        .last()
        .setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("Notes") });
      const file = page.getByText("notes.txt").filter({ visible: true });
      await file.first().waitFor();
      await archiveCurrent(page).click();
      await expect.poll(() => visibleChats(page).count()).toBe(1);
      expect(await file.count()).toBe(0);
      await undo(page).click();
      await expect.poll(() => visibleChats(page).count()).toBe(2);
      await file.first().waitFor();
    });
  });

  it("keeps a side chat you started after archiving one opened on its own", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      await installMockGateway(page, { sessionKey: parentKey, sessions: [parent, latest] });
      await page.goto(new URL(controlUiSessionPath(latest.key), suite.server.baseUrl).href);
      await archiveCurrent(page).click();
      await expect.poll(() => page.url()).not.toContain("latest");
      await openChatSidePanelType(page, "Side chat");
      const input = sideDraftPane(page).getByRole("textbox", {
        name: "Chat composer",
        exact: true,
      });
      await input.fill("A new question");
      await undo(page).click();
      await openMenu(page);
      await page.locator(".oc-menu-item:visible", { hasText: "Latest question" }).waitFor();
      expect(await input.inputValue()).toBe("A new question");
      expect(page.url()).not.toContain("latest");
    });
  });

  it("returns to the main chat, not to an unrelated chat open between them", async () => {
    await suite.withPage({ viewport: { width: 1800, height: 900 } }, async ({ page }) => {
      const other = {
        ...parent,
        key: "agent:main:other",
        sessionId: "session-other",
        label: "Other",
      };
      const pane = (id: string, sessionKey: string) => ({
        id: `column-${id}`,
        panes: [{ id, sessionKey }],
        paneWeights: [1],
      });
      await installMockGateway(page, { sessionKey: parentKey, sessions: [parent, other, latest] });
      await page.goto(new URL(controlUiSessionPath(latest.key), suite.server.baseUrl).href);
      await archiveCurrent(page).waitFor();
      await page.evaluate(
        (chatSplitLayout) => {
          for (const key of Object.keys(localStorage)) {
            if (key.startsWith("openclaw.control.settings.v1")) {
              const settings = JSON.parse(localStorage.getItem(key) ?? "{}");
              localStorage.setItem(key, JSON.stringify({ ...settings, chatSplitLayout }));
            }
          }
        },
        {
          columns: [pane("main", parentKey), pane("other", other.key), pane("side", latest.key)],
          columnWeights: [1, 1, 1],
          activePaneId: "side",
        },
      );
      await page.reload();
      await expect.poll(() => visibleChats(page).count()).toBe(3);
      await archiveCurrent(page).click();
      await expect.poll(() => visibleChats(page).count()).toBe(2);
      expect(page.url()).not.toContain("other");
      await undo(page).click();
      await expect.poll(() => visibleChats(page).count()).toBe(3);
      expect(page.url()).toContain("latest");
    });
  });

  it("can archive the only side chat at phone width", async () => {
    await suite.withPage({ viewport: { width: 390, height: 760 } }, async ({ page }) => {
      await installMockGateway(page, { sessionKey: parentKey, sessions: [parent, latest] });
      await page.goto(new URL(controlUiSessionPath(latest.key), suite.server.baseUrl).href);
      await openMenu(page);
      await rowArchive(page, "Latest question").click();
      await expect
        .poll(() => new URL(page.url()).pathname)
        .toBe(new URL(controlUiSessionPath(parentKey), suite.server.baseUrl).pathname);
      await undo(page).waitFor();
      expect(await titled(page, "Latest question").count()).toBe(0);
    });
  });

  it("keeps an attached file when another side chat was opened and closed before Undo", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        sessionKey: parentKey,
        sessions: [parent, latest, older],
      });
      await page.goto(`${suite.server.baseUrl}chat`);
      await openChatSidePanelType(page, "Side chat");
      await expect.poll(() => page.url()).toContain("latest");
      const file = await attachNotes(page);
      await archiveCurrent(page).click();
      await expect.poll(() => visibleChats(page).count()).toBe(1);
      await openChatSidePanelType(page, "Side chat");
      await expect.poll(() => page.url()).toContain("older");
      await page.getByRole("button", { name: "Close pane" }).last().click();
      await expect.poll(() => visibleChats(page).count()).toBe(1);
      await undo(page).click();
      await expect.poll(() => page.url()).toContain("latest");
      await file.waitFor();
      await page
        .getByRole("button", { name: "Send message" })
        .filter({ visible: true })
        .last()
        .click();
      await expect.poll(async () => (await gateway.getRequests("chat.send")).length).toBe(1);
      const sent = (await gateway.getRequests("chat.send"))[0]?.params;
      expect(JSON.stringify(sent)).toContain(Buffer.from("Notes").toString("base64"));
    });
  });

  it("brings the side chat and its file back when the Gateway refuses the archive", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        sessionKey: parentKey,
        sessions: [parent, latest],
        deferredMethods: ["sessions.patch"],
      });
      await page.goto(`${suite.server.baseUrl}chat`);
      await openChatSidePanelType(page, "Side chat");
      await expect.poll(() => page.url()).toContain("latest");
      const file = await attachNotes(page);
      await archiveCurrent(page).click();
      await expect.poll(() => visibleChats(page).count()).toBe(1);
      await dismiss(page).click();
      await expect.poll(async () => (await gateway.getRequests("sessions.patch")).length).toBe(1);
      expect(await visibleChats(page).count()).toBe(1);
      await gateway.rejectDeferred("sessions.patch", {
        code: "INVALID_REQUEST",
        message: "Session changed",
      });
      await expect.poll(() => visibleChats(page).count()).toBe(2);
      await expect.poll(() => page.url()).toContain("latest");
      await file.waitFor();
    });
  });

  it("brings the side chat and its file back when the connection drops before the archive", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        sessionKey: parentKey,
        sessions: [parent, latest],
      });
      await page.goto(`${suite.server.baseUrl}chat`);
      await openChatSidePanelType(page, "Side chat");
      await expect.poll(() => page.url()).toContain("latest");
      const file = await attachNotes(page);
      await archiveCurrent(page).click();
      await expect.poll(() => visibleChats(page).count()).toBe(1);
      await gateway.closeLatest(1006, "synthetic network interruption");
      await dismiss(page).click();
      await expect.poll(() => visibleChats(page).count()).toBe(2);
      await expect.poll(() => page.url()).toContain("latest");
      await file.waitFor();
      expect(await gateway.getRequests("sessions.patch")).toHaveLength(0);
    });
  });

  it("lists a side chat again after Undo when only a lookup knows it", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      await installMockGateway(page, {
        sessionKey: parentKey,
        sessions: [parent, latest, older],
        methodResponses: {
          "sessions.list": {
            cases: [
              {
                match: { spawnedBy: parentKey, limit: 200 },
                response: sessionList([latest, older]),
              },
              { match: {}, response: sessionList([parent]) },
            ],
          },
        },
      });
      await page.goto(`${suite.server.baseUrl}chat`);
      await openChatSidePanelType(page, "Side chat");
      await expect.poll(() => page.url()).toContain("latest");
      await archiveCurrent(page).click();
      await expect.poll(() => visibleChats(page).count()).toBe(1);
      await openChatSidePanelType(page, "Side chat");
      await expect.poll(() => page.url()).toContain("older");
      await undo(page).click();
      await openMenu(page);
      await page.locator(".oc-menu-item:visible", { hasText: "Latest question" }).waitFor();
    });
  });
});
