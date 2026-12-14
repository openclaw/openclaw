/* @vitest-environment jsdom */
/* @vitest-environment-options {"url":"http://chat-pane-connection-lifecycle.test/"} */
import { GatewayProtocolRequestTimeoutError } from "@openclaw/gateway-client/browser";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { SessionSuggestionsListResult } from "../../../../packages/gateway-protocol/src/schema/sessions-suggestions.js";
import { GATEWAY_OWNER_PROFILE_ID } from "../../../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import * as draftStore from "../../lib/chat/composer-draft-store.runtime.ts";
import { readSessionMethodAccess } from "../../lib/session-method-access.ts";
import { sessionsResult } from "../../lib/sessions/session-capability.test-support.ts";
import { sessionMutationGatewayHello } from "../../test-helpers/gateway-methods.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import type { ChatHistoryResult } from "./chat-history-snapshot.ts";
import { chatHistoryRequests } from "./chat-history-state.ts";
import { disposeSelectedSessionMessageSubscription, syncSelectedSessionMessageSubscription } from "./chat-history-subscription.ts";
import { loadChatHistory } from "./chat-history.ts";
import { requestCalls } from "./chat-host.test-support.ts";
import { inlineCommandPresentation } from "./chat-inline-command-presentation.ts";
import { createChatPaneResourceProps } from "./chat-pane-resource-presentation.ts";
import {
  cleanupConnectionLifecycle,
  disconnect,
  reconnectPane,
} from "./chat-pane-connection.test-support.ts";
import { nativeHistoryMessage } from "./chat-pane.test-support.ts";
import { applyChatCacheSnapshot, cacheChatSessionSnapshot } from "./session-message-cache.ts";

afterEach(cleanupConnectionLifecycle);

function approvalReply(key: string) {
  return {
    key,
    approvalReplay: { sessionKey: key, approvals: [], updatedAtMs: 1, truncated: false },
  };
}

function openingPane(approvals = false) {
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
    messages: [
      {
        role: "assistant",
        content: [{ type: "text", text: "Pipelined transcript" }],
        __openclaw: { seq: 1 },
      },
    ],
    sessionId: "pipeline-session",
  } satisfies ChatHistoryResult;
  const requestApproval = vi.fn(() => approval.promise);
  const fixture = reconnectPane(history, {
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
      const recoveredMessages = [
        { role: "assistant", content: "Recovered shared history", __openclaw: { seq: 1 } },
      ];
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
        const historyLoad = chatHistoryRequests(h.state).historyLoad;
        if (historyLoad.phase === "in-flight") {
          await historyLoad.promise;
        }
        expect(h.state.chatMessages).toEqual(recoveredMessages);
        expect(chatHistoryRequests(h.state).historyLoad.phase).toBe("committed");
        expect(requestCalls(h.request, "chat.startup")).toHaveLength(1);
        expect(requestCalls(h.request, "chat.history")).toHaveLength(0);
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
              maxBytes: 256 * 1024,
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
});
