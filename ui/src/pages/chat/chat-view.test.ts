/* @vitest-environment jsdom */

import { expectDefined } from "@openclaw/normalization-core";
import { createComponent, createSignal } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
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
import { RealtimeTalkLevelSignal } from "./talk/level.ts";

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

  it.each([
    [true, "", "report.png: Downscaled."],
    [true, "Your report.", "report.png: Downscaled. Your report."],
    [true, "x".repeat(476), "report.png: Downscaled. " + "x".repeat(476)],
    [true, "x".repeat(477), "Downscaled. " + "x".repeat(477)],
    [false, "Your report.", "Your report."],
    [false, "", ""],
  ] as const)(
    "announces image resize status once (downscaled=%s, prose=%s)",
    async (downscaled, prose, expected) => {
      const transcript = createTestTranscript();
      const container = createComposerContainer();
      const existing = { role: "user", content: "Send the report" };
      renderChatInto(container, { transcript, messages: [existing] });
      await waitForElement(container, ".chat-virtual-row");
      const reply = { role: "assistant", messageId: "image-reply", runId: "report-run" };
      const pending = {
        ...reply,
        content: [{ type: "text", text: `${prose}\nMEDIA:/media/outbound/report.png` }],
      };
      renderChatInto(container, {
        transcript,
        messages: [existing, pending],
        runId: "report-run",
        runActive: true,
      });
      expect(container.querySelector(".chat-transcript-announcement")?.textContent).toBe("");
      renderChatInto(container, { transcript, messages: [existing, { ...pending }] });
      expect(container.querySelector(".chat-transcript-announcement")?.textContent).toBe("");
      const content = [
        ...(prose ? [{ type: "text", text: prose }] : []),
        { type: "image", artifactId: "report", alt: "report.png", downscaled },
        ...(downscaled
          ? [{ type: "text", text: "[Image warning] resized", openclawDownscaleNotice: true }]
          : []),
      ];
      renderChatInto(container, {
        transcript,
        messages: [existing, { ...reply, content }],
      });
      expect(container.querySelector(".chat-transcript-announcement")?.textContent).toBe(expected);
    },
  );

  it.each([undefined, "Your report.", "Your report.\nMEDIA:/media/outbound/report.png"])(
    "announces a backup, the reply prose once and the resize status (stream=%j)",
    async (streamed) => {
      const transcript = createTestTranscript();
      const container = createComposerContainer();
      const existing = { role: "user", content: "Send the report" };
      renderChatInto(container, { transcript, messages: [existing] });
      await waitForElement(container, ".chat-virtual-row");
      const region = expectDefined(
        container.querySelector(".chat-transcript-announcement"),
        "transcript live region",
      );
      const reply = { role: "assistant", messageId: "image-reply", runId: "run" };
      const pending = { ...reply, content: "Your report.\nMEDIA:/media/outbound/report.png" };
      const active = {
        transcript,
        runId: "run",
        runActive: true,
        startupStatus: {
          state: "status",
          phase: "fallback",
          runId: "run",
          seq: 2,
          fallbackModel: "example/backup",
        },
      } as const;
      renderChatInto(container, { ...active, messages: [existing] });
      expect(region.textContent).toContain("example/backup");
      if (streamed) {
        renderChatInto(container, { ...active, messages: [existing], stream: streamed });
        expect(region.textContent).toContain("Your report.");
      }
      const announced = region.firstChild;
      renderChatInto(container, { ...active, messages: [existing, pending] });
      expect(region.firstChild).toBe(announced);
      const content = [
        { type: "text", text: "Your report." },
        { type: "image", artifactId: "report", alt: "report.png", downscaled: true },
        { type: "text", text: "[Image warning] resized", openclawDownscaleNotice: true },
      ];
      renderChatInto(container, { transcript, messages: [existing, { ...reply, content }] });
      expect(region.textContent).toBe(
        streamed ? "report.png: Downscaled." : "report.png: Downscaled. Your report.",
      );
    },
  );

  it("keeps the answer when the same prose was streamed by an earlier run", async () => {
    const transcript = createTestTranscript();
    const container = createComposerContainer();
    const existing = { role: "user", content: "Send the report" };
    renderChatInto(container, { transcript, messages: [existing] });
    await waitForElement(container, ".chat-virtual-row");
    const region = expectDefined(
      container.querySelector(".chat-transcript-announcement"),
      "transcript live region",
    );
    renderChatInto(container, {
      transcript,
      messages: [existing],
      runId: "first-run",
      runActive: true,
      stream: "Your report.",
    });
    expect(region.textContent).toBe("Your report.");
    renderChatInto(container, { transcript, messages: [existing] });
    const content = [
      { type: "text", text: "Your report." },
      { type: "image", artifactId: "report", alt: "report.png", downscaled: true },
    ];
    renderChatInto(container, {
      transcript,
      messages: [existing, { role: "assistant", runId: "second-run", content }],
    });
    expect(region.textContent).toBe("report.png: Downscaled. Your report.");
  });

  it("budgets the resize status without prose already announced from the stream", async () => {
    const transcript = createTestTranscript();
    const container = createComposerContainer();
    const existing = { role: "user", content: "Send the files" };
    renderChatInto(container, { transcript, messages: [existing] });
    await waitForElement(container, ".chat-virtual-row");
    const region = expectDefined(
      container.querySelector(".chat-transcript-announcement"),
      "transcript live region",
    );
    renderChatInto(container, {
      transcript,
      messages: [existing],
      runId: "run",
      runActive: true,
      stream: "Done.",
    });
    expect(region.textContent).toBe("Done.");
    const labels = ["a".repeat(101), "b".repeat(101), "c".repeat(101)].map((name) => name + ".pdf");
    const content = [
      { type: "text", text: "Done." },
      { type: "image", artifactId: "report", alt: "report.png", downscaled: true },
      ...labels.map((label) => ({
        type: "attachment_error",
        attachment: { code: "file-not-found", kind: "document", label },
      })),
    ];
    renderChatInto(container, {
      transcript,
      messages: [existing, { role: "assistant", runId: "run", content }],
    });
    const failures = labels
      .map((label) => label + ": Not sent. File not found. Check the path and try again.")
      .join(" ");
    expect(failures.length).toBe(488);
    expect(region.textContent).toBe(failures + " Downscaled.");
  });

  it.each([undefined, "unrelated-run"])(
    "announces completed media prose without a later image update (active run: %s)",
    async (runId) => {
      const transcript = createTestTranscript();
      const container = createComposerContainer();
      const existing = { role: "user", content: "Send the chart" };
      renderChatInto(container, { transcript, messages: [existing] });
      await waitForElement(container, ".chat-virtual-row");
      const reply = {
        role: "assistant",
        runId: "inject-chart",
        content: "Your chart.\nMEDIA:https://example.com/chart.png",
      };
      renderChatInto(container, {
        transcript,
        messages: [existing, reply],
        runActive: Boolean(runId),
        runId,
      });
      expect(container.querySelector(".chat-transcript-announcement")?.textContent).toBe(
        "Your chart.",
      );
    },
  );

  it.each([
    ["Partial result", false, "Downscaled. Partial result"],
    [
      "Partial result",
      true,
      "missing.pdf: Not sent. File not found. Check the path and try again. Downscaled. Partial result",
    ],
    ["", false, "Downscaled."],
    ["x".repeat(600), false, "Downscaled. " + "x".repeat(488)],
  ] as const)("summarizes oversized resize notices (case %#)", async (prose, failed, expected) => {
    const transcript = createTestTranscript();
    const container = createComposerContainer();
    const existing = { role: "user", content: "Send the files" };
    renderChatInto(container, { transcript, messages: [existing] });
    await waitForElement(container, ".chat-virtual-row");
    const content = [
      ...(prose ? [{ type: "text", text: prose }] : []),
      ...["a", "b"].map((name) => ({
        type: "image",
        artifactId: name,
        alt: name.repeat(241) + ".png",
        downscaled: true,
      })),
      ...(failed
        ? [
            {
              type: "attachment_error",
              attachment: { code: "file-not-found", kind: "document", label: "missing.pdf" },
            },
          ]
        : []),
    ];
    renderChatInto(container, { transcript, messages: [existing, { role: "assistant", content }] });
    expect(container.querySelector(".chat-transcript-announcement")?.textContent).toBe(expected);
  });

  it.each([
    [99, "Downscaled", true],
    [100, "Downscaled", false],
    [105, "Downscaled", false],
    [99, "Herunterskaliert", false],
  ] as const)(
    "reserves room for the answer after named failures (case %#)",
    async (lastLength, status, fits) => {
      const translate = i18n.t.bind(i18n);
      const spy = vi
        .spyOn(i18n, "t")
        .mockImplementation((key, params) =>
          key === "chat.imageLightbox.downscaledBadge" ? status : translate(key, params),
        );
      try {
        const transcript = createTestTranscript();
        const container = createComposerContainer();
        const existing = { role: "user", content: "Send the files" };
        renderChatInto(container, { transcript, messages: [existing] });
        await waitForElement(container, ".chat-virtual-row");
        const labels = ["a".repeat(101), "b".repeat(101), "c".repeat(lastLength - 4)].map(
          (name) => name + ".pdf",
        );
        const content = [
          { type: "text", text: "Done." },
          { type: "image", artifactId: "report", alt: "report.png", downscaled: true },
          ...labels.map((label) => ({
            type: "attachment_error",
            attachment: { code: "file-not-found", kind: "document", label },
          })),
        ];
        renderChatInto(container, {
          transcript,
          messages: [existing, { role: "assistant", content }],
        });
        const failures = labels
          .map((label) => label + ": Not sent. File not found. Check the path and try again.")
          .join(" ");
        expect(container.querySelector(".chat-transcript-announcement")?.textContent).toBe(
          failures + (fits ? ` ${status}.` : "") + " Done.",
        );
      } finally {
        spy.mockRestore();
      }
    },
  );

  it("keeps attachment failures and prose alongside a media directive", async () => {
    const transcript = createTestTranscript();
    const container = createComposerContainer();
    const existing = { role: "user", content: "Send both files" };
    renderChatInto(container, { transcript, messages: [existing] });
    await waitForElement(container, ".chat-virtual-row");
    const content = [
      { type: "text", text: "Partial result\nMEDIA:/media/outbound/report.png" },
      {
        type: "attachment_error",
        attachment: { code: "file-not-found", kind: "document", label: "missing.pdf" },
      },
    ];
    renderChatInto(container, { transcript, messages: [existing, { role: "assistant", content }] });
    expect(container.querySelector(".chat-transcript-announcement")?.textContent).toBe(
      "missing.pdf: Not sent. File not found. Check the path and try again. Partial result",
    );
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
          createMessageEntry("user:attachment-run", {
            role: "user",
            content: "Send the attachment",
            __openclaw: {
              id: "user:attachment-run",
              idempotencyKey: "attachment-run:user",
            },
          }),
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

        buildItems.mockReturnValue([
          ...items.slice(0, -1),
          { ...reply, messages: [createMessageEntry(`assistant:long-${index}`, mixed)] },
        ]);
        renderChatInto(container, { transcript, messages: [mixed] });
        expect(container.querySelector(".chat-transcript-announcement")?.textContent).toBe(
          announcement,
        );
      }
      expect(mixedAnnouncement).toBe(
        "settings.toml: Not sent. OpenClaw can’t attach this file type. If the file is saved in this session, download it from Files, or ask the agent for a ZIP containing the original file. Partial result",
      );
    },
  );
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
    expect(container.querySelector(".agent-chat__run-status")).toBeNull();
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
      selectedSession: createContextUsageSessions().sessions[0],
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
      "shows active model-switch progress over the previous run's terminal status",
      {
        runStatus: {
          phase: "done" as const,
          runId: "run-previous",
          sessionKey: "main",
          occurredAt: 1_000,
        },
        queue: [createPendingSend({ createdAt: 999, sendState: "waiting-model" })],
      },
      "Preparing model",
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
      expect(container.querySelector(".agent-chat__run-status")).toBeNull();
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
      } else {
        expect(trigger.querySelector(".chat-controls__model-trigger-skeleton")).toBeNull();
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
      expect(trigger.querySelector(".chat-controls__model-trigger-skeleton")).toBeNull();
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
    await waitForFast(() => expect(pendingPatches).toHaveLength(1));
    const second = switchChatSetting(host, { kind: "fastMode", value: "off" });
    operations.push(second);

    pendingPatches[0]?.reject(new Error("boom"));
    await expect(first).resolves.toBe(false);
    await waitForFast(() => expect(pendingPatches).toHaveLength(2));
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
      {
        role: "user",
        content: "hello world",
        timestamp: 1,
        __openclaw: {
          id: "msg-stable-1",
          senderId: "profile-user",
          senderName: "User",
          senderIdentity: { type: "profile", id: "profile-user" },
        },
      },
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
