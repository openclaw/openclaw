import { expect, it } from "vitest";
import { evaluateControlUiContext } from "../test-helpers/control-ui-e2e-context.ts";
import {
  controlUiBundledSettingsStorageKey,
  defaultControlUiFeatureMethods,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import {
  seedChatSettings,
  splitColumns,
  splitTranscripts,
} from "./chat-layout-fixtures.test-support.ts";
import { chatInputs, openSideDraft, sideDraftPane } from "./chat-side-fork.test-support.ts";
import { controlUiE2eBuiltModuleRequest } from "./control-ui-built-module.test-support.ts";
import {
  createControlUiE2eSuite,
  holdModuleResponse,
} from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Side chat draft composer" });

suite.define(() => {
  it("mentions a person in the first Side chat message", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        featureMethods: [...defaultControlUiFeatureMethods, "users.mentionable"],
        presenceUsers: [
          { self: true, id: "sender", identity: { type: "profile", id: "sender" }, name: "Sender" },
        ],
        methodResponses: {
          "users.mentionable": {
            users: [{ profileId: "harper", displayName: "Harper", online: true }],
            truncated: false,
          },
        },
      });
      await page.goto(`${suite.server.baseUrl}chat`);
      const side = await openSideDraft(page);
      await side.pressSequentially("Ask @ha");
      const menu = page.getByRole("listbox", { name: "Mention a person" });
      await menu.getByRole("option").first().click();
      await side.press("End");
      await side.pressSequentially("about it");
      await side.press("Enter");
      const create = await gateway.waitForRequest("sessions.create");
      expect(create.params).toMatchObject({
        fork: true,
        message: "Ask @Harper about it",
        mentions: [{ profileId: "harper" }],
      });
    });
  });

  it("sends a slash command typed first as the Side chat's first message", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const gateway = await installMockGateway(page);
      await page.goto(`${suite.server.baseUrl}chat`);
      const side = await openSideDraft(page);
      await gateway.deferNext("sessions.create");
      await side.fill("/status");
      await sideDraftPane(page).locator(".chat-send-btn--send:enabled").click();
      const create = await gateway.waitForRequest("sessions.create");
      expect(create.params).toMatchObject({ fork: true, surface: "side-chat", message: "/status" });
      const parent = chatInputs(page).first();
      await parent.click();
      await gateway.resolveDeferred("sessions.create");
      await expect.poll(() => sideDraftPane(page).count()).toBe(0);
      await expect.poll(() => chatInputs(page).count()).toBe(2);
      expect(await chatInputs(page).last().inputValue()).toBe("");
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
    });
  });

  it("keeps typing in the parent while Side chat loads for the first time", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const held = await holdModuleResponse(
        page,
        controlUiE2eBuiltModuleRequest("ui/src/pages/chat/side-chat.runtime.ts"),
      );
      try {
        const gateway = await installMockGateway(page);
        await page.goto(`${suite.server.baseUrl}chat`);
        const parent = chatInputs(page).first();
        await parent.click();
        await page.keyboard.press("ControlOrMeta+Shift+S");
        await held.request;
        await page.keyboard.type("Keep typing");
        held.release();
        const draft = sideDraftPane(page).getByRole("textbox", { name: "Chat composer" });
        await draft.waitFor();
        await page.waitForTimeout(500);
        await page.keyboard.type(" here");
        expect(await parent.inputValue()).toBe("Keep typing here");
        expect(await draft.inputValue()).toBe("");
        expect(await gateway.getRequests("sessions.create")).toHaveLength(0);
      } finally {
        held.release();
      }
    });
  });

  it("keeps saved split widths while a Side chat is unsent", async () => {
    await suite.withPage({ viewport: { width: 1800, height: 900 } }, async ({ page }) => {
      const rows = ["a", "b"].map((suffix) => ({
        key: `agent:main:split-${suffix}`,
        kind: "direct",
        label: `Split ${suffix}`,
        updatedAt: 1,
      }));
      await seedChatSettings(page, suite.server.baseUrl, {
        chatSplitLayout: splitColumns(rows, 0),
      });
      await installMockGateway(page, {
        sessionKey: rows[0]!.key,
        sessions: rows,
        sessionTranscripts: splitTranscripts(rows),
      });
      await page.goto(`${suite.server.baseUrl}chat/main/split-a`);
      await expect.poll(() => chatInputs(page).count()).toBe(2);
      await chatInputs(page).first().click();
      await openSideDraft(page, () => page.keyboard.press("ControlOrMeta+Shift+S"));
      await expect.poll(() => chatInputs(page).count()).toBe(3);
      const saved = await page.evaluate(
        (key) => JSON.parse(localStorage.getItem(key) ?? "{}").chatSplitLayout,
        controlUiBundledSettingsStorageKey(suite.server.baseUrl),
      );
      expect(saved.columns.flatMap((column: { panes: unknown[] }) => column.panes)).toHaveLength(2);
      expect(saved.columnWeights[0]).toBeCloseTo(0.5);
      expect(saved.columnWeights[1]).toBeCloseTo(0.5);
    });
  });

  it("keeps the parent composer focused when the user returns to it during the copy", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const gateway = await installMockGateway(page);
      await page.goto(`${suite.server.baseUrl}chat`);
      const parentUrl = page.url();
      const side = await openSideDraft(page);
      await gateway.deferNext("sessions.create");
      await side.fill("What changed?");
      await side.press("Enter");
      await gateway.waitForRequest("sessions.create");
      const parent = chatInputs(page).first();
      await parent.click();
      await parent.pressSequentially("Still typing");
      await gateway.resolveDeferred("sessions.create");
      await expect.poll(() => sideDraftPane(page).count()).toBe(0);
      await expect.poll(() => chatInputs(page).count()).toBe(2);
      await page.keyboard.type(" here");
      expect(await parent.inputValue()).toBe("Still typing here");
      expect(page.url()).toBe(parentUrl);
    });
  });

  it("keeps an unsent Side chat out of viewer presence", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        featureMethods: [...defaultControlUiFeatureMethods, "sessions.viewers.set"],
      });
      await page.goto(`${suite.server.baseUrl}chat`);
      await gateway.waitForRequest("sessions.viewers.set");
      const side = await openSideDraft(page);
      const pending = sideDraftPane(page);
      const key = await pending.evaluate((element) =>
        "sessionKey" in element && typeof element.sessionKey === "string" ? element.sessionKey : "",
      );
      expect(key).toMatch(/^agent:main:dashboard:/u);
      await side.fill("What changed?");
      const watched = async () =>
        (await gateway.getRequests("sessions.viewers.set")).some((request) =>
          JSON.stringify(request.params).includes(key),
        );
      expect(await watched()).toBe(false);
      await side.press("Enter");
      await expect.poll(() => pending.count()).toBe(0);
      await expect.poll(watched).toBe(true);
    });
  });
  it("keeps saved split widths after closing an unsent Side chat", async () => {
    await suite.withPage({ viewport: { width: 1800, height: 900 } }, async ({ page }) => {
      const rows = ["a", "b"].map((suffix) => ({
        key: `agent:main:close-${suffix}`,
        kind: "direct",
        label: `Close ${suffix}`,
        updatedAt: 1,
      }));
      await seedChatSettings(page, suite.server.baseUrl, {
        chatSplitLayout: splitColumns(rows, 0),
      });
      await installMockGateway(page, {
        sessionKey: rows[0]!.key,
        sessions: rows,
        sessionTranscripts: splitTranscripts(rows),
      });
      await page.goto(`${suite.server.baseUrl}chat/main/close-a`);
      await expect.poll(() => chatInputs(page).count()).toBe(2);
      await chatInputs(page).first().click();
      await openSideDraft(page, () => page.keyboard.press("ControlOrMeta+Shift+S"));
      await sideDraftPane(page).getByRole("button", { name: "Close pane", exact: true }).click();
      await expect.poll(() => sideDraftPane(page).count()).toBe(0);
      const saved = await page.evaluate(
        (key) => JSON.parse(localStorage.getItem(key) ?? "{}").chatSplitLayout,
        controlUiBundledSettingsStorageKey(suite.server.baseUrl),
      );
      expect(saved.columnWeights).toHaveLength(2);
      expect(saved.columnWeights[0]).toBeCloseTo(0.5);
      expect(saved.columnWeights[1]).toBeCloseTo(0.5);
    });
  });

  it("shows a hidden draft again when Side chat is reopened after the window narrows", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const gateway = await installMockGateway(page);
      await page.goto(`${suite.server.baseUrl}chat`);
      const parentUrl = page.url();
      const side = await openSideDraft(page);
      await side.fill("Half a question");
      await chatInputs(page).first().click();
      await page.setViewportSize({ width: 900, height: 900 });
      await expect.poll(() => side.isVisible()).toBe(false);
      await page.keyboard.press("ControlOrMeta+Shift+S");
      await expect.poll(() => side.isVisible()).toBe(true);
      await expect.poll(() => side.evaluate((el) => el === document.activeElement)).toBe(true);
      expect(await side.inputValue()).toBe("Half a question");
      expect(page.url()).toBe(parentUrl);
      expect(await gateway.getRequests("sessions.create")).toHaveLength(0);
      await side.press("Enter");
      expect((await gateway.waitForRequest("sessions.create")).params).toMatchObject({
        message: "Half a question",
      });
      await expect.poll(() => sideDraftPane(page).count()).toBe(0);
    });
  });

  it("keeps a draft in front while the user types and the window narrows", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const gateway = await installMockGateway(page);
      await page.goto(`${suite.server.baseUrl}chat`);
      const parentUrl = page.url();
      const side = await openSideDraft(page);
      await page.keyboard.type("What ");
      await page.setViewportSize({ width: 900, height: 900 });
      await expect.poll(() => chatInputs(page).filter({ visible: true }).count()).toBe(1);
      await page.keyboard.type("changed?");
      expect(await side.isVisible()).toBe(true);
      expect(await side.inputValue()).toBe("What changed?");
      expect(page.url()).toBe(parentUrl);
      await page.keyboard.press("Enter");
      expect((await gateway.waitForRequest("sessions.create")).params).toMatchObject({
        message: "What changed?",
      });
    });
  });

  it("gives a draft's width back to the pane it split from", async () => {
    await suite.withPage({ viewport: { width: 2200, height: 900 } }, async ({ page }) => {
      await installMockGateway(page);
      await page.goto(`${suite.server.baseUrl}chat`);
      await openSideDraft(page);
      await page.evaluate(() =>
        window.dispatchEvent(
          new CustomEvent("openclaw:ui-command", {
            detail: {
              command: { kind: "split", direction: "right", sessionKey: "agent:main:other" },
              sessionKey: "agent:main:main",
            },
            cancelable: true,
          }),
        ),
      );
      await expect.poll(() => chatInputs(page).count()).toBe(3);
      const saved = await page.evaluate(
        (key) => JSON.parse(localStorage.getItem(key) ?? "{}").chatSplitLayout,
        controlUiBundledSettingsStorageKey(suite.server.baseUrl),
      );
      expect(saved.columnWeights).toHaveLength(2);
      expect(saved.columnWeights[0]).toBeCloseTo(0.75);
      expect(saved.columnWeights[1]).toBeCloseTo(0.25);
    });
  });
  it("closes a reopened draft from the mobile header", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const gateway = await installMockGateway(page);
      await page.goto(`${suite.server.baseUrl}chat`);
      const parentUrl = page.url();
      const side = await openSideDraft(page);
      await side.fill("Never mind");
      await chatInputs(page).first().click();
      await page.setViewportSize({ width: 390, height: 844 });
      await page.keyboard.press("ControlOrMeta+Shift+S");
      await expect.poll(() => side.isVisible()).toBe(true);
      await sideDraftPane(page)
        .getByRole("button", { name: "Close pane", exact: true })
        .filter({ visible: true })
        .click();
      await expect.poll(() => sideDraftPane(page).count()).toBe(0);
      await expect.poll(() => chatInputs(page).filter({ visible: true }).count()).toBe(1);
      expect(page.url()).toBe(parentUrl);
      expect(await gateway.getRequests("sessions.create")).toHaveLength(0);
    });
  });
  it("keeps a reopened draft when Chat is shown again", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const gateway = await installMockGateway(page);
      await page.goto(`${suite.server.baseUrl}chat`);
      const parentUrl = page.url();
      const side = await openSideDraft(page);
      await side.fill("Keep this question");
      await chatInputs(page).first().click();
      await page.setViewportSize({ width: 390, height: 844 });
      await page.keyboard.press("ControlOrMeta+Shift+S");
      await expect.poll(() => side.isVisible()).toBe(true);
      await evaluateControlUiContext(page, (context) => context.navigate("appearance"));
      await expect.poll(() => page.url()).toContain("/settings/");
      await evaluateControlUiContext(
        page,
        (context, pathname) => context.navigate("chat", { pathname }),
        new URL(parentUrl).pathname,
      );
      await expect.poll(() => page.url()).toBe(parentUrl);
      await expect.poll(() => sideDraftPane(page).count()).toBe(1);
      expect(await side.inputValue()).toBe("Keep this question");
      const saved = await page.evaluate(
        (key) => JSON.parse(localStorage.getItem(key) ?? "{}").chatSplitLayout,
        controlUiBundledSettingsStorageKey(suite.server.baseUrl),
      );
      expect(saved).toBeUndefined();
      expect(await gateway.getRequests("sessions.create")).toHaveLength(0);
    });
  });

  it("keeps another selected split in front when the copy finishes", async () => {
    await suite.withPage({ viewport: { width: 2200, height: 900 } }, async ({ page }) => {
      const rows = ["a", "b"].map((suffix) => ({
        key: `agent:main:body-${suffix}`,
        kind: "direct",
        label: `Body ${suffix}`,
        updatedAt: 1,
      }));
      await seedChatSettings(page, suite.server.baseUrl, {
        chatSplitLayout: splitColumns(rows, 0),
      });
      const gateway = await installMockGateway(page, {
        sessionKey: rows[0]!.key,
        sessions: rows,
        sessionTranscripts: splitTranscripts(rows),
      });
      await page.goto(`${suite.server.baseUrl}chat/main/body-a`);
      await expect.poll(() => chatInputs(page).count()).toBe(2);
      await chatInputs(page).first().click();
      const side = await openSideDraft(page, () => page.keyboard.press("ControlOrMeta+Shift+S"));
      await gateway.deferNext("sessions.create");
      await side.fill("What changed?");
      await side.press("Enter");
      await gateway.waitForRequest("sessions.create");
      await chatInputs(page).last().click();
      await expect.poll(() => page.url()).toContain("body-b");
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      await gateway.resolveDeferred("sessions.create");
      await expect.poll(() => sideDraftPane(page).count()).toBe(0);
      await expect.poll(() => chatInputs(page).count()).toBe(3);
      await page.waitForTimeout(500);
      expect(page.url()).toContain("body-b");
    });
  });
  it("follows navigation to another session while a reopened draft is active", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        sessions: [
          { key: "agent:main:main", kind: "direct", label: "Main", updatedAt: 2 },
          { key: "agent:main:other", kind: "direct", label: "Other", updatedAt: 1 },
        ],
      });
      await page.goto(`${suite.server.baseUrl}chat`);
      const side = await openSideDraft(page);
      await side.fill("Keep this question");
      await chatInputs(page).first().click();
      await page.setViewportSize({ width: 900, height: 900 });
      await page.keyboard.press("ControlOrMeta+Shift+S");
      await expect.poll(() => side.isVisible()).toBe(true);
      await evaluateControlUiContext(page, (context) =>
        context.navigate("chat", { pathname: "/chat/main/other" }),
      );
      await expect.poll(() => page.url()).toContain("/chat/main/other");
      await expect.poll(() => side.isVisible()).toBe(false);
      await expect
        .poll(() =>
          page
            .locator("openclaw-chat-pane")
            .filter({ visible: true })
            .evaluateAll((panes) =>
              panes.map((pane) => ("sessionKey" in pane ? String(pane.sessionKey) : "")),
            ),
        )
        .toContain("agent:main:other");
      expect(await sideDraftPane(page).locator("textarea").inputValue()).toBe("Keep this question");
      expect(await gateway.getRequests("sessions.create")).toHaveLength(0);
    });
  });

  it("gives a draft's width back to its source column after the source pane closes", async () => {
    await suite.withPage({ viewport: { width: 2400, height: 1000 } }, async ({ page }) => {
      const keys = ["a", "b", "c"].map((suffix) => `agent:main:col-${suffix}`);
      const rows = keys.map((key, index) => ({
        key,
        kind: "direct",
        label: `Col ${index}`,
        updatedAt: 1,
      }));
      await seedChatSettings(page, suite.server.baseUrl, {
        chatSplitLayout: {
          activePaneId: "p1",
          columnWeights: [0.5, 0.5],
          columns: [
            {
              id: "c1",
              paneWeights: [0.5, 0.5],
              panes: [
                { id: "p1", sessionKey: keys[0] },
                { id: "p2", sessionKey: keys[1] },
              ],
            },
            { id: "c2", paneWeights: [1], panes: [{ id: "p3", sessionKey: keys[2] }] },
          ],
        },
      });
      await installMockGateway(page, {
        sessionKey: keys[0],
        sessions: rows,
        sessionTranscripts: splitTranscripts(rows),
      });
      await page.goto(`${suite.server.baseUrl}chat/main/col-a`);
      await expect.poll(() => chatInputs(page).count()).toBe(3);
      await chatInputs(page).first().click();
      await openSideDraft(page, () => page.keyboard.press("ControlOrMeta+Shift+S"));
      await page
        .locator("openclaw-chat-pane")
        .filter({ hasText: "Conversation Col 0" })
        .getByRole("button", { name: "Close pane", exact: true })
        .click();
      await expect.poll(() => chatInputs(page).count()).toBe(3);
      await page.evaluate((source) => {
        window.dispatchEvent(
          new CustomEvent("openclaw:ui-command", {
            detail: {
              command: { kind: "split", direction: "right", sessionKey: "agent:main:main" },
              sessionKey: source,
            },
            cancelable: true,
          }),
        );
      }, keys[1]);
      await expect.poll(() => chatInputs(page).count()).toBe(4);
      await sideDraftPane(page).getByRole("button", { name: "Close pane", exact: true }).click();
      await expect.poll(() => sideDraftPane(page).count()).toBe(0);
      const saved = await page.evaluate(
        (key) => JSON.parse(localStorage.getItem(key) ?? "{}").chatSplitLayout,
        controlUiBundledSettingsStorageKey(suite.server.baseUrl),
      );
      expect(saved.columnWeights).toHaveLength(3);
      expect(saved.columnWeights[0]).toBeCloseTo(0.375);
      expect(saved.columnWeights[1]).toBeCloseTo(0.125);
      expect(saved.columnWeights[2]).toBeCloseTo(0.5);
    });
  });
  it("saves the routed pane as active while a reopened draft is in front", async () => {
    await suite.withPage({ viewport: { width: 2200, height: 900 } }, async ({ page }) => {
      await installMockGateway(page, {
        sessions: [
          { key: "agent:main:main", kind: "direct", label: "Main", updatedAt: 2 },
          { key: "agent:main:other", kind: "direct", label: "Other", updatedAt: 1 },
        ],
      });
      await page.goto(`${suite.server.baseUrl}chat`);
      await chatInputs(page).first().click();
      await openSideDraft(page, () => page.keyboard.press("ControlOrMeta+Shift+S"));
      await page.evaluate(() => {
        window.dispatchEvent(
          new CustomEvent("openclaw:ui-command", {
            detail: {
              command: { kind: "split", direction: "right", sessionKey: "agent:main:other" },
              sessionKey: "agent:main:main",
            },
            cancelable: true,
          }),
        );
      });
      await expect.poll(() => chatInputs(page).count()).toBe(3);
      await chatInputs(page).first().click();
      await expect.poll(() => new URL(page.url()).pathname).toMatch(/^\/chat(\/main){0,2}$/u);
      await page.setViewportSize({ width: 900, height: 900 });
      await page.keyboard.press("ControlOrMeta+Shift+S");
      await expect.poll(() => sideDraftPane(page).locator("textarea").isVisible()).toBe(true);
      const saved = await page.evaluate(
        (key) => JSON.parse(localStorage.getItem(key) ?? "{}").chatSplitLayout,
        controlUiBundledSettingsStorageKey(suite.server.baseUrl),
      );
      const panes = saved.columns.flatMap(
        (column: { panes: { id: string; sessionKey: string }[] }) => column.panes,
      );
      expect(panes.map((pane: { sessionKey: string }) => pane.sessionKey)).toEqual([
        "agent:main:main",
        "agent:main:other",
      ]);
      expect(panes.find((pane: { id: string }) => pane.id === saved.activePaneId)?.sessionKey).toBe(
        "agent:main:main",
      );
    });
  });
  it("keeps the fork in the split when a reopened draft finishes in the background", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const gateway = await installMockGateway(page);
      await page.goto(`${suite.server.baseUrl}chat`);
      const parentPath = new URL(page.url()).pathname;
      const side = await openSideDraft(page);
      await chatInputs(page).first().click();
      await page.setViewportSize({ width: 900, height: 900 });
      await expect.poll(() => side.isVisible()).toBe(false);
      await page.keyboard.press("ControlOrMeta+Shift+S");
      await expect.poll(() => side.isVisible()).toBe(true);
      await gateway.deferNext("sessions.create");
      await side.fill("What changed?");
      await side.press("Enter");
      const create = await gateway.waitForRequest("sessions.create");
      const forkKey = String((create.params as { key?: unknown }).key);
      await evaluateControlUiContext(page, (context) => context.navigate("appearance"));
      await expect.poll(() => page.url()).toContain("/settings/");
      await gateway.resolveDeferred("sessions.create");
      await page.waitForTimeout(500);
      await evaluateControlUiContext(
        page,
        (context, pathname) => context.navigate("chat", { pathname }),
        parentPath,
      );
      await expect.poll(() => new URL(page.url()).pathname).toBe(parentPath);
      await page.waitForTimeout(500);
      const saved = await page.evaluate(
        (key) => JSON.parse(localStorage.getItem(key) ?? "{}").chatSplitLayout,
        controlUiBundledSettingsStorageKey(suite.server.baseUrl),
      );
      const keys = saved.columns.flatMap((column: { panes: { sessionKey: string }[] }) =>
        column.panes.map((pane) => pane.sessionKey),
      );
      expect(keys).toEqual(["agent:main:main", forkKey]);
    });
  });
  it("keeps an unsent draft while a separate new session starts", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const gateway = await installMockGateway(page);
      await page.goto(`${suite.server.baseUrl}chat`);
      const parentPath = new URL(page.url()).pathname;
      const side = await openSideDraft(page);
      await side.fill("Keep this question");
      await evaluateControlUiContext(page, (context) =>
        context.navigate("new-session", { search: "?agent=main" }),
      );
      const message = page.locator(".new-session-page__message").filter({ visible: true });
      await message.fill("A separate chat");
      await gateway.deferNext("sessions.create");
      await page.getByRole("button", { name: "Start session", exact: true }).click();
      await gateway.waitForRequest("sessions.create");
      await page
        .locator("openclaw-pending-session-create .chat-pane__header")
        .filter({ visible: true })
        .first()
        .waitFor();
      await page.waitForTimeout(300);
      await gateway.rejectDeferred("sessions.create", {
        code: "UNAVAILABLE",
        message: "Synthetic admission refused",
      });
      await expect.poll(() => message.inputValue()).toBe("A separate chat");
      await evaluateControlUiContext(
        page,
        (context, pathname) => context.navigate("chat", { pathname }),
        parentPath,
      );
      await expect.poll(() => new URL(page.url()).pathname).toBe(parentPath);
      await expect.poll(() => sideDraftPane(page).locator("textarea").isVisible()).toBe(true);
      expect(await sideDraftPane(page).locator("textarea").inputValue()).toBe("Keep this question");
    });
  });
  it("retires an unsent draft when the Gateway connection changes", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const gateway = await installMockGateway(page);
      await page.goto(`${suite.server.baseUrl}chat`);
      const side = await openSideDraft(page);
      await side.fill("Old connection question");
      const draftKey = await sideDraftPane(page).evaluate((pane) =>
        "sessionKey" in pane ? String(pane.sessionKey) : "",
      );
      expect(draftKey).toMatch(/^agent:main:dashboard:/u);
      const layoutKeys = () =>
        evaluateControlUiContext(page, () =>
          [...document.querySelectorAll("openclaw-chat-pane, openclaw-pending-session-create")].map(
            (pane) => ("sessionKey" in pane ? String(pane.sessionKey) : ""),
          ),
        );
      await evaluateControlUiContext(page, (context) =>
        context.gateway.connect({ token: "rotated-test-token" }),
      );
      await expect.poll(() => sideDraftPane(page).count()).toBe(0);
      await page.waitForTimeout(500);
      expect(await layoutKeys()).not.toContain(draftKey);
      const saved = await page.evaluate(
        (key) => JSON.parse(localStorage.getItem(key) ?? "{}").chatSplitLayout,
        controlUiBundledSettingsStorageKey(suite.server.baseUrl),
      );
      expect(JSON.stringify(saved ?? null)).not.toContain(draftKey);
      expect(await gateway.getRequests("sessions.create")).toHaveLength(0);
    });
  });
  it("opens a selected session beside a draft that outlived its parent", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        sessions: [
          { key: "agent:main:main", kind: "direct", label: "Main", updatedAt: 2 },
          { key: "agent:main:other", kind: "direct", label: "Other", updatedAt: 1 },
        ],
      });
      await page.goto(`${suite.server.baseUrl}chat`);
      const side = await openSideDraft(page);
      await side.fill("Keep this question");
      await page
        .locator("openclaw-chat-pane")
        .filter({ visible: true })
        .first()
        .getByRole("button", { name: "Close pane", exact: true })
        .click();
      await expect
        .poll(() => page.locator("openclaw-chat-pane").filter({ visible: true }).count())
        .toBe(0);
      await evaluateControlUiContext(page, (context) =>
        context.navigate("chat", { pathname: "/chat/main/other" }),
      );
      await expect.poll(() => page.url()).toContain("/chat/main/other");
      await expect
        .poll(() =>
          page
            .locator("openclaw-chat-pane")
            .filter({ visible: true })
            .evaluateAll((panes) =>
              panes.map((pane) => ("sessionKey" in pane ? String(pane.sessionKey) : "")),
            ),
        )
        .toEqual(["agent:main:other"]);
      expect(await sideDraftPane(page).locator("textarea").inputValue()).toBe("Keep this question");
      expect(await gateway.getRequests("sessions.create")).toHaveLength(0);
    });
  });
});
