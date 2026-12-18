/* @vitest-environment jsdom */
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { createSessionGoalFixture } from "../../../../src/gateway/session-goal.test-support.js";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { GatewayEventListener } from "../../api/gateway.ts";
import { setDictationAudioEnabled } from "../../app/settings.ts";
import { captureI18nStateForTesting } from "../../i18n/lib/translate.test-support.ts";
import { i18n } from "../../i18n/lib/translate.ts";
import { captureChatOutboxAdmission } from "../../lib/chat/outbox-store.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { mountSolid as mountComponent } from "../../test-helpers/solid-render.tsx";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import { createGatewayBrowserClientFixture } from "./chat-application-context.test-support.ts";
import {
  createComposerContainer,
  createComposerProps,
  disposeComposer,
  findComposerButton,
  findPrimaryButton,
  renderComposerInto,
  resetComposerFixture,
} from "./chat-composer.test-support.ts";
import { rewindChatHistory, switchChatHistoryBranch } from "./chat-history-actions.ts";
import { createTestChatPane, getPaneTestRuntime } from "./chat-pane.test-support.ts";
import { keepVolatileQueuedMessage } from "./chat-queue.ts";
import { clearSubmittedComposerState, cancelChatDelivery } from "./chat-send-composer.ts";
import { createPasteEvent } from "./chat-view.test-helpers.ts";
import { appendChatAttachmentFiles } from "./components/chat-attachments.ts";
import { ComposerDictationSendAction } from "./components/chat-composer-controls.tsx";
import { getChatComposerState } from "./components/chat-composer-state.ts";
import type { ChatComposerProps } from "./components/chat-composer-types.ts";
import { reviewPrivateComposerDraft } from "./components/private-composer-recovery-dialog.tsx";
import { ComposerDictationOwner } from "./composer-dictation.ts";
import { persistChatComposerState } from "./composer-draft-storage.ts";
import { admitStoredChatComposerQueueItemResult } from "./composer-queue-persistence.ts";
import { audioFixture, MockDictationAudioContext, stubMedia } from "./talk/input.test-support.ts";

afterEach(() => resetComposerFixture());

function mountComposer(initial: Partial<ChatComposerProps>) {
  const container = document.body.appendChild(createComposerContainer());
  let props = createComposerProps(initial);
  renderComposerInto(container, props);
  const query = container.querySelector.bind(container);
  return {
    container,
    query,
    textarea: () => query<HTMLTextAreaElement>("textarea")!,
    goal: () => query(".agent-chat__goal-mode"),
    update: (next: Partial<ChatComposerProps> = {}) => {
      props = { ...props, ...next };
      renderComposerInto(container, props);
    },
  };
}

function inputEvent(target: HTMLTextAreaElement, value: string, init: InputEventInit) {
  target.value = value;
  target.dispatchEvent(new InputEvent("input", { bubbles: true, ...init }));
}
const composition = (target: HTMLTextAreaElement, type: "start" | "end") =>
  target.dispatchEvent(new CompositionEvent(`composition${type}`, { bubbles: true }));
function retireIme(target: HTMLTextAreaElement) {
  composition(target, "end");
  target.dispatchEvent(new FocusEvent("blur", { bubbles: true }));
}

function mountOwnedComposer(overrides: Partial<ChatComposerProps> = {}) {
  const { pane, state } = createTestChatPane({
    client: overrides.gatewayClient ?? createTestGatewayClient(async () => ({})),
  });
  const owner = getPaneTestRuntime(pane).chatState;
  state.sessionKey = "agent:main:draft-source";
  state.chatMessage = overrides.draft ?? "";
  state.chatGoalDraftMode = overrides.goalDraftMode ?? null;
  state.handleChatDraftChange(state.chatMessage);
  const view = mountComposer({
    ...overrides,
    sessionKey: state.sessionKey,
    draftSource: owner.composerDraft,
    getDraft: () => state.chatMessage,
    getMentions: () => state.chatMentions ?? [],
    onDraftChange: state.handleChatDraftChange,
    onGoalDraftModeChange: owner.setGoalDraftMode,
  });
  const input = (value: string) => {
    const textarea = view.textarea();
    textarea.focus();
    inputEvent(textarea, value, { inputType: "insertText", data: value.at(-1) });
  };
  const enter = () =>
    view
      .textarea()
      .dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
  return { pane, owner, state, view, input, enter };
}

