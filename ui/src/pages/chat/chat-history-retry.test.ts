// @vitest-environment node
import {
  GatewayProtocolRequestTimeoutError,
  reduceSessionProjection,
} from "@openclaw/gateway-client/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { missingScopeErrorShape } from "../../../../packages/gateway-protocol/src/schema/error-codes.js";
import { createDeferred } from "../../../../test/helpers/promise.js";
import {
  getLatestWebSocket,
  MockWebSocket,
  stubWindowGlobals,
} from "../../api/gateway-socket.test-support.ts";
import { GatewayBrowserClient, GatewayRequestError } from "../../api/gateway.ts";
import { formatMissingOperatorReadScopeMessage } from "../../lib/permission-error.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { gatewaySuccessFrame } from "../../test-helpers/gateway-frames.test-support.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { handleChatGatewayEvent } from "./chat-gateway.ts";
import {
  chatHistoryRequestParams,
  loadOlderChatHistoryPage,
  requestSharedHistory,
} from "./chat-history-request.ts";
import { isRetryableChatReadError } from "./chat-history-retry.ts";
import {
  chatHistoryRequests,
  getChatHistoryLoadState,
  isChatHistoryRetrying,
  resetChatHistoryProjection,
  retireChatHistoryRead,
  setChatHistoryLoad,
} from "./chat-history-state.ts";
import { loadChatHistory } from "./chat-history.ts";
import { makeChatHost } from "./chat-host.test-support.ts";
import { buildPendingInputItems } from "./chat-pending-input-presentation.ts";
import {
  applyChatPendingInputs,
  clearChatPendingInputs,
  getChatPendingInputs,
  loadChatPendingInputs,
  requestPendingInputPage,
  loadOwnCancelledInputs,
} from "./chat-pending-inputs.ts";
import { steerQueuedChatMessage } from "./chat-send-actions.ts";
import { getChatSessionProjection, publishChatSessionProjection } from "./history-merge.ts";
import { applySessionMessagePayload } from "./session-message-apply.ts";
import {
  cacheChatSessionSnapshot,
  readChatHistoryState,
  readChatMessagesFromCache,
  setChatHistoryCursor,
} from "./session-message-cache.ts";

