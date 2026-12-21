/* @vitest-environment jsdom */

import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { SessionsListResult, SessionsPatchResult } from "../../api/types.ts";
import {
  CONTROL_UI_INTERACTIONS_METHOD,
  getControlUiSendTiming,
  startControlUiInteractionTiming,
} from "../../app/interaction-timing.ts";
import { listStoredChatOutboxes } from "../../lib/chat/outbox-store-projection.ts";
import { outboxStorageScope } from "../../lib/chat/outbox-store-scope.ts";
import {
  createResolvedModelPatch,
  createSessionsListResult,
} from "../../test-helpers/chat-model.ts";
import { sessionMutationGatewayHello } from "../../test-helpers/gateway-methods.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import { waitForFast } from "../../test-helpers/wait-for.ts";
import type { ChatHistoryResult } from "./chat-history-snapshot.ts";
import { loadChatHistory } from "./chat-history.ts";
import { expectRpc, makeChatHost, requestCalls } from "./chat-host.test-support.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { idleChatHistory } from "./chat-outbox-recovery.test-support.ts";
import { setChatQueuePaused } from "./chat-queue-pause.ts";
import { removeQueuedMessage } from "./chat-queue.ts";
import {
  clearChatQueue,
  flushChatQueueForEvent,
  resumeChatQueue,
  retryQueuedChatMessage,
  steerQueuedChatMessage,
} from "./chat-send-actions.ts";
import { chatOutboxDrainDependencies } from "./chat-send-delivery.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import { switchChatModel } from "./chat-session.ts";
import { getPendingChatPickerPatch } from "./chat-settings-patches.ts";
import { queued } from "./chat-thread-fixtures.test-support.ts";
import { admitInitialTurnHandoff } from "./initial-turn-handoff-admission.ts";
import { prepareInitialTurnHandoff } from "./initial-turn-handoff.ts";
import { beginQueuedMessageEdit, updateQueuedMessageEdit } from "./queued-message-edit.ts";
import { handleAbortChat } from "./run-lifecycle.ts";

afterEach(() => vi.unstubAllGlobals());
beforeEach(() => vi.stubGlobal("sessionStorage", createStorageMock()));
const defaults = { defaultAgentId: "main", mainKey: "main", mainSessionKey: "agent:main:main" };
const hello = { ...sessionMutationGatewayHello(), snapshot: { sessionDefaults: defaults } };
const model = "gpt-5.6-luna";
function modelHost(
  overrides: Parameters<typeof makeChatHost>[0] & { requestHandlers: Record<string, unknown> },
) {
  const host = makeChatHost({ sessionKey: "main", hello, ...overrides });
  onTestFinished(() => host.sessions.dispose());
  return host;
}

it.each(["unchanged", "stopped", "replaced"] as const)(
  "keeps a confirmed first-turn retry bound to the original composer while settings settle (%s)",
  async (outcome) => {
    const patch = createDeferred<SessionsPatchResult>();
    const initial = createSessionsListResult({ model: "gpt-5", modelOverrideSource: "user" });
    initial.sessions[0]!.sessionId = "main";
    const host = modelHost({
      currentSessionId: "main",
      assistantAgentId: "main",
      requestHandlers: {
        "sessions.patch": () => patch.promise,
        "sessions.list": initial,
        "sessions.abort": { status: "aborted" },
        "chat.history": idleChatHistory("main"),
        "chat.send": { status: "started", runId: "retried" },
      },
    });
    let present = true;
    host.captureComposerRecoveryOwner = () => ({
      resolveOwner: () => (present ? host : undefined),
      retainedAttachmentIds: () => new Set(),
    });
    await host.sessions.refresh({ agentId: "main", force: true });
    const selection = switchChatModel(host, `openai/${model}`);
    const item = queued("first", "Retry my first message", 1, "failed", {
      sessionKey: host.sessionKey,
      sessionId: "main",
      agentId: "main",
      storageScope: outboxStorageScope(host),
      sendAttempts: 1,
      sendRunId: "rejected-initial",
    });
    onTestFinished(() => setChatQueuePaused(host, false));
    prepareInitialTurnHandoff(host.sessionKey, item, Promise.resolve(true));
    expect(admitInitialTurnHandoff(host, host.sessionKey)).toBe(true);
    try {
      await waitForFast(() => expect(host.chatQueue[0]?.sendState).toBe("waiting-model"));
      if (outcome === "stopped") {
        await handleAbortChat(host, { scope: "session", preserveDraft: true });
      } else if (outcome === "replaced") {
        present = false;
      }
    } finally {
      patch.resolve(createResolvedModelPatch(model, "openai"));
      await selection;
    }
    if (outcome === "replaced") {
      await waitForFast(() => expect(host.chatQueue[0]?.sendState).not.toBe("waiting-model"));
      expect(requestCalls(host.request, "chat.send")).toEqual([]);
      expect(host.chatQueue[0]?.sendState).toBe("failed");
      console.info("[proof:handoff/replaced]");
      return;
    }
    if (outcome === "stopped") {
      await waitForFast(() => expect(host.chatQueue[0]?.sendState).toBe("waiting-idle"));
      await flushChatQueueForEvent(host);
      expect(requestCalls(host.request, "chat.send")).toEqual([]);
      expect(host.chatQueue).toMatchObject([
        { id: item.id, text: item.text, sendState: "waiting-idle" },
      ]);
      resumeChatQueue(host);
    }
    await waitForFast(() =>
      expectRpc(host.request, "chat.send", expect.objectContaining({ message: item.text })),
    );
    expect(requestCalls(host.request, "chat.send")).toHaveLength(1);
    console.info("[proof:handoff/" + outcome + "]");
  },
);