function mountDictationComposer(words: string) {
  vi.stubGlobal("sessionStorage", createStorageMock());
  const listeners = new Set<GatewayEventListener>();
  const client = createGatewayBrowserClientFixture({
    connected: true,
    auth: { role: "operator", scopes: ["operator.admin"] },
    addEventListener: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    request: (method) => {
      if (method === "talk.catalog") {
        return { transcription: { ready: true }, realtime: {}, speech: {} };
      }
      if (method === "talk.session.create") {
        return {
          sessionId: "mic",
          audio: { inputEncoding: "g711_ulaw", inputSampleRateHz: 8000 },
        };
      }
      if (method === "talk.session.close") {
        for (const listener of listeners) {
          const emit = (event: Record<string, unknown>) =>
            listener({
              type: "event",
              event: "talk.event",
              payload: { transcriptionSessionId: "mic", ...event },
            });
          emit({ type: "transcript", text: words, final: true });
          emit({ type: "close" });
        }
      }
      return { messages: [], branches: [], models: [] };
    },
  });
  stubMedia(audioFixture().stream);
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.stubGlobal("AudioContext", MockDictationAudioContext);
  const processor = vi.spyOn(MockDictationAudioContext.prototype, "createScriptProcessor");
  const sent: boolean[] = [];
  const fixture = mountOwnedComposer({
    paneId: "single",
    gatewayClient: client,
    onSend: (_mode, _event, audio) => {
      sent.push(Boolean(audio?.available));
    },
  });
  expect(setDictationAudioEnabled(true).dictationAudioEnabled).toBe(true);
  onTestFinished(() => {
    setDictationAudioEnabled(false);
  });
  const dictate = async () => {
    findComposerButton(fixture.view.container, "Dictation").click();
    await waitForSolid(() => expect(processor).toHaveBeenCalled());
    processor.mock.results[0]?.value.onaudioprocess?.({
      inputBuffer: { getChannelData: () => new Float32Array(256) },
    });
    flush();
    findComposerButton(fixture.view.container, "Stop and keep text").click();
    await waitForSolid(() => expect(fixture.state.chatMessage).toBe(words));
  };
  return { ...fixture, dictate, sent };
}

it.each([
  ["rewind", false],
  ["failed rewind", true],
  ["newer dictation", true],
  ["stored draft", false],
  ["preserved draft", true],
  ["route prefill", false],
  ["history recall", false],
  ["branch switch", false],
  ["fork", false],
  ["refused fork", true],
] as const)(
  "keeps a recording only with the original dictated draft after %s",
  async (action, keepRecording) => {
    const words = "Inspect the list.";
    const { pane, state, owner, view, enter, dictate, sent } = mountDictationComposer(words);
    const response = createDeferred<{ editorText: string }>();
    vi.spyOn(state.sessions, "rewind").mockImplementation(() => response.promise);
    const rewind = () => rewindChatHistory(state, "prior", owner.attachmentReads);
    const earlier = action === "newer dictation" ? rewind() : undefined;
    await dictate();
    if (action === "stored draft" || action === "preserved draft") {
      expect(persistChatComposerState(state, state.sessionKey, { draft: words })).toBe(true);
      expect(
        owner.composerPersistence.restore({ preserveCurrent: action === "preserved draft" }),
      ).toBe(true);
    } else if (action === "route prefill") {
      pane.draft = words;
      pane.synchronizeInputs({ draft: true });
    } else if (action === "history recall") {
      state.chatMessages = [{ role: "user", content: words }];
      expect(
        await state.handleChatInputHistoryKey({
          key: "ArrowUp",
          selectionStart: 0,
          selectionEnd: 0,
        }),
      ).toBe(true);
    } else if (action === "fork" || action === "refused fork") {
      const target = "agent:main:forked";
      pane.sessionKey = state.sessionKey;
      vi.spyOn(state.sessions, "forkAtMessage").mockResolvedValue({
        sessionKey: target,
        editorText: words,
      });
      const navigate = vi.fn(() => action === "fork");
      pane.onPaneSessionChange = navigate;
      await pane.forkFromMessage("prior");
      expect(navigate).toHaveBeenCalledWith(pane.paneId, target);
    } else if (action === "branch switch") {
      vi.spyOn(state.sessions, "switchBranch").mockResolvedValue({});
      expect(await switchChatHistoryBranch(state, "earlier")).toBe(true);
    } else {
      const pending = earlier ?? rewind();
      if (action === "failed rewind") {
        response.reject(new Error("Rewind failed"));
      } else {
        response.resolve({ editorText: earlier ? "Prior message" : words });
      }
      expect(Boolean(await pending)).toBe(action === "rewind");
    }
    flush();
    expect(view.textarea().value).toBe(words);
    enter();
    expect(sent).toEqual([keepRecording]);
  },
);

