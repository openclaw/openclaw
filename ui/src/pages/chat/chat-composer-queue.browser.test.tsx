import { createSignal, type ComponentProps } from "solid-js";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { subagentCompletionMessage } from "../../../../src/shared/subagent-completion.js";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { flush } from "../../test-helpers/solid-settle.ts";
import {
  renderComposerFixture,
  renderComposerInto,
  resetComposerFixture,
} from "./chat-composer.test-support.ts";
import { buildPendingInputQueueItems } from "./chat-pending-inputs.ts";
import { renderChatQueueSolid as ChatQueue } from "./components/chat-composer-queue.tsx";
import "../../test-helpers/load-styles.ts";

function drawQueue(
  editingId: string | null = null,
  overrides: Partial<ComponentProps<typeof ChatQueue>> = {},
) {
  const [editing, setEditing] = createSignal(editingId);
  const onEdit = vi.fn((id: string) => setEditing(id));
  const { container } = mountSolid(() => (
    <ChatQueue
      queue={[
        { id: "first", text: "First queued prompt", createdAt: 1, sendState: "waiting-idle" },
        { id: "second", text: "Second queued prompt", createdAt: 2, sendState: "waiting-idle" },
      ]}
      {...overrides}
      queuedEdit={{ editingId: editing(), onEdit, onCancel: () => setEditing(null) }}
      onQueueRemove={vi.fn()}
    />
  ));
  flush();
  return {
    container,
    onEdit,
    row: container.querySelector<HTMLElement>('[data-chat-queue-item="first"]')!,
    trigger: container.querySelector<HTMLButtonElement>(".chat-queue__more")!,
  };
}

it("keeps a focused draft independent of queued prompts while still announcing new progress", async () => {
  let visits = 0;
  const items = ["first", "second", "third"].map((id, createdAt) => ({
    id,
    text: id,
    createdAt,
    sessionKey: "main",
    sendState: "waiting-idle" as const,
  }));
  const queue = new Proxy(items, {
    get(target, key, receiver) {
      if (typeof key === "string" && /^\d+$/.test(key)) {
        visits++;
      }
      return Reflect.get(target, key, receiver);
    },
  });
  const { container, props } = renderComposerFixture({ queue, draft: "ab" });
  document.body.append(container);
  onTestFinished(() => resetComposerFixture());
  await expect
    .poll(() => container.querySelectorAll("[data-chat-queue-item]").length)
    .toBe(items.length);
  const input = container.querySelector("textarea")!;
  input.focus();
  input.setSelectionRange(1, 1);
  visits = 0;
  await userEvent.keyboard("x");
  flush();
  expect(props.draft).toBe("axb");
  expect(visits).toBe(0);
  const last = { ...items[2]!, sendState: "waiting-model" as const, sendRunId: "run" };
  const updated = { ...props, queue: [...items.slice(0, 2), last] };
  const announcement = container.querySelector(".agent-chat__run-status-announcement")!;
  renderComposerInto(container, updated);
  expect(announcement.textContent).toBe("Preparing model");
  renderComposerInto(container, {
    ...updated,
    runStatus: { phase: "done", sessionKey: "main", runId: "run", occurredAt: 1 },
  });
  expect(announcement.textContent).toBe("Done");
  expect(document.activeElement).toBe(input);
  expect(input.selectionStart).toBe(2);
});

it("uses the current composer send shortcut when editing a paused queued message", async () => {
  const onEditSubmit = vi.fn();
  const onEditChange = vi.fn();
  const { container, props } = renderComposerFixture({
    sendShortcut: "modifier-enter",
    queuePaused: true,
    queue: [{ id: "queued", text: "Queued follow-up", createdAt: 1 }],
    queuedEdit: {
      editingId: "queued",
      editingText: "Queued follow-up",
      onEditChange,
      onEditSubmit,
      onCancel: vi.fn(),
    },
  });
  document.body.append(container);
  onTestFinished(() => resetComposerFixture());
  const editor = page.getByRole("textbox", { name: "Edit queued message", exact: true });
  await expect.element(editor).toHaveFocus();
  await userEvent.keyboard("{Enter}Second line");
  await expect.element(editor).toHaveValue("Queued follow-up\nSecond line");
  expect(onEditChange).toHaveBeenLastCalledWith("Queued follow-up\nSecond line");
  expect(onEditSubmit).not.toHaveBeenCalled();

  await userEvent.keyboard("{Shift>}{Enter}{/Shift}");
  await expect.element(editor).toHaveValue("Queued follow-up\nSecond line\n");
  expect(onEditSubmit).not.toHaveBeenCalled();
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  expect(onEditSubmit).toHaveBeenCalledOnce();
  await userEvent.keyboard("{Meta>}{Enter}{/Meta}");
  expect(onEditSubmit).toHaveBeenCalledTimes(2);

  renderComposerInto(container, { ...props, sendShortcut: "enter" });
  await userEvent.keyboard("{Enter}");
  expect(onEditSubmit).toHaveBeenCalledTimes(3);
});

