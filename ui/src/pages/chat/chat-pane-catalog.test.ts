/* @vitest-environment jsdom */

import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type {
  SessionCatalogProfileRelation,
  SessionCatalogSession,
  SessionCatalogTranscriptItem,
  SessionsCatalogReadResult,
} from "../../../../packages/gateway-protocol/src/index.js";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { i18n } from "../../i18n/index.ts";
import {
  captureI18nStateForTesting,
  createI18nManagerForTesting,
} from "../../i18n/lib/translate.test-support.ts";
import { extractToolCardsCached } from "../../lib/chat/tool-cards.ts";
import * as downloads from "../../lib/download.ts";
import { buildCatalogSessionKey, type CatalogSessionKey } from "../../lib/sessions/catalog-key.ts";
import type { SessionCapability } from "../../lib/sessions/index.ts";
import { visibleSessionMatches } from "../../lib/sessions/navigation.ts";
import { createApplicationContextProvider } from "../../test-helpers/application-context.ts";
import {
  createGatewayBrowserClientFixture,
  createSessionContext,
} from "./chat-application-context.test-support.ts";
import { catalogList } from "./chat-pane-catalog.test-support.ts";
import { createRefreshChatPane } from "./chat-pane-history.test-support.ts";
import { consumePaneSessionHandoff } from "./chat-pane-shared.ts";
import { createTestChatPane } from "./chat-pane.test-support.ts";
import { beginChatSending } from "./chat-send-state.ts";
import * as chatThreadBuild from "./chat-thread-build.ts";
import { renderChatPropsInto } from "./chat-view.test-helpers.ts";
import {
  flushDeferredRowPrune,
  installTranscriptDomMocks,
  resetTranscriptTestDom,
} from "./components/chat-transcript.test-support.ts";

const catalogKey = {
  catalogId: "codex",
  hostId: "gateway:local",
  threadId: "thread-101",
} satisfies CatalogSessionKey;
const catalogSession: SessionCatalogSession = {
  threadId: catalogKey.threadId,
  status: "idle",
  archived: false,
  canContinue: true,
  canArchive: true,
};

function createCatalogPane(request: ReturnType<typeof vi.fn>, key = catalogKey, connected = false) {
  const client = { request } as unknown as GatewayBrowserClient;
  const sessions = {} as SessionCapability;
  const fixture = createTestChatPane({ client, sessions });
  const { pane } = fixture;
  Object.defineProperty(pane, "isConnected", { configurable: true, value: false });
  pane.sessionKey = buildCatalogSessionKey(key, "main");
  fixture.state.sessionKey = pane.sessionKey;
  Object.defineProperty(pane, "isConnected", { configurable: true, value: connected });
  return { ...fixture, client, key, sessions };
}

async function startCatalogRead(relation?: SessionCatalogProfileRelation) {
  const read = createDeferred<SessionsCatalogReadResult>();
  const request = vi
    .fn()
    .mockResolvedValueOnce(catalogList(catalogKey, [catalogSession]))
    .mockImplementationOnce(() => read.promise);
  const { pane, state, key } = createCatalogPane(request, catalogKey, true);
  state.assistantAgentId = "main";
  pane.catalogProfileRelation = relation;
  const pending = pane.loadCatalogSession(key, false);
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
  const finish = () => {
    read.resolve({ ...key, items: [{ id: "u1", type: "userMessage", text: "Answer" }] });
    return pending;
  };
  return { pane, state, finish };
}

function createCatalogContinuationPane(request: ReturnType<typeof vi.fn>) {
  const fixture = createCatalogPane(request, catalogKey, true);
  const { pane, state } = fixture;
  state.chatMessage = "Continue the original catalog conversation";
  state.handleChatDraftChange = vi.fn((draft: string) => {
    state.chatMessage = draft;
  });
  state.handleSendChat = vi.fn(async () => undefined);
  pane.history.catalogSession = { ...catalogSession };
  pane.onPaneSessionChange = vi.fn();
  return fixture;
}

async function startContinuation() {
  const continued = createDeferred<{ sessionKey: string }>();
  const request = vi.fn(() => continued.promise);
  const fixture = createCatalogContinuationPane(request);
  fixture.state.assistantAgentId = "main";
  const { chatMessage, chatAttachments } = fixture.state;
  const pending = fixture.pane.continueCatalogSession(fixture.key);
  await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
  return { ...fixture, request, continued, pending, chatMessage, chatAttachments };
}

