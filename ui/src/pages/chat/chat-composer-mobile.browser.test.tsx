import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import {
  renderComposer as renderNewSession,
  resetComposerTestFixtures,
} from "../new-session/composer.test-support.ts";
import {
  createComposerControlsFixture,
  findPrimaryButton,
  renderComposerFixture,
  renderComposerInto,
  resetComposerFixture,
} from "./chat-composer.test-support.ts";
import { makeCapabilities } from "./components/chat-composer-menu.test-support.ts";
import { SessionRailComposer } from "./components/chat-session-rail-composer.tsx";
import "../../styles/base.css";
import "../../styles/chat/composer.css";

let viewport: { width: number; height: number };
beforeEach(() => {
  viewport = { width: window.innerWidth, height: window.innerHeight };
});
afterEach(async () => {
  await resetComposerFixture();
  resetComposerTestFixtures();
  await page.viewport(viewport.width, viewport.height);
});

it.each(["menu", "padding"] as const)("keeps the mobile draft through %s focus", async (target) => {
  await page.viewport(430, 800);
  const editing = vi.fn();
  const { props, container } = renderComposerFixture({
    mobileComposer: true,
    mobileKeyboardVisible: target === "menu" ? false : undefined,
    capabilityMenu: target === "menu" ? makeCapabilities({ basePath: "" }) : undefined,
    draft: "Keep this draft and selection",
    onComposerEditingChange: editing,
  });
  if (target === "padding") {
    container.tabIndex = -1;
  }
  document.body.append(container);
  container.style.cssText = "position:fixed;bottom:24px;left:16px;width:398px";
  const outside = document.body.appendChild(document.createElement("button"));
  outside.textContent = "Outside composer";
  onTestFinished(() => outside.remove());
  const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
  const input = container.querySelector<HTMLElement>(".agent-chat__input")!;
  const shell = container.querySelector<HTMLElement>(".agent-chat__composer-shell")!;
  let focusedDuringPointerDown = false;
  textarea.addEventListener(
    "pointerdown",
    () => {
      focusedDuringPointerDown = document.activeElement === textarea;
    },
    { once: true },
  );
  const blur = vi.fn();
  textarea.addEventListener("blur", blur);
  await page.elementLocator(textarea).click();
  if (target === "menu") {
    expect(focusedDuringPointerDown).toBe(true);
  }
  await expect.element(page.elementLocator(shell)).toHaveAttribute("data-composer-editing", "true");
  await Promise.all(input.getAnimations().map((animation) => animation.finished));
  if (target === "menu") {
    renderComposerInto(container, { ...props, mobileKeyboardVisible: true });
  }
  textarea.setSelectionRange(2, 8);
  editing.mockClear();
  if (target === "menu") {
    const trigger = container.querySelector<HTMLButtonElement>(".agent-chat__input-btn--attach")!;
    await page.elementLocator(trigger).click();
    await expect.element(page.getByRole("menu")).toBeVisible();
    await userEvent.keyboard("{ArrowDown}");
    // Native visibility precedes the lazy body and keyboard navigation runtime.
    await vi.dynamicImportSettled();
    const menu = document.querySelector<HTMLElement>('[role="menu"]:popover-open')!;
    await expect.poll(() => menu.contains(document.activeElement)).toBe(true);
    renderComposerInto(container, { ...props, mobileKeyboardVisible: false });
    expect(shell.dataset.composerEditing).toBe("true");
    await userEvent.keyboard("{Escape}");
    expect(document.activeElement).toBe(trigger);
    expect(shell.dataset.composerEditing).toBe("true");
  } else {
    const footer = container.querySelector<HTMLElement>(".agent-chat__composer-footer")!;
    for (const [element, position] of [
      [input, { x: 3, y: 3 }],
      [footer, { x: footer.clientWidth / 2, y: footer.clientHeight - 2 }],
    ] as const) {
      await page.elementLocator(element).click({ position });
      expect(document.activeElement).toBe(textarea);
      expect(blur).not.toHaveBeenCalled();
      expect(editing.mock.calls.some(([value]) => value === false)).toBe(false);
      expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([2, 8]);
      expect(textarea.value).toBe(props.draft);
    }
  }
  expect(editing.mock.calls.some(([value]) => value === false)).toBe(false);
  expect(container.querySelector("textarea")).toBe(textarea);
  expect(textarea.value).toBe(props.draft);
  expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([2, 8]);
  expect(props.onSend).not.toHaveBeenCalled();
  await page.elementLocator(outside).click();
  await expect
    .element(page.elementLocator(shell))
    .toHaveAttribute("data-composer-editing", "false");
});

