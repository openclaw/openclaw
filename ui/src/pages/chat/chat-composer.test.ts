/* @vitest-environment jsdom */

import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { t } from "../../i18n/index.ts";
import { createActiveSessionPlacement } from "../../test-helpers/session-placement.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import {
  createComposerContainer,
  createComposerQuestionPrompt as questionPrompt,
  createComposerProps as props,
  findComposerButton as button,
  resetComposerFixture,
  renderComposerInto,
} from "./chat-composer.test-support.ts";
import { createComposerDictationOptions } from "./components/chat-composer-dictation-options.ts";
import { getChatComposerState } from "./components/chat-composer-state.ts";
import { installChatComposerPickerDismissal } from "./components/chat-picker-overlay.ts";
import type { ChatQuestionCard } from "./components/chat-question-card.ts";
import { RealtimeTalkInputOwner } from "./talk/input-capture.ts";
import { audioFixture, MockDictationAudioContext } from "./talk/input.test-support.ts";
import * as realtimeTalkInput from "./talk/input.ts";

const mockMicrophone = () => vi.spyOn(RealtimeTalkInputOwner.prototype, "open");

function renderComposer(overrides: Parameters<typeof props>[0], attached = false) {
  const container = createComposerContainer();
  if (attached) {
    document.body.append(container);
  }
  const composerProps = props(overrides);
  renderComposerInto(container, composerProps);
  const query = container.querySelector.bind(container);
  return {
    container,
    props: composerProps,
    query,
    textarea: query<HTMLTextAreaElement>("textarea")!,
  };
}

const microphoneGuidance =
  "Waiting for microphone access. Bring this tab to the foreground and allow access if prompted.";
const voiceButton = (container: Element) =>
  button(container, t("chat.composer.dictationCapability"));

async function mountTalk(
  catalog: { transcription: { ready: boolean }; realtime?: { ready: boolean } },
  overrides: Parameters<typeof props>[0],
  session = false,
) {
  vi.useFakeTimers();
  const addEventListener = vi.fn<GatewayBrowserClient["addEventListener"]>(() => () => undefined);
  const request = vi.fn(async (method: string) => {
    if (method === "talk.config") {
      return { config: {} };
    }
    if (method === "talk.catalog") {
      return catalog;
    }
    if (session) {
      if (method === "talk.session.create") {
        return {
          sessionId: "dictation-1",
          transcriptionSessionId: "dictation-1",
          audio: { inputEncoding: "g711_ulaw", inputSampleRateHz: 8000 },
        };
      }
      return { ok: true };
    }
    throw new Error(`unexpected request: ${method}`);
  });
  const view = renderComposer(
    {
      gatewayClient: {
        request,
        connected: true,
        ...(session ? { addEventListener } : {}),
      } as unknown as GatewayBrowserClient,
      onToggleRealtimeTalk: vi.fn(),
      ...overrides,
    },
    true,
  );
  await vi.waitFor(() =>
    expect(request).toHaveBeenCalledWith("talk.catalog", { sessionKey: "main" }),
  );
  await vi.advanceTimersByTimeAsync(0);
  return { ...view, request, addEventListener };
}

it("names the composer with a label element", () => {
  const { textarea } = renderComposer({}, true);
  expect(Array.from(textarea.labels ?? [], (label) => label.textContent)).toEqual([
    t("chat.composer.composerInput"),
  ]);
});

it("shares the active caret on input and selection-only changes", () => {
  const draft = "First line\n😀 second line\nLast line  ";
  const onTypingChange = vi.fn();
  const { textarea } = renderComposer({ draft, onTypingChange }, true);
  textarea.focus();
  textarea.setSelectionRange(14, 14);
  textarea.dispatchEvent(new InputEvent("input", { bubbles: true }));
  expect(onTypingChange).toHaveBeenLastCalledWith(true, draft, 14);
  textarea.setSelectionRange(0, 5, "backward");
  textarea.dispatchEvent(new Event("select"));
  expect(onTypingChange).toHaveBeenLastCalledWith(true, draft, 0);
  textarea.setSelectionRange(draft.length, draft.length);
  textarea.dispatchEvent(new KeyboardEvent("keyup", { key: "End", bubbles: true }));
  expect(onTypingChange).toHaveBeenLastCalledWith(true, draft, draft.length);
});

it.each([
  { name: "Control+Enter", key: { ctrlKey: true } },
  { name: "goal Enter", key: {}, goal: true },
  { name: "slash argument Enter", key: {}, command: true },
])("stops the submitted preview before $name dispatch", ({ key, goal, command }) => {
  const draft = command ? "/tools c" : "A shared draft";
  const onTypingChange = vi.fn();
  let typingAtSubmit: unknown;
  const submit = vi.fn(() => {
    typingAtSubmit = onTypingChange.mock.lastCall;
  });
  const { textarea } = renderComposer({
    draft,
    onTypingChange,
    onSend: submit,
    ...(goal
      ? {
          goalDraftMode: { action: "start" as const },
          onGoalSubmit: async () => {
            submit();
            return true;
          },
        }
      : {}),
  });
  textarea.dispatchEvent(new InputEvent("beforeinput", { bubbles: true }));
  textarea.dispatchEvent(new InputEvent("input", { bubbles: true }));
  expect(onTypingChange).toHaveBeenLastCalledWith(true, draft, textarea.selectionEnd);
  textarea.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Enter", ...key, bubbles: true, cancelable: true }),
  );
  expect(submit).toHaveBeenCalledOnce();
  expect(typingAtSubmit).toEqual([false]);
  expect(onTypingChange).toHaveBeenLastCalledWith(false);
});

