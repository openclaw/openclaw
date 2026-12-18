// @vitest-environment node
import { GatewayProtocolRequestTimeoutError } from "@openclaw/gateway-client/browser";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import * as dialogs from "../../components/confirm-dialog.ts";
import { sessionsResult } from "../../lib/sessions/session-capability.test-support.ts";
import { trackDictationTurn } from "./chat-dictation-recovery.ts";
import { createDictationAudio } from "./chat-dictation.test-support.ts";
import { hasPendingDictationTurn, settleDictationTurn } from "./chat-dictation.ts";
import { handleChatGatewayEvent } from "./chat-gateway.ts";
import { loadChatHistory } from "./chat-history.ts";
import { makeChatHost } from "./chat-host.test-support.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { reconcilePendingInputPage } from "./chat-pending-inputs.ts";
import { resumeStoredChatOutboxes, retryQueuedChatMessage } from "./chat-send-actions.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import { selectChatInputDisplay } from "./history-merge.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";
import {
  reconcileChatRunAfterSessionStatePublication,
  reconcileChatRunFromSessionRow,
  reconcileChatRunLifecycle,
} from "./run-lifecycle.ts";

useChatSendBrowserFixture();

it.each(
  (["error", "final", "volatile"] as const).flatMap((scenario) =>
    [false, true].map((opaque) => ({ scenario, opaque })),
  ),
)(
  "settles background $scenario dictation before returning (opaque: $opaque)",
  async ({ scenario, opaque }) => {
    const state = scenario === "volatile" ? "error" : scenario;
    const dictationAudio = createDictationAudio();
    const send = vi
      .fn()
      .mockResolvedValueOnce({ status: "started", runId: "accepted" })
      .mockResolvedValue({ status: "started" });
    const sessionKey = opaque ? "agent:main:main:thread:$Ab" : `agent:main:dictation-${state}`;
    const sibling = opaque ? "agent:main:main:thread:$ab" : "agent:main:b";
    const host = makeChatHost({
      sessionKey,
      agentsList: { defaultId: "main", mainKey: "main", scope: "per-sender", agents: [] },
      chatMessage: "Original words",
      requestHandlers: { "chat.dictationSupport": { supported: true }, "chat.send": send },
    });
    await handleSendChat(host, undefined, { dictationAudio });
    expect(send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ sessionKey, dictationAudio: { wavBase64: "clip" } }),
    );
    const owner = chatOutboxOwner(host);
    host.sessionKey = sibling;
    host.chatRunId = null;
    host.chatMessage = "B draft";
    host.chatError = "B notice";
    owner.syncHost(host);
    if (scenario === "volatile") {
      vi.spyOn(sessionStorage, "setItem").mockImplementation(() => {
        throw new DOMException("Storage full", "QuotaExceededError");
      });
    }
    if (opaque) {
      settleDictationTurn(host, { sessionKey: sibling, runId: "accepted", outcome: "done" });
      expect(hasPendingDictationTurn(host, "accepted")).toBe(true);
    }
    const terminal = { sessionKey, runId: "accepted", state };
    handleChatGatewayEvent(host, terminal);
    handleChatGatewayEvent(host, terminal);
    expect(host.chatMessage).toBe("B draft");
    expect(host.chatError).toBe("B notice");
    expect(host.chatQueue).toEqual([]);
    host.sessionKey = sessionKey;
    host.chatMessage = "";
    host.chatError = null;
    owner.syncHost(host);
    reconcileChatRunLifecycle(host, { runId: terminal.runId, outcome: "interrupted" });
    expect(host.chatMessage).toBe("");
    expect(host.chatError).toBeNull();
    await resumeStoredChatOutboxes(host);
    expect(send).toHaveBeenCalledTimes(1);
    if (state === "final") {
      expect(host.chatQueue).toEqual([]);
      return;
    }
    expect(host.chatQueue).toMatchObject([
      {
        text: "Original words",
        sendState: "failed",
        sendError: expect.stringContaining("again as text"),
      },
    ]);
    const row = expectDefined(host.chatQueue[0], "failed row");
    if (opaque) {
      expect(row).toMatchObject({ sessionKey: sibling, routingSessionKey: sessionKey });
      expect(owner.locate(host, row.id)?.scope.sessionKey).toBe(sibling);
    }
    expect(row).not.toHaveProperty("dictationAudio");
    reconcileOriginalMessage(host, terminal.runId);
    expect(send).toHaveBeenCalledTimes(1);
    await retryQueuedChatMessage(host, row.id, { source: "user" });
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]?.[0]).toMatchObject({ sessionKey, message: "Original words" });
    expect(send.mock.calls[1]?.[0]).not.toHaveProperty("dictationAudio");
  },
);