it("does not patch the model for a locked session", async () => {
  const sessionsResult = createSessionsListResult({ model: "gpt-5.5" });
  Object.assign(sessionsResult.sessions[0]!, {
    key: "agent:main:main",
    modelSelectionLocked: true,
  });
  const host = modelHost({ requestHandlers: {}, sessionsResult });

  await expect(switchChatModel(host, "openai/gpt-5.4")).resolves.toBe(false);
  expect(host.request).not.toHaveBeenCalled();
});

it("sends without waiting for the background roster", async () => {
  const message = "send without changing a picker";
  const roster = createDeferred<SessionsListResult>();
  const host = modelHost({
    sessionKey: "agent:main",
    hello: sessionMutationGatewayHello(),
    requestHandlers: {
      "sessions.list": () => roster.promise,
      "chat.send": { status: "started" },
    },
    chatMessage: message,
  });
  const refresh = host.sessions.refresh({ force: true });
  try {
    expect(getPendingChatPickerPatch(host, host.sessionKey)).toBeUndefined();
    await handleSendChat(host);
    expect(host.request.mock.calls.some(([method]) => method === "sessions.patch")).toBe(false);
    expectRpc(host.request, "chat.send", expect.objectContaining({ message }));
  } finally {
    roster.resolve(createSessionsListResult());
    await refresh;
  }
});

it.each(["success", "failure"] as const)(
  "settles picker %s before later refresh",
  async (outcome) => {
    const patch = createDeferred<SessionsPatchResult>();
    const reconciliation = createDeferred<SessionsListResult>();
    const unrelated = createDeferred<SessionsListResult>();
    const initial = createSessionsListResult({ model: "gpt-5", modelOverrideSource: "user" });
    initial.sessions[0]!.sessionId = "main";
    const result = createSessionsListResult({ model, modelOverrideSource: "user" });
    const rosters = [initial, reconciliation.promise, unrelated.promise];
    const list = vi.fn(() => rosters.shift() ?? unrelated.promise);
    const host = modelHost({
      requestHandlers: {
        "sessions.patch": () => patch.promise,
        "sessions.list": list,
        "chat.send": { status: "started" },
      },
      chatMessage: "use my confirmed model",
    });
    await host.sessions.refresh({ agentId: "main", force: true });
    const selection = switchChatModel(host, `openai/${model}`);
    const send = handleSendChat(host, undefined, undefined, new Event("submit"));
    let later: Promise<void> | undefined;
    try {
      await waitForFast(() => expect(host.chatQueue[0]?.sendState).toBe("waiting-model"));
      expect(host.request.mock.calls.some(([method]) => method === "chat.send")).toBe(false);
      patch.resolve(createResolvedModelPatch(model, "openai"));
      await waitForFast(() => expect(list).toHaveBeenCalledTimes(2));
      later = host.sessions.refresh({ force: true, backgroundHydrate: true });
      if (outcome === "failure") {
        reconciliation.reject(new Error("Roster refresh unavailable"));
      } else {
        reconciliation.resolve(result);
      }
      await waitForFast(() => expect(list).toHaveBeenCalledTimes(3));
      await waitForFast(() =>
        expect(host.request.mock.calls.some(([method]) => method === "chat.send")).toBe(true),
      );
      await expect(selection).resolves.toBe(true);
      await send;
      expect(host.sessions.state.modelOverrides.main).toBeUndefined();
      expect(host.sessions.state.result?.sessions[0]?.model).toBe(model);
      if (outcome === "failure") {
        expect(host.sessions.state.error).toBe("Roster refresh unavailable");
      }
    } finally {
      patch.resolve(createResolvedModelPatch(model, "openai"));
      reconciliation.resolve(result);
      unrelated.resolve(result);
      await Promise.allSettled([selection, send, later]);
    }
  },
);