it("labels the send action as Suggest and emits ephemeral typing state", () => {
  const onTypingChange = vi.fn();
  const { query, textarea } = renderComposer({
    suggestionComposer: true,
    draft: "Suggest this",
    onTypingChange,
  });
  expect(query(".agent-chat__control-label")?.textContent).toContain("Suggest");
  expect(query<HTMLButtonElement>('button[aria-label="Add attachment"]')?.disabled).toBe(true);

  textarea.value = "hello";
  textarea.dispatchEvent(new InputEvent("beforeinput", { bubbles: true }));
  textarea.dispatchEvent(new InputEvent("input", { bubbles: true }));
  textarea.dispatchEvent(new FocusEvent("blur", { bubbles: true }));
  expect(onTypingChange).toHaveBeenNthCalledWith(1, true, "hello", 5);
  expect(onTypingChange).toHaveBeenLastCalledWith(false);
});

beforeEach(() => {
  onTestFinished(installChatComposerPickerDismissal(document));
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
});

afterEach(() => resetComposerFixture());

it("keeps offline outbox rows editable across connection and sending updates", async () => {
  const {
    container,
    query,
    props: initial,
  } = renderComposer({
    draft: "A draft",
    queue: [
      { id: "a", text: "first", createdAt: 1, sendState: "waiting-idle" },
      { id: "b", text: "second", createdAt: 2, sendState: "waiting-idle" },
    ],
  });
  const assertState = (offline: boolean, sending: boolean) =>
    expect([
      query(".agent-chat__input--offline") !== null,
      query(".chat-send-btn--sending") !== null,
      query(".chat-queue__item--reconnect") !== null,
    ]).toEqual([offline, sending, offline]);
  await waitForSolid(() => expect(query(".chat-queue__item")).not.toBeNull());
  assertState(false, false);
  renderComposerInto(container, { ...initial, offline: true, sending: true });
  assertState(true, true);
  await waitForSolid(() =>
    expect(container.querySelectorAll(".chat-queue__badge--reconnect")).toHaveLength(2),
  );
  renderComposerInto(container, { ...initial, offline: true });
  assertState(true, false);
  expect(query(".agent-chat__composer-status-band")).toBeNull();
  expect(query<HTMLTextAreaElement>("textarea")?.disabled).toBe(false);
  expect(button(container, t("chat.runControls.sendMessage")).disabled).toBe(false);
  renderComposerInto(container, initial);
  assertState(false, false);
});

it("shows actionable connecting guidance in a visible status region", () => {
  const { container, query } = renderComposer({
    realtimeTalkActive: true,
    realtimeTalkStatus: "connecting",
    realtimeTalkDetail: microphoneGuidance,
    onToggleRealtimeTalk: vi.fn(),
  });
  const pending = query('.agent-chat__talk-status[role="status"]');
  expect(pending?.textContent).toContain(microphoneGuidance);
  expect(pending?.closest(".sr-only")).toBeNull();
  expect(query('[role="alert"]')).toBeNull();
  expect(button(container, t("chat.composer.stopVoiceInput")).disabled).toBe(false);
});

it("shows dictation starting at once and microphone guidance only when access is slow", async () => {
  await import("./components/composer-dictation-status.tsx");
  await import("./composer-dictation-session.ts");
  const open = mockMicrophone().mockReturnValue(new Promise(() => {}));
  const dismissRecovery = vi.fn();
  const { container, query } = await mountTalk(
    { transcription: { ready: true } },
    {
      realtimeTalkStatus: "error",
      realtimeTalkDetail: "The selected microphone is unavailable",
      onUseSystemDefaultMicrophone: vi.fn(),
      onDismissRealtimeTalkError: dismissRecovery,
    },
    true,
  );
  await vi.advanceTimersByTimeAsync(0);
  voiceButton(container).click();
  expect(dismissRecovery).toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(800);
  expect(open).toHaveBeenCalledOnce();
  const starting = query('.agent-chat__dictation-status[role="status"]');
  expect(starting?.textContent).toBe(t("chat.composer.dictationStarting"));
  expect(
    starting?.querySelector('.agent-chat__voice-activity[data-status="connecting"]'),
  ).not.toBeNull();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(query('.agent-chat__dictation-status[role="status"]')?.textContent).toBe(
    microphoneGuidance,
  );
});

it("clears a live whitespace draft when the last rendered draft was already empty", () => {
  let currentDraft = "  \n  ";
  const onDraftChange = vi.fn((next: string) => {
    currentDraft = next;
  });
  const { textarea } = renderComposer({
    draft: "",
    getDraft: () => currentDraft,
    onDraftChange,
  });
  textarea.value = currentDraft;
  textarea.dispatchEvent(new FocusEvent("blur", { bubbles: true }));

  expect([currentDraft, textarea.value]).toEqual(["", ""]);
  expect(onDraftChange).toHaveBeenLastCalledWith("", undefined);
  expect(textarea.matches(":placeholder-shown")).toBe(true);
});

