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

  it("keeps side chats off the sidebar and opens a linked one beside its main chat", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const mainChat = {
        ...sessions[0]!,
        key: "agent:main:dashboard:garden",
        sessionId: "garden",
        label: "Garden plan",
      };
      const sideChat = {
        ...side("herbs", "Which herbs like shade?", 1),
        sessionId: "herbs",
        parentSessionKey: mainChat.key,
        unread: true,
      };
      const gateway = await installMockGateway(page, {
        sessionKey: parentKey,
        sessions: [sessions[0]!, mainChat, sideChat],
      });
      await page.goto(`${suite.server.baseUrl}chat`);
      const row = (key: string) =>
        page.locator(`openclaw-app-sidebar .sidebar-recent-session[data-session-key="${key}"]`);
      await row(mainChat.key).waitFor();
      expect(await row(sideChat.key).count()).toBe(0);
      await row(mainChat.key).locator(".session-unread-dot").waitFor();

      await page.evaluate((path) => {
        history.pushState(null, "", path);
        dispatchEvent(new PopStateEvent("popstate"));
      }, controlUiSessionPath(sideChat.key));
      await expect.poll(() => visibleChats(page).count()).toBe(2);
      await visibleChats(page).first().getByText("Garden plan").first().waitFor();
      await shown(page, "Which herbs like shade?");

      await visibleChats(page)
        .last()
        .getByRole("button", { name: "Actions for Which herbs like shade?" })
        .click();
      await page.getByText("Move to top level", { exact: true }).click();
      expect((await gateway.waitForRequest("sessions.patch")).params).toMatchObject({
        key: sideChat.key,
        sidebarRoot: true,
      });
    });
  });

  it("opens a side chat link beside its main chat and lets you close the main chat", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const sideChat = sessions[2]!;
      await installMockGateway(page, { sessionKey: parentKey, sessions });
      await page.goto(new URL(controlUiSessionPath(sideChat.key), suite.server.baseUrl).href);
      await expect.poll(() => visibleChats(page).count()).toBe(2);
      await shown(page, "Latest question");

      const mainChat = visibleChats(page).first();
      await mainChat.getByRole("textbox", { name: "Chat composer", exact: true }).click();
      await expect.poll(() => new URL(page.url()).pathname).not.toContain("latest");
      await mainChat.getByRole("button", { name: "Close pane", exact: true }).click();
      await expect.poll(() => visibleChats(page).count()).toBe(1);
      await expect.poll(() => new URL(page.url()).pathname).toContain("latest");
      await page.waitForTimeout(500);
      expect(await visibleChats(page).count()).toBe(1);
      await shown(page, "Latest question");

      await page.evaluate(() => {
        history.pushState(null, "", "/sessions");
        dispatchEvent(new PopStateEvent("popstate"));
      });
      await page.locator("openclaw-sessions-page").waitFor();
      await page.goBack();
      await expect.poll(() => visibleChats(page).count()).toBe(2);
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
      const oldest = side("oldest", "Oldest question", 30);
      const gateway = await installMockGateway(page, {
        sessionKey: parentKey,
        sessions,
        methodResponses: {
          "sessions.list": {
            cases: [
              {
                match: { spawnedBy: parentKey, rowMode: "compact", limit: 200 },
                response: list([...sessions.slice(1), oldest]),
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
      const items = page.getByRole("menuitem");
      await page.locator(".side-chat-switcher__trigger:visible").last().click();
      await items.filter({ hasText: "Oldest question" }).waitFor();
      await gateway.emitGatewayEvent("sessions.changed", {
        ...oldest,
        archived: true,
        agentId: "main",
        sessionKey: oldest.key,
        reason: "patch",
      });
      await expect.poll(() => items.filter({ hasText: "Oldest question" }).count()).toBe(0);
      expect(await items.filter({ hasText: "Latest question" }).count()).toBe(1);
      await page.keyboard.press("Escape");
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

  it("gives each pane its own unsent side chat back", async () => {
    await suite.withPage({ viewport: { width: 1800, height: 900 } }, async ({ page }) => {
      await seedChatSettings(page, suite.server.baseUrl, {
        chatSplitLayout: splitColumns(sessions, 1),
      });
      await installMockGateway(page, { sessionKey: parentKey, sessions });
      await page.goto(new URL(controlUiSessionPath(sessions[1]!.key), suite.server.baseUrl).href);
      await expect.poll(() => visibleChats(page).count()).toBe(3);
      const cell = (index: number) => {
        const pane = page.locator("openclaw-chat-page .chat-split-view__cell").nth(index);
        const input = pane
          .getByRole("textbox", { name: "Chat composer", exact: true })
          .filter({ visible: true });
        return {
          input,
          create: async () => {
            await input.click();
            await pane.locator(".side-chat-switcher__new:visible").click();
            await pane.locator("openclaw-pending-session-create").waitFor();
          },
          leave: async (title: string) => {
            await input.click();
            await pane.locator(".side-chat-switcher__trigger:visible").click();
            await page.getByRole("menuitem").filter({ hasText: title }).click();
            await expect
              .poll(() => pane.locator("openclaw-pending-session-create").count())
              .toBe(0);
          },
        };
      };
      const first = cell(1);
      const second = cell(2);
      await first.create();
      await first.input.fill("First thought");
      await first.leave("Older question");
      await second.create();
      expect(await second.input.inputValue()).toBe("");
      await first.create();
      await expect.poll(() => first.input.inputValue()).toBe("First thought");
      await second.input.fill("Second thought");
      await first.leave("Older question");
      await second.leave("Latest question");
      await first.create();
      await expect.poll(() => first.input.inputValue()).toBe("First thought");
      await second.create();
      await expect.poll(() => second.input.inputValue()).toBe("Second thought");
    });
  });

  it("keeps a file that is still being prepared when you look at another side chat", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      await page.addInitScript(() => {
        FileReader.prototype.readAsDataURL = new Proxy(
          Reflect.get(FileReader.prototype, "readAsDataURL"),
          {
            apply: (read, reader, args) => {
              Object.assign(window, { finishRead: () => Reflect.apply(read, reader, args) });
            },
          },
        );
      });
      const gateway = await installMockGateway(page, { sessionKey: parentKey, sessions });
      await page.goto(`${suite.server.baseUrl}chat`);
      await openChatSidePanelType(page, "Side chat");
      await shown(page, "Latest question");
      await newButton(page).click();
      const pane = sideDraftPane(page);
      const input = pane.getByRole("textbox", { name: "Chat composer", exact: true });
      await input.fill("Read this");
      await pane
        .locator(".agent-chat__file-input")
        .setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("Notes") });
      await page.waitForFunction(() => "finishRead" in window);
      await pick(page, "Older question");
      await expect.poll(() => pane.count()).toBe(0);
      await page.evaluate(() => (window as unknown as { finishRead: () => void }).finishRead());
      await newButton(page).click();
      await expect.poll(() => input.inputValue()).toBe("Read this");
      await pane.getByText("notes.txt").first().waitFor();
      await input.press("Enter");
      const create = await gateway.waitForRequest("sessions.create");
      expect(create.params).toMatchObject({
        message: "Read this",
        attachments: [expect.objectContaining({ fileName: "notes.txt" })],
      });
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

  it.each([true, false])(
    "starts new from a main chat outside the loaded list (replying: %s)",
    async (replying) => {
      await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
        const gateway = await installMockGateway(page, {
          sessionKey: sessions[2]!.key,
          sessions: [{ ...sessions[0]!, hasActiveRun: replying }, ...sessions.slice(1)],
          methodResponses: { "sessions.list": list(sessions.slice(1)) },
        });
        await page.goto(new URL(controlUiSessionPath(sessions[2]!.key), suite.server.baseUrl).href);
        await page.getByText("The main chat has moved on.").waitFor();
        await page.getByRole("button", { name: "Start new", exact: true }).click();
        const input = sideDraftPane(page).getByRole("textbox", {
          name: "Chat composer",
          exact: true,
        });
        await input.fill("Fresh question");
        await input.press("Enter");
        const create = await gateway.waitForRequest("sessions.create");
        const params = create.params as { parentSessionKey?: string; forkFrom?: string };
        expect(params.parentSessionKey).toBe(parentKey);
        expect(params.forkFrom).toBe(replying ? "last-completed" : undefined);
      });
    },
  );

  it.each([390, 1440])("stays in the main chat you kept typing in at %ipx", async (width) => {
    await suite.withPage({ viewport: { width, height: 800 } }, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        sessionKey: parentKey,
        sessions: sessions.slice(0, 1),
        deferredRequests: [
          { method: "sessions.list", match: { spawnedBy: parentKey, limit: 200 } },
        ],
      });
      await page.goto(`${suite.server.baseUrl}chat`);
      const input = chatInputs(page).first();
      await input.click();
      await page.keyboard.press("ControlOrMeta+Shift+S");
      await expect.poll(() => lookups(gateway)).toBe(1);
      await page.keyboard.type("Still writing");
      await gateway.resolveDeferred("sessions.list", list(sessions.slice(1)));
      await expect.poll(() => visibleChats(page).count()).toBe(width === 390 ? 1 : 2);
      await page.keyboard.type(" here");
      expect(await input.inputValue()).toBe("Still writing here");
      expect(await input.isVisible()).toBe(true);
      expect(page.url()).not.toContain("latest");
    });
  });

  it.each([390, 1440])("keeps you typing when no side chat is found at %ipx", async (width) => {
    await suite.withPage({ viewport: { width, height: 800 } }, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        sessionKey: parentKey,
        sessions: sessions.slice(0, 1),
        deferredRequests: [
          { method: "sessions.list", match: { spawnedBy: parentKey, limit: 200 } },
        ],
      });
      await page.goto(`${suite.server.baseUrl}chat`);
      const input = chatInputs(page).first();
      await input.click();
      await page.keyboard.press("ControlOrMeta+Shift+S");
      await expect.poll(() => lookups(gateway)).toBe(1);
      await page.keyboard.type("Still writing");
      await gateway.resolveDeferred("sessions.list", list([]));
      await expect.poll(() => sideDraftPane(page).count()).toBe(width === 390 ? 0 : 1);
      await page.waitForTimeout(300);
      await page.keyboard.type(" here");
      expect(await input.inputValue()).toBe("Still writing here");
      expect(await input.isVisible()).toBe(true);
      expect(await gateway.getRequests("sessions.create")).toHaveLength(0);
    });
  });

  it("does not report a failed lookup that a newer one replaced", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const match = { spawnedBy: parentKey, limit: 200 };
      const gateway = await installMockGateway(page, {
        sessionKey: parentKey,
        sessions: sessions.slice(0, 1),
        deferredRequests: [
          { method: "sessions.list", match },
          { method: "sessions.list", match },
        ],
      });
      await page.goto(`${suite.server.baseUrl}chat`);
      await chatInputs(page).first().click();
      await page.keyboard.press("ControlOrMeta+Shift+S");
      await expect.poll(() => lookups(gateway)).toBe(1);
      await page.keyboard.press("ControlOrMeta+Shift+S");
      await expect.poll(() => lookups(gateway)).toBe(2);
      await gateway.rejectDeferred("sessions.list", {
        code: "INVALID_REQUEST",
        message: "No list",
      });
      await gateway.resolveDeferred("sessions.list", list(sessions.slice(1)));
      await expect.poll(() => visibleChats(page).count()).toBe(2);
      await page.waitForTimeout(300);
      expect(await page.getByText("No list").count()).toBe(0);
    });
  });

  it("opens the latest side chat when the older one is hidden by a narrow window", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 800 } }, async ({ page }) => {
      await seedChatSettings(page, suite.server.baseUrl, {
        chatSplitLayout: splitColumns(sessions.slice(0, 2), 0),
      });
      await installMockGateway(page, { sessionKey: parentKey, sessions });
      await page.goto(new URL(controlUiSessionPath(parentKey), suite.server.baseUrl).href);
      await expect.poll(() => visibleChats(page).count()).toBe(2);
      await page.setViewportSize({ width: 390, height: 800 });
      await expect.poll(() => visibleChats(page).count()).toBe(1);
      await chatInputs(page).filter({ visible: true }).first().click();
      await page.keyboard.press("ControlOrMeta+Shift+S");
      await expect.poll(() => page.url()).toContain("latest");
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
