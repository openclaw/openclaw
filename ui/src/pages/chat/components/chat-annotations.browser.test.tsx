import { flush } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import "../../../styles.css";
import "../../../styles/chat.ts";
import "../../../styles/chat/composer.css";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { ChatCommentPins } from "./chat-comment-pins.tsx";
import { CommentPreviewChip, CommentPreviewRow } from "./chat-comment-preview.tsx";
import { removeChatSelectionPopup, showChatAnnotationEditor } from "./chat-selection-popup.tsx";
import { createTranscriptMessageElements } from "./chat-transcript-message-elements.ts";

const longSelection = "Selected passage with enough words to exceed a compact preview. ".repeat(8);
const longComment =
  "Please verify the deployment checklist and retain the original context. ".repeat(24);
let container: HTMLDivElement;
let comments: ReturnType<typeof mountSolid> | undefined;
let originalTheme: string | undefined;
let originalPalette: string | undefined;

beforeEach(async () => {
  originalTheme = document.documentElement.dataset.themeMode;
  originalPalette = document.documentElement.dataset.theme;
  await page.viewport(1440, 900);
  container = document.createElement("div");
  document.body.append(container);
});

afterEach(() => {
  removeChatSelectionPopup();
  comments?.unmount();
  comments = undefined;
  container.remove();
  if (originalTheme === undefined) {
    delete document.documentElement.dataset.themeMode;
  } else {
    document.documentElement.dataset.themeMode = originalTheme;
  }
  if (originalPalette === undefined) {
    delete document.documentElement.dataset.theme;
  } else {
    document.documentElement.dataset.theme = originalPalette;
  }
});

function mountComments(count: number, top: number, editable = false) {
  container.style.cssText = `position: fixed; right: 32px; top: ${top}px`;
  comments?.unmount();
  comments = mountSolid(
    () => (
      <CommentPreviewChip
        count={count}
        removal={editable ? { onRemove: () => {}, disabled: false } : undefined}
      >
        <ol class="chat-comment-preview__list" role="list">
          {Array.from({ length: count }, () => (
            <CommentPreviewRow comment={{ text: longSelection, comment: longComment }} />
          ))}
        </ol>
      </CommentPreviewChip>
    ),
    { container },
  );
  flush();
  return container.querySelector<HTMLElement>(".chat-selection-annotations__chip")!;
}

async function openComments(trigger: HTMLElement, hover = false) {
  const tooltip = container.querySelector("openclaw-tooltip")!;
  await tooltip.updateComplete;
  const shown = new Promise<Event>((resolve) => {
    tooltip.addEventListener("overlay-after-show", resolve, { once: true });
  });
  if (hover) {
    await page.elementLocator(trigger).hover();
  }
  trigger.focus();
  await shown;
  const body = tooltip.shadowRoot!.querySelector<HTMLElement>(".tooltip-surface")!;
  await expect.poll(() => body.matches(":popover-open")).toBe(true);
  await expect.poll(() => body.getBoundingClientRect().height).toBeGreaterThan(0);
  return { tooltip, body };
}

function contrast(element: HTMLElement) {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const context = canvas.getContext("2d")!;
  const ancestors: HTMLElement[] = [];
  for (let current: HTMLElement | null = element; current; current = current.parentElement) {
    ancestors.unshift(current);
  }
  context.fillStyle = "white";
  context.fillRect(0, 0, 1, 1);
  for (const ancestor of ancestors) {
    context.fillStyle = getComputedStyle(ancestor).backgroundColor;
    context.fillRect(0, 0, 1, 1);
  }
  const luminance = (pixels: Uint8ClampedArray) => {
    const linear = Array.from(pixels.slice(0, 3), (channel) => {
      const value = channel / 255;
      return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    });
    return linear[0]! * 0.2126 + linear[1]! * 0.7152 + linear[2]! * 0.0722;
  };
  const background = luminance(context.getImageData(0, 0, 1, 1).data);
  context.fillStyle = getComputedStyle(element).color;
  context.fillRect(0, 0, 1, 1);
  const foreground = luminance(context.getImageData(0, 0, 1, 1).data);
  return (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05);
}

