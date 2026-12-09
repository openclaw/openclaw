/* @vitest-environment jsdom */

import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import * as chunkImports from "../../app/stale-chunk-reload.ts";
import { i18n, t } from "../../i18n/index.ts";
import type { HumanMention } from "../../lib/chat/chat-types.ts";
import { replaceSlashCommands, SLASH_COMMANDS } from "../../lib/chat/commands.ts";
import { createFrameQueue } from "../../test-helpers/animation-frame-queue.ts";
import { mountSolid } from "../../test-helpers/solid-render.tsx";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import {
  buildPendingInputQueueItems,
  buildPendingInputItems,
} from "./chat-pending-input-presentation.ts";
import {
  makeChatPageHost,
  input,
  sessionKey,
  sessionId,
} from "./chat-pending-inputs.test-support.ts";
import {
  applyChatPendingInputs,
  getChatPendingInputs,
  loadOwnCancelledInputs,
  mutateChatPendingInput,
  requestPendingInputPage,
} from "./chat-pending-inputs.ts";
import { renderChatQueueSolid } from "./components/chat-composer-queue.tsx";

type QueueProps = Parameters<typeof renderChatQueueSolid>[0];
const queues = new WeakMap<HTMLElement, (props: QueueProps) => void>();
const keydown = (key: string, extra: KeyboardEventInit = {}) =>
  new KeyboardEvent("keydown", { key, bubbles: true, ...extra });
const find = (root: ParentNode | null | undefined, part: string) =>
  root?.querySelector<HTMLElement>(`.chat-queue__${part}`);
const text = (root: ParentNode | null | undefined, part: string) =>
  find(root, part)?.textContent?.trim();
const all = <T extends Element = HTMLElement>(root: ParentNode, part: string) =>
  Array.from(root.querySelectorAll<T>(`.chat-queue__${part}`));
function drag(target: Element, type: string, properties: object) {
  target.dispatchEvent(
    Object.assign(new Event(type, { bubbles: true, cancelable: type === "drop" }), properties),
  );
}