let historyClient: GatewayBrowserClient | undefined;
beforeEach(() => vi.useFakeTimers());
afterEach(async () => {
  historyClient?.stop();
  historyClient = undefined;
  await vi.advanceTimersByTimeAsync(0);
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function readHistory(
  client: GatewayBrowserClient,
  key: string,
  isCurrent = () => true,
  signal?: AbortSignal,
) {
  const observation = { isCurrent, signal };
  return requestSharedHistory(
    null,
    client,
    key,
    "chat.history",
    "main",
    undefined,
    {},
    observation,
  );
}

function queuedPair() {
  const queued = (id: string) => ({
    id,
    runId: id,
    acceptedAt: 1,
    state: "queued" as const,
    queued: true as const,
    message: { role: "user", content: id },
  });
  return { first: queued("first"), later: queued("later") };
}

async function connectHistoryClient({ holdOwn = false } = {}) {
  stubWindowGlobals();
  vi.stubGlobal("WebSocket", MockWebSocket);
  vi.stubGlobal("crypto", { randomUUID: () => "history-read-fixture" });
  const timing = vi.fn();
  const client = new GatewayBrowserClient({ url: "ws://127.0.0.1:18789", onRequestTiming: timing });
  historyClient = client;
  client.start();
  const socket = getLatestWebSocket();
  const send = socket.send.bind(socket);
  vi.spyOn(socket, "send").mockImplementation((data) => {
    send(data);
    const frame = JSON.parse(data);
    if (frame.method === "chat.pendingInputs.own" && !holdOwn) {
      socket.emitMessage(
        gatewaySuccessFrame(frame.id, { sessionId: "s", pendingInputs: { items: [], total: 0 } }),
      );
    }
    if (frame.method === "health") {
      socket.emitMessage({ type: "res", id: frame.id, ok: true, payload: {} });
    }
  });
  socket.emitOpen();
  socket.emitConnectChallenge({ nonce: "fixture", ts: Date.now() });
  await vi.advanceTimersByTimeAsync(0);
  const connect = JSON.parse(socket.sent[0]!);
  socket.emitMessage(
    gatewaySuccessFrame(connect.id, {
      type: "hello-ok",
      protocol: 4,
      auth: { role: "operator", scopes: [], recoveryScope: "fixture-owner" },
      policy: { tickIntervalMs: 60_000 },
    }),
  );
  expect(client.connected).toBe(true);
  const reads = () => socket.sent.map((frame) => JSON.parse(frame));
  const reply = (id: string, messages: unknown[]) =>
    socket.emitMessage({ type: "res", id, ok: true, payload: { messages } });
  return { client, socket, timing, reads, reply };
}
const timeout = (method = "chat.history") =>
  new GatewayProtocolRequestTimeoutError({ method, timeoutMs: 30_000, requestSent: true });
const rejectedTimeout = () => vi.fn().mockRejectedValue(timeout());
const requestError = (code: string, message: string, retryable: boolean, retryAfterMs?: number) =>
  new GatewayRequestError({ code, message, retryable, retryAfterMs });

describe("shared chat history transient recovery", () => {
  it.each([
    "matching row",
    "changed session",
    "missing opening ID",
    "missing recovery ID",
    "retired receipt",
    "retired consumer",
    "other pane",
    "other session owner",
    "opening reset",
    "recovery reset",
    "newer metadata",
    "recovery revision",
    "missing receipt",
    "mismatched receipt",
    "command list",
    "command revision",
    "metadata revision",
  ] as const)("scopes oversized startup facts to their recovery owner: %s", async (scenario) => {
    const state = makeChatHost({
      requestHandlers: { "chat.history": recovered, "chat.startup": recovered },
    });
    const worker = { requiredWorkerInferenceProfileId: "opening" };
    const newer = { requiredWorkerInferenceProfileId: "recovered" };
    let current = true;
    function recovered() {
      current = false;
      return {
        sessionId:
          scenario === "missing recovery ID"
            ? undefined
            : scenario === "changed session"
              ? "other"
              : "physical",
        messages: [{ role: "assistant", content: "Recovered" }],
        windowReset: scenario === "recovery reset",
        metadata: scenario === "newer metadata" ? newer : undefined,
        stateRevision: scenario === "recovery revision" ? { commands: "current" } : undefined,
      };
    }
    const receipt = {
      paramsKey: JSON.stringify(
        chatHistoryRequestParams(
          "chat.startup",
          scenario === "mismatched receipt" ? "replacement" : state.sessionKey,
          undefined,
        ),
      ),
      owner: scenario === "other pane" ? {} : state,
      observation: {
        owner: scenario === "other session owner" ? makeChatHost().sessions : state.sessions,
        reconcile: state.sessions.captureReconcile(),
      },
      isCurrent: () => current || scenario !== "retired receipt",
      result: {
        ok: true,
        payload: {
          sessionInfo: scenario === "missing opening ID" ? undefined : { sessionId: "physical" },
          messages: [{ role: "assistant", __openclaw: { reason: "oversized" } }],
          windowReset: scenario === "opening reset",
          metadata: {
            ...worker,
            ...(scenario === "command list" ? { commands: [] } : {}),
            ...(scenario === "metadata revision" ? { revision: "prior" } : {}),
          },
          stateRevision: scenario === "command revision" ? { commands: "prior" } : undefined,
        },
      },
    } as const;
    const read = (owner: object) =>
      requestSharedHistory(
        state.sessions,
        state.client!,
        "shared",
        "chat.startup",
        state.sessionKey,
        undefined,
        owner,
        { isCurrent: () => current || scenario !== "retired consumer" },
        undefined,
        [],
        undefined,
        scenario === "missing receipt" ? undefined : receipt,
      );
    const [result, other] = await Promise.all([read(state), read({})]);
    expect(state.request).toHaveBeenCalledOnce();
    expect(state.request.mock.calls[0]?.[0]).toBe(
      scenario === "missing receipt" || scenario === "mismatched receipt"
        ? "chat.startup"
        : "chat.history",
    );
    expect(result).toMatchObject({ messages: [{ content: "Recovered" }] });
    expect("metadata" in result ? result.metadata : undefined).toEqual(
      scenario === "matching row" ? worker : scenario === "newer metadata" ? newer : undefined,
    );
    expect("metadata" in other ? other.metadata : undefined).toEqual(
      scenario === "newer metadata" ? newer : undefined,
    );
  });
  it("keeps recovered messages when the opening metadata module cannot load", async () => {
    const messages = [{ role: "assistant", content: "Recovered" }];
    const state = makeChatHost({
      requestHandlers: { "chat.history": () => ({ sessionId: "physical", messages }) },
    });
    const receipt = {
      paramsKey: JSON.stringify(
        chatHistoryRequestParams("chat.startup", state.sessionKey, undefined),
      ),
      owner: state,
      observation: { owner: state.sessions, reconcile: state.sessions.captureReconcile() },
      isCurrent: () => true,
      result: {
        ok: true,
        payload: {
          sessionId: "physical",
          messages: [{ role: "assistant", __openclaw: { reason: "oversized" } }],
          metadata: { commands: [], revision: "opening-revision" },
        },
      },
    } as const;
    // mock-isolation: fail the lazy import before any metadata recovery code can run.
    vi.doMock("./chat-history-recovered-metadata.ts", () => {
      throw new Error("Module unavailable");
    });
    try {
      const result = await requestSharedHistory(
        state.sessions,
        state.client!,
        "missing-module",
        "chat.startup",
        state.sessionKey,
        undefined,
        state,
        { isCurrent: () => true },
        undefined,
        [],
        undefined,
        receipt,
      );
      expect(result).toMatchObject({ sessionId: "physical", messages });
      expect(result).not.toHaveProperty("metadata");
      expect(state.request).toHaveBeenCalledOnce();
    } finally {
      vi.doUnmock("./chat-history-recovered-metadata.ts");
    }
  });
  it.each([
    "matching session",
    "different session",
    "retired receipt",
    "different pane",
    "newer metadata",
    "newer command revision",
    "operator read",
    "session write",
    "unknown authority",
    "replaced grant",
    "revoked grant",
    "revoked while applying",
  ] as const)(
    "preserves session-only startup metadata during oversized recovery: %s",
    async (scenario) => {
      let current = true;
      let auth: { role: string; scopes: string[] } | null =
        scenario === "unknown authority"
          ? null
          : {
              role: "operator",
              scopes: [
                scenario === "operator read"
                  ? "operator.read"
                  : scenario === "session write"
                    ? "operator.sessions.write"
                    : "operator.sessions.read",
              ],
            };
      const metadata = {
        commands: [{ name: "weather", description: "Show the forecast" }],
        revision: "opening-revision",
        requiredWorkerInferenceProfileId: "worker",
      };
      const newer = { requiredWorkerInferenceProfileId: "newer-worker" };
      const state = makeChatHost({
        requestHandlers: {
          "chat.history": () => {
            current = false;
            if (scenario === "replaced grant") {
              auth = { role: "operator", scopes: ["operator.sessions.read"] };
            } else if (scenario === "revoked grant" && auth) {
              auth.scopes = [];
            }
            return {
              sessionId: scenario === "different session" ? "other" : "physical",
              messages: [{ role: "assistant", content: "Recovered" }],
              metadata: scenario === "newer metadata" ? newer : undefined,
              stateRevision:
                scenario === "newer command revision" ? { commands: "newer" } : undefined,
            };
          },
        },
      });
      let authReads = 0;
      vi.spyOn(state.client!, "auth", "get").mockImplementation(() => {
        if (scenario === "revoked while applying" && ++authReads === 2 && auth) {
          auth.scopes = [];
        }
        return auth;
      });
      const receipt = {
        paramsKey: JSON.stringify(
          chatHistoryRequestParams("chat.startup", state.sessionKey, undefined),
        ),
        owner: scenario === "different pane" ? {} : state,
        observation: { owner: state.sessions, reconcile: state.sessions.captureReconcile() },
        isCurrent: () => current || scenario !== "retired receipt",
        result: {
          ok: true,
          payload: {
            sessionInfo: { sessionId: "physical" },
            messages: [{ role: "assistant", __openclaw: { reason: "oversized" } }],
            metadata,
            stateRevision: { commands: "opening-revision" },
          },
        },
      } as const;
      const result = await requestSharedHistory(
        state.sessions,
        state.client!,
        "session-only",
        "chat.startup",
        state.sessionKey,
        undefined,
        state,
        { isCurrent: () => true },
        undefined,
        [],
        undefined,
        receipt,
      );
      const retained = scenario === "matching session" || scenario === "session write";
      expect("metadata" in result ? result.metadata : undefined).toEqual(
        retained ? metadata : scenario === "newer metadata" ? newer : undefined,
      );
      expect("stateRevision" in result ? result.stateRevision?.commands : undefined).toBe(
        retained ? "opening-revision" : scenario === "newer command revision" ? "newer" : undefined,
      );
    },
  );
  it.each([
    ["older", "recover"],
    ["older", "retire"],
    ["older", "denied"],
    ["shared", "recover"],
    ["shared", "retire"],
    ["shared", "clock"],
  ])("settles a %s read after %s without stale or denied replay", async (kind, outcome) => {
    const error =
      kind === "shared"
        ? timeout()
        : requestError(
            outcome === "denied" ? "PERMISSION_DENIED" : "UNAVAILABLE",
            "Earlier history unavailable",
            outcome !== "denied",
            250,
          );
    const page = { messages: [{ role: "assistant", content: "Recovered" }], hasMore: false };
    const request = vi.fn().mockRejectedValueOnce(error).mockResolvedValue(page);
    const state = makeChatHost({ requestHandlers: { "chat.history": request } });
    const isCurrent = () => state.sessionKey !== "agent:main:replacement";
    const reads =
      kind === "older"
        ? [loadOlderChatHistoryPage(state, { cursor: "older-80" }).then((read) => read?.result)]
        : [
            readHistory(state.client!, "shared", isCurrent),
            readHistory(state.client!, "shared", isCurrent),
          ];
    const outcomes = Promise.all(reads).catch((failure: unknown) => failure);
    await vi.advanceTimersByTimeAsync(0);
    if (outcome === "retire") {
      state.sessionKey = "agent:main:replacement";
    }
    if (outcome === "clock") {
      vi.setSystemTime(Date.now() + 120_000);
    }
    await vi.advanceTimersByTimeAsync(499);
    expect(request).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    if (outcome === "recover" || outcome === "clock") {
      expect(await outcomes).toEqual(reads.map(() => page));
    } else {
      expect(await outcomes).toBe(error);
    }
    expect(request).toHaveBeenCalledTimes(outcome === "retire" || outcome === "denied" ? 1 : 2);
  });
  it.each([false, true])(
    "keeps manual Retry after the recovery deadline (startup=%s)",
    async (startup) => {
      const method = startup ? "chat.startup" : "chat.history";
      const request = vi.fn().mockRejectedValue(timeout(method));
      const messages = [{ role: "assistant", content: "Cached transcript" }];
      const state = makeChatHost({
        sessionKey: "agent:main:history-timeout",
        requestHandlers: { [method]: request },
        chatMessages: messages,
        chatMessagesBySession: new Map(),
        chatMessage: "Unsent draft",
        chatAttachments: [
          { id: "draft", mimeType: "image/png", dataUrl: "data:image/png;base64,aQ==" },
        ],
      });
      const snapshot = {
        messages,
        pagination: { hasMore: false, completeSnapshot: true } as const,
        sessionId: "cached-session",
      };
      const scope = { sessionKey: state.sessionKey };
      cacheChatSessionSnapshot(state.chatMessagesBySession!, state, scope, snapshot);
      const attachments = state.chatAttachments;
      const loading = loadChatHistory(state, { startup, deferBranches: true });
      await vi.advanceTimersByTimeAsync(59_999);
      expect(state.chatLoading).toBe(true);
      expect(isChatHistoryRetrying(state)).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      await loading;
      expect(getChatHistoryLoadState(state)).toMatchObject({
        phase: "failed",
        retryable: true,
        startup,
        message: expect.stringContaining("in time"),
      });
      expect(isChatHistoryRetrying(state)).toBe(false);
      expect(state).toMatchObject({
        chatLoading: false,
        chatMessage: "Unsent draft",
      });
      expect(state.chatMessages).toEqual(messages);
      expect(readChatMessagesFromCache(state.chatMessagesBySession!, state, scope)).toEqual(
        messages,
      );
      expect(state.chatAttachments).toBe(attachments);
      expect(vi.getTimerCount()).toBe(0);

      request.mockResolvedValue({ ...snapshot, completeSnapshot: true });
      await loadChatHistory(state, { startup, deferBranches: true });
      expect(getChatHistoryLoadState(state)).toMatchObject({ phase: "committed" });
      expect(state.chatMessage).toBe("Unsent draft");
      expect(state.request.mock.calls.every(([calledMethod]) => calledMethod === method)).toBe(
        true,
      );
    },
  );

  it.each([
    [requestError("RATE_LIMITED", "Rate limited", true), true, 0],
    [requestError("PERMISSION_DENIED", "Permission denied", false), false, 0],
    [timeout("chat.send"), false, 0],
    [timeout(), true, 60_000],
  ] as const)(
    "preserves manual retry policy for %s (retryable=%s, elapsed=%s)",
    async (error, retryable, elapsedMs) => {
      const state = makeChatHost({
        requestHandlers: {
          "chat.history": () => {
            vi.setSystemTime(Date.now() + elapsedMs);
            if (elapsedMs !== 0) {
              const advanced = performance.now() + elapsedMs;
              vi.spyOn(performance, "now").mockReturnValue(advanced);
            }
            return Promise.reject(error);
          },
        },
      });
      await loadChatHistory(state, { deferBranches: true });
      expect(getChatHistoryLoadState(state)).toMatchObject({ phase: "failed", retryable });
      if (error instanceof GatewayRequestError) {
        expect(getChatHistoryLoadState(state)).toMatchObject({ message: error.message });
      }
      expect(state.request).toHaveBeenCalledOnce();
    },
  );

  it("does not publish an old pane timeout over the newly loaded conversation", async () => {
    const request = rejectedTimeout();
    const state = makeChatHost({ requestHandlers: { "chat.history": request } });
    const loading = loadChatHistory(state, { deferBranches: true });
    await vi.advanceTimersByTimeAsync(0);
    state.sessionKey = "agent:main:replacement";
    const messages = [{ role: "assistant", content: "Replacement conversation" }];
    request.mockResolvedValue({ messages });
    await loadChatHistory(state, { deferBranches: true });
    await vi.advanceTimersByTimeAsync(60_000);
    await loading;
    expect(getChatHistoryLoadState(state)).toMatchObject({
      phase: "committed",
      sessionKey: state.sessionKey,
    });
    expect(state.chatMessages).toEqual(messages);
    expect(state.chatLoading).toBe(false);
    expect(state.request).toHaveBeenCalledTimes(2);
  });

  it("retries a missing WebSocket response through the browser client's real request deadline", async () => {
    const { client, socket, reads, reply } = await connectHistoryClient();
    const read = readHistory(client, "real-wire");
    const outcome = read.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(29_000);
    socket.emitMessage({ type: "event", event: "tick", payload: {} });
    await vi.advanceTimersByTimeAsync(1_499);
    const historyReads = () => reads().filter((frame) => frame.method === "chat.history");
    expect(historyReads()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(historyReads()).toHaveLength(2);
    const retry = historyReads()[1]!;
    reply(retry.id, []);
    await expect(outcome).resolves.toEqual({ messages: [] });
    expect(client.connected).toBe(true);
  });

  it.each([
    "settled",
    "late final",
    "late delta",
    "held live events",
    "changed branch",
    "partial",
    "other final",
    "other history",
    "new session",
    "new connection",
    "new retry",
    "new failure",
    "new turn",
    "other session history",
    "denied",
  ])(
    "keeps a timed-out refresh scoped to its live turn and wire response: %s",
    async (scenario) => {
      const { client, socket, reads, reply } = await connectHistoryClient();
      const runId = "live-run";
      const sessionId = "live-session";
      const state = makeChatHost({
        client,
        sessionKey: "main",
        currentSessionId: sessionId,
        chatHistoryPagination: { hasMore: false },
        chatRunId: runId,
      });
      const held = scenario === "held live events" || scenario === "changed branch";
      if (held) {
        setChatHistoryCursor(state, "initial");
      }
      const event = (kind: "delta" | "final", id = runId) =>
        handleChatGatewayEvent(state, {
          sessionKey: state.sessionKey,
          runId: id,
          state: kind,
          seq: kind === "delta" ? 1 : 2,
          message: { role: "assistant", content: kind === "delta" ? "Working" : "Finished" },
        });
      const historyReads = () => reads().filter((frame) => frame.method === "chat.history");
      const loading = loadChatHistory(state, { deferBranches: true });
      await vi.advanceTimersByTimeAsync(5_000);
      if (!held) {
        event("delta");
        expect(state.chatStream).toBe("Working");
      }
      await vi.advanceTimersByTimeAsync(25_500);
      expect(historyReads()).toHaveLength(2);
      expect(isChatHistoryRetrying(state)).toBe(true);
      const [first, second] = historyReads();
      reply(first.id, []);
      await vi.advanceTimersByTimeAsync(17_500);
      if (scenario === "settled" || scenario === "denied") {
        event("final");
      } else if (scenario === "other final") {
        event("final", "other-run");
      }
      if (scenario === "denied") {
        socket.emitMessage({
          type: "res",
          id: second.id,
          ok: false,
          error: { code: "PERMISSION_DENIED", message: "History denied" },
        });
      }
      await vi.advanceTimersByTimeAsync(12_000);
      await loading;
      expect(client.connected).toBe(true);
      expect(state.chatLoading).toBe(false);
      expect(isChatHistoryRetrying(state)).toBe(false);
      const load = getChatHistoryLoadState(state);
      if (scenario === "denied") {
        expect(load).toMatchObject({
          phase: "failed",
          message: "History denied",
          retryable: false,
        });
        return;
      }
      if (scenario === "settled") {
        expect(state.chatRunId).toBeNull();
        expect(state.chatMessages.at(-1)).toMatchObject({ content: "Finished" });
        expect(load.phase).not.toBe("failed");
      } else {
        expect(load).toMatchObject({ phase: "failed", retryable: true });
        if (!held && scenario !== "partial" && scenario !== "other final") {
          event("final");
        }
      }
      state.chatError = "Unrelated error";
      if (scenario === "changed branch") {
        state.chatDisplayedLeafEntryId = "other-leaf";
      } else if (scenario === "new session") {
        state.currentSessionId = "replacement";
      } else if (scenario === "new connection") {
        state.connectionEpoch++;
      } else if (scenario === "new failure") {
        setChatHistoryLoad(state, { ...load });
      } else if (scenario === "new turn") {
        state.chatRunId = "next-run";
        event("delta", "next-run");
      } else if (scenario === "new retry") {
        const replacement = loadChatHistory(state, { deferBranches: true });
        socket.emitMessage({
          type: "res",
          id: historyReads()[2].id,
          ok: false,
          error: { code: "UNAVAILABLE", message: "New failure" },
        });
        await replacement;
        expect(getChatHistoryLoadState(state)).toMatchObject({
          phase: "failed",
          message: "New failure",
        });
      }
      const before = getChatHistoryLoadState(state);
      const messages = state.chatMessages;
      await vi.advanceTimersByTimeAsync(15_000);
      const lastRunId =
        scenario === "other history" || scenario === "other final" ? "other-run" : runId;
      const message = {
        role: "assistant",
        content: "Finished",
        stopReason: scenario === "partial" ? "toolUse" : "stop",
        __openclaw: { id: "answer", seq: 2, runId: lastRunId },
      };
      const sessionInfo = {
        key: "main",
        sessionId: scenario === "other session history" ? "old-session" : sessionId,
        status: scenario === "partial" ? "running" : "done",
        hasActiveRun: scenario === "partial",
        ...(held ? { lastRunId, activeLeafEntryId: "answer" } : {}),
      };
      socket.emitMessage(
        gatewaySuccessFrame(
          second.id,
          held || scenario === "late delta"
            ? {
                kind: "delta",
                deltaCursor: "cursor",
                sessionInfo,
                messages: [{ message, messageId: "answer", messageSeq: 2 }],
              }
            : { sessionInfo: { ...sessionInfo, lastRunId }, messages: [message] },
        ),
      );
      await vi.advanceTimersByTimeAsync(0);
      if (scenario === "held live events") {
        expect(second.params.cursor).toBe("initial");
        expect(before.phase).toBe("failed");
        expect(getChatHistoryLoadState(state)).toMatchObject({
          phase: "committed",
          deltaCursor: "cursor",
          sessionId,
        });
        expect(state.chatMessages).toEqual([expect.objectContaining({ content: "Finished" })]);
        expect(state.chatRunId).toBeNull();
        expect(state.chatDisplayedLeafEntryId).toBe("answer");
      } else if (scenario === "late final" || scenario === "late delta") {
        expect(before.phase).toBe("failed");
        expect(getChatHistoryLoadState(state).phase).not.toBe("failed");
      } else {
        expect(getChatHistoryLoadState(state)).toBe(before);
      }
      if (scenario !== "held live events") {
        expect(state.chatMessages).toBe(messages);
      }
      expect(state.chatError).toBe("Unrelated error");
      expect(historyReads()).toHaveLength(scenario === "new retry" ? 3 : 2);
      expect(reads().some(({ method }) => method === "chat.send")).toBe(false);
    },
  );

  it.each([
    ["page", "prompt", false],
    ["delta", "prompt", false],
    ["page", "empty", false],
    ["delta", "empty", false],
    ["page", "unfinished", false],
    ["delta", "unfinished", false],
    ["page", "different run", false],
    ["delta", "different run", false],
    ["page", "silent", true],
    ["page", "different silent run", false],
    ["page", "answer", true],
    ["delta", "answer", true],
  ] as const)(
    "requires reply evidence for a missing live final (%s, %s)",
    async (kind, evidence, accepted) => {
      const { state, socket, history, reads, reply } = await activeHistory();
      const question = {
        role: "user",
        content: "Which pier?",
        __openclaw: { id: "question", seq: 1 },
      };
      state.chatMessages = [question];
      const delta = kind === "delta";
      if (delta) {
        setChatHistoryCursor(state, "prior");
      }
      const loading = loadChatHistory(state, { deferBranches: true });
      await vi.advanceTimersByTimeAsync(31_000);
      const [initial, retained] = history();
      reply(initial.id, []);
      await vi.advanceTimersByTimeAsync(29_000);
      await loading;
      const failed = getChatHistoryLoadState(state);
      expect(failed).toMatchObject({ phase: "failed", retryable: true });
      const isAnswer = evidence === "answer";
      const answer = {
        role: "assistant",
        content: "North pier",
        stopReason: evidence === "unfinished" ? "toolUse" : "stop",
        __openclaw: { id: "answer", seq: 2, runId: evidence === "different run" ? "other" : "run" },
      };
      const rows =
        evidence === "empty"
          ? []
          : isAnswer || evidence === "different run" || evidence === "unfinished"
            ? [question, answer]
            : [question];
      const sessionInfo = {
        key: "main",
        sessionId: "s",
        status: "done",
        lastRunId: "run",
        silentReplyRunId:
          evidence === "silent" ? "run" : evidence === "different silent run" ? "other" : undefined,
      };
      socket.emitMessage(
        gatewaySuccessFrame(retained.id, {
          sessionInfo,
          deltaCursor: "updated",
          ...(delta
            ? {
                kind: "delta",
                messages: rows.map((message, i) => ({
                  message,
                  messageId: i ? "answer" : "question",
                  messageSeq: i + 1,
                })),
              }
            : { messages: rows, hasMore: false }),
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      await vi.dynamicImportSettled();
      if (accepted) {
        expect(getChatHistoryLoadState(state).phase).toBe("committed");
      } else {
        expect(getChatHistoryLoadState(state)).toBe(failed);
      }
      expect(state.chatMessages).toEqual(isAnswer ? [question, answer] : [question]);
      expect(state.chatRunId).toBe(accepted ? null : "run");
      expect(state.chatHistoryCursor?.cursor).toBe(
        accepted ? "updated" : delta ? "prior" : undefined,
      );
      expect(history()).toHaveLength(2);
      expect(reads().some(({ method }) => method === "chat.send")).toBe(false);
    },
  );

  it.each([
    {
      name: "system compaction",
      tail: { role: "system", __openclaw: { kind: "compaction" } },
      clear: true,
    },
    {
      name: "custom compaction",
      tail: { role: "custom", customType: "openclaw.context-compaction" },
      clear: true,
    },
    { name: "reset", tail: { role: "system", __openclaw: { kind: "reset" } }, clear: false },
    { name: "later input", tail: { role: "user", content: "Another question" }, clear: false },
    {
      name: "different last run",
      tail: { role: "system", __openclaw: { kind: "compaction" } },
      clear: false,
    },
  ])("checks a late delta's exact terminal before $name", async ({ name, tail, clear }) => {
    const { client, socket, reads, reply } = await connectHistoryClient();
    const state = makeChatHost({
      client,
      sessionKey: "main",
      currentSessionId: "s",
      chatRunId: "run",
      chatHistoryPagination: { hasMore: false },
    });
    setChatHistoryCursor(state, "prior");
    const loading = loadChatHistory(state, { deferBranches: true });
    await vi.advanceTimersByTimeAsync(31_000);
    const history = reads().filter((frame) => frame.method === "chat.history");
    reply(history[0].id, []);
    await vi.advanceTimersByTimeAsync(30_000);
    await loading;
    expect(getChatHistoryLoadState(state).phase).toBe("failed");
    const message = {
      role: "assistant",
      content: "Saved reply",
      stopReason: "stop",
      __openclaw: { id: "answer", seq: 1, runId: "run" },
    };
    socket.emitMessage(
      gatewaySuccessFrame(history[1].id, {
        kind: "delta",
        deltaCursor: "latest",
        sessionInfo: {
          key: "main",
          sessionId: "s",
          status: "done",
          lastRunId: name === "different last run" ? "other" : undefined,
        },
        messages: [
          { message, messageId: "answer", messageSeq: 1 },
          { message: tail, messageId: "tail", messageSeq: 2 },
        ],
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(getChatHistoryLoadState(state).phase).toBe(clear ? "committed" : "failed");
    expect(state.chatRunId).toBe(clear ? null : "run");
  });

  it.each([
    { hideAt: 40_000, joined: false },
    { hideAt: 61_000, joined: false },
    { hideAt: 61_000, joined: true },
  ])("retires a hidden pane's retry at $hideAt ms (joined=$joined)", async ({ hideAt, joined }) => {
    const { client, socket, reads, timing, reply } = await connectHistoryClient();
    const options = { client, sessionKey: "main", currentSessionId: "s", chatRunId: "run" };
    const hidden = makeChatHost(options);
    const visible = joined ? makeChatHost({ ...options, sessions: hidden.sessions }) : undefined;
    const loading = [hidden, ...(visible ? [visible] : [])].map((host) =>
      loadChatHistory(host, { deferBranches: true }),
    );
    await vi.advanceTimersByTimeAsync(31_000);
    const history = reads().filter((frame) => frame.method === "chat.history");
    expect(history).toHaveLength(2);
    reply(history[0].id, []);
    await vi.advanceTimersByTimeAsync(hideAt - 31_000);
    expect(client.connected).toBe(true);
    const id = history[1].id;
    retireChatHistoryRead(hidden, true);
    await Promise.all(loading);
    const previous = getChatHistoryLoadState(hidden);
    expect(previous.phase).toBe(hideAt < 60_000 ? "pending-presentation" : "failed");
    expect(timing.mock.calls.filter(([event]) => event.id === id)).toEqual(
      joined ? [] : [[expect.objectContaining({ errorCode: "CLIENT_ABORTED" })]],
    );
    socket.emitMessage(
      gatewaySuccessFrame(id, {
        sessionInfo: { key: "main", sessionId: "s", status: "done", lastRunId: "run" },
        messages: [
          {
            role: "assistant",
            content: "Saved reply",
            stopReason: "stop",
            __openclaw: { id: "saved", seq: 1, runId: "run" },
          },
        ],
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
    await vi.dynamicImportSettled();
    expect(getChatHistoryLoadState(hidden)).toBe(previous);
    expect(hidden.chatMessages).toEqual([]);
    if (visible) {
      expect(getChatHistoryLoadState(visible).phase).toBe("committed");
      expect(visible.chatMessages.at(-1)).toMatchObject({ content: "Saved reply" });
    }
  });

  it.each([
    [30_250, "answer"],
    [30_250, "denial"],
    [30_750, "answer"],
    [30_750, "denial"],
    [30_750, "changed leaf"],
    [30_750, "hidden"],
    [30_750, "different run"],
  ] as const)(
    "settles a shared retry for a pane joining at %i ms (%s)",
    async (joinAt, outcome) => {
      const { client, socket, reads, reply } = await connectHistoryClient();
      const options = { client, sessionKey: "main", currentSessionId: "s", chatRunId: "run" };
      const first = makeChatHost(options);
      const second = makeChatHost({ ...options, sessions: first.sessions });
      const history = () => reads().filter((frame) => frame.method === "chat.history");
      const initial = loadChatHistory(first, { deferBranches: true });
      await vi.advanceTimersByTimeAsync(joinAt);
      expect(isChatHistoryRetrying(first)).toBe(true);
      expect(history()).toHaveLength(joinAt === 30_750 ? 2 : 1);
      const joined = loadChatHistory(second, { deferBranches: true });
      expect(isChatHistoryRetrying(second)).toBe(true);
      retireChatHistoryRead(first, true);
      await vi.advanceTimersByTimeAsync(31_000 - joinAt);
      expect(history()).toHaveLength(2);
      reply(history()[0].id, []);
      await vi.advanceTimersByTimeAsync(29_000);
      await Promise.all([initial, joined]);
      const waiting = getChatHistoryLoadState(second);
      expect(waiting).toMatchObject({ phase: "failed", retryable: true });
      if (outcome === "changed leaf") {
        second.chatDisplayedLeafEntryId = "replaced";
      } else if (outcome === "hidden") {
        retireChatHistoryRead(second, true);
      }
      const savedRun = outcome === "different run" ? "other" : "run";
      const id = history()[1].id;
      socket.emitMessage(
        outcome !== "denial"
          ? gatewaySuccessFrame(id, {
              sessionInfo: { key: "main", sessionId: "s", status: "done", lastRunId: savedRun },
              messages: [
                {
                  role: "assistant",
                  content: "Saved reply",
                  stopReason: "stop",
                  __openclaw: { id: "saved", seq: 1, runId: savedRun },
                },
              ],
            })
          : { type: "res", id, ok: false, error: { code: "FORBIDDEN", message: "History denied" } },
      );
      await vi.advanceTimersByTimeAsync(0);
      await vi.dynamicImportSettled();
      expect(getChatHistoryLoadState(first).phase).toBe("pending-presentation");
      expect(first.chatMessages).toEqual([]);
      expect(isChatHistoryRetrying(second)).toBe(false);
      if (outcome !== "answer" && outcome !== "denial") {
        expect(getChatHistoryLoadState(second)).toBe(waiting);
        expect(second.chatMessages).toEqual([]);
      } else if (outcome === "answer") {
        expect(getChatHistoryLoadState(second).phase).toBe("committed");
        expect(second.chatMessages).toMatchObject([{ content: "Saved reply" }]);
        expect(second.chatRunId).toBeNull();
      } else {
        expect(getChatHistoryLoadState(second)).toMatchObject({
          phase: "failed",
          retryable: false,
          message: "History denied",
        });
      }
      expect(history()).toHaveLength(2);
      expect(reads().some(({ method }) => method === "chat.send")).toBe(false);
    },
  );

  it.each([
    "PERMISSION_DENIED",
    "FORBIDDEN",
    "missing scope",
    "without cursor",
    "replacement",
    "hidden",
    "session",
    "connection",
    "leaf",
    "new turn",
    "superseded",
    "unavailable",
    "timeout",
  ] as const)("checks ownership before surfacing a late history error: %s", async (kind) => {
    const { client, socket, reads, reply } = await connectHistoryClient();
    const state = makeChatHost({
      client,
      sessionKey: "main",
      currentSessionId: "s",
      chatRunId: "run",
    });
    if (kind !== "without cursor") {
      setChatHistoryCursor(state, "cursor");
    }
    const history = () => reads().filter((frame) => frame.method === "chat.history");
    const loading = loadChatHistory(state, { deferBranches: true });
    if (kind === "replacement") {
      socket.emitMessage(gatewaySuccessFrame(history()[0].id, { kind: "reset" }));
    }
    await vi.advanceTimersByTimeAsync(31_000);
    expect(history()).toHaveLength(kind === "replacement" ? 3 : 2);
    reply(history().at(-2)!.id, []);
    const id = history().at(-1)!.id;
    handleChatGatewayEvent(state, {
      sessionKey: "main",
      runId: "run",
      state: "final",
      seq: 1,
      message: { role: "assistant", content: "Finished" },
    });
    await vi.advanceTimersByTimeAsync(29_125);
    await loading;
    expect(state.chatMessages.at(-1)).toMatchObject({ content: "Finished" });
    expect(getChatHistoryLoadState(state).phase).toBe(kind === "replacement" ? "failed" : "idle");
    if (kind === "hidden") {
      retireChatHistoryRead(state);
    } else if (kind === "session") {
      state.currentSessionId = "next";
    } else if (kind === "connection") {
      state.connectionEpoch++;
    } else if (kind === "leaf") {
      state.chatDisplayedLeafEntryId = "next";
    } else if (kind === "new turn") {
      state.chatRunId = "next";
    } else if (kind === "superseded") {
      const manual = loadChatHistory(state, { deferBranches: true });
      socket.emitMessage({
        type: "res",
        id: history().at(-1)!.id,
        ok: false,
        error: { code: "FORBIDDEN", message: "Newer denial" },
      });
      await manual;
    }
    const previous = getChatHistoryLoadState(state);
    if (kind === "timeout") {
      socket.emitMessage({ type: "event", event: "tick", payload: {} });
      await vi.advanceTimersByTimeAsync(31_000);
    } else {
      const error =
        kind === "PERMISSION_DENIED" || kind === "FORBIDDEN"
          ? { code: kind, message: "History denied" }
          : kind === "unavailable"
            ? { code: "UNAVAILABLE", message: "Unavailable", retryable: true }
            : missingScopeErrorShape({
                missingScope: "operator.read",
                requiredScopes: ["operator.read"],
              });
      socket.emitMessage({ type: "res", id, ok: false, error });
      await vi.advanceTimersByTimeAsync(0);
    }
    if (kind === "PERMISSION_DENIED" || kind === "FORBIDDEN") {
      expect(getChatHistoryLoadState(state)).toMatchObject({
        phase: "failed",
        retryable: false,
        message: "History denied",
      });
    } else if (kind === "missing scope" || kind === "replacement" || kind === "without cursor") {
      expect(getChatHistoryLoadState(state)).toMatchObject({
        phase: "failed",
        retryable: false,
        message: formatMissingOperatorReadScopeMessage("session history"),
      });
      expect(state.chatMessages).toEqual([]);
    } else {
      expect(getChatHistoryLoadState(state)).toBe(previous);
      expect(state.chatMessages.at(-1)).toMatchObject({ content: "Finished" });
    }
    expect(reads().some(({ method }) => method === "chat.send")).toBe(false);
  });

  it.each(["no turn", "new turn", "new session", "new leaf", "new cursor"])(
    "releases the retry at the foreground deadline after %s before dispatch",
    async (scenario) => {
      const { client, timing, reads, reply } = await connectHistoryClient();
      const state = makeChatHost({
        client,
        sessionKey: "main",
        currentSessionId: "s",
        chatRunId: scenario === "no turn" ? null : "run",
      });
      const loading = loadChatHistory(state, { deferBranches: true });
      await vi.advanceTimersByTimeAsync(20_000);
      if (scenario !== "no turn") {
        handleChatGatewayEvent(state, {
          sessionKey: "main",
          runId: "run",
          state: "aborted",
          seq: 1,
        });
      }
      if (scenario === "new session") {
        state.currentSessionId = "replacement";
      } else if (scenario === "new leaf") {
        state.chatDisplayedLeafEntryId = "other";
      } else if (scenario === "new cursor") {
        setChatHistoryCursor(state, "other");
      } else {
        handleChatGatewayEvent(state, {
          sessionKey: "main",
          runId: "next",
          state: "delta",
          seq: 1,
          deltaText: "New turn",
        });
        expect(state.chatRunId).toBe("next");
      }
      await vi.advanceTimersByTimeAsync(11_000);
      const history = reads().filter((frame) => frame.method === "chat.history");
      expect(history).toHaveLength(2);
      reply(history[0].id, []);
      await vi.advanceTimersByTimeAsync(29_000);
      await loading;
      expect(timing.mock.calls.filter(([event]) => event.id === history[1].id)).toEqual([
        [expect.objectContaining({ errorCode: "CLIENT_ABORTED" })],
      ]);
    },
  );

  it.each([
    ["aborted", 20_000, "cursor"],
    ["aborted", 20_000, "full"],
    ["aborted", 30_250, "replacement"],
    ["error", 20_000, "replacement"],
    ["final", 30_250, "full"],
    ["aborted", 20_000, "newer terminal"],
    ["aborted", 45_000, "cursor"],
    ["aborted", 60_050, "full"],
    ["error", 45_000, "full"],
    ["error", 60_050, "replacement"],
    ["final", 45_000, "replacement"],
    ["final", 60_050, "cursor"],
    ["aborted", 45_000, "request denial"],
    ["aborted", 45_000, "newer terminal"],
    ["error", 60_050, "changed session"],
    ["aborted", 60_050, "hidden"],
    ["aborted", 45_000, "expired"],
  ] as const)("handles denied history after %s at %i ms (%s)", async (terminal, at, scenario) => {
    const { client, socket, reads, reply } = await connectHistoryClient();
    const question = { role: "user", content: "Question" };
    const state = makeChatHost({
      client,
      sessionKey: "main",
      currentSessionId: "s",
      chatRunId: "run",
      chatMessages: [question],
    });
    if (scenario !== "full") {
      setChatHistoryCursor(state, "cursor");
    }
    const history = () => reads().filter((frame) => frame.method === "chat.history");
    const loading = loadChatHistory(state, { deferBranches: true });
    if (scenario === "replacement") {
      socket.emitMessage(gatewaySuccessFrame(history()[0].id, { kind: "reset" }));
    }
    const expectedReads = scenario === "replacement" ? 3 : 2;
    setTimeout(() => {
      expect(history()).toHaveLength(at < 31_000 ? expectedReads - 1 : expectedReads);
      handleChatGatewayEvent(state, {
        sessionKey: "main",
        runId: "run",
        state: terminal,
        seq: 1,
        ...(terminal === "error" ? { errorMessage: "Unable to finish" } : {}),
      });
      expect(state.chatRunId).toBeNull();
    }, at);
    await vi.advanceTimersByTimeAsync(31_000);
    const attempts = history();
    expect(attempts).toHaveLength(expectedReads);
    reply(attempts.at(-2)!.id, []);
    await vi.advanceTimersByTimeAsync(at < 31_000 ? 30_000 : 29_125);
    await loading;
    expect(state.chatMessages).toContainEqual(question);
    expect(getChatHistoryLoadState(state)).toMatchObject({ phase: "failed", retryable: true });
    if (scenario === "newer terminal") {
      handleChatGatewayEvent(state, {
        sessionKey: "main",
        runId: "next",
        state: "delta",
        seq: 1,
        deltaText: "New reply",
      });
      expect(state.chatRunId).toBe("next");
      handleChatGatewayEvent(state, {
        sessionKey: "main",
        runId: "next",
        state: "aborted",
        seq: 2,
      });
      expect(state.chatRunId).toBeNull();
    } else if (scenario === "changed session") {
      state.currentSessionId = "next";
    } else if (scenario === "hidden") {
      retireChatHistoryRead(state);
    } else if (scenario === "expired") {
      socket.emitMessage({ type: "event", event: "tick", payload: {} });
      await vi.advanceTimersByTimeAsync(31_000);
    }
    const previous = getChatHistoryLoadState(state);
    const denied = scenario === "request denial";
    socket.emitMessage({
      type: "res",
      id: attempts.at(-1)!.id,
      ok: false,
      error: denied
        ? { code: "FORBIDDEN", message: "History denied" }
        : missingScopeErrorShape({
            missingScope: "operator.read",
            requiredScopes: ["operator.read"],
          }),
    });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(history()).toHaveLength(attempts.length);
    expect(reads().some(({ method }) => method === "chat.send")).toBe(false);
    if (["newer terminal", "changed session", "hidden", "expired"].includes(scenario)) {
      expect(getChatHistoryLoadState(state)).toBe(previous);
      expect(state.chatMessages).toContainEqual(question);
    } else {
      expect(getChatHistoryLoadState(state)).toMatchObject({
        phase: "failed",
        retryable: false,
        message: denied
          ? "History denied"
          : formatMissingOperatorReadScopeMessage("session history"),
      });
      if (denied) {
        expect(state.chatMessages).toContainEqual(question);
      } else {
        expect(state.chatMessages).toEqual([]);
      }
    }
  });

  it.each(["held", "before deadline", "after deadline"])(
    "fills the held gap when a reset's replacement page arrives after Retry (final: %s)",
    async (final) => {
      const { client, socket, reads, reply } = await connectHistoryClient();
      const earlier = { role: "user", content: "Earlier", __openclaw: { id: "earlier", seq: 1 } };
      const state = makeChatHost({
        client,
        sessionKey: "main",
        currentSessionId: "s",
        chatRunId: "run",
        chatMessages: [earlier],
        chatHistoryPagination: { hasMore: false, totalMessages: 1 },
      });
      const prior = getChatSessionProjection(state);
      const stale = {
        role: "assistant",
        content: "Stale reply",
        __openclaw: { id: "stale", seq: 4 },
      };
      const live = reduceSessionProjection(prior, {
        type: "messagePersisted",
        message: stale,
        scope: prior.scope,
      });
      publishChatSessionProjection(state, live);
      state.chatMessages = [...live.messages];
      expect(state.chatMessages).toEqual([earlier, stale]);
      setChatHistoryCursor(state, "stale");
      const history = () => reads().filter((frame) => frame.method === "chat.history");
      const loading = loadChatHistory(state, { deferBranches: true });
      expect(history()[0].params.cursor).toBe("stale");
      socket.emitMessage(gatewaySuccessFrame(history()[0].id, { kind: "reset" }));
      await vi.advanceTimersByTimeAsync(31_000);
      reply(history()[1].id, []);
      const finish = () =>
        handleChatGatewayEvent(state, {
          sessionKey: "main",
          runId: "run",
          state: "final",
          seq: 1,
          message: { role: "assistant", content: "Saved reply" },
        });
      if (final === "before deadline") {
        finish();
        expect(state.chatMessages.at(-1)).toMatchObject({ content: "Saved reply" });
      }
      await vi.advanceTimersByTimeAsync(30_000);
      expect(client.connected).toBe(true);
      await loading;
      expect(getChatHistoryLoadState(state).phase).toBe("failed");
      expect(getChatHistoryLoadState(state)).toMatchObject({ retryable: true });
      if (final === "after deadline") {
        finish();
        await vi.advanceTimersByTimeAsync(14_000);
      }
      expect(history()).toHaveLength(3);
      expect(history()[2].params).not.toHaveProperty("cursor");
      const sessionInfo = { key: "main", sessionId: "s", status: "done", lastRunId: "run" };
      const answer = {
        role: "assistant",
        content: "Saved reply",
        stopReason: "stop",
        __openclaw: { id: "saved", seq: 3, runId: "run" },
      };
      socket.emitMessage(
        gatewaySuccessFrame(history()[2].id, {
          sessionInfo,
          messages: [answer],
          hasMore: true,
          nextOffset: 1,
          totalMessages: 3,
          olderCursor: "gap",
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      await vi.dynamicImportSettled();
      expect(history()[3]?.params.cursor).toBe("gap");
      const middle = { role: "user", content: "Question", __openclaw: { id: "middle", seq: 2 } };
      socket.emitMessage(
        gatewaySuccessFrame(history()[3].id, {
          sessionInfo,
          messages: [earlier, middle],
          hasMore: false,
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(state.chatMessages).toEqual([earlier, middle, answer]);
      expect(state.chatHistoryPagination.hasMore).toBe(false);
      expect(getChatHistoryLoadState(state).phase).toBe("committed");
      expect(reads().some(({ method }) => method === "chat.send")).toBe(false);
    },
  );

  it.each(["late", "manual"] as const)(
    "keeps Retry for a window reset and recovers by %s",
    async (recovery) => {
      const { client, socket, reads, reply } = await connectHistoryClient();
      const state = makeChatHost({
        client,
        sessionKey: "main",
        currentSessionId: "s",
        chatRunId: "run",
        chatMessages: [{ role: "user", content: "Earlier" }],
      });
      chatHistoryRequests(state).windowReset = { isCurrent: () => true };
      const history = () => reads().filter((frame) => frame.method === "chat.history");
      const loading = loadChatHistory(state, { deferBranches: true });
      await vi.advanceTimersByTimeAsync(31_000);
      reply(history()[0].id, []);
      await vi.advanceTimersByTimeAsync(17_000);
      handleChatGatewayEvent(state, {
        sessionKey: "main",
        runId: "run",
        state: "final",
        seq: 1,
        message: { role: "assistant", content: "Finished" },
      });
      await vi.advanceTimersByTimeAsync(12_000);
      await loading;
      expect(getChatHistoryLoadState(state)).toMatchObject({ phase: "failed", retryable: true });
      expect(history()).toHaveLength(2);
      const manual =
        recovery === "manual" ? loadChatHistory(state, { deferBranches: true }) : undefined;
      const target = history().at(-1)!;
      expect(target.params).not.toHaveProperty("cursor");
      socket.emitMessage(
        gatewaySuccessFrame(target.id, {
          sessionInfo: { key: "main", sessionId: "s", status: "done", lastRunId: "run" },
          messages: [
            {
              role: "assistant",
              content: "Finished",
              stopReason: "stop",
              __openclaw: { id: "saved", seq: 1, runId: "run" },
            },
          ],
          hasMore: false,
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      await vi.dynamicImportSettled();
      await manual;
      expect(getChatHistoryLoadState(state).phase).toBe("committed");
      expect(state.chatMessages.at(-1)).toMatchObject({ content: "Finished" });
      expect(reads().some(({ method }) => method === "chat.send")).toBe(false);
    },
  );

  it.each([
    "complete",
    "no final",
    "final before retry",
    "final after deadline",
    "denied",
    "timeout",
    "timeout then late",
    "timeout then manual",
    "hidden",
    "superseded",
    "new turn",
    "new session",
    "new connection",
    "changed leaf",
  ] as const)(
    "handles a late cursor reset after a settled foreground deadline: %s",
    async (outcome) => {
      const { client, socket, reads, reply } = await connectHistoryClient();
      const stale = { role: "assistant", content: "Stale", __openclaw: { id: "stale", seq: 1 } };
      const state = makeChatHost({
        client,
        sessionKey: "main",
        currentSessionId: "s",
        chatRunId: "run",
        chatMessages: [stale],
        chatHistoryPagination: { hasMore: false, totalMessages: 1 },
      });
      setChatHistoryCursor(state, "cursor");
      const history = () => reads().filter((frame) => frame.method === "chat.history");
      const loading = loadChatHistory(state, { deferBranches: true });
      const finish = () =>
        handleChatGatewayEvent(state, {
          sessionKey: "main",
          runId: "run",
          state: "final",
          seq: 1,
          message: { role: "assistant", content: "Finished" },
        });
      await vi.advanceTimersByTimeAsync(20_000);
      if (outcome === "final before retry") {
        finish();
      }
      await vi.advanceTimersByTimeAsync(11_000);
      expect(history()).toHaveLength(2);
      reply(history()[0].id, []);
      await vi.advanceTimersByTimeAsync(17_000);
      if (
        outcome !== "final before retry" &&
        outcome !== "final after deadline" &&
        outcome !== "no final"
      ) {
        finish();
      }
      await vi.advanceTimersByTimeAsync(12_000);
      await loading;
      expect(client.connected).toBe(true);
      if (outcome === "final after deadline") {
        expect(getChatHistoryLoadState(state)).toMatchObject({ phase: "failed", retryable: true });
        await vi.advanceTimersByTimeAsync(50);
        finish();
      } else if (outcome === "no final") {
        expect(getChatHistoryLoadState(state)).toMatchObject({ phase: "failed", retryable: true });
      } else {
        expect(getChatHistoryLoadState(state).phase).not.toBe("failed");
      }
      await vi.advanceTimersByTimeAsync(outcome === "final after deadline" ? 75 : 125);
      if (outcome === "hidden") {
        retireChatHistoryRead(state);
      } else if (outcome === "new turn") {
        state.chatRunId = "next-run";
      } else if (outcome === "new session") {
        state.currentSessionId = "replacement";
      } else if (outcome === "new connection") {
        state.connectionEpoch++;
      } else if (outcome === "changed leaf") {
        state.chatDisplayedLeafEntryId = "other-leaf";
      } else if (outcome === "superseded") {
        const newer = loadChatHistory(state, { deferBranches: true });
        socket.emitMessage({
          type: "res",
          id: history()[2].id,
          ok: false,
          error: { code: "PERMISSION_DENIED", message: "Newer failure" },
        });
        await newer;
      }
      const expectedReads = history().length;
      socket.emitMessage(gatewaySuccessFrame(history()[1].id, { kind: "reset" }));
      await vi.advanceTimersByTimeAsync(0);
      if (
        [
          "hidden",
          "superseded",
          "new turn",
          "new session",
          "new connection",
          "changed leaf",
        ].includes(outcome)
      ) {
        expect(history()).toHaveLength(expectedReads);
        expect(reads().some(({ method }) => method === "chat.send")).toBe(false);
        if (outcome === "superseded") {
          expect(getChatHistoryLoadState(state)).toMatchObject({
            phase: "failed",
            message: "Newer failure",
          });
        }
        return;
      }
      expect(history()).toHaveLength(3);
      expect(history()[2].params).not.toHaveProperty("cursor");
      if (outcome === "denied") {
        socket.emitMessage({
          type: "res",
          id: history()[2].id,
          ok: false,
          error: { code: "PERMISSION_DENIED", message: "History denied" },
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(getChatHistoryLoadState(state)).toMatchObject({
          phase: "failed",
          message: "History denied",
          retryable: false,
        });
        return;
      }
      if (
        outcome === "timeout" ||
        outcome === "timeout then late" ||
        outcome === "timeout then manual"
      ) {
        await vi.advanceTimersByTimeAsync(31_000);
        reply(history()[2].id, []);
        await vi.advanceTimersByTimeAsync(29_000);
        expect(getChatHistoryLoadState(state)).toMatchObject({ phase: "failed", retryable: true });
        if (outcome === "timeout") {
          expect(reads().some(({ method }) => method === "chat.send")).toBe(false);
          return;
        }
        const manual =
          outcome === "timeout then manual"
            ? loadChatHistory(state, { deferBranches: true })
            : undefined;
        const target = history().at(-1)!;
        expect(target.params).not.toHaveProperty("cursor");
        socket.emitMessage(
          gatewaySuccessFrame(target.id, {
            sessionInfo: { key: "main", sessionId: "s", status: "done", lastRunId: "run" },
            messages: [
              {
                role: "assistant",
                content: "Finished",
                stopReason: "stop",
                __openclaw: { id: "saved", seq: 2, runId: "run" },
              },
            ],
            hasMore: false,
          }),
        );
        await vi.advanceTimersByTimeAsync(0);
        await vi.dynamicImportSettled();
        await manual;
        expect(state.chatMessages).not.toContainEqual(stale);
        expect(getChatHistoryLoadState(state).phase).toBe("committed");
        expect(reads().some(({ method }) => method === "chat.send")).toBe(false);
        return;
      }
      socket.emitMessage(
        gatewaySuccessFrame(history()[2].id, {
          sessionInfo: { key: "main", sessionId: "s", status: "done", lastRunId: "run" },
          messages: [
            {
              role: "assistant",
              content: "Finished",
              stopReason: "stop",
              __openclaw: { id: "saved", seq: 2, runId: "run" },
            },
          ],
          hasMore: false,
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      await vi.dynamicImportSettled();
      expect(state.chatMessages).not.toContainEqual(stale);
      expect(getChatHistoryLoadState(state).phase).toBe("committed");
      expect(reads().some(({ method }) => method === "chat.send")).toBe(false);
      if (outcome === "final after deadline") {
        expect(state.chatRunStatusClearTimer).not.toBeNull();
        await vi.advanceTimersByTimeAsync(5_000);
        expect(state.chatRunStatusClearTimer).toBeNull();
        expect(history()).toHaveLength(3);
        expect(reads().some(({ method }) => method === "chat.send")).toBe(false);
      }
    },
  );

  async function confirmSelectedPage(
    history: Awaited<ReturnType<typeof connectHistoryClient>>["reads"],
    previous: ReturnType<typeof history>,
    runIds: string[],
    items: ReturnType<typeof queuedPair>["first"][],
  ) {
    expect(history()).toEqual([
      ...previous,
      expect.objectContaining({
        method: "chat.history",
        params: expect.objectContaining({ pendingBefore: 21, limit: 20, inputRunIds: runIds }),
      }),
    ]);
    const refresh = history().at(-1)!;
    getLatestWebSocket().emitMessage(
      gatewaySuccessFrame(refresh.id, {
        sessionId: "s",
        pendingInputs: { items, total: 22, queuedCount: runIds.length },
        inputReceipts: runIds.map((runId) => ({ runId, state: "pending", queued: true })),
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(history()).toHaveLength(previous.length + 1);
  }

  async function activeHistory() {
    const { client, socket, reads, reply } = await connectHistoryClient();
    const state = makeChatHost({
      client,
      connected: true,
      sessionKey: "main",
      currentSessionId: "s",
      chatRunId: "run",
      chatMessagesBySession: new Map(),
      chatHistoryPagination: { hasMore: false, completeSnapshot: true },
    });
    const history = () => reads().filter((frame) => frame.method === "chat.history");
    const finish = () =>
      handleChatGatewayEvent(state, {
        sessionKey: "main",
        runId: "run",
        state: "final",
        seq: 1,
        message: { role: "assistant", content: "Live" },
      });
    return { state, history, finish, socket, reply, reads };
  }

  it.each([
    ["stale Earlier", "both", []],
    ["row only", "row", []],
    ["receipt only", "receipt", []],
    ["fresh", "both", []],
    ["follow-up", "both", ["later"]],
    ["stale Latest", "both", ["later"]],
    ["stale Latest", "receipt", ["later"]],
    ["pending", "pending", ["first"]],
    ["unqueried", "unqueried", ["first", "later"]],
    ["wrong run", "both", ["first"]],
    ["selected first", "both", ["first"]],
    ["newer owner", "both", ["later"]],
  ] as const)(
    "keeps a retained cancellation through pending navigation behind a live final (%s, %s)",
    async (kind, evidence, expected) => {
      const { state, history, finish, socket, reply, reads } = await activeHistory();
      const { first, later } = queuedPair();
      const queued = { runId: "first", state: "pending", queued: true };
      const cancelled = { runId: "first", state: "pending", cancelled: true };
      const cancelledRow = { ...first, state: "cancelled", queued: undefined };
      const returning = kind === "stale Latest";
      applyChatPendingInputs(state, { items: [first], total: 21, queuedCount: 1, nextBefore: 21 });
      if (returning) {
        const opening = loadChatPendingInputs(state, 21);
        await vi.dynamicImportSettled();
        socket.emitMessage(
          gatewaySuccessFrame(history()[0].id, {
            sessionId: "s",
            pendingInputs: { items: [], total: 21, queuedCount: 1 },
            inputReceipts: [queued],
          }),
        );
        await opening;
      }
      const loading = loadChatHistory(state, { deferBranches: true });
      await vi.advanceTimersByTimeAsync(30_200);
      if (kind === "unqueried") {
        applyChatPendingInputs(state, {
          items: [first, later],
          total: 22,
          queuedCount: 2,
          nextBefore: 21,
        });
      }
      await vi.advanceTimersByTimeAsync(800);
      const [initial, retry] = history().filter((row) => row.params.limit === 80);
      expect(retry.params.inputRunIds).toEqual(["first"]);
      reply(initial.id, []);
      finish();
      await vi.advanceTimersByTimeAsync(29_125);
      await loading;
      expect(getChatHistoryLoadState(state).phase).toBe("idle");
      const before = returning ? undefined : 21;
      const paging = loadChatPendingInputs(state, before);
      await vi.dynamicImportSettled();
      const destination = history().at(-1)!;
      expect(destination.params.pendingBefore).toBe(before);
      expect(destination.params).toMatchObject({
        limit: 20,
        inputRunIds: kind === "unqueried" ? ["first", "later"] : ["first"],
      });
      const items = kind === "follow-up" || returning ? [later] : [];
      const release = async () => {
        socket.emitMessage(
          gatewaySuccessFrame(destination.id, {
            sessionId: "s",
            pendingInputs: {
              items: returning ? [first, later] : items,
              total: 21,
              queuedCount: kind === "fresh" ? 0 : kind === "unqueried" ? 2 : 1 + items.length,
            },
            inputReceipts:
              kind === "unqueried"
                ? [queued, { ...queued, runId: "later" }]
                : [kind === "fresh" ? cancelled : queued],
          }),
        );
        await paging;
      };
      if (kind === "selected first") {
        await release();
      }
      const receipt =
        evidence === "pending"
          ? queued
          : evidence === "unqueried"
            ? { ...cancelled, runId: "later" }
            : cancelled;
      socket.emitMessage(
        gatewaySuccessFrame(retry.id, {
          sessionInfo: {
            key: "main",
            sessionId: "s",
            status: "done",
            lastRunId: kind === "wrong run" ? "other" : "run",
          },
          messages: [],
          pendingInputs:
            evidence === "row" || evidence === "both"
              ? {
                  items: [cancelledRow],
                  total: 21,
                  queuedCount: 0,
                  nextBefore: 21,
                }
              : undefined,
          inputReceipts: evidence === "row" ? undefined : [receipt],
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      if (kind === "newer owner") {
        clearChatPendingInputs(state);
        applyChatPendingInputs(state, {
          items: [later],
          total: 21,
          queuedCount: 1,
          nextBefore: 11,
        });
        const newer = loadChatPendingInputs(state, 11);
        await vi.dynamicImportSettled();
        const request = history().at(-1)!;
        expect(request.params).toMatchObject({ limit: 20, pendingBefore: 11 });
        socket.emitMessage(
          gatewaySuccessFrame(request.id, {
            sessionId: "s",
            pendingInputs: { items: [later], total: 21, queuedCount: 1 },
            inputReceipts: [{ ...queued, runId: "later" }],
          }),
        );
        await newer;
      }
      if (kind !== "selected first") {
        await release();
      }
      await vi.dynamicImportSettled();
      const view = getChatPendingInputs(state)!;
      expect(view.before).toBe(kind === "newer owner" ? 11 : before);
      expect(view.page.items).toEqual(
        kind === "newer owner" ? [later] : returning ? [cancelledRow, later] : items,
      );
      expect(view.queuedInputs.map((item) => item.id)).toEqual(expected);
      expect(view.queuedCount).toBe(expected.length);
      expect(view.page.queuedCount).toBe(expected.length);
      expect(view.page.total).toBe(21);
      expect(state.chatMessages.at(-1)).toMatchObject({ content: "Live" });
      expect(history()).toHaveLength(returning || kind === "newer owner" ? 4 : 3);
      expect(reads().some(({ method }) => method === "chat.send")).toBe(false);
    },
  );

  it.each([
    ["row", "failed"],
    ["row", "stale"],
    ["row", "superseded"],
    ["queued row", "failed"],
    ["receipt", "failed"],
    ["receipt", "stale"],
    ["receipt", "superseded"],
    ["receipt", "user-stop"],
    ["receipt", "no cause"],
    ["stale row", "failed"],
    ["off page", "failed"],
    ["off page", "stale"],
  ] as const)(
    "keeps a confirmed cancellation through the refresh it starts (%s, %s)",
    async (evidence, outcome) => {
      const { state, history, finish, socket, reply, reads } = await activeHistory();
      const { first, later } = queuedPair();
      const chip = evidence !== "row";
      const receipt = evidence !== "row" && evidence !== "queued row";
      const pending = { ...first, runId: "first-run", queued: chip ? first.queued : undefined };
      const cancelled = { ...pending, queued: undefined, state: "cancelled" as const };
      const initial = {
        items: [pending, later],
        total: 22,
        queuedCount: chip ? 2 : 1,
        nextBefore: 21,
      };
      applyChatPendingInputs(state, initial);
      const loading = loadChatHistory(state, { deferBranches: true });
      await vi.advanceTimersByTimeAsync(31_000);
      const [firstRead, retry] = history();
      const queried = chip ? ["first-run", "later"] : ["later"];
      expect(retry.params.inputRunIds).toEqual(queried);
      reply(firstRead.id, []);
      finish();
      await vi.advanceTimersByTimeAsync(29_125);
      await loading;
      expect(getChatHistoryLoadState(state).phase).toBe("idle");
      socket.emitMessage(
        gatewaySuccessFrame(retry.id, {
          sessionInfo: { key: "main", sessionId: "s", status: "done", lastRunId: "run" },
          messages: [],
          pendingInputs:
            evidence === "receipt"
              ? undefined
              : evidence === "off page"
                ? { items: [later], total: 22, queuedCount: 1, nextBefore: 21 }
                : evidence === "stale row"
                  ? initial
                  : { items: [cancelled], total: 1, queuedCount: 0 },
          inputReceipts: receipt
            ? [{ runId: "first-run", state: "pending", cancelled: true }]
            : undefined,
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      await vi.dynamicImportSettled();
      const refresh = history()[2];
      expect(refresh.params).toMatchObject({ limit: 20, inputRunIds: queried });
      const settled = { ...initial, items: [cancelled, later], queuedCount: 1 };
      const view = getChatPendingInputs(state)!;
      const notices = () =>
        buildPendingInputItems(view.page.items, { canResend: true }).filter(
          (item) => item.kind === "notice",
        );
      const neutral = [
        { kind: "notice", key: "pending-input:first:state", timestamp: 1, text: "Canceled" },
      ];
      if (receipt) {
        expect.soft(notices()).toEqual(neutral);
      }
      expect(view.page).toEqual(settled);
      expect(view.queuedInputs.map((item) => item.id)).toEqual(["later"]);
      expect(view.queuedCount).toBe(1);
      const replacement = { ...initial, items: [later], total: 21, queuedCount: 1 };
      if (outcome === "superseded") {
        applyChatPendingInputs(state, replacement);
      }
      const refreshed =
        outcome === "user-stop"
          ? { ...settled, items: [{ ...cancelled, endCause: "user-stop" }, later] }
          : outcome === "no cause"
            ? settled
            : undefined;
      socket.emitMessage(
        refreshed
          ? gatewaySuccessFrame(refresh.id, { sessionId: "s", pendingInputs: refreshed })
          : outcome === "stale"
            ? gatewaySuccessFrame(refresh.id, {
                sessionId: "s",
                pendingInputs: initial,
                inputReceipts: queried.map((runId) => ({ runId, state: "pending", queued: true })),
              })
            : {
                type: "res",
                id: refresh.id,
                ok: false,
                error: { code: "INVALID_REQUEST", message: "Refresh failed" },
              },
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(getChatPendingInputs(state)).toBe(view);
      expect(view.error).toBe(outcome === "failed" ? "Refresh failed" : undefined);
      expect(view.page).toEqual(outcome === "superseded" ? replacement : (refreshed ?? settled));
      if (outcome === "user-stop" || outcome === "superseded") {
        expect(notices()).toEqual([]);
      } else if (receipt && !refreshed) {
        expect(notices()).toEqual(neutral);
      } else {
        expect(notices()).toMatchObject([
          {
            text: "Canceled before the agent started. Copy the message and send it again.",
            retiredPendingInput: { id: "first" },
          },
        ]);
      }
      expect(view.queuedInputs.map((item) => item.id)).toEqual(["later"]);
      expect(view.queuedCount).toBe(1);
      expect(state.chatMessages.at(-1)).toMatchObject({ content: "Live" });
      expect(history()).toHaveLength(3);
      expect(reads().some(({ method }) => method === "chat.send")).toBe(false);
    },
  );

  it.each([
    "committed",
    "earlier page",
    "live final",
    "live receipt",
    "current live row",
    "current live receipt",
    "newer Latest fails",
    "newer Earlier fails",
    "detached",
    "own-only",
    "absent",
    "pending",
    "consumed",
  ] as const)(
    "revalidates a cancellation on the selected page only for accepted late history (%s)",
    async (kind) => {
      const { state, history, finish, socket, reply, reads } = await activeHistory();
      const { first, later } = queuedPair();
      const pending = (runId: string) => ({ runId, state: "pending", queued: true });
      const cancelled = { ...first, state: "cancelled", queued: undefined };
      const receipt = { runId: "first", state: "pending", cancelled: true };
      const failedRefresh = kind === "newer Latest fails" || kind === "newer Earlier fails";
      const currentLive =
        kind === "current live row" || kind === "current live receipt" || failedRefresh;
      const selectedBefore =
        kind === "earlier page" || kind === "current live receipt" || kind === "newer Earlier fails"
          ? 11
          : undefined;
      const selected = {
        items: [first, later],
        total: 22,
        queuedCount: 2,
        nextBefore: selectedBefore ? undefined : 21,
      };
      applyChatPendingInputs(state, { items: [first], total: 21, queuedCount: 1, nextBefore: 21 });
      const navigate = async (before?: number) => {
        const loading = loadChatPendingInputs(state, before);
        await vi.dynamicImportSettled();
        const page = history().at(-1)!;
        expect(page.params.limit).toBe(20);
        socket.emitMessage(
          gatewaySuccessFrame(page.id, {
            sessionId: "s",
            pendingInputs: before === 21 ? { items: [], total: 21, queuedCount: 1 } : selected,
            inputReceipts: [pending("first")],
          }),
        );
        await loading;
        expect(getChatPendingInputs(state)?.before).toBe(before);
      };
      await navigate(21);
      const loading = loadChatHistory(state, { deferBranches: true });
      if (currentLive) {
        await vi.advanceTimersByTimeAsync(30_200);
        await navigate(selectedBefore);
      }
      await vi.advanceTimersByTimeAsync(currentLive ? 800 : 31_000);
      const [initial, retry] = history().filter((frame) => frame.params.limit === 80);
      expect(retry.params.inputRunIds).toEqual(["first"]);
      reply(initial.id, []);
      if (!currentLive) {
        await navigate(selectedBefore);
      }
      if (
        kind === "live final" ||
        kind === "live receipt" ||
        kind === "current live row" ||
        failedRefresh
      ) {
        finish();
      }
      await vi.advanceTimersByTimeAsync(29_125);
      await loading;
      if (kind === "current live receipt") {
        finish();
      }
      if (kind === "detached") {
        retireChatHistoryRead(state);
      }
      if (kind === "own-only") {
        await loadOwnCancelledInputs(state);
        expect(getChatPendingInputs(state)?.ownOnly).toBe(true);
      }
      const prior = history();
      socket.emitMessage(
        gatewaySuccessFrame(retry.id, {
          sessionInfo: { key: "main", sessionId: "s", status: "done", lastRunId: "run" },
          messages: [
            {
              role: "assistant",
              content: "Saved",
              stopReason: "stop",
              __openclaw: { id: "saved", seq: 1, runId: "run" },
            },
          ],
          pendingInputs:
            kind === "absent" ||
            kind === "pending" ||
            kind === "consumed" ||
            kind === "live receipt" ||
            kind === "current live receipt" ||
            failedRefresh
              ? undefined
              : { items: [cancelled], queuedCount: 0, total: 1 },
          inputReceipts:
            kind === "absent" || kind === "current live row"
              ? undefined
              : kind === "pending"
                ? [pending("first")]
                : kind === "consumed"
                  ? [{ runId: "first", state: "consumed", consumedByEventId: "saved" }]
                  : [receipt],
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      await vi.dynamicImportSettled();
      const view = getChatPendingInputs(state)!;
      expect(view.page).toEqual(
        kind === "own-only" ? { items: [], total: 0, queuedCount: 0 } : selected,
      );
      expect(view.queuedInputs.map((item) => item.id)).toEqual(
        kind === "own-only" ? [] : kind === "consumed" ? ["later"] : ["first", "later"],
      );
      if (kind === "committed" || kind === "earlier page" || currentLive) {
        expect(getChatHistoryLoadState(state).phase).toBe(currentLive ? "idle" : "committed");
        expect(state.chatMessages.at(-1)).toMatchObject({
          content: currentLive ? "Live" : "Saved",
        });
        expect(history()).toHaveLength(prior.length + 1);
        const refresh = history().at(-1)!;
        expect(refresh.params).toMatchObject({ limit: 20, inputRunIds: ["first", "later"] });
        if (selectedBefore) {
          expect(refresh.params.pendingBefore).toBe(selectedBefore);
        } else {
          expect(refresh.params).not.toHaveProperty("pendingBefore");
        }
        if (failedRefresh) {
          socket.emitMessage({
            type: "res",
            id: refresh.id,
            ok: false,
            error: { code: "INVALID_REQUEST", message: "Refresh failed" },
          });
          await vi.advanceTimersByTimeAsync(0);
          expect(view.error).toBe("Refresh failed");
          expect(view.before).toBe(selectedBefore);
          expect(view.page).toEqual(selected);
          expect(view.queuedInputs.map((item) => item.id)).toEqual(["first", "later"]);
          expect(view.queuedCount).toBe(2);
          expect(history()).toHaveLength(prior.length + 1);
          expect(reads().some(({ method }) => method === "chat.send")).toBe(false);
          return;
        }
        socket.emitMessage(
          gatewaySuccessFrame(refresh.id, {
            sessionId: "s",
            pendingInputs: { ...selected, items: [cancelled, later], queuedCount: 1 },
            inputReceipts: [receipt, pending("later")],
          }),
        );
        await vi.advanceTimersByTimeAsync(0);
        expect(view.queuedInputs.map((item) => item.id)).toEqual(["later"]);
        expect(view.queuedCount).toBe(1);
        expect(history()).toHaveLength(prior.length + 1);
      } else {
        expect(history()).toEqual(prior);
        if (kind === "live final" || kind === "live receipt") {
          expect(state.chatMessages.at(-1)).toMatchObject({ content: "Live" });
        }
      }
      expect(reads().some(({ method }) => method === "chat.send")).toBe(false);
      if (kind === "current live receipt" && state.chatRunStatusClearTimer) {
        clearTimeout(state.chatRunStatusClearTimer);
      }
    },
  );

  it.each([
    "foreground",
    "late",
    "live before",
    "live after",
    "live consumed",
    "partial",
    "after dispatch",
    "changed owner",
    "empty",
    "consumed",
  ] as const)("merges queue additions only from a read issued after paging (%s)", async (kind) => {
    const { state, history, finish, socket, reply, reads } = await activeHistory();
    const { first, later } = queuedPair();
    const added = {
      ...later,
      id: "added",
      runId: "added",
      acceptedAt: 3,
      message: { role: "user", content: "added" },
    };
    applyChatPendingInputs(state, { items: [first], total: 21, queuedCount: 1, nextBefore: 21 });
    const loading = loadChatHistory(state, { deferBranches: true });
    await vi.advanceTimersByTimeAsync(kind === "after dispatch" ? 30_750 : 30_200);
    reply(history()[0].id, []);
    const paging = loadChatPendingInputs(state, 21);
    await vi.dynamicImportSettled();
    const page = history().at(-1)!;
    expect(page.params).toMatchObject({ pendingBefore: 21, inputRunIds: ["first"] });
    const paired = ["foreground", "late", "live before", "live after"].includes(kind);
    const selected = paired
      ? { items: [first], total: 21, queuedCount: 1 }
      : { items: [later], total: 21, queuedCount: 2 };
    const pending = { runId: "first", state: "pending", queued: true };
    socket.emitMessage(
      gatewaySuccessFrame(page.id, {
        sessionId: "s",
        pendingInputs: selected,
        inputReceipts: [pending],
      }),
    );
    await paging;
    if (kind === "changed owner") {
      clearChatPendingInputs(state);
      applyChatPendingInputs(state, { items: [first, later], total: 2, queuedCount: 2 });
    }
    const view = getChatPendingInputs(state)!;
    const shown = view.page;
    const before = view.before;
    expect(view.queuedInputs.map((item) => item.runId)).toEqual(
      paired ? ["first"] : ["first", "later"],
    );
    await vi.advanceTimersByTimeAsync(550);
    const wire = history().filter((frame) => frame.params.limit !== 20);
    expect(wire).toHaveLength(2);
    expect(wire[1].params.inputRunIds).toEqual(["first"]);
    if (kind === "live before") {
      finish();
    }
    if (kind !== "foreground") {
      await vi.advanceTimersByTimeAsync(29_500);
      await loading;
      if (kind === "live after" || kind === "live consumed") {
        finish();
        await vi.advanceTimersByTimeAsync(15_000);
      }
    }
    const consumed = kind === "consumed" || kind === "live consumed";
    const beforeResponse = history();
    expect(history()).toHaveLength(3);
    socket.emitMessage(
      gatewaySuccessFrame(wire[1].id, {
        sessionInfo: { key: "main", sessionId: "s", status: "done", lastRunId: "run" },
        messages: [
          {
            role: "assistant",
            content: "Saved",
            stopReason: "stop",
            __openclaw: { id: "saved", seq: 1, runId: "run" },
          },
        ],
        pendingInputs: paired
          ? { items: [first, added], total: 22, queuedCount: 2, nextBefore: 21 }
          : kind === "empty"
            ? { items: [], total: 0, queuedCount: 0 }
            : { items: [added], total: 22, queuedCount: consumed ? 2 : 3, nextBefore: 22 },
        inputReceipts: consumed
          ? [{ runId: "first", state: "consumed", consumedByEventId: "saved" }]
          : kind === "empty"
            ? []
            : [pending],
        deltaCursor: "next",
        stateRevision: { pendingInputs: "retry" },
      }),
    );
    await loading;
    await vi.advanceTimersByTimeAsync(0);
    await vi.dynamicImportSettled();
    expect(state.chatMessages.at(-1)).toMatchObject({
      content: kind.startsWith("live") ? "Live" : "Saved",
    });
    expect(getChatPendingInputs(state)).toBe(view);
    expect(view.before).toBe(before);
    expect(view.page).toBe(shown);
    const expected = paired
      ? ["first", "added"]
      : kind === "after dispatch" || kind === "changed owner" || kind === "empty"
        ? ["first", "later"]
        : consumed
          ? ["later", "added"]
          : ["first", "later", "added"];
    expect(view.queuedInputs.map((item) => item.runId)).toEqual(expected);
    expect(view.queuedCount).toBe(expected.length);
    expect(readChatHistoryState(state, "next")?.stateRevision.pendingInputs).toBeUndefined();
    if (kind === "foreground") {
      await confirmSelectedPage(history, beforeResponse, ["added", "first"], [first]);
      expect(view.before).toBe(21);
      expect(view.queuedInputs.map((item) => item.runId)).toEqual(expected);
      expect(view.queuedCount).toBe(expected.length);
    } else {
      expect(history()).toEqual(beforeResponse);
      expect(history()).toHaveLength(3);
    }
    expect(reads().some(({ method }) => method === "chat.send")).toBe(false);
  });

  it.each([
    ["during", "complete"],
    ["before", "complete"],
    ["during", "paged"],
    ["before", "paged"],
    ["during", "omitted"],
    ["before", "omitted"],
    ["during", "newer"],
  ] as const)(
    "matches the displayed persisted reply behind an unkeyed final (%s read, %s)",
    async (when, kind) => {
      const { state, history, socket, reply, reads } = await activeHistory();
      const run = { sessionKey: "main", runId: "run" };
      const prompt = (id: string) => ({ role: "user", content: id, __openclaw: { id, seq: 3 } });
      const answer = (runId: string, content: string, seq = 4) => ({
        role: "assistant",
        content,
        stopReason: "stop",
        __openclaw: { id: runId + "-answer", seq, runId },
      });
      const friday = prompt("Friday");
      const persisted = answer(run.runId, "7:30");
      const newer = answer("later", "Newer", 5);
      const persist = (message: typeof persisted) =>
        applySessionMessagePayload(state, { message, runId: state.chatRunId }, true, {
          kind: "live",
          activeRunId: state.chatRunId,
        });
      state.chatMessages = [friday];
      handleChatGatewayEvent(state, { ...run, state: "delta", seq: 1, deltaText: "7:" });
      if (when === "before") {
        persist(persisted);
      }
      const loading = loadChatHistory(state, { deferBranches: true });
      await vi.advanceTimersByTimeAsync(31_000);
      reply(history()[0].id, []);
      await vi.advanceTimersByTimeAsync(12_500);
      if (when === "during") {
        persist(persisted);
      }
      handleChatGatewayEvent(state, {
        ...run,
        state: "final",
        seq: 2,
        message: {
          role: "assistant",
          content: [{ type: "text", text: "7:30" }],
          stopReason: "stop",
        },
      });
      const projection = getChatSessionProjection(state);
      expect(projection.runs.run?.status).toBe("completed");
      expect(projection.runs.run?.message).not.toHaveProperty("__openclaw.id");
      expect(
        projection.entries
          .filter((entry) => entry.identity?.runId === run.runId)
          .map((entry) => entry.identity?.id),
      ).toEqual(["run-answer"]);
      await vi.advanceTimersByTimeAsync(21_200);
      await loading;
      expect(getChatHistoryLoadState(state).phase).toBe("idle");
      if (kind === "newer") {
        state.chatRunId = "later";
        persist(newer);
        expect(state.chatMessages).toEqual([friday, persisted, newer]);
      }
      const omitted = kind === "omitted";
      const messages = omitted ? [friday] : [prompt("Saturday"), answer("weekend", "8:15")];
      socket.emitMessage(
        gatewaySuccessFrame(history()[1].id, {
          sessionInfo: { key: "main", sessionId: "s", status: "done", lastRunId: "weekend" },
          windowReset: true,
          messages,
          deltaCursor: "replacement",
          ...(kind === "paged"
            ? { hasMore: true, olderCursor: "older", nextOffset: 2, totalMessages: 4 }
            : { hasMore: false, completeSnapshot: true }),
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      await vi.dynamicImportSettled();
      expect(state.chatMessages).toEqual(
        kind === "newer" ? [friday, persisted, newer] : omitted ? [friday, persisted] : messages,
      );
      expect(state.chatHistoryCursor?.cursor).toBe(kind === "newer" ? undefined : "replacement");
      expect(history()).toHaveLength(2);
      expect(reads().some(({ method }) => method === "chat.send")).toBe(false);
    },
  );

  it.each(["status", "in flight", "activity only"] as const)(
    "accepts an active partial reset only with the protected saved reply (%s)",
    async (kind) => {
      const { state, socket, history, reads } = await activeHistory();
      const prompt = { role: "user", content: "Friday?", __openclaw: { id: "friday", seq: 3 } };
      const live = {
        role: "assistant",
        content: "7:30",
        stopReason: "stop",
        __openclaw: { id: "friday-time", seq: 4, runId: "run" },
      };
      state.chatMessages = [prompt];
      handleChatGatewayEvent(state, {
        sessionKey: "main",
        runId: "run",
        state: "final",
        seq: 1,
        message: live,
      });
      await vi.advanceTimersByTimeAsync(15_000);
      const before = state.chatMessages;
      expect(before.at(-1)).toMatchObject(live);
      setChatHistoryCursor(state, "prior");
      const load = loadChatHistory(state, { deferBranches: true });
      socket.emitMessage(gatewaySuccessFrame(history()[0].id, { kind: "reset" }));
      await vi.advanceTimersByTimeAsync(0);
      const saved = kind !== "activity only";
      const next = { role: "user", content: "Saturday?", __openclaw: { id: "saturday", seq: 5 } };
      const messages = [
        prompt,
        saved
          ? live
          : {
              ...live,
              stopReason: "toolUse",
              content: [{ type: "toolCall", id: "lookup", name: "timetable", arguments: {} }],
            },
        next,
      ];
      socket.emitMessage(
        gatewaySuccessFrame(history()[1].id, {
          sessionInfo: {
            key: "main",
            sessionId: "s",
            lastRunId: "run",
            status: "running",
            activeLeafEntryId: "saturday",
            hasActiveRun: true,
            activeRunIds: ["next"],
          },
          ...(kind === "in flight"
            ? { inFlightRun: { runId: "next", startedAt: 1, events: [] } }
            : {}),
          messages,
          deltaCursor: "current",
          hasMore: true,
          olderCursor: "older",
        }),
      );
      await load;
      expect(getChatHistoryLoadState(state).phase).toBe(saved ? "committed" : "failed");
      expect(state.chatMessages).toEqual(saved ? messages : before);
      expect(state.chatHistoryCursor?.cursor).toBe(saved ? "current" : "prior");
      expect(
        reads().some((frame) => frame.method === "chat.send" || frame.method === "chat.abort"),
      ).toBe(false);
    },
  );

  it.each([
    ["first", "unkeyed final"],
    ["first", "same run tool"],
    ["first", "mixed activity"],
    ["first window", "same run mixed"],
    ["first server", "unkeyed final"],
    ["retry cursor", "unkeyed final"],
    ["retry server", "same run mixed"],
    ["superseded", "unkeyed final"],
    ["superseded cursor", "unkeyed final"],
    ["superseded server", "same run mixed"],
    ["late", "tool"],
    ["late", "same run tool"],
    ["late", "mixed activity"],
    ["late", "same run mixed"],
    ["late", "commentary"],
    ["late", "interrupted"],
    ["late", "error"],
    ["late", "no terminal"],
    ["late", "thinking"],
    ["late", "activity before unrelated reply"],
    ["manual", "tool"],
    ["manual", "same run tool"],
    ["manual", "mixed activity"],
    ["manual", "unkeyed final"],
    ["manual", "other prompt"],
    ["manual", "changed prompt"],
    ["manual", "commentary"],
    ["manual", "interrupted"],
    ["manual", "empty"],
    ["manual", "other leaf"],
    ["window", "tool"],
    ["window", "commentary"],
  ] as const)(
    "keeps the live answer and Retry until a real replacement arrives (%s, %s)",
    async (path, kind) => {
      const { state, history, reply, socket, reads } = await activeHistory();
      const prompt = { role: "user", content: "Friday?", __openclaw: { id: "friday", seq: 3 } };
      const live = {
        role: "assistant",
        content: "7:30",
        stopReason: "stop",
        __openclaw: { id: "friday-time", seq: 4, runId: "run" },
      };
      state.chatMessages = [prompt];
      const superseded = path.startsWith("superseded");
      const first = path.startsWith("first") || superseded;
      const discovers = path.startsWith("retry ");
      const server = path.endsWith("server");
      const window = path.endsWith("window");
      if (window) {
        chatHistoryRequests(state).windowReset = { isCurrent: () => true };
      } else if (!server) {
        setChatHistoryCursor(state, "prior");
      }
      const reload = () => loadChatHistory(state, { deferBranches: true });
      const rejectCursor = async () => {
        const request = history().at(-1)!;
        expect(request.params.cursor).toBe("prior");
        socket.emitMessage(gatewaySuccessFrame(request.id, { kind: "reset" }));
        await vi.advanceTimersByTimeAsync(0);
      };
      const attempt = reload();
      const initialCursorReset = !window && !server && !discovers && path !== "superseded cursor";
      if (initialCursorReset) {
        await rejectCursor();
      }
      if (!first) {
        await vi.advanceTimersByTimeAsync(31_000);
        reply(history()[window || discovers ? 0 : 1].id, []);
        if (discovers) {
          await vi.advanceTimersByTimeAsync(29_000);
          await attempt;
          expect(getChatHistoryLoadState(state)).toMatchObject({
            phase: "failed",
            retryable: true,
          });
        }
      }
      handleChatGatewayEvent(state, {
        sessionKey: "main",
        runId: "run",
        state: "final",
        seq: 1,
        message:
          kind === "unkeyed final"
            ? { role: "assistant", content: "7:30", stopReason: "stop" }
            : live,
      });
      await vi.advanceTimersByTimeAsync(first || discovers ? 15_000 : 29_000);
      if (first) {
        expect(getChatHistoryLoadState(state).phase).toBe("in-flight");
        expect(history()).toHaveLength(initialCursorReset ? 2 : 1);
      } else {
        await attempt;
        const failed = getChatHistoryLoadState(state);
        expect(failed).toMatchObject({ phase: "failed", retryable: true });
      }
      const before = state.chatMessages;
      const prior = state.chatHistoryCursor;
      const manual = path === "manual" || discovers ? reload() : undefined;
      if (superseded) {
        const priorRequest = history().at(-1)!;
        void loadChatHistory(state, { deferBranches: true, supersedeInFlight: true });
        reply(priorRequest.id, []);
        await vi.advanceTimersByTimeAsync(0);
      }
      if (path === "retry cursor" || (superseded && !server)) {
        await rejectCursor();
      }
      const pending = history().at(-1)!;
      const other = kind.startsWith("same run") ? "run" : "weekend";
      const partial = {
        sessionInfo: {
          key: "main",
          sessionId: "s",
          lastRunId: other,
          status: "done",
          hasActiveRun: false,
          ...(first || discovers || kind === "other leaf" || kind === "same run tool"
            ? { activeLeafEntryId: "activity" }
            : {}),
        },
        hasMore: true,
        olderCursor: "older",
        deltaCursor: "unfinished",
      };
      const tool = { type: "toolCall", id: "lookup", name: "timetable", arguments: {} };
      const mixed = { stopReason: "stop", content: [{ type: "text", text: "Checking" }, tool] };
      const activity = {
        role: "assistant",
        __openclaw: { id: "activity", seq: 4, runId: other },
        ...{
          tool: { stopReason: "toolUse", content: [tool] },
          "mixed activity": mixed,
          "same run mixed": mixed,
          "unkeyed final": { stopReason: "toolUse", content: [tool] },
          "other prompt": {
            role: "user",
            content: "Sunday?",
            __openclaw: { id: "sunday", seq: 3 },
          },
          "changed prompt": {
            role: "user",
            content: "Sunday?",
            __openclaw: { id: "friday", seq: 3 },
          },
          "same run tool": {
            stopReason: "toolUse",
            content: [{ type: "text", text: "Checking" }, tool],
          },
          commentary: { phase: "commentary", stopReason: "stop", content: "Checking" },
          interrupted: { stopReason: "aborted", content: "Not finished" },
          error: { stopReason: "error", content: "Unavailable" },
          "no terminal": { content: "Checking" },
          thinking: { stopReason: "stop", content: [{ type: "thinking", thinking: "Checking" }] },
          empty: { stopReason: "stop", content: [] },
          "other leaf": { stopReason: "toolUse", content: [tool] },
          "activity before unrelated reply": { stopReason: "toolUse", content: [tool] },
        }[kind],
      };
      const later = {
        role: "assistant",
        content: "Another reply",
        stopReason: "stop",
        __openclaw: { id: "later", seq: 6, runId: "unrelated" },
      };
      socket.emitMessage(
        gatewaySuccessFrame(pending.id, {
          ...partial,
          ...(server ? { windowReset: true } : {}),
          messages: kind === "activity before unrelated reply" ? [activity, later] : [activity],
        }),
      );
      await (first ? attempt : manual);
      await vi.advanceTimersByTimeAsync(0);
      await vi.dynamicImportSettled();
      expect(state.chatMessages).toBe(before);
      expect(state.chatHistoryCursor).toBe(prior);
      expect(getChatHistoryLoadState(state)).toMatchObject({
        phase: "failed",
        retryable: true,
        ...(first ? { message: "Couldn’t load the full chat", outcome: "error" } : {}),
      });
      const final = reload();
      const corrected = {
        role: "assistant",
        content: "8:15",
        stopReason: "stop",
        __openclaw: { id: "corrected", seq: 4, runId: other },
      };
      const replacement = [
        { ...prompt, content: "Saturday?", __openclaw: { id: "saturday", seq: 3 } },
        corrected,
      ];
      const target = history().at(-1)!;
      expect(target.params.cursor).toBeUndefined();
      socket.emitMessage(
        gatewaySuccessFrame(target.id, {
          ...partial,
          sessionInfo: { ...partial.sessionInfo, activeLeafEntryId: "corrected" },
          messages: replacement,
          deltaCursor: "corrected",
        }),
      );
      await final;
      if (kind === "unkeyed final") {
        expect(state.chatMessages).toBe(before);
        expect(state.chatHistoryCursor).toBe(prior);
        expect(getChatHistoryLoadState(state)).toMatchObject({ phase: "failed", retryable: true });
        const complete = reload();
        socket.emitMessage(
          gatewaySuccessFrame(history().at(-1)!.id, {
            sessionInfo: partial.sessionInfo,
            messages: replacement,
            hasMore: false,
            completeSnapshot: true,
            deltaCursor: "corrected",
          }),
        );
        await complete;
      }
      expect(state.chatMessages).toEqual(replacement);
      expect(state.chatHistoryCursor?.cursor).toBe("corrected");
      expect(getChatHistoryLoadState(state).phase).toBe("committed");
      expect(reads().some(({ method }) => method === "chat.send" || method === "chat.abort")).toBe(
        false,
      );
    },
  );

  it.each([
    "immediate",
    "changed run",
    "missing run",
    "paged",
    "cursor replacement",
    "cursor correction",
    "manual same",
    "cursor same",
    "manual paged same",
    "paged cursor same",
    "manual replacement",
    "manual correction",
    "manual omission",
    "manual paged replacement",
    "manual paged omission",
    "manual repeated",
    "manual local omission",
    "manual local correction",
    "manual local repeated",
    "manual active",
    "manual in flight",
    "manual active ids",
    "manual active matching",
    "cursor active matching",
    "local correction",
    "paged cursor replacement",
    "paged cursor omission",
    "omitted",
    "paged omission",
    "unsettled",
    "ordinary partial",
    "other session",
    "other active run",
    "changed branch",
  ] as const)("distinguishes a replaced persisted final from an omission (%s)", async (kind) => {
    const { state, history, socket, reply, reads } = await activeHistory();
    const prompt = (id: string, seq: number) => ({
      role: "user",
      content: id,
      __openclaw: { id, seq },
    });
    const answer = (id: string, seq: number, content: string, runId: string) => ({
      role: "assistant",
      content,
      stopReason: "stop",
      __openclaw: { id, seq, runId },
    });
    const prefix = [prompt("Pier?", 1), answer("pier", 2, "North pier", "pier-run")];
    const friday = prompt("Friday", 3);
    const live = answer("ferry-answer", 4, "7:30", "travel-update");
    const manual = kind.startsWith("manual ");
    const same = kind.endsWith(" same");
    const matchingBusy = kind === "manual active matching" || kind === "cursor active matching";
    const busy =
      matchingBusy ||
      kind === "manual active" ||
      kind === "manual in flight" ||
      kind === "manual active ids";
    const corrected =
      kind === "cursor correction" || kind === "local correction" || kind === "manual correction";
    const weekend = [
      prompt("Saturday", 3),
      answer("weekend-answer", 4, "8:15", corrected ? "travel-update" : "weekend"),
    ];
    state.chatMessages = [...prefix, friday];
    state.chatRunId = "travel-update";
    const pagedCursor =
      kind === "paged cursor same" ||
      kind === "paged cursor replacement" ||
      kind === "paged cursor omission" ||
      kind.startsWith("manual paged ");
    const local = kind === "local correction" || kind.startsWith("manual local ");
    const cursor =
      !local &&
      (same ||
        matchingBusy ||
        manual ||
        kind === "cursor replacement" ||
        kind === "cursor correction" ||
        pagedCursor);
    if (cursor) {
      setChatHistoryCursor(state, "old");
    } else if (local) {
      chatHistoryRequests(state).windowReset = { isCurrent: () => true };
    }
    const loading = loadChatHistory(state, { deferBranches: true });
    if (cursor) {
      socket.emitMessage(gatewaySuccessFrame(history()[0].id, { kind: "reset" }));
      await vi.advanceTimersByTimeAsync(0);
    }
    const run = { sessionKey: "main", runId: "travel-update" };
    handleChatGatewayEvent(state, { ...run, state: "delta", seq: 1, deltaText: "7:" });
    const immediate = kind === "immediate";
    if (!immediate) {
      await vi.advanceTimersByTimeAsync(31_000);
      reply(history()[Number(cursor)].id, []);
      await vi.advanceTimersByTimeAsync(12_500);
    }
    const unsettled = kind === "unsettled";
    if (!unsettled) {
      handleChatGatewayEvent(state, { ...run, state: "final", seq: 2, message: live });
    }
    await vi.advanceTimersByTimeAsync(immediate ? 15_000 : 18_400);
    if (!immediate) {
      await loading;
      expect(getChatHistoryLoadState(state).phase).toBe(
        cursor || local || unsettled ? "failed" : "idle",
      );
      await vi.advanceTimersByTimeAsync(2_800);
    }
    const original = unsettled
      ? [...prefix, friday]
      : [...prefix, friday, expect.objectContaining(live)];
    expect(state.chatMessages).toEqual(original);
    if (kind === "changed branch") {
      state.chatDisplayedLeafEntryId = "another";
    }
    const retry = () => loadChatHistory(state, { deferBranches: true });
    if (kind.endsWith("repeated")) {
      const superseded = history().at(-1)!;
      const failed = retry();
      const next = history().at(-1)!;
      expect(next.params.cursor).toBeUndefined();
      expect(next.id).not.toBe(superseded.id);
      reply(superseded.id, []);
      await vi.advanceTimersByTimeAsync(31_000);
      expect(state.client?.connected).toBe(true);
      expect(getChatHistoryLoadState(state).phase).toBe("in-flight");
      expect(history()).toHaveLength(cursor ? 5 : 4);
      reply(next.id, []);
      await vi.advanceTimersByTimeAsync(29_000);
      await failed;
      expect(state.client?.connected).toBe(true);
      expect(getChatHistoryLoadState(state)).toMatchObject({ phase: "failed", retryable: true });
    }
    const manualRead = manual ? retry() : undefined;
    const target = history().at(-1)!;
    expect(target.params).toMatchObject({ limit: 80 });
    expect(target.params).not.toHaveProperty("cursor");
    const pagedOmission =
      kind === "paged omission" ||
      kind === "paged cursor omission" ||
      kind === "manual paged omission";
    const paged = pagedCursor || kind === "paged" || kind === "ordinary partial" || pagedOmission;
    const omitted =
      kind === "omitted" || kind === "manual omission" || kind === "manual local omission";
    const messages = same
      ? [...(paged ? [] : prefix), friday, live]
      : busy
        ? prefix
        : pagedOmission
          ? [friday]
          : paged
            ? weekend
            : omitted
              ? [...prefix, friday]
              : [...prefix, ...weekend];
    socket.emitMessage(
      gatewaySuccessFrame(target.id, {
        sessionInfo: {
          key: "main",
          sessionId: kind === "other session" ? "other" : "s",
          status: kind === "other active run" || kind === "manual active" ? "running" : "done",
          hasActiveRun: kind === "other active run" || kind === "manual active",
          ...(kind === "manual active ids" || matchingBusy ? { activeRunIds: ["next"] } : {}),
          ...(kind === "missing run"
            ? {}
            : {
                lastRunId:
                  matchingBusy || same ? run.runId : omitted || busy ? "pier-run" : "weekend",
              }),
        },
        messages,
        ...(kind === "manual in flight"
          ? { inFlightRun: { runId: "next", startedAt: 1, events: [] } }
          : {}),
        ...(!cursor && !local && kind !== "ordinary partial" ? { windowReset: true } : {}),
        deltaCursor: "updated",
        ...(paged
          ? {
              hasMore: true,
              olderCursor: "older",
              ...(pagedCursor ? {} : { totalMessages: 4, nextOffset: 2 }),
            }
          : { completeSnapshot: true, hasMore: false }),
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
    await vi.dynamicImportSettled();
    await manualRead;
    await loading;
    const ignored = [
      "unsettled",
      "paged omission",
      "paged cursor omission",
      "ordinary partial",
      "other session",
      "other active run",
      "cursor active matching",
      "changed branch",
    ].includes(kind);
    expect(state.chatMessages).toEqual(
      busy && manual
        ? [...prefix, expect.objectContaining(live)]
        : same || ignored || omitted || kind === "manual paged omission"
          ? original
          : messages,
    );
    if (unsettled) {
      expect(getChatHistoryLoadState(state).phase).toBe("failed");
      expect(state.chatRunId).toBe("travel-update");
    }
    expect(state.chatHistoryCursor?.cursor).toBe(
      ignored ? (cursor ? "old" : undefined) : "updated",
    );
    if (manual || matchingBusy || pagedCursor || corrected) {
      expect(getChatHistoryLoadState(state).phase).toBe(ignored ? "failed" : "committed");
    }
    if (kind === "paged" || kind === "paged cursor replacement") {
      expect(state.chatHistoryPagination).toMatchObject({ hasMore: true, olderCursor: "older" });
    }
    expect(history()).toHaveLength(
      1 +
        Number(cursor) +
        Number(!immediate) +
        Number(manual) +
        (kind.endsWith("repeated") ? 2 : 0),
    );
    expect(reads().some(({ method }) => method === "chat.send")).toBe(false);
  });

  it.each([
    ["window", "immediate", true],
    ["window", "changed run", true],
    ["window", "missing run", true],
    ["window", "no session info", true],
    ["window", "missing messages", false],
    ["window", "active run", false],
    ["window", "after deadline", true],
    ["window", "live during read", true],
    ["cursor", "immediate", true],
    ["cursor", "changed run", true],
    ["cursor", "missing run", true],
    ["local reset", "changed run", true],
    ["ordinary", "partial", false],
    ["cursor", "partial", false],
    ["ordinary", "changed run", false],
    ["ordinary", "missing run", false],
    ["window", "foreign session", false],
    ["cursor", "foreign session", false],
    ["window", "changed cursor", false],
    ["window", "new reader", false],
    ["window", "new turn", false],
    ["window", "new connection", false],
    ["window", "changed leaf", false],
    ["window", "hidden", false],
    ["window", "disposed", false],
  ] as const)(
    "reconciles a rewound transcript without the old turn receipt (%s, %s)",
    async (source, scenario, accepted) => {
      const { state, history, finish, socket, reply, reads } = await activeHistory();
      const earlier = { role: "user", content: "Earlier", __openclaw: { id: "prior", seq: 1 } };
      const obsolete = {
        role: "assistant",
        content: "Obsolete",
        __openclaw: { id: "old", seq: 3 },
      };
      state.chatMessages = [earlier];
      const prior = getChatSessionProjection(state);
      const held = reduceSessionProjection(prior, {
        type: "messagePersisted",
        message: obsolete,
        scope: prior.scope,
      });
      publishChatSessionProjection(state, held);
      state.chatMessages = [...held.messages];
      expect(state.chatMessages).toEqual([earlier, obsolete]);
      const cursor = source === "cursor";
      const local = source === "local reset";
      if (cursor) {
        setChatHistoryCursor(state, "rejected");
      } else if (local) {
        chatHistoryRequests(state).windowReset = { isCurrent: () => true };
      }
      const loading = loadChatHistory(state, { deferBranches: true });
      if (cursor) {
        expect(history()[0].params.cursor).toBe("rejected");
        socket.emitMessage(gatewaySuccessFrame(history()[0].id, { kind: "reset" }));
        await vi.advanceTimersByTimeAsync(0);
      }
      const immediate = scenario === "immediate";
      if (!immediate) {
        await vi.advanceTimersByTimeAsync(31_000);
        reply(history()[cursor ? 1 : 0].id, []);
      }
      const target = history().at(-1)!;
      expect(target.params.cursor).toBeUndefined();
      const during = {
        role: "assistant",
        content: "Newer",
        __openclaw: { id: "newer", seq: 4, runId: "another" },
      };
      if (scenario === "live during read") {
        const current = getChatSessionProjection(state);
        publishChatSessionProjection(
          state,
          reduceSessionProjection(current, {
            type: "messagePersisted",
            message: during,
            scope: current.scope,
          }),
        );
        expect(state.chatMessages).toContainEqual(during);
      }
      if (scenario !== "after deadline") {
        finish();
      }
      if (!immediate) {
        await vi.advanceTimersByTimeAsync(29_125);
        await loading;
        expect(getChatHistoryLoadState(state).phase).toBe(
          cursor || local || scenario === "after deadline" ? "failed" : "idle",
        );
      }
      if (scenario === "after deadline") {
        finish();
      }
      if (immediate || scenario === "after deadline") {
        await vi.advanceTimersByTimeAsync(15_000);
      }
      expect(state.chatMessages.at(-1)).toMatchObject({ content: "Live" });
      if (scenario === "changed cursor") {
        setChatHistoryCursor(state, "newer");
      } else if (scenario === "new turn") {
        state.chatRunId = "next";
      } else if (scenario === "new connection") {
        state.connectionEpoch++;
      } else if (scenario === "changed leaf") {
        state.chatDisplayedLeafEntryId = "other";
      } else if (scenario === "hidden" || scenario === "disposed") {
        retireChatHistoryRead(state, scenario === "hidden");
      } else if (scenario === "new reader") {
        const newer = loadChatHistory(state, { deferBranches: true });
        reply(history().at(-1)!.id, [earlier]);
        await newer;
      }
      const previous = state.chatMessages;
      const previousCursor = state.chatHistoryCursor;
      const replacement = {
        role: "assistant",
        content: "Restored",
        stopReason: "stop",
        __openclaw: { id: "restored", seq: 2, runId: "previous" },
      };
      socket.emitMessage(
        gatewaySuccessFrame(target.id, {
          sessionId: scenario === "foreign session" ? "foreign" : "s",
          sessionInfo:
            scenario === "no session info"
              ? undefined
              : {
                  key: "main",
                  sessionId: scenario === "foreign session" ? "foreign" : "s",
                  status: scenario === "active run" ? "running" : "done",
                  hasActiveRun: scenario === "active run",
                  ...(scenario === "missing run" ? {} : { lastRunId: "previous" }),
                },
          messages: scenario === "missing messages" ? undefined : [earlier, replacement],
          windowReset: source === "window",
          ...(scenario === "partial"
            ? { hasMore: true, olderCursor: "older" }
            : { completeSnapshot: true, hasMore: false }),
          deltaCursor: "rewound",
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      await vi.dynamicImportSettled();
      await loading;
      if (accepted) {
        expect(state.chatMessages).toEqual([
          earlier,
          replacement,
          ...(scenario === "live during read" ? [during] : []),
          expect.objectContaining({ content: "Live" }),
        ]);
        expect(state.chatHistoryCursor?.cursor).toBe("rewound");
        expect(getChatHistoryLoadState(state).phase).toBe("committed");
      } else {
        expect(state.chatMessages).toBe(previous);
        expect(state.chatHistoryCursor).toBe(previousCursor);
      }
      expect(history()).toHaveLength(
        1 + Number(cursor) + Number(!immediate) + Number(scenario === "new reader"),
      );
      expect(reads().some(({ method }) => method === "chat.send")).toBe(false);
    },
  );

  it.each([
    ["before", "matching", "committed"],
    ["before", "other run", "committed"],
    ["before", "rewound", "committed"],
    ["before", "rewound without metadata", "committed"],
    ["before", "earlier turn", "committed"],
    ["before", "unchanged earlier turn", "committed"],
    ["before", "earlier turn without run ID", "committed"],
    ["before", "omitted reply", "committed"],
    ["before", "other session", "idle"],
    ["before", "changed leaf", "idle"],
    ["before", "ordinary", "idle"],
    ["before", "partial other run", "idle"],
    ["after", "matching", "committed"],
    ["after", "paged", "committed"],
    ["after", "ordinary", "idle"],
    ["after", "other session", "failed"],
    ["after", "other run", "failed"],
    ["after", "changed leaf", "failed"],
  ] as const)("late history with a final %s timeout (%s)", async (final, kind, phase) => {
    const { state, history, finish, socket, reply, reads } = await activeHistory();
    const earlier = (content: string) => ({
      role: "user",
      content,
      __openclaw: { id: "prior", seq: 1 },
    });
    const noRunId = kind === "earlier turn without run ID";
    const unchanged = kind === "unchanged earlier turn" || noRunId;
    const earlierTurn = kind === "earlier turn" || unchanged;
    const rewound = kind === "rewound" || kind === "rewound without metadata" || earlierTurn;
    const saved = {
      role: "assistant",
      content: "Saved",
      stopReason: "stop",
      __openclaw: { id: "saved", seq: 2, ...(noRunId ? {} : { runId: rewound ? "other" : "run" }) },
    };
    state.chatMessages = [earlier("Old")];
    if (earlierTurn) {
      state.chatMessages.push(
        unchanged
          ? saved
          : { role: "assistant", content: "Prior", __openclaw: { id: "old-answer", seq: 2 } },
        { role: "user", content: "Later", __openclaw: { id: "later", seq: 3 } },
      );
    }
    const loading = loadChatHistory(state, { deferBranches: true });
    await vi.advanceTimersByTimeAsync(31_000);
    const [initial, retry] = history();
    expect(retry.params.cursor).toBeUndefined();
    reply(initial.id, []);
    if (final === "before") {
      finish();
    }
    await vi.advanceTimersByTimeAsync(29_125);
    await loading;
    expect(getChatHistoryLoadState(state).phase).toBe(final === "before" ? "idle" : "failed");
    if (final === "after") {
      finish();
      await vi.advanceTimersByTimeAsync(15_000);
    }
    if (kind === "changed leaf") {
      state.chatDisplayedLeafEntryId = "other";
    }
    expect(state.chatMessages).toContainEqual(expect.objectContaining({ content: "Old" }));
    const omitted = kind === "omitted reply";
    const changedRun = rewound || omitted || kind === "other run" || kind === "partial other run";
    const question = earlier(unchanged ? "Old" : "Edited");
    socket.emitMessage(
      gatewaySuccessFrame(retry.id, {
        sessionInfo: {
          key: "main",
          sessionId: kind === "other session" ? "other" : "s",
          status: "done",
          ...(noRunId || kind === "rewound without metadata"
            ? {}
            : { lastRunId: changedRun ? "other" : "run" }),
        },
        messages: omitted ? [question] : [question, saved],
        windowReset: kind !== "ordinary",
        deltaCursor: "replacement",
        ...(kind === "paged" || kind === "partial other run"
          ? { hasMore: true, olderCursor: "earlier", nextOffset: 2, totalMessages: 5 }
          : { completeSnapshot: rewound ? undefined : true, hasMore: false }),
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
    await vi.dynamicImportSettled();
    const reset = phase === "committed";
    expect(state.chatMessages).toEqual([
      expect.objectContaining({ content: reset && !unchanged ? "Edited" : "Old" }),
      expect.objectContaining({ content: reset && !omitted ? "Saved" : "Live" }),
    ]);
    expect(state.chatHistoryCursor?.cursor).toBe(reset ? "replacement" : undefined);
    expect(getChatHistoryLoadState(state).phase).toBe(phase);
    expect(history()).toHaveLength(2);
    expect(reads().some(({ method }) => method === "chat.send")).toBe(false);
    if (kind === "paged") {
      expect(state.chatHistoryPagination).toMatchObject({
        hasMore: true,
        olderCursor: "earlier",
      });
    }
  });

  it.each([
    "complete",
    "zero",
    "partial",
    "fresh empty",
    "fresh receipt",
    "reset",
    "replacement",
  ] as const)("commits late history without replacing newer pending inputs (%s)", async (kind) => {
    const { client, socket, reads, reply } = await connectHistoryClient();
    const state = makeChatHost({
      client,
      connected: true,
      sessionKey: "main",
      currentSessionId: "s",
      chatRunId: "run",
      chatMessagesBySession: new Map(),
    });
    const { first, later } = queuedPair();
    applyChatPendingInputs(state, { items: [first], total: 1, queuedCount: 1 });
    if (kind === "reset" || kind === "replacement") {
      setChatHistoryCursor(state, "cursor");
    }
    const history = () => reads().filter((frame) => frame.method === "chat.history");
    const loading = loadChatHistory(state, { deferBranches: true });
    await vi.advanceTimersByTimeAsync(31_000);
    const retry = history()[1];
    expect(retry.params.inputRunIds).toEqual(["first"]);
    reply(history()[0].id, []);
    await vi.advanceTimersByTimeAsync(29_000);
    await loading;
    expect(getChatHistoryLoadState(state).phase).toBe("failed");
    const reset = async () => {
      socket.emitMessage(gatewaySuccessFrame(retry.id, { kind: "reset" }));
      await vi.advanceTimersByTimeAsync(0);
      const replacement = history().at(-1)!;
      expect(replacement.params).not.toHaveProperty("cursor");
      expect(replacement.params.inputRunIds).toEqual(["first"]);
      return replacement;
    };
    let held = kind === "replacement" ? await reset() : retry;
    const newer = { items: [first, later], total: 2, queuedCount: 2 };
    if (kind !== "fresh empty" && kind !== "fresh receipt") {
      const pager = loadChatPendingInputs(state);
      await vi.dynamicImportSettled();
      const page = history().at(-1)!;
      expect(page.params.limit).toBe(20);
      socket.emitMessage(gatewaySuccessFrame(page.id, { sessionId: "s", pendingInputs: newer }));
      await pager;
      expect(getChatPendingInputs(state)?.page).toEqual(newer);
    }
    if (kind === "reset") {
      held = await reset();
    }
    const pendingInputs =
      kind === "complete"
        ? { items: [first], total: 1, queuedCount: 1 }
        : kind === "partial" || kind === "fresh receipt"
          ? { items: [later], total: 21, nextBefore: 21, queuedCount: kind === "partial" ? 2 : 1 }
          : { items: [], total: 0, queuedCount: 0 };
    socket.emitMessage(
      gatewaySuccessFrame(held.id, {
        sessionInfo: { key: "main", sessionId: "s", status: "done", lastRunId: "run" },
        messages: [
          {
            role: "assistant",
            content: "Finished",
            stopReason: "stop",
            __openclaw: { id: "saved", seq: 1, runId: "run" },
          },
        ],
        pendingInputs,
        ...(kind === "fresh receipt"
          ? { inputReceipts: [{ runId: "first", state: "consumed", consumedByEventId: "saved" }] }
          : {}),
        deltaCursor: "next",
        stateRevision: { pendingInputs: "inputs-1" },
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
    await vi.dynamicImportSettled();
    expect(getChatHistoryLoadState(state).phase).toBe("committed");
    expect(state.chatMessages).toContainEqual(expect.objectContaining({ content: "Finished" }));
    const current = getChatPendingInputs(state);
    const cached = readChatHistoryState(state, "next");
    expect(reads().some(({ method }) => method === "chat.send")).toBe(false);
    if (kind === "fresh empty" || kind === "fresh receipt" || kind === "reset") {
      expect(current?.queuedInputs.map((item) => item.runId)).toEqual(
        kind === "fresh receipt" ? ["later"] : [],
      );
      expect(cached?.pendingInputs).toEqual(pendingInputs);
    } else {
      expect(current?.queuedInputs.map((item) => item.runId)).toEqual(["first", "later"]);
      expect(current).toMatchObject({ page: newer, queuedCount: 2, queueBefore: undefined });
      expect(cached?.pendingInputs).toBeUndefined();
      expect(cached?.stateRevision.pendingInputs).toBeUndefined();
    }
  });

  async function sharedHistoryPanes({ holdOwn = false } = {}) {
    const { client, socket, reads, reply, timing } = await connectHistoryClient({ holdOwn });
    const options = { client, sessionKey: "main", currentSessionId: "s", chatRunId: "run" };
    const a = makeChatHost(options);
    const b = makeChatHost({ ...options, sessions: a.sessions, chatMessagesBySession: new Map() });
    const history = () => reads().filter((frame) => frame.method === "chat.history");
    const saved = {
      sessionInfo: { key: "main", sessionId: "s", status: "done", lastRunId: "run" },
      messages: [
        {
          role: "assistant",
          content: "Finished",
          stopReason: "stop",
          __openclaw: { id: "saved", seq: 1, runId: "run" },
        },
      ],
      deltaCursor: "next",
      stateRevision: { pendingInputs: "old" },
    };
    return { a, b, socket, reads, reply, timing, history, saved };
  }

  it.each(["active", "finished"])(
    "releases a shared retry when the other reader changes turns (%s)",
    async (turn) => {
      const { a, b, history, reply, timing } = await sharedHistoryPanes();
      const loading = [a, b].map((pane) => loadChatHistory(pane, { deferBranches: true }));
      await vi.advanceTimersByTimeAsync(31_000);
      expect(history()).toHaveLength(2);
      const [initial, retry] = history();
      reply(initial.id, []);
      handleChatGatewayEvent(b, { sessionKey: "main", runId: "run", state: "aborted", seq: 1 });
      handleChatGatewayEvent(b, {
        sessionKey: "main",
        runId: "next",
        state: "delta",
        seq: 1,
        deltaText: "Next answer",
      });
      expect(b.chatRunId).toBe("next");
      if (turn === "finished") {
        handleChatGatewayEvent(b, { sessionKey: "main", runId: "next", state: "aborted", seq: 2 });
      }
      await vi.advanceTimersByTimeAsync(29_000);
      await Promise.all(loading);
      const wire = () => timing.mock.calls.filter(([event]) => event.id === retry.id);
      expect(wire()).toEqual([]);
      retireChatHistoryRead(a, true);
      expect(wire()).toEqual([[expect.objectContaining({ errorCode: "CLIENT_ABORTED" })]]);
      expect(history()).toHaveLength(2);
    },
  );

  it.each([
    ["timely", "queued", "success"],
    ["late", "omitted", "success"],
    ["late", "consumed", "success"],
    ["late", "cancelled", "success"],
    ["timely", "cancelled", "failure"],
    ["late", "omitted", "failure"],
  ] as const)(
    "keeps the Latest refresh started by Steer before joining Retry (%s, %s, %s)",
    async (delivery, receipt, outcome) => {
      const { a, b, socket, reads, reply, history, saved } = await sharedHistoryPanes();
      const { first, later } = queuedPair();
      const original = { items: [first, later], total: 2, queuedCount: 2 };
      for (const pane of [a, b]) {
        applyChatPendingInputs(pane, original);
      }
      const initial = loadChatHistory(a, { deferBranches: true });
      await vi.advanceTimersByTimeAsync(30_750);
      const [firstRead, retry] = history();
      reply(firstRead.id, []);
      const steering = steerQueuedChatMessage(b, "pending-input:later");
      const steer = reads().at(-1)!;
      expect(steer).toMatchObject({ method: "chat.steerNow", params: { runId: "later" } });
      socket.emitMessage(gatewaySuccessFrame(steer.id, { status: "interrupted", tools: [] }));
      await vi.dynamicImportSettled();
      const refresh = history().at(-1)!;
      expect(refresh.params).toMatchObject({ limit: 20, inputRunIds: ["first", "later"] });
      expect(refresh.params.pendingBefore).toBeUndefined();
      const joined = loadChatHistory(b, { deferBranches: true });
      if (delivery === "late") {
        await vi.advanceTimersByTimeAsync(29_250);
        await Promise.all([initial, joined]);
        expect(getChatHistoryLoadState(b).phase).toBe("failed");
      }
      const pending = (runId: string) => ({ runId, state: "pending", queued: true });
      const receipts = {
        queued: [pending("first")],
        omitted: [],
        cancelled: [{ runId: "first", state: "pending", cancelled: true }],
        consumed: [{ runId: "first", state: "consumed", consumedByEventId: "saved" }],
      };
      socket.emitMessage(
        gatewaySuccessFrame(retry.id, {
          ...saved,
          pendingInputs:
            receipt === "queued" ? original : { items: [later], total: 1, queuedCount: 1 },
          inputReceipts: [pending("later"), ...receipts[receipt]],
        }),
      );
      await Promise.all([initial, joined]);
      await vi.advanceTimersByTimeAsync(0);
      await vi.dynamicImportSettled();
      for (const pane of [a, b]) {
        expect(pane.chatMessages).toMatchObject([{ content: "Finished" }]);
        expect(getChatHistoryLoadState(pane).phase).toBe("committed");
      }
      const view = getChatPendingInputs(b)!;
      const held = view.queuedInputs.map((item) => item.runId);
      const failed = outcome === "failure";
      socket.emitMessage(
        failed
          ? {
              type: "res",
              id: refresh.id,
              ok: false,
              error: { code: "INVALID_REQUEST", message: "Refresh failed" },
            }
          : gatewaySuccessFrame(refresh.id, {
              sessionId: "s",
              pendingInputs: { items: [first], total: 1, queuedCount: 1 },
              inputReceipts: [pending("first")],
            }),
      );
      await steering;
      const settled = receipt === "consumed" || receipt === "cancelled";
      expect(view.error).toBe(failed ? "Refresh failed" : undefined);
      expect(view.queuedInputs.map((item) => item.runId)).toEqual(
        failed ? held : settled ? [] : ["first"],
      );
      expect(held).toEqual(settled ? ["later"] : ["first", "later"]);
      expect(view.before).toBeUndefined();
      if (failed) {
        expect(view.page.items.map((item) => item.state)).toEqual([
          receipt === "cancelled" ? "cancelled" : "queued",
          "queued",
        ]);
      }
      expect(readChatHistoryState(b, "next")?.stateRevision.pendingInputs).toBeUndefined();
      expect(history()).toHaveLength(3);
      expect(reads().some(({ method }) => method === "chat.send")).toBe(false);
    },
  );

  it.each([
    [100, "timely", "none"],
    [30_750, "timely", "none"],
    [30_750, "late", "none"],
    [30_750, "late", "queued"],
    [30_750, "late", "omitted"],
    [30_750, "late", "consumed"],
  ] as const)(
    "keeps a cancellation confirmed on Latest before joining shared history (%i ms, %s, %s)",
    async (joinAt, delivery, receipt) => {
      const { a, b, socket, reads, reply, history, saved } = await sharedHistoryPanes();
      const { first, later } = queuedPair();
      const queued = receipt === "none" ? [] : [later];
      const latest = {
        items: [
          { ...first, queued: undefined, state: "cancelled" as const, endCause: "user-stop" },
          ...queued,
        ],
        total: 1 + queued.length,
        queuedCount: queued.length,
      };
      for (const pane of [a, b]) {
        applyChatPendingInputs(pane, {
          items: queued,
          total: queued.length,
          queuedCount: queued.length,
        });
      }
      if (receipt === "omitted") {
        applyChatPendingInputs(a, { items: [], total: 0, queuedCount: 0 });
        a.chatQueue = [
          {
            id: "outbox",
            text: "later",
            createdAt: 1,
            sendAttempts: 1,
            sendRunId: "later",
            sendState: "waiting-reconnect",
            sessionKey: "main",
            sessionId: "s",
          },
        ];
      }
      const initial = loadChatHistory(a, { deferBranches: true });
      await vi.advanceTimersByTimeAsync(joinAt);
      const shared = history();
      expect(shared).toHaveLength(joinAt === 100 ? 1 : 2);
      expect(shared.at(-1)!.params.inputRunIds).toEqual(receipt === "none" ? undefined : ["later"]);
      if (joinAt !== 100) {
        reply(shared[0].id, []);
      }
      const selection = loadChatPendingInputs(b);
      await vi.dynamicImportSettled();
      const page = history().at(-1)!;
      expect(page.params.limit).toBe(20);
      expect(page.params.pendingBefore).toBeUndefined();
      socket.emitMessage(gatewaySuccessFrame(page.id, { sessionId: "s", pendingInputs: latest }));
      await selection;
      expect(getChatPendingInputs(b)?.page).toEqual(latest);
      const joined = loadChatHistory(b, { deferBranches: true });
      if (delivery === "late") {
        await vi.advanceTimersByTimeAsync(60_000 - joinAt);
        await Promise.all([initial, joined]);
        expect(getChatHistoryLoadState(b).phase).toBe("failed");
      }
      const stale = receipt === "queued" ? [first, later] : [first];
      socket.emitMessage(
        gatewaySuccessFrame(shared.at(-1)!.id, {
          ...saved,
          pendingInputs: { items: stale, total: stale.length, queuedCount: stale.length },
          inputReceipts:
            receipt === "none"
              ? undefined
              : receipt === "omitted"
                ? []
                : [
                    receipt === "consumed"
                      ? { runId: "later", state: "consumed", consumedByEventId: "saved" }
                      : { runId: "later", state: "pending", queued: true },
                  ],
        }),
      );
      await Promise.all([initial, joined]);
      await vi.advanceTimersByTimeAsync(0);
      await vi.dynamicImportSettled();
      expect(b.chatMessages).toMatchObject([{ content: "Finished" }]);
      expect(getChatHistoryLoadState(b).phase).toBe("committed");
      expect(getChatPendingInputs(a)?.queuedInputs.map((item) => item.runId)).toEqual(
        receipt === "queued" ? ["first", "later"] : ["first"],
      );
      expect(getChatPendingInputs(b)?.page).toEqual(latest);
      expect(getChatPendingInputs(b)?.queuedInputs.map((item) => item.runId)).toEqual(
        receipt === "queued" || receipt === "omitted" ? ["later"] : [],
      );
      expect(readChatHistoryState(b, "next")?.stateRevision.pendingInputs).toBeUndefined();
      expect(history()).toHaveLength(shared.length + 1);
      expect(reads().some(({ method }) => method === "chat.send")).toBe(false);
    },
  );

  it.each([
    [100, "consumed", "navigate", "timely"],
    [100, "empty", "navigate", "timely"],
    [30_200, "consumed", "navigate", "timely"],
    [30_200, "empty", "navigate", "timely"],
    [30_750, "consumed", "navigate", "timely"],
    [30_750, "empty", "navigate", "timely"],
    [100, "empty", "unchanged", "timely"],
    [100, "consumed", "admission", "timely"],
    [100, "empty", "admission", "timely"],
    [30_750, "consumed", "navigate", "late"],
    [30_750, "empty", "navigate", "late"],
    [30_750, "addition", "admission", "late"],
  ] as const)(
    "recovers a shared answer and preserves a newer pending page (%i ms, %s, %s, %s)",
    async (joinAt, receipt, selection, delivery) => {
      const navigate = selection !== "unchanged";
      const waitAdmission = selection === "admission";
      const { a, b, socket, reads, reply, history, saved } = await sharedHistoryPanes();
      const { first, later } = queuedPair();
      for (const host of [a, b]) {
        applyChatPendingInputs(host, { items: [first], total: 1, queuedCount: 1 });
      }
      const firstLoad = loadChatHistory(a, { deferBranches: true });
      await vi.advanceTimersByTimeAsync(joinAt);
      if (joinAt > 30_000) {
        reply(history()[0].id, []);
      }
      const admission = createDeferred<boolean>();
      if (waitAdmission) {
        chatHistoryRequests(b).subscriptionReady = admission.promise;
      }
      const secondLoad = loadChatHistory(b, { deferBranches: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(history()).toHaveLength(joinAt > 30_500 ? 2 : 1);
      const newer = { items: [first, later], total: 2, queuedCount: 2 };
      if (navigate) {
        const navigation = loadChatPendingInputs(b);
        await vi.dynamicImportSettled();
        const page = history().at(-1)!;
        expect(page.params.limit).toBe(20);
        socket.emitMessage(gatewaySuccessFrame(page.id, { sessionId: "s", pendingInputs: newer }));
        await navigation;
        expect(getChatPendingInputs(b)?.queuedInputs.map((item) => item.runId)).toEqual([
          "first",
          "later",
        ]);
      }
      if (waitAdmission) {
        admission.resolve(true);
        await vi.advanceTimersByTimeAsync(0);
      }
      if (joinAt === 30_200) {
        await vi.advanceTimersByTimeAsync(550);
      }
      const shared = history().filter((frame) => frame.params.limit !== 20);
      expect(shared).toHaveLength(joinAt > 30_000 ? 2 : 1);
      expect(
        shared.every((frame) => JSON.stringify(frame.params.inputRunIds) === '["first"]'),
      ).toBe(true);
      if (delivery === "late") {
        await vi.advanceTimersByTimeAsync(60_000 - joinAt);
        await Promise.all([firstLoad, secondLoad]);
        expect(getChatHistoryLoadState(b).phase).toBe("failed");
      }
      socket.emitMessage(
        gatewaySuccessFrame(shared.at(-1)!.id, {
          ...saved,
          pendingInputs:
            receipt === "addition"
              ? { items: [{ ...first, id: "stale", runId: "stale" }], total: 3, queuedCount: 3 }
              : { items: [], total: 0, queuedCount: 0 },
          inputReceipts:
            receipt === "consumed"
              ? [{ runId: "first", state: "consumed", consumedByEventId: "saved" }]
              : [],
        }),
      );
      await Promise.all([firstLoad, secondLoad]);
      if (delivery === "late") {
        await vi.advanceTimersByTimeAsync(0);
        await vi.dynamicImportSettled();
      }
      for (const pane of [a, b]) {
        expect(pane.chatMessages).toMatchObject([{ content: "Finished" }]);
        expect(getChatHistoryLoadState(pane).phase).toBe("committed");
      }
      expect(getChatPendingInputs(a)?.queuedInputs.map((item) => item.runId)).toEqual(
        receipt === "addition" ? ["stale"] : [],
      );
      expect(getChatPendingInputs(b)?.queuedInputs.map((item) => item.runId)).toEqual(
        navigate ? (receipt === "consumed" ? ["later"] : ["first", "later"]) : [],
      );
      if (navigate) {
        expect(getChatPendingInputs(b)?.page).toEqual(newer);
        expect(readChatHistoryState(b, "next")?.stateRevision.pendingInputs).toBeUndefined();
      }
      expect(history()).toHaveLength(shared.length + Number(navigate));
      expect(reads().some(({ method }) => method === "chat.send")).toBe(false);
    },
  );

  it.each(["current", "new turn", "newer terminal", "scope loss"] as const)(
    "owns a retained denial before publishing it (%s)",
    async (kind) => {
      const { client, socket, reads, reply } = await connectHistoryClient({ holdOwn: true });
      const own = "chat.pendingInputs.own";
      const state = makeChatHost({
        client,
        sessionKey: "main",
        currentSessionId: "s",
        chatRunId: "run",
        hello: gatewayHelloForMethods(["chat.history", own], ["operator.read"]),
        chatMessages: [{ role: "user", content: "Question" }],
      });
      const pending = loadChatHistory(state, { deferBranches: true });
      await vi.advanceTimersByTimeAsync(31_000);
      const [initial, retry] = reads().filter((frame) => frame.method === "chat.history");
      reply(initial.id, []);
      const changed = kind === "new turn" || kind === "newer terminal";
      if (changed) {
        handleChatGatewayEvent(state, {
          sessionKey: "main",
          runId: "run",
          seq: 1,
          state: "aborted",
        });
        handleChatGatewayEvent(state, {
          sessionKey: "main",
          runId: "next",
          seq: 1,
          state: "delta",
          deltaText: "New answer",
        });
        expect(state.chatRunId).toBe("next");
        if (kind === "newer terminal") {
          handleChatGatewayEvent(state, {
            sessionKey: "main",
            runId: "next",
            seq: 2,
            state: "aborted",
          });
        }
      }
      const lost = kind === "scope loss";
      socket.emitMessage({
        type: "res",
        id: retry.id,
        ok: false,
        error: lost
          ? missingScopeErrorShape({
              missingScope: "operator.read",
              requiredScopes: ["operator.read"],
            })
          : { code: "FORBIDDEN", message: "History denied" },
      });
      await vi.advanceTimersByTimeAsync(0);
      await vi.dynamicImportSettled();
      const lookup = reads().filter((frame) => frame.method === own);
      if (changed) {
        expect(getChatHistoryLoadState(state).phase).toBe("idle");
        expect(lookup).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(5_000);
        expect(getChatHistoryLoadState(state).phase).toBe("idle");
      } else {
        expect(getChatHistoryLoadState(state)).toMatchObject({
          phase: "failed",
          retryable: false,
          message: lost
            ? formatMissingOperatorReadScopeMessage("session history")
            : "History denied",
        });
        expect(lookup).toHaveLength(1);
        socket.emitMessage(
          gatewaySuccessFrame(lookup[0].id, {
            sessionId: "s",
            pendingInputs: { items: [], total: 0 },
          }),
        );
      }
      await pending;
      expect(state.chatMessages).toEqual(
        lost ? [] : [expect.objectContaining({ content: "Question" })],
      );
    },
  );

  it.each([
    "last chip",
    "other chip",
    "consumed",
    "unrelated receipt",
    "newer queue",
    "superseding read",
    "partial retry",
    "partial pair",
  ] as const)(
    "preserves the invitee’s own message across an overlapping Earlier read (%s)",
    async (kind) => {
      const { client, socket, reads, reply } = await connectHistoryClient({ holdOwn: true });
      const own = "chat.pendingInputs.own";
      const state = makeChatHost({
        client,
        sessionKey: "main",
        currentSessionId: "s",
        hello: gatewayHelloForMethods(["chat.history", own], ["operator.read"]),
      });
      const history = () => reads().filter((frame) => frame.method === "chat.history");
      const info = { key: "main", sessionId: "s", sharingRole: "member", invitedAccess: "send" };
      const { first, later } = queuedPair();
      const newer = { ...later, id: "newer", runId: "newer" };
      const earlier = {
        ...later,
        id: "earlier",
        runId: "earlier",
        state: "cancelled",
        queued: undefined,
        endCause: "user-stop",
      };
      const superseded = kind === "newer queue";
      const partial = kind === "partial retry" || kind === "partial pair";
      const other = kind === "other chip";
      const keep = other || superseded || partial;
      const opening = loadChatHistory(state, { deferBranches: true });
      socket.emitMessage(
        gatewaySuccessFrame(history()[0].id, {
          sessionInfo: info,
          messages: [],
          pendingInputs: {
            items: keep ? [first, later] : [first],
            total: 22,
            queuedCount: keep ? 2 : 1,
            nextBefore: 21,
          },
        }),
      );
      await opening;
      const view = getChatPendingInputs(state)!;
      let loading = loadChatHistory(state, { deferBranches: true });
      await vi.advanceTimersByTimeAsync(31_000);
      reply(history()[1].id, []);
      const select = async () => {
        const read = loadChatPendingInputs(state, 21);
        await vi.dynamicImportSettled();
        const request = history().at(-1)!;
        expect(request.params.pendingBefore).toBe(21);
        if (partial) {
          expect(request.params.inputRunIds).toEqual([later.runId]);
        } else {
          expect(request.params.inputRunIds).toContain(first.runId);
        }
        return async () => {
          const receipt =
            kind === "consumed"
              ? { runId: first.runId, state: "consumed", consumedByEventId: "saved" }
              : {
                  runId: kind === "unrelated receipt" ? "foreign" : first.runId,
                  state: "pending",
                  cancelled: true,
                };
          socket.emitMessage(
            gatewaySuccessFrame(request.id, {
              sessionId: "s",
              pendingInputs: {
                items: partial ? [earlier, newer] : [earlier],
                total: 22,
                queuedCount: partial ? 2 : other ? 1 : 0,
                nextBefore: 10,
              },
              inputReceipts: [
                ...(partial ? [] : [receipt]),
                ...(other || partial
                  ? [{ runId: later.runId, state: "pending", queued: true }]
                  : []),
              ],
            }),
          );
          await vi.advanceTimersByTimeAsync(0);
          expect(view.request).toBeUndefined();
          await read;
        };
      };
      if (!superseded && !partial) {
        const finish = await select();
        await finish();
        expect(view.queuedInputs.map((row) => row.id)).toEqual(other ? ["later"] : []);
      }
      if (kind === "superseding read") {
        const count = history().length;
        loading = loadChatHistory(state, { deferBranches: true, supersedeInFlight: true });
        expect(history()).toHaveLength(count);
        reply(history()[2].id, []);
        await vi.advanceTimersByTimeAsync(0);
        expect(history()).toHaveLength(count + 1);
        const next = history().at(-1)!;
        expect(next.params.inputRunIds).toBeUndefined();
        await vi.advanceTimersByTimeAsync(31_000);
        reply(next.id, []);
      }
      await vi.advanceTimersByTimeAsync(29_000);
      await vi.dynamicImportSettled();
      await loading;
      const lookup = reads().filter((frame) => frame.method === own);
      const match = kind !== "consumed" && kind !== "unrelated receipt";
      expect(lookup).toHaveLength(match ? 1 : 0);
      let finish = superseded ? await select() : undefined;
      const retrying = partial ? loadChatHistory(state, { deferBranches: true }) : undefined;
      const delayed = history().at(-1)!;
      if (superseded) {
        const retry = loadChatHistory(state, { deferBranches: true });
        const read = history().at(-1)!;
        expect(read.params.pendingBefore).toBeUndefined();
        socket.emitMessage(
          gatewaySuccessFrame(read.id, {
            sessionInfo: info,
            messages: [],
            pendingInputs: {
              items: [first, later, newer],
              total: 23,
              queuedCount: 3,
              nextBefore: 20,
            },
          }),
        );
        await retry;
        expect(view.queuedInputs.map((row) => row.id)).toEqual(["first", "later", "newer"]);
      }
      if (match) {
        socket.emitMessage(
          gatewaySuccessFrame(lookup[0].id, {
            sessionId: "s",
            pendingInputs: {
              items: [{ ...first, state: "cancelled", queued: undefined, endCause: "revoked" }],
              total: 1,
              queuedCount: 0,
            },
          }),
        );
        await vi.advanceTimersByTimeAsync(0);
        expect(view.page.items.find((row) => row.id === first.id)?.endCause).toBe("revoked");
      }
      if (retrying) {
        finish = await select();
        expect(delayed.params.inputRunIds).toEqual([first.runId, later.runId]);
        socket.emitMessage(
          gatewaySuccessFrame(delayed.id, {
            sessionInfo: info,
            messages: [],
            pendingInputs: {
              items: kind === "partial pair" ? [first, later] : [first],
              total: 22,
              queuedCount: 2,
              nextBefore: 21,
            },
            inputReceipts: [first, later].map(({ runId }) => ({
              runId,
              state: "pending",
              queued: true,
            })),
          }),
        );
        await retrying;
        expect(view.request?.kind).toBe("navigation");
        expect(view.queuedInputs.map((row) => row.id)).toEqual(["later"]);
        expect(view.page.items.find((row) => row.id === first.id)?.endCause).toBe("revoked");
      }
      await finish?.();
      expect(getChatPendingInputs(state)).toBe(view);
      expect(view.before).toBe(21);
      expect(view.page.nextBefore).toBe(10);
      expect(view.page.items).toContainEqual(earlier);
      expect(
        view.page.items.filter((row) => row.endCause === "revoked").map((row) => row.id),
      ).toEqual(match ? ["first"] : []);
      const expected = superseded || partial ? ["later", "newer"] : other ? ["later"] : [];
      expect(view.queuedInputs.map((row) => row.id)).toEqual(expected);
      expect(view.queuedCount).toBe(expected.length);
      expect(view.queueBefore).toBe(superseded ? 20 : 21);
      expect(view.ownCancellationRuns).toBeUndefined();
    },
  );

  it.each([
    "Retry",
    "Latest",
    "consumed",
    "early Latest",
    "early consumed",
    "early last",
    "early last empty",
    "early last consumed",
  ] as const)(
    "keeps a confirmed invitee revocation when a complete page omitted the chip (%s)",
    async (kind) => {
      const { client, socket, reads, reply } = await connectHistoryClient({ holdOwn: true });
      const own = "chat.pendingInputs.own";
      const state = makeChatHost({
        client,
        sessionKey: "main",
        currentSessionId: "s",
        hello: gatewayHelloForMethods(["chat.history", own], ["operator.read"]),
      });
      const history = () => reads().filter((frame) => frame.method === "chat.history");
      const { first, later } = queuedPair();
      const last = kind.startsWith("early last");
      const remaining = last
        ? {
            ...later,
            id: "older",
            runId: "older",
            state: "cancelled",
            endCause: "user-stop",
            queued: undefined,
          }
        : later;
      const count = last ? 0 : 1;
      const empty = kind === "early last empty";
      const selected = empty ? [] : [remaining];
      const sessionInfo = {
        key: "main",
        sessionId: "s",
        sharingRole: "member",
        invitedAccess: "send",
      };
      const reload = () => loadChatHistory(state, { deferBranches: true });
      const opening = reload();
      socket.emitMessage(
        gatewaySuccessFrame(history()[0].id, {
          sessionInfo,
          messages: [],
          pendingInputs: { items: [first, remaining], total: 2, queuedCount: 1 + count },
        }),
      );
      await opening;
      const view = getChatPendingInputs(state)!;
      const attempt = reload();
      await vi.advanceTimersByTimeAsync(31_000);
      reply(history()[1].id, []);
      const early = kind.startsWith("early");
      const consumed = kind.endsWith("consumed");
      const expire = async () => {
        await vi.advanceTimersByTimeAsync(29_000);
        await attempt;
        await vi.dynamicImportSettled();
      };
      if (!early) {
        await expire();
      }
      expect(reads().filter((frame) => frame.method === own)).toHaveLength(early ? 0 : 1);
      const fresh =
        early || kind === "Latest"
          ? requestPendingInputPage(state, undefined, "refresh")
          : reload();
      await vi.dynamicImportSettled();
      const request = history().at(-1)!;
      expect(request.params.inputRunIds).toEqual(last ? [first.runId] : [first.runId, later.runId]);
      socket.emitMessage(
        gatewaySuccessFrame(request.id, {
          sessionId: "s",
          sessionInfo,
          messages: [],
          pendingInputs: { items: selected, total: selected.length, queuedCount: count },
          inputReceipts: [
            ...(last ? [] : [{ runId: later.runId, state: "pending", queued: true }]),
            ...(consumed
              ? [{ runId: first.runId, state: "consumed", consumedByEventId: "saved" }]
              : []),
          ],
        }),
      );
      await fresh;
      expect(view.page.items).toEqual(selected);
      expect(view.queuedInputs.map((row) => row.id)).toEqual(last ? [] : [later.id]);
      if (early) {
        await expire();
      }
      const lookup = reads().filter((frame) => frame.method === own);
      if (last && consumed) {
        expect(lookup).toHaveLength(0);
        expect(view.page.items).toEqual([remaining]);
        expect(view.ownCancellationRuns).toBeUndefined();
        return;
      }
      expect(lookup).toHaveLength(1);
      const { queued: _queued, ...original } = first;
      const cancelled = { ...original, state: "cancelled", endCause: "revoked" };
      const other = {
        ...cancelled,
        id: "second-tab",
        runId: "other-run",
        message: { role: "user", content: "Other draft" },
      };
      const items = empty ? [cancelled, other] : [cancelled];
      socket.emitMessage(
        gatewaySuccessFrame(lookup[0].id, {
          sessionId: "s",
          pendingInputs: { items, total: items.length, queuedCount: 0 },
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      if (empty) {
        expect(getChatPendingInputs(state)).toMatchObject({
          ownOnly: true,
          page: { items, total: 2 },
          queuedCount: 0,
        });
        expect(getChatPendingInputs(state)?.page.items).toStrictEqual(items);
      } else {
        expect(getChatPendingInputs(state)).toBe(view);
        expect(view.page.items).toEqual(consumed ? [remaining] : [remaining, cancelled]);
      }
      expect(view.queuedInputs.map((row) => row.id)).toEqual(last ? [] : [later.id]);
      expect(view.queuedCount).toBe(count);
      expect(view.ownCancellationRuns).toBeUndefined();
      expect(reads().filter((frame) => frame.method === own)).toHaveLength(1);
      expect(
        reads().some((frame) => frame.method === "chat.send" || frame.method === "chat.abort"),
      ).toBe(false);
    },
  );

  it.each([
    "idle",
    "retained",
    "retained first",
    "viewer",
    "no match",
    "other cause",
    "other run",
    "other input",
    "other session",
    "no session",
    "new queue",
    "newer page",
    "pending navigation",
    "pending off page",
    "receipt first",
    "receipt consumed",
    "omitted page",
    "omitted first",
    "manual receipt before own",
    "manual receipt after own",
    "manual receipt late refresh",
    "manual receipt populated refresh",
    "latest omitted",
    "latest supplied",
    "latest stale",
    "latest consumed",
    "latest during lookup",
    "latest during stale",
    "latest during newer page",
    "refresh before own",
    "refresh after own",
    "page consumed before own",
    "page consumed after own",
    "active navigation",
    "off page",
    "reconnected",
    "hidden",
  ] as const)("settles a queued invitee input only from its own revocation (%s)", async (kind) => {
    const { client, socket, reads, reply } = await connectHistoryClient({ holdOwn: true });
    const own = "chat.pendingInputs.own";
    const retained = kind.startsWith("retained");
    const state = makeChatHost({
      client,
      sessionKey: "main",
      currentSessionId: "s",
      chatRunId: retained ? "run" : null,
      hello: gatewayHelloForMethods(["chat.history", own], ["operator.read"]),
    });
    const history = () => reads().filter((frame) => frame.method === "chat.history");
    const { first, later } = queuedPair();
    const populated = kind === "manual receipt populated refresh";
    const lateRefresh = kind === "manual receipt late refresh" || populated;
    const latest = kind.startsWith("latest ");
    const manualReceipt = kind.startsWith("manual receipt ");
    const refresh = manualReceipt || kind.startsWith("refresh ");
    const consumedPage = kind.startsWith("page consumed ");
    const stopped = {
      ...later,
      id: "stopped",
      runId: "stopped",
      queued: undefined,
      state: "cancelled" as const,
      endCause: "user-stop" as const,
    };
    const page = {
      items: refresh || latest ? [first, later, stopped] : [first, later],
      total: 22,
      queuedCount: 2,
      nextBefore: 21,
    };
    const info = {
      key: "main",
      sessionId: "s",
      sharingRole: kind === "viewer" ? "viewer" : "member",
      invitedAccess: kind === "viewer" ? "read" : "send",
    };
    const opening = loadChatHistory(state, { deferBranches: true });
    socket.emitMessage(
      gatewaySuccessFrame(history()[0].id, {
        sessionInfo: info,
        messages: [],
        pendingInputs: page,
        ...(retained ? { inFlightRun: { runId: "run", startedAt: 1, events: [] } } : {}),
      }),
    );
    await opening;
    const view = getChatPendingInputs(state)!;
    const newer = { ...later, id: "new", runId: "new" };
    const receiptFirst = kind === "receipt first" || kind === "receipt consumed";
    const deliverPage = async (read: Promise<void>, items: (typeof first)[]) => {
      await vi.dynamicImportSettled();
      const request = history().at(-1)!;
      expect(request.params.pendingBefore).toBe(refresh ? undefined : 21);
      expect(request.params.inputRunIds).toEqual([first.runId, later.runId]);
      socket.emitMessage(
        gatewaySuccessFrame(request.id, {
          sessionId: "s",
          pendingInputs:
            refresh || kind === "omitted page" || kind === "omitted first"
              ? undefined
              : {
                  items,
                  total: 22,
                  queuedCount: receiptFirst || consumedPage ? 1 : kind === "newer page" ? 3 : 2,
                },
          inputReceipts: [first, later].map(({ runId }) =>
            consumedPage && runId === first.runId
              ? { runId, state: "consumed", consumedByEventId: "saved" }
              : receiptFirst && runId === first.runId
                ? { runId, state: "pending", cancelled: true }
                : { runId, state: "pending", queued: true },
          ),
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(history().at(-1)?.id).toBe(request.id);
      await read;
    };
    if (kind === "off page") {
      await deliverPage(loadChatPendingInputs(state, 21), []);
    } else if (lateRefresh) {
      const earlier = loadChatPendingInputs(state, 21);
      await vi.dynamicImportSettled();
      const request = history().at(-1)!;
      expect(request.params.pendingBefore).toBe(21);
      socket.emitMessage(
        gatewaySuccessFrame(request.id, {
          sessionId: "s",
          pendingInputs: {
            ...page,
            items: populated ? [later, stopped] : page.items,
            nextBefore: 12,
          },
        }),
      );
      await earlier;
      expect(view.before).toBe(21);
    }
    const loading = loadChatHistory(state, { deferBranches: true });
    await vi.advanceTimersByTimeAsync(31_000);
    const [initial, retry] = history().slice(-2);
    expect(retry.params.inputRunIds).toEqual(["first", "later"]);
    reply(initial.id, []);
    let navigating = kind === "active navigation" ? loadChatPendingInputs(state, 21) : undefined;
    await vi.advanceTimersByTimeAsync(29_000);
    await vi.dynamicImportSettled();
    await loading;
    expect(getChatHistoryLoadState(state)).toMatchObject({ phase: "failed", retryable: true });
    const requests = reads().filter((frame) => frame.method === own);
    expect(requests).toHaveLength(1);
    if (kind === "pending navigation" || kind === "pending off page" || kind === "omitted page") {
      navigating = loadChatPendingInputs(state, 21);
      await vi.dynamicImportSettled();
    }
    const manualRead = manualReceipt ? loadChatHistory(state, { deferBranches: true }) : undefined;
    const retryRequest = history().at(-1)!;
    const deliverManual = async () => {
      expect(retryRequest.params.inputRunIds).toEqual([first.runId, later.runId]);
      socket.emitMessage(
        gatewaySuccessFrame(retryRequest.id, {
          sessionInfo: info,
          messages: [],
          inputReceipts: [
            { runId: first.runId, state: "pending", cancelled: true },
            { runId: later.runId, state: "pending", queued: true },
          ],
        }),
      );
      await manualRead;
      await vi.dynamicImportSettled();
      expect(view.request?.kind).toBe("refresh");
      expect(view.queuedInputs.map((row) => row.id)).toEqual(["later"]);
    };
    if (manualRead && !lateRefresh) {
      await deliverManual();
    } else if (!lateRefresh && (refresh || consumedPage)) {
      navigating = refresh
        ? requestPendingInputPage(state, undefined, "refresh")
        : loadChatPendingInputs(state, 21);
      await vi.dynamicImportSettled();
      if (kind === "page consumed before own") {
        applyChatPendingInputs(
          state,
          { ...page, items: [later], queuedCount: 1 },
          {
            queriedRunIds: [first.runId, later.runId],
            receipts: [
              { runId: first.runId, state: "pending", cancelled: true },
              { runId: later.runId, state: "pending", queued: true },
            ],
          },
        );
        expect(view.queuedInputs.map((row) => row.id)).toEqual(["later"]);
      }
      if (kind.endsWith("before own")) {
        await deliverPage(navigating, [later]);
        navigating = undefined;
      }
    }
    const finishRefresh = async () => {
      const current = history().at(-1)!;
      expect(current.params.limit).toBe(20);
      expect(current.params.pendingBefore).toBe(lateRefresh ? 21 : undefined);
      const earlier = { ...stopped, id: "earlier", runId: "earlier" };
      socket.emitMessage(
        gatewaySuccessFrame(current.id, {
          sessionId: "s",
          ...(populated
            ? {
                pendingInputs: {
                  items: [earlier, later, stopped],
                  total: 22,
                  queuedCount: 1,
                  nextBefore: 12,
                },
                inputReceipts: [{ runId: later.runId, state: "pending", queued: true }],
              }
            : {}),
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(view.request).toBeUndefined();
      if (populated) {
        expect(view.page.items).toContainEqual(earlier);
      }
    };
    if (kind === "manual receipt before own") {
      await finishRefresh();
    }
    if (kind === "newer page") {
      await deliverPage(loadChatPendingInputs(state, 21), [first, newer]);
    }
    if (kind === "omitted first") {
      await deliverPage(loadChatPendingInputs(state, 21), []);
      expect(view.queuedInputs.map((row) => row.id)).toEqual(["first", "later"]);
    }
    if (receiptFirst) {
      const manual =
        kind === "receipt consumed" ? loadChatHistory(state, { deferBranches: true }) : undefined;
      const read = history().at(-1)!;
      await deliverPage(loadChatPendingInputs(state, 21), [later]);
      expect(view.queuedInputs.map((row) => row.id)).toEqual(["later"]);
      expect(view.page.items.map((row) => row.id)).toEqual(["later"]);
      if (manual) {
        expect(read.params.inputRunIds).toEqual([first.runId, later.runId]);
        socket.emitMessage(
          gatewaySuccessFrame(read.id, {
            sessionInfo: info,
            messages: [],
            inputReceipts: [{ runId: first.runId, state: "consumed", consumedByEventId: "saved" }],
          }),
        );
        await manual;
        await vi.dynamicImportSettled();
      }
    }
    if (kind === "new queue") {
      applyChatPendingInputs(
        state,
        { ...page, items: [later, newer] },
        {
          queriedRunIds: [first.runId],
          receipts: [{ runId: first.runId, state: "consumed", consumedByEventId: "saved" }],
        },
      );
      expect(view.queuedInputs.map((row) => row.id)).toEqual(["later", "new"]);
    }
    if (kind === "hidden") {
      retireChatHistoryRead(state, true);
    }
    if (kind === "reconnected") {
      state.connectionEpoch++;
    }
    const deliverRetained = async () => {
      socket.emitMessage(
        gatewaySuccessFrame(retry.id, {
          sessionInfo: { ...info, status: "done", lastRunId: "run" },
          messages: [
            {
              role: "assistant",
              content: "Saved",
              stopReason: "stop",
              __openclaw: { id: "saved", seq: 1, runId: "run" },
            },
          ],
          pendingInputs: page,
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      await vi.dynamicImportSettled();
      expect(state.chatMessages).toMatchObject([{ content: "Saved" }]);
    };
    if (kind === "retained first") {
      await deliverRetained();
    }
    const consuming = kind === "latest consumed";
    const during = kind.startsWith("latest during");
    const superseded = kind === "latest during newer page";
    const pendingRetry =
      consuming || during ? loadChatHistory(state, { deferBranches: true }) : undefined;
    const replacement = { ...stopped, id: "replacement", runId: "replacement" };
    if (superseded) {
      applyChatPendingInputs(state, { ...page, items: [first, later, stopped, replacement] });
    }
    const cancelled = {
      ...first,
      queued: undefined,
      state: "cancelled",
      endCause: kind === "other cause" ? "user-stop" : "revoked",
      id: kind === "other input" ? "different" : first.id,
      runId: kind === "other run" ? "different" : first.runId,
    };
    const revoked =
      kind === "no match" ? [] : [cancelled, { ...cancelled, id: newer.id, runId: newer.runId }];
    socket.emitMessage(
      gatewaySuccessFrame(requests[0].id, {
        sessionId: kind === "no session" ? undefined : kind === "other session" ? "other" : "s",
        pendingInputs: { items: revoked, total: revoked.length, queuedCount: 0 },
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
    if (latest) {
      expect(view.ownCancellationRuns).toBeUndefined();
      expect(view.page.items.find((row) => row.id === first.id)?.endCause).toBe("revoked");
      const refreshRead = pendingRetry ?? loadChatHistory(state, { deferBranches: true });
      const current = history().at(-1)!;
      expect(current.params.inputRunIds).toEqual(
        pendingRetry ? [first.runId, later.runId] : [later.runId],
      );
      const extra = { ...stopped, id: "extra", runId: "extra" };
      socket.emitMessage(
        gatewaySuccessFrame(current.id, {
          sessionId: "s",
          sessionInfo: info,
          messages: [],
          pendingInputs: during
            ? {
                ...page,
                items:
                  kind === "latest during stale"
                    ? [first, later, stopped, extra, newer]
                    : [later, stopped, extra, newer],
                queuedCount: kind === "latest during stale" ? 3 : 2,
              }
            : kind === "latest supplied"
              ? { ...page, items: [later, stopped, extra], queuedCount: 1 }
              : kind === "latest stale"
                ? page
                : undefined,
          inputReceipts: [
            { runId: later.runId, state: "pending", queued: true },
            ...(consuming
              ? [{ runId: first.runId, state: "consumed", consumedByEventId: "accepted" }]
              : during
                ? [
                    {
                      runId: first.runId,
                      state: "pending",
                      ...(kind === "latest during stale" ? { queued: true } : { cancelled: true }),
                    },
                  ]
                : []),
          ],
        }),
      );
      await refreshRead;
      await vi.dynamicImportSettled();
      expect(getChatHistoryLoadState(state).phase).toBe("committed");
      expect(view.page.items).toContainEqual(stopped);
      if (superseded) {
        expect(view.page.items).toContainEqual(replacement);
        expect(view.page.items).not.toContainEqual(extra);
      } else if (kind === "latest supplied" || during) {
        expect(view.page.items).toContainEqual(extra);
      }
    }
    if (lateRefresh) {
      expect(view.ownCancellationRuns).toBeUndefined();
      expect(view.page.items.find((row) => row.id === first.id)?.endCause).toBe("revoked");
      await deliverManual();
    }
    if (kind === "manual receipt after own" || lateRefresh) {
      expect(view.page.items.find((row) => row.id === first.id)?.endCause).toBe("revoked");
      await finishRefresh();
    }
    if (navigating) {
      expect(view.request?.kind).toBe(refresh ? "refresh" : "navigation");
      expect(view.page.items.find((row) => row.id === first.id)?.endCause).toBe("revoked");
      await deliverPage(
        navigating,
        consumedPage || kind === "pending off page" ? [later] : [first, later],
      );
    }
    if (kind === "retained") {
      await deliverRetained();
    }
    expect(getChatPendingInputs(state)).toBe(view);
    expect(state.currentSessionId).toBe("s");
    expect(view.ownOnly).toBeUndefined();
    expect(view.ownCancellationRuns).toBeUndefined();
    const selected =
      lateRefresh ||
      (!refresh &&
        (consumedPage ||
          receiptFirst ||
          kind === "off page" ||
          kind === "omitted first" ||
          kind === "newer page" ||
          Boolean(navigating)));
    const matched =
      !consumedPage &&
      ((latest && !consuming) ||
        refresh ||
        (selected && kind !== "receipt consumed") ||
        kind === "idle" ||
        retained ||
        kind === "viewer");
    if (refresh) {
      expect(view.page.items).toContainEqual(stopped);
    }
    expect(view.before).toBe(selected ? 21 : undefined);
    const expected =
      kind === "new queue" || kind === "newer page" || (during && !superseded)
        ? ["later", "new"]
        : latest || matched || receiptFirst || consumedPage
          ? ["later"]
          : ["first", "later"];
    expect(view.queuedInputs.map((row) => row.id)).toEqual(expected);
    expect(view.queuedCount).toBe(expected.length);
    expect(
      view.page.items.filter((row) => row.endCause === "revoked").map((row) => row.id),
    ).toEqual(matched ? ["first"] : []);
    expect(view.page.total).toBe(22);
    expect(view.queueBefore).toBe(21);
    expect(view.page.nextBefore).toBe(lateRefresh ? 12 : selected ? undefined : 21);
    expect(reads().filter((frame) => frame.method === own)).toHaveLength(1);
    expect(
      reads().some((frame) => frame.method === "chat.send" || frame.method === "chat.abort"),
    ).toBe(false);
  });

  it.each([
    "disconnect",
    "history",
    "history without page",
    "reset own first",
    "reset answer first",
    "reset during",
    "reset with queue",
    "reset selected",
    "reset active",
    "reset failed",
    "answer first",
    "answer first then queue",
    "answer first then hide",
    "denial",
    "new queue",
    "live",
    "live newer page",
    "live active page",
  ] as const)(
    "reads an invited member's missing inputs before the retained socket closes (%s)",
    async (kind) => {
      const { client, socket, reads, reply } = await connectHistoryClient({ holdOwn: true });
      const own = "chat.pendingInputs.own";
      const state = makeChatHost({
        client,
        hello: gatewayHelloForMethods(["chat.history", own], ["operator.read"]),
        sessionKey: "main",
        currentSessionId: "s",
        chatRunId: "run",
      });
      const reset = kind.startsWith("reset ");
      const duringReset = kind === "reset during" || kind === "reset with queue";
      const info = { key: "main", sessionId: "s", sharingRole: "member", invitedAccess: "send" };
      const history = () => reads().filter((frame) => frame.method === "chat.history");
      const lookups = () => reads().filter((frame) => frame.method === own);
      const opening = loadChatHistory(state, { deferBranches: true });
      socket.emitMessage(
        gatewaySuccessFrame(history()[0].id, {
          sessionInfo: { ...info, status: "running", hasActiveRun: true },
          ...(reset ? { deltaCursor: "rejected" } : {}),
          messages: [],
          inFlightRun: { runId: "run", startedAt: 1, events: [] },
          pendingInputs: { items: [], total: 0, queuedCount: 0 },
        }),
      );
      await opening;
      expect(state.chatRunId).toBe("run");
      const loading = loadChatHistory(state, { deferBranches: true });
      await vi.advanceTimersByTimeAsync(31_000);
      reply(history()[1].id, []);
      expect(lookups()).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(29_000);
      await vi.dynamicImportSettled();
      await loading;
      expect(getChatHistoryLoadState(state).phase).toBe("failed");
      expect(client.connected).toBe(true);
      expect(lookups()).toHaveLength(1);
      const { first, later } = queuedPair();
      const page = { items: [later], total: 1, queuedCount: 1 };
      const revoked = { ...first, state: "cancelled", queued: undefined, endCause: "revoked" };
      const delayed = kind.startsWith("answer first") || kind === "reset answer first";
      const deliverOwn = async () => {
        socket.emitMessage(
          gatewaySuccessFrame(lookups()[0].id, {
            sessionId: "s",
            pendingInputs: { items: [revoked], total: 1 },
          }),
        );
        await vi.advanceTimersByTimeAsync(0);
      };
      if (!delayed && !duringReset) {
        await deliverOwn();
        expect(client.connected).toBe(true);
        expect(getChatPendingInputs(state)?.page.items).toMatchObject([
          { id: "first", state: "cancelled", endCause: "revoked" },
        ]);
      }
      const omitted =
        kind === "history without page" ||
        delayed ||
        kind === "reset during" ||
        kind === "reset own first";
      const recovered = kind === "history" || omitted || reset;
      const live = kind.startsWith("live");
      if (kind === "new queue") {
        applyChatPendingInputs(state, page);
      } else if (kind === "live newer page") {
        applyChatPendingInputs(state, {
          ...page,
          items: [{ ...later, id: "newer", runId: "newer" }],
        });
      }
      const earlier = kind === "reset selected" || kind === "reset failed";
      const paging =
        kind === "live active page" || kind === "reset active" || earlier
          ? loadChatPendingInputs(state, 21)
          : undefined;
      const finishPage = async () => {
        const id = lookups()[1].id;
        socket.emitMessage(
          kind === "reset failed"
            ? {
                type: "res",
                id,
                ok: false,
                error: { code: "INVALID_REQUEST", message: "Earlier unavailable" },
              }
            : gatewaySuccessFrame(id, {
                sessionId: "s",
                pendingInputs: { items: [{ ...revoked, id: "earlier" }], total: 21 },
              }),
        );
        await paging;
      };
      if (paging) {
        await vi.dynamicImportSettled();
        expect(lookups()).toHaveLength(2);
        expect(lookups()[1].params.before).toBe(21);
        if (earlier) {
          await finishPage();
        }
      }
      if (live) {
        handleChatGatewayEvent(state, {
          sessionKey: "main",
          runId: "run",
          seq: 1,
          state: "final",
          message: { role: "assistant", content: "Live answer" },
        });
      }
      if (reset) {
        expect(history()[2].params.cursor).toBe("rejected");
        socket.emitMessage(gatewaySuccessFrame(history()[2].id, { kind: "reset" }));
        await vi.advanceTimersByTimeAsync(0);
        await vi.dynamicImportSettled();
        expect(history()).toHaveLength(4);
        expect(history()[3].params.cursor).toBeUndefined();
        if (duringReset) {
          await deliverOwn();
          expect(getChatPendingInputs(state)?.page.items).toMatchObject([
            { id: "first", endCause: "revoked" },
          ]);
        }
      }
      const id = history().at(-1)!.id;
      if (kind === "disconnect") {
        await vi.advanceTimersByTimeAsync(31_000);
        expect(socket.lastClose?.reason).toBe("gateway first reply timeout");
      } else {
        socket.emitMessage(
          recovered || live
            ? gatewaySuccessFrame(id, {
                sessionInfo: { ...info, status: "done", lastRunId: "run" },
                messages: [
                  {
                    role: "assistant",
                    content: "Finished",
                    stopReason: "stop",
                    __openclaw: { id: "saved", seq: 1, runId: "run" },
                  },
                ],
                ...(omitted ? {} : { pendingInputs: page }),
              })
            : {
                type: "res",
                id,
                ok: false,
                error: { code: "FORBIDDEN", message: "History denied" },
              },
        );
        await vi.advanceTimersByTimeAsync(0);
        await vi.dynamicImportSettled();
      }
      if (paging && !earlier) {
        await finishPage();
      }
      if (live) {
        await vi.advanceTimersByTimeAsync(5_000);
        expect(state.chatMessages).toMatchObject([{ content: "Live answer" }]);
      }
      if (delayed) {
        expect(state.chatMessages).toMatchObject([{ content: "Finished" }]);
        expect(getChatHistoryLoadState(state).phase).toBe("committed");
        if (kind === "answer first then queue") {
          applyChatPendingInputs(state, page);
        } else if (kind === "answer first then hide") {
          retireChatHistoryRead(state, true);
        }
        await deliverOwn();
      }
      const view = getChatPendingInputs(state);
      if (kind === "answer first then hide") {
        expect(view?.page.items).toEqual([]);
      } else if (kind === "reset failed") {
        expect(view?.error).toBe("Earlier unavailable");
        expect(view?.page.items.map((item) => item.id)).toEqual(["first"]);
      } else if (paging) {
        expect(view?.before).toBe(21);
        expect(view?.page.items.map((item) => item.id)).toEqual(["earlier"]);
      } else if (kind === "live newer page") {
        expect(view?.queuedInputs.map((item) => item.id)).toEqual(["newer"]);
      } else if (
        kind === "history" ||
        kind === "new queue" ||
        kind === "live" ||
        kind === "answer first then queue" ||
        kind === "reset with queue"
      ) {
        expect(view?.queuedInputs.map((item) => item.id)).toEqual(["later"]);
        expect(view?.ownOnly).toBeUndefined();
      } else {
        expect(view?.page.items).toMatchObject([
          { id: "first", state: "cancelled", endCause: "revoked" },
        ]);
      }
      if (recovered) {
        expect(state.chatMessages).toMatchObject([{ content: "Finished" }]);
      }
      expect(getChatHistoryLoadState(state).phase).toBe(
        live ? "idle" : recovered ? "committed" : "failed",
      );
      expect(lookups()).toHaveLength(paging ? 2 : 1);
      expect(history()).toHaveLength(reset ? 4 : 3);
      expect(reads().some(({ method }) => method === "chat.send")).toBe(false);
    },
  );

  it("does not apply a cached queue over own recovery in a second cursor reader", async () => {
    const { a, b, socket, history, reads } = await sharedHistoryPanes({ holdOwn: true });
    const sessionInfo = { key: "main", sessionId: "s", status: "done" };
    const empty = { items: [], total: 0, queuedCount: 0 };
    const stateRevision = { pendingInputs: "empty" };
    const opening = [a, b].map((pane) => loadChatHistory(pane, { deferBranches: true }));
    expect(history()).toHaveLength(1);
    socket.emitMessage(
      gatewaySuccessFrame(history()[0].id, {
        sessionInfo,
        messages: [],
        deltaCursor: "first",
        pendingInputs: empty,
        stateRevision,
      }),
    );
    await Promise.all(opening);
    const { first } = queuedPair();
    const revoked = {
      id: first.id,
      runId: first.runId,
      acceptedAt: first.acceptedAt,
      message: first.message,
      state: "cancelled",
      endCause: "revoked",
    };
    const restore = loadOwnCancelledInputs(b);
    await vi.dynamicImportSettled();
    const own = reads().at(-1)!;
    expect(own.method).toBe("chat.pendingInputs.own");
    socket.emitMessage(
      gatewaySuccessFrame(own.id, {
        sessionId: "s",
        pendingInputs: { items: [revoked], total: 1 },
      }),
    );
    await restore;
    expect(getChatPendingInputs(b)?.ownOnly).toBe(true);
    const retry = [a, b].map((pane) => loadChatHistory(pane, { deferBranches: true }));
    expect(history()).toHaveLength(2);
    expect(history()[1].params).toMatchObject({ cursor: "first", knownState: stateRevision });
    socket.emitMessage(
      gatewaySuccessFrame(history()[1].id, {
        kind: "delta",
        sessionInfo,
        messages: [],
        deltaCursor: "next",
        stateRevision,
      }),
    );
    await Promise.all(retry);
    expect(getChatHistoryLoadState(b).phase).toBe("committed");
    expect(readChatHistoryState(a, "next")?.pendingInputs).toEqual(empty);
    expect(getChatPendingInputs(b)).toMatchObject({ ownOnly: true, page: { items: [revoked] } });
    expect(readChatHistoryState(b, "next")?.stateRevision.pendingInputs).toBeUndefined();
  });

  it.each([
    "missing page",
    "empty page",
    "retry without page",
    "retry with page",
    "different session",
    "retained failure",
    "retained incomplete",
    "retained live before",
    "retained live after",
    "denied with empty page",
    "denied then queued",
    "denied then paging",
    "retained disconnect",
    "last reader",
    "queue arrived",
    "hidden",
    "manual retry",
    "manual retry omitted",
    "manual retry then queue",
    "manual retry then hide",
    "manual retry then turn",
    "manual retry then terminal",
    "manual retry during lookup",
    "admin",
    "unadvertised",
  ] as const)("restores only missing own inputs after history times out (%s)", async (kind) => {
    const { client, socket, reads, reply, timing } = await connectHistoryClient({ holdOwn: true });
    const own = "chat.pendingInputs.own";
    const methods = kind === "unadvertised" ? ["chat.history"] : ["chat.history", own];
    const liveBefore = kind === "retained live before";
    const live = liveBefore || kind === "retained live after";
    const denied = kind.startsWith("denied");
    const retained = denied || kind.startsWith("retained");
    const state = makeChatHost({
      client,
      hello: gatewayHelloForMethods(methods, [
        kind === "admin" ? "operator.admin" : "operator.read",
      ]),
      sessionKey: "main",
      currentSessionId: "s",
      chatRunId: retained ? "run" : null,
    });
    if (kind !== "missing page") {
      applyChatPendingInputs(state, { items: [], total: 0, queuedCount: 0 });
    }
    const history = () => reads().filter((frame) => frame.method === "chat.history");
    const ownReads = () => reads().filter((frame) => frame.method === own);
    const other =
      kind === "last reader"
        ? makeChatHost({
            client,
            sessions: state.sessions,
            sessionKey: "main",
            currentSessionId: "s",
            chatRunId: "run",
          })
        : undefined;
    const shared = other && loadChatHistory(other, { deferBranches: true });
    const loading = loadChatHistory(state, { deferBranches: true });
    await vi.advanceTimersByTimeAsync(31_000);
    reply(history()[0].id, []);
    expect(ownReads()).toHaveLength(0);
    const finish = () =>
      handleChatGatewayEvent(state, {
        sessionKey: "main",
        runId: "run",
        state: "final",
        seq: 1,
        message: { role: "assistant", content: "Live answer" },
      });
    if (liveBefore) {
      finish();
    }
    await vi.advanceTimersByTimeAsync(29_000);
    await vi.dynamicImportSettled();
    expect(state.chatLoading).toBe(false);
    expect(getChatHistoryLoadState(state)).toMatchObject(
      liveBefore ? { phase: "idle" } : { phase: "failed", retryable: true },
    );
    await Promise.all([loading, shared]);
    expect(history()).toHaveLength(2);
    if (other) {
      retireChatHistoryRead(other, true);
      expect(timing).toHaveBeenCalledWith(
        expect.objectContaining({ id: history()[1].id, errorCode: "CLIENT_ABORTED" }),
      );
    }
    if (kind === "retained live after") {
      finish();
    }
    if (retained) {
      expect(ownReads()).toHaveLength(0);
      socket.emitMessage({ type: "event", event: "tick", payload: {} });
      await vi.advanceTimersByTimeAsync(29_000);
      expect(ownReads()).toHaveLength(0);
      if (kind === "retained disconnect") {
        await vi.advanceTimersByTimeAsync(2_000);
        expect(socket.lastClose?.reason).toBe("gateway first reply timeout");
        expect(client.connected).toBe(false);
        expect(getChatPendingInputs(state)?.page.items).toEqual([]);
        expect(getChatHistoryLoadState(state).phase).toBe("failed");
        return;
      }
      const id = history()[1].id;
      socket.emitMessage(
        live
          ? gatewaySuccessFrame(id, {
              sessionInfo: { key: "main", sessionId: "s", status: "done", lastRunId: "run" },
              messages: [],
            })
          : kind === "retained incomplete"
            ? gatewaySuccessFrame(id, {
                sessionInfo: { key: "main", sessionId: "s", status: "running", hasActiveRun: true },
                inFlightRun: { runId: "run", startedAt: 1, events: [] },
                messages: [],
              })
            : {
                type: "res",
                id,
                ok: false,
                error: denied
                  ? { code: "FORBIDDEN", message: "History denied" }
                  : { code: "UNAVAILABLE", message: "History unavailable" },
              },
      );
      await vi.advanceTimersByTimeAsync(0);
      await vi.dynamicImportSettled();
      expect(client.connected).toBe(true);
    }
    if (kind === "admin" || kind === "unadvertised") {
      expect(ownReads()).toHaveLength(0);
      return;
    }
    if (live) {
      expect(state.chatMessages.at(-1)).toMatchObject({ content: "Live answer" });
      expect(getChatHistoryLoadState(state).phase).toBe("idle");
    }
    expect(ownReads()).toHaveLength(1);
    expect(ownReads()[0].params).toMatchObject({ sessionKey: "main" });
    const { first, later } = queuedPair();
    const page = { items: [later], total: 1, queuedCount: 1 };
    const navigation = kind === "denied then paging" ? loadChatPendingInputs(state, 21) : undefined;
    if (navigation) {
      await vi.dynamicImportSettled();
      expect(history()[2].params.pendingBefore).toBe(21);
    }
    const queued = kind === "queue arrived" || kind === "denied then queued";
    if (queued) {
      applyChatPendingInputs(state, page);
    } else if (kind === "hidden") {
      retireChatHistoryRead(state);
    }
    const manual = kind.startsWith("manual retry");
    const manualRead = manual ? loadChatHistory(state, { deferBranches: true }) : undefined;
    const retryResponse = async () => {
      socket.emitMessage(
        gatewaySuccessFrame(history()[2].id, {
          sessionId: "s",
          messages: [{ role: "assistant", content: "Manual answer" }],
          ...(kind === "manual retry" ? { pendingInputs: page } : {}),
        }),
      );
      await manualRead;
      expect(state.chatMessages).toMatchObject([{ content: "Manual answer" }]);
      expect(ownReads()).toHaveLength(1);
    };
    if (manual && kind !== "manual retry during lookup") {
      await retryResponse();
      if (kind === "manual retry then queue") {
        applyChatPendingInputs(state, page);
      }
      if (kind === "manual retry then turn" || kind === "manual retry then terminal") {
        handleChatGatewayEvent(state, {
          sessionKey: "main",
          runId: "next",
          seq: 1,
          state: "delta",
          deltaText: "Newer answer",
        });
        expect(state.chatRunId).toBe("next");
        if (kind === "manual retry then terminal") {
          handleChatGatewayEvent(state, {
            sessionKey: "main",
            runId: "next",
            seq: 2,
            state: "aborted",
          });
          await vi.advanceTimersByTimeAsync(5_000);
        }
      }
      if (kind === "manual retry then hide") {
        retireChatHistoryRead(state, true);
      }
    }
    const revoked = {
      id: first.id,
      runId: first.runId,
      acceptedAt: first.acceptedAt,
      message: first.message,
      state: "cancelled",
      endCause: "revoked",
    };

    socket.emitMessage(
      gatewaySuccessFrame(ownReads()[0].id, {
        sessionId: kind === "different session" ? "replacement" : "s",
        pendingInputs: { items: [revoked], total: 1 },
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
    if (kind === "manual retry during lookup") {
      await retryResponse();
    }
    if (navigation) {
      socket.emitMessage(
        gatewaySuccessFrame(history()[2].id, { sessionId: "s", pendingInputs: page }),
      );
      await navigation;
      expect(getChatPendingInputs(state)?.before).toBe(21);
    }
    if (denied) {
      expect(getChatHistoryLoadState(state)).toMatchObject({
        message: "History denied",
        retryable: false,
      });
    }
    const view = getChatPendingInputs(state);
    if (queued || navigation || kind === "manual retry" || kind === "manual retry then queue") {
      expect(view?.page).toEqual(page);
      expect(view?.queuedInputs.map((item) => item.runId)).toEqual(["later"]);
      expect(view?.ownOnly).toBeUndefined();
    } else if (
      kind === "hidden" ||
      kind === "different session" ||
      kind === "manual retry then hide" ||
      kind === "manual retry then turn" ||
      kind === "manual retry then terminal"
    ) {
      expect(state.currentSessionId).toBe("s");
      expect(view?.ownOnly).toBeUndefined();
      expect(view?.page.items).toEqual([]);
    } else {
      expect(view).toMatchObject({ ownOnly: true, page: { items: [revoked] }, queuedCount: 0 });
      expect(view?.page.items[0]?.queued).toBeUndefined();
      expect(view?.queuedInputs).toEqual([]);
    }
    expect(getChatHistoryLoadState(state).phase).toBe(
      live ? "idle" : manual ? "committed" : "failed",
    );
    if (kind === "retry without page" || kind === "retry with page") {
      const retry = loadChatHistory(state, { deferBranches: true });
      expect(history()).toHaveLength(3);
      socket.emitMessage(
        gatewaySuccessFrame(history()[2].id, {
          sessionId: "s",
          messages: [{ role: "assistant", content: "Recovered" }],
          ...(kind === "retry with page" ? { pendingInputs: page } : {}),
        }),
      );
      await retry;
      expect(getChatHistoryLoadState(state).phase).toBe("committed");
      expect(state.chatMessages).toMatchObject([{ content: "Recovered" }]);
      if (kind === "retry without page") {
        expect(getChatPendingInputs(state)).toMatchObject({
          ownOnly: true,
          page: { items: [revoked] },
        });
      } else {
        expect(getChatPendingInputs(state)?.queuedInputs.map((item) => item.id)).toEqual(["later"]);
        expect(getChatPendingInputs(state)?.ownOnly).toBeUndefined();
      }
      expect(ownReads()).toHaveLength(1);
    }
    expect(reads().some(({ method }) => method === "chat.send")).toBe(false);
  });

  it.each([
    "held",
    "exhausted",
    "settled",
    "no run",
    "denied",
    "late denial",
    "late request denial",
    "early request denial",
    "startup",
    "unadvertised",
    "hidden",
  ] as const)("keeps authorized inputs until history denies access (%s)", async (kind) => {
    const { client, socket, reads, reply } = await connectHistoryClient();
    const own = "chat.pendingInputs.own";
    const startup = kind === "startup";
    const method = startup ? "chat.startup" : "chat.history";
    const state = makeChatHost({
      client,
      connected: true,
      hello: gatewayHelloForMethods(kind === "unadvertised" ? [method] : [method, own], [
        "operator.read",
      ]),
      sessionKey: "main",
      currentSessionId: "s",
      chatRunId: kind === "no run" ? null : "run",
    });
    const { first, later } = queuedPair();
    applyChatPendingInputs(state, { items: [first], total: 1, queuedCount: 1 });
    const view = getChatPendingInputs(state);
    const history = () => reads().filter((frame) => frame.method === method);
    const ownReads = () => reads().filter((frame) => frame.method === own);
    const loading = loadChatHistory(state, { deferBranches: true, startup });
    const deny = () =>
      socket.emitMessage({
        type: "res",
        id: history().at(-1)!.id,
        ok: false,
        error: missingScopeErrorShape({
          missingScope: "operator.read",
          requiredScopes: ["operator.read"],
        }),
      });
    if (kind === "denied" || startup || kind === "unadvertised") {
      deny();
    } else {
      await vi.advanceTimersByTimeAsync(31_000);
      reply(history()[0].id, []);
      if (kind === "early request denial") {
        socket.emitMessage({
          type: "res",
          id: history()[1].id,
          ok: false,
          error: { code: "FORBIDDEN", message: "History denied" },
        });
      }
      if (kind === "settled") {
        handleChatGatewayEvent(state, {
          sessionKey: "main",
          runId: "run",
          state: "final",
          seq: 1,
          message: { role: "assistant", content: "Live" },
        });
      }
      await vi.advanceTimersByTimeAsync(29_000);
      await vi.dynamicImportSettled();
      await loading;
      expect(getChatPendingInputs(state)).toBe(view);
      expect(view?.queuedInputs.map((input) => input.runId)).toEqual(["first"]);
      expect(ownReads()).toHaveLength(0);
      expect(getChatHistoryLoadState(state).phase).toBe(kind === "settled" ? "idle" : "failed");
      if (kind === "early request denial") {
        expect(getChatHistoryLoadState(state)).toMatchObject({
          message: "History denied",
          retryable: false,
        });
      } else if (kind === "hidden") {
        retireChatHistoryRead(state);
        deny();
      } else if (kind === "late denial") {
        deny();
      } else if (kind === "late request denial") {
        socket.emitMessage({
          type: "res",
          id: history()[1].id,
          ok: false,
          error: { code: "FORBIDDEN", message: "History denied" },
        });
      } else if (kind === "held") {
        socket.emitMessage(
          gatewaySuccessFrame(history()[1].id, {
            sessionInfo: { key: "main", sessionId: "s", status: "done", lastRunId: "run" },
            messages: [
              {
                role: "assistant",
                content: "Saved",
                stopReason: "stop",
                __openclaw: { id: "saved", seq: 1, runId: "run" },
              },
            ],
            pendingInputs: { items: [first, later], total: 2, queuedCount: 2 },
          }),
        );
      } else {
        socket.emitMessage({ type: "event", event: "tick", payload: {} });
        await vi.advanceTimersByTimeAsync(31_000);
      }
    }
    await vi.advanceTimersByTimeAsync(0);
    await vi.dynamicImportSettled();
    await loading;
    if (kind === "unadvertised") {
      expect(ownReads()).toHaveLength(0);
      expect(getChatPendingInputs(state)).toBeUndefined();
    } else if (kind === "denied" || kind === "late denial" || startup) {
      expect(ownReads()).toHaveLength(1);
      expect(getChatPendingInputs(state)).toMatchObject({ ownOnly: true, queuedCount: 0 });
      expect(getChatHistoryLoadState(state)).toMatchObject({ phase: "failed", retryable: false });
    } else {
      expect(ownReads()).toHaveLength(0);
      expect(getChatPendingInputs(state)).toBe(view);
      expect(view?.queuedInputs.map((input) => input.runId)).toEqual(
        kind === "held" ? ["first", "later"] : ["first"],
      );
      if (kind === "late request denial") {
        expect(getChatHistoryLoadState(state)).toMatchObject({
          message: "History denied",
          retryable: false,
        });
      }
      if (kind === "held") {
        expect(state.chatMessages.at(-1)).toMatchObject({ content: "Saved" });
      }
    }
  });

  it.each([
    "before",
    "after",
    "unchanged",
    "empty",
    "pending",
    "foreign",
    "owner",
    "session",
    "other run",
  ] as const)("settles only confirmed receipts behind a live answer (%s)", async (kind) => {
    const { client, socket, reads, reply } = await connectHistoryClient();
    const state = makeChatHost({
      client,
      connected: true,
      sessionKey: "main",
      currentSessionId: "s",
      chatRunId: "run",
      chatMessagesBySession: new Map(),
    });
    const { first, later } = queuedPair();
    applyChatPendingInputs(state, { items: [first], total: 1, queuedCount: 1 });
    const history = () => reads().filter((frame) => frame.method === "chat.history");
    const loading = loadChatHistory(state, { deferBranches: true });
    await vi.advanceTimersByTimeAsync(31_000);
    const [initial, retry] = history();
    expect(retry.params.inputRunIds).toEqual(["first"]);
    reply(initial.id, []);
    const newer = { items: [first, later], total: 22, queuedCount: 2 };
    if (kind !== "unchanged") {
      const paging = loadChatPendingInputs(state, 21);
      await vi.dynamicImportSettled();
      const page = history().at(-1)!;
      expect(page.params.pendingBefore).toBe(21);
      socket.emitMessage(gatewaySuccessFrame(page.id, { sessionId: "s", pendingInputs: newer }));
      await paging;
    }
    const final = () =>
      handleChatGatewayEvent(state, {
        sessionKey: "main",
        runId: "run",
        state: "final",
        seq: 1,
        message: { role: "assistant", content: "Live" },
      });
    if (kind === "before") {
      final();
    }
    await vi.advanceTimersByTimeAsync(29_125);
    await loading;
    expect(getChatHistoryLoadState(state).phase).toBe(kind === "before" ? "idle" : "failed");
    if (kind !== "before") {
      final();
      await vi.advanceTimersByTimeAsync(15_000);
    }
    if (kind === "owner" || kind === "session") {
      if (kind === "session") {
        state.currentSessionId = "new";
      }
      clearChatPendingInputs(state);
      applyChatPendingInputs(state, newer);
    }
    const view = getChatPendingInputs(state);
    const page = view?.page;
    const before = view?.before;
    const inputReceipts =
      kind === "empty"
        ? []
        : kind === "pending"
          ? [{ runId: "first", state: "pending", queued: true }]
          : [
              {
                runId: kind === "foreign" ? "later" : "first",
                state: "consumed",
                consumedByEventId: "saved",
              },
            ];
    socket.emitMessage(
      gatewaySuccessFrame(retry.id, {
        sessionInfo: {
          key: "main",
          sessionId: "s",
          status: "done",
          lastRunId: kind === "other run" ? "other" : "run",
          activeLeafEntryId: "stale",
        },
        messages: [{ role: "assistant", content: "Saved" }],
        pendingInputs: { items: [], total: 0, queuedCount: 0 },
        inputReceipts,
        deltaCursor: "old",
        stateRevision: { pendingInputs: "old" },
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
    await vi.dynamicImportSettled();
    expect(state.chatMessages.at(-1)).toMatchObject({ content: "Live" });
    expect(state.chatDisplayedLeafEntryId).not.toBe("stale");
    expect(getChatHistoryLoadState(state).phase).toBe(
      kind === "session" || kind === "other run" ? "failed" : "idle",
    );
    expect(getChatPendingInputs(state)).toBe(view);
    expect(reads().some(({ method }) => method === "chat.send")).toBe(false);
    expect(view?.page).toBe(page);
    expect(view?.before).toBe(before);
    const expected =
      kind === "unchanged"
        ? []
        : kind === "before" || kind === "after"
          ? ["later"]
          : ["first", "later"];
    expect(view?.queuedInputs.map((item) => item.runId)).toEqual(expected);
    expect(view?.queuedCount).toBe(expected.length);
    expect(readChatHistoryState(state, "old")).toBeUndefined();
  });

  it("keeps a newer shared-reader page while a superseding history read starts", async () => {
    const { client, socket, reads } = await connectHistoryClient();
    const a = makeChatHost({
      client,
      connected: true,
      sessionKey: "main",
      currentSessionId: "s",
      chatRunId: "run",
      chatMessagesBySession: new Map(),
    });
    const b = makeChatHost({
      client,
      connected: true,
      sessionKey: "main",
      currentSessionId: "s",
      chatRunId: "run",
      chatMessagesBySession: new Map(),
    });
    b.sessions = a.sessions;
    const { first, later } = queuedPair();
    for (const host of [a, b]) {
      applyChatPendingInputs(host, { items: [first], total: 1, queuedCount: 1 });
    }
    const history = () => reads().filter((frame) => frame.method === "chat.history");
    const firstLoad = loadChatHistory(a, { deferBranches: true });
    await vi.advanceTimersByTimeAsync(100);
    const secondLoad = loadChatHistory(b, { deferBranches: true });
    await vi.advanceTimersByTimeAsync(0);
    const newer = { items: [first, later], total: 2, queuedCount: 2 };
    const navigation = loadChatPendingInputs(b);
    await vi.dynamicImportSettled();
    const page = history().at(-1)!;
    expect(page.params.limit).toBe(20);
    socket.emitMessage(gatewaySuccessFrame(page.id, { sessionId: "s", pendingInputs: newer }));
    await navigation;
    const replacement = loadChatHistory(b, {
      deferBranches: true,
      fresh: true,
      supersedeInFlight: true,
    });
    socket.emitMessage(
      gatewaySuccessFrame(history()[0].id, {
        sessionInfo: { key: "main", sessionId: "s", status: "done", lastRunId: "run" },
        messages: [{ role: "assistant", content: "Old reply" }],
        pendingInputs: { items: [], total: 0, queuedCount: 0 },
        inputReceipts: [{ runId: "first", state: "consumed", consumedByEventId: "saved" }],
      }),
    );
    await firstLoad;
    await vi.advanceTimersByTimeAsync(0);
    const fresh = history().at(-1)!;
    expect(fresh.params.inputRunIds).toEqual(["first", "later"]);
    expect(b.chatMessages).not.toContainEqual(expect.objectContaining({ content: "Old reply" }));
    expect(getChatPendingInputs(b)?.queuedInputs.map((item) => item.runId)).toEqual([
      "first",
      "later",
    ]);
    socket.emitMessage(
      gatewaySuccessFrame(fresh.id, {
        sessionInfo: { key: "main", sessionId: "s", status: "done", lastRunId: "run" },
        messages: [{ role: "assistant", content: "Fresh reply" }],
        pendingInputs: newer,
      }),
    );
    await Promise.all([secondLoad, replacement]);
    expect(b.chatMessages).toContainEqual(expect.objectContaining({ content: "Fresh reply" }));
    expect(getChatPendingInputs(b)?.queuedInputs.map((item) => item.runId)).toEqual([
      "first",
      "later",
    ]);
    expect(reads().some(({ method }) => method === "chat.send")).toBe(false);
  });

  it.each([
    "foreground",
    "retry",
    "unknown",
    "pending",
    "foreign",
    "changed owner",
    "reset session",
    "already settled",
  ] as const)("settles only queried consumed inputs after paging (%s)", async (kind) => {
    const { client, socket, reads, reply } = await connectHistoryClient();
    const state = makeChatHost({
      client,
      connected: true,
      sessionKey: "main",
      currentSessionId: "s",
      chatRunId: "run",
      chatMessagesBySession: new Map(),
    });
    const { first, later } = queuedPair();
    applyChatPendingInputs(state, { items: [first], total: 1, queuedCount: 1 });
    const history = () => reads().filter((frame) => frame.method === "chat.history");
    const loading = loadChatHistory(state, { deferBranches: true });
    expect(history()[0].params.inputRunIds).toEqual(["first"]);
    if (kind === "retry") {
      await vi.advanceTimersByTimeAsync(31_000);
      reply(history()[0].id, []);
      await vi.advanceTimersByTimeAsync(29_000);
      await loading;
      expect(getChatHistoryLoadState(state).phase).toBe("failed");
    }
    const held = history().at(-1)!;
    expect(held.params.inputRunIds).toEqual(["first"]);
    const paging = loadChatPendingInputs(state, 21);
    await vi.dynamicImportSettled();
    const page = history().at(-1)!;
    expect(page.params).toMatchObject({ pendingBefore: 21, inputRunIds: ["first"] });
    const alreadySettled = kind === "already settled";
    const newer = alreadySettled
      ? { items: [later], total: 1, queuedCount: 1 }
      : { items: [first, later], total: 22, queuedCount: 2 };
    socket.emitMessage(gatewaySuccessFrame(page.id, { sessionId: "s", pendingInputs: newer }));
    await paging;
    if (kind === "reset session") {
      resetChatHistoryProjection(state);
      state.currentSessionId = "replacement";
      applyChatPendingInputs(state, newer);
    } else if (kind === "changed owner") {
      clearChatPendingInputs(state);
      applyChatPendingInputs(state, newer);
    }
    const view = getChatPendingInputs(state)!;
    expect(view.queuedInputs.map((item) => item.runId)).toEqual(
      alreadySettled ? ["later"] : ["first", "later"],
    );
    const inFlight = alreadySettled ? loadChatPendingInputs(state) : undefined;
    await vi.dynamicImportSettled();
    const beforeResponse = history();
    if (!inFlight) {
      expect(history().at(-1)).toEqual(page);
    }
    const inputReceipts =
      kind === "unknown"
        ? []
        : kind === "pending"
          ? [{ runId: "first", state: "pending" }]
          : [
              {
                runId: kind === "foreign" ? "later" : "first",
                state: "consumed",
                consumedByEventId: "saved",
              },
            ];
    socket.emitMessage(
      gatewaySuccessFrame(held.id, {
        sessionInfo: { key: "main", sessionId: "s", status: "done", lastRunId: "run" },
        messages: [
          {
            role: "assistant",
            content: "Finished",
            stopReason: "stop",
            __openclaw: { id: "saved", seq: 1, runId: "run" },
          },
        ],
        pendingInputs: { items: [], total: 0, queuedCount: 0 },
        inputReceipts,
        deltaCursor: "next",
        stateRevision: { pendingInputs: "old" },
      }),
    );
    await loading;
    await vi.advanceTimersByTimeAsync(0);
    await vi.dynamicImportSettled();
    if (kind === "reset session") {
      expect(state.currentSessionId).toBe("replacement");
      expect(state.chatMessages).toEqual([]);
    } else {
      expect(state.chatMessages.at(-1)).toMatchObject({ content: "Finished" });
    }
    const consumed = kind === "foreground" || kind === "retry" || alreadySettled;
    expect(getChatPendingInputs(state)).toBe(view);
    expect(view.queuedInputs.map((item) => item.runId)).toEqual(
      consumed ? ["later"] : ["first", "later"],
    );
    expect(view.queuedCount).toBe(consumed ? 1 : 2);
    expect(view.before).toBe(kind === "changed owner" || kind === "reset session" ? undefined : 21);
    expect(view.page).toEqual(newer);
    const cache = readChatHistoryState(state, "next");
    expect(cache?.stateRevision.pendingInputs).toBeUndefined();
    expect(cache?.pendingInputs).toBeUndefined();
    if (kind === "foreground" || kind === "unknown" || kind === "pending" || kind === "foreign") {
      const expected = consumed ? ["later"] : ["first", "later"];
      await confirmSelectedPage(
        history,
        beforeResponse,
        expected,
        consumed ? [later] : [first, later],
      );
      expect(view.queuedInputs.map((item) => item.runId)).toEqual(expected);
      expect(view.before).toBe(21);
      expect(view.queuedCount).toBe(expected.length);
    } else {
      expect(history()).toEqual(beforeResponse);
      if (!inFlight) {
        expect(history().at(-1)).toEqual(page);
      }
    }
    if (consumed) {
      const navigation = inFlight ?? loadChatPendingInputs(state);
      await vi.dynamicImportSettled();
      const latest = history().at(-1)!;
      expect(latest.params.inputRunIds).toEqual(["later"]);
      const partial = { items: [later], total: 21, queuedCount: 2, nextBefore: 21 };
      socket.emitMessage(
        gatewaySuccessFrame(latest.id, { sessionId: "s", pendingInputs: partial }),
      );
      await vi.advanceTimersByTimeAsync(0);
      const discovery = history().at(-1)!;
      expect(discovery.params).toMatchObject({ inputRunIds: ["later"], pendingBefore: 21 });
      socket.emitMessage(
        gatewaySuccessFrame(discovery.id, {
          sessionId: "s",
          pendingInputs: {
            items: [{ ...first, id: "other", runId: "other" }],
            total: 21,
            queuedCount: 2,
          },
        }),
      );
      await navigation;
      expect(view.queuedInputs.map((item) => item.runId)).toEqual(["later", "other"]);
      expect(view.page).toEqual(partial);
    }
    expect(reads().some(({ method }) => method === "chat.send")).toBe(false);
  });

  it.each(["existing", "empty", "manual", "reset"] as const)(
    "uses the correct wire query's input IDs for %s receipts",
    async (scope) => {
      const { client, socket, reads, reply } = await connectHistoryClient();
      const state = makeChatHost({
        client,
        sessionKey: "main",
        currentSessionId: "s",
        chatRunId: "run",
      });
      const { first, later } = queuedPair();
      if (scope !== "empty") {
        applyChatPendingInputs(state, {
          items: [first],
          total: 21,
          nextBefore: 21,
          queuedCount: 1,
        });
      }
      if (scope === "reset") {
        setChatHistoryCursor(state, "cursor");
      }
      const history = () => reads().filter((frame) => frame.method === "chat.history");
      const loading = loadChatHistory(state, { deferBranches: true });
      await vi.advanceTimersByTimeAsync(31_000);
      expect(history()[1].params.inputRunIds ?? []).toEqual(scope === "empty" ? [] : ["first"]);
      reply(history()[0].id, []);
      applyChatPendingInputs(state, {
        items: scope === "empty" ? [first, later] : [later],
        total: 21,
        nextBefore: 21,
        queuedCount: 2,
      });
      await vi.advanceTimersByTimeAsync(29_000);
      await loading;
      expect(client.connected).toBe(true);
      expect(state.chatRunId).toBe("run");
      expect(getChatHistoryLoadState(state)).toMatchObject({ phase: "failed", retryable: true });
      const manual =
        scope === "manual" ? loadChatHistory(state, { deferBranches: true }) : undefined;
      if (manual) {
        expect(history()[2].params.inputRunIds).toEqual(["first", "later"]);
        socket.emitMessage(
          gatewaySuccessFrame(history()[1].id, {
            sessionInfo: { key: "main", sessionId: "s", status: "done", lastRunId: "run" },
            messages: [],
            inputReceipts: [{ runId: "first", state: "pending", queued: true }],
          }),
        );
        await vi.advanceTimersByTimeAsync(0);
        expect(getChatHistoryLoadState(state).phase).toBe("in-flight");
        expect(getChatPendingInputs(state)?.queuedInputs.map((item) => item.runId)).toContain(
          "later",
        );
      }
      if (scope === "reset") {
        socket.emitMessage(gatewaySuccessFrame(history()[1].id, { kind: "reset" }));
        await vi.advanceTimersByTimeAsync(0);
        expect(history()[2].params.inputRunIds).toEqual(["first"]);
        expect(history()[2].params).not.toHaveProperty("cursor");
      }
      socket.emitMessage(
        gatewaySuccessFrame(history()[manual || scope === "reset" ? 2 : 1].id, {
          sessionInfo: { key: "main", sessionId: "s", status: "done", lastRunId: "run" },
          messages: [
            {
              role: "assistant",
              content: "Finished",
              stopReason: "stop",
              __openclaw: { id: "saved", seq: 1, runId: "run" },
            },
          ],
          pendingInputs: { items: [first], total: 21, nextBefore: 21, queuedCount: 2 },
          inputReceipts: [{ runId: "first", state: "pending", queued: true }],
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      await vi.dynamicImportSettled();
      await manual;
      expect(getChatHistoryLoadState(state).phase).toBe("committed");
      const queuedIds = getChatPendingInputs(state)?.queuedInputs.map((item) => item.runId);
      if (manual) {
        expect(queuedIds).not.toContain("later");
      } else {
        expect(queuedIds).toContain("later");
      }
    },
  );

  it.each([false, true])("releases a retired wire consumer (joined=%s)", async (joined) => {
    const { client, timing, reads, reply } = await connectHistoryClient();
    const retired = new AbortController();
    const settled = vi.fn();
    const first = readHistory(client, "retirement-wire", () => true, retired.signal)
      .catch((error: unknown) => error)
      .finally(settled);
    const second = joined
      ? readHistory(client, "retirement-wire", () => true, new AbortController().signal)
      : undefined;
    void second?.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    const obsolete = reads()[1]!;
    retired.abort();
    const replacement = second ?? readHistory(client, "retirement-wire");
    void replacement.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toHaveBeenCalledOnce();
    await first;
    expect(reads()).toHaveLength(joined ? 2 : 3);
    if (joined) {
      expect(timing.mock.calls.filter(([event]) => event.method === "chat.history")).toEqual([]);
    } else {
      expect(timing).toHaveBeenCalledWith(
        expect.objectContaining({
          id: obsolete.id,
          method: "chat.history",
          ok: false,
          errorCode: "CLIENT_ABORTED",
        }),
      );
      expect(reads()[2]!.id).not.toBe(obsolete.id);
      reply(obsolete.id, ["obsolete"]);
    }
    reply((joined ? obsolete : reads()[2]!).id, [joined ? "current" : "fresh"]);
    await expect(replacement).resolves.toEqual({ messages: [joined ? "current" : "fresh"] });
  });

  it("keeps an older-page deadline retryable when it expires during backoff", async () => {
    const request = vi.fn().mockRejectedValue(requestError("UNAVAILABLE", "Busy", true, 120_000));
    const state = makeChatHost({ requestHandlers: { "chat.history": request } });
    const read = loadOlderChatHistoryPage(state, { cursor: "older-80" }).catch(
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(60_000);
    expect(isRetryableChatReadError(await read, "chat.history")).toBe(true);
    expect(request).toHaveBeenCalledOnce();
  });

  it("expires staggered readers before a long server hint", async () => {
    const request = vi.fn().mockRejectedValue(requestError("UNAVAILABLE", "Busy", true, 120_000));
    const client = createTestGatewayClient(request);
    const first = readHistory(client, "long-delay").catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(30_000);
    const secondSettled = vi.fn();
    const second = readHistory(client, "long-delay")
      .catch((error: unknown) => error)
      .finally(secondSettled);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await first).toMatchObject({ message: expect.stringContaining("in time") });
    expect(request).toHaveBeenCalledTimes(1);
    expect(secondSettled).toHaveBeenCalledOnce();
    expect(await second).toMatchObject({ message: expect.stringContaining("in time") });
  });
});