it.each(["account", "reset"])(
  "discards stale background text after an account change or reset: %s",
  (change) => {
    const sessionKey = `agent:main:dictation-${change}`;
    const host = makeChatHost({ sessionKey, currentSessionId: "original", requestHandlers: {} });
    trackDictationTurn(host, "run", sessionKey, undefined, "Old text");
    host.sessionKey = "agent:main:elsewhere";
    if (change === "account") {
      Object.defineProperty(host.client, "recoveryScope", { value: "another-account" });
    } else {
      host.sessionsResult = sessionsResult([
        { key: sessionKey, kind: "direct", updatedAt: 1, sessionId: "replacement" },
      ]);
    }
    handleChatGatewayEvent(host, { sessionKey, runId: "run", state: "error" });
    host.sessionKey = sessionKey;
    chatOutboxOwner(host).syncHost(host);
    expect(host.chatMessage).toBe("");
    expect(host.chatQueue).toEqual([]);
  },
);

it("ignores another agent's terminal and preserves a newer draft on failure", () => {
  const sessionKey = "agent:main:dictation-edit";
  const host = makeChatHost({
    sessionKey,
    chatMessage: "New draft",
    chatRunId: "run",
    requestHandlers: {},
  });
  trackDictationTurn(host, "run", sessionKey, undefined, "Previous text");
  handleChatGatewayEvent(host, { sessionKey, agentId: "different", runId: "run", state: "final" });
  handleChatGatewayEvent(host, { sessionKey, agentId: "main", runId: "run", state: "aborted" });
  expect(host.chatMessage).toBe("New draft");
  expect(host.chatQueue).toMatchObject([{ text: "Previous text", sendState: "failed" }]);
  const owner = chatOutboxOwner(host);
  const row = expectDefined(host.chatQueue[0], "failed row");
  const { scope } = expectDefined(owner.locate(host, row.id), "recovery scope");
  const pending = owner.admissions.beginRequest(host, scope, "other-send");
  try {
    owner.remove(host, row.id, { discard: true });
    expect(host.chatQueue).toEqual([]);
    expect(pending.signal.aborted).toBe(false);
  } finally {
    pending.release();
  }
});

function reconcileOriginalMessage(host: ReturnType<typeof makeChatHost>, runId: string) {
  const row = expectDefined(host.chatQueue[0], "failed row");
  host.chatMessages = [
    {
      role: "user",
      content: row.text,
      __openclaw: { id: "original", seq: 1, idempotencyKey: `${runId}:user` },
    },
  ];
  const page = reconcilePendingInputPage(host, undefined);
  expect(selectChatInputDisplay(host.chatMessages, host.chatQueue, page.items).queue).toEqual([
    row,
  ]);
}

