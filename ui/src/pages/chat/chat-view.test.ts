/* @vitest-environment jsdom */

import { expectDefined } from "@openclaw/normalization-core";
import { createComponent, createSignal } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../../test/helpers/promise.js";
import type {
  GatewaySessionRow,
  ModelAuthStatusResult,
  ModelCatalogEntry,
  SessionsListResult,
} from "../../api/types.ts";
import { i18n, t } from "../../i18n/index.ts";
import type { ChatAttachment, ChatQueueItem, MessageGroup } from "../../lib/chat/chat-types.ts";
import { buildFallbackSlashCommands, replaceSlashCommands } from "../../lib/chat/commands.ts";
import type {
  SessionPatchOptions,
  SessionPatchResult,
  SessionPatchRoute,
} from "../../lib/sessions/patch.ts";
import { createSessionsListResult, sessionListResult } from "../../test-helpers/chat-model.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { sessionMutationGatewayHello } from "../../test-helpers/gateway-methods.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import { waitForFast } from "../../test-helpers/wait-for.ts";
import {
  registerChatAttachmentPayload as registerStoredChatAttachmentPayload,
  releaseChatAttachmentPayloads,
} from "./attachment-payload-store.ts";
import {
  getAttachmentMenuOption,
  renderAttachmentHarness,
  requireAttachmentInput,
  selectAttachmentMenuOption,
  selectFile,
} from "./chat-attachment-picker.test-support.ts";
import {
  createComposerContainer,
  createComposerControlsFixture,
} from "./chat-composer.test-support.ts";
import { makeChatHost } from "./chat-host.test-support.ts";
import { createChatHeaderState, renderModelControls } from "./chat-model-controls.test-support.ts";
import { createChatModelSetupBanner } from "./chat-model-setup.ts";
import { applyChatPendingInputs, getChatPendingInputs } from "./chat-pending-inputs.ts";
import { switchChatModel, switchChatSetting } from "./chat-session.ts";
import { nativeMessage, untimedMessage } from "./chat-thread-fixtures.test-support.ts";
import { groupMessages } from "./chat-thread-grouping.ts";
import * as chatThread from "./chat-thread.ts";
import { expectInlineImageOpened } from "./chat-view-media.test-support.ts";
import {
  authStatus,
  googleAuthProviders,
  subscriptionProfiles,
} from "./chat-view-model-auth.test-support.ts";
import { resetChatViewState } from "./chat-view-state.test-support.ts";
import {
  appendChatBubble,
  replaceSkillCommands,
  inputDraft,
  inputDraftAtEnd,
  keydownComposer,
  createReactiveDraftHarness,
  createSlashRerenderHarness,
  createReplyPane,
  createPasteEvent,
  createTestTranscript,
  disposeChatView,
  renderChatInto,
  renderChatView,
  getComposerTextarea,
  requireElement,
  waitForElement,
  stubAnimationFrames,
  createDragEvent,
  getChatModelSelect,
  getChatThinkingValue,
  getThinkingReasoningValueLabel,
  getThinkingSelect,
  getThinkingSlider,
  getThinkingSliderValues,
  itemAt,
  appendMessageActionFixture,
} from "./chat-view.test-helpers.ts";
import type { ChatProps } from "./chat-view.tsx";
import * as chatMessageConfirmation from "./components/chat-message-confirmation-view.tsx";
import { renderChatModelAccountControl } from "./components/chat-model-account-control.ts";
import { selectModelProvider } from "./components/chat-model-picker.test-support.tsx";
import { installChatComposerPickerDismissal } from "./components/chat-picker-overlay.ts";
import { resetThreadPresentation } from "./components/chat-thread-interactions.ts";
import {
  flushDeferredRowPrune,
  installTranscriptDomMocks,
  resetTranscriptTestDom,
} from "./components/chat-transcript.test-support.ts";
import { ChatWelcome } from "./components/chat-welcome.tsx";
import { loadNoticeContent } from "./system-notice-kinds.ts";
import { RealtimeTalkLevelSignal } from "./talk/level.ts";

await loadNoticeContent.preload();

const registeredAttachmentPayloads = new Map<
  string,
  ReturnType<typeof registerStoredChatAttachmentPayload>
>();

function registerChatAttachmentPayload(
  params: Parameters<typeof registerStoredChatAttachmentPayload>[0],
) {
  const attachment = registerStoredChatAttachmentPayload(params);
  registeredAttachmentPayloads.set(attachment.id, attachment);
  return attachment;
}

function createMessageEntry(key: string, message: unknown): MessageGroup["messages"][number] {
  const [group] = groupMessages([{ kind: "message", key, message }]);
  if (group?.kind !== "group") {
    throw new Error("expected a prepared message group");
  }
  return expectDefined(group.messages[0], "Prepared message entry");
}

function createOpenAiModelCatalog(): ModelCatalogEntry[] {
  return [
    { id: "gpt-5.4", name: "GPT-5.4", provider: "openai" },
    { id: "gpt-5.5", name: "GPT-5.5", provider: "openai" },
  ];
}

function requireFirstAttachmentsChange(
  onAttachmentsChange: ReturnType<typeof vi.fn>,
): ChatAttachment[] {
  const [call] = onAttachmentsChange.mock.calls;
  if (!call) {
    throw new Error("expected attachments change call");
  }
  const [attachments] = call;
  if (!Array.isArray(attachments)) {
    throw new Error("expected attachments array");
  }
  return attachments as ChatAttachment[];
}

beforeEach(() => {
  onTestFinished(installChatComposerPickerDismissal(document));
  installTranscriptDomMocks();
  vi.spyOn(chatThread, "getExpandedToolCards").mockReturnValue(new Map<string, boolean>());
  vi.spyOn(chatThread, "getExpandedUserMessages").mockReturnValue(new Map<string, boolean>());
  vi.spyOn(chatThread, "syncToolCardExpansionState").mockImplementation(() => undefined);
});

function createSessionsResultFromRows(sessions: GatewaySessionRow[]): SessionsListResult {
  return sessionListResult(0, sessions, {
    modelProvider: "openai",
    model: "gpt-5",
    contextTokens: null,
  });
}

function createSettingsLaneHost(patch: SessionPatchRoute) {
  const host = makeChatHost({
    requestHandlers: {},
    sessionKey: "main",
    chatModelSwitchPromises: {},
    sessionsResult: createSessionsResultFromRows([
      {
        key: "main",
        agentId: "main",
        sessionId: "main",
        kind: "direct",
        updatedAt: 1,
        model: "claude-fable-5",
        modelProvider: "anthropic",
        thinkingLevel: "high",
        fastMode: false,
        effectiveFastMode: false,
      },
    ]),
  });
  vi.spyOn(host.sessions, "patch").mockImplementation(patch);
  onTestFinished(() => host.sessions.dispose());
  return host;
}

function createReasoningHeaderState(options: { models: ModelCatalogEntry[] }) {
  const result = createChatHeaderState({
    model: "gpt-5.5",
    modelProvider: "openai",
    models: options.models,
    thinkingDefault: "high",
  });
  result.state.sessionsResult = createSessionsListResult({
    defaultsModel: "gpt-5.5",
    defaultsProvider: "openai",
    defaultsThinkingDefault: "high",
    defaultsThinkingLevels: [
      { id: "low", label: "low" },
      { id: "high", label: "high" },
    ],
  });
  return result;
}

describe("chat typing status", () => {
  it.each([
    {
      actors: [{ id: "ayaan", label: "Ayaan" }],
      expectedText: "Ayaan is typing…",
      expectedAvatars: 1,
    },
    {
      actors: [
        { id: "ayaan", label: "Ayaan" },
        { id: "liam", label: "Liam" },
        { id: "maya", label: "Maya" },
        { id: "zoe", label: "Zoe" },
      ],
      expectedText: "Ayaan, Liam, Maya, Zoe are typing…",
      expectedAvatars: 4,
    },
  ])(
    "renders $expectedText in the transcript",
    async ({ actors, expectedText, expectedAvatars }) => {
      await import("./components/chat-typing-indicator.tsx");
      const container = renderChatView({ typingActors: actors });
      await waitForSolid(() =>
        expect(container.querySelector(".agent-chat__typing-indicator--outside")).not.toBeNull(),
      );
      const indicator = container.querySelector(".agent-chat__typing-indicator--outside");

      expect(indicator?.closest('[data-virtual-row-key="presence:typing"]')).not.toBeNull();
      expect(indicator?.closest(".agent-chat__composer-shell")).toBeNull();
      expect(indicator?.querySelectorAll("[role=img]")).toHaveLength(expectedAvatars);
      expect(indicator?.querySelectorAll(".agent-chat__typing-state")).toHaveLength(
        Math.min(2, actors.length),
      );
      expect(
        indicator?.querySelector(".agent-chat__typing-bubble")?.getAttribute("aria-hidden"),
      ).toBe("true");
      expect(indicator?.textContent).toContain(expectedText);
    },
  );
});

describe("retained input navigation", () => {
  it("keeps an empty filtered page navigable without blocking an independent send", async () => {
    const sessionKey = "agent:main:hidden-page";
    const sessionId = "hidden-page-session";
    const olderPage = {
      total: 21,
      items: [
        {
          id: "older-visible",
          acceptedAt: 1,
          state: "interrupted" as const,
          message: { role: "user", content: "Older visible input" },
        },
      ],
    };
    const historyState = makeChatHost({
      sessionKey,
      currentSessionId: sessionId,
      requestHandlers: { "chat.history": () => ({ sessionId, pendingInputs: olderPage }) },
    });
    applyChatPendingInputs(historyState, { total: 21, items: [], nextBefore: 2 });
    const onSend = vi.fn();
    const container = renderChatView({
      historyState,
      sessionKey,
      draft: "Independent work",
      getDraft: () => "Independent work",
      onSend,
    });
    const earlier = await waitForSolid(() =>
      expectDefined(
        [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
          button.textContent?.includes(t("chat.pendingInputs.earlier")),
        ),
        "earlier pending-input navigation",
      ),
    );
    expect(earlier.disabled).toBe(false);
    const send = expectDefined(
      container.querySelector<HTMLButtonElement>('button[aria-label="Send message"]'),
      "send button",
    );
    expect(send.disabled).toBe(false);
    send.click();
    expect(onSend).toHaveBeenCalledOnce();
    earlier.click();
    await vi.dynamicImportSettled();
    await vi.waitFor(() => expect(getChatPendingInputs(historyState)?.page).toEqual(olderPage));
    expect(historyState.request).toHaveBeenCalledWith(
      "chat.history",
      expect.objectContaining({ pendingBefore: 2 }),
    );
    expect(historyState.chatMessages).toEqual([]);
  });

  it("keeps the queue's announcement region ready before the first message waits", () => {
    const container = renderChatView({ messages: [], queue: [] });
    const region = container.querySelector('.chat-queue-live[aria-live="polite"]');
    expect(region).not.toBeNull();
    expect(region?.childElementCount).toBe(0);
  });

  it("hides the retained queue copy represented by pending custody without hiding an identical new send", async () => {
    const historyState = makeChatHost({ currentSessionId: "retained-input-session" });
    const message = {
      role: "user",
      content: "Check the deployment notes",
      timestamp: 100,
      idempotencyKey: "retained-run:user",
    };
    applyChatPendingInputs(historyState, {
      total: 1,
      items: [
        {
          id: "retained-input",
          runId: "retained-run",
          acceptedAt: 100,
          state: "queued",
          message,
        },
      ],
    });
    const queue = ["before", "retained", "new"].map((id, index) => ({
      id,
      text: message.content,
      createdAt: 100 + index,
      sendRunId: `${id}-run`,
      sendState: "waiting-reconnect" as const,
    }));
    const onQueueRemove = vi.fn();
    const onQueueMove = vi.fn();
    const container = renderChatView({
      historyState,
      messages: [],
      queue,
      onQueueRemove,
      onQueueMove,
    });

    await vi.dynamicImportSettled();
    await waitForSolid(() =>
      expect(container.querySelectorAll(".chat-queue__item")).toHaveLength(2),
    );
    const rows = container.querySelectorAll(".chat-queue__item");
    expect([...rows].map((row) => row.getAttribute("data-chat-queue-item"))).toEqual([
      "before",
      "new",
    ]);
    expect(rows[0]?.closest('[aria-live="polite"]')?.classList).toContain("chat-queue-live");
    const grips = [...container.querySelectorAll<HTMLButtonElement>(".chat-queue__grip")];
    expect(grips).toHaveLength(2);
    expect(grips.every((grip) => grip.disabled)).toBe(true);
    grips[1]?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    expect(onQueueMove).not.toHaveBeenCalled();
    rows[1]?.querySelector<HTMLButtonElement>(".chat-queue__remove")?.click();
    expect(onQueueRemove).toHaveBeenCalledWith("new");
    expect(queue).toHaveLength(3);
  });
});

describe("direct thread avatar mode", () => {
  function sessionsListWithKind(sessionKey: string, kind: "direct" | "group" | "global") {
    return {
      ts: 0,
      path: "",
      count: 1,
      defaults: { modelProvider: "openai", model: "gpt-5.5", contextTokens: 200_000 },
      sessions: [{ key: sessionKey, kind, updatedAt: 1 }],
    };
  }

  const labeledHistory = [
    { role: "user", content: "hi", timestamp: 1 },
    { role: "assistant", content: "hello", timestamp: 2 },
    { role: "user", content: "me too", senderLabel: "Mario", timestamp: 3 },
  ];

  const globalHost = {
    agentsList: { defaultId: "work", mainKey: "main", scope: "global" as const },
    hello: null,
  };
  const message = [{ role: "user", content: "hi", timestamp: 1 }] satisfies ChatProps["messages"];
  const avatarCase = (sessionKey: string, direct: boolean, overrides: Partial<ChatProps> = {}) => ({
    props: { sessionKey, messages: message, ...overrides },
    direct,
  });

  it.each([
    [
      "keeps avatars in direct sessions when the gateway attributes identities",
      [
        avatarCase("kind-direct", false, {
          sessions: sessionsListWithKind("kind-direct", "direct"),
          messages: labeledHistory,
          userId: "profile-1",
        }),
      ],
    ],
    [
      "classifies global-scope main aliases without a listed global row",
      [avatarCase("agent:work:main", false, { sessionHost: globalHost })],
    ],
    [
      "keeps avatars when a forwarded cross-session message joins a direct thread",
      [
        avatarCase("kind-direct", false, {
          sessions: sessionsListWithKind("kind-direct", "direct"),
          messages: [
            { role: "user", content: "hi", timestamp: 1 },
            {
              role: "assistant",
              content: "forwarded report",
              timestamp: 2,
              senderLabel: "Forwarded from scout",
              senderSession: { sessionKey: "agent:scout:main", agentId: "scout" },
              provenance: {
                kind: "inter_session",
                sourceSessionKey: "agent:scout:main",
                sourceTool: "sessions_send",
              },
            },
          ],
        }),
      ],
    ],
  ])("%s", (_name, cases) => {
    for (const { props, direct } of cases) {
      const container = renderChatView(props);
      expect(
        requireElement(container, ".chat-thread", "chat thread").classList.contains(
          "chat-thread--direct",
        ),
      ).toBe(direct);
    }
  });
});

describe("chat code-block copy", () => {
  it("does not decode unmarked raw data-code payloads that start with the block-art prefix", async () => {
    const payload = 'openclaw:block-art-code:"literal"';
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const container = renderChatView();
    const thread = requireElement(container, ".chat-thread", "chat thread");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "code-block-copy";
    button.dataset.code = payload;
    thread.appendChild(button);

    button.click();
    await Promise.resolve();

    expect(writeText).toHaveBeenCalledWith(payload);
  });
});

describe("chat transcript rendering", () => {
  it("refreshes cached inline reply handlers when the callback identity changes", async () => {
    vi.spyOn(Date, "now").mockReturnValue(60_000);
    const transcript = createTestTranscript();
    const firstReply = vi.fn();
    const currentReply = vi.fn();
    const message = { role: "assistant", content: "Reply target", timestamp: 1 };
    const messages = [message];
    const stableChatItems = [
      {
        kind: "group",
        key: "group:assistant:reply-callback-cache",
        role: "assistant",
        visibleContent: "text",
        messages: [createMessageEntry("message:reply-callback-cache", message)],
        timestamp: 1,
        isStreaming: false,
      },
    ] as ReturnType<typeof chatThread.buildCachedChatItems>;
    vi.spyOn(chatThread, "buildCachedChatItems").mockReturnValue(stableChatItems);
    const container = createComposerContainer();
    const renderWithReply = (onSetReply: typeof firstReply) => {
      renderChatInto(container, {
        paneId: "reply-callback-cache",
        transcript,
        messages,
        onSetReply,
      });
    };

    renderWithReply(firstReply);
    const button = await waitForElement(container, '[aria-label="Reply to message"]');
    renderWithReply(currentReply);
    expect(container.querySelector('[aria-label="Reply to message"]')).toBe(button);
    button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(firstReply).not.toHaveBeenCalled();
    expect(currentReply).toHaveBeenCalledExactlyOnceWith({
      messageId: "message:reply-callback-cache",
      senderLabel: "Val",
      text: "Reply target",
    });
  });

  const fallback = (id: string, restored = false) => ({
    role: "assistant",
    content: "",
    __openclaw: { id },
    openclawDeliveryMirror: {
      kind: "model-fallback",
      runId: id,
      ...(restored ? { phase: "restored" } : {}),
      fromModel: restored ? "example/backup" : "example/primary",
      toModel: restored ? "example/primary" : "example/backup",
    },
  });
  it.each([false, true])("does not announce an older fallback (mid-turn=%s)", async (midTurn) => {
    const transcript = createTestTranscript();
    const container = createComposerContainer();
    const messages = [
      { id: "latest-user", role: "user", content: "Continue" },
      { id: "latest-reply", role: "assistant", content: "Already answered" },
    ];
    renderChatInto(container, { transcript, messages: midTurn ? messages.slice(1) : messages });
    await waitForElement(container, ".chat-virtual-row");
    const history: unknown[] = [...messages];
    history.splice(midTurn ? 1 : 0, 0, fallback("older"));
    renderChatInto(container, { transcript, messages: history });
    expect(container.querySelector(".chat-transcript-announcement")?.textContent).toBe("");
    renderChatInto(container, {
      transcript,
      messages: [...history, { id: "later", role: "assistant", content: "Later reply" }],
    });
    expect(container.querySelector(".chat-transcript-announcement")?.textContent).toBe(
      "Later reply",
    );
  });

  it("does not announce a switch backfilled before an already visible answer", async () => {
    const transcript = createTestTranscript();
    const container = createComposerContainer();
    const messages = [
      { id: "existing-user", role: "user", content: "Continue" },
      { id: "existing-answer", role: "assistant", content: "Saved answer" },
    ];
    renderChatInto(container, { transcript, messages });
    await waitForElement(container, ".chat-virtual-row");
    const [user, answer] = structuredClone(messages);
    const history = [user, fallback("backfilled"), answer];
    renderChatInto(container, { transcript, messages: history });
    const region = expectDefined(
      container.querySelector(".chat-transcript-announcement"),
      "transcript live region",
    );
    expect(region.textContent).toBe("");
    renderChatInto(container, {
      transcript,
      messages: [...history, fallback("recovery", true), fallback("fresh")],
    });
    expect(region.textContent).toBe("Model fallback: example/primary → example/backup");
  });

  it.each([true, false])(
    "keeps a later backup stable across delayed recovery (earlier return first=%s)",
    async (returnFirst) => {
      const transcript = createTestTranscript();
      const container = createComposerContainer();
      const messages: unknown[] = [{ role: "user", content: "Continue" }];
      const render = (model?: string) =>
        renderChatInto(container, {
          transcript,
          messages: [...messages],
          runId: "run",
          runActive: true,
          startupStatus: model
            ? { state: "status", phase: "fallback", runId: "run", seq: 2, fallbackModel: model }
            : null,
        });
      render();
      await waitForElement(container, ".chat-virtual-row");
      const region = expectDefined(
        container.querySelector(".chat-transcript-announcement"),
        "transcript live region",
      );
      render("example/backup");
      expect(region.textContent).toContain("example/backup");
      render("example/next");
      expect(region.textContent).toContain("example/next");
      const latest = region.firstChild;
      messages.push(fallback("run"));
      render("example/next");
      expect(region.firstChild).toBe(latest);
      const savedTransition = (id: string, model: string, restore: boolean) => {
        const entry = fallback(id, restore);
        return {
          ...entry,
          openclawDeliveryMirror: {
            ...entry.openclawDeliveryMirror,
            runId: "run",
            ...(restore ? { fromModel: model } : { toModel: model }),
          },
        };
      };
      const previousReturn = savedTransition("previous-return", "example/backup", true);
      const next = savedTransition("second", "example/next", false);
      for (const entry of returnFirst ? [previousReturn, next] : [next, previousReturn]) {
        messages.push(entry);
        render("example/next");
        expect(region.firstChild).toBe(!returnFirst && entry === previousReturn ? null : latest);
      }
      expect(
        container.querySelector(".chat-working-indicator__status")?.textContent ?? "",
      ).not.toContain("example/next");
      messages.push(savedTransition("restored", "example/next", true));
      render("example/next");
      expect(region.textContent).toBe("");
      expect(
        container.querySelector(".chat-working-indicator__status")?.textContent ?? "",
      ).not.toContain("example/next");
      render("example/another");
      expect(region.textContent).toContain("example/another");
    },
  );

  it("keeps a prepended fallback quiet when it absorbs the first system notice", async () => {
    const transcript = createTestTranscript();
    const container = createComposerContainer();
    const messages = [
      {
        role: "user",
        content: "Gateway reconnected",
        __openclaw: { id: "status" },
        provenance: { kind: "internal_system", sourceTool: "restart-sentinel" },
      },
      { id: "saved", role: "assistant", content: "Saved answer" },
    ];
    renderChatInto(container, { transcript, messages });
    await waitForElement(container, ".chat-virtual-row");
    const history = [fallback("previous"), ...structuredClone(messages)];
    renderChatInto(container, { transcript, messages: history });
    const region = expectDefined(
      container.querySelector(".chat-transcript-announcement"),
      "transcript live region",
    );
    expect(region.textContent).toBe("");
    renderChatInto(container, {
      transcript,
      messages: [...history, fallback("restored", true), fallback("new")],
    });
    expect(region.textContent).toBe("Model fallback: example/primary → example/backup");
  });

  it("keeps the whole reply excerpt when a long fallback arrives in the same update", async () => {
    const transcript = createTestTranscript();
    const container = createComposerContainer();
    const question = { role: "user", content: "Continue" };
    renderChatInto(container, { transcript, messages: [question] });
    await waitForElement(container, ".chat-virtual-row");
    const change = fallback("new");
    change.openclawDeliveryMirror.fromModel = "a".repeat(400);
    change.openclawDeliveryMirror.toModel = "b".repeat(400);
    const excerpt = "x".repeat(497) + "end";
    renderChatInto(container, {
      transcript,
      messages: [question, change, { role: "assistant", content: excerpt + "omitted" }],
    });
    const text = expectDefined(
      container.querySelector(".chat-transcript-announcement")?.textContent,
      "transcript text",
    );
    expect(text).toMatch(/^Model fallback:/);
    expect(text.endsWith(excerpt)).toBe(true);
    expect(text.length).toBeLessThanOrEqual(1001);
  });

  it("announces replies delivered alongside a fallback or recovery without replaying either", async () => {
    const transcript = createTestTranscript();
    const container = createComposerContainer();
    const messages: unknown[] = [{ role: "user", content: "Continue" }];
    const render = () => renderChatInto(container, { transcript, messages: [...messages] });
    render();
    await waitForElement(container, ".chat-virtual-row");
    const region = expectDefined(
      container.querySelector(".chat-transcript-announcement"),
      "transcript live region",
    );
    messages.push(fallback("first"), { id: "a", role: "assistant", content: "First answer" });
    render();
    expect(region.textContent).toBe(
      "Model fallback: example/primary → example/backup First answer",
    );
    const firstAnnouncement = region.firstChild;
    messages.push(fallback("repeated"));
    render();
    expect(region.firstChild).toBe(firstAnnouncement);
    expect(region.textContent).toBe(
      "Model fallback: example/primary → example/backup First answer",
    );
    messages.push({ id: "b", role: "assistant", content: "Next answer" });
    render();
    expect(region.textContent).toBe("Next answer");
    messages.push({ id: "c", role: "assistant", content: "Final answer" }, fallback("back", true));
    render();
    expect(region.textContent).toBe("Final answer");
    messages.push(fallback("again"));
    render();
    expect(region.textContent).toBe("Model fallback: example/primary → example/backup");
  });

  it.each([false, true])(
    "announces a new fallback once in the transcript (grouped=%s)",
    async (grouped) => {
      const transcript = createTestTranscript();
      const container = createComposerContainer();
      const render = (messages: unknown[]) => renderChatInto(container, { transcript, messages });
      const history = [
        fallback("saved"),
        ...(grouped ? [] : [fallback("return", true)]),
        { role: "user", content: "Continue" },
      ];
      render(history);
      await waitForElement(container, ".chat-virtual-row");
      const region = expectDefined(
        container.querySelector(".chat-transcript-announcement"),
        "transcript live region",
      );
      expect(region.textContent).toBe("");
      const items = [...history, ...(grouped ? [fallback("return", true)] : []), fallback("new")];
      render(items);
      const label = "Model fallback: example/primary → example/backup";
      await waitForSolid(() => expect(region.textContent).toBe(label));
      const repeated = [...items, fallback("repeat")];
      const first = region.firstChild;
      render(repeated);
      expect(region.firstChild).toBe(first);
      expect(region.textContent).toBe(label);
      const recovered = [...repeated, fallback("cleared", true)];
      render(recovered);
      expect(region.textContent).toBe("");
      const next = [...recovered, fallback("next")];
      render(next);
      expect(region.textContent).toBe(label);
      const second = region.firstChild;
      render([...next, fallback("back-again", true), fallback("third")]);
      expect(region.textContent).toBe(label);
      expect(region.firstChild).not.toBe(second);
    },
  );

  it("does not announce appended assistant rows in an inactive pane", async () => {
    const transcript = createTestTranscript();
    const container = createComposerContainer();
    const message = (key: string, role: "user" | "assistant", content: string) => ({
      id: key,
      role,
      content,
    });
    const renderMessages = (messages: unknown[]) =>
      renderChatInto(container, { announceTranscript: false, transcript, messages });

    const existing = [
      message("user-1", "user", "Question"),
      message("assistant-1", "assistant", "Existing answer"),
    ];
    renderMessages(existing);
    await waitForElement(container, ".chat-virtual-row");
    expect(container.querySelector(".chat-transcript-announcement")?.textContent).toBe("");

    renderMessages([
      message("older-user", "user", "Older question"),
      message("older-assistant", "assistant", "Older answer"),
      ...existing,
    ]);
    expect(container.querySelector(".chat-transcript-announcement")?.textContent).toBe("");

    renderMessages([
      message("older-user", "user", "Older question"),
      message("older-assistant", "assistant", "Older answer"),
      ...existing,
      message("user-2", "user", "New question"),
      message("assistant-2", "assistant", "New answer"),
    ]);
    expect(container.querySelector(".chat-transcript-announcement")?.textContent).toBe("");
  });

  it.each(["ordinary"])(
    "announces named attachment failures within the cap in %s assistant rows",
    async (flow) => {
      const transcript = createTestTranscript();
      const container = createComposerContainer();
      const existing = {
        runId: "assistant-existing",
        role: "assistant",
        content: "Existing answer",
      };
      const renderMessages = (messages: unknown[]) =>
        renderChatInto(container, { transcript, messages });

      renderMessages([existing]);
      await waitForElement(container, ".chat-virtual-row");
      expect(container.querySelector(".chat-transcript-announcement")?.textContent).toBe("");
      const attachmentOnly = {
        runId: "assistant-missing-attachment",
        role: "assistant",
        content: [
          {
            type: "attachment_error",
            attachment: { code: "file-not-found", kind: "document", label: "missing.pdf" },
          },
        ],
      };
      renderMessages([existing, attachmentOnly]);
      expect(container.querySelector(".chat-transcript-announcement")?.textContent).toBe(
        "missing.pdf: Not sent. File not found. Check the path and try again.",
      );

      const mixed = {
        runId: "assistant-mixed-attachments",
        role: "assistant",
        content: [
          { type: "text", text: "Partial result" },
          {
            type: "attachment_error",
            attachment: {
              code: "unsupported-format",
              kind: "document",
              label: "settings.toml",
            },
          },
        ],
      };
      renderMessages([existing, attachmentOnly, mixed]);
      const mixedAnnouncement = container.querySelector(
        ".chat-transcript-announcement",
      )?.textContent;

      const runBoundary = {
        kind: "group" as const,
        key: "group:user:attachment-run",
        role: "user" as const,
        visibleContent: "text" as const,
        messages: [
          createMessageEntry(
            "user:attachment-run",
            untimedMessage("user", "Send the attachment", {
              id: "user:attachment-run",
              idempotencyKey: "attachment-run:user",
            }),
          ),
        ],
        timestamp: 1,
        isStreaming: false,
      };
      const completedFailure = {
        kind: "group" as const,
        key: "group:assistant:attachment-run",
        role: "assistant" as const,
        visibleContent: "non-text" as const,
        messages: [
          createMessageEntry("assistant:attachment-run", {
            role: "assistant",
            content: attachmentOnly.content,
            runId: "attachment-run",
          }),
        ],
        timestamp: 2,
        isStreaming: false,
        runId: "attachment-run",
      };
      const buildItems = vi.spyOn(chatThread, "buildCachedChatItems");
      buildItems.mockReturnValue([runBoundary, completedFailure] as ReturnType<
        typeof chatThread.buildCachedChatItems
      >);
      renderChatInto(container, {
        transcript,
        messages: [runBoundary, completedFailure],
      });
      expect(container.querySelector(".chat-transcript-announcement")?.textContent).toBe(
        "missing.pdf: Not sent. File not found. Check the path and try again.",
      );

      for (const [index, prose] of [
        "Here is the requested summary. ".repeat(25),
        `${"x".repeat(430)}🦞${"y".repeat(100)}`,
      ].entries()) {
        const message = {
          role: "assistant",
          content: [{ type: "text", text: prose }, ...attachmentOnly.content],
          runId: "attachment-run",
        };
        const reply = {
          ...completedFailure,
          key: `group:assistant:long-${index}`,
          messages: [createMessageEntry(`assistant:long-${index}`, message)],
          isStreaming: flow === "active",
        };
        const items = flow === "ordinary" ? [reply] : [runBoundary, reply];
        buildItems.mockReturnValue(items);
        renderChatInto(container, { transcript, messages: items });
        const announcement = expectDefined(
          container.querySelector(".chat-transcript-announcement")?.textContent,
          "attachment failure announcement",
        );
        expect(announcement).toContain(
          "missing.pdf: Not sent. File not found. Check the path and try again.",
        );
        expect(announcement).toContain(prose.slice(0, 30));
        expect(announcement.length).toBe(index === 0 ? 500 : 499);
        expect(announcement).not.toMatch(/[\uD800-\uDFFF]/u);

        const editedProseSameFailure = {
          role: "assistant",
          content: [{ type: "text", text: "Edited summary" }, ...attachmentOnly.content],
          runId: "attachment-run",
        };
        buildItems.mockReturnValue([
          ...items.slice(0, -1),
          {
            ...reply,
            messages: [createMessageEntry(`assistant:long-${index}`, editedProseSameFailure)],
          },
        ]);
        renderChatInto(container, { transcript, messages: [editedProseSameFailure] });
        expect(container.querySelector(".chat-transcript-announcement")?.textContent).toBe(
          announcement,
        );

        buildItems.mockReturnValue([
          ...items.slice(0, -1),
          { ...reply, messages: [createMessageEntry(`assistant:long-${index}`, mixed)] },
        ]);
        renderChatInto(container, { transcript, messages: [mixed] });
        expect(container.querySelector(".chat-transcript-announcement")?.textContent).toBe(
          "settings.toml: Not sent. OpenClaw can’t attach this file type. If the file is saved in this session, download it from Files, or ask the agent for a ZIP containing the original file.",
        );
      }
      expect(mixedAnnouncement).toBe(
        "settings.toml: Not sent. OpenClaw can’t attach this file type. If the file is saved in this session, download it from Files, or ask the agent for a ZIP containing the original file. Partial result",
      );
    },
  );

  it("omits raw MEDIA directives and announces delivered attachments across same-ID updates", async () => {
    const transcript = createTestTranscript();
    const container = createComposerContainer();
    const existing = {
      id: "existing-with-attachment",
      role: "assistant",
      content: [
        { type: "text", text: "Existing answer" },
        {
          type: "image",
          alt: "history.png",
          url: "/api/chat/media/outgoing/agent%3Amain%3Amain/history-1/full",
        },
      ],
    };
    const render = (messages: unknown[], extra: Record<string, unknown> = {}) =>
      renderChatInto(container, { transcript, messages, ...extra });

    // Initial history with a delivered attachment stays silent.
    render([existing]);
    await waitForElement(container, ".chat-virtual-row");
    const region = expectDefined(
      container.querySelector(".chat-transcript-announcement"),
      "transcript live region",
    );
    expect(region.textContent).toBe("");

    // Streaming a raw MEDIA: directive only stays silent.
    render([existing], {
      runId: "run-media-only",
      runActive: true,
      stream: "MEDIA:/managed/outbound/report.png",
      streamStartedAt: 10,
    });
    expect(region.textContent).toBe("");

    // Provisional attachment-only MEDIA: row stays silent; same-ID delivered image announces its label.
    const provisionalOnly = {
      id: "reply-media-only",
      role: "assistant",
      content: [{ type: "text", text: "MEDIA:/managed/outbound/report.png" }],
    };
    render([existing, provisionalOnly]);
    expect(region.textContent).toBe("");

    const deliveredOnly = {
      id: "reply-media-only",
      role: "assistant",
      content: [
        {
          type: "image",
          alt: "report.png",
          url: "/api/chat/media/outgoing/agent%3Amain%3Amain/att-1/full",
        },
      ],
    };
    render([existing, deliveredOnly]);
    expect(region.textContent).toBe("report.png");
    const deliveredNode = region.firstChild;

    // Re-rendering the same delivered attachment does not replay it.
    render([existing, structuredClone(deliveredOnly)]);
    expect(region.firstChild).toBe(deliveredNode);
    expect(region.textContent).toBe("report.png");

    // Prose + local MEDIA: provisional row announces only prose; same-ID delivered attachment announces label.
    const provisionalMixed = {
      id: "reply-mixed",
      role: "assistant",
      content: [{ type: "text", text: "Your report.\nMEDIA:/managed/outbound/summary.pdf" }],
    };
    render([existing, deliveredOnly, provisionalMixed]);
    expect(region.textContent).toBe("Your report.");

    const deliveredMixed = {
      id: "reply-mixed",
      role: "assistant",
      content: [
        { type: "text", text: "Your report." },
        {
          type: "attachment",
          attachment: {
            kind: "document",
            label: "summary.pdf",
            url: "/api/chat/media/outgoing/agent%3Amain%3Amain/att-2/full",
          },
        },
      ],
    };
    render([existing, deliveredOnly, deliveredMixed]);
    expect(region.textContent).toBe("summary.pdf");

    // Prose + external MEDIA: URL announces prose and attachment label without raw MEDIA: directive.
    const injectedExternal = {
      id: "reply-injected",
      role: "assistant",
      content: [{ type: "text", text: "Your chart.\nMEDIA:https://example.com/chart.png" }],
    };
    render([existing, deliveredOnly, deliveredMixed, injectedExternal]);
    expect(region.textContent).toBe("Your chart. chart.png");
  });

  it("handles cross-block directives, media-only stream replacements, 500-char budgets, late captions, and inline duplicate-URL labels", async () => {
    const transcript = createTestTranscript();
    const container = createComposerContainer();
    const earlier = { id: "earlier-saved", role: "assistant", content: "Earlier answer" };
    const render = (messages: unknown[], extra: Record<string, unknown> = {}) =>
      renderChatInto(container, { transcript, messages, ...extra });

    render([earlier]);
    await waitForElement(container, ".chat-virtual-row");
    const region = expectDefined(
      container.querySelector(".chat-transcript-announcement"),
      "transcript live region",
    );
    expect(region.textContent).toBe("");

    // 1. Media-only stream replacement must not replay the older saved answer.
    render([earlier], {
      runId: "run-replace",
      runActive: true,
      stream: "Checking the report",
      streamStartedAt: 20,
    });
    expect(region.textContent).toBe("Checking the report");
    const streamNode = region.firstChild;
    render([earlier], {
      runId: "run-replace",
      runActive: true,
      stream: "MEDIA:/managed/outbound/report.png",
      streamStartedAt: 20,
    });
    expect(region.firstChild).toBe(streamNode);
    expect(region.textContent).toBe("Checking the report");

    // 2. Directive in a middle block between opening/closing fences in adjacent blocks is stripped,
    // while a fenced example inside a single block remains intact.
    const crossBlockFence = {
      id: "reply-cross-block",
      role: "assistant",
      content: [
        { type: "text", text: "Intro\n```" },
        { type: "text", text: "MEDIA:/managed/outbound/secret.png" },
        { type: "text", text: "```\nDone" },
      ],
    };
    render([earlier, crossBlockFence]);
    expect(region.textContent).not.toContain("MEDIA:");
    expect(region.textContent).not.toContain("secret.png");
    expect(region.textContent).toContain("Intro");

    const singleBlockFence = {
      id: "reply-single-block-fence",
      role: "assistant",
      content: [{ type: "text", text: "Example:\n```\nMEDIA:./demo.png\n```" }],
    };
    render([earlier, crossBlockFence, singleBlockFence]);
    expect(region.textContent).toContain("MEDIA:./demo.png");

    // 3. Delivered filename stays audible within the 500-char reply cap beside long prose.
    const longProseWithAttachment = {
      id: "reply-long-prose-attachment",
      role: "assistant",
      content: [
        { type: "text", text: "p".repeat(500) },
        {
          type: "attachment",
          attachment: {
            kind: "document",
            label: "summary.pdf",
            url: "/api/chat/media/outgoing/agent%3Amain%3Amain/att-long/full",
          },
        },
      ],
    };
    render([earlier, crossBlockFence, singleBlockFence, longProseWithAttachment]);
    expect(region.textContent).toContain("summary.pdf");
    expect(region.textContent?.length).toBe(500);

    // 4. First caption arriving after an attachment-only reply on the same ID is announced once;
    // later prose edits on that same ID stay quiet.
    const attachmentFirst = {
      id: "reply-late-caption",
      role: "assistant",
      content: [
        {
          type: "image",
          alt: "report.png",
          url: "/api/chat/media/outgoing/agent%3Amain%3Amain/att-cap/full",
        },
      ],
    };
    render([earlier, crossBlockFence, singleBlockFence, longProseWithAttachment, attachmentFirst]);
    expect(region.textContent).toBe("report.png");

    const captionAdded = {
      id: "reply-late-caption",
      role: "assistant",
      content: [{ type: "text", text: "Here is the report." }, ...attachmentFirst.content],
    };
    render([earlier, crossBlockFence, singleBlockFence, longProseWithAttachment, captionAdded]);
    expect(region.textContent).toBe("Here is the report.");
    const captionNode = region.firstChild;

    const captionEdited = {
      id: "reply-late-caption",
      role: "assistant",
      content: [{ type: "text", text: "Here is the revised report." }, ...attachmentFirst.content],
    };
    render([earlier, crossBlockFence, singleBlockFence, longProseWithAttachment, captionEdited]);
    expect(region.firstChild).toBe(captionNode);
    expect(region.textContent).toBe("Here is the report.");

    // 5. Two inline document cards pointing to the same URL with different labels are both announced.
    const sameUrlDocs = {
      id: "reply-same-url-docs",
      role: "assistant",
      content: [
        { type: "text", text: "Two downloads:" },
        {
          type: "attachment",
          attachment: {
            kind: "document",
            label: "alpha.pdf",
            url: "/api/chat/media/outgoing/agent%3Amain%3Amain/shared/full",
          },
        },
        {
          type: "attachment",
          attachment: {
            kind: "document",
            label: "beta.pdf",
            url: "/api/chat/media/outgoing/agent%3Amain%3Amain/shared/full",
          },
        },
      ],
    };
    render([
      earlier,
      crossBlockFence,
      singleBlockFence,
      longProseWithAttachment,
      captionEdited,
      sameUrlDocs,
    ]);
    expect(region.textContent).toBe("Two downloads: alpha.pdf beta.pdf");

    // 6. Top-level `text` containing a raw MEDIA: directive alongside a content array is stripped.
    const topLevelTextDirective = {
      id: "reply-top-level-text",
      role: "assistant",
      text: "MEDIA:/managed/outbound/report.png",
      content: [
        {
          type: "image",
          alt: "report.png",
          url: "/api/chat/media/outgoing/agent%3Amain%3Amain/top-1/full",
        },
      ],
    };
    render([
      earlier,
      crossBlockFence,
      singleBlockFence,
      longProseWithAttachment,
      captionEdited,
      sameUrlDocs,
      topLevelTextDirective,
    ]);
    expect(region.textContent).toBe("report.png");

    // 7. Same-ID attachment_error arriving after a delivered attachment is announced.
    const deliveredThenFailure = {
      id: "reply-top-level-text",
      role: "assistant",
      content: [
        ...topLevelTextDirective.content,
        {
          type: "attachment_error",
          attachment: { code: "file-not-found", kind: "document", label: "missing.pdf" },
        },
      ],
    };
    render([
      earlier,
      crossBlockFence,
      singleBlockFence,
      longProseWithAttachment,
      captionEdited,
      sameUrlDocs,
      deliveredThenFailure,
    ]);
    expect(region.textContent).toBe(
      "missing.pdf: Not sent. File not found. Check the path and try again.",
    );

    // 8. Attachment-heavy replies reserve room for a first caption instead of letting long
    // filenames consume the entire 500-unit budget.
    const heavyAttachmentsWithCaption = {
      id: "reply-heavy-attachments",
      role: "assistant",
      content: [
        { type: "text", text: "Done." },
        {
          type: "attachment",
          attachment: {
            kind: "document",
            label: `${"a".repeat(245)}.pdf`,
            url: "/api/chat/media/outgoing/agent%3Amain%3Amain/heavy-1/full",
          },
        },
        {
          type: "attachment",
          attachment: {
            kind: "document",
            label: `${"b".repeat(246)}.pdf`,
            url: "/api/chat/media/outgoing/agent%3Amain%3Amain/heavy-2/full",
          },
        },
      ],
    };
    render([
      earlier,
      crossBlockFence,
      singleBlockFence,
      longProseWithAttachment,
      captionEdited,
      sameUrlDocs,
      deliveredThenFailure,
      heavyAttachmentsWithCaption,
    ]);
    expect(region.textContent).toContain("Done.");
    expect(region.textContent).toContain(`${"a".repeat(245)}.pdf`);
    expect((region.textContent ?? "").length).toBeLessThanOrEqual(500);

    // 9. When two stream segments share a run/boundary and the newest segment is replaced with
    // a media-only directive, stop at the newest segment instead of replaying the earlier one.
    const multiStream = [
      earlier,
      {
        kind: "stream" as const,
        key: "stream:seg-1",
        text: "Opening the file",
        startedAt: 30,
        isStreaming: false,
        runId: "run-multi-stream",
        boundaryId: "send:run-multi-stream",
      },
      {
        kind: "stream" as const,
        key: "stream:seg-2",
        text: "Checking the report",
        startedAt: 31,
        isStreaming: true,
        runId: "run-multi-stream",
        boundaryId: "send:run-multi-stream",
      },
    ];
    const buildItems = vi.spyOn(chatThread, "buildCachedChatItems");
    buildItems.mockReturnValue(
      multiStream as unknown as ReturnType<typeof chatThread.buildCachedChatItems>,
    );
    renderChatInto(container, { transcript, messages: multiStream });
    expect(region.textContent).toBe("Checking the report");
    const seg2Node = region.firstChild;

    const multiStreamReplaced = [
      multiStream[0],
      multiStream[1],
      { ...multiStream[2], text: "MEDIA:/managed/outbound/report.png" },
    ];
    buildItems.mockReturnValue(
      multiStreamReplaced as unknown as ReturnType<typeof chatThread.buildCachedChatItems>,
    );
    renderChatInto(container, { transcript, messages: multiStreamReplaced });
    expect(region.firstChild).toBe(seg2Node);
    expect(region.textContent).toBe("Checking the report");
    buildItems.mockRestore();

    // 10. Interrupted stream disappearing does not replay a previously saved attachment-only reply.
    const savedImageOnly = {
      id: "saved-image-only",
      role: "assistant",
      content: [
        {
          type: "image",
          alt: "previous.png",
          url: "/api/chat/media/outgoing/agent%3Amain%3Amain/saved-1/full",
        },
      ],
    };
    const interruptedTranscript = createTestTranscript();
    const interruptedContainer = createComposerContainer();
    const renderInterrupted = (messages: unknown[], extra: Record<string, unknown> = {}) =>
      renderChatInto(interruptedContainer, {
        transcript: interruptedTranscript,
        messages,
        ...extra,
      });
    renderInterrupted([savedImageOnly]);
    await waitForElement(interruptedContainer, ".chat-virtual-row");
    const interruptedRegion = expectDefined(
      interruptedContainer.querySelector(".chat-transcript-announcement"),
      "interrupted live region",
    );
    expect(interruptedRegion.textContent).toBe("");
    renderInterrupted([savedImageOnly], {
      runId: "run-aborted",
      runActive: true,
      stream: "Checking the report",
      streamStartedAt: 40,
    });
    expect(interruptedRegion.textContent).toBe("Checking the report");
    const abortedNode = interruptedRegion.firstChild;
    renderInterrupted([savedImageOnly], { runId: null, runActive: false, stream: null });
    expect(interruptedRegion.firstChild).toBe(abortedNode);
    expect(interruptedRegion.textContent).toBe("Checking the report");

    // 11. A 250-char delivered filename fits beside a 500-char caption excerpt within the 500-char cap.
    const longBasename = `${"r".repeat(246)}.pdf`;
    const longCaptionAndLongFilename = {
      id: "reply-long-caption-and-filename",
      role: "assistant",
      content: [
        { type: "text", text: "c".repeat(500) },
        {
          type: "attachment",
          attachment: {
            kind: "document",
            label: longBasename,
            url: "/api/chat/media/outgoing/agent%3Amain%3Amain/long-name/full",
          },
        },
      ],
    };
    render([earlier, longCaptionAndLongFilename]);
    expect(region.textContent).toContain(longBasename);
    expect(region.textContent).toContain("c".repeat(64));
    expect((region.textContent ?? "").length).toBe(500);

    // 12. An attachment that could not fit beside an oversized failure remains pending and is
    // announced when a same-ID update frees room.
    const oversizedFailureWithAttachment = {
      id: "reply-pending-attachment",
      role: "assistant",
      content: [
        {
          type: "attachment_error",
          attachment: {
            code: "file-not-found",
            kind: "document",
            label: `${"f".repeat(460)}.pdf`,
          },
        },
        {
          type: "image",
          alt: "deferred.png",
          url: "/api/chat/media/outgoing/agent%3Amain%3Amain/deferred-1/full",
        },
      ],
    };
    render([earlier, longCaptionAndLongFilename, oversizedFailureWithAttachment]);
    expect(region.textContent).not.toContain("deferred.png");

    const freedSpaceUpdate = {
      id: "reply-pending-attachment",
      role: "assistant",
      content: [
        {
          type: "image",
          alt: "deferred.png",
          url: "/api/chat/media/outgoing/agent%3Amain%3Amain/deferred-1/full",
        },
      ],
    };
    render([earlier, longCaptionAndLongFilename, freedSpaceUpdate]);
    expect(region.textContent).toBe("deferred.png");

    // 13. A second named failure added on the same reply ID is announced without repeating the first.
    const firstFailure = {
      id: "reply-multi-failure",
      role: "assistant",
      content: [
        {
          type: "attachment_error",
          attachment: { code: "file-not-found", kind: "document", label: "missing.pdf" },
        },
      ],
    };
    render([earlier, longCaptionAndLongFilename, freedSpaceUpdate, firstFailure]);
    expect(region.textContent).toBe(
      "missing.pdf: Not sent. File not found. Check the path and try again.",
    );

    const secondFailureAdded = {
      id: "reply-multi-failure",
      role: "assistant",
      content: [
        ...firstFailure.content,
        {
          type: "attachment_error",
          attachment: { code: "file-too-large", kind: "image", label: "chart.png" },
        },
      ],
    };
    render([earlier, longCaptionAndLongFilename, freedSpaceUpdate, secondFailureAdded]);
    expect(region.textContent).toContain("chart.png: Not sent.");
    expect(region.textContent).not.toContain("missing.pdf");

    // 14. Opening chat mid-stream over a saved attachment-only reply keeps the saved attachment
    // quiet when the stream disappears without a final reply.
    const midStreamTranscript = createTestTranscript();
    const midStreamContainer = createComposerContainer();
    const renderMidStream = (messages: unknown[], extra: Record<string, unknown> = {}) =>
      renderChatInto(midStreamContainer, { transcript: midStreamTranscript, messages, ...extra });
    renderMidStream([savedImageOnly], {
      runId: "run-mid-stream",
      runActive: true,
      stream: "Checking the report",
      streamStartedAt: 50,
    });
    await waitForElement(midStreamContainer, ".chat-virtual-row");
    const midStreamRegion = expectDefined(
      midStreamContainer.querySelector(".chat-transcript-announcement"),
      "mid-stream live region",
    );
    expect(midStreamRegion.textContent).toBe("");
    renderMidStream([savedImageOnly], { runId: null, runActive: false, stream: null });
    expect(midStreamRegion.textContent).toBe("");

    // 15. A 440-char PDF basename fits beside a 500-char caption excerpt within the 500-char cap.
    const veryLongBasename = `${"q".repeat(436)}.pdf`;
    const veryLongFilenameWithCaption = {
      id: "reply-very-long-filename",
      role: "assistant",
      content: [
        { type: "text", text: "z".repeat(500) },
        {
          type: "attachment",
          attachment: {
            kind: "document",
            label: veryLongBasename,
            url: "/api/chat/media/outgoing/agent%3Amain%3Amain/very-long/full",
          },
        },
      ],
    };
    render([earlier, veryLongFilenameWithCaption]);
    expect(region.textContent).toContain(veryLongBasename);
    expect(region.textContent).toContain("z".repeat(59));
    expect((region.textContent ?? "").length).toBe(500);

    // 16. Dropping an older failure while keeping one and adding a new failure on the same ID
    // announces only the newly added failure.
    const rotatedFailures = {
      id: "reply-multi-failure",
      role: "assistant",
      content: [
        {
          type: "attachment_error",
          attachment: { code: "file-too-large", kind: "image", label: "chart.png" },
        },
        {
          type: "attachment_error",
          attachment: { code: "delivery-failed", kind: "document", label: "appendix.pdf" },
        },
      ],
    };
    render([earlier, veryLongFilenameWithCaption, rotatedFailures]);
    expect(region.textContent).toContain("appendix.pdf: Not sent.");
    expect(region.textContent).not.toContain("chart.png");
    expect(region.textContent).not.toContain("missing.pdf");

    // 17. Opening chat directly on a provisional MEDIA: row still announces its same-ID delivery.
    const provisionalStartTranscript = createTestTranscript();
    const provisionalStartContainer = createComposerContainer();
    const renderProvisionalStart = (messages: unknown[]) =>
      renderChatInto(provisionalStartContainer, {
        transcript: provisionalStartTranscript,
        messages,
      });
    const provisionalOnLoad = {
      id: "provisional-on-load",
      role: "assistant",
      content: [{ type: "text", text: "MEDIA:/managed/outbound/report.png" }],
    };
    renderProvisionalStart([provisionalOnLoad]);
    await waitForElement(provisionalStartContainer, ".chat-virtual-row");
    const provisionalStartRegion = expectDefined(
      provisionalStartContainer.querySelector(".chat-transcript-announcement"),
      "provisional-start live region",
    );
    expect(provisionalStartRegion.textContent).toBe("");
    renderProvisionalStart([
      {
        id: "provisional-on-load",
        role: "assistant",
        content: [
          {
            type: "image",
            alt: "report.png",
            url: "/api/chat/media/outgoing/agent%3Amain%3Amain/loaded-1/full",
          },
        ],
      },
    ]);
    expect(provisionalStartRegion.textContent).toBe("report.png");

    // 18. When the first delivered filename is too long after a named failure, a later fitting
    // filename (`summary.pdf`) and caption excerpt are still selected and announced.
    const failureWithLongAndShortFiles = {
      id: "reply-failure-long-and-short-files",
      role: "assistant",
      content: [
        { type: "text", text: "Here is the report." },
        {
          type: "attachment_error",
          attachment: { code: "file-not-found", kind: "document", label: "missing.pdf" },
        },
        {
          type: "attachment",
          attachment: {
            kind: "document",
            label: `${"m".repeat(436)}.pdf`,
            url: "/api/chat/media/outgoing/agent%3Amain%3Amain/too-long/full",
          },
        },
        {
          type: "attachment",
          attachment: {
            kind: "document",
            label: "summary.pdf",
            url: "/api/chat/media/outgoing/agent%3Amain%3Amain/fits/full",
          },
        },
      ],
    };
    render([earlier, failureWithLongAndShortFiles]);
    expect(region.textContent).toContain("missing.pdf: Not sent.");
    expect(region.textContent).toContain("Here is the report.");
    expect(region.textContent).toContain("summary.pdf");

    // 19. An unheard second failure that could not fit beside an oversized first failure is
    // announced once a later same-ID update removes the first failure and retains the second.
    const oversizedAndPendingFailure = {
      id: "reply-unheard-failure",
      role: "assistant",
      content: [
        {
          type: "attachment_error",
          attachment: {
            code: "file-not-found",
            kind: "document",
            label: `${"e".repeat(460)}.pdf`,
          },
        },
        {
          type: "attachment_error",
          attachment: { code: "delivery-failed", kind: "document", label: "appendix.pdf" },
        },
      ],
    };
    render([earlier, failureWithLongAndShortFiles, oversizedAndPendingFailure]);
    expect(region.textContent).not.toContain("appendix.pdf");

    const retainedSecondFailure = {
      id: "reply-unheard-failure",
      role: "assistant",
      content: [
        {
          type: "attachment_error",
          attachment: { code: "delivery-failed", kind: "document", label: "appendix.pdf" },
        },
      ],
    };
    render([earlier, failureWithLongAndShortFiles, retainedSecondFailure]);
    expect(region.textContent).toContain("appendix.pdf: Not sent.");

    // 20. Repeated layout redraws with an identical snapshot do not retry unspoken overflow cues,
    // while a subsequent same-ID update that drops the first two and keeps the third announces it.
    const file1 = `${"u".repeat(186)}.pdf`;
    const file2 = `${"v".repeat(186)}.pdf`;
    const file3 = `${"w".repeat(186)}.pdf`;
    const threeLongFiles = {
      id: "reply-three-long-files",
      role: "assistant",
      content: [
        {
          type: "attachment",
          attachment: {
            kind: "document",
            label: file1,
            url: "/api/chat/media/outgoing/agent%3Amain%3Amain/f1/full",
          },
        },
        {
          type: "attachment",
          attachment: {
            kind: "document",
            label: file2,
            url: "/api/chat/media/outgoing/agent%3Amain%3Amain/f2/full",
          },
        },
        {
          type: "attachment",
          attachment: {
            kind: "document",
            label: file3,
            url: "/api/chat/media/outgoing/agent%3Amain%3Amain/f3/full",
          },
        },
      ],
    };
    render([earlier, threeLongFiles]);
    expect(region.textContent).toBe(`${file1} ${file2} +1 attached file`);
    const threeFilesNode = region.firstChild;

    // Layout-only redraw with identical snapshot stays quiet.
    render([earlier, structuredClone(threeLongFiles)]);
    expect(region.firstChild).toBe(threeFilesNode);
    expect(region.textContent).toBe(`${file1} ${file2} +1 attached file`);

    // Real same-ID update retaining only file3 announces file3.
    const onlyThirdFile = {
      id: "reply-three-long-files",
      role: "assistant",
      content: [threeLongFiles.content[2]],
    };
    render([earlier, onlyThirdFile]);
    expect(region.textContent).toBe(file3);

    // 21. Provisional local paths under /media/ stay quiet until Gateway delivers them.
    const provisionalUnderMedia = {
      id: "reply-provisional-under-media",
      role: "assistant",
      content: [{ type: "text", text: "MEDIA:/media/openclaw/media/outbound/report.png" }],
    };
    const mediaPathNode = region.firstChild;
    render([earlier, provisionalUnderMedia]);
    expect(region.firstChild).toBe(mediaPathNode);
    expect(region.textContent).toBe(file3);

    render([
      earlier,
      {
        id: "reply-provisional-under-media",
        role: "assistant",
        content: [
          {
            type: "image",
            alt: "report.png",
            url: "/api/chat/media/outgoing/agent%3Amain%3Amain/media-1/full",
          },
        ],
      },
    ]);
    expect(region.textContent).toBe("report.png");

    // 22. Attachment-only reply with an oversized (>500-char) first name and a fitting second name
    // announces the fitting filename without truncating the oversized one.
    const oversizedAndFitting = {
      id: "reply-oversized-and-fitting",
      role: "assistant",
      content: [
        {
          type: "attachment",
          attachment: {
            kind: "document",
            label: `${"k".repeat(497)}.pdf`,
            url: "/api/chat/media/outgoing/agent%3Amain%3Amain/oversized/full",
          },
        },
        {
          type: "attachment",
          attachment: {
            kind: "document",
            label: "summary.pdf",
            url: "/api/chat/media/outgoing/agent%3Amain%3Amain/fitting/full",
          },
        },
      ],
    };
    render([earlier, oversizedAndFitting]);
    expect(region.textContent).toBe("summary.pdf +1 attached file");

    // 23. Replacing history while announce=true releases displaced initial baselines so a fresh
    // reply arriving in the replaced history is announced cleanly.
    const replacedTranscript = createTestTranscript();
    const replacedContainer = createComposerContainer();
    const renderReplaced = (messages: unknown[]) =>
      renderChatInto(replacedContainer, { transcript: replacedTranscript, messages });
    renderReplaced([
      {
        id: "initial-displaced",
        role: "assistant",
        content: "Initial saved answer",
      },
    ]);
    await waitForElement(replacedContainer, ".chat-virtual-row");
    const replacedRegion = expectDefined(
      replacedContainer.querySelector(".chat-transcript-announcement"),
      "replaced history live region",
    );
    expect(replacedRegion.textContent).toBe("");
    renderReplaced([
      {
        id: "replacement-reply",
        role: "assistant",
        content: [
          {
            type: "image",
            alt: "fresh.png",
            url: "/api/chat/media/outgoing/agent%3Amain%3Amain/fresh-1/full",
          },
        ],
      },
    ]);
    expect(replacedRegion.textContent).toBe("fresh.png");

    // 24. Temporarily muting announcements preserves pending overflow cues on an already-seen reply.
    const mutedTranscript = createTestTranscript();
    const mutedContainer = createComposerContainer();
    const renderMuted = (messages: unknown[], announceTranscript = true) =>
      renderChatInto(mutedContainer, { transcript: mutedTranscript, messages, announceTranscript });
    renderMuted([earlier]);
    await waitForElement(mutedContainer, ".chat-virtual-row");
    const mutedRegion = expectDefined(
      mutedContainer.querySelector(".chat-transcript-announcement"),
      "muted live region",
    );
    renderMuted([earlier, threeLongFiles], true);
    expect(mutedRegion.textContent).toBe(`${file1} ${file2} +1 attached file`);
    // Mute (e.g. search open) then unmute.
    renderMuted([earlier, threeLongFiles], false);
    expect(mutedRegion.textContent).toBe("");
    renderMuted([earlier, onlyThirdFile], true);
    expect(mutedRegion.textContent).toBe(file3);

    // 25. Top-level directive-only `text` falls through to `content` caption blocks.
    const topLevelDirectiveWithContentCaption = {
      id: "reply-top-directive-content-caption",
      role: "assistant",
      text: "MEDIA:/managed/outbound/report.png",
      content: [
        { type: "text", text: "Your report." },
        {
          type: "image",
          alt: "report.png",
          url: "/api/chat/media/outgoing/agent%3Amain%3Amain/cap-1/full",
        },
      ],
    };
    render([earlier, topLevelDirectiveWithContentCaption]);
    expect(region.textContent).toBe("Your report. report.png");

    // 26. Replacing a failure with a disjoint failure on the same reply ID announces the new failure.
    const disjointFailureStart = {
      id: "reply-disjoint-failure",
      role: "assistant",
      content: [
        {
          type: "attachment_error",
          attachment: { code: "file-not-found", kind: "document", label: "missing.pdf" },
        },
      ],
    };
    render([earlier, disjointFailureStart]);
    expect(region.textContent).toContain("missing.pdf: Not sent.");
    render([
      earlier,
      {
        id: "reply-disjoint-failure",
        role: "assistant",
        content: [
          {
            type: "attachment_error",
            attachment: { code: "delivery-failed", kind: "document", label: "appendix.pdf" },
          },
        ],
      },
    ]);
    expect(region.textContent).toContain("appendix.pdf: Not sent.");
    expect(region.textContent).not.toContain("missing.pdf");

    // 27. Caption + a single >500-char filename announces both the caption and a truncated filename.
    const captionWithOversizedFilename = {
      id: "reply-caption-oversized-filename",
      role: "assistant",
      content: [
        { type: "text", text: "Your report." },
        {
          type: "attachment",
          attachment: {
            kind: "document",
            label: `${"n".repeat(497)}.pdf`,
            url: "/api/chat/media/outgoing/agent%3Amain%3Amain/oversized-cap/full",
          },
        },
      ],
    };
    render([earlier, captionWithOversizedFilename]);
    expect(region.textContent).toContain("Your report.");
    expect(region.textContent).toContain("n".repeat(100));
    expect((region.textContent ?? "").length).toBe(500);

    // 28. Top-level empty `text` or directive-only `text` falls through to string or array `content`.
    render([
      earlier,
      {
        id: "reply-top-directive-string-content",
        role: "assistant",
        text: "MEDIA:/managed/outbound/report.png",
        content: "Your report.",
      },
    ]);
    expect(region.textContent).toBe("Your report.");

    render([
      earlier,
      {
        id: "reply-empty-top-text-array-content",
        role: "assistant",
        text: "",
        content: [
          { type: "text", text: "Your report." },
          {
            type: "image",
            alt: "report.png",
            url: "/api/chat/media/outgoing/agent%3Amain%3Amain/empty-top-1/full",
          },
        ],
      },
    ]);
    expect(region.textContent).toBe("Your report. report.png");

    // 29. An oversized (>500-char) filename does not squeeze `"Your report."` to 1 char; full caption + bounded filename.
    render([
      earlier,
      {
        id: "reply-usable-caption-501-file",
        role: "assistant",
        content: [
          { type: "text", text: "Your report." },
          {
            type: "attachment",
            attachment: {
              kind: "document",
              label: `${"t".repeat(497)}.pdf`,
              url: "/api/chat/media/outgoing/agent%3Amain%3Amain/501-file/full",
            },
          },
        ],
      },
    ]);
    expect(region.textContent).toContain("Your report.");
    expect(region.textContent).toContain("t".repeat(100));
    expect((region.textContent ?? "").length).toBe(500);

    // 30. Mixed inline attachments preserve exact display order (`summary.pdf` before `chart.png`).
    render([
      earlier,
      {
        id: "reply-mixed-inline-order",
        role: "assistant",
        content: [
          {
            type: "text",
            text: "Your files.\nMEDIA:https://example.com/summary.pdf\nMEDIA:https://example.com/chart.png",
          },
        ],
      },
    ]);
    expect(region.textContent).toBe("Your files. summary.pdf chart.png");

    // 31. Flattened top-level `text` mirroring cross-block fenced content does not bypass per-block stripping.
    render([
      earlier,
      {
        id: "reply-flattened-top-text",
        role: "assistant",
        text: "```\nMEDIA:/managed/outbound/report.png\n```",
        content: [
          { type: "text", text: "```" },
          { type: "text", text: "MEDIA:/managed/outbound/report.png" },
          { type: "text", text: "```" },
        ],
      },
    ]);
    expect(region.textContent).not.toContain("MEDIA:");
    expect(region.textContent).not.toContain("report.png");

    // 32. When UTF-16 truncation of a surrogate-pair filename emits "", the filename stays pending
    // and is announced once a same-ID update frees room.
    const emojiPending = {
      id: "reply-emoji-utf16-pending",
      role: "assistant",
      content: [
        { type: "text", text: "Done." },
        {
          type: "attachment_error",
          attachment: {
            code: "file-not-found",
            kind: "document",
            label: `${"h".repeat(435)}.pdf`,
          },
        },
        {
          type: "attachment",
          attachment: {
            kind: "document",
            label: "📄.pdf",
            url: "/api/chat/media/outgoing/agent%3Amain%3Amain/emoji-1/full",
          },
        },
      ],
    };
    render([earlier, emojiPending]);
    expect(region.textContent).not.toContain("📄");

    render([
      earlier,
      {
        id: "reply-emoji-utf16-pending",
        role: "assistant",
        content: [
          { type: "text", text: "Done." },
          {
            type: "attachment",
            attachment: {
              kind: "document",
              label: "📄.pdf",
              url: "/api/chat/media/outgoing/agent%3Amain%3Amain/emoji-1/full",
            },
          },
        ],
      },
    ]);
    expect(region.textContent).toContain("📄.pdf");

    // 33. An 8th failure's filename/status fills the remaining budget before prose.
    const sevenFailures = Array.from({ length: 7 }, (_, i) => ({
      type: "attachment_error",
      attachment: {
        code: "file-not-found",
        kind: "document",
        label: `file0${i}.pdf`,
      },
    }));
    render([
      earlier,
      {
        id: "reply-eighth-failure-priority",
        role: "assistant",
        content: [
          { type: "text", text: "Prose that should not crowd out the 8th failure." },
          ...sevenFailures,
          {
            type: "attachment_error",
            attachment: {
              code: "file-not-found",
              kind: "document",
              label: "report.pdf",
            },
          },
        ],
      },
    ]);
    expect(region.textContent).toContain("report.pdf: Not sent.");
    expect(region.textContent).not.toContain("Prose that should not crowd");

    // 34. Independent top-level caption is preserved when `content` has a stripped MEDIA directive.
    render([
      earlier,
      {
        id: "reply-independent-top-caption",
        role: "assistant",
        text: "Your report.",
        content: [{ type: "text", text: "MEDIA:/managed/outbound/report.png" }],
      },
    ]);
    expect(region.textContent).toBe("Your report.");

    // 35. Structured non-directive legacy /media/ links are announced as delivered attachments.
    render([
      earlier,
      {
        id: "reply-legacy-media-route",
        role: "assistant",
        content: [
          {
            type: "attachment",
            attachment: {
              kind: "audio",
              label: "legacy-audio.mp3",
              url: "/media/legacy-audio.mp3",
            },
          },
        ],
      },
    ]);
    expect(region.textContent).toBe("legacy-audio.mp3");

    // 36. Attachment delivery on an earlier progress row inside an active run is announced even
    // while a later stream segment remains visible.
    const progressRunId = "run-progress-delivery";
    const progressProvisional = {
      id: "progress-row-1",
      role: "assistant",
      runId: progressRunId,
      content: [{ type: "text", text: "MEDIA:/managed/outbound/report.png" }],
    };
    render([earlier, progressProvisional], {
      runId: progressRunId,
      runActive: true,
      stream: "Working...",
      streamStartedAt: 60,
    });
    expect(region.textContent).toBe("Working...");

    const progressDelivered = {
      id: "progress-row-1",
      role: "assistant",
      runId: progressRunId,
      content: [
        {
          type: "image",
          alt: "report.png",
          url: "/api/chat/media/outgoing/agent%3Amain%3Amain/prog-1/full",
        },
      ],
    };
    render([earlier, progressDelivered], {
      runId: progressRunId,
      runActive: true,
      stream: "Working...",
      streamStartedAt: 60,
    });
    expect(region.textContent).toBe("report.png");

    // 37. Active run between stream segments still announces same-ID delivery on an earlier
    // progress row when a later progress row already spoke its caption.
    const betweenRunId = "run-between-segments";
    const row1Provisional = {
      id: "between-row-1",
      role: "assistant",
      runId: betweenRunId,
      content: [{ type: "text", text: "MEDIA:/managed/outbound/report.png" }],
    };
    const row2Caption = {
      id: "between-row-2",
      role: "assistant",
      runId: betweenRunId,
      content: [{ type: "text", text: "Step two." }],
    };
    render([earlier, row1Provisional, row2Caption], {
      runId: betweenRunId,
      runActive: true,
      stream: null,
    });
    expect(region.textContent).toBe("Step two.");

    const row1Delivered = {
      id: "between-row-1",
      role: "assistant",
      runId: betweenRunId,
      content: [
        {
          type: "image",
          alt: "report.png",
          url: "/api/chat/media/outgoing/agent%3Amain%3Amain/between-1/full",
        },
      ],
    };
    render([earlier, row1Delivered, row2Caption], {
      runId: betweenRunId,
      runActive: true,
      stream: null,
    });
    expect(region.textContent).toBe("report.png");

    // 38. Primary reply is budgeted before earlier progress attachments so the primary caption
    // ("Working...") is never starved by heavy progress filenames, and normal-length filenames
    // that don't fit in the leftover budget stay pending instead of truncating to a 2-char fragment.
    const sharedBudgetRunId = "run-shared-budget";
    const bigProgress1 = `${"x".repeat(244)}.pdf`;
    const bigProgress2 = `${"y".repeat(244)}.pdf`;
    const heavyProgressRow = {
      id: "shared-budget-row-1",
      role: "assistant",
      runId: sharedBudgetRunId,
      content: [
        {
          type: "attachment",
          attachment: {
            kind: "document",
            label: bigProgress1,
            url: "/api/chat/media/outgoing/agent%3Amain%3Amain/sb-1/full",
          },
        },
        {
          type: "attachment",
          attachment: {
            kind: "document",
            label: bigProgress2,
            url: "/api/chat/media/outgoing/agent%3Amain%3Amain/sb-2/full",
          },
        },
      ],
    };
    render([earlier, heavyProgressRow], {
      runId: sharedBudgetRunId,
      runActive: true,
      stream: "Working...",
      streamStartedAt: 70,
    });
    expect(region.textContent).toBe(`Working... ${bigProgress1} +1 attached file`);

    // 40. Completed run budgets final answer "Done." ahead of two 248-char progress filenames.
    const completedBudgetRunId = "run-completed-budget";
    const completedBudgetUser = {
      id: "completed-budget-user",
      role: "user",
      content: "Finish",
      idempotencyKey: `${completedBudgetRunId}:user`,
    };
    const completedHeavyProgress = {
      id: "completed-budget-progress",
      role: "assistant",
      runId: completedBudgetRunId,
      phase: "commentary",
      content: heavyProgressRow.content,
    };
    const completedBudgetFinal = {
      id: "completed-budget-final",
      role: "assistant",
      runId: completedBudgetRunId,
      phase: "final_answer",
      content: [{ type: "text", text: "Done." }],
    };
    render([earlier, completedBudgetUser, completedHeavyProgress, completedBudgetFinal]);
    expect(region.textContent).toBe(`Done. ${bigProgress1} +1 attached file`);

    // 41. Progress row 2's normal-length filename ("report.png") is not truncated to "re" when
    // progress row 1 leaves only 2 chars; it stays pending and announces in full on the next update.
    const fragRunId = "run-no-fragment";
    const fragRow1 = {
      id: "frag-row-1",
      role: "assistant",
      runId: fragRunId,
      content: [
        {
          type: "attachment",
          attachment: {
            kind: "document",
            label: `${"p".repeat(483)}.pdf`,
            url: "/api/chat/media/outgoing/agent%3Amain%3Amain/frag-1/full",
          },
        },
      ],
    };
    const fragRow2 = {
      id: "frag-row-2",
      role: "assistant",
      runId: fragRunId,
      content: [
        {
          type: "image",
          alt: "report.png",
          url: "/api/chat/media/outgoing/agent%3Amain%3Amain/frag-2/full",
        },
      ],
    };
    render([earlier, fragRow1, fragRow2], {
      runId: fragRunId,
      runActive: true,
      stream: "Working...",
      streamStartedAt: 80,
    });
    expect(region.textContent).toBe(`Working... ${"p".repeat(483)}.pdf`);
    expect(region.textContent).not.toContain("re");

    // Next transcript update: primary + row 1 are spoken, so row 2's "report.png" announces in full.
    render([earlier, fragRow1, fragRow2], {
      runId: fragRunId,
      runActive: true,
      stream: "Working... almost done.",
      streamStartedAt: 80,
    });
    expect(region.textContent).toBe("report.png");

    // 39. Completed run still announces a late same-ID attachment delivery on an earlier commentary row.
    const completedRunId = "run-completed-progress";
    const completedUser = {
      id: "completed-user-1",
      role: "user",
      content: "Send report",
      idempotencyKey: `${completedRunId}:user`,
    };
    const commentaryProvisional = {
      id: "completed-commentary-1",
      role: "assistant",
      runId: completedRunId,
      phase: "commentary",
      content: [{ type: "text", text: "MEDIA:/managed/outbound/report.png" }],
    };
    const finalOwner = {
      id: "completed-final-1",
      role: "assistant",
      runId: completedRunId,
      phase: "final_answer",
      content: [{ type: "text", text: "Done." }],
    };
    render([earlier, completedUser, commentaryProvisional, finalOwner]);
    expect(region.textContent).toBe("Done.");

    const commentaryDelivered = {
      id: "completed-commentary-1",
      role: "assistant",
      runId: completedRunId,
      phase: "commentary",
      content: [
        {
          type: "image",
          alt: "report.png",
          url: "/api/chat/media/outgoing/agent%3Amain%3Amain/comp-1/full",
        },
      ],
    };
    render([earlier, completedUser, commentaryDelivered, finalOwner]);
    expect(region.textContent).toBe("report.png");

    // 42. Progress row 2 already announced chart.png, then gains report.png while progress row 1
    // consumes 497 units: report.png stays pending (snapshot not overwritten) and announces next.
    const retryProgressRunId = "run-retry-progress";
    const retryRow1Provisional = {
      id: "retry-row-1",
      role: "assistant",
      runId: retryProgressRunId,
      content: [{ type: "text", text: "MEDIA:/managed/outbound/big.pdf" }],
    };
    const retryRow2Chart = {
      id: "retry-row-2",
      role: "assistant",
      runId: retryProgressRunId,
      content: [
        {
          type: "image",
          alt: "chart.png",
          url: "/api/chat/media/outgoing/agent%3Amain%3Amain/retry-chart/full",
        },
      ],
    };
    render([earlier, retryRow1Provisional, retryRow2Chart], {
      runId: retryProgressRunId,
      runActive: true,
      stream: "Working...",
      streamStartedAt: 90,
    });
    expect(region.textContent).toBe("Working... chart.png");

    const retryRow1Big = {
      id: "retry-row-1",
      role: "assistant",
      runId: retryProgressRunId,
      content: [
        {
          type: "attachment",
          attachment: {
            kind: "document",
            label: `${"b".repeat(493)}.pdf`,
            url: "/api/chat/media/outgoing/agent%3Amain%3Amain/retry-big/full",
          },
        },
      ],
    };
    const retryRow2ChartAndReport = {
      id: "retry-row-2",
      role: "assistant",
      runId: retryProgressRunId,
      content: [
        ...retryRow2Chart.content,
        {
          type: "image",
          alt: "report.png",
          url: "/api/chat/media/outgoing/agent%3Amain%3Amain/retry-report/full",
        },
      ],
    };
    render([earlier, retryRow1Big, retryRow2ChartAndReport], {
      runId: retryProgressRunId,
      runActive: true,
      stream: "Working...",
      streamStartedAt: 90,
    });
    expect(region.textContent).toBe(`${"b".repeat(493)}.pdf`);

    // Next transcript update frees the budget and announces row 2's pending report.png.
    render([earlier, retryRow1Big, retryRow2ChartAndReport], {
      runId: retryProgressRunId,
      runActive: true,
      stream: "Working... finalizing.",
      streamStartedAt: 90,
    });
    expect(region.textContent).toBe("report.png");

    // 43. 491-unit failure + "Done." + "report.png" does not emit "re" or mark report.png spoken;
    // removing the failure on a same-ID update announces "report.png" in full.
    const squeezedFailureLabel = `${"s".repeat(431)}.pdf`;
    render([
      earlier,
      {
        id: "reply-squeezed-filename",
        role: "assistant",
        content: [
          { type: "text", text: "Done." },
          {
            type: "attachment_error",
            attachment: { code: "file-not-found", kind: "document", label: squeezedFailureLabel },
          },
          {
            type: "image",
            alt: "report.png",
            url: "/api/chat/media/outgoing/agent%3Amain%3Amain/squeezed/full",
          },
        ],
      },
    ]);
    expect(region.textContent).toContain("Done.");
    expect(region.textContent).not.toMatch(/\bre$/);
    render([
      earlier,
      {
        id: "reply-squeezed-filename",
        role: "assistant",
        content: [
          { type: "text", text: "Done." },
          {
            type: "image",
            alt: "report.png",
            url: "/api/chat/media/outgoing/agent%3Amain%3Amain/squeezed/full",
          },
        ],
      },
    ]);
    expect(region.textContent).toBe("report.png");

    // 44. Completed run budgets a later progress row's named failure BEFORE "Done." and earlier
    // progress filenames (#132102).
    const tierRunId = "run-failure-tier-priority";
    const tierUser = {
      id: "tier-user",
      role: "user",
      content: "Run",
      idempotencyKey: `${tierRunId}:user`,
    };
    const tierRow1 = {
      id: "tier-row-1",
      role: "assistant",
      runId: tierRunId,
      phase: "commentary",
      content: heavyProgressRow.content,
    };
    const tierRow2 = {
      id: "tier-row-2",
      role: "assistant",
      runId: tierRunId,
      phase: "commentary",
      content: [
        {
          type: "attachment_error",
          attachment: { code: "file-not-found", kind: "document", label: "missing.pdf" },
        },
      ],
    };
    const tierFinal = {
      id: "tier-final",
      role: "assistant",
      runId: tierRunId,
      phase: "final_answer",
      content: [{ type: "text", text: "Done." }],
    };
    render([earlier, tierUser, tierRow1, tierRow2, tierFinal]);
    expect(region.textContent).toContain(
      "missing.pdf: Not sent. File not found. Check the path and try again. Done.",
    );
    expect(region.textContent).toContain(bigProgress1);

    // 45. Unchanged settled commentary rows reuse cached media projections across live text deltas
    // while a same-ID replacement recomputes and announces (#179141).
    const cacheRunId = "run-settled-cache";
    const commentaryRows = Array.from({ length: 5 }, (_, i) => ({
      id: `settled-commentary-${i}`,
      role: "assistant",
      runId: cacheRunId,
      phase: "commentary",
      content: [{ type: "text", text: `Checking step ${i}` }],
    }));
    const mediaProjection = await import("./components/chat-message-media-projection.ts");
    const projectSpy = vi.spyOn(mediaProjection, "projectMessageMedia");
    try {
      render([earlier, ...commentaryRows], {
        runId: cacheRunId,
        runActive: true,
        stream: "Live delta 1",
        streamStartedAt: 100,
      });
      expect(region.textContent).toBe("Live delta 1");
      projectSpy.mockClear();

      // Streaming text delta with identical commentary rows should NOT re-project commentary rows.
      render([earlier, ...commentaryRows], {
        runId: cacheRunId,
        runActive: true,
        stream: "Live delta 1 and 2",
        streamStartedAt: 100,
      });
      const commentaryCalls = projectSpy.mock.calls.filter(([msg]) =>
        commentaryRows.includes(msg as (typeof commentaryRows)[number]),
      );
      expect(commentaryCalls).toHaveLength(0);

      // Same-ID replacement of one commentary row with a delivered image recomputes and announces.
      const updatedRows = [
        ...commentaryRows.slice(0, 4),
        {
          id: "settled-commentary-4",
          role: "assistant",
          runId: cacheRunId,
          phase: "commentary",
          content: [
            {
              type: "image",
              alt: "cached-update.png",
              url: "/api/chat/media/outgoing/agent%3Amain%3Amain/cached-1/full",
            },
          ],
        },
      ];
      render([earlier, ...updatedRows], {
        runId: cacheRunId,
        runActive: true,
        stream: "Live delta 1 and 2",
        streamStartedAt: 100,
      });
      expect(region.textContent).toBe("cached-update.png");
    } finally {
      projectSpy.mockRestore();
    }

    // 46. Short first caption stays pending when failure tier leaves only 2 chars, and announces
    // cleanly once the failures clear.
    const failureSuffix = ": Not sent. File not found. Check the path and try again.";
    const clippedCaptionBase = `${"f".repeat(165)}.pdf`;
    const clippedCaptionFailure = {
      type: "attachment_error",
      attachment: {
        kind: "document",
        label: clippedCaptionBase,
        code: "file-not-found",
      },
    };
    render([
      earlier,
      {
        id: "clipped-caption-row",
        role: "assistant",
        content: [
          {
            type: "image",
            alt: "report.png",
            url: "/api/chat/media/outgoing/agent%3Amain%3Amain/cc-1/full",
          },
        ],
      },
    ]);
    expect(region.textContent).toBe("report.png");
    // Two failures totaling exactly 497 chars leave only 2 usable chars for "Done."
    const failureLen = `${clippedCaptionBase}${failureSuffix}`.length;
    const secondFailureLabel = `${"g".repeat(497 - failureLen - 1 - failureSuffix.length - 4)}.pdf`;
    render([
      earlier,
      {
        id: "clipped-caption-row",
        role: "assistant",
        content: [
          { type: "text", text: "Done." },
          clippedCaptionFailure,
          {
            type: "attachment_error",
            attachment: {
              kind: "document",
              label: secondFailureLabel,
              code: "file-not-found",
            },
          },
          {
            type: "image",
            alt: "report.png",
            url: "/api/chat/media/outgoing/agent%3Amain%3Amain/cc-1/full",
          },
        ],
      },
    ]);
    expect(region.textContent?.length).toBe(497);
    expect(region.textContent).not.toContain(" Do");
    expect(region.textContent).not.toContain("Done.");
    // Once failures clear on the same ID, the complete "Done." caption is announced.
    render([
      earlier,
      {
        id: "clipped-caption-row",
        role: "assistant",
        content: [
          { type: "text", text: "Done." },
          {
            type: "image",
            alt: "report.png",
            url: "/api/chat/media/outgoing/agent%3Amain%3Amain/cc-1/full",
          },
        ],
      },
    ]);
    expect(region.textContent).toBe("Done.");

    // 47. A 498-char filename stays pending (no 2-char fragment) when a 491-char failure + "Done."
    // leaves only 2 chars, and announces in full once the failure clears.
    const long498Name = `${"q".repeat(494)}.pdf`;
    const failure491Label = "x".repeat(491 - failureSuffix.length);
    render([
      earlier,
      {
        id: "long498-pending-row",
        role: "assistant",
        content: [
          { type: "text", text: "Done." },
          {
            type: "attachment_error",
            attachment: {
              kind: "document",
              label: failure491Label,
              code: "file-not-found",
            },
          },
          {
            type: "attachment",
            attachment: {
              kind: "document",
              label: long498Name,
              url: `https://example.com/${long498Name}`,
            },
          },
        ],
      },
    ]);
    expect(region.textContent).toBe(`${failure491Label}${failureSuffix} Done.`);
    expect(region.textContent).not.toContain("qq");
    render([
      earlier,
      {
        id: "long498-pending-row",
        role: "assistant",
        content: [
          { type: "text", text: "Done." },
          {
            type: "attachment",
            attachment: {
              kind: "document",
              label: long498Name,
              url: `https://example.com/${long498Name}`,
            },
          },
        ],
      },
    ]);
    expect(region.textContent).toBe(long498Name);

    // 48. Switching UI locale (English -> German) does not re-announce an already-spoken failure
    // on a same-ID update that adds a newly delivered attachment.
    i18n.registerTranslation("de", {
      chat: {
        attachments: {
          notSent: "Nicht gesendet",
          failureFileNotFound: "Datei nicht gefunden. Pfad prüfen und erneut versuchen.",
        },
      },
    });
    try {
      render([
        earlier,
        {
          id: "locale-failure-row",
          role: "assistant",
          content: [
            {
              type: "attachment_error",
              attachment: {
                kind: "document",
                label: "missing.pdf",
                code: "file-not-found",
              },
            },
          ],
        },
      ]);
      expect(region.textContent).toBe(
        "missing.pdf: Not sent. File not found. Check the path and try again.",
      );

      await i18n.setLocale("de");
      render([
        earlier,
        {
          id: "locale-failure-row",
          role: "assistant",
          content: [
            {
              type: "attachment_error",
              attachment: {
                kind: "document",
                label: "missing.pdf",
                code: "file-not-found",
              },
            },
            {
              type: "attachment",
              attachment: {
                kind: "document",
                label: "summary.pdf",
                url: "https://example.com/summary.pdf",
              },
            },
          ],
        },
      ]);
      expect(region.textContent).toBe("summary.pdf");
    } finally {
      await i18n.setLocale("en");
    }

    // 49. Quiet history open defers media projection in TranscriptAnnouncementState for saved
    // assistant rows until a same-ID replacement actually needs a baseline diff.
    const { TranscriptAnnouncementState, latestTranscriptAnnouncement } =
      await import("./components/chat-transcript-announcement.ts");
    const historicalRows = Array.from({ length: 12 }, (_, i) => ({
      id: `quiet-history-${i}`,
      role: "assistant",
      content: [
        { type: "text", text: `Saved answer ${i}` },
        {
          type: "attachment",
          attachment: {
            kind: "document",
            label: `saved-${i}.pdf`,
            url: `https://example.com/saved-${i}.pdf`,
          },
        },
      ],
    }));
    const deferredSpy = vi.spyOn(mediaProjection, "projectMessageMedia");
    try {
      const announcementState = new TranscriptAnnouncementState();
      // Opening quiet history mid-stream (so latestTranscriptAnnouncement reads the live stream,
      // not saved rows) must perform ZERO projectMessageMedia calls on any saved history row.
      announcementState.sync(
        {
          reply: { key: "stream:deferred", text: "Working on follow-up", structured: true },
          messages: historicalRows,
        },
        true,
      );
      expect(announcementState.current).toBeNull();
      expect(deferredSpy).not.toHaveBeenCalled();

      // Same-ID replacement of the deferred tail row lazily projects ONLY that original saved
      // row to compute the baseline diff and announces only the newly added attachment.
      const replacedTail = {
        id: "quiet-history-11",
        role: "assistant",
        content: [
          { type: "text", text: "Saved answer 11" },
          {
            type: "attachment",
            attachment: {
              kind: "document",
              label: "saved-11.pdf",
              url: "https://example.com/saved-11.pdf",
            },
          },
          {
            type: "attachment",
            attachment: {
              kind: "document",
              label: "added-11.pdf",
              url: "https://example.com/added-11.pdf",
            },
          },
        ],
      };
      const updatedReply = latestTranscriptAnnouncement([
        {
          kind: "group",
          key: "group:quiet-history-11",
          role: "assistant",
          messages: [createMessageEntry("assistant:quiet-history-11", replacedTail)],
          timestamp: 1,
          isStreaming: false,
          visibleContent: "text",
        },
      ]);
      announcementState.sync(
        {
          reply: updatedReply,
          messages: [...historicalRows.slice(0, 11), replacedTail],
        },
        true,
      );
      expect(announcementState.current?.text).toBe("added-11.pdf");
      const projectedOlderRows = deferredSpy.mock.calls.filter(([msg]) =>
        historicalRows.slice(0, 11).includes(msg as (typeof historicalRows)[number]),
      );
      expect(projectedOlderRows).toHaveLength(0);
    } finally {
      deferredSpy.mockRestore();
    }

    // 50. Provisional MEDIA:/media/outbound/report.png waits for managed delivery instead of
    // speaking early as a legacy route.
    render([
      earlier,
      {
        id: "provisional-media-outbound",
        role: "assistant",
        content: [{ type: "text", text: "MEDIA:/media/outbound/report.png" }],
      },
    ]);
    expect(region.textContent).not.toContain("report.png");
    render([
      earlier,
      {
        id: "provisional-media-outbound",
        role: "assistant",
        content: [
          {
            type: "image",
            alt: "report.png",
            url: "/api/chat/media/outgoing/agent%3Amain%3Amain/mo-1/full",
          },
        ],
      },
    ]);
    expect(region.textContent).toBe("report.png");

    // 51. Switching locale (English -> German) does not re-announce an unnamed inline image
    // ("Image" -> "Bild") when a same-ID update adds summary.pdf.
    i18n.registerTranslation("de", {
      chat: {
        imageLightbox: {
          untitled: "Bild",
        },
      },
    });
    try {
      render([
        earlier,
        {
          id: "locale-unnamed-image-row",
          role: "assistant",
          content: [
            {
              type: "image",
              url: "data:image/png;base64,iVBORw0KGgo=",
            },
          ],
        },
      ]);
      expect(region.textContent).toBe("Image");

      await i18n.setLocale("de");
      render([
        earlier,
        {
          id: "locale-unnamed-image-row",
          role: "assistant",
          content: [
            {
              type: "image",
              url: "data:image/png;base64,iVBORw0KGgo=",
            },
            {
              type: "attachment",
              attachment: {
                kind: "document",
                label: "summary.pdf",
                url: "https://example.com/summary.pdf",
              },
            },
          ],
        },
      ]);
      expect(region.textContent).toBe("summary.pdf");
    } finally {
      await i18n.setLocale("en");
    }

    // 52. Completed reply with 470-unit named failures + long caption starting
    // "Done. The report is ready." preserves the 29-unit prose opening after the failures.
    const failure470Label = "k".repeat(470 - failureSuffix.length);
    const longCaption = "Done. The report is ready. Here are the full details for review.";
    render([
      earlier,
      {
        id: "failure-470-long-caption",
        role: "assistant",
        content: [
          { type: "text", text: longCaption },
          {
            type: "attachment_error",
            attachment: {
              kind: "document",
              label: failure470Label,
              code: "file-not-found",
            },
          },
        ],
      },
    ]);
    expect(region.textContent).toBe(
      `${failure470Label}${failureSuffix} ${longCaption.slice(0, 29)}`,
    );

    // 53. Opening a saved conversation whose latest completed run has a final answer and 20
    // commentary rows skips projecting all 20 commentary rows on initial quiet baseline setup.
    const savedRunId = "saved-completed-run-20";
    const savedCommentaryRows = Array.from({ length: 20 }, (_, i) => ({
      id: `saved-commentary-${i}`,
      role: "assistant",
      runId: savedRunId,
      phase: "commentary",
      content: [{ type: "text", text: `Commentary step ${i}` }],
    }));
    const savedFinalAnswer = {
      id: "saved-final-answer",
      role: "assistant",
      runId: savedRunId,
      phase: "final_answer",
      content: [{ type: "text", text: "Final saved answer." }],
    };
    const savedRunSpy = vi.spyOn(mediaProjection, "projectMessageMedia");
    try {
      const savedRunFrame = {
        kind: "agent-run-frame" as const,
        key: `run:${savedRunId}`,
        runId: savedRunId,
        boundaryId: savedRunId,
        outcome: {
          kind: "completed" as const,
          actionOwner: createMessageEntry("assistant:saved-final-answer", savedFinalAnswer),
        },
        parts: savedCommentaryRows.map((msg, i) => ({
          kind: "group" as const,
          key: `group:saved-commentary-${i}`,
          role: "assistant",
          messages: [createMessageEntry(`assistant:saved-commentary-${i}`, msg)],
          timestamp: i + 1,
          isStreaming: false,
          visibleContent: "text" as const,
        })),
      };
      const quietState = new TranscriptAnnouncementState();
      const quietReply = latestTranscriptAnnouncement([savedRunFrame]);
      quietState.sync(
        {
          reply: quietReply,
          messages: [...savedCommentaryRows, savedFinalAnswer],
        },
        true,
      );
      expect(quietState.current).toBeNull();
      const commentaryProjections = savedRunSpy.mock.calls.filter(([msg]) =>
        savedCommentaryRows.includes(msg as (typeof savedCommentaryRows)[number]),
      );
      expect(commentaryProjections).toHaveLength(0);
    } finally {
      savedRunSpy.mockRestore();
    }

    // 54. Single-segment local directive MEDIA:/media/report.png stays quiet until managed
    // delivery arrives under the same ID.
    render([
      earlier,
      {
        id: "provisional-media-single-segment",
        role: "assistant",
        content: [{ type: "text", text: "MEDIA:/media/report.png" }],
      },
    ]);
    expect(region.textContent).not.toContain("report.png");
    render([
      earlier,
      {
        id: "provisional-media-single-segment",
        role: "assistant",
        content: [
          {
            type: "image",
            alt: "report.png",
            url: "/api/chat/media/outgoing/agent%3Amain%3Amain/ms-1/full",
          },
        ],
      },
    ]);
    expect(region.textContent).toBe("report.png");

    // 55. Completed frame emits earlier commentary row's named failure cues intact before
    // budgeting final prose (#132102).
    const reserveRunId = "run-reserve-final-answer";
    const reserveUser = {
      id: "reserve-user",
      role: "user",
      content: [{ type: "text", text: "Run it" }],
    };
    const reserveFail1Label = `${"r".repeat(165)}.pdf`;
    const reserveFail1Len = `${reserveFail1Label}${failureSuffix}`.length;
    const reserveFail2Label = `${"s".repeat(497 - reserveFail1Len - 1 - failureSuffix.length - 4)}.pdf`;
    const reserveCommentary = {
      id: "reserve-commentary",
      role: "assistant",
      runId: reserveRunId,
      phase: "commentary",
      content: [
        {
          type: "attachment_error",
          attachment: { kind: "document", label: reserveFail1Label, code: "file-not-found" },
        },
        {
          type: "attachment_error",
          attachment: { kind: "document", label: reserveFail2Label, code: "file-not-found" },
        },
      ],
    };
    const reserveFinal = {
      id: "reserve-final",
      role: "assistant",
      runId: reserveRunId,
      phase: "final_answer",
      content: [{ type: "text", text: "Done." }],
    };
    render([earlier, reserveUser, reserveCommentary, reserveFinal]);
    expect(region.textContent).toBe(
      `${reserveFail1Label}${failureSuffix} ${reserveFail2Label}${failureSuffix} Do`,
    );

    // 56. Overflow on a commentary row settles against transcript updates, NOT identical redraws:
    // Done. + two 248-char filenames emits Done. + filename 1; an identical redraw stays quiet;
    // a subsequent real transcript update emits filename 2.
    const redrawRunId = "run-redraw-overflow";
    const redrawUser = {
      id: "redraw-user",
      role: "user",
      content: [{ type: "text", text: "Send files" }],
    };
    const redrawFile1 = `${"u".repeat(244)}.pdf`;
    const redrawFile2 = `${"v".repeat(244)}.pdf`;
    const redrawCommentary = {
      id: "redraw-commentary",
      role: "assistant",
      runId: redrawRunId,
      phase: "commentary",
      content: [
        {
          type: "attachment",
          attachment: {
            kind: "document",
            label: redrawFile1,
            url: `https://example.com/${redrawFile1}`,
          },
        },
        {
          type: "attachment",
          attachment: {
            kind: "document",
            label: redrawFile2,
            url: `https://example.com/${redrawFile2}`,
          },
        },
      ],
    };
    const redrawFinal = {
      id: "redraw-final",
      role: "assistant",
      runId: redrawRunId,
      phase: "final_answer",
      content: [{ type: "text", text: "Done." }],
    };
    const redrawBatch = [earlier, redrawUser, redrawCommentary, redrawFinal];
    render(redrawBatch);
    expect(region.textContent).toBe(`Done. ${redrawFile1} +1 attached file`);

    // Identical redraw must NOT grant a fresh budget to announce filename 2.
    render(redrawBatch);
    expect(region.textContent).toBe(`Done. ${redrawFile1} +1 attached file`);

    // A subsequent real transcript update on the commentary row DOES announce filename 2.
    const redrawCommentaryUpdated = {
      ...redrawCommentary,
      content: [
        {
          type: "attachment",
          attachment: {
            kind: "document",
            label: redrawFile2,
            url: `https://example.com/${redrawFile2}`,
          },
        },
      ],
    };
    render([earlier, redrawUser, redrawCommentaryUpdated, redrawFinal]);
    expect(region.textContent).toBe(redrawFile2);

    // 57. Attachment updates received while muted (announce: false) stay quiet on reactivation,
    // while cues already pending before muting are preserved.
    const mutedState = new TranscriptAnnouncementState();
    const mutedBaseMsg = {
      id: "muted-update-row",
      role: "assistant",
      content: [{ type: "text", text: "Your report." }],
    };
    const mutedBaseReply = latestTranscriptAnnouncement([
      {
        kind: "group",
        key: "group:muted-update-row",
        role: "assistant",
        messages: [createMessageEntry("assistant:muted-update-row", mutedBaseMsg)],
        timestamp: 1,
        isStreaming: false,
        visibleContent: "text",
      },
    ]);
    // Initialize quiet history, then announce "Your report."
    mutedState.sync({ reply: null, messages: [earlier] }, true);
    mutedState.sync({ reply: mutedBaseReply, messages: [earlier, mutedBaseMsg] }, true);
    expect(mutedState.current?.text).toBe("Your report.");

    // Mute (e.g. transcript search opened), then same reply gains summary.pdf while muted.
    const mutedUpdatedMsg = {
      id: "muted-update-row",
      role: "assistant",
      content: [
        { type: "text", text: "Your report." },
        {
          type: "attachment",
          attachment: {
            kind: "document",
            label: "summary.pdf",
            url: "https://example.com/summary.pdf",
          },
        },
      ],
    };
    const mutedUpdatedReply = latestTranscriptAnnouncement([
      {
        kind: "group",
        key: "group:muted-update-row",
        role: "assistant",
        messages: [createMessageEntry("assistant:muted-update-row", mutedUpdatedMsg)],
        timestamp: 1,
        isStreaming: false,
        visibleContent: "text",
      },
    ]);
    mutedState.sync({ reply: mutedBaseReply, messages: [earlier, mutedBaseMsg] }, false);
    mutedState.sync({ reply: mutedUpdatedReply, messages: [earlier, mutedUpdatedMsg] }, false);
    expect(mutedState.current).toBeNull();

    // Unmute with the same transcript: summary.pdf arrived while muted, so it stays quiet.
    mutedState.sync({ reply: mutedUpdatedReply, messages: [earlier, mutedUpdatedMsg] }, true);
    expect(mutedState.current).toBeNull();

    // 58. Completed commentary-only run (no final answer) with an earlier missing.pdf failure and
    // a later row carrying two 248-unit delivered filenames announces missing.pdf first.
    const noFinalRunId = "run-commentary-only-failure";
    const noFinalUser = {
      id: "nofinal-user",
      role: "user",
      content: [{ type: "text", text: "Export all" }],
    };
    const noFinalRow1 = {
      id: "nofinal-row-1",
      role: "assistant",
      runId: noFinalRunId,
      phase: "commentary",
      content: [
        {
          type: "attachment_error",
          attachment: { kind: "document", label: "missing.pdf", code: "file-not-found" },
        },
      ],
    };
    const noFinalFile1 = `${"w".repeat(244)}.pdf`;
    const noFinalFile2 = `${"y".repeat(244)}.pdf`;
    const noFinalRow2 = {
      id: "nofinal-row-2",
      role: "assistant",
      runId: noFinalRunId,
      phase: "commentary",
      content: [
        {
          type: "attachment",
          attachment: {
            kind: "document",
            label: noFinalFile1,
            url: `https://example.com/${noFinalFile1}`,
          },
        },
        {
          type: "attachment",
          attachment: {
            kind: "document",
            label: noFinalFile2,
            url: `https://example.com/${noFinalFile2}`,
          },
        },
      ],
    };
    const noFinalFrame = {
      kind: "agent-run-frame" as const,
      key: `run:${noFinalRunId}`,
      runId: noFinalRunId,
      boundaryId: noFinalRunId,
      outcome: {
        kind: "completed" as const,
        actionOwner: null,
      },
      parts: [
        {
          kind: "group" as const,
          key: "group:nofinal-row-1",
          role: "assistant",
          messages: [createMessageEntry("assistant:nofinal-row-1", noFinalRow1)],
          timestamp: 1,
          isStreaming: false,
          visibleContent: "non-text" as const,
        },
        {
          kind: "group" as const,
          key: "group:nofinal-row-2",
          role: "assistant",
          messages: [createMessageEntry("assistant:nofinal-row-2", noFinalRow2)],
          timestamp: 2,
          isStreaming: false,
          visibleContent: "non-text" as const,
        },
      ],
    };
    const noFinalState = new TranscriptAnnouncementState();
    noFinalState.sync({ reply: null, messages: [earlier, noFinalUser] }, true);
    const noFinalReply = latestTranscriptAnnouncement([noFinalFrame]);
    noFinalState.sync(
      { reply: noFinalReply, messages: [earlier, noFinalUser, noFinalRow1, noFinalRow2] },
      true,
    );
    expect(noFinalState.current?.text).toBe(
      `missing.pdf: Not sent. File not found. Check the path and try again. ${noFinalFile1} +1 attached file`,
    );

    // 59. Pending attachment cues on a non-emitted progress row survive a mute/unmute cycle
    // (transcript search) and still announce when a later transcript update frees budget.
    const searchPendingRunId = "run-search-pending-progress";
    const searchRow1Big = {
      id: "search-row-1",
      role: "assistant",
      runId: searchPendingRunId,
      phase: "commentary",
      content: [
        {
          type: "attachment",
          attachment: {
            kind: "document",
            label: `${"m".repeat(493)}.pdf`,
            url: `https://example.com/${"m".repeat(493)}.pdf`,
          },
        },
      ],
    };
    const searchRow2Pending = {
      id: "search-row-2",
      role: "assistant",
      runId: searchPendingRunId,
      phase: "commentary",
      content: [
        {
          type: "image",
          alt: "report.png",
          url: "/api/chat/media/outgoing/agent%3Amain%3Amain/sp-2/full",
        },
      ],
    };
    const buildSearchFrame = (streamText: string, includeProgress: boolean) => ({
      kind: "agent-run-frame" as const,
      key: `run:${searchPendingRunId}`,
      runId: searchPendingRunId,
      boundaryId: searchPendingRunId,
      outcome: { kind: "active" as const },
      parts: [
        ...(includeProgress
          ? [
              {
                kind: "group" as const,
                key: "group:search-row-1",
                role: "assistant",
                messages: [createMessageEntry("assistant:search-row-1", searchRow1Big)],
                timestamp: 1,
                isStreaming: false,
                visibleContent: "non-text" as const,
              },
              {
                kind: "group" as const,
                key: "group:search-row-2",
                role: "assistant",
                messages: [createMessageEntry("assistant:search-row-2", searchRow2Pending)],
                timestamp: 2,
                isStreaming: false,
                visibleContent: "non-text" as const,
              },
            ]
          : []),
        {
          kind: "stream-run" as const,
          key: "stream-run:search",
          parts: [
            {
              kind: "stream" as const,
              key: "stream:search",
              text: streamText,
              startedAt: 3,
              isStreaming: true,
            },
          ],
        },
      ],
    });
    const searchPendingState = new TranscriptAnnouncementState();
    searchPendingState.sync({ reply: null, messages: [earlier] }, true);
    const searchInitialReply = latestTranscriptAnnouncement([
      buildSearchFrame("Working...", false),
    ]);
    searchPendingState.sync({ reply: searchInitialReply, messages: [earlier] }, true);
    expect(searchPendingState.current?.text).toBe("Working...");

    // Next update: row 1 consumes 497 units, so row 2's report.png cannot emit yet.
    const searchBusyReply = latestTranscriptAnnouncement([
      buildSearchFrame("Working... step 2", true),
    ]);
    searchPendingState.sync(
      { reply: searchBusyReply, messages: [earlier, searchRow1Big, searchRow2Pending] },
      true,
    );
    expect(searchPendingState.current?.text).toBe(`${"m".repeat(493)}.pdf`);

    // Open and close transcript search (mute -> unmute) on the unchanged transcript.
    searchPendingState.sync(
      { reply: searchBusyReply, messages: [earlier, searchRow1Big, searchRow2Pending] },
      false,
    );
    expect(searchPendingState.current).toBeNull();
    searchPendingState.sync(
      { reply: searchBusyReply, messages: [earlier, searchRow1Big, searchRow2Pending] },
      true,
    );
    expect(searchPendingState.current).toBeNull();

    // Subsequent real transcript update frees budget -> report.png STILL announces!
    const searchFreedReply = latestTranscriptAnnouncement([
      buildSearchFrame("Working... step 3", true),
    ]);
    searchPendingState.sync(
      { reply: searchFreedReply, messages: [earlier, searchRow1Big, searchRow2Pending] },
      true,
    );
    expect(searchPendingState.current?.text).toBe("report.png");

    // 60. Opening and closing transcript search on a 3-file overflow fixture without transcript
    // changes stays quiet instead of speaking the 3rd file on unmute.
    const threeFileMuteState = new TranscriptAnnouncementState();
    threeFileMuteState.sync({ reply: null, messages: [earlier] }, true);
    const threeFileMuteMsg = {
      id: "three-file-mute-row",
      role: "assistant",
      content: [1, 2, 3].map((n) => ({
        type: "attachment",
        attachment: {
          kind: "document",
          label: `${String(n).repeat(186)}.pdf`,
          url: `https://example.com/${String(n).repeat(186)}.pdf`,
        },
      })),
    };
    const threeFileMuteReply = latestTranscriptAnnouncement([
      {
        kind: "group",
        key: "group:three-file-mute",
        role: "assistant",
        messages: [createMessageEntry("assistant:three-file-mute-row", threeFileMuteMsg)],
        timestamp: 1,
        isStreaming: false,
        visibleContent: "non-text",
      },
    ]);
    threeFileMuteState.sync(
      { reply: threeFileMuteReply, messages: [earlier, threeFileMuteMsg] },
      true,
    );
    expect(threeFileMuteState.current?.text).toBe(
      `${"1".repeat(186)}.pdf ${"2".repeat(186)}.pdf +1 attached file`,
    );
    threeFileMuteState.sync(
      { reply: threeFileMuteReply, messages: [earlier, threeFileMuteMsg] },
      false,
    );
    threeFileMuteState.sync(
      { reply: threeFileMuteReply, messages: [earlier, threeFileMuteMsg] },
      true,
    );
    expect(threeFileMuteState.current).toBeNull();

    // 61. Completed run with earlier missing.pdf failure + 500-unit final prose + delivered
    // summary.pdf reserves room for both attachment cues alongside a bounded prose excerpt.
    const longFinalRunId = "run-long-final-with-cues";
    const longFinalUser = {
      id: "longfinal-user",
      role: "user",
      content: [{ type: "text", text: "Summarize everything" }],
    };
    const longFinalCommentary = {
      id: "longfinal-commentary",
      role: "assistant",
      runId: longFinalRunId,
      phase: "commentary",
      content: [
        {
          type: "attachment_error",
          attachment: { kind: "document", label: "missing.pdf", code: "file-not-found" },
        },
      ],
    };
    const longFinalProse = `Summary ready. ${"z".repeat(485)}`;
    const longFinalAnswer = {
      id: "longfinal-answer",
      role: "assistant",
      runId: longFinalRunId,
      phase: "final_answer",
      content: [
        { type: "text", text: longFinalProse },
        {
          type: "attachment",
          attachment: {
            kind: "document",
            label: "summary.pdf",
            url: "https://example.com/summary.pdf",
          },
        },
      ],
    };
    render([earlier, longFinalUser, longFinalCommentary, longFinalAnswer]);
    expect(region.textContent?.length).toBeLessThanOrEqual(500);
    expect(region.textContent).toContain("Summary ready.");
    expect(region.textContent).toContain(
      "missing.pdf: Not sent. File not found. Check the path and try again.",
    );
    expect(region.textContent).toContain("summary.pdf");

    // 62. Active transcript search filtering to an older message still tracks unfiltered
    // attachment updates and preserves overflow batch signatures while muted.
    const { getTranscriptState } = await import("./components/chat-thread-interactions.ts");
    const { compileTranscriptSearch } = await import("./chat-transcript-query.ts");
    const searchPaneId = "search-hidden-announcement-pane";
    const searchContainer = createComposerContainer();
    const searchTranscript = createTestTranscript();
    const olderNeedleMsg = {
      id: "search-older-needle",
      role: "assistant",
      content: [{ type: "text", text: "Older archive needle." }],
    };
    const renderSearch = (messages: unknown[]) =>
      renderChatInto(searchContainer, {
        transcript: searchTranscript,
        paneId: searchPaneId,
        messages,
      });

    // (a) Spoken "Your report." -> search filters to older message -> same-ID summary.pdf
    // arrives while filtered out -> closing search stays quiet.
    renderSearch([olderNeedleMsg]);
    await waitForElement(searchContainer, ".chat-virtual-row");
    const searchRegion = expectDefined(
      searchContainer.querySelector(".chat-transcript-announcement"),
      "search transcript live region",
    );
    expect(searchRegion.textContent).toBe("");

    const searchReportBase = {
      id: "search-report-row",
      role: "assistant",
      content: [{ type: "text", text: "Your report." }],
    };
    renderSearch([olderNeedleMsg, searchReportBase]);
    expect(searchRegion.textContent).toBe("Your report.");

    const paneSearch = getTranscriptState(searchPaneId).search;
    paneSearch.toggle();
    paneSearch.setQuery(compileTranscriptSearch("needle"));
    const searchReportWithPdf = {
      id: "search-report-row",
      role: "assistant",
      content: [
        { type: "text", text: "Your report." },
        {
          type: "attachment",
          attachment: {
            kind: "document",
            label: "summary.pdf",
            url: "https://example.com/summary.pdf",
          },
        },
      ],
    };
    renderSearch([olderNeedleMsg, searchReportWithPdf]);
    expect(searchRegion.textContent).toBe("");

    paneSearch.close();
    renderSearch([olderNeedleMsg, searchReportWithPdf]);
    expect(searchRegion.textContent).toBe("");

    // (b) 3-file overflow cue pending -> search filters to older message -> closing search
    // with unchanged transcript stays quiet (does not announce the 3rd file).
    const searchThreeFiles = {
      id: "search-three-files-row",
      role: "assistant",
      content: [1, 2, 3].map((n) => ({
        type: "attachment",
        attachment: {
          kind: "document",
          label: `${String(n).repeat(186)}.pdf`,
          url: `https://example.com/${String(n).repeat(186)}.pdf`,
        },
      })),
    };
    renderSearch([olderNeedleMsg, searchReportWithPdf, searchThreeFiles]);
    expect(searchRegion.textContent).toBe(
      `${"1".repeat(186)}.pdf ${"2".repeat(186)}.pdf +1 attached file`,
    );

    paneSearch.toggle();
    paneSearch.setQuery(compileTranscriptSearch("needle"));
    renderSearch([olderNeedleMsg, searchReportWithPdf, searchThreeFiles]);
    expect(searchRegion.textContent).toBe("");

    paneSearch.close();
    renderSearch([olderNeedleMsg, searchReportWithPdf, searchThreeFiles]);
    expect(searchRegion.textContent).toBe("");

    // 63. Active search filter reuses the filtered visible cache across consecutive unchanged
    // renders instead of clobbering it with unfiltered announcement projection.
    const chatThreadBuild = await import("./chat-thread-build.ts");
    const buildItemsSpy = vi.spyOn(chatThreadBuild, "buildChatItems");
    try {
      const stableSearchProps = {
        transcript: searchTranscript,
        paneId: searchPaneId,
        messages: [olderNeedleMsg, searchReportWithPdf],
        toolMessages: [] as unknown[],
        queue: [] as ChatQueueItem[],
        streamSegments: [] as never[],
      };
      paneSearch.toggle();
      paneSearch.setQuery(compileTranscriptSearch("needle"));
      renderChatInto(searchContainer, stableSearchProps);
      buildItemsSpy.mockClear();
      renderChatInto(searchContainer, stableSearchProps);
      expect(buildItemsSpy).not.toHaveBeenCalled();
    } finally {
      paneSearch.close();
      buildItemsSpy.mockRestore();
    }

    // 64. Same-ID reply replacing a delivered report.pdf with a distinct report.pdf at a
    // different managed URL announces "report.pdf" again for the new delivered file.
    const sameNameState = new TranscriptAnnouncementState();
    const readSameNameAnnouncement = () => sameNameState.current?.text;
    sameNameState.sync({ reply: null, messages: [earlier] }, true);
    const sameNameMsgA = {
      id: "same-name-new-url-row",
      role: "assistant",
      content: [
        {
          type: "attachment",
          attachment: {
            kind: "document",
            label: "report.pdf",
            url: "/media/managed/a/report.pdf",
          },
        },
      ],
    };
    const sameNameReplyA = latestTranscriptAnnouncement([
      {
        kind: "group",
        key: "group:same-name-new-url-row",
        role: "assistant",
        messages: [createMessageEntry("assistant:same-name-new-url-row", sameNameMsgA)],
        timestamp: 1,
        isStreaming: false,
        visibleContent: "non-text",
      },
    ]);
    sameNameState.sync({ reply: sameNameReplyA, messages: [earlier, sameNameMsgA] }, true);
    expect(sameNameState.current?.text).toBe("report.pdf");

    sameNameState.current = null;
    const sameNameMsgB = {
      id: "same-name-new-url-row",
      role: "assistant",
      content: [
        {
          type: "attachment",
          attachment: {
            kind: "document",
            label: "report.pdf",
            url: "/media/managed/b/report.pdf",
          },
        },
      ],
    };
    const sameNameReplyB = latestTranscriptAnnouncement([
      {
        kind: "group",
        key: "group:same-name-new-url-row",
        role: "assistant",
        messages: [createMessageEntry("assistant:same-name-new-url-row", sameNameMsgB)],
        timestamp: 1,
        isStreaming: false,
        visibleContent: "non-text",
      },
    ]);
    sameNameState.sync({ reply: sameNameReplyB, messages: [earlier, sameNameMsgB] }, true);
    expect(readSameNameAnnouncement()).toBe("report.pdf");

    // 65. A 495-char filename beside a long caption stays pending (cannot fit beside even the
    // 8-unit minimum excerpt), and announces its full 495-char name when a same-ID update leaves
    // room.
    const long470Name = `${"n".repeat(491)}.pdf`;
    const longCaptionFor470 =
      "Here is the detailed quarterly summary report you requested for review.";
    render([
      earlier,
      {
        id: "long470-caption-pending",
        role: "assistant",
        content: [
          { type: "text", text: longCaptionFor470 },
          {
            type: "attachment",
            attachment: {
              kind: "document",
              label: long470Name,
              url: `https://example.com/${long470Name}`,
            },
          },
        ],
      },
    ]);
    expect(region.textContent).toBe(`${longCaptionFor470} +1 attached file`);
    expect(region.textContent).not.toContain("nnnn");

    render([
      earlier,
      {
        id: "long470-caption-pending",
        role: "assistant",
        content: [
          {
            type: "attachment",
            attachment: {
              kind: "document",
              label: long470Name,
              url: `https://example.com/${long470Name}`,
            },
          },
        ],
      },
    ]);
    expect(region.textContent).toBe(long470Name);

    // 66. Partial streaming MEDIA: prefix stays quiet across split chunks ("MEDIA:" ->
    // "MEDIA:/managed/outbound/report.png") and announces "report.png" once delivered.
    const partialMediaRunId = "run-partial-media-stream";
    const partialStreamContainer = createComposerContainer();
    const partialStreamTranscript = createTestTranscript();
    renderChatInto(partialStreamContainer, {
      transcript: partialStreamTranscript,
      messages: [earlier],
    });
    await waitForElement(partialStreamContainer, ".chat-virtual-row");
    const partialStreamRegion = expectDefined(
      partialStreamContainer.querySelector(".chat-transcript-announcement"),
      "partial media live region",
    );
    expect(partialStreamRegion.textContent).toBe("");

    renderChatInto(partialStreamContainer, {
      transcript: partialStreamTranscript,
      messages: [earlier],
      runId: partialMediaRunId,
      runActive: true,
      stream: "MEDIA:",
      streamStartedAt: 300,
    });
    expect(partialStreamRegion.textContent).toBe("");

    renderChatInto(partialStreamContainer, {
      transcript: partialStreamTranscript,
      messages: [earlier],
      runId: partialMediaRunId,
      runActive: true,
      stream: "MEDIA:/managed/outbound/report.png",
      streamStartedAt: 300,
    });
    expect(partialStreamRegion.textContent).toBe("");

    renderChatInto(partialStreamContainer, {
      transcript: partialStreamTranscript,
      messages: [
        earlier,
        {
          id: "partial-media-delivered",
          role: "assistant",
          runId: partialMediaRunId,
          content: [
            {
              type: "image",
              alt: "report.png",
              url: "/api/chat/media/outgoing/agent%3Amain%3Amain/pm-1/full",
            },
          ],
        },
      ],
      runId: null,
      runActive: false,
      stream: null,
      streamStartedAt: null,
    });
    expect(partialStreamRegion.textContent).toBe("report.png");

    // 67. Consecutive unchanged renders with 400 saved messages perform 0 baseline-key scans.
    const identityMod = await import("./chat-thread-item-identity.ts");
    const fourHundredMessages = Array.from({ length: 400 }, (_, i) => ({
      id: `saved-400-${i}`,
      role: "assistant",
      content: [{ type: "text", text: `History message ${i}` }],
    }));
    const scanState = new TranscriptAnnouncementState();
    scanState.sync({ reply: null, messages: fourHundredMessages }, true);
    const sourceKeySpy = vi.spyOn(identityMod, "transcriptMessageSourceKey");
    try {
      scanState.sync({ reply: null, messages: fourHundredMessages }, true);
      scanState.sync({ reply: null, messages: fourHundredMessages }, false);
      scanState.sync({ reply: null, messages: fourHundredMessages }, true);
      expect(sourceKeySpy).not.toHaveBeenCalled();
    } finally {
      sourceKeySpy.mockRestore();
    }

    // 68. Unclosed wrapped directive (**MEDIA:/managed/outbound/report.png -> closed -> delivered)
    // and lowercase directive (media: -> media:/managed/outbound/report.png -> delivered) never
    // leak raw directives or paths into the live region.
    const wrappedRunId = "run-wrapped-partial-media";
    const wrappedContainer = createComposerContainer();
    const wrappedTranscript = createTestTranscript();
    renderChatInto(wrappedContainer, {
      transcript: wrappedTranscript,
      messages: [earlier],
    });
    await waitForElement(wrappedContainer, ".chat-virtual-row");
    const wrappedRegion = expectDefined(
      wrappedContainer.querySelector(".chat-transcript-announcement"),
      "wrapped partial media live region",
    );
    expect(wrappedRegion.textContent).toBe("");

    renderChatInto(wrappedContainer, {
      transcript: wrappedTranscript,
      messages: [earlier],
      runId: wrappedRunId,
      runActive: true,
      stream: "**MEDIA:/managed/outbound/report.png",
      streamStartedAt: 310,
    });
    expect(wrappedRegion.textContent).toBe("");

    renderChatInto(wrappedContainer, {
      transcript: wrappedTranscript,
      messages: [earlier],
      runId: wrappedRunId,
      runActive: true,
      stream: "**MEDIA:/managed/outbound/report.png**",
      streamStartedAt: 310,
    });
    expect(wrappedRegion.textContent).toBe("");

    renderChatInto(wrappedContainer, {
      transcript: wrappedTranscript,
      messages: [
        earlier,
        {
          id: "wrapped-media-delivered",
          role: "assistant",
          runId: wrappedRunId,
          content: [
            {
              type: "image",
              alt: "report.png",
              url: "/api/chat/media/outgoing/agent%3Amain%3Amain/wm-1/full",
            },
          ],
        },
      ],
      runId: null,
      runActive: false,
      stream: null,
      streamStartedAt: null,
    });
    expect(wrappedRegion.textContent).toBe("report.png");

    // 69. Lowercase split media: directive stays quiet across chunks and announces report.png
    // once delivered.
    const lowerRunId = "run-lower-partial-media";
    const lowerContainer = createComposerContainer();
    const lowerTranscript = createTestTranscript();
    renderChatInto(lowerContainer, {
      transcript: lowerTranscript,
      messages: [earlier],
    });
    await waitForElement(lowerContainer, ".chat-virtual-row");
    const lowerRegion = expectDefined(
      lowerContainer.querySelector(".chat-transcript-announcement"),
      "lowercase partial media live region",
    );
    renderChatInto(lowerContainer, {
      transcript: lowerTranscript,
      messages: [earlier],
      runId: lowerRunId,
      runActive: true,
      stream: "media:",
      streamStartedAt: 320,
    });
    expect(lowerRegion.textContent).toBe("");

    renderChatInto(lowerContainer, {
      transcript: lowerTranscript,
      messages: [earlier],
      runId: lowerRunId,
      runActive: true,
      stream: "media:/managed/outbound/report.png",
      streamStartedAt: 320,
    });
    expect(lowerRegion.textContent).toBe("");

    renderChatInto(lowerContainer, {
      transcript: lowerTranscript,
      messages: [
        earlier,
        {
          id: "lower-media-delivered",
          role: "assistant",
          runId: lowerRunId,
          content: [
            {
              type: "image",
              alt: "report.png",
              url: "/api/chat/media/outgoing/agent%3Amain%3Amain/lm-1/full",
            },
          ],
        },
      ],
      runId: null,
      runActive: false,
      stream: null,
      streamStartedAt: null,
    });
    expect(lowerRegion.textContent).toBe("report.png");

    // 70. Plain prose starting with "M" (held as possible MEDIA: prefix) is immediately announced
    // once the live stream grows to "Morning update" without changing structural generation.
    const proseStreamRunId = "run-withheld-prose-growth";
    const proseStreamContainer = createComposerContainer();
    const proseStreamTranscript = createTestTranscript();
    const proseStreamMessages = [earlier];
    const proseStreamToolMessages: unknown[] = [];
    const proseStreamQueue: ChatQueueItem[] = [];
    const proseStreamSegments: never[] = [];
    renderChatInto(proseStreamContainer, {
      transcript: proseStreamTranscript,
      messages: proseStreamMessages,
      toolMessages: proseStreamToolMessages,
      queue: proseStreamQueue,
      streamSegments: proseStreamSegments,
    });
    await waitForElement(proseStreamContainer, ".chat-virtual-row");
    const proseStreamRegion = expectDefined(
      proseStreamContainer.querySelector(".chat-transcript-announcement"),
      "withheld prose growth live region",
    );
    renderChatInto(proseStreamContainer, {
      transcript: proseStreamTranscript,
      messages: proseStreamMessages,
      toolMessages: proseStreamToolMessages,
      queue: proseStreamQueue,
      streamSegments: proseStreamSegments,
      runId: proseStreamRunId,
      runActive: true,
      stream: "M",
      streamStartedAt: 330,
    });
    expect(proseStreamRegion.textContent).toBe("");

    renderChatInto(proseStreamContainer, {
      transcript: proseStreamTranscript,
      messages: proseStreamMessages,
      toolMessages: proseStreamToolMessages,
      queue: proseStreamQueue,
      streamSegments: proseStreamSegments,
      runId: proseStreamRunId,
      runActive: true,
      stream: "Morning update",
      streamStartedAt: 330,
    });
    expect(proseStreamRegion.textContent).toBe("Morning update");

    // 71. Incomplete media payload ("MEDIA:report" -> "MEDIA:report.png" -> delivered report.png)
    // stays quiet during streaming and announces "report.png" once delivered.
    const incompletePayloadRunId = "run-incomplete-media-payload";
    const incompletePayloadContainer = createComposerContainer();
    const incompletePayloadTranscript = createTestTranscript();
    renderChatInto(incompletePayloadContainer, {
      transcript: incompletePayloadTranscript,
      messages: [earlier],
    });
    await waitForElement(incompletePayloadContainer, ".chat-virtual-row");
    const incompletePayloadRegion = expectDefined(
      incompletePayloadContainer.querySelector(".chat-transcript-announcement"),
      "incomplete payload live region",
    );
    renderChatInto(incompletePayloadContainer, {
      transcript: incompletePayloadTranscript,
      messages: [earlier],
      runId: incompletePayloadRunId,
      runActive: true,
      stream: "MEDIA:report",
      streamStartedAt: 340,
    });
    expect(incompletePayloadRegion.textContent).toBe("");

    renderChatInto(incompletePayloadContainer, {
      transcript: incompletePayloadTranscript,
      messages: [earlier],
      runId: incompletePayloadRunId,
      runActive: true,
      stream: "MEDIA:report.png",
      streamStartedAt: 340,
    });
    expect(incompletePayloadRegion.textContent).toBe("");

    renderChatInto(incompletePayloadContainer, {
      transcript: incompletePayloadTranscript,
      messages: [
        earlier,
        {
          id: "incomplete-payload-delivered",
          role: "assistant",
          runId: incompletePayloadRunId,
          content: [
            {
              type: "image",
              alt: "report.png",
              url: "/api/chat/media/outgoing/agent%3Amain%3Amain/ip-1/full",
            },
          ],
        },
      ],
      runId: null,
      runActive: false,
      stream: null,
      streamStartedAt: null,
    });
    expect(incompletePayloadRegion.textContent).toBe("report.png");

    // 72. When Find has 0 matching rows, a same-ID attachment delivery while muted is still
    // baselined so closing Find stays quiet.
    const zeroMatchPaneId = "search-zero-match-pane";
    const zeroMatchContainer = createComposerContainer();
    const zeroMatchTranscript = createTestTranscript();
    const renderZeroMatch = (messages: unknown[]) =>
      renderChatInto(zeroMatchContainer, {
        transcript: zeroMatchTranscript,
        paneId: zeroMatchPaneId,
        messages,
      });
    renderZeroMatch([olderNeedleMsg]);
    await waitForElement(zeroMatchContainer, ".chat-virtual-row");
    const zeroMatchRegion = expectDefined(
      zeroMatchContainer.querySelector(".chat-transcript-announcement"),
      "zero-match search live region",
    );
    const zeroMatchBase = {
      id: "zero-match-report",
      role: "assistant",
      content: [{ type: "text", text: "Your report." }],
    };
    renderZeroMatch([olderNeedleMsg, zeroMatchBase]);
    expect(zeroMatchRegion.textContent).toBe("Your report.");

    const zeroMatchSearch = getTranscriptState(zeroMatchPaneId).search;
    zeroMatchSearch.toggle();
    zeroMatchSearch.setQuery(compileTranscriptSearch("zzzz-no-match-anywhere"));
    const zeroMatchUpdated = {
      id: "zero-match-report",
      role: "assistant",
      content: [
        { type: "text", text: "Your report." },
        {
          type: "attachment",
          attachment: {
            kind: "document",
            label: "summary.pdf",
            url: "https://example.com/summary.pdf",
          },
        },
      ],
    };
    renderZeroMatch([olderNeedleMsg, zeroMatchUpdated]);
    expect(zeroMatchRegion.textContent).toBe("");

    zeroMatchSearch.close();
    renderZeroMatch([olderNeedleMsg, zeroMatchUpdated]);
    expect(zeroMatchRegion.textContent).toBe("");

    // 73. Completed run with commentary attachment report.png + 500-char final answer (no
    // failures) reserves space for report.png alongside the bounded prose excerpt.
    const commentaryAttachRunId = "run-commentary-attach-long-final";
    const commentaryAttachUser = {
      id: "ca-user",
      role: "user",
      content: [{ type: "text", text: "Create report" }],
    };
    const commentaryAttachRow = {
      id: "ca-commentary",
      role: "assistant",
      runId: commentaryAttachRunId,
      phase: "commentary",
      content: [
        {
          type: "image",
          alt: "report.png",
          url: "/api/chat/media/outgoing/agent%3Amain%3Amain/ca-1/full",
        },
      ],
    };
    const commentaryLongFinal = {
      id: "ca-final",
      role: "assistant",
      runId: commentaryAttachRunId,
      phase: "final_answer",
      content: [{ type: "text", text: `Executive summary. ${"e".repeat(481)}` }],
    };
    render([earlier, commentaryAttachUser, commentaryAttachRow, commentaryLongFinal]);
    expect(region.textContent?.length).toBeLessThanOrEqual(500);
    expect(region.textContent).toContain("Executive summary.");
    expect(region.textContent).toContain("report.png");

    // 74. Text-only stream deltas do not rerun transcript.render (#182993) while still
    // rechecking withheld prose ("M" -> "Morning update") in the live region.
    const { createChatProps: makeIsolatedChatProps, renderChatPropsInto } =
      await import("./chat-view.test-helpers.ts");
    const isolatedRunId = "run-isolated-stream-render";
    const isolatedSessionKey = "agent:main:main";
    const isolatedTranscript = createTestTranscript();
    const isolatedSession = isolatedTranscript.renderSession(isolatedSessionKey, (s) => s);
    const renderSpy = vi.spyOn(isolatedSession, "render");
    const [streamRunId, setStreamRunId] = createSignal<string | null>(null);
    const [streamActive, setStreamActive] = createSignal(false);
    const [streamStartedAt, setStreamStartedAt] = createSignal<number | null>(null);
    const [streamText, setStreamText] = createSignal<string | null>(null);
    const isolatedHost = createComposerContainer();
    const isolatedProps = makeIsolatedChatProps({
      transcript: isolatedTranscript,
      sessionKey: isolatedSessionKey,
      messages: [earlier],
      toolMessages: [],
      queue: [],
      streamSegments: [],
    });
    Object.defineProperties(isolatedProps, {
      runId: { enumerable: true, configurable: true, get: () => streamRunId() },
      runActive: { enumerable: true, configurable: true, get: () => streamActive() },
      streamStartedAt: { enumerable: true, configurable: true, get: () => streamStartedAt() },
      stream: { enumerable: true, configurable: true, get: () => streamText() },
    });
    renderChatPropsInto(isolatedHost, isolatedProps);
    await waitForElement(isolatedHost, ".chat-virtual-row");
    try {
      const isolatedRegion = expectDefined(
        isolatedHost.querySelector(".chat-transcript-announcement"),
        "isolated stream live region",
      );
      expect(isolatedRegion.textContent).toBe("");

      // Start live stream with withheld "M" prefix.
      setStreamRunId(isolatedRunId);
      setStreamActive(true);
      setStreamStartedAt(350);
      setStreamText("M");
      flush();
      expect(isolatedRegion.textContent).toBe("");
      renderSpy.mockClear();

      // Text-only stream deltas must NOT rerun transcript.render (#182993), while still
      // rechecking and announcing "Morning update" in the live region.
      setStreamText("Morning update");
      flush();
      expect(isolatedRegion.textContent).toBe("Morning update");
      expect(renderSpy).not.toHaveBeenCalled();

      // After prose settles, appending more text tokens must NOT rerun transcript.render OR
      // re-run latestTranscriptAnnouncement / syncAnnouncement on every token.
      const announcementMod = await import("./components/chat-transcript-announcement.ts");
      const latestAnnouncementSpy = vi.spyOn(announcementMod, "latestTranscriptAnnouncement");
      const syncAnnouncementSpy = vi.spyOn(isolatedSession, "syncAnnouncement");
      try {
        setStreamText("Morning update with extra tokens");
        flush();
        setStreamText("Morning update with even more tokens");
        flush();
        expect(renderSpy).not.toHaveBeenCalled();
        expect(latestAnnouncementSpy).not.toHaveBeenCalled();
        expect(syncAnnouncementSpy).not.toHaveBeenCalled();
      } finally {
        latestAnnouncementSpy.mockRestore();
        syncAnnouncementSpy.mockRestore();
      }
    } finally {
      renderSpy.mockRestore();
    }

    // 75. Split media directive starting with a spaced backtick ("` MEDIA:/managed/outbound/report.png"
    // -> closed -> delivered report.png) stays quiet during streaming and announces "report.png".
    const backtickRunId = "run-spaced-backtick-media";
    const backtickContainer = createComposerContainer();
    const backtickTranscript = createTestTranscript();
    renderChatInto(backtickContainer, {
      transcript: backtickTranscript,
      messages: [earlier],
    });
    await waitForElement(backtickContainer, ".chat-virtual-row");
    const backtickRegion = expectDefined(
      backtickContainer.querySelector(".chat-transcript-announcement"),
      "spaced backtick live region",
    );
    renderChatInto(backtickContainer, {
      transcript: backtickTranscript,
      messages: [earlier],
      runId: backtickRunId,
      runActive: true,
      stream: "` MEDIA:/managed/outbound/report.png",
      streamStartedAt: 360,
    });
    expect(backtickRegion.textContent).toBe("");

    renderChatInto(backtickContainer, {
      transcript: backtickTranscript,
      messages: [earlier],
      runId: backtickRunId,
      runActive: true,
      stream: "` MEDIA:/managed/outbound/report.png`",
      streamStartedAt: 360,
    });
    expect(backtickRegion.textContent).toBe("");

    renderChatInto(backtickContainer, {
      transcript: backtickTranscript,
      messages: [
        earlier,
        {
          id: "spaced-backtick-delivered",
          role: "assistant",
          runId: backtickRunId,
          content: [
            {
              type: "image",
              alt: "report.png",
              url: "/api/chat/media/outgoing/agent%3Amain%3Amain/sb-1/full",
            },
          ],
        },
      ],
      runId: null,
      runActive: false,
      stream: null,
      streamStartedAt: null,
    });
    expect(backtickRegion.textContent).toBe("report.png");

    // 76. Replacing an artifact-only image (no URL) with a distinct artifactId sharing the same
    // display name under the same reply ID announces "report.png" again.
    const artifactState = new TranscriptAnnouncementState();
    const readArtifactAnnouncement = () => artifactState.current?.text;
    artifactState.sync({ reply: null, messages: [earlier] }, true);
    const artifactMsgA = {
      id: "artifact-only-row",
      role: "assistant",
      content: [
        {
          type: "image",
          artifactId: "art-1",
          fileName: "report.png",
        },
      ],
    };
    const artifactReplyA = latestTranscriptAnnouncement([
      {
        kind: "group",
        key: "group:artifact-only-row",
        role: "assistant",
        messages: [createMessageEntry("assistant:artifact-only-row", artifactMsgA)],
        timestamp: 1,
        isStreaming: false,
        visibleContent: "non-text",
      },
    ]);
    artifactState.sync({ reply: artifactReplyA, messages: [earlier, artifactMsgA] }, true);
    expect(readArtifactAnnouncement()).toBe("report.png");

    artifactState.current = null;
    const artifactMsgB = {
      id: "artifact-only-row",
      role: "assistant",
      content: [
        {
          type: "image",
          artifactId: "art-2",
          fileName: "report.png",
        },
      ],
    };
    const artifactReplyB = latestTranscriptAnnouncement([
      {
        kind: "group",
        key: "group:artifact-only-row",
        role: "assistant",
        messages: [createMessageEntry("assistant:artifact-only-row", artifactMsgB)],
        timestamp: 1,
        isStreaming: false,
        visibleContent: "non-text",
      },
    ]);
    artifactState.sync({ reply: artifactReplyB, messages: [earlier, artifactMsgB] }, true);
    expect(readArtifactAnnouncement()).toBe("report.png");

    // 77. Unicode horizontal whitespace after opening backtick (`\u00A0MEDIA:...`) is held back
    // during streaming and announces report.png once delivered.
    const nbspRunId = "run-nbsp-backtick-media";
    const nbspContainer = createComposerContainer();
    const nbspTranscript = createTestTranscript();
    renderChatInto(nbspContainer, {
      transcript: nbspTranscript,
      messages: [earlier],
    });
    await waitForElement(nbspContainer, ".chat-virtual-row");
    const nbspRegion = expectDefined(
      nbspContainer.querySelector(".chat-transcript-announcement"),
      "nbsp backtick live region",
    );
    renderChatInto(nbspContainer, {
      transcript: nbspTranscript,
      messages: [earlier],
      runId: nbspRunId,
      runActive: true,
      stream: "`\u00A0MEDIA:/managed/outbound/report.png",
      streamStartedAt: 370,
    });
    expect(nbspRegion.textContent).toBe("");

    renderChatInto(nbspContainer, {
      transcript: nbspTranscript,
      messages: [earlier],
      runId: nbspRunId,
      runActive: true,
      stream: "`\u00A0MEDIA:/managed/outbound/report.png`",
      streamStartedAt: 370,
    });
    expect(nbspRegion.textContent).toBe("");

    renderChatInto(nbspContainer, {
      transcript: nbspTranscript,
      messages: [
        earlier,
        {
          id: "nbsp-backtick-delivered",
          role: "assistant",
          runId: nbspRunId,
          content: [
            {
              type: "image",
              alt: "report.png",
              url: "/api/chat/media/outgoing/agent%3Amain%3Amain/nb-1/full",
            },
          ],
        },
      ],
      runId: null,
      runActive: false,
      stream: null,
      streamStartedAt: null,
    });
    expect(nbspRegion.textContent).toBe("report.png");

    // 78. Provisional attachment-only reply (msg-1) followed by a separate newer reply (msg-2),
    // then msg-1 is replaced under its original ID with delivered report.png -> announces report.png.
    const msg1Provisional = {
      id: "later-replace-msg-1",
      role: "assistant",
      content: [{ type: "text", text: "MEDIA:/managed/outbound/report.png" }],
    };
    const msg2Newer = {
      id: "later-replace-msg-2",
      role: "assistant",
      content: [{ type: "text", text: "Working on it." }],
    };
    render([earlier, msg1Provisional]);
    render([earlier, msg1Provisional, msg2Newer]);
    expect(region.textContent).toBe("Working on it.");

    const msg1Delivered = {
      id: "later-replace-msg-1",
      role: "assistant",
      content: [
        {
          type: "image",
          alt: "report.png",
          url: "/api/chat/media/outgoing/agent%3Amain%3Amain/lr-1/full",
        },
      ],
    };
    render([earlier, msg1Delivered, msg2Newer]);
    expect(region.textContent).toBe("report.png");

    // 79. Completed reply with "Done." + two PDF names of 249 and 250 UTF-16 units includes a
    // bounded cue for the omitted 2nd attachment instead of leaving it completely unheard.
    const pdf249 = `${"a".repeat(245)}.pdf`;
    const pdf250 = `${"b".repeat(246)}.pdf`;
    render([
      earlier,
      {
        id: "completed-two-long-pdfs",
        role: "assistant",
        content: [
          { type: "text", text: "Done." },
          {
            type: "attachment",
            attachment: { kind: "document", label: pdf249, url: `https://example.com/${pdf249}` },
          },
          {
            type: "attachment",
            attachment: { kind: "document", label: pdf250, url: `https://example.com/${pdf250}` },
          },
        ],
      },
    ]);
    expect(region.textContent?.length).toBeLessThanOrEqual(500);
    expect(region.textContent).toBe(`Done. ${pdf249} +1 attached file`);

    // 80. A 4-backtick fence containing a 3-backtick line closes properly at the 4-backtick line,
    // so a subsequent unclosed backtick-wrapped MEDIA: directive is held back during streaming.
    const fence4RunId = "run-fence4-partial-media";
    const fence4Container = createComposerContainer();
    const fence4Transcript = createTestTranscript();
    renderChatInto(fence4Container, {
      transcript: fence4Transcript,
      messages: [earlier],
    });
    await waitForElement(fence4Container, ".chat-virtual-row");
    const fence4Region = expectDefined(
      fence4Container.querySelector(".chat-transcript-announcement"),
      "4-backtick fence live region",
    );
    renderChatInto(fence4Container, {
      transcript: fence4Transcript,
      messages: [earlier],
      runId: fence4RunId,
      runActive: true,
      stream: "````\n```\n````\n`MEDIA:/managed/outbound/report.png",
      streamStartedAt: 380,
    });
    expect(fence4Region.textContent).not.toContain("MEDIA:");
    expect(fence4Region.textContent).not.toContain("/managed/outbound/report.png");

    renderChatInto(fence4Container, {
      transcript: fence4Transcript,
      messages: [earlier],
      runId: fence4RunId,
      runActive: true,
      stream: "````\n```\n````\n`MEDIA:/managed/outbound/report.png`",
      streamStartedAt: 380,
    });
    expect(fence4Region.textContent).not.toContain("MEDIA:");

    renderChatInto(fence4Container, {
      transcript: fence4Transcript,
      messages: [
        earlier,
        {
          id: "fence4-delivered",
          role: "assistant",
          runId: fence4RunId,
          content: [
            { type: "text", text: "````\n```\n````" },
            {
              type: "image",
              alt: "report.png",
              url: "/api/chat/media/outgoing/agent%3Amain%3Amain/f4-1/full",
            },
          ],
        },
      ],
      runId: null,
      runActive: false,
      stream: null,
      streamStartedAt: null,
    });
    expect(fence4Region.textContent).toContain("report.png");

    // 81. Earlier row receiving delivered report.png while a newer stream is active shares its
    // canonical receipt key when the newer stream ends without a saved reply (no duplicate speak).
    const sharedReceiptState = new TranscriptAnnouncementState();
    const readSharedReceipt = () => sharedReceiptState.current?.text;
    sharedReceiptState.sync({ reply: null, messages: [earlier] }, true);
    const sharedMsg1Provisional = {
      id: "shared-receipt-msg-1",
      role: "assistant",
      content: [{ type: "text", text: "MEDIA:/managed/outbound/report.png" }],
    };
    const sharedStreamReply = {
      key: "stream:shared-receipt",
      text: "Working...",
      structured: true,
      prose: "Working...",
    };
    sharedReceiptState.sync(
      { reply: sharedStreamReply, messages: [earlier, sharedMsg1Provisional] },
      true,
    );
    expect(readSharedReceipt()).toBe("Working...");

    const sharedMsg1Delivered = {
      id: "shared-receipt-msg-1",
      role: "assistant",
      content: [
        {
          type: "image",
          alt: "report.png",
          url: "/api/chat/media/outgoing/agent%3Amain%3Amain/sr-1/full",
        },
      ],
    };
    sharedReceiptState.sync(
      { reply: sharedStreamReply, messages: [earlier, sharedMsg1Delivered] },
      true,
    );
    expect(readSharedReceipt()).toBe("report.png");

    // Newer stream ends without a saved reply, so msg-1 becomes the primary reply again.
    sharedReceiptState.current = null;
    const sharedMsg1AsPrimary = latestTranscriptAnnouncement([
      {
        kind: "group",
        key: "group:shared-receipt-msg-1",
        role: "assistant",
        messages: [createMessageEntry("msg:id:shared-receipt-msg-1:0", sharedMsg1Delivered)],
        timestamp: 1,
        isStreaming: false,
        visibleContent: "non-text",
      },
    ]);
    sharedReceiptState.sync(
      { reply: sharedMsg1AsPrimary, messages: [earlier, sharedMsg1Delivered] },
      true,
    );
    expect(readSharedReceipt()).toBeUndefined();

    // 82. Completed reply with 500-unit prose + two 240-unit PDFs reserves room for "+1 attached file"
    // alongside the prose excerpt and PDF 1 within 500 chars.
    const prose500ForTwoPdfs = `Final summary. ${"p".repeat(485)}`;
    const pdf240A = `${"a".repeat(236)}.pdf`;
    const pdf240B = `${"b".repeat(236)}.pdf`;
    render([
      earlier,
      {
        id: "prose-500-two-240-pdfs",
        role: "assistant",
        content: [
          { type: "text", text: prose500ForTwoPdfs },
          {
            type: "attachment",
            attachment: { kind: "document", label: pdf240A, url: `https://example.com/${pdf240A}` },
          },
          {
            type: "attachment",
            attachment: { kind: "document", label: pdf240B, url: `https://example.com/${pdf240B}` },
          },
        ],
      },
    ]);
    expect(region.textContent?.length).toBeLessThanOrEqual(500);
    expect(region.textContent).toContain("Final summary.");
    expect(region.textContent).toContain(pdf240A);
    expect(region.textContent).toContain("+1 attached file");

    // 83. Shared code regions handle 4-space indented code blocks and bare \r before partial
    // MEDIA: directives during live streaming.
    const codeRegionRunId = "run-shared-code-regions";
    const codeRegionContainer = createComposerContainer();
    const codeRegionTranscript = createTestTranscript();
    renderChatInto(codeRegionContainer, {
      transcript: codeRegionTranscript,
      messages: [earlier],
    });
    await waitForElement(codeRegionContainer, ".chat-virtual-row");
    const codeRegionLive = expectDefined(
      codeRegionContainer.querySelector(".chat-transcript-announcement"),
      "shared code region live region",
    );
    renderChatInto(codeRegionContainer, {
      transcript: codeRegionTranscript,
      messages: [earlier],
      runId: codeRegionRunId,
      runActive: true,
      stream: "    ```\n\n`MEDIA:/managed/outbound/report.png",
      streamStartedAt: 390,
    });
    expect(codeRegionLive.textContent).not.toContain("MEDIA:");
    expect(codeRegionLive.textContent).not.toContain("/managed/outbound/report.png");

    renderChatInto(codeRegionContainer, {
      transcript: codeRegionTranscript,
      messages: [earlier],
      runId: "run-bare-cr-media",
      runActive: true,
      stream: "Ready\rMEDIA:/managed/outbound/report.png",
      streamStartedAt: 391,
    });
    expect(codeRegionLive.textContent).toBe("Ready");

    // 84. Earlier attachment-only reply receiving report.png while another reply streams keeps
    // proseAnnounced=false, so when it later becomes primary and gains its first caption, that
    // caption is announced.
    const earlierCaptionState = new TranscriptAnnouncementState();
    const readEarlierCaption = () => earlierCaptionState.current?.text;
    earlierCaptionState.sync({ reply: null, messages: [earlier] }, true);
    const ecMsg1Provisional = {
      id: "ec-msg-1",
      role: "assistant",
      content: [{ type: "text", text: "MEDIA:/managed/outbound/report.png" }],
    };
    const ecStream = {
      key: "stream:ec",
      text: "Working...",
      structured: true,
      prose: "Working...",
    };
    earlierCaptionState.sync({ reply: ecStream, messages: [earlier, ecMsg1Provisional] }, true);
    expect(readEarlierCaption()).toBe("Working...");

    const ecMsg1Delivered = {
      id: "ec-msg-1",
      role: "assistant",
      content: [
        {
          type: "image",
          alt: "report.png",
          url: "/api/chat/media/outgoing/agent%3Amain%3Amain/ec-1/full",
        },
      ],
    };
    earlierCaptionState.sync({ reply: ecStream, messages: [earlier, ecMsg1Delivered] }, true);
    expect(readEarlierCaption()).toBe("report.png");

    // Stream ends and ec-msg-1 becomes primary with its first caption.
    const ecMsg1WithCaption = {
      id: "ec-msg-1",
      role: "assistant",
      content: [
        { type: "text", text: "Here is the report." },
        {
          type: "image",
          alt: "report.png",
          url: "/api/chat/media/outgoing/agent%3Amain%3Amain/ec-1/full",
        },
      ],
    };
    const ecPrimaryReply = latestTranscriptAnnouncement([
      {
        kind: "group",
        key: "group:ec-msg-1",
        role: "assistant",
        messages: [createMessageEntry("msg:id:ec-msg-1:0", ecMsg1WithCaption)],
        timestamp: 1,
        isStreaming: false,
        visibleContent: "text",
      },
    ]);
    earlierCaptionState.sync(
      { reply: ecPrimaryReply, messages: [earlier, ecMsg1WithCaption] },
      true,
    );
    expect(readEarlierCaption()).toBe("Here is the report.");

    // 85. Earlier-row delivery arriving while muted (e.g. Find open) is baselined and stays
    // quiet even when the newer stream ends without saving a reply and surfaces the earlier row
    // as primary.
    const mutedEarlierState = new TranscriptAnnouncementState();
    const readMutedEarlier = () => mutedEarlierState.current?.text;
    mutedEarlierState.sync({ reply: null, messages: [earlier] }, true);
    const meMsg1Prov = {
      id: "me-msg-1",
      role: "assistant",
      content: [{ type: "text", text: "MEDIA:/managed/outbound/report.png" }],
    };
    const meStreamReply = {
      key: "stream:me-newer",
      text: "Working on newer reply...",
      structured: true,
      prose: "Working on newer reply...",
    };
    mutedEarlierState.sync({ reply: meStreamReply, messages: [earlier, meMsg1Prov] }, true);
    expect(readMutedEarlier()).toBe("Working on newer reply...");

    const meMsg1Delivered = {
      id: "me-msg-1",
      role: "assistant",
      content: [
        {
          type: "image",
          alt: "report.png",
          url: "/api/chat/media/outgoing/agent%3Amain%3Amain/me-1/full",
        },
      ],
    };
    mutedEarlierState.sync({ reply: meStreamReply, messages: [earlier, meMsg1Delivered] }, false);
    expect(readMutedEarlier()).toBeUndefined();
    mutedEarlierState.sync({ reply: meStreamReply, messages: [earlier, meMsg1Delivered] }, true);
    expect(readMutedEarlier()).toBeUndefined();

    // Newer stream ends without saving a reply, surfacing me-msg-1 as primary: report.png
    // must NOT replay because it was settled while muted.
    const meMsg1AsPrimary = latestTranscriptAnnouncement([
      {
        kind: "group",
        key: "group:me-msg-1",
        role: "assistant",
        messages: [createMessageEntry("msg:id:me-msg-1:0", meMsg1Delivered)],
        timestamp: 1,
        isStreaming: false,
        visibleContent: "non-text",
      },
    ]);
    mutedEarlierState.sync({ reply: meMsg1AsPrimary, messages: [earlier, meMsg1Delivered] }, true);
    expect(readMutedEarlier()).toBeUndefined();

    // 86. Earlier-row report.png blocked when a newer reply consumes all 500 units with a failure
    // is retried and announced on the next update when budget frees up.
    const blockedEarlierState = new TranscriptAnnouncementState();
    const readBlockedEarlier = () => blockedEarlierState.current?.text;
    blockedEarlierState.sync({ reply: null, messages: [earlier] }, true);
    const beMsg1Prov = {
      id: "be-msg-1",
      role: "assistant",
      content: [{ type: "text", text: "MEDIA:/managed/outbound/report.png" }],
    };
    blockedEarlierState.sync({ reply: null, messages: [earlier, beMsg1Prov] }, true);

    const beMsg1Delivered = {
      id: "be-msg-1",
      role: "assistant",
      content: [
        {
          type: "image",
          alt: "report.png",
          url: "/api/chat/media/outgoing/agent%3Amain%3Amain/be-1/full",
        },
      ],
    };
    const beFail500Label = "f".repeat(500 - failureSuffix.length);
    const beMsg2Fail = {
      id: "be-msg-2",
      role: "assistant",
      content: [
        {
          type: "attachment_error",
          attachment: { kind: "document", label: beFail500Label, code: "file-not-found" },
        },
      ],
    };
    const beMsg2FailReply = latestTranscriptAnnouncement([
      {
        kind: "group",
        key: "group:be-msg-2",
        role: "assistant",
        messages: [createMessageEntry("msg:id:be-msg-2:0", beMsg2Fail)],
        timestamp: 2,
        isStreaming: false,
        visibleContent: "non-text",
      },
    ]);
    blockedEarlierState.sync(
      { reply: beMsg2FailReply, messages: [earlier, beMsg1Delivered, beMsg2Fail] },
      true,
    );
    expect(readBlockedEarlier()).toBe(`${beFail500Label}${failureSuffix}`);

    // Next update clears msg-2's failure -> pending earlier-row report.png now announces!
    const beMsg2Cleared = {
      id: "be-msg-2",
      role: "assistant",
      content: [{ type: "text", text: "All set." }],
    };
    const beMsg2ClearedReply = latestTranscriptAnnouncement([
      {
        kind: "group",
        key: "group:be-msg-2",
        role: "assistant",
        messages: [createMessageEntry("msg:id:be-msg-2:0", beMsg2Cleared)],
        timestamp: 2,
        isStreaming: false,
        visibleContent: "text",
      },
    ]);
    blockedEarlierState.sync(
      { reply: beMsg2ClearedReply, messages: [earlier, beMsg1Delivered, beMsg2Cleared] },
      true,
    );
    expect(readBlockedEarlier()).toBe("All set. report.png");

    // 87. Attachment-only reply with labels of 250, 248, and 10 UTF-16 units fits complete
    // filenames first (250 + 1 + 248 = 499 <= 500) before spending space on overflow counts.
    const label250 = `${"a".repeat(246)}.pdf`;
    const label248 = `${"b".repeat(244)}.pdf`;
    const label10 = "report.pdf";
    render([
      earlier,
      {
        id: "attach-only-250-248-10",
        role: "assistant",
        content: [label250, label248, label10].map((label) => ({
          type: "attachment",
          attachment: { kind: "document", label, url: `https://example.com/${label}` },
        })),
      },
    ]);
    expect(region.textContent?.length).toBeLessThanOrEqual(500);
    expect(region.textContent).toBe(`${label250} ${label248}`);

    // 88. Earlier provisional attachment first gains a caption ("Here is the report.") while a
    // newer reply streams, then receives report.png under its original ID; when the newer stream
    // ends without saving a reply, "Here is the report." is announced and report.png does not replay.
    const twoStepCaptionState = new TranscriptAnnouncementState();
    const readTwoStepCaption = () => twoStepCaptionState.current?.text;
    twoStepCaptionState.sync({ reply: null, messages: [earlier] }, true);
    const tsMsg1Prov = {
      id: "ts-msg-1",
      role: "assistant",
      content: [{ type: "text", text: "MEDIA:/managed/outbound/report.png" }],
    };
    const tsStream = {
      key: "stream:ts-newer",
      text: "Streaming newer reply...",
      structured: true,
      prose: "Streaming newer reply...",
    };
    twoStepCaptionState.sync({ reply: tsStream, messages: [earlier, tsMsg1Prov] }, true);
    expect(readTwoStepCaption()).toBe("Streaming newer reply...");

    // Step 1: earlier row gains its caption while newer reply is still streaming (no attachment yet).
    const tsMsg1WithCaptionOnly = {
      id: "ts-msg-1",
      role: "assistant",
      content: [{ type: "text", text: "Here is the report.\nMEDIA:/managed/outbound/report.png" }],
    };
    twoStepCaptionState.sync({ reply: tsStream, messages: [earlier, tsMsg1WithCaptionOnly] }, true);

    // Step 2: earlier row receives delivered report.png under its original ID.
    const tsMsg1DeliveredWithCaption = {
      id: "ts-msg-1",
      role: "assistant",
      content: [
        { type: "text", text: "Here is the report." },
        {
          type: "image",
          alt: "report.png",
          url: "/api/chat/media/outgoing/agent%3Amain%3Amain/ts-1/full",
        },
      ],
    };
    twoStepCaptionState.sync(
      { reply: tsStream, messages: [earlier, tsMsg1DeliveredWithCaption] },
      true,
    );
    expect(readTwoStepCaption()).toBe("report.png");

    // Step 3: newer stream ends without saving a reply -> ts-msg-1 becomes primary; its
    // never-announced caption "Here is the report." is announced and report.png does not replay.
    const tsMsg1Primary = latestTranscriptAnnouncement([
      {
        kind: "group",
        key: "group:ts-msg-1",
        role: "assistant",
        messages: [createMessageEntry("msg:id:ts-msg-1:0", tsMsg1DeliveredWithCaption)],
        timestamp: 1,
        isStreaming: false,
        visibleContent: "text",
      },
    ]);
    twoStepCaptionState.sync(
      { reply: tsMsg1Primary, messages: [earlier, tsMsg1DeliveredWithCaption] },
      true,
    );
    expect(readTwoStepCaption()).toBe("Here is the report.");

    // 89. Attachment-only update with a 260-unit failure + delivered labels of 230 and 10 units
    // (239 units remaining) reserves room for the singular overflow count before selecting the
    // first label so the second file is always indicated within 500 chars.
    const fail260Label = "z".repeat(260 - failureSuffix.length);
    const label230 = `${"c".repeat(226)}.pdf`;
    const label10b = "brief.pdf";
    render([
      earlier,
      {
        id: "fail-260-delivered-230-10",
        role: "assistant",
        content: [
          {
            type: "attachment_error",
            attachment: { kind: "document", label: fail260Label, code: "file-not-found" },
          },
          {
            type: "attachment",
            attachment: {
              kind: "document",
              label: label230,
              url: `https://example.com/${label230}`,
            },
          },
          {
            type: "attachment",
            attachment: {
              kind: "document",
              label: label10b,
              url: `https://example.com/${label10b}`,
            },
          },
        ],
      },
    ]);
    expect(region.textContent?.length).toBeLessThanOrEqual(500);
    expect(region.textContent).toBe(`${fail260Label}${failureSuffix} ${label230}`);

    // 90. Two distinct assistant rows sharing the same source ID keep distinct receipts so the
    // second reply is announced without replaying the first.
    const dupIdRow1 = {
      id: "shared-source-id-row",
      role: "assistant",
      content: "The first report is ready.",
    };
    const dupIdRow2 = {
      id: "shared-source-id-row",
      role: "assistant",
      content: "The second report is ready.",
    };
    render([earlier, dupIdRow1]);
    expect(region.textContent).toBe("The first report is ready.");
    render([earlier, dupIdRow1, dupIdRow2]);
    expect(region.textContent).toBe("The second report is ready.");
    // Re-rendering with only row1 again must not replay row1.
    region.textContent = "";
    render([earlier, dupIdRow1]);
    expect(region.textContent).toBe("");

    // 91. Captioned reply with a 32-unit caption, a 460-unit filename, and a 10-unit filename
    // skips the 460-unit filename that would crowd out the overflow count and selects the
    // 10-unit filename alongside "+1 attached file" and the full 32-unit caption.
    const caption32 = "Here is your updated summary ok.";
    expect(caption32.length).toBe(32);
    const label460 = `${"k".repeat(456)}.pdf`;
    const label10c = "digest.pdf";
    render([
      earlier,
      {
        id: "caption-32-460-10",
        role: "assistant",
        content: [
          { type: "text", text: caption32 },
          {
            type: "attachment",
            attachment: {
              kind: "document",
              label: label460,
              url: `https://example.com/${label460}`,
            },
          },
          {
            type: "attachment",
            attachment: {
              kind: "document",
              label: label10c,
              url: `https://example.com/${label10c}`,
            },
          },
        ],
      },
    ]);
    expect(region.textContent?.length).toBeLessThanOrEqual(500);
    expect(region.textContent).toBe(`${caption32} ${label460}`);

    // 92. Adding a first caption ("Here is the report.") to an earlier attachment-only reply
    // under its original ID after a newer reply has finished announces the caption immediately
    // without replaying report.png.
    const earlierAttachOnly = {
      id: "earlier-caption-after-newer",
      role: "assistant",
      content: [
        {
          type: "image",
          alt: "report.png",
          url: "/api/chat/media/outgoing/agent%3Amain%3Amain/ec-1/full",
        },
      ],
    };
    const newerFinishedReply = {
      id: "newer-finished-reply",
      role: "assistant",
      content: "All caught up.",
    };
    render([earlier, earlierAttachOnly]);
    expect(region.textContent).toBe("report.png");
    render([earlier, earlierAttachOnly, newerFinishedReply]);
    expect(region.textContent).toBe("All caught up.");
    const earlierAttachWithCaption = {
      id: "earlier-caption-after-newer",
      role: "assistant",
      content: [
        { type: "text", text: "Here is the report." },
        {
          type: "image",
          alt: "report.png",
          url: "/api/chat/media/outgoing/agent%3Amain%3Amain/ec-1/full",
        },
      ],
    };
    render([earlier, earlierAttachWithCaption, newerFinishedReply]);
    expect(region.textContent).toBe("Here is the report.");
    // Removing the newer reply must not replay either the caption or report.png.
    region.textContent = "";
    render([earlier, earlierAttachWithCaption]);
    expect(region.textContent).toBe("");

    // 93. Attachment-only reply with two distinct external files whose displayed labels each
    // exceed 500 UTF-16 units reserves room for "+1 attached file" alongside the shortened first
    // filename within the 500-unit cap.
    const oversizedFileA = `${"m".repeat(506)}.pdf`;
    const oversizedFileB = `${"n".repeat(506)}.pdf`;
    render([
      earlier,
      {
        id: "two-oversized-files",
        role: "assistant",
        content: [
          {
            type: "attachment",
            attachment: {
              kind: "document",
              label: oversizedFileA,
              url: `https://example.com/${oversizedFileA}`,
            },
          },
          {
            type: "attachment",
            attachment: {
              kind: "document",
              label: oversizedFileB,
              url: `https://example.com/${oversizedFileB}`,
            },
          },
        ],
      },
    ]);
    expect(region.textContent?.length).toBeLessThanOrEqual(500);
    expect(region.textContent).toBe(`${oversizedFileA.slice(0, 483)} +1 attached file`);

    // 94. Completed run announces a first caption added to an earlier commentary attachment row
    // under its original ID while the final answer remains primary, without replaying report.png.
    const compCaptionRunId = "run-completed-commentary-caption";
    const compCaptionUser = {
      id: "comp-cap-user-1",
      role: "user",
      content: "Send report",
      idempotencyKey: `${compCaptionRunId}:user`,
    };
    const compCaptionProv = {
      id: "comp-cap-commentary-1",
      role: "assistant",
      runId: compCaptionRunId,
      phase: "commentary",
      content: [{ type: "text", text: "MEDIA:/managed/outbound/report.png" }],
    };
    const compCaptionFinal = {
      id: "comp-cap-final-1",
      role: "assistant",
      runId: compCaptionRunId,
      phase: "final_answer",
      content: [{ type: "text", text: "Done." }],
    };
    render([earlier, compCaptionUser, compCaptionProv, compCaptionFinal]);
    expect(region.textContent).toBe("Done.");

    const compCaptionDelivered = {
      id: "comp-cap-commentary-1",
      role: "assistant",
      runId: compCaptionRunId,
      phase: "commentary",
      content: [
        {
          type: "image",
          alt: "report.png",
          url: "/api/chat/media/outgoing/agent%3Amain%3Amain/comp-cap-1/full",
        },
      ],
    };
    render([earlier, compCaptionUser, compCaptionDelivered, compCaptionFinal]);
    expect(region.textContent).toBe("report.png");

    const compCaptionWithProse = {
      id: "comp-cap-commentary-1",
      role: "assistant",
      runId: compCaptionRunId,
      phase: "commentary",
      content: [
        { type: "text", text: "Here is the report." },
        {
          type: "image",
          alt: "report.png",
          url: "/api/chat/media/outgoing/agent%3Amain%3Amain/comp-cap-1/full",
        },
      ],
    };
    render([earlier, compCaptionUser, compCaptionWithProse, compCaptionFinal]);
    expect(region.textContent).toBe("Here is the report.");
    // A subsequent no-op re-render stays quiet.
    region.textContent = "";
    render([earlier, compCaptionUser, compCaptionWithProse, compCaptionFinal]);
    expect(region.textContent).toBe("");

    // 95. Completed run with a 495-unit external PDF label on an earlier commentary row and a
    // 500-unit final answer reserves room for the "+1 attached file" cue alongside the prose.
    const compLongPdfRunId = "run-commentary-495-pdf-long-final";
    const compLongPdfUser = {
      id: "ca495-user",
      role: "user",
      content: [{ type: "text", text: "Create report" }],
    };
    const compLongPdfLabel = `${"p".repeat(491)}.pdf`;
    const compLongPdfRow = {
      id: "ca495-commentary",
      role: "assistant",
      runId: compLongPdfRunId,
      phase: "commentary",
      content: [
        {
          type: "attachment",
          attachment: {
            kind: "document",
            label: compLongPdfLabel,
            url: `https://example.com/${compLongPdfLabel}`,
          },
        },
      ],
    };
    const compLongPdfFinal = {
      id: "ca495-final",
      role: "assistant",
      runId: compLongPdfRunId,
      phase: "final_answer",
      content: [{ type: "text", text: `Executive summary. ${"e".repeat(481)}` }],
    };
    render([earlier, compLongPdfUser, compLongPdfRow, compLongPdfFinal]);
    expect(region.textContent?.length).toBeLessThanOrEqual(500);
    expect(region.textContent).toContain("Executive summary.");
    expect(region.textContent).toContain("+1 attached file");

    // 96. Commentary-only completed run (no final answer) announces the first caption added to
    // the commentary attachment row under its original ID without replaying report.png.
    const compOnlyCapRunId = "run-commentary-only-caption";
    const compOnlyCapState = new TranscriptAnnouncementState();
    const readCompOnlyCap = () => compOnlyCapState.current?.text;
    compOnlyCapState.sync({ reply: null, messages: [earlier] }, true);
    const compOnlyCapUser = {
      id: "coc-user",
      role: "user",
      content: [{ type: "text", text: "Send report" }],
    };
    const compOnlyCapRowDelivered = {
      id: "coc-commentary",
      role: "assistant",
      runId: compOnlyCapRunId,
      phase: "commentary",
      content: [
        {
          type: "image",
          alt: "report.png",
          url: "/api/chat/media/outgoing/agent%3Amain%3Amain/coc-1/full",
        },
      ],
    };
    const makeCompOnlyFrame = (row: Record<string, unknown>) => ({
      kind: "agent-run-frame" as const,
      key: `run:${compOnlyCapRunId}`,
      runId: compOnlyCapRunId,
      boundaryId: compOnlyCapRunId,
      outcome: {
        kind: "completed" as const,
        actionOwner: null,
      },
      parts: [
        {
          kind: "group" as const,
          key: "group:coc-commentary",
          role: "assistant",
          messages: [createMessageEntry("msg:id:coc-commentary:0", row)],
          timestamp: 1,
          isStreaming: false,
          visibleContent: "text" as const,
        },
      ],
    });
    compOnlyCapState.sync(
      {
        reply: latestTranscriptAnnouncement([makeCompOnlyFrame(compOnlyCapRowDelivered)]),
        messages: [earlier, compOnlyCapUser, compOnlyCapRowDelivered],
      },
      true,
    );
    expect(readCompOnlyCap()).toBe("report.png");

    const compOnlyCapRowWithProse = {
      ...compOnlyCapRowDelivered,
      content: [{ type: "text", text: "Here is the report." }, ...compOnlyCapRowDelivered.content],
    };
    compOnlyCapState.sync(
      {
        reply: latestTranscriptAnnouncement([makeCompOnlyFrame(compOnlyCapRowWithProse)]),
        messages: [earlier, compOnlyCapUser, compOnlyCapRowWithProse],
      },
      true,
    );
    expect(readCompOnlyCap()).toBe("Here is the report.");
    compOnlyCapState.current = null;
    compOnlyCapState.sync(
      {
        reply: latestTranscriptAnnouncement([makeCompOnlyFrame(compOnlyCapRowWithProse)]),
        messages: [earlier, compOnlyCapUser, compOnlyCapRowWithProse],
      },
      true,
    );
    expect(readCompOnlyCap()).toBeUndefined();

    // 97. When one update adds a first caption ("Here is the report.") to an already-announced
    // commentary attachment row AND completes the run with a 500-unit final answer, both an
    // excerpt of the final answer and "Here is the report." are announced within 500 units.
    const simCapRunId = "run-simultaneous-commentary-caption-final";
    const simCapUser = {
      id: "simcap-user",
      role: "user",
      content: [{ type: "text", text: "Create report" }],
    };
    const simCapRowDelivered = {
      id: "simcap-commentary",
      role: "assistant",
      runId: simCapRunId,
      phase: "commentary",
      content: [
        {
          type: "image",
          alt: "report.png",
          url: "/api/chat/media/outgoing/agent%3Amain%3Amain/simcap-1/full",
        },
      ],
    };
    render([earlier, simCapUser, simCapRowDelivered], {
      runId: simCapRunId,
      runActive: true,
      stream: "Working...",
      streamStartedAt: 90,
    });
    expect(region.textContent).toBe("Working... report.png");

    const simCapRowWithProse = {
      ...simCapRowDelivered,
      content: [{ type: "text", text: "Here is the report." }, ...simCapRowDelivered.content],
    };
    const simCapLongFinal = {
      id: "simcap-final",
      role: "assistant",
      runId: simCapRunId,
      phase: "final_answer",
      content: [{ type: "text", text: `Executive summary. ${"f".repeat(481)}` }],
    };
    render([earlier, simCapUser, simCapRowWithProse, simCapLongFinal]);
    expect(region.textContent?.length).toBeLessThanOrEqual(500);
    expect(region.textContent).toContain("Executive summary.");
    expect(region.textContent).toContain("Here is the report.");
    expect(region.textContent).not.toContain("report.png");
    // Subsequent unchanged render must not replay the commentary caption.
    region.textContent = "";
    render([earlier, simCapUser, simCapRowWithProse, simCapLongFinal]);
    expect(region.textContent).toBe("");

    // 98. Completed commentary-only row reads its first caption from a Gateway-style
    // textSignature phase: "commentary" block without replaying report.png.
    const sigCapRunId = "run-commentary-text-signature-caption";
    const sigCapState = new TranscriptAnnouncementState();
    const readSigCap = () => sigCapState.current?.text;
    sigCapState.sync({ reply: null, messages: [earlier] }, true);
    const sigCapUser = {
      id: "sigcap-user",
      role: "user",
      content: [{ type: "text", text: "Send report" }],
    };
    const sigCapDelivered = {
      id: "sigcap-commentary",
      role: "assistant",
      runId: sigCapRunId,
      content: [
        {
          type: "image",
          alt: "report.png",
          url: "/api/chat/media/outgoing/agent%3Amain%3Amain/sigcap-1/full",
        },
      ],
    };
    const makeSigCapFrame = (row: Record<string, unknown>) => ({
      kind: "agent-run-frame" as const,
      key: `run:${sigCapRunId}`,
      runId: sigCapRunId,
      boundaryId: sigCapRunId,
      outcome: {
        kind: "completed" as const,
        actionOwner: null,
      },
      parts: [
        {
          kind: "group" as const,
          key: "group:sigcap-commentary",
          role: "assistant",
          messages: [createMessageEntry("msg:id:sigcap-commentary:0", row)],
          timestamp: 1,
          isStreaming: false,
          visibleContent: "text" as const,
        },
      ],
    });
    sigCapState.sync(
      {
        reply: latestTranscriptAnnouncement([makeSigCapFrame(sigCapDelivered)]),
        messages: [earlier, sigCapUser, sigCapDelivered],
      },
      true,
    );
    expect(readSigCap()).toBe("report.png");

    const sigCapWithSignatureProse = {
      ...sigCapDelivered,
      content: [
        {
          type: "text",
          text: "Here is the report.",
          textSignature: JSON.stringify({ v: 1, id: "sig-1", phase: "commentary" }),
        },
        ...sigCapDelivered.content,
      ],
    };
    sigCapState.sync(
      {
        reply: latestTranscriptAnnouncement([makeSigCapFrame(sigCapWithSignatureProse)]),
        messages: [earlier, sigCapUser, sigCapWithSignatureProse],
      },
      true,
    );
    expect(readSigCap()).toBe("Here is the report.");
    sigCapState.current = null;
    sigCapState.sync(
      {
        reply: latestTranscriptAnnouncement([makeSigCapFrame(sigCapWithSignatureProse)]),
        messages: [earlier, sigCapUser, sigCapWithSignatureProse],
      },
      true,
    );
    expect(readSigCap()).toBeUndefined();

    // 99. Switching announceTranscript off after a live stream has already announced prose clears
    // the live region immediately instead of staying stuck on the old stream text.
    const muteStreamRunId = "run-mute-settled-stream";
    const [muteStreamAnnounce, setMuteStreamAnnounce] = createSignal(true);
    const [muteStreamText, setMuteStreamText] = createSignal<string | null>(null);
    const muteStreamHost = createComposerContainer();
    const muteStreamTranscript = createTestTranscript();
    const muteStreamSessionKey = "agent:main:main";
    const muteStreamProps = makeIsolatedChatProps({
      sessionKey: muteStreamSessionKey,
      transcript: muteStreamTranscript,
      messages: [
        earlier,
        {
          id: "mute-stream-user",
          role: "user",
          content: [{ type: "text", text: "Status?" }],
          idempotencyKey: `${muteStreamRunId}:user`,
        },
      ],
      toolMessages: [],
      queue: [],
      streamSegments: [],
      runId: muteStreamRunId,
      runActive: true,
      streamStartedAt: 100,
    });
    Object.defineProperties(muteStreamProps, {
      stream: { enumerable: true, configurable: true, get: () => muteStreamText() },
      announceTranscript: {
        enumerable: true,
        configurable: true,
        get: () => muteStreamAnnounce(),
      },
    });
    renderChatPropsInto(muteStreamHost, muteStreamProps);
    await waitForElement(muteStreamHost, ".chat-virtual-row");
    try {
      const muteStreamRegion = expectDefined(
        muteStreamHost.querySelector(".chat-transcript-announcement"),
        "mute settled stream live region",
      );
      setMuteStreamText("Morning update");
      flush();
      expect(muteStreamRegion.textContent).toBe("Morning update");
      expect(muteStreamRegion.getAttribute("aria-live")).toBe("polite");

      setMuteStreamAnnounce(false);
      flush();
      expect(muteStreamRegion.getAttribute("aria-live")).toBe("off");
      expect(muteStreamRegion.textContent).toBe("");

      setMuteStreamText("Morning update with more detail");
      flush();
      expect(muteStreamRegion.textContent).toBe("");
    } finally {
      muteStreamHost.remove();
    }

    // 100. Completed commentary-only reply announces report.png, a distinct newer run starts and
    // announces "Working on the next report.", and updating the earlier row under its original ID
    // with report.png + a textSignature phase: "commentary" caption announces "Here is the report."
    // immediately without replaying report.png.
    const earlierRunId = "run-earlier-sig-commentary";
    const nextRunId = "run-next-active-stream";
    const earlierRunUser = {
      id: "er-user-1",
      role: "user",
      content: [{ type: "text", text: "Send first report" }],
      idempotencyKey: `${earlierRunId}:user`,
    };
    const earlierRunDelivered = {
      id: "er-commentary-1",
      role: "assistant",
      runId: earlierRunId,
      content: [
        {
          type: "image",
          alt: "report.png",
          url: "/api/chat/media/outgoing/agent%3Amain%3Amain/er-1/full",
        },
      ],
    };
    const nextRunUser = {
      id: "nr-user-1",
      role: "user",
      content: [{ type: "text", text: "Send next report" }],
      idempotencyKey: `${nextRunId}:user`,
    };
    render([earlier, earlierRunUser, earlierRunDelivered]);
    expect(region.textContent).toBe("report.png");

    render([earlier, earlierRunUser, earlierRunDelivered, nextRunUser], {
      runId: nextRunId,
      runActive: true,
      stream: "Working on the next report.",
      streamStartedAt: 110,
    });
    expect(region.textContent).toBe("Working on the next report.");

    const earlierRunWithSigCaption = {
      ...earlierRunDelivered,
      content: [
        {
          type: "text",
          text: "Here is the report.",
          textSignature: JSON.stringify({ v: 1, id: "er-sig-1", phase: "commentary" }),
        },
        ...earlierRunDelivered.content,
      ],
    };
    render([earlier, earlierRunUser, earlierRunWithSigCaption, nextRunUser], {
      runId: nextRunId,
      runActive: true,
      stream: "Working on the next report.",
      streamStartedAt: 110,
    });
    expect(region.textContent).toBe("Here is the report.");
    expect(region.textContent).not.toContain("report.png");

    // 101. Streaming "M" -> "Morning update" while Find mutes the announcer settles the quiet
    // stream receipt so closing Find while the stream is still active does not announce it.
    const findStreamRunId = "run-find-settle-stream";
    const [findStreamAnnounce, setFindStreamAnnounce] = createSignal(true);
    const [findStreamText, setFindStreamText] = createSignal<string | null>(null);
    const findStreamHost = createComposerContainer();
    const findStreamTranscript = createTestTranscript();
    const findStreamProps = makeIsolatedChatProps({
      sessionKey: "agent:main:main",
      transcript: findStreamTranscript,
      messages: [
        earlier,
        {
          id: "find-stream-user",
          role: "user",
          content: [{ type: "text", text: "Status?" }],
          idempotencyKey: `${findStreamRunId}:user`,
        },
      ],
      toolMessages: [],
      queue: [],
      streamSegments: [],
      runId: findStreamRunId,
      runActive: true,
      streamStartedAt: 120,
    });
    Object.defineProperties(findStreamProps, {
      stream: { enumerable: true, configurable: true, get: () => findStreamText() },
      announceTranscript: {
        enumerable: true,
        configurable: true,
        get: () => findStreamAnnounce(),
      },
    });
    renderChatPropsInto(findStreamHost, findStreamProps);
    await waitForElement(findStreamHost, ".chat-virtual-row");
    try {
      const findStreamRegion = expectDefined(
        findStreamHost.querySelector(".chat-transcript-announcement"),
        "find settled stream live region",
      );
      // Mute (as when Find is open), then stream "M" -> "Morning update".
      setFindStreamAnnounce(false);
      flush();
      setFindStreamText("M");
      flush();
      expect(findStreamRegion.textContent).toBe("");
      setFindStreamText("Morning update");
      flush();
      expect(findStreamRegion.textContent).toBe("");

      // Unmute (as when Find closes) while the stream is still active -> stays quiet.
      setFindStreamAnnounce(true);
      flush();
      expect(findStreamRegion.textContent).toBe("");
    } finally {
      findStreamHost.remove();
    }

    // 102. When an earlier progress row that already announced report.png gains a 500-unit first
    // caption on the same update that completes the run with a 500-unit final answer and a newly
    // delivered summary.pdf, summary.pdf is preserved alongside both prose excerpts within 500 units.
    const simLongCapRunId = "run-sim-long-caption-and-summary-pdf";
    const simLongCapUser = {
      id: "slc-user",
      role: "user",
      content: [{ type: "text", text: "Export summary" }],
      idempotencyKey: `${simLongCapRunId}:user`,
    };
    const simLongCapRowDelivered = {
      id: "slc-commentary",
      role: "assistant",
      runId: simLongCapRunId,
      phase: "commentary",
      content: [
        {
          type: "image",
          alt: "report.png",
          url: "/api/chat/media/outgoing/agent%3Amain%3Amain/slc-1/full",
        },
      ],
    };
    render([earlier, simLongCapUser, simLongCapRowDelivered], {
      runId: simLongCapRunId,
      runActive: true,
      stream: "Working...",
      streamStartedAt: 130,
    });
    expect(region.textContent).toBe("Working... report.png");

    const simLongCapRowWith500Caption = {
      ...simLongCapRowDelivered,
      content: [
        { type: "text", text: `Earlier caption. ${"c".repeat(483)}` },
        ...simLongCapRowDelivered.content,
      ],
    };
    const simLongCapFinalWithPdf = {
      id: "slc-final",
      role: "assistant",
      runId: simLongCapRunId,
      phase: "final_answer",
      content: [
        { type: "text", text: `Executive summary. ${"e".repeat(481)}` },
        {
          type: "attachment",
          attachment: {
            kind: "document",
            label: "summary.pdf",
            url: "https://example.com/summary.pdf",
          },
        },
      ],
    };
    render([earlier, simLongCapUser, simLongCapRowWith500Caption, simLongCapFinalWithPdf]);
    expect(region.textContent?.length).toBeLessThanOrEqual(500);
    expect(region.textContent).toContain("Executive summary.");
    expect(region.textContent).toContain("summary.pdf");
    expect(region.textContent).toContain("Earlier caption.");

    // 103. When an earlier progress row that already announced report.png gains a 500-unit first
    // caption on the same update that completes the run with a 500-unit final answer and two
    // delivered files (summary.pdf and details.pdf), BOTH filenames fit alongside both prose excerpts.
    const simTwoPdfRunId = "run-sim-long-caption-and-two-pdfs";
    const simTwoPdfUser = {
      id: "stp-user",
      role: "user",
      content: [{ type: "text", text: "Export both" }],
      idempotencyKey: `${simTwoPdfRunId}:user`,
    };
    const simTwoPdfRowDelivered = {
      id: "stp-commentary",
      role: "assistant",
      runId: simTwoPdfRunId,
      phase: "commentary",
      content: [
        {
          type: "image",
          alt: "report.png",
          url: "/api/chat/media/outgoing/agent%3Amain%3Amain/stp-1/full",
        },
      ],
    };
    render([earlier, simTwoPdfUser, simTwoPdfRowDelivered], {
      runId: simTwoPdfRunId,
      runActive: true,
      stream: "Working...",
      streamStartedAt: 140,
    });
    expect(region.textContent).toBe("Working... report.png");

    const simTwoPdfRowWith500Caption = {
      ...simTwoPdfRowDelivered,
      content: [
        { type: "text", text: `Earlier caption. ${"c".repeat(483)}` },
        ...simTwoPdfRowDelivered.content,
      ],
    };
    const simTwoPdfFinalWithTwoPdfs = {
      id: "stp-final",
      role: "assistant",
      runId: simTwoPdfRunId,
      phase: "final_answer",
      content: [
        { type: "text", text: `Executive summary. ${"e".repeat(481)}` },
        {
          type: "attachment",
          attachment: {
            kind: "document",
            label: "summary.pdf",
            url: "https://example.com/summary.pdf",
          },
        },
        {
          type: "attachment",
          attachment: {
            kind: "document",
            label: "details.pdf",
            url: "https://example.com/details.pdf",
          },
        },
      ],
    };
    render([earlier, simTwoPdfUser, simTwoPdfRowWith500Caption, simTwoPdfFinalWithTwoPdfs]);
    expect(region.textContent?.length).toBeLessThanOrEqual(500);
    expect(region.textContent).toContain("Executive summary.");
    expect(region.textContent).toContain("summary.pdf");
    expect(region.textContent).toContain("details.pdf");
    expect(region.textContent).toContain("Earlier caption.");

    // 104. When two commentary rows that already announced report.png and chart.png gain their
    // first captions (500-unit caption on row 1, "See the chart." on row 2) in the same update
    // that completes the run with a 500-unit final answer, all three remain audible within 500 units.
    const twoCapRunId = "run-two-commentary-captions-long-final";
    const twoCapUser = {
      id: "tc-user",
      role: "user",
      content: [{ type: "text", text: "Export report and chart" }],
      idempotencyKey: `${twoCapRunId}:user`,
    };
    const twoCapRow1Delivered = {
      id: "tc-commentary-1",
      role: "assistant",
      runId: twoCapRunId,
      phase: "commentary",
      content: [
        {
          type: "image",
          alt: "report.png",
          url: "/api/chat/media/outgoing/agent%3Amain%3Amain/tc-1/full",
        },
      ],
    };
    const twoCapRow2Delivered = {
      id: "tc-commentary-2",
      role: "assistant",
      runId: twoCapRunId,
      phase: "commentary",
      content: [
        {
          type: "image",
          alt: "chart.png",
          url: "/api/chat/media/outgoing/agent%3Amain%3Amain/tc-2/full",
        },
      ],
    };
    render([earlier, twoCapUser, twoCapRow1Delivered, twoCapRow2Delivered], {
      runId: twoCapRunId,
      runActive: true,
      stream: "Working...",
      streamStartedAt: 150,
    });
    expect(region.textContent).toBe("Working... report.png chart.png");

    const twoCapRow1With500Caption = {
      ...twoCapRow1Delivered,
      content: [
        { type: "text", text: `First caption. ${"a".repeat(485)}` },
        ...twoCapRow1Delivered.content,
      ],
    };
    const twoCapRow2WithShortCaption = {
      ...twoCapRow2Delivered,
      content: [{ type: "text", text: "See the chart." }, ...twoCapRow2Delivered.content],
    };
    const twoCapLongFinal = {
      id: "tc-final",
      role: "assistant",
      runId: twoCapRunId,
      phase: "final_answer",
      content: [{ type: "text", text: `Executive summary. ${"e".repeat(481)}` }],
    };
    render([
      earlier,
      twoCapUser,
      twoCapRow1With500Caption,
      twoCapRow2WithShortCaption,
      twoCapLongFinal,
    ]);
    expect(region.textContent?.length).toBeLessThanOrEqual(500);
    expect(region.textContent).toContain("Executive summary.");
    expect(region.textContent).toContain("First caption.");
    expect(region.textContent).toContain("See the chart.");

    // 105. Admitted minima are honored before sharing surplus space: two commentary rows gain a
    // 500-unit caption and a 32-unit caption ("Use the chart in appendix B now.") alongside a
    // 500-unit final answer and two final PDF labels of 210 and 214 units -> the full 32-unit
    // caption fits alongside both PDF names, the final excerpt, and an 8-unit excerpt of row 1.
    const minCapRunId = "run-two-captions-honor-minima";
    const minCapUser = {
      id: "mc-user",
      role: "user",
      content: [{ type: "text", text: "Export appendix" }],
      idempotencyKey: `${minCapRunId}:user`,
    };
    const minCapRow1Delivered = {
      id: "mc-commentary-1",
      role: "assistant",
      runId: minCapRunId,
      phase: "commentary",
      content: [
        {
          type: "image",
          alt: "report.png",
          url: "/api/chat/media/outgoing/agent%3Amain%3Amain/mc-1/full",
        },
      ],
    };
    const minCapRow2Delivered = {
      id: "mc-commentary-2",
      role: "assistant",
      runId: minCapRunId,
      phase: "commentary",
      content: [
        {
          type: "image",
          alt: "chart.png",
          url: "/api/chat/media/outgoing/agent%3Amain%3Amain/mc-2/full",
        },
      ],
    };
    render([earlier, minCapUser, minCapRow1Delivered, minCapRow2Delivered], {
      runId: minCapRunId,
      runActive: true,
      stream: "Working...",
      streamStartedAt: 160,
    });
    expect(region.textContent).toBe("Working... report.png chart.png");

    const minCapRow1With500 = {
      ...minCapRow1Delivered,
      content: [
        { type: "text", text: `Overview ${"v".repeat(491)}` },
        ...minCapRow1Delivered.content,
      ],
    };
    const minCapRow2With32 = {
      ...minCapRow2Delivered,
      content: [
        { type: "text", text: "Use the chart in appendix B now." },
        ...minCapRow2Delivered.content,
      ],
    };
    const pdf210 = `${"a".repeat(206)}.pdf`;
    const pdf214 = `${"b".repeat(210)}.pdf`;
    const minCapLongFinal = {
      id: "mc-final",
      role: "assistant",
      runId: minCapRunId,
      phase: "final_answer",
      content: [
        { type: "text", text: `Executive summary. ${"e".repeat(481)}` },
        {
          type: "attachment",
          attachment: { kind: "document", label: pdf210, url: `https://example.com/${pdf210}` },
        },
        {
          type: "attachment",
          attachment: { kind: "document", label: pdf214, url: `https://example.com/${pdf214}` },
        },
      ],
    };
    render([earlier, minCapUser, minCapRow1With500, minCapRow2With32, minCapLongFinal]);
    expect(region.textContent?.length).toBeLessThanOrEqual(500);
    expect(region.textContent).toContain("Executive summary.");
    expect(region.textContent).toContain(pdf210);
    expect(region.textContent).toContain(pdf214);
    expect(region.textContent).toContain("Overview");
    expect(region.textContent).toContain("Use the chart in appendix B now.");

    // 106. Unsettled remote MEDIA:https:// directive on a live agent commentary row stays quiet
    // until Gateway rewrites the row with the settled managed image, announcing report.png once.
    const remoteAgentRunId = "run-remote-agent-media-settle";
    const remoteAgentUser = {
      id: "ra-user-1",
      role: "user",
      content: [{ type: "text", text: "Fetch remote report" }],
      idempotencyKey: `${remoteAgentRunId}:user`,
    };
    const remoteAgentProvisional = {
      id: "ra-commentary-1",
      role: "assistant",
      runId: remoteAgentRunId,
      phase: "commentary",
      content: [{ type: "text", text: "MEDIA:https://example.com/report.png" }],
    };
    region.textContent = "";
    render([earlier, remoteAgentUser, remoteAgentProvisional], {
      runId: remoteAgentRunId,
      runActive: true,
      streamStartedAt: 170,
    });
    expect(region.textContent).toBe("");

    const remoteAgentSettled = {
      id: "ra-commentary-1",
      role: "assistant",
      runId: remoteAgentRunId,
      phase: "commentary",
      content: [
        {
          type: "image",
          alt: "report.png",
          url: "/api/chat/media/outgoing/agent%3Amain%3Amain/ra-1/full",
        },
      ],
    };
    render([earlier, remoteAgentUser, remoteAgentSettled], {
      runId: remoteAgentRunId,
      runActive: true,
      streamStartedAt: 170,
    });
    expect(region.textContent).toBe("report.png");

    // 107. Unsettled remote MEDIA:https:// directive on a live agent commentary row that later
    // fails fetch announces only the attachment_error failure, never report.png as delivered first.
    const remoteFailRunId = "run-remote-agent-media-fail";
    const remoteFailUser = {
      id: "rf-user-1",
      role: "user",
      content: [{ type: "text", text: "Fetch missing report" }],
      idempotencyKey: `${remoteFailRunId}:user`,
    };
    const remoteFailProvisional = {
      id: "rf-commentary-1",
      role: "assistant",
      runId: remoteFailRunId,
      phase: "commentary",
      content: [{ type: "text", text: "MEDIA:https://example.com/report.png" }],
    };
    region.textContent = "";
    render([earlier, remoteFailUser, remoteFailProvisional], {
      runId: remoteFailRunId,
      runActive: true,
      streamStartedAt: 180,
    });
    expect(region.textContent).toBe("");

    const remoteFailSettled = {
      id: "rf-commentary-1",
      role: "assistant",
      runId: remoteFailRunId,
      phase: "commentary",
      content: [
        {
          type: "attachment_error",
          attachment: { kind: "document", label: "report.png", code: "file-not-found" },
        },
      ],
    };
    render([earlier, remoteFailUser, remoteFailSettled], {
      runId: remoteFailRunId,
      runActive: true,
      streamStartedAt: 180,
    });
    expect(region.textContent).toBe(`report.png${failureSuffix}`);

    // 108. External link committed directly via chat.inject (model: "gateway-injected") still
    // announces immediately.
    render([
      earlier,
      {
        id: "chat-inject-remote-1",
        role: "assistant",
        provider: "openclaw",
        model: "gateway-injected",
        stopReason: "stop",
        content: [{ type: "text", text: "MEDIA:https://example.com/injected-chart.png" }],
      },
    ]);
    expect(region.textContent).toBe("injected-chart.png");

    // 109. Live chat.inject reply with a permitted workspace local MEDIA: reference stays quiet
    // while unresolved and announces project.png once the existing preview resolver resolves it.
    const { loadAssistantAttachmentAvailability, resolveAssistantAttachmentAvailability } =
      await import("./components/chat-message-attachment-availability.ts");
    let resolvePreviewFetch: ((response: Response) => void) | undefined;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolvePreviewFetch = resolve;
        }),
    );
    try {
      const injectedLocalHost = createComposerContainer();
      const injectedLocalTranscript = createTestTranscript();
      const workspaceProjectImage = "/workspace/.openclaw/tmp/proof/project.png";
      const injectedLocalMessage = {
        id: "chat-inject-local-1",
        __openclaw: { id: "chat-inject-local-1" },
        runId: "inject-chat-inject-local-1",
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: `MEDIA:${workspaceProjectImage}` }],
      };
      renderChatInto(injectedLocalHost, {
        sessionKey: "agent:main:main",
        selectedSession: undefined,
        transcript: injectedLocalTranscript,
        messages: [earlier],
      });
      await waitForElement(injectedLocalHost, ".chat-virtual-row");
      const injectedLocalRegion = expectDefined(
        injectedLocalHost.querySelector(".chat-transcript-announcement"),
        "injected local live region",
      );
      renderChatInto(injectedLocalHost, {
        sessionKey: "agent:main:main",
        selectedSession: undefined,
        transcript: injectedLocalTranscript,
        messages: [earlier, injectedLocalMessage],
      });
      const localPreviewOptions = {
        sessionKey: "agent:main:main",
        agentId: "main",
        messageId: "chat-inject-local-1",
      };
      resolveAssistantAttachmentAvailability(workspaceProjectImage, localPreviewOptions);
      flush();
      expect(injectedLocalRegion.textContent).toBe("");

      // Existing preview resolver receives { available: true } -> live region announces project.png.
      resolvePreviewFetch?.(
        new Response(JSON.stringify({ available: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      await loadAssistantAttachmentAvailability(workspaceProjectImage, localPreviewOptions);
      flush();
      expect(injectedLocalRegion.textContent).toBe("project.png");
      injectedLocalHost.remove();
    } finally {
      fetchSpy.mockRestore();
    }

    // 110. A single run delivering files on 65 commentary rows does not evict row #1's receipt
    // before the final answer arrives, so row #1's old filename is never re-announced.
    const longRunId = "run-65-commentary-rows";
    const longRunUser = {
      id: "lr-user-1",
      role: "user",
      content: [{ type: "text", text: "Generate 65 files" }],
      idempotencyKey: `${longRunId}:user`,
    };
    const longRunRows: Array<Record<string, unknown>> = [];
    for (let index = 1; index <= 65; index += 1) {
      const row = {
        id: `lr-commentary-${index}`,
        role: "assistant",
        runId: longRunId,
        phase: "commentary",
        content: [
          {
            type: "image",
            alt: `f${index}.png`,
            url: `/api/chat/media/outgoing/agent%3Amain%3Amain/lr-${index}/full`,
          },
        ],
      };
      longRunRows.push(row);
      render([earlier, longRunUser, ...longRunRows], {
        runId: longRunId,
        runActive: true,
        stream: "Working...",
        streamStartedAt: 190,
      });
    }
    expect(region.textContent).toBe("f65.png");
    const longRunFinal = {
      id: "lr-final-1",
      role: "assistant",
      runId: longRunId,
      phase: "final_answer",
      content: [{ type: "text", text: "All 65 files delivered." }],
    };
    render([earlier, longRunUser, ...longRunRows, longRunFinal]);
    expect(region.textContent).toBe("All 65 files delivered.");

    // 111. Injected workspace local image resolves AFTER a newer reply arrives -> earlier row
    // announces project.png once via scoped availability.
    let resolveEarlierLocalFetch: ((response: Response) => void) | undefined;
    const earlierLocalFetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveEarlierLocalFetch = resolve;
        }),
    );
    try {
      const earlierLocalHost = createComposerContainer();
      const earlierLocalTranscript = createTestTranscript();
      const earlierWorkspaceImage = "/workspace/.openclaw/tmp/proof/earlier-project.png";
      const earlierInjectedMsg = {
        id: "chat-inject-earlier-local",
        __openclaw: { id: "chat-inject-earlier-local" },
        role: "assistant",
        provider: "openclaw",
        model: "gateway-injected",
        stopReason: "stop",
        content: [{ type: "text", text: `MEDIA:${earlierWorkspaceImage}` }],
      };
      const newerReplyMsg = {
        id: "newer-after-local",
        __openclaw: { id: "newer-after-local" },
        role: "assistant",
        content: "Next answer arrived.",
      };
      renderChatInto(earlierLocalHost, {
        sessionKey: "agent:main:main",
        selectedSession: undefined,
        transcript: earlierLocalTranscript,
        messages: [earlier],
      });
      await waitForElement(earlierLocalHost, ".chat-virtual-row");
      const earlierLocalRegion = expectDefined(
        earlierLocalHost.querySelector(".chat-transcript-announcement"),
        "earlier local live region",
      );
      renderChatInto(earlierLocalHost, {
        sessionKey: "agent:main:main",
        selectedSession: undefined,
        transcript: earlierLocalTranscript,
        messages: [earlier, earlierInjectedMsg],
      });
      const earlierLocalOpts = {
        sessionKey: "agent:main:main",
        agentId: "main",
        messageId: "chat-inject-earlier-local",
      };
      resolveAssistantAttachmentAvailability(earlierWorkspaceImage, earlierLocalOpts);
      flush();
      expect(earlierLocalRegion.textContent).toBe("");

      // Newer reply arrives before earlier-project.png resolves.
      renderChatInto(earlierLocalHost, {
        sessionKey: "agent:main:main",
        selectedSession: undefined,
        transcript: earlierLocalTranscript,
        messages: [earlier, earlierInjectedMsg, newerReplyMsg],
      });
      flush();
      expect(earlierLocalRegion.textContent).toBe("Next answer arrived.");

      // Earlier local preview resolves -> earlier-project.png announces once.
      resolveEarlierLocalFetch?.(
        new Response(JSON.stringify({ available: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      await loadAssistantAttachmentAvailability(earlierWorkspaceImage, earlierLocalOpts);
      flush();
      expect(earlierLocalRegion.textContent).toBe("earlier-project.png");
      earlierLocalHost.remove();
    } finally {
      earlierLocalFetchSpy.mockRestore();
    }

    // 112. Opening and closing Find (muted sync) after 65 commentary attachments does not evict
    // f1.png's receipt before the final answer arrives.
    const longMuteRunId = "run-65-commentary-muted-find";
    const longMuteUser = {
      id: "lm-user-1",
      role: "user",
      content: [{ type: "text", text: "Generate 65 files with Find" }],
      idempotencyKey: `${longMuteRunId}:user`,
    };
    const longMuteRows: Array<Record<string, unknown>> = [];
    for (let index = 1; index <= 65; index += 1) {
      const row = {
        id: `lm-commentary-${index}`,
        role: "assistant",
        runId: longMuteRunId,
        phase: "commentary",
        content: [
          {
            type: "image",
            alt: `m${index}.png`,
            url: `/api/chat/media/outgoing/agent%3Amain%3Amain/lm-${index}/full`,
          },
        ],
      };
      longMuteRows.push(row);
      render([earlier, longMuteUser, ...longMuteRows], {
        runId: longMuteRunId,
        runActive: true,
        stream: "Working...",
        streamStartedAt: 200,
      });
    }
    expect(region.textContent).toBe("m65.png");
    // Open Find (mute) then close Find (unmute) before final answer.
    render([earlier, longMuteUser, ...longMuteRows], {
      runId: longMuteRunId,
      runActive: true,
      stream: "Working...",
      streamStartedAt: 200,
      announceTranscript: false,
    });
    expect(region.textContent).toBe("");
    render([earlier, longMuteUser, ...longMuteRows], {
      runId: longMuteRunId,
      runActive: true,
      stream: "Working...",
      streamStartedAt: 200,
      announceTranscript: true,
    });
    const longMuteFinal = {
      id: "lm-final-1",
      role: "assistant",
      runId: longMuteRunId,
      phase: "final_answer",
      content: [{ type: "text", text: "All 65 muted files delivered." }],
    };
    render([earlier, longMuteUser, ...longMuteRows, longMuteFinal]);
    expect(region.textContent).toBe("All 65 muted files delivered.");

    // 113. Local attachment availability stays scoped to the preview policyKey: resolving under
    // policyKey "full" does not carry over when the same message object is projected under "workspace".
    let resolvePolicyFetch: ((response: Response) => void) | undefined;
    const policyFetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolvePolicyFetch = resolve;
        }),
    );
    try {
      const outsidePath = "/outside/selected.png";
      const policyMsg = {
        id: "policy-scoped-local-1",
        __openclaw: { id: "policy-scoped-local-1" },
        role: "assistant",
        provider: "openclaw",
        model: "gateway-injected",
        stopReason: "stop",
        content: [{ type: "text", text: `MEDIA:${outsidePath}` }],
      };
      const fullOpts = {
        sessionKey: "agent:main:main",
        agentId: "main",
        policyKey: "full-policy",
        messageId: "policy-scoped-local-1",
      };
      const workspaceOpts = {
        sessionKey: "agent:main:main",
        agentId: "main",
        policyKey: "workspace-policy",
        messageId: "policy-scoped-local-1",
      };
      const policyItems = [
        {
          kind: "group" as const,
          key: "group:policy-scoped-local-1",
          role: "assistant",
          messages: [createMessageEntry("msg:id:policy-scoped-local-1:0", policyMsg)],
          timestamp: 1,
          isStreaming: false,
          visibleContent: "text" as const,
        },
      ];
      resolveAssistantAttachmentAvailability(outsidePath, fullOpts);
      resolvePolicyFetch?.(
        new Response(JSON.stringify({ available: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      await loadAssistantAttachmentAvailability(outsidePath, fullOpts);

      const underFull = latestTranscriptAnnouncement(
        policyItems,
        undefined,
        false,
        undefined,
        fullOpts,
      );
      expect(underFull?.deliveredAttachments?.map((cue) => cue.kind)).toEqual(["named"]);

      // Same message object under "workspace-policy" must NOT count outsidePath as delivered.
      const underWorkspace = latestTranscriptAnnouncement(
        policyItems,
        undefined,
        false,
        undefined,
        workspaceOpts,
      );
      expect(underWorkspace).toBeNull();
    } finally {
      policyFetchSpy.mockRestore();
    }

    // 114. Injected workspace image whose preview resolves while a newer live stream is already
    // settled (having announced its first prose) still announces delayed-project.png immediately.
    let resolveDuringStreamFetch: ((response: Response) => void) | undefined;
    const duringStreamFetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveDuringStreamFetch = resolve;
        }),
    );
    try {
      const duringStreamHost = createComposerContainer();
      const duringStreamTranscript = createTestTranscript();
      const delayedStreamImage = "/workspace/.openclaw/tmp/proof/delayed-project.png";
      const delayedStreamInjectedMsg = {
        id: "chat-inject-delayed-stream",
        __openclaw: { id: "chat-inject-delayed-stream" },
        runId: "inject-chat-inject-delayed-stream",
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: `MEDIA:${delayedStreamImage}` }],
      };
      const duringStreamRunId = "run-newer-settled-stream";
      const duringStreamUser = {
        id: "ds-user-1",
        role: "user",
        content: [{ type: "text", text: "Continue" }],
        idempotencyKey: `${duringStreamRunId}:user`,
      };
      const [dsMessages, setDsMessages] = createSignal<unknown[]>([earlier]);
      const [dsRunId, setDsRunId] = createSignal<string | null>(null);
      const [dsRunActive, setDsRunActive] = createSignal(false);
      const [dsStream, setDsStream] = createSignal<string | null>(null);
      const [dsStreamStartedAt, setDsStreamStartedAt] = createSignal<number | null>(null);
      const dsProps = makeIsolatedChatProps({
        sessionKey: "agent:main:main",
        selectedSession: undefined,
        transcript: duringStreamTranscript,
        messages: [earlier],
        toolMessages: [],
        queue: [],
        streamSegments: [],
      });
      Object.defineProperties(dsProps, {
        messages: { enumerable: true, configurable: true, get: () => dsMessages() },
        runId: { enumerable: true, configurable: true, get: () => dsRunId() },
        runActive: { enumerable: true, configurable: true, get: () => dsRunActive() },
        stream: { enumerable: true, configurable: true, get: () => dsStream() },
        streamStartedAt: { enumerable: true, configurable: true, get: () => dsStreamStartedAt() },
      });
      renderChatPropsInto(duringStreamHost, dsProps);
      await waitForElement(duringStreamHost, ".chat-virtual-row");
      const duringStreamRegion = expectDefined(
        duringStreamHost.querySelector(".chat-transcript-announcement"),
        "delayed local during settled stream live region",
      );

      // Inject delayed-project.png while its preview request is still pending.
      setDsMessages([earlier, delayedStreamInjectedMsg]);
      const delayedStreamOpts = {
        sessionKey: "agent:main:main",
        agentId: "main",
        messageId: "chat-inject-delayed-stream",
      };
      resolveAssistantAttachmentAvailability(delayedStreamImage, delayedStreamOpts);
      flush();
      expect(duringStreamRegion.textContent).toBe("");

      // Start a newer live stream that announces its first prose and enters the settled fast path.
      setDsMessages([earlier, delayedStreamInjectedMsg, duringStreamUser]);
      setDsRunId(duringStreamRunId);
      setDsRunActive(true);
      setDsStreamStartedAt(210);
      setDsStream("Streaming newer update.");
      flush();
      expect(duringStreamRegion.textContent).toBe("Streaming newer update.");
      // Append extra stream tokens so the settled-stream shortcut is active.
      setDsStream("Streaming newer update. More tokens...");
      flush();
      expect(duringStreamRegion.textContent).toBe("Streaming newer update.");

      // Resolve delayed-project.png while the settled stream is still active -> announces immediately.
      resolveDuringStreamFetch?.(
        new Response(JSON.stringify({ available: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      await loadAssistantAttachmentAvailability(delayedStreamImage, delayedStreamOpts);
      flush();
      expect(duringStreamRegion.textContent).toBe("delayed-project.png");
      duringStreamHost.remove();
    } finally {
      duringStreamFetchSpy.mockRestore();
    }

    // Restoring a saved chat whose last assistant reply contains "Your chart." and a permitted
    // workspace project.png preview (metadata request still pending) must stay quiet when the
    // preview later resolves, while still announcing a genuinely new same-ID attachment.
    let resolveRestoredFetch: ((response: Response) => void) | undefined;
    const restoredFetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveRestoredFetch = resolve;
        }),
    );
    try {
      const restoredHost = createComposerContainer();
      const restoredTranscript = createTestTranscript();
      const restoredImage = "/workspace/.openclaw/tmp/proof/restored-project.png";
      const restoredMsg = {
        id: "chat-restored-workspace-preview",
        __openclaw: { id: "chat-restored-workspace-preview" },
        model: "gateway-injected",
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: `Your chart.\nMEDIA:${restoredImage}` }],
      };
      const [restoredMessages, setRestoredMessages] = createSignal<unknown[]>([
        earlier,
        restoredMsg,
      ]);
      const restoredProps = makeIsolatedChatProps({
        sessionKey: "agent:main:main",
        selectedSession: undefined,
        transcript: restoredTranscript,
        messages: [earlier, restoredMsg],
        toolMessages: [],
        queue: [],
        streamSegments: [],
      });
      Object.defineProperties(restoredProps, {
        messages: { enumerable: true, configurable: true, get: () => restoredMessages() },
      });
      renderChatPropsInto(restoredHost, restoredProps);
      await waitForElement(restoredHost, ".chat-virtual-row");
      const restoredRegion = expectDefined(
        restoredHost.querySelector(".chat-transcript-announcement"),
        "restored workspace preview live region",
      );
      const restoredOpts = {
        sessionKey: "agent:main:main",
        agentId: "main",
        messageId: "chat-restored-workspace-preview",
      };
      resolveAssistantAttachmentAvailability(restoredImage, restoredOpts);
      flush();
      expect(restoredRegion.textContent).toBe("");

      // Resolve the restored card's metadata request -> live region must remain quiet.
      resolveRestoredFetch?.(
        new Response(JSON.stringify({ available: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      await loadAssistantAttachmentAvailability(restoredImage, restoredOpts);
      flush();
      expect(restoredRegion.textContent).toBe("");

      // A genuinely new attachment added on the same ID still announces cleanly.
      setRestoredMessages([
        earlier,
        {
          ...restoredMsg,
          content: [
            { type: "text", text: `Your chart.\nMEDIA:${restoredImage}` },
            {
              type: "attachment",
              attachment: {
                kind: "document",
                label: "summary.pdf",
                url: "/api/chat/media/outgoing/agent%3Amain%3Amain/att-restored-1/full",
              },
            },
          ],
        },
      ]);
      flush();
      expect(restoredRegion.textContent).toBe("summary.pdf");
      restoredHost.remove();
    } finally {
      restoredFetchSpy.mockRestore();
    }

    // Pending workspace preview pushed beyond the 64-message tail window still announces once
    // resolved, and a pending row removed from the transcript retires cleanly without announcing.
    let resolveDeepFetch: ((response: Response) => void) | undefined;
    let resolveRemovedFetch: ((response: Response) => void) | undefined;
    const deepImage = "/workspace/.openclaw/tmp/proof/deep-project.png";
    const removedImage = "/workspace/.openclaw/tmp/proof/removed-project.png";
    const deepFetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      return new Promise<Response>((resolve) => {
        if (url.includes("removed-project.png")) {
          resolveRemovedFetch = resolve;
        } else {
          resolveDeepFetch = resolve;
        }
      });
    });
    try {
      const deepHost = createComposerContainer();
      const deepTranscript = createTestTranscript();
      const deepMsg = {
        id: "chat-inject-deep-tail",
        __openclaw: { id: "chat-inject-deep-tail" },
        runId: "inject-chat-inject-deep-tail",
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: `MEDIA:${deepImage}` }],
      };
      const removedMsg = {
        id: "chat-inject-removed-tail",
        __openclaw: { id: "chat-inject-removed-tail" },
        runId: "inject-chat-inject-removed-tail",
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: `MEDIA:${removedImage}` }],
      };
      const [deepMessages, setDeepMessages] = createSignal<unknown[]>([earlier]);
      const deepProps = makeIsolatedChatProps({
        sessionKey: "agent:main:main",
        selectedSession: undefined,
        transcript: deepTranscript,
        messages: [earlier],
        toolMessages: [],
        queue: [],
        streamSegments: [],
      });
      Object.defineProperties(deepProps, {
        messages: { enumerable: true, configurable: true, get: () => deepMessages() },
      });
      renderChatPropsInto(deepHost, deepProps);
      await waitForElement(deepHost, ".chat-virtual-row");
      const deepRegion = expectDefined(
        deepHost.querySelector(".chat-transcript-announcement"),
        "deep tail local preview live region",
      );

      // Inject both pending previews.
      setDeepMessages([earlier, deepMsg, removedMsg]);
      const deepOpts = {
        sessionKey: "agent:main:main",
        agentId: "main",
        messageId: "chat-inject-deep-tail",
      };
      const removedOpts = {
        sessionKey: "agent:main:main",
        agentId: "main",
        messageId: "chat-inject-removed-tail",
      };
      resolveAssistantAttachmentAvailability(deepImage, deepOpts);
      resolveAssistantAttachmentAvailability(removedImage, removedOpts);
      flush();
      expect(deepRegion.textContent).toBe("");

      // Push deepMsg past the 64-message tail window and drop removedMsg from the transcript.
      const filler = Array.from({ length: 66 }, (_, index) => ({
        id: `deep-filler-${index}`,
        __openclaw: { id: `deep-filler-${index}` },
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: `Filler message ${index}.` }],
      }));
      setDeepMessages([earlier, deepMsg, ...filler]);
      flush();
      expect(deepRegion.textContent).toBe("Filler message 65.");

      // Resolving removedMsg after it left the transcript stays quiet.
      resolveRemovedFetch?.(
        new Response(JSON.stringify({ available: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      await loadAssistantAttachmentAvailability(removedImage, removedOpts);
      flush();
      expect(deepRegion.textContent).toBe("Filler message 65.");

      // Resolving deepMsg beyond the 64-message tail window announces deep-project.png.
      resolveDeepFetch?.(
        new Response(JSON.stringify({ available: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      await loadAssistantAttachmentAvailability(deepImage, deepOpts);
      flush();
      expect(deepRegion.textContent).toBe("deep-project.png");
      deepHost.remove();
    } finally {
      deepFetchSpy.mockRestore();
    }

    // An expired retained mediaTicket must NOT be treated as confirmed availability until a fresh
    // valid ticket resolves.
    let ticketAttempt = 0;
    const ticketImage = "/workspace/.openclaw/tmp/proof/ticket-project.png";
    const ticketFetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      ticketAttempt += 1;
      if (ticketAttempt === 1) {
        return new Response(
          JSON.stringify({
            available: true,
            mediaTicket: "expired-ticket",
            mediaTicketExpiresAt: new Date(Date.now() - 10_000).toISOString(),
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          available: true,
          mediaTicket: "fresh-ticket",
          mediaTicketExpiresAt: new Date(Date.now() + 600_000).toISOString(),
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });
    try {
      const ticketHost = createComposerContainer();
      const ticketTranscript = createTestTranscript();
      const ticketMsg = {
        id: "chat-inject-expired-ticket",
        __openclaw: { id: "chat-inject-expired-ticket" },
        runId: "inject-chat-inject-expired-ticket",
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: `MEDIA:${ticketImage}` }],
      };
      const [ticketMessages, setTicketMessages] = createSignal<unknown[]>([earlier]);
      const ticketProps = makeIsolatedChatProps({
        sessionKey: "agent:main:main",
        selectedSession: undefined,
        transcript: ticketTranscript,
        messages: [earlier],
        toolMessages: [],
        queue: [],
        streamSegments: [],
      });
      Object.defineProperties(ticketProps, {
        messages: { enumerable: true, configurable: true, get: () => ticketMessages() },
      });
      renderChatPropsInto(ticketHost, ticketProps);
      await waitForElement(ticketHost, ".chat-virtual-row");
      const ticketRegion = expectDefined(
        ticketHost.querySelector(".chat-transcript-announcement"),
        "expired ticket local preview live region",
      );
      const ticketOpts = {
        sessionKey: "agent:main:main",
        agentId: "main",
        messageId: "chat-inject-expired-ticket",
      };
      // Populate retained cache with an already-expired ticket.
      await loadAssistantAttachmentAvailability(ticketImage, ticketOpts);
      setTicketMessages([earlier, ticketMsg]);
      flush();
      expect(ticketRegion.textContent).toBe("");

      // Rechecking availability rejects the expired ticket, then a fresh valid ticket announces.
      resolveAssistantAttachmentAvailability(ticketImage, ticketOpts);
      await loadAssistantAttachmentAvailability(ticketImage, ticketOpts);
      flush();
      expect(ticketRegion.textContent).toBe("ticket-project.png");
      ticketHost.remove();
    } finally {
      ticketFetchSpy.mockRestore();
    }

    // Pending workspace previews arriving while Find is open stay quiet after Find closes and
    // meta=1 resolves, while previews already pending before Find opened still announce.
    let resolveMutedFindFetch: ((response: Response) => void) | undefined;
    let resolvePreFindFetch: ((response: Response) => void) | undefined;
    const mutedFindImage = "/workspace/.openclaw/tmp/proof/find-muted-project.png";
    const preFindImage = "/workspace/.openclaw/tmp/proof/pre-find-project.png";
    const findFetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      return new Promise<Response>((resolve) => {
        if (url.includes("find-muted-project.png")) {
          resolveMutedFindFetch = resolve;
        } else {
          resolvePreFindFetch = resolve;
        }
      });
    });
    try {
      const findHost = createComposerContainer();
      const findTranscript = createTestTranscript();
      const preFindMsg = {
        id: "chat-inject-pre-find",
        __openclaw: { id: "chat-inject-pre-find" },
        runId: "inject-chat-inject-pre-find",
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: `MEDIA:${preFindImage}` }],
      };
      const mutedFindMsg = {
        id: "chat-inject-muted-find",
        __openclaw: { id: "chat-inject-muted-find" },
        runId: "inject-chat-inject-muted-find",
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: `Your chart.\nMEDIA:${mutedFindImage}` }],
      };
      const [findMessages, setFindMessages] = createSignal<unknown[]>([earlier]);
      const [findAnnounce, setFindAnnounce] = createSignal(true);
      const findProps = makeIsolatedChatProps({
        sessionKey: "agent:main:find-preview-scope",
        selectedSession: undefined,
        transcript: findTranscript,
        messages: [earlier],
        toolMessages: [],
        queue: [],
        streamSegments: [],
      });
      Object.defineProperties(findProps, {
        messages: { enumerable: true, configurable: true, get: () => findMessages() },
        announceTranscript: { enumerable: true, configurable: true, get: () => findAnnounce() },
      });
      renderChatPropsInto(findHost, findProps);
      await waitForElement(findHost, ".chat-virtual-row");
      const findRegion = expectDefined(
        findHost.querySelector(".chat-transcript-announcement"),
        "find preview scope live region",
      );

      // 1) preFindMsg arrives BEFORE Find opens while its preview is still pending.
      const preFindOpts = {
        sessionKey: "agent:main:find-preview-scope",
        agentId: "main",
        messageId: "chat-inject-pre-find",
      };
      setFindMessages([earlier, preFindMsg]);
      resolveAssistantAttachmentAvailability(preFindImage, preFindOpts);
      flush();
      expect(findRegion.textContent).toBe("");

      // 2) Open Find (mute announcements) and inject mutedFindMsg while its preview is held.
      setFindAnnounce(false);
      flush();
      const mutedFindOpts = {
        sessionKey: "agent:main:find-preview-scope",
        agentId: "main",
        messageId: "chat-inject-muted-find",
      };
      setFindMessages([earlier, preFindMsg, mutedFindMsg]);
      resolveAssistantAttachmentAvailability(mutedFindImage, mutedFindOpts);
      flush();
      expect(findRegion.textContent).toBe("");

      // 3) Close Find -> release mutedFindMsg first: must stay quiet because it arrived while muted.
      setFindAnnounce(true);
      flush();
      expect(findRegion.textContent).toBe("");
      resolveMutedFindFetch?.(
        new Response(JSON.stringify({ available: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      await loadAssistantAttachmentAvailability(mutedFindImage, mutedFindOpts);
      flush();
      expect(findRegion.textContent).toBe("");

      // 4) Release preFindMsg -> must announce because it was already pending before Find opened.
      resolvePreFindFetch?.(
        new Response(JSON.stringify({ available: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      await loadAssistantAttachmentAvailability(preFindImage, preFindOpts);
      flush();
      expect(findRegion.textContent).toBe("pre-find-project.png");
      findHost.remove();
    } finally {
      findFetchSpy.mockRestore();
    }

    // Settling a preview in Chat A must NOT trigger announcement sync in an unrelated mounted
    // Chat B, and permanently unavailable files must retire from pending scans.
    let resolveChatAFetch: ((response: Response) => void) | undefined;
    let resolveTerminalFetch: ((response: Response) => void) | undefined;
    const chatAImage = "/workspace/.openclaw/tmp/proof/chat-a-preview.png";
    const chatBImage = "/workspace/.openclaw/tmp/proof/chat-b-pending.png";
    const terminalImage = "/workspace/.openclaw/tmp/proof/terminal-missing.png";
    const scopedFetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      return new Promise<Response>((resolve) => {
        if (url.includes("chat-a-preview.png")) {
          resolveChatAFetch = resolve;
        } else if (url.includes("terminal-missing.png")) {
          resolveTerminalFetch = resolve;
        }
        // Leave chat-b-pending.png intentionally unresolved.
      });
    });
    try {
      const chatAHost = createComposerContainer();
      const chatBHost = createComposerContainer();
      const chatATranscript = createTestTranscript();
      const chatBTranscript = createTestTranscript();
      const chatAMsg = {
        id: "chat-a-msg",
        __openclaw: { id: "chat-a-msg" },
        runId: "inject-chat-a-msg",
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: `MEDIA:${chatAImage}` }],
      };
      const chatBMsg = {
        id: "chat-b-msg",
        __openclaw: { id: "chat-b-msg" },
        runId: "inject-chat-b-msg",
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: `MEDIA:${chatBImage}` }],
      };
      const terminalMsg = {
        id: "chat-b-terminal-msg",
        __openclaw: { id: "chat-b-terminal-msg" },
        runId: "inject-chat-b-terminal-msg",
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: `MEDIA:${terminalImage}` }],
      };
      const chatBFiller = Array.from({ length: 66 }, (_, index) => ({
        id: `chat-b-filler-${index}`,
        __openclaw: { id: `chat-b-filler-${index}` },
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: `Chat B filler ${index}.` }],
      }));
      const [chatAMessages, setChatAMessages] = createSignal<unknown[]>([earlier]);
      const [chatBMessages, setChatBMessages] = createSignal<unknown[]>([earlier]);
      const chatAProps = makeIsolatedChatProps({
        sessionKey: "agent:main:scope-chat-a",
        selectedSession: undefined,
        transcript: chatATranscript,
        messages: [earlier],
        toolMessages: [],
        queue: [],
        streamSegments: [],
      });
      Object.defineProperties(chatAProps, {
        messages: { enumerable: true, configurable: true, get: () => chatAMessages() },
      });
      const chatBProps = makeIsolatedChatProps({
        sessionKey: "agent:main:scope-chat-b",
        selectedSession: undefined,
        transcript: chatBTranscript,
        messages: [earlier],
        toolMessages: [],
        queue: [],
        streamSegments: [],
      });
      Object.defineProperties(chatBProps, {
        messages: { enumerable: true, configurable: true, get: () => chatBMessages() },
      });
      renderChatPropsInto(chatAHost, chatAProps);
      renderChatPropsInto(chatBHost, chatBProps);
      await waitForElement(chatAHost, ".chat-virtual-row");
      await waitForElement(chatBHost, ".chat-virtual-row");
      const chatARegion = expectDefined(
        chatAHost.querySelector(".chat-transcript-announcement"),
        "chat A live region",
      );

      const chatAOpts = {
        sessionKey: "agent:main:scope-chat-a",
        agentId: "main",
        messageId: "chat-a-msg",
      };
      const chatBOpts = {
        sessionKey: "agent:main:scope-chat-b",
        agentId: "main",
        messageId: "chat-b-msg",
      };
      const terminalOpts = {
        sessionKey: "agent:main:scope-chat-b",
        agentId: "main",
        messageId: "chat-b-terminal-msg",
      };
      setChatAMessages([earlier, chatAMsg]);
      setChatBMessages([earlier, chatBMsg, terminalMsg]);
      resolveAssistantAttachmentAvailability(chatAImage, chatAOpts);
      resolveAssistantAttachmentAvailability(chatBImage, chatBOpts);
      resolveAssistantAttachmentAvailability(terminalImage, terminalOpts);
      flush();
      // Now push both pending rows past the 64-message tail window.
      setChatBMessages([earlier, chatBMsg, terminalMsg, ...chatBFiller]);
      flush();

      // Spy on Chat B's syncAnnouncement; settling Chat A must NOT wake Chat B.
      let chatBSyncCalls = 0;
      chatBTranscript.renderSession("agent:main:scope-chat-b", (session) => {
        const origChatBSync = session.syncAnnouncement.bind(session);
        session.syncAnnouncement = (announcement, announce) => {
          chatBSyncCalls += 1;
          origChatBSync(announcement, announce);
        };
      });
      resolveChatAFetch?.(
        new Response(JSON.stringify({ available: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      await loadAssistantAttachmentAvailability(chatAImage, chatAOpts);
      flush();
      expect(chatARegion.textContent).toBe("chat-a-preview.png");
      expect(chatBSyncCalls).toBe(0);

      // Settling terminal-missing.png as permanently unavailable wakes Chat B once to retire it
      // and never announces it.
      resolveTerminalFetch?.(
        new Response(JSON.stringify({ available: false, retryable: false }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      await loadAssistantAttachmentAvailability(terminalImage, terminalOpts);
      flush();
      expect(chatBSyncCalls).toBe(1);
      const chatBRegion = expectDefined(
        chatBHost.querySelector(".chat-transcript-announcement"),
        "chat B live region",
      );
      expect(chatBRegion.textContent).toBe("Chat B filler 65.");

      chatAHost.remove();
      chatBHost.remove();
    } finally {
      scopedFetchSpy.mockRestore();
    }

    // Adding a pending workspace preview to an already-announced reply while Find is open must
    // keep that newly added preview quiet after Find closes and meta=1 resolves.
    let resolveAddedDuringFindFetch: ((response: Response) => void) | undefined;
    const addedDuringFindImage = "/workspace/.openclaw/tmp/proof/added-during-find.png";
    const addedFindFetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveAddedDuringFindFetch = resolve;
        }),
    );
    try {
      const addedFindHost = createComposerContainer();
      const addedFindTranscript = createTestTranscript();
      const baseChartMsg = {
        id: "chat-existing-chart-find",
        __openclaw: { id: "chat-existing-chart-find" },
        runId: "inject-chat-existing-chart-find",
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "Your chart." }],
      };
      const [addedFindMessages, setAddedFindMessages] = createSignal<unknown[]>([earlier]);
      const [addedFindAnnounce, setAddedFindAnnounce] = createSignal(true);
      const addedFindProps = makeIsolatedChatProps({
        sessionKey: "agent:main:added-during-find",
        selectedSession: undefined,
        transcript: addedFindTranscript,
        messages: [earlier],
        toolMessages: [],
        queue: [],
        streamSegments: [],
      });
      Object.defineProperties(addedFindProps, {
        messages: { enumerable: true, configurable: true, get: () => addedFindMessages() },
        announceTranscript: {
          enumerable: true,
          configurable: true,
          get: () => addedFindAnnounce(),
        },
      });
      renderChatPropsInto(addedFindHost, addedFindProps);
      await waitForElement(addedFindHost, ".chat-virtual-row");
      const addedFindRegion = expectDefined(
        addedFindHost.querySelector(".chat-transcript-announcement"),
        "added during find live region",
      );

      // Announce "Your chart." before opening Find.
      setAddedFindMessages([earlier, baseChartMsg]);
      flush();
      expect(addedFindRegion.textContent).toBe("Your chart.");

      // Open Find, then update the same message ID to add a held workspace preview.
      setAddedFindAnnounce(false);
      flush();
      const addedFindOpts = {
        sessionKey: "agent:main:added-during-find",
        agentId: "main",
        messageId: "chat-existing-chart-find",
      };
      setAddedFindMessages([
        earlier,
        {
          ...baseChartMsg,
          content: [{ type: "text", text: `Your chart.\nMEDIA:${addedDuringFindImage}` }],
        },
      ]);
      resolveAssistantAttachmentAvailability(addedDuringFindImage, addedFindOpts);
      flush();

      // Close Find and release meta=1 -> must stay quiet.
      setAddedFindAnnounce(true);
      flush();
      expect(addedFindRegion.textContent).toBe("");
      resolveAddedDuringFindFetch?.(
        new Response(JSON.stringify({ available: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      await loadAssistantAttachmentAvailability(addedDuringFindImage, addedFindOpts);
      flush();
      expect(addedFindRegion.textContent).toBe("");
      addedFindHost.remove();
    } finally {
      addedFindFetchSpy.mockRestore();
    }

    // Earlier workspace preview that exhausts automatic retries (dropped from pending tracking)
    // still announces when the user explicitly retries and succeeds after a newer reply is visible.
    let retryAttempt = 0;
    const retryImage = "/workspace/.openclaw/tmp/proof/retry-recovered.png";
    const retryFetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      retryAttempt += 1;
      if (retryAttempt === 1) {
        return new Response(null, { status: 404 });
      }
      return new Response(JSON.stringify({ available: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    try {
      const retryHost = createComposerContainer();
      const retryTranscript = createTestTranscript();
      const retryMsg = {
        id: "chat-retry-earlier",
        __openclaw: { id: "chat-retry-earlier" },
        runId: "inject-chat-retry-earlier",
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: `MEDIA:${retryImage}` }],
      };
      const newerReply = {
        id: "chat-retry-newer",
        __openclaw: { id: "chat-retry-newer" },
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "Later update." }],
      };
      const [retryMessages, setRetryMessages] = createSignal<unknown[]>([earlier]);
      const retryProps = makeIsolatedChatProps({
        sessionKey: "agent:main:retry-recovery",
        selectedSession: undefined,
        transcript: retryTranscript,
        messages: [earlier],
        toolMessages: [],
        queue: [],
        streamSegments: [],
      });
      Object.defineProperties(retryProps, {
        messages: { enumerable: true, configurable: true, get: () => retryMessages() },
      });
      renderChatPropsInto(retryHost, retryProps);
      await waitForElement(retryHost, ".chat-virtual-row");
      const retryRegion = expectDefined(
        retryHost.querySelector(".chat-transcript-announcement"),
        "retry recovery live region",
      );
      const retryOpts = {
        sessionKey: "agent:main:retry-recovery",
        agentId: "main",
        messageId: "chat-retry-earlier",
      };
      setRetryMessages([earlier, retryMsg]);
      await loadAssistantAttachmentAvailability(retryImage, retryOpts);
      flush();
      expect(retryRegion.textContent).toBe("");

      // Newer reply arrives while retryMsg is terminal unavailable (retired from pending tracking).
      setRetryMessages([earlier, retryMsg, newerReply]);
      flush();
      expect(retryRegion.textContent).toBe("Later update.");

      // Explicit user Retry succeeds -> targeted settled notification recovers retryMsg and speaks it.
      await loadAssistantAttachmentAvailability(retryImage, retryOpts, true);
      flush();
      expect(retryRegion.textContent).toBe("retry-recovered.png");
      retryHost.remove();
    } finally {
      retryFetchSpy.mockRestore();
    }

    // Hidden/parked chat must NOT run syncAnnouncement on preview settlement while hidden, and
    // must catch up once when it becomes visible again (#194752).
    let resolveHiddenFetch: ((response: Response) => void) | undefined;
    const hiddenImage = "/workspace/.openclaw/tmp/proof/hidden-parked.png";
    const hiddenFetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveHiddenFetch = resolve;
        }),
    );
    try {
      const hiddenHost = createComposerContainer();
      const hiddenTranscript = createTestTranscript();
      const hiddenMsg = {
        id: "chat-hidden-preview",
        __openclaw: { id: "chat-hidden-preview" },
        runId: "inject-chat-hidden-preview",
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: `MEDIA:${hiddenImage}` }],
      };
      const [hiddenMessages, setHiddenMessages] = createSignal<unknown[]>([earlier]);
      const [hiddenVisible, setHiddenVisible] = createSignal(true);
      const hiddenProps = makeIsolatedChatProps({
        sessionKey: "agent:main:hidden-parked",
        selectedSession: undefined,
        transcript: hiddenTranscript,
        messages: [earlier],
        toolMessages: [],
        queue: [],
        streamSegments: [],
      });
      Object.defineProperties(hiddenProps, {
        messages: { enumerable: true, configurable: true, get: () => hiddenMessages() },
        transcriptVisible: { enumerable: true, configurable: true, get: () => hiddenVisible() },
      });
      renderChatPropsInto(hiddenHost, hiddenProps);
      await waitForElement(hiddenHost, ".chat-virtual-row");
      const hiddenRegion = expectDefined(
        hiddenHost.querySelector(".chat-transcript-announcement"),
        "hidden parked live region",
      );
      const hiddenOpts = {
        sessionKey: "agent:main:hidden-parked",
        agentId: "main",
        messageId: "chat-hidden-preview",
      };
      setHiddenMessages([earlier, hiddenMsg]);
      resolveAssistantAttachmentAvailability(hiddenImage, hiddenOpts);
      flush();
      expect(hiddenRegion.textContent).toBe("");

      // Park the chat (hidden pane) and spy on syncAnnouncement.
      setHiddenVisible(false);
      flush();
      let hiddenSyncCalls = 0;
      hiddenTranscript.renderSession("agent:main:hidden-parked", (session) => {
        const origHiddenSync = session.syncAnnouncement.bind(session);
        session.syncAnnouncement = (announcement, announce) => {
          hiddenSyncCalls += 1;
          origHiddenSync(announcement, announce);
        };
      });

      // Settle preview while hidden -> parked projection does NOT wake syncAnnouncement.
      resolveHiddenFetch?.(
        new Response(JSON.stringify({ available: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      await loadAssistantAttachmentAvailability(hiddenImage, hiddenOpts);
      flush();
      expect(hiddenSyncCalls).toBe(0);
      expect(hiddenRegion.textContent).toBe("");

      // Return visibility -> catches up once and announces hidden-parked.png.
      setHiddenVisible(true);
      flush();
      expect(hiddenSyncCalls).toBe(1);
      expect(hiddenRegion.textContent).toBe("hidden-parked.png");
      hiddenHost.remove();
    } finally {
      hiddenFetchSpy.mockRestore();
    }
  });

  const loadPreviewTestHelpers = async () => {
    const { createChatProps: makeIsolatedChatProps, renderChatPropsInto } =
      await import("./chat-view.test-helpers.ts");
    const { loadAssistantAttachmentAvailability, resolveAssistantAttachmentAvailability } =
      await import("./components/chat-message-attachment-availability.ts");
    return {
      makeIsolatedChatProps,
      renderChatPropsInto,
      loadAssistantAttachmentAvailability,
      resolveAssistantAttachmentAvailability,
    };
  };

  it.each([false, true])(
    "keeps restored workspace previews beyond 64 newer saved messages quiet (repeated last ID: %s)",
    async (repeated) => {
      const {
        makeIsolatedChatProps,
        renderChatPropsInto,
        loadAssistantAttachmentAvailability,
        resolveAssistantAttachmentAvailability,
      } = await loadPreviewTestHelpers();
      let resolveOldRestoredFetch: ((response: Response) => void) | undefined;
      const oldRestoredImage = `/workspace/.openclaw/tmp/proof/old-restored-project-${repeated}.png`;
      const oldRestoredFetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
        () =>
          new Promise<Response>((resolve) => {
            resolveOldRestoredFetch = resolve;
          }),
      );
      try {
        const oldRestoredHost = createComposerContainer();
        const oldRestoredTranscript = createTestTranscript();
        const earlierMsg = {
          id: "old-restored-earlier",
          __openclaw: { id: "old-restored-earlier" },
          role: "assistant",
          stopReason: "stop",
          content: [{ type: "text", text: "Earlier saved message." }],
        };
        const oldRestoredMsg = {
          id: "chat-old-restored-preview",
          __openclaw: { id: "chat-old-restored-preview" },
          model: "gateway-injected",
          role: "assistant",
          stopReason: "stop",
          content: [{ type: "text", text: `Earlier chart.\nMEDIA:${oldRestoredImage}` }],
        };
        const newerSaved = Array.from({ length: 66 }, (_, index) => ({
          id: `old-restored-newer-${index}`,
          __openclaw: { id: `old-restored-newer-${index}` },
          role: "assistant",
          stopReason: "stop",
          content: [{ type: "text", text: `Saved reply ${index}.` }],
        }));
        const initialSaved = [earlierMsg, oldRestoredMsg, ...newerSaved];
        if (repeated) {
          initialSaved.push({
            ...earlierMsg,
            content: [{ type: "text", text: "Last saved reply." }],
          });
        }
        const [messages, setMessages] = createSignal<unknown[]>(initialSaved);
        const oldRestoredProps = makeIsolatedChatProps({
          sessionKey: "agent:main:old-restored-preview",
          selectedSession: undefined,
          transcript: oldRestoredTranscript,
          messages: initialSaved,
          toolMessages: [],
          queue: [],
          streamSegments: [],
        });
        Object.defineProperty(oldRestoredProps, "messages", {
          configurable: true,
          enumerable: true,
          get: () => messages(),
        });
        renderChatPropsInto(oldRestoredHost, oldRestoredProps);
        await waitForElement(oldRestoredHost, ".chat-virtual-row");
        const oldRestoredRegion = expectDefined(
          oldRestoredHost.querySelector(".chat-transcript-announcement"),
          "old restored preview live region",
        );
        expect(oldRestoredRegion.textContent).toBe("");

        const oldRestoredOpts = {
          sessionKey: "agent:main:old-restored-preview",
          agentId: "main",
          messageId: "chat-old-restored-preview",
        };
        resolveAssistantAttachmentAvailability(oldRestoredImage, oldRestoredOpts);
        resolveOldRestoredFetch?.(
          new Response(JSON.stringify({ available: true }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
        expect(
          await loadAssistantAttachmentAvailability(oldRestoredImage, oldRestoredOpts),
        ).toMatchObject({ status: "available" });
        flush();
        expect(oldRestoredRegion.textContent).toBe("");
        setMessages([
          ...initialSaved,
          { ...earlierMsg, content: [{ type: "text", text: "Fresh live reply." }] },
        ]);
        flush();
        expect(oldRestoredRegion.textContent).toBe("Fresh live reply.");
        oldRestoredHost.remove();
      } finally {
        oldRestoredFetchSpy.mockRestore();
      }
    },
  );

  it("preserves same-ID workspace previews added before Find opens", async () => {
    const {
      makeIsolatedChatProps,
      renderChatPropsInto,
      loadAssistantAttachmentAvailability,
      resolveAssistantAttachmentAvailability,
    } = await loadPreviewTestHelpers();
    let resolvePreFindSameIdFetch: ((response: Response) => void) | undefined;
    const preFindSameIdImage = "/workspace/.openclaw/tmp/proof/pre-find-same-id.png";
    const preFindSameIdFetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolvePreFindSameIdFetch = resolve;
        }),
    );
    try {
      const preFindSameIdHost = createComposerContainer();
      const preFindSameIdTranscript = createTestTranscript();
      const earlierMsg = {
        id: "pre-find-same-id-earlier",
        __openclaw: { id: "pre-find-same-id-earlier" },
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "Earlier saved message." }],
      };
      const preFindBaseMsg = {
        id: "chat-pre-find-same-id",
        __openclaw: { id: "chat-pre-find-same-id" },
        runId: "inject-chat-pre-find-same-id",
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "Your chart." }],
      };
      const [preFindSameIdMessages, setPreFindSameIdMessages] = createSignal<unknown[]>([
        earlierMsg,
      ]);
      const [preFindSameIdAnnounce, setPreFindSameIdAnnounce] = createSignal(true);
      const preFindSameIdProps = makeIsolatedChatProps({
        sessionKey: "agent:main:pre-find-same-id",
        selectedSession: undefined,
        transcript: preFindSameIdTranscript,
        messages: [earlierMsg],
        toolMessages: [],
        queue: [],
        streamSegments: [],
      });
      Object.defineProperties(preFindSameIdProps, {
        messages: { enumerable: true, configurable: true, get: () => preFindSameIdMessages() },
        announceTranscript: {
          enumerable: true,
          configurable: true,
          get: () => preFindSameIdAnnounce(),
        },
      });
      renderChatPropsInto(preFindSameIdHost, preFindSameIdProps);
      await waitForElement(preFindSameIdHost, ".chat-virtual-row");
      const preFindSameIdRegion = expectDefined(
        preFindSameIdHost.querySelector(".chat-transcript-announcement"),
        "pre-find same-id live region",
      );

      setPreFindSameIdMessages([earlierMsg, preFindBaseMsg]);
      flush();
      expect(preFindSameIdRegion.textContent).toBe("Your chart.");

      const preFindSameIdOpts = {
        sessionKey: "agent:main:pre-find-same-id",
        agentId: "main",
        messageId: "chat-pre-find-same-id",
      };
      setPreFindSameIdMessages([
        earlierMsg,
        {
          ...preFindBaseMsg,
          content: [{ type: "text", text: `Your chart.\nMEDIA:${preFindSameIdImage}` }],
        },
      ]);
      resolveAssistantAttachmentAvailability(preFindSameIdImage, preFindSameIdOpts);
      flush();
      expect(preFindSameIdRegion.textContent).toBe("Your chart.");

      setPreFindSameIdAnnounce(false);
      flush();
      setPreFindSameIdAnnounce(true);
      flush();
      resolvePreFindSameIdFetch?.(
        new Response(JSON.stringify({ available: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      await loadAssistantAttachmentAvailability(preFindSameIdImage, preFindSameIdOpts);
      flush();
      expect(preFindSameIdRegion.textContent).toBe("pre-find-same-id.png");
      preFindSameIdHost.remove();
    } finally {
      preFindSameIdFetchSpy.mockRestore();
    }
  });

  it("preserves the first live workspace preview across Find in an initially empty chat", async () => {
    const {
      makeIsolatedChatProps,
      renderChatPropsInto,
      loadAssistantAttachmentAvailability,
      resolveAssistantAttachmentAvailability,
    } = await loadPreviewTestHelpers();
    let resolveEmptyFirstFetch: ((response: Response) => void) | undefined;
    const emptyFirstImage = "/workspace/.openclaw/tmp/proof/empty-chat-first.png";
    const emptyFirstFetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveEmptyFirstFetch = resolve;
        }),
    );
    try {
      const emptyHost = createComposerContainer();
      const emptyTranscript = createTestTranscript();
      const firstInjectedMsg = {
        id: "chat-empty-first-preview",
        __openclaw: { id: "chat-empty-first-preview" },
        runId: "inject-chat-empty-first-preview",
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: `MEDIA:${emptyFirstImage}` }],
      };
      const [emptyMessages, setEmptyMessages] = createSignal<unknown[]>([]);
      const [emptyAnnounce, setEmptyAnnounce] = createSignal(true);
      const emptyProps = makeIsolatedChatProps({
        sessionKey: "agent:main:empty-chat-first",
        selectedSession: undefined,
        transcript: emptyTranscript,
        messages: [],
        toolMessages: [],
        queue: [],
        streamSegments: [],
      });
      Object.defineProperties(emptyProps, {
        messages: { enumerable: true, configurable: true, get: () => emptyMessages() },
        announceTranscript: { enumerable: true, configurable: true, get: () => emptyAnnounce() },
      });
      renderChatPropsInto(emptyHost, emptyProps);
      flush();
      const emptyRegion = expectDefined(
        emptyHost.querySelector(".chat-transcript-announcement"),
        "empty chat first preview live region",
      );
      expect(emptyRegion.textContent).toBe("");

      const emptyFirstOpts = {
        sessionKey: "agent:main:empty-chat-first",
        agentId: "main",
        messageId: "chat-empty-first-preview",
      };
      setEmptyMessages([firstInjectedMsg]);
      resolveAssistantAttachmentAvailability(emptyFirstImage, emptyFirstOpts);
      flush();
      expect(emptyRegion.textContent).toBe("");

      // Open and close Find before releasing metadata -> must NOT re-seed first live row as saved history.
      setEmptyAnnounce(false);
      flush();
      setEmptyAnnounce(true);
      flush();
      resolveEmptyFirstFetch?.(
        new Response(JSON.stringify({ available: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      await loadAssistantAttachmentAvailability(emptyFirstImage, emptyFirstOpts);
      flush();
      expect(emptyRegion.textContent).toBe("empty-chat-first.png");
      emptyHost.remove();
    } finally {
      emptyFirstFetchSpy.mockRestore();
    }
  });

  it("keeps workspace previews added to earlier replies during Find quiet after Find closes", async () => {
    const {
      makeIsolatedChatProps,
      renderChatPropsInto,
      loadAssistantAttachmentAvailability,
      resolveAssistantAttachmentAvailability,
    } = await loadPreviewTestHelpers();
    let resolveEarlierFindFetch: ((response: Response) => void) | undefined;
    const earlierFindImage = "/workspace/.openclaw/tmp/proof/earlier-during-find.png";
    const earlierFindFetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveEarlierFindFetch = resolve;
        }),
    );
    try {
      const earlierFindHost = createComposerContainer();
      const earlierFindTranscript = createTestTranscript();
      const savedBase = {
        id: "earlier-find-saved-base",
        __openclaw: { id: "earlier-find-saved-base" },
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "Saved baseline." }],
      };
      const chartMsg = {
        id: "earlier-find-chart",
        __openclaw: { id: "earlier-find-chart" },
        runId: "inject-earlier-find-chart",
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "Your chart." }],
      };
      const nextReply = {
        id: "earlier-find-next",
        __openclaw: { id: "earlier-find-next" },
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "Next reply." }],
      };
      const [earlierFindMessages, setEarlierFindMessages] = createSignal<unknown[]>([savedBase]);
      const [earlierFindAnnounce, setEarlierFindAnnounce] = createSignal(true);
      const earlierFindProps = makeIsolatedChatProps({
        sessionKey: "agent:main:earlier-during-find",
        selectedSession: undefined,
        transcript: earlierFindTranscript,
        messages: [savedBase],
        toolMessages: [],
        queue: [],
        streamSegments: [],
      });
      Object.defineProperties(earlierFindProps, {
        messages: { enumerable: true, configurable: true, get: () => earlierFindMessages() },
        announceTranscript: {
          enumerable: true,
          configurable: true,
          get: () => earlierFindAnnounce(),
        },
      });
      renderChatPropsInto(earlierFindHost, earlierFindProps);
      await waitForElement(earlierFindHost, ".chat-virtual-row");
      const earlierFindRegion = expectDefined(
        earlierFindHost.querySelector(".chat-transcript-announcement"),
        "earlier during find live region",
      );

      // 1) Announce "Your chart.", then a newer reply "Next reply.".
      setEarlierFindMessages([savedBase, chartMsg]);
      flush();
      expect(earlierFindRegion.textContent).toBe("Your chart.");
      setEarlierFindMessages([savedBase, chartMsg, nextReply]);
      flush();
      expect(earlierFindRegion.textContent).toBe("Next reply.");

      // 2) Open Find and add a held workspace preview to the earlier chartMsg under its same ID.
      setEarlierFindAnnounce(false);
      flush();
      const earlierFindOpts = {
        sessionKey: "agent:main:earlier-during-find",
        agentId: "main",
        messageId: "earlier-find-chart",
      };
      setEarlierFindMessages([
        savedBase,
        {
          ...chartMsg,
          content: [{ type: "text", text: `Your chart.\nMEDIA:${earlierFindImage}` }],
        },
        nextReply,
      ]);
      resolveAssistantAttachmentAvailability(earlierFindImage, earlierFindOpts);
      flush();

      // 3) Close Find and resolve meta=1 -> must stay quiet because it was added during Find.
      setEarlierFindAnnounce(true);
      flush();
      expect(earlierFindRegion.textContent).toBe("");
      resolveEarlierFindFetch?.(
        new Response(JSON.stringify({ available: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      await loadAssistantAttachmentAvailability(earlierFindImage, earlierFindOpts);
      flush();
      expect(earlierFindRegion.textContent).toBe("");
      earlierFindHost.remove();
    } finally {
      earlierFindFetchSpy.mockRestore();
    }
  });

  it("keeps attachment-only workspace preview replacements on earlier replies during Find quiet", async () => {
    const {
      makeIsolatedChatProps,
      renderChatPropsInto,
      loadAssistantAttachmentAvailability,
      resolveAssistantAttachmentAvailability,
    } = await loadPreviewTestHelpers();
    let resolveEarlierOnlyFetch: ((response: Response) => void) | undefined;
    const earlierOnlyImage =
      "/workspace/.openclaw/tmp/proof/earlier-attachment-only-during-find.png";
    const earlierOnlyFetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveEarlierOnlyFetch = resolve;
        }),
    );
    try {
      const host = createComposerContainer();
      const transcript = createTestTranscript();
      const savedBase = {
        id: "earlier-only-find-saved-base",
        __openclaw: { id: "earlier-only-find-saved-base" },
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "Saved baseline." }],
      };
      const chartMsg = {
        id: "earlier-only-find-chart",
        __openclaw: { id: "earlier-only-find-chart" },
        runId: "inject-earlier-only-find-chart",
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "Your chart." }],
      };
      const nextReply = {
        id: "earlier-only-find-next",
        __openclaw: { id: "earlier-only-find-next" },
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "Next reply." }],
      };
      const [messages, setMessages] = createSignal<unknown[]>([savedBase]);
      const [announce, setAnnounce] = createSignal(true);
      const props = makeIsolatedChatProps({
        sessionKey: "agent:main:earlier-attachment-only-find",
        selectedSession: undefined,
        transcript,
        messages: [savedBase],
        toolMessages: [],
        queue: [],
        streamSegments: [],
      });
      Object.defineProperties(props, {
        messages: { enumerable: true, configurable: true, get: () => messages() },
        announceTranscript: { enumerable: true, configurable: true, get: () => announce() },
      });
      renderChatPropsInto(host, props);
      await waitForElement(host, ".chat-virtual-row");
      const region = expectDefined(
        host.querySelector(".chat-transcript-announcement"),
        "earlier attachment-only during find live region",
      );

      // 1) Announce "Your chart.", then a newer reply "Next reply.".
      setMessages([savedBase, chartMsg]);
      flush();
      expect(region.textContent).toBe("Your chart.");
      setMessages([savedBase, chartMsg, nextReply]);
      flush();
      expect(region.textContent).toBe("Next reply.");

      // 2) Open Find and replace the earlier reply under its existing ID with an attachment-only
      // workspace preview (no caption) while its metadata request is held.
      setAnnounce(false);
      flush();
      const opts = {
        sessionKey: "agent:main:earlier-attachment-only-find",
        agentId: "main",
        messageId: "earlier-only-find-chart",
      };
      setMessages([
        savedBase,
        {
          ...chartMsg,
          content: [{ type: "text", text: `MEDIA:${earlierOnlyImage}` }],
        },
        nextReply,
      ]);
      resolveAssistantAttachmentAvailability(earlierOnlyImage, opts);
      flush();

      // 3) Close Find and resolve meta=1 -> must stay quiet.
      setAnnounce(true);
      flush();
      expect(region.textContent).toBe("");
      resolveEarlierOnlyFetch?.(
        new Response(JSON.stringify({ available: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      await loadAssistantAttachmentAvailability(earlierOnlyImage, opts);
      flush();
      expect(region.textContent).toBe("");
      host.remove();
    } finally {
      earlierOnlyFetchSpy.mockRestore();
    }
  });

  it("announces attachments from an earlier reply and a newer reply arriving in the same history delta", async () => {
    const { makeIsolatedChatProps, renderChatPropsInto } = await loadPreviewTestHelpers();
    const host = createComposerContainer();
    const transcript = createTestTranscript();
    const savedBase = {
      id: "same-delta-saved-base",
      __openclaw: { id: "same-delta-saved-base" },
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "Saved baseline." }],
    };
    const [messages, setMessages] = createSignal<unknown[]>([savedBase]);
    const props = makeIsolatedChatProps({
      sessionKey: "agent:main:same-delta-attachments",
      selectedSession: undefined,
      transcript,
      messages: [savedBase],
      toolMessages: [],
      queue: [],
      streamSegments: [],
    });
    Object.defineProperties(props, {
      messages: { enumerable: true, configurable: true, get: () => messages() },
    });
    renderChatPropsInto(host, props);
    await waitForElement(host, ".chat-virtual-row");
    const region = expectDefined(
      host.querySelector(".chat-transcript-announcement"),
      "same delta attachments live region",
    );
    expect(region.textContent).toBe("");

    // Receive an attachment-only reply containing report.png and a newer reply saying "Done."
    // in one single history delta.
    const reportReply = {
      id: "same-delta-report",
      __openclaw: { id: "same-delta-report" },
      role: "assistant",
      stopReason: "stop",
      content: [
        {
          type: "image",
          alt: "report.png",
          url: "/api/chat/media/outgoing/agent%3Amain%3Asame-delta-attachments/report-1/full",
        },
      ],
    };
    const doneReply = {
      id: "same-delta-done",
      __openclaw: { id: "same-delta-done" },
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "Done." }],
    };
    setMessages([savedBase, reportReply, doneReply]);
    flush();
    expect(region.textContent).toBe("Done. report.png");
    host.remove();
  });

  it("keeps a two-reply attachment and prose delta arriving while Find is open quiet after Find closes", async () => {
    const { makeIsolatedChatProps, renderChatPropsInto } = await loadPreviewTestHelpers();
    const host = createComposerContainer();
    const transcript = createTestTranscript();
    const savedBase = {
      id: "same-delta-find-saved-base",
      __openclaw: { id: "same-delta-find-saved-base" },
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "Saved baseline." }],
    };
    const [messages, setMessages] = createSignal<unknown[]>([savedBase]);
    const [announce, setAnnounce] = createSignal(true);
    const props = makeIsolatedChatProps({
      sessionKey: "agent:main:same-delta-find",
      selectedSession: undefined,
      transcript,
      messages: [savedBase],
      toolMessages: [],
      queue: [],
      streamSegments: [],
    });
    Object.defineProperties(props, {
      messages: { enumerable: true, configurable: true, get: () => messages() },
      announceTranscript: { enumerable: true, configurable: true, get: () => announce() },
    });
    renderChatPropsInto(host, props);
    await waitForElement(host, ".chat-virtual-row");
    const region = expectDefined(
      host.querySelector(".chat-transcript-announcement"),
      "same delta during find live region",
    );
    expect(region.textContent).toBe("");

    setAnnounce(false);
    flush();
    const reportReply = {
      id: "same-delta-find-report",
      __openclaw: { id: "same-delta-find-report" },
      role: "assistant",
      stopReason: "stop",
      content: [
        {
          type: "image",
          alt: "report.png",
          url: "/api/chat/media/outgoing/agent%3Amain%3Asame-delta-find/report-1/full",
        },
      ],
    };
    const doneReply = {
      id: "same-delta-find-done",
      __openclaw: { id: "same-delta-find-done" },
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "Done." }],
    };
    setMessages([savedBase, reportReply, doneReply]);
    flush();
    expect(region.textContent).toBe("");

    setAnnounce(true);
    flush();
    expect(region.textContent).toBe("");
    host.remove();
  });

  it("emits two 185-char commentary failure cues completely before budgeting long final prose", async () => {
    const { makeIsolatedChatProps, renderChatPropsInto } = await loadPreviewTestHelpers();
    const host = createComposerContainer();
    const transcript = createTestTranscript();
    const savedBase = {
      id: "two-185-failures-base",
      __openclaw: { id: "two-185-failures-base" },
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "Saved baseline." }],
    };
    const [messages, setMessages] = createSignal<unknown[]>([savedBase]);
    const props = makeIsolatedChatProps({
      sessionKey: "agent:main:two-185-failures",
      selectedSession: undefined,
      transcript,
      messages: [savedBase],
      toolMessages: [],
      queue: [],
      streamSegments: [],
    });
    Object.defineProperties(props, {
      messages: { enumerable: true, configurable: true, get: () => messages() },
    });
    renderChatPropsInto(host, props);
    await waitForElement(host, ".chat-virtual-row");
    const region = expectDefined(
      host.querySelector(".chat-transcript-announcement"),
      "two 185-char failures live region",
    );
    expect(region.textContent).toBe("");

    const runId = "run-two-185-failures";
    const fail1Label = `${"a".repeat(181)}.pdf`;
    const fail2Label = `${"b".repeat(181)}.pdf`;
    const suffix = ": Not sent. File not found. Check the path and try again.";
    const userMsg = {
      id: "two-185-user",
      role: "user",
      content: [{ type: "text", text: "Send both files" }],
      idempotencyKey: `${runId}:user`,
    };
    const commentary1 = {
      id: "two-185-commentary-1",
      __openclaw: { id: "two-185-commentary-1" },
      role: "assistant",
      runId,
      phase: "commentary",
      content: [
        {
          type: "attachment_error",
          attachment: { kind: "document", label: fail1Label, code: "file-not-found" },
        },
      ],
    };
    const commentary2 = {
      id: "two-185-commentary-2",
      __openclaw: { id: "two-185-commentary-2" },
      role: "assistant",
      runId,
      phase: "commentary",
      content: [
        {
          type: "attachment_error",
          attachment: { kind: "document", label: fail2Label, code: "file-not-found" },
        },
      ],
    };
    const finalReply = {
      id: "two-185-final",
      __openclaw: { id: "two-185-final" },
      role: "assistant",
      runId,
      phase: "final_answer",
      stopReason: "stop",
      content: [{ type: "text", text: "Here is the complete summary of the run. ".repeat(15) }],
    };
    setMessages([savedBase, userMsg, commentary1, commentary2, finalReply]);
    flush();
    const expectedCue1 = `${fail1Label}${suffix}`;
    const expectedCue2 = `${fail2Label}${suffix}`;
    expect(region.textContent).toContain(expectedCue1);
    expect(region.textContent).toContain(expectedCue2);
    expect(region.textContent?.length).toBeLessThanOrEqual(500);
    host.remove();
  });

  it("keeps the UTF-16-safe reply excerpt after two complete 185-char attachment failures", async () => {
    const { makeIsolatedChatProps, renderChatPropsInto } = await loadPreviewTestHelpers();
    const host = createComposerContainer();
    const transcript = createTestTranscript();
    const savedBase = {
      id: "two-185-ordinary-base",
      __openclaw: { id: "two-185-ordinary-base" },
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "Saved baseline." }],
    };
    const [messages, setMessages] = createSignal<unknown[]>([savedBase]);
    const props = makeIsolatedChatProps({
      sessionKey: "agent:main:two-185-ordinary",
      selectedSession: undefined,
      transcript,
      messages: [savedBase],
      toolMessages: [],
      queue: [],
      streamSegments: [],
    });
    Object.defineProperties(props, {
      messages: { enumerable: true, configurable: true, get: () => messages() },
    });
    renderChatPropsInto(host, props);
    await waitForElement(host, ".chat-virtual-row");
    const region = expectDefined(
      host.querySelector(".chat-transcript-announcement"),
      "two 185-char ordinary failures live region",
    );
    expect(region.textContent).toBe("");

    const fail1Label = `${"a".repeat(181)}.pdf`;
    const fail2Label = `${"b".repeat(181)}.pdf`;
    const suffix = ": Not sent. File not found. Check the path and try again.";
    const ordinaryReply = {
      id: "two-185-ordinary-reply",
      __openclaw: { id: "two-185-ordinary-reply" },
      role: "assistant",
      stopReason: "stop",
      content: [
        { type: "text", text: "Done. The report is ready." },
        {
          type: "attachment_error",
          attachment: { kind: "document", label: fail1Label, code: "file-not-found" },
        },
        {
          type: "attachment_error",
          attachment: { kind: "document", label: fail2Label, code: "file-not-found" },
        },
      ],
    };
    setMessages([savedBase, ordinaryReply]);
    flush();
    const expectedCue1 = `${fail1Label}${suffix}`;
    const expectedCue2 = `${fail2Label}${suffix}`;
    expect(region.textContent).toBe(`${expectedCue1} ${expectedCue2} Done. The repo`);
    expect(region.textContent?.length).toBe(500);
    host.remove();
  });

  it("announces a fitting complete filename when the overflow count cannot fit after failures", async () => {
    const { makeIsolatedChatProps, renderChatPropsInto } = await loadPreviewTestHelpers();
    const host = createComposerContainer();
    const transcript = createTestTranscript();
    const savedBase = {
      id: "overflow-fallback-base",
      __openclaw: { id: "overflow-fallback-base" },
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "Saved baseline." }],
    };
    const [messages, setMessages] = createSignal<unknown[]>([savedBase]);
    const props = makeIsolatedChatProps({
      sessionKey: "agent:main:overflow-fallback",
      selectedSession: undefined,
      transcript,
      messages: [savedBase],
      toolMessages: [],
      queue: [],
      streamSegments: [],
    });
    Object.defineProperties(props, {
      messages: { enumerable: true, configurable: true, get: () => messages() },
    });
    renderChatPropsInto(host, props);
    await waitForElement(host, ".chat-virtual-row");
    const region = expectDefined(
      host.querySelector(".chat-transcript-announcement"),
      "overflow fallback live region",
    );
    expect(region.textContent).toBe("");

    const fail1Label = `${"a".repeat(181)}.pdf`;
    const fail2Label = `${"b".repeat(181)}.pdf`;
    const suffix = ": Not sent. File not found. Check the path and try again.";
    const reply = {
      id: "overflow-fallback-reply",
      __openclaw: { id: "overflow-fallback-reply" },
      role: "assistant",
      stopReason: "stop",
      content: [
        {
          type: "attachment_error",
          attachment: { kind: "document", label: fail1Label, code: "file-not-found" },
        },
        {
          type: "attachment_error",
          attachment: { kind: "document", label: fail2Label, code: "file-not-found" },
        },
        {
          type: "attachment",
          attachment: {
            kind: "document",
            label: "ok.pdf",
            url: "/api/chat/media/outgoing/agent%3Amain%3Aoverflow-fallback/ok-1/full",
          },
        },
        {
          type: "attachment",
          attachment: {
            kind: "document",
            label: "more.pdf",
            url: "/api/chat/media/outgoing/agent%3Amain%3Aoverflow-fallback/more-1/full",
          },
        },
      ],
    };
    setMessages([savedBase, reply]);
    flush();
    const expectedCue1 = `${fail1Label}${suffix}`;
    const expectedCue2 = `${fail2Label}${suffix}`;
    expect(region.textContent).toBe(`${expectedCue1} ${expectedCue2} ok.pdf`);
    expect(region.textContent?.length).toBeLessThanOrEqual(500);
    host.remove();
  });

  it("uses the 8-unit minimum excerpt when a 32-unit reservation would suppress a fitting filename", async () => {
    const { makeIsolatedChatProps, renderChatPropsInto } = await loadPreviewTestHelpers();
    const host = createComposerContainer();
    const transcript = createTestTranscript();
    const savedBase = {
      id: "eight-unit-excerpt-base",
      __openclaw: { id: "eight-unit-excerpt-base" },
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "Saved baseline." }],
    };
    const [messages, setMessages] = createSignal<unknown[]>([savedBase]);
    const props = makeIsolatedChatProps({
      sessionKey: "agent:main:eight-unit-excerpt",
      selectedSession: undefined,
      transcript,
      messages: [savedBase],
      toolMessages: [],
      queue: [],
      streamSegments: [],
    });
    Object.defineProperties(props, {
      messages: { enumerable: true, configurable: true, get: () => messages() },
    });
    renderChatPropsInto(host, props);
    await waitForElement(host, ".chat-virtual-row");
    const region = expectDefined(
      host.querySelector(".chat-transcript-announcement"),
      "eight-unit excerpt live region",
    );
    expect(region.textContent).toBe("");

    const fail1Label = `${"a".repeat(181)}.pdf`;
    const fail2Label = `${"b".repeat(181)}.pdf`;
    const suffix = ": Not sent. File not found. Check the path and try again.";
    const reply = {
      id: "eight-unit-excerpt-reply",
      __openclaw: { id: "eight-unit-excerpt-reply" },
      role: "assistant",
      stopReason: "stop",
      content: [
        { type: "text", text: "Done now. The report is ready to review." },
        {
          type: "attachment_error",
          attachment: { kind: "document", label: fail1Label, code: "file-not-found" },
        },
        {
          type: "attachment_error",
          attachment: { kind: "document", label: fail2Label, code: "file-not-found" },
        },
        {
          type: "attachment",
          attachment: {
            kind: "document",
            label: "a.pdf",
            url: "/api/chat/media/outgoing/agent%3Amain%3Aeight-unit-excerpt/a-1/full",
          },
        },
      ],
    };
    setMessages([savedBase, reply]);
    flush();
    const expectedCue1 = `${fail1Label}${suffix}`;
    const expectedCue2 = `${fail2Label}${suffix}`;
    expect(region.textContent).toBe(`${expectedCue1} ${expectedCue2} Done now a.pdf`);
    expect(region.textContent?.length).toBe(500);
    host.remove();
  });

  it("retries with the 8-unit minimum excerpt when 32-unit reservation leaves 3 units for a.pdf", async () => {
    const { makeIsolatedChatProps, renderChatPropsInto } = await loadPreviewTestHelpers();
    const host = createComposerContainer();
    const transcript = createTestTranscript();
    const savedBase = {
      id: "three-unit-left-base",
      __openclaw: { id: "three-unit-left-base" },
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "Saved baseline." }],
    };
    const [messages, setMessages] = createSignal<unknown[]>([savedBase]);
    const props = makeIsolatedChatProps({
      sessionKey: "agent:main:three-unit-left",
      selectedSession: undefined,
      transcript,
      messages: [savedBase],
      toolMessages: [],
      queue: [],
      streamSegments: [],
    });
    Object.defineProperties(props, {
      messages: { enumerable: true, configurable: true, get: () => messages() },
    });
    renderChatPropsInto(host, props);
    await waitForElement(host, ".chat-virtual-row");
    const region = expectDefined(
      host.querySelector(".chat-transcript-announcement"),
      "three-unit left live region",
    );
    expect(region.textContent).toBe("");

    const fail1Label = `${"a".repeat(170)}.pdf`;
    const fail2Label = `${"b".repeat(170)}.pdf`;
    const suffix = ": Not sent. File not found. Check the path and try again.";
    const reply = {
      id: "three-unit-left-reply",
      __openclaw: { id: "three-unit-left-reply" },
      role: "assistant",
      stopReason: "stop",
      content: [
        { type: "text", text: "Done now. The report is ready to review." },
        {
          type: "attachment_error",
          attachment: { kind: "document", label: fail1Label, code: "file-not-found" },
        },
        {
          type: "attachment_error",
          attachment: { kind: "document", label: fail2Label, code: "file-not-found" },
        },
        {
          type: "attachment",
          attachment: {
            kind: "document",
            label: "a.pdf",
            url: "/api/chat/media/outgoing/agent%3Amain%3Athree-unit-left/a-1/full",
          },
        },
      ],
    };
    setMessages([savedBase, reply]);
    flush();
    const expectedCue1 = `${fail1Label}${suffix}`;
    const expectedCue2 = `${fail2Label}${suffix}`;
    expect(region.textContent).toContain(expectedCue1);
    expect(region.textContent).toContain(expectedCue2);
    expect(region.textContent).toContain("Done now.");
    expect(region.textContent).toContain("a.pdf");
    expect(region.textContent?.length).toBeLessThanOrEqual(500);
    host.remove();
  });

  it("announces the first commentary-tagged caption on the latest active-run attachment row", async () => {
    const { makeIsolatedChatProps, renderChatPropsInto } = await loadPreviewTestHelpers();
    const host = createComposerContainer();
    const transcript = createTestTranscript();
    const savedBase = {
      id: "active-commentary-base",
      __openclaw: { id: "active-commentary-base" },
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "Saved baseline." }],
    };
    const runId = "run-active-commentary-caption";
    const userMsg = {
      id: "active-commentary-user",
      role: "user",
      content: [{ type: "text", text: "Generate report" }],
      idempotencyKey: `${runId}:user`,
    };
    const [messages, setMessages] = createSignal<unknown[]>([savedBase]);
    const [activeRunId, setActiveRunId] = createSignal<string | null>(null);
    const [runActive, setRunActive] = createSignal(false);
    const props = makeIsolatedChatProps({
      sessionKey: "agent:main:active-commentary-caption",
      selectedSession: undefined,
      transcript,
      messages: [savedBase],
      toolMessages: [],
      queue: [],
      streamSegments: [],
    });
    Object.defineProperties(props, {
      messages: { enumerable: true, configurable: true, get: () => messages() },
      runId: { enumerable: true, configurable: true, get: () => activeRunId() },
      runActive: { enumerable: true, configurable: true, get: () => runActive() },
    });
    renderChatPropsInto(host, props);
    await waitForElement(host, ".chat-virtual-row");
    const region = expectDefined(
      host.querySelector(".chat-transcript-announcement"),
      "active commentary caption live region",
    );
    expect(region.textContent).toBe("");

    // 1) Active run latest row announces report.png between stream segments.
    const reportRow = {
      id: "active-commentary-report",
      __openclaw: { id: "active-commentary-report" },
      role: "assistant",
      runId,
      content: [
        {
          type: "image",
          alt: "report.png",
          url: "/api/chat/media/outgoing/agent%3Amain%3Aactive-commentary-caption/report-1/full",
        },
      ],
    };
    setActiveRunId(runId);
    setRunActive(true);
    setMessages([savedBase, userMsg, reportRow]);
    flush();
    expect(region.textContent).toBe("report.png");

    // 2) Same row updates with a commentary-tagged caption while run is still active.
    setMessages([
      savedBase,
      userMsg,
      {
        ...reportRow,
        content: [
          {
            type: "text",
            text: "Here is the report.",
            textSignature: JSON.stringify({ v: 1, id: "sig-1", phase: "commentary" }),
          },
          ...reportRow.content,
        ],
      },
    ]);
    flush();
    expect(region.textContent).toBe("Here is the report.");
    host.remove();
  });

  const createFilenameBudgetFixture = async (slug: string) => {
    const { makeIsolatedChatProps, renderChatPropsInto } = await loadPreviewTestHelpers();
    const host = createComposerContainer();
    const transcript = createTestTranscript();
    const savedBase = {
      id: `${slug}-base`,
      __openclaw: { id: `${slug}-base` },
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "Saved baseline." }],
    };
    const [messages, setMessages] = createSignal<unknown[]>([savedBase]);
    const props = makeIsolatedChatProps({
      sessionKey: `agent:main:${slug}`,
      selectedSession: undefined,
      transcript,
      messages: [savedBase],
      toolMessages: [],
      queue: [],
      streamSegments: [],
    });
    Object.defineProperties(props, {
      messages: { enumerable: true, configurable: true, get: () => messages() },
    });
    renderChatPropsInto(host, props);
    await waitForElement(host, ".chat-virtual-row");
    const region = expectDefined(
      host.querySelector(".chat-transcript-announcement"),
      `${slug} live region`,
    );
    expect(region.textContent).toBe("");
    const fail1Label = `${"a".repeat(160)}.pdf`;
    const fail2Label = `${"b".repeat(160)}.pdf`;
    const suffix = ": Not sent. File not found. Check the path and try again.";
    const failureBlocks = [
      {
        type: "attachment_error",
        attachment: { kind: "document", label: fail1Label, code: "file-not-found" },
      },
      {
        type: "attachment_error",
        attachment: { kind: "document", label: fail2Label, code: "file-not-found" },
      },
    ];
    const attachmentBlock = (label: string, id: string) => ({
      type: "attachment",
      attachment: {
        kind: "document",
        label,
        url: `/api/chat/media/outgoing/agent%3Amain%3A${slug}/${id}/full`,
      },
    });
    const publishAndAssert = (
      extraMessages: unknown[],
      expectedFilenames: string | readonly string[],
      forbiddenCountCue: string,
      expectedCaption = "Done now.",
    ) => {
      setMessages([savedBase, ...extraMessages]);
      flush();
      expect(region.textContent).toContain(`${fail1Label}${suffix}`);
      expect(region.textContent).toContain(`${fail2Label}${suffix}`);
      expect(region.textContent).toContain(expectedCaption);
      for (const expectedFilename of typeof expectedFilenames === "string"
        ? [expectedFilenames]
        : expectedFilenames) {
        expect(region.textContent).toContain(expectedFilename);
      }
      expect(region.textContent).not.toContain(forbiddenCountCue);
      expect(region.textContent?.length).toBeLessThanOrEqual(500);
      host.remove();
    };
    return { failureBlocks, attachmentBlock, publishAndAssert };
  };

  it("prefers a fitting 30-char filename over +1 attached file when 56 units remain after failures", async () => {
    const { failureBlocks, attachmentBlock, publishAndAssert } = await createFilenameBudgetFixture(
      "prefer-filename-over-count",
    );
    publishAndAssert(
      [
        {
          id: "prefer-filename-over-count-reply",
          __openclaw: { id: "prefer-filename-over-count-reply" },
          role: "assistant",
          stopReason: "stop",
          content: [
            { type: "text", text: "Done now. The report is ready to review." },
            ...failureBlocks,
            attachmentBlock("quarterly-financial-report.pdf", "qfr-1"),
          ],
        },
      ],
      "quarterly-financial-report.pdf",
      "+1 attached file",
    );
  });

  it("names a fitting 31-char delivered file instead of +2 attached files when a second 60-char file is omitted", async () => {
    const { failureBlocks, attachmentBlock, publishAndAssert } = await createFilenameBudgetFixture(
      "prefer-first-name-two-files",
    );
    const longSecondLabel = `${"c".repeat(56)}.pdf`;
    publishAndAssert(
      [
        {
          id: "prefer-first-name-two-files-reply",
          __openclaw: { id: "prefer-first-name-two-files-reply" },
          role: "assistant",
          stopReason: "stop",
          content: [
            { type: "text", text: "Done now. The report is ready to review." },
            ...failureBlocks,
            attachmentBlock("quarterly-financial-reports.pdf", "qfr-1"),
            attachmentBlock(longSecondLabel, "qfr-2"),
          ],
        },
      ],
      "quarterly-financial-reports.pdf",
      "+2 attached files",
    );
  });

  it("reserves space for a fitting 31-char filename on an earlier commentary row beside primary final prose", async () => {
    const { failureBlocks, attachmentBlock, publishAndAssert } =
      await createFilenameBudgetFixture("cross-row-first-name");
    const longSecondLabel = `${"c".repeat(56)}.pdf`;
    publishAndAssert(
      [
        {
          id: "cross-row-first-name-commentary",
          __openclaw: { id: "cross-row-first-name-commentary" },
          role: "assistant",
          phase: "commentary",
          content: [
            attachmentBlock("quarterly-financial-reports.pdf", "qfr-1"),
            attachmentBlock(longSecondLabel, "qfr-2"),
          ],
        },
        {
          id: "cross-row-first-name-final",
          __openclaw: { id: "cross-row-first-name-final" },
          role: "assistant",
          phase: "final_answer",
          stopReason: "stop",
          content: [
            { type: "text", text: "Done now. The report is ready to review." },
            ...failureBlocks,
          ],
        },
      ],
      "quarterly-financial-reports.pdf",
      "+2 attached files",
    );
  });

  it("fits a 31-char filename on a second earlier row before reserving an overflow count for a 60-char file on the first earlier row", async () => {
    const { failureBlocks, attachmentBlock, publishAndAssert } =
      await createFilenameBudgetFixture("multi-row-first-name");
    const longFirstLabel = `${"c".repeat(56)}.pdf`;
    publishAndAssert(
      [
        {
          id: "multi-row-first-name-commentary-1",
          __openclaw: { id: "multi-row-first-name-commentary-1" },
          role: "assistant",
          phase: "commentary",
          content: [attachmentBlock(longFirstLabel, "qfr-1")],
        },
        {
          id: "multi-row-first-name-commentary-2",
          __openclaw: { id: "multi-row-first-name-commentary-2" },
          role: "assistant",
          phase: "commentary",
          content: [attachmentBlock("quarterly-financial-reports.pdf", "qfr-2")],
        },
        {
          id: "multi-row-first-name-final",
          __openclaw: { id: "multi-row-first-name-final" },
          role: "assistant",
          phase: "final_answer",
          stopReason: "stop",
          content: [
            { type: "text", text: "Done now. The report is ready to review." },
            ...failureBlocks,
          ],
        },
      ],
      "quarterly-financial-reports.pdf",
      "+1 attached file",
    );
  });

  it("fits the final reply filename before reserving an earlier commentary row overflow count", async () => {
    const { failureBlocks, attachmentBlock, publishAndAssert } = await createFilenameBudgetFixture(
      "final-name-before-earlier-count",
    );
    const longEarlierLabel = `${"c".repeat(56)}.pdf`;
    publishAndAssert(
      [
        {
          id: "final-name-before-earlier-count-commentary",
          __openclaw: { id: "final-name-before-earlier-count-commentary" },
          role: "assistant",
          phase: "commentary",
          content: [attachmentBlock(longEarlierLabel, "qfr-1")],
        },
        {
          id: "final-name-before-earlier-count-final",
          __openclaw: { id: "final-name-before-earlier-count-final" },
          role: "assistant",
          phase: "final_answer",
          stopReason: "stop",
          content: [
            { type: "text", text: "Done now. The report is ready to review." },
            ...failureBlocks,
            attachmentBlock("quarterly-financial-reports.pdf", "qfr-2"),
          ],
        },
      ],
      "quarterly-financial-reports.pdf",
      "+1 attached file",
    );
  });

  it("emits all three short final filenames planned by the reply-wide budget beside the 32-unit caption", async () => {
    const { failureBlocks, attachmentBlock, publishAndAssert } = await createFilenameBudgetFixture(
      "emit-planned-short-final-names",
    );
    const longLabel = `${"c".repeat(56)}.pdf`;
    publishAndAssert(
      [
        {
          id: "emit-planned-short-final-names-commentary",
          __openclaw: { id: "emit-planned-short-final-names-commentary" },
          role: "assistant",
          phase: "commentary",
          content: [attachmentBlock(longLabel, "c-1")],
        },
        {
          id: "emit-planned-short-final-names-final",
          __openclaw: { id: "emit-planned-short-final-names-final" },
          role: "assistant",
          phase: "final_answer",
          stopReason: "stop",
          content: [
            { type: "text", text: "Done now. The report is ready to review." },
            ...failureBlocks,
            attachmentBlock("a.pdf", "f-1"),
            attachmentBlock("b.pdf", "f-2"),
            attachmentBlock("budget.pdf", "f-3"),
            attachmentBlock(longLabel, "f-4"),
          ],
        },
      ],
      ["a.pdf", "b.pdf", "budget.pdf"],
      "+3 attached files",
      "Done now. The report is ready to",
    );
  });

  it("emits all three short filenames for a standalone reply without reserving +3 attached files first", async () => {
    const { failureBlocks, attachmentBlock, publishAndAssert } = await createFilenameBudgetFixture(
      "standalone-short-final-names",
    );
    const longLabel = `${"c".repeat(56)}.pdf`;
    publishAndAssert(
      [
        {
          id: "standalone-short-final-names-final",
          __openclaw: { id: "standalone-short-final-names-final" },
          role: "assistant",
          stopReason: "stop",
          content: [
            { type: "text", text: "Done now. The report is ready to review." },
            ...failureBlocks,
            attachmentBlock("a.pdf", "s-1"),
            attachmentBlock("b.pdf", "s-2"),
            attachmentBlock("budget.pdf", "s-3"),
            attachmentBlock(longLabel, "s-4"),
          ],
        },
      ],
      ["a.pdf", "b.pdf", "budget.pdf"],
      "+3 attached files",
      "Done now. The report is ready to",
    );
  });

  it("announces a managed Gateway delivery even after 66 newer messages push the provisional row past the tail window", async () => {
    const { makeIsolatedChatProps, renderChatPropsInto } = await loadPreviewTestHelpers();
    const host = createComposerContainer();
    const transcript = createTestTranscript();
    const savedBase = {
      id: "deep-managed-base",
      __openclaw: { id: "deep-managed-base" },
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "Saved baseline." }],
    };
    const [messages, setMessages] = createSignal<unknown[]>([savedBase]);
    const props = makeIsolatedChatProps({
      sessionKey: "agent:main:deep-managed-tail",
      selectedSession: undefined,
      transcript,
      messages: [savedBase],
      toolMessages: [],
      queue: [],
      streamSegments: [],
    });
    Object.defineProperties(props, {
      messages: { enumerable: true, configurable: true, get: () => messages() },
    });
    renderChatPropsInto(host, props);
    await waitForElement(host, ".chat-virtual-row");
    const region = expectDefined(
      host.querySelector(".chat-transcript-announcement"),
      "deep managed delivery live region",
    );
    expect(region.textContent).toBe("");

    const provisionalManaged = {
      id: "deep-managed-row",
      __openclaw: { id: "deep-managed-row" },
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "MEDIA:/managed/outbound/deep-managed.png" }],
    };
    setMessages([savedBase, provisionalManaged]);
    flush();
    expect(region.textContent).toBe("");

    const fillerMessages = Array.from({ length: 66 }, (_, index) => ({
      id: `deep-managed-filler-${index}`,
      __openclaw: { id: `deep-managed-filler-${index}` },
      role: index % 2 === 0 ? "user" : "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: `Follow-up ${index}.` }],
    }));
    setMessages([savedBase, provisionalManaged, ...fillerMessages]);
    flush();
    expect(region.textContent).toBe("Follow-up 65.");

    const deliveredManaged = {
      id: "deep-managed-row",
      __openclaw: { id: "deep-managed-row" },
      role: "assistant",
      stopReason: "stop",
      content: [
        {
          type: "image",
          alt: "deep-managed.png",
          url: "/api/chat/media/outgoing/agent%3Amain%3Adeep-managed-tail/dm-1/full",
        },
      ],
    };
    setMessages([savedBase, deliveredManaged, ...fillerMessages]);
    flush();
    expect(region.textContent).toBe("deep-managed.png");
    host.remove();
  });

  it("retains a pending managed Gateway delivery arrived during Find across 66 newer messages after Find closes", async () => {
    const { makeIsolatedChatProps, renderChatPropsInto } = await loadPreviewTestHelpers();
    const host = createComposerContainer();
    const transcript = createTestTranscript();
    const savedBase = {
      id: "find-deep-managed-base",
      __openclaw: { id: "find-deep-managed-base" },
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "Saved baseline." }],
    };
    const [messages, setMessages] = createSignal<unknown[]>([savedBase]);
    const [announce, setAnnounce] = createSignal(true);
    const props = makeIsolatedChatProps({
      sessionKey: "agent:main:find-deep-managed-tail",
      selectedSession: undefined,
      transcript,
      messages: [savedBase],
      toolMessages: [],
      queue: [],
      streamSegments: [],
    });
    Object.defineProperties(props, {
      messages: { enumerable: true, configurable: true, get: () => messages() },
      announceTranscript: { enumerable: true, configurable: true, get: () => announce() },
    });
    renderChatPropsInto(host, props);
    await waitForElement(host, ".chat-virtual-row");
    const region = expectDefined(
      host.querySelector(".chat-transcript-announcement"),
      "find deep managed delivery live region",
    );
    expect(region.textContent).toBe("");

    // Open Find (mute announcements), then receive a provisional captioned reply with a managed
    // MEDIA directive.
    setAnnounce(false);
    flush();
    const provisionalManaged = {
      id: "find-deep-managed-row",
      __openclaw: { id: "find-deep-managed-row" },
      role: "assistant",
      stopReason: "stop",
      content: [
        { type: "text", text: "Your report.\nMEDIA:/managed/outbound/find-deep-managed.png" },
      ],
    };
    setMessages([savedBase, provisionalManaged]);
    flush();
    expect(region.textContent).toBe("");

    // Close Find; the muted caption stays quiet.
    setAnnounce(true);
    flush();
    expect(region.textContent).toBe("");

    // Append 66 newer messages pushing the provisional row past the 64-message tail window.
    const fillerMessages = Array.from({ length: 66 }, (_, index) => ({
      id: `find-deep-managed-filler-${index}`,
      __openclaw: { id: `find-deep-managed-filler-${index}` },
      role: index % 2 === 0 ? "user" : "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: `Follow-up ${index}.` }],
    }));
    setMessages([savedBase, provisionalManaged, ...fillerMessages]);
    flush();
    expect(region.textContent).toBe("Follow-up 65.");

    // Gateway replaces the provisional row under the same ID with the delivered image.
    const deliveredManaged = {
      id: "find-deep-managed-row",
      __openclaw: { id: "find-deep-managed-row" },
      role: "assistant",
      stopReason: "stop",
      content: [
        { type: "text", text: "Your report." },
        {
          type: "image",
          alt: "find-deep-managed.png",
          url: "/api/chat/media/outgoing/agent%3Amain%3Afind-deep-managed-tail/fdm-1/full",
        },
      ],
    };
    setMessages([savedBase, deliveredManaged, ...fillerMessages]);
    flush();
    expect(region.textContent).toBe("find-deep-managed.png");
    host.remove();
  });

  it("retries an unspoken delivered filename from an earlier primary reply when a separate reply arrives with room", async () => {
    const { makeIsolatedChatProps, renderChatPropsInto } = await loadPreviewTestHelpers();
    const host = createComposerContainer();
    const transcript = createTestTranscript();
    const savedBase = {
      id: "primary-overflow-retry-base",
      __openclaw: { id: "primary-overflow-retry-base" },
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "Saved baseline." }],
    };
    const [messages, setMessages] = createSignal<unknown[]>([savedBase]);
    const props = makeIsolatedChatProps({
      sessionKey: "agent:main:primary-overflow-retry",
      selectedSession: undefined,
      transcript,
      messages: [savedBase],
      toolMessages: [],
      queue: [],
      streamSegments: [],
    });
    Object.defineProperties(props, {
      messages: { enumerable: true, configurable: true, get: () => messages() },
    });
    renderChatPropsInto(host, props);
    await waitForElement(host, ".chat-virtual-row");
    const region = expectDefined(
      host.querySelector(".chat-transcript-announcement"),
      "primary overflow retry live region",
    );
    expect(region.textContent).toBe("");

    const suffix = ": Not sent. File not found. Check the path and try again.";
    const fail500Label = "f".repeat(500 - suffix.length);
    const firstReply = {
      id: "primary-overflow-retry-first",
      __openclaw: { id: "primary-overflow-retry-first" },
      role: "assistant",
      stopReason: "stop",
      content: [
        {
          type: "attachment_error",
          attachment: { kind: "document", label: fail500Label, code: "file-not-found" },
        },
        {
          type: "image",
          alt: "report.png",
          url: "/api/chat/media/outgoing/agent%3Amain%3Aprimary-overflow-retry/r-1/full",
        },
      ],
    };
    setMessages([savedBase, firstReply]);
    flush();
    expect(region.textContent).toBe(`${fail500Label}${suffix}`);

    // A separate newer reply arrives while firstReply stays unchanged: both "Done." and the
    // previously unspoken "report.png" are announced.
    const secondReply = {
      id: "primary-overflow-retry-second",
      __openclaw: { id: "primary-overflow-retry-second" },
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "Done." }],
    };
    setMessages([savedBase, firstReply, secondReply]);
    flush();
    expect(region.textContent).toBe("Done. report.png");
    host.remove();
  });

  it("announces a newly delivered attachment at the start of a 65-message history delta alongside the newest reply", async () => {
    const { makeIsolatedChatProps, renderChatPropsInto } = await loadPreviewTestHelpers();
    const host = createComposerContainer();
    const transcript = createTestTranscript();
    const savedBase = {
      id: "large-delta-attachment-base",
      __openclaw: { id: "large-delta-attachment-base" },
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "Saved baseline." }],
    };
    const [messages, setMessages] = createSignal<unknown[]>([savedBase]);
    const props = makeIsolatedChatProps({
      sessionKey: "agent:main:large-delta-attachment",
      selectedSession: undefined,
      transcript,
      messages: [savedBase],
      toolMessages: [],
      queue: [],
      streamSegments: [],
    });
    Object.defineProperties(props, {
      messages: { enumerable: true, configurable: true, get: () => messages() },
    });
    renderChatPropsInto(host, props);
    await waitForElement(host, ".chat-virtual-row");
    const region = expectDefined(
      host.querySelector(".chat-transcript-announcement"),
      "large delta attachment live region",
    );
    expect(region.textContent).toBe("");

    const deliveredReport = {
      id: "large-delta-report",
      __openclaw: { id: "large-delta-report" },
      role: "assistant",
      stopReason: "stop",
      content: [
        {
          type: "image",
          alt: "report.png",
          url: "/api/chat/media/outgoing/agent%3Amain%3Alarge-delta-attachment/r-1/full",
        },
      ],
    };
    const newerRows = Array.from({ length: 64 }, (_, index) => ({
      id: `large-delta-newer-${index}`,
      __openclaw: { id: `large-delta-newer-${index}` },
      role: index % 2 === 0 ? "user" : "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: `Reply ${index}.` }],
    }));
    setMessages([savedBase, deliveredReport, ...newerRows]);
    flush();
    expect(region.textContent).toBe("Reply 63. report.png");
    host.remove();
  });

  it("retries an unspoken delivered filename for a row using a projected identity when a newer reply arrives", async () => {
    const { makeIsolatedChatProps, renderChatPropsInto } = await loadPreviewTestHelpers();
    const host = createComposerContainer();
    const transcript = createTestTranscript();
    const savedBase = {
      id: "projected-overflow-retry-base",
      __openclaw: { id: "projected-overflow-retry-base" },
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "Saved baseline." }],
    };
    const [messages, setMessages] = createSignal<unknown[]>([savedBase]);
    const props = makeIsolatedChatProps({
      sessionKey: "agent:main:projected-overflow-retry",
      selectedSession: undefined,
      transcript,
      messages: [savedBase],
      toolMessages: [],
      queue: [],
      streamSegments: [],
    });
    Object.defineProperties(props, {
      messages: { enumerable: true, configurable: true, get: () => messages() },
    });
    renderChatPropsInto(host, props);
    await waitForElement(host, ".chat-virtual-row");
    const region = expectDefined(
      host.querySelector(".chat-transcript-announcement"),
      "projected overflow retry live region",
    );
    expect(region.textContent).toBe("");

    const suffix = ": Not sent. File not found. Check the path and try again.";
    const fail500Label = "f".repeat(500 - suffix.length);
    // Row without a unique source ID (shares savedBase's ID, so it receives a :projection: key)
    // carrying a short caption, report.png, and a 500-unit failure.
    const projectedFirstReply = {
      id: "projected-overflow-retry-base",
      __openclaw: { id: "projected-overflow-retry-base" },
      role: "assistant",
      stopReason: "stop",
      content: [
        { type: "text", text: "See report." },
        {
          type: "attachment_error",
          attachment: { kind: "document", label: fail500Label, code: "file-not-found" },
        },
        {
          type: "image",
          alt: "report.png",
          url: "/api/chat/media/outgoing/agent%3Amain%3Aprojected-overflow-retry/r-1/full",
        },
      ],
    };
    setMessages([savedBase, projectedFirstReply]);
    flush();
    expect(region.textContent).toBe(`${fail500Label}${suffix}`);

    // Full chat.history snapshot refresh returning brand-new message objects (not reusing
    // projectedFirstReply's object reference) alongside a newer reply: announces the newer reply,
    // the unspoken filename, AND the unspoken short caption.
    const refreshedSavedBase = {
      id: "projected-overflow-retry-base",
      __openclaw: { id: "projected-overflow-retry-base" },
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "Saved baseline." }],
    };
    const refreshedProjectedFirstReply = {
      id: "projected-overflow-retry-base",
      __openclaw: { id: "projected-overflow-retry-base" },
      role: "assistant",
      stopReason: "stop",
      content: [
        { type: "text", text: "See report." },
        {
          type: "attachment_error",
          attachment: { kind: "document", label: fail500Label, code: "file-not-found" },
        },
        {
          type: "image",
          alt: "report.png",
          url: "/api/chat/media/outgoing/agent%3Amain%3Aprojected-overflow-retry/r-1/full",
        },
      ],
    };
    const secondReply = {
      id: "projected-overflow-retry-second",
      __openclaw: { id: "projected-overflow-retry-second" },
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "Done." }],
    };
    setMessages([refreshedSavedBase, refreshedProjectedFirstReply, secondReply]);
    flush();
    expect(region.textContent).toBe("Done. report.png See report.");
    host.remove();
  });

  it("keeps newly arrived deliveries on a pending projected row quiet during Find while still announcing the pre-existing pending filename after Find closes", async () => {
    const { makeIsolatedChatProps, renderChatPropsInto } = await loadPreviewTestHelpers();
    const host = createComposerContainer();
    const transcript = createTestTranscript();
    const makeBase = () => ({
      id: "projected-find-muted-base",
      __openclaw: { id: "projected-find-muted-base" },
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "Saved baseline." }],
    });
    const suffix = ": Not sent. File not found. Check the path and try again.";
    const fail500Label = "f".repeat(500 - suffix.length);
    const makeProjectedRow = (withSummary: boolean) => ({
      id: "projected-find-muted-base",
      __openclaw: { id: "projected-find-muted-base" },
      role: "assistant",
      stopReason: "stop",
      content: [
        {
          type: "attachment_error",
          attachment: { kind: "document", label: fail500Label, code: "file-not-found" },
        },
        {
          type: "image",
          alt: "report.png",
          url: "/api/chat/media/outgoing/agent%3Amain%3Aprojected-find-muted/r-1/full",
        },
        ...(withSummary
          ? [
              {
                type: "attachment",
                attachment: {
                  kind: "document",
                  label: "summary.pdf",
                  url: "/api/chat/media/outgoing/agent%3Amain%3Aprojected-find-muted/s-1/full",
                },
              },
            ]
          : []),
      ],
    });
    const [messages, setMessages] = createSignal<unknown[]>([makeBase()]);
    const [announce, setAnnounce] = createSignal(true);
    const props = makeIsolatedChatProps({
      sessionKey: "agent:main:projected-find-muted",
      selectedSession: undefined,
      transcript,
      messages: [makeBase()],
      toolMessages: [],
      queue: [],
      streamSegments: [],
    });
    Object.defineProperties(props, {
      messages: { enumerable: true, configurable: true, get: () => messages() },
      announceTranscript: { enumerable: true, configurable: true, get: () => announce() },
    });
    renderChatPropsInto(host, props);
    await waitForElement(host, ".chat-virtual-row");
    const region = expectDefined(
      host.querySelector(".chat-transcript-announcement"),
      "projected find muted live region",
    );
    expect(region.textContent).toBe("");

    // 1) Repeated-ID row emits its 500-unit failure while report.png waits for space.
    setMessages([makeBase(), makeProjectedRow(false)]);
    flush();
    expect(region.textContent).toBe(`${fail500Label}${suffix}`);

    // 2) Open Find, refresh history with a newer reply AND add summary.pdf to the displaced row.
    setAnnounce(false);
    flush();
    const newerReply = {
      id: "projected-find-muted-newer",
      __openclaw: { id: "projected-find-muted-newer" },
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "Done." }],
    };
    const refreshedMessages = [makeBase(), makeProjectedRow(true), newerReply];
    setMessages(refreshedMessages);
    flush();
    expect(region.textContent).toBe("");

    // 3) Close Find -> only report.png (which was already pending before Find opened) announces;
    // summary.pdf and Done. (arrived during Find) stay quiet.
    setAnnounce(true);
    flush();
    expect(region.textContent).toBe("report.png");
    host.remove();
  });

  it("announces a delivered file added in place or via full snapshot to an older saved reply beyond 64 newer rows", async () => {
    const { makeIsolatedChatProps, renderChatPropsInto } = await loadPreviewTestHelpers();
    const host = createComposerContainer();
    const transcript = createTestTranscript();
    const makeSavedOlder = (withSummary: boolean) => ({
      id: "older-saved-inplace-0",
      __openclaw: { id: "older-saved-inplace-0" },
      role: "assistant",
      stopReason: "stop",
      content: [
        { type: "text", text: "Earlier saved reply." },
        ...(withSummary
          ? [
              {
                type: "attachment",
                attachment: {
                  kind: "document",
                  label: "summary.pdf",
                  url: "/api/chat/media/outgoing/agent%3Amain%3Aolder-saved-inplace/s-1/full",
                },
              },
            ]
          : []),
      ],
    });
    const makeNewerRows = () =>
      Array.from({ length: 65 }, (_, index) => ({
        id: `older-saved-inplace-newer-${index}`,
        __openclaw: { id: `older-saved-inplace-newer-${index}` },
        role: index % 2 === 0 ? "user" : "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: `Saved follow-up ${index}.` }],
      }));

    const initialOlder = makeSavedOlder(false);
    const initialNewer = makeNewerRows();
    const [messages, setMessages] = createSignal<unknown[]>([initialOlder, ...initialNewer]);
    const props = makeIsolatedChatProps({
      sessionKey: "agent:main:older-saved-inplace",
      selectedSession: undefined,
      transcript,
      messages: [initialOlder, ...initialNewer],
      toolMessages: [],
      queue: [],
      streamSegments: [],
    });
    Object.defineProperties(props, {
      messages: { enumerable: true, configurable: true, get: () => messages() },
    });
    renderChatPropsInto(host, props);
    await waitForElement(host, ".chat-virtual-row");
    const region = expectDefined(
      host.querySelector(".chat-transcript-announcement"),
      "older saved in-place delivery live region",
    );
    expect(region.textContent).toBe("");

    // 1) In-place replacement at index 0 adds summary.pdf under the existing ID.
    const updatedOlder = makeSavedOlder(true);
    setMessages([updatedOlder, ...initialNewer]);
    flush();
    expect(region.textContent).toBe("summary.pdf");

    // 2) Full chat.history snapshot refresh with fresh objects adds appendix.pdf to row 0 while
    // leaving all 65 newer rows unchanged -> only appendix.pdf announces (no replay).
    const snapshotOlder = {
      ...makeSavedOlder(true),
      content: [
        ...makeSavedOlder(true).content,
        {
          type: "attachment",
          attachment: {
            kind: "document",
            label: "appendix.pdf",
            url: "/api/chat/media/outgoing/agent%3Amain%3Aolder-saved-inplace/a-1/full",
          },
        },
      ],
    };
    setMessages([snapshotOlder, ...makeNewerRows()]);
    flush();
    expect(region.textContent).toBe("appendix.pdf");
    host.remove();
  });

  it("announces a workspace preview added to an older saved reply beyond 64 newer rows once its metadata resolves", async () => {
    const {
      makeIsolatedChatProps,
      renderChatPropsInto,
      loadAssistantAttachmentAvailability,
      resolveAssistantAttachmentAvailability,
    } = await loadPreviewTestHelpers();
    const host = createComposerContainer();
    const transcript = createTestTranscript();
    const previewPath = "/workspace/older-saved-preview/project.png";
    let resolvePreviewFetch: ((response: Response) => void) | undefined;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolvePreviewFetch = resolve;
        }),
    );
    try {
      const initialOlder = {
        id: "older-saved-preview-0",
        __openclaw: { id: "older-saved-preview-0" },
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "Earlier saved reply." }],
      };
      const newerRows = Array.from({ length: 65 }, (_, index) => ({
        id: `older-saved-preview-newer-${index}`,
        __openclaw: { id: `older-saved-preview-newer-${index}` },
        role: index % 2 === 0 ? "user" : "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: `Saved follow-up ${index}.` }],
      }));
      const [messages, setMessages] = createSignal<unknown[]>([initialOlder, ...newerRows]);
      const props = makeIsolatedChatProps({
        sessionKey: "agent:main:older-saved-preview",
        selectedSession: undefined,
        transcript,
        messages: [initialOlder, ...newerRows],
        toolMessages: [],
        queue: [],
        streamSegments: [],
      });
      Object.defineProperties(props, {
        messages: { enumerable: true, configurable: true, get: () => messages() },
      });
      renderChatPropsInto(host, props);
      await waitForElement(host, ".chat-virtual-row");
      const region = expectDefined(
        host.querySelector(".chat-transcript-announcement"),
        "older saved workspace preview live region",
      );
      expect(region.textContent).toBe("");

      // Replace older row 0 in place to introduce a pending workspace preview while meta=1 is held.
      const previewOpts = {
        sessionKey: "agent:main:older-saved-preview",
        agentId: "main",
        messageId: "older-saved-preview-0",
      };
      const updatedOlder = {
        ...initialOlder,
        content: [{ type: "text", text: `Earlier saved reply.\nMEDIA:${previewPath}` }],
      };
      setMessages([updatedOlder, ...newerRows]);
      resolveAssistantAttachmentAvailability(previewPath, previewOpts);
      flush();
      expect(region.textContent).toBe("");

      // Resolve metadata -> targeted settlement announces project.png without replaying prose.
      resolvePreviewFetch?.(
        new Response(JSON.stringify({ available: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      await loadAssistantAttachmentAvailability(previewPath, previewOpts);
      flush();
      expect(region.textContent).toBe("project.png");
      host.remove();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("keeps an unresolved saved workspace preview beyond 64 rows quiet after Find adds another pending preview", async () => {
    const {
      makeIsolatedChatProps,
      renderChatPropsInto,
      loadAssistantAttachmentAvailability,
      resolveAssistantAttachmentAvailability,
    } = await loadPreviewTestHelpers();
    const host = createComposerContainer();
    const transcript = createTestTranscript();
    const savedPreviewPath = "/workspace/older-restored-find/project.png";
    const addedPreviewPath = "/workspace/older-restored-find/added.png";
    const resolvers = new Map<string, (response: Response) => void>();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      return new Promise<Response>((resolve) => {
        if (url.includes("project.png")) {
          resolvers.set("project.png", resolve);
        } else if (url.includes("added.png")) {
          resolvers.set("added.png", resolve);
        } else {
          resolve(new Response(JSON.stringify({ available: false }), { status: 404 }));
        }
      });
    });
    try {
      const initialOlder = {
        id: "older-restored-find-0",
        __openclaw: { id: "older-restored-find-0" },
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: `MEDIA:${savedPreviewPath}` }],
      };
      const newerRows = Array.from({ length: 65 }, (_, index) => ({
        id: `older-restored-find-newer-${index}`,
        __openclaw: { id: `older-restored-find-newer-${index}` },
        role: index % 2 === 0 ? "user" : "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: `Saved follow-up ${index}.` }],
      }));
      const [messages, setMessages] = createSignal<unknown[]>([initialOlder, ...newerRows]);
      const [announce, setAnnounce] = createSignal(true);
      const props = makeIsolatedChatProps({
        sessionKey: "agent:main:older-restored-find",
        selectedSession: undefined,
        transcript,
        messages: [initialOlder, ...newerRows],
        toolMessages: [],
        queue: [],
        streamSegments: [],
      });
      Object.defineProperties(props, {
        messages: { enumerable: true, configurable: true, get: () => messages() },
        announceTranscript: { enumerable: true, configurable: true, get: () => announce() },
      });
      renderChatPropsInto(host, props);
      await waitForElement(host, ".chat-virtual-row");
      const region = expectDefined(
        host.querySelector(".chat-transcript-announcement"),
        "older restored find preview live region",
      );
      expect(region.textContent).toBe("");

      const previewOpts = {
        sessionKey: "agent:main:older-restored-find",
        agentId: "main",
        messageId: "older-restored-find-0",
      };
      resolveAssistantAttachmentAvailability(savedPreviewPath, previewOpts);

      // While Find is open, add another pending preview to the older attachment-only saved row.
      setAnnounce(false);
      flush();
      const updatedOlder = {
        ...initialOlder,
        content: [{ type: "text", text: `MEDIA:${savedPreviewPath}\nMEDIA:${addedPreviewPath}` }],
      };
      setMessages([updatedOlder, ...newerRows]);
      resolveAssistantAttachmentAvailability(addedPreviewPath, previewOpts);
      flush();

      // Close Find and resolve the restored project.png preview -> must stay quiet!
      setAnnounce(true);
      flush();
      resolvers.get("project.png")?.(
        new Response(JSON.stringify({ available: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      await loadAssistantAttachmentAvailability(savedPreviewPath, previewOpts);
      flush();
      expect(region.textContent).toBe("");
      host.remove();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it.each(["First repeated reply.", "First repeated reply, revised."])(
    "announces only the new file on an older repeated-ID row with caption %s",
    async (caption) => {
      const { makeIsolatedChatProps, renderChatPropsInto } = await loadPreviewTestHelpers();
      const host = createComposerContainer();
      const transcript = createTestTranscript();
      const savedBase = {
        id: "repeated-id-late-delivery",
        __openclaw: { id: "repeated-id-late-delivery" },
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "Saved baseline." }],
      };
      const [messages, setMessages] = createSignal<unknown[]>([savedBase]);
      const props = makeIsolatedChatProps({
        sessionKey: "agent:main:repeated-id-late-delivery",
        selectedSession: undefined,
        transcript,
        messages: [savedBase],
        toolMessages: [],
        queue: [],
        streamSegments: [],
      });
      Object.defineProperties(props, {
        messages: { enumerable: true, configurable: true, get: () => messages() },
      });
      renderChatPropsInto(host, props);
      await waitForElement(host, ".chat-virtual-row");
      const region = expectDefined(
        host.querySelector(".chat-transcript-announcement"),
        "repeated-id late delivery live region",
      );
      expect(region.textContent).toBe("");

      // 1) Repeated-ID older row announces its caption with no pending cues.
      const olderRepeated = {
        id: "repeated-id-late-delivery",
        __openclaw: { id: "repeated-id-late-delivery" },
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "First repeated reply." }],
      };
      setMessages([savedBase, olderRepeated]);
      flush();
      expect(region.textContent).toBe("First repeated reply.");

      // 2) Append a newer reply.
      const newerReply = {
        id: "repeated-id-late-delivery-newer",
        __openclaw: { id: "repeated-id-late-delivery-newer" },
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "Second reply." }],
      };
      setMessages([savedBase, olderRepeated, newerReply]);
      flush();
      expect(region.textContent).toBe("Second reply.");

      // 3) Deliver summary.pdf in place on the older repeated-ID row -> announces summary.pdf.
      const olderRepeatedWithPdf = {
        ...olderRepeated,
        content: [
          { type: "text", text: caption },
          {
            type: "attachment",
            attachment: {
              kind: "document",
              label: "summary.pdf",
              url: "/api/chat/media/outgoing/agent%3Amain%3Arepeated-id-late-delivery/s-1/full",
            },
          },
        ],
      };
      setMessages([savedBase, olderRepeatedWithPdf, newerReply]);
      flush();
      expect(region.textContent).toBe("summary.pdf");
      setMessages([
        savedBase,
        { ...olderRepeatedWithPdf },
        { ...newerReply, content: [{ type: "text", text: "Another edit." }] },
      ]);
      flush();
      expect(region.textContent).not.toContain("First repeated reply");
      host.remove();
    },
  );

  it("announces a late delivery on a repeated-ID provisional row when replacing its MEDIA directive changes its text digest", async () => {
    const { makeIsolatedChatProps, renderChatPropsInto } = await loadPreviewTestHelpers();
    const host = createComposerContainer();
    const transcript = createTestTranscript();
    const savedBase = {
      id: "repeated-id-directive-delivery",
      __openclaw: { id: "repeated-id-directive-delivery" },
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "Saved baseline." }],
    };
    const [messages, setMessages] = createSignal<unknown[]>([savedBase]);
    const props = makeIsolatedChatProps({
      sessionKey: "agent:main:repeated-id-directive-delivery",
      selectedSession: undefined,
      transcript,
      messages: [savedBase],
      toolMessages: [],
      queue: [],
      streamSegments: [],
    });
    Object.defineProperties(props, {
      messages: { enumerable: true, configurable: true, get: () => messages() },
    });
    renderChatPropsInto(host, props);
    await waitForElement(host, ".chat-virtual-row");
    const region = expectDefined(
      host.querySelector(".chat-transcript-announcement"),
      "repeated-id directive delivery live region",
    );
    expect(region.textContent).toBe("");

    // 1) Provisional repeated-ID row announces its caption while MEDIA directive awaits delivery.
    const provisionalRepeated = {
      id: "repeated-id-directive-delivery",
      __openclaw: { id: "repeated-id-directive-delivery" },
      role: "assistant",
      stopReason: "stop",
      content: [
        { type: "text", text: "First repeated reply.\nMEDIA:/managed/outbound/summary.pdf" },
      ],
    };
    setMessages([savedBase, provisionalRepeated]);
    flush();
    expect(region.textContent).toBe("First repeated reply.");

    // 2) Append a newer reply that stays primary.
    const newerReply = {
      id: "repeated-id-directive-delivery-newer",
      __openclaw: { id: "repeated-id-directive-delivery-newer" },
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "Second reply." }],
    };
    setMessages([savedBase, provisionalRepeated, newerReply]);
    flush();
    expect(region.textContent).toBe("Second reply.");

    // 3) Delivery replaces the MEDIA directive with the card and revises the caption, changing the
    // raw text digest -> announces summary.pdf once and leaves the edited caption quiet while
    // keeping savedBase (which shares the same ID) separate.
    const deliveredRepeated = {
      id: "repeated-id-directive-delivery",
      __openclaw: { id: "repeated-id-directive-delivery" },
      role: "assistant",
      stopReason: "stop",
      content: [
        { type: "text", text: "First repeated reply, revised." },
        {
          type: "attachment",
          attachment: {
            kind: "document",
            label: "summary.pdf",
            url: "/api/chat/media/outgoing/agent%3Amain%3Arepeated-id-directive-delivery/s-1/full",
          },
        },
      ],
    };
    setMessages([savedBase, deliveredRepeated, newerReply]);
    flush();
    expect(region.textContent).toBe("summary.pdf");
    host.remove();
  });

  it("announces the first caption added to an earlier attachment-only row pushed beyond 64 newer messages", async () => {
    const { makeIsolatedChatProps, renderChatPropsInto } = await loadPreviewTestHelpers();
    const host = createComposerContainer();
    const transcript = createTestTranscript();
    const savedBase = {
      id: "deep-first-caption-base",
      __openclaw: { id: "deep-first-caption-base" },
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "Saved baseline." }],
    };
    const [messages, setMessages] = createSignal<unknown[]>([savedBase]);
    const props = makeIsolatedChatProps({
      sessionKey: "agent:main:deep-first-caption",
      selectedSession: undefined,
      transcript,
      messages: [savedBase],
      toolMessages: [],
      queue: [],
      streamSegments: [],
    });
    Object.defineProperties(props, {
      messages: { enumerable: true, configurable: true, get: () => messages() },
    });
    renderChatPropsInto(host, props);
    await waitForElement(host, ".chat-virtual-row");
    const region = expectDefined(
      host.querySelector(".chat-transcript-announcement"),
      "deep first caption live region",
    );
    expect(region.textContent).toBe("");

    const attachmentOnlyRow = {
      id: "deep-first-caption-row",
      __openclaw: { id: "deep-first-caption-row" },
      role: "assistant",
      stopReason: "stop",
      content: [
        {
          type: "image",
          alt: "report.png",
          url: "/api/chat/media/outgoing/agent%3Amain%3Adeep-first-caption/r-1/full",
        },
      ],
    };
    setMessages([savedBase, attachmentOnlyRow]);
    flush();
    expect(region.textContent).toBe("report.png");

    // Push attachmentOnlyRow beyond 64 newer messages while a newer reply stays primary.
    const newerRows = Array.from({ length: 66 }, (_, index) => ({
      id: `deep-first-caption-newer-${index}`,
      __openclaw: { id: `deep-first-caption-newer-${index}` },
      role: index % 2 === 0 ? "user" : "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: `Follow-up ${index}.` }],
    }));
    setMessages([savedBase, attachmentOnlyRow, ...newerRows]);
    flush();
    expect(region.textContent).toBe("Follow-up 65.");

    // Add first caption "Here is the report." under the original ID beyond the 64-message tail.
    const captionedRow = {
      ...attachmentOnlyRow,
      content: [{ type: "text", text: "Here is the report." }, ...attachmentOnlyRow.content],
    };
    setMessages([savedBase, captionedRow, ...newerRows]);
    flush();
    expect(region.textContent).toBe("Here is the report.");
    host.remove();
  });

  it("announces the first caption on an earlier repeated-ID attachment-only row pushed beyond 64 newer messages while keeping the other repeated-ID entry separate", async () => {
    const { makeIsolatedChatProps, renderChatPropsInto } = await loadPreviewTestHelpers();
    const host = createComposerContainer();
    const transcript = createTestTranscript();
    const savedBase = {
      id: "repeated-id-deep-caption-base",
      __openclaw: { id: "repeated-id-deep-caption-base" },
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "Saved baseline." }],
    };
    const [messages, setMessages] = createSignal<unknown[]>([savedBase]);
    const props = makeIsolatedChatProps({
      sessionKey: "agent:main:repeated-id-deep-caption",
      selectedSession: undefined,
      transcript,
      messages: [savedBase],
      toolMessages: [],
      queue: [],
      streamSegments: [],
    });
    Object.defineProperties(props, {
      messages: { enumerable: true, configurable: true, get: () => messages() },
    });
    renderChatPropsInto(host, props);
    await waitForElement(host, ".chat-virtual-row");
    const region = expectDefined(
      host.querySelector(".chat-transcript-announcement"),
      "repeated-id deep caption live region",
    );
    expect(region.textContent).toBe("");

    // Two distinct replies share the same ID: an earlier attachment-only reply and a separate reply.
    const firstRepeatedAttachment = {
      id: "shared-deep-caption-id",
      __openclaw: { id: "shared-deep-caption-id" },
      role: "assistant",
      stopReason: "stop",
      content: [
        {
          type: "image",
          alt: "report.png",
          url: "/api/chat/media/outgoing/agent%3Amain%3Arepeated-id-deep-caption/r-1/full",
        },
      ],
    };
    const secondRepeatedReply = {
      id: "shared-deep-caption-id",
      __openclaw: { id: "shared-deep-caption-id" },
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "Separate repeated reply." }],
    };
    setMessages([savedBase, firstRepeatedAttachment]);
    flush();
    expect(region.textContent).toBe("report.png");

    setMessages([savedBase, firstRepeatedAttachment, secondRepeatedReply]);
    flush();
    expect(region.textContent).toBe("Separate repeated reply.");

    // Push firstRepeatedAttachment beyond 64 newer messages while a newer reply stays primary.
    const newerRows = Array.from({ length: 66 }, (_, index) => ({
      id: `repeated-id-deep-newer-${index}`,
      __openclaw: { id: `repeated-id-deep-newer-${index}` },
      role: index % 2 === 0 ? "user" : "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: `Follow-up ${index}.` }],
    }));
    setMessages([savedBase, firstRepeatedAttachment, secondRepeatedReply, ...newerRows]);
    flush();
    expect(region.textContent).toBe("Follow-up 65.");

    // Add first caption "Here is the report." to the earlier repeated-ID attachment-only row ->
    // announces "Here is the report." without replaying report.png or "Separate repeated reply.".
    const captionedRepeated = {
      ...firstRepeatedAttachment,
      content: [{ type: "text", text: "Here is the report." }, ...firstRepeatedAttachment.content],
    };
    setMessages([savedBase, captionedRepeated, secondRepeatedReply, ...newerRows]);
    flush();
    expect(region.textContent).toBe("Here is the report.");

    // Updating the other distinct repeated-ID entry remains completely separate.
    const updatedSecondRepeated = {
      ...secondRepeatedReply,
      content: [
        ...secondRepeatedReply.content,
        {
          type: "attachment",
          attachment: {
            kind: "document",
            label: "notes.pdf",
            url: "/api/chat/media/outgoing/agent%3Amain%3Arepeated-id-deep-caption/n-1/full",
          },
        },
      ],
    };
    setMessages([savedBase, captionedRepeated, updatedSecondRepeated, ...newerRows]);
    flush();
    expect(region.textContent).toBe("notes.pdf");
    host.remove();
  });

  it("reconciles an earlier pending workspace preview settlement when the earlier reply has no Gateway message ID", async () => {
    const { makeIsolatedChatProps, renderChatPropsInto } = await loadPreviewTestHelpers();
    const { loadAssistantAttachmentAvailability, resolveAssistantAttachmentAvailability } =
      await import("./components/chat-message-attachment-availability.ts");
    let resolvePreviewFetch: ((response: Response) => void) | undefined;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolvePreviewFetch = resolve;
        }),
    );
    const host = createComposerContainer();
    try {
      const transcript = createTestTranscript();
      const savedBase = {
        id: "untargeted-settlement-base",
        __openclaw: { id: "untargeted-settlement-base" },
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "Saved baseline." }],
      };
      const [messages, setMessages] = createSignal<unknown[]>([savedBase]);
      const props = makeIsolatedChatProps({
        sessionKey: "agent:main:untargeted-settlement",
        selectedSession: undefined,
        transcript,
        messages: [savedBase],
        toolMessages: [],
        queue: [],
        streamSegments: [],
      });
      Object.defineProperties(props, {
        messages: { enumerable: true, configurable: true, get: () => messages() },
      });
      renderChatPropsInto(host, props);
      await waitForElement(host, ".chat-virtual-row");
      const region = expectDefined(
        host.querySelector(".chat-transcript-announcement"),
        "untargeted settlement live region",
      );
      expect(region.textContent).toBe("");

      // Live reply WITHOUT a Gateway message ID renders a pending workspace preview project.png.
      const workspaceProjectImage = "/workspace/.openclaw/tmp/proof/untargeted-project.png";
      const earlierWithoutId = {
        role: "assistant",
        provider: "openclaw",
        model: "gateway-injected",
        stopReason: "stop",
        content: [{ type: "text", text: `MEDIA:${workspaceProjectImage}` }],
      };
      const newerReply = {
        id: "untargeted-settlement-newer",
        __openclaw: { id: "untargeted-settlement-newer" },
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "Newer primary reply." }],
      };
      setMessages([savedBase, earlierWithoutId]);
      const previewOpts = {
        sessionKey: "agent:main:untargeted-settlement",
        agentId: "main",
      };
      resolveAssistantAttachmentAvailability(workspaceProjectImage, previewOpts);
      flush();
      expect(region.textContent).toBe("");

      // Newer reply becomes primary while untargeted-project.png is still loading.
      setMessages([savedBase, earlierWithoutId, newerReply]);
      flush();
      expect(region.textContent).toBe("Newer primary reply.");

      // Metadata settles without a messageId -> pending-row reconciliation announces untargeted-project.png.
      resolvePreviewFetch?.(
        new Response(JSON.stringify({ available: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      await loadAssistantAttachmentAvailability(workspaceProjectImage, previewOpts);
      flush();
      expect(region.textContent).toBe("untargeted-project.png");
    } finally {
      fetchSpy.mockRestore();
      host.remove();
    }
  });
});

describe("chat composer workbench", () => {
  it("opens inline Markdown images", () => {
    const onOpenImage = vi.fn();
    const src = "data:image/png;base64,cG5n";
    const container = renderChatView({ onOpenImage });
    const trigger = document.createElement("button");
    trigger.className = "markdown-inline-image-button";
    const inlineImage = document.createElement("img");
    inlineImage.className = "markdown-inline-image";
    inlineImage.src = src;
    inlineImage.alt = "Markdown preview";
    trigger.append(inlineImage);
    container.querySelector(".chat")?.append(trigger);

    trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(onOpenImage).toHaveBeenCalledWith({ src, title: "Markdown preview" });

    const fallbackContainer = renderChatView();
    const fallbackTrigger = trigger.cloneNode(true) as HTMLButtonElement;
    fallbackContainer.querySelector(".chat")?.append(fallbackTrigger);
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
    fallbackTrigger.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(openSpy).toHaveBeenCalledWith(src, "_blank", "noopener,noreferrer");
    openSpy.mockRestore();
  });
});

afterEach(() => {
  releaseChatAttachmentPayloads([...registeredAttachmentPayloads.values()]);
  registeredAttachmentPayloads.clear();
  vi.useRealTimers();
  resetChatViewState();
  replaceSlashCommands(buildFallbackSlashCommands());
  resetTranscriptTestDom();
});

describe("chat loading skeleton", () => {
  function createPendingSend(overrides: Partial<ChatQueueItem> = {}): ChatQueueItem {
    return {
      id: "send-main",
      text: "hello",
      createdAt: 1,
      sendRunId: "run-main",
      sendState: "sending",
      sessionKey: "main",
      ...overrides,
    };
  }

  function createContextUsageSessions(): SessionsListResult {
    return sessionListResult(
      0,
      [
        {
          key: "main",
          kind: "direct",
          updatedAt: 1,
          totalTokens: 46_000,
          totalTokensFresh: true,
        },
      ],
      {
        modelProvider: "openai",
        model: "gpt-5.5",
        contextTokens: 200_000,
      },
    );
  }

  it("retires only the exact saved Talk entries, retaining unsaved speech and repeated words", async () => {
    const container = renderChatView({
      realtimeTalkActive: true,
      messages: [{ role: "user", content: "Repeated words", __openclaw: { id: "voice:call:1" } }],
      readRealtimeTalkConversation: () => [
        {
          id: "u1",
          role: "user",
          text: "Repeated words",
          isStreaming: false,
          transcriptId: "voice:call:1",
        },
        {
          id: "u2",
          role: "user",
          text: "Repeated words",
          isStreaming: false,
          transcriptId: "voice:call:2",
        },
        { id: "a1", role: "assistant", text: "Still speaking", isStreaming: true },
      ],
    });
    await waitForElement(container, ".agent-chat__voice-turn");
    const turns = [...container.querySelectorAll(".agent-chat__voice-turn")];
    expect(turns).toHaveLength(2);
    expect(turns.map((turn) => turn.textContent?.replace(/\s+/g, " ").trim())).toEqual([
      "You Repeated words",
      "Val Still speaking",
    ]);
  });

  it("releases the embedded status when later work steals ownership from an unchanged reply", async () => {
    function textGroup(role: "assistant" | "tool", id: string, content: string, timestamp: number) {
      return {
        kind: "group",
        key: `group:${role}:${id}`,
        role,
        visibleContent: "text",
        messages: [{ key: `message:${role}:${id}`, message: { role, content, timestamp } }],
        timestamp,
        isStreaming: false,
      };
    }
    const replyGroup = textGroup("assistant", "reply", "Interim answer", 1);
    const readingIndicator = { kind: "reading-indicator", key: "reading:test", startedAt: 1 };
    const toolGroup = textGroup("tool", "later", "Later tool result", 2);
    const props = {
      canAbort: true,
      messages: [{ role: "assistant", content: "Interim answer", timestamp: 1 }],
      stream: null,
    };
    const container = createComposerContainer();

    const buildItems = vi.spyOn(chatThread, "buildCachedChatItems");
    buildItems.mockReturnValue([replyGroup, readingIndicator] as ReturnType<
      typeof chatThread.buildCachedChatItems
    >);
    renderChatInto(container, props);
    await flushDeferredRowPrune();
    const bubble = requireElement(
      container,
      '[data-message-id="message:assistant:reply"]',
      "retained assistant reply",
    );
    const reply = expectDefined(bubble.closest(".chat-group"), "assistant group");
    expect(reply.querySelector(".chat-working-indicator--continuation")).not.toBeNull();

    buildItems.mockReturnValue([replyGroup, toolGroup, readingIndicator] as ReturnType<
      typeof chatThread.buildCachedChatItems
    >);
    renderChatInto(container, props);

    expect(container.querySelector('[data-message-id="message:assistant:reply"]')).toBe(bubble);
    expect(reply.querySelector(".chat-working-indicator")).toBeNull();
    expect(container.querySelectorAll(".chat-working-indicator")).toHaveLength(1);
  });

  it("shows prompt-bar progress beside context usage while the current session send is awaiting acknowledgement", async () => {
    const container = renderChatView({
      sending: true,
      composerControls: createComposerControlsFixture(),
      queue: [createPendingSend()],
      selectedSession: createContextUsageSessions().sessions[0],
    });

    const context = container.querySelector(".context-ring");
    const contextUsage = context?.closest(".context-usage");
    expect(container.querySelector(".agent-chat__run-status-announcement")?.textContent).toContain(
      "Sending message",
    );
    await waitForSolid(() =>
      expect(container.querySelector(".chat-reading-indicator")).not.toBeNull(),
    );
    expect(contextUsage?.closest(".agent-chat__composer-context")).not.toBeNull();
  });

  it("keeps subscription usage and its navigation scoped to the configured base path", async () => {
    const controls = createComposerControlsFixture();
    controls.model.accountSelection = {
      kind: "shared",
      label: "Selected account",
      authProfileId: "openai",
    };
    const container = renderChatView({
      composerControls: controls,
      providerUsage: {
        basePath: "/rosita",
        modelAuthStatusResult: {
          ts: Date.now(),
          providers: [
            {
              provider: "openai",
              displayName: "OpenAI",
              status: "ok",
              profiles: [{ profileId: "openai", type: "oauth", status: "ok" }],
              usage: {
                providerId: "openai",
                authProfileId: "openai",
                windows: [{ label: "Week", usedPercent: 72 }],
              },
            },
          ],
        },
      },
      messages: [
        {
          role: "assistant",
          provider: "openai",
          responseModel: "gpt-5.5",
          content: "Completed response",
          cost: { input: 0.001, output: 0.002 },
        },
      ],
      selectedSession: {
        ...expectDefined(createContextUsageSessions().sessions[0], "session"),
        modelProvider: "openai",
      },
    });

    container.querySelector<HTMLElement>(".context-usage summary")!.click();
    await vi.dynamicImportSettled();
    expect(container.querySelector("[data-chat-usage-account='true']")?.textContent).toBe("OpenAI");
    expect(container.querySelectorAll(".context-usage__limit")).toHaveLength(1);
    const usageLink = container.querySelector<HTMLAnchorElement>(
      ".context-usage__popover [data-chat-provider-usage='true']",
    );
    expect(usageLink?.getAttribute("href")).toBe("/rosita/usage");
    expect(usageLink?.getAttribute("aria-label")).toBe("Open usage dashboard");
    const limitRow = await waitForElement(container, '.context-usage__limit[role="progressbar"]');
    expect(limitRow.getAttribute("aria-label")).toBe("Weekly");
    expect(limitRow.getAttribute("aria-valuenow")).toBe("72");
  });

  it.each([
    [
      "shows active send progress over the previous run's terminal status",
      {
        runStatus: {
          phase: "done" as const,
          runId: "run-previous",
          sessionKey: "main",
          occurredAt: 1_000,
        },
        queue: [createPendingSend({ createdAt: 999, sendState: "sending" })],
      },
      "Sending message",
      false,
      true,
    ],
  ])("%s", async (_name, props, announcement, exact, spark) => {
    const container = renderChatView(props);
    const announcementElement = container.querySelector(".agent-chat__run-status-announcement");
    expect(announcementElement).not.toBeNull();
    const actual = announcementElement?.textContent?.trim() ?? "";
    if (exact) {
      expect(actual).toBe(announcement);
    } else {
      expect(actual).toContain(announcement);
    }
    await waitForSolid(() =>
      expect(container.querySelector(".chat-reading-indicator") !== null).toBe(spark),
    );
  });

  it("lets terminal run status win over stale abortable session UI", () => {
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(1_000);
    try {
      const container = renderChatView({
        canAbort: true,
        runStatus: {
          phase: "done",
          runId: "run-1",
          sessionKey: "main",
          occurredAt: 1_000,
        },
        sessions: sessionListResult(
          0,
          [
            {
              key: "main",
              kind: "direct",
              updatedAt: null,
              hasActiveRun: true,
              status: "done",
              totalTokens: 190_000,
              contextTokens: 200_000,
            },
          ],
          { modelProvider: null, model: null, contextTokens: 200_000 },
        ),
      });

      expect(
        container.querySelector(".agent-chat__run-status-announcement")?.textContent?.trim(),
      ).toBe("Done");
      expect(container.querySelector(".chat-reading-indicator")).toBeNull();
      expect(container.querySelector(".chat-send-btn--stop")).toBeNull();
    } finally {
      nowSpy.mockRestore();
    }
  });
});

describe("chat voice controls", () => {
  it("toggles camera inside a video-capable voice session and renders the preview", () => {
    const onToggleRealtimeCamera = vi.fn();
    const stream = {} as MediaStream;
    let container = renderChatView({
      realtimeTalkActive: true,
      realtimeTalkStatus: "listening",
      realtimeTalkVideoCapable: true,
      onToggleRealtimeCamera,
    });

    requireElement(container, '[aria-label="Turn camera on"]', "camera on button").dispatchEvent(
      new MouseEvent("click", { bubbles: true }),
    );
    expect(onToggleRealtimeCamera).toHaveBeenCalledOnce();

    container = renderChatView({
      realtimeTalkActive: true,
      realtimeTalkStatus: "listening",
      realtimeTalkVideoCapable: true,
      realtimeTalkVideoStream: stream,
      onToggleRealtimeCamera,
    });
    requireElement(container, '[aria-label="Turn camera off"]', "camera off button").dispatchEvent(
      new MouseEvent("click", { bubbles: true }),
    );
    const preview = requireElement(
      container,
      'video[aria-label="Camera preview"]',
      "camera preview",
    ) as HTMLVideoElement;
    expect(onToggleRealtimeCamera).toHaveBeenCalledTimes(2);
    expect(preview.srcObject).toBe(stream);
    expect(preview.autoplay).toBe(true);
    expect(preview.muted).toBe(true);
  });

  it("stops active voice input without sending a composed draft", () => {
    const onSend = vi.fn();
    const onToggleRealtimeTalk = vi.fn();
    const container = renderChatView({
      draft: "Keep this draft",
      realtimeTalkActive: true,
      onSend,
      onToggleRealtimeTalk,
    });

    const stop = requireElement(
      container,
      '[aria-label="Stop voice input"]',
      "stop voice input button",
    );
    stop.dispatchEvent(new MouseEvent("click", { bubbles: true }));

    expect(onToggleRealtimeTalk).toHaveBeenCalledTimes(1);
    expect(onSend).not.toHaveBeenCalled();
  });

  it.each([
    ["connecting", "Connecting voice input…"],
    ["thinking", "Asking the agent…"],
  ] as const)("renders %s voice activity with the appropriate status region", (status, label) => {
    const inputLevel = new RealtimeTalkLevelSignal();
    inputLevel.set(0.64);
    const container = renderChatView({
      realtimeTalkActive: true,
      realtimeTalkStatus: status,
      realtimeTalkInputLevel: inputLevel,
    });

    const stopVoiceButton = container.querySelector('button[aria-label="Stop voice input"]');
    const visualizer = stopVoiceButton?.querySelector<HTMLElement>(
      `.agent-chat__voice-activity[data-status="${status}"]`,
    );
    expect(visualizer?.getAttribute("data-level")).toBe(status === "connecting" ? "0" : "0.64");
    expect(visualizer?.getAttribute("data-source")).toBe("microphone");
    expect(visualizer?.getAttribute("aria-hidden")).toBe("true");
    const statusRegion = container.querySelector(
      status === "connecting"
        ? '[role="status"].agent-chat__talk-status'
        : '[role="status"].agent-chat__voice-status',
    );
    expect(statusRegion?.getAttribute("aria-live")).toBe("polite");
    expect(statusRegion?.getAttribute("aria-atomic")).toBe("true");
    expect(statusRegion?.textContent?.trim()).toBe(label);
    if (status !== "connecting") {
      expect(container.querySelector(".agent-chat__talk-status")).toBeNull();
    }
  });

  it("renders voice errors with the active-session controls", () => {
    const detail = "Microphone unavailable";
    const onDismissRealtimeTalkError = vi.fn();
    const container = renderChatView({
      realtimeTalkActive: true,
      realtimeTalkStatus: "error",
      realtimeTalkDetail: detail,
      onDismissRealtimeTalkError,
    });
    expect(
      container
        .querySelector('[role="alert"].agent-chat__composer-alert .callout__content')
        ?.textContent?.trim(),
    ).toBe(detail);
    const stop = requireElement(
      container,
      '[aria-label="Stop voice input"]',
      "stop voice input button",
    );
    expect(stop.classList.contains("chat-send-btn--voice-error")).toBe(true);
    expect(stop.querySelector(".agent-chat__voice-activity")).toBeNull();
    expect(container.querySelector(".agent-chat__voice-status")).toBeNull();
  });

  it("keeps the fallback meter and Stop usable when decorative canvas is unavailable", async () => {
    await import("./talk/microphone-meter.ts");
    const getContext = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    const inputLevel = new RealtimeTalkLevelSignal();
    const onToggleRealtimeTalk = vi.fn();
    const container = renderChatView({
      realtimeTalkActive: true,
      realtimeTalkStatus: "listening",
      realtimeTalkInputLevel: inputLevel,
      onToggleRealtimeTalk,
    });
    try {
      const host = requireElement(container, "openclaw-microphone-activity", "voice meter");
      const canvas = await waitForSolid(() => requireElement(host, "canvas", "decorative canvas"));
      expect(canvas.hasAttribute("data-ready")).toBe(false);

      inputLevel.set(0.8);
      flush();
      await waitForSolid(() => expect(getContext.mock.contexts).toContain(canvas));
      expect(container.querySelector("openclaw-microphone-activity")).toBe(host);
      expect(host.getAttribute("data-level")).toBe("0.8");
      expect(canvas.hasAttribute("data-ready")).toBe(false);
      expectDefined(
        container.querySelector<HTMLButtonElement>('[aria-label="Stop voice input"]'),
        "Stop voice input",
      ).click();
      expect(onToggleRealtimeTalk).toHaveBeenCalledOnce();
    } finally {
      disposeChatView(container);
      container.remove();
      getContext.mockRestore();
    }
  });

  it("updates microphone activity without rerendering the chat", () => {
    const inputLevel = new RealtimeTalkLevelSignal();
    inputLevel.set(0.2);
    const container = renderChatView({
      realtimeTalkActive: true,
      realtimeTalkStatus: "listening",
      realtimeTalkInputLevel: inputLevel,
    });
    document.body.append(container);
    try {
      const visualizer = container.querySelector<HTMLElement>(".agent-chat__voice-activity");
      const canvas = visualizer?.querySelector("canvas");

      inputLevel.set(0.8);
      flush();

      expect(visualizer?.getAttribute("data-level")).toBe("0.8");
      expect(visualizer?.querySelector("canvas")).toBe(canvas);

      const replacement = new RealtimeTalkLevelSignal();
      replacement.set(0.35);
      renderChatInto(container, {
        realtimeTalkActive: true,
        realtimeTalkStatus: "listening",
        realtimeTalkInputLevel: replacement,
      });
      expect(container.querySelector(".agent-chat__voice-activity")).toBe(visualizer);
      inputLevel.set(0.1);
      flush();
      expect(visualizer?.getAttribute("data-level")).toBe("0.35");

      disposeChatView(container);
      replacement.set(0.9);
      flush();
      expect(visualizer?.getAttribute("data-level")).toBe("0.35");
    } finally {
      container.remove();
    }
  });

  it("focuses the composer from non-control input chrome", () => {
    const container = renderChatView();
    const composerFooter = requireElement(
      container,
      ".agent-chat__composer-footer",
      "composer footer",
    );
    const textarea = getComposerTextarea(container);
    const focusSpy = vi.spyOn(textarea, "focus");

    composerFooter.dispatchEvent(new MouseEvent("click", { bubbles: true }));

    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });
  });
});

describe("chat slash menu accessibility", () => {
  function replayInput(textarea: HTMLTextAreaElement, value: string, type = "input") {
    if (type === "input") {
      textarea.value = value;
    }
    textarea.dispatchEvent(
      new InputEvent(type, { bubbles: true, data: value, inputType: "insertText" }),
    );
  }

  it.each(["keyboard", "argument-keyboard", "start", "send"])(
    "collects a literal Goal objective after %s entry and retains a rejected draft",
    async (selection) => {
      const onGoalSubmit = vi.fn(async () => false);
      const onSend = vi.fn();
      const { container } = createReactiveDraftHarness({
        onGoalSubmit,
        onSend,
        onSlashCommand: vi.fn(),
      });
      inputDraftAtEnd(container, "/goal");
      if (selection === "keyboard") {
        keydownComposer(container, "Enter");
      } else if (selection === "argument-keyboard") {
        inputDraftAtEnd(container, "/goal st");
        keydownComposer(container, "ArrowDown");
        keydownComposer(container, "Enter");
      } else if (selection === "send") {
        keydownComposer(container, "Escape");
        container.querySelector<HTMLButtonElement>('button[aria-label="Send message"]')?.click();
        flush();
      } else {
        inputDraftAtEnd(container, `/goal ${selection} `);
      }
      await vi.dynamicImportSettled();
      flush();
      expect(container.querySelector(".agent-chat__goal-mode")).not.toBeNull();
      expect(container.querySelector(".slash-menu")).toBeNull();
      expect(onGoalSubmit).not.toHaveBeenCalled();
      expect(onSend).not.toHaveBeenCalled();
      expect(getComposerTextarea(container).value).toBe("");
      keydownComposer(container, "Enter");
      expect(onGoalSubmit).not.toHaveBeenCalled();
      expect(onSend).not.toHaveBeenCalled();
      const objective = "  /stop the flaky tests\nthen preserve   every space  ";
      inputDraftAtEnd(container, objective);
      expect(container.querySelector(".slash-menu")).toBeNull();
      keydownComposer(container, "Enter");
      await vi.waitFor(() =>
        expect(onGoalSubmit).toHaveBeenCalledExactlyOnceWith(
          { action: "start", objective },
          expect.any(KeyboardEvent),
        ),
      );
      expect(getComposerTextarea(container).value).toBe(objective);
      await waitForSolid(() =>
        expect(container.querySelector(".agent-chat__goal-mode")).not.toBeNull(),
      );
      expect(onSend).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(getComposerTextarea(container).readOnly).toBe(false));
      keydownComposer(container, "Escape");
      expect(container.querySelector(".agent-chat__goal-mode")).toBeNull();
      expect(getComposerTextarea(container).value).toBe(objective);
    },
  );

  it("keeps a new session draft intact when an earlier Goal edit finishes", async () => {
    const pending = createDeferred<boolean>();
    const onModeChange = vi.fn();
    const { container, renderCurrent } = createReactiveDraftHarness({
      sessionKey: "session-a",
      goalDraftMode: {
        action: "edit",
        sessionId: "id-a",
        goalId: "goal-a",
        previousDraft: { chatMessage: "Previous session draft" },
      },
      onGoalDraftModeChange: onModeChange,
      onGoalSubmit: () => pending.promise,
    });
    inputDraftAtEnd(container, "Updated objective");
    keydownComposer(container, "Enter");
    renderCurrent({ sessionKey: "session-b", goalDraftMode: null });
    inputDraftAtEnd(container, "New session draft");
    pending.resolve(true);
    await pending.promise;
    await vi.waitFor(() => expect(getComposerTextarea(container).readOnly).toBe(false));
    expect(getComposerTextarea(container).value).toBe("New session draft");
    expect(container.querySelector(".agent-chat__goal-mode")).toBeNull();
    expect(onModeChange).not.toHaveBeenCalled();
  });

  it("executes an inline command separately and removes only its token from the draft", async () => {
    const onTypingChange = vi.fn();
    const onDraftChange = vi.fn();
    const onSend = vi.fn();
    const onSlashCommand = vi.fn(() => {
      expect(onTypingChange).toHaveBeenLastCalledWith(true, "hello ");
    });
    const { container } = createReactiveDraftHarness({
      onDraftChange,
      onSend,
      onSlashCommand,
      onTypingChange,
    });

    inputDraftAtEnd(container, "hello /statu");

    await import("./components/chat-composer-slash-menu.tsx");
    await waitForSolid(() => expect(container.querySelector(".slash-menu")).not.toBeNull());
    expect(container.querySelector(".slash-menu-name")?.textContent?.trim()).toBe("/status");
    keydownComposer(container, "Enter");

    expect(onSlashCommand).toHaveBeenCalledExactlyOnceWith("/status");
    expect(onDraftChange).toHaveBeenLastCalledWith("hello ");
    expect(container.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe("hello ");
    expect(onTypingChange).toHaveBeenLastCalledWith(true, "hello ");
    expect(onSend).not.toHaveBeenCalled();
  });

  function typeCommandDraft(value: string, overrides: Partial<ChatProps> = {}) {
    const onSend = vi.fn();
    const onSlashCommand = vi.fn();
    const harness = createReactiveDraftHarness({ onSend, onSlashCommand, ...overrides });
    inputDraftAtEnd(harness.container, value);
    return { ...harness, onSend, onSlashCommand };
  }

  it.each([{ args: "example/model explain this", allowed: false }])(
    "checks the complete inline model command before sending $args",
    ({ args, allowed }) => {
      const { container, readDraft, onSend, onSlashCommand } = typeCommandDraft(
        "retained draft /model",
        { modelRequiredReason: "Connect a provider to send messages." },
      );
      keydownComposer(container, "Enter");
      inputDraftAtEnd(container, `retained draft /model ${args}`);
      keydownComposer(container, "Enter");
      if (allowed) {
        expect(onSlashCommand).toHaveBeenCalledExactlyOnceWith(`/model ${args}`);
        expect(readDraft()).toBe("retained draft ");
      } else {
        expect(onSlashCommand).not.toHaveBeenCalled();
        expect(readDraft()).toBe(`retained draft /model ${args}`);
      }
      expect(onSend).not.toHaveBeenCalled();
    },
  );

  it("keeps a typed inline argument on plain Enter in modifier-enter mode", () => {
    const { container, readDraft, onSend, onSlashCommand } = typeCommandDraft("hello /think high", {
      sendShortcut: "modifier-enter",
    });
    const plainEnter = keydownComposer(container, "Enter");

    expect(plainEnter.defaultPrevented).toBe(false);
    expect(onSlashCommand).not.toHaveBeenCalled();
    expect(onSend).not.toHaveBeenCalled();
    expect(readDraft()).toBe("hello /think high");

    const modifierEnter = keydownComposer(container, "Enter", { ctrlKey: true });

    expect(modifierEnter.defaultPrevented).toBe(true);
    expect(onSlashCommand).not.toHaveBeenCalled();
    expect(onSend).toHaveBeenCalledOnce();
    expect(readDraft()).toBe("hello /think high");
  });

  it("preserves typed inline argument mode across command hydration", async () => {
    let resolveRefresh: (() => void) | undefined;
    const onSend = vi.fn();
    const onSlashCommand = vi.fn();
    const onSlashIntent = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveRefresh = resolve;
        }),
    );
    const { container, readDraft } = createReactiveDraftHarness({
      onSend,
      onSlashCommand,
      onSlashIntent,
    });

    inputDraftAtEnd(container, "hello /thin");
    keydownComposer(container, "Enter");
    expect(readDraft()).toBe("hello /think ");

    resolveRefresh?.();
    await Promise.resolve();
    await Promise.resolve();
    inputDraftAtEnd(container, "hello /think high");
    keydownComposer(container, "Enter");

    expect(onSlashCommand).toHaveBeenCalledExactlyOnceWith("/think high");
    expect(readDraft()).toBe("hello ");
    expect(onSend).not.toHaveBeenCalled();
  });

  it("removes a typed inline command argument without consuming trailing prose", () => {
    const onSlashCommand = vi.fn();
    const { container, readDraft } = createReactiveDraftHarness({ onSlashCommand });
    const textarea = getComposerTextarea(container);
    const initial = "before /thin after";
    const commandEnd = initial.indexOf("/thin") + "/thin".length;
    textarea.value = initial;
    textarea.setSelectionRange(commandEnd, commandEnd);
    textarea.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }));

    keydownComposer(container, "Enter");
    expect(readDraft()).toBe("before /think  after");

    const withArgument = "before /think high after";
    const argumentEnd = withArgument.indexOf("high") + "high".length;
    textarea.value = withArgument;
    textarea.setSelectionRange(argumentEnd, argumentEnd);
    textarea.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }));
    keydownComposer(container, "Enter");

    expect(onSlashCommand).toHaveBeenCalledExactlyOnceWith("/think high");
    expect(readDraft()).toBe("before after");
    expect(textarea.value).toBe(readDraft());
  });

  it("does not consume trailing prose as a directly typed inline argument", () => {
    const { container, readDraft, onSend, onSlashCommand } = typeCommandDraft(
      "before /think high then answer concisely",
    );
    keydownComposer(container, "Enter");

    expect(onSlashCommand).not.toHaveBeenCalled();
    expect(onSend).toHaveBeenCalledOnce();
    expect(readDraft()).toBe("before /think high then answer concisely");
  });

  it("tab-completes an inline command argument without replacing surrounding prose", () => {
    const onSlashCommand = vi.fn();
    const { container, readDraft } = createReactiveDraftHarness({ onSlashCommand });

    inputDraftAtEnd(container, "hello /verb");
    keydownComposer(container, "Tab");
    keydownComposer(container, "Tab");

    expect(onSlashCommand).not.toHaveBeenCalled();
    expect(readDraft()).toBe("hello /verbose on ");
    expect(container.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe(readDraft());
  });

  it("uses a trailing colon to select only an inline skill reference", async () => {
    replaceSkillCommands({ key: "weather", description: "Check the weather." });
    const onSlashCommand = vi.fn();
    const { container, readDraft } = createReactiveDraftHarness({ onSlashCommand });

    inputDraftAtEnd(container, "Please use /weather:");
    await waitForSolid(() =>
      expect(container.querySelector(".slash-menu-name")?.textContent?.trim()).toBe("/weather"),
    );
    keydownComposer(container, "Enter");

    expect(onSlashCommand).not.toHaveBeenCalled();
    expect(readDraft()).toBe("Please use $weather ");
  });

  it("serializes a selected inline /exec host argument canonically", () => {
    const onSend = vi.fn();
    const onSlashCommand = vi.fn();
    const { container, readDraft } = createReactiveDraftHarness({ onSend, onSlashCommand });

    inputDraftAtEnd(container, "Please /exec");
    keydownComposer(container, "Tab");
    keydownComposer(container, "Enter");

    expect(onSlashCommand).toHaveBeenCalledExactlyOnceWith("/exec host=auto");
    expect(readDraft()).toBe("Please ");
    expect(container.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe(readDraft());
    expect(onSend).not.toHaveBeenCalled();
  });

  it("uses the grouped slash menu order for keyboard selection", async () => {
    replaceSlashCommands([
      {
        key: "status-report",
        name: "status-report",
        description: "Prepare a status report.",
        source: "skill",
        skillReferenceable: true,
      },
      {
        key: "status-check",
        name: "status-check",
        description: "Check current status.",
        source: "plugin",
      },
    ]);
    const harness = createSlashRerenderHarness();
    let container = harness.inputAndRender(harness.container, "/status");

    const optionNames = () =>
      Array.from(container.querySelectorAll<HTMLElement>(".slash-menu [role='option']")).map(
        (option) => option.querySelector(".slash-menu-name")?.textContent?.trim(),
      );
    await waitForSolid(() => expect(optionNames()).toEqual(["/status-check", "/status-report"]));

    keydownComposer(container, "Enter");
    container = harness.renderCurrent();
    expect(container.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe("/status-check ");
  });

  it("dismisses invocation sheets on an outside pointer press", async () => {
    const { container } = createReactiveDraftHarness();
    document.body.append(container);
    inputDraftAtEnd(container, "/sta");
    await waitForSolid(() => expect(container.querySelector(".slash-menu")).not.toBeNull());

    document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    flush();

    expect(container.querySelector(".slash-menu")).toBeNull();
    container.remove();
  });

  it.each([
    {
      key: "prose_writer",
      skillDisplayName: "Prose Writer",
      description: "Draft polished prose.",
      draft: "Polish this with $pro:",
      expected: "Polish this with $prose_writer:",
    },
    {
      key: "release_notes",
      description: "Draft release notes.",
      draft: "Use $release-",
      expected: "Use $release_notes ",
    },
  ])("completes $draft without submitting the surrounding prompt", async (sample) => {
    replaceSkillCommands(sample);
    const onSend = vi.fn();
    const { container, readDraft } = createReactiveDraftHarness({
      onSend,
    });
    inputDraftAtEnd(container, sample.draft);
    keydownComposer(container, "Enter");
    expect(readDraft()).toBe(sample.expected);
    expect(onSend).not.toHaveBeenCalled();
    expect(container.querySelector(".skill-menu")).toBeNull();
    await Promise.resolve();
    expect(getComposerTextarea(container).selectionStart).toBe(sample.expected.length);
  });

  it("does not submit an incomplete skill reference while the catalog is loading", async () => {
    replaceSlashCommands(buildFallbackSlashCommands());
    const refresh = createDeferred();
    const onDraftChange = vi.fn();
    const onSend = vi.fn();
    const { container } = createReactiveDraftHarness({
      onDraftChange,
      onSend,
      onSlashIntent: () => refresh.promise,
    });
    inputDraftAtEnd(container, "Use $pro");
    await import("./components/chat-composer-skill-menu.tsx");
    await waitForSolid(() =>
      expect(container.querySelector(".skill-menu")?.textContent).toContain("Loading skills"),
    );
    const send = container.querySelector<HTMLButtonElement>('button[aria-label="Send message"]');
    expect(send?.disabled).toBe(true);

    keydownComposer(container, "Enter");
    send?.click();

    expect(onSend).not.toHaveBeenCalled();
    expect(onDraftChange).toHaveBeenLastCalledWith("Use $pro");
  });

  it("scrolls the keyboard-active skill inside the nested menu viewport", async () => {
    replaceSkillCommands(
      ...Array.from({ length: 8 }, (_, index) => ({
        key: `skill_${index + 1}`,
        description: `Skill ${index + 1}.`,
      })),
    );
    const flushAnimationFrames = stubAnimationFrames();
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      const height = 28;
      let top = 0;
      if (this.classList.contains("slash-menu-item")) {
        const scrollRegion = this.closest<HTMLElement>(".slash-menu__scroll");
        const options = Array.from(
          scrollRegion?.querySelectorAll<HTMLElement>(".slash-menu-item") ?? [],
        );
        top = options.indexOf(this) * height - (scrollRegion?.scrollTop ?? 0);
      }
      const bottom = this.classList.contains("slash-menu__scroll") ? height * 2 : top + height;
      return {
        bottom,
        height: bottom - top,
        left: 0,
        right: 240,
        top,
        width: 240,
        x: 0,
        y: top,
        toJSON: () => ({}),
      };
    });
    const { container } = createReactiveDraftHarness();
    document.body.append(container);
    inputDraftAtEnd(container, "Use $");
    await waitForSolid(() =>
      expect(container.querySelectorAll(".skill-menu [role='option']")).toHaveLength(8),
    );
    flushAnimationFrames();

    for (let index = 0; index < 4; index += 1) {
      keydownComposer(container, "ArrowDown");
    }
    flushAnimationFrames();

    const scrollRegion = container.querySelector<HTMLElement>(".skill-menu .slash-menu__scroll");
    const outerMenu = container.querySelector<HTMLElement>(".skill-menu");
    const activeOption = container.querySelector<HTMLElement>(".slash-menu-item--active");
    const viewportBounds = scrollRegion?.getBoundingClientRect();
    const optionBounds = activeOption?.getBoundingClientRect();
    expect(scrollRegion?.scrollTop).toBeGreaterThan(0);
    expect(outerMenu?.scrollTop).toBe(0);
    expect(optionBounds?.top).toBeGreaterThanOrEqual(viewportBounds?.top ?? 0);
    expect(optionBounds?.bottom).toBeLessThanOrEqual(viewportBounds?.bottom ?? 0);
    container.remove();
  });

  it.each(["skill", "slash"] as const)(
    "does not reopen a stale %s picker after hydration",
    async (kind) => {
      if (kind === "skill") {
        replaceSkillCommands({ key: "prose", description: "Prose skill." });
      }
      const refresh = createDeferred();
      const { container } = createReactiveDraftHarness({ onSlashIntent: () => refresh.promise });
      const selector = kind === "skill" ? ".skill-menu" : ".slash-menu";
      inputDraftAtEnd(container, kind === "skill" ? "$pro" : "/");
      await waitForSolid(() => expect(container.querySelector(selector)).not.toBeNull());
      if (kind === "skill") {
        expect(container.querySelector(selector)?.textContent).toContain("Loading skills");
        expect(container.querySelectorAll(".skill-menu [role='option']")).toHaveLength(0);
        getComposerTextarea(container).focus();
        const escape = keydownComposer(container, "Escape");
        expect(escape.defaultPrevented).toBe(true);
      } else {
        inputDraft(container, "plain first message");
      }
      expect(container.querySelector(selector)).toBeNull();
      refresh.resolve();
      await refresh.promise;
      await Promise.resolve();
      expect(container.querySelector(selector)).toBeNull();
    },
  );

  it("closes a stale skill picker when the caret leaves its token", async () => {
    replaceSkillCommands({ key: "prose", description: "Prose skill." });
    const { container } = createReactiveDraftHarness();
    let textarea = getComposerTextarea(container);
    textarea.value = "Use $pro then continue";
    textarea.setSelectionRange("Use $pro".length, "Use $pro".length);
    textarea.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }));
    flush();
    await waitForSolid(() => expect(container.querySelector(".skill-menu")).not.toBeNull());

    textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    textarea.dispatchEvent(new Event("select", { bubbles: true }));
    flush();

    expect(container.querySelector(".skill-menu")).toBeNull();
  });

  it("matches backend escape parity and absorbs rejected skill refreshes", async () => {
    replaceSkillCommands({ key: "prose", description: "Prose skill." });
    const { container } = createReactiveDraftHarness({
      onSlashIntent: async () => {
        throw new Error("catalog unavailable");
      },
    });
    inputDraftAtEnd(container, String.raw`Use \\$pro`);
    await Promise.resolve();
    await Promise.resolve();

    await waitForSolid(() => expect(container.querySelector(".skill-menu")).not.toBeNull());
  });

  it.each([
    { commandDraft: "hello /statu", optionName: "/status", argument: false },
    { commandDraft: "/verb", optionName: "full", argument: true },
  ])(
    "does not dispatch stale $commandDraft selections after disconnect",
    async ({ commandDraft, optionName, argument }) => {
      const { container, readDraft, renderCurrent, onSend, onSlashCommand } =
        typeCommandDraft(commandDraft);
      if (argument) {
        keydownComposer(container, "Enter");
      }
      const option = await waitForSolid(() =>
        expectDefined(
          Array.from(container.querySelectorAll<HTMLElement>(".slash-menu-item")).find(
            (item) => item.querySelector(".slash-menu-name")?.textContent?.trim() === optionName,
          ),
          "slash command option",
        ),
      );
      expect(option).toBeInstanceOf(HTMLElement);
      const draftBeforeDisconnect = readDraft();
      if (!argument) {
        expect(readDraft()).toBe("hello /statu");
      }
      renderCurrent({ connected: false });
      option?.click();
      expect(onSlashCommand).not.toHaveBeenCalled();
      expect(onSend).not.toHaveBeenCalled();
      expect(readDraft()).toBe(draftBeforeDisconnect);
    },
  );

  it("rejects submitted draft replay after switching sessions and entering a new draft", () => {
    const nextDraft = "new draft";
    const drafts: Record<string, string> = { "replay-a": "", "replay-b": "" };
    const onDraftChange = vi.fn((sessionKey: string, next: string) => {
      drafts[sessionKey] = next;
    });
    const container = createComposerContainer();
    const renderSession = (sessionKey: string) => {
      renderChatInto(container, {
        currentAgentId: "replay-agent",
        draft: expectDefined(drafts[sessionKey], "session draft"),
        getDraft: () => expectDefined(drafts[sessionKey], "session draft"),
        onDraftChange: (next) => onDraftChange(sessionKey, next),
        onSend: () => {
          drafts[sessionKey] = "";
        },
        sessionKey,
      });
    };
    renderSession("replay-a");
    inputDraft(container, "submitted message");
    getComposerTextarea(container).dispatchEvent(
      new InputEvent("beforeinput", { bubbles: true, inputType: "deleteContentForward" }),
    );
    keydownComposer(container, "Enter");
    expect(getComposerTextarea(container).value).toBe("");
    const submittedTextarea = getComposerTextarea(container);
    replayInput(submittedTextarea, "submitted message");
    expect(submittedTextarea.value).toBe("");
    expect(drafts["replay-a"]).toBe("");

    replayInput(submittedTextarea, "submitted message", "beforeinput");
    replayInput(submittedTextarea, "submitted message");
    expect(submittedTextarea.value).toBe("submitted message");
    expect(drafts["replay-a"]).toBe("submitted message");
    keydownComposer(container, "Enter");
    expect(getComposerTextarea(container).value).toBe("");
    expect(drafts["replay-a"]).toBe("");
    const sessionKey = "replay-b";
    renderSession(sessionKey);
    const textarea = getComposerTextarea(container);
    expect(textarea.value).toBe("");
    replayInput(textarea, nextDraft, "beforeinput");
    replayInput(textarea, nextDraft);
    expect(textarea.value).toBe(nextDraft);
    replayInput(textarea, "submitted message");
    expect(textarea.value).toBe(nextDraft);
    expect(drafts[sessionKey]).toBe(nextDraft);
    expect(onDraftChange).toHaveBeenCalledTimes(3);
  });

  it("requires Ctrl or Meta to send in modifier mode", () => {
    const onDraftChange = vi.fn();
    const onSend = vi.fn();
    const container = renderChatView({
      onDraftChange,
      onSend,
      sendShortcut: "modifier-enter",
    });

    inputDraft(container, "compose across lines");
    const plainEnter = keydownComposer(container, "Enter");
    const shiftedEnter = keydownComposer(container, "Enter", { ctrlKey: true, shiftKey: true });

    expect(plainEnter.defaultPrevented).toBe(false);
    expect(shiftedEnter.defaultPrevented).toBe(false);
    expect(onSend).not.toHaveBeenCalled();

    keydownComposer(container, "Enter", { ctrlKey: true });
    container
      .querySelector("textarea")
      ?.dispatchEvent(new InputEvent("beforeinput", { bubbles: true, inputType: "insertText" }));
    inputDraft(container, "compose across lines");
    keydownComposer(container, "Enter", { metaKey: true });

    expect(onDraftChange).toHaveBeenCalledWith("compose across lines", undefined);
    expect(onSend).toHaveBeenCalledTimes(2);
    expect(container.querySelector("textarea")?.getAttribute("aria-keyshortcuts")).toBe(
      "Control+Enter Meta+Enter",
    );
  });
});

describe("chat attachment picker", () => {
  it("keeps the file drop overlay stable across nested drag targets", () => {
    const container = renderChatView();
    const chat = requireElement(container, "section.chat", "chat drop target");

    chat.dispatchEvent(createDragEvent("dragenter"));
    chat.dispatchEvent(createDragEvent("dragenter"));
    chat.dispatchEvent(createDragEvent("dragleave"));
    expect(chat.hasAttribute("data-attachment-drop-active")).toBe(true);

    chat.dispatchEvent(createDragEvent("dragleave"));
    expect(chat.hasAttribute("data-attachment-drop-active")).toBe(false);

    chat.dispatchEvent(createDragEvent("dragenter", ["application/x-openclaw-session"]));
    expect(chat.hasAttribute("data-attachment-drop-active")).toBe(false);
  });

  it("cancels non-file drops outside the composer textarea but keeps them native inside it", () => {
    const container = renderChatView();
    const chat = requireElement(container, "section.chat", "chat drop target");
    const textarea = getComposerTextarea(container);

    const outsideDrop = createDragEvent("drop", ["text/uri-list"]);
    chat.dispatchEvent(outsideDrop);
    expect(outsideDrop.defaultPrevented).toBe(true);

    const textareaDrop = createDragEvent("drop", ["text/uri-list"]);
    textarea.dispatchEvent(textareaDrop);
    expect(textareaDrop.defaultPrevented).toBe(false);

    const range = document.createElement("input");
    range.type = "range";
    chat.append(range);
    const rangeDrop = createDragEvent("drop", ["text/uri-list"]);
    range.dispatchEvent(rangeDrop);
    expect(rangeDrop.defaultPrevented).toBe(true);
  });

  it("registers a large paste before an immediate send", () => {
    let attachments: ChatAttachment[] = [];
    const onSend = vi.fn(() => {
      expect(attachments).toHaveLength(1);
    });
    const container = renderChatView({
      draft: "Review the attachment",
      attachments,
      getAttachments: () => attachments,
      onAttachmentsChange: (next) => {
        attachments = next;
      },
      onSend,
    });
    const textarea = getComposerTextarea(container);
    const pastedText = `large paste ${"x".repeat(1100)}`;
    textarea.dispatchEvent(createPasteEvent(pastedText));
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));

    expect(onSend).toHaveBeenCalledOnce();
  });

  it("preserves a large paste when a dropped file finishes later", async () => {
    const readers: FileReader[] = [];
    const readAsDataUrl = vi
      .spyOn(FileReader.prototype, "readAsDataURL")
      .mockImplementation(function (this: FileReader) {
        readers.push(this);
      });
    let attachments: ChatAttachment[] = [];
    const onAttachmentsChange = vi.fn((next: ChatAttachment[]) => {
      attachments = next;
    });
    const container = renderAttachmentHarness(() => attachments, onAttachmentsChange);
    const textarea = getComposerTextarea(container);
    const chat = requireElement(container, "section.chat", "chat drop target");
    const pastedText = `large paste ${"x".repeat(1100)}`;
    const droppedFile = new File(["%PDF-1.4\n"], "brief.pdf", { type: "application/pdf" });
    const dropEvent = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(dropEvent, "dataTransfer", {
      value: { files: [droppedFile], types: ["Files"] },
    });

    try {
      textarea.dispatchEvent(createPasteEvent(pastedText));
      chat.dispatchEvent(dropEvent);

      expect(readers).toHaveLength(1);
      expect(attachments).toHaveLength(1);
      Object.defineProperty(readers[0], "result", {
        configurable: true,
        value: `data:application/pdf;base64,${btoa("%PDF-1.4\n")}`,
      });
      expectDefined(readers[0], "readers[0] test invariant").dispatchEvent(
        new ProgressEvent("load"),
      );

      await waitForFast(() => expect(attachments).toHaveLength(2));
      expect(attachments.map((attachment) => attachment.fileName)).toEqual([
        expect.stringMatching(/^pasted-text-\d+\.txt$/u),
        "brief.pdf",
      ]);
    } finally {
      readAsDataUrl.mockRestore();
    }
  });

  it("keeps the agent-aware placeholder with pasted text, files, images, and comments", () => {
    let pastedTextAttachments: ChatAttachment[] = [];
    const pasteTarget = renderChatView({
      draft: "Review the attachment",
      getAttachments: () => pastedTextAttachments,
      onAttachmentsChange: (next) => {
        pastedTextAttachments = next;
      },
    });
    const textarea = getComposerTextarea(pasteTarget);
    textarea.dispatchEvent(createPasteEvent(`large paste ${"x".repeat(1100)}`));

    const namedLikePaste = registerChatAttachmentPayload({
      attachment: {
        id: "ordinary-text-file",
        fileName: "pasted-text-1.txt",
        mimeType: "text/plain",
        origin: "file",
        sizeBytes: 4,
      },
      dataUrl: `data:text/plain;base64,${btoa("file")}`,
      file: new File(["file"], "pasted-text-1.txt", { type: "text/plain" }),
    });
    const imageAttachment: ChatAttachment = {
      id: "image",
      fileName: "screen.png",
      mimeType: "image/png",
      sizeBytes: 2048,
    };

    const textOnly = renderChatView({ attachments: pastedTextAttachments });
    expect(textOnly.querySelector("textarea")?.getAttribute("placeholder")).toBe(
      t("chat.composer.placeholder", { name: "Val" }),
    );

    const ordinaryTextFile = renderChatView({ attachments: [namedLikePaste] });
    expect(ordinaryTextFile.querySelector("textarea")?.getAttribute("placeholder")).toBe(
      t("chat.composer.placeholder", { name: "Val" }),
    );
    expect(ordinaryTextFile.querySelector(".chat-attachment-text-action")).toBeNull();

    const withImage = renderChatView({ attachments: [imageAttachment] });
    expect(withImage.querySelector("textarea")?.getAttribute("placeholder")).toBe(
      t("chat.composer.placeholder", { name: "Val" }),
    );

    const withComment = renderChatView({
      assistantName: "Roboclaw",
      attachments: [
        {
          id: "comment",
          mimeType: "text/plain",
          fileName: "selection-comment.txt",
          selectionAnnotation: {
            text: "Review this line",
            comment: "Keep this context",
            sessionKey: "agent:main:main",
            start: 0,
            end: 16,
          },
        },
      ],
    });
    expect(withComment.querySelector("textarea")?.getAttribute("placeholder")).toBe(
      t("chat.composer.placeholder", { name: "Roboclaw" }),
    );
  });

  it("opens the scoped file input from the attachment menu", async () => {
    const container = renderChatView();
    const input = requireAttachmentInput(
      container,
      ".agent-chat__file-input",
      "attachment file input",
    );
    const attachButton = await getAttachmentMenuOption(
      container,
      t("chat.composer.attachFileOption"),
    );
    const clickInput = vi.spyOn(input, "click").mockImplementation(() => undefined);

    expect(attachButton).toBeInstanceOf(HTMLElement);
    selectAttachmentMenuOption(attachButton);

    await waitForSolid(() => expect(clickInput).toHaveBeenCalledTimes(1));
  });

  it("opens the scoped camera dialog instead of a file picker and attaches its photo", async () => {
    const onAttachmentsChange = vi.fn();
    const container = renderChatView({ onAttachmentsChange });
    const camera = container.querySelector("openclaw-chat-camera-capture");
    if (!camera) {
      throw new Error("Missing camera capture dialog");
    }
    const cameraButton = await getAttachmentMenuOption(container, t("chat.composer.cameraInput"));
    const show = vi.spyOn(camera, "show").mockImplementation(() => undefined);
    const fileClick = vi.spyOn(HTMLInputElement.prototype, "click");
    expect(container.querySelector(".agent-chat__camera-input")).not.toBeNull();
    selectAttachmentMenuOption(cameraButton);
    await waitForSolid(() => expect(show).toHaveBeenCalledOnce());
    expect(fileClick).not.toHaveBeenCalled();

    const photo = new File(["photo"], "camera.jpg", { type: "image/jpeg" });
    camera.onCapture?.(photo);

    await waitForFast(() => {
      const attachments = requireFirstAttachmentsChange(onAttachmentsChange);
      expect(attachments).toHaveLength(1);
      expect(attachments[0]?.fileName).toBe("camera.jpg");
      expect(attachments[0]?.mimeType).toBe("image/jpeg");
    });
  });

  it("infers video preview glyphs from filenames when MIME is absent", async () => {
    const onAttachmentsChange = vi.fn();
    const container = renderChatView({ onAttachmentsChange });
    const input = container.querySelector<HTMLInputElement>(".agent-chat__file-input");
    const file = new File(["video"], "clip.mp4");

    expect(input).toBeInstanceOf(HTMLInputElement);
    selectFile(input!, file);

    await waitForFast(() => {
      const attachments = requireFirstAttachmentsChange(onAttachmentsChange);
      expect(attachments).toHaveLength(1);
      expect(attachments[0]?.fileName).toBe("clip.mp4");
      expect(attachments[0]?.mimeType).toBe("application/octet-stream");
      expect(attachments[0]?.sizeBytes).toBe(file.size);
    });

    const nextAttachments = requireFirstAttachmentsChange(onAttachmentsChange);
    const preview = renderChatView({ attachments: nextAttachments });
    expect(preview.querySelectorAll(".chat-attachment-thumb--file")).toHaveLength(1);
    expect(preview.querySelector(".chat-attachment-file__name")?.textContent).toBe("clip.mp4");
    expect(
      preview.querySelector(".chat-attachment-file--video .chat-attachment-file__preview svg"),
    ).not.toBeNull();
    expect(preview.querySelector(".chat-attachment-file__preview img")).toBeNull();
    expect(preview.querySelector(".chat-attachment-file__type")?.textContent).toBe("MP4 · 5 B");
  });
});
describe("chat welcome", () => {
  afterEach(async () => {
    await i18n.setLocale("en");
  });

  function renderWelcome(params: {
    assistantAvatar: string | null;
    assistantAvatarUrl?: string | null;
    modelSetupRequired?: boolean;
    onModelSetup?: () => void;
  }) {
    const container = document.createElement("div");
    mountSolid(
      () =>
        createComponent(ChatWelcome, {
          assistantName: "Val",
          onDraftChange: () => undefined,
          onSend: () => undefined,
          ...params,
        }),
      { container },
    );
    return container;
  }

  it("replaces sendable welcome actions with model setup", () => {
    const onModelSetup = vi.fn();
    const container = renderWelcome({
      assistantAvatar: null,
      modelSetupRequired: true,
      onModelSetup,
    });
    expect(container.textContent).toContain("No model set up");
    expect(container.querySelector(".agent-chat__suggestions")).toBeNull();
    container.querySelector<HTMLButtonElement>(".agent-chat__welcome button")?.click();
    expect(onModelSetup).toHaveBeenCalledOnce();
  });

  it.each([true, false])(
    "allows model-free setup commands only with write access (%s)",
    async (canSend) => {
      const onModelSetup = vi.fn();
      const onSend = vi.fn();
      const container = renderChatView({
        draft: "/models",
        canSend,
        modelRequiredReason: "Connect a provider to send messages.",
        disabledBanner: canSend ? createChatModelSetupBanner(onModelSetup) : undefined,
        onSend,
      });
      expect(getComposerTextarea(container).disabled).toBe(!canSend);
      const send = expectDefined(
        container.querySelector<HTMLButtonElement>('button[aria-label="Send message"]'),
        "model-free command send button",
      );
      expect(send.disabled).toBe(!canSend);
      send.click();
      expect(onSend).toHaveBeenCalledTimes(canSend ? 1 : 0);
      if (canSend) {
        expect(container.querySelector(".agent-chat__welcome")).toBeNull();
        await waitForSolid(() =>
          expect(container.querySelector(".agent-chat__disabled-banner button")).not.toBeNull(),
        );
        container.querySelector<HTMLButtonElement>(".agent-chat__disabled-banner button")?.click();
        expect(onModelSetup).toHaveBeenCalledOnce();
      }
    },
  );

  it("retains the draft composer when secondary welcome content fades", () => {
    const composer = document.createElement("textarea");
    composer.value = "Unsubmitted draft";
    let fade!: () => void;
    const view = mountSolid(() => {
      const [faded, setFaded] = createSignal(false);
      fade = () => setFaded(true);
      return createComponent(ChatWelcome, {
        assistantName: "Val",
        assistantAvatar: "🦉",
        composer,
        get fadeSecondaryContent() {
          return faded();
        },
        onDraftChange: () => undefined,
        onSend: () => undefined,
      });
    });
    composer.focus();
    composer.setSelectionRange(4, 8);

    fade();
    flush();

    expect(view.container.querySelector("textarea")).toBe(composer);
    expect(composer.value).toBe("Unsubmitted draft");
    expect(document.activeElement).toBe(composer);
    expect([composer.selectionStart, composer.selectionEnd]).toEqual([4, 8]);
    expect(
      view.container.querySelector(".agent-chat__welcome-secondary")?.getAttribute("aria-hidden"),
    ).toBe("true");
  });

  it("renders welcome text from the active locale", async () => {
    await i18n.setLocale("zh-CN");
    const container = renderWelcome({ assistantAvatar: "VC", assistantAvatarUrl: null });

    expect(container.querySelector(".agent-chat__suggestion")?.textContent?.trim()).toBe(
      t("chat.welcome.suggestions.whatCanYouDo"),
    );
  });
});

describe("chat model controls", () => {
  it.each([
    {
      model: { id: "gpt-5.5", name: "GPT-5.5", provider: "openai" },
      selected: "openai:work",
      expected: "Subscription · work@example.com",
      providers: [
        {
          ...authStatus.providers[0]!,
          profileOrder: ["openai:personal"],
          profiles: [
            ...subscriptionProfiles,
            { profileId: "openai:key", type: "api_key", status: "static" },
          ],
        },
      ],
    },
    {
      selected: "google:key",
      expected: "API key",
      model: { id: "gemini", name: "Gemini", provider: "google" },
      providers: googleAuthProviders,
    },
    {
      selected: "google:oauth",
      expected: "Gemini Pro",
      model: { id: "gemini", name: "Gemini", provider: "google" },
      providers: googleAuthProviders,
    },
  ] satisfies {
    model: ModelCatalogEntry;
    selected: string | undefined;
    expected: string;
    providers: ModelAuthStatusResult["providers"];
  }[])(
    "labels the selected account after merging provider aliases ($selected)",
    async ({ model, selected, providers, expected }) => {
      const { state } = createChatHeaderState({ models: [model] });
      const container = await renderModelControls(state, {
        accountSelection: selected
          ? { kind: "personal", label: "Personal account", authProfileId: selected }
          : { kind: "automatic", label: "Automatic" },
        modelAuthStatusResult: { ts: 1, providers },
      });
      expect(
        container
          .querySelector(`[data-chat-model-provider="${model.provider}"] .chat-controls__auth-meta`)
          ?.textContent?.trim(),
      ).toBe(expected);
    },
  );

  it.each([false, true])("shows one sign-in warning (%s)", async (rowWarning) => {
    const { state } = createChatHeaderState({
      models: [
        {
          id: "gpt-5.5",
          name: "GPT-5.5",
          provider: "openai",
          ...(rowWarning ? { available: false, unavailableReason: "missing-auth" as const } : {}),
        },
      ],
    });
    const container = await renderModelControls(state, {
      modelAuthStatusResult: {
        ts: 1,
        providers: [
          {
            provider: "openai",
            displayName: "OpenAI",
            status: "expired",
            profiles: [{ profileId: "openai:expired", type: "oauth", status: "expired" }],
          },
        ],
      },
    });

    const heading = container.querySelector('[data-chat-model-provider="openai"]');
    expect(heading?.textContent?.includes("Sign-in needed")).toBe(!rowWarning);
    expect(container.querySelectorAll("[data-chat-model-auth-state]").length > 0).toBe(rowWarning);
  });

  it.each([2])(
    "identifies the selected account even before expanding %i subscription profiles",
    async (count) => {
      const profiles = subscriptionProfiles.slice(0, count).map((profile, index) =>
        Object.assign({}, profile, {
          displayName: index === 0 ? "Sign in with ChatGPT" : "Codex sign-in",
        }),
      );
      const accounts = profiles.map((profile) => ({
        authProfileId: profile.profileId,
        provider: "openai",
        label: profile.displayName,
        authType: profile.type,
        selected: false,
      }));
      const { state } = createChatHeaderState({
        models: [{ id: "gpt-5.5", name: "GPT-5.5", provider: "openai" }],
      });
      const request = vi.fn().mockResolvedValue({ profileId: "test", accounts, links: [] });
      const client = createTestGatewayClient(request);
      const container = document.createElement("div");
      const status: ModelAuthStatusResult = {
        ts: 1,
        providers: [{ ...authStatus.providers[0]!, profiles }],
      };
      const selection = {
        kind: "personal" as const,
        label: "Workspace",
        authProfileId: profiles[0]!.profileId,
      };
      await renderModelControls(
        state,
        {
          modelAuthStatusResult: status,
          renderAccountSection: (model) =>
            renderChatModelAccountControl({
              owner: state,
              client,
              ownsScope: () => true,
              selection,
              model,
              modelAuthStatusResult: status,
              disabled: false,
              onSelect: vi.fn(),
            }),
        },
        container,
      );
      const accountLabel = container.querySelector(".chat-controls__account-selection");
      expect(accountLabel?.textContent).toBe("Sign in with ChatGPT");
      container.querySelector<HTMLButtonElement>(".chat-controls__account-trigger")!.click();
      await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
      await vi.waitFor(() => {
        const rows = [...container.querySelectorAll("[data-chat-account-option]")];
        expect(rows).toHaveLength(count);
        for (const [index, row] of rows.entries()) {
          expect(row.querySelector(".chat-controls__model-option-name")?.textContent?.trim()).toBe(
            profiles[index]!.displayName,
          );
          expect(row.querySelector(".chat-controls__auth-meta")?.textContent?.trim() ?? "").toBe(
            profiles[index]!.email,
          );
          expect(row.textContent).not.toContain(profiles[index]!.profileId);
        }
      });
    },
  );

  afterEach(async () => {
    await i18n.setLocale("en");
  });

  it("retains first-match metadata and canonical labels for duplicate catalog rows", async () => {
    const { state } = createChatHeaderState({
      model: "shared",
      modelProvider: "example",
      models: [
        { id: "shared", name: "First label", provider: "example", contextWindow: 111_000 },
        { id: "shared", name: "Last label", provider: "example", contextWindow: 222_000 },
        { id: "gpt-5.5", name: "Legacy label", provider: "codex", contextWindow: 333_000 },
        { id: "gpt-5.5", name: "Canonical label", provider: "openai", contextWindow: 444_000 },
        { id: "gpt-5.5", name: "Later canonical", provider: "openai", contextWindow: 555_000 },
      ],
    });
    const container = await renderModelControls(state);

    expect(container.querySelectorAll("[data-chat-model-provider-toggle]")).toHaveLength(2);
    expect(container.querySelectorAll("[data-chat-model-option]")).toHaveLength(1);
    const shared = container.querySelector('[data-chat-model-option="example/shared"]');
    expect(shared?.textContent).toContain("Last label");
    expect(shared?.textContent).toContain("111k");
    selectModelProvider(container, "openai");
    expect(container.querySelectorAll("[data-chat-model-option]")).toHaveLength(2);
    for (const provider of ["codex", "openai"]) {
      const row = container.querySelector(`[data-chat-model-option="${provider}/gpt-5.5"]`);
      expect(row?.textContent).toContain("Canonical label");
      expect(row?.textContent).toContain("444k");
      expect(row?.textContent).not.toContain("555k");
    }
  });

  it.each([
    ["current execution", "Configured model"],
    ["previous run", "Primary"],
    ["locked unknown", "Session model"],
    ["unknown", "Default model"],
  ] as const)("keeps the saved preference visible during %s admission", async (mode, expected) => {
    const observed = mode === "current execution";
    const unidentified = mode === "locked unknown" || mode === "unknown";
    const sending = unidentified;
    const model = unidentified ? null : observed ? "shared" : "primary";
    const activeModel = observed ? "shared" : "fallback";
    const runIds = observed ? ["current-run"] : undefined;
    const { state } = createChatHeaderState({
      model,
      modelProvider: model ? "example" : null,
      models:
        model === "shared"
          ? [{ id: "shared", name: "Configured model", provider: "example" }]
          : [
              { id: "primary", name: "Primary", provider: "example" },
              {
                id: unidentified ? "default" : "fallback",
                name: unidentified ? "Default" : "Fallback",
                provider: "example",
              },
            ],
    });
    if (!sending) {
      state.chatRunId = "current-run";
      Object.assign(expectDefined(state.sessionsResult?.sessions[0], "selected session"), {
        hasActiveRun: true,
        activeRunIds: runIds,
        activeModel,
        activeModelProvider: runIds ? "fallback-provider" : "example",
      });
    }
    const trigger = getChatModelSelect(
      await renderModelControls(
        state,
        unidentified
          ? {
              sending,
              agentDefaultModel: mode === "locked unknown" ? "example/default" : "",
              sessionsResult: null,
              modelSelectionLocked: mode === "locked unknown",
            }
          : { sending },
      ),
    );
    expect(trigger.textContent).toContain(expected);
    if (!unidentified) {
      expect(trigger.dataset.chatSelectValue).toBe(`example/${model}`);
    }
    expect(trigger.getAttribute("aria-label")).toBe("Chat model: " + expected);
    expect(trigger.getAttribute("aria-busy")).toBe("false");
    expect(trigger.querySelector(".btn__spinner")).toBeNull();
    expect(trigger.querySelector(".chat-controls__inline-select-chevron svg")).not.toBeNull();
    if (!runIds) {
      if (!unidentified) {
        expect(trigger.textContent).not.toContain("Model pending");
        expect(trigger.textContent).not.toContain("Fallback");
      }
    }
  });

  it.each([false, true])(
    "preserves known selections while the catalog loads (%s)",
    async (known) => {
      const { state } = createChatHeaderState(known ? { model: "gpt-5.6-sol", models: [] } : {});
      const container = await renderModelControls(state, {
        modelCatalogState: { hasSnapshot: false, status: "loading" },
        ...(known ? { modelOverrides: { main: null } } : {}),
      });
      const trigger = getChatModelSelect(container);
      expect(trigger.getAttribute("aria-busy")).toBe("false");
      expect(container.querySelector('[data-chat-model-catalog-state="loading"]')).toBeNull();
      if (known) {
        expect(trigger.textContent).toContain("gpt-5 · openai");
        expect(trigger.getAttribute("aria-label")).toBe("Chat model: gpt-5 · openai");
        expect(container.querySelector("[data-chat-model-option]")).toBeNull();
      } else {
        expect(trigger.getAttribute("aria-disabled")).toBe("false");
        expect(trigger.textContent).not.toContain("Loading models");
        const effort = container.querySelector(".chat-controls__effort-picker");
        expect(effort?.getAttribute("aria-hidden")).toBe("true");
        expect(effort?.hasAttribute("inert")).toBe(true);
      }
    },
  );

  it("shows disabled configured models and model setup when no model has authentication", async () => {
    const { state } = createChatHeaderState({
      model: "gpt-5.6-sol",
      modelProvider: "openai",
      models: [
        {
          id: "gpt-5.6-sol",
          name: "GPT-5.6 Sol",
          provider: "openai",
          contextWindow: 1_000_000,
          available: false,
          unavailableReason: "missing-auth",
        },
        {
          id: "gpt-5.6-luna",
          name: "GPT-5.6 Luna",
          provider: "openai",
          contextWindow: 1_000_000,
          available: false,
          unavailableReason: "missing-auth",
        },
      ],
    });
    const onModelSetup = vi.fn();
    const container = await renderModelControls(state, {
      agentDefaultModel: "openai/gpt-5.6-sol",
      onModelSetup,
    });

    const options = container.querySelectorAll<HTMLElement>("[data-chat-model-option]");
    expect([...options].map((option) => option.dataset.chatModelOption)).toEqual([
      "openai/gpt-5.6-sol",
      "openai/gpt-5.6-luna",
    ]);
    expect(options[0]?.textContent).toContain("GPT-5.6 Sol");
    expect(options[0]?.textContent).toContain("Default");
    for (const option of options) {
      expect(option.getAttribute("aria-disabled")).toBe("true");
      expect(option.getAttribute("aria-label")).toContain("Sign-in needed");
      expect(option.querySelector(".chat-controls__model-option-meta")).toBeNull();
      expect(option.textContent).not.toContain("1M");
    }
    expect(container.querySelector("[data-chat-model-auth-state]")?.textContent).toContain(
      "Sign-in needed",
    );
    expect(container.querySelector('[data-chat-model-setup="true"]')?.textContent).toBe("Set up");
    container.querySelector<HTMLButtonElement>('[data-chat-model-setup="true"]')?.click();
    expect(onModelSetup).toHaveBeenCalledOnce();
  });

  it("keeps each alias's auth action tied to its own availability reason", async () => {
    const { state } = createChatHeaderState({
      model: "gpt-5.6-luna",
      modelProvider: "openai",
      models: [
        {
          id: "gpt-5.6-luna",
          name: "GPT-5.6 Luna",
          provider: "openai",
          available: false,
          unavailableReason: "missing-auth",
        },
        {
          id: "gpt-5.6-luna",
          name: "GPT-5.6 Luna",
          provider: "codex",
          available: false,
          unavailableReason: "cooldown",
        },
      ],
    });
    const onModelSetup = vi.fn();
    const onProviderSettings = vi.fn();
    const container = await renderModelControls(state, { onModelSetup, onProviderSettings });
    const cold = container.querySelector<HTMLElement>(
      '[data-chat-model-option="openai/gpt-5.6-luna"]',
    );
    const recovering = container.querySelector<HTMLElement>(
      '[data-chat-model-option="codex/gpt-5.6-luna"]',
    );
    expect(cold?.getAttribute("aria-disabled")).toBe("true");
    expect(cold?.getAttribute("aria-label")).toContain("Sign-in needed");
    expect(recovering?.getAttribute("aria-disabled")).toBe("true");
    expect(recovering?.textContent).not.toContain("Sign-in needed");
    recovering?.click();
    expect(onModelSetup).not.toHaveBeenCalled();
    cold?.click();
    expect(onModelSetup).not.toHaveBeenCalled();
    container.querySelector<HTMLButtonElement>("[data-chat-model-provider-settings]")?.click();
    expect(onProviderSettings).toHaveBeenCalledWith("openai");
    expect(onModelSetup).not.toHaveBeenCalled();
  });

  it("hides the context-window switch when the active session's model declares none", async () => {
    const { state } = createChatHeaderState({
      model: "claude-fable-5",
      modelProvider: "claude-cli",
      models: [
        {
          id: "claude-fable-5",
          name: "Claude Fable 5",
          provider: "claude-cli",
          contextWindow: 1_000_000,
          contextWindows: [
            { id: "200k", label: "200K", contextWindow: 200_000 },
            { id: "1m", label: "1M", contextWindow: 1_000_000 },
          ],
          contextWindowDefault: "1m",
        },
      ],
    });
    const session = state.sessionsResult?.sessions[0];
    if (!state.sessionsResult || !session) {
      throw new Error("Expected session fixture");
    }
    state.sessionsResult = {
      ...state.sessionsResult,
      defaults: {
        ...state.sessionsResult.defaults,
        contextWindow: "1m",
        contextWindowDefault: "1m",
        contextWindows: state.chatModelCatalog[0]?.contextWindows,
      },
      sessions: [{ ...session, model: "gpt-5.6-luna", modelProvider: "openai" }],
    };
    const container = await renderModelControls(state, {});
    const picker = container.querySelector<HTMLDetailsElement>(".chat-controls__model-picker");
    if (!picker) {
      throw new Error("Expected model picker");
    }
    picker.open = true;
    picker.dispatchEvent(new Event("toggle"));

    expect(container.querySelector(".chat-controls__context-trigger")).toBeNull();
    expect(container.querySelector("[data-chat-model-context-badge]")).toBeNull();
  });

  it("keeps a session pin unchanged when its matching default needs authentication", async () => {
    const model = "gpt-5";
    const { state } = createChatHeaderState({
      model,
      modelProvider: "openai",
      modelOverrideSource: "user",
      models: [
        {
          id: model,
          name: "GPT-5",
          provider: "openai",
          available: false,
          unavailableReason: "missing-auth" as const,
        },
        ...createOpenAiModelCatalog(),
      ],
    });
    const onModelSelect = vi.fn(async () => true);
    const onModelSetup = vi.fn();
    const container = await renderModelControls(state, { onModelSelect, onModelSetup });
    document.body.append(container);
    const defaultRow = container.querySelector<HTMLElement>(
      `[data-chat-model-option="openai/${model}"]`,
    );
    expect(defaultRow?.dataset.chatModelDefault).toBe("true");
    expect(defaultRow?.getAttribute("aria-selected")).toBe("true");
    expect(defaultRow?.getAttribute("aria-disabled")).toBe("true");
    defaultRow?.click();
    expect(onModelSelect).not.toHaveBeenCalled();
    expect(onModelSetup).not.toHaveBeenCalled();
    container.remove();
  });

  it.each([
    ["an implicit default runtime change", false, "openclaw", undefined, true],
    ["a pending same-model switch", true, "codex", "codex", false],
    ["a different session runtime", false, "openclaw", "codex", false],
    ["missing session runtime provenance", false, undefined, "codex", false],
  ] as const)(
    "does not pair a stale session budget with %s",
    async (_name, modelSwitching, sessionRuntimeId, optionRuntimeId, implicitDefault) => {
      const { state } = createChatHeaderState({
        model: "gpt-5.6-sol",
        modelProvider: "openai",
        models: [
          {
            id: "gpt-5.6-sol",
            name: "GPT-5.6 Sol",
            provider: "openai",
            contextWindow: 1_050_000,
            ...(optionRuntimeId
              ? { agentRuntime: { id: optionRuntimeId, source: "model" as const } }
              : {}),
          },
        ],
      });
      state.sessionsResult = createSessionsResultFromRows([
        {
          key: "main",
          kind: "direct",
          updatedAt: 1,
          model: "gpt-5.6-sol",
          modelProvider: "openai",
          ...(sessionRuntimeId
            ? { agentRuntime: { id: sessionRuntimeId, source: "session" as const } }
            : {}),
          contextTokens: 272_000,
        },
      ]);
      if (implicitDefault) {
        state.sessionsResult.defaults = {
          modelProvider: "openai",
          model: "gpt-5.6-sol",
          contextTokens: 1_000_000,
          agentRuntime: { id: "codex", source: "implicit" },
        };
      }
      const container = await renderModelControls(
        state,
        implicitDefault
          ? {}
          : {
              modelOverrides: { main: "openai/gpt-5.6-sol" },
              modelSwitching,
            },
      );
      const option = container.querySelector<HTMLButtonElement>(
        '[data-chat-model-option="openai/gpt-5.6-sol"]',
      );
      expect(option?.querySelector(".chat-controls__model-option-meta")?.textContent).toBe("1M");
      if (optionRuntimeId) {
        expect(option?.getAttribute("aria-label")).toContain("Codex");
      }
      if (implicitDefault) {
        expect(option?.textContent).not.toContain("272k active");
      }
    },
  );

  it("uses the session provider for slash-containing raw model ids", async () => {
    const { state } = createChatHeaderState();
    state.chatModelCatalog = [
      {
        id: "google/gemma-4-26b-a4b-it",
        name: "Gemma 4",
        provider: "google",
        agentRuntime: { id: "openclaw", source: "implicit" },
      },
      {
        id: "google/gemma-4-26b-a4b-it",
        name: "Gemma 4",
        provider: "openrouter",
        contextWindow: 1_000_000,
        agentRuntime: { id: "openclaw", source: "implicit" },
      },
    ];
    state.sessionsResult = createSessionsListResult({
      model: "google/gemma-4-26b-a4b-it",
      modelProvider: "openrouter",
      defaultsModel: "google/gemma-4-26b-a4b-it",
      defaultsProvider: "openrouter",
    });
    state.sessionsResult.sessions[0]!.agentRuntime = {
      id: "openclaw",
      source: "implicit",
    };
    state.sessionsResult.sessions[0]!.contextTokens = 272_000;
    const container = await renderModelControls(state);

    const providerButtons = Array.from(
      container.querySelectorAll<HTMLButtonElement>("[data-chat-model-provider-toggle]"),
    );
    expect(providerButtons.map((button) => button.getAttribute("aria-label"))).toEqual(
      expect.arrayContaining(["Google AI Studio", "OpenRouter"]),
    );
    selectModelProvider(container, "google");
    expect(
      container.querySelector<HTMLElement>('[data-chat-model-provider-group="google"]')
        ?.textContent,
    ).toContain("Gemma 4");
    selectModelProvider(container, "openrouter");
    expect(
      container.querySelector<HTMLElement>('[data-chat-model-provider-group="openrouter"]')
        ?.textContent,
    ).toContain("272k active · 1M max");
  });

  it("uses selected global session model and speed instead of agent defaults", async () => {
    const { state } = createChatHeaderState({
      model: "gpt-default",
      modelProvider: "openai",
      models: [
        { id: "gpt-default", name: "Default GPT", provider: "openai" },
        { id: "gpt-session", name: "Session GPT", provider: "openai" },
      ],
    });
    state.sessionsResult = createSessionsListResult({
      defaultsModel: "gpt-default",
      defaultsProvider: "openai",
      model: "gpt-session",
      modelProvider: "openai",
      modelOverrideSource: "user",
    });
    const selectedSession = expectDefined(state.sessionsResult.sessions[0], "selected session");
    selectedSession.key = "global";
    selectedSession.kind = "global";
    selectedSession.fastMode = true;
    selectedSession.effectiveFastMode = true;

    const container = await renderModelControls(state, {
      agentDefaultModel: "openai/gpt-default",
      sessionKey: "agent:work:main",
      selectedSession,
    });

    expect(getChatModelSelect(container).dataset.chatSelectValue).toBe("openai/gpt-session");
    expect(
      container
        .querySelector('[data-chat-thinking-select="true"]')
        ?.getAttribute("data-chat-fast-mode"),
    ).toBe("true");
  });

  it("uses a unique catalog provider before an unrelated stale session hint", async () => {
    const { state } = createChatHeaderState({
      model: "moonshotai/kimi-k2.5",
      modelProvider: "zai",
      models: [
        {
          id: "moonshotai/kimi-k2.5",
          name: "Kimi K2.5",
          provider: "nvidia",
        },
      ],
    });
    const container = await renderModelControls(state, {
      modelOverrides: { main: "moonshotai/kimi-k2.5" },
    });

    const providers = Array.from(
      container.querySelectorAll<HTMLButtonElement>("[data-chat-model-provider]"),
    ).map((button) => button.dataset.chatModelProvider);
    expect(providers).toContain("nvidia");
    expect(providers).not.toContain("zai");
    expect(
      container.querySelector<HTMLElement>('[data-chat-model-provider-group="nvidia"]')?.hidden,
    ).toBe(false);
  });

  it("applies model, reasoning, and speed for the session that opened the picker", async () => {
    const { state } = createReasoningHeaderState({
      models: createOpenAiModelCatalog(),
    });
    const onModelSelect = vi.fn(async () => true);
    const onThinkingSelect = vi.fn(async () => true);
    const onFastModeSelect = vi.fn(async () => true);
    const container = await renderModelControls(state, {
      onFastModeSelect,
      onModelSelect,
      onThinkingSelect,
    });

    const modelOption = expectDefined(
      container.querySelector<HTMLElement>(
        '[data-chat-model-option]:not([data-chat-model-option=""])[aria-selected="false"]',
      ),
      "unselected model option",
    );
    expect(modelOption.getAttribute("role")).toBe("option");
    modelOption.click();
    expect(onModelSelect).toHaveBeenCalledWith(
      modelOption.dataset.chatModelOption,
      "main",
      undefined,
    );

    await import("./components/chat-effort-picker-panel.tsx");
    await waitForSolid(() => expect(getThinkingSlider(container)).toBeInstanceOf(HTMLInputElement));
    const slider = getThinkingSlider(container);
    if (slider) {
      slider.value = "0";
      slider.dispatchEvent(new Event("input", { bubbles: true }));
      expect(slider.getAttribute("aria-valuetext")).toBe("Low");
      expect(getThinkingReasoningValueLabel(container)).toBe("Low");
      slider.dispatchEvent(new Event("change", { bubbles: true }));
      expect(getThinkingReasoningValueLabel(container)).toBe("High");

      slider.value = "0";
      slider.dispatchEvent(new Event("input", { bubbles: true }));
      slider.dispatchEvent(new Event("pointercancel"));
      expect(slider.value).toBe(String(getThinkingSliderValues(container).indexOf("high")));
      expect(getThinkingReasoningValueLabel(container)).toBe("High");
    }
    expect(onThinkingSelect).toHaveBeenCalledWith("low", "main");

    const speedToggle = container.querySelector<HTMLButtonElement>('[data-chat-speed-option="on"]');
    expect(speedToggle).toBeInstanceOf(HTMLButtonElement);
    await waitForFast(() => expect(speedToggle?.disabled).toBe(false));
    speedToggle?.click();
    expect(onFastModeSelect).toHaveBeenCalledWith("on", "main");
  });

  it("orders model-dependent patches after a pending model switch", async () => {
    const modelPatch = createDeferred<SessionPatchResult | null>();
    const thinkingUpdate = createDeferred<SessionPatchResult | null>();
    const patches: Array<Record<string, unknown>> = [];
    const patchResult: SessionPatchResult = {
      ok: true,
      path: "",
      key: "main",
      entry: { sessionId: "main" },
    };
    const host = createSettingsLaneHost(
      async (_key: string, patch: Record<string, unknown>, options?: SessionPatchOptions) => {
        if (options?.waitFor) {
          await options.waitFor;
        }
        patches.push(patch);
        if (Object.hasOwn(patch, "model")) {
          return modelPatch.promise;
        }
        if (Object.hasOwn(patch, "thinkingLevel")) {
          return thinkingUpdate.promise;
        }
        return patchResult;
      },
    );

    const modelSwitch = switchChatModel(host, "openai/gpt-5.6-sol");
    const thinkingPatch = switchChatSetting(host, { kind: "thinkingLevel", value: "ultra" });
    const fastModePatch = switchChatSetting(host, { kind: "fastMode", value: "on" });
    const laterModelSwitch = switchChatModel(host, "google/gemini-3-pro");

    expect(patches).toEqual([{ model: "openai/gpt-5.6-sol" }]);
    modelPatch.resolve(patchResult);
    await expect(modelSwitch).resolves.toBe(true);
    await waitForFast(() => expect(patches).toHaveLength(2));
    expect(patches.at(-1)).toEqual({ thinkingLevel: "ultra" });
    thinkingUpdate.resolve(patchResult);
    await expect(thinkingPatch).resolves.toBe(true);
    await waitForFast(() => expect(patches).toHaveLength(4));
    await expect(Promise.all([fastModePatch, laterModelSwitch])).resolves.toEqual([true, true]);
    expect(patches.at(-1)).toEqual({ model: "google/gemini-3-pro" });
    expect(patches).toEqual([
      { model: "openai/gpt-5.6-sol" },
      { thinkingLevel: "ultra" },
      { fastMode: true },
      { model: "google/gemini-3-pro" },
    ]);
  });

  it("keeps reconciliation inside the session settings lane", async () => {
    const reconciliationStarted = createDeferred();
    const releaseReconciliation = createDeferred();
    const patches: Array<Record<string, unknown>> = [];
    const patchResult: SessionPatchResult = {
      ok: true,
      path: "",
      key: "main",
      entry: { sessionId: "main" },
    };
    const host = createSettingsLaneHost(
      async (_key: string, patch: Record<string, unknown>, options?: SessionPatchOptions) => {
        if (options?.waitFor) {
          await options.waitFor;
        }
        patches.push(patch);
        reconciliationStarted.resolve();
        await releaseReconciliation.promise;
        return patchResult;
      },
    );

    const modelSwitch = switchChatModel(host, "openai/gpt-5.6-sol");
    await reconciliationStarted.promise;
    const thinkingPatch = switchChatSetting(host, { kind: "thinkingLevel", value: "ultra" });
    await Promise.resolve();
    expect(patches).toEqual([{ model: "openai/gpt-5.6-sol" }]);

    releaseReconciliation.resolve();
    await expect(Promise.all([modelSwitch, thinkingPatch])).resolves.toEqual([true, true]);
    expect(patches).toEqual([{ model: "openai/gpt-5.6-sol" }, { thinkingLevel: "ultra" }]);
  });

  it("validates queued settings independently after a model switch fails", async () => {
    const modelPatch = createDeferred<SessionPatchResult | null>();
    const patches: Array<Record<string, unknown>> = [];
    const host = createSettingsLaneHost(
      async (_key: string, patch: Record<string, unknown>, options?: SessionPatchOptions) => {
        if (options?.waitFor) {
          await options.waitFor;
        }
        patches.push(patch);
        return modelPatch.promise;
      },
    );

    const modelSwitch = switchChatModel(host, "openai/gpt-5.6-sol");
    const thinkingPatch = switchChatSetting(host, { kind: "thinkingLevel", value: "ultra" });
    modelPatch.resolve(null);

    await expect(modelSwitch).resolves.toBe(false);
    await expect(thinkingPatch).resolves.toBe(false);
    expect(patches).toEqual([{ model: "openai/gpt-5.6-sol" }, { thinkingLevel: "ultra" }]);
  });

  it.each([
    { sessionKey: "global", keepsVisibleOwner: false },
    { sessionKey: "agent:work:main", keepsVisibleOwner: true },
  ])(
    "keeps model errors bound to the captured conversation ($sessionKey)",
    async ({ sessionKey, keepsVisibleOwner }) => {
      const modelPatch = createDeferred<null>();
      const { state } = createChatHeaderState();
      const sessions = state.sessions;
      const patch = vi.spyOn(sessions, "patch").mockImplementation(async () => modelPatch.promise);
      const host = {
        ...state,
        assistantAgentId: "work",
        agentsList: { defaultId: "main", mainKey: "main", scope: "global" },
        sessionKey,
        chatModelCatalog: [],
        chatModelSwitchPromises: {},
        chatError: null,
        sessions,
        sessionsResult: createSessionsResultFromRows([
          {
            key: sessionKey,
            kind: "direct",
            updatedAt: 1,
            model: "gpt-agent-a-old",
            modelProvider: "openai",
          },
        ]),
      } satisfies Parameters<typeof switchChatModel>[0];

      const switching = switchChatModel(host, "openai/gpt-agent-a-new");
      await waitForFast(() => expect(patch).toHaveBeenCalledOnce());
      host.assistantAgentId = "main";
      modelPatch.reject(new Error("agent A patch failed"));

      await expect(switching).resolves.toBe(false);
      if (keepsVisibleOwner) {
        expect(host.lastError).toContain("agent A patch failed");
        expect(host.chatError).toContain("agent A patch failed");
      } else {
        expect(host.lastError ?? null).toBeNull();
        expect(host.chatError ?? null).toBeNull();
      }
    },
  );

  it("keeps the newest speed selection when an older patch fails late", async () => {
    const firstSent = createDeferred<boolean>();
    const secondSent = createDeferred<boolean>();
    const pendingPatches: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
    const operations: Promise<boolean>[] = [];
    let canonical: GatewaySessionRow = {
      key: "main",
      agentId: "main",
      sessionId: "main",
      kind: "direct",
      updatedAt: 1,
      fastMode: false,
      effectiveFastMode: false,
    };
    const host = makeChatHost({
      sessionKey: "main",
      hello: {
        ...sessionMutationGatewayHello(),
        snapshot: {
          sessionDefaults: {
            defaultAgentId: "main",
            mainKey: "main",
            mainSessionKey: "agent:main:main",
          },
        },
      },
      sessionsResult: createSessionsResultFromRows([canonical]),
      requestHandlers: {
        "sessions.list": () => createSessionsResultFromRows([canonical]),
        "sessions.patch": (params: Record<string, unknown>) => {
          const fastMode = params.fastMode;
          if (typeof fastMode !== "boolean") {
            throw new Error("Expected the speed race to send a boolean fastMode");
          }
          return new Promise<SessionPatchResult>((resolve, reject) => {
            pendingPatches.push({
              resolve: () => {
                canonical = {
                  ...canonical,
                  fastMode,
                  effectiveFastMode: fastMode,
                  updatedAt: (canonical.updatedAt ?? 0) + 1,
                };
                resolve({
                  ok: true,
                  path: "",
                  key: "main",
                  entry: { sessionId: "main", fastMode, updatedAt: canonical.updatedAt ?? 1 },
                });
              },
              reject,
            });
            (pendingPatches.length === 1 ? firstSent : secondSent).resolve(fastMode);
          });
        },
      },
    });
    const projectSessions = (state: typeof host.sessions.state) => {
      host.sessionsResult = state.result;
      host.sessionsResultAgentId = state.agentId;
    };
    projectSessions(host.sessions.state);
    const stop = host.sessions.subscribe(projectSessions);
    onTestFinished(async () => {
      stop();
      host.sessions.dispose();
      for (const patch of pendingPatches) {
        patch.resolve();
      }
      await Promise.allSettled(operations);
    });

    const first = switchChatSetting(host, { kind: "fastMode", value: "on" });
    operations.push(first);
    // The first write can load the mutation runtime. Wait for dispatch before racing it.
    await expect(
      awaitGateBeforeSettlement(firstSent.promise, first, "Speed on skipped sessions.patch"),
    ).resolves.toBe(true);
    expect(pendingPatches).toHaveLength(1);
    const second = switchChatSetting(host, { kind: "fastMode", value: "off" });
    operations.push(second);

    pendingPatches[0]?.reject(new Error("boom"));
    await expect(first).resolves.toBe(false);
    await expect(
      awaitGateBeforeSettlement(secondSent.promise, second, "Speed off skipped sessions.patch"),
    ).resolves.toBe(false);
    expect(pendingPatches).toHaveLength(2);
    pendingPatches[1]?.resolve();
    await expect(second).resolves.toBe(true);

    const row = host.sessionsResult?.sessions.find((entry) => entry.key === "main");
    expect(row?.fastMode).toBe(false);
  });

  it.each([false, true])(
    "keeps an unanchored thinking default visible with missing session=%s",
    async (omitSessionFromList) => {
      const { state, request } = createChatHeaderState(
        omitSessionFromList
          ? {
              defaultsThinkingDefault: "adaptive",
              omitSessionFromList,
            }
          : { model: "gemma4:hermes-e4b", modelProvider: "ollama", thinkingDefault: "adaptive" },
      );
      const owner = omitSessionFromList
        ? expectDefined(state.sessionsResult, "sessions").defaults
        : expectDefined(state.sessionsResult?.sessions[0], "session");
      owner.thinkingLevels = ["off", "minimal", "low", "medium", "high"].map((id) => ({
        id,
        label: id,
      }));
      const container = await renderModelControls(state);
      expect(getChatThinkingValue(getThinkingSelect(container))).toBe("");
      await waitForSolid(() => expect(getThinkingReasoningValueLabel(container)).toBe("Adaptive"));
      if (!omitSessionFromList) {
        expect(getThinkingSliderValues(container)).not.toContain("adaptive");
        const slider = getThinkingSlider(container);
        expect(slider?.classList.contains("chat-controls__reasoning-range--unanchored")).toBe(true);
        slider?.click();
        await waitForFast(() =>
          expect(request).toHaveBeenCalledWith("sessions.patch", {
            key: "main",
            thinkingLevel: "off",
          }),
        );
      }
    },
  );

  it.each([false, true])(
    "selects a single thinking level only when not inherited (%s)",
    async (inherited) => {
      const { state, request } = createChatHeaderState();
      const thinkingLevels = [{ id: "adaptive", label: "adaptive" }];
      state.sessionsResult = inherited
        ? createSessionsListResult({
            model: "gpt-5",
            modelProvider: "openai",
            defaultsThinkingDefault: "adaptive",
            defaultsThinkingLevels: thinkingLevels,
          })
        : createSessionsResultFromRows([
            {
              key: "main",
              kind: "direct",
              modelProvider: "openai",
              model: "gpt-5",
              thinkingLevels,
              updatedAt: 1,
            },
          ]);
      const container = await renderModelControls(state);
      getThinkingSlider(container);
      await waitForSolid(() =>
        expect(container.querySelector('[data-chat-thinking-option="adaptive"]')).not.toBeNull(),
      );
      expect(getThinkingSlider(container)).toBeNull();
      const only = container.querySelector<HTMLButtonElement>(
        '[data-chat-thinking-option="adaptive"]',
      );
      expect(only).toBeInstanceOf(HTMLButtonElement);
      expect(only?.getAttribute("aria-pressed")).toBe(String(inherited));
      only?.click();
      if (inherited) {
        expect(request).not.toHaveBeenCalled();
      } else {
        await waitForFast(() =>
          expect(request).toHaveBeenCalledWith("sessions.patch", {
            key: "main",
            thinkingLevel: "adaptive",
          }),
        );
      }
    },
  );
});

describe("right-click Reply", () => {
  const escape = () =>
    new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  const replyTarget = { messageId: "msg-1", text: "quoted", senderLabel: "User" };
  const renderReply = (overrides: Partial<ChatProps> = {}) =>
    renderChatView({ replyTarget, ...overrides });

  function dispatchContextMenu(target: EventTarget): MouseEvent {
    const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    target.dispatchEvent(event);
    return event;
  }

  function getContextMenuAction(name: string): HTMLButtonElement {
    const matches = [
      ...document.querySelectorAll<HTMLButtonElement>(
        '.chat-reply-context-menu button[role="menuitem"]',
      ),
    ].filter((button) => button.textContent?.trim() === name);
    expect(matches).toHaveLength(1);
    const button = expectDefined(matches[0], `${name} context-menu action`);
    expect(button.getAttribute("aria-label")).toBeNull();
    expect(button.getAttribute("aria-labelledby")).toBeNull();
    return button;
  }

  async function renderChatBubble(
    chatOverrides: Partial<ChatProps> = {},
    bubbleOverrides: Parameters<typeof appendChatBubble>[1] = {},
  ) {
    const container = renderChatView(chatOverrides);
    await waitForElement(container, ".chat-thread-inner");
    return { container, ...appendChatBubble(container, bubbleOverrides) };
  }

  it.each([false, true])(
    "keeps context actions tied to message ownership and active run=%s",
    async (working) => {
      const onRewindMessage = working ? vi.fn() : vi.fn().mockResolvedValue(true);
      const onForkMessage = vi.fn();
      const onCopy = vi.fn();
      const { bubble, group } = await renderChatBubble(
        {
          onRewindMessage,
          onForkMessage,
          ...(working ? { canAbort: true, runActive: true } : { onSetReply: vi.fn() }),
        },
        {
          entryId: "persisted-user",
          groupClass: "chat-group user",
          ...(working ? {} : { messageId: "message-1", text: "hello" }),
        },
      );
      if (!working) {
        group.dataset.chatRowKey = "group:user:persisted";
      }

      dispatchContextMenu(bubble);
      if (working) {
        expect(getContextMenuAction("Rewind to here").disabled).toBe(true);
        expect(getContextMenuAction("Fork from here").disabled).toBe(true);
        expect(getContextMenuAction("Rewind to here").closest("openclaw-tooltip")?.content).toBe(
          "Rewind is unavailable while the agent is working",
        );
        return;
      }

      const labels = [...document.querySelectorAll(".chat-reply-context-menu button")].map(
        (button) => button.textContent?.trim(),
      );
      expect(labels).toEqual(["Reply", "Rewind to here", "Copy as markdown", "Fork from here"]);
      getContextMenuAction("Fork from here").click();
      expect(onForkMessage).toHaveBeenCalledWith("persisted-user");

      group.className = "chat-group assistant";
      appendMessageActionFixture(group, "message-0");
      appendMessageActionFixture(group, "message-1", onCopy);
      dispatchContextMenu(bubble);
      expect(
        [...document.querySelectorAll(".chat-reply-context-menu button")].map((button) =>
          button.textContent?.trim(),
        ),
      ).toEqual(["Reply", "Copy as markdown"]);
      expect(
        document.querySelector('.chat-reply-context-menu [aria-label="Reply to message"] svg'),
      ).toBeNull();

      group.className = "chat-group user chat-group--peer chat-group--inter-session";
      dispatchContextMenu(bubble);
      expect(
        [...document.querySelectorAll(".chat-reply-context-menu button")].map((button) =>
          button.textContent?.trim(),
        ),
      ).toEqual(["Reply", "Copy as markdown"]);

      dispatchContextMenu(bubble);
      getContextMenuAction("Copy as markdown").click();
      expect(onCopy).toHaveBeenCalledOnce();
      expect(group.isConnected).toBe(true);
    },
  );

  it("copies commentary without offering Reply for another bubble's frame actions", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const onSetReply = vi.fn();
    const { bubble, group } = await renderChatBubble(
      { onSetReply },
      { messageId: "commentary", text: "Intermediate commentary" },
    );
    appendMessageActionFixture(group, "terminal");
    group.dataset.chatRowKey = 'agent-run:["run-1","send:send-1"]';

    const event = dispatchContextMenu(bubble);

    expect(event.defaultPrevented).toBe(true);
    expect(
      [...document.querySelectorAll(".chat-reply-context-menu button")].map((button) =>
        button.textContent?.trim(),
      ),
    ).toEqual(["Copy as markdown"]);
    getContextMenuAction("Copy as markdown").click();
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith("Intermediate commentary"));
    expect(onSetReply).not.toHaveBeenCalled();
  });

  it("dismisses an inline confirmation before opening the reply context menu", async () => {
    const container = renderChatView({ onSetReply: vi.fn() });
    await waitForElement(container, ".chat-thread-inner");
    document.body.appendChild(container);
    const section = container.querySelector<HTMLElement>(".chat")!;
    const confirmationOwner = document.createElement("span");
    confirmationOwner.className = "chat-confirm-wrap";
    const confirmationTrigger = document.createElement("button");
    confirmationOwner.appendChild(confirmationTrigger);
    section.appendChild(confirmationOwner);
    window.localStorage.removeItem("openclaw:skip-rewind-confirm");
    chatMessageConfirmation.openChatRewindConfirmation(confirmationTrigger, vi.fn());
    const confirmation = document.querySelector<HTMLElement>(".chat-confirm-popover");
    const { bubble } = appendChatBubble(container, { text: "open message actions" });

    try {
      expect(confirmation?.isConnected).toBe(true);
      dispatchContextMenu(bubble);

      expect(confirmation?.isConnected).toBe(false);
      expect(document.querySelector(".chat-reply-context-menu")).not.toBeNull();
    } finally {
      chatMessageConfirmation.dismissConfirmedActionPopovers(confirmationOwner);
      confirmationOwner.remove();
      container.remove();
    }
  });

  it("keeps Reply and composer focus available when the pane rerenders with its menu open", async () => {
    const onSetReply = vi.fn();
    const transcript = createTestTranscript();
    const messages = [
      nativeMessage("user", "hello world", 1, {
        id: "msg-stable-1",
        senderId: "profile-user",
        senderName: "User",
        senderIdentity: { type: "profile", id: "profile-user" },
      }),
    ];
    const container = renderChatView({ onSetReply, transcript, messages });
    const bubble = await waitForElement(container, ".chat-bubble");
    document.body.appendChild(container);
    transcript.start();

    try {
      dispatchContextMenu(bubble);

      const menu = document.querySelector(".chat-reply-context-menu");
      expect(menu).not.toBeNull();
      renderChatInto(container, { onSetReply, transcript, messages, draft: "A draft update" });
      menu!.querySelector("button")!.click();

      expect(onSetReply).toHaveBeenCalledTimes(1);
      const target = itemAt(
        itemAt(onSetReply.mock.calls, 0, "reply callback call"),
        0,
        "reply target",
      );
      expect(target.sourceMessageId).toBe("msg-stable-1");
      expect(target.text).toBe("hello world");
      expect(target.senderLabel).toBe("User");
      expect(document.activeElement).toBe(
        container.querySelector(".agent-chat__composer-combobox textarea"),
      );
    } finally {
      transcript.dispose();
      disposeChatView(container);
      container.remove();
    }
  });

  it.each(["linked image", "streaming", "absent callback"] as const)(
    "keeps the native context menu for %s",
    async (mode) => {
      const { bubble } = await renderChatBubble(
        mode === "linked image"
          ? { onSetReply: vi.fn() }
          : mode === "absent callback"
            ? {
                messages: [{ role: "user", content: "hello", timestamp: 1 }],
              }
            : {},
        mode === "absent callback"
          ? {}
          : { text: mode === "streaming" ? "still streaming" : "hello world" },
      );
      let target: HTMLElement = bubble;
      if (mode === "linked image") {
        const preview = bubble.appendChild(document.createElement("div"));
        const link = document.createElement("a");
        link.href = "https://example.com";
        link.append(
          Object.assign(document.createElement("img"), { src: "/example.png", alt: "Example" }),
        );
        preview.append(link);
        target = expectDefined(preview.querySelector("img"), "linked image");
      } else if (mode === "streaming") {
        bubble.classList.add("streaming");
      }
      expect(dispatchContextMenu(target).defaultPrevented).toBe(false);
      expect(document.querySelector(".chat-reply-context-menu")).toBeNull();
    },
  );

  it.each(["Escape", "owner reset"] as const)(
    "dismisses portaled Rewind confirmation through %s",
    async (mode) => {
      const flushFrames = stubAnimationFrames();
      const removeDocumentListener = vi.spyOn(document, "removeEventListener");
      const removeWindowListener = vi.spyOn(window, "removeEventListener");
      const onRewindMessage = vi.fn();
      const { bubble } = await renderChatBubble(
        { paneId: "pane-a", onRewindMessage },
        { entryId: "persisted-user", groupClass: "chat-group user", text: "hello" },
      );
      dispatchContextMenu(bubble);
      flushFrames();
      const rewindButton = getContextMenuAction("Rewind to here");
      expect(rewindButton).toBeInstanceOf(HTMLButtonElement);
      rewindButton.click();
      flushFrames();
      if (mode === "Escape") {
        const cancel = document.querySelector<HTMLButtonElement>(".chat-confirm-popover__cancel");
        expect(cancel).toBeInstanceOf(HTMLButtonElement);
        expect(document.activeElement).toBe(cancel);
        const confirmationEscape = escape();
        cancel!.dispatchEvent(confirmationEscape);
        expect(confirmationEscape.defaultPrevented).toBe(true);
        expect(document.querySelector(".chat-confirm-popover")).toBeNull();
        expect(document.querySelector(".chat-reply-context-menu")).not.toBeNull();
        expect(document.activeElement).toBe(rewindButton);
        document.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
      } else {
        resetThreadPresentation("pane-b");
        expect(document.querySelector(".chat-reply-context-menu")).not.toBeNull();
        expect(document.querySelector(".chat-confirm-popover")).not.toBeNull();
        resetThreadPresentation("pane-a");
        expect(document.querySelector(".chat-confirm-popover")).toBeNull();
        expect(onRewindMessage).not.toHaveBeenCalled();
        expect(removeDocumentListener).toHaveBeenCalledWith("click", expect.any(Function), true);
        expect(removeWindowListener).toHaveBeenCalledWith("keydown", expect.any(Function), true);
      }
      expect(document.querySelector(".chat-reply-context-menu")).toBeNull();
    },
  );

  it("dismisses the reply context menu before a later context menu opens", async () => {
    const flushFrames = stubAnimationFrames();
    const { bubble } = await renderChatBubble({ onSetReply: vi.fn() }, { text: "hello world" });
    dispatchContextMenu(bubble);
    flushFrames();
    expect(document.querySelector(".chat-reply-context-menu")).not.toBeNull();

    dispatchContextMenu(document.body);

    expect(document.querySelector(".chat-reply-context-menu")).toBeNull();
  });

  it("renders a dismissible reply preview without splitting an emoji at the limit", async () => {
    const onClearReply = vi.fn();
    const container = renderReply({
      replyTarget: {
        messageId: "msg-emoji",
        text: "x".repeat(119) + "🧠tail",
        senderLabel: "User",
      },
      onClearReply,
    });
    await vi.dynamicImportSettled();
    const preview = await waitForElement(container, ".chat-reply-preview__text");
    expect(preview.textContent).toBe(`${"x".repeat(119)}...`);
    container.querySelector<HTMLButtonElement>(".chat-reply-preview__dismiss")!.click();
    expect(onClearReply).toHaveBeenCalledTimes(1);
  });

  it.each(["isComposing", "keyCode229", "rerendered-live"])(
    "preserves the reply and draft for %s Escape before deliberate reply clearing and abort",
    async (mode) => {
      const draft = "Keep this reply draft";
      const quote = "Keep this quoted message";
      const pane = createReplyPane(`reply-${mode}`, draft, quote);
      try {
        document.body.append(pane.container);
        pane.redraw();
        const textarea = getComposerTextarea(pane.container);
        textarea.focus();
        expect(document.activeElement).toBe(textarea);
        expect(textarea.value).toBe(draft);
        const preview = await waitForElement(pane.container, ".chat-reply-preview__text");
        expect(preview.textContent).toBe(quote);
        const updatesBeforeComposition = pane.redraw.mock.calls.length;
        if (mode === "rerendered-live") {
          textarea.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
          expect(pane.redraw).toHaveBeenCalledTimes(updatesBeforeComposition);
        }
        const visibleDraft = mode === "rerendered-live" ? `${draft} composing` : draft;
        if (mode === "rerendered-live") {
          textarea.value = visibleDraft;
          textarea.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing: true }));
          flush();
          pane.redraw();
          expect(pane.onDraftChange).not.toHaveBeenCalled();
        }
        const event = new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
          isComposing: mode === "isComposing",
          keyCode: mode === "keyCode229" ? 229 : 0,
        });
        textarea.dispatchEvent(event);

        expect(event.defaultPrevented).toBe(false);
        expect(getComposerTextarea(pane.container)).toBe(textarea);
        expect(textarea.value).toBe(visibleDraft);
        expect(document.activeElement).toBe(textarea);
        expect(pane.host.draft).toBe(draft);
        expect(pane.host.replyTarget?.text).toBe(quote);
        expect(pane.container.querySelector(".chat-reply-preview__text")?.textContent).toBe(quote);
        expect(pane.onClearReply).not.toHaveBeenCalled();
        expect(pane.onSend).not.toHaveBeenCalled();
        expect(pane.onAbort).not.toHaveBeenCalled();

        if (mode === "rerendered-live") {
          textarea.blur();
          textarea.focus();
        }
        expect(pane.host.draft).toBe(visibleDraft);
        const clear = escape();
        textarea.dispatchEvent(clear);
        expect(clear.defaultPrevented).toBe(true);
        expect(pane.onClearReply).toHaveBeenCalledOnce();
        expect(pane.host.replyTarget).toBeNull();
        expect(pane.container.querySelector(".chat-reply-preview")).toBeNull();
        expect(pane.onAbort).not.toHaveBeenCalled();
        expect(getComposerTextarea(pane.container)).toBe(textarea);
        expect(textarea.value).toBe(visibleDraft);
        expect(document.activeElement).toBe(textarea);

        const abort = escape();
        textarea.dispatchEvent(abort);
        expect(abort.defaultPrevented).toBe(true);
        expect(pane.onAbort).toHaveBeenCalledOnce();
        expect(pane.onClearReply).toHaveBeenCalledOnce();
        expect(pane.onSend).not.toHaveBeenCalled();
        expect(pane.host.draft).toBe(visibleDraft);
        expect(getComposerTextarea(pane.container)).toBe(textarea);
        expect(textarea.value).toBe(visibleDraft);
        expect(document.activeElement).toBe(textarea);
      } finally {
        pane.dispose();
      }
    },
  );

  it("keeps a composing reply isolated from Escape in another pane", async () => {
    const paneA = createReplyPane("reply-pane-a", "Draft A", "Quote A");
    const paneB = createReplyPane("reply-pane-b", "Draft B", "Quote B");
    try {
      document.body.append(paneA.container, paneB.container);
      paneA.redraw();
      paneB.redraw();
      await waitForElement(paneA.container, ".chat-reply-preview:not([role])");
      const textareaA = getComposerTextarea(paneA.container);
      const textareaB = getComposerTextarea(paneB.container);
      textareaA.focus();
      textareaA.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      const escapeB = escape();
      textareaB.dispatchEvent(escapeB);

      expect(escapeB.defaultPrevented).toBe(true);
      expect(paneB.onClearReply).toHaveBeenCalledOnce();
      expect(paneB.host.replyTarget).toBeNull();
      expect(paneB.container.querySelector(".chat-reply-preview")).toBeNull();
      const escapeA = escape();
      textareaA.dispatchEvent(escapeA);
      expect(escapeA.defaultPrevented).toBe(false);
      expect(paneA.onClearReply).not.toHaveBeenCalled();
      expect(paneA.host.replyTarget?.text).toBe("Quote A");
      expect(paneA.container.querySelector(".chat-reply-preview__text")?.textContent).toBe(
        "Quote A",
      );
      for (const [pane, textarea, draft] of [
        [paneA, textareaA, "Draft A"],
        [paneB, textareaB, "Draft B"],
      ] as const) {
        expect(getComposerTextarea(pane.container)).toBe(textarea);
        expect(textarea.value).toBe(draft);
        expect(pane.host.draft).toBe(draft);
        expect(pane.onSend).not.toHaveBeenCalled();
        expect(pane.onAbort).not.toHaveBeenCalled();
      }
      expect(document.activeElement).toBe(textareaA);
    } finally {
      paneA.dispose();
      paneB.dispose();
    }
  });

  it("adds Copy for an intersecting selection without changing the unselected menu", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const container = renderChatView({ onSetReply: vi.fn() });
    await waitForElement(container, ".chat-thread-inner");
    const section = container.querySelector<HTMLElement>(".chat");
    expect(section).not.toBeNull();

    const { bubble, group } = appendChatBubble(container, {
      messageId: "msg-1",
      text: "selectable text",
    });
    bubble.textContent = "selectable text";
    const otherBubble = document.createElement("div");
    otherBubble.className = "chat-bubble";
    otherBubble.dataset.messageText = "other text";
    otherBubble.textContent = "other text";
    group.append(otherBubble);

    const bubbleText = expectDefined(bubble.firstChild, "bubble text node");
    const otherText = expectDefined(otherBubble.firstChild, "other bubble text node");
    let selectedRange = document.createRange();
    selectedRange.setStart(bubbleText, 0);
    selectedRange.setEnd(otherText, otherText.textContent?.length ?? 0);
    const mockSelection = {
      isCollapsed: false,
      rangeCount: 1,
      getRangeAt: () => selectedRange,
      toString: () => "selectable",
    } as unknown as Selection;
    vi.spyOn(window, "getSelection").mockReturnValue(mockSelection);

    const selectedEvent = dispatchContextMenu(bubble);

    expect(selectedEvent.defaultPrevented).toBe(true);
    expect(
      [...document.querySelectorAll(".chat-reply-context-menu button")].map((button) =>
        button.textContent?.trim(),
      ),
    ).toEqual(["Copy", "Reply", "Copy as markdown"]);
    getContextMenuAction("Copy").click();
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith("selectable"));

    selectedRange = document.createRange();
    selectedRange.selectNodeContents(otherBubble);
    const disjointEvent = dispatchContextMenu(bubble);

    expect(disjointEvent.defaultPrevented).toBe(true);
    expect(
      [...document.querySelectorAll(".chat-reply-context-menu button")].map((button) =>
        button.textContent?.trim(),
      ),
    ).toEqual(["Reply", "Copy as markdown"]);
  });
});

describe("chat transcript rendering cache", () => {
  it.each(["history", "stream", "continuation"] as const)(
    "opens images and workspace files and applies embed policy in %s",
    async (surface) => {
      const imageSource = "data:image/png;base64,cG5n";
      const widgetUrl = "https://example.test/widget";
      const text = [
        `![Synthetic preview](${imageSource})`,
        "[Read file](reports/result.md:17)",
        `[embed url="${widgetUrl}" title="Synthetic widget" /]`,
      ].join("\n\n");
      const message = {
        role: "assistant",
        content: surface === "history" ? text : "Interim answer",
        timestamp: 1,
      };
      const group: MessageGroup = {
        kind: "group",
        key: "group:assistant:media",
        role: "assistant",
        visibleContent: "text",
        messages: [createMessageEntry("message:assistant:media", message)],
        timestamp: 1,
        isStreaming: false,
      };
      const streamPart = {
        kind: "stream" as const,
        key: "stream:media:live",
        text,
        startedAt: 2,
        isStreaming: true,
      };
      vi.spyOn(chatThread, "buildCachedChatItems").mockReturnValue(
        surface === "history" ? [group] : surface === "stream" ? [streamPart] : [group, streamPart],
      );
      const onOpenImage = vi.fn();
      const onRequestOpenImage = vi.fn(() => 7);
      const onOpenWorkspaceFile = vi.fn();
      const container = createComposerContainer();
      const props = {
        sessionKey: "agent:media:main",
        currentAgentId: "current",
        fullMessageAgentId: "media",
        resourceBasePath: "/resources",
        embedSandboxMode: "strict" as const,
        canAbort: true,
        runActive: true,
        messages: surface === "stream" ? [] : [message],
        stream: surface === "history" ? null : text,
        onOpenImage,
        onRequestOpenImage,
        onOpenWorkspaceFile,
      };
      renderChatInto(container, { ...props, allowExternalEmbedUrls: false });
      await vi.dynamicImportSettled();
      const frame = await waitForSolid(() =>
        expectDefined(container.querySelector("iframe"), "blocked widget frame"),
      );
      expect(frame.getAttribute("src")).toBeNull();
      expect(frame.getAttribute("sandbox")).toBe("");

      renderChatInto(container, { ...props, allowExternalEmbedUrls: true });
      expect(container.querySelector("iframe")?.getAttribute("src")).toBe(widgetUrl);
      expect(container.querySelector("iframe")?.getAttribute("sandbox")).toBe("");
      requireElement(container, ".markdown-inline-image-button", "image control").dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true }),
      );
      await expectInlineImageOpened(onOpenImage, imageSource, 7);
      expect(onRequestOpenImage).toHaveBeenCalledOnce();
      requireElement(container, "a.markdown-file-link", "workspace file link").dispatchEvent(
        new MouseEvent("click", { bubbles: true }),
      );
      expect(onOpenWorkspaceFile).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ path: "reports/result.md", line: 17 }),
      );
    },
  );
});
