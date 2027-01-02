/* @vitest-environment jsdom */

import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { t } from "../../i18n/index.ts";
import {
  createGatewayRequestMock,
  createTestGatewayClient,
} from "../../test-helpers/gateway-client.ts";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import { requestChatAbort } from "./chat-abort-request.ts";
import {
  findComposerButton as button,
  findPrimaryButton as primaryButton,
  renderComposerFixture,
  resetComposerFixture,
  renderComposerInto,
} from "./chat-composer.test-support.ts";
import { createAttachmentDraft } from "./components/chat-attachment-preparation.test-support.ts";
import { appendChatAttachmentFiles } from "./components/chat-attachments.ts";
import { getChatComposerState } from "./components/chat-composer-state.ts";
import type { ChatComposerProps } from "./components/chat-composer-types.ts";
import { placeComposerDictation } from "./composer-dictation-session.ts";

afterEach(() => resetComposerFixture());

function renderComposer(overrides: Partial<ChatComposerProps>) {
  const view = renderComposerFixture(overrides);
  return { ...view, onSend: view.props.onSend, onDraftChange: view.props.onDraftChange };
}

type QueuedMessage = NonNullable<ChatComposerProps["queue"]>[number];
function queued(id: string, overrides: Partial<QueuedMessage> = {}): QueuedMessage {
  return { id, text: id, createdAt: 1, ...overrides };
}

function textarea(container: Element) {
  return container.querySelector<HTMLTextAreaElement>("textarea")!;
}

function query(container: Element, selector: string) {
  return container.querySelector<HTMLButtonElement>(selector);
}

function activeRun(overrides: Partial<ChatComposerProps> = {}): Partial<ChatComposerProps> {
  return { canAbort: true, onAbort: vi.fn(), ...overrides };
}

function renderRunShortcut(
  draft: string,
  followUpMode: ChatComposerProps["followUpMode"],
  overrides: Partial<ChatComposerProps> = {},
) {
  return renderComposer(activeRun({ draft, followUpMode, sendShortcut: "enter", ...overrides }));
}

function pressComposerKey(container: Element, key: string, modifiers: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", {
    bubbles: true,
    cancelable: true,
    key,
    ...modifiers,
  });
  textarea(container).dispatchEvent(event);
  return event;
}

function pressComposerEnter(container: Element, modifiers: KeyboardEventInit = {}) {
  return pressComposerKey(container, "Enter", modifiers);
}

async function renderQueue(queue: QueuedMessage[], overrides: Partial<ChatComposerProps> = {}) {
  const view = renderComposer({ queue, ...overrides });
  await waitForSolid(() => expect(query(view.container, ".chat-queue__item")).not.toBeNull());
  return (part: string) => query(view.container, `.chat-queue__${part}`);
}

