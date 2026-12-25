import { createSignal, For } from "solid-js";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { page, server, userEvent } from "vitest/browser";
import { createSessionGoalFixture } from "../../../../src/gateway/session-goal.test-support.js";
import type { SessionGoal } from "../../api/types.ts";
import { connectShellViewport } from "../../app/shell-viewport.ts";
import { handleComposerMenuKeydown } from "../../components/composer-menu.ts";
import { composerInputElement } from "../../lib/composer-input.ts";
import { ContentPresentation } from "../../lib/solid/presentation.ts";
import { cleanupSolid, mountSolid } from "../../test-helpers/mount-solid.ts";
import { mountSolid as mountSolidProps } from "../../test-helpers/solid-render.tsx";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import {
  createComposerContainer,
  createComposerProps,
  renderComposerInto,
} from "./chat-composer.test-support.ts";
import type { ChatAttachmentControlsProps } from "./components/chat-attachment-controls.types.ts";
import { AttachmentPreview } from "./components/chat-attachments.tsx";
import { ChatGoal } from "./components/chat-composer-goal.tsx";
import { makeCapabilities } from "./components/chat-composer-menu.test-support.ts";
import {
  ComposerMenu,
  renderComposerMenuOption as ComposerMenuOption,
} from "./components/chat-composer-menu.tsx";
import "../../styles/base.css";
import "../../styles/components.css";
import "../../styles/layout.css";
import "../../styles/chat/composer.css";
import "../../styles/chat/composer-surface.css";
import "../../styles/chat/composer-context-strip.css";
import "../../styles/chat/composer-progress.css";
import "../../styles/chat/composer-queue.css";
import { resetChatComposerState } from "./components/chat-composer-state.ts";

const attachments = Array.from({ length: 7 }, (_, index) => ({
  id: `overflow-${index}`,
  fileName: `fixture-${index}.txt`,
  mimeType: "text/plain",
}));
const afterLayout = () =>
  new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  });

let container: HTMLDivElement;
const [presented, setPresented] = createSignal(true);
let attachmentsView: ReturnType<typeof mountSolidProps<ChatAttachmentControlsProps>> | undefined;
const query = (selector: string, root: ParentNode = container) =>
  root.querySelector<HTMLElement>(selector)!;
const rect = (selector: string, root: ParentNode = container) =>
  query(selector, root).getBoundingClientRect();
const click = (selector: string) => page.elementLocator(query(selector)).click();
const expectHit = (element: HTMLElement, x: number, y: number) =>
  expect(element.contains(document.elementFromPoint(x, y))).toBe(true);
async function resize(width: number, className = "", height = 900) {
  await page.viewport(width, height);
  container.className = className;
  container.style.width = `${Math.min(width - 32, 760)}px`;
}
function expectInside(inner: DOMRect, outer: DOMRect, vertical = false) {
  expect(inner.left).toBeGreaterThanOrEqual(outer.left);
  expect(inner.right).toBeLessThanOrEqual(outer.right);
  if (vertical) {
    expect(inner.top).toBeGreaterThanOrEqual(outer.top);
    expect(inner.bottom).toBeLessThanOrEqual(outer.bottom);
  }
}
function AttachmentFixture(props: ChatAttachmentControlsProps) {
  return (
    <ContentPresentation value={presented}>
      <AttachmentPreview {...props} />
    </ContentPresentation>
  );
}

const drawComposer = (input: Parameters<typeof renderComposerInto>[1]) =>
  renderComposerInto(container, input);

beforeEach(async () => {
  await page.viewport(1200, 800);
  container = createComposerContainer();
  container.className = "agent-chat__input";
  container.style.width = "760px";
  document.body.append(container);
  setPresented(true);
});

afterEach(() => {
  cleanupSolid();
  attachmentsView = undefined;
  container.remove();
  resetChatComposerState();
});

