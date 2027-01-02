import { readFileSync } from "node:fs";
import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { scrollChatThreadToTop, waitForChatScrollIdle } from "./chat-flow.test-support.ts";
import {
  exactButton,
  polledAttribute,
  polledClipboard,
  polledCount,
  polledFocus,
} from "./chat-presentation.test-support.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Chat content context copy",
  browserLaunchOptions: { headless: true },
});
const userMarkdown = "Please preserve **this formatting**.\n\nSecond paragraph.";
const code =
  "\n  const lines = [\n" +
  ["first", "second", "third", "fourth", "fifth", "sixth", "<copy>", "café"]
    .map((line) => `    "${line}",`)
    .join("\n") +
  "\n  ];\n\tconsole.log(lines);\n  ";
const tableMarkdown = "| Name | Value |\n| --- | --- |\n| alpha | 1 |\n| café | `<ready>` |";
const tableText = "Name\tValue\nalpha\t1\ncafé\t<ready>";
const selectionParagraph = "Select just these words for the clipboard.";
const fractionSentence = String.raw`The probability is \(\frac{1}{2}\) for this outcome.`;
const linkedFractionSentence = String.raw`A linked fraction \(\frac{3}{4}\) stays intact.`;
const richSelectionMarkdown =
  '# Clipboard heading\n\n**Bold words** and [linked words](https://example.com/selection).\n\n\\(PUBLIC_FORMULA\\)\n\n| Item | Value |\n| --- | --- |\n| One | Two |\n\n4. Alpha\n5. Bravo\n6. Charlie\n\nBefore tree.\n\n```json\n{"outer":{"hiddenGroup":{"secret":"COLLAPSED_VALUE"}}}\n```\n\nAfter tree.\n\n- [x] Finished task\n- [ ] Pending task';
const nonbreakingCode = "A\u00a0B\n  indented";
const assistantMarkdown = [
  selectionParagraph,
  `[${linkedFractionSentence}](#copy-reference)`,
  fractionSentence.replace("The probability", "[The probability](https://example.com/probability)"),
  `\`\`\`ts\n${code}\n\`\`\``,
  tableMarkdown + "\n| Half | \\[\\frac{1}{2}\\] |",
  "[Reference](https://example.com/copy-reference)",
  "- [ ] Keep this item unchecked",
].join("\n\n");
const fileUrl = "/__openclaw__/assistant-media?source=notes.txt&mediaTicket=copy-proof";
const imageData =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=";
const videoUrl = `data:video/mp4;base64,${readFileSync(
  new URL("./fixtures/video-poster.mp4", import.meta.url),
).toString("base64")}`;

const message = (role: string, id: string, seq: number, content: unknown[]) => ({
  role,
  content,
  timestamp: 1_700_000_000_000 + (seq - 1) * 1000,
  __openclaw: { id, seq },
});
const attachment = (kind: string, label: string, mimeType: string, url: string) => ({
  type: "attachment",
  attachment: { kind, label, mimeType, url },
});

async function withClipboard(run: (page: Page) => Promise<void>) {
  await suite.withPage(createControlUiE2eContextOptions(), async ({ context, page }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"], {
      origin: new URL(suite.server.baseUrl).origin,
    });
    await run(page);
  });
}

const clipboardHtml = (page: Page) =>
  page.evaluate(
    async () => await (await (await navigator.clipboard.read())[0]!.getType("text/html")).text(),
  );
const clipboardLink = (page: Page) =>
  page.evaluate(async () => {
    const item = (await navigator.clipboard.read())[0]!;
    const html = item.types.includes("text/html")
      ? await (await item.getType("text/html")).text()
      : "";
    const content = new DOMParser().parseFromString(html, "text/html");
    return { text: content.body.textContent, href: content.querySelector("a")?.href };
  });