describe("queued message action menu", () => {
  it.each(["pointer", "keyboard"] as const)(
    "starts editing with textarea focus through %s selection",
    async (input) => {
      const { row, trigger, onEdit } = drawQueue();
      if (input === "pointer") {
        await page.elementLocator(trigger).click();
      } else {
        trigger.focus();
        await userEvent.keyboard("{ArrowDown}");
      }
      await expect.element(page.elementLocator(trigger)).toHaveAttribute("aria-expanded", "true");
      const edit = row.querySelector<HTMLElement>('[role="menuitem"][data-value="edit"]')!;
      if (input === "pointer") {
        await page.elementLocator(edit).click();
      } else {
        expect(document.activeElement).toBe(edit);
        await userEvent.keyboard("{Enter}");
      }
      await expect.element(page.getByRole("textbox")).toHaveValue("First queued prompt");
      await expect.element(page.getByRole("textbox")).toHaveFocus();
      expect(onEdit).toHaveBeenCalledExactlyOnceWith("first");
      expect(row.hasAttribute("data-edit-keyboard-focus")).toBe(input === "keyboard");
    },
  );

  it("cannot open or activate another row's menu while editing", async () => {
    const { container, trigger, onEdit } = drawQueue("second");
    await expect.element(page.elementLocator(trigger)).toBeDisabled();
    trigger.click();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(onEdit).not.toHaveBeenCalled();
    expect(container.querySelector(".chat-queue__item--editing")).toHaveAttribute(
      "data-chat-queue-item",
      "second",
    );
  });

  it("does not treat a double-click on the menu trigger as a row edit", async () => {
    const { container, trigger, onEdit } = drawQueue();
    await userEvent.dblClick(trigger);
    expect(onEdit).not.toHaveBeenCalled();
    expect(container.querySelector(".chat-queue__edit-input")).toBeNull();
  });
});

it("renders only the human prompt when completion receipts share the server queue", () => {
  const displayQueue = buildPendingInputQueueItems(
    [
      { role: "user", content: "Check the example" },
      subagentCompletionMessage({}, [
        { runId: "child-run", sessionKey: "agent:main:subagent:child" },
      ]),
    ].map((message, index) => ({
      id: `input-${index}`,
      runId: `run-${index}`,
      state: "queued" as const,
      queued: true,
      acceptedAt: index,
      message,
    })),
  );
  const { container } = drawQueue(null, { displayQueue });

  expect(
    Array.from(container.querySelectorAll(".chat-queue__text"), (row) => row.textContent),
  ).toEqual(["Check the example"]);
});

it.each([1, 2].flatMap((count) => [false, true].map((server) => ({ count, server }))))(
  "shows $count annotations (server=$server)",
  ({ count, server }) => {
    const attachments = Array.from({ length: count }, (_, id) => ({
      id: String(id),
      fileName: "selection-comment.txt",
      mimeType: "text/plain",
      selectionAnnotation: { text: "x", comment: "Note", sessionKey: "main", start: 0, end: 1 },
    }));
    const media = attachments.map(({ fileName }) => ({ fileName }));
    const message = { role: "user", content: " \n\t", __openclaw: { media } };
    const { container } = drawQueue(null, {
      queue: [{ id: "annotations", text: " \n\t", createdAt: 1, attachments }],
      displayQueue: server
        ? buildPendingInputQueueItems([
            { id: "input", runId: "run", state: "queued", queued: true, acceptedAt: 1, message },
          ])
        : undefined,
    });
    expect(container.querySelector(".chat-queue__text")?.textContent).toBe(
      count === 1 ? "1 annotation" : "2 annotations",
    );
    expect(container.querySelector(".chat-queue__state")?.textContent ?? null).toBe(
      server ? "Queued" : null,
    );
  },
);
