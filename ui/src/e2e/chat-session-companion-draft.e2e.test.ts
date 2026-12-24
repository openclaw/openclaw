import { expect, it } from "vitest";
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

  it("brings a hidden draft back as a Side chat after the window narrows", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const gateway = await installMockGateway(page);
      await page.goto(`${suite.server.baseUrl}chat`);
      const side = await openSideDraft(page);
      await side.fill("Half a question");
      await chatInputs(page).first().click();
      await page.setViewportSize({ width: 900, height: 900 });
      await page.keyboard.press("ControlOrMeta+Shift+S");
      const create = await gateway.waitForRequest("sessions.create");
      expect(create.params).toMatchObject({ fork: true, surface: "side-chat" });
      expect(create.params).not.toHaveProperty("message");
      await expect.poll(() => sideDraftPane(page).count()).toBe(0);
      const shown = page
        .locator("openclaw-chat-pane")
        .getByRole("textbox", { name: "Chat composer", exact: true })
        .filter({ visible: true });
      await expect.poll(() => shown.count()).toBe(1);
      await expect.poll(() => shown.inputValue()).toBe("Half a question");
    });
  });
  it("leaves focus in the parent when the user returns there during a narrow reopen", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const gateway = await installMockGateway(page);
      await page.goto(`${suite.server.baseUrl}chat`);
      const parentUrl = page.url();
      const side = await openSideDraft(page);
      await side.fill("Half a question");
      const parent = chatInputs(page).first();
      await parent.click();
      await page.setViewportSize({ width: 900, height: 900 });
      await gateway.deferNext("sessions.create");
      await page.keyboard.press("ControlOrMeta+Shift+S");
      await gateway.waitForRequest("sessions.create");
      await parent.click();
      await page.keyboard.type("Still here");
      await gateway.resolveDeferred("sessions.create");
      await expect.poll(() => sideDraftPane(page).count()).toBe(0);
      await page.waitForTimeout(500);
      await page.keyboard.type(" typing");
      expect(await parent.inputValue()).toBe("Still here typing");
      expect(page.url()).toBe(parentUrl);
    });
  });
});