it.each([
  ["before submit", "Resume"],
  ["during history wait", "Resume"],
  ["during history wait", "Steer"],
] as const)(
  "keeps a follow-up paused after Stop when the model change starts %s, until %s",
  async (timing, action) => {
    const patch = createDeferred<SessionsPatchResult>();
    const history = createDeferred<ChatHistoryResult>();
    const initial = createSessionsListResult({ model: "gpt-5", modelOverrideSource: "user" });
    const runId = "running-turn";
    const prompt = "Send the revised meeting notes";
    const session = { ...initial.sessions[0]!, sessionId: "main" };
    const idle: ChatHistoryResult = {
      messages: [],
      sessionInfo: { ...session, hasActiveRun: false },
    };
    const readHistory = vi.fn(async () => idle);
    const latePicker = timing === "during history wait";
    if (latePicker) {
      readHistory.mockImplementationOnce(() => history.promise);
    }
    const host = modelHost({
      currentSessionId: session.sessionId,
      chatRunId: runId,
      chatMessage: prompt,
      requestHandlers: {
        "chat.history": readHistory,
        "sessions.patch": () => patch.promise,
        "sessions.list": initial,
        "sessions.abort": { status: "aborted" },
        "chat.send": { status: "started" },
      },
    });
    await host.sessions.refresh({ agentId: "main", force: true });
    const loading = latePicker ? loadChatHistory(host, { deferBranches: true }) : undefined;
    const drain = vi.spyOn(chatOutboxDrainDependencies, "sendQueuedChatMessage");
    const selectModel = () => switchChatModel(host, `openai/${model}`);
    let selection = latePicker ? undefined : selectModel();
    const send = handleSendChat(host, undefined, { followUpMode: "steer" });
    try {
      if (latePicker) {
        await waitForFast(() => expect(drain).toHaveBeenCalledOnce());
        expect(host.chatLoading).toBe(true);
        expect(readHistory).toHaveBeenCalledOnce();
        selection = selectModel();
        history.resolve({
          messages: [],
          sessionInfo: { ...session, hasActiveRun: true, activeRunIds: [runId], status: "running" },
        });
        await loading;
      }
      await waitForFast(() => expect(host.chatQueue[0]?.sendState).toBe("waiting-model"));
      const row = host.chatQueue[0]!;
      await handleAbortChat(host, { scope: "session", preserveDraft: true });
      patch.resolve(createResolvedModelPatch(model, "openai"));
      await expect(selection).resolves.toBe(true);
      await send;
      expect(requestCalls(host.request, "chat.send")).toHaveLength(0);
      expect(host.chatQueue).toMatchObject([{ id: row.id, text: prompt }]);

      if (action === "Steer") {
        await steerQueuedChatMessage(host, row.id);
      } else {
        host.chatRunId = null;
        resumeChatQueue(host);
      }
      await waitForFast(() =>
        expectRpc(host.request, "chat.send", expect.objectContaining({ message: prompt })),
      );
      expect(requestCalls(host.request, "chat.send")).toHaveLength(1);
    } finally {
      history.resolve(idle);
      patch.resolve(createResolvedModelPatch(model, "openai"));
      await Promise.allSettled([loading, selection, send]);
      drain.mockRestore();
    }
  },
);

