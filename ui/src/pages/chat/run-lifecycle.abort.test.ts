// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.ts";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { GatewaySessionRow } from "../../api/types.ts";
import { resolveSessionKey } from "../../lib/sessions/navigation.ts";
import { sessionsResult } from "../../lib/sessions/session-capability.test-support.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import {
  gatewayHelloForMethods,
  sessionMutationGatewayHello,
} from "../../test-helpers/gateway-methods.ts";
import {
  handleAbortChat,
  hasAbortableSessionRun,
  hasDirectSessionRun,
  replayPendingChatAbort,
  reconcileChatRunLifecycle,
} from "./run-lifecycle.ts";

function makeSessionsResult(rows: (Pick<GatewaySessionRow, "key"> & Partial<GatewaySessionRow>)[]) {
  return sessionsResult(
    rows.map<GatewaySessionRow>((row) => ({ kind: "direct", updatedAt: 1, ...row })),
    1,
  );
}

describe("hasAbortableSessionRun", () => {
  it("only resolves keys for rows with abortable work", () => {
    const target = vi.fn(() => "Agent:Main:Target");
    const keys = ["agent:main:other", "agent:main:target"].map((key) => vi.fn(() => key));
    const host = {
      get sessionKey() {
        return target();
      },
      sessionsResult: sessionsResult(
        keys.map((key, index) => ({
          get key() {
            return key();
          },
          kind: "direct" as const,
          updatedAt: 1,
          hasActiveSubagentRun: index === 1,
        })),
        1,
      ),
    };
    for (let i = 0; i < 3; i++) {
      expect(hasAbortableSessionRun(host)).toBe(true);
    }
    expect(target).toHaveBeenCalledTimes(3);
    expect(keys[0]).not.toHaveBeenCalled();
    expect(keys[1]).toHaveBeenCalledTimes(3);
    expect(hasDirectSessionRun(host)).toBe(false);
    expect(keys[1]).toHaveBeenCalledTimes(3);
  });

  it("recognizes the canonical main row while chat uses its main alias", () => {
    expect(
      hasAbortableSessionRun({
        chatRunId: null,
        sessionKey: "main",
        sessionsResult: makeSessionsResult([
          { key: "agent:main:main", hasActiveRun: true, status: "running" },
        ]),
      }),
    ).toBe(true);
  });
});

type AbortHost = Parameters<typeof replayPendingChatAbort>[0] &
  Parameters<typeof reconcileChatRunLifecycle>[0];

function makeAbortHost(over: Partial<AbortHost> = {}): AbortHost {
  return {
    client: null,
    connected: true,
    sessionKey: "agent:main",
    chatRunId: null,
    chatStreamSegments: [],
    chatToolMessages: [],
    toolStreamById: new Map(),
    toolStreamOrder: [],
    chatLoading: false,
    chatMessage: "",
    chatMessages: [],
    chatLocalInputHistoryBySession: {},
    hello: sessionMutationGatewayHello(),
    ...over,
  };
}