it("rebinds the native composer when its pane presentation changes", () => {
  const { view, input, owner } = mountOwnedComposer({ paneId: "single" });
  view.update({ paneId: "plugin-app:agent:main:one" });
  expect(getChatComposerState("plugin-app:agent:main:one").composerTextarea).toBe(view.textarea());
  input("Describe this shell.");
  flush();
  expect(owner.composerDraft.read().draft).toBe("Describe this shell.");
});

it("updates edits and history from the draft owner without remounting the input", async () => {
  const { owner, state, view } = mountOwnedComposer();
  const textarea = view.textarea();
  inputEvent(textarea, "An ordinary edit", { inputType: "insertText" });
  flush();
  expect(state.chatMessage).toBe("An ordinary edit");

  state.handleChatDraftChange("@Alex restored", [{ profileId: "alex", start: 0, end: 5 }]);
  flush();
  expect(textarea.value).toBe("@Alex restored");
  state.chatLocalInputHistoryBySession[state.sessionKey] = [{ text: "Earlier input", ts: 1 }];
  await state.handleChatInputHistoryKey({
    key: "ArrowUp",
    selectionStart: 0,
    selectionEnd: 0,
  });
  flush();
  expect(textarea.value).toBe("Earlier input");
  expect(view.textarea()).toBe(textarea);

  const draftChanged = vi.fn();
  onTestFinished(owner.composerDraft.subscribe(draftChanged));
  state.chatStream = "An unrelated response";
  flush();
  expect(draftChanged).not.toHaveBeenCalled();
  expect(view.textarea()).toBe(textarea);
});

it("publishes attachment read progress through the composer owner without a draft edit", async () => {
  const { owner, state, view } = mountOwnedComposer();
  let reportProgress: (() => void) | undefined;
  vi.spyOn(FileReader.prototype, "readAsDataURL").mockImplementation(function (this: FileReader) {
    reportProgress = () =>
      this.dispatchEvent(
        new ProgressEvent("progress", { lengthComputable: true, loaded: 1, total: 2 }),
      );
  });
  onTestFinished(() => owner.attachmentReads.abortReads());
  const props = owner.attachmentInputProps(state);
  view.update(props);
  appendChatAttachmentFiles(
    [new File(["progress"], "progress.txt", { type: "text/plain" })],
    props,
  );
  await waitForSolid(() =>
    expect(view.query('.chat-attachment-thumb[aria-busy="true"]')).not.toBeNull(),
  );
  reportProgress?.();
  flush();
  expect(view.query<HTMLElement>(".chat-attachment-loading__line > span")?.style.transform).toBe(
    "scaleX(0.5)",
  );
  expect(view.textarea().value).toBe("");
});

it("publishes submitted and restored drafts without remounting the input", () => {
  const { state, view } = mountOwnedComposer({ draft: "A recoverable draft" });
  state.client = createTestGatewayClient(async () => ({}));
  state.connected = true;
  const textarea = view.textarea();
  const snapshot = clearSubmittedComposerState(state, state.chatMessage, [], [], null);
  expect(state.chatMessage).toBe("");
  flush();
  expect(textarea.value).toBe("");

  const queued = {
    id: "recover-draft",
    text: "A recoverable draft",
    createdAt: 1,
    sendState: "held" as const,
  };
  keepVolatileQueuedMessage(state, state.sessionKey, queued);
  expect(cancelChatDelivery(state, queued, snapshot)).toBe(true);
  expect(state.chatMessage).toBe("A recoverable draft");
  flush();
  expect(textarea.value).toBe("A recoverable draft");
  expect(view.textarea()).toBe(textarea);
});

it("retires submitted command suggestions before a delayed catalog refresh", async () => {
  const refresh = createDeferred();
  const onSend = vi.fn(() => {
    clearSubmittedComposerState(state, state.chatMessage, [], [], null);
  });
  const { state, view, input } = mountOwnedComposer({
    onSend,
    onSlashIntent: () => refresh.promise,
  });
  input("/help");
  await waitForSolid(() => expect(view.query('[role="listbox"]')).not.toBeNull());

  findPrimaryButton(view.container).click();
  flush();
  expect(onSend).toHaveBeenCalledOnce();
  expect(state.chatMessage).toBe("");
  expect(view.textarea().value).toBe("");
  expect(view.query('[role="listbox"]')).toBeNull();
  expect(view.textarea().hasAttribute("aria-controls")).toBe(false);

  refresh.resolve();
  await refresh.promise;
  await waitForSolid(() => expect(view.query('[role="listbox"]')).toBeNull());
});