suite.define(() => {
  it("keeps an expanded table on append and retires it when the same chat resets", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const sessionKey = "agent:main:main";
      const original = message("assistant", "original-table", 1, [
        { type: "text", text: tableMarkdown },
      ]);
      const gateway = await installMockGateway(page, { sessionKey, historyMessages: [original] });
      await page.goto(`${suite.server.baseUrl}chat`);
      await gateway.waitForRequest("sessions.messages.subscribe");
      await exactButton(page, "Expand table").click();
      const dialog = page.getByRole("dialog", { name: "Expanded table" });
      const close = exactButton(dialog, "Close expanded table");
      await polledFocus(close).toBe(true);

      const note = message("user", "table-note", 2, [{ type: "text", text: "One more note." }]);
      await gateway.setHistoryMessages([original, note]);
      await gateway.emitGatewayEvent("session.message", {
        sessionKey,
        messageId: note["__openclaw"].id,
        messageSeq: note["__openclaw"].seq,
        message: note,
      });
      await page.getByText("One more note.", { exact: true }).waitFor({ state: "attached" });
      await polledFocus(close).toBe(true);

      const replacement = message("assistant", "replacement-table", 1, [
        { type: "text", text: "| Name |\n| --- |\n| Replacement |" },
      ]);
      await gateway.setHistoryMessages([replacement]);
      await gateway.emitGatewayEvent("sessions.changed", { sessionKey, reason: "reset" });
      const row = page.locator('.chat-bubble[data-entry-id="replacement-table"]');
      await row.waitFor({ state: "attached" });
      await polledCount(dialog).toBe(0);

      const expand = exactButton(row, "Expand table");
      await expand.click();
      await dialog.getByRole("cell", { name: "Replacement" }).waitFor();
      await page.keyboard.press("Escape");
      await polledFocus(expand).toBe(true);
    });
  });

  it.each(["unavailable", "rejecting"])(
    "copies expanded-table TSV when clipboard.writeText is %s",
    async (clipboardMode) => {
      await withClipboard(async (page) => {
        await installMockGateway(page, {
          historyMessages: [
            message("assistant", "fallback-copy-table", 1, [{ type: "text", text: tableMarkdown }]),
          ],
        });
        await page.goto(`${suite.server.baseUrl}chat`);
        await exactButton(page, "Expand table").click();
        const expandedTable = page.locator(".markdown-table-dialog");
        await expandedTable.waitFor({ state: "visible" });
        await page.evaluate(async (mode) => {
          await navigator.clipboard.writeText("Before modal fallback copy.");
          Object.defineProperty(navigator.clipboard, "writeText", {
            configurable: true,
            value:
              mode === "unavailable"
                ? undefined
                : async () => {
                    throw new DOMException("Clipboard write denied", "NotAllowedError");
                  },
          });
        }, clipboardMode);

        await expandedTable.locator("td").first().click({ button: "right" });
        const menu = page.locator(".chat-reply-context-menu");
        await menu.getByRole("menuitem", { name: "Copy table", exact: true }).click();
        await polledClipboard(page).toBe(tableText);
        await polledCount(menu).toBe(0);
        expect(await expandedTable.isVisible()).toBe(true);
        await exactButton(expandedTable, "Close expanded table").click();
        await expandedTable.waitFor({ state: "detached" });
      });
    },
  );

  it("copies clicked chat content through the browser clipboard and preserves native controls", async () => {
    await withClipboard(async (page) => {
      const gateway = await installMockGateway(page, {
        historyMessages: [
          message("user", "copy-user", 1, [
            { type: "text", text: userMarkdown },
            attachment("document", "notes.txt", "text/plain", fileUrl),
          ]),
          message("assistant", "copy-assistant", 2, [
            { type: "text", text: assistantMarkdown },
            { type: "image", data: imageData, mimeType: "image/png", alt: "Copy boundary image" },
            attachment("video", "copy-boundary.mp4", "video/mp4", videoUrl),
          ]),
          message("assistant", "copy-display", 3, [
            { type: "text", text: "Opening explanation.\n\n$$E=mc^2$$\n\nClosing explanation." },
          ]),
          message("assistant", "copy-rich-selection", 4, [
            { type: "text", text: richSelectionMarkdown },
          ]),
          message("assistant", "copy-nonbreaking-code", 5, [
            { type: "text", text: `\`\`\`text\n${nonbreakingCode}\n\`\`\`` },
          ]),
        ],
      });
      await page.goto(`${suite.server.baseUrl}chat`);
      await gateway.waitForRequest("sessions.messages.subscribe");
      const user = page.locator('.chat-bubble[data-entry-id="copy-user"]');
      // Move past nested code scrollers before wheeling the transcript itself.
      await user.evaluate((element) => element.scrollIntoView({ block: "start" }));
      await waitForChatScrollIdle(page);
      await scrollChatThreadToTop(page);
      await waitForChatScrollIdle(page);
      const assistant = page.locator('.chat-bubble[data-entry-id="copy-assistant"]');
      const menu = page.locator(".chat-reply-context-menu");
      const copy = async (target: Locator, label: string, text: string) => {
        await target.click({ button: "right" });
        await menu.waitFor({ state: "visible" });
        await menu.getByRole("menuitem", { name: label, exact: true }).click();
        await polledClipboard(page).toBe(text);
        await polledCount(menu).toBe(0);
      };

      await copy(user.locator(".chat-text p").first(), "Copy as markdown", userMarkdown);

      const codeBlock = assistant.locator(".code-block-wrapper");
      const expandCode = codeBlock.getByRole("button", { name: /Show \d+ hidden lines/ });
      expect(await expandCode.getAttribute("aria-expanded")).toBe("false");
      await copy(codeBlock.locator(".code-block-viewport"), "Copy code", code);

      const table = assistant.locator(".markdown-table");
      await table.locator(".katex").waitFor();
      const mathTableText = tableText + "\nHalf\t\\[\\frac{1}{2}\\]";
      await copy(table.locator("td").first(), "Copy table", mathTableText);
      await exactButton(table, "Expand table").click();
      const expandedTable = page.locator(".markdown-table-dialog");
      await expandedTable.waitFor({ state: "visible" });
      await copy(expandedTable.locator("td").first(), "Copy table", mathTableText);
      await exactButton(expandedTable, "Close expanded table").click();
      await expandedTable.waitFor({ state: "detached" });

      const sentence = assistant.locator("p").filter({ hasText: "The probability is" });
      const fraction = sentence.locator(".katex");
      await fraction.waitFor();
      await sentence.evaluate((element) => window.getSelection()?.selectAllChildren(element));
      await copy(fraction, "Copy", fractionSentence);
      const linkedFraction = assistant.locator("a").filter({ hasText: "A linked fraction" });
      await linkedFraction.locator(".katex").waitFor();
      for (const [target, text, href] of [
        [sentence, fractionSentence, "https://example.com/probability"],
        [linkedFraction, linkedFractionSentence, new URL("#copy-reference", page.url()).href],
        [
          linkedFraction.locator("openclaw-markdown-math"),
          String.raw`\(\frac{3}{4}\)`,
          new URL("#copy-reference", page.url()).href,
        ],
      ] as const) {
        await target.evaluate((element) => window.getSelection()?.selectAllChildren(element));
        await page.evaluate(() => navigator.clipboard.writeText("Before keyboard copy."));
        await page.keyboard.press("ControlOrMeta+C");
        await polledClipboard(page).toBe(text);
        expect(await clipboardLink(page)).toEqual({ text, href });
      }
      await sentence.evaluate((element) => window.getSelection()?.selectAllChildren(element));
      await page.evaluate(() => navigator.clipboard.writeText("Before menu copy."));
      await fraction.click({ button: "right" });
      await page.getByRole("menuitem", { name: "Copy", exact: true }).click();
      await polledClipboard(page).toBe(fractionSentence);
      expect(await clipboardLink(page)).toEqual({
        text: fractionSentence,
        href: "https://example.com/probability",
      });
      const richSelection = page.locator('.chat-bubble[data-entry-id="copy-rich-selection"]');
      await richSelection.locator(".chat-text").evaluate((element) => {
        const preview = document.createElement("div");
        preview.className = "chat-thinking chat-thinking--preview";
        preview.inert = true;
        preview.textContent = "Collapsed reasoning sentinel.";
        const math = document.createElement("openclaw-markdown-math");
        math.textContent = String.raw`\(PRIVATE_FORMULA\)`;
        preview.append(math);
        const hiddenTask = document.createElement("input");
        hiddenTask.type = "checkbox";
        hiddenTask.className = "task-list-item-checkbox";
        hiddenTask.disabled = true;
        hiddenTask.hidden = true;
        hiddenTask.checked = true;
        element.append(hiddenTask);
        element.insertBefore(preview, element.querySelector("p"));
      });
      await richSelection.locator(".chat-thinking .katex").waitFor();
      await richSelection.locator(".chat-text > p .katex").first().waitFor();
      await richSelection
        .locator(".chat-text")
        .evaluate((element) => window.getSelection()?.selectAllChildren(element));
      await richSelection.locator("h1").click({ button: "right" });
      await menu.getByRole("menuitem", { name: "Copy", exact: true }).click();
      const ordinaryHtml = await clipboardHtml(page);
      expect(ordinaryHtml).toMatch(/<h1[^>]*>.*Clipboard heading.*<\/h1>/s);
      expect(ordinaryHtml).toContain('href="https://example.com/selection"');
      expect(ordinaryHtml).toMatch(/<td[^>]*>.*One.*<\/td>.*<td[^>]*>.*Two.*<\/td>/s);
      expect(ordinaryHtml).not.toContain("code-block-viewport");
      expect(ordinaryHtml).toContain("hiddenGroup");
      expect(ordinaryHtml).not.toContain("COLLAPSED_VALUE");
      const taskLabels = await page.evaluate((html) => {
        const doc = new DOMParser().parseFromString(html, "text/html");
        return Array.from(doc.querySelectorAll("li.task-list-item"), (item) => item.textContent);
      }, ordinaryHtml);
      expect(taskLabels).toEqual(["[x] Finished task", "[ ] Pending task"]);
      expect(ordinaryHtml.match(/\[x\]/g)).toHaveLength(1);
      expect(ordinaryHtml).not.toContain("<input");
      expect(ordinaryHtml).not.toContain("data-code=");
      expect(ordinaryHtml).not.toContain("Collapsed reasoning sentinel.");
      expect(ordinaryHtml).toContain("PUBLIC_FORMULA");
      expect(ordinaryHtml).not.toContain("PRIVATE_FORMULA");
      const ordinaryText = await page.evaluate(() => navigator.clipboard.readText());
      expect(ordinaryText).not.toContain("Collapsed reasoning sentinel.");
      expect(ordinaryText).not.toContain("PRIVATE_FORMULA");
      // Raw mouse coordinates need the selected range to stay in the viewport.
      const centerForSelection = async (target: Locator) => {
        await target.evaluate((element) => element.scrollIntoView({ block: "center" }));
        await waitForChatScrollIdle(page);
      };
      await centerForSelection(richSelection.locator("h1"));
      const headingPoint = await richSelection.locator("h1").evaluate((element) => {
        const text = document.createTreeWalker(element, NodeFilter.SHOW_TEXT).nextNode()!;
        window.getSelection()?.setBaseAndExtent(text, 0, text, 9);
        const bounds = window.getSelection()!.getRangeAt(0).getBoundingClientRect();
        return { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
      });
      await page.mouse.click(headingPoint.x, headingPoint.y, { button: "right" });
      await menu.getByRole("menuitem", { name: "Copy", exact: true }).click();
      expect(await clipboardHtml(page)).toMatch(/<h1[^>]*>Clipboard<\/h1>/);
      await centerForSelection(richSelection.locator("tr").last());
      const tablePoint = await richSelection
        .locator("tr")
        .last()
        .evaluate((row) => {
          const cells = row.querySelectorAll("td");
          const first = document.createTreeWalker(cells[0]!, NodeFilter.SHOW_TEXT).nextNode()!;
          const last = document.createTreeWalker(cells[1]!, NodeFilter.SHOW_TEXT).nextNode()!;
          window.getSelection()?.setBaseAndExtent(first, 0, last, 3);
          const range = document.createRange();
          range.setStart(first, 0);
          range.setEnd(first, 3);
          const bounds = range.getBoundingClientRect();
          return { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
        });
      await page.mouse.click(tablePoint.x, tablePoint.y, { button: "right" });
      await menu.getByRole("menuitem", { name: "Copy", exact: true }).click();
      expect(await clipboardHtml(page)).toMatch(
        /<table[^>]*>.*<tr[^>]*>.*<td[^>]*>One.*<\/td>.*<td[^>]*>.*Two.*<\/td>/s,
      );
      await centerForSelection(richSelection.locator("ol"));
      const listPoint = await richSelection.locator("ol").evaluate((list) => {
        const items = list.querySelectorAll("li");
        const first = document.createTreeWalker(items[1]!, NodeFilter.SHOW_TEXT).nextNode()!;
        const last = document.createTreeWalker(items[2]!, NodeFilter.SHOW_TEXT).nextNode()!;
        window.getSelection()?.setBaseAndExtent(first, 0, last, last.textContent!.length);
        const bounds = window.getSelection()!.getRangeAt(0).getBoundingClientRect();
        return { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
      });
      await page.mouse.click(listPoint.x, listPoint.y, { button: "right" });
      await menu.getByRole("menuitem", { name: "Copy", exact: true }).click();
      expect(await clipboardHtml(page)).toMatch(/<ol[^>]*start="5"[^>]*>.*Bravo.*Charlie.*<\/ol>/s);
      const throughProse = await richSelection.locator("ol").evaluate((list) => {
        const first = document
          .createTreeWalker(list.querySelectorAll("li")[1]!, NodeFilter.SHOW_TEXT)
          .nextNode()!;
        const end = list.nextElementSibling!;
        window.getSelection()?.setBaseAndExtent(first, 0, end, end.childNodes.length);
        const bounds = window.getSelection()!.getRangeAt(0).getClientRects()[0]!;
        return { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
      });
      await page.mouse.click(throughProse.x, throughProse.y, { button: "right" });
      await menu.getByRole("menuitem", { name: "Copy", exact: true }).click();
      expect(await clipboardHtml(page)).toMatch(
        /<ol[^>]*start="5"[^>]*>.*Bravo.*Charlie.*<\/ol>.*Before tree\./s,
      );
      await richSelection.locator("strong").evaluate((element) => {
        const text = document.createTreeWalker(element, NodeFilter.SHOW_TEXT).nextNode()!;
        window.getSelection()?.setBaseAndExtent(text, 0, text, 4);
      });
      await richSelection.locator("strong").click({ button: "right", position: { x: 5, y: 5 } });
      await menu.getByRole("menuitem", { name: "Copy", exact: true }).click();
      expect(await clipboardHtml(page)).toMatch(/<strong[^>]*>.*Bold.*<\/strong>/s);
      const codeWithNonbreakingSpace = page.locator(
        '.chat-bubble[data-entry-id="copy-nonbreaking-code"]',
      );
      await codeWithNonbreakingSpace
        .locator("code")
        .evaluate((element) => window.getSelection()?.selectAllChildren(element));
      await codeWithNonbreakingSpace.locator("code").click({ button: "right" });
      await menu.getByRole("menuitem", { name: "Copy", exact: true }).click();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(nonbreakingCode);
      const copiedCode = await page.evaluate(
        (html) =>
          new DOMParser().parseFromString(html, "text/html").querySelector("pre code")?.textContent,
        await clipboardHtml(page),
      );
      // The selected fenced code DOM includes the newline before the closing fence.
      expect(copiedCode).toBe(`${nonbreakingCode}\n`);
      await sentence.evaluate((element) => {
        const label = document
          .createTreeWalker(element.querySelector("a")!, NodeFilter.SHOW_TEXT)
          .nextNode()!;
        const end = element.lastChild!;
        window.getSelection()?.setBaseAndExtent(end, end.textContent!.length, label, 4);
      });
      await page.evaluate(() => navigator.clipboard.writeText("Before link-start keyboard copy."));
      await page.keyboard.press("ControlOrMeta+C");
      await polledClipboard(page).toBe(fractionSentence.slice(4));
      expect(await page.evaluate(() => window.getSelection()?.direction)).toBe("backward");

      const display = page.locator('.chat-bubble[data-entry-id="copy-display"]');
      await display.locator(".katex").waitFor();
      await display
        .locator(".chat-text")
        .evaluate((element) => window.getSelection()?.selectAllChildren(element));
      await copy(
        display.locator(".katex"),
        "Copy",
        "Opening explanation.\n\n$$E=mc^2$$\nClosing explanation.",
      );

      const prose = assistant.getByText(selectionParagraph, { exact: true });
      await prose.scrollIntoViewIfNeeded();
      const selectionPoint = await prose.evaluate(async (element) => {
        await new Promise(requestAnimationFrame);
        await new Promise(requestAnimationFrame);
        const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
        let text = walker.nextNode();
        while (text && !text.textContent?.includes("these words")) {
          text = walker.nextNode();
        }
        if (!text) {
          throw new Error("Expected rendered selection paragraph text");
        }
        const start = text.textContent!.indexOf("these words");
        const range = document.createRange();
        range.setStart(text, start);
        range.setEnd(text, start + "these words".length);
        const selection = window.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
        const bounds = range.getBoundingClientRect();
        return { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
      });
      await page.mouse.click(selectionPoint.x, selectionPoint.y, { button: "right" });
      await menu.getByRole("menuitem", { name: "Copy", exact: true }).click();
      await polledClipboard(page).toBe("these words");
      await polledCount(menu).toBe(0);

      const selectFrom = (to: string) =>
        prose.evaluate((element, endText) => {
          const text = [...element.childNodes].find((node) =>
            node.textContent?.includes("these words"),
          )!;
          const start = text.textContent!.indexOf("these words");
          const end = text.textContent!.indexOf(endText) + endText.length;
          window.getSelection()?.setBaseAndExtent(text, start, text, end);
          const bounds = window.getSelection()!.getRangeAt(0).getBoundingClientRect();
          return { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
        }, to);
      const firstWord = await selectFrom("these");
      await page.mouse.click(firstWord.x, firstWord.y, { button: "right" });
      await selectFrom("the clipboard");
      await menu.getByRole("menuitem", { name: "Copy", exact: true }).click();
      await polledClipboard(page).toBe("these words for the clipboard");
      await polledCount(menu).toBe(0);
      await page.evaluate(() => window.getSelection()?.removeAllRanges());

      await copy(
        user.locator(".chat-assistant-attachment-card__title"),
        "Copy link",
        new URL(fileUrl, suite.server.baseUrl).href,
      );

      for (const control of [
        assistant.locator('input[type="checkbox"]'),
        assistant.getByRole("link", { name: "Reference", exact: true }),
        assistant.getByAltText("Copy boundary image"),
        assistant.locator("video"),
      ]) {
        await control.evaluate((element) => element.scrollIntoView({ block: "center" }));
        await control.evaluate((element) => {
          element.addEventListener(
            "contextmenu",
            (event) => {
              setTimeout(() => {
                element.setAttribute("data-context-menu-prevented", String(event.defaultPrevented));
                element.setAttribute("data-context-menu-trusted", String(event.isTrusted));
              }, 0);
            },
            { capture: true, once: true },
          );
        });
        await control.click({ button: "right", force: true });
        await polledAttribute(control, "data-context-menu-prevented").toBe("false");
        expect(await control.getAttribute("data-context-menu-trusted")).toBe("true");
        expect(await menu.count()).toBe(0);
        await page.keyboard.press("Escape");
      }
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
    });
  });
});
