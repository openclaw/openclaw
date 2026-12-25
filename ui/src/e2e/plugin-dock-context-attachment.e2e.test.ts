import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { storedChatOutboxScopeKey } from "../lib/chat/outbox-store-scope.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import {
  defaultControlUiFeatureMethods,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { rasterizeProofAnnotations } from "../test-helpers/proof-annotations.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { catalog } from "./native-plugin-ui.test-support.ts";
import { waitForCommittedComposerDraft } from "./settle.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Plugin dock context attachment" });
const card = { page: "proof", title: "Welcome email", detail: { cardId: "card-1" } };
const pluginModule = (sessionKey: string, focusComposer?: boolean) => `export default {
  id: "ui-fixture",
  activate(host) {
    host.ui.registerPage({id: "proof", label: "UI fixture", mount(container, context) {
      const open = document.createElement("button");
      open.textContent = "Open card";
      open.onclick = () => context.host.dock.openSession({
        sessionKey: ${JSON.stringify(sessionKey)}, agentId: "main", label: "Card chat", context: ${JSON.stringify(card)},
        ${focusComposer ? "focusComposer: true," : ""}
      });
      const editor = document.createElement("card-editor");
      const notes = document.createElement("textarea");
      notes.placeholder = "Card notes";
      editor.attachShadow({ mode: "open" }).append(notes);
      const rich = document.createElement("rich-editor");
      rich.role = "textbox";
      const surface = document.createElement("div");
      surface.tabIndex = 0;
      rich.attachShadow({ mode: "open" }).append(surface);
      container.append(open, editor, rich);
    }});
  },
};`;

const gatewayOptions = {
  featureMethods: [
    ...defaultControlUiFeatureMethods,
    "plugins.controlUi.list",
    "plugins.controlUi.report",
  ],
  methodResponses: {
    "plugins.controlUi.list": catalog("one"),
    "plugins.controlUi.report": { ok: true },
  },
};

suite.define(() => {
  it("attaches a plugin reference to the dock composer for one accepted send", async () => {
    await suite.withPage({ viewport: { width: 1280, height: 860 } }, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        ...gatewayOptions,
        deferredMethods: ["chat.send"],
      });
      await page.route("**/__openclaw__/plugins/control-ui/ui-fixture/*/index.js", (route) =>
        route.fulfill({
          status: 200,
          contentType: "text/javascript",
          body: pluginModule("agent:main:main", true),
        }),
      );
      await page.goto(`${suite.server.baseUrl}plugin?plugin=ui-fixture&id=proof`);
      const dock = page.locator("openclaw-assistant-panel");
      const composer = dock.locator(".agent-chat__input");
      const textarea = composer.locator("textarea").first();
      await page.getByRole("button", { name: "Talk to your Home agent", exact: true }).click();
      await textarea.waitFor();
      const open = page.getByRole("button", { name: "Open card", exact: true });
      await open.click();
      const chip = composer.locator(".chat-attachment-thumb", { hasText: card.title });
      await chip.waitFor();
      expect(await textarea.evaluate((element) => document.activeElement === element)).toBe(true);
      expect(await dock.getByText("Working on:").count()).toBe(0);
      expect(await chip.locator(".chat-attachment-preview-icon svg").count()).toBe(1);
      const frame = await takeControlUiScreenshotFrame(page, composer, [chip], {
        elements: [chip],
        animations: "disabled",
      });
      await writeFile(path.join(suite.artifactDir, "after-clean.png"), frame.png);
      await writeFile(
        path.join(suite.artifactDir, "after-annotated.png"),
        await rasterizeProofAnnotations(suite.browser, {
          viewport: page.viewportSize()!,
          scale: await page.evaluate(() => window.devicePixelRatio),
          image: frame.png,
          annotations: [
            {
              kind: "outline",
              rect: frame.elements[0]!.bounds,
              text: "Card attached for the next message",
              labelAt: { x: frame.elements[0]!.bounds.x, y: frame.elements[0]!.bounds.y - 70 },
              color: "#2563EB",
            },
          ],
        }),
      );

      const send = dock.getByRole("button", { name: "Send message", exact: true });
      expect((await send.isVisible()) && (await send.isEnabled())).toBe(false);
      const sendAndWait = async (text: string, submit = () => send.click()) => {
        const count = (await gateway.getRequests("chat.send")).length;
        await textarea.fill(text);
        await submit();
        return (await gateway.waitForRequest("chat.send", { after: count })).params;
      };
      expect(await sendAndWait("Draft a reply", () => textarea.press("Enter"))).toMatchObject({
        message: "Draft a reply",
        workContext: card,
      });
      await chip.waitFor({ state: "detached" });
      expect(await textarea.inputValue()).toBe("");
      await gateway.rejectDeferred("chat.send", { code: "INVALID_REQUEST", message: "Refused." });
      const retried = (await gateway.getRequests("chat.send")).length;
      await dock.getByText("Retry", { exact: true }).click();
      expect((await gateway.waitForRequest("chat.send", { after: retried })).params).toMatchObject({
        message: "Draft a reply",
        workContext: card,
      });
      expect(await sendAndWait("Thanks")).not.toHaveProperty("workContext");
      for (const field of [page.getByPlaceholder("Card notes"), page.locator("rich-editor div")]) {
        await field.evaluate((element) =>
          document.addEventListener("click", () => element.focus(), { once: true }),
        );
        await open.click();
        await chip.waitFor();
        expect(await field.evaluate((element) => element.matches(":focus"))).toBe(true);
        await chip.getByRole("button", { name: `Remove ${card.title}`, exact: true }).click();
        await chip.waitFor({ state: "detached" });
      }
      expect(await sendAndWait("Without the card")).not.toHaveProperty("workContext");
    });
  });

  it("adds the reference to a saved dock draft after a reload", async () => {
    await suite.withPage({ viewport: { width: 1280, height: 860 } }, async ({ page }) => {
      await installMockGateway(page, gatewayOptions);
      await page.route("**/__openclaw__/plugins/control-ui/ui-fixture/*/index.js", (route) =>
        route.fulfill({
          status: 200,
          contentType: "text/javascript",
          body: pluginModule("agent:main:card"),
        }),
      );
      const pluginUrl = `${suite.server.baseUrl}plugin?plugin=ui-fixture&id=proof`;
      const openCard = page.getByRole("button", { name: "Open card", exact: true });
      const dock = page.locator("openclaw-assistant-panel");
      const chips = dock.locator(".agent-chat__input .chat-attachment-thumb");
      await page.goto(pluginUrl);
      await openCard.press("Enter");
      await chips.filter({ hasText: card.title }).waitFor();
      expect(await openCard.evaluate((button) => document.activeElement === button)).toBe(true);
      await dock.locator(".agent-chat__file-input").setInputFiles({
        name: "brief.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("Saved with the draft."),
      });
      const scopeKey = `chat:v3:${storedChatOutboxScopeKey({ sessionKey: "agent:main:card", agentId: "main" })}`;
      await waitForCommittedComposerDraft(page, scopeKey, "", [card.title, "brief.txt"]);
      await page.goto(pluginUrl);
      await openCard.press("Enter");
      await chips.filter({ hasText: card.title }).waitFor();
      await chips.filter({ hasText: "brief.txt" }).waitFor();
      expect(await chips.count()).toBe(2);
      await waitForCommittedComposerDraft(page, scopeKey, "", ["brief.txt", card.title]);
    });
  });
});
