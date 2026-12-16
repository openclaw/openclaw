/* @vitest-environment jsdom */
/* @vitest-environment-options {"url":"http://chat-pane-stop.test/"} */

import { describe, expect, it, onTestFinished, vi } from "vitest";
import { SESSION_ABORT_KEEPS_QUEUE } from "../../../../packages/gateway-protocol/src/server-capabilities.js";
import type { GatewaySessionRow } from "../../api/types.ts";
import type { ApplicationGatewaySnapshot } from "../../app/gateway.ts";
import { createTestSessionCapability } from "../../lib/sessions/session-capability.test-support.ts";
import { createSessionsListResult } from "../../test-helpers/chat-model.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { sessionMutationGatewayHello } from "../../test-helpers/gateway-methods.ts";
import { createChatPaneSessionActionCallbacks } from "./chat-pane-session-controls.ts";
import { createTestChatPane } from "./chat-pane.test-support.ts";
import { createSessionCapabilityFixture } from "./chat-session-capability.test-support.ts";
import { createTestTranscript } from "./chat-view.test-helpers.ts";
import { mountChatThread } from "./components/chat-thread.test-support.ts";
import {
  installTranscriptDomMocks,
  resetTranscriptTestDom,
  threadProps,
} from "./components/chat-transcript.test-support.ts";
import { handleAbortChat, replayPendingChatAbort } from "./run-lifecycle.ts";

function sessionsWith(...sessions: GatewaySessionRow[]) {
  return { ...createSessionsListResult(), sessions };
}

function createStopFixture(scopes = ["operator.write"], useSessionOwner = false) {
  const gatewayHello = (nextScopes = scopes) => {
    const hello = sessionMutationGatewayHello(nextScopes);
    hello.features = { ...hello.features, capabilities: [SESSION_ABORT_KEEPS_QUEUE] };
    return hello;
  };
  const request = vi.fn(async (_method: string, _params?: unknown): Promise<unknown> => ({
    aborted: true,
  }));
  const client = createTestGatewayClient(request);
  const sessions = useSessionOwner
    ? createTestSessionCapability({
        snapshot: { client, phase: "connected", hello: sessionMutationGatewayHello(scopes) },
        subscribe: () => () => undefined,
        subscribeEvents: () => () => undefined,
      })
    : createSessionCapabilityFixture();
  if (useSessionOwner) {
    onTestFinished(() => sessions.dispose());
  }
  const { pane, state } = createTestChatPane({ client, sessions });
  state.chatRunId = "original-run";
  state.chatMessage = "keep this draft";
  state.pendingAbort = null;
  const session: GatewaySessionRow = {
    key: state.sessionKey,
    kind: "direct",
    sessionId: "original-session",
    sharingRole: "owner",
    hasActiveRun: true,
    activeRunIds: ["original-run"],
    status: "running",
    updatedAt: 1,
  };
  state.sessionsResult = sessionsWith(session);
  let snapshot: ApplicationGatewaySnapshot = {
    ...pane.context.gateway.snapshot,
    hello: gatewayHello(),
  };
  state.hello = snapshot.hello;
  const onDenied = vi.fn();
  const callbacks = (sessionParticipationBlocked = false) =>
    createChatPaneSessionActionCallbacks({
      getSnapshot: () => snapshot,
      state,
      sessionParticipationBlocked,
      onDenied,
      onRewind: vi.fn(async () => true),
      onFork: vi.fn(async () => {}),
    });
  const disconnect = (nextClient: typeof state.client = client) => {
    snapshot = { ...snapshot, client: nextClient, phase: "reconnecting", hello: null };
    pane.applyGatewaySnapshot(snapshot);
  };
  const reconnect = (nextScopes = scopes, methods?: string[], recoveryScope?: string) => {
    const hello = gatewayHello(nextScopes);
    if (hello.auth && recoveryScope !== undefined) {
      hello.auth.recoveryScope = recoveryScope;
    }
    if (methods) {
      hello.features = { ...hello.features, methods };
    }
    snapshot = { ...snapshot, phase: "connected", hello };
    state.connected = true;
    state.hello = snapshot.hello;
  };
  return { pane, state, session, client, request, callbacks, disconnect, reconnect, onDenied };
}