describe("renderChatComposer controls", () => {
  it.each(["Win32", "Linux x86_64", "MacIntel"])(
    "uses compact non-Mac alternate-send hints on %s",
    (platform) => {
      vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
      const { container } = renderRunShortcut("Follow up", "steer");
      const hints = Array.from(container.querySelectorAll("kbd"), (key) => key.textContent);
      expect(hints).toContain(platform === "MacIntel" ? "⌘/Ctrl+Enter" : "CtrlEnter");
    },
  );

  it.each([
    { name: "without send permission", draft: "local draft", canCompose: true, canSend: false },
    { name: "offline text", draft: "queue this", connected: false, allowed: true },
    { name: "offline Stop", draft: "/stop", connected: false, allowed: true },
    { name: "normalized offline Stop", draft: " /STOP ", connected: false, allowed: true },
    { name: "offline status", draft: "/status", connected: false },
    { name: "offline approval", draft: "/approve", connected: false },
    { name: "offline Stop arguments", draft: "/stop later", connected: false },
    {
      name: "after history failed",
      draft: "/compact",
      submitDisabledReason: "History failed. Retry to load the conversation.",
      submitPending: false,
    },
  ])("gates submission $name", ({ name: _name, allowed = false, ...overrides }) => {
    const { container, onSend } = renderComposer(overrides);
    const send = primaryButton(container);
    expect(send.disabled).toBe(!allowed);
    if (overrides.submitDisabledReason) {
      expect(send.getAttribute("aria-label")).toBe(overrides.submitDisabledReason);
      expect(send.getAttribute("aria-busy")).toBe("false");
      expect(send.querySelector(".btn__spinner")).toBeNull();
    } else {
      expect(textarea(container).disabled).toBe(false);
    }
    send.click();
    expect(pressComposerEnter(container).defaultPrevented).toBe(allowed);
    expect(onSend).toHaveBeenCalledTimes(allowed ? 2 : 0);
    expect(textarea(container).value).toBe(overrides.draft);
  });

  it.each([
    ["plain Enter", {}, undefined, {}, undefined],
    ["a draft edit", {}, undefined, { draft: "Second thought" }, null],
    ["Ctrl+Enter with Queue", { ctrlKey: true }, "queue", {}, "steer"],
    ["Cmd+Enter with Steer", { metaKey: true }, "steer", {}, "queue"],
    ["a changed default", { ctrlKey: true }, "queue", { followUpMode: "steer" }, "steer"],
    ["an edited follow-up", { ctrlKey: true }, "queue", { draft: "Edited" }, null],
    ["a replacement run", { ctrlKey: true }, "steer", { runId: "next-run" }, null],
    ["a different conversation", { ctrlKey: true }, "queue", { sessionKey: "other" }, null],
    ["a different agent", { metaKey: true }, "steer", { currentAgentId: "other" }, null],
    ["a reset session", { metaKey: true }, "queue", { currentSessionId: "new-session" }, null],
    ["steering no longer available", { metaKey: true }, "queue", { canSteerNow: false }, null],
  ] as const)(
    "handles a pending submission after %s",
    async (_name, modifiers, followUpMode, change, expected) => {
      const { container, props, onSend } = renderComposer({
        ...(followUpMode
          ? activeRun({ followUpMode, runId: "active-run", currentSessionId: "original" })
          : {}),
        sendShortcut: "enter",
        draft: "Ship it",
        canCompose: true,
        canSend: false,
        submitPending: true,
        submitDisabledReason: "Loading conversation…",
      });
      const queuedInput = () => query(container, ".agent-chat__input--submit-queued");
      expect(pressComposerEnter(container, modifiers).defaultPrevented).toBe(true);
      await waitForSolid(() => expect(queuedInput()).not.toBeNull());
      expect(onSend).not.toHaveBeenCalled();
      expect(textarea(container).value).toBe("Ship it");

      const updated = { ...props, ...change };
      if (Object.keys(change).length > 0) {
        renderComposerInto(container, updated);
      }
      const ready = {
        ...updated,
        canSend: true,
        submitPending: false,
        submitDisabledReason: null,
      };
      renderComposerInto(container, ready);
      renderComposerInto(container, { ...ready, waitingApproval: true });
      await waitForSolid(() => expect(queuedInput()).toBeNull());
      if (expected === null) {
        expect(onSend).not.toHaveBeenCalled();
        expect(textarea(container).value).toBe(updated.draft);
      } else {
        expect(onSend).toHaveBeenCalledExactlyOnceWith(expected, undefined);
      }
    },
  );

  it.each([
    ["queue", "steer"],
    ["steer", "queue"],
  ] as const)(
    "holds the opposite of %s once while the turn is open without a run to stop",
    async (followUpMode, alternateMode) => {
      const { container, props, onSend } = renderComposer({
        draft: "Next task",
        currentSessionId: "original",
        followUpMode,
        sendShortcut: "enter",
        onQueueSteer: vi.fn(),
        canCompose: true,
        canSend: false,
        submitPending: true,
      });
      expect(query(container, ".chat-send-btn--stop")).toBeNull();
      pressComposerEnter(container, { ctrlKey: true });
      pressComposerEnter(container, { ctrlKey: true, repeat: true });
      flush();
      expect(onSend).not.toHaveBeenCalled();
      renderComposerInto(container, { ...props, canSend: true, submitPending: false });
      await waitForSolid(() =>
        expect(onSend).toHaveBeenCalledExactlyOnceWith(alternateMode, undefined),
      );
    },
  );

  it.each([
    ["the same session", "first", "first", "first", true],
    ["a reset", "first", "next", "next", false],
    ["a newer roster row", "first", "first", "next", false],
    ["an initially unknown target", undefined, "next", "next", false],
    ["no confirmed ID", undefined, undefined, undefined, false],
  ] as const)(
    "revalidates a roster-first shortcut after history reports %s",
    async (_name, initialId, historyId, rosterId, shouldSend) => {
      const selectedSession = {
        key: "main",
        kind: "direct" as const,
        sessionId: initialId,
        lastRunId: "run",
        updatedAt: 1,
      };
      const { container, props, onSend } = renderRunShortcut("Check the return trip", "queue", {
        selectedSession,
        canCompose: true,
        canSend: false,
        submitPending: true,
      });
      pressComposerEnter(container, { ctrlKey: true });
      const marker = () => query(container, ".agent-chat__input--submit-queued");
      await waitForSolid(() => expect(marker()).not.toBeNull());
      const admitted = { ...props, canSend: true };
      renderComposerInto(container, admitted);
      await Promise.resolve();
      flush();
      expect(onSend).not.toHaveBeenCalled();
      renderComposerInto(container, {
        ...admitted,
        selectedSession: { ...selectedSession, sessionId: rosterId },
        currentSessionId: historyId,
        runId: "run",
        submitPending: false,
      });
      await waitForSolid(() => expect(marker()).toBeNull());
      if (shouldSend) {
        expect(onSend).toHaveBeenCalledExactlyOnceWith("steer", undefined);
      } else {
        expect(onSend).not.toHaveBeenCalled();
        expect(textarea(container).value).toBe("Check the return trip");
      }
    },
  );

  async function holdShortcutForFirstRun(overrides: Partial<ChatComposerProps> = {}) {
    const selectedSession = {
      key: "main",
      kind: "direct" as const,
      sessionId: "session",
      updatedAt: 1,
      activeRunIds: ["first"],
    };
    const { container, props, onSend } = renderRunShortcut("Keep the same destination", "queue", {
      selectedSession,
      canCompose: true,
      canSend: false,
      submitPending: true,
      ...overrides,
    });
    pressComposerEnter(container, { metaKey: true });
    const marker = () => query(container, ".agent-chat__input--submit-queued");
    await waitForSolid(() => expect(marker()).not.toBeNull());
    expect(onSend).not.toHaveBeenCalled();
    const expectHandoff = async (next: Partial<ChatComposerProps>, send: boolean) => {
      renderComposerInto(container, {
        ...props,
        ...next,
        currentSessionId: selectedSession.sessionId,
        canSend: true,
        submitPending: false,
      });
      await waitForSolid(() => expect(marker()).toBeNull());
      if (send) {
        expect(onSend).toHaveBeenCalledExactlyOnceWith("steer", undefined);
      } else {
        expect(onSend).not.toHaveBeenCalled();
        expect(textarea(container).value).toBe("Keep the same destination");
      }
    };
    return { container, props, selectedSession, marker, onSend, expectHandoff };
  }

  const originalFile = { id: "file", fileName: "notes.txt", mimeType: "text/plain" };
  const otherFile = { ...originalFile, id: "other" };
  it.each([
    { change: "removing the file", files: [], send: false },
    { change: "adding a file", files: [originalFile, otherFile], send: false },
    { change: "replacing the file", files: [otherFile], send: false },
    { change: "rerendering the same file", files: [{ ...originalFile }], send: true },
  ])("rechecks a held shortcut after $change without editing text", async ({ files, send }) => {
    let attachments = [originalFile];
    const { expectHandoff } = await holdShortcutForFirstRun({
      attachments,
      getAttachments: () => attachments,
    });
    attachments = files;
    await expectHandoff({}, send);
  });

  const reply = { messageId: "message", sourceMessageId: "entry", text: "Earlier question" };
  it.each([
    { change: "dismissed", next: null, send: false },
    { change: "switched", next: { ...reply, sourceMessageId: "another" }, send: false },
    { change: "redrawn", next: { ...reply }, send: true },
  ])("rechecks a $change reply before a held shortcut sends", async ({ next, send }) => {
    let target: typeof reply | null = reply;
    const { expectHandoff } = await holdShortcutForFirstRun({
      replyTarget: reply,
      getReplyTarget: () => target,
    });
    target = next;
    await expectHandoff({}, send);
  });

  it.each([
    { outcome: "ready first", send: true },
    { outcome: "route first", send: true },
    { outcome: "attachment only", send: true },
    { outcome: "same names, reverse completion", send: true },
    { outcome: "cancelled", send: false },
    { outcome: "failed", send: false },
    { outcome: "replaced with the same name", send: false },
  ])("revalidates a shortcut held during file preparation: $outcome", async ({ outcome, send }) => {
    const readers: FileReader[] = [];
    vi.spyOn(FileReader.prototype, "readAsDataURL").mockImplementation(function (this: FileReader) {
      readers.push(this);
    });
    const finish = (index: number) => {
      const reader = readers[index]!;
      Object.defineProperty(reader, "result", { value: "data:text/plain;base64,YQ==" });
      reader.dispatchEvent(new Event("load"));
    };
    const upload = createAttachmentDraft({
      maxBytes: 1024,
      maxImageBytes: 1024,
      maxBatchBytes: 2048,
    });
    onTestFinished(upload.dispose);
    const pick = () =>
      appendChatAttachmentFiles(
        [new File(["a"], "same.txt", { type: "text/plain" })],
        upload.props,
      );
    pick();
    const pair = outcome === "same names, reverse completion";
    if (pair) {
      pick();
    }
    const { container, props, selectedSession, marker, onSend, expectHandoff } =
      await holdShortcutForFirstRun({
        ...upload.props,
        ...(outcome === "attachment only" ? { draft: "" } : {}),
        getPendingAttachmentReads: () => upload.reads.pendingReads,
      });
    if (outcome === "route first" || pair) {
      renderComposerInto(container, {
        ...props,
        currentSessionId: selectedSession.sessionId,
        canSend: true,
        submitPending: false,
      });
      if (pair) {
        finish(1);
      }
      await Promise.resolve();
      flush();
      expect(marker()).not.toBeNull();
      expect(onSend).not.toHaveBeenCalled();
    }
    if (outcome === "failed") {
      readers[0]!.dispatchEvent(new Event("error"));
    } else if (outcome === "cancelled" || outcome === "replaced with the same name") {
      upload.reads.remove(upload.reads.project([])[0]!);
      if (outcome === "replaced with the same name") {
        pick();
        finish(1);
      }
    } else {
      finish(0);
    }
    expect(upload.reads.pendingReads).toBe(0);
    await expectHandoff({ attachmentReadRevision: upload.reads.revision }, send);
  });

  it.each([
    ["roster", "first", true],
    ["projection", "first", true],
    ["reconnecting outbox", "first", true],
    ["roster", undefined, false],
    ["roster", "next", false],
  ] as const)(
    "rechecks a second listed run after %s arrives first (projected: %s)",
    async (order, runId, send) => {
      const { container, props, selectedSession, marker, onSend, expectHandoff } =
        await holdShortcutForFirstRun();
      const both = { ...selectedSession, activeRunIds: ["first", "next"] };
      const firstUpdate = order === "projection" ? { runId: "first" } : { selectedSession: both };
      renderComposerInto(container, {
        ...props,
        ...firstUpdate,
        ...(order === "reconnecting outbox" ? { runId: "next", runIdFromOutbox: true } : {}),
      });
      await Promise.resolve();
      flush();
      expect(marker()).not.toBeNull();
      const pending = { ...props, selectedSession: both, runId };
      renderComposerInto(container, pending);
      await Promise.resolve();
      flush();
      expect(onSend).not.toHaveBeenCalled();
      await expectHandoff(pending, send);
    },
  );

  it.each([
    ["history confirms the run", ["first"], { runId: "first" }, true],
    ["only the roster identifies the same run", ["first"], {}, true],
    ["the roster lists another run", ["next"], {}, false],
    ["the projection lags behind the roster", ["next"], { runId: "first" }, false],
    ["the roster becomes ambiguous", ["first", "next"], {}, false],
    [
      "only the outbox projects the run",
      ["first", "next"],
      { runId: "first", runIdFromOutbox: true },
      false,
    ],
  ] as const)("rechecks a held shortcut when %s", async (_name, activeRunIds, projection, send) => {
    const { selectedSession, expectHandoff } = await holdShortcutForFirstRun();
    await expectHandoff(
      { ...projection, selectedSession: { ...selectedSession, activeRunIds: [...activeRunIds] } },
      send,
    );
  });

  it("does not revive an earlier shortcut when an edit restores the same text", async () => {
    const { container, props, onSend } = renderRunShortcut("Original", "queue", {
      currentSessionId: "original",
      runId: "active-run",
      canCompose: true,
      canSend: false,
      submitPending: true,
    });
    const input = textarea(container);
    pressComposerEnter(container, { ctrlKey: true });
    const marker = () => query(container, ".agent-chat__input--submit-queued");
    await waitForSolid(() => expect(marker()).not.toBeNull());
    for (const text of ["Correction", "Original"]) {
      input.dispatchEvent(new InputEvent("beforeinput", { bubbles: true }));
      input.value = text;
      input.dispatchEvent(new InputEvent("input", { bubbles: true }));
      flush();
    }
    renderComposerInto(container, { ...props, canSend: true, submitPending: false });
    await waitForSolid(() => expect(marker()).toBeNull());
    expect(input.value).toBe("Original");
    expect(onSend).not.toHaveBeenCalled();
    const next = pressComposerEnter(container);
    expect(onSend).toHaveBeenCalledExactlyOnceWith(undefined, next);
  });

  function clickStop(container: Element, position: "primary" | "secondary") {
    const stop = button(container, t("chat.runControls.stop"));
    expect(stop === primaryButton(container)).toBe(position === "primary");
    expect(stop.disabled).toBe(false);
    expect(container.querySelectorAll(".chat-desktop-primary-action")).toHaveLength(1);
    expect(container.querySelectorAll(".chat-send-btn--stop")).toHaveLength(1);
    stop.click();
  }

  it.each([
    { draft: "", sending: false },
    { draft: "", sending: true },
    { draft: "Keep this draft", sending: false },
  ])("keeps Stop separate while a photo loads ($draft, $sending)", async ({ draft, sending }) => {
    await import("./components/chat-attachment-preview-strip.tsx");
    vi.spyOn(FileReader.prototype, "readAsDataURL").mockImplementation(() => {});
    const limits = { maxBytes: 1024, maxImageBytes: 1024, maxBatchBytes: 1024 };
    const photo = createAttachmentDraft(limits);
    onTestFinished(photo.dispose);
    const file = new File(["image"], "photo.png", { type: "image/png" });
    appendChatAttachmentFiles([file], photo.props);
    const onAbort = vi.fn();
    const onTypingChange = vi.fn();
    const { container, props, onSend, onDraftChange } = renderComposer({
      ...photo.props,
      canAbort: true,
      draft,
      sending,
      onAbort,
      onTypingChange,
      getPendingAttachmentReads: () => photo.reads.pendingReads,
    });
    const tile = () => container.querySelector('[data-state="reading"]');
    await waitForSolid(() => expect(tile()).not.toBeNull());
    expect(photo.attachments()).toHaveLength(0);
    const send = primaryButton(container);
    send.click();
    expect(onAbort).not.toHaveBeenCalled();
    expect(send).toBe(query(container, ".chat-send-btn--send"));
    expect(send.disabled).toBe(true);
    expect(send.getAttribute("aria-busy")).toBe("true");
    clickStop(container, "secondary");
    expect(onAbort).toHaveBeenCalledOnce();
    for (const callback of [onSend, onDraftChange, onTypingChange]) {
      expect(callback).not.toHaveBeenCalled();
    }
    expect(textarea(container).value).toBe(draft);
    expect(photo.reads.pendingReads).toBe(1);
    expect(tile()).not.toBeNull();
    button(container, "Remove photo.png").click();
    expect(photo.reads.pendingReads).toBe(0);
    renderComposerInto(container, { ...props, draft: "" });
    expect(tile()).toBeNull();
    clickStop(container, "primary");
    expect(onAbort).toHaveBeenCalledTimes(2);
    expect(onSend).not.toHaveBeenCalled();
    expect(onDraftChange).not.toHaveBeenCalled();
    expect(onTypingChange).not.toHaveBeenCalled();
    expect(textarea(container).value).toBe("");
  });

  function renderDictatingComposer({
    submitDisabledReason,
    finalizing = false,
  }: {
    submitDisabledReason?: string;
    finalizing?: boolean;
  }) {
    let draft = "Typed beginning";
    const onSend = vi.fn();
    const { container, props } = renderComposer({
      draft,
      getDraft: () => draft,
      onDraftChange: (value) => {
        draft = value;
      },
      onSend: (_mode, action) => onSend(draft, action),
      onToggleRealtimeTalk: vi.fn(),
      submitDisabledReason,
    });
    const dictation = getChatComposerState(props.paneId).dictation;
    if (!dictation) {
      throw new Error("expected the composer dictation controller");
    }
    const active = vi.spyOn(dictation, "active", "get").mockReturnValue(true);
    const locked = vi.spyOn(dictation, "locksComposer", "get").mockReturnValue(true);
    vi.spyOn(dictation, "finalizing", "get").mockReturnValue(finalizing);
    const finishForSend = vi.spyOn(dictation, "finishForSend").mockResolvedValue(true);
    vi.spyOn(dictation, "placeTranscript").mockImplementation(placeComposerDictation);
    const update = vi.spyOn(dictation, "update");
    renderComposerInto(container, props);
    const commit = update.mock.lastCall?.[0].onCommit;
    if (!commit) {
      throw new Error("expected the composer transcript callback");
    }
    return { container, active, locked, finishForSend, onSend, commit };
  }

  it("finishes locked dictation before submitting the complete draft with history held", async () => {
    const { container, active, locked, finishForSend, onSend, commit } = renderDictatingComposer({
      submitDisabledReason: "Loading conversation…",
    });
    const finalTranscript = createDeferred<string>();
    finishForSend.mockImplementation(async () => {
      const transcript = await finalTranscript.promise;
      active.mockReturnValue(false);
      locked.mockReturnValue(false);
      await commit(transcript);
      return true;
    });
    const input = textarea(container);
    input.setSelectionRange(input.value.length, input.value.length);
    pressComposerEnter(container);
    expect(onSend).not.toHaveBeenCalled();

    const send = primaryButton(container);
    expect(send.getAttribute("aria-label")).toBe("Send");
    expect(send.disabled).toBe(false);
    const action = new MouseEvent("click", { bubbles: true, cancelable: true });
    send.dispatchEvent(action);

    expect(finishForSend).toHaveBeenCalledOnce();
    expect(onSend).not.toHaveBeenCalled();
    finalTranscript.resolve("dictated ending");
    await vi.waitFor(() =>
      expect(onSend).toHaveBeenCalledExactlyOnceWith("Typed beginning dictated ending", action),
    );
  });

  it("keeps Stop and Send mounted but aria-disabled while dictation finalizes", () => {
    const { container } = renderDictatingComposer({ finalizing: true });

    for (const kind of ["dictating", "dictation-commit"]) {
      const action = query(container, `.chat-send-btn--${kind}`);
      expect(action?.disabled).toBe(false);
      expect(action?.getAttribute("aria-disabled")).toBe("true");
    }
  });

  async function renderTalkComposer(overrides: Partial<ChatComposerProps> = {}) {
    const request = vi.fn().mockResolvedValue({
      realtime: { ready: true, providers: [] },
      transcription: { ready: true, providers: [] },
    });
    const onToggleRealtimeTalk = vi.fn();
    const view = renderComposer({
      gatewayClient: createTestGatewayClient(request),
      onToggleRealtimeTalk,
      ...overrides,
    });
    await vi.waitFor(() =>
      expect(request).toHaveBeenCalledWith("talk.catalog", { sessionKey: "main" }),
    );
    return { ...view, onToggleRealtimeTalk };
  }

  it("toggles Talk separately from dictation without submitting a message", async () => {
    const { container, props, onToggleRealtimeTalk } = await renderTalkComposer();
    const talk = await vi.waitFor(() =>
      button(container, t("chat.composer.realtimeTalkCapability")),
    );
    talk.click();
    expect(onToggleRealtimeTalk).toHaveBeenCalledTimes(1);
    expect(props.onSend).not.toHaveBeenCalled();
    props.realtimeTalkActive = true;
    renderComposerInto(container, props);
    expect(button(container, t("chat.composer.dictationCapability")).disabled).toBe(true);
    button(container, t("chat.composer.stopVoiceInput")).click();
    expect(onToggleRealtimeTalk).toHaveBeenCalledTimes(2);
  });

  it("keeps Stop primary instead of showing the idle Talk button during a run", async () => {
    const { container } = await renderTalkComposer(activeRun());
    expect(primaryButton(container)).toBe(query(container, ".chat-send-btn--stop"));
    expect(query(container, ".chat-send-btn--talk-idle")).toBeNull();
  });

  function clickWith(target: HTMLButtonElement, detail: number) {
    target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail }));
  }

  async function sendThenShowStop(sendDetail: number) {
    const onAbort = vi.fn();
    const view = renderComposer({ draft: "Which folder is the biggest?" });
    const send = primaryButton(view.container);
    expect(send.classList.contains("chat-send-btn--send")).toBe(true);
    clickWith(send, sendDetail);
    expect(view.onSend).toHaveBeenCalledOnce();

    Object.assign(view.props, activeRun({ onAbort }), { draft: "" });
    renderComposerInto(view.container, view.props);
    const stop = await vi.waitFor(() => {
      const found = query(view.container, ".chat-send-btn--stop");
      expect(found).not.toBeNull();
      return found!;
    });
    return { onAbort, stop };
  }

  it("does not cancel the message when Send is double-clicked with the pointer", async () => {
    let now = 10_000;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    try {
      const { onAbort, stop } = await sendThenShowStop(1);
      now += 300;
      clickWith(stop, 2);
      expect(onAbort).not.toHaveBeenCalled();

      now += 450;
      clickWith(stop, 1);
      expect(onAbort).toHaveBeenCalledOnce();
    } finally {
      clock.mockRestore();
    }
  });

  it("still stops right away when Stop is activated from the keyboard after a pointer Send", async () => {
    const { onAbort, stop } = await sendThenShowStop(1);
    clickWith(stop, 0);
    expect(onAbort).toHaveBeenCalledOnce();
  });

  it("still stops right away when Send was activated from the keyboard", async () => {
    const { onAbort, stop } = await sendThenShowStop(0);
    clickWith(stop, 1);
    expect(onAbort).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    "sends new text while the previous message is still being delivered (replying=%s)",
    (canAbort) => {
      const view = renderComposer({ sending: true, canAbort, draft: "Next message" });
      primaryButton(view.container).click();
      expect(view.onSend).toHaveBeenCalledOnce();
    },
  );

  describe.each([
    { name: "text", draft: "Next message", attachments: [] },
    {
      name: "a photo",
      draft: "",
      attachments: [{ id: "photo", fileName: "photo.png", mimeType: "image/png" }],
    },
  ])("with $name during a run", ({ draft, attachments }) => {
    function renderFollowUp(overrides: Partial<ChatComposerProps>) {
      const request = createGatewayRequestMock();
      const client = createTestGatewayClient(request);
      const onAbort = vi.fn(() => {
        void requestChatAbort(client, { sessionKey: "main", runId: "run-1" });
      });
      const onAttachmentsChange = vi.fn();
      const { container, props, onSend } = renderComposer(
        activeRun({ draft, attachments, onAbort, onAttachmentsChange, ...overrides }),
      );
      function expectBlockedSend(reason: string) {
        const send = primaryButton(container);
        send.click();
        expect(onAbort).not.toHaveBeenCalled();
        expect(onSend).not.toHaveBeenCalled();
        expect(request).not.toHaveBeenCalled();
        expect(send).toBe(query(container, ".chat-send-btn--send"));
        expect(send.disabled).toBe(true);
        expect(send.getAttribute("aria-label")).toBe(reason);
        clickStop(container, "secondary");
        expect(onAbort).toHaveBeenCalledOnce();
        expect(textarea(container).value).toBe(draft);
        expect(request).toHaveBeenCalledExactlyOnceWith("chat.abort", {
          sessionKey: "main",
          runId: "run-1",
        });
        expect(onAttachmentsChange).not.toHaveBeenCalled();
      }
      function clearAndStop() {
        renderComposerInto(container, { ...props, draft: "", attachments: [] });
        clickStop(container, "primary");
        expect(onAbort).toHaveBeenCalledTimes(2);
        expect(request).toHaveBeenCalledTimes(2);
        expect(onSend).not.toHaveBeenCalled();
      }
      return { container, expectBlockedSend, clearAndStop };
    }

    it("keeps Send disabled while the conversation is unavailable", () => {
      const reason = t("chat.thread.loading");
      const view = renderFollowUp({
        canCompose: true,
        canSend: false,
        submitDisabledReason: reason,
        submitPending: true,
      });
      view.expectBlockedSend(reason);
      view.clearAndStop();
    });

    it.each([false, true])("disables Send during recall (sending=%s)", async (sending) => {
      const recall = createDeferred<boolean>();
      const view = renderFollowUp({ sending, onHistoryKeydown: () => recall.promise });
      expect(primaryButton(view.container).disabled).toBe(false);
      expect(query(view.container, ".chat-send-btn--stop")).toBeNull();
      pressComposerKey(view.container, "ArrowUp");
      flush();
      const label = sending ? "chat.composer.sendingMessage" : "chat.runControls.sendMessage";
      view.expectBlockedSend(t(label));
      recall.resolve(false);
      await recall.promise;
      flush();
      expect(primaryButton(view.container).disabled).toBe(false);
      expect(query(view.container, ".chat-send-btn--stop")).toBeNull();
      view.clearAndStop();
    });
  });

  it("keeps a suggestion from being submitted twice", () => {
    const view = renderComposer({ sending: true, suggestionComposer: true, draft: "Suggestion" });
    primaryButton(view.container).click();
    expect(view.onSend).not.toHaveBeenCalled();
  });

  it("holds Talk during initial history while preserving draft input and dictation", async () => {
    const { container } = await renderTalkComposer({
      submitDisabledReason: t("chat.thread.loading"),
    });
    expect(query(container, ".chat-send-btn--talk-idle")).toBeNull();
    expect(primaryButton(container).disabled).toBe(true);
    expect(button(container, t("chat.composer.dictationCapability")).disabled).toBe(false);
    expect(textarea(container).disabled).toBe(false);
  });
  it("disables live voice offline", () => {
    const view = renderComposer({ connected: false, onToggleRealtimeTalk: vi.fn() });
    expect(button(view.container, t("chat.composer.dictationCapability")).disabled).toBe(true);
  });

  it("allows explicit Steer on paused messages but skips them on empty Enter", async () => {
    const onQueueSteer = vi.fn();
    const { container } = renderComposer({
      ...activeRun(),
      onQueueSteer,
      pausedQueueIds: new Set(["queued-1", "waiting-idle-1"]),
      queue: [
        queued("queued-1"),
        queued("pending-1", { createdAt: 2, pendingRunId: "run-1" }),
        queued("local-1", { text: "/status", createdAt: 3, localCommandName: "status" }),
        queued("waiting-idle-1", { createdAt: 4, sendState: "waiting-idle" }),
      ],
    });
    await vi.dynamicImportSettled();
    const steer = await waitForSolid(() => {
      const buttons = [...container.querySelectorAll<HTMLButtonElement>(".chat-queue__action")];
      expect(buttons).toHaveLength(2);
      return buttons;
    });
    pressComposerEnter(container);
    expect(onQueueSteer).not.toHaveBeenCalled();
    steer[0]?.click();
    steer[1]?.click();
    expect(onQueueSteer.mock.calls).toEqual([["queued-1"], ["waiting-idle-1"]]);
  });

  it.each([false, true])("steers empty Enter only on desktop (mobile=%s)", (mobile) => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(mobile ? "Android" : "Windows");
    const onQueueSteer = vi.fn();
    const { container, onSend } = renderComposer({
      ...activeRun(),
      onQueueSteer,
      pausedQueueIds: new Set(["paused"]),
      queue: [
        queued("paused", { createdAt: 5, sendState: "waiting-idle" }),
        queued("later", { createdAt: 30, sessionKey: "main" }),
        queued("pending-unscoped", { createdAt: 10 }),
        queued("failed", { createdAt: 2, sessionKey: "main", sendState: "failed" }),
      ],
    });
    const event = pressComposerEnter(container);

    expect(event.defaultPrevented).toBe(!mobile);
    expect(onQueueSteer.mock.calls).toEqual(mobile ? [] : [["pending-unscoped"]]);
    expect(onSend).not.toHaveBeenCalled();
  });

  it("does not steer from Enter while admission is held", async () => {
    const onQueueSteer = vi.fn();
    const { container } = renderComposer({
      ...activeRun(),
      connected: true,
      submitDisabledReason: "Loading history",
      onQueueSteer,
      queue: [queued("queued", { sessionKey: "main" })],
    });

    pressComposerEnter(container);
    expect(onQueueSteer).not.toHaveBeenCalled();
    await vi.dynamicImportSettled();
    await waitForSolid(() => expect(container.querySelector(".chat-queue__item")).not.toBeNull());
    const steer = container.querySelector<HTMLButtonElement>(".chat-queue__steer");
    expect(steer?.getAttribute("aria-disabled")).toBe("true");
    steer?.click();
    expect(onQueueSteer).not.toHaveBeenCalled();
  });

  it.each([
    ["steer", "queue", "Queue this next", undefined, undefined],
    [
      "collect",
      "steer",
      "",
      () => [{ id: "image-1", mimeType: "image/png", fileName: "proof.png" }],
      undefined,
    ],
    ["followup", "steer", "", undefined, "Steer the live textarea value"],
  ] as const)(
    "submits %s as %s with modified Enter",
    (followUpMode, alternateMode, draft, getAttachments, liveDraft) => {
      const onTypingChange = vi.fn();
      const { container, onSend } = renderRunShortcut(draft, followUpMode, {
        getAttachments,
        onTypingChange,
      });
      if (liveDraft !== undefined) {
        textarea(container).value = liveDraft;
      }

      const action = pressComposerEnter(container, { ctrlKey: true });
      expect(onSend).toHaveBeenCalledOnce();
      expect(onSend).toHaveBeenCalledWith(alternateMode, action);
      expect(onTypingChange).toHaveBeenLastCalledWith(false);

      const held = pressComposerEnter(container, { ctrlKey: true, repeat: true });
      expect(held.defaultPrevented).toBe(true);
      expect(onSend).toHaveBeenCalledOnce();
    },
  );

  it.each([
    ["steer", "queue"],
    ["queue", "steer"],
  ] as const)(
    "offers %s and %s while the agent waits for a result without a run to stop",
    (followUpMode, alternateMode) => {
      const { container, onSend } = renderComposer({
        draft: "Next task",
        followUpMode,
        sendShortcut: "enter",
        onQueueSteer: vi.fn(),
      });
      const action = pressComposerEnter(container, { ctrlKey: true });
      expect(onSend).toHaveBeenCalledExactlyOnceWith(alternateMode, action);
    },
  );

  it.each([
    ["modifier-enter", "steer", false],
    ["enter", "queue", true],
  ] as const)(
    "keeps ordinary send semantics for shortcut=%s mode=%s alt=%s",
    (sendShortcut, followUpMode, altKey) => {
      const { container, onSend } = renderRunShortcut("Keep the ordinary send path", followUpMode, {
        sendShortcut,
      });

      const action = pressComposerEnter(container, { altKey, ctrlKey: true });

      expect(onSend).toHaveBeenCalledExactlyOnceWith(undefined, action);
    },
  );

  it("keeps newline keys, including repeats, for enter", () => {
    const { container, onSend } = renderRunShortcut("Keep editing", "queue");

    for (const repeat of [false, true]) {
      const event = pressComposerEnter(container, {
        ctrlKey: true,
        shiftKey: true,
        repeat,
      });
      expect(event.defaultPrevented).toBe(false);
    }
    expect(onSend).not.toHaveBeenCalled();
  });

  it("does not advertise an unavailable alternate action", () => {
    const unavailable: [Partial<ChatComposerProps>, string][] = [
      [activeRun({ sendShortcut: "modifier-enter" }), t("chat.runControls.queue")],
      [{}, t("chat.runControls.send")],
      [activeRun({ followUpMode: "interrupt" }), t("chat.runControls.send")],
      [activeRun({ connected: false }), t("chat.runControls.queue")],
      [activeRun({ canSteerNow: false }), t("chat.runControls.queue")],
      [
        activeRun({ followUpMode: "steer", suggestionComposer: true, sendShortcut: undefined }),
        t("chat.sessionSuggestions.suggest"),
      ],
    ];
    for (const [overrides, expected] of unavailable) {
      const view = renderComposer({
        draft: "Follow up",
        followUpMode: "queue",
        sendShortcut: "enter",
        ...overrides,
      });
      const tooltip = primaryButton(view.container).closest<HTMLElement & { content?: string }>(
        "openclaw-tooltip",
      );
      const text = tooltip?.querySelector('[slot="content"]')?.textContent ?? tooltip?.content;
      expect(text).toContain(expected);
      expect(text).not.toContain(" · ");
    }
  });

  it("stops an abortable run with Escape unless reply or menu precedence owns it", () => {
    const onAbort = vi.fn();
    let view = renderComposer({ canAbort: true, onAbort });
    let event = pressComposerKey(view.container, "Escape");
    expect(event.defaultPrevented).toBe(true);
    expect(onAbort).toHaveBeenCalledOnce();

    onAbort.mockClear();
    view = renderComposer({
      canAbort: true,
      onAbort,
      replyTarget: { messageId: "reply-1", text: "Original message" },
    });
    pressComposerKey(view.container, "Escape");
    expect(onAbort).not.toHaveBeenCalled();

    view = renderComposer({ canAbort: true, onAbort });
    const input = textarea(view.container);
    input.value = "/";
    input.dispatchEvent(new InputEvent("beforeinput", { bubbles: true }));
    input.dispatchEvent(new InputEvent("input", { bubbles: true }));
    event = pressComposerKey(view.container, "Escape");
    expect(event.defaultPrevented).toBe(true);
    expect(onAbort).not.toHaveBeenCalled();
  });

  it("renders the queued author's avatar before the turn is submitted", async () => {
    const part = await renderQueue([
      queued("waiting", {
        sendState: "waiting-idle",
        sender: { id: "alice", name: "Alice Example" },
      }),
    ]);
    await waitForSolid(() =>
      expect(part("item .chat-author-avatar__initials")?.textContent).toContain("AE"),
    );
  });

  it("renders reconnect waits as compact badges without the raw transport error", async () => {
    const error = "chat.send unavailable during gateway restart";
    const part = await renderQueue(
      [queued("reconnect", { sendError: error, sendState: "waiting-reconnect" })],
      { connected: false },
    );
    const item = part("item");
    expect(item?.classList.contains("chat-queue__item--reconnect")).toBe(true);
    const badge = part("badge--reconnect");
    expect(badge?.textContent?.trim()).toBe("Waiting for reconnect");
    expect(badge?.getAttribute("title")).toBe(error);
    expect(item?.querySelectorAll(".chat-queue__badge")).toHaveLength(1);
    for (const hidden of ["error", "state", "global-state"]) {
      expect(part(hidden)).toBeNull();
    }
  });

  it("renders failed sends as retryable and running commands as inert", async () => {
    const onQueueRetry = vi.fn();
    const error = "send blocked by session policy";
    const part = await renderQueue(
      [queued("failed-1", { sendError: error, sendRunId: "run-failed-1", sendState: "failed" })],
      { onQueueRetry },
    );
    await waitForSolid(() => expect(part("badge")?.textContent?.trim()).toBe("Failed"));
    expect(part("error")?.textContent).toContain(error);
    part("retry")?.click();
    expect(onQueueRetry).toHaveBeenCalledWith("failed-1");
    const running = await renderQueue([
      queued("running-command", {
        text: "/compact",
        localCommandName: "compact",
        sendState: "executing-command",
      }),
    ]);
    await waitForSolid(() => expect(running("state")?.textContent?.trim()).toBe("Running command"));
    expect(running("retry")).toBeNull();
    expect(running("remove")).toBeNull();
  });
});
