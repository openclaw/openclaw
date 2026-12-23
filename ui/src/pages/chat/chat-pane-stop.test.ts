/* @vitest-environment jsdom */
/* @vitest-environment-options {"url":"http://chat-pane-stop.test/"} */

import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { SESSION_ABORT_KEEPS_QUEUE } from "../../../../packages/gateway-protocol/src/server-capabilities.js";
import type { GatewaySessionRow } from "../../api/types.ts";
import type { ApplicationGatewaySnapshot } from "../../app/gateway.ts";
import { createTestSessionCapability } from "../../lib/sessions/session-capability.test-support.ts";
import { createSessionsListResult } from "../../test-helpers/chat-model.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { sessionMutationGatewayHello } from "../../test-helpers/gateway-methods.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { createChatPaneSessionActionCallbacks } from "./chat-pane-session-controls.ts";
import { createTestChatPane } from "./chat-pane.test-support.ts";
import { createSessionCapabilityFixture } from "./chat-session-capability.test-support.ts";
import { resetChatViewState } from "./chat-view-state.test-support.ts";
import { getComposerTextarea, renderChatInto, renderChatView } from "./chat-view.test-helpers.ts";
import {
  installTranscriptDomMocks,
  resetTranscriptTestDom,
} from "./components/chat-transcript.test-support.ts";
import { handleAbortChat, hasDirectSessionRun, replayPendingChatAbort } from "./run-lifecycle.ts";
import { handleStreamStatus } from "./tool-stream-status.ts";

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
  it("keeps the draft and stops only the moved request while another reply streams", async () => {
    const { state, session, callbacks, reconnect, request } = createStopFixture();
    reconnect(["operator.write"], ["chat.background", "chat.abort", "sessions.abort"]);
    state.currentSessionId = session.sessionId;
    const runId = "original-run";
    const target = { sessionKey: session.key, sessionId: session.sessionId, runId };
    const backgroundRuns = [
      { runId: "other-run", label: "North inventory", canStop: false },
      { runId, label: "South inventory" },
    ];
    request.mockImplementation(async (method) => {
      if (method === "chat.background") {
        return { moved: true, runs: backgroundRuns };
      }
      if (method === "chat.history") {
        const later = state.chatRunId === "later-run";
        return {
          sessionInfo: {
            ...session,
            hasActiveRun: later,
            activeRunIds: later ? ["later-run"] : [],
          },
          messages: [],
          backgroundRuns: later ? undefined : backgroundRuns,
        };
      }
      return { aborted: true };
    });
    handleStreamStatus(state, {
      sessionKey: session.key,
      runId,
      seq: 1,
      ts: Date.now(),
      stream: "run_status",
      data: { phase: "starting_model", canMoveToBackground: true },
    });
    installTranscriptDomMocks();
    onTestFinished(() => {
      resetChatViewState();
      resetTranscriptTestDom();
    });
    const props = () => ({
      ...callbacks(),
      sessionKey: session.key,
      draft: state.chatMessage,
    });
    const view = renderChatView(props());
    const draft = getComposerTextarea(view);
    const move = await waitForSolid(() =>
      expectDefined(
        Array.from(view.querySelectorAll("button")).find(
          (button) => button.textContent?.trim() === "Run in background",
        ),
        "Move a running reply",
      ),
    );
    expect(move.closest(".chat-footer__context")).not.toBeNull();
    move.click();
    await waitForSolid(() => expect(state.chatRunId).toBeNull());
    expect(request).toHaveBeenCalledWith("chat.background", target);
    expect(hasDirectSessionRun(state)).toBe(false);
    expect(state.chatMessage).toBe("keep this draft");
    state.chatRunId = "later-run";
    state.chatStream = "Answer in progress";
    await state.handleSendChat("/stop");
    expect(request).toHaveBeenCalledWith("chat.abort", {
      sessionKey: session.key,
      runId: "later-run",
      userInitiated: true,
    });
    expect(request).not.toHaveBeenCalledWith("sessions.abort", expect.anything());
    renderChatInto(view, props());
    const stop = await waitForSolid(() =>
      expectDefined(
        view.querySelector<HTMLButtonElement>('button[aria-label="Stop South inventory"]'),
        "Stop the second request",
      ),
    );
    expect(view.textContent).toContain("North inventory");
    expect(view.querySelector('button[aria-label="Stop North inventory"]')).toBeNull();
    expect(getComposerTextarea(view)).toBe(draft);
    expect(draft.value).toBe("keep this draft");
    stop.click();
    await waitForSolid(() => expect(callbacks().backgroundRequests).toBeUndefined());
    expect(request).toHaveBeenCalledWith("chat.abort", { ...target, userInitiated: true });
    expect(state.chatRunId).toBe("later-run");
    expect(state.chatStream).toBe("Answer in progress");
  });

  it("stops the displayed request even before the browser learns about a move", () => {
    const { session, callbacks, reconnect, request } = createStopFixture();
    reconnect(["operator.write"], ["chat.background", "chat.abort", "sessions.abort"]);
    callbacks().onAbort?.();
    expect(request).toHaveBeenCalledExactlyOnceWith("chat.abort", {
      sessionKey: session.key,
      runId: "original-run",
      userInitiated: true,
    });
  });

  it.each([
    ["button", "single"],
    ["slash", "single"],
    ["button", "queued"],
    ["slash", "queued"],
    ["button", "missing"],
    ["slash", "missing"],
  ] as const)("targets the foreground before history loads (%s, %s IDs)", async (via, ids) => {
    const { state, session, callbacks, reconnect, request } = createStopFixture();
    reconnect(["operator.write"], ["chat.background", "chat.abort", "sessions.abort"]);
    state.chatRunId = null;
    const refresh = ids !== "single";
    if (refresh) {
      session.activeRunIds =
        ids === "queued" ? ["earlier-queued-id", "original-run", "queued-id"] : undefined;
      state.refreshCurrentChat = async () => {
        state.chatRunId = "original-run";
      };
    }
    if (via === "button") {
      callbacks().onAbort?.();
      await waitForSolid(() => expect(request).toHaveBeenCalled());
    } else {
      await state.handleSendChat("/stop");
    }
    expect(request).toHaveBeenCalledExactlyOnceWith(refresh ? "chat.abort" : "sessions.abort", {
      [refresh ? "sessionKey" : "key"]: session.key,
      runId: "original-run",
      userInitiated: true,
    });
  });

  it.each(["original-run", null])("keeps session Stop on older Gateways (run %s)", (runId) => {
    const fixture = createStopFixture();
    fixture.state.chatRunId = runId;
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
