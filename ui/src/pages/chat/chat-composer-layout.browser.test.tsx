import { flush } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { page } from "vitest/browser";
import { loadDragPreview } from "../../app/drag-preview.ts";
import { t } from "../../i18n/index.ts";
import {
  createComposerContainer,
  createComposerProps,
  renderComposerInto,
  disposeComposer,
} from "./chat-composer.test-support.ts";
import {
  observeTextareaOverflow,
  disconnectTextareaOverflowObserver,
} from "./components/chat-composer-dom.ts";
import { prepareComposerWidthEdge } from "./components/chat-composer-width-ref.tsx";
import { resetChatComposerState } from "./components/chat-composer.tsx";
import baseStyles from "../../styles/base.css?inline";
import mobileStyles from "../../styles/chat/composer-mobile.css?inline";
import surfaceStyles from "../../styles/chat/composer-surface.css?inline";
import composerStyles from "../../styles/chat/composer.css?inline";
import layoutStyles from "../../styles/chat/layout.css?inline";
import startupStyles from "../../styles/chat/startup-layout.css?inline";
import componentStyles from "../../styles/components.css?inline";

const settled = () =>
  new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  });
const nextFrame = () =>
  new Promise<number>((resolve) => {
    requestAnimationFrame(resolve);
  });