it.each([true, false])(
  "keeps the unsaved row edit visible and cancellable (source retained: %s)",
  async (retained) => {
    const onCancel = vi.fn();
    const source = { id: "queued", text: "original queued text", createdAt: 1 };
    const { query } = renderComposer({
      draft: "select this composer text",
      queue: retained ? [source] : [],
      queuedEdit: {
        editingId: "queued",
        editingText: "unsaved queued edit",
        source,
        onCancel,
      },
    });
    const editor = () => query<HTMLTextAreaElement>(".chat-queue__edit-input");
    await waitForSolid(() => expect(editor()?.value).toBe("unsaved queued edit"));
    query(".agent-chat__composer-combobox textarea")?.dispatchEvent(
      new MouseEvent("dblclick", { bubbles: true }),
    );
    expect(onCancel).not.toHaveBeenCalled();
    expect(editor()?.value).toBe("unsaved queued edit");
    editor()?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(onCancel).toHaveBeenCalledOnce();
  },
);

it("releases layout observation when a banner replaces the input", async () => {
  vi.useFakeTimers();
  const { container, props: initial } = renderComposer({}, true);
  const input = container.querySelector<HTMLElement>(".agent-chat__input")!;
  let top = 100;
  vi.spyOn(input, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, top, 400, 48));
  window.dispatchEvent(new Event("resize"));
  await vi.advanceTimersByTimeAsync(20);
  expect(input.style.getPropertyValue("--chat-composer-popover-max-height")).toBe("72px");

  renderComposerInto(container, {
    ...initial,
    disabledBanner: { kind: "composer-replacement", text: "This session is archived." },
  });
  expect(container.querySelector(".agent-chat__input")).toBeNull();
  top = 200;
  window.dispatchEvent(new Event("resize"));
  await vi.advanceTimersByTimeAsync(20);
  expect(input.style.getPropertyValue("--chat-composer-popover-max-height")).toBe("72px");

  renderComposerInto(container, initial);
  const replacement = container.querySelector<HTMLElement>(".agent-chat__input")!;
  expect(replacement).not.toBe(input);
  vi.spyOn(replacement, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 300, 400, 48));
  window.dispatchEvent(new Event("resize"));
  await vi.advanceTimersByTimeAsync(20);
  expect(replacement.style.getPropertyValue("--chat-composer-popover-max-height")).toBe("272px");
  expect(input.style.getPropertyValue("--chat-composer-popover-max-height")).toBe("72px");
});

it("replaces the composer with the archived-session notice", async () => {
  const onAction = vi.fn();
  const onAbort = vi.fn();
  const { query } = renderComposer({
    canSend: false,
    canAbort: true,
    onAbort,
    gatewayQuestionPrompts: [{ ...questionPrompt("pending", "Continue?"), sessionKey: "main" }],
    messages: [
      {
        role: "assistant",
        openclawAsyncDelivery: {
          itemId: "audience",
          questions: [{ title: "Which audience?" }],
        },
      },
    ],
    onAsyncQuestionSubmit: vi.fn(async () => true),
    disabledBanner: {
      kind: "composer-replacement",
      text: "This session is archived. Unarchive it to continue the conversation.",
      actionLabel: "Unarchive",
      onAction,
    },
  });

  await waitForSolid(() =>
    expect(query(".agent-chat__disabled-banner")?.textContent).toContain(
      "This session is archived.",
    ),
  );
  const banner = query(".agent-chat__disabled-banner");
  expect(
    query(
      ".agent-chat__input, textarea, openclaw-chat-question-panel, .agent-chat__typing-indicator--outside",
    ),
  ).toBeNull();
  banner?.querySelector<HTMLButtonElement>("button")?.click();
  expect(onAction).toHaveBeenCalledOnce();
  const stop = query<HTMLButtonElement>(`[aria-label="${t("chat.runControls.stop")}"]`);
  expect(stop).not.toBeNull();
  stop?.click();
  expect(onAbort).toHaveBeenCalledOnce();
});

it.each([
  ["read-only", "This session is read-only.", false],
  ["placement", "Preparing workspace…", true],
] as const)("shows the %s reason beside a disabled draft", (_name, reason, busy) => {
  const { query } = renderComposer({
    canSend: false,
    disabledReason: reason,
    draft: "Keep this draft",
    ...(busy
      ? { disabledReasonTone: "info" as const, disabledReasonBusy: true }
      : { offline: true }),
  });
  expect(query("textarea")).toMatchObject({ disabled: true });
  expect(query(`button[aria-label="${t("chat.composer.dismissVoiceInputError")}"]`)).toBeNull();
  if (busy) {
    expect(query(".agent-chat__input")?.getAttribute("aria-busy")).toBe("true");
    const status = query('.agent-chat__composer-status[data-tone="info"]');
    expect(status?.textContent).toContain(reason);
    expect(status?.querySelector(".btn__spinner")).not.toBeNull();
  } else {
    expect(query(".agent-chat__composer-status-band")?.textContent).toContain(reason);
    expect(query(".agent-chat__disabled-banner")).toBeNull();
    expect(query(".agent-chat__input")).not.toBeNull();
  }
});