describe("handleAbortChat", () => {
  it("dispatches descendant Stop and clears the draft", async () => {
    const request = vi.fn(async () => ({ status: "aborted" }));
    const host = makeAbortHost({
      client: createTestGatewayClient(request),
      chatMessage: "@Alex interrupted draft",
      chatReplyTarget: { messageId: "original", text: "Quoted source" },
      chatMentions: [{ profileId: "alex-profile", start: 0, end: 5 }],
      sessionsResult: makeSessionsResult([
        { key: "agent:main", hasActiveRun: false, hasActiveSubagentRun: true, status: "done" },
      ]),
    });
    expect(hasDirectSessionRun(host)).toBe(false);
    expect(hasAbortableSessionRun(host)).toBe(true);
    await handleAbortChat(host, { preserveDraft: false });
    expect(request).toHaveBeenCalledWith("sessions.abort", {
      userInitiated: true,
      key: "agent:main",
    });
    expect(host.chatMessage).toBe("");
    expect(host.chatMentions).toEqual([]);
    expect(host.chatReplyTarget).toBeNull();
  });

  it.each([
    { label: "a chat Stop is accepted", response: { status: "aborted" }, stops: [undefined] },
    { label: "a chat Stop is rejected", response: new Error("Stop failed"), stops: [] },
    {
      label: "an exact Stop stops the run",
      runId: "run-1",
      response: { ok: true, aborted: true, runIds: ["run-1"] },
      stops: ["run-1"],
    },
    {
      label: "an exact Stop finds the run already ended",
      runId: "run-1",
      response: { ok: true, aborted: false, runIds: [] },
      stops: [],
    },
  ])(
    "tells the voice call to stop its answer only when $label",
    async ({ runId, response, stops }) => {
      const request = vi.fn(async () => {
        if (response instanceof Error) {
          throw response;
        }
        return response;
      });
      const stopAnswer = vi.fn();
      const host = makeAbortHost({
        client: createTestGatewayClient(request),
        chatRunId: runId ?? null,
        realtimeTalk: { snapshot: { realtimeTalkSession: { stopAnswer } } },
      });
      await handleAbortChat(host, { preserveDraft: true, scope: runId ? undefined : "session" });
      expect(stopAnswer.mock.calls).toEqual(
        stops.map((stoppedRunId) => ["agent:main", stoppedRunId]),
      );
    },
  );

  it("leaves a voice call started while Stop was pending alone", async () => {
    const response = createDeferred<unknown>();
    const original = { stopAnswer: vi.fn() };
    const replacement = { stopAnswer: vi.fn() };
    const realtimeTalk = { snapshot: { realtimeTalkSession: original } };
    const host = makeAbortHost({
      client: createTestGatewayClient(vi.fn(() => response.promise)),
      realtimeTalk,
    });
    const stopping = handleAbortChat(host, { preserveDraft: true, scope: "session" });
    realtimeTalk.snapshot.realtimeTalkSession = replacement;
    response.resolve({ status: "aborted" });
    await stopping;
    expect(original.stopAnswer).not.toHaveBeenCalled();
    expect(replacement.stopAnswer).not.toHaveBeenCalled();
  });

  it("refreshes an exact Stop when no active run remains", async () => {
    const request = vi.fn(async () => ({ ok: true, aborted: false, runIds: [] }));
    const refreshCurrentChat = vi.fn(async () => {});
    const host = makeAbortHost({
      client: createTestGatewayClient(request),
      chatRunId: "run-embedded-finished",
      refreshCurrentChat,
    });
    await handleAbortChat(host, { preserveDraft: true });
    expect(request).toHaveBeenCalledExactlyOnceWith("chat.abort", {
      userInitiated: true,
      sessionKey: "agent:main",
      runId: "run-embedded-finished",
    });
    expect(refreshCurrentChat).toHaveBeenCalledOnce();
  });

  it.each([
    {
      mode: "online",
      outcome: "failure",
      alias: "default main",
      defaultAgentId: "main",
      mainKey: "main",
      mainSessionKey: "agent:main:main",
    },
    {
      mode: "replay",
      outcome: "no-active-run",
      alias: "global home",
      defaultAgentId: "work",
      mainKey: "home",
      mainSessionKey: "global",
    },
  ] as const)(
    "keeps $mode Stop's $outcome response when Gateway defaults canonicalize $alias",
    async ({ mode, outcome, defaultAgentId, mainKey, mainSessionKey }) => {
      const response = createDeferred<unknown>();
      const request = vi.fn(() => response.promise);
      const refreshCurrentChat = vi.fn(async () => {});
      const host = makeAbortHost({
        client: createTestGatewayClient(request),
        connected: mode === "online",
        sessionKey: "main",
        assistantAgentId: defaultAgentId,
        hello: {
          ...sessionMutationGatewayHello(),
          snapshot: { sessionDefaults: { defaultAgentId, mainKey, mainSessionKey } },
        },
        chatRunId: "finished-run",
        refreshCurrentChat,
        chatMessage: "Keep this draft",
      });
      let operation: Promise<void | boolean> | undefined;
      try {
        if (mode === "replay") {
          await handleAbortChat(host, { preserveDraft: true });
          expect(request).not.toHaveBeenCalled();
          host.connected = true;
          operation = replayPendingChatAbort(host);
        } else {
          operation = handleAbortChat(host, { preserveDraft: true });
        }
        expect(request).toHaveBeenCalledExactlyOnceWith("chat.abort", {
          userInitiated: true,
          sessionKey: "main",
          ...(mainSessionKey === "global" ? { agentId: "work" } : {}),
          runId: "finished-run",
        });
        host.sessionKey = resolveSessionKey(host.sessionKey, host.hello);
        expect(host.sessionKey).toBe(mainSessionKey);
        if (outcome === "failure") {
          response.reject(new Error("Stop acknowledgement failed"));
        } else {
          response.resolve({ ok: true, aborted: false, runIds: [] });
        }
        await operation;
        expect(refreshCurrentChat).toHaveBeenCalledTimes(outcome === "no-active-run" ? 1 : 0);
        expect(host.chatError ?? null).toBe(
          outcome === "failure" ? "Stop acknowledgement failed" : null,
        );
        expect(host.lastError ?? null).toBe(host.chatError ?? null);
        expect(host.chatRunId).toBe("finished-run");
        expect(host.chatMessage).toBe("Keep this draft");
        expect(request).toHaveBeenCalledOnce();
      } finally {
        response.resolve({ aborted: true });
        await operation;
      }
    },
  );

  it.each(["no-active-run", "aborted"])(
    "does not refresh a replacement agent after a session-only Stop returns %s",
    async (status) => {
      const response = createDeferred<{ status: string; abortedRunId: null }>();
      const request = vi.fn(() => response.promise);
      const refreshCurrentChat = vi.fn(async () => {});
      const host = makeAbortHost({
        client: createTestGatewayClient(request),
        refreshCurrentChat,
        chatMessage: "Keep this draft",
        sessionKey: "global",
        assistantAgentId: "main",
        agentsList: { defaultId: "main", scope: "global" },
      });
      const stopped = handleAbortChat(host, { preserveDraft: true });
      expect(request).toHaveBeenCalledExactlyOnceWith("sessions.abort", {
        userInitiated: true,
        key: "global",
        agentId: "main",
      });
      host.assistantAgentId = "work";
      response.resolve({ status, abortedRunId: null });
      await stopped;
      expect(refreshCurrentChat).not.toHaveBeenCalled();
      expect(host.chatRunId).toBeNull();
      expect(host.assistantAgentId).toBe("work");
      expect(host.chatMessage).toBe("Keep this draft");
    },
  );

  it("shows reconnect guidance when an offline session run has no browser run identity", async () => {
    const request = vi.fn();
    const client = createTestGatewayClient(request);
    const host = makeAbortHost({
      client,
      connected: false,
      chatMessage: "keep this draft",
      sessionsResult: makeSessionsResult([
        { key: "agent:main", hasActiveRun: true, status: "running" },
      ]),
    });

    expect(hasAbortableSessionRun(host)).toBe(true);
    await handleAbortChat(host, { preserveDraft: true });

    expect(host.chatError).toBe("Reconnect to try again.");
    expect(host.lastError).toBe(host.chatError);
    expect(host.chatMessage).toBe("keep this draft");
    expect(host.pendingAbort).toBeUndefined();
    expect(request).not.toHaveBeenCalled();
  });
});