async function openSkillsMenu(width: number, height: number, draft = "", edge = "bottom: 24px") {
  await page.viewport(width, height);
  container.className = "";
  container.style.cssText = `position: fixed; left: 16px; width: ${Math.min(width - 32, 760)}px; ${edge}`;
  drawComposer(
    createComposerProps({
      draft,
      capabilityMenu: makeCapabilities({
        basePath: "",
        skills: Array.from({ length: 16 }, (_, index) => {
          const name = index === 0 ? "A long skill name ".repeat(5) : `fixture-skill-${index}`;
          return {
            key: name,
            name,
            enabled: false,
            baseEnabled: false,
            missingDeps: true,
          };
        }),
      }),
    }),
  );
  await click(".agent-chat__attach-menu .agent-chat__input-btn--attach");
  await import("./components/chat-composer-plus-menu-content.tsx");
  await expect.poll(() => container.querySelector('[data-value="open-skills"]')).not.toBeNull();
  await click('[data-value="open-skills"]');
  await import("./components/chat-composer-plus-menu-subview.tsx");
  await expect
    .poll(() => container.querySelector('.agent-chat__capability-menu [data-value^="skill:"]'))
    .not.toBeNull();
  await afterLayout();
  const dropdown = query(".agent-chat__capability-menu");
  return { dropdown, menu: query(".oc-menu", dropdown) };
}

function setRootStyle(name: string, value: string) {
  const root = document.documentElement.style;
  root.setProperty(name, value);
  onTestFinished(() => void root.removeProperty(name));
}

function connectVisualViewport(height: number) {
  const viewport = Object.assign(new EventTarget(), { height, offsetTop: 0, scale: 1 });
  vi.stubGlobal("visualViewport", viewport);
  const disconnect = connectShellViewport();
  onTestFinished(() => {
    disconnect();
    vi.unstubAllGlobals();
  });
  return (values: Partial<typeof viewport>) => {
    Object.assign(viewport, values);
    viewport.dispatchEvent(new Event("resize"));
  };
}

it.each([
  ["short", "Draft"],
  ["long", "Draft line\n".repeat(12)],
])("fills the visible space above the plus button with a %s draft", async (_length, draft) => {
  const moveViewport = connectVisualViewport(420);
  const { menu } = await openSkillsMenu(1200, 420, draft);
  const button = rect(".agent-chat__input-btn--attach");
  await expect.poll(() => menu.getBoundingClientRect().top).toBeCloseTo(4, 0);
  expect(menu.getBoundingClientRect().bottom).toBeLessThanOrEqual(button.top);

  setRootStyle("--safe-area-top", "47px");
  await expect.poll(() => menu.getBoundingClientRect().top).toBeCloseTo(51, 0);
  moveViewport({ height: 320, offsetTop: 100 });
  await expect.poll(() => menu.getBoundingClientRect().top).toBeCloseTo(104, 0);
  moveViewport({ height: 280, offsetTop: 140, scale: 1.5 });
  await expect.poll(() => menu.getBoundingClientRect().top).toBeCloseTo(144, 0);
  expect(menu.getBoundingClientRect().bottom).toBeLessThanOrEqual(button.top);
});

it("opens below the plus button and above the keyboard when there is more room there", async () => {
  const moveViewport = connectVisualViewport(600);
  const { menu } = await openSkillsMenu(1200, 600, "", "top: 0");
  const button = rect(".agent-chat__input-btn--attach");
  await expect.poll(() => menu.getBoundingClientRect().height).toBeCloseTo(420, 0);
  expect(menu.getBoundingClientRect().top).toBeGreaterThanOrEqual(button.bottom);

  setRootStyle("--shell-safe-area-bottom", "180px");
  await expect.poll(() => menu.getBoundingClientRect().bottom).toBeCloseTo(416, 0);
  moveViewport({ height: 400 });
  await expect.poll(() => menu.getBoundingClientRect().bottom).toBeCloseTo(396, 0);
  expect(menu.getBoundingClientRect().top).toBeGreaterThanOrEqual(button.bottom);
});

it.each(["top: 0", "bottom: 0"])(
  "stays on screen from a narrow column at the right edge (%s)",
  async (edge) => {
    const { menu } = await openSkillsMenu(
      1200,
      600,
      "",
      `left: auto; right: 0; width: 320px; ${edge}`,
    );
    await expect.poll(() => menu.getBoundingClientRect().height).toBeCloseTo(420, 0);
    expect(menu.getBoundingClientRect().right).toBeLessThanOrEqual(1200);
  },
);