afterEach(async () => {
  document.body.replaceChildren();
  await i18n.setLocale("en");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function pendingSteerFixture(requestHandlers: Record<string, unknown> = {}) {
  const queued = { ...input, state: "queued" as const, queued: true as const };
  const page = { items: [queued], total: 1, queuedCount: 1 };
  const host = makeChatPageHost({
    sessionKey,
    currentSessionId: sessionId,
    chatMessage: "Unsent draft",
    requestHandlers: { "chat.history": { sessionId, pendingInputs: page }, ...requestHandlers },
  });
  applyChatPendingInputs(host, page);
  return { queued, host, view: getChatPendingInputs(host)! };
}

describe("chat composer steering queue", () => {
  it("highlights selected people and known skills without promoting plain tokens", async () => {
    const originalCommands = [...SLASH_COMMANDS];
    onTestFinished(() => replaceSlashCommands(originalCommands));
    const source = "  @Alex check $review-pr, not `$review-pr`, $unknown, or @Alex  ";
    const mentions = [{ profileId: "alex", start: 2, end: 7 }];
    const container = renderQueue({ queue: [waiting("a", 1, { text: source, mentions })] });
    const preview = find(container, "text")!;
    expect(preview.title).toBe(source.trim());
    expect(all(preview, "mention").map((node) => node.textContent)).toEqual(["@Alex"]);
    expect(container.textContent).not.toContain("Notify or invite");
    expect(preview.textContent).toBe(source.trim());

    replaceSlashCommands([
      ...originalCommands,
      {
        key: "review-pr",
        name: "review-pr",
        description: "Review a pull request",
        source: "skill",
        skillDisplayName: "PR Review",
        skillReferenceable: true,
      },
    ]);
    await waitForSolid(() =>
      expect(preview.querySelectorAll(".chat-composer-skill")).toHaveLength(1),
    );
    expect(preview.textContent).toBe("@Alex check PR Review, not `$review-pr`, $unknown, or @Alex");
  });

  it("keeps inline mentions on the server-backed queue without editing controls", () => {
    const displayQueue = buildPendingInputQueueItems([
      {
        id: "server",
        acceptedAt: 1,
        state: "queued",
        queued: true,
        runId: "server-run",
        message: {
          role: "user",
          content: "  Ask @Alex about the plan",
          __openclaw: { humanMentions: [{ profileId: "alex", start: 6, end: 11 }] },
        },
      },
    ]);
    const container = renderQueue({
      queue: [],
      displayQueue,
      queuedEdit: queueEdit({ onEdit: vi.fn() }),
    });
    expect(text(container, "mention")).toBe("@Alex");
    expect(text(container, "text")).toBe("Ask @Alex about the plan");
    expect(find(container, "more")).toBeNull();
  });

  it("keeps held messages inline while failed local commands retain retry and discard", () => {
    const onQueueRetry = vi.fn();
    const onQueueRemove = vi.fn();
    const container = renderQueue({
      queue: [
        waiting("message", 1, { sendState: "held", sendAttempts: 1 }),
        waiting("reset", 2, {
          text: "/reset",
          localCommandName: "reset",
          sendState: "failed",
          sendError: "The command was rejected.",
          sendAttempts: 1,
        }),
      ],
      onQueueRetry,
      onQueueRemove,
    });

    const rows = all(container, "item");
    expect(rows).toHaveLength(1);
    expect(text(container, "global-state")).toBe(
      "Queue paused. Review or discard the earlier held message in the conversation.",
    );
    expect(rows[0]?.getAttribute("data-chat-queue-item")).toBe("reset");
    expect(text(rows[0], "badge")).toBe(t("common.failed"));
    find(rows[0], "retry")?.click();
    find(rows[0], "remove")?.click();
    expect(onQueueRetry).toHaveBeenCalledWith("reset");
    expect(onQueueRemove).toHaveBeenCalledWith("reset");
  });

  it("renders one actionable steer control without a duplicate state badge", () => {
    const onQueueSteer = vi.fn();
    const container = renderQueue({
      canAbort: true,
      queue: [waiting("steer-1", 1, { queueMode: "steer", sendState: "waiting-idle" })],
      onQueueSteer,
    });

    expect(find(container, "badge")).toBeNull();
    const steerButton = find(container, "steer");
    expect(steerButton?.textContent?.trim()).toBe(t("chat.queue.steer"));
    steerButton?.click();
    expect(onQueueSteer).toHaveBeenCalledWith("steer-1");
    expect(find(container, "state")).toBeNull();
    expect(find(container, "global-state")).toBeNull();
  });

  it("keeps the queue identifier on failed and held rows", () => {
    const container = renderQueue({
      queue: [
        waiting("failed", 1, { queueMode: "steer", sendState: "failed", sendError: "rejected" }),
        waiting("held", 2, { sendState: "held" }),
      ],
    });

    const rows = all(container, "item");
    expect(rows.map((row) => row.getAttribute("data-chat-queue-item"))).toEqual(["failed", "held"]);
    expect(rows[0]?.classList.contains("chat-queue__item--failed")).toBe(true);
    expect(text(rows[0], "error .chat-queue__badge")).toBe(t("common.failed"));
  });

  it.for(["handler", "result catalog"] as const)(
    "keeps a queued retry scoped while its %s loads",
    async (loading) => {
      const loaded = createDeferred();
      const release = createDeferred();
      onTestFinished(() => release.resolve());
      vi.spyOn(chunkImports, "retryControlUiImport").mockImplementation(async (load) => {
        const module = await load();
        if (
          module &&
          typeof module === "object" &&
          (loading === "handler"
            ? "steerQueuedChatMessage" in module
            : "registerChatCommandResultsEnglish" in module)
        ) {
          loaded.resolve();
          await release.promise;
        }
        return module;
      });
      const { queued, host, view } = pendingSteerFixture();
      const retry = host.steerQueuedChatMessage(`pending-input:${input.id}`);
      await loaded.promise;
      expect(host.request).not.toHaveBeenCalled();
      expect(view.queuedInputs).toEqual([queued]);
      expect(host.chatMessage).toBe("Unsent draft");
      host.sessionKey = "agent:main:other";
      release.resolve();
      await retry;
      expect(host.request).not.toHaveBeenCalled();
      expect(view.queuedInputs).toEqual([queued]);
      expect(host.chatMessage).toBe("Unsent draft");
    },
  );

  it.for([
    { loading: "handler", navigated: false },
    { loading: "handler", navigated: true },
    { loading: "result catalog", navigated: false },
    { loading: "result catalog", navigated: true },
  ] as const)(
    "keeps $loading failure scoped after navigation=$navigated",
    async ({ loading, navigated }) => {
      const loaded = createDeferred();
      const failure = createDeferred<never>();
      vi.spyOn(chunkImports, "retryControlUiImport").mockImplementation(async (load) => {
        const module = await load();
        if (
          module &&
          typeof module === "object" &&
          (loading === "handler"
            ? "steerQueuedChatMessage" in module
            : "registerChatCommandResultsEnglish" in module)
        ) {
          loaded.resolve();
          return failure.promise;
        }
        return module;
      });
      const { queued, host, view } = pendingSteerFixture();
      const retry = host.steerQueuedChatMessage(`pending-input:${input.id}`);
      await loaded.promise;
      if (navigated) {
        host.sessionKey = "agent:main:other";
        host.chatError = "Other conversation error";
      }
      failure.reject(
        new TypeError(
          "Failed to fetch dynamically imported module: https://example.test/assets/action.js",
        ),
      );
      await retry;
      if (navigated) {
        expect(host.chatError).toBe("Other conversation error");
        expect(view.error).toBeUndefined();
      } else {
        const error = loading === "handler" ? host.chatError : view.error;
        expect(error).toContain("still queued");
        expect(error).not.toMatch(/https?:|assets\/|module|TypeError/);
      }
      expect(view.queuedInputs).toEqual([queued]);
      expect(host.chatMessage).toBe("Unsent draft");
      expect(host.request).not.toHaveBeenCalled();
    },
  );

  it("does not label an execution failure as an action-load failure", async () => {
    const { host } = pendingSteerFixture();
    const runtime = await import("./chat-pending-inputs.runtime.ts");
    const action = vi
      .spyOn(runtime, "steerQueuedChatMessage")
      .mockRejectedValueOnce(new Error("Execution failed after admission"));
    await host.steerQueuedChatMessage(`pending-input:${input.id}`);
    expect(action).toHaveBeenCalledOnce();
    expect(host.chatError).toBe("Execution failed after admission");
  });

  it("steers the original server input and preserves its queue on refusal", async () => {
    const steer = vi.fn(async () => ({ status: "queued", reason: "incompatible" }));
    const { queued, host, view } = pendingSteerFixture({ "chat.steerNow": steer });
    const props = () => ({
      queue: [],
      canAbort: true,
      connected: true,
      displayQueue: buildPendingInputQueueItems(view.queuedInputs, view.cancelling),
      onQueueSteer: host.steerQueuedChatMessage,
    });
    const container = renderQueue(props());
    find(container, "steer")!.click();
    await waitForSolid(() => expect(steer).toHaveBeenCalledOnce());
    expect(steer).toHaveBeenCalledWith({
      sessionKey,
      agentId: "main",
      sessionId,
      runId: input.runId,
      retryQueued: true,
    });
    await waitForSolid(() => expect(host.chatError).toContain("It will stay queued."));
    renderQueue(props(), container);
    expect(view.queuedInputs).toEqual([queued]);
    expect(find(container, "steer")!.hasAttribute("disabled")).toBe(false);
    expect(host.chatMessage).toBe("Unsent draft");
    expect(host.request.mock.calls.some(([method]) => method === "chat.send")).toBe(false);
  });
});

function renderQueue(
  options: Omit<QueueProps, "onQueueRemove"> & Partial<Pick<QueueProps, "onQueueRemove">>,
  container = document.body.appendChild(document.createElement("div")),
) {
  const props: QueueProps = { onQueueRemove: vi.fn(), ...options };
  const update = queues.get(container);
  if (update) {
    update(props);
  } else {
    const view = mountSolid(renderChatQueueSolid, props, container);
    queues.set(container, (nextProps) => view.update(nextProps));
    onTestFinished(() => {
      queues.delete(container);
      view.dispose();
    });
  }
  return container;
}

function queueEdit(overrides: Partial<NonNullable<QueueProps["queuedEdit"]>>) {
  return { editingId: null, onCancel: vi.fn(), ...overrides };
}
function editFixture(editingText?: string) {
  const callbacks = { onEditChange: vi.fn(), onEditSubmit: vi.fn(), onCancel: vi.fn() };
  const props = {
    queue: [waiting("a", 1)],
    queuedEdit: queueEdit({ editingId: "a", editingText, ...callbacks }),
  };
  const container = renderQueue(props);
  return {
    props,
    container,
    editor: container.querySelector<HTMLTextAreaElement>(".chat-queue__edit-input")!,
    change: callbacks.onEditChange,
    submit: callbacks.onEditSubmit,
    cancel: callbacks.onCancel,
  };
}

const waiting = (
  id: string,
  createdAt: number,
  overrides: Partial<QueueProps["queue"][number]> = {},
) => ({ id, text: id, createdAt, sendState: "waiting-reconnect" as const, ...overrides });
const items = (
  ids: string,
  sendState: QueueProps["queue"][number]["sendState"] = "waiting-reconnect",
) => ids.split("").map((id, index) => waiting(id, index + 1, { sendState }));

describe("chat composer queue reordering", () => {
  it("caps long queues and records both scroll boundaries", () => {
    const container = renderQueue({ queue: items("abcd") });
    const scroll = find(container, "scroll")!;
    Object.defineProperties(scroll, {
      clientHeight: { configurable: true, value: 149 },
      scrollHeight: { configurable: true, value: 220 },
    });

    expect(scroll.dataset).toMatchObject({ scrollable: "true", atStart: "true", atEnd: "false" });
    scroll.scrollTop = 24;
    scroll.dispatchEvent(new Event("scroll"));
    expect(scroll.dataset).toMatchObject({ atStart: "false", atEnd: "false" });
    scroll.scrollTop = 71;
    scroll.dispatchEvent(new Event("scroll"));
    expect(scroll.dataset.atEnd).toBe("true");
  });

  it("auto-scrolls a long queue while a drag stays near its edge", () => {
    const { frames, request } = createFrameQueue();
    const requestFrame = vi.fn(request);
    const cancelFrame = vi.fn();
    vi.stubGlobal("requestAnimationFrame", requestFrame);
    vi.stubGlobal("cancelAnimationFrame", cancelFrame);
    const container = renderQueue({ queue: items("abcd"), onQueueMove: vi.fn() });
    // Settle text measurement before observing the drag's animation frames.
    frames.splice(0).forEach((frame) => frame(0));
    requestFrame.mockClear();
    const scroll = find(container, "scroll")!;
    vi.spyOn(scroll, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 100, 100));
    scroll.scrollTop = 10;
    drag(scroll, "dragover", {
      clientY: 99,
      dataTransfer: { types: ["application/x-openclaw-queued-message"] },
    });
    expect(requestFrame).toHaveBeenCalledOnce();
    frames.shift()?.(0);
    expect(scroll.scrollTop).toBeGreaterThan(10);

    drag(scroll, "dragleave", { relatedTarget: null });
    expect(cancelFrame).toHaveBeenCalled();
  });

  it.each([false, true])("ignores non-reorder gestures (editing=%s)", (editing) => {
    const onQueueMove = vi.fn();
    const container = renderQueue({
      queue: items(editing ? "abc" : "ab"),
      queuedEdit: editing ? queueEdit({ editingId: "b" }) : undefined,
      onQueueMove,
    });

    const rows = all(container, "item");
    const grips = rows.map((row) => find(row, "grip"));
    if (editing) {
      expect(grips.map((grip) => grip!.hasAttribute("disabled"))).toEqual([true, true, true]);
      expect(rows[1]?.classList.contains("chat-queue__item--editing")).toBe(true);
    }

    const event = keydown(editing ? "ArrowUp" : "Enter", { cancelable: true });
    grips[editing ? 1 : 0]!.dispatchEvent(event);

    expect(onQueueMove).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });

  it("renders the inline editor while keeping other rows actionable", () => {
    const onQueueRemove = vi.fn();
    const container = renderQueue({
      canAbort: true,
      queue: items("abc", "waiting-idle"),
      queuedEdit: queueEdit({ editingId: "b", onEdit: vi.fn() }),
      onQueueSteer: vi.fn(),
      onQueueMove: vi.fn(),
      onQueueRemove,
    });

    const rows = all(container, "item");
    const has = (part: string) => rows.map((row) => find(row, part) !== null);
    expect(has("overflow")).toEqual([true, false, true]);
    expect(has("action")).toEqual([true, false, true]);
    const disabled = (part: string) =>
      rows.map((row) => find(row, part)?.hasAttribute("disabled") ?? false);
    expect(disabled("more")).toEqual([true, false, true]);
    expect(disabled("remove")).toEqual([false, false, false]);
    for (const part of ["edit-input", "edit-submit", "edit-cancel"]) {
      expect(find(rows[1], part)).not.toBeNull();
    }

    find(rows[2], "remove")?.click();
    expect(onQueueRemove).toHaveBeenCalledWith("c");
  });

  it.each([false, true])("routes queue editing on mobile=%s", (mobile) => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(mobile ? "Android" : "Windows");
    const { props, container, editor, change, submit, cancel } = editFixture("a draft");
    expect(editor.value).toBe("a draft");
    editor.dispatchEvent(new FocusEvent("focus"));
    expect(editor.selectionStart).toBe(editor.value.length);
    editor.value = "updated draft";
    editor.dispatchEvent(new Event("input", { bubbles: true }));
    expect(change).toHaveBeenCalledWith("updated draft");
    const valueWrites = vi.spyOn(editor, "value", "set");
    const publishDraft = (editingText: string) =>
      renderQueue({ ...props, queuedEdit: { ...props.queuedEdit, editingText } }, container);
    publishDraft("updated draft");
    expect(find(container, "edit-input")).toBe(editor);
    expect(valueWrites).not.toHaveBeenCalled();
    publishDraft("recovered draft");
    expect(editor.value).toBe("recovered draft");
    expect(valueWrites).toHaveBeenCalledExactlyOnceWith("recovered draft");
    editor.dispatchEvent(keydown("Escape"));
    expect(cancel).toHaveBeenCalledOnce();
    editor.dispatchEvent(keydown("Enter", { shiftKey: true }));
    expect(submit).not.toHaveBeenCalled();
    const enter = keydown("Enter", { cancelable: true });
    editor.dispatchEvent(enter);
    expect(enter.defaultPrevented).toBe(!mobile);
    expect(submit).toHaveBeenCalledTimes(mobile ? 0 : 1);
    if (mobile) {
      container.querySelector<HTMLButtonElement>(".chat-queue__edit-submit")!.click();
      expect(submit).toHaveBeenCalledOnce();
    }
  });

  it("leaves queue editor shortcuts to IME confirmation until keyup", () => {
    const { editor, submit, cancel } = editFixture();
    const composingEnter = keydown("Enter", { cancelable: true, isComposing: true });
    const legacyImeEscape = keydown("Escape", { cancelable: true, keyCode: 229 });

    editor.dispatchEvent(composingEnter);
    editor.dispatchEvent(legacyImeEscape);
    const compositionEnd = new CompositionEvent("compositionend", { bubbles: true });
    editor.dispatchEvent(compositionEnd);
    const confirmingEnter = keydown("Enter", { keyCode: 13, cancelable: true });
    Object.defineProperty(confirmingEnter, "timeStamp", { value: compositionEnd.timeStamp - 1 });
    editor.dispatchEvent(confirmingEnter);

    expect(
      [composingEnter, legacyImeEscape, confirmingEnter].map((event) => event.defaultPrevented),
    ).toEqual([false, false, false]);
    expect(submit).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
    editor.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", bubbles: true }));
    editor.dispatchEvent(keydown("Enter"));
    expect(submit).toHaveBeenCalledOnce();
  });

  it("edits and explicitly removes queued recipients without reassigning identical labels", () => {
    let editingText = "@Alex @Alex";
    let editingMentions: readonly HumanMention[] = [
      { profileId: "first-alex", start: 0, end: 5 },
      { profileId: "second-alex", start: 6, end: 11 },
    ];
    const container = document.body.appendChild(document.createElement("div"));
    const draw = () =>
      renderQueue(
        {
          queue: [{ ...waiting("a", 1), text: "@Alex @Alex" }],
          queuedEdit: queueEdit({
            editingId: "a",
            editingText,
            editingMentions,
            onEditChange: (draft, mentions) => {
              editingText = draft;
              editingMentions = mentions ?? [];
              draw();
            },
          }),
        },
        container,
      );
    draw();
    const editor = container.querySelector<HTMLTextAreaElement>("textarea")!;
    editor.setSelectionRange(0, 6);
    editor.dispatchEvent(
      new InputEvent("beforeinput", { bubbles: true, inputType: "deleteContentBackward" }),
    );
    editor.value = "@Alex";
    editor.dispatchEvent(
      new InputEvent("input", { bubbles: true, inputType: "deleteContentBackward" }),
    );
    expect(editingMentions).toEqual([{ profileId: "second-alex", start: 0, end: 5 }]);
    expect(container.textContent).not.toContain("Notify or invite:");
    container.querySelector<HTMLButtonElement>('button[aria-label="Remove mention"]')!.click();
    expect(editingMentions).toEqual([]);
    expect(editor.value).toBe("@Alex");
    expect(container.textContent).not.toContain("Notify or invite:");
  });

  it("projects applying settings once and preserves the steer affordance", () => {
    const container = renderQueue({
      canAbort: true,
      queue: [
        waiting("a", 1, { queueMode: "steer", sendState: "waiting-model" }),
        waiting("b", 2, { sendState: "waiting-model" }),
      ],
      onQueueSteer: vi.fn(),
    });

    expect(all(container, "global-state")).toHaveLength(1);
    expect(text(container, "global-state")).toBe(t("chat.queue.states.applyingSettings"));
    expect(all(container, "state")).toHaveLength(0);
    const steerButtons = all<HTMLButtonElement>(container, "steer");
    expect(steerButtons).toHaveLength(2);
    expect(steerButtons.every((button) => button.disabled)).toBe(true);
    expect(all(container, "badge--steered")).toHaveLength(1);
  });

  it("reports the drop position of the row the message was dropped on", () => {
    const onQueueMove = vi.fn();
    const container = renderQueue({ queue: items("abc"), onQueueMove });
    const rows = all(container, "item");
    drag(rows[0]!, "drop", {
      dataTransfer: {
        types: ["application/x-openclaw-queued-message"],
        getData: () => "c",
        dropEffect: "none",
      },
    });

    expect(onQueueMove.mock.calls).toEqual([["c", "a"]]);
  });
});

