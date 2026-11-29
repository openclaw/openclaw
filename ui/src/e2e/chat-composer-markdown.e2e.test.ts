import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { chatFixture, composer, configResponse } from "./chat-flow-fixtures.test-support.ts";
import { createChatFlowE2eSuite, requireRecord } from "./chat-flow.test-support.ts";

const suite = createChatFlowE2eSuite();
const source = [
  "Review **bold** and *italic* with `inline code`.",
  "## Release notes",
  "- Keep the exact Markdown source",
  "> A draft is still editable text",
  "Ready for review.",
].join("\n");

suite.define(() => {
  it("styles a native draft, reveals editable markers, undoes, and sends the exact source", async () => {
    const { page, gateway } = await chatFixture(
      suite,
      {
        assistantName: "OpenClaw",
        historyMessages: [],
        methodResponses: {
          "config.get": configResponse({ theme: "claw", themeMode: "dark" }, "markdown-proof"),
        },
      },
      { colorScheme: "dark", viewport: { width: 1280, height: 900 } },
    );
    await page.goto(`${suite.server.baseUrl}chat`);
    const textarea = composer(page);
    await textarea.waitFor({ state: "visible" });
    await textarea.click();
    await page.keyboard.type("Review **bold");
    expect(await textarea.inputValue()).toBe("Review **bold");
    expect(await textarea.isVisible()).toBe(true);

    // Native browser input completes the Markdown and hands off to the actual
    // composer, not a test-created editor or a private CodeMirror transaction.
    await page.keyboard.insertText(source.slice("Review **bold".length));
    const editor = page.locator('[data-composer-editor="true"]');
    await editor.waitFor({ state: "visible" });
    await expect.poll(() => textarea.isVisible()).toBe(false);
    await expect.poll(() => textarea.inputValue()).toBe(source);
    const bold = editor.locator(".chat-composer-rich-strong");
    const italic = editor.locator(".chat-composer-rich-emphasis");
    await expect.poll(() => bold.textContent()).toBe("bold");
    expect(await bold.evaluate((node) => getComputedStyle(node).fontWeight)).toBe("700");
    expect(await italic.evaluate((node) => getComputedStyle(node).fontStyle)).toBe("italic");
    expect(await editor.locator(".chat-composer-rich-heading-2").textContent()).toBe(
      "Release notes",
    );
    expect(await editor.locator(".chat-composer-rich-code").textContent()).toBe("inline code");
    expect(await editor.textContent()).not.toContain("**bold**");

    // A real pointer caret reveals the literal syntax. Editing and undo must
    // round-trip the public source bridge without dropping any other lines.
    await bold.click();
    await expect.poll(() => editor.locator(".cm-line").first().textContent()).toContain("**bold**");
    await page.keyboard.type("X");
    await expect.poll(() => textarea.inputValue()).not.toBe(source);
    const edited = await textarea.inputValue();
    expect(edited.replace("X", "")).toBe(source);
    expect(await bold.textContent()).toContain("X");
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(() => textarea.inputValue()).toBe(source);
    await page.keyboard.press(process.platform === "darwin" ? "Meta+ArrowDown" : "Control+End");
    await expect.poll(() => editor.textContent()).not.toContain("**bold**");
    expect(await gateway.getRequests("chat.send")).toHaveLength(0);

    await expect.poll(() => page.locator("html").getAttribute("data-theme-mode")).toBe("dark");
    const shell = page.locator(".agent-chat__composer-shell");
    const frame = await takeControlUiScreenshotFrame(page, shell, [editor, bold, italic], {
      animations: "disabled",
      elements: [shell, editor],
      viewport: { width: 1280, height: 900 },
    });
    await writeFile(path.join(suite.artifactDir, "after-clean.png"), frame.png);
    await writeFile(path.join(suite.artifactDir, "after-composer.png"), frame.elements[0]!.png);
    await writeFile(
      path.join(suite.artifactDir, "after-bounds.json"),
      JSON.stringify(
        frame.elements.map(({ bounds, pixelBounds }, index) => ({
          element: index === 0 ? "composer-shell" : "editor",
          bounds,
          pixelBounds,
        })),
        null,
        2,
      ),
    );

    await page.getByRole("button", { name: "Send message", exact: true }).click();
    const request = await gateway.waitForRequest("chat.send");
    expect(requireRecord(request.params)).toMatchObject({
      sessionKey: "agent:main:main",
      message: source,
    });
    expect(await gateway.getRequests("chat.send")).toHaveLength(1);
    await expect.poll(() => textarea.inputValue()).toBe("");
    // Clearing the visible editor matters too; only its real placeholder may remain.
    await expect
      .poll(async () => {
        if (!(await editor.isVisible())) {
          return (await textarea.inputValue()) === "";
        }
        const text = await editor.textContent();
        if (text === "") {
          return true;
        }
        const placeholder = editor.locator('.cm-placeholder[aria-hidden="true"]');
        const nativePlaceholder = await textarea.getAttribute("placeholder");
        return (
          Boolean(nativePlaceholder) &&
          (await placeholder.count()) === 1 &&
          (await placeholder.isVisible()) &&
          (await placeholder.textContent()) === nativePlaceholder &&
          text === nativePlaceholder
        );
      })
      .toBe(true);
    expect((await editor.isVisible()) || (await textarea.isVisible())).toBe(true);
  });
});
