import type { Locator } from "playwright";
import { expect, it } from "vitest";
import { projectChatDisplayMessages } from "../../../src/gateway/chat-display-projection.js";
import {
  controlUiSessionUrl,
  defaultControlUiFeatureMethods,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { seedChatSettings } from "./chat-layout-fixtures.test-support.ts";
import { openChatSidePanelType, waitForPanelGeometry } from "./chat-side-panel.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI side conversation inset",
  browserLaunchOptions: { ignoreDefaultArgs: ["--hide-scrollbars"] },
});
const sessionKey = "agent:main:discord:channel:release-room";
const colin = { type: "profile" as const, id: "Colin" };
const users = [
  { id: "Riley", name: "Riley", self: true, identity: { type: "profile" as const, id: "Riley" } },
  { id: "Colin", name: "Colin", self: false, identity: colin },
];

function history() {
  const at = (index: number) => 1_800_000_000_000 + index * 60_000;
  return Array.from({ length: 40 }, (_, index) => {
    if (index % 6 === 2) {
      return [
        {
          role: "user",
          content: "I can take the changelog pass after lunch.",
          timestamp: at(index),
          __openclaw: { senderId: "Colin", senderIdentity: colin, senderName: "Colin" },
        },
      ];
    }
    if (index % 6 === 4) {
      return projectChatDisplayMessages([
        {
          role: "user",
          content: "Release build 05 passed on the device lane.",
          timestamp: at(index),
          provenance: {
            kind: "inter_session",
            sourceSessionKey: "agent:main:dashboard:release-health",
            sourceTool: "sessions_send",
            sourceSummary: "Release health",
          },
        },
      ]);
    }
    return [
      index % 2 === 0
        ? { role: "user", content: "Can you check the release checklist?", timestamp: at(index) }
        : {
            role: "assistant",
            content: "The checklist is ready. Two items still need review before the release.",
            timestamp: at(index),
          },
    ];
  }).flat();
}

function avatarGutter(conversation: Locator) {
  return conversation.evaluate((element) => {
    const column = element.querySelector(".chat-thread-inner")!.getBoundingClientRect();
    const messages = element
      .querySelector(".chat-group:not(.user) .chat-group-messages")!
      .getBoundingClientRect();
    return messages.left - column.left;
  });
}

suite.define(() => {
  it("keeps the group conversation avatar gutter beside a dashboard", async () => {
    await suite.withPage(
      { viewport: { width: 1440, height: 900 }, reducedMotion: "reduce", colorScheme: "dark" },
      async ({ page }) => {
        await seedChatSettings(page, suite.server.baseUrl, { themeMode: "dark" });
        await installMockGateway(page, {
          sessionKey,
          sessions: [{ key: sessionKey, label: "Release room", kind: "group", updatedAt: 1 }],
          presenceUsers: users,
          historyMessages: history(),
          featureMethods: [...defaultControlUiFeatureMethods, "board.get"],
          methodResponses: { "board.get": { sessionKey, tabs: [], widgets: [], revision: 1 } },
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
        const composer = page.locator(".agent-chat__composer-combobox textarea");
        await composer.waitFor();
        await openChatSidePanelType(page, "Dashboard");
        await waitForPanelGeometry(page);
        const main = page.locator('.sidebar-region__primary[data-region="main"]');
        await main.locator(".chat-group:not(.user) .chat-group-messages").first().waitFor();
        expect(await avatarGutter(main)).toBeGreaterThan(0);
      },
    );
  });
});
