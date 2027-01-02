import { createSignal, type ComponentProps } from "solid-js";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { subagentCompletionMessage } from "../../../../src/shared/subagent-completion.js";
import type { HumanMention } from "../../lib/chat/chat-types.ts";
import { isApplePlatform } from "../../lib/keyboard-shortcut-contract.ts";
import { sessionsResult } from "../../lib/sessions/session-capability.test-support.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { flush } from "../../test-helpers/solid-settle.ts";
import {
  renderComposerFixture,
  renderComposerInto,
  resetComposerFixture,
} from "./chat-composer.test-support.ts";
import { createTestChatPane } from "./chat-pane.test-support.ts";
import { buildPendingInputQueueItems } from "./chat-pending-inputs.ts";
import { enqueueChatMessage, updateQueuedMessage } from "./chat-queue.ts";
import { renderChatQueueSolid as ChatQueue } from "./components/chat-composer-queue.tsx";
import "../../test-helpers/load-styles.ts";

const historyModifier = isApplePlatform() ? "Meta" : "Control";

function drawQueue(
  editingId: string | null = null,
  overrides: Partial<ComponentProps<typeof ChatQueue>> = {},
) {
  const [editing, setEditing] = createSignal(editingId);
  const onEdit = vi.fn((id: string) => setEditing(id));
  const onEditChange = vi.fn();
  const { container } = mountSolid(() => (
    <ChatQueue
      queue={[
        { id: "first", text: "First queued prompt", createdAt: 1, sendState: "waiting-idle" },
        { id: "second", text: "Second queued prompt", createdAt: 2, sendState: "waiting-idle" },
      ]}
      {...overrides}
      queuedEdit={{ editingId: editing(), onEdit, onEditChange, onCancel: () => setEditing(null) }}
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
  const last = { ...items[2]!, sendState: "sending" as const, sendRunId: "run" };
  const updated = { ...props, queue: [...items.slice(0, 2), last] };
  const announcement = container.querySelector(".agent-chat__run-status-announcement")!;
  renderComposerInto(container, updated);
  expect(announcement.textContent).toBe("Sending message");
  renderComposerInto(container, {
    ...updated,
    runStatus: { phase: "done", sessionKey: "main", runId: "run", occurredAt: 1 },
  });
  expect(announcement.textContent).toBe("Done");
  expect(document.activeElement).toBe(input);
  expect(input.selectionStart).toBe(2);
});

it("distinguishes stopped messages from later follow-ups as the queue changes", async () => {
  const first = {
    id: "first",
    text: "Earlier follow-up",
    createdAt: 1,
    sendState: "waiting-idle" as const,
  };
  const second = {
    id: "second",
    text: "New follow-up",
    createdAt: 2,
    sendState: "waiting-idle" as const,
  };
  const { container, props } = renderComposerFixture({
    queue: [first],
    pausedQueueIds: new Set([first.id]),
    onQueueResume: vi.fn(),
    onQueueClear: vi.fn(),
  });
  document.body.append(container);
  onTestFinished(() => resetComposerFixture());
  const earlier = page.elementLocator(container).getByText(first.text, { exact: true });
  const row = (id: string) => container.querySelector(`[data-chat-queue-item="${id}"]`);
  const state = (id: string) => row(id)?.querySelector(".chat-queue__state")?.textContent;
  await expect.element(earlier).toBeVisible();
  await expect.poll(() => state(first.id)).toBe("Paused");

  renderComposerInto(container, { ...props, queue: [first, second] });
  await expect.element(page.getByText("1 paused", { exact: true })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Resume paused", exact: true }))
    .toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Clear paused messages", exact: true }))
    .toHaveTextContent("Clear paused");
  expect(state(first.id)).toBe("Paused");
  expect(state(second.id)).toBe("Queued");

  renderComposerInto(container, { ...props, queue: [second] });
  await expect.element(earlier).not.toBeInTheDocument();
  expect(container.querySelector(".chat-queue__paused")).toBeNull();
  expect(state(second.id)).toBeUndefined();

  const attention = (["failed", "held"] as const).map((sendState, index) => ({
    id: sendState,
    text: `Follow-up needing attention ${index}`,
    createdAt: index + 3,
    sendState,
  }));
  const steer = { ...first, id: "steer", text: "Steered follow-up", queueMode: "steer" as const };
  const pausedProps = {
    ...props,
    queue: [second, ...attention, steer],
    pausedQueueIds: new Set([second.id, ...attention.map((item) => item.id), steer.id]),
  };
  renderComposerInto(container, pausedProps);
  await expect.poll(() => state(second.id)).toBe("Paused");
  expect(row("failed")?.querySelector(".chat-queue__badge")?.textContent).toBe("Failed");
  expect(row("held")?.querySelector(".chat-queue__badge")?.textContent).toBe("Needs review");
  expect(row("steer")?.querySelector(".chat-queue__badge")).toBeNull();
  for (const item of pausedProps.queue) {
    expect(state(item.id)).toBe("Paused");
  }

  renderComposerInto(container, { ...pausedProps, offline: true });
  await expect.poll(() => row(second.id)?.textContent).toContain("Waiting for reconnect");
  expect(state(second.id)).toBe("Paused");
});

it("keeps paused messages resumable until the session cannot accept them", async () => {
  const onQueueResume = vi.fn();
  const queue = [
    {
      id: "first",
      text: "Add the open questions.",
      createdAt: 1,
      sendState: "waiting-idle" as const,
    },
  ];
  const { container, props } = renderComposerFixture({
    queue,
    pausedQueueIds: new Set(["first"]),
    canAbort: true,
    onAbort: vi.fn(),
    submitDisabledReason: "session history read timed out",
    onQueueResume,
    onQueueSteer: vi.fn(),
  });
  document.body.append(container);
  onTestFinished(() => resetComposerFixture());
  const resume = page.getByRole("button", { name: "Resume", exact: true });
  await resume.click();
  expect(onQueueResume).toHaveBeenCalledOnce();
  const steer = page.getByRole("button", { name: "Steer queued message", exact: true });
  await expect.element(steer).toBeDisabled();
  steer.element().focus();
  await expect
    .element(page.getByRole("tooltip").getByText("session history read timed out"))
    .toBeVisible();

  renderComposerInto(container, { ...props, connected: false, offline: true });
  await expect.element(page.getByText("Waiting for reconnect", { exact: true })).toBeVisible();
  await resume.click();
  expect(onQueueResume).toHaveBeenCalledTimes(2);

  renderComposerInto(container, {
    ...props,
    canSend: false,
    disabledReason: "Sending is off for this session",
  });
  await expect.element(resume).toBeDisabled();
  await expect
    .poll(() => container.querySelector(".chat-queue__paused-reason")?.textContent)
    .toBe("Sending is off for this session");

  renderComposerInto(container, {
    ...props,
    canSend: false,
    providerPaused: true,
  });
  await expect.element(resume).toBeDisabled();
  await expect
    .element(page.getByText("Review the provider’s findings to resume", { exact: true }))
    .toBeVisible();
});

it("uses the current composer send shortcut when editing a paused queued message", async () => {
  const onEditSubmit = vi.fn();
  const onEditChange = vi.fn();
  const { container, props } = renderComposerFixture({
    sendShortcut: "modifier-enter",
    pausedQueueIds: new Set(["queued"]),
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
  expect(onEditChange).toHaveBeenLastCalledWith("Queued follow-up\nSecond line", []);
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

const alex = { profileId: "alex", start: 0, end: 5 };

it("pauses a failed message edit when a participant changes from Send to Suggest", async () => {
  const { pane, state } = createTestChatPane();
  const snapshot = pane.context.gateway.snapshot;
  snapshot.hello = {
    type: "hello-ok",
    protocol: 3,
    auth: { role: "operator", scopes: ["operator.write"] },
    features: { methods: ["chat.send", "session.suggestions.add", "session.suggestions.list"] },
  };
  const setAccess = (invitedAccess: "send" | "suggest") => {
    state.sessionsResult = sessionsResult([
      { key: state.sessionKey, kind: "direct", sharingRole: "member", invitedAccess },
    ]);
    return pane.render().layout!.primary.chat;
  };
  const item = enqueueChatMessage(state, "@Alex review this")!;
  updateQueuedMessage(state, item.id, (row) => ({
    ...row,
    sendState: "failed",
    sendAttempts: 0,
    sendSubmittedAtMs: 1,
    mentions: [alex],
  }));
  state.chatMessage = "A separate draft";
  const send = vi.spyOn(state, "handleSendChat");
  setAccess("send").failedMessageEdit!.onEdit(item.id, "transcript");
  const { container, props } = renderComposerFixture();
  document.body.append(container);
  onTestFinished(() => resetComposerFixture());
  const draw = (access: "send" | "suggest") => {
    const chat = setAccess(access);
    renderComposerInto(container, {
      ...props,
      queue: chat.queue,
      queuedEdit: chat.queuedEdit,
      draft: chat.draft,
      canSend: chat.canSend,
      suggestionComposer: chat.suggestionComposer,
      connected: chat.connected,
      disabledReason: chat.disabledReason,
    });
    flush();
    return chat;
  };
  draw("send");
  expect(state.chatQueuedEdit?.id).toBe(item.id);
  const editor = page.getByRole("textbox", { name: "Edit queued message" });
  const remove = page.getByRole("button", { name: "Remove mention" });
  const submit = page.elementLocator(
    container.querySelector<HTMLButtonElement>(".chat-queue__edit-submit")!,
  );
  const cancel = page.getByRole("button", { name: "Cancel editing and keep the queued message" });
  await expect.element(editor).toBeEnabled();
  await expect.element(remove).toBeEnabled();
  await expect.element(submit).toBeEnabled();
  expect(draw("suggest")).toMatchObject({ canSend: true, suggestionComposer: true });
  await expect.element(editor).toBeDisabled();
  await expect.element(editor).toHaveValue("@Alex review this");
  await expect.element(remove).toBeDisabled();
  await expect.element(submit).toBeDisabled();
  await expect.element(page.getByText("You can’t send messages in this session")).toBeVisible();
  await expect.element(cancel).toBeEnabled();
  await cancel.click();
  expect(state.chatQueuedEdit).toBeNull();
  expect(state.chatMessage).toBe("A separate draft");
  expect(send).not.toHaveBeenCalled();
});
const undo = () => userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);

async function editQueuedMention() {
  const [draft, setDraft] = createSignal({
    text: "@Alex please review this",
    mentions: [alex] as readonly HumanMention[],
  });
  const onEditChange = vi.fn((text: string, mentions: readonly HumanMention[] = []) =>
    setDraft({ text, mentions }),
  );
  const { container } = mountSolid(() => (
    <ChatQueue
      queue={[{ id: "queued", text: "@Alex please review this", createdAt: 1, mentions: [alex] }]}
      queuedEdit={{
        editingId: "queued",
        editingText: draft().text,
        editingMentions: draft().mentions,
        onEditChange,
        onCancel: vi.fn(),
      }}
      onQueueRemove={vi.fn()}
    />
  ));
  const editor = page.getByRole("textbox", { name: "Edit queued message", exact: true });
  await expect.element(editor).toHaveFocus();
  container.querySelector<HTMLTextAreaElement>(".chat-queue__edit-input")!.setSelectionRange(1, 5);
  return { editor, onEditChange };
}

it("brings back a queued mention when undo restores its deleted name", async () => {
  const { editor, onEditChange } = await editQueuedMention();
  await userEvent.keyboard("{Backspace}");
  await expect.element(editor).toHaveValue("@ please review this");
  expect(onEditChange).toHaveBeenLastCalledWith("@ please review this", []);

  await undo();
  await expect.element(editor).toHaveValue("@Alex please review this");
  expect(onEditChange).toHaveBeenLastCalledWith("@Alex please review this", [alex]);
  await expect.element(page.getByRole("button", { name: "Remove mention" })).toBeVisible();
});

it("restores the mention of the step being undone when the name was pasted back as text", async () => {
  const { editor, onEditChange } = await editQueuedMention();
  await userEvent.copy();
  await userEvent.keyboard("{Backspace}");
  await userEvent.paste();
  await expect.element(editor).toHaveValue("@Alex please review this");
  expect(onEditChange).toHaveBeenLastCalledWith("@Alex please review this", []);

  await undo();
  await expect.element(editor).toHaveValue("@ please review this");
  expect(onEditChange).toHaveBeenLastCalledWith("@ please review this", []);
  await undo();
  await expect.element(editor).toHaveValue("@Alex please review this");
  expect(onEditChange).toHaveBeenLastCalledWith("@Alex please review this", [alex]);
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

it("suppresses Steer for Gateway-queued server slash commands while keeping early dispatch for browser-held commands and literal slash prompts", () => {
  const displayQueue = [
    ...buildPendingInputQueueItems([
      {
        id: "server-cmd",
        runId: "cmd-run",
        state: "queued",
        queued: true,
        acceptedAt: 1,
        message: {
          role: "user",
          content: "/restart",
          __openclaw: { serverTextSlashCommand: true },
        },
      },
      {
        id: "literal-slash",
        runId: "literal-run",
        state: "queued",
        queued: true,
        acceptedAt: 2,
        message: {
          role: "user",
          content: "/literal-path",
          __openclaw: { suppressCommandInterpretation: true },
        },
      },
      {
        id: "marker-slash",
        runId: "marker-run",
        state: "queued",
        queued: true,
        acceptedAt: 3,
        message: {
          role: "user",
          content: "[message_id: example]\n/status",
        },
      },
    ]),
    {
      id: "browser-held-cmd",
      text: "/status",
      createdAt: 4,
      sendState: "waiting-idle" as const,
    },
  ];
  const { container } = drawQueue(null, {
    onQueueSteer: vi.fn(),
    queue: [],
    displayQueue,
  });
  const serverRow = container.querySelector('[data-chat-queue-item="pending-input:server-cmd"]');
  const literalRow = container.querySelector(
    '[data-chat-queue-item="pending-input:literal-slash"]',
  );
  const markerRow = container.querySelector('[data-chat-queue-item="pending-input:marker-slash"]');
  const browserHeldRow = container.querySelector('[data-chat-queue-item="browser-held-cmd"]');
  expect(serverRow?.querySelector(".chat-queue__state")?.textContent).toBe("Queued");
  expect(serverRow?.querySelector(".chat-queue__steer")).toBeNull();
  expect(literalRow?.querySelector(".chat-queue__state")?.textContent).toBe("Queued");
  expect(literalRow?.querySelector(".chat-queue__steer")).not.toBeNull();
  expect(markerRow?.querySelector(".chat-queue__text")?.textContent).toBe("/status");
  expect(markerRow?.querySelector(".chat-queue__steer")).not.toBeNull();
  expect(browserHeldRow?.querySelector(".chat-queue__steer")).not.toBeNull();
});