it("keeps send and dictation distinct for attachment-only drafts", () => {
  const onToggleRealtimeTalk = vi.fn();
  const { container, props: initial } = renderComposer({
    attachments: [{ id: "image-1", mimeType: "image/png", fileName: "proof.png" }],
    onToggleRealtimeTalk,
  });

  button(container, t("chat.runControls.sendMessage")).click();
  expect(initial.onSend).toHaveBeenCalledOnce();
  expect(onToggleRealtimeTalk).not.toHaveBeenCalled();
  expect(voiceButton(container)).not.toBeNull();
});

it.each(["insert", "dismiss"])(
  "offers recovered dictation without typing or sending (%s)",
  async (action) => {
    const recording = { recordingId: "recording", text: "Recovered notes" };
    let pending = true;
    const request = vi.fn(async (_method: string) => ({ status: "ready", text: recording.text }));
    const commits: [string, string | undefined][] = [];
    const discard = vi.fn(async () => {
      pending = false;
      return true;
    });
    const onTypingChange = vi.fn();
    const view = renderComposer(
      {
        draft: "A typed draft",
        gatewayClient: {
          request,
          connected: true,
          connectionGeneration: 1,
        } as unknown as GatewayBrowserClient,
        dictationRecovery: {
          sessionId: "session-id",
          scopeIdentity: "scope",
          list: async () => (pending ? [recording.recordingId] : []),
          track: async () => true,
          async commit(id, prepare) {
            const next = prepare("A typed draft");
            commits.push([id, next]);
            if (next) {
              pending = false;
              return "saved";
            }
            return undefined;
          },
          discard,
        },
        onTypingChange,
      },
      true,
    );
    getChatComposerState(view.props.paneId).updatePresentation((current) => {
      current.dictationError = t("chat.composer.dictationDisconnected");
    });
    const insertButton = () =>
      Array.from(view.container.querySelectorAll("button")).find(
        (candidate) =>
          candidate.textContent?.trim() === t("chat.composer.dictationInsertRecovered"),
      );
    await vi.waitFor(() => expect(insertButton()).toBeDefined());
    expect(request).toHaveBeenCalledWith("talk.dictation.recovery", {
      sessionKey: "main",
      recordingId: recording.recordingId,
    });
    expect(view.textarea.value).toBe("A typed draft");
    expect(view.props.onDraftChange).not.toHaveBeenCalled();
    expect(view.container.textContent).toContain(t("chat.composer.dictationRecovered"));
    expect(view.container.textContent).not.toContain(t("chat.composer.dictationDisconnected"));

    view.textarea.focus();
    onTypingChange.mockClear();
    if (action === "insert") {
      const pointerFocus = new MouseEvent("mousedown", {
        bubbles: true,
        cancelable: true,
        button: 0,
      });
      insertButton()?.dispatchEvent(pointerFocus);
      expect(pointerFocus.defaultPrevented).toBe(true);
      insertButton()?.click();
    } else {
      const dismiss = Array.from(view.container.querySelectorAll("button")).find(
        (candidate) => candidate.textContent?.trim() === t("common.dismiss"),
      );
      expect(dismiss).toBeDefined();
      dismiss?.click();
    }
    await vi.waitFor(() => expect(insertButton()).toBeUndefined());
    expect(view.container.textContent).not.toContain(t("chat.composer.dictationRecovered"));
    expect(commits).toEqual(
      action === "insert"
        ? [
            [recording.recordingId, undefined],
            [recording.recordingId, "A typed draft\n\nRecovered notes"],
          ]
        : [[recording.recordingId, undefined]],
    );
    if (action === "dismiss") {
      expect(discard).toHaveBeenCalledExactlyOnceWith(recording.recordingId);
    } else {
      expect(discard).not.toHaveBeenCalled();
      expect(view.container.textContent).not.toContain(t("chat.composer.dictationDisconnected"));
    }
    expect(
      request.mock.calls.filter(([method]) => method === "talk.dictation.recovery"),
    ).toHaveLength(1);
    expect(view.props.onSend).not.toHaveBeenCalled();
    expect(onTypingChange).not.toHaveBeenCalled();
  },
);

async function mountRecordedDictation(draft: string, fresh = false) {
  const processor = vi.spyOn(MockDictationAudioContext.prototype, "createScriptProcessor");
  mockMicrophone().mockResolvedValue(audioFixture().stream);
  vi.stubGlobal("AudioContext", MockDictationAudioContext);
  const view = await mountTalk(
    { transcription: { ready: true } },
    {
      draft,
      dictationIncludeAudio: true,
      selectedSession: {
        key: "main",
        sessionId: fresh ? undefined : "established",
        kind: "direct",
        updatedAt: 1,
        modelProvider: "voice",
        model: "example",
      },
      modelCatalog: [
        {
          provider: "voice",
          id: "example",
          name: "Example",
          available: true,
          dictationAudio: true,
        },
      ],
    },
    true,
  );
  view.textarea.setSelectionRange(0, draft.length);
  const status = () => view.query(".agent-chat__dictation-delivery")?.textContent;
  voiceButton(view.container).click();
  await vi.waitFor(() => expect(processor).toHaveBeenCalledOnce());
  const frame = () =>
    processor.mock.results[0]?.value.onaudioprocess?.({
      inputBuffer: { getChannelData: () => new Float32Array(4096) },
    });
  frame();
  await vi.waitFor(() =>
    expect(view.query(".agent-chat__dictation-phase--listening")).not.toBeNull(),
  );
  return { view, status, frame };
}