it("focuses the atomic editor during a mobile tap and consumes a retargeted toolbar click", async () => {
  await page.viewport(390, 844);
  const { props, container } = renderComposerFixture({
    mobileComposer: true,
    draft: "@Alex ",
    mentions: [{ profileId: "alex-one", start: 0, end: 5 }],
  });
  document.body.append(container);
  await expect
    .poll(() => container.querySelector<HTMLElement>('[data-composer-editor="true"]'))
    .not.toBeNull();
  const editor = container.querySelector<HTMLElement>('[data-composer-editor="true"]')!;
  if (document.activeElement instanceof HTMLElement) {
    document.activeElement.blur();
  }
  let focusedDuringPointerDown = false;
  editor.addEventListener(
    "pointerdown",
    () => {
      focusedDuringPointerDown = editor.contains(document.activeElement);
    },
    { once: true },
  );
  editor.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
  expect(focusedDuringPointerDown).toBe(true);
  const send = findPrimaryButton(container);
  const click = new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 });
  send.dispatchEvent(click);
  expect(click.defaultPrevented).toBe(true);
  expect(props.onSend).not.toHaveBeenCalled();
});

it("rests a retained empty editor in the same one-line capsule as the textarea", async () => {
  await page.viewport(390, 844);
  const { props, container } = renderComposerFixture({
    mobileComposer: true,
    draft: "@Alex ",
    mentions: [{ profileId: "alex-one", start: 0, end: 5 }],
  });
  document.body.append(container);
  container.style.cssText = "position:fixed;bottom:0;left:16px;width:358px";
  await expect.poll(() => container.querySelector(".cm-editor")).not.toBeNull();
  // Sending clears the draft; the editor stays mounted for the next one.
  renderComposerInto(container, { ...props, draft: "", mentions: [] });
  await expect
    .poll(() => container.querySelector("[data-composer-resting]")?.textContent)
    .not.toContain("@Alex");
  const editor = container.querySelector<HTMLElement>(".cm-editor")!;
  await expect.poll(() => editor.getBoundingClientRect().height).toBe(24);
  expect(getComputedStyle(editor).paddingTop).toBe("0px");
});

it("keeps attachment chips at the editing inset in the one-line mobile composer", async () => {
  await page.viewport(390, 844);
  const { container } = renderComposerFixture({
    mobileComposer: true,
    // A typed draft keeps the open surface; only attachments still rest on one line.
    draft: "",
    attachments: [
      { id: "diagnostics", fileName: "openclaw-diagnostics.txt", mimeType: "text/plain" },
    ],
  });
  document.body.append(container);
  container.style.cssText = "position:fixed;bottom:24px;left:16px;width:358px";
  const shell = container.querySelector<HTMLElement>(".agent-chat__composer-shell")!;
  const inset = () => {
    const surface = container.querySelector(".agent-chat__input")!.getBoundingClientRect();
    const chip = container.querySelector(".chat-attachment-thumb")!.getBoundingClientRect();
    const remove = container.querySelector(".chat-attachment-remove")!.getBoundingClientRect();
    return {
      left: chip.left - surface.left,
      top: chip.top - surface.top,
      remove: remove.top - surface.top,
    };
  };
  await expect.poll(() => container.querySelector(".chat-attachment-remove")).toBeTruthy();
  await expect
    .element(page.elementLocator(shell))
    .toHaveAttribute("data-composer-editing", "false");
  const resting = inset();
  container.querySelector("textarea")!.focus();
  await expect.element(page.elementLocator(shell)).toHaveAttribute("data-composer-editing", "true");
  const editing = inset();
  // The one-line row's padding must not stack on the rail's own editor inset.
  expect(resting.left).toBeCloseTo(editing.left, 1);
  expect(resting.top).toBeCloseTo(editing.top, 1);
  expect(resting.remove).toBeGreaterThanOrEqual(0);
});