it("keeps background progress and Stop scoped to the moved run while the copy is busy", async () => {
  const { observeMovedTurn } = await import("./chat-moved-turn.runtime.ts");
  const source = { sessionKey: "agent:main:dashboard:original", sessionId: "original" };
  const row: GatewaySessionRow = {
    key: source.sessionKey,
    sessionId: source.sessionId,
    kind: "direct",
    status: "running",
    hasActiveRun: true,
  };
  const events: Record<string, unknown>[] = [];
  const request = vi.fn(async (method: string, _params?: unknown) =>
    method === "chat.history"
      ? {
          sessionId: source.sessionId,
          inFlightRun: { runId: "moved", startedAt: 123, events: [...events] },
        }
      : { aborted: true },
  );
  const subscribeMessages = vi.fn(async () => ({ key: source.sessionKey, agentId: "main" }));
  subscribeMessages.mockRejectedValueOnce(new Error("Subscription unavailable"));
  const { pane, state, emitGatewayEvent } = createTestChatPane({
    client: createTestGatewayClient(request),
    sessions: createSessionCapabilityFixture({
      subscribeMessages,
      unsubscribeMessages: vi.fn(),
    }),
  });
  state.chatRunId = "foreground";
  const observer = observeMovedTurn(
    pane.context,
    state,
    source,
    "moved",
    "main",
    () => true,
    () => row,
  );
  onTestFinished(observer.stop);
  await vi.waitFor(() => expect(state.chatError).toContain("Subscription unavailable"));
  await vi.waitFor(() => expect(state.backgroundWorkflow?.startedAt).toBe(123));
  expect(state.backgroundWorkflow?.stop).toBeTypeOf("function");
  events.push({
    runId: "moved",
    sessionKey: source.sessionKey,
    seq: 1,
    ts: 124,
    stream: "tool",
    data: { phase: "start", toolCallId: "missed", name: "read" },
  });
  row.activeRunIds = ["moved"];
  observer.refresh();
  await vi.waitFor(() => expect(state.chatError).toBeNull());
  await vi.waitFor(() =>
    expect(state.backgroundWorkflow?.tools).toMatchObject([
      { runId: "moved", toolCallId: "missed" },
    ]),
  );
  const usage = (runId: string, outputTokens: number) =>
    emitGatewayEvent("agent", {
      runId,
      sessionKey: source.sessionKey,
      seq: 2,
      stream: "usage",
      data: { outputTokens },
    });
  usage("moved", 24);
  usage("another", 71);
  expect(state.backgroundWorkflow?.outputTokens).toBe(24);
  installTranscriptDomMocks();
  const transcript = createTestTranscript("workflow-copy");
  const props = threadProps("workflow-copy", state.sessionKey, [], {
    backgroundWorkflow: state.backgroundWorkflow,
    showToolCalls: true,
  });
  const view = mountChatThread(props, transcript);
  onTestFinished(() => {
    view.unmount();
    transcript.dispose();
    resetTranscriptTestDom();
  });
  const details = view.container.querySelector<HTMLDetailsElement>("details[data-workflow-run]");
  expect(details?.open).toBe(false);
  details?.querySelector("summary")?.click();
  expect(details?.open).toBe(true);
  const activity = "[data-workflow-run] .chat-group--activity";
  await vi.waitFor(() => expect(view.container.querySelector(activity)).not.toBeNull());
  view.update({ ...props, showToolCalls: false });
  expect(view.container.querySelector(activity), "hidden tool rows").toBeNull();
  expect(
    view.container.querySelector("[data-workflow-run] .chat-subagent-detail__stop"),
  ).not.toBeNull();
  expect(
    view.container.querySelector("[data-workflow-run] .chat-working-indicator__tokens")
      ?.textContent,
  ).toContain("24");
  const snapshot = pane.context.gateway.snapshot;
  const access = vi.spyOn(pane.context.gateway, "snapshot", "get").mockReturnValue({
    ...snapshot,
    hello: sessionMutationGatewayHello(["operator.read"]),
  });
  observer.refresh();
  expect(state.backgroundWorkflow?.stop).toBeUndefined();
  access.mockRestore();
  observer.refresh();
  expect(subscribeMessages).toHaveBeenCalledTimes(2);
  const stop = state.backgroundWorkflow?.stop;
  expect(stop).toBeTypeOf("function");
  stop?.();
  expect(request).toHaveBeenCalledWith("sessions.abort", {
    key: source.sessionKey,
    agentId: "main",
    runId: "moved",
  });
  expect(state.chatRunId).toBe("foreground");
  request.mockClear();
  row.activeRunIds = ["replacement"];
  observer.refresh();
  stop?.();
  expect(state.backgroundWorkflow).toBeUndefined();
  expect(request).not.toHaveBeenCalled();
});