describe("annotation chip and hovercard", () => {
  it.each(["light", "dark"])(
    "keeps composer comments compact with an explicit word gap in %s",
    async (theme) => {
      document.documentElement.dataset.themeMode = theme;
      container.className = "chat-attachments-preview";
      await page.viewport(390, 900);
      for (const count of [1, 3, 10]) {
        const chip = mountComments(count, 430, true);
        await expect.poll(() => chip.getBoundingClientRect().height).toBe(30);
        const gap = chip.querySelector<HTMLElement>(".chat-comment-count-gap")!;
        expect(gap.getBoundingClientRect().width).toBe(4);
        const number = document.createRange();
        number.selectNodeContents(gap.previousSibling!);
        const word = document.createRange();
        word.selectNodeContents(gap.nextSibling!);
        expect(word.getBoundingClientRect().left - number.getBoundingClientRect().right).toBe(4);
        const icon = chip.querySelector<HTMLElement>(".chat-attachment-preview-icon")!;
        expect(icon.getBoundingClientRect().width).toBe(16);
        expect(icon.getBoundingClientRect().height).toBe(16);
        const label = chip.querySelector<HTMLElement>(".chat-selection-annotations__label")!;
        expect(label.getBoundingClientRect().left - icon.getBoundingClientRect().right).toBe(6);
        expect(getComputedStyle(label).fontSize).toBe("12px");
        expect(getComputedStyle(label).lineHeight).toBe("16px");
        expect(Number.parseFloat(getComputedStyle(chip).borderRadius)).toBe(
          10 *
            Number.parseFloat(
              getComputedStyle(chip).getPropertyValue("--openclaw-corner-radius-scale"),
            ),
        );
        expect(
          page
            .getByRole("button", {
              name: `${count} ${count === 1 ? "comment" : "comments"}`,
              exact: true,
            })
            .element(),
        ).toBe(chip.querySelector(".chat-selection-annotations__trigger"));
        expect(chip.textContent).toBe(`${count} ${count === 1 ? "comment" : "comments"}`);
        expect(chip.getBoundingClientRect().right).toBeLessThanOrEqual(390);
      }
    },
  );

  it("keeps comment rows adjacent for list numbering and spacing", () => {
    mountComments(3, 430);
    const list = container.querySelector(".chat-comment-preview__list")!;
    expect(list.querySelectorAll(":scope > .chat-comment-preview__item")).toHaveLength(3);
    const following = list.querySelectorAll<HTMLElement>(
      ".chat-comment-preview__item + .chat-comment-preview__item",
    );
    expect(following).toHaveLength(2);
    expect(getComputedStyle(following[0]!).marginTop).toBe("12px");
  });

  it.each([1440, 390])(
    "reads the final line of a long comment by keyboard (%ipx)",
    async (width) => {
      await page.viewport(width, 900);
      const trigger = mountComments(10, 430);
      const { tooltip } = await openComments(trigger);
      const comment = container.querySelector<HTMLElement>(".chat-comment-preview__text--comment")!;
      await userEvent.tab();
      await userEvent.tab();
      expect(document.activeElement).toBe(comment);
      const scrolled = new Promise<void>((resolve) => {
        comment.addEventListener("scrollend", () => resolve(), { once: true });
      });
      await userEvent.keyboard("{End}");
      await scrolled;
      await expect
        .poll(() => comment.scrollTop + comment.clientHeight)
        .toBeGreaterThanOrEqual(comment.scrollHeight - 1);
      const text = comment.firstChild!;
      const lastWord = document.createRange();
      lastWord.setStart(text, text.textContent!.length - 8);
      lastWord.setEnd(text, text.textContent!.length);
      const bounds = comment.getBoundingClientRect();
      expect(lastWord.getBoundingClientRect().top).toBeGreaterThanOrEqual(bounds.top);
      expect(lastWord.getBoundingClientRect().bottom).toBeLessThanOrEqual(bounds.bottom + 1);
      await userEvent.keyboard("{Home}");
      await expect.poll(() => comment.scrollTop).toBe(0);
      expect(tooltip.hasAttribute("open")).toBe(true);
    },
  );

  it.each(["light", "dark"])("keeps attachment-chip text readable in %s", async (theme) => {
    document.documentElement.dataset.themeMode = theme;
    const trigger = mountComments(3, 450);
    await container.querySelector("openclaw-tooltip")!.updateComplete;
    await expect.poll(() => trigger.getBoundingClientRect().width).toBeGreaterThan(0);
    expect(trigger.classList.contains("chat-attachment-thumb")).toBe(true);
    expect(trigger.classList.contains("chat-attachment-thumb--file")).toBe(true);
    const text = trigger.querySelector<HTMLElement>(".chat-attachment-file")!;
    expect(text).not.toBeNull();
    expect(contrast(text)).toBeGreaterThanOrEqual(4.5);
    await page.elementLocator(trigger).hover();
    await expect.poll(() => contrast(text)).toBeGreaterThanOrEqual(4.5);
    await page.elementLocator(document.body).hover({ position: { x: 2, y: 2 } });
    await userEvent.keyboard("{ArrowRight}");
    trigger.focus();
    expect(trigger.matches(":focus-visible")).toBe(true);
    const focusStyle = getComputedStyle(trigger);
    expect(
      (focusStyle.outlineStyle !== "none" && Number.parseFloat(focusStyle.outlineWidth) > 0) ||
        focusStyle.boxShadow !== "none",
    ).toBe(true);
    await expect.poll(() => contrast(text)).toBeGreaterThanOrEqual(4.5);
  });

  it.each([1440, 390])(
    "bounds 1, 3 and 10 long comments at viewport edges (%ipx)",
    async (width) => {
      await page.viewport(width, 900);
      for (const count of [1, 3, 10]) {
        for (const top of [12, 430, 840]) {
          const trigger = mountComments(count, top);
          const { tooltip, body } = await openComments(trigger, true);
          await expect
            .poll(() => {
              const card = body.getBoundingClientRect();
              const anchor = trigger.getBoundingClientRect();
              return (
                card.left >= 0 &&
                card.right <= window.innerWidth &&
                card.top >= 0 &&
                card.bottom <= window.innerHeight &&
                (card.bottom <= anchor.top || card.top >= anchor.bottom)
              );
            })
            .toBe(true);
          await new Promise(requestAnimationFrame);
          expect(trigger.matches(":hover")).toBe(true);
          const scroll = container.querySelector<HTMLElement>(".chat-comment-preview__scroll")!;
          expect(scroll.clientHeight).toBeGreaterThan(0);
          expect(scroll.clientHeight).toBeLessThanOrEqual(360);
          if (count === 10) {
            expect(scroll.scrollHeight).toBeGreaterThan(scroll.clientHeight);
            scroll.scrollTop = scroll.scrollHeight;
            expect(scroll.scrollTop).toBeGreaterThan(0);
          }
          const rows = container.querySelectorAll(".chat-comment-preview__item");
          const row = rows[0]!;
          if (count > 1) {
            expect(
              rows[1]!.getBoundingClientRect().top - row.getBoundingClientRect().bottom,
            ).toBeCloseTo(12, 0);
          }
          const passages = row.querySelectorAll<HTMLElement>(".chat-comment-preview__text");
          const selection = passages[0]!;
          const comment = passages[1]!;
          expect(selection.getBoundingClientRect().height).toBeLessThanOrEqual(
            Number.parseFloat(getComputedStyle(selection).lineHeight) + 1,
          );
          expect(comment.getBoundingClientRect().height).toBeLessThanOrEqual(
            Number.parseFloat(getComputedStyle(comment).lineHeight) * 4 + 1,
          );
          const hidden = new Promise<Event>((resolve) => {
            tooltip.addEventListener("overlay-after-hide", resolve, { once: true });
          });
          await userEvent.keyboard("{Escape}");
          await hidden;
          await expect.poll(() => tooltip.hasAttribute("open")).toBe(false);
          await new Promise(requestAnimationFrame);
          await new Promise(requestAnimationFrame);
          expect(tooltip.hasAttribute("open")).toBe(false);
          trigger.blur();
        }
      }
    },
  );
});