it.each([
  { draft: "", partial: "", audio: true },
  { draft: "", partial: "", audio: false, fresh: true },
  { draft: "old draft", partial: "", audio: false },
  { draft: "", partial: "/help", audio: false },
])("matches direct Send to the live label for %j", async ({ draft, partial, audio, fresh }) => {
  const { view, status } = await mountRecordedDictation(draft, fresh);
  if (partial) {
    for (const [listener] of view.addEventListener.mock.calls) {
      listener({
        type: "event",
        event: "talk.event",
        payload: { transcriptionSessionId: "dictation-1", type: "partial", text: partial },
      });
    }
    await vi.waitFor(() => expect(view.textarea.value).toBe(partial));
  }
  expect(status()).toContain(
    !audio
      ? t("chat.composer.dictationAudioUnavailable")
      : t("chat.composer.dictationAudioAttached"),
  );
  button(view.container, t("chat.runControls.send")).click();
  await vi.waitFor(() =>
    expect(view.request).toHaveBeenCalledWith(
      "talk.session.close",
      { sessionId: "dictation-1" },
      { timeoutMs: null },
    ),
  );
  for (const [listener] of view.addEventListener.mock.calls) {
    for (const payload of [
      { type: "transcript", text: "Same transcript", final: true },
      { type: "close", reason: "completed" },
    ]) {
      listener({
        type: "event",
        event: "talk.event",
        payload: { transcriptionSessionId: "dictation-1", ...payload },
      });
    }
  }
  await vi.waitFor(() => expect(view.props.onSend).toHaveBeenCalledOnce());
  expect(view.props.draft).toBe("Same transcript");
  if (!audio) {
    expect(view.props.onSend).toHaveBeenCalledWith(undefined, expect.any(MouseEvent));
  } else {
    expect(view.props.onSend).toHaveBeenCalledWith(
      undefined,
      expect.any(MouseEvent),
      expect.stringMatching(/^UklGR/),
    );
  }
});

it("shows direct Send audio eligibility while listening and drops it at the clip limit", async () => {
  const { view, status, frame } = await mountRecordedDictation("");
  await vi.waitFor(() => expect(status()).toContain(t("chat.composer.dictationAudioAttached")));
  renderComposerInto(view.container, { ...view.props, modelCatalog: [] });
  expect(status()).toContain(t("chat.composer.dictationAudioUnavailable"));
  renderComposerInto(view.container, view.props);
  expect(status()).toContain(t("chat.composer.dictationAudioAttached"));
  for (let i = 1; i < 59; i++) {
    frame();
  }
  await vi.waitFor(() => expect(status()).toContain(t("chat.composer.dictationAudioUnavailable")));
  expect(view.props.onSend).not.toHaveBeenCalled();
});

it("automatically includes unchanged dictation only on eligible sessions", async () => {
  const selectedSession = {
    key: "main",
    sessionId: "established",
    kind: "direct" as const,
    updatedAt: 1,
    modelProvider: "voice",
    model: "example",
  };
  let connectedOwner = true;
  const view = renderComposer({
    dictationIncludeAudio: true,
    recordingOwnerIsCurrent: () => connectedOwner,
    draft: "Transcript",
    selectedSession,
    modelCatalog: [
      {
        provider: "voice",
        id: "example",
        name: "Example",
        available: true,
        dictationAudio: true,
        agentRuntime: { id: "openclaw", source: "implicit" },
        runtimeChoices: [{ agentRuntime: { id: "codex", source: "model" }, available: true }],
      },
    ],
  });
  const state = getChatComposerState(view.props.paneId);
  const record = createComposerDictationOptions(
    view.props,
    state,
    state.microphonePicker!,
    vi.fn(),
  ).onRecording;
  expect(record).toBeDefined();
  record?.(view.props.draft, "audio");
  const status = () => view.query(".agent-chat__dictation-delivery")?.textContent;
  await waitForSolid(() => expect(status()).toContain(t("chat.composer.dictationAudioAttached")));
  for (const session of [
    { ...selectedSession, sessionId: undefined },
    { ...selectedSession, agentRuntime: { id: "codex", source: "session" as const } },
    { ...selectedSession, thinkingLevel: "persistent" },
    { ...selectedSession, invitedAccess: "send" as const, sharingRole: "member" as const },
  ]) {
    renderComposerInto(view.container, { ...view.props, selectedSession: session });
    expect(view.container.textContent).toContain(t("chat.composer.dictationAudioUnavailable"));
  }
  renderComposerInto(view.container, {
    ...view.props,
    selectedSession: { ...selectedSession, sharingRole: "owner" },
  });
  expect(status()).toContain(t("chat.composer.dictationAudioAttached"));
  view.textarea.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
  );
  expect(view.props.onSend).toHaveBeenCalledWith(undefined, expect.any(KeyboardEvent), "audio");
  renderComposerInto(view.container, { ...view.props, sending: true });
  expect(status()).toBe("");
  view.textarea.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
  );
  expect(view.props.onSend).toHaveBeenCalledTimes(1);
  expect(state.presentation.recording?.audio).toBe("audio");
  renderComposerInto(view.container, {
    ...view.props,
    sending: true,
    submitPending: true,
    canSend: false,
  });
  view.textarea.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
  );
  expect(state.presentation.queuedSubmit).toBeNull();
  renderComposerInto(view.container, { ...view.props, sending: false });
  expect(status()).toContain(t("chat.composer.dictationAudioAttached"));
  renderComposerInto(view.container, {
    ...view.props,
    selectedSession: { ...selectedSession, modelProvider: "other" },
  });
  expect(view.container.textContent).toContain(t("chat.composer.dictationAudioUnavailable"));
  renderComposerInto(view.container, {
    ...view.props,
    selectedSession: {
      ...selectedSession,
      placement: createActiveSessionPlacement(),
    },
  });
  expect(view.container.textContent).toContain(t("chat.composer.dictationAudioUnavailable"));
  connectedOwner = false;
  renderComposerInto(view.container, { ...view.props, selectedSession: { ...selectedSession } });
  expect(status()).toContain(t("chat.composer.dictationAudioUnavailable"));
  renderComposerInto(view.container, { ...view.props, sending: true, draft: "Follow-up" });
  view.textarea.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
  );
  expect(view.props.onSend).toHaveBeenCalledTimes(2);
  expect(view.props.onSend).toHaveBeenLastCalledWith(undefined, expect.any(KeyboardEvent));
});