it("keeps the mobile composer 10px above the bottom edge while resting and editing", async () => {
  await page.viewport(390, 844);
  const { container } = renderComposerFixture({ mobileComposer: true, draft: "" });
  document.body.append(container);
  container.style.cssText = "position:fixed;bottom:0;left:16px;width:358px";
  const shell = container.querySelector<HTMLElement>(".agent-chat__composer-shell")!;
  const gap = () => container.getBoundingClientRect().bottom - shell.getBoundingClientRect().bottom;
  await expect
    .element(page.elementLocator(shell))
    .toHaveAttribute("data-composer-editing", "false");
  expect(gap()).toBeCloseTo(10, 1);
  container.querySelector("textarea")!.focus();
  await expect.element(page.elementLocator(shell)).toHaveAttribute("data-composer-editing", "true");
  expect(gap()).toBeCloseTo(10, 1);
});

it("shows the mobile model and permission controls inside the composer while editing", async () => {
  await page.viewport(390, 844);
  const { container } = renderComposerFixture({
    mobileComposer: true,
    permissionPicker: { canSelectFull: true, onSelect: vi.fn() },
    composerControls: createComposerControlsFixture(),
  });
  document.body.append(container);
  container.style.cssText = "position:fixed;bottom:0;left:16px;width:358px";
  const shell = container.querySelector<HTMLElement>(".agent-chat__composer-shell")!;
  container.querySelector("textarea")!.focus();
  await expect.element(page.elementLocator(shell)).toHaveAttribute("data-composer-editing", "true");
  const input = container.querySelector<HTMLElement>(".agent-chat__input")!.getBoundingClientRect();
  for (const selector of [".chat-controls__permission-trigger", ".chat-composer-model-control"]) {
    const control = container.querySelector<HTMLElement>(selector)!;
    await expect.element(page.elementLocator(control)).toBeVisible();
    const box = control.getBoundingClientRect();
    expect(box.top, selector).toBeGreaterThanOrEqual(input.top);
    expect(box.bottom, selector).toBeLessThanOrEqual(input.bottom);
  }
});

it.each([
  ["rail", "iPhone", "enter"],
  ["rail", "iPhone", "modifier-enter"],
  ["chat", "iPhone", "enter"],
  ["chat", "iPad", "enter"],
  ["new-session", "iPhone", "enter"],
  ["chat", "Android", "enter"],
  ["new-session", "Android", "enter"],
] as const)(
  "keeps %s Return native on %s with shortcut %s",
  async (surface, userAgent, sendShortcut) => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(userAgent);
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    const submit = vi.fn();
    const input = vi.fn();
    const { container } =
      surface === "rail"
        ? mountSolid(() => (
            <SessionRailComposer
              sessionKey="agent:test:main"
              client={null}
              presented={true}
              textareaRef={() => {}}
              companion={{ draft: "first second", turns: [], loading: false }}
              connected={true}
              pending={false}
              sendShortcut={sendShortcut}
              attachmentProps={{}}
              submit={submit}
            />
          ))
        : surface === "chat"
          ? renderComposerFixture({ draft: "first second", onSend: submit, onDraftChange: input })
          : renderNewSession({ message: "first second", onSubmit: submit, onInput: input });
    document.body.append(container);
    const textarea = container.querySelector("textarea")!;
    textarea.focus();
    textarea.setSelectionRange(5, 6);
    // Project software-keyboard identity while retaining real browser editing.
    textarea.addEventListener(
      "keydown",
      (event) => {
        Object.defineProperty(event, "code", { value: "" });
      },
      { capture: true },
    );
    await userEvent.keyboard("{Enter}");
    expect(textarea.value).toBe("first\nsecond");
    expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([6, 6]);
    if (surface !== "rail") {
      expect(input.mock.calls.at(-1)?.[0]).toBe("first\nsecond");
    }
    await userEvent.keyboard(
      surface === "rail"
        ? "{Control>}{Enter}{/Control}{Meta>}{Enter}{/Meta}"
        : "{Control>}{Enter}{/Control}{Meta>}{Shift>}{Enter}{/Shift}{/Meta}",
    );
    expect(submit).not.toHaveBeenCalled();
    expect(textarea.getAttribute("enterkeyhint")).toBe("enter");
    expect(textarea.hasAttribute("aria-keyshortcuts")).toBe(false);
    const button =
      surface === "chat"
        ? findPrimaryButton(container)
        : container.querySelector<HTMLButtonElement>(
            surface === "rail" ? "button[type=submit]" : ".new-session-page__start-submit",
          )!;
    button.click();
    expect(submit).toHaveBeenCalledOnce();
  },
);