it.each([390, 2048])("fits skill rows at %ipx", async (width) => {
  const { dropdown, menu } = await openSkillsMenu(width, 1000);
  const scroll = query(".agent-chat__capability-menu-scroll", menu);
  expect(scroll.scrollHeight).toBeGreaterThan(scroll.clientHeight);
  for (const row of dropdown.querySelectorAll<HTMLElement>('[data-value^="skill:"]')) {
    expectInside(rect(".oc-menu-item__label", row), row.getBoundingClientRect(), true);
  }
  expect(menu.scrollWidth).toBeLessThanOrEqual(menu.clientWidth);
  expect(menu.getBoundingClientRect().right).toBeLessThanOrEqual(width);
});

function drawAttachments(count: number) {
  const props = { attachments: attachments.slice(0, count) };
  if (attachmentsView) {
    attachmentsView.update(props);
  } else {
    attachmentsView = mountSolidProps(AttachmentFixture, props, container);
  }
}

function rail() {
  return query(".chat-attachments-preview");
}

it.each([
  [390, "rtl"],
  [1440, "ltr"],
] as const)("fits and dismisses stacked context at %ipx (%s)", async (width, dir) => {
  await resize(width);
  container.dir = dir;
  const dismissed: string[] = [];
  const draft = "@Jordan Rivera\nReview the attached file.\nKeep this third line.";
  const props = createComposerProps({
    draft,
    attachments: attachments.slice(0, 1),
    mentions: [{ profileId: "jordan", start: 0, end: 14 }],
    replyTarget: {
      messageId: "touch-reply",
      senderLabel: "A very long sender name ".repeat(12),
      text: "A long message excerpt that must leave room for cancellation. ".repeat(8),
    },
    goalDraftMode: { action: "start" },
    onClearReply: () => dismissed.push("reply"),
    onGoalDraftModeChange: () => dismissed.push("goal"),
    onDraftChange: () => dismissed.push("mentions"),
  });
  drawComposer({ ...props });
  await vi.dynamicImportSettled();
  await waitForSolid(() => expect(query(".chat-reply-preview:not([role])")).not.toBeNull());
  await afterLayout();
  await waitForSolid(() => expect(query(".chat-attachment-thumb")).not.toBeNull());
  const attachmentBox = rect(".chat-attachment-thumb", rail());
  const composer = query(".agent-chat__input");
  const strips = container.querySelectorAll<HTMLElement>(".composer-context-strip");
  for (const strip of strips) {
    const box = strip.getBoundingClientRect();
    expectInside(box, composer.getBoundingClientRect());
    expect(box.bottom).toBeLessThanOrEqual(attachmentBox.top);
  }
  expect(attachmentBox.height).toBeGreaterThan(0);
  await expect.poll(() => container.querySelector(".chat-composer-mention")).not.toBeNull();
  const editor = composerInputElement(query("textarea"));
  expect(attachmentBox.bottom).toBeLessThanOrEqual(editor.getBoundingClientRect().top);
  expect(composer.scrollWidth).toBeLessThanOrEqual(composer.clientWidth + 1);
  const reply = query(".chat-reply-preview:not([role])");
  const text = query(".chat-reply-preview__text", reply);
  expectInside(rect("button", reply), reply.getBoundingClientRect());
  expect(text.getBoundingClientRect().width).toBeGreaterThan(0);
  expect(text.scrollWidth).toBeGreaterThan(text.clientWidth);
  expect(text.scrollHeight).toBeLessThanOrEqual(text.clientHeight + 1);

  const contexts = [
    [".agent-chat__goal-mode", "goal"],
    [".chat-reply-preview:not([role])", "reply"],
  ] as const;
  for (const [selector, context] of contexts) {
    const button = query(`${selector} button`);
    const box = button.getBoundingClientRect();
    expect(box.width).toBeGreaterThanOrEqual(24);
    expect(box.height).toBeGreaterThanOrEqual(24);
    const center = { x: box.left + box.width / 2, y: box.top + box.height / 2 };
    const inset = (width === 390 ? 44 : 24) / 2 - 0.5;
    const corners = [
      [-1, -1],
      [-1, 1],
      [1, -1],
      [1, 1],
    ];
    const edges = [
      [-1, 0],
      [1, 0],
      [0, -1],
      [0, 1],
    ];
    const points = width === 390 ? corners : edges;
    for (const [x, y] of points) {
      expectHit(button, center.x + x! * inset, center.y + y! * inset);
    }

    const containerBox = container.getBoundingClientRect();
    await page.elementLocator(container).click({
      position: {
        x: center.x - inset - containerBox.left,
        y: center.y - (width === 390 ? inset : 0) - containerBox.top,
      },
    });
    expect(dismissed).toEqual([context]);
    dismissed.length = 0;
    drawComposer({ ...props });
    await afterLayout();
  }
});