it.each(["before", "after"] as const)(
  "retains failed edited sends when clearing a queue stopped %s settings fail",
  async (timing) => {
    const patch = createDeferred<SessionsPatchResult>();
    const initial = createSessionsListResult({ model: "gpt-5", modelOverrideSource: "user" });
    initial.sessions[0]!.sessionId = "main";
    const host = modelHost({
      currentSessionId: "main",
      chatRunId: "active-run",
      requestHandlers: {
        "sessions.patch": () => patch.promise,
        "sessions.list": initial,
        "sessions.abort": { status: "aborted" },
        "chat.history": idleChatHistory("main"),
        "chat.send": { status: "started" },
      },
    });
    onTestFinished(chatOutboxOwner(host).subscribe(host));
    onTestFinished(() => setChatQueuePaused(host, false));
    await host.sessions.refresh({ agentId: "main", force: true });
    for (const text of ["Meeting notes", "Visible follow-up"]) {
      host.chatMessage = text;
      await handleSendChat(host, undefined, { followUpMode: "queue" });
    }
    expect(host.chatQueue).toHaveLength(2);
    const sourceId = host.chatQueue[0]!.id;
    const selection = switchChatModel(host, `openai/${model}`);
    beginQueuedMessageEdit(host, sourceId);
    updateQueuedMessageEdit(host, "Revised meeting notes");
    const sending = handleSendChat(host, "Revised meeting notes", {
      resumeQueuedMessageEditId: sourceId,
      attachmentsOverride: [],
    });
    try {
      await waitForFast(() =>
        expect(
          host.chatQueue.find((item) => item.text === "Revised meeting notes")?.sendState,
        ).toBe("waiting-model"),
      );
      if (timing === "before") {
        await handleAbortChat(host, { scope: "session", preserveDraft: true });
      }
      patch.reject(new Error("Settings request failed"));
      await Promise.all([selection, sending]);
      if (timing === "after") {
        await handleAbortChat(host, { scope: "session", preserveDraft: true });
      }
      clearChatQueue(host);
      expect(host.chatQueue, "Clear must preserve the failed edit").toMatchObject([
        { text: "Revised meeting notes", sendState: "failed", sendAttempts: 0 },
      ]);
      expect(listStoredChatOutboxes(host).flatMap(({ queue }) => queue)).toMatchObject([
        { text: "Revised meeting notes", sendSubmittedAtMs: expect.any(Number) },
      ]);
      await retryQueuedChatMessage(host, host.chatQueue[0]!.id, { source: "user" });
      expectRpc(
        host.request,
        "chat.send",
        expect.objectContaining({ message: "Revised meeting notes" }),
      );
      expect(requestCalls(host.request, "chat.send")).toHaveLength(1);
    } finally {
      patch.resolve(createResolvedModelPatch(model, "openai"));
      await Promise.allSettled([selection, sending]);
    }
  },
);

it("does not send an /approve held by a pending model change after Stop", async () => {
  const patch = createDeferred<SessionsPatchResult>();
  const initial = createSessionsListResult({ model: "gpt-5", modelOverrideSource: "user" });
  initial.sessions[0]!.sessionId = "main";
  const approval = "/approve approval-123 allow-once";
  const host = modelHost({
    currentSessionId: "main",
    chatRunId: "active-run",
    chatMessage: approval,
    requestHandlers: {
      "sessions.patch": () => patch.promise,
      "sessions.list": initial,
      "sessions.abort": { status: "aborted" },
      "chat.send": { status: "started" },
    },
  });
  await host.sessions.refresh({ agentId: "main", force: true });
  const selection = switchChatModel(host, `openai/${model}`);
  const send = handleSendChat(host);
  try {
    await handleAbortChat(host, { scope: "session", preserveDraft: true });
    patch.resolve(createResolvedModelPatch(model, "openai"));
    await expect(selection).resolves.toBe(true);
    await send;
    expect(requestCalls(host.request, "chat.send")).toEqual([]);
    expect(host.chatMessage).toBe(approval);
  } finally {
    patch.resolve(createResolvedModelPatch(model, "openai"));
    await Promise.allSettled([selection, send]);
  }
});