it("discards audio on edit even if the original transcript is typed back", async () => {
  const view = renderComposer({ dictationIncludeAudio: true, draft: "Transcript" });
  const state = getChatComposerState(view.props.paneId);
  const options = (enabled: boolean) =>
    createComposerDictationOptions(
      { ...view.props, dictationIncludeAudio: enabled },
      state,
      state.microphonePicker!,
      vi.fn(),
    );
  expect(options(false).onRecording).toBeUndefined();
  options(true).onRecording?.("Transcript", "audio");
  await waitForSolid(() => expect(state.presentation.recording?.audio).toBe("audio"));
  for (const value of ["Edited", "Transcript"]) {
    view.textarea.value = value;
    view.textarea.dispatchEvent(new Event("input", { bubbles: true }));
  }
  await waitForSolid(() => expect(state.presentation.recording).toBeUndefined());
  view.textarea.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
  );
  expect(view.props.onSend).toHaveBeenCalledExactlyOnceWith(undefined, expect.any(KeyboardEvent));
});

it("keeps the dictation button stable when tapped and blocks Talk while recording", async () => {
  const processor = vi.spyOn(MockDictationAudioContext.prototype, "createScriptProcessor");
  mockMicrophone().mockResolvedValue(audioFixture().stream);
  vi.stubGlobal("AudioContext", MockDictationAudioContext);
  const { container, query, request } = await mountTalk(
    { realtime: { ready: true }, transcription: { ready: true } },
    {},
    true,
  );
  const talk = () => query(`button[aria-label="${t("chat.composer.realtimeTalkCapability")}"]`);
  expect(talk()).not.toBeNull();
  const mic = voiceButton(container);
  mic.click();
  await vi.waitFor(() =>
    expect(request).toHaveBeenCalledWith("talk.session.create", expect.anything()),
  );
  expect(button(container, t("chat.composer.dictationStopAndKeep"))).toBe(mic);
  expect(talk()).toBeNull();
  await vi.waitFor(() => expect(processor).toHaveBeenCalledOnce());
  expect(query(".agent-chat__dictation-phase--listening")).toBeNull();
  processor.mock.results[0]?.value.onaudioprocess?.({
    inputBuffer: { getChannelData: () => new Float32Array(4096) },
  });
  await vi.waitFor(() => expect(query(".agent-chat__dictation-phase--listening")).not.toBeNull());
});

it.each([
  {
    partial: "new words",
    expectedDraft: "Before new words after",
    recovery: "Text kept in your draft.",
  },
  {
    partial: "",
    expectedDraft: "Before after",
    recovery: "Check microphone access and transcription settings, then try again.",
  },
])(
  "reports what happened to the draft when dictation fails after partial %j",
  async ({ partial, expectedDraft, recovery }) => {
    const processor = vi.spyOn(MockDictationAudioContext.prototype, "createScriptProcessor");
    mockMicrophone().mockResolvedValue(audioFixture().stream);
    vi.stubGlobal("AudioContext", MockDictationAudioContext);
    const {
      container,
      query,
      textarea,
      addEventListener,
      props: owner,
    } = await mountTalk({ transcription: { ready: true } }, { draft: "Before after" }, true);
    textarea.setSelectionRange(6, 6);
    voiceButton(container).click();
    await vi.waitFor(() => expect(processor).toHaveBeenCalledOnce());
    processor.mock.results[0]?.value.onaudioprocess?.({
      inputBuffer: { getChannelData: () => new Float32Array(4096) },
    });
    await vi.waitFor(() => expect(query(".agent-chat__dictation-phase--listening")).not.toBeNull());
    const event = (payload: Record<string, unknown>) => {
      for (const [listener] of addEventListener.mock.calls) {
        listener({
          type: "event",
          event: "talk.event",
          payload: { transcriptionSessionId: "dictation-1", ...payload },
        });
      }
    };
    if (partial) {
      event({ type: "partial", text: partial });
      await vi.waitFor(() => expect(textarea.value).toBe(expectedDraft));
    }
    expect(owner.draft).toBe("Before after");
    event({ type: "error", message: "Local transcription failed." });
    await vi.waitFor(() => expect(owner.draft).toBe(expectedDraft));
    expect(textarea.value).toBe(expectedDraft);
    expect(textarea.readOnly).toBe(false);
    expect(owner.onSend).not.toHaveBeenCalled();
    expect(query('.agent-chat__composer-status-band[role="alert"]')?.textContent).toBe(
      "Local transcription failed. " + recovery,
    );
  },
);