describe("chat pane compact intent", () => {
  it("dispatches through the existing command owner only with current admin access", async () => {
    const fixture = createStopFixture(["operator.admin"]);
    const send = vi.fn(async () => {});
    fixture.state.handleSendChat = send;
    const compact = fixture.callbacks().onCompact;
    expect(compact).toBeTypeOf("function");
    await compact?.();
    expect(send).toHaveBeenCalledExactlyOnceWith("/compact");
    send.mockClear();
    fixture.reconnect(["operator.read"]);
    await compact?.();
    expect(send).not.toHaveBeenCalled();
    expect(fixture.onDenied).toHaveBeenCalledOnce();
    expect(fixture.callbacks().onCompact).toBeUndefined();
  });

  it.each(["session", "run", "connection"])("rejects a stale %s target", async (change) => {
    const fixture = createStopFixture(["operator.admin"]);
    const send = vi.fn(async () => {});
    fixture.state.handleSendChat = send;
    const compact = fixture.callbacks().onCompact;
    if (change === "session") {
      fixture.session.sessionId = "replacement-session";
    } else if (change === "run") {
      fixture.state.chatRunId = "replacement-run";
    } else {
      fixture.disconnect();
    }
    await compact?.();
    expect(send).not.toHaveBeenCalled();
  });
});