it("publishes a restored persisted draft and queue after adopting their revision", () => {
  vi.stubGlobal("sessionStorage", createStorageMock());
  const { owner, state, view } = mountOwnedComposer();
  state.client = createTestGatewayClient(async () => ({}));
  state.connected = true;
  expect(persistChatComposerState(state, state.sessionKey, { draft: "Saved draft" })).toBe(true);
  expect(
    admitStoredChatComposerQueueItemResult(
      state,
      captureChatOutboxAdmission(state, state.sessionKey),
      {
        id: "saved-input",
        text: "Saved queued input",
        createdAt: 1,
        sendState: "held",
      },
    ),
  ).toBe("admitted");
  state.chatQueue = [];
  const queue = mountSolid(() => (
    <output>{state.chatQueue.map((item) => item.text).join(";")}</output>
  ));
  flush();
  expect(queue.container.textContent).toBe("");
  expect(view.textarea().value).toBe("");
  const textarea = view.textarea();

  expect(owner.composerPersistence.restore()).toBe(true);
  expect(state.chatMessage).toBe("Saved draft");
  expect(state.chatQueue[0]?.text).toBe("Saved queued input");
  flush();
  expect(queue.container.textContent).toBe("Saved queued input");
  expect(view.textarea().value).toBe("Saved draft");
  expect(view.textarea()).toBe(textarea);
});

it.each(["mention", "recall", "reopen", "reload", "reload during recall"])(
  "restores the draft after a goal edit: %s",
  async (scenario) => {
    vi.stubGlobal("sessionStorage", createStorageMock());
    const goal = createSessionGoalFixture("goal", "Verify the deployment");
    const { owner, state, view } = mountOwnedComposer({
      currentSessionId: "session",
      selectedSession: { key: "agent:main:draft-source", kind: "direct", updatedAt: 1, goal },
      onAttachmentsChange: vi.fn(),
      onGoalAction: vi.fn(),
      onGoalSubmit: vi.fn(async () => true),
    });
    const draft = "Ask @Alex tomorrow";
    const mentions = [{ profileId: "alex", start: 4, end: 9 }];
    state.handleChatDraftChange(draft, mentions);
    const press = (key: "ArrowUp" | "ArrowDown") =>
      state.handleChatInputHistoryKey({ key, selectionStart: 0, selectionEnd: 0 });
    if (scenario === "recall" || scenario === "reload during recall") {
      state.chatMessages = [{ role: "user", content: "Earlier prompt" }];
      expect(await press("ArrowUp")).toBe(true);
    }
    const edit = () => findComposerButton(view.container, "Edit goal");
    await waitForSolid(() => expect(edit().disabled).toBe(false));
    edit().click();
    await waitForSolid(() => expect(view.goal()?.textContent).toContain("Edit goal"));
    const field = view.textarea();
    expect(field.value).toBe(goal.objective);
    const pasted = "x".repeat(1001);
    field.focus();
    field.setSelectionRange(field.value.length, field.value.length);
    field.dispatchEvent(createPasteEvent(pasted));
    await waitForSolid(() => expect(state.chatMessage).toBe(goal.objective + pasted));
    if (scenario === "reopen") {
      edit().click();
      expect(state.chatMessage).toBe(goal.objective + pasted);
    }
    if (scenario.startsWith("reload")) {
      state.connected = true;
      expect(persistChatComposerState(state, state.sessionKey)).toBe(true);
      state.chatGoalDraftMode = null;
      expect(owner.composerPersistence.restore()).toBe(true);
      flush();
    }
    findComposerButton(view.container, "Cancel goal entry").click();
    flush();
    expect(view.goal()).toBeNull();
    if (scenario === "recall") {
      expect(field.value).toBe("Earlier prompt");
      expect(await press("ArrowDown")).toBe(true);
      flush();
    }
    expect(field.value).toBe(draft);
    expect(state.chatMentions).toEqual(mentions);
  },
);