it.each(["ArrowUp", "ArrowDown"])(
  "restores the selected draft after %s and dictation cancellation",
  async (key) => {
    mockMicrophone().mockResolvedValue(audioFixture().stream);
    vi.stubGlobal("AudioContext", MockDictationAudioContext);
    const draft = "Before original words after";
    const {
      container,
      textarea,
      request,
      addEventListener,
      props: owner,
    } = await mountTalk(
      { transcription: { ready: true } },
      { draft, onHistoryKeydown: () => false },
      true,
    );
    textarea.setSelectionRange(7, 21);
    voiceButton(container).click();
    await vi.waitFor(() =>
      expect(request).toHaveBeenCalledWith("talk.session.create", expect.anything()),
    );
    for (const [listener] of addEventListener.mock.calls) {
      listener({
        type: "event",
        event: "talk.event",
        payload: { transcriptionSessionId: "dictation-1", type: "partial", text: "new words" },
      });
    }
    await vi.waitFor(() => expect(textarea.value).toBe("Before new words after"));
    expect(textarea.readOnly).toBe(true);
    textarea.focus();
    textarea.setSelectionRange(10, 10);
    for (const pressed of [key, "Escape"]) {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: pressed, bubbles: true }));
    }
    await vi.waitFor(() => expect(textarea.readOnly).toBe(false));
    expect(textarea.value).toBe(draft);
    expect(owner.draft).toBe(draft);
    expect(owner.onSend).not.toHaveBeenCalled();
  },
);

it.each(["starting", "recording", "transcribing"])(
  "keeps the goal edit when Escape cancels %s dictation",
  async (phase) => {
    const processor = vi.spyOn(MockDictationAudioContext.prototype, "createScriptProcessor");
    mockMicrophone().mockResolvedValue(audioFixture().stream);
    vi.stubGlobal("AudioContext", MockDictationAudioContext);
    const draft = "Write a picnic checklist and include sunscreen.";
    const {
      container,
      query,
      textarea,
      request,
      addEventListener,
      props: owner,
    } = await mountTalk(
      { transcription: { ready: true } },
      {
        draft,
        goalDraftMode: {
          action: "edit",
          goalId: "picnic",
          previousDraft: { chatMessage: "" },
        },
        onGoalSubmit: vi.fn(async () => true),
      },
      true,
    );
    voiceButton(container).click();
    await vi.waitFor(() => expect(processor).toHaveBeenCalledOnce());
    if (phase !== "starting") {
      processor.mock.results[0]?.value.onaudioprocess?.({
        inputBuffer: { getChannelData: () => new Float32Array(4096) },
      });
      await vi.waitFor(() =>
        expect(query(".agent-chat__dictation-phase--listening")).not.toBeNull(),
      );
    } else {
      expect(query(".agent-chat__dictation-status")?.textContent).toContain(
        t("chat.composer.dictationStarting"),
      );
    }
    if (phase === "transcribing") {
      button(container, t("chat.composer.dictationStopAndKeep")).click();
      await vi.waitFor(() =>
        expect(query(".agent-chat__dictation-status[data-transcribing]")).not.toBeNull(),
      );
      await vi.waitFor(() =>
        expect(request).toHaveBeenCalledWith(
          "talk.session.close",
          { sessionId: "dictation-1" },
          { timeoutMs: null },
        ),
      );
    }
    textarea.focus();
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    if (phase === "transcribing") {
      for (const [listener] of addEventListener.mock.calls) {
        for (const payload of [
          { type: "transcript", text: "Late discarded words", final: true },
          { type: "close", reason: "completed" },
        ]) {
          listener({
            type: "event",
            event: "talk.event",
            payload: { transcriptionSessionId: "dictation-1", ...payload },
          });
        }
      }
      await vi.advanceTimersByTimeAsync(0);
    }
    await vi.waitFor(() => expect(textarea.readOnly).toBe(false));
    expect(query(".agent-chat__goal-mode")).not.toBeNull();
    expect(owner.goalDraftMode?.action).toBe("edit");
    expect(textarea.value).toBe(draft);
    expect(owner.draft).toBe(draft);
    expect(owner.onSend).not.toHaveBeenCalled();

    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await vi.waitFor(() => expect(query(".agent-chat__goal-mode")).toBeNull());
  },
);

it("does not discover microphones or start Talk when dictation is unavailable", async () => {
  const discover = vi
    .spyOn(realtimeTalkInput, "discoverRealtimeTalkInputs")
    .mockResolvedValue({ devices: [], permissionRequired: false, issue: null });
  const onToggleRealtimeTalk = vi.fn();
  const { container, query } = await mountTalk(
    { realtime: { ready: true }, transcription: { ready: false } },
    { onToggleRealtimeTalk },
  );
  const microphone = voiceButton(container);
  microphone.click();
  await vi.advanceTimersByTimeAsync(0);
  const dropdown = query(".chat-talk-input-picker");
  expect(dropdown?.hasAttribute("open")).toBe(false);
  expect(discover).not.toHaveBeenCalled();

  expect(onToggleRealtimeTalk).not.toHaveBeenCalled();
});