it("keeps text beside a newer draft when history confirms a send with a lost acknowledgement", async () => {
  const send = vi.fn().mockResolvedValue({ status: "started" });
  const host = makeChatHost({
    chatMessage: "Original words",
    requestHandlers: { "chat.dictationSupport": { supported: true }, "chat.send": send },
  });
  send.mockImplementationOnce(async () => {
    host.chatMessage = "Newer draft";
    throw new GatewayProtocolRequestTimeoutError({
      method: "chat.send",
      timeoutMs: 30000,
      requestSent: true,
    });
  });
  await handleSendChat(host, undefined, { dictationAudio: createDictationAudio() });
  const original = send.mock.calls[0]?.[0];
  expect(original).toMatchObject({
    dictationAudio: { wavBase64: "clip" },
    idempotencyKey: expect.any(String),
  });
  reconcileOriginalMessage(host, original.idempotencyKey);
  await resumeStoredChatOutboxes(host);
  expect(send).toHaveBeenCalledTimes(1);
  expect(host.chatMessage).toBe("Newer draft");
  const row = expectDefined(host.chatQueue[0], "failed row");
  expect(row).toMatchObject({ text: "Original words", sendState: "failed" });
  await retryQueuedChatMessage(host, row.id, { source: "user" });
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[1]?.[0]).toMatchObject({ message: "Original words" });
  expect(send.mock.calls[1]?.[0]).not.toHaveProperty("dictationAudio");
  expect(host.chatMessage).toBe("Newer draft");
});

it.each(["final", "error"] as const)(
  "does not infer delivery from an idle snapshot before %s",
  (state) => {
    const sessionKey = "agent:main:idle";
    const runId = "finishing";
    const host = makeChatHost({
      sessionKey,
      chatRunId: runId,
      chatMessage: "",
      requestHandlers: {},
    });
    trackDictationTurn(host, runId, sessionKey, undefined, "Original words");
    reconcileChatRunFromSessionRow(host, {
      key: sessionKey,
      kind: "direct",
      updatedAt: 1,
      hasActiveRun: false,
    });
    expect(host.chatMessage).toBe("");
    expect(host.chatError).toBeFalsy();
    handleChatGatewayEvent(host, { sessionKey, runId, state });
    expect(host.chatMessage).toBe(state === "error" ? "Original words" : "");
    expect(host.chatQueue).toEqual([]);
  },
);

it.each(["failed", "timeout", "interrupted", "done"] as const)(
  "settles acknowledged dictation once from %s history after an idle snapshot",
  async (status) => {
    const idle = {
      key: "agent:main:history",
      kind: "direct",
      updatedAt: 1,
      hasActiveRun: false,
      lastRunId: status === "done" ? "accepted" : undefined,
    } as const;
    const terminal = { ...idle, updatedAt: 2, lastRunId: "accepted", status };
    const send = vi.fn().mockResolvedValue({ status: "started", runId: terminal.lastRunId });
    const host = makeChatHost({
      sessionKey: idle.key,
      chatMessage: "Original words",
      requestHandlers: {
        "chat.dictationSupport": { supported: true },
        "chat.send": send,
        "chat.history": { messages: [], sessionInfo: terminal },
      },
    });
    await handleSendChat(host, undefined, { dictationAudio: createDictationAudio() });
    expect(host.chatRunId).toBe(terminal.lastRunId);
    host.sessionsResult = sessionsResult([idle]);
    reconcileChatRunFromSessionRow(host, idle, { publishRunStatus: false });
    reconcileChatRunAfterSessionStatePublication(host);
    expect(host).toMatchObject({ chatRunId: null, chatStream: null, chatMessage: "" });
    expect(host.chatQueue).toEqual([]);

    await loadChatHistory(host, { deferBranches: true });
    expect(host.chatMessage).toBe(status === "done" ? "" : "Original words");
    if (status !== "done") {
      expect(host.chatError).toContain("again as text");
    }
    host.chatMessage = "New draft";
    reconcileChatRunFromSessionRow(host, { ...terminal, status: "failed" });
    expect(host.chatMessage).toBe("New draft");
    expect(host.chatQueue).toEqual([]);
    expect(send).toHaveBeenCalledTimes(1);
  },
);

