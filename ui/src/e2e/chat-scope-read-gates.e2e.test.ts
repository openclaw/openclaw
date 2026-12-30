import { expect, it } from "vitest";
import {
  CONTROL_UI_SESSION_PULL_REQUESTS_CHANGED_EVENT,
  SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD as subscribe,
} from "../../../src/gateway/control-ui-contract.js";
import { controlUiSessionUrl, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiSessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import { publicationMethods } from "./chat-github-publication.test-support.ts";
import {
  createControlUiE2eSuite,
  createControlUiE2eContextOptions,
} from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Session-only chat read gates" });
const options = {
  ...createControlUiE2eContextOptions(),
  colorScheme: "light" as const,
  viewport: { height: 800, width: 1180 },
};
const scopes = ["operator.sessions.read", "operator.sessions.write"];

suite.define(() => {
  it.each(["owner", "member", "viewer"] as const)(
    "respects shared-session command access for a %s",
    async (sharingRole) => {
      await suite.withPage(options, async ({ page }) => {
        const blocked = sharingRole === "viewer";
        const reason = "session is shared for this connection";
        const row = {
          ...createControlUiSessionRow("agent:main:main", "Shared workspace", Date.now()),
          visibility: "shared",
          sharingRole,
          sendDisabledReason: blocked ? reason : null,
          spawnedCwd: "/workspace/synthetic-project",
        };
        const gateway = await installMockGateway(page, {
          sessionKey: row.key,
          sessions: [row],
          methodResponses: {
            "chat.startup": {
              sessionId: row.sessionId,
              sessionInfo: row,
              messages: [],
              metadata: { commands: [], models: [] },
            },
            "commands.list": blocked
              ? { __mockError: { code: "INVALID_REQUEST", message: reason } }
              : {
                  commands: [
                    {
                      name: "project-check",
                      textAliases: ["/project-check"],
                      description: "Check this project",
                      source: "plugin",
                      scope: "text",
                      acceptsArgs: false,
                    },
                  ],
                },
          },
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, row.key));
        const composer = page
          .locator(".agent-chat__composer-combobox textarea")
          .filter({ visible: true });
        await composer.waitFor();
        await gateway.waitForRequest("sessions.messages.subscribe");
        if (blocked) {
          await page.getByText(reason, { exact: false }).first().waitFor();
          expect(await composer.isEditable()).toBe(false);
          expect(await page.locator(".slash-menu[role='listbox']").count()).toBe(0);
          expect(await gateway.getRequests("commands.list")).toHaveLength(0);
        } else {
          await composer.fill("/project-check");
          await expect
            .poll(() => page.locator(".slash-menu-name").allTextContents())
            .toContain("/project-check");
          expect(await gateway.getRequests("commands.list")).toHaveLength(1);
        }
      });
    },
  );

  it("keeps operator session-only command menus free of forbidden catalog reads", async () => {
    await suite.withPage(options, async ({ page }) => {
      const row = {
        ...createControlUiSessionRow("agent:main:main", "Scoped workspace", Date.now()),
        sharingRole: "owner",
        spawnedCwd: "/workspace/synthetic-project",
      };
      const gateway = await installMockGateway(page, {
        sessionKey: row.key,
        sessions: [row],
        operatorScopes: scopes,
        featureMethods: ["chat.metadata", "chat.startup", "chat.send", "commands.list"],
        methodResponses: {
          "commands.list": {
            __mockError: { code: "FORBIDDEN", message: "missing scope: operator.read" },
          },
        },
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, row.key));
      const composer = page
        .locator(".agent-chat__composer-combobox textarea")
        .filter({ visible: true });
      await composer.fill("/help");
      await page.locator(".slash-menu[role='listbox']").waitFor();
      await expect
        .poll(() => page.locator(".slash-menu-name").allTextContents())
        .toContain("/help");
      expect(await gateway.getRequests("commands.list")).toHaveLength(0);
      expect(await page.getByText("missing scope: operator.read", { exact: false }).count()).toBe(
        0,
      );
    });
  });

  it.each(["chat", "new session"] as const)(
    "keeps the %s menu free of forbidden skill reads",
    async (place) => {
      await suite.withPage(options, async ({ page }) => {
        const row = {
          ...createControlUiSessionRow("agent:main:main", "Scoped workspace", Date.now()),
          sharingRole: "owner",
          toolOverrides: { skills: { "weekly-notes": false } },
        };
        const refused = {
          __mockError: { code: "FORBIDDEN", message: "missing scope: operator.read" },
        };
        const gateway = await installMockGateway(page, {
          sessionKey: row.key,
          sessions: [row],
          operatorScopes: scopes,
          methodResponses: { "skills.status": refused, "skills.library.list": refused },
        });
        await page.goto(
          place === "chat"
            ? controlUiSessionUrl(suite.server.baseUrl, row.key)
            : `${suite.server.baseUrl}new`,
        );
        await page.getByRole("button", { name: "Add attachment", exact: true }).click();
        const menu = page.locator(".agent-chat__capability-menu");
        await menu.locator('[data-value="open-connectors"]').click();
        await expect.poll(() => menu.getAttribute("data-view")).toBe("connectors");
        await menu.locator('[data-value="back"]').click();
        await menu.locator('[data-value="toggle-web-search"]').waitFor();
        expect(await menu.locator('[data-value="open-skills"]').count()).toBe(0);
        if (place === "chat") {
          await menu.locator('[data-value="open-session-tools"]').click();
          await menu.getByText("weekly-notes", { exact: true }).waitFor();
          expect(await menu.getByRole("alert").count()).toBe(0);
        }
        expect(await gateway.getRequests("skills.status")).toHaveLength(0);
        expect(await gateway.getRequests("skills.library.list")).toHaveLength(0);
      });
    },
  );

  it("shows a skill card as restricted without forbidden skill reads", async () => {
    await suite.withPage(options, async ({ page }) => {
      const row = createControlUiSessionRow("agent:main:main", "Scoped workspace", Date.now());
      const refused = {
        __mockError: { code: "FORBIDDEN", message: "missing scope: operator.read" },
      };
      const gateway = await installMockGateway(page, {
        sessionKey: row.key,
        sessions: [row],
        operatorScopes: scopes,
        historyMessages: [
          {
            role: "assistant",
            content: [
              {
                type: "clawhub",
                kind: "skill",
                id: "@openclaw/weather",
                skillRef: "@openclaw/weather",
                registry: "https://clawhub.ai",
                name: "Weather",
                official: true,
                installed: false,
              },
            ],
            timestamp: Date.now(),
          },
        ],
        methodResponses: { "skills.detail": refused, "skills.status": refused },
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, row.key));
      const card = page.locator("openclaw-chat-clawhub-card");
      await expect
        .poll(() => card.locator(".chat-clawhub-card__status").textContent())
        .toBe("Permission required");
      expect(await card.getByRole("button", { name: "Details", exact: true }).count()).toBe(1);
      expect(await card.getByRole("button", { name: "Retry", exact: true }).count()).toBe(0);
      expect(await gateway.getRequests("skills.detail")).toHaveLength(0);
      expect(await gateway.getRequests("skills.status")).toHaveLength(0);
    });
  });

  it("loads publication options while the own-PR read is unavailable", async () => {
    await suite.withPage(options, async ({ page }) => {
      const row = createControlUiSessionRow("agent:main:main", "Scoped workspace", Date.now());
      const gateway = await installMockGateway(page, {
        sessionKey: row.key,
        sessions: [row],
        operatorScopes: scopes,
        featureMethods: publicationMethods,
        methodResponses: {
          "sessions.github.options": {
            shared: null,
            personal: null,
            pendingPersonal: null,
            latestShared: null,
          },
          [subscribe]: { subscribed: true },
        },
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, row.key));
      await gateway.waitForRequest("sessions.messages.subscribe", { match: { key: row.key } });
      await page.locator("openclaw-chat-pane.chat-pane-cache__pane--active").waitFor();
      await gateway.waitForRequest("sessions.github.options");
      const ownRead = await gateway.waitForRequest(subscribe);
      expect(ownRead.params).toMatchObject({ sessionKeys: [row.key] });
      expect(ownRead.params).not.toHaveProperty("passiveSessionKeys");
      await gateway.emitGatewayEvent(CONTROL_UI_SESSION_PULL_REQUESTS_CHANGED_EVENT, {
        sessions: {
          [row.key]: {
            pullRequests: [],
            rateLimited: false,
            status: "unavailable",
            discardPrevious: true,
          },
        },
      });
      expect(await page.locator(".chat-pr__link").count()).toBe(0);
    });
  });
});