describe("composer layout", () => {
  let container: ReturnType<typeof createComposerContainer>;
  let styles: HTMLStyleElement;
  beforeEach(() => {
    styles = document.createElement("style");
    styles.textContent = [
      baseStyles,
      startupStyles,
      layoutStyles,
      surfaceStyles,
      composerStyles,
    ].join("\n");
    document.head.append(styles);
    container = createComposerContainer();
    document.body.append(container);
  });
  afterEach(() => {
    disposeComposer(container);
    (container.closest(".chat") ?? container).remove();
    styles.remove();
    resetChatComposerState();
  });

  describe("content-sized height", () => {
    function fixture() {
      const props = createComposerProps();
      function draw() {
        let root = container.closest<HTMLElement>(".chat");
        if (!root) {
          root = document.createElement("div");
          root.className = "chat";
          root.style.height = "calc(100vh - 60px)";
          root.innerHTML =
            '<div class="chat-main__conversation-frame"><div class="chat-main__conversation"><div class="chat-thread">Visible transcript</div><footer class="chat-footer"></footer></div></div>';
          container.replaceWith(root);
          root.querySelector(".chat-footer")!.append(container);
          container.style.display = "contents";
        }
        root.style.setProperty("--chat-thread-max-width", "1081px");
        renderComposerInto(container, props);
      }

      draw();
      return {
        props,
        draw,
        editor: () => container.querySelector<HTMLTextAreaElement>("textarea")!,
        input: () => container.querySelector<HTMLElement>(".agent-chat__input")!,
      };
    }

    it.each([390, 1280])(
      "keeps the camera recovery message clear of the live preview at %ipx",
      async (width) => {
        await page.viewport(width, 844);
        styles.prepend(componentStyles);
        styles.append(mobileStyles);
        const f = fixture();
        f.props.mobileComposer = width === 390;
        f.props.realtimeTalkActive = true;
        f.props.realtimeTalkStatus = "listening";
        f.props.realtimeTalkVideoCapable = true;
        f.props.realtimeTalkVideoStream = new MediaStream();
        f.props.onToggleRealtimeTalk = vi.fn();
        f.props.onToggleRealtimeCamera = vi.fn();
        f.props.onSwitchRealtimeCamera = vi.fn();
        f.draw();
        await expect.element(page.getByLabelText(t("chat.composer.cameraPreview"))).toBeVisible();
        const preview = container.querySelector(".agent-chat__video-preview")!;
        f.props.realtimeTalkCameraError = "discovery";
        f.props.realtimeTalkDetail = `${t("chat.composer.switchCamera")} — ${t("lazyView.staleSubtitle")}`;
        f.draw();
        await settled();
        const alert = container.querySelector(".agent-chat__composer-alert")!;
        expect(container.querySelector(".agent-chat__video-preview")).toBe(preview);
        expect(preview.getBoundingClientRect().bottom).toBeLessThanOrEqual(
          alert.getBoundingClientRect().top,
        );
        expect(alert.getBoundingClientRect().bottom).toBeLessThanOrEqual(
          f.input().getBoundingClientRect().top,
        );
        const video = preview.querySelector("video")!.getBoundingClientRect();
        const camera = page.getByRole("button", { name: t("chat.composer.switchCamera") });
        const control = camera.element().getBoundingClientRect();
        expect(control.bottom).toBeLessThanOrEqual(video.bottom);
        expect(control.right).toBeLessThanOrEqual(video.right);
        await camera.click();
        expect(f.props.onSwitchRealtimeCamera).toHaveBeenCalledOnce();
      },
    );

    it.each([1440, 1600])(
      "grows beyond six lines, caps the whole footer, and shrinks at %ipx",
      async (width) => {
        await page.viewport(width, 900);
        const f = fixture();
        await settled();
        const initial = f.input().getBoundingClientRect();
        expect(initial.width).toBe(1081);
        f.props.draft = Array.from({ length: 10 }, (_, i) => `Line ${i}`).join("\n");
        f.draw();
        await settled();
        expect(f.editor().clientHeight).toBeGreaterThan(
          6 * Number.parseFloat(getComputedStyle(f.editor()).lineHeight),
        );
        expect(f.editor().scrollHeight).toBeLessThanOrEqual(f.editor().clientHeight + 1);
        f.props.draft = "Long draft\n".repeat(100);
        f.draw();
        await settled();
        const footer = container.closest<HTMLElement>(".chat-footer")!.getBoundingClientRect();
        expect(footer.height).toBeLessThanOrEqual(840 - 160 + 1);
        expect(
          container
            .closest(".chat")!
            .querySelector<HTMLElement>(".chat-thread")!
            .getBoundingClientRect().height,
        ).toBeGreaterThanOrEqual(159);
        expect(f.input().getBoundingClientRect().bottom).toBeLessThanOrEqual(footer.bottom);
        expect(f.editor().scrollHeight).toBeGreaterThan(f.editor().clientHeight);
        f.props.draft = "";
        f.draw();
        await settled();
        expect(f.input().getBoundingClientRect().height).toBe(initial.height);
      },
    );

    it.each([
      [1440, 900, 12],
      [390, 844, 6],
    ])("caps automatic growth at %ipx × %ipx to %i lines", async (width, height, lines) => {
      await page.viewport(width, height);
      const f = fixture();
      f.props.draft = "Long draft\n".repeat(40);
      f.draw();
      await settled();
      await settled();
      const style = getComputedStyle(f.editor());
      const expectedHeight =
        lines * Number.parseFloat(style.lineHeight) +
        Number.parseFloat(style.paddingTop) +
        Number.parseFloat(style.paddingBottom);
      expect(f.editor().clientHeight).toBeCloseTo(expectedHeight, 0);
      expect(f.editor().scrollHeight).toBeGreaterThan(f.editor().clientHeight);
      if (width === 390) {
        const input = f.input().getBoundingClientRect();
        const attach = f
          .input()
          .querySelector<HTMLElement>(".agent-chat__input-btn--attach")!
          .getBoundingClientRect();
        const send = f
          .input()
          .querySelector<HTMLElement>(".chat-send-btn--send")!
          .getBoundingClientRect();
        expect(attach.left - input.left).toBeCloseTo(input.right - send.right, 0);
      }
    });

    it.each(["wrapped", "compact"] as const)(
      "keeps the correct draft line visible after shrinking (%s)",
      async (shape) => {
        const editor = document.createElement("textarea");
        editor.style.cssText =
          "width:200px;height:96px;max-height:96px;min-height:0;padding:8px;border:0;box-sizing:border-box;font:16px/24px monospace;white-space:pre-wrap;overflow-wrap:break-word;resize:none";
        editor.value = "abcdefghij ".repeat(80);
        container.append(editor);
        observeTextareaOverflow(editor);
        onTestFinished(() => disconnectTextareaOverflowObserver(editor));
        editor.focus();
        editor.setSelectionRange(11, 11);
        editor.scrollTop = 0;
        await settled();
        if (shape === "compact") {
          editor.blur();
          container.dataset.composerLayout = "single-line";
        }
        editor.style.height = shape === "compact" ? "24px" : "60px";
        editor.style.maxHeight = editor.style.height;
        await settled();
        await settled();
        expect(editor.scrollTop).toBe(shape === "compact" ? 0 : 8);
        if (shape === "compact") {
          expect(editor.style.overflowY).toBe("");
          expect(editor.hasAttribute("data-scroll-fade-top")).toBe(false);
        }
      },
    );

    it.each(["end", "top", "grow"] as const)(
      "keeps the draft viewport anchored on window shrink (%s)",
      async (position) => {
        await page.viewport(1440, 900);
        const f = fixture();
        f.props.draft = Array.from({ length: 100 }, (_, i) => `Line ${i}`).join("\n");
        f.draw();
        await settled();
        await settled();
        const editor = f.editor();
        editor.focus();
        const lineHeight = Number.parseFloat(getComputedStyle(editor).lineHeight);
        const padding = Number.parseFloat(getComputedStyle(editor).paddingTop);
        const line = position === "end" ? 99 : position === "top" ? 2 : 15;
        const caret =
          position === "end" ? editor.value.length : editor.value.indexOf(`Line ${line}`);
        editor.setSelectionRange(caret, caret);
        editor.scrollTop =
          position === "end" ? editor.scrollHeight : position === "top" ? 0 : 10 * lineHeight;
        await settled();
        const before = { height: editor.clientHeight, scroll: editor.scrollTop };
        await page.viewport(1440, 400);
        await settled();
        await settled();
        const lost = before.height - editor.clientHeight;
        expect(lost).toBeGreaterThan(lineHeight);
        const caretTop = padding + line * lineHeight;
        const anchored = before.scroll + lost;
        const expected = Math.max(0, Math.min(anchored, caretTop));
        expect.soft(editor.scrollTop).toBeCloseTo(expected, 0);
        expect.soft(caretTop - editor.scrollTop).toBeGreaterThanOrEqual(-1);
        expect
          .soft(caretTop + lineHeight - editor.scrollTop)
          .toBeLessThanOrEqual(editor.clientHeight + 1);
        if (position === "end") {
          expect
            .soft(editor.scrollHeight - editor.scrollTop - editor.clientHeight)
            .toBeLessThanOrEqual(1);
        }
        if (position === "grow") {
          const scroll = editor.scrollTop;
          await page.viewport(1440, 900);
          await settled();
          await settled();
          expect(editor.scrollTop).toBe(scroll);
        }
      },
    );

    it("budgets newly appearing context before a capped draft and releases it again", async () => {
      await page.viewport(1440, 900);
      const f = fixture();
      f.props.draft = "Long draft\n".repeat(100);
      f.draw();
      await settled();
      await settled();
      const before = f.editor().clientHeight;
      f.props.footerContent = (
        <div style={{ height: "560px", "flex-shrink": "0" }}>Visible context</div>
      );
      f.draw();
      await settled();
      await settled();
      const context = container.querySelector<HTMLElement>(".chat-footer__context")!;
      expect(context.clientHeight).toBeGreaterThanOrEqual(560);
      expect(f.editor().clientHeight).toBeLessThan(before);
      expect(f.input().getBoundingClientRect().bottom).toBeLessThanOrEqual(900);
      f.props.footerContent = undefined;
      f.draw();
      await settled();
      await settled();
      expect(f.editor().clientHeight).toBe(before);
    });

    it("keeps the cap on the textarea a new draft scope mounts", async () => {
      await page.viewport(1440, 900);
      const f = fixture();
      f.props.draft = "Long draft\n".repeat(100);
      f.draw();
      await settled();
      await settled();
      const first = f.editor();
      const capped = first.clientHeight;
      f.props.sessionKey = "agent:main:another-draft";
      f.draw();
      await settled();
      await settled();
      expect(f.editor()).not.toBe(first);
      expect(container.querySelectorAll('[role="separator"]')).toHaveLength(0);
      expect(f.editor().clientHeight).toBe(capped);
      f.props.draft = "";
      f.draw();
      await settled();
      f.props.draft = "Long draft\n".repeat(100);
      f.draw();
      await settled();
      await settled();
      expect(f.editor().clientHeight).toBe(capped);
    });

    it("budgets New Session against a shorter containing scroll pane", async () => {
      await page.viewport(1440, 900);
      const f = fixture();
      await settled();
      const root = container.closest<HTMLElement>(".chat")!;
      const scroll = container.closest<HTMLElement>(".chat-footer")!;
      root.className = "new-session-page";
      scroll.className = "new-session-page__scroll";
      scroll.style.cssText = "position: fixed; top: 100px; height: 500px; width: 1200px";
      f.props.draft = "Long draft\n".repeat(100);
      renderComposerInto(container, f.props);
      await settled();
      await settled();
      const chrome = f.input().offsetHeight - f.editor().offsetHeight;
      const shell = f.input().closest<HTMLElement>(".agent-chat__composer-shell")!;
      const margins =
        Number.parseFloat(getComputedStyle(shell).marginTop) +
        Number.parseFloat(getComputedStyle(shell).marginBottom);
      const budget =
        scroll.getBoundingClientRect().bottom -
        shell.getBoundingClientRect().top -
        margins -
        chrome;
      expect(
        Number.parseFloat(f.input().style.getPropertyValue("--chat-composer-editor-height-limit")),
      ).toBeLessThanOrEqual(budget + 1);
      const cap = f.input().style.getPropertyValue("--chat-composer-editor-height-limit");
      scroll.style.overflowY = "auto";
      const trailing = document.createElement("div");
      trailing.style.height = "800px";
      scroll.append(trailing);
      scroll.scrollTop = 100;
      expect(scroll.scrollTop).toBeGreaterThan(0);
      renderComposerInto(container, f.props);
      await settled();
      await settled();
      expect(f.input().style.getPropertyValue("--chat-composer-editor-height-limit")).toBe(cap);
      trailing.remove();
      root.className = "chat";
    });
    it.each([900, 400])(
      "keeps the existing embedded composer cap at %ipx height",
      async (height) => {
        await page.viewport(1440, height);
        renderComposerInto(container, createComposerProps({ draft: "Long draft\n".repeat(100) }));
        const editor = container.querySelector("textarea")!;
        await settled();
        await settled();
        const style = getComputedStyle(editor);
        const sixLines =
          6 * Number.parseFloat(style.lineHeight) +
          Number.parseFloat(style.paddingTop) +
          Number.parseFloat(style.paddingBottom);
        expect(editor.clientHeight).toBeLessThanOrEqual(Math.min(sixLines, height * 0.25) + 1);
        expect(editor.scrollHeight).toBeGreaterThan(editor.clientHeight);
      },
    );
  });

  describe("border width control", () => {
    beforeEach(async () => {
      await Promise.all([prepareComposerWidthEdge(), loadDragPreview()]);
    });

    function startDrag(edge: HTMLElement, clientX: number) {
      edge.dispatchEvent(
        new PointerEvent("pointerdown", {
          pointerId: 7,
          isPrimary: true,
          button: 0,
          clientX: 300,
          bubbles: true,
        }),
      );
      window.dispatchEvent(new PointerEvent("pointermove", { pointerId: 7, clientX }));
    }

    function fixture(writable = true) {
      let width: string | undefined = "1081px";
      const onWidthChange = vi.fn((value: string | undefined) => {
        width = value;
        draw();
      });
      const props = createComposerProps({
        onComposerWidthChange: writable ? onWidthChange : undefined,
        getTranscriptElement: () =>
          container.closest(".chat")?.querySelector<HTMLElement>(".chat-thread") ?? null,
      });
      function draw() {
        props.chatMessageMaxWidth = width;
        let root = container.closest<HTMLElement>(".chat");
        if (!root) {
          root = document.createElement("div");
          root.className = "chat";
          root.style.height = "calc(100vh - 60px)";
          root.innerHTML =
            '<div class="chat-main__conversation-frame"><div class="chat-main__conversation"><div class="chat-thread"><div class="chat-thread-inner">Visible transcript</div></div><footer class="chat-footer"></footer></div></div>';
          container.replaceWith(root);
          root.querySelector(".chat-footer")!.append(container);
          container.style.display = "contents";
        }
        root.style.setProperty("--chat-thread-max-width", width ?? "");
        renderComposerInto(container, props);
      }

      draw();
      return {
        props,
        draw,
        onWidthChange,
        width: () => width,
        setWidth: (value: string) => {
          width = value;
          draw();
        },
        editor: () => container.querySelector<HTMLTextAreaElement>("textarea")!,
        input: () => container.querySelector<HTMLElement>(".agent-chat__input")!,
        edge: () => container.querySelector<HTMLElement>(".agent-chat__composer-width-edge")!,
      };
    }

    it("does not shrink or save when widening a full-width mobile composer", async () => {
      await page.viewport(390, 844);
      const f = fixture();
      await settled();
      const shell = f.input().closest<HTMLElement>(".agent-chat__composer-shell")!;
      const initial = shell.getBoundingClientRect().width;
      expect(initial).toBeGreaterThan(0);
      f.edge().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
      await settled();
      expect.soft(shell.getBoundingClientRect().width).toBe(initial);
      expect.soft(f.onWidthChange).not.toHaveBeenCalled();
      await page.viewport(1440, 900);
      await settled();
      expect(shell.getBoundingClientRect().width).toBe(1081);
    });

    it("measures width changes but skips edge geometry for callback-only updates and uses the latest callback", async () => {
      await page.viewport(1440, 900);
      const f = fixture();
      await settled();
      const edge = f.edge();
      const shell = f.input().closest<HTMLElement>(".agent-chat__composer-shell")!;
      const shellRead = vi.spyOn(shell, "getBoundingClientRect");
      const inputRead = vi.spyOn(f.input(), "getBoundingClientRect");
      const onWidthChange = vi.fn(f.onWidthChange);
      f.props.onComposerWidthChange = onWidthChange;
      f.props.getTranscriptElement = () =>
        container.closest(".chat")!.querySelector<HTMLElement>(".chat-thread");
      f.draw();
      expect(f.edge()).toBe(edge);
      expect(shellRead).not.toHaveBeenCalled();
      expect(inputRead).not.toHaveBeenCalled();
      await settled();
      f.edge().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      await settled();
      expect(onWidthChange).toHaveBeenCalledWith("1061px");
      expect(f.width()).toBe("1061px");
      inputRead.mockClear();
      f.setWidth("900px");
      expect(inputRead).toHaveBeenCalled();
      await settled();
      f.edge().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      expect(onWidthChange).toHaveBeenCalledWith("880px");
      shellRead.mockRestore();
      inputRead.mockRestore();
    });

    it("resets width to the opening preference and leaves no observer-owned handle after unmount", async () => {
      await page.viewport(1440, 900);
      const f = fixture();
      await settled();
      expect(container.querySelectorAll('[role="separator"]')).toHaveLength(1);
      expect(getComputedStyle(f.edge()).backgroundColor).toBe("rgba(0, 0, 0, 0)");
      expect(getComputedStyle(f.edge()).cursor).toBe("ew-resize");
      f.edge().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      await settled();
      expect(f.width()).toBe("1061px");
      f.edge().dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      await settled();
      expect(f.width()).toBe("1081px");
      expect(f.input().getBoundingClientRect().width).toBe(1081);
      const edge = f.edge();
      disposeComposer(container);
      await settled();
      expect(container.querySelector('[role="separator"]')).toBeNull();
      edge.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      edge.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      expect(f.onWidthChange).toHaveBeenCalledTimes(2);
    });
    it.each(["pointercancel", "lostpointercapture", "blur"] as const)(
      "cancels a width preview on %s without saving or handling later pointer input",
      async (reason) => {
        await page.viewport(1440, 900);
        const f = fixture();
        await settled();
        const edge = f.edge();
        const root = container.closest<HTMLElement>(".chat")!;
        const saved = root.style.getPropertyValue("--chat-thread-max-width");
        startDrag(edge, 330);
        await nextFrame();
        expect(f.input().getBoundingClientRect().width).toBe(1021);
        if (reason === "blur") {
          window.dispatchEvent(new Event("blur"));
        } else {
          edge.dispatchEvent(new PointerEvent(reason, { pointerId: 7, bubbles: true }));
        }
        window.dispatchEvent(new PointerEvent("pointermove", { pointerId: 7, clientX: 350 }));
        window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 7 }));
        flush();
        expect(root.style.getPropertyValue("--chat-thread-max-width")).toBe(saved);
        expect(f.onWidthChange).not.toHaveBeenCalled();
        expect(f.input().getBoundingClientRect().width).toBe(1081);
        expect(root.querySelector<HTMLElement>(".chat-thread-inner")!.style.maxWidth).toBe("");
      },
    );

    it("previews a drag on the width consumers without restyling the chat root", async () => {
      await page.viewport(1440, 900);
      const f = fixture();
      await settled();
      const root = container.closest<HTMLElement>(".chat")!;
      const thread = root.querySelector<HTMLElement>(".chat-thread")!;
      const column = root.querySelector<HTMLElement>(".chat-thread-inner")!;
      const shell = f.input().closest<HTMLElement>(".agent-chat__composer-shell")!;
      const move = (clientX: number) =>
        window.dispatchEvent(new PointerEvent("pointermove", { pointerId: 7, clientX }));
      f.edge().dispatchEvent(
        new PointerEvent("pointerdown", {
          pointerId: 7,
          isPrimary: true,
          button: 0,
          clientX: 300,
          bubbles: true,
        }),
      );
      move(310);
      move(330);
      expect(shell.getBoundingClientRect().width).toBe(1081);
      await nextFrame();
      expect(shell.getBoundingClientRect().width).toBe(1021);
      expect(column.getBoundingClientRect().width).toBe(1021);
      expect(root.style.getPropertyValue("--chat-thread-max-width")).toBe("1081px");
      expect(getComputedStyle(thread).getPropertyValue("--chat-thread-max-width")).toBe("1081px");
      move(350);
      window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 7 }));
      flush();
      expect(f.onWidthChange).toHaveBeenCalledExactlyOnceWith("981px");
      expect(root.style.getPropertyValue("--chat-thread-max-width")).toBe("981px");
      expect(shell.style.getPropertyValue("--chat-thread-max-width")).toBe("");
      expect(column.style.maxWidth).toBe("");
      expect(column.getBoundingClientRect().width).toBe(981);
      expect(shell.getBoundingClientRect().width).toBe(981);
    });

    it("retires the edge when a replacement banner hides the input", async () => {
      await page.viewport(1440, 900);
      const f = fixture();
      await settled();
      const edge = f.edge();
      expect(edge).not.toBeNull();
      f.props.disabledBanner = { kind: "composer-replacement", text: "Archived" };
      f.props.canAbort = true;
      f.draw();
      await settled();
      expect(container.querySelector('[role="separator"]')).toBeNull();
      const stop = container.querySelector(".chat-send-btn--stop svg")!;
      expect(stop.getBoundingClientRect()).toMatchObject({ width: 18, height: 18 });
      expect(getComputedStyle(stop.closest("button")!).contain).toContain("paint");
      edge.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      expect(f.width()).toBe("1081px");
      f.props.disabledBanner = undefined;
      f.draw();
      await settled();
      expect(container.querySelectorAll('[role="separator"]')).toHaveLength(1);
    });

    it("keeps the outside edge hittable when the landscape input scrolls", async () => {
      await page.viewport(844, 390);
      const f = fixture();
      await settled();
      const edge = f.edge();
      expect(edge).not.toBeNull();
      const box = edge.getBoundingClientRect();
      expect(box.width).toBe(8);
      expect(box.right).toBeLessThanOrEqual(f.input().getBoundingClientRect().left + 1);
      expect(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)).toBe(
        edge,
      );
    });

    it("accepts external presets matching earlier self-commits and exposes a valid narrow range", async () => {
      await page.viewport(1440, 900);
      const f = fixture();
      await settled();
      const press = () =>
        f.edge().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      press();
      await settled();
      expect(f.width()).toBe("1061px");
      f.setWidth("560px");
      await settled();
      f.setWidth("1061px");
      await settled();
      press();
      await settled();
      f.edge().dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      await settled();
      expect(f.width()).toBe("1061px");
      f.setWidth("400px");
      await settled();
      expect(Number(f.edge().getAttribute("aria-valuemin"))).toBeLessThanOrEqual(
        Number(f.edge().getAttribute("aria-valuenow")),
      );
    });
    it("rebinds one Solid-owned edge on a new draft and cancels an unmounted drag", async () => {
      await page.viewport(1440, 900);
      const f = fixture();
      await settled();
      f.props.sessionKey = "agent:main:another-draft";
      f.draw();
      await settled();
      expect(container.querySelectorAll('[role="separator"]')).toHaveLength(1);
      const edge = f.edge();
      edge.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      await settled();
      expect(f.width()).toBe("1061px");
      startDrag(edge, 330);
      await nextFrame();
      const root = container.closest<HTMLElement>(".chat")!;
      const column = root.querySelector<HTMLElement>(".chat-thread-inner")!;
      expect(getComputedStyle(column).maxWidth).toBe("1001px");
      disposeComposer(container);
      window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 7 }));
      flush();
      expect(getComputedStyle(column).maxWidth).toBe("1061px");
      expect(root.style.getPropertyValue("--chat-thread-max-width")).toBe("1061px");
      expect(f.onWidthChange).toHaveBeenCalledTimes(1);
    });

    it("clamps a drag to the reading column and follows a narrower pane without saving it", async () => {
      await page.viewport(1440, 900);
      const f = fixture();
      await settled();
      const edge = f.edge();
      const root = container.closest<HTMLElement>(".chat")!;
      startDrag(edge, -2000);
      window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 7 }));
      await settled();
      const assertColumn = () => {
        const transcript = root
          .querySelector<HTMLElement>(".chat-thread-inner")!
          .getBoundingClientRect();
        const composer = f.input().getBoundingClientRect();
        expect(composer.left).toBeGreaterThanOrEqual(transcript.left - 1);
        expect(composer.right).toBeLessThanOrEqual(transcript.right + 1);
        expect(composer.width).toBeGreaterThan(0);
      };
      assertColumn();
      const saved = f.width();
      root.style.width = "1000px";
      await settled();
      await settled();
      assertColumn();
      expect(f.width()).toBe(saved);
      expect(f.onWidthChange).toHaveBeenCalledTimes(1);
    });
    it("keeps unsaved and narrow-column geometry at the default composer width", async () => {
      await page.viewport(1440, 900);
      const f = fixture();
      const root = container.closest<HTMLElement>(".chat")!;
      const shell = f.input().closest<HTMLElement>(".agent-chat__composer-shell")!;
      f.onWidthChange(undefined);
      root.style.width = "600px";
      await settled();
      expect(shell.style.maxWidth).toBe("");
      const unsaved = shell.getBoundingClientRect().width;
      f.setWidth("1081px");
      await settled();
      expect(shell.getBoundingClientRect().width).toBe(unsaved);
    });

    it("leaves embedded composers alone until writable and retires their old edge", async () => {
      await page.viewport(1440, 900);
      const f = fixture(false);
      await settled();
      const shell = f.input().closest<HTMLElement>(".agent-chat__composer-shell")!;
      expect(f.edge()).toBeNull();
      expect(shell.style.maxWidth).toBe("");
      window.dispatchEvent(new Event("resize"));
      expect(shell.style.maxWidth).toBe("");

      f.props.onComposerWidthChange = f.onWidthChange;
      f.draw();
      await settled();
      const edge = f.edge();
      expect(edge).not.toBeNull();
      startDrag(edge, 330);
      await nextFrame();
      const root = container.closest<HTMLElement>(".chat")!;
      expect(shell.getBoundingClientRect().width).toBe(1021);
      f.props.onComposerWidthChange = undefined;
      f.draw();
      await settled();
      window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 7 }));
      expect(f.edge()).toBeNull();
      expect(shell.style.maxWidth).toBe("");
      expect(shell.style.getPropertyValue("--chat-thread-max-width")).toBe("");
      expect(root.style.getPropertyValue("--chat-thread-max-width")).toBe("1081px");
      expect(f.onWidthChange).not.toHaveBeenCalled();

      f.props.onComposerWidthChange = f.onWidthChange;
      f.draw();
      await settled();
      edge.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      edge.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      expect(f.onWidthChange).not.toHaveBeenCalled();
      f.edge().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      await settled();
      expect(f.width()).toBe("1061px");
    });
  });
});
