// @vitest-environment node
import { GatewayProtocolRequestTimeoutError } from "@openclaw/gateway-client/browser";
import { expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import { useFakeClock } from "../../test-helpers/fake-clock.ts";
import { chatHistoryRequests, getChatHistoryLoadState } from "./chat-history-state.ts";
import {
  disposeSelectedSessionMessageSubscription,
  syncSelectedSessionMessageSubscription,
} from "./chat-history-subscription.ts";
import { loadChatHistory } from "./chat-history.ts";
import { makeChatHost, requestCalls } from "./chat-host.test-support.ts";

it.each<[string, boolean]>([
  ["timeout", true],
  ["session changed", true],
  ["upgraded", false],
  ["upgraded", true],
  ["selection", true],
  ["connection", true],
  ["rejected", true],
  ["disposed", true],
])("fences history behind stream admission: %s (startup: %s)", async (change, startup) => {
  const retry = change === "timeout" || change === "session changed";
  const succeeds = retry || change === "upgraded";
  if (retry) {
    useFakeClock();
  }
  const cached = retry ? [{ role: "assistant", content: "Cached conversation" }] : [];
  const completed = [...cached, { role: "assistant", content: "Completed before admission." }];
  const key = "agent:main:selected";
  const rpc = "sessions.messages.subscribe";
  const failure = "Live stream subscription failed";
  const timeout = { method: rpc, timeoutMs: 30_000, requestSent: true };
  const requested = createDeferred();
  const admitted = createDeferred<{ key: string; agentId: string }>();
  const messages: unknown[] = retry ? [...completed] : [];
  let attempts = 0;
  const subscribe = () => {
    if (++attempts > 1) {
      return { key, agentId: "main" };
    }
    throw change === "session changed"
      ? new GatewayRequestError({
          code: "INVALID_REQUEST",
          message: "session changed before sessions.messages.subscribe; retry the request",
          details: { code: "SESSION_MUTATION_AUTHORIZATION_CHANGED", method: rpc },
        })
      : new GatewayProtocolRequestTimeoutError(timeout);
  };
  const state = makeChatHost({
    sessionKey: key,
    chatMessages: cached,
    chatMessage: retry ? "Unsent draft" : "",
    requestHandlers: {
      [rpc]: (params: { mode?: string }) => {
        if (params.mode === "narration") {
          return { key, agentId: "main" };
        }
        requested.resolve();
        return retry ? subscribe() : admitted.promise;
      },
      "chat.history": () => ({ messages }),
      "chat.startup": () => ({ messages }),
    },
  });
  state.chatError = null;
  onTestFinished(() => state.sessions.dispose());
  const calls = (method: string) => requestCalls(state.request, method);
  if (change === "upgraded") {
    await state.sessions.subscribeMessages(key, { mode: "narration" });
  }
  const subscription = syncSelectedSessionMessageSubscription(state);
  if (change === "disposed") {
    await requested.promise;
    admitted.resolve({ key, agentId: "main" });
    await expect(subscription).resolves.toBe(true);
  }
  const history = loadChatHistory(state, { startup, deferBranches: true });
  if (change !== "disposed") {
    await requested.promise;
  }
  const method = startup ? "chat.startup" : "chat.history";
  if (retry) {
    await vi.advanceTimersByTimeAsync(0);
    expect(calls("sessions.messages.unsubscribe")).toHaveLength(0);
    expect(state.chatMessages).toEqual(cached);
    expect(state).toMatchObject({ chatError: null, lastError: null });
  }
  expect(calls(method)).toHaveLength(0);
  if (change === "upgraded") {
    expect(state.chatLoading).toBe(true);
    messages.push(...completed);
  }
  if (change === "selection") {
    state.sessionKey = "agent:main:replacement";
  } else if (change === "connection") {
    state.connectionEpoch += 1;
  }
  if (change === "rejected") {
    admitted.reject(new Error(failure));
  } else if (change === "disposed") {
    disposeSelectedSessionMessageSubscription(state);
  } else if (retry) {
    state.chatMessage = "Newer draft while recovering";
    await vi.advanceTimersByTimeAsync(500);
    await expect(subscription).resolves.toBe(true);
  } else {
    admitted.resolve({ key, agentId: "main" });
  }
  await Promise.all([subscription, history]);

  const load = getChatHistoryLoadState(state);
  expect(calls(method)).toHaveLength(succeeds ? 1 : 0);
  expect(state.chatMessages).toEqual(succeeds ? completed : []);
  if (succeeds) {
    expect(load.phase).toBe("committed");
  }
  if (retry) {
    expect([attempts, state.chatMessage]).toEqual([2, "Newer draft while recovering"]);
    disposeSelectedSessionMessageSubscription(state);
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
  }
  if (change === "rejected") {
    expect(load).toMatchObject({ phase: "failed", message: failure, startup });
    expect(state).toMatchObject({ chatLoading: false, chatError: null, lastError: null });
  } else if (change === "disposed") {
    expect(state.chatSessionMessageSubscription).toBeNull();
  }
});

it.each(["denied", "hidden", "replaced"])(
  "applies a subscription refusal only to its session (%s)",
  async (reason) => {
    const key = "agent:main:selected";
    const requested = createDeferred();
    const pending = createDeferred<never>();
    const state = makeChatHost({
      sessionKey: key,
      requestHandlers: {
        "chat.history": () => ({
          sessionInfo: { key, sessionId: "accepted" },
          messages: [{ role: "assistant", content: "Earlier reply" }],
        }),
        "sessions.messages.subscribe": () => {
          requested.resolve();
          return pending.promise;
        },
      },
    });
    onTestFinished(() => state.sessions.dispose());
    await loadChatHistory(state, { deferBranches: true });
    const requests = chatHistoryRequests(state);
    const before = requests.acceptedHistory?.sessionId;
    const sync = syncSelectedSessionMessageSubscription(state);
    await requested.promise;
    if (reason === "replaced") {
      state.currentSessionId = "new-session";
      state.chatMessages = [{ role: "assistant", content: "Replacement transcript" }];
    }
    pending.reject(
      new GatewayRequestError(
        reason === "denied"
          ? { code: "FORBIDDEN", message: "History denied" }
          : { code: "INVALID_REQUEST", message: `Session "${key}" was not found.` },
      ),
    );
    await sync;
    if (reason === "replaced") {
      expect(requests.subscriptionError).toBeUndefined();
      expect(requests.accessDenied).not.toBe(true);
      expect(state.chatMessages).toMatchObject([{ content: "Replacement transcript" }]);
      return;
    }
    expect([before, requests.acceptedHistory, requests.accessDenied, state.chatMessages]).toEqual([
      "accepted",
      undefined,
      true,
      [],
    ]);
  },
);

it.each([false, true])(
  "keeps the timeout outcome of a failed subscription (history waiting: %s)",
  async (waiting) => {
    const admitted = createDeferred<never>();
    const state = makeChatHost({
      sessionKey: "agent:main:selected",
      requestHandlers: { "sessions.messages.subscribe": () => admitted.promise },
    });
    onTestFinished(() => state.sessions.dispose());
    const subscription = syncSelectedSessionMessageSubscription(state);
    const history = waiting ? loadChatHistory(state) : undefined;
    admitted.reject(new GatewayRequestError({ code: "GATEWAY_TIMEOUT", message: "Too slow" }));
    await Promise.all([subscription, history]);

    expect(getChatHistoryLoadState(state)).toMatchObject({ phase: "failed", outcome: "timeout" });
  },
);

it.each([false, true])(
  "subscribes authenticated people with only session read (recipient capability: %s)",
  async (advertised) => {
    const key = "agent:main:creator";
    const messages = [{ role: "assistant", content: "Readable conversation" }];
    const state = makeChatHost({
      sessionKey: key,
      requestHandlers: {
        "sessions.messages.subscribe": (params: { includeApprovals?: boolean }) => {
          if (!advertised && params.includeApprovals) {
            throw new Error("missing scope: operator.approvals");
          }
          return { key, includeApprovals: params.includeApprovals };
        },
        "chat.history": () => ({ messages }),
      },
    });
    onTestFinished(() => state.sessions.dispose());
    state.hello = {
      ...state.hello!,
      auth: { role: "operator", scopes: ["operator.sessions.read"] },
      features: { capabilities: advertised ? ["session-approval-recipients-v1"] : [] },
    };
    state.selfUser = { id: "creator", identity: { type: "profile", id: "creator" } };
    await expect(syncSelectedSessionMessageSubscription(state)).resolves.toBe(true);
    expect(requestCalls(state.request, "sessions.messages.subscribe")[0]?.[1]).toMatchObject(
      advertised ? { includeApprovals: true } : { key },
    );
    if (!advertised) {
      expect(requestCalls(state.request, "sessions.messages.subscribe")[0]?.[1]).not.toMatchObject({
        includeApprovals: true,
      });
    }
    await loadChatHistory(state, { deferBranches: true });
    expect(state.chatMessages).toEqual(messages);
  },
);

it.each(["stay", "leave", "reopen"])(
  "upgrades a pending sidebar stream only for an open chat (%s)",
  async (view) => {
    const key = "agent:main:selected";
    const rpc = "sessions.messages.subscribe";
    const requested = createDeferred();
    const acknowledged = createDeferred<{ key: string }>();
    const state = makeChatHost({
      sessionKey: key,
      requestHandlers: {
        [rpc]: (params: { mode?: string }) => {
          if (params.mode === "narration") {
            requested.resolve();
            return acknowledged.promise;
          }
          return { key };
        },
      },
    });
    onTestFinished(() => state.sessions.dispose());
    const narration = state.sessions.subscribeMessages(key, { mode: "narration" });
    await requested.promise;
    const selected = syncSelectedSessionMessageSubscription(state, { initialHistory: true });
    if (view !== "stay") {
      disposeSelectedSessionMessageSubscription(state);
    }
    const reopened =
      view === "reopen"
        ? syncSelectedSessionMessageSubscription(state, { initialHistory: true })
        : null;
    acknowledged.resolve({ key });
    const observer = await narration;
    await expect(selected).resolves.toBe(view === "stay");
    if (reopened) {
      await expect(reopened).resolves.toBe(true);
    }
    const calls = requestCalls(state.request, rpc);
    expect(calls).toHaveLength(view === "leave" ? 1 : 2);
    if (view !== "leave") {
      expect(calls[1]?.[1]).toMatchObject({ initialHistory: expect.any(Object) });
      disposeSelectedSessionMessageSubscription(state);
    }
    expect(requestCalls(state.request, "sessions.messages.unsubscribe")).toHaveLength(0);
    await state.sessions.unsubscribeMessages(observer);
    expect(requestCalls(state.request, "sessions.messages.unsubscribe")).toHaveLength(1);
  },
);