describe("chat pane Stop intent", () => {
  it("stops the session like /stop even with a local run and keeps the draft", async () => {
    const fixture = createStopFixture();
    fixture.callbacks().onAbort?.();
    expect(fixture.request).toHaveBeenCalledExactlyOnceWith("sessions.abort", {
      key: fixture.session.key,
      userInitiated: true,
    });
    expect(fixture.state.chatMessage).toBe("keep this draft");
  });

  it("does not fall back to exact Stop when session Stop becomes unavailable", () => {
    const fixture = createStopFixture();
    const stop = fixture.callbacks().onAbort;
    fixture.reconnect(undefined, ["chat.abort"]);
    stop?.();
    expect(fixture.request).not.toHaveBeenCalled();
    expect(fixture.onDenied).toHaveBeenCalledOnce();
  });

  it("keeps exact Stop when a reconnect loses the queue-preservation guarantee", () => {
    const fixture = createStopFixture();
    const stop = fixture.callbacks().onAbort;
    fixture.reconnect();
    if (!fixture.state.hello?.features) {
      throw new Error("Expected reconnected Gateway features");
    }
    fixture.state.hello.features.capabilities = [];
    stop?.();
    expect(fixture.request).toHaveBeenCalledExactlyOnceWith("chat.abort", {
      sessionKey: fixture.session.key,
      runId: "original-run",
      userInitiated: true,
    });
  });

  it.each(["operator.sessions.read", "operator.write"])(
    "keeps send invitations on exact Stop even with %s",
    async (scope) => {
      const fixture = createStopFixture([scope]);
      Object.assign(fixture.session, { sharingRole: "member", invitedAccess: "send" });
      fixture.callbacks().onAbort?.();
      expect(fixture.request).toHaveBeenCalledExactlyOnceWith("chat.abort", {
        sessionKey: fixture.session.key,
        runId: "original-run",
        userInitiated: true,
      });
      expect(fixture.state.chatMessage).toBe("keep this draft");
      fixture.state.chatRunId = null;
      expect(fixture.callbacks().onAbort).toBeUndefined();
    },
  );

  it("keeps the subagent confirmation bound to the displayed child run", () => {
    const fixture = createStopFixture();
    fixture.state.sessionKey = "agent:main:subagent:child";
    Object.assign(fixture.session, { key: fixture.state.sessionKey, classification: "subagent" });
    fixture.callbacks().onAbort?.();
    expect(fixture.request).toHaveBeenCalledExactlyOnceWith("chat.abort", {
      sessionKey: fixture.session.key,
      runId: "original-run",
      userInitiated: true,
    });
  });

  it.each(["read", "suggest", undefined] as const)(
    "does not revive a participant Stop after invitation changes to %s",
    async (invitedAccess) => {
      const fixture = createStopFixture(["operator.sessions.read"]);
      Object.assign(fixture.session, { sharingRole: "member", invitedAccess: "send" });
      const stop = fixture.callbacks().onAbort;
      expect(stop).toBeTypeOf("function");
      fixture.disconnect();
      stop?.();
      fixture.session.invitedAccess = invitedAccess;
      fixture.reconnect();
      expect(await replayPendingChatAbort(fixture.state)).toBe(false);
      expect(fixture.state.pendingAbort).toBeNull();
      stop?.();
      expect(fixture.callbacks().onAbort).toBeUndefined();
      fixture.session.invitedAccess = "send";
      expect(await replayPendingChatAbort(fixture.state)).toBe(false);
      expect(fixture.request).not.toHaveBeenCalled();
    },
  );

  it("leaves adopted-run ownership to the Gateway and shows a denial without broad fallback", async () => {
    const fixture = createStopFixture(["operator.sessions.read"]);
    Object.assign(fixture.session, { sharingRole: "member", invitedAccess: "send" });
    fixture.request.mockRejectedValue(
      new Error("Only the initiating participant can stop this run"),
    );
    const stop = fixture.callbacks().onAbort;
    expect(stop).toBeTypeOf("function");
    stop?.();
    await vi.waitFor(() => expect(fixture.state.chatError).toContain("initiating participant"));
    expect(fixture.request).toHaveBeenCalledExactlyOnceWith("chat.abort", {
      sessionKey: fixture.session.key,
      runId: "original-run",
      userInitiated: true,
    });
    expect(fixture.state.chatRunId).toBe("original-run");
    expect(fixture.state.chatMessage).toBe("keep this draft");
  });

  it.each([
    { scope: "operator.write", method: "chat.abort", renderBeforeDisconnect: true },
    { scope: "operator.sessions.write", method: "chat.abort", renderBeforeDisconnect: false },
    { scope: "operator.sessions.read", method: "chat.abort", renderBeforeDisconnect: true },
    { scope: "operator.sessions.read", method: "chat.abort", renderBeforeDisconnect: false },
  ])(
    "replays only the captured run once via $method with $scope (rendered online=$renderBeforeDisconnect)",
    async ({ scope, method, renderBeforeDisconnect }) => {
      const fixture = createStopFixture([scope]);
      if (scope === "operator.sessions.read") {
        Object.assign(fixture.session, { sharingRole: "member", invitedAccess: "send" });
      }
      const renderedStop = renderBeforeDisconnect ? fixture.callbacks().onAbort : undefined;
      fixture.disconnect();
      const stop = renderBeforeDisconnect ? renderedStop : fixture.callbacks().onAbort;
      expect(stop).toBeTypeOf("function");
      stop?.();
      expect(fixture.state.pendingAbort?.runId).toBe("original-run");
      expect(fixture.request).not.toHaveBeenCalled();
      expect(fixture.state.chatMessage).toBe("keep this draft");
      fixture.state.chatRunId = "replacement-run";
      fixture.reconnect([scope]);
      expect(await replayPendingChatAbort(fixture.state)).toBe(true);
      expect(await replayPendingChatAbort(fixture.state)).toBe(false);
      expect(fixture.request.mock.calls).toEqual([
        [
          method,
          {
            sessionKey: fixture.state.sessionKey,
            userInitiated: true,
            runId: "original-run",
          },
        ],
      ]);
    },
  );

  it.each([false, true])("retires the old client's run with queued Stop=%s", async (queued) => {
    const fixture = createStopFixture();
    fixture.disconnect();
    const staleStop = fixture.callbacks().onAbort;
    if (queued) {
      staleStop?.();
    }
    const replacementRequest = vi.fn();
    fixture.disconnect(createTestGatewayClient(replacementRequest));
    staleStop?.();
    expect(fixture.state.chatRunId).toBeNull();
    expect(fixture.callbacks().onAbort).toBeUndefined();
    fixture.reconnect();
    expect(await replayPendingChatAbort(fixture.state)).toBe(false);
    expect(fixture.request).not.toHaveBeenCalled();
    expect(replacementRequest).not.toHaveBeenCalled();
    expect(fixture.state.chatMessage).toBe("keep this draft");
  });

  it.each(["offline", "owner", "member", "viewer"] as const)(
    "offers Stop only with current participation, run and access: %s",
    (condition) => {
      const fixture = createStopFixture(
        condition === "offline" ? ["operator.write"] : ["operator.sessions.write"],
      );
      if (condition === "offline") {
        fixture.disconnect();
        expect(fixture.callbacks(true).onAbort).toBeUndefined();
        fixture.state.chatRunId = null;
        expect(fixture.callbacks().onAbort).toBeUndefined();
        fixture.state.chatRunId = "original-run";
        fixture.disconnect(null);
        expect(fixture.callbacks().onAbort).toBeUndefined();
        return;
      }
      fixture.session.sharingRole = condition;
      const stop = fixture.callbacks().onAbort;
      expect(typeof stop).toBe(condition === "owner" ? "function" : "undefined");
      stop?.();
      expect(fixture.request).toHaveBeenCalledTimes(condition === "owner" ? 1 : 0);
    },
  );

  it("consumes revoked intent and permits a fresh authorized Stop after access returns", async () => {
    const fixture = createStopFixture();
    fixture.disconnect();
    fixture.callbacks().onAbort?.();
    expect(fixture.state.pendingAbort?.runId).toBe("original-run");
    fixture.reconnect(["operator.read"]);
    expect(await replayPendingChatAbort(fixture.state)).toBe(false);
    expect(fixture.request).not.toHaveBeenCalled();
    expect(fixture.callbacks().onAbort).toBeUndefined();

    fixture.reconnect();
    expect(await replayPendingChatAbort(fixture.state)).toBe(false);
    fixture.callbacks().onAbort?.();
    await vi.waitFor(() => expect(fixture.request).toHaveBeenCalledOnce());
  });

  it.each(["operator.sessions.write", "operator.admin", "replacement-session"])(
    "retires captured Stop when its principal or session changes: %s",
    async (change) => {
      const fixture = createStopFixture(["operator.sessions.write"]);
      const renderedStop = fixture.callbacks().onAbort;
      fixture.disconnect();
      renderedStop?.();
      expect(fixture.state.pendingAbort?.runId).toBe("original-run");
      if (change === "replacement-session") {
        fixture.session.sessionId = change;
        fixture.reconnect();
      } else {
        Object.defineProperty(fixture.client, "recoveryScopeReady", { get: () => false });
        fixture.reconnect([change], undefined, "different-principal");
      }
      expect(await replayPendingChatAbort(fixture.state)).toBe(false);
      expect(fixture.state.pendingAbort).toBeNull();
      renderedStop?.();
      expect(fixture.request).not.toHaveBeenCalled();
      fixture.reconnect(["operator.sessions.write"], undefined, "test-recovery-scope");
      expect(await replayPendingChatAbort(fixture.state)).toBe(false);
    },
  );

  it.each([true, false])(
    "waits for legacy recovery identity before replay (same principal=%s)",
    async (samePrincipal) => {
      const fixture = createStopFixture(["operator.sessions.write"]);
      fixture.disconnect();
      fixture.callbacks().onAbort?.();
      let ready = false;
      Object.defineProperty(fixture.client, "recoveryScopeReady", { get: () => ready });
      fixture.reconnect();
      expect(await replayPendingChatAbort(fixture.state)).toBe(false);
      expect(fixture.state.pendingAbort?.runId).toBe("original-run");
      expect(fixture.request).not.toHaveBeenCalled();
      Object.defineProperty(fixture.client, "recoveryScope", {
        get: () => (samePrincipal ? "test-recovery-scope" : "different-principal"),
      });
      ready = true;
      expect(await replayPendingChatAbort(fixture.state)).toBe(samePrincipal);
      expect(fixture.state.pendingAbort).toBeNull();
      expect(fixture.request).toHaveBeenCalledTimes(samePrincipal ? 1 : 0);
    },
  );

  it("refuses offline Stop when the preceding hello never resolved its identity", async () => {
    const fixture = createStopFixture(["operator.sessions.write"]);
    Object.defineProperty(fixture.client, "recoveryScope", { get: () => "" });
    Object.defineProperty(fixture.client, "recoveryScopeReady", { get: () => false });
    const renderedStop = fixture.callbacks().onAbort;
    fixture.disconnect();
    renderedStop?.();
    await handleAbortChat(fixture.state, { preserveDraft: true });
    expect(fixture.state.pendingAbort).toBeNull();
    expect(fixture.request).not.toHaveBeenCalled();
    fixture.reconnect(["operator.admin"], undefined, "test-recovery-scope");
    expect(await replayPendingChatAbort(fixture.state)).toBe(false);
    expect(fixture.request).not.toHaveBeenCalled();
  });

  it.each([
    "write-access",
    "ownership",
    "missing-row",
    "session",
    "run",
    "row-run",
    "route",
  ] as const)("does not retarget a rendered Stop after changing %s", (change) => {
    const fixture = createStopFixture();
    if (change === "row-run") {
      fixture.state.chatRunId = null;
    }
    const stop = fixture.callbacks().onAbort;
    expect(stop).toBeTypeOf("function");
    if (change === "write-access") {
      fixture.reconnect(["operator.read"]);
    } else if (change === "ownership" || change === "missing-row") {
      fixture.reconnect(["operator.sessions.write"]);
      if (change === "ownership") {
        fixture.session.sharingRole = "viewer";
      } else {
        fixture.state.sessionsResult = sessionsWith();
      }
    } else if (change === "session") {
      fixture.session.sessionId = "replacement-session";
    } else if (change === "run") {
      fixture.state.chatRunId = "replacement-run";
    } else if (change === "row-run") {
      fixture.session.activeRunIds = ["replacement-run"];
    } else {
      fixture.state.sessionKey = "agent:main:other";
    }
    stop?.();
    expect(fixture.request).not.toHaveBeenCalled();
    expect(fixture.state.chatMessage).toBe("keep this draft");
    if (change === "write-access") {
      expect(fixture.onDenied).toHaveBeenCalledOnce();
    }
  });

  it.each([true, false])(
    "authorizes the captured row rather than the new selection (owns original=%s)",
    async (ownsOriginal) => {
      const fixture = createStopFixture(["operator.sessions.write"]);
      fixture.disconnect();
      fixture.callbacks().onAbort?.();
      expect(fixture.state.pendingAbort?.runId).toBe("original-run");
      fixture.session.sharingRole = ownsOriginal ? "owner" : "viewer";
      const replacement: GatewaySessionRow = {
        key: "agent:main:other",
        kind: "direct",
        sessionId: "other-session",
        sharingRole: ownsOriginal ? "viewer" : "owner",
      };
      Object.assign(fixture.state, {
        sessionKey: replacement.key,
        chatRunId: "other-run",
        sessionsResult: sessionsWith(replacement, fixture.session),
      });
      fixture.reconnect();
      expect(await replayPendingChatAbort(fixture.state)).toBe(ownsOriginal);
      expect(fixture.state.pendingAbort).toBeNull();
      expect(fixture.request.mock.calls).toEqual(
        ownsOriginal
          ? [
              [
                "chat.abort",
                { sessionKey: fixture.session.key, runId: "original-run", userInitiated: true },
              ],
            ]
          : [],
      );
    },
  );

  it.each([
    {
      sharingRole: "owner",
      scopes: ["operator.sessions.write"],
      invitedAccess: undefined,
      allowed: true,
    },
    {
      sharingRole: "viewer",
      scopes: ["operator.sessions.write"],
      invitedAccess: undefined,
      allowed: false,
    },
    {
      sharingRole: "member",
      scopes: ["operator.sessions.read"],
      invitedAccess: "send",
      allowed: true,
    },
    {
      sharingRole: "member",
      scopes: ["operator.sessions.read"],
      invitedAccess: "read",
      allowed: false,
    },
  ] as const)(
    "settles waiting narrow Stop when the canonical row arrives as $sharingRole/$invitedAccess",
    async ({ sharingRole, scopes, invitedAccess, allowed }) => {
      const fixture = createStopFixture([...scopes], true);
      if (scopes[0] === "operator.sessions.read") {
        Object.assign(fixture.session, { sharingRole: "member", invitedAccess: "send" });
      }
      fixture.disconnect();
      fixture.callbacks().onAbort?.();
      fixture.state.sessionsResult = sessionsWith();
      fixture.reconnect();
      expect(await replayPendingChatAbort(fixture.state)).toBe(false);
      expect(fixture.state.pendingAbort?.runId).toBe("original-run");
      expect(
        fixture.request.mock.calls.filter(
          ([method]) => method === "chat.abort" || method === "sessions.abort",
        ),
      ).toEqual([]);
      fixture.pane.presented = false;
      fixture.session.sharingRole = sharingRole;
      fixture.session.invitedAccess = invitedAccess;
      const unsubscribe = fixture.state.sessions.subscribe((state) =>
        fixture.pane.applySessionsState(state),
      );
      onTestFinished(unsubscribe);
      fixture.request.mockImplementation(async (method) =>
        method === "sessions.list" ? sessionsWith(fixture.session) : { aborted: true },
      );
      await fixture.state.sessions.refresh({ agentId: "main", force: true });
      fixture.pane.applySessionsState(fixture.state.sessions.state);
      expect(await replayPendingChatAbort(fixture.state)).toBe(false);
      expect(fixture.state.pendingAbort).toBeNull();
      expect(fixture.request.mock.calls.filter(([method]) => method === "chat.abort")).toEqual(
        allowed
          ? [
              [
                "chat.abort",
                { sessionKey: fixture.session.key, runId: "original-run", userInitiated: true },
              ],
            ]
          : [],
      );
    },
  );
});