it("restores the conversation draft when a restored goal edit is cancelled", async () => {
  const { state, view } = mountOwnedComposer({
    draft: "Edit this objective",
    goalDraftMode: {
      action: "edit",
      goalId: "goal-one",
      previousDraft: { chatMessage: "Conversation draft" },
    },
    onGoalSubmit: vi.fn(async () => false),
  });
  await waitForSolid(() => expect(view.goal()?.querySelector("button")).toBeTruthy());
  const cancel = view.goal()!.querySelector<HTMLButtonElement>("button")!;
  cancel.click();
  flush();
  expect(state.chatGoalDraftMode).toBeNull();
  expect(state.chatMessage).toBe("Conversation draft");
  expect(view.textarea().value).toBe("Conversation draft");
  expect(view.goal()).toBeNull();
});

it.each(["land it", "l", "ship it", "statuspage", "Startling objective"])(
  "immediately activates reversible shorthand for %s",
  (objective) => {
    const { state, view, input } = mountOwnedComposer({ onGoalSubmit: vi.fn(async () => true) });
    const textarea = view.textarea();
    const draft = "/goal " + objective;
    input(draft);
    expect(state.chatGoalDraftMode).toEqual({ action: "start", fromCommand: true });
    expect(textarea.value).toBe(objective);
    expect(textarea.selectionStart).toBe(objective.length);
    input("");
    expect(state.chatGoalDraftMode).toBeNull();
    expect(textarea.value).toBe("/goal ");
    expect(textarea.selectionStart).toBe(6);
    input("/goal sta");
    expect(state.chatGoalDraftMode).toBeNull();
    expect(view.textarea()).toBe(textarea);
    expect(textarea.value).toBe("/goal sta");
    input("/goal land it");
    expect(textarea.value).toBe("land it");
    expect(state.chatGoalDraftMode).toEqual({ action: "start", fromCommand: true });
  },
);

it.each([
  "s",
  "sta",
  "st",
  "c",
  "cr",
  "b",
  "bl",
  "r",
  "e",
  "p",
  "d",
  "status",
  "edit",
  "pause",
  "resume",
  "complete",
  "done",
  "block",
  "blocked",
  "clear",
  "start",
  "set",
  "create",
])("keeps /goal %s in command mode", (action) => {
  const { state, view, input } = mountOwnedComposer({ onGoalSubmit: vi.fn(async () => true) });
  const draft = "/goal " + action;
  input(draft);
  expect(state.chatGoalDraftMode).toBeNull();
  expect(view.textarea().value).toBe(draft);
});

it.each(["/goal ", "/goal start ", "/goal set ", "/goal create "])(
  "submits %sobjective immediately and retains the literal objective after failed admission",
  (prefix) => {
    const onGoalSubmit = vi.fn(() => Promise.resolve(false));
    const { view, input, enter } = mountOwnedComposer({ onGoalSubmit });
    const draft = prefix + "land it  ";
    input(draft);
    enter();
    expect(onGoalSubmit).toHaveBeenCalledExactlyOnceWith(
      { action: "start", objective: "land it  " },
      expect.any(KeyboardEvent),
    );
    expect(view.textarea().value).toBe("land it  ");
  },
);

