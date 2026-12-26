import { GatewayProtocolRequestTimeoutError } from "@openclaw/gateway-client/browser";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { SessionSuggestionsListResult } from "../../../../packages/gateway-protocol/src/schema/sessions-suggestions.js";
/* @vitest-environment jsdom */
/* @vitest-environment-options {"url":"http://chat-pane-connection-lifecycle.test/"} */
import { GATEWAY_OWNER_PROFILE_ID } from "../../../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import { makeBootRoster } from "../../app/bootstrap.test-support.ts";
import {
  createConnectionBootstrapCoordinator,
  pendingReconnectDispatch,
} from "../../app/connection-bootstrap.ts";
import { invalidateChatMetadataStore } from "../../lib/chat/chat-metadata-cache.ts";
import { peekChatMetadata } from "../../lib/chat/chat-metadata-store.ts";
import * as draftStore from "../../lib/chat/composer-draft-store.runtime.ts";
import { readSessionMethodAccess } from "../../lib/session-method-access.ts";
import { sessionsResult } from "../../lib/sessions/session-capability.test-support.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { sessionMutationGatewayHello } from "../../test-helpers/gateway-methods.ts";
import { mockDocumentVisibility as trackVisibility } from "../../test-helpers/mock-cleanup.ts";
import { preserveDocumentStyle } from "../../test-helpers/preserve-document-style.ts";
import { holdReconnectReply } from "../../test-helpers/reconnect-reply.ts";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import type { ChatHistoryResult } from "./chat-history-snapshot.ts";
import { chatHistoryRequests } from "./chat-history-state.ts";
import {
  disposeSelectedSessionMessageSubscription,
  syncSelectedSessionMessageSubscription,
} from "./chat-history-subscription.ts";
import { applyChatAgentsList, loadChatHistory } from "./chat-history.ts";
import { makeRequestMock, requestCalls } from "./chat-host.test-support.ts";
import { inlineCommandPresentation } from "./chat-inline-command-presentation.ts";
import { createChatPaneResourceProps } from "./chat-pane-resource-presentation.ts";
import { createSidebarFullMessageLoader } from "./chat-pane-sidebar-layout.ts";
import {
  createTestChatPane,
  connectPaneTestView,
  getPaneTestRuntime,
  nativeHistoryMessage,
  type TestChatPane,
} from "./chat-pane.test-support.ts";
import { createSessionCapabilityFixture } from "./chat-session-capability.test-support.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { readChatRequiredWorkerInferenceProfileId, refreshPageChat } from "./chat-state-refresh.ts";
import { retainSessionWorkspaceArtifacts } from "./components/chat-session-workspace-state.ts";
import * as chatThread from "./components/chat-thread-interactions.ts";
import { createChatTranscript } from "./components/chat-transcript-controller.ts";
import { threadProps } from "./components/chat-transcript.test-support.ts";
import {
  getChatSessionProjection,
  reduceChatSessionProjection,
  setChatRunOwner,
  getChatRunOwner,
} from "./history-merge.ts";
import { adoptStartedChatRun, handleAbortChat, replayPendingChatAbort } from "./run-lifecycle.ts";
import { scheduleChatScroll } from "./scroll.ts";
import {
  applyChatCacheSnapshot,
  cacheChatSessionSnapshot,
  readChatMessagesFromCache,
} from "./session-message-cache.ts";
import { mountChatThread } from "./test-helpers/chat-transcript-native.tsx";
import { agentEvent } from "./tool-stream.test-helpers.ts";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  chatThread.resetThreadPresentation();
  window.localStorage.removeItem("openclaw:skip-rewind-confirm");
  document.documentElement.removeAttribute("data-openclaw-remote-ingress");
});

function createReconnectRequest(
  startup: ChatHistoryResult | Promise<ChatHistoryResult>,
  handlers: Parameters<typeof makeRequestMock>[0] = {},
) {
  return makeRequestMock({
    "chat.startup": startup,
    "agents.list": makeBootRoster(),
    "sessions.subscribe": { subscribed: true },
    "sessions.list": sessionsResult([], 0),
    "sessions.messages.subscribe": (params: { key: string }) => ({ key: params.key }),
    "question.list": { questions: [] },
    ...handlers,
  });
}

function reconnectPane(
  startup: ChatHistoryResult | Promise<ChatHistoryResult>,
  handlers?: Parameters<typeof makeRequestMock>[0],
) {
  const request = createReconnectRequest(startup, handlers);
  const client = createTestGatewayClient(request);
  return { request, client, ...createTestChatPane({ client }) };
}

function approvalReply(key: string) {
  return {
    key,
    approvalReplay: { sessionKey: key, approvals: [], updatedAtMs: 1, truncated: false },
  };
}

function openingPane(approvals = false, subscriptionTail = true) {
  let connectSent = createDeferred<boolean>();
  let generation = 0;
  const requested = createDeferred();
  const approvalRequested = createDeferred();
  const approval = createDeferred<ReturnType<typeof approvalReply>>();
  const subscription = createDeferred<{
    key: string;
    initialHistory: { ok: true; payload: ChatHistoryResult };
  }>();
  const history = {
    messages: [{ role: "assistant", content: [{ type: "text", text: "Pipelined transcript" }] }],
    sessionId: "pipeline-session",
  } satisfies ChatHistoryResult;
  const requestApproval = vi.fn(() => approval.promise);
  const fixture = reconnectPane(history, {
    "chat.history": history,
    "sessions.messages.subscribe": (params: { includeApprovals?: boolean }) => {
      if (params.includeApprovals) {
        approvalRequested.resolve();
        return requestApproval();
      }
      requested.resolve();
      return subscription.promise;
    },
  });
  Object.defineProperties(fixture.client, {
    subscriptionTail: { value: subscriptionTail },
    connectSent: { configurable: true, get: () => connectSent.promise },
    connectionGeneration: { configurable: true, get: () => generation },
  });
  fixture.state.chatMessage = "Unsent draft";
  fixture.pane.sessionKey = fixture.state.sessionKey;
  const hello = sessionMutationGatewayHello([
    "operator.read",
    "operator.write",
    ...(approvals ? ["operator.approvals"] : []),
  ]);
  const connected = {
    ...fixture.pane.context.gateway.snapshot,
    hello: {
      ...hello,
      auth: {
        ...hello.auth,
        recoveryScope: "accepted-pipeline-scope",
      },
    },
  };
  fixture.pane.applyGatewaySnapshot({ ...connected, phase: "connecting", hello: null });
  return {
    ...fixture,
    requestApproval,
    requested: requested.promise,
    approvalRequested: approvalRequested.promise,
    approval,
    subscription,
    history,
    connected,
    dispatchConnect() {
      generation += 1;
      connectSent.resolve(true);
    },
    retireConnect() {
      connectSent.resolve(false);
      connectSent = createDeferred<boolean>();
      generation += 1;
    },
  };
}

function presentationPane() {
  const fixture = createTestChatPane();
  fixture.pane.render = emptyPresentation;
  return fixture;
}

function disconnect(pane: TestChatPane) {
  pane.applyGatewaySnapshot({
    ...pane.context.gateway.snapshot,
    phase: "reconnecting",
    hello: null,
  });
}

const outputsDemand = (pane: TestChatPane) =>
  pane.render().layout?.header?.header.header.detailsControl?.chat?.retainOutputs;
const emptyPresentation = () => ({
  layout: null,
  capabilityDialogs: undefined,
  providerReviewSource: undefined,
});
const setConnected = (pane: TestChatPane, value: boolean) =>
  Object.defineProperty(pane, "isConnected", { configurable: true, value });