it("settles send timing as error when pre-dispatch model settings fail instead of leaving it to abandon", async () => {
  const patch = createDeferred<SessionsPatchResult>();
  const initial = createSessionsListResult({ model: "gpt-5", modelOverrideSource: "user" });
  initial.sessions[0]!.sessionId = "main";
  const host = modelHost({
    currentSessionId: "main",
    chatMessage: "Send with broken model switch",
    requestHandlers: {
      "sessions.patch": () => patch.promise,
      "sessions.list": initial,
      "chat.send": { status: "started" },
    },
  });
  await host.sessions.refresh({ agentId: "main", force: true });

  const recorded: Array<{ interaction?: string; outcome?: string }> = [];
  const fakeGateway = {
    snapshot: {
      phase: "connected",
      client: {
        request: async (method: string, params?: unknown) => {
          if (method === CONTROL_UI_INTERACTIONS_METHOD && params && typeof params === "object") {
            const samples = (
              params as { samples?: Array<{ interaction?: string; outcome?: string }> }
            ).samples;
            if (Array.isArray(samples)) {
              recorded.push(...samples);
            }
          }
          return { accepted: 1 };
        },
      },
      hello: {
        features: { methods: [CONTROL_UI_INTERACTIONS_METHOD] },
        auth: { role: "operator", scopes: ["operator.write"] },
      },
    },
    connectionRevision: 1,
    subscribe: () => () => {},
  } as unknown as Parameters<typeof startControlUiInteractionTiming>[0];
  const stopTiming = startControlUiInteractionTiming(
    fakeGateway,
    { getState: () => ({ location: { pathname: "/chat/main" } }), subscribe: () => () => {} },
    "",
    () => true,
  );
  let admittedRunId = "";
  const selection = switchChatModel(host, `openai/${model}`);
  const send = handleSendChat(host, undefined, {
    onOutboxAdmitted: ({ runId }) => {
      admittedRunId = runId;
    },
  });
  try {
    await waitForFast(() => expect(admittedRunId).not.toBe(""));
    expect(getControlUiSendTiming(admittedRunId)).not.toBeNull();
    patch.reject(new Error("Model switch rejected"));
    await expect(selection).resolves.toBe(false);
    await expect(send).resolves.toBe(false);
    expect(requestCalls(host.request, "chat.send")).toEqual([]);
    expect(getControlUiSendTiming(admittedRunId)).toBeNull();
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => resolve());
    });

    // Hiding the tab after the pre-dispatch failure must record send:error and never a bogus send:abandoned.
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
    expect(recorded.some((s) => s.interaction === "send" && s.outcome === "error")).toBe(true);
    expect(recorded.some((s) => s.interaction === "send" && s.outcome === "abandoned")).toBe(false);
  } finally {
    Reflect.deleteProperty(document, "visibilityState");
    stopTiming();
    patch.resolve(createResolvedModelPatch(model, "openai"));
    await Promise.allSettled([selection, send]);
  }
});

it("cancels send timing without recording error when the user removes a waiting-model message", async () => {
  const patch = createDeferred<SessionsPatchResult>();
  const initial = createSessionsListResult({ model: "gpt-5", modelOverrideSource: "user" });
  initial.sessions[0]!.sessionId = "main";
  const host = modelHost({
    currentSessionId: "main",
    chatMessage: "Cancel while model switch is pending",
    requestHandlers: {
      "sessions.patch": () => patch.promise,
      "sessions.list": initial,
      "chat.send": { status: "started" },
    },
  });
  await host.sessions.refresh({ agentId: "main", force: true });

  const recorded: Array<{ interaction?: string; outcome?: string }> = [];
  const fakeGateway = {
    snapshot: {
      phase: "connected",
      client: {
        request: async (method: string, params?: unknown) => {
          if (method === CONTROL_UI_INTERACTIONS_METHOD && params && typeof params === "object") {
            const samples = (
              params as { samples?: Array<{ interaction?: string; outcome?: string }> }
            ).samples;
            if (Array.isArray(samples)) {
              recorded.push(...samples);
            }
          }
          return { accepted: 1 };
        },
      },
      hello: {
        features: { methods: [CONTROL_UI_INTERACTIONS_METHOD] },
        auth: { role: "operator", scopes: ["operator.write"] },
      },
    },
    connectionRevision: 1,
    subscribe: () => () => {},
  } as unknown as Parameters<typeof startControlUiInteractionTiming>[0];
  const stopTiming = startControlUiInteractionTiming(
    fakeGateway,
    { getState: () => ({ location: { pathname: "/chat/main" } }), subscribe: () => () => {} },
    "",
    () => true,
  );
  let admittedRunId = "";
  const selection = switchChatModel(host, `openai/${model}`);
  const send = handleSendChat(host, undefined, {
    onOutboxAdmitted: ({ runId }) => {
      admittedRunId = runId;
    },
  });
  try {
    await waitForFast(() => expect(host.chatQueue[0]?.sendState).toBe("waiting-model"));
    expect(admittedRunId).not.toBe("");
    expect(getControlUiSendTiming(admittedRunId)).not.toBeNull();
    expect(removeQueuedMessage(host, host.chatQueue[0]!.id, { discard: true })).toBe("removed");
    expect(getControlUiSendTiming(admittedRunId)).toBeNull();
    patch.resolve(createResolvedModelPatch(model, "openai"));
    await expect(selection).resolves.toBe(true);
    await expect(send).resolves.toBe(false);
    expect(requestCalls(host.request, "chat.send")).toEqual([]);
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => resolve());
    });
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
    expect(recorded.filter((s) => s.interaction === "send")).toEqual([]);
  } finally {
    Reflect.deleteProperty(document, "visibilityState");
    stopTiming();
    patch.resolve(createResolvedModelPatch(model, "openai"));
    await Promise.allSettled([selection, send]);
  }
});
