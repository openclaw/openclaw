import type { Locator } from "playwright";
import { expect, it } from "vitest";
import {
  controlUiBundledSettingsStorageKey,
  controlUiSessionUrl,
  defaultControlUiFeatureMethods,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import type { ControlUiSessionFixture } from "../test-helpers/control-ui-session-fixtures.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Control UI Home context updates" });
const workKey = "agent:main:parser";
const homeKey = "agent:main:main";
function session(
  key: string,
  label: string,
  overrides: Partial<ControlUiSessionFixture> = {},
): ControlUiSessionFixture {
  return { key, label, kind: "direct", updatedAt: Date.now(), ...overrides };
}
const pageOptions = { viewport: { width: 1280, height: 900 } };

suite.define(() => {
  it.each(["workspace", "dashboard"] as const)(
    "keeps the Home conversation usable with a saved %s main panel",
    async (mainSlot) => {
      await suite.withPage(pageOptions, async ({ page }) => {
        const savedLayout = {
          columns: [
            {
              id: "side-panel-column",
              side: "right",
              panels: [mainSlot, "conversation"].map((slot) => ({ id: slot, slot })),
              activePanelId: "conversation",
              width: 480,
              height: 360,
            },
          ],
          mainPanelId: mainSlot,
          open: true,
        };
        const settingsKey = controlUiBundledSettingsStorageKey(suite.server.baseUrl);
        await page.addInitScript(
          ({ key, settings }) => localStorage.setItem(key, JSON.stringify(settings)),
          {
            key: settingsKey,
            settings: {
              sessionKey: workKey,
              sidebarSessionLayouts: { [homeKey]: savedLayout },
            },
          },
        );
        const gateway = await installMockGateway(page, {
          featureMethods: [...defaultControlUiFeatureMethods, "board.get"],
          sessionKey: workKey,
          sessions: [
            session(workKey, "Parser work"),
            session(homeKey, "Personal Home", {
              status: "failed",
              endedAt: Date.now(),
              lastRunError: "Run interrupted by a Gateway restart",
            }),
          ],
          historyMessages: [{ role: "assistant", content: "Home is ready to help." }],
          methodResponses: {
            "board.get": {
              sessionKey: homeKey,
              revision: 1,
              tabs: [{ tabId: "main", title: "Main", position: 0 }],
              widgets: [],
            },
          },
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, workKey));
        await gateway.waitForRequest("sessions.messages.subscribe", { match: { key: workKey } });
        await page.locator(".sidebar-footer-bar__home .session-glyph__content").click();
        const panel = page.locator("openclaw-assistant-panel");
        await panel.locator("openclaw-chat-pane").waitFor();
        await gateway.waitForRequest("sessions.messages.subscribe", { match: { key: homeKey } });
        const composer = panel.locator(".agent-chat__composer-combobox textarea");
        await expect.poll(() => composer.isVisible()).toBe(true);
        await composer.fill("Help with the current work");
        await composer.press("Enter");
        expect((await gateway.waitForRequest("chat.send")).params).toMatchObject({
          sessionKey: homeKey,
        });
        const settings = await page.evaluate(
          (key) => JSON.parse(localStorage.getItem(key) ?? "{}"),
          settingsKey,
        );
        const layout = settings.sidebarSessionLayouts[homeKey];
        expect(layout).not.toHaveProperty("mainPanelId");
        expect(layout.open).toBe(true);
        expect(layout.columns).toEqual([
          {
            ...savedLayout.columns[0],
            panels: [{ id: mainSlot, slot: mainSlot }],
            activePanelId: mainSlot,
          },
        ]);
      });
    },
  );

  it("keeps automatic page context out of Home after reconnecting and renaming the source session", async () => {
    await suite.withPage(pageOptions, async ({ page }) => {
      const work = session(workKey, "Parser work", {
        agentId: "main",
        sessionId: "parser-incarnation",
        spawnedWorkspaceDir: "/worktrees/parser",
      });
      const home = session(homeKey, "Personal Home", {
        agentId: "main",
        updatedAt: work.updatedAt,
      });
      const gateway = await installMockGateway(page, {
        sessionKey: work.key,
        sessions: [work, home],
        historyMessages: [
          { role: "assistant", content: [{ type: "text", text: "Parser workspace ready." }] },
        ],
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, work.key));
      await page.locator(".sidebar-footer-bar__home").click();
      const panel = page.locator("openclaw-assistant-panel");
      await panel.locator("openclaw-chat-pane").waitFor();

      await panel.evaluate(async (element) => {
        const parent = element.parentElement!;
        const next = element.nextSibling;
        element.remove();
        parent.insertBefore(element, next);
        await (element as HTMLElement & { updateComplete: Promise<boolean> }).updateComplete;
      });

      const renamed = { ...work, label: "Renamed workspace", updatedAt: Date.now() + 1 };
      await gateway.setSessionsListResponse({
        ts: Date.now(),
        path: "",
        count: 2,
        defaults: { modelProvider: "openai", model: "gpt-5.6-luna", contextTokens: null },
        sessions: [renamed, home],
      });
      await gateway.emitGatewayEvent("sessions.changed", {
        ...renamed,
        sessionKey: work.key,
        reason: "patch",
      });
      const row = page.locator(`.sidebar-recent-session[data-session-key="${work.key}"]`);
      await expect.poll(() => row.textContent()).toContain(renamed.label);
      expect(await panel.locator(".assistant-panel-context").count()).toBe(0);

      const composer = panel.locator(".agent-chat__composer-combobox textarea");
      await composer.fill("Review the current work");
      await composer.press("Enter");
      const sent = await gateway.waitForRequest("chat.send");
      expect(sent.params).toMatchObject({
        message: "Review the current work",
        sessionKey: homeKey,
      });
      expect(sent.params).not.toHaveProperty("workContext");
      expect(await gateway.getRequests("chat.send")).toHaveLength(1);
    });
  });

  it("keeps Home search and history retry below the agent identity", async () => {
    await suite.withPage(pageOptions, async ({ page }) => {
      const messages = Array.from({ length: 12 }, (_, index) => ({
        role: index % 2 ? "assistant" : "user",
        content: `Launch note ${index}`,
        __openclaw: { id: `note-${index}`, seq: index + 1 },
      }));
      const gateway = await installMockGateway(page, {
        sessionKey: workKey,
        sessions: [session(workKey, "Parser work"), session(homeKey, "Personal Home")],
        subscriptionInitialHistory: false,
        methodResponses: {
          "chat.startup": { messages, hasMore: false, sessionId: "home", thinkingLevel: null },
        },
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, workKey));
      await page.locator(".sidebar-footer-bar__home").click();
      const panel = page.locator("openclaw-assistant-panel");
      await panel.getByText("Launch note 11", { exact: true }).waitFor();
      const identityBottom = async () =>
        (await panel.locator(".assistant-panel-identity__name").boundingBox())!.y +
        (await panel.locator(".assistant-panel-identity__name").boundingBox())!.height;
      const reachable = (control: Locator) =>
        control.evaluate((element) => {
          const box = element.getBoundingClientRect();
          const hit = document.elementFromPoint(box.left + 8, box.top + 4);
          return hit === element || element.contains(hit);
        });

      await panel.locator(".agent-chat__composer-combobox textarea").click();
      await page.keyboard.press("ControlOrMeta+f");
      const search = panel.locator(".agent-chat__search-bar input");
      await search.waitFor();
      expect((await search.boundingBox())!.y).toBeGreaterThan(await identityBottom());
      expect(await reachable(search)).toBe(true);
      await page.keyboard.press("Escape");
      await search.waitFor({ state: "detached" });

      const before = (await gateway.getRequests("chat.startup")).filter(
        (request) => (request.params as { sessionKey?: string }).sessionKey === homeKey,
      ).length;
      await gateway.deferNext("chat.startup", { sessionKey: homeKey });
      await gateway.setOnline(false);
      await gateway.setOnline(true);
      await gateway.waitForRequest("chat.startup", {
        after: before,
        match: { sessionKey: homeKey },
      });
      await gateway.rejectDeferred("chat.startup", {
        code: "GATEWAY_ERROR",
        message: "Synthetic history refresh failed.",
      });
      const retry = panel
        .locator(".chat-history-error--inline")
        .getByRole("button", { name: "Retry", exact: true });
      await retry.waitFor();
      expect((await retry.boundingBox())!.y).toBeGreaterThan(await identityBottom());
      expect(await reachable(retry)).toBe(true);
    });
  });
});