it("keeps a revoked author’s queued text Not sent with copy and remove, without send permission", async () => {
  const revoked = { ...input, endCause: "revoked" as const };
  const originalText = "Original input, not its preview. ".repeat(500);
  const own = vi
    .fn()
    .mockResolvedValueOnce({ sessionId, pendingInputs: { items: [revoked], total: 1 } })
    .mockResolvedValueOnce({ text: originalText })
    .mockResolvedValueOnce({ pendingInputs: { items: [], total: 0 } });
  const host = makeChatPageHost({
    sessionKey,
    currentSessionId: null,
    agentsSelectedId: "main",
    requestHandlers: { "chat.pendingInputs.own": own },
  });
  await loadOwnCancelledInputs(host);
  const pending = () => getChatPendingInputs(host)!.page.items;
  const props = () => ({
    queue: [],
    displayQueue: buildPendingInputQueueItems(pending()),
    connected: true,
    canRemoveServerQueued: false,
    onQueueRemove: host.removeQueuedMessage,
    onQueueCopy: (id: string) =>
      void mutateChatPendingInput(host, {
        kind: "copy",
        inputId: id.slice("pending-input:".length),
      }),
  });
  const container = renderQueue(props());
  expect(container.textContent).toContain("Keep my accepted input");
  expect(container.textContent).toContain("Not sent");
  expect(buildPendingInputItems(pending())).toEqual([]);
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  container.querySelector<HTMLButtonElement>('[aria-label="Copy"]')!.click();
  await waitForSolid(() => expect(writeText).toHaveBeenCalledWith(originalText));
  const remove = container.querySelector<HTMLButtonElement>(".chat-queue__remove")!;
  expect(remove.disabled).toBe(false);
  remove.click();
  await waitForSolid(() => expect(pending()).toEqual([]));
  expect(own).toHaveBeenLastCalledWith(expect.objectContaining({ inputIds: [input.id] }));
  renderQueue(props(), container);
  expect(container.textContent).not.toContain("Keep my accepted input");
});