describe("replayPendingChatAbort", () => {
  it("denies a queued stop on a read-only reconnect", async () => {
    const request = vi.fn();
    const client = createTestGatewayClient(request);
    const host = makeAbortHost({
      client,
      sessionKey: "global",
      assistantAgentId: "work",
      agentsList: { defaultId: "main", scope: "global" },
      chatRunId: "run-main",
      chatError: "Current scope warning",
      lastError: "Current scope warning",
      hello: gatewayHelloForMethods(["chat.abort"], ["operator.read"]),
      pendingAbort: {
        sourceClient: client,
        recoveryScope: client.recoveryScope,
        runId: "run-main",
        sessionKey: "global",
        agentId: "work",
        conversation: { sessionKey: "global", agentId: "work" },
      },
    });
    await expect(replayPendingChatAbort(host)).resolves.toBe(false);
    expect(request).not.toHaveBeenCalled();
    expect(host.pendingAbort).toBeNull();
    expect(host.chatError).toBe("You don’t have permission to do this.");
    expect(host.lastError).toBe(host.chatError);
  });

  it("discards a queued stop when the reconnect uses a replacement client", async () => {
    const sourceClient = createTestGatewayClient(vi.fn());
    const replacementRequest = vi.fn();
    const host = makeAbortHost({
      client: createTestGatewayClient(replacementRequest),
      pendingAbort: {
        sourceClient,
        recoveryScope: sourceClient.recoveryScope,
        runId: "run-main",
        sessionKey: "agent:main:telegram:direct:queued-user",
        conversation: { sessionKey: "agent:main:telegram:direct:queued-user", agentId: "main" },
      },
    });

    await expect(replayPendingChatAbort(host)).resolves.toBe(false);

    expect(replacementRequest).not.toHaveBeenCalled();
    expect(host.pendingAbort).toBeNull();
    expect(host.chatError ?? null).toBeNull();
  });
});