it.each(
  (["chat", "new-session", "rail"] as const).flatMap((surface) =>
    [false, true].map((requiresModifier) => ({ surface, requiresModifier })),
  ),
)(
  "uses physical iPad Enter in $surface (modifier=$requiresModifier) without consuming Shift or IME Return",
  async ({ surface, requiresModifier }) => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    vi.spyOn(navigator, "maxTouchPoints", "get").mockReturnValue(5);
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    await page.viewport(1194, 834);
    const submit = vi.fn();
    const { container } =
      surface === "rail"
        ? mountSolid(() => (
            <SessionRailComposer
              sessionKey="agent:test:main"
              client={null}
              presented={true}
              textareaRef={() => {}}
              companion={{ draft: "A physical keyboard draft", turns: [], loading: false }}
              connected={true}
              pending={false}
              sendShortcut={requiresModifier ? "modifier-enter" : "enter"}
              attachmentProps={{}}
              submit={submit}
            />
          ))
        : surface === "chat"
          ? renderComposerFixture({
              draft: "A physical keyboard draft",
              onSend: submit,
              sendShortcut: requiresModifier ? "modifier-enter" : "enter",
            })
          : renderNewSession({
              message: "A physical keyboard draft",
              onSubmit: submit,
              requiresModifier,
            });
    document.body.append(container);
    const textarea = container.querySelector("textarea")!;
    textarea.focus();
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    await userEvent.keyboard("{Shift>}{Enter}{/Shift}");
    expect(textarea.value).toBe("A physical keyboard draft\n");
    for (const composition of [{ isComposing: true }, { keyCode: 229 }]) {
      const enter = new KeyboardEvent("keydown", {
        key: "Enter",
        code: "Enter",
        bubbles: true,
        cancelable: true,
        ...composition,
      });
      textarea.dispatchEvent(enter);
      expect(enter.defaultPrevented).toBe(false);
    }
    expect(submit).not.toHaveBeenCalled();
    await userEvent.keyboard("{Enter}");
    if (requiresModifier) {
      expect(submit).not.toHaveBeenCalled();
      await userEvent.keyboard("{Meta>}{Enter}{/Meta}");
    }
    expect(submit).toHaveBeenCalledOnce();
    // Detaching the keyboard does not latch physical submission for later Return.
    for (const code of ["", "Unidentified"]) {
      const softwareReturn = new KeyboardEvent("keydown", {
        key: "Enter",
        code,
        bubbles: true,
        cancelable: true,
      });
      textarea.dispatchEvent(softwareReturn);
      expect(softwareReturn.defaultPrevented).toBe(false);
    }
    expect(submit).toHaveBeenCalledOnce();
  },
);

it.each(["chat", "new-session"] as const)(
  "keeps reverse Tab native with slash suggestions in %s",
  async (surface) => {
    const view = surface === "chat" ? renderComposerFixture() : renderNewSession();
    // A text field stays in the native tab order when macOS skips buttons.
    const before = document.createElement("input");
    before.setAttribute("aria-label", "Before composer");
    document.body.append(before, view.container);
    onTestFinished(() => before.remove());
    const textarea = view.container.querySelector("textarea")!;
    await userEvent.fill(textarea, "/to");
    await expect.element(page.getByRole("listbox")).toBeVisible();
    await userEvent.tab({ shift: true });
    expect(textarea.value).toBe("/to");
    // Chromium can stop at the scrollable suggestions before reaching the text field.
    expect(document.activeElement?.compareDocumentPosition(textarea)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  },
);