it("replaces paginated live custody after revocation and resumes normal reads after restored access", async () => {
  const queued = Array.from({ length: 21 }, (_, index) => ({
    ...input,
    id: `input-${index}`,
    state: "queued" as const,
    queued: true as const,
  }));
  const ownItems = queued.slice(1).map((item) =>
    Object.assign({}, item, {
      queued: undefined,
      state: "cancelled" as const,
      endCause: "revoked" as const,
    }),
  );
  const history = vi
    .fn()
    .mockResolvedValue({ sessionId, pendingInputs: { items: [input], total: 1 } });
  const host = makeChatPageHost({
    sessionKey,
    currentSessionId: sessionId,
    agentsSelectedId: "main",
    requestHandlers: {
      "chat.pendingInputs.own": {
        sessionId,
        pendingInputs: { items: ownItems, total: 21, nextBefore: 2 },
      },
      "chat.history": history,
    },
  });
  applyChatPendingInputs(host, { items: queued, total: 21, queuedCount: 21 });
  await loadOwnCancelledInputs(host);
  expect(getChatPendingInputs(host)?.queuedInputs).toEqual([]);
  expect(buildPendingInputQueueItems(getChatPendingInputs(host)!.page.items)).toHaveLength(20);
  expect(getChatPendingInputs(host)?.ownOnly).toBe(true);
  applyChatPendingInputs(host, { items: [input], total: 2, nextBefore: 1 });
  expect(getChatPendingInputs(host)?.ownOnly).toBeUndefined();
  await requestPendingInputPage(host, 1, "navigation");
  expect(history).toHaveBeenCalledOnce();
});
