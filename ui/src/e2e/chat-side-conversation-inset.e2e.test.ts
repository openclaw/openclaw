import photon from "@silvia-odwyer/photon-node";
import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import { projectChatDisplayMessages } from "../../../src/gateway/chat-display-projection.js";
import { selectChatLayoutAction } from "../test-helpers/chat-layout-menu.ts";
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

async function luminanceRow(page: Page, x: number, y: number, width: number) {
  const png = await page.screenshot({ clip: { x, y, width, height: 1 }, animations: "disabled" });
  const image = photon.PhotonImage.new_from_byteslice(png);
  try {
    const raw = image.get_raw_pixels();
    return Array.from({ length: raw.length / 4 }, (_, index) =>
      Math.round((raw[index * 4]! + raw[index * 4 + 1]! + raw[index * 4 + 2]!) / 3),
    );
  } finally {
    image.free();
  }
}

suite.define(() => {
  it("starts a docked group conversation at the panel's own inset", async () => {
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

        await composer.click();
        await selectChatLayoutAction(page, /^Swap /);
        const side = page.locator('.sidebar-region__primary[data-region="side"]');
        await side.locator(".chat-group:not(.user) .chat-group-messages").first().waitFor();
        await waitForPanelGeometry(page);
        expect(await avatarGutter(side)).toBeCloseTo(0, 0);
        await expect
          .poll(() =>
            side
              .locator(
                ".chat-group > .chat-avatar, .chat-group > .chat-avatar-slot, .chat-message--reply > .chat-avatar, .chat-message--reply > .chat-avatar-slot, .chat-message-avatar-anchor > .chat-avatar, .chat-message-avatar-anchor > .chat-avatar-slot, .chat-reply-connector",
              )
              .filter({ visible: true })
              .count(),
          )
          .toBe(0);

        const divider = page.getByRole("separator", { name: "Resize side panel" });
        const grip = (await divider.boundingBox())!;
        const composerBox = (await side.locator(".agent-chat__composer-shell").boundingBox())!;
        const row = await luminanceRow(
          page,
          Math.round(grip.x) + 1,
          Math.round(composerBox.y + composerBox.height) + 4,
          Math.round(grip.width) + 12,
        );
        expect(Math.max(...row) - Math.min(...row)).toBeLessThanOrEqual(1);
      },
    );
  });
});