it("restores full mention names after narrowing and reconnecting the composer", async () => {
  container.className = "";
  const props = createComposerProps({
    draft: "@Jordan Rivera @Morgan Williams",
    mentions: [
      { profileId: "jordan", start: 0, end: 14 },
      { profileId: "morgan", start: 15, end: 31 },
    ],
  });
  drawComposer(props);
  const visibleNames = () =>
    [...container.querySelectorAll<HTMLElement>(".chat-composer-mention")].map(
      (person) => person.textContent,
    );
  await expect.poll(visibleNames).toEqual(["@Jordan Rivera", "@Morgan Williams"]);
  await document.fonts.ready;
  await afterLayout();
  drawComposer({ ...props, draft: props.draft + " please review" });
  await expect.poll(visibleNames).toEqual(["@Jordan Rivera", "@Morgan Williams"]);
  container.style.width = "300px";
  await afterLayout();
  expect(visibleNames()).toEqual(["@Jordan Rivera", "@Morgan Williams"]);
  container.remove();
  container.style.width = "760px";
  document.body.append(container);
  await expect.poll(visibleNames).toEqual(["@Jordan Rivera", "@Morgan Williams"]);
  const longName = "Morgan Alexandra Penelope Williams ".repeat(3).trim();
  const draft = "@Jordan Rivera @" + longName;
  drawComposer({
    ...props,
    draft,
    mentions: [props.mentions![0]!, { profileId: "morgan", start: 15, end: draft.length }],
  });
  await expect.poll(visibleNames).toEqual(["@Jordan Rivera", "@" + longName]);
  const editor = container.querySelector<HTMLElement>(".chat-composer-editor")!;
  expect(editor.scrollWidth).toBeLessThanOrEqual(editor.clientWidth + 1);
  const textarea = document.createElement("textarea");
  container.querySelector(".agent-chat__composer-combobox")!.append(textarea);
  textarea.toggleAttribute("data-composer-scrollable", true);
  editor.toggleAttribute("data-composer-overflow", true);
  container.querySelector(".agent-chat__input")!.classList.add("agent-chat__input--submit-queued");
  const [native, rich] = [getComputedStyle(textarea), getComputedStyle(editor)];
  expect([rich.paddingRight, rich.color]).toEqual([native.paddingRight, native.color]);
  expect(rich.paddingRight).not.toBe(rich.paddingLeft);
  textarea.remove();
});

async function expectEdges(
  element: HTMLElement,
  scrollable: boolean,
  atStart = true,
  atEnd = !scrollable,
) {
  await expect
    .poll(() => [element.dataset.scrollable, element.dataset.atStart, element.dataset.atEnd])
    .toEqual([scrollable, atStart, atEnd].map(String));
  expect(getComputedStyle(element).maskImage === "none").toBe(!scrollable);
}