async function openEditor(expanded: boolean) {
  const onSave = vi.fn();
  const onCancel = vi.fn();
  const onDelete = vi.fn();
  const owner = container;
  await showChatAnnotationEditor(
    {
      paneId: "pane-a",
      anchorRect: new DOMRect(120, 120, 100, 20),
      comment: "",
      expanded,
      onSave,
      onCancel,
      onDelete,
    },
    () => owner.isConnected,
  );
  return {
    input: document.querySelector<HTMLTextAreaElement>(".chat-annotation-editor textarea")!,
    popup: document.querySelector<HTMLElement>(".chat-annotation-editor")!,
    onSave,
    onCancel,
    onDelete,
  };
}

describe("annotation editor", () => {
  it.each(["light", "dark"])(
    "shows visible keyboard focus for creation and editing in %s",
    async (theme) => {
      document.documentElement.dataset.theme = theme;
      document.documentElement.dataset.themeMode = theme;
      for (const expanded of [false, true]) {
        const { input, popup } = await openEditor(expanded);
        input.blur();
        const controls = [input, ...popup.querySelectorAll("button")].filter(
          (element) => element.getClientRects().length > 0,
        );
        await userEvent.keyboard("{ArrowRight}");
        for (const control of controls) {
          control.focus();
          expect(control.matches(":focus-visible")).toBe(true);
          if (control !== input) {
            expect(Number.parseFloat(getComputedStyle(control).outlineWidth)).toBeGreaterThan(0);
          }
        }
        removeChatSelectionPopup();
      }
    },
  );

  it.each(["Cancel", "Delete comment"])(
    "activates %s with Enter without saving edits",
    async (name) => {
      const { input, popup, onSave, onCancel, onDelete } = await openEditor(true);
      await page.elementLocator(input).fill("Unsaved replacement");
      const control = page.getByRole("button", { name, exact: true });
      control.element().focus();
      await userEvent.keyboard("{Enter}");
      expect(onSave).not.toHaveBeenCalled();
      expect(name === "Cancel" ? onCancel : onDelete).toHaveBeenCalledOnce();
      expect(name === "Cancel" ? onDelete : onCancel).not.toHaveBeenCalled();
      expect(popup.isConnected).toBe(false);
    },
  );

  it.each([
    { width: 1440, expanded: false },
    { width: 390, expanded: false },
    { width: 1440, expanded: true },
    { width: 390, expanded: true },
  ])(
    "grows to five lines and scrolls without fading editable text ($width px, editing=$expanded)",
    async ({ width, expanded }) => {
      await page.viewport(width, 900);
      const { input, popup } = await openEditor(expanded);
      const oneLine = input.getBoundingClientRect().height;
      const originalTop = popup.getBoundingClientRect().top;
      const lineHeight = Number.parseFloat(getComputedStyle(input).lineHeight);
      await page.elementLocator(input).fill("First line\nSecond line\nThird line");
      await expect
        .poll(() => input.getBoundingClientRect().height)
        .toBeGreaterThan(oneLine + lineHeight);
      expect(input.placeholder).toBe("Add an optional comment…");
      expect(popup.getBoundingClientRect().top).toBeCloseTo(originalTop, 0);
      await page.elementLocator(input).fill("One\nTwo\nThree\nFour\nFive\nSix\nSeven");
      await expect.poll(() => input.scrollHeight).toBeGreaterThan(input.clientHeight);
      expect(input.getBoundingClientRect().height).toBeLessThanOrEqual(
        oneLine + lineHeight * 4 + 1,
      );
      for (const scrollTop of [
        0,
        (input.scrollHeight - input.clientHeight) / 2,
        input.scrollHeight,
      ]) {
        input.scrollTop = scrollTop;
        input.dispatchEvent(new Event("scroll"));
        expect(getComputedStyle(input).maskImage).toBe("none");
      }
      expect(input.scrollTop).toBeGreaterThan(0);
      expect(popup.getBoundingClientRect().top).toBeCloseTo(originalTop, 0);
      expect(popup.getBoundingClientRect().right).toBeLessThanOrEqual(window.innerWidth);
    },
  );

  it.each([false, true])(
    "supports Enter, Shift+Enter and Escape (editing=%s)",
    async (expanded) => {
      const { input, popup, onSave, onCancel } = await openEditor(expanded);
      await page.elementLocator(input).fill("First");
      await userEvent.keyboard("{Shift>}{Enter}{/Shift}");
      expect(input.value).toBe("First\n");
      expect(onSave).not.toHaveBeenCalled();
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true }),
      );
      expect(onSave).not.toHaveBeenCalled();
      await userEvent.keyboard("{Enter}");
      expect(onSave).toHaveBeenCalledExactlyOnceWith("First\n");
      expect(popup.isConnected).toBe(false);
      expect(onCancel).not.toHaveBeenCalled();
      const cancelled = await openEditor(expanded);
      await page.elementLocator(cancelled.input).fill("Discard this draft");
      await userEvent.keyboard("{Escape}");
      expect(cancelled.onSave).not.toHaveBeenCalled();
      expect(cancelled.onCancel).toHaveBeenCalledOnce();
      expect(cancelled.popup.isConnected).toBe(false);
    },
  );
});

