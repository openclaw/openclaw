import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildFallbackSlashCommands, replaceSlashCommands } from "../../lib/chat/commands.ts";
import { focusComposerInput } from "../../lib/composer-input.ts";
import {
  createComposerContainer,
  createComposerProps,
  disposeComposer,
  renderComposerInto,
} from "./chat-composer.test-support.ts";
import { resetChatComposerState } from "./components/chat-composer.tsx";
import baseStyles from "../../styles/base.css?inline";
import skillReferenceStyles from "../../styles/chat/composer-skill-reference.css?inline";
import surfaceStyles from "../../styles/chat/composer-surface.css?inline";
import composerStyles from "../../styles/chat/composer.css?inline";

const settled = () =>
  new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  });

describe("composer slash args hint", () => {
  let container: ReturnType<typeof createComposerContainer>;
  let styles: HTMLStyleElement;
  beforeEach(() => {
    replaceSlashCommands(buildFallbackSlashCommands());
    styles = document.createElement("style");
    styles.textContent = [baseStyles, surfaceStyles, composerStyles, skillReferenceStyles].join(
      "\n",
    );
    document.head.append(styles);
    container = createComposerContainer();
    container.style.width = "640px";
    document.body.append(container);
  });
  afterEach(() => {
    disposeComposer(container);
    container.remove();
    styles.remove();
    resetChatComposerState();
    replaceSlashCommands(buildFallbackSlashCommands());
  });

  /** The rendered args-hint text: in-flow inside the rich editor, or the
   * overlay's visible `<message>` text when the native field owns the draft. */
  const hintRect = (): DOMRect | null => {
    const inEditor = container.querySelector<HTMLElement>(".chat-composer-slash-args");
    if (inEditor) {
      const rect = inEditor.getBoundingClientRect();
      return rect.width ? rect : null;
    }
    const overlay = container.querySelector<HTMLElement>(".agent-chat__composer-placeholder");
    if (!overlay || getComputedStyle(overlay).display === "none") {
      return null;
    }
    const walker = document.createTreeWalker(overlay, NodeFilter.SHOW_TEXT);
    let last: DOMRect | null = null;
    while (walker.nextNode()) {
      const text = walker.currentNode as Text;
      if (!text.textContent?.trim()) {
        continue;
      }
      if (getComputedStyle(text.parentElement as Element).visibility === "hidden") {
        continue;
      }
      const range = document.createRange();
      range.selectNodeContents(text);
      for (const rect of range.getClientRects()) {
        if (rect.width) {
          last = new DOMRect(rect.x, rect.y, rect.width, rect.height);
        }
      }
    }
    return last;
  };

  it("hints free-form arguments after the pill, never over it", async () => {
    const props = createComposerProps();
    renderComposerInto(container, props);
    const textarea = () => {
      const element = container.querySelector("textarea");
      expect(element).toBeInstanceOf(HTMLTextAreaElement);
      return element as HTMLTextAreaElement;
    };
    focusComposerInput(textarea());
    textarea().value = "/steer ";
    textarea().setSelectionRange(7, 7);
    textarea().dispatchEvent(
      new InputEvent("input", { bubbles: true, inputType: "insertText", data: " " }),
    );
    // The rich editor renders its pill lazily; wait for it. The overlay's
    // hidden spacer mirrors the pill with the same classes, so select only a
    // visible element — the editor's pill — for the geometry comparison.
    const visiblePill = (): HTMLElement | null => {
      for (const node of container.querySelectorAll<HTMLElement>(".chat-composer-skill")) {
        if (getComputedStyle(node).visibility !== "hidden" && node.getClientRects().length > 0) {
          return node;
        }
      }
      return null;
    };
    await expect.poll(() => Boolean(visiblePill())).toBe(true);
    await settled();

    const hint = () => hintRect();
    await expect.poll(() => Boolean(hint())).toBe(true);
    const hintBox = hint()!;
    const pillBox = visiblePill()!.getBoundingClientRect();
    expect(
      hintBox.left,
      "the hint must start at or after the pill's right edge",
    ).toBeGreaterThanOrEqual(pillBox.right - 1);
    expect(Math.abs(hintBox.top - pillBox.top), "the hint stays on the pill's line").toBeLessThan(
      4,
    );
  });
});