function expectNoContinuation({ pane, state }: ReturnType<typeof createCatalogContinuationPane>) {
  expect(pane.onPaneSessionChange).not.toHaveBeenCalled();
  expect(state.handleChatDraftChange).not.toHaveBeenCalled();
  expect(state.handleSendChat).not.toHaveBeenCalled();
  expect(state.chatSending).toBe(false);
}

describe("chat pane catalog", () => {
  it("decodes a catalog attachment once when the reader asks for it", async () => {
    const digest = "sha256:" + "f".repeat(64);
    const file = { name: "brief.pdf", sizeBytes: 8, mimeType: "application/pdf", digest };
    const data = "JVBERi0xLjA=";
    const request = vi
      .fn()
      .mockResolvedValueOnce(catalogList(catalogKey, [catalogSession]))
      .mockResolvedValueOnce({ ...catalogKey, items: [], attachments: [file] })
      .mockResolvedValueOnce({ ...catalogKey, items: [], downloadedAttachment: { digest, data } });
    const { pane } = createCatalogPane(request, catalogKey, true);
    using decode = vi.spyOn(Uint8Array, "fromBase64");
    using save = vi.spyOn(downloads, "downloadBlobFile").mockImplementation(() => {});
    await pane.loadCatalogSession(catalogKey, false);
    expect(decode).not.toHaveBeenCalled();
    await pane.downloadCatalogAttachment(
      expectDefined(pane.history.catalogAttachments?.[0], "PDF"),
    );
    expect(decode).toHaveBeenCalledExactlyOnceWith(data);
    expect(save).toHaveBeenCalledExactlyOnceWith(file.name, expect.any(Blob));
    await expect(save.mock.calls[0]![1].text()).resolves.toBe("%PDF-1.0");
  });

  it("localizes the source handoff gate and clears it after handoff", async () => {
    onTestFinished(captureI18nStateForTesting());
    const localized = "原始发布者必须在原始会话中运行移交命令，才能在此继续。";
    const manager = createI18nManagerForTesting(async () => ({
      chat: { catalog: { sourceHandoffRequired: localized } },
    }));
    await manager.setLocale("zh-CN");
    const translate = vi.spyOn(i18n, "t").mockImplementation(manager.t.bind(manager));
    onTestFinished(() => translate.mockRestore());
    const { pane, state } = createRefreshChatPane(createGatewayBrowserClientFixture());
    Object.defineProperty(pane, "isConnected", { configurable: true, value: false });
    pane.sessionKey = state.sessionKey = buildCatalogSessionKey(catalogKey, "main");
    pane.history.catalogSession = {
      ...catalogSession,
      canContinue: false,
      continuationUnavailableReasonCode: "source-handoff-required",
      continuationUnavailableReason: "Untranslated source explanation.",
    };

    pane.render();
    expect(pane.chatProps?.disabledReason).toBe(localized);

    pane.history.catalogSession.canContinue = true;
    pane.render();
    expect(pane.chatProps?.disabledReason).toBeNull();
  });

  it("shows provider-neutral English for an external source handoff", () => {
    const { pane, state } = createRefreshChatPane(createGatewayBrowserClientFixture());
    Object.defineProperty(pane, "isConnected", { configurable: true, value: false });
    const key = { catalogId: "fictional-notebook", hostId: "fixture-gateway", threadId: "fixture" };
    pane.sessionKey = state.sessionKey = buildCatalogSessionKey(key, "main");
    pane.history.catalogSession = {
      ...catalogSession,
      threadId: key.threadId,
      canContinue: false,
      canArchive: false,
      continuationUnavailableReasonCode: "source-handoff-required",
      continuationUnavailableReason: "This fictional source has its own explanation.",
    };

    pane.render();

    expect(pane.chatProps?.disabledReason).toBe("Read-only until the source hands off this chat.");
  });

  it("preserves provider explanations without a known localization code", () => {
    const { pane, state } = createRefreshChatPane(createGatewayBrowserClientFixture());
    Object.defineProperty(pane, "isConnected", { configurable: true, value: false });
    pane.sessionKey = state.sessionKey = buildCatalogSessionKey(catalogKey, "main");
    pane.history.catalogSession = {
      ...catalogSession,
      canContinue: false,
      continuationUnavailableReason: "Release this source before continuing.",
    };

    pane.render();
    expect(pane.chatProps?.disabledReason).toBe("Release this source before continuing.");
  });

  it("does not dispatch a continuation after its owner changes during action loading", async () => {
    const held = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    vi.doMock("./chat-pane-catalog-continuation.runtime.ts", async (importOriginal) => {
      started.resolve();
      await held.promise;
      return importOriginal();
    });
    const request = vi.fn();
    const fixture = createCatalogContinuationPane(request);
    const pending = fixture.pane.continueCatalogSession(fixture.key);
    onTestFinished(async () => {
      fixture.pane.connectionGeneration += 1;
      held.resolve();
      vi.doUnmock("./chat-pane-catalog-continuation.runtime.ts");
      await pending;
    });
    await started.promise;
    fixture.pane.connectionGeneration += 1;
    held.resolve();
    await pending;
    expect(request).not.toHaveBeenCalled();
    expectNoContinuation(fixture);
  });

  it("reuses catalog history while admitting an older page", async () => {
    installTranscriptDomMocks();
    onTestFinished(resetTranscriptTestDom);
    const { pane, state, context } = createRefreshChatPane(createGatewayBrowserClientFixture());
    const sessionKey = buildCatalogSessionKey(catalogKey, "main");
    Object.defineProperty(pane, "isConnected", { configurable: true, value: false });
    pane.sessionKey = state.sessionKey = sessionKey;
    Object.defineProperty(pane, "isConnected", { configurable: true, value: true });
    const now = Date.now();
    pane.receiveQuestionEvent({
      event: "question.requested",
      payload: {
        id: "catalog-question",
        sessionKey,
        agentId: "main",
        createdAtMs: now,
        expiresAtMs: now + 60_000,
        status: "pending",
        questions: [
          {
            questionId: "confirm",
            header: "Confirm",
            question: "Unrelated live question",
            options: [],
          },
        ],
      },
    });
    state.chatSessionApprovalQueue = [
      {
        id: "catalog-approval",
        kind: "exec",
        request: { command: "Unrelated live approval", sessionKey },
        createdAtMs: now,
        expiresAtMs: now + 60_000,
      },
    ];
    Object.assign(context, {
      overlays: {
        snapshot: { approvalQueue: state.chatSessionApprovalQueue },
        decideApproval: vi.fn(),
      },
    });
    const messages = [
      { role: "user", content: "Saved catalog question", timestamp: 2, messageId: "user" },
      { role: "assistant", content: "Saved catalog answer", timestamp: 3, messageId: "answer" },
    ];
    Object.assign(pane.history, { catalogMessages: messages, catalogLoading: false });
    state.settings = { ...state.settings, chatShowToolCalls: true };
    state.chatVerboseLevel = "full";
    state.chatToolMessages = [
      { role: "toolResult", toolName: "read", content: "Unrelated live tool", toolCallId: "live" },
    ];
    const container = document.body.appendChild(createApplicationContextProvider(context));
    const build = vi.spyOn(chatThreadBuild, "buildChatItems");
    const draw = () => {
      pane.render();
      renderChatPropsInto(
        container,
        expectDefined(pane.chatProps, "rendered catalog props"),
        context,
      );
    };

    draw();
    await flushDeferredRowPrune();
    expect(container.textContent).toContain("Saved catalog answer");
    expect(container.textContent).not.toContain("Unrelated live tool");
    expect(container.querySelector(".chat-question-panel, .chat-inline-approval")).toBeNull();
    draw();
    expect(build).toHaveBeenCalledOnce();

    Object.assign(pane.history, {
      catalogMessages: [
        { role: "assistant", content: "Older catalog answer", timestamp: 1, messageId: "older" },
        ...messages,
      ],
    });
    draw();
    expect(build).toHaveBeenCalledTimes(2);
    await flushDeferredRowPrune();
    expect(container.textContent).toContain("Saved catalog answer");
    expect(container.textContent).not.toContain("Unrelated live tool");
  });
  it("finds continuation metadata on a later catalog page", async () => {
    const key = catalogKey;
    const selectedSession: SessionCatalogSession = {
      ...catalogSession,
      sourceHomeId: "source-home-a",
    };
    const request = vi
      .fn()
      .mockResolvedValueOnce(catalogList(key, [], { nextCursor: "page-2" }))
      .mockResolvedValueOnce(catalogList(key, [selectedSession], { nextCursor: "page-2" }))
      .mockResolvedValueOnce({ hostId: key.hostId, threadId: key.threadId, items: [] });
    const { pane } = createCatalogPane(request);
    Object.defineProperty(pane, "isConnected", { configurable: true, value: true });

    await pane.loadCatalogSession(key, false);

    expect(request).toHaveBeenNthCalledWith(
      2,
      "sessions.catalog.list",
      {
        agentId: "main",
        catalogId: key.catalogId,
        hostIds: [key.hostId],
        limitPerHost: 100,
        cursors: { [key.hostId]: "page-2" },
      },
      { signal: expect.any(AbortSignal) },
    );
    expect(request).toHaveBeenNthCalledWith(
      3,
      "sessions.catalog.read",
      {
        agentId: "main",
        catalogId: key.catalogId,
        hostId: key.hostId,
        threadId: key.threadId,
        sourceHomeId: "source-home-a",
        limit: 50,
      },
      { signal: expect.any(AbortSignal) },
    );
    expect(pane.history.catalogSession).toEqual(selectedSession);
  });

  it("accepts a pending read after an equivalent relationship input replaces its reference", async () => {
    const relation = { relationship: "involving", target: { type: "me" } } as const;
    const { pane, finish } = await startCatalogRead(relation);
    pane.catalogProfileRelation = structuredClone(relation);
    await expect(finish()).resolves.toBe(true);
    expect(pane.history.catalogMessages).toHaveLength(1);
    expect(pane.history.catalogLoading).toBe(false);
  });

  it("discards a catalog read when the pane owner changes", async () => {
    const { pane, state, finish } = await startCatalogRead();
    state.sessionKey = buildCatalogSessionKey(catalogKey, "other");
    pane.sessionKey = state.sessionKey;
    await expect(finish()).resolves.toBe(false);
    expect(pane.history.catalogMessages).toEqual([]);
  });

  it.each(["lookup", "transcript"] as const)(
    "retires a hidden catalog %s without clearing its successor",
    async (stage) => {
      const oldLookup = createDeferred<ReturnType<typeof catalogList>>();
      const oldPage = createDeferred<SessionsCatalogReadResult>();
      const currentPage = createDeferred<SessionsCatalogReadResult>();
      const listed = catalogList(catalogKey, [catalogSession]);
      const page = (text: string): SessionsCatalogReadResult => ({
        ...catalogKey,
        items: [{ id: text, type: "userMessage", text }],
      });
      let lists = 0;
      let pages = 0;
      let retiredSignal: AbortSignal | undefined;
      const request = vi.fn(
        (method: string, _params: unknown, options?: { signal?: AbortSignal }) => {
          if (method === "sessions.catalog.list") {
            if (lists++ === 0 && stage === "lookup") {
              retiredSignal = options?.signal;
              return oldLookup.promise;
            }
            return Promise.resolve(listed);
          }
          if (method === "sessions.catalog.read") {
            if (pages++ === 0 && stage === "transcript") {
              retiredSignal = options?.signal;
              return oldPage.promise;
            }
            return currentPage.promise;
          }
          return Promise.resolve({});
        },
      );
      const { pane, state } = createCatalogPane(request, catalogKey, true);
      onTestFinished(() => {
        oldLookup.resolve(listed);
        oldPage.resolve(page("Old"));
        currentPage.resolve(page("Current"));
      });
      const pending = pane.loadCatalogSession(catalogKey, false);
      await vi.waitFor(() => expect(retiredSignal).toBeDefined());
      pane.presented = false;
      expect(retiredSignal?.aborted).toBe(true);
      pane.presented = true;
      await vi.waitFor(() => expect(pages).toBe(stage === "lookup" ? 1 : 2));
      expect(pane.history.catalogLoading).toBe(true);
      oldLookup.resolve(listed);
      oldPage.resolve(page("Old"));
      await expect(pending).resolves.toBe(false);
      expect(pane.history.catalogLoading).toBe(true);
      expect(pane.history.catalogMessages).toEqual([]);
      currentPage.resolve(page("Current"));
      await vi.waitFor(() => expect(pane.history.catalogLoading).toBe(false));
      expect(pane.history.catalogMessages).toHaveLength(1);
      expect(state.chatError).toBeNull();
    },
  );

  it("does not spend an aborted catalog older cursor or cancel its continuation write", async () => {
    const abandoned = createDeferred<SessionsCatalogReadResult>();
    const continued = createDeferred<{ sessionKey: string }>();
    const page: SessionsCatalogReadResult = { ...catalogKey, items: [], nextCursor: "cursor-2" };
    let signal: AbortSignal | undefined;
    let reads = 0;
    const request = vi.fn(
      (method: string, _params: unknown, options?: { signal?: AbortSignal }) => {
        if (method === "sessions.catalog.continue") {
          return continued.promise;
        }
        if (method === "sessions.catalog.read") {
          signal = options?.signal;
          return reads++ === 0 ? abandoned.promise : Promise.resolve(page);
        }
        return Promise.resolve(catalogList(catalogKey, [catalogSession]));
      },
    );
    const { pane, key, state } = createCatalogContinuationPane(request);
    onTestFinished(() => {
      abandoned.resolve(page);
      continued.resolve({ sessionKey: "agent:main:continued" });
    });
    pane.history.catalogCursor = "cursor-1";
    const pending = pane.loadCatalogSession(key, true);
    const continuing = pane.continueCatalogSession(key);
    await vi.waitFor(() => expect(reads).toBe(1));
    await vi.waitFor(() =>
      expect(request.mock.calls.some(([method]) => method === "sessions.catalog.continue")).toBe(
        true,
      ),
    );
    pane.presented = false;
    expect(signal?.aborted).toBe(true);
    expect(
      request.mock.calls.find(([method]) => method === "sessions.catalog.continue")?.[2],
    ).toBeUndefined();
    abandoned.resolve(page);
    await expect(pending).resolves.toBe(false);
    expect(pane.history.catalogCursor).toBe("cursor-1");
    pane.presented = true;
    await expect(pane.loadCatalogSession(key, true)).resolves.toBe(true);
    expect(pane.history.catalogCursor).toBe("cursor-2");
    await pane.loadCatalogSession(key, false);
    continued.resolve({ sessionKey: "agent:main:continued" });
    await continuing;
    expect(pane.onPaneSessionChange).toHaveBeenCalledWith("single", "agent:main:continued");
    expect(
      consumePaneSessionHandoff(pane.context, pane.paneId, "agent:main:continued"),
    ).toMatchObject({
      draft: "Continue the original catalog conversation",
      send: expect.any(Function),
    });
    expect(state.handleSendChat).not.toHaveBeenCalled();
  });

  it("keeps raw and structured tool inputs visible without call IDs", () => {
    const { pane } = createCatalogPane(vi.fn());
    expect(
      pane.catalogItemMessage({ type: "toolCall", raw: { command: "git status --short" } }),
    ).toMatchObject({
      content: [{ type: "toolCall", arguments: "git status --short" }],
    });
    expect(
      extractToolCardsCached(
        pane.catalogItemMessage({ type: "toolResult", toolInput: { count: 2 }, text: "done" }),
      ),
    ).toMatchObject([{ args: { count: 2 }, outputText: "done", completed: true }]);
  });

  it("keeps reasoning in thinking content and omits empty placeholders", () => {
    const { pane } = createCatalogPane(vi.fn());
    expect(pane.catalogItemMessage({ type: "reasoning" })).toBeNull();
    expect(pane.catalogItemMessage({ type: "reasoning", truncated: true })).toMatchObject({
      content: [{ type: "thinking", thinking: "…" }],
      __openclaw: { catalogTruncated: true },
    });
    expect(
      pane.catalogItemMessage({ type: "reasoning", text: "Check the evidence." }),
    ).toMatchObject({
      content: [{ type: "thinking", thinking: "Check the evidence." }],
    });
  });

  it("bounds the visible preview from raw structured results without changing source data", () => {
    const output = "x".repeat(750);
    const item: SessionCatalogTranscriptItem = { type: "toolResult", raw: { result: { output } } };
    const preview = `${JSON.stringify({ output }).slice(0, 499)}…`;
    const { pane } = createCatalogContinuationPane(vi.fn());
    const original = structuredClone(item);

    expect(pane.catalogItemMessage(item)).toMatchObject({
      content: [
        {
          type: "toolResult",
          content: [{ type: "text", text: preview }],
        },
      ],
      __openclaw: { catalogTruncated: true },
    });
    expect(item).toEqual(original);
  });

  it("keeps paging when an advancing older page renders nothing new", async () => {
    const readPage: SessionsCatalogReadResult = {
      ...catalogKey,
      items: [{ id: "x1", type: "other" }],
      nextCursor: "cursor-2",
    };
    const { pane, key } = createCatalogPane(
      vi.fn(async () => readPage),
      catalogKey,
      true,
    );
    pane.history.catalogCursor = "cursor-1";
    expect(await pane.loadCatalogSession(key, true)).toBe(true);
    expect(pane.history.catalogCursor).toBe("cursor-2");
    expect(pane.history.catalogMessages).toHaveLength(0);
  });
  it.each(["draft", "attachment"])(
    "hands a continued catalog %s to the retained pane",
    async (kind) => {
      const attachmentOnly = kind === "attachment";
      const destination = attachmentOnly ? "agent:main:attachment-only" : "agent:main:continued";
      const request = vi.fn().mockResolvedValue({ sessionKey: destination });
      const { key, pane, state } = createCatalogContinuationPane(request);
      const attachment = {
        mimeType: "image/png",
        fileName: "only.png",
        dataUrl: "data:image/png;base64,BBBB",
      };
      if (attachmentOnly) {
        state.chatMessage = "";
        state.chatAttachments = [{ id: "att-2", ...attachment }];
      } else {
        pane.history.catalogSession = {
          ...pane.history.catalogSession!,
          sourceHomeId: "source-home-a",
        };
      }
      await pane.continueCatalogSession(key);
      expect(request).toHaveBeenCalledWith("sessions.catalog.continue", {
        ...key,
        agentId: "main",
        ...(!attachmentOnly ? { sourceHomeId: "source-home-a" } : {}),
      });
      expect(consumePaneSessionHandoff(pane.context, pane.paneId, destination)).toEqual({
        attachments: attachmentOnly ? [expect.objectContaining(attachment)] : [],
        draft: attachmentOnly ? expect.any(String) : "Continue the original catalog conversation",
        send: expect.any(Function),
      });
      expect(pane.onPaneSessionChange).toHaveBeenCalledWith("single", destination);
      expect(state.sessionKey).not.toBe(destination);
      expect(state.handleSendChat).not.toHaveBeenCalled();
    },
  );

  it("still ignores a continuation with no draft and no attachments", async () => {
    const request = vi.fn();
    const { key, pane, state } = createCatalogContinuationPane(request);
    state.chatMessage = "   ";
    state.chatAttachments = [];

    await pane.continueCatalogSession(key);

    expect(request).not.toHaveBeenCalled();
  });

  it("does not stage or send a continuation rejected by its logical pane", async () => {
    const request = vi.fn().mockResolvedValue({ sessionKey: "agent:main:rejected-continuation" });
    const { key, pane, state } = createCatalogContinuationPane(request);
    pane.onPaneSessionChange = vi.fn(() => false);

    await pane.continueCatalogSession(key);

    expect(
      consumePaneSessionHandoff(pane.context, pane.paneId, "agent:main:rejected-continuation"),
    ).toBeNull();
    expect(state.handleSendChat).not.toHaveBeenCalled();
    expect(state.chatSending).toBe(false);
  });

  it.each(["conversation", "pane owner", "connection epoch", "Gateway client"])(
    "does not adopt or send a catalog continuation after changing the %s",
    async (changed) => {
      const fixture = await startContinuation();
      const { key, pane, state, sessions, request, pending, continued } = fixture;
      const replacement = { request: vi.fn() } as unknown as GatewayBrowserClient;
      if (changed === "conversation" || changed === "pane owner") {
        state.sessionKey =
          changed === "conversation"
            ? "agent:main:different-conversation"
            : buildCatalogSessionKey(key, "other");
        pane.sessionKey = state.sessionKey;
        if (changed === "conversation") {
          pane.catalogLoadGeneration += 1;
        }
      } else {
        if (changed === "Gateway client") {
          state.client = replacement;
          pane.connectedClient = replacement;
          pane.context = createSessionContext(replacement, sessions);
        }
        pane.connectionGeneration += 1;
        state.connectionEpoch = pane.connectionGeneration;
      }
      const draft = `Draft after changing the ${changed}`;
      state.chatMessage = draft;
      continued.resolve({ sessionKey: "agent:main:stale-continuation" });
      await pending;
      expectNoContinuation(fixture);
      expect(state.chatMessage).toBe(draft);
      if (changed === "pane owner") {
        expect(request).toHaveBeenCalledWith("sessions.catalog.continue", {
          ...key,
          agentId: "main",
        });
      } else if (changed === "conversation") {
        expect(state.sessionKey).toBe("agent:main:different-conversation");
      } else if (changed === "Gateway client") {
        expect(state.client).toBe(replacement);
      }
    },
  );

  it("does not keep another conversation busy while a catalog continuation is pending", async () => {
    const { pane, state, continued, pending } = await startContinuation();
    onTestFinished(async () => {
      continued.resolve({ sessionKey: "agent:main:stale-continuation" });
      await pending;
    });
    expect(state.chatSending).toBe(true);
    pane.sessionKey = "agent:main:different-conversation";
    pane.synchronizeInputs({ sessionKey: true });
    expect(state.sessionKey).toBe("agent:main:different-conversation");
    expect(state.chatSending).toBe(false);
    continued.resolve({ sessionKey: "agent:main:stale-continuation" });
    await pending;
    expect(state.chatSending).toBe(false);
  });

  it("does not clear a newer scoped send when a stale catalog continuation resolves", async () => {
    const { pane, state, continued, pending } = await startContinuation();
    state.sessionKey = "agent:main:different-conversation";
    pane.sessionKey = state.sessionKey;
    pane.catalogLoadGeneration += 1;
    const sendingSessionKey = state.sessionKey;
    const finishSending = beginChatSending(
      state,
      () => visibleSessionMatches(state, sendingSessionKey, undefined),
      { sessionKey: sendingSessionKey },
    );
    const sendingScope = state.chatSendingScopeKey;
    continued.resolve({ sessionKey: "agent:main:stale-continuation" });
    await pending;

    expect(state.handleSendChat).not.toHaveBeenCalled();
    expect(state.chatSendingScopeKey).toBe(sendingScope);
    expect(state.chatSending).toBe(true);
    finishSending();
    expect(state.chatSending).toBe(false);
  });

  it("allows only the latest overlapping catalog continuation to adopt and send", async () => {
    const { key, pane, state, request, continued, pending } = await startContinuation();
    const second = createDeferred<{ sessionKey: string }>();
    request.mockReturnValueOnce(second.promise);
    state.chatMessage = "Only send the latest catalog draft";
    const currentContinuation = pane.continueCatalogSession(key);
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    continued.resolve({ sessionKey: "agent:main:stale-continuation" });
    await pending;

    expect(state.handleSendChat).not.toHaveBeenCalled();
    expect(state.chatSending).toBe(true);

    second.resolve({ sessionKey: "agent:main:latest-continuation" });
    await currentContinuation;

    expect(pane.onPaneSessionChange).toHaveBeenCalledOnce();
    expect(
      consumePaneSessionHandoff(pane.context, pane.paneId, "agent:main:latest-continuation"),
    ).toEqual({
      attachments: [],
      draft: "Only send the latest catalog draft",
      send: expect.any(Function),
    });
    expect(state.handleSendChat).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "scopes catalog continuation failure to its conversation (stale=%s)",
    async (stale) => {
      const fixture = await startContinuation();
      const { pane, state, continued, pending } = fixture;
      if (stale) {
        state.sessionKey = "agent:main:different-conversation";
        pane.sessionKey = state.sessionKey;
        pane.catalogLoadGeneration += 1;
        state.lastError = "Current conversation error";
        state.chatMessage = "Draft belonging to the selected conversation";
      }
      continued.reject(new Error("Catalog continuation failed"));
      await pending;
      expect(state.lastError).toBe(
        stale ? "Current conversation error" : "Catalog continuation failed",
      );
      expect(state.chatMessage).toBe(
        stale ? "Draft belonging to the selected conversation" : fixture.chatMessage,
      );
      expect(state.chatAttachments).toBe(fixture.chatAttachments);
      expectNoContinuation(fixture);
    },
  );
});