it.each(["active", "status-only", "idle", "message-first", "unrelated"] as const)(
  "uses only the matching durable assistant terminal without a row run ID (%s)",
  async (scenario) => {
    const sessionKey = "agent:main:terminal";
    const runId = "accepted";
    const active = scenario === "active" || scenario === "status-only";
    const idle = {
      key: sessionKey,
      kind: "direct",
      updatedAt: 1,
      hasActiveRun: scenario === "status-only" ? undefined : false,
    } as const;
    let confirmed = scenario !== "message-first";
    const host = makeChatHost({
      sessionKey,
      currentSessionId: "session",
      chatDisplayedLeafEntryId: "previous",
      chatMessage: "Original words",
      requestHandlers: {
        "chat.dictationSupport": { supported: true },
        "chat.send": { status: "started", runId },
        "chat.history": () => ({
          sessionInfo: {
            ...idle,
            sessionId: "session",
            activeLeafEntryId: "assistant-final",
            status: confirmed ? "done" : undefined,
          },
          messages: [
            {
              role: "assistant",
              content: "Completed",
              __openclaw: {
                runId: scenario === "unrelated" ? "other" : runId,
                runTerminal: true,
                ...(active ? { id: "terminal" } : { seq: 2 }),
              },
            },
          ],
        }),
      },
    });
    await handleSendChat(host, undefined, { dictationAudio: createDictationAudio() });
    expect(host.chatRunId).toBe(runId);
    if (!confirmed) {
      await loadChatHistory(host, { deferBranches: true });
      expect(host.chatRunId).toBeNull();
      expect(host.chatMessage).toBe("");
      confirmed = true;
    } else if (!active) {
      reconcileChatRunFromSessionRow(host, idle, { publishRunStatus: false });
    }
    await loadChatHistory(host, { deferBranches: true });
    expect(host.chatRunId).toBeNull();
    expect(host.chatMessage).toBe("");
    handleChatGatewayEvent(host, { state: "error", sessionKey, runId });
    expect(host.chatMessage).toBe(scenario === "unrelated" ? "Original words" : "");
    expect(host.chatQueue).toEqual([]);
  },
);

it.each([null, "newer"] as const)(
  "keeps a published dictation failure separate from the current draft and run (%s)",
  (chatRunId) => {
    const terminal = {
      key: "agent:main:publication",
      kind: "direct",
      updatedAt: 2,
      hasActiveRun: false,
      lastRunId: "accepted",
      status: "failed",
    } as const;
    const chatMessage = chatRunId ? "" : "New draft";
    const chatStream = chatRunId ? "New reply" : null;
    const host = makeChatHost({
      sessionKey: terminal.key,
      currentSessionId: "current",
      chatMessage,
      chatRunId,
      chatStream,
      requestHandlers: {},
    });
    trackDictationTurn(host, terminal.lastRunId, terminal.key, undefined, "Original words");
    for (const row of [
      { ...terminal, key: "agent:main:other" },
      { ...terminal, agentId: "other" },
      { ...terminal, sessionId: "other" },
      { ...terminal, lastRunId: "other" },
      { ...terminal, hasActiveRun: true },
      { ...terminal, status: "running" },
      { ...terminal, status: "queued" },
    ] as const) {
      host.sessionsResult = sessionsResult([row]);
      reconcileChatRunAfterSessionStatePublication(host);
    }
    expect(host.chatQueue).toEqual([]);
    host.sessionsResult = sessionsResult([terminal]);
    expect(reconcileChatRunAfterSessionStatePublication(host)).toBe(false);
    expect(reconcileChatRunAfterSessionStatePublication(host)).toBe(false);
    expect(host).toMatchObject({ chatMessage, chatRunId, chatStream });
    expect(host.chatQueue).toMatchObject([{ text: "Original words", sendState: "failed" }]);
  },
);

function savedFailure(runId: string, kind: string) {
  return {
    role: "custom",
    customType: "run-failed-before-reply",
    content: "Request failed",
    __openclaw: { id: `failure-${runId}`, runId },
    openclawRunError: {
      runId,
      summary: "Request failed",
      cause: { provider: "fixture", providerRuntimeFailureKind: kind },
    },
  };
}