describe("chat pane connection lifecycle", () => {
  it.each([false, true])(
    "settles grouped output closed before initial admission (disposed: %s)",
    async (disposed) => {
      const pending = createDeferred<{ key: string }>();
      const messages = [{ role: "assistant", content: "Reply during admission" }];
      const { pane, state, request } = reconnectPane(
        { messages, sessionId: "pending-reader" },
        { "sessions.messages.subscribe": () => pending.promise },
      );
      state.settings = { ...state.settings, chatInlineCommands: false };
      const resource = createChatPaneResourceProps()(state, pane.context);
      const initial = syncSelectedSessionMessageSubscription(state, { initialHistory: true });
      const history = loadChatHistory(state, { startup: true, deferBranches: true });
      await waitForSolid(() =>
        expect(requestCalls(request, "sessions.messages.subscribe")).toHaveLength(1),
      );
      const release = resource.retainGroupedToolOutput?.();
      await Promise.resolve();
      expect(chatHistoryRequests(state).subscriptionReady).not.toBe(initial);
      if (disposed) {
        disposeSelectedSessionMessageSubscription(state);
      }
      release?.();
      await Promise.resolve();
      pending.resolve({ key: state.sessionKey });
      await history;
      expect(await chatHistoryRequests(state).subscriptionReady).toBe(!disposed);
      if (disposed) {
        expect(state.chatSessionMessageSubscription).toBeNull();
        expect(requestCalls(request, "chat.startup")).toHaveLength(0);
      } else {
        expect(state.chatSessionMessageSubscription?.key).toBe(state.sessionKey);
        expect(state.chatSessionMessageSubscription?.includeLiveToolOutput).not.toBe(true);
        expect(state.chatMessages).toEqual(messages);
      }
    },
  );

  it("reasserts inline-output interest before recovery on reconnect without changing the draft", async () => {
    const { pane, state, request } = reconnectPane({ messages: [], sessionId: "inline-reconnect" });
    state.settings = { ...state.settings, chatInlineCommands: true };
    state.inlineCommandPresentation = await inlineCommandPresentation();
    state.chatMessage = "Unsent reconnect draft";
    pane.connectedClient = null;
    const connected = pane.context.gateway.snapshot;
    let previousSubscription = state.chatSessionMessageSubscription;
    for (let connection = 0; connection < 2; connection++) {
      pane.applyGatewaySnapshot(connected);
      await waitForSolid(() => {
        expect(state.chatSessionMessageSubscription?.includeLiveToolOutput).toBe(true);
        expect(requestCalls(request, "chat.startup")).toHaveLength(connection + 1);
      });
      expect(state.chatSessionMessageSubscription).not.toBe(previousSubscription);
      previousSubscription = state.chatSessionMessageSubscription;
      expect(state.chatMessage).toBe("Unsent reconnect draft");
      const subscriptions = requestCalls(request, "sessions.messages.subscribe");
      expect(subscriptions).toHaveLength(connection + 1);
      expect(subscriptions.at(-1)?.[1]).toMatchObject({ includeLiveToolOutput: true });
      const methods = request.mock.calls.map(([method]) => method);
      expect(methods.lastIndexOf("sessions.messages.subscribe")).toBeLessThan(
        methods.lastIndexOf("chat.startup"),
      );
      disconnect(pane);
      expect(state.connected).toBe(false);
      expect(state.sessions.captureConnectionScope()).toBeNull();
    }
  });

  it.each([true, false])(
    "reactivation retries failed live admission only when retryable (%s)",
    async (retryable) => {
      vi.useFakeTimers();
      let recovered = false;
      const recoveredMessages = [{ role: "assistant", content: "Recovered shared history" }];
      const h = reconnectPane(
        { messages: recoveredMessages, sessionId: "foreground-retry" },
        {
          "sessions.messages.subscribe": (params: { key: string }) => {
            if (!recovered) {
              if (!retryable) {
                throw new Error("Live observation denied");
              }
              throw new GatewayProtocolRequestTimeoutError({
                method: "sessions.messages.subscribe",
                timeoutMs: 30_000,
                requestSent: true,
              });
            }
            return { key: params.key };
          },
        },
      );
      h.pane.presented = false;
      const admitted = syncSelectedSessionMessageSubscription(h.state);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(await admitted).toBe(false);
      expect(chatHistoryRequests(h.state).historyLoad).toMatchObject({
        phase: "failed",
        retryable,
      });
      const before = requestCalls(h.request, "sessions.messages.subscribe").length;
      recovered = true;
      h.pane.presented = true;
      h.pane.prepareRender();
      await vi.advanceTimersByTimeAsync(0);
      expect(requestCalls(h.request, "sessions.messages.subscribe")).toHaveLength(
        before + Number(retryable),
      );
      expect(requestCalls(h.request, "chat.send")).toHaveLength(0);
      if (retryable) {
        expect(await chatHistoryRequests(h.state).subscriptionReady).toBe(true);
        expect(h.state.chatSessionMessageSubscription?.key).toBe(h.state.sessionKey);
        expect(chatHistoryRequests(h.state).subscriptionError).toBeUndefined();
        expect(h.state.chatMessages).toEqual(recoveredMessages);
        expect(chatHistoryRequests(h.state).historyLoad.phase).toBe("committed");
      }
    },
  );

  it.each([
    ["foreground", "timeout"],
    ["retry", "timeout"],
    ["retry", "session change"],
  ] as const)(
    "keeps the message subscription and recovers approval updates via %s after a %s",
    async (entry, cause) => {
      const h = openingPane(true);
      h.dispatchConnect();
      await h.requested;
      h.subscription.resolve({
        key: h.state.sessionKey,
        initialHistory: { ok: true, payload: h.history },
      });
      h.pane.applyGatewaySnapshot(h.connected);
      await h.approvalRequested;
      h.approval.reject(
        cause === "session change"
          ? new GatewayRequestError({
              code: "INVALID_REQUEST",
              message: "session changed before sessions.messages.subscribe; retry the request",
              details: {
                code: "SESSION_MUTATION_AUTHORIZATION_CHANGED",
                method: "sessions.messages.subscribe",
                sessionKey: h.state.sessionKey,
              },
            })
          : new GatewayProtocolRequestTimeoutError({
              method: "sessions.messages.subscribe",
              timeoutMs: 30_000,
              requestSent: true,
            }),
      );
      await waitForSolid(() =>
        expect(chatHistoryRequests(h.state).historyLoad).toMatchObject({
          phase: "failed",
          retryable: true,
          message:
            cause === "session change"
              ? "The session changed while OpenClaw was connecting to live updates. Try again."
              : "The request didn’t finish in time. Try again.",
        }),
      );
      expect(h.state.chatSessionMessageSubscription?.key).toBe(h.state.sessionKey);
      h.requestApproval.mockResolvedValue(approvalReply(h.state.sessionKey));
      const before = requestCalls(h.request, "sessions.messages.subscribe").length;
      if (entry === "foreground") {
        h.pane.presented = false;
        h.pane.prepareRender();
        h.pane.presented = true;
        h.pane.prepareRender();
      } else {
        await h.pane.render().layout!.primary.chat.onRefresh();
      }
      await waitForSolid(() =>
        expect(requestCalls(h.request, "sessions.messages.subscribe")).toHaveLength(before + 1),
      );
      expect(await chatHistoryRequests(h.state).subscriptionReady).toBe(true);
      expect(h.state.chatSessionApprovalReplay).toMatchObject({
        sessionKey: h.state.sessionKey,
        complete: true,
      });
    },
  );

  it("does not reuse a live observer from a retired connection", async () => {
    const subscribe = vi.fn(({ key }: { key: string }) => Promise.resolve({ key }));
    const h = reconnectPane(
      { messages: [], sessionId: "reconnected" },
      { "sessions.messages.subscribe": subscribe },
    );
    await expect(syncSelectedSessionMessageSubscription(h.state)).resolves.toBe(true);
    const connected = h.pane.context.gateway.snapshot;
    subscribe.mockRejectedValue(new Error("New connection admission failed"));
    disconnect(h.pane);
    expect(h.state.chatSessionMessageSubscription).toBeNull();
    h.pane.applyGatewaySnapshot(connected);
    await expect(chatHistoryRequests(h.state).subscriptionReady).resolves.toBe(false);
    expect(h.state.chatSessionMessageSubscription).toBeNull();
  });

  it("uses bundled history when reconnecting during an ordinary refresh", async () => {
    const interrupted = createDeferred<ChatHistoryResult>();
    const acceptedHello = createDeferred();
    const history = {
      messages: [{ role: "assistant", content: "Saved reply" }],
      sessionId: "retained",
    };
    const { pane, state, request } = reconnectPane(
      { messages: [] },
      {
        "chat.history": interrupted.promise,
        "sessions.messages.subscribe": ({
          key,
          initialHistory,
        }: {
          key: string;
          initialHistory?: unknown;
        }) =>
          initialHistory
            ? acceptedHello.promise.then(() => ({
                key,
                initialHistory: { ok: true, payload: history },
              }))
            : { key },
      },
    );
    const connected = pane.context.gateway.snapshot;
    const reading = loadChatHistory(state);
    await waitForSolid(() => expect(requestCalls(request, "chat.history")).toHaveLength(1));
    disconnect(pane);
    interrupted.resolve({ messages: [] });
    await reading;
    pane.applyGatewaySnapshot(connected);
    acceptedHello.resolve();
    await waitForSolid(() => expect(state.chatMessages).toEqual(history.messages));
    expect(requestCalls(request, "chat.history")).toHaveLength(1);
    expect(requestCalls(request, "chat.startup")).toHaveLength(0);
    expect(state.chatLoading).toBe(false);
  });

  it("does not refill a short partial transcript on reconnect until the reader scrolls", async () => {
    const sessionInfo = {
      key: "agent:main:current",
      kind: "direct" as const,
      sessionId: "retained",
      updatedAt: 1,
    };
    const { pane, state, request } = reconnectPane(
      {
        sessionInfo,
        sessionId: sessionInfo.sessionId,
        deltaCursor: "held",
        messages: [nativeHistoryMessage(4)],
        hasMore: true,
        olderCursor: "before-4",
        totalMessages: 4,
      },
      {
        "chat.metadata": { commands: [] },
        "chat.history": ({ cursor }: { cursor: string }) => ({
          sessionId: sessionInfo.sessionId,
          ...(cursor === "before-4"
            ? { messages: [nativeHistoryMessage(3)], hasMore: true, olderCursor: "before-3" }
            : { messages: [nativeHistoryMessage(1), nativeHistoryMessage(2)], hasMore: false }),
        }),
        "sessions.messages.subscribe": ({ key }: { key: string }) => ({
          key,
          initialHistory: {
            ok: true,
            payload: { kind: "delta", messages: [], deltaCursor: "resumed", sessionInfo },
          },
        }),
      },
    );
    const thread = document.createElement("div");
    Object.defineProperties(thread, { clientHeight: { value: 500 }, scrollHeight: { value: 500 } });
    vi.spyOn(pane.transcript, "scrollElement", "get").mockReturnValue(thread);
    vi.spyOn(pane.transcript, "hasMessageRows", "get").mockReturnValue(true);
    vi.spyOn(pane.transcript, "isPositionSettled", "get").mockReturnValue(true);
    await refreshPageChat(state, { startup: true, awaitHistory: true, scheduleScroll: false });
    chatHistoryRequests(state).oversizedOpeningCursor = "before-4";
    pane.evaluateHistoryEdge();
    await waitForSolid(() => expect(state.chatMessages).toHaveLength(2));
    const connected = pane.context.gateway.snapshot;
    disconnect(pane);
    pane.applyGatewaySnapshot(connected);
    await chatHistoryRequests(state).subscriptionReady;
    await waitForSolid(() => expect(state.chatLoading).toBe(false));
    expect(requestCalls(request, "sessions.messages.subscribe").at(-1)?.[1]).toMatchObject({
      initialHistory: { cursor: "held" },
    });
    pane.evaluateHistoryEdge();
    expect(requestCalls(request, "chat.history").map(([, params]) => params)).toMatchObject([
      { cursor: "before-4", limit: 1 },
    ]);
    pane.handleTranscriptHistoryIntent(new WheelEvent("wheel", { deltaY: -100 }));
    await waitForSolid(() => expect(state.chatMessages).toHaveLength(4));
    expect(requestCalls(request, "chat.history")[1]?.[1]).toMatchObject({
      cursor: "before-3",
      limit: 1000,
    });
  });

  it.each([
    { revision: "commands-1", reply: "unchanged" },
    { revision: "commands-1", reply: "changed" },
    { revision: undefined, reply: "legacy" },
  ])(
    "offers separately hydrated commands on reconnect and applies the $reply reply",
    async ({ revision, reply }) => {
      const commands = [
        {
          name: "example",
          description: "Example",
          source: "skill",
          scope: "text",
          acceptsArgs: true,
        },
      ];
      const replacement = [{ ...commands[0], name: "replacement" }];
      const deltaCursor = "warm-cursor";
      const sessionInfo = {
        key: "agent:main:current",
        kind: "direct" as const,
        sessionId: "retained",
        updatedAt: 1,
      };
      const stateRevision = { sessionInfo: "session-1" };
      const { pane, state, client, request } = reconnectPane(
        {
          messages: [{ role: "assistant", content: "Saved reply" }],
          sessionId: sessionInfo.sessionId,
          sessionInfo,
          deltaCursor,
          stateRevision,
        },
        {
          "chat.metadata": { commands, revision },
          "sessions.messages.subscribe": ({ key }: { key: string }) => ({
            key,
            initialHistory: {
              ok: true,
              payload: {
                kind: "delta",
                messages: [],
                deltaCursor,
                ...(reply === "legacy"
                  ? { sessionInfo }
                  : {
                      sessionInfoSnapshotAt: 2,
                      stateRevision: {
                        ...stateRevision,
                        commands: reply === "unchanged" ? revision : "commands-2",
                      },
                    }),
                metadata: reply === "unchanged" ? {} : { commands: replacement },
              },
            },
          }),
        },
      );
      const scope = { agentId: "main", sessionKey: state.sessionKey };
      await refreshPageChat(state, { startup: true, awaitHistory: true, scheduleScroll: false });
      await waitForSolid(() => expect(peekChatMetadata(client, scope)?.commands).toEqual(commands));
      const connected = pane.context.gateway.snapshot;
      disconnect(pane);
      invalidateChatMetadataStore(client);
      pane.applyGatewaySnapshot(connected);
      await chatHistoryRequests(state).subscriptionReady;
      expect(requestCalls(request, "sessions.messages.subscribe")[0]?.[1]).toEqual(
        expect.objectContaining({
          initialHistory: expect.objectContaining({
            cursor: deltaCursor,
            maxBytes: 256 * 1024,
            knownState: revision ? { ...stateRevision, commands: revision } : stateRevision,
          }),
        }),
      );
      await waitForSolid(() =>
        expect(peekChatMetadata(client, scope)?.commands).toEqual(
          reply === "unchanged" ? commands : replacement,
        ),
      );
      expect(requestCalls(request, "chat.metadata")).toHaveLength(1);
      expect(requestCalls(request, "chat.startup")).toHaveLength(1);
    },
  );

  it("catches up a 7500-byte missed row on the warm cursor without a reset", async () => {
    const sessionInfo = {
      key: "agent:main:current",
      kind: "direct" as const,
      sessionId: "warm",
      updatedAt: 1,
    };
    const saved = nativeHistoryMessage(1);
    const missed = {
      ...nativeHistoryMessage(2, "x".repeat(7500)),
      __openclaw: { id: "missed", seq: 2 },
    };
    const messages = [{ message: missed, messageId: "missed", messageSeq: 2 }];
    const { pane, state, request } = reconnectPane(
      { sessionInfo, sessionId: sessionInfo.sessionId, messages: [saved], deltaCursor: "held" },
      {
        "chat.metadata": { commands: [] },
        "sessions.messages.subscribe": ({
          key,
          initialHistory,
        }: {
          key: string;
          initialHistory: { maxBytes: number };
        }) => ({
          key,
          initialHistory: {
            ok: true,
            payload:
              JSON.stringify(messages).length > initialHistory.maxBytes
                ? { kind: "reset" }
                : { kind: "delta", messages, deltaCursor: "advanced", sessionInfo },
          },
        }),
      },
    );
    await refreshPageChat(state, { startup: true, awaitHistory: true, scheduleScroll: false });
    const connected = pane.context.gateway.snapshot;
    disconnect(pane);
    pane.applyGatewaySnapshot(connected);
    await chatHistoryRequests(state).subscriptionReady;
    await waitForSolid(() => expect(state.chatLoading).toBe(false));
    expect(requestCalls(request, "chat.startup")).toHaveLength(1);
    expect(requestCalls(request, "chat.history")).toHaveLength(0);
    expect(requestCalls(request, "sessions.messages.subscribe")).toEqual([
      [
        "sessions.messages.subscribe",
        expect.objectContaining({
          initialHistory: expect.objectContaining({
            cursor: "held",
            maxBytes: 256 * 1024,
            limit: 80,
          }),
        }),
        expect.objectContaining({ timeoutMs: 30_000 }),
      ],
    ]);
    expect(state.chatMessages).toEqual([saved, missed]);
  });

  it("keeps the original cold pane budget without negotiated tail support", async () => {
    const h = openingPane(false, false);
    h.dispatchConnect();
    await h.requested;
    const [call] = requestCalls(h.request, "sessions.messages.subscribe");
    expect(call?.[1]).toMatchObject({ initialHistory: { maxBytes: 256 * 1024 } });
    h.pane.applyGatewaySnapshot(h.connected);
    h.subscription.resolve({
      key: h.state.sessionKey,
      initialHistory: { ok: true, payload: h.history },
    });
    await chatHistoryRequests(h.state).subscriptionReady;
    expect(requestCalls(h.request, "sessions.messages.subscribe")).toHaveLength(1);
  });

  it("uses a snapshot hydrated during connect preparation for the pipelined delta", async () => {
    const h = openingPane();
    const snapshot = {
      messages: h.history.messages,
      sessionId: h.history.sessionId!,
      pagination: { hasMore: false as const },
      deltaCursor: "warm-cursor",
      historyState: {
        commands: [],
        stateRevision: {
          commands: "commands-1",
          pendingInputs: "pending-1",
          sessionInfo: "session-1",
        },
      },
    };
    applyChatCacheSnapshot(h.state, snapshot);
    cacheChatSessionSnapshot(
      h.state.chatMessagesBySession,
      h.state,
      { sessionKey: h.state.sessionKey },
      snapshot,
    );
    h.dispatchConnect();
    await h.requested;
    expect(h.state.chatMessages).toEqual(snapshot.messages);
    expect(requestCalls(h.request, "sessions.messages.subscribe")[0]?.[1]).toMatchObject({
      initialHistory: {
        cursor: "warm-cursor",
        maxBytes: 256 * 1024,
        knownState: { commands: "commands-1" },
        limit: 80,
        toolResultMaxChars: 2_000,
      },
    });
    expect(h.state.connected).toBe(false);
    h.pane.applyGatewaySnapshot(h.connected);
    h.subscription.resolve({
      key: h.state.sessionKey,
      initialHistory: { ok: true, payload: h.history },
    });
    await chatHistoryRequests(h.state).subscriptionReady;
  });

  it.each([
    { helloFirst: false, approvals: false },
    { helloFirst: false, approvals: true },
    { helloFirst: true, approvals: false },
  ])(
    "opens once with compact history (hello first: $helloFirst, approvals: $approvals)",
    async ({ helloFirst, approvals }) => {
      const h = openingPane(approvals);
      const ready = chatHistoryRequests(h.state).subscriptionReady;
      expect(requestCalls(h.request, "sessions.messages.subscribe")).toHaveLength(0);
      expect(h.state.connected).toBe(false);
      expect(h.sessions.captureConnectionScope()).toBeNull();

      h.dispatchConnect();
      if (helloFirst) {
        expect(requestCalls(h.request, "sessions.messages.subscribe")).toHaveLength(0);
        h.pane.applyGatewaySnapshot(h.connected);
      }
      await h.requested;
      expect(requestCalls(h.request, "sessions.messages.subscribe")).toEqual([
        [
          "sessions.messages.subscribe",
          expect.objectContaining({
            key: h.state.sessionKey,
            initialHistory: {
              limit: 8,
              toolResultMaxChars: 512,
              maxBytes: 6_144,
              knownState: {},
            },
          }),
          expect.anything(),
        ],
      ]);
      expect(requestCalls(h.request, "chat.startup")).toHaveLength(0);
      expect(requestCalls(h.request, "chat.history")).toHaveLength(0);
      expect(h.state.connected).toBe(helloFirst);
      expect(h.state.chatSessionMessageSubscription ?? null).toBeNull();
      if (!helloFirst) {
        expect(
          readSessionMethodAccess(h.pane.context.gateway.snapshot, {
            method: "chat.send",
            requiredScope: "operator.write",
          }).allowed,
        ).toBe(false);
        h.pane.applyGatewaySnapshot(h.connected);
      }
      const transcript = Array.from({ length: 160 }, (_, i) => nativeHistoryMessage(i + 1));
      const tail = transcript.slice(-8);
      h.subscription.resolve({
        key: h.state.sessionKey,
        initialHistory: {
          ok: true,
          payload: {
            ...h.history,
            messages: tail,
            totalMessages: transcript.length,
            hasMore: true,
            olderCursor: "before-153",
          },
        },
      });
      await expect(ready).resolves.toBe(true);
      await waitForSolid(() => expect(h.state.chatMessages).toEqual(tail));
      expect(chatHistoryRequests(h.state).historyLoad.phase).toBe("committed");
      expect(h.state).toMatchObject({ connected: true, chatMessage: "Unsent draft" });
      expect(h.state.chatSessionMessageSubscription?.key).toBe(h.state.sessionKey);
      expect(h.sessions.captureConnectionScope()).not.toBeNull();
      if (approvals) {
        await h.approvalRequested;
        expect(h.state.chatSessionMessageSubscription?.includeApprovals).not.toBe(true);
        h.approval.resolve(approvalReply(h.state.sessionKey));
        await waitForSolid(() =>
          expect(h.state.chatSessionMessageSubscription?.includeApprovals).toBe(true),
        );
      }
      h.pane.applyGatewaySnapshot(h.connected);
      expect(requestCalls(h.request, "sessions.messages.subscribe")).toHaveLength(
        approvals ? 2 : 1,
      );
      expect(requestCalls(h.request, "chat.startup")).toHaveLength(0);
      expect(requestCalls(h.request, "chat.history")).toHaveLength(0);
      expect(requestCalls(h.request, "chat.send")).toHaveLength(0);
    },
  );

  it.each([
    ["worker", { requiredWorkerInferenceProfileId: "worker-a" }, "worker-a", 0],
    ["empty", {}, undefined, 0],
    ["missing", undefined, "fallback", 1],
  ] as const)(
    "recovers an oversized opening with %s startup metadata",
    async (_label, metadata, expectedWorker, reads) => {
      const { state, request } = reconnectPane(
        {},
        {
          "sessions.messages.subscribe": ({ key }: { key: string }) => ({
            key,
            initialHistory: {
              ok: true,
              payload: {
                sessionId: "physical",
                metadata,
                messages: [{ role: "assistant", __openclaw: { reason: "oversized" } }],
              },
            },
          }),
          "chat.history": {
            sessionId: "physical",
            messages: [{ role: "assistant", content: "Recovered" }],
          },
          "chat.metadata": { commands: [], requiredWorkerInferenceProfileId: "fallback" },
        },
      );
      await syncSelectedSessionMessageSubscription(state, { initialHistory: true });
      await refreshPageChat(state, { startup: true, awaitHistory: true, scheduleScroll: false });
      await waitForSolid(() =>
        expect(readChatRequiredWorkerInferenceProfileId(state)).toBe(expectedWorker),
      );
      expect(requestCalls(request, "chat.history")).toHaveLength(1);
      expect(requestCalls(request, "chat.startup")).toHaveLength(0);
      expect(requestCalls(request, "chat.metadata")).toHaveLength(reads);
    },
  );

  it("recovers the only visible oversized row before a hidden history boundary", async () => {
    const sessionId = "hidden-boundary";
    const full = {
      role: "assistant",
      content: "Saved reply ".repeat(600),
      __openclaw: { id: "reply", seq: 1 },
    };
    const preview = {
      ...full,
      content: "Preview",
      __openclaw: { ...full["__openclaw"], truncated: true, reason: "oversized" },
    };
    const hidden = { role: "user", content: [], __openclaw: { id: "hidden", seq: 2 } };
    const { state, request } = reconnectPane(
      {},
      {
        "chat.metadata": { commands: [] },
        "sessions.messages.subscribe": ({ key }: { key: string }) => ({
          key,
          initialHistory: {
            ok: true,
            payload: {
              sessionId,
              messages: [preview, hidden],
              totalMessages: 2,
              completeSnapshot: true,
            },
          },
        }),
        "chat.history": () => ({ sessionId, messages: [full] }),
      },
    );
    await syncSelectedSessionMessageSubscription(state, { initialHistory: true });
    await refreshPageChat(state, { startup: true, awaitHistory: true, scheduleScroll: false });
    await waitForSolid(() => expect(requestCalls(request, "chat.history")).toHaveLength(1));
    expect(requestCalls(request, "chat.history")[0]?.[1]).toMatchObject({
      sessionId,
      messageId: "reply",
      limit: 1,
    });
    await waitForSolid(() => expect(state.chatMessages).toEqual([full]));
    expect(state.chatHistoryPagination.hasMore).toBe(false);
  });

  it("shares a held oversized assistant row with automatic transcript expansion", async () => {
    const sessionId = "saved-session";
    const saved = nativeHistoryMessage(2, "Readable saved answer");
    const full = {
      ...nativeHistoryMessage(4, "x".repeat(7500)),
      __openclaw: { id: "large", seq: 4 },
    };
    const preview = {
      ...nativeHistoryMessage(4, "Preview"),
      __openclaw: { ...full["__openclaw"], truncated: true, reason: "oversized" },
    };
    const held = createDeferred<ChatHistoryResult>();
    const { pane, state, request } = reconnectPane(
      {},
      {
        "chat.metadata": { commands: [] },
        "sessions.messages.subscribe": ({ key }: { key: string }) => ({
          key,
          initialHistory: {
            ok: true,
            payload: { sessionId, messages: [saved, preview], completeSnapshot: true },
          },
        }),
        "chat.history": () => held.promise,
        "chat.message.get": { ok: true, message: full },
      },
    );
    await syncSelectedSessionMessageSubscription(state, { initialHistory: true });
    const loaded = refreshPageChat(state, {
      startup: true,
      awaitHistory: true,
      scheduleScroll: false,
    });
    try {
      await waitForSolid(() =>
        expect(requestCalls(request, "chat.history")[0]?.[1]).toMatchObject({
          sessionId,
          messageId: "large",
          limit: 1,
        }),
      );
      expect(state.chatMessages).toEqual([saved, preview]);
      const sessionKey = state.sessionKey;
      const loadFullAssistantMessage = createSidebarFullMessageLoader(state, pane.context.gateway)!;
      const auto = vi.spyOn(loadFullAssistantMessage, "forRecovery");
      const container = document.createElement("div");
      document.body.append(container);
      const transcript = createChatTranscript(() => "shared-row");
      const mounted = mountChatThread(container, transcript);
      onTestFinished(() => {
        mounted.unmount();
        container.remove();
      });
      mounted.render(
        threadProps("shared-row", sessionKey, state.chatMessages, { loadFullAssistantMessage }),
      );
      await waitForSolid(() =>
        expect(container.textContent).toContain("This message is too large"),
      );
      await waitForSolid(() => expect(auto).toHaveBeenCalledTimes(1));
      expect(requestCalls(request, "chat.message.get")).toHaveLength(0);
      await expect(
        loadFullAssistantMessage({ sessionKey, messageId: "large", maxChars: 8_000_000 }),
      ).resolves.toEqual({ ok: true, message: full });
      expect(requestCalls(request, "chat.message.get")).toHaveLength(1);
      held.resolve({ sessionId, messages: [full] });
      await waitForSolid(() => expect(container.textContent).toContain("x".repeat(100)));
      await waitForSolid(() => expect(state.chatMessages).toEqual([saved, full]));
      expect(requestCalls(request, "chat.history")).toHaveLength(1);
      expect(requestCalls(request, "chat.message.get")).toHaveLength(1);
    } finally {
      held.resolve({ sessionId, messages: [full] });
      await loaded;
    }
  });

  it("does not leave a visible oversized reply behind a held offscreen recovery", async () => {
    const sessionId = "saved-session";
    const runId = "active-run";
    const saved = nativeHistoryMessage(2, "Readable saved answer");
    const row = (id: string, seq: number) => ({
      ...nativeHistoryMessage(seq, id + " ".repeat(1) + "x".repeat(7500)),
      __openclaw: { id, seq },
    });
    const older = row("visible", 4);
    const newer = row("offscreen", 6);
    const placeholder = (message: typeof older) => ({
      ...message,
      content: [{ type: "text", text: "Preview" }],
      __openclaw: { ...message["__openclaw"], truncated: true, reason: "oversized" },
    });
    const visible = createDeferred<ChatHistoryResult>();
    const offscreen = createDeferred<ChatHistoryResult>();
    const { pane, state, request } = reconnectPane(
      {},
      {
        "chat.metadata": { commands: [] },
        "sessions.messages.subscribe": ({ key }: { key: string }) => ({
          key,
          initialHistory: {
            ok: true,
            payload: {
              sessionId,
              messages: [saved, placeholder(older), placeholder(newer)],
              completeSnapshot: true,
              sessionInfo: {
                key,
                kind: "direct",
                sessionId,
                updatedAt: 1000,
                hasActiveRun: true,
                activeRunIds: [runId],
                status: "running",
              },
              inFlightRun: {
                runId,
                text: " Live",
                textFromMessage: [1, 2],
                startedAt: 1000,
                events: [],
              },
            },
          },
        }),
        "chat.history": ({ messageId }: { messageId?: string }) =>
          messageId === "visible" ? visible.promise : offscreen.promise,
        "chat.message.get": { ok: true, message: older },
      },
    );
    await syncSelectedSessionMessageSubscription(state, { initialHistory: true });
    const loaded = refreshPageChat(state, {
      startup: true,
      awaitHistory: true,
      scheduleScroll: false,
    });
    try {
      await waitForSolid(() =>
        expect(requestCalls(request, "chat.history")[0]?.[1]).toMatchObject({
          sessionId,
          messageId: "offscreen",
        }),
      );
      expect(state.chatStream).toBe("Preview\n\nPreview Live");
      const loader = createSidebarFullMessageLoader(state, pane.context.gateway)!;
      const pending = loader.forRecovery!({
        sessionKey: state.sessionKey,
        messageId: "visible",
        maxChars: 8_000_000,
      });
      await waitForSolid(() => expect(requestCalls(request, "chat.history")).toHaveLength(2));
      expect(requestCalls(request, "chat.history")[1]?.[1]).toMatchObject({
        sessionId,
        messageId: "visible",
      });
      visible.resolve({ sessionId, messages: [older] });
      await expect(pending).resolves.toEqual({ ok: true, message: older });
      expect(state.chatStream).toBe("visible " + "x".repeat(7500) + "\n\nPreview Live");
      offscreen.resolve({ sessionId, messages: [newer] });
      await waitForSolid(() =>
        expect(state.chatStream).toBe(
          "visible " + "x".repeat(7500) + "\n\noffscreen " + "x".repeat(7500) + " Live",
        ),
      );
      expect(state.chatMessages).toEqual([saved, older, newer]);
      expect(requestCalls(request, "chat.history")).toHaveLength(2);
      expect(requestCalls(request, "chat.message.get")).toHaveLength(0);
    } finally {
      visible.resolve({ sessionId, messages: [older] });
      offscreen.resolve({ sessionId, messages: [newer] });
      await loaded;
    }
  });

  it("offers a scoped manual retry only for a saved user row whose oversized read timed out", async () => {
    const sessionId = "saved-session";
    const saved = nativeHistoryMessage(2, "Saved answer");
    const full = {
      ...nativeHistoryMessage(4, "Saved trail notes. ".repeat(400)),
      role: "user",
      __openclaw: { id: "paste", seq: 4 },
    };
    const preview = {
      ...full,
      content: [{ type: "text", text: "Preview" }],
      __openclaw: { ...full["__openclaw"], truncated: true, reason: "oversized" },
    };
    const capped = { ...preview, __openclaw: { id: "short", seq: 5, truncated: true } };
    const started = createDeferred();
    const held = createDeferred<ChatHistoryResult>();
    const { pane, state, request } = reconnectPane(
      {},
      {
        "chat.metadata": { commands: [] },
        "sessions.messages.subscribe": ({ key }: { key: string }) => ({
          key,
          initialHistory: {
            ok: true,
            payload: { sessionId, messages: [saved, preview, capped], completeSnapshot: true },
          },
        }),
        "chat.history": () => {
          started.resolve();
          return held.promise;
        },
        "chat.message.get": { ok: true, message: full },
      },
    );
    await syncSelectedSessionMessageSubscription(state, { initialHistory: true });
    const container = document.body.appendChild(document.createElement("div"));
    const transcript = createChatTranscript(() => "paste-retry");
    const mounted = mountChatThread(container, transcript);
    onTestFinished(() => {
      mounted.unmount();
      container.remove();
    });
    const render = () =>
      mounted.render(
        threadProps("paste-retry", state.sessionKey, state.chatMessages, {
          loadFullAssistantMessage: createSidebarFullMessageLoader(state, pane.context.gateway),
        }),
      );
    const retry = () =>
      container.querySelector<HTMLButtonElement>(".chat-message-load-error__retry");
    vi.useFakeTimers();
    try {
      await refreshPageChat(state, { startup: true, awaitHistory: true, scheduleScroll: false });
      await started.promise;
      expect(requestCalls(request, "chat.history")[0]?.[1]).toMatchObject({
        sessionId,
        messageId: "paste",
        limit: 1,
      });
      render();
      flush();
      expect(retry()).toBeNull();
      await vi.advanceTimersByTimeAsync(18_000);
      held.reject(new Error("History request aborted"));
    } finally {
      vi.useRealTimers();
    }
    await waitForSolid(() => expect(chatHistoryRequests(state).oversizedRows).toBeUndefined());
    render();
    await waitForSolid(() => expect(container.textContent).toContain("This message is too large"));
    expect(requestCalls(request, "chat.message.get")).toHaveLength(0);
    expect(container.querySelectorAll(".chat-message-load-error__retry")).toHaveLength(1);
    retry()!.click();
    await waitForSolid(() => expect(container.textContent).toContain("Saved trail notes."));
    expect(retry()).toBeNull();
    expect(requestCalls(request, "chat.message.get").map(([, params]) => params)).toEqual([
      { sessionKey: state.sessionKey, sessionId, messageId: "paste", maxChars: 8_000_000 },
    ]);
    expect(requestCalls(request, "chat.history")).toHaveLength(1);
  });

  it("retries a failed visible oversized row before an offscreen read settles", async () => {
    const sessionId = "saved-session";
    const full = {
      ...nativeHistoryMessage(4, "Full response"),
      __openclaw: { id: "visible", seq: 4 },
    };
    const preview = (id: string, seq: number) => ({
      ...nativeHistoryMessage(seq, "Preview"),
      __openclaw: { id, seq, truncated: true, reason: "oversized" },
    });
    const offscreen = createDeferred<ChatHistoryResult>();
    const { pane, state, request } = reconnectPane(
      {},
      {
        "chat.metadata": { commands: [] },
        "sessions.messages.subscribe": ({ key }: { key: string }) => ({
          key,
          initialHistory: {
            ok: true,
            payload: {
              sessionId,
              messages: [nativeHistoryMessage(2), preview("visible", 4), preview("offscreen", 6)],
              completeSnapshot: true,
            },
          },
        }),
        "chat.history": ({ messageId }: { messageId?: string }) =>
          messageId === "visible" ? Promise.reject(new Error("Read failed")) : offscreen.promise,
        "chat.message.get": { ok: true, message: full },
      },
    );
    await syncSelectedSessionMessageSubscription(state, { initialHistory: true });
    await refreshPageChat(state, { startup: true, awaitHistory: true, scheduleScroll: false });
    try {
      await waitForSolid(() =>
        expect(requestCalls(request, "chat.history")[0]?.[1]).toMatchObject({
          messageId: "offscreen",
        }),
      );
      const loader = createSidebarFullMessageLoader(state, pane.context.gateway)!;
      const input = { sessionKey: state.sessionKey, messageId: "visible", maxChars: 8_000_000 };
      await expect(loader.forRecovery!(input)).resolves.toBeNull();
      expect(requestCalls(request, "chat.message.get")).toHaveLength(0);
      await expect(loader.forRecovery!(input)).resolves.toEqual({ ok: true, message: full });
      expect(requestCalls(request, "chat.message.get")).toHaveLength(1);
    } finally {
      offscreen.resolve({ sessionId, messages: [] });
      await waitForSolid(() => expect(chatHistoryRequests(state).oversizedRows).toBeUndefined());
    }
    expect(requestCalls(request, "chat.history")).toHaveLength(2);
  });

  it("retries an oversized assistant read when the history row is still display-capped", async () => {
    const sessionId = "saved-session";
    const saved = nativeHistoryMessage(2, "Readable saved answer");
    const full = {
      ...nativeHistoryMessage(4, "Full response"),
      __openclaw: { id: "large", seq: 4 },
    };
    const preview = {
      ...full,
      content: [{ type: "text", text: "Preview" }],
      __openclaw: { ...full["__openclaw"], truncated: true, reason: "oversized" },
    };
    const partial = {
      ...full,
      content: [{ type: "text", text: "Shortened tool output" }],
      __openclaw: {
        ...full["__openclaw"],
        truncated: true,
        reason: "display-cap",
        truncatedField: "activity",
      },
    };
    const held = createDeferred<ChatHistoryResult>();
    const { pane, state, request } = reconnectPane(
      {},
      {
        "chat.metadata": { commands: [] },
        "sessions.messages.subscribe": ({ key }: { key: string }) => ({
          key,
          initialHistory: {
            ok: true,
            payload: { sessionId, messages: [saved, preview], completeSnapshot: true },
          },
        }),
        "chat.history": () => held.promise,
        "chat.message.get": { ok: true, message: full },
      },
    );
    await syncSelectedSessionMessageSubscription(state, { initialHistory: true });
    const loaded = refreshPageChat(state, {
      startup: true,
      awaitHistory: true,
      scheduleScroll: false,
    });
    try {
      await waitForSolid(() =>
        expect(requestCalls(request, "chat.history")[0]?.[1]).toMatchObject({
          sessionId,
          messageId: "large",
        }),
      );
      const loader = createSidebarFullMessageLoader(state, pane.context.gateway)!;
      const input = { sessionKey: state.sessionKey, messageId: "large", maxChars: 8_000_000 };
      const pending = loader.forRecovery!(input);
      held.resolve({ sessionId, messages: [partial] });
      await expect(pending).resolves.toBeNull();
      await waitForSolid(() => expect(chatHistoryRequests(state).oversizedRows).toBeUndefined());
      await expect(loader.forRecovery!(input)).resolves.toEqual({ ok: true, message: full });
      expect(requestCalls(request, "chat.history")).toHaveLength(1);
      expect(requestCalls(request, "chat.message.get")).toHaveLength(1);
    } finally {
      held.resolve({ sessionId, messages: [partial] });
      await loaded;
    }
  });

  it("publishes a readable saved answer before recovering an older oversized row", async () => {
    const sessionId = "saved-session";
    const answer = {
      ...nativeHistoryMessage(2, "Saved answer"),
      __openclaw: { id: "answer", seq: 2 },
    };
    const older = {
      ...nativeHistoryMessage(1, "Full older message"),
      __openclaw: { id: "older", seq: 1 },
    };
    const boundary = createDeferred<ChatHistoryResult>();
    const { pane, state, request } = reconnectPane(
      {},
      {
        "chat.metadata": { commands: [] },
        "sessions.messages.subscribe": ({ key }: { key: string }) => ({
          key,
          initialHistory: {
            ok: true,
            payload: {
              sessionId,
              messages: [
                {
                  role: "user",
                  content: "Preview",
                  __openclaw: { id: "older", seq: 1, truncated: true, reason: "oversized" },
                },
                answer,
              ],
              totalMessages: 2,
              completeSnapshot: true,
            },
          },
        }),
        "chat.history": ({ cursor }: { cursor?: string }) =>
          cursor === "before-answer"
            ? { sessionId, messages: [older], hasMore: false }
            : boundary.promise,
      },
    );
    await syncSelectedSessionMessageSubscription(state, { initialHistory: true });
    const loaded = refreshPageChat(state, {
      startup: true,
      awaitHistory: true,
      scheduleScroll: false,
    });
    try {
      await waitForSolid(() => expect(state.chatMessages).toEqual([answer]));
      expect(state.chatLoading).toBe(false);
      expect(requestCalls(request, "chat.history")).toHaveLength(0);
      expect(requestCalls(request, "chat.startup")).toHaveLength(0);
      expect(state.chatHistoryPagination.hasMore).toBe(true);
      const read = pane.loadOlderMessages(true);
      await waitForSolid(() =>
        expect(requestCalls(request, "chat.history")[0]?.[1]).toMatchObject({
          sessionId,
          messageId: "answer",
          limit: 1,
        }),
      );
      expect(state.chatMessages).toEqual([answer]);
      boundary.resolve({
        sessionId,
        messages: [answer],
        olderCursor: "before-answer",
        hasMore: true,
      });
      await read;
      expect(state.chatMessages).toEqual([older, answer]);
      expect(state.chatHistoryPagination.hasMore).toBe(false);
    } finally {
      boundary.resolve({ sessionId, messages: [answer] });
      await loaded;
    }
  });

  it.each(["scalar", "array", "zero", "newer-run"] as const)(
    "preserves original subscription indexes for a %s live prefix across older recovery",
    async (kind) => {
      const sessionId = "indexed-session";
      const runId = "indexed-run";
      const row = (id: string, seq: number, text: string, role = "assistant") => ({
        role,
        content: [{ type: "text", text }],
        __openclaw: { id, seq },
      });
      const first = row("first", 1, "First persisted prefix");
      const older = row("older", 2, "Full older question", "user");
      const placeholder = {
        ...older,
        content: [{ type: "text", text: "Older preview" }],
        __openclaw: { ...older["__openclaw"], truncated: true, reason: "oversized" },
      };
      const answer = row("answer", 3, "Readable saved answer");
      const later = row("later", 4, "Unrelated later question", "user");
      const scalar = kind === "scalar" || kind === "newer-run";
      const messages = scalar ? [placeholder, answer, later] : [first, placeholder, answer, later];
      const textFromMessage = scalar ? 1 : kind === "array" ? [0, 2] : 0;
      const persisted = scalar
        ? "Readable saved answer"
        : kind === "array"
          ? "First persisted prefix\n\nReadable saved answer"
          : "First persisted prefix";
      const boundary = createDeferred<ChatHistoryResult>();
      const { pane, state, request } = reconnectPane(
        {},
        {
          "chat.metadata": { commands: [] },
          "sessions.messages.subscribe": ({ key }: { key: string }) => ({
            key,
            initialHistory: {
              ok: true,
              payload: {
                sessionId,
                messages,
                totalMessages: messages.length,
                completeSnapshot: true,
                sessionInfo: {
                  key,
                  kind: "direct",
                  sessionId,
                  updatedAt: 1000,
                  hasActiveRun: true,
                  activeRunIds: [runId],
                  status: "running",
                },
                inFlightRun: {
                  runId,
                  text: " Live continuation",
                  textFromMessage,
                  startedAt: 1000,
                  events: [],
                },
              },
            },
          }),
          "chat.history": ({ cursor }: { cursor?: string }) =>
            cursor === "before-answer"
              ? {
                  sessionId,
                  messages: scalar ? [older] : [first, older],
                  hasMore: false,
                }
              : boundary.promise,
        },
      );
      await syncSelectedSessionMessageSubscription(state, { initialHistory: true });
      const loaded = refreshPageChat(state, {
        startup: true,
        awaitHistory: true,
        scheduleScroll: false,
      });
      const expectPrefix = () => {
        expect(state.chatRunId).toBe(runId);
        expect(state.chatStream).toBe(persisted + " Live continuation");
        expect(state.chatStreamSegments).toEqual([
          expect.objectContaining({ text: persisted, runId, persisted: true }),
        ]);
      };
      try {
        const visible = scalar ? [answer, later] : messages;
        await waitForSolid(() => expect(state.chatMessages).toEqual(visible));
        expect(state.chatLoading).toBe(false);
        expectPrefix();
        if (scalar) {
          expect(requestCalls(request, "chat.history")).toHaveLength(0);
          expect(state.chatHistoryPagination.hasMore).toBe(true);
        } else {
          expect(state.chatHistoryPagination).toEqual({
            hasMore: false,
            totalMessages: 4,
            completeSnapshot: true,
          });
        }
        const read = scalar ? pane.loadOlderMessages(true) : loaded;
        await waitForSolid(() =>
          expect(requestCalls(request, "chat.history")[0]?.[1]).toMatchObject({
            sessionId,
            messageId: scalar ? "answer" : "older",
            limit: 1,
          }),
        );
        expect(state.chatMessages).toEqual(visible);
        expectPrefix();
        if (kind === "newer-run") {
          adoptStartedChatRun(state, "newer-run", 2000);
          state.chatStream = "Newer live answer";
        }
        boundary.resolve(
          scalar
            ? {
                sessionId,
                messages: [answer],
                olderCursor: "before-answer",
                hasMore: true,
              }
            : { sessionId, messages: [older] },
        );
        await read;
        await waitForSolid(() =>
          expect(state.chatMessages).toEqual(
            scalar ? [older, answer, later] : [first, older, answer, later],
          ),
        );
        expect(requestCalls(request, "chat.history")).toHaveLength(scalar ? 2 : 1);
        expect(state.chatHistoryPagination.hasMore).toBe(false);
        if (kind === "newer-run") {
          expect(state.chatRunId).toBe("newer-run");
          expect(state.chatStream).toBe("Newer live answer");
        } else {
          expectPrefix();
        }
        expect(messages).toHaveLength(scalar ? 3 : 4);
      } finally {
        boundary.resolve({ sessionId, messages: [answer] });
        await loaded;
      }
    },
  );

  it.each([
    "scalar",
    "array",
    "live update",
    "live replacement",
    "newer run",
    "filtered wire row",
    "tool replay",
    "live tool",
    "live tool before run replacement",
    "leading scalar",
    "leading array",
  ] as const)("recovers an oversized source of the current live prefix (%s)", async (kind) => {
    const sessionId = "prefix-session";
    const runId = "prefix-run";
    const row = (id: string, seq: number, text: string) => ({
      role: "assistant",
      content: [{ type: "text", text }],
      __openclaw: { id, seq },
    });
    const first = row("first", 1, "First reply");
    const fullText = "Full persisted reply ".repeat(400);
    const full = row("large", 2, fullText);
    const placeholder = {
      ...full,
      content: [{ type: "text", text: "Preview" }],
      __openclaw: { id: "large", seq: 2, truncated: true, reason: "oversized" },
    };
    const last = row("last", 3, "Readable follow-up");
    const filtered = kind === "filtered wire row";
    const liveTool = kind === "live tool" || kind === "live tool before run replacement";
    const replaced = kind === "newer run" || kind === "live tool before run replacement";
    const hidden = { role: "user", content: [], __openclaw: { id: "hidden", seq: 0 } };
    const leading = kind === "leading scalar" || kind === "leading array";
    const messages = leading
      ? [placeholder, last]
      : filtered
        ? [hidden, first, placeholder, last]
        : [first, placeholder, last];
    const multiple = kind === "array";
    const tail = kind === "leading array" ? "\n\nReadable follow-up" : "";
    const before = multiple ? "First reply\n\nPreview" : "Preview" + tail;
    const after = multiple ? `First reply\n\n${fullText}` : fullText + tail;
    const boundary = createDeferred<ChatHistoryResult>();
    const { state, request } = reconnectPane(
      {},
      {
        "chat.metadata": { commands: [] },
        "sessions.messages.subscribe": ({ key }: { key: string }) => ({
          key,
          initialHistory: {
            ok: true,
            payload: {
              sessionId,
              messages,
              totalMessages: messages.length,
              completeSnapshot: true,
              sessionInfo: {
                key,
                kind: "direct",
                sessionId,
                updatedAt: 1000,
                hasActiveRun: true,
                activeRunIds: [runId],
                status: "running",
              },
              inFlightRun: {
                runId,
                text: " Live continuation",
                textFromMessage:
                  multiple || kind === "leading array" ? [0, 1] : leading ? 0 : filtered ? 2 : 1,
                startedAt: 1000,
                events:
                  kind === "tool replay"
                    ? [
                        agentEvent(
                          runId,
                          2,
                          "tool",
                          {
                            phase: "start",
                            name: "read",
                            toolCallId: "read-1",
                            bufferEnd: fullText.length + " Live".length,
                          },
                          key,
                        ),
                      ]
                    : [],
              },
            },
          },
        }),
        "chat.history": () => boundary.promise,
      },
    );
    await syncSelectedSessionMessageSubscription(state, { initialHistory: true });
    const loaded = refreshPageChat(state, {
      startup: true,
      awaitHistory: true,
      scheduleScroll: false,
    });
    try {
      await waitForSolid(() =>
        expect(requestCalls(request, "chat.history")[0]?.[1]).toMatchObject({
          sessionId,
          messageId: "large",
          limit: 1,
        }),
      );
      expect(state.chatStream).toBe(before + " Live continuation");
      expect(state.chatStreamSegments).toEqual([
        expect.objectContaining({ text: before, runId, persisted: true }),
      ]);
      if (liveTool) {
        const { handleAgentEvent } = await import("./tool-stream.ts");
        const start = agentEvent(
          runId,
          2,
          "tool",
          {
            phase: "start",
            name: "read",
            toolCallId: "read-1",
            textLengthBeforeTool: fullText.length + " Live".length,
          },
          state.sessionKey,
        );
        expect(handleAgentEvent(state, start)).toBe(true);
        expect(state.chatStreamSegments).toHaveLength(1);
      }
      if (kind === "live update") {
        state.chatStream = before + " Live continuation and later text";
      } else if (kind === "live replacement") {
        state.chatStream = "Newer authoritative answer";
      } else if (replaced) {
        adoptStartedChatRun(state, "newer-run", 2000);
        state.chatStream = "Newer live answer";
      }
      boundary.resolve({ sessionId, messages: [full] });
      await loaded;
      await waitForSolid(() =>
        expect(state.chatMessages).toEqual(leading ? [full, last] : [first, full, last]),
      );
      expect(state.chatStream).toBe(
        replaced
          ? "Newer live answer"
          : kind === "live replacement"
            ? "Newer authoritative answer"
            : after + " Live continuation" + (kind === "live update" ? " and later text" : ""),
      );
      if (kind === "live tool before run replacement") {
        expect(state.chatStreamSegments.some((part) => part.toolCallId === "read-1")).toBe(false);
      }
      if (!replaced) {
        expect(state.chatStreamSegments).toEqual([
          expect.objectContaining({ text: after, runId, persisted: true }),
          ...(kind === "tool replay" || liveTool
            ? [expect.objectContaining({ text: after + " Live", runId, toolCallId: "read-1" })]
            : []),
        ]);
        if (kind === "tool replay") {
          expect(state.chatToolMessages).toEqual([
            expect.objectContaining({ runId, toolCallId: "read-1" }),
          ]);
        }
      }
    } finally {
      boundary.resolve({ sessionId, messages: [full] });
      await loaded;
    }
  });

  it.each(["before", "after"] as const)(
    "resumes a retained oversized preview on warm catch-up (retired reply %s recovery)",
    async (timing) => {
      const sessionId = "recovery-session";
      const saved = nativeHistoryMessage(2, "Saved answer");
      const newest = {
        ...nativeHistoryMessage(3, "x".repeat(7500)),
        __openclaw: { id: "newest", seq: 3 },
      };
      const placeholder = {
        ...nativeHistoryMessage(3, "Preview"),
        __openclaw: { ...newest["__openclaw"], truncated: true, reason: "oversized" },
      };
      const retired = createDeferred<ChatHistoryResult>();
      const active = createDeferred<ChatHistoryResult>();
      let reads = 0;
      const { pane, state, request } = reconnectPane(
        {},
        {
          "chat.metadata": { commands: [] },
          "sessions.messages.subscribe": ({
            key,
            initialHistory,
          }: {
            key: string;
            initialHistory?: { cursor?: string };
          }) => ({
            key,
            initialHistory: {
              ok: true,
              payload: {
                sessionInfo: { key, kind: "direct", sessionId, updatedAt: 1000 },
                ...(initialHistory?.cursor
                  ? { kind: "delta", messages: [], deltaCursor: "resumed" }
                  : {
                      sessionId,
                      messages: [saved, placeholder],
                      hasMore: true,
                      olderCursor: "older",
                      deltaCursor: "retained",
                    }),
              },
            },
          }),
          "chat.history": () => (++reads === 1 ? retired.promise : active.promise),
        },
      );
      const fresh = { sessionId, messages: [newest] };
      try {
        await syncSelectedSessionMessageSubscription(state, { initialHistory: true });
        await refreshPageChat(state, { startup: true, awaitHistory: true, scheduleScroll: false });
        await waitForSolid(() => expect(reads).toBe(1));
        expect(state.chatMessages).toEqual([saved, placeholder]);
        const connected = pane.context.gateway.snapshot;
        disconnect(pane);
        pane.applyGatewaySnapshot(connected);
        await chatHistoryRequests(state).subscriptionReady;
        await waitForSolid(() => expect(state.chatHistoryCursor?.cursor).toBe("resumed"));
        expect(requestCalls(request, "sessions.messages.subscribe").at(-1)?.[1]).toMatchObject({
          initialHistory: { cursor: "retained", maxBytes: 256 * 1024 },
        });
        await waitForSolid(() => expect(reads).toBe(2));
        expect(state.chatMessages).toEqual([saved, placeholder]);
        expect(state.chatLoading).toBe(false);
        const deliverRetired = async () => {
          retired.resolve({ sessionId, messages: [{ ...newest, content: "Retired response" }] });
          await vi.dynamicImportSettled();
          flush();
        };
        if (timing === "before") {
          await deliverRetired();
          expect(state.chatMessages).toEqual([saved, placeholder]);
        }
        active.resolve(fresh);
        await waitForSolid(() => expect(state.chatMessages).toEqual([saved, newest]));
        if (timing === "after") {
          await deliverRetired();
        }
        expect(state.chatMessages).toEqual([saved, newest]);
        expect(state.chatHistoryPagination).toMatchObject({ hasMore: true, olderCursor: "older" });
        expect(state.chatHistoryCursor?.cursor).toBe("resumed");
        expect(requestCalls(request, "chat.startup")).toHaveLength(0);
        expect(requestCalls(request, "chat.history").map((call) => call[1])).toEqual(
          Array.from({ length: 2 }, () =>
            expect.objectContaining({ sessionId, messageId: "newest", limit: 1 }),
          ),
        );
        disconnect(pane);
        pane.applyGatewaySnapshot(connected);
        await chatHistoryRequests(state).subscriptionReady;
        await waitForSolid(() => expect(state.chatLoading).toBe(false));
        expect(reads).toBe(2);
      } finally {
        retired.resolve(fresh);
        active.resolve(fresh);
      }
    },
  );

  it.each([false, true])(
    "keeps the entire subscription page while interior rows recover (multiple: %s)",
    async (multiple) => {
      const sessionId = "saved-session";
      const row = (id: string, seq: number, text: string) => ({
        ...nativeHistoryMessage(seq, text),
        __openclaw: { id, seq },
      });
      const older = row("older", 1, "Earlier question");
      const saved = row("saved", 2, "Short saved answer");
      const interior = row("interior", 3, "x".repeat(7500));
      const follow = row("follow", 4, "Short follow-up");
      const last = row("last", 5, "y".repeat(7500));
      const placeholder = (message: typeof interior) => ({
        ...message,
        content: [{ type: "text", text: "Preview" }],
        __openclaw: { ...message["__openclaw"], truncated: true, reason: "oversized" },
      });
      const messages = [saved, placeholder(interior), follow];
      if (multiple) {
        messages.push(placeholder(last));
      }
      const pagination = {
        hasMore: true,
        olderCursor: "before-saved",
        nextOffset: messages.length,
        totalMessages: messages.length + 1,
      };
      const held = createDeferred<ChatHistoryResult>();
      const { pane, state, request } = reconnectPane(
        {},
        {
          "chat.metadata": { commands: [] },
          "sessions.messages.subscribe": ({ key }: { key: string }) => ({
            key,
            initialHistory: {
              ok: true,
              payload: { sessionId, messages, ...pagination, deltaCursor: "after-page" },
            },
          }),
          "chat.history": ({ cursor, messageId }: { cursor?: string; messageId?: string }) => {
            if (cursor === "before-saved") {
              return { sessionId, messages: [older], hasMore: false };
            }
            return messageId === "last" ? { sessionId, messages: [last] } : held.promise;
          },
        },
      );
      await syncSelectedSessionMessageSubscription(state, { initialHistory: true });
      const loaded = refreshPageChat(state, {
        startup: true,
        awaitHistory: true,
        scheduleScroll: false,
      });
      const full = { sessionId, messages: [interior] };
      try {
        await waitForSolid(() => expect(state.chatLoading).toBe(false));
        await waitForSolid(() =>
          expect(state.chatMessages.slice(0, 3)).toEqual(messages.slice(0, 3)),
        );
        expect(state.chatHistoryPagination).toEqual(pagination);
        expect(state.chatHistoryCursor?.cursor).toBe("after-page");
        await waitForSolid(() =>
          expect(requestCalls(request, "chat.history").map((call) => call[1])).toContainEqual(
            expect.objectContaining({ sessionId, messageId: "interior", limit: 1 }),
          ),
        );
        await pane.loadOlderMessages(true);
        expect(state.chatMessages.slice(0, 4)).toEqual([older, ...messages.slice(0, 3)]);
        expect(state.chatHistoryPagination.hasMore).toBe(false);
        held.resolve(full);
        await loaded;
        await waitForSolid(() =>
          expect(state.chatMessages).toEqual([
            older,
            saved,
            interior,
            follow,
            ...(multiple ? [last] : []),
          ]),
        );
        expect(state.chatHistoryPagination.hasMore).toBe(false);
        expect(state.chatHistoryCursor?.cursor).toBe("after-page");
        const reads = requestCalls(request, "chat.history").map((call) => call[1]);
        expect(reads).toHaveLength(multiple ? 3 : 2);
        expect(reads).toContainEqual(expect.objectContaining({ cursor: "before-saved" }));
        if (multiple) {
          expect(reads).toContainEqual(
            expect.objectContaining({ sessionId, messageId: "last", limit: 1 }),
          );
        }
        expect(requestCalls(request, "chat.startup")).toHaveLength(0);
      } finally {
        held.resolve(full);
        await loaded;
      }
    },
  );

  it.each([
    "scroll",
    "newer run",
    "replaced session",
    "wrong row",
    "wrong session",
    "steer",
    "replaced row",
  ] as const)(
    "publishes a saved prefix while the trailing oversized row is held (%s)",
    async (change) => {
      const sessionId = "saved-session";
      const runId = "current-run";
      const older = nativeHistoryMessage(1);
      const answer = {
        ...nativeHistoryMessage(2, "Saved answer"),
        __openclaw: { id: "answer", seq: 2 },
      };
      const newest = {
        ...nativeHistoryMessage(3, "x".repeat(7500)),
        __openclaw: { id: "newest", seq: 3 },
      };
      const placeholder = {
        ...nativeHistoryMessage(3, "Preview"),
        __openclaw: { ...newest["__openclaw"], truncated: true, reason: "oversized" },
      };
      const boundary = createDeferred<ChatHistoryResult>();
      const { pane, state, request } = reconnectPane(
        {},
        {
          "chat.metadata": { commands: [] },
          "sessions.messages.subscribe": ({ key }: { key: string }) => ({
            key,
            initialHistory: {
              ok: true,
              payload: {
                sessionId,
                messages: [answer, placeholder],
                hasMore: true,
                olderCursor: "before-answer",
                totalMessages: 3,
                sessionInfo: {
                  key,
                  kind: "direct",
                  sessionId,
                  updatedAt: 1000,
                  hasActiveRun: true,
                  activeRunIds: [runId],
                  status: "running",
                },
                inFlightRun: {
                  runId,
                  text: " continued",
                  textFromMessage: 0,
                  startedAt: 1000,
                  events: [],
                },
              },
            },
          }),
          "chat.history": ({ cursor }: { cursor?: string }) =>
            cursor === "before-answer"
              ? { sessionId, messages: [older], hasMore: false }
              : boundary.promise,
        },
      );
      await syncSelectedSessionMessageSubscription(state, { initialHistory: true });
      const loaded = refreshPageChat(state, {
        startup: true,
        awaitHistory: true,
        scheduleScroll: false,
      });
      const full = { sessionId, messages: [newest] };
      try {
        await waitForSolid(() => expect(requestCalls(request, "chat.history")).toHaveLength(1));
        await waitForSolid(() => expect(state.chatMessages).toEqual([answer, placeholder]));
        expect(state.chatLoading).toBe(false);
        expect(state.chatRunId).toBe(runId);
        expect(state.chatStream).toBe("Saved answer continued");
        expect(requestCalls(request, "chat.history")[0]?.[1]).toMatchObject({
          sessionId,
          messageId: "newest",
          limit: 1,
        });
        const steer = {
          ...nativeHistoryMessage(5, "Live steer"),
          __openclaw: {
            id: "steer",
            seq: 5,
            idempotencyKey: "steer:user",
            steerTargetRunId: runId,
          },
        };
        const replacement = { ...newest, content: [{ type: "text", text: "Newer saved content" }] };
        if (change === "steer" || change === "replaced row") {
          reduceChatSessionProjection(state, {
            type: "messagePersisted",
            message: change === "steer" ? steer : replacement,
          });
          expect(state.chatMessages).toEqual(
            change === "steer" ? [answer, placeholder, steer] : [answer, replacement],
          );
        } else if (change === "scroll") {
          await pane.loadOlderMessages(true);
          expect(state.chatMessages).toEqual([older, answer, placeholder]);
          expect(state.chatHistoryPagination.hasMore).toBe(false);
        } else if (change === "newer run") {
          adoptStartedChatRun(state, "next", 2000);
          state.chatStream = "Next reply";
        } else if (change === "replaced session") {
          state.currentSessionId = "successor";
        }
        boundary.resolve(
          change === "wrong row"
            ? { sessionId, messages: [answer] }
            : change === "wrong session"
              ? { ...full, sessionId: "other" }
              : full,
        );
        await loaded;
        if (
          change === "replaced session" ||
          change === "wrong row" ||
          change === "wrong session" ||
          change === "replaced row"
        ) {
          await vi.dynamicImportSettled();
          flush();
          expect(state.chatMessages).toEqual([
            answer,
            change === "replaced row" ? replacement : placeholder,
          ]);
        } else {
          await waitForSolid(() =>
            expect(state.chatMessages).toEqual(
              change === "scroll"
                ? [older, answer, newest]
                : change === "steer"
                  ? [answer, newest, steer]
                  : [answer, newest],
            ),
          );
          expect(state.chatRunId).toBe(change === "newer run" ? "next" : runId);
          expect(state.chatStream).toBe(
            change === "newer run" ? "Next reply" : "Saved answer continued",
          );
        }
        expect(requestCalls(request, "chat.startup")).toHaveLength(0);
        expect(requestCalls(request, "chat.history")).toHaveLength(change === "scroll" ? 2 : 1);
      } finally {
        boundary.resolve(full);
        await loaded;
      }
    },
  );

  it("retains the live reply and tool boundary when every opening row is oversized", async () => {
    const sessionId = "large-session";
    const runId = "large-run";
    const full = ["First persisted paragraph", "Second persisted paragraph"].map((text, i) => ({
      role: "assistant",
      content: [{ type: "text", text }],
      __openclaw: { id: "large-" + i, seq: i + 1 },
    }));
    const prefix = "First persisted paragraph\n\nSecond persisted paragraph";
    const { state, request } = reconnectPane(
      {},
      {
        "chat.metadata": { commands: [] },
        "sessions.messages.subscribe": ({ key }: { key: string }) => ({
          key,
          initialHistory: {
            ok: true,
            payload: {
              sessionId,
              messages: full.map((row) => ({
                role: row.role,
                content: [{ type: "text", text: "Preview" }],
                __openclaw: { ...row["__openclaw"], truncated: true, reason: "oversized" },
              })),
              sessionInfo: {
                key,
                kind: "direct",
                sessionId,
                updatedAt: 1000,
                hasActiveRun: true,
                activeRunIds: [runId],
              },
              inFlightRun: {
                runId,
                textFromMessage: [0, 1],
                text: " Live continuation",
                startedAt: 1000,
                events: [
                  agentEvent(
                    runId,
                    2,
                    "tool",
                    {
                      phase: "start",
                      name: "read",
                      toolCallId: "read-1",
                      bufferEnd: prefix.length + " Live".length,
                    },
                    key,
                  ),
                ],
              },
            },
          },
        }),
        "chat.history": ({ messageId }: { messageId?: string }) => ({
          sessionId,
          messages: [full[messageId === "large-0" ? 0 : 1]],
        }),
      },
    );
    await syncSelectedSessionMessageSubscription(state, { initialHistory: true });
    await refreshPageChat(state, { startup: true, awaitHistory: true, scheduleScroll: false });
    expect(state.chatRunId).toBe(runId);
    await waitForSolid(() => expect(state.chatMessages).toEqual(full));
    expect(state.chatStream).toBe(prefix + " Live continuation");
    expect(state.chatStreamSegments).toEqual([
      expect.objectContaining({ runId, text: prefix, persisted: true }),
      expect.objectContaining({ runId, text: prefix + " Live", toolCallId: "read-1" }),
    ]);
    expect(requestCalls(request, "chat.history").map(([, params]) => params)).toEqual([
      expect.objectContaining({ sessionId, messageId: "large-1", limit: 1 }),
      expect.objectContaining({ sessionId, messageId: "large-0", limit: 1 }),
    ]);
  });

  it("recovers oversized subscription rows with a bounded fresh tail and keeps older history accessible", async () => {
    const h = openingPane();
    h.dispatchConnect();
    await h.requested;
    h.pane.applyGatewaySnapshot(h.connected);
    h.subscription.resolve({
      key: h.state.sessionKey,
      initialHistory: {
        ok: true,
        payload: {
          sessionId: h.history.sessionId,
          messages: [
            {
              role: "assistant",
              __openclaw: { id: "large", seq: 9, truncated: true, reason: "oversized" },
            },
          ],
        },
      },
    });
    await waitForSolid(() => expect(h.state.chatMessages).toEqual(h.history.messages));
    expect(requestCalls(h.request, "chat.startup")).toHaveLength(0);
    expect(requestCalls(h.request, "chat.history")).toEqual([
      [
        "chat.history",
        expect.objectContaining({ limit: 1, maxBytes: 256 * 1024 }),
        expect.anything(),
      ],
    ]);
    expect(requestCalls(h.request, "sessions.messages.subscribe")).toHaveLength(1);
  });

  it.each(["authentication failure", "replacement before dispatch"] as const)(
    "retires pre-hello history after %s without adopting it",
    async (failure) => {
      const h = openingPane();
      const ready = chatHistoryRequests(h.state).subscriptionReady;
      if (failure === "authentication failure") {
        h.dispatchConnect();
        await h.requested;
        h.subscription.reject(new Error("Connection rejected during authentication"));
      }
      h.retireConnect();
      h.pane.applyGatewaySnapshot({ ...h.connected, phase: "offline", hello: null });
      await expect(ready).resolves.toBe(false);
      expect(h.state).toMatchObject({
        connected: false,
        chatMessages: [],
        chatMessage: "Unsent draft",
      });
      expect(h.state.chatSessionMessageSubscription ?? null).toBeNull();
      expect(h.sessions.captureConnectionScope()).toBeNull();
      expect(requestCalls(h.request, "sessions.messages.subscribe")).toHaveLength(
        failure === "authentication failure" ? 1 : 0,
      );
      expect(requestCalls(h.request, "chat.startup")).toHaveLength(0);
      expect(requestCalls(h.request, "chat.history")).toHaveLength(0);
      expect(requestCalls(h.request, "chat.send")).toHaveLength(0);
    },
  );

  it("keeps explicit mobile Outputs available during pending history only while presented", async () => {
    const { pane, state, request } = reconnectPane(new Promise<ChatHistoryResult>(() => {}));
    getPaneTestRuntime(pane).viewport = { mergedChrome: true };
    pane.connectedClient = null;
    pane.presented = false;
    pane.applyGatewaySnapshot(pane.context.gateway.snapshot);
    await waitForSolid(() => expect(requestCalls(request, "chat.startup")).toHaveLength(1));
    expect(chatHistoryRequests(state).historyLoad.phase).toBe("in-flight");
    expect(outputsDemand(pane)).toBeUndefined();
    expect(requestCalls(request, "artifacts.list")).toHaveLength(0);

    pane.presented = true;
    const retain = outputsDemand(pane);
    expect(retain).toBeTypeOf("function");
    const release = retain!();
    onTestFinished(() => release?.());
    expect(requestCalls(request, "artifacts.list")).toHaveLength(1);
    expect(chatHistoryRequests(state).historyLoad.phase).toBe("in-flight");
    pane.presented = false;
    expect(outputsDemand(pane)).toBeUndefined();
    expect(retain!()).toBeUndefined();
    expect(requestCalls(request, "artifacts.list")).toHaveLength(1);
  });

  it("publishes Details demand when the transcript settles without another pane update", async () => {
    preserveDocumentStyle();
    const { pane, state } = reconnectPane({ messages: [], sessionId: "outputs-session" });
    await loadChatHistory(state, { startup: true });
    const render = pane.render.bind(pane);
    let retain: ReturnType<typeof outputsDemand>;
    pane.render = () => {
      retain = render().layout?.header?.header.header.detailsControl?.chat?.retainOutputs;
      return emptyPresentation();
    };
    connectPaneTestView(pane);
    await pane.updateComplete;
    expect(retain).toBeTypeOf("function");
    const transcript = createDeferred<boolean>();
    pane.deferSessionHydrationUntilTranscript(state.sessionKey, transcript.promise);
    flush();
    expect(retain).toBeUndefined();
    transcript.resolve(true);
    await waitForSolid(() => expect(retain).toBeTypeOf("function"));
  });

  it("retires only Details Outputs demand before replacing connected clients", async () => {
    const { pane, state, request } = reconnectPane({
      messages: [],
      sessionId: "outputs-session",
    });
    await loadChatHistory(state, { startup: true });
    const retain = outputsDemand(pane);
    expect(retain).toBeTypeOf("function");
    const releaseDetails = retain!();
    const releaseFiles = retainSessionWorkspaceArtifacts(state);
    onTestFinished(() => {
      releaseDetails?.();
      releaseFiles();
    });
    expect(requestCalls(request, "artifacts.list")).toHaveLength(2);

    for (let replacement = 0; replacement < 2; replacement += 1) {
      const nextRequest = createReconnectRequest(new Promise<ChatHistoryResult>(() => {}));
      pane.applyGatewaySnapshot({
        ...pane.context.gateway.snapshot,
        client: createTestGatewayClient(nextRequest),
      });
      await waitForSolid(() => expect(requestCalls(nextRequest, "chat.startup")).toHaveLength(1));
      const artifactReads = requestCalls(nextRequest, "artifacts.list");
      expect(artifactReads).toHaveLength(1);
      expect(artifactReads[0]![1]).not.toHaveProperty("messageRole");
      releaseDetails?.();
      releaseDetails?.();
    }
  });

  it("gives an announced recovery scope its first dispatch opportunity before replaying prompts", async () => {
    const startup = createDeferred<ChatHistoryResult>();
    const { client, pane, state, request } = reconnectPane(startup.promise);
    const coordinator = createConnectionBootstrapCoordinator();
    onTestFinished(() => coordinator.reset());
    Object.defineProperty(client, "recoveryScopeReady", { get: () => false });
    pane.connectedClient = null;
    coordinator.setForegroundRoute(state.sessionKey);
    coordinator.setForegroundPane(getPaneTestRuntime(pane), {
      client,
      sessionKey: state.sessionKey,
      ready: true,
      replyRunId: () => "first",
      unattemptedSend: () => true,
    });
    coordinator.prioritizeReconnect(client);
    const replay = vi.fn();
    void pendingReconnectDispatch(client)?.ready.then(replay);
    const snapshot = pane.context.gateway.snapshot;
    pane.applyGatewaySnapshot({
      ...snapshot,
      hello: {
        ...snapshot.hello!,
        auth: {
          role: "operator",
          scopes: ["operator.read", "operator.write"],
          recoveryScope: "current",
        },
      },
    });
    await waitForSolid(() => expect(requestCalls(request, "chat.startup")).toHaveLength(1));
    expect(replay).not.toHaveBeenCalled();
    startup.resolve({ messages: [] });
    await waitForSolid(() => expect(replay).toHaveBeenCalledExactlyOnceWith(true));
    expect(coordinator.foregroundReady).toBe(false);
  });

  it("releases missed prompt recovery when storage is not ready to start the outbox", async () => {
    const startup = createDeferred<ChatHistoryResult>();
    const { client, pane, state, request } = reconnectPane(startup.promise);
    const owner = getPaneTestRuntime(pane);
    const coordinator = createConnectionBootstrapCoordinator();
    onTestFinished(() => coordinator.reset());
    Object.defineProperty(client, "recoveryScopeReady", { get: () => false });
    pane.connectedClient = null;
    coordinator.setForegroundRoute(state.sessionKey);
    coordinator.setForegroundPane(owner, {
      client,
      sessionKey: state.sessionKey,
      ready: true,
      replyRunId: () => "first",
      unattemptedSend: () => true,
    });
    coordinator.prioritizeReconnect(client);
    const release = vi.fn();
    const dispatch = pendingReconnectDispatch(client);
    expect(dispatch).toBeDefined();
    void dispatch?.ready.then(release);
    pane.applyGatewaySnapshot(pane.context.gateway.snapshot);
    await waitForSolid(() => expect(release).toHaveBeenCalledExactlyOnceWith(true));
    expect(requestCalls(request, "chat.send")).toHaveLength(0);
    expect(coordinator.foregroundReady).toBe(false);
    startup.resolve({ messages: [] });
  });

  it("adopts a persisted draft when recovery becomes ready without a transcript event", async () => {
    const text = "Saved draft from the previous tab";
    const { client, pane, state } = reconnectPane({ messages: [], sessionId: "empty-session" });
    let recoveryReady = false;
    Object.defineProperty(client, "recoveryScopeReady", { get: () => recoveryReady });
    const scope = {
      gatewayOwner: state.settings.gatewayUrl,
      recoveryScope: "test-recovery-scope",
      scopeKey: `chat:v3:${state.sessionKey}\u0000agent:main`,
    };
    vi.spyOn(draftStore, "prepareDurableComposerRecovery").mockResolvedValue({
      status: "ready",
      entries: [],
    });
    const read = vi
      .spyOn(draftStore, "readDurableComposerDraft")
      .mockImplementation(async (target) =>
        target.gatewayOwner === scope.gatewayOwner &&
        target.recoveryScope === scope.recoveryScope &&
        target.scopeKey === scope.scopeKey
          ? { status: "found", draft: { text, revision: 7, writeId: "saved", attachments: [] } }
          : { status: "not-found", revision: 0 },
      );
    vi.spyOn(draftStore, "writeDurableComposerDraft").mockResolvedValue({ status: "persisted" });
    const published: string[] = [];
    const stop = pane.chatState.composerDraft.subscribe(() => {
      published.push(pane.chatState.composerDraft.read().draft);
    });
    onTestFinished(stop);
    pane.chatState.composerPersistence.start();
    onTestFinished(() => pane.chatState.composerPersistence.stop());
    pane.connectedClient = null;
    const startup = vi.spyOn(pane, "deferSessionHydrationUntilTranscript");
    const snapshot = pane.context.gateway.snapshot;

    pane.applyGatewaySnapshot(snapshot);
    await startup.mock.calls[0]![1];
    expect(state).toMatchObject({ chatMessages: [], chatMessage: "" });
    expect(read).not.toHaveBeenCalled();
    recoveryReady = true;
    pane.applyGatewaySnapshot(snapshot);
    await waitForSolid(() => {
      expect(state.chatMessage).toBe(text);
      expect(published).toContain(text);
    });
    expect(state.chatMessages).toEqual([]);
  });

  it("keeps description reads behind a pending reply and lets the background roster catch up", async () => {
    const row = {
      key: "agent:main:active",
      kind: "direct" as const,
      sessionId: "active",
      updatedAt: 1,
    };
    const startup = createDeferred<ChatHistoryResult>();
    const { pane, state, client, request } = reconnectPane(startup.promise, {
      "sessions.describe": { session: row },
    });
    const release = holdReconnectReply(client, pane.context.connectionBootstrap);
    state.sessionKey = row.key;
    pane.sessionKey = row.key;
    pane.connectedClient = null;
    const hydration = vi.spyOn(pane, "deferSessionHydrationUntilTranscript");
    pane.applyGatewaySnapshot(pane.context.gateway.snapshot);
    await waitForSolid(() => expect(requestCalls(request, "chat.startup")).toHaveLength(1));
    expect(requestCalls(request, "sessions.describe")).toHaveLength(0);
    startup.resolve({ messages: [], sessionId: row.sessionId, sessionInfo: row });
    await hydration.mock.calls[0]![1];
    await vi.dynamicImportSettled();
    expect(state.currentSessionId).toBe(row.sessionId);
    expect(requestCalls(request, "sessions.describe")).toHaveLength(0);
    release();
    await waitForSolid(() => expect(requestCalls(request, "sessions.describe")).toHaveLength(1));
    await vi.dynamicImportSettled();
    expect(requestCalls(request, "sessions.describe")).toHaveLength(1);
  });

  it.each(["main", "research"])(
    "loads %s suggestions once when startup and session projection share a target",
    async (agentId) => {
      const listed = createDeferred<SessionSuggestionsListResult>();
      const row = {
        key: `agent:${agentId}:current`,
        kind: "direct" as const,
        sessionId: "suggestion-session",
        updatedAt: 1,
      };
      const { pane, state, sessions, request } = reconnectPane(
        { messages: [], sessionId: row.sessionId },
        {
          "session.suggestions.list": listed.promise,
          "sessions.list": sessionsResult([row], 1),
          "sessions.describe": { session: row },
        },
      );
      await sessions.refresh({ agentId: "main" });
      state.sessionKey = row.key;
      pane.sessionKey = row.key;
      state.sessionsResult = sessions.state.result;
      state.sessionsResultAgentId = "main";
      pane.connectedClient = null;
      const snapshot = pane.context.gateway.snapshot;
      const presence = ["owner", "alice"].map((id) => ({ ts: 0, user: { id } }));
      const connected = {
        ...snapshot,
        hello: { ...snapshot.hello!, snapshot: { presence } },
      };
      pane.context = {
        ...pane.context,
        gateway: { ...pane.context.gateway, readPresence: () => presence },
      };
      pane.applyGatewaySnapshot(connected);
      pane.applySessionsState(sessions.state);
      listed.resolve({ suggestions: [], role: "owner" });
      await pane.sessionSuggestionsRefreshPromise;
      expect(requestCalls(request, "session.suggestions.list")).toHaveLength(1);
      await pane.refreshSessionSuggestions();
      expect(requestCalls(request, "session.suggestions.list")).toHaveLength(2);

      pane.applyGatewaySnapshot({ ...connected, phase: "reconnecting", hello: null });
      pane.applyGatewaySnapshot(connected);
      pane.applySessionsState(sessions.state);
      await pane.sessionSuggestionsRefreshPromise;
      expect(requestCalls(request, "session.suggestions.list")).toHaveLength(3);
    },
  );

  it.each(["reconnect", "auth change", "authenticated owner", "pane disposal"])(
    "retires pairing QR credentials on %s without losing canonical history",
    async (transition) => {
      const text = { type: "text", text: "Scan this QR code with the OpenClaw iOS app:" };
      const canonical = {
        role: "assistant",
        content: [text],
        __openclaw: { id: "pairing-reply", seq: 1, runId: "pairing-run" },
      };
      const live = {
        ...canonical,
        content: [
          text,
          {
            type: "openclaw_pairing_qr",
            image_url: "data:image/png;base64,cGFpcmluZy1maXh0dXJl",
            expiresAtMs: Date.now() + 60_000,
            sensitive: true,
          },
        ],
      };
      const { client, pane, state } = reconnectPane({
        messages: [canonical],
        sessionId: "pairing-session",
      });
      const hello = sessionMutationGatewayHello();
      pane.context.gateway.snapshot.selfUser = { id: "fixture-user-before" };
      const connected = {
        ...pane.context.gateway.snapshot,
        client,
        phase: "connected" as const,
        hello: { ...hello, auth: { ...hello.auth, deviceToken: "fixture-token-before" } },
      };
      pane.applyGatewaySnapshot(connected);
      state.currentSessionId = "pairing-session";
      reduceChatSessionProjection(state, { type: "messagePersisted", message: live });
      reduceChatSessionProjection(state, {
        type: "runTerminal",
        runId: "pairing-run",
        status: "completed",
        message: live,
      });
      setChatRunOwner(state, "pairing-run");
      expect(state.chatMessages).toEqual([live]);
      const cached = {
        messages: [live],
        sessionId: "pairing-session",
        pagination: { hasMore: false as const },
      };
      const target = { sessionKey: state.sessionKey };
      const otherTarget = { sessionKey: "agent:main:other" };
      cacheChatSessionSnapshot(state.chatMessagesBySession, state, target, cached);
      cacheChatSessionSnapshot(state.chatMessagesBySession, state, otherTarget, {
        ...cached,
        messages: [canonical],
      });

      if (transition === "reconnect") {
        pane.applyGatewaySnapshot({ ...connected, phase: "reconnecting", hello: null });
      } else if (transition === "pane disposal") {
        pane.disconnectedCallback();
      } else if (transition === "authenticated owner") {
        pane.context.gateway.snapshot.selfUser = { id: "fixture-user-after" };
        pane.applyGatewaySnapshot({
          ...connected,
          selfUser: pane.context.gateway.snapshot.selfUser,
        });
      } else {
        pane.applyGatewaySnapshot({
          ...connected,
          hello: { ...hello, auth: { ...hello.auth, deviceToken: "fixture-token-after" } },
        });
      }

      expect(state.chatMessages).toEqual([canonical]);
      expect(getChatSessionProjection(state).runs["pairing-run"]?.message).toEqual(canonical);
      expect(getChatRunOwner(state)).toBe("pairing-run");
      expect(readChatMessagesFromCache(state.chatMessagesBySession, state, target)).toEqual([]);
      expect(readChatMessagesFromCache(state.chatMessagesBySession, state, otherTarget)).toEqual([
        canonical,
      ]);
      if (transition === "reconnect") {
        pane.applyGatewaySnapshot(connected);
      }
      if (transition !== "pane disposal") {
        await loadChatHistory(state, { startup: true });
        expect(state.chatMessages).toEqual([canonical]);
      }
    },
  );

  it("notifies the owning shell after a pane leaves its DOM subtree", async () => {
    const { pane } = presentationPane();
    const lifecycle = pane as TestChatPane & { readonly conversationPresented: boolean };
    const shell = document.createElement("openclaw-app-shell");
    const presentations: Array<{ paneCount: number; conversationPresented: boolean }> = [];
    shell.addEventListener("openclaw-chat-pane-lifecycle-changed", () => {
      presentations.push({
        paneCount: shell.querySelectorAll("openclaw-chat-runtime-test").length,
        conversationPresented: lifecycle.conversationPresented,
      });
    });
    shell.append(pane.element);
    connectPaneTestView(pane);
    await pane.updateComplete;
    pane.remove();
    pane.disconnectedCallback();

    expect(presentations).toEqual([
      { paneCount: 1, conversationPresented: false },
      { paneCount: 1, conversationPresented: true },
      { paneCount: 0, conversationPresented: false },
    ]);
  });

  it("renders once while initially hidden, then presents current owner state on reveal", async () => {
    const visibility = trackVisibility("hidden");
    const { pane, state } = presentationPane();
    const lifecycle = pane;
    const renderedNames: string[] = [];
    lifecycle.render = () => {
      renderedNames.push(state.assistantName);
      return emptyPresentation();
    };
    connectPaneTestView(lifecycle);
    await lifecycle.updateComplete;
    const performUpdate = vi.spyOn(lifecycle, "render");
    const cancelAnimationFrame = vi.spyOn(globalThis, "cancelAnimationFrame");

    state.chatStreamRenderFrame = 7;
    visibility("hidden");
    expect(cancelAnimationFrame).toHaveBeenCalledWith(7);
    expect(state.chatStreamRenderFrame).toBeNull();
    state.assistantName = "First hidden update";
    state.assistantName = "Current hidden update";
    await Promise.resolve();
    expect(performUpdate).not.toHaveBeenCalled();

    setConnected(lifecycle, false);
    lifecycle.disconnectedCallback();

    setConnected(lifecycle, true);
    connectPaneTestView(lifecycle);
    await lifecycle.updateComplete;
    flush();
    const remountedReads = performUpdate.mock.calls.length;
    state.assistantName = "Latest remounted hidden update";
    flush();
    expect(performUpdate).toHaveBeenCalledTimes(remountedReads);
    visibility("visible");
    await lifecycle.updateComplete;
    expect(performUpdate).toHaveBeenCalledTimes(remountedReads + 1);
    expect(renderedNames.at(-1)).toBe("Latest remounted hidden update");

    setConnected(lifecycle, false);
    lifecycle.disconnectedCallback();
    state.assistantName = "Detached update";
    await lifecycle.updateComplete;
    expect(renderedNames.at(-1)).toBe("Latest remounted hidden update");
  });

  it("retires connection-owned work and fully tears down realtime Talk on disconnect", () => {
    const retireModelOverride = vi.fn();
    const { pane, state } = createTestChatPane({
      sessions: createSessionCapabilityFixture({ retireModelOverride }),
    });
    state.sessionKey = "global";
    state.chatModelSwitchPromises = { global: new Promise<boolean>(() => {}) };
    state.chatSending = true;
    state.chatSendingScopeKey = "agent:main";
    state.guardianNotices = [
      {
        key: "guardian:old-run:review:denied",
        runId: "old-run",
        timestamp: 1,
        kind: "denied",
        command: "private command",
      },
    ];
    const cancelCommit = vi.fn();
    state.renderLifecycle.afterCommit = () => cancelCommit;
    scheduleChatScroll(state);
    const stop = vi.fn(() => {
      expect(state.realtimeTalk.snapshot.realtimeTalkSession).toBeNull();
      return Promise.resolve();
    });
    state.realtimeTalk.update({
      realtimeTalkSession: {
        stop,
      } as unknown as ChatPageHost["realtimeTalk"]["snapshot"]["realtimeTalkSession"],
      realtimeTalkActive: true,
      realtimeTalkStatus: "listening",
    });

    disconnect(pane);

    expect(cancelCommit).toHaveBeenCalledOnce();
    expect(retireModelOverride).toHaveBeenCalledWith("global");
    expect(state).toMatchObject({
      guardianNotices: [],
      chatSending: false,
      chatSendingScopeKey: null,
    });
    expect(state.chatModelSwitchPromises).toEqual({});
    expect(stop).toHaveBeenCalledOnce();
    expect(state.realtimeTalk.snapshot).toMatchObject({
      realtimeTalkActive: false,
      realtimeTalkStatus: "idle",
    });
  });

  it.each([
    ["direct", false, undefined, false, 1],
    ["unresolved ingress", true, undefined, false, 0],
    ["owner ingress", true, GATEWAY_OWNER_PROFILE_ID, false, 0],
    ["full owner ingress", true, GATEWAY_OWNER_PROFILE_ID, true, 1],
    ["person ingress", true, "verified-person", false, 1],
  ] as const)(
    "gates pending questions after a %s reconnect",
    async (_surface, remoteIngress, profileId, full, questions) => {
      if (remoteIngress) {
        document.documentElement.setAttribute("data-openclaw-remote-ingress", "true");
      }
      const { request, client, pane, state } = reconnectPane({ messages: [] });
      const hello = sessionMutationGatewayHello(
        full ? ["operator.admin"] : ["operator.read", "operator.write"],
      );
      const snapshot = {
        ...pane.context.gateway.snapshot,
        client,
        selfUser: profileId
          ? { id: profileId, identity: { type: "profile" as const, id: profileId } }
          : undefined,
        hello: {
          ...hello,
          features: { methods: [...(hello.features?.methods ?? []), "question.list"] },
        },
      };
      disconnect(pane);
      pane.applyGatewaySnapshot({ ...snapshot, phase: "connected" });

      await expect(chatHistoryRequests(state).subscriptionReady).resolves.toBe(true);
      expect(requestCalls(request, "chat.startup")).toHaveLength(1);
      expect(requestCalls(request, "question.list")).toHaveLength(questions);
    },
  );

  it.each([
    { mode: "online", outcome: "no-active-run", change: "default agent" },
    { mode: "queued", outcome: "failure", change: "main key" },
  ] as const)(
    "retires a $mode Stop's $outcome presentation after agents.list changes the $change",
    async ({ mode, outcome, change }) => {
      const response = createDeferred<unknown>();
      const request = vi.fn(() => response.promise);
      const client = createTestGatewayClient(request);
      const { state } = createTestChatPane({
        client,
        sessions: createSessionCapabilityFixture(),
      });
      const refreshCurrentChat = vi.fn(async () => {});
      state.refreshCurrentChat = refreshCurrentChat;
      state.sessionKey = "main";
      state.chatRunId = "original-run";
      state.assistantAgentId = "main";
      state.hello = {
        ...sessionMutationGatewayHello(),
        snapshot: {
          sessionDefaults: {
            defaultAgentId: "main",
            mainKey: "main",
            mainSessionKey: "agent:main:main",
          },
        },
      };
      let stopping: Promise<void | boolean> | undefined;
      try {
        if (mode === "queued") {
          state.connected = false;
          await handleAbortChat(state, { preserveDraft: true });
          state.connected = true;
        } else {
          stopping = handleAbortChat(state, { preserveDraft: true });
        }
        applyChatAgentsList(
          state,
          {
            defaultId: change === "default agent" ? "work" : "main",
            mainKey: change === "main key" ? "home" : "main",
            scope: "per-sender",
            agents: [
              { id: "main", kind: "agent" },
              { id: "work", kind: "agent" },
            ],
          },
          client,
        );
        expect(state).toMatchObject({ sessionKey: "main", chatRunId: "original-run" });
        state.chatError = "Replacement scope warning";
        state.lastError = state.chatError;
        if (mode === "queued") {
          stopping = replayPendingChatAbort(state);
        }
        expect(request).toHaveBeenCalledOnce();
        if (outcome === "failure") {
          response.reject(new Error("Previous Stop acknowledgement failed"));
        } else {
          response.resolve({ ok: true, aborted: false, runIds: [] });
        }
        await stopping;
        expect(refreshCurrentChat).not.toHaveBeenCalled();
        expect(state).toMatchObject({
          chatError: "Replacement scope warning",
          lastError: "Replacement scope warning",
          chatRunId: "original-run",
        });
        if (mode === "queued") {
          expect(state.pendingAbort).toBeNull();
          await expect(replayPendingChatAbort(state)).resolves.toBe(false);
        }
      } finally {
        response.resolve({ aborted: true });
        await stopping;
      }
    },
  );

  it("automatically replays the pending exact-run Stop on reconnect", async () => {
    const { pane, state, request } = reconnectPane(new Promise<ChatHistoryResult>(() => {}), {
      "chat.abort": { aborted: true },
    });
    const snapshot = pane.context.gateway.snapshot;
    disconnect(pane);
    state.sessionKey = "agent:main";
    state.chatRunId = "run-main";
    await handleAbortChat(state, { preserveDraft: true });

    const hello = sessionMutationGatewayHello(["operator.write"]);
    pane.applyGatewaySnapshot({
      ...snapshot,
      phase: "connected",
      hello: {
        ...hello,
        auth: { ...hello.auth, recoveryScope: "test-recovery-scope" },
        features: { methods: ["chat.abort"] },
      },
    });
    await vi.waitFor(() =>
      expect(request).toHaveBeenCalledWith("chat.abort", {
        userInitiated: true,
        sessionKey: "agent:main",
        runId: "run-main",
      }),
    );
    expect(state.pendingAbort).toBeNull();
    pane.applyGatewaySnapshot({ ...snapshot, phase: "connected" });
    expect(requestCalls(request, "chat.abort")).toHaveLength(1);
  });
});