describe("abort rejection publication ownership", () => {
  it.each(["disconnected", "session", "agent", "client", "run"] as const)(
    "keeps replayed abort failure with its captured scope after %s",
    async (transition) => {
      const response = createDeferred<unknown>();
      const request = vi.fn(() => response.promise);
      const client = createTestGatewayClient(request);
      const refreshCurrentChat = vi.fn(async () => {});
      const host = makeAbortHost({
        client,
        connected: false,
        sessionKey: "global",
        assistantAgentId: "main",
        agentsList: { defaultId: "main", scope: "global" },
        chatRunId: "original-run",
        chatMessage: "Keep this draft",
        refreshCurrentChat,
      });
      await handleAbortChat(host, { preserveDraft: true });
      expect(request).not.toHaveBeenCalled();
      expect(host.pendingAbort?.runId).toBe("original-run");
      host.connected = true;
      const operation = replayPendingChatAbort(host);
      try {
        expect(host.pendingAbort).toBeNull();
        expect(request).toHaveBeenCalledExactlyOnceWith("chat.abort", {
          userInitiated: true,
          sessionKey: "global",
          agentId: "main",
          runId: "original-run",
        });
        if (transition === "session") {
          host.sessionKey = "agent:main:replacement-chat";
        } else if (transition === "agent") {
          host.assistantAgentId = "work";
        } else if (transition === "client") {
          host.client = createTestGatewayClient(vi.fn());
        } else if (transition === "run") {
          host.chatRunId = "replacement-run";
        } else if (transition === "disconnected") {
          host.connected = false;
        }
        host.chatError = "Current scope warning";
        host.lastError = "Current scope warning";
        response.reject(new Error("Synthetic Stop acknowledgement failure"));
        await expect(operation).resolves.toBe(false);
        const stillOwned = transition === "disconnected";
        expect(host.chatError).toBe(
          stillOwned ? "Synthetic Stop acknowledgement failure" : "Current scope warning",
        );
        expect(host.lastError).toBe(host.chatError);
        expect(host.chatMessage).toBe("Keep this draft");
        expect(host.chatRunId).toBe(transition === "run" ? "replacement-run" : "original-run");
        expect(refreshCurrentChat).not.toHaveBeenCalled();
        expect(request).toHaveBeenCalledOnce();
        expect(host.pendingAbort).toBeNull();
        await expect(replayPendingChatAbort(host)).resolves.toBe(false);
        expect(request).toHaveBeenCalledOnce();
      } finally {
        response.resolve({ aborted: true });
        await operation;
      }
    },
  );
});

it.each([false, true])(
  "keeps certified Stop contention with its captured run (replaced=%s)",
  async (replaced) => {
    const pending = createDeferred<unknown>();
    const request = vi.fn(() => pending.promise);
    const host = makeAbortHost({
      client: createTestGatewayClient(request),
      sessionKey: "agent:main:main",
      chatRunId: "run-1",
      chatMessage: "Unsent draft",
    });
    const operation = handleAbortChat(host, { preserveDraft: true });
    if (replaced) {
      host.chatRunId = "run-2";
    }
    pending.reject(
      new GatewayRequestError({
        code: "UNAVAILABLE",
        message: "Check the turn's status.\n\nStopping may already have taken effect.",
        details: { errorKind: "state_contention" },
      }),
    );
    await operation;
    expect(request).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledWith("chat.abort", {
      userInitiated: true,
      sessionKey: "agent:main:main",
      runId: "run-1",
    });
    expect(host.chatMessage).toBe("Unsent draft");
    expect(host.chatRunId).toBe(replaced ? "run-2" : "run-1");
    expect(host.chatError).toBeFalsy();
    expect(host.lastError).toBeFalsy();
    if (replaced) {
      expect(host.chatRunError).toBeFalsy();
    } else {
      expect(host.chatRunError).toEqual({
        kind: "state_contention",
        runId: "run-1",
        summary: "Check the turn's status.\n\nStopping may already have taken effect.",
      });
    }
  },
);