it.each(["assistant", "failure notice"] as const)(
  "does not restore a delivered dictation from a later %s while its receipt is delayed",
  async (later) => {
    const sessionKey = "agent:main:delayed-receipt";
    const first = "accepted";
    const second = "failed";
    let received = false;
    const host = makeChatHost({
      sessionKey,
      currentSessionId: "session",
      chatRunId: later === "assistant" ? first : null,
      chatMessage: "",
      requestHandlers: {
        "chat.history": () => ({
          sessionInfo: {
            key: sessionKey,
            kind: "direct",
            sessionId: "session",
            updatedAt: 2,
            hasActiveRun: false,
            status: "failed",
            lastRunError: "Only the second turn failed",
          },
          messages: [
            {
              role: "user",
              content: "Delivered words",
              idempotencyKey: `${first}:user`,
              __openclaw: { id: "original", dictationAudioSent: received },
            },
            {
              role: "assistant",
              content: "Done",
              __openclaw: { id: "answer", runId: first, runTerminal: true },
            },
            later === "assistant"
              ? {
                  role: "assistant",
                  stopReason: "error",
                  __openclaw: { id: "error", runId: second, runTerminal: true },
                }
              : savedFailure(second, "dictation_too_large"),
          ],
        }),
      },
    });
    trackDictationTurn(host, first, sessionKey, undefined, "Delivered words");
    await loadChatHistory(host, { deferBranches: true });
    expect(host).toMatchObject({ chatRunId: null, chatMessage: "", chatQueue: [] });
    expect(host.chatRunError?.runId).not.toBe(first);

    received = true;
    await loadChatHistory(host, { deferBranches: true });
    handleChatGatewayEvent(host, { sessionKey, runId: first, state: "error" });
    expect(host).toMatchObject({ chatMessage: "", chatQueue: [] });
  },
);

it.each(["later-success", "no-row-id", "newer-active"] as const)(
  "recovers only an earlier dictation’s own durable failure (%s)",
  async (scenario) => {
    const sessionKey = "agent:main:missed";
    const newer = scenario === "newer-active";
    const failed = savedFailure("first", "dictation_context_too_large");
    const imported = savedFailure("imported", "dictation_too_large");
    const host = makeChatHost({
      sessionKey,
      chatMessage: "Unsent words",
      chatRunId: newer ? "second" : null,
      chatStream: newer ? "Working" : null,
      requestHandlers: {
        "chat.history": {
          sessionInfo: {
            key: sessionKey,
            kind: "direct",
            updatedAt: 2,
            hasActiveRun: newer,
            activeRunIds: newer ? ["second"] : [],
            lastRunId: scenario === "later-success" ? "second" : undefined,
            status: newer ? "running" : scenario === "later-success" ? "done" : "failed",
          },
          inFlightRun: newer ? { runId: "second", text: "Working" } : undefined,
          messages: [
            { ...imported, __openclaw: { ...imported["__openclaw"], importedFrom: "external" } },
            failed,
            ...(scenario === "later-success"
              ? [
                  {
                    role: "assistant",
                    content: "OK",
                    __openclaw: { id: "done", runId: "second", runTerminal: true },
                  },
                ]
              : []),
          ],
        },
      },
    });
    trackDictationTurn(host, "first", sessionKey, undefined, "Earlier words");
    trackDictationTurn(host, "imported", sessionKey, undefined, "Not this turn");
    await loadChatHistory(host, { deferBranches: true });
    await loadChatHistory(host, { deferBranches: true });
    expect(host.chatQueue).toMatchObject([
      {
        text: "Earlier words",
        sendState: "failed",
        sendError: expect.stringContaining("too large even without audio"),
      },
    ]);
    expect(host.chatMessage).toBe("Unsent words");
    expect(host.chatRunId).toBe(newer ? "second" : null);
  },
);