it.each([
  { viewport: 1200, width: 760 },
  { viewport: 390, width: 342 },
])("sizes drafts and ellipsizes placeholders at $viewport px", async ({ viewport, width }) => {
  await page.viewport(viewport, 800);
  container.classList.add("chat");
  container.style.width = `${width}px`;
  const props = createComposerProps({
    assistantName: "A deliberately long assistant name ".repeat(8),
    onDraftChange: (draft) => {
      props.draft = draft;
    },
  });
  drawComposer(props);
  const textarea = container.querySelector<HTMLTextAreaElement>(
    ".agent-chat__composer-combobox > textarea",
  )!;
  const placeholder = query(".agent-chat__composer-placeholder");
  const control = page.elementLocator(textarea);
  await afterLayout();
  const expectStableSize = async (draft: string) => {
    const height = textarea.clientHeight;
    await control.fill(draft);
    await afterLayout();
    expect(textarea.clientHeight).toBe(height);
  };

  expect(placeholder.textContent).toBe(textarea.placeholder);
  expect(placeholder.getAttribute("aria-hidden")).toBe("true");
  expect(textarea.getAttribute("aria-label")).toBeTruthy();
  for (const focused of [false, true]) {
    if (focused) {
      await control.click();
    } else {
      textarea.blur();
    }
    await afterLayout();
    expect(document.activeElement === textarea).toBe(focused);
    expect(placeholder.checkVisibility()).toBe(true);
    expect(placeholder.scrollWidth).toBeGreaterThan(placeholder.clientWidth);
    expect(getComputedStyle(placeholder).textOverflow).toBe("ellipsis");
    expect(placeholder.getBoundingClientRect().right).toBeLessThanOrEqual(
      textarea.getBoundingClientRect().right + 1,
    );
  }

  const emptyHeight = textarea.clientHeight;
  await expectStableSize("A short editable draft.");
  const textWidth = () => {
    const style = getComputedStyle(textarea);
    return (
      textarea.clientWidth -
      Number.parseFloat(style.paddingLeft) -
      Number.parseFloat(style.paddingRight)
    );
  };
  const shortTextWidth = textWidth();
  const hasClassicScrollbar = CSS.supports("selector(::-webkit-scrollbar)");
  if (hasClassicScrollbar) {
    expect(getComputedStyle(textarea).scrollbarGutter).toBe("auto");
  }
  const draft =
    "A typed line that wraps within the available composer width. ".repeat(12) +
    "\nA second editable line.".repeat(40);
  await control.fill(draft);
  await afterLayout();
  await afterLayout();
  expect([textarea.value, props.draft]).toEqual([draft, draft]);
  expect(placeholder.checkVisibility()).toBe(false);
  expect(textarea.clientHeight).toBeGreaterThan(emptyHeight);
  expect(textarea.scrollHeight).toBeGreaterThan(textarea.clientHeight);
  expect(textarea.getBoundingClientRect().height).toBeCloseTo(
    Number.parseFloat(getComputedStyle(textarea).maxHeight),
    0,
  );
  expect(textarea.scrollWidth).toBeLessThanOrEqual(textarea.clientWidth + 1);
  expect(textWidth()).toBeCloseTo(shortTextWidth, 0);
  if (hasClassicScrollbar) {
    expect(getComputedStyle(textarea).scrollbarGutter).toBe("stable");
  }
  await expectStableSize(`${draft}\nAnother line in the capped draft.`);

  await control.fill("");
  await afterLayout();
  expect(document.activeElement).toBe(textarea);
  expect(placeholder.checkVisibility()).toBe(true);
  expect(textarea.clientHeight).toBe(emptyHeight);
  expect(textWidth()).toBeCloseTo(shortTextWidth, 0);
  if (hasClassicScrollbar) {
    expect(getComputedStyle(textarea).scrollbarGutter).toBe("auto");
  }
});