it.each(["start", "set", "create", "start ", "set ", "create "])(
  "keeps /goal %s initially empty until a deletion gesture restores command entry",
  (action) => {
    const onGoalSubmit = vi.fn(async () => true);
    const { state, view, input, enter } = mountOwnedComposer({ onGoalSubmit });
    input("/goal " + action);
    enter();
    expect(state.chatGoalDraftMode).toEqual({ action: "start", fromCommand: true });
    expect(view.textarea().value).toBe("");
    flush();
    enter();
    expect(state.chatGoalDraftMode).toEqual({ action: "start", fromCommand: true });
    expect(onGoalSubmit).not.toHaveBeenCalled();
    view.textarea().dispatchEvent(
      new KeyboardEvent("keydown", {
        key: action.startsWith("set") ? "Delete" : "Backspace",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(state.chatGoalDraftMode).toBeNull();
    expect(view.textarea().value).toBe("/goal ");
    expect(view.textarea().selectionStart).toBe(6);
  },
);

it("starts a goal and admits only one same-turn submit", async () => {
  const result = createDeferred<boolean>();
  const onGoalSubmit = vi.fn(() => result.promise);
  const { state, view, input, enter } = mountOwnedComposer({ onGoalSubmit });
  input("/goal start ");
  flush();
  expect(state.chatGoalDraftMode).toEqual({ action: "start", fromCommand: true });
  await waitForSolid(() => expect(view.goal()).not.toBeNull());
  expect(view.textarea().value).toBe("");
  expect(findPrimaryButton(view.container).disabled).toBe(true);
  input("Keep every literal space  ");
  flush();
  enter();
  enter();
  view.goal()!.querySelector<HTMLButtonElement>("button")!.click();
  expect(state.chatGoalDraftMode).toEqual({ action: "start", fromCommand: true });
  expect(onGoalSubmit).toHaveBeenCalledExactlyOnceWith(
    { action: "start", objective: "Keep every literal space  " },
    expect.any(KeyboardEvent),
  );
  flush();
  expect(view.textarea().readOnly).toBe(true);
  result.resolve(true);
  await waitForSolid(() => expect(state.chatGoalDraftMode).toBeNull());
  expect(view.goal()).toBeNull();
});

it.each(["replacement", "unmount", "remount"])(
  "settles a pending goal after %s",
  async (change) => {
    const result = createDeferred<boolean>();
    const onGoalSubmit = vi.fn(() => result.promise);
    const { state, view, enter } = mountOwnedComposer({
      draft: "Updated objective",
      goalDraftMode: {
        action: "edit",
        goalId: "goal-one",
        previousDraft: { chatMessage: "Conversation draft" },
      },
      onGoalSubmit,
    });
    enter();
    if (change === "replacement") {
      state.chatGoalDraftMode = {
        action: "edit",
        goalId: "goal-two",
        previousDraft: { chatMessage: "New conversation" },
      };
      state.handleChatDraftChange("Replacement objective");
    } else {
      disposeComposer(view.container);
      if (change === "remount") {
        view.update();
        expect(view.textarea().readOnly).toBe(true);
        enter();
        expect(onGoalSubmit).toHaveBeenCalledOnce();
      }
    }
    result.resolve(true);
    await result.promise;
    flush();
    if (change === "replacement") {
      expect(state.chatGoalDraftMode).toMatchObject({ action: "edit", goalId: "goal-two" });
      expect(state.chatMessage).toBe("Replacement objective");
      expect(view.textarea().value).toBe("Replacement objective");
    } else {
      expect(state).toMatchObject({ chatGoalDraftMode: null, chatMessage: "Conversation draft" });
    }
  },
);

it("updates composer text on a live locale change without disturbing an IME draft", async () => {
  onTestFinished(captureI18nStateForTesting());
  await i18n.setLocale("en");
  const onDraftChange = vi.fn();
  const view = mountComposer({
    assistantName: "Locale fixture",
    draft: "Unfinished draft",
    permissionPicker: { canSelectFull: true, onSelect: vi.fn() },
    onDraftChange,
  });
  view.query<HTMLButtonElement>("[data-chat-permission-select]")!.click();
  await waitForSolid(() =>
    expect(view.query(".chat-controls__permission-menu")?.matches(":popover-open")).toBe(true),
  );
  const textarea = view.textarea();
  await vi.dynamicImportSettled();
  const heading = view.query(".oc-menu-heading__label")!;
  const learnMore = () => view.query(".chat-controls__permission-learn-more")?.textContent?.trim();
  await waitForSolid(() => expect(learnMore()).toBe("Learn more"));
  expect(textarea.placeholder).toBe("Message Locale fixture");

  textarea.focus();
  composition(textarea, "start");
  textarea.value = "Unfinished 日本語";
  textarea.setSelectionRange(11, 14);
  textarea.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing: true }));
  const writes = vi.spyOn(HTMLTextAreaElement.prototype, "value", "set");

  await i18n.setLocale("de");
  flush();

  expect(learnMore()).toBe("Mehr erfahren");
  expect(textarea.placeholder).toBe("Nachricht an Locale fixture");
  expect(view.query(".oc-menu-heading__label")).toBe(heading);
  expect(view.textarea()).toBe(textarea);
  expect(document.activeElement).toBe(textarea);
  expect(textarea.value).toBe("Unfinished 日本語");
  expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([11, 14]);
  expect(writes).not.toHaveBeenCalled();
  expect(onDraftChange).not.toHaveBeenCalled();
});

it("updates an existing private draft recovery error when the locale changes", async () => {
  onTestFinished(captureI18nStateForTesting());
  await i18n.setLocale("en");
  const controller = new AbortController();
  const review = reviewPrivateComposerDraft({
    text: "Recover this draft",
    attachments: [{ id: "unavailable", fileName: "draft.txt", mimeType: "text/plain" }],
    hasGoal: false,
    pendingReads: 0,
    isCurrent: () => true,
    signal: controller.signal,
  });
  onTestFinished(async () => {
    controller.abort();
    await review;
  });
  const download = await waitForSolid(() => {
    const button = [...document.querySelectorAll("button")].find(
      (candidate) => candidate.textContent?.trim() === "Download draft.txt",
    );
    expect(button).toBeDefined();
    return button!;
  });
  download.click();
  flush();
  const error = document.querySelector('[role="alert"]')!;
  expect(error.textContent).toBe(
    "This attachment is no longer available to download. Keep the draft open and recover the original file before discarding it.",
  );

  await i18n.setLocale("de");
  flush();

  expect(document.querySelector('[role="alert"]')).toBe(error);
  expect(error.textContent).toBe(
    "Dieser Anhang kann nicht mehr heruntergeladen werden. Lassen Sie den Entwurf geöffnet und stellen Sie die Originaldatei wieder her, bevor Sie ihn verwerfen.",
  );
});

