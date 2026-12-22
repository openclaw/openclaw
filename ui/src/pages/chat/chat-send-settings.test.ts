/* @vitest-environment jsdom */

import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { SessionsListResult, SessionsPatchResult } from "../../api/types.ts";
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
import { resumeChatQueue, steerQueuedChatMessage } from "./chat-send-actions.ts";
import { chatOutboxDrainDependencies } from "./chat-send-delivery.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import { switchChatModel } from "./chat-session.ts";
import { patchChatSessionSettings, getPendingChatPickerPatch } from "./chat-settings-patches.ts";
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
  "sends once the picker change is confirmed, before its roster refresh settles with %s",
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
      await waitForFast(() =>
        expectRpc(
          host.request,
          "chat.send",
          expect.objectContaining({ message: "use my confirmed model" }),
        ),
      );
      expect(getPendingChatPickerPatch(host, host.sessionKey)).toBeUndefined();
      expect(host.chatModelSwitchPromises).toEqual({});
      later = host.sessions.refresh({ force: true, backgroundHydrate: true });
      if (outcome === "failure") {
        reconciliation.reject(new Error("Roster refresh unavailable"));
      } else {
        reconciliation.resolve(result);
      }
      await waitForFast(() => expect(list).toHaveBeenCalledTimes(3));
      await expect(selection).resolves.toBe(true);
      await send;
      expect(requestCalls(host.request, "chat.send")).toHaveLength(1);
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

it("sends after the last of two model changes is confirmed while both roster refreshes hang", async () => {
  const lastModel = "gpt-5.6-sol";
  const patches = [createDeferred<SessionsPatchResult>(), createDeferred<SessionsPatchResult>()];
  const reconciliation = createDeferred<SessionsListResult>();
  const initial = createSessionsListResult({ model: "gpt-5", modelOverrideSource: "user" });
  initial.sessions[0]!.sessionId = "main";
  const rosters = [initial];
  const patch = vi.fn(() => patches[patch.mock.calls.length - 1]!.promise);
  const host = modelHost({
    requestHandlers: {
      "sessions.patch": patch,
      "sessions.list": () => rosters.shift() ?? reconciliation.promise,
      "chat.send": { status: "started" },
    },
    chatMessage: "use my last model",
  });
  await host.sessions.refresh({ agentId: "main", force: true });
  const first = switchChatModel(host, `openai/${model}`);
  const second = switchChatModel(host, `openai/${lastModel}`);
  const send = handleSendChat(host, undefined, undefined, new Event("submit"));
  try {
    await waitForFast(() => expect(host.chatQueue[0]?.sendState).toBe("waiting-model"));
    expect(patch).toHaveBeenCalledTimes(1);
    patches[0]!.resolve(createResolvedModelPatch(model, "openai"));
    await waitForFast(() => expect(patch).toHaveBeenCalledTimes(2));
    expect(requestCalls(host.request, "chat.send")).toHaveLength(0);
    patches[1]!.resolve(createResolvedModelPatch(lastModel, "openai"));
    await waitForFast(() => expect(requestCalls(host.request, "chat.send")).toHaveLength(1));
    expect(
      requestCalls(host.request, "sessions.patch").map(
        ([, params]) => (params as { model?: string }).model,
      ),
    ).toEqual([`openai/${model}`, `openai/${lastModel}`]);
    reconciliation.resolve(createSessionsListResult({ model: lastModel }));
    await Promise.all([first, second, send]);
    expect(host.sessions.state.result?.sessions[0]?.model).toBe(lastModel);
    expect(host.sessions.state.modelOverrides.main).toBeUndefined();
    expect(requestCalls(host.request, "chat.send")).toHaveLength(1);
  } finally {
    patches[0]!.resolve(createResolvedModelPatch(model, "openai"));
    patches[1]!.resolve(createResolvedModelPatch(lastModel, "openai"));
    reconciliation.resolve(createSessionsListResult({ model: lastModel }));
    await Promise.allSettled([first, second, send]);
  }
});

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

it("restores a draft only for the failed picker session", async () => {
  const patch = createDeferred<SessionsPatchResult>();
  const host = modelHost({
    requestHandlers: { "sessions.patch": () => patch.promise },
    chatMessage: "retry this draft",
  });
  const change = patchChatSessionSettings(host, host.sessionKey, { fastMode: true });
  expect(getPendingChatPickerPatch(host, "agent:main:other")).toBeUndefined();
  const send = handleSendChat(host);
  await waitForFast(() => expect(host.chatQueue[0]?.sendState).toBe("waiting-model"));
  patch.reject(new Error("Connection closed"));
  await expect(change).rejects.toThrow("Connection closed");
  await send;
  expect(requestCalls(host.request, "chat.send")).toEqual([]);
  expect(host.chatQueue).toEqual([]);
  expect(host.chatMessage).toBe("retry this draft");
});