it.each(server.browser === "webkit" ? ["classic", "overlay"] : ["overlay"])(
  "settles %s-scrollbar drafts crossing the height cap",
  async (bar) => {
    await page.viewport(390, 800);
    container.classList.add("chat");
    container.style.width = "342px";
    if (bar === "overlay") {
      const style = container.appendChild(document.createElement("style"));
      style.textContent =
        ".agent-chat__composer-combobox > textarea::-webkit-scrollbar { width: 0; }";
    }
    drawComposer(createComposerProps());
    const textarea = container.querySelector<HTMLTextAreaElement>(
      ".agent-chat__composer-combobox > textarea",
    )!;
    let toggles = 0;
    const observer = new MutationObserver(() => toggles++);
    observer.observe(textarea, { attributeFilter: ["data-composer-scrollable"] });
    const type = async (draft: string) => {
      textarea.value = draft;
      textarea.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }));
      await afterLayout();
      toggles = 0;
      await afterLayout();
      return toggles;
    };
    const text =
      "handover for plugin hot reload. To test it, make the knowledge fix and hit reload ";
    const draft = text.repeat(24);
    const overflows = async (length: number) => {
      expect(await type(draft.slice(0, length)), `toggles at ${length}`).toBeLessThan(2);
      return textarea.scrollHeight > textarea.clientHeight + 1;
    };
    let [fits, length] = [0, draft.length];
    expect(await overflows(length)).toBe(true);
    while (length - fits > 1) {
      const middle = Math.floor((fits + length) / 2);
      [fits, length] = (await overflows(middle)) ? [fits, middle] : [middle, length];
    }
    expect(await overflows(fits)).toBe(false);
    const inset = Number.parseFloat(getComputedStyle(textarea).paddingRight);
    const fitsWithInset = (draftLength: number, endInset: number) => {
      textarea.value = draft.slice(0, draftLength);
      textarea.style.paddingInlineEnd = `${endInset}px`;
      const result = textarea.scrollHeight <= textarea.clientHeight + 1;
      textarea.style.paddingInlineEnd = "";
      textarea.value = draft.slice(0, fits);
      return result;
    };
    let last = length;
    while (!fitsWithInset(last, inset) && fitsWithInset(last, inset - 8)) {
      last++;
    }
    expect(last).toBeGreaterThan(length);
    for (; length <= last; length++) {
      await overflows(length);
    }
    observer.disconnect();
  },
);

it("wraps the expanded idle label without displacing controls at 320px", async () => {
  await resize(320, "agent-chat__composer-shell", 800);
  container.style.letterSpacing = "0.2em";
  mountSolid(
    () => (
      <div class="agent-chat__goal-float">
        <ChatGoal
          goal={createSessionGoalFixture("idle", "Check release notes")}
          goalRunState="idle"
          expanded
          canAct
          resumeBusy={false}
          onGoalAction={vi.fn()}
          onGoalEdit={vi.fn()}
          onExpandedChange={vi.fn()}
        />
      </div>
    ),
    { container },
  );
  await afterLayout();
  const label = query(".agent-chat__goal-label");
  expect(label.textContent).toBe("Paused until next reply");
  expectInside(label.getBoundingClientRect(), rect(".agent-chat__goal-copy"), true);
  const card = query(".agent-chat__goal");
  expect(card.scrollWidth).toBeLessThanOrEqual(card.clientWidth + 1);
  expectInside(rect(".agent-chat__goal-resume"), card.getBoundingClientRect(), true);
});