describe("comment pins", () => {
  it("relayouts for content that can move a placed source, not content after it", async () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
      frames.push(callback),
    );
    // Resize delivery is asynchronous in a real browser; this test isolates mutations.
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    container.innerHTML = `<div class="chat-thread" style="height: 600px">
      <div class="chat-thread-inner">
        <div class="chat-bubble" data-entry-id="before">Earlier context</div>
        <div class="chat-bubble" data-entry-id="source">Selected passage</div>
        <div class="chat-bubble" data-entry-id="after">Streaming reply</div>
      </div>
    </div>`;
    const thread = container.querySelector<HTMLElement>(".chat-thread")!;
    const bubble = (entryId: string) =>
      thread.querySelector<HTMLElement>(`.chat-bubble[data-entry-id="${entryId}"]`)!;
    const before = bubble("before");
    const source = bubble("source");
    const after = bubble("after");
    const messageElements = createTranscriptMessageElements(() => undefined);
    messageElements.forKey("source")(source);
    onTestFinished(() => messageElements.dispose());
    const pins = new ChatCommentPins.Element();
    pins.transcript = {
      messageElements,
      contentElement: thread.querySelector<HTMLDivElement>(".chat-thread-inner")!,
    };
    pins.attachments = [
      {
        id: "comment",
        mimeType: "text/plain",
        selectionAnnotation: {
          text: "Selected passage",
          comment: "Check this",
          sessionKey: "main",
          entryId: "source",
          start: 0,
          end: 16,
        },
      },
    ];
    pins.sessionKey = "main";
    thread.append(pins);
    const pin = () => pins.querySelector<HTMLButtonElement>("button")!;
    const layouts = vi.spyOn(pins, "getBoundingClientRect");
    const settle = async () => {
      await pins.updateComplete;
      // Mutation records reach the observer as a microtask.
      await Promise.resolve();
      for (const frame of frames.splice(0)) {
        frame(0);
      }
      const count = layouts.mock.calls.length;
      layouts.mockClear();
      return count;
    };
    expect(await settle()).toBe(1);
    expect(pin().hidden).toBe(false);
    const top = Number.parseFloat(pin().style.top);

    // Streaming below the source cannot move it in the top-aligned transcript.
    after.append(" with more streamed words", document.createElement("p"));
    after.dataset.messageText = "Streaming reply with more streamed words";
    expect(await settle()).toBe(0);
    thread.dispatchEvent(new Event("scroll"));
    expect(await settle()).toBe(1);
    expect(Number.parseFloat(pin().style.top)).toBe(top);

    const spacer = document.createElement("div");
    spacer.style.height = "40px";
    before.append(spacer);
    expect(await settle()).toBe(1);
    expect(Number.parseFloat(pin().style.top)).toBeCloseTo(top + 40, 0);

    source.append(" and its follow-up");
    expect(await settle()).toBe(1);

    // An unplaced pin cannot rule anything out.
    source.remove();
    expect(await settle()).toBe(1);
    expect(pin().hidden).toBe(true);
    after.append(" and more");
    expect(await settle()).toBe(1);
  });
});