it("retires an earlier accepted recording by its own confirmed receipt, not a later run’s status", async () => {
  const sessionKey = "agent:main:receipt";
  const host = makeChatHost({
    sessionKey,
    chatMessage: "",
    requestHandlers: {
      "chat.history": {
        sessionInfo: {
          key: sessionKey,
          kind: "direct",
          updatedAt: 3,
          lastRunId: "second",
          status: "failed",
          hasActiveRun: false,
        },
        messages: [
          {
            role: "user",
            content: "Same words",
            idempotencyKey: "first:user",
            __openclaw: { id: "accepted", dictationAudioSent: true },
          },
          {
            role: "user",
            content: "Same words",
            idempotencyKey: "other:user",
            __openclaw: { id: "not-accepted" },
          },
        ],
      },
    },
  });
  trackDictationTurn(host, "first", sessionKey, undefined, "Same words");
  trackDictationTurn(host, "other", sessionKey, undefined, "Same words");
  await loadChatHistory(host, { deferBranches: true });
  handleChatGatewayEvent(host, { sessionKey, runId: "first", state: "error" });
  expect(host.chatMessage).toBe("");
  handleChatGatewayEvent(host, { sessionKey, runId: "other", state: "error" });
  expect(host.chatMessage).toBe("Same words");
});

it.each(["live", "history", "discarded"])(
  "corrects two queued failures independently in reverse order via %s",
  async (source) => {
    const sessionKey = "agent:main:ordered";
    const row = {
      key: sessionKey,
      kind: "direct",
      updatedAt: 2,
      status: "failed",
      hasActiveRun: false,
    } as const;
    const messages: ReturnType<typeof savedFailure>[] = [];
    const host = makeChatHost({
      sessionKey,
      chatMessage: "Working draft",
      requestHandlers: {
        "chat.history": () => ({
          sessionInfo: { ...row, lastRunId: "second" },
          messages: [...messages],
        }),
      },
    });
    for (const runId of ["first", "second"]) {
      trackDictationTurn(host, runId, sessionKey, undefined, `Draft ${runId}`);
      reconcileChatRunFromSessionRow(host, { ...row, lastRunId: runId });
    }
    const ids = host.chatQueue.map((item) => item.id);
    if (source === "discarded") {
      chatOutboxOwner(host).remove(host, expectDefined(ids[0], "first failure"), { discard: true });
    }
    const notify = async (runId: string, kind: string) => {
      if (source === "live") {
        handleChatGatewayEvent(host, {
          sessionKey,
          runId,
          state: "error",
          errorDetail: { providerRuntimeFailureKind: kind },
        });
      } else {
        messages.unshift(savedFailure(runId, kind));
        await loadChatHistory(host, { deferBranches: true });
      }
    };
    await notify("second", "dictation_too_large");
    if (source !== "discarded") {
      expect(host.chatQueue[0]?.sendError).toContain("wasn’t confirmed");
    }
    await notify("first", "dictation_context_too_large");
    expect(host.chatQueue).toMatchObject([
      ...(source === "discarded"
        ? []
        : [
            {
              id: ids[0],
              text: "Draft first",
              sendError: expect.stringContaining("too large even without audio"),
            },
          ]),
      { id: ids[1], text: "Draft second", sendError: expect.stringContaining("didn’t fit") },
    ]);
    expect(host.chatMessage).toBe("Working draft");
  },
);