it.each([
  [320, "active"],
  [560, "blocked"],
] as const)("lays out expanded goal controls at %ipx (%s)", async (width, status) => {
  await resize(width, "agent-chat__composer-shell", 800);
  const [expanded, setExpanded] = createSignal(false);
  const goal: SessionGoal = createSessionGoalFixture("overflow-goal", "Short objective", {
    status,
    lastStatusNote: "Review the deployment results before continuing.",
    createdAt: 1000,
    updatedAt: 2000,
  });
  const [currentGoal, setGoal] = createSignal(goal, { equals: false });
  const drawObjective = (objective: string) => {
    goal.objective = objective;
    setGoal(() => goal);
    flush();
  };
  const onGoalAction = vi.fn();
  mountSolid(
    () => (
      <div class="agent-chat__goal-float">
        <ChatGoal
          goal={currentGoal()}
          expanded={expanded()}
          canAct
          onGoalAction={onGoalAction}
          onGoalEdit={vi.fn()}
          onExpandedChange={setExpanded}
        />
      </div>
    ),
    { container },
  );
  flush();
  const commands = query(".agent-chat__goal-command-actions");
  const visibleCommands = () =>
    [...commands.querySelectorAll<HTMLButtonElement>("button")]
      .filter((button) => button.checkVisibility())
      .map((button) => button.getAttribute("aria-label"));
  const collapsedCommands = status === "active" ? [] : ["Resume goal"];
  await afterLayout();
  expect(visibleCommands()).toEqual(collapsedCommands);
  await page.getByRole("button", { name: "Show goal details", exact: true }).click();
  await afterLayout();
  const objective = query(".agent-chat__goal-detail-objective");
  await expectEdges(objective, false);
  drawObjective("Verify the deployment and summarize its health checks.\n".repeat(30));
  expect(query(".agent-chat__goal-detail-objective")).toBe(objective);
  expect(objective.scrollHeight).toBeGreaterThan(objective.clientHeight);
  await expectEdges(objective, true);
  const commandBox = commands.getBoundingClientRect();
  expect(commandBox.height).toBeGreaterThan(0);
  expect(commandBox.bottom).toBeLessThanOrEqual(objective.getBoundingClientRect().top);
  const centers = ["icon svg", "label", "expand svg"].map((part) => {
    const box = rect(`.agent-chat__goal-${part}`);
    return box.top + box.height / 2;
  });
  expect(Math.max(...centers) - Math.min(...centers)).toBeLessThanOrEqual(1);
  const cardBox = rect(".agent-chat__goal");
  const clear = query(".agent-chat__goal-clear", commands);
  clear.focus();
  expect(document.activeElement).toBe(clear);
  await userEvent.keyboard(
    server.browser === "webkit" && server.platform === "darwin"
      ? "{Alt>}{Shift>}{Tab}{/Shift}{/Alt}"
      : "{Shift>}{Tab}{/Shift}",
  );
  const action = status === "active" ? "pause" : "resume";
  expect(document.activeElement).toBe(query(`.agent-chat__goal-${action}`, commands));
  await userEvent.keyboard("{Enter}");
  if (status === "blocked") {
    expect(onGoalAction).not.toHaveBeenCalled();
    const keep = page.getByRole("button", { name: "Keep blocked", exact: true });
    await expect.element(keep).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    const resume = page.getByRole("button", { name: "Resume goal", exact: true });
    await expect.element(resume).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await page.getByRole("button", { name: "Retry goal", exact: true }).click();
    expect(onGoalAction).toHaveBeenCalledExactlyOnceWith(goal.id, "resume", undefined);
    await expect.element(keep).not.toBeInTheDocument();
  } else {
    expect(onGoalAction).toHaveBeenCalledExactlyOnceWith(goal.id, action);
  }
  for (const button of commands.querySelectorAll<HTMLButtonElement>("button")) {
    const box = button.getBoundingClientRect();
    expectInside(box, cardBox);
    expect(box.height).toBeGreaterThanOrEqual(24);
    expectHit(button, box.left + box.width / 2, box.top + box.height / 2);
  }
  objective.scrollTop = objective.scrollHeight;
  await expectEdges(objective, true, false, true);
  expect(commands.getBoundingClientRect().top).toBe(commandBox.top);
  drawObjective("Short objective");
  expect(query(".agent-chat__goal-detail-objective")).toBe(objective);
  await expectEdges(objective, false);
  await page.getByRole("button", { name: "Hide goal details", exact: true }).click();
  expect(visibleCommands()).toEqual(collapsedCommands);
});