it("shows an actionable error status and returns the microphone to idle on startup failure", async () => {
  mockMicrophone().mockRejectedValue(new DOMException("blocked", "NotAllowedError"));
  const { container, query } = await mountTalk(
    { realtime: { ready: true }, transcription: { ready: true } },
    {},
    true,
  );

  const microphone = voiceButton(container);
  microphone.click();
  await vi.advanceTimersByTimeAsync(800);
  await vi.waitFor(() =>
    expect(query('.agent-chat__composer-status[data-tone="danger"]')).not.toBeNull(),
  );

  const status = query('.agent-chat__composer-status[data-tone="danger"]');
  expect(status?.getAttribute("role")).toBeNull();
  expect(status?.querySelector('[role="alert"]')?.textContent).toContain(
    t("chat.composer.microphonePermissionBlocked"),
  );
  expect(status?.textContent).toContain(t("chat.composer.dictationStartRecovery"));
  expect(query(".chat-send-btn--dictating")).toBeNull();
  expect(query(".chat-send-btn--voice")).not.toBeNull();
});

it("dismisses only the current dictation failure without changing the draft", async () => {
  const open = mockMicrophone().mockRejectedValue(new DOMException("blocked", "NotAllowedError"));
  const draft = "Keep this draft";
  const {
    container,
    query,
    textarea,
    props: currentProps,
  } = await mountTalk({ transcription: { ready: true } }, { draft }, true);
  const alert = () => query('.agent-chat__composer-status [role="alert"]');
  const failDictation = async () => {
    voiceButton(container).click();
    await vi.advanceTimersByTimeAsync(800);
    await vi.waitFor(() =>
      expect(alert()?.textContent).toContain(t("chat.composer.dictationStartRecovery")),
    );
  };

  await failDictation();
  const dismiss = button(alert()!, t("chat.composer.dismissVoiceInputError"));
  dismiss.focus();
  renderComposerInto(container, {
    ...currentProps,
    runStatus: {
      phase: "done",
      runId: "run-1",
      sessionKey: currentProps.sessionKey,
      occurredAt: 1,
    },
  });
  expect(document.activeElement).toBe(dismiss);
  dismiss.click();
  await vi.waitFor(() => expect(alert()).toBeNull());
  expect(textarea.value).toBe(draft);

  await failDictation();
  expect(open).toHaveBeenCalledTimes(2);
  const status = alert();
  const pending = t("chat.queue.connectionPending");
  renderComposerInto(container, {
    ...currentProps,
    disabledReason: pending,
    disabledReasonExpandable: true,
  });
  expect(alert()).toBe(status);
  expect(status?.textContent).toBe(pending);
  expect(status?.classList.contains("agent-chat__composer-status-band--wrap")).toBe(false);
  expect(status?.querySelector("button")).toBeNull();

  renderComposerInto(container, { ...currentProps, disabledReason: "Preparing workspace…" });
  expect(alert()).toBe(status);
  expect(status?.textContent).toBe("Preparing workspace…");
  expect(status?.classList.contains("agent-chat__composer-status-band--wrap")).toBe(false);

  renderComposerInto(container, currentProps);
  expect(alert()).toBe(status);
  expect(status?.textContent).toContain(t("chat.composer.dictationStartRecovery"));
  const restoredDismiss = button(status!, t("chat.composer.dismissVoiceInputError"));
  restoredDismiss.focus();
  expect(document.activeElement).toBe(restoredDismiss);
  restoredDismiss.click();
  await vi.waitFor(() => expect(alert()).toBeNull());
  expect(textarea.value).toBe(draft);
});

it("keeps every concurrent gateway question reachable", async () => {
  const { query } = renderComposer({
    sessionKey: "queue-test",
    gatewayQuestionPrompts: [
      questionPrompt("question-1", "First prompt"),
      questionPrompt("question-2", "Second prompt"),
    ],
  });

  const panel = query<ChatQuestionCard>("openclaw-chat-question-card")!;
  expect(panel.props!.model.questions[0]?.question).toBe("First prompt");
  expect(panel.props!.model.requestPosition).toEqual({ current: 1, total: 2 });

  panel.props!.onNextRequest?.();
  await waitForSolid(() => {
    const nextPanel = query<ChatQuestionCard>("openclaw-chat-question-card")!;
    expect(nextPanel.props!.model.questions[0]?.question).toBe("Second prompt");
    expect(nextPanel.props!.model.requestPosition).toEqual({ current: 2, total: 2 });
  });
});

it("keeps active fallback out of the composer and compaction overlay", () => {
  vi.spyOn(Date, "now").mockReturnValue(1_000);
  const { query } = renderComposer({
    fallbackStatus: {
      selected: "fireworks/minimax-m2p5",
      active: "deepinfra/moonshotai/Kimi-K2.5",
      attempts: ["fireworks/minimax-m2p5: rate limit"],
      occurredAt: 900,
    },
  });
  expect(query(".compaction-indicator, .chat-compaction")).toBeNull();
});