it("retains the native input and IME draft across external composer updates", () => {
  let draft = "hello";
  const onDraftChange = vi.fn((value: string) => {
    draft = value;
  });
  const view = mountComposer({ draft, getDraft: () => draft, onDraftChange });
  const textarea = view.textarea();
  const nativeValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!;
  const setValue = vi.spyOn(HTMLTextAreaElement.prototype, "value", "set");
  const edit = (value: string, composing = false) => {
    nativeValue.set!.call(textarea, value);
    textarea.dispatchEvent(
      new InputEvent("input", { bubbles: true, inputType: "insertText", isComposing: composing }),
    );
  };

  edit("hello there");
  view.update({ stream: "Streaming a response", runActive: true });
  flush();
  expect(view.textarea()).toBe(textarea);
  expect(textarea.value).toBe("hello there");
  expect(setValue).not.toHaveBeenCalled();

  composition(textarea, "start");
  edit("hello 日本語", true);
  onDraftChange.mockClear();
  view.update({ draft: "stale host snapshot", stream: "More response" });
  flush();
  expect(view.textarea()).toBe(textarea);
  expect(textarea.value).toBe("hello 日本語");
  expect(setValue).not.toHaveBeenCalled();
  expect(onDraftChange).not.toHaveBeenCalled();

  composition(textarea, "end");
  expect(onDraftChange).toHaveBeenCalledWith("hello 日本語", undefined);
  expect(setValue).not.toHaveBeenCalled();
});

it("ends the old IME scope without writing into a newly selected session", () => {
  const onOldDraftChange = vi.fn();
  const onNewDraftChange = vi.fn();
  const view = mountComposer({
    sessionKey: "first",
    draft: "first draft",
    onDraftChange: onOldDraftChange,
  });
  const oldInput = view.textarea();
  composition(oldInput, "start");
  inputEvent(oldInput, "unfinished composition", { isComposing: true });

  view.update({ sessionKey: "second", draft: "second draft", onDraftChange: onNewDraftChange });
  flush();
  const newInput = view.textarea();
  expect(newInput).not.toBe(oldInput);
  expect(newInput.value).toBe("second draft");
  retireIme(oldInput);
  expect(onOldDraftChange).not.toHaveBeenCalled();
  expect(onNewDraftChange).not.toHaveBeenCalled();
  expect(newInput.value).toBe("second draft");

  inputEvent(newInput, "second draft edited", { inputType: "insertText" });
  expect(onNewDraftChange).toHaveBeenCalledWith("second draft edited", undefined);
});

it("retires an unfinished IME gesture when the same pane composer remounts", () => {
  const { state, view, input } = mountOwnedComposer({ draft: "Canonical draft" });
  const oldInput = view.textarea();
  composition(oldInput, "start");
  inputEvent(oldInput, "Unfinished composition", { isComposing: true });
  disposeComposer(view.container);
  view.update();

  const newInput = view.textarea();
  expect(newInput).not.toBe(oldInput);
  expect(newInput.value).toBe("Canonical draft");
  input("Typing after remount");
  flush();
  expect(state.chatMessage).toBe("Typing after remount");
  retireIme(oldInput);
  expect(state.chatMessage).toBe("Typing after remount");
});

it("keeps the open permission picker through parent updates", async () => {
  const permissionPicker = { canSelectFull: true, onSelect: vi.fn() };
  const view = mountComposer({ permissionPicker });
  const picker = view.query(".chat-controls__permission-picker")!;
  const trigger = picker.querySelector<HTMLButtonElement>("[data-chat-permission-select]")!;
  trigger.click();
  const surface = picker.querySelector<HTMLElement>('[role="menu"]')!;
  await waitForSolid(() => expect(surface.matches(":popover-open")).toBe(true));
  view.update({ stream: "More response", permissionPicker: { ...permissionPicker } });
  flush();
  expect(view.query(".chat-controls__permission-picker")).toBe(picker);
  expect(picker.querySelector('[role="menu"]')).toBe(surface);
  expect(surface.matches(":popover-open")).toBe(true);
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
});