it.each(["attachments", "menu"] as const)("updates retained %s scroll edges", async (kind) => {
  const selector = {
    attachments: ".chat-attachments-preview",
    menu: ".slash-menu__scroll",
  }[kind];
  const [expanded, setExpanded] = createSignal(false);
  if (kind === "menu") {
    mountSolid(
      () => (
        <ComposerMenu id="overflow-menu" label="Fixture results" revision={expanded()}>
          {Array.from({ length: expanded() ? 20 : 1 }, (_, index) => (
            <div style={{ height: "40px" }}>Result {index}</div>
          ))}
        </ComposerMenu>
      ),
      { container },
    );
  }
  const draw = (value: boolean) => {
    if (kind === "attachments") {
      drawAttachments(value ? 7 : 1);
    } else {
      setExpanded(value);
      flush();
    }
  };
  draw(false);
  const element = query(selector);
  await afterLayout();
  await expectEdges(element, false);

  draw(true);
  expect(query(selector)).toBe(element);
  const [size, viewport, position] =
    kind === "attachments"
      ? (["scrollWidth", "clientWidth", "scrollLeft"] as const)
      : (["scrollHeight", "clientHeight", "scrollTop"] as const);
  expect(element[size]).toBeGreaterThan(element[viewport]);
  await expectEdges(element, true);
  element[position] = element[size];
  await expectEdges(element, true, false, true);

  draw(false);
  expect(query(selector)).toBe(element);
  await expectEdges(element, false);
  if (kind === "attachments") {
    drawAttachments(3);
    setPresented(false);
    flush();
    container.style.width = "400px";
    await afterLayout();
    await expectEdges(element, false);
    setPresented(true);
    flush();
    expect(rail()).toBe(element);
    expect(element.scrollWidth).toBeGreaterThan(element.clientWidth);
    await expectEdges(element, true);
    await afterLayout();
    container.style.width = "760px";
    await afterLayout();
    expect(element.scrollWidth).toBeLessThanOrEqual(element.clientWidth + 1);
    await expectEdges(element, false);
  }
});

it("keeps keyboard selection when scrolling replays a stationary pointer", async () => {
  const entries = Array.from({ length: 16 }, (_, index) => `command-${index}`);
  const [selected, setSelected] = createSignal(0);
  container.className = "pointer-fixture";
  const view = mountSolid(() => (
    <div class="pointer-fixture">
      <style>{`.pointer-fixture { position: fixed; top: 80px; left: 80px; width: 360px; }
      .pointer-fixture .slash-menu { position: static; }
      .pointer-fixture .slash-menu__scroll { height: 144px; overflow: auto; }
      .pointer-fixture .slash-menu-item { height: 36px; box-sizing: border-box; }`}</style>
      <textarea
        onKeyDown={(event) =>
          handleComposerMenuKeydown(event, {
            count: entries.length,
            index: selected(),
            consumeEmpty: false,
            close() {},
            move(index) {
              setSelected(index);
              return entries[index]!;
            },
            select() {},
          })
        }
      />
      <ComposerMenu
        id="pointer-options"
        label="Commands"
        activeId={entries[selected()]}
        revision={entries}
      >
        <For each={entries}>
          {(entry, index) => (
            <ComposerMenuOption
              id={entry}
              active={index() === selected()}
              select={() => {}}
              hover={() => setSelected(index())}
              icon={undefined}
              name={entry}
              description=""
            />
          )}
        </For>
      </ComposerMenu>
    </div>
  ));
  const textarea = view.container.querySelector("textarea")!;
  const options = [...view.container.querySelectorAll<HTMLElement>("[role=option]")];
  const first = options[0]!;
  const firstBounds = first.getBoundingClientRect();
  const point = { clientX: firstBounds.left + 20, clientY: firstBounds.top + 18 };
  first.dispatchEvent(
    new PointerEvent("pointermove", { bubbles: true, pointerType: "mouse", ...point }),
  );
  flush();
  textarea.focus();
  for (let index = 1; index <= 8; index++) {
    textarea.dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "ArrowDown" }),
    );
    flush();
    await afterLayout();
    expect(options[index]!.getAttribute("aria-selected")).toBe("true");
  }
  const scroll = view.container.querySelector<HTMLElement>(".slash-menu__scroll")!;
  expect(scroll.scrollTop).toBeGreaterThan(0);
  const underPointer = document
    .elementFromPoint(point.clientX, point.clientY)
    ?.closest<HTMLElement>("[role=option]");
  expect(underPointer).toBeTruthy();
  expect(underPointer).not.toBe(options[8]);
  underPointer!.dispatchEvent(
    new PointerEvent("pointermove", { bubbles: true, pointerType: "mouse", ...point }),
  );
  flush();
  expect(options[8]!.getAttribute("aria-selected")).toBe("true");
  underPointer!.dispatchEvent(
    new PointerEvent("pointermove", {
      bubbles: true,
      pointerType: "mouse",
      ...point,
      clientX: point.clientX + 1,
    }),
  );
  flush();
  expect(underPointer!.getAttribute("aria-selected")).toBe("true");
});
