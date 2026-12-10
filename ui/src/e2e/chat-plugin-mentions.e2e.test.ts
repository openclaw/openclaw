import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import { createControlUiE2eArtifactDir } from "../test-helpers/control-ui-e2e-artifacts.ts";
import { takeControlUiViewportScreenshot } from "../test-helpers/control-ui-e2e-screenshot.ts";
import {
  defaultControlUiFeatureMethods,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { chatMessage } from "./chat-flow.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Control UI plugin mentions" });
const ICON = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
const plugin = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id,
  name,
  installed: true,
  enabled: true,
  state: "enabled",
  category: "tool",
  hasIcon: false,
  ...extra,
});
const plugins = {
  plugins: [
    plugin("canvas", "Canvas", { hasIcon: true }),
    plugin("calendar-plus", "Calendar Plus"),
    plugin("model-host", "Model Host", { category: "provider" }),
  ],
  diagnostics: [],
  mutationAllowed: false,
};
const methods = [...defaultControlUiFeatureMethods, "plugins.list", "users.mentionable"];
const viewport = { width: 1280, height: 800 };

async function proof(page: Page, artifactDir: string | undefined, name: string, target: Locator) {
  if (artifactDir) {
    await writeFile(
      path.join(artifactDir, name),
      await takeControlUiViewportScreenshot(page, page.locator(".shell"), [target]),
    );
  }
}

suite.define(() => {
  it("mentions a plugin from the composer, sends plain text, and pills it in the bubble", async () => {
    const artifactDir = process.env.OPENCLAW_UI_E2E_ARTIFACT_DIR?.trim()
      ? createControlUiE2eArtifactDir("chat-plugin-mentions")
      : undefined;
    await suite.withPage({ viewport }, async ({ page }) => {
      await page.route("**/__openclaw__/plugin-icon/canvas", (route) =>
        route.fulfill({ body: ICON, contentType: "image/png" }),
      );
      const gateway = await installMockGateway(page, {
        featureMethods: methods,
        deferredMethods: ["chat.send"],
        methodResponses: {
          "plugins.list": plugins,
          "users.mentionable": {
            users: [{ profileId: "harper", displayName: "Harper", online: true }],
            truncated: false,
          },
        },
        presenceUsers: [
          { self: true, id: "sender", identity: { type: "profile", id: "sender" }, name: "Sender" },
        ],
      });
      await page.goto(`${suite.server.baseUrl}chat`, { waitUntil: "domcontentloaded" });
      const composer = page.locator(".agent-chat__composer-combobox");
      const input = composer.getByRole("textbox");
      const menu = page.getByRole("listbox", { name: "Mention a person" });
      await input.pressSequentially("@ca");
      await menu.waitFor();
      const pluginRows = menu.getByRole("option").filter({ hasText: "@canvas" });
      await expect.poll(() => pluginRows.count()).toBe(1);
      expect(await menu.getByRole("option").filter({ hasText: "@model-host" }).count()).toBe(0);
      expect(await menu.textContent()).toContain("Plugins");
      const icon = pluginRows.locator("img");
      await expect
        .poll(() =>
          icon.evaluate((image) => image instanceof HTMLImageElement && image.naturalWidth > 0),
        )
        .toBe(true);
      await proof(page, artifactDir, "plugin-mention-menu.png", menu);

      await input.press("ArrowDown");
      await input.press("Enter");
      const rawValue = composer.locator("textarea");
      await expect.poll(() => rawValue.inputValue()).toBe("@canvas ");
      await page.locator(".agent-chat__plugin-draft-overlay").waitFor();
      await proof(page, artifactDir, "plugin-mention-overlay.png", composer);

      await input.pressSequentially("sketch a logo");
      await page.getByRole("button", { name: "Send message" }).click();
      const request = await gateway.waitForRequest("chat.send");
      expect(request.params).toMatchObject({ message: "@canvas sketch a logo" });
      expect(request.params).not.toHaveProperty("mentions");

      const pill = page.locator(".chat-group.user .chat-text openclaw-plugin-reference");
      await pill.waitFor();
      expect(await pill.getAttribute("data-plugin-id")).toBe("canvas");
      expect(await pill.textContent()).toContain("@canvas");
      await proof(page, artifactDir, "plugin-mention-bubble.png", page.locator(".chat-group.user"));
    });
  });

  it("shows the pill for a persisted leading @id and leaves other mentions plain", async () => {
    await suite.withPage({ viewport }, async ({ page }) => {
      await installMockGateway(page, {
        featureMethods: methods,
        methodResponses: { "plugins.list": plugins },
        historyMessages: [
          chatMessage("user", "@canvas sketch a logo", { timestamp: 1_800_000_000_000 }),
          chatMessage("user", "ask @canvas later", { timestamp: 1_800_000_060_000 }),
          chatMessage("user", "@model-host hello", { timestamp: 1_800_000_120_000 }),
          chatMessage("assistant", "@canvas is ready", { timestamp: 1_800_000_180_000 }),
        ],
      });
      await page.goto(`${suite.server.baseUrl}chat`, { waitUntil: "domcontentloaded" });
      const bubbles = page.locator(".chat-group.user .chat-text");
      await bubbles.filter({ hasText: "sketch a logo" }).waitFor();
      await expect.poll(() => page.locator(".chat-text openclaw-plugin-reference").count()).toBe(1);
      expect(
        await bubbles
          .filter({ hasText: "sketch a logo" })
          .locator("openclaw-plugin-reference")
          .count(),
      ).toBe(1);
      for (const text of ["ask @canvas later", "@model-host hello"]) {
        expect(
          await bubbles.filter({ hasText: text }).locator("openclaw-plugin-reference").count(),
        ).toBe(0);
      }
      expect(
        await page.locator(".chat-group.assistant .chat-text openclaw-plugin-reference").count(),
      ).toBe(0);
    });
  });
});