it("keeps a pending dictation send bound to the action that started it", async () => {
  const controller = new ComposerDictationOwner({
    client: null,
    connected: false,
    enabled: false,
    realtimeTalkActive: false,
    onCommit: () => {},
    onError: () => {},
  });
  vi.spyOn(controller, "active", "get").mockReturnValue(true);
  const finish = createDeferred<boolean>();
  vi.spyOn(controller, "finishForSend").mockReturnValue(finish.promise);
  const firstSend = vi.fn();
  const laterSend = vi.fn();
  const view = mountComponent(ComposerDictationSendAction, {
    readDictation: () => controller,
    onSend: firstSend,
  });
  onTestFinished(() => controller.dispose());
  view.container.querySelector<HTMLButtonElement>("button")!.click();
  view.update({ readDictation: () => controller, onSend: laterSend });
  finish.resolve(true);
  await Promise.resolve();
  expect(firstSend).toHaveBeenCalledOnce();
  expect(laterSend).not.toHaveBeenCalled();
});

it("keeps Enter and Send from submitting the old text while a recalled message loads", async () => {
  const recall = createDeferred<boolean>();
  const onSend = vi.fn();
  const { view, input, enter } = mountOwnedComposer({
    onSend,
    canAbort: true,
    stream: "A reply in progress",
    onAbort: vi.fn(),
    onHistoryKeydown: () => recall.promise,
  });
  input("Previous short prompt");
  await waitForSolid(() => expect(findPrimaryButton(view.container).disabled).toBe(false));
  const textarea = view.textarea();
  textarea.setSelectionRange(0, 0);
  textarea.dispatchEvent(
    new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true }),
  );
  enter();
  findPrimaryButton(view.container).click();
  expect(onSend).not.toHaveBeenCalled();
  await waitForSolid(() => expect(findPrimaryButton(view.container).disabled).toBe(true));
  expect(view.query(".chat-send-btn--stop")).toBeNull();
  recall.resolve(true);
  await waitForSolid(() => expect(findPrimaryButton(view.container).disabled).toBe(false));
  enter();
  expect(onSend).toHaveBeenCalledOnce();
});

it("recalls each multiline prompt once per round and restores the unsent draft", () => {
  const { input, state, view } = mountOwnedComposer();
  view.update({
    mentionDirectory: {
      client: state.client!,
      ownerKey: "owner",
      params: { sessionKey: state.sessionKey },
      members: [],
    },
    onHistoryKeydown: state.handleChatInputHistoryKey,
  });
  const press = (key: "ArrowUp" | "ArrowDown") => {
    const textarea = view.textarea();
    const caret = key === "ArrowUp" ? 0 : textarea.value.length;
    textarea.setSelectionRange(caret, caret);
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    flush();
    return textarea.value;
  };

  const seed = 0x208226;
  let sample = seed;
  const next = (bound: number) => {
    sample = (Math.imul(sample, 1664525) + 1013904223) >>> 0;
    return (sample >>> 16) % bound;
  };
  for (let round = 0; round < 12; round++) {
    const lines = Array.from({ length: 2 + next(4) }, (_, index) => [
      `Prompt ${index}: café ${next(1000)}`,
      ...Array.from({ length: 1 + next(3) }, () => `  note ${next(1000)}`),
    ]);
    const expected = lines.map((prompt) => prompt.join("\n"));
    state.chatMessages = lines
      .map((prompt, index) => ({
        role: "user",
        content:
          prompt[0] +
          prompt
            .slice(1)
            .map((line, offset) => {
              const crlf = (index === 0 && offset === 0) || next(2) === 1;
              return (crlf ? "\r\n" : "\n") + line;
            })
            .join(""),
        timestamp: 100 - 2 * index,
      }))
      .toReversed();
    state.chatLocalInputHistoryBySession[state.sessionKey] = [
      { text: expected[0]!, ts: next(2) === 0 ? 99 : 101 },
    ];
    const draft = `Keep this draft ${round}\n\n  next step ${next(1000)}  \n`;
    input(draft);
    const up = expected.map(() => press("ArrowUp"));
    const down = expected.map(() => press("ArrowDown"));
    expect({ up, down }, `seed ${seed}, round ${round}`).toEqual({
      up: expected,
      down: [...expected.slice(0, -1).toReversed(), draft],
    });
  }
});