it.each([
  ["dictation_too_large", "didn’t fit", "live"],
  ["dictation_context_too_large", "too large even without audio", "live"],
  ["dictation_too_large", "didn’t fit", "history"],
  ["dictation_context_too_large", "too large even without audio", "history"],
  ["dictation_context_too_large", "too large even without audio", "row-first"],
  ["dictation_too_large", "didn’t fit", "queued"],
  ["dictation_too_large", "New warning", "superseded"],
  ["dictation_context_too_large", "again as text", "unrelated"],
] as const)(
  "keeps a %s rejection distinct from an uncertain delivery (%s, %s)",
  async (kind, reason, source) => {
    const send = vi.fn().mockResolvedValue({ status: "started", runId: "large" });
    const sessionKey = "agent:main:oversized";
    const runId = source === "unrelated" ? "unrelated" : "large";
    const sessionInfo = {
      key: sessionKey,
      kind: "direct",
      hasActiveRun: false,
      lastRunId: "large",
      status: "failed",
      updatedAt: 2,
    } as const;
    const host = makeChatHost({
      sessionKey,
      chatMessage: "Original words",
      requestHandlers: {
        "chat.dictationSupport": { supported: true },
        "chat.send": send,
        "chat.history": {
          sessionInfo,
          messages: [savedFailure(runId, kind)],
        },
      },
    });
    await handleSendChat(host, undefined, { dictationAudio: createDictationAudio() });
    if (source === "live") {
      handleChatGatewayEvent(host, {
        state: "error",
        sessionKey,
        runId,
        errorDetail: { providerRuntimeFailureKind: kind },
      });
    } else if (source === "row-first" || source === "queued" || source === "superseded") {
      if (source === "queued") {
        host.chatMessage = "New draft";
      }
      reconcileChatRunFromSessionRow(host, sessionInfo, { publishRunStatus: false });
      if (source === "superseded") {
        host.chatError = host.lastError = "New warning";
      }
      host.chatMessage = "New draft";
      await loadChatHistory(host, { deferBranches: true });
      await loadChatHistory(host, { deferBranches: true });
      expect(host.chatMessage).toBe("New draft");
      expect(send).toHaveBeenCalledTimes(1);
      if (source === "queued") {
        expect(host.chatQueue).toMatchObject([
          {
            text: "Original words",
            sendState: "failed",
            sendError: expect.stringContaining(reason),
          },
        ]);
      } else {
        expect(host.chatError).toContain(reason);
        expect(host.chatQueue).toEqual([]);
      }
      return;
    } else {
      reconcileChatRunFromSessionRow(
        host,
        { key: sessionKey, kind: "direct", updatedAt: 1, hasActiveRun: false },
        { publishRunStatus: false },
      );
      await loadChatHistory(host, { deferBranches: true });
    }
    expect(host.chatMessage).toBe("Original words");
    expect(host.chatError).toContain(reason);
    await resumeStoredChatOutboxes(host);
    expect(send).toHaveBeenCalledTimes(1);
    await handleSendChat(host);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]?.[0]).not.toHaveProperty("dictationAudio");
  },
);

it("does not accept an oversized text send after leaving its chat", async () => {
  const choice = createDeferred<boolean>();
  const dialog = vi.spyOn(dialogs, "showConfirmDialog").mockReturnValue(choice.promise);
  const send = vi.fn();
  const host = makeChatHost({
    chatMessage: "Original words",
    requestHandlers: {
      "chat.dictationSupport": { supported: true, maxRequestBytes: 4 },
      "chat.send": send,
    },
  });
  const sessionKey = host.sessionKey;
  const sending = handleSendChat(host, undefined, { dictationAudio: createDictationAudio() });
  await vi.waitFor(() => expect(dialog).toHaveBeenCalledOnce());
  expect(host.chatSending).toBeFalsy();
  expect(send).not.toHaveBeenCalled();
  const owner = chatOutboxOwner(host);
  host.sessionKey = "agent:main:another";
  host.chatMessage = "Another draft";
  owner.syncHost(host);
  choice.resolve(true);
  await sending;
  expect(host.chatMessage).toBe("Another draft");
  expect(host.chatQueue).toEqual([]);
  host.sessionKey = sessionKey;
  host.chatMessage = "";
  owner.syncHost(host);
  await resumeStoredChatOutboxes(host);
  expect(host.chatQueue).toMatchObject([{ text: "Original words", sendState: "failed" }]);
  expect(send).not.toHaveBeenCalled();
  owner.remove(host, expectDefined(host.chatQueue[0], "original draft").id, { discard: true });
});
