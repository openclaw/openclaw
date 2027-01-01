/* @vitest-environment jsdom */
import { GatewayProtocolRequestTimeoutError } from "@openclaw/gateway-client/browser";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type {
  ChatInputReceipts,
  ChatPendingInputsPage,
} from "../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { listStoredChatOutboxes } from "../../lib/chat/outbox-store-projection.ts";
import { captureChatOutboxAdmission } from "../../lib/chat/outbox-store.ts";
import { flush } from "../../test-helpers/solid-settle.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import { handleChatGatewayEvent } from "./chat-gateway.ts";
import { getChatHistoryLoadState } from "./chat-history-state.ts";
import { loadChatHistory } from "./chat-history.ts";
import { makeChatHost, requestCalls } from "./chat-host.test-support.ts";
import { admitQueuedMessageForSession } from "./chat-outbox-admission.test-support.ts";
import { buildPendingInputItems } from "./chat-pending-input-presentation.ts";
import {
  input,
  makeChatPageHost,
  page,
  sessionId,
  sessionKey,
} from "./chat-pending-inputs.test-support.ts";
import {
  applyChatPendingInputs,
  clearChatPendingInputs,
  getChatPendingInputs,
  loadChatPendingInputs,
  loadOwnCancelledInputs,
  mutateChatPendingInput,
  readChatInputRunIds,
  reconcileQueuedInputs,
  requestPendingInputPage,
} from "./chat-pending-inputs.ts";
import { steerQueuedChatMessage } from "./chat-send-actions.ts";
import { retireDeliveredQueuedUserTurn } from "./chat-send-support.ts";
import { handlePageGatewayEvent } from "./chat-state-events.test-support.ts";
import { untimedMessage } from "./chat-thread-fixtures.test-support.ts";
import { resetChatViewState } from "./chat-view-state.test-support.ts";
import { keydownComposer, renderChatView } from "./chat-view.test-helpers.ts";
import {
  installTranscriptDomMocks,
  resetTranscriptTestDom,
} from "./components/chat-transcript.test-support.ts";
import { hasDirectSessionRun } from "./run-lifecycle.ts";
import { cacheChatSessionSnapshot, setChatHistoryCursor } from "./session-message-cache.ts";

beforeEach(() => {
  installTranscriptDomMocks();
  vi.stubGlobal("sessionStorage", createStorageMock());
});
afterEach(() => {
  resetChatViewState();
  resetTranscriptTestDom();
});

function queuedInput(id: string, acceptedAt: number, messageId?: string, runId = id) {
  return {
    ...input,
    id,
    runId,
    acceptedAt,
    state: "queued",
    queued: true,
    message: { role: "user", content: id, ...(messageId ? { __openclaw: { id: messageId } } : {}) },
  } satisfies ChatPendingInputsPage["items"][number];
}

function makeHost(history: unknown, overrides: Parameters<typeof makeChatHost>[0] = {}) {
  return makeChatHost({
    sessionKey,
    currentSessionId: sessionId,
    requestHandlers: { "chat.history": history },
    ...overrides,
  });
}

function retainedSource(id: string, sendRunId = id): ChatQueueItem {
  return {
    id,
    sendRunId,
    sessionKey,
    sessionId,
    text: "Retained payload",
    createdAt: 100,
    sendAttempts: 1,
    sendState: "waiting-reconnect",
  };
}

async function queueText(host: Parameters<typeof loadChatHistory>[0]) {
  const container = renderChatView({
    historyState: host,
    sessionKey,
    messages: host.chatMessages,
  });
  await vi.dynamicImportSettled();
  flush();
  return Array.from(container.querySelectorAll(".chat-queue__item"))
    .filter((row) => !row.textContent?.includes("Steering…"))
    .map((row) => row.querySelector(".chat-queue__text")?.textContent);
}

function makeQueueShelfHost(
  pendingPage: (before?: number) => ChatPendingInputsPage | Promise<ChatPendingInputsPage>,
) {
  return makeChatHost({
    sessionKey,
    currentSessionId: sessionId,
    chatRunId: "active-run",
    chatStream: "Working",
    requestHandlers: {
      "chat.history": async (params: { pendingBefore?: number; inputRunIds?: string[] }) => ({
        sessionId,
        pendingInputs: await pendingPage(params.pendingBefore),
        inputReceipts: params.inputRunIds?.map((runId) => ({
          runId,
          state: "pending",
          queued: true,
        })),
      }),
      "chat.steerNow": { status: "queued", reason: "busy" },
    },
  });
}

async function expectQueueShelfAndEmptyEnter(
  host: ReturnType<typeof makeQueueShelfHost>,
  expectedIds: string[],
  expectedRunId: string,
) {
  const steers: Promise<void>[] = [];
  const onSend = vi.fn();
  const pane = renderChatView({
    sessionKey,
    currentSessionId: sessionId,
    historyState: host,
    runActive: true,
    runId: host.chatRunId,
    stream: host.chatStream,
    canAbort: true,
    canSteerNow: true,
    mobileComposer: false,
    onQueueSteer: (id) => {
      steers.push(steerQueuedChatMessage(host, id));
    },
    onSend,
  });
  await vi.dynamicImportSettled();
  flush();
  const rows = pane.querySelectorAll("[data-chat-queue-item]");
  expect
    .soft(Array.from(rows, (row) => row.getAttribute("data-chat-queue-item")))
    .toEqual(expectedIds.map((id) => `pending-input:${id}`));
  expect(keydownComposer(pane, "Enter").defaultPrevented).toBe(true);
  await Promise.all(steers);
  expect(onSend).not.toHaveBeenCalled();
  expect(requestCalls(host.request, "chat.send")).toHaveLength(0);
  expect(requestCalls(host.request, "chat.steerNow").map(([, params]) => params)).toEqual([
    expect.objectContaining({ sessionKey, sessionId, runId: expectedRunId, retryQueued: true }),
  ]);
}

function expectPage(
  host: Parameters<typeof getChatPendingInputs>[0],
  expected: ChatPendingInputsPage,
  before?: number,
) {
  const view = getChatPendingInputs(host);
  expect(view?.page).toEqual(expected);
  expect(view?.before).toBe(before);
  expect(view?.loading).toBe(false);
}

describe("server-owned pending input pagination", () => {
  it("settles a consumed outbox input behind a live answer without a pending page", async () => {
    vi.useFakeTimers();
    try {
      const retry = createDeferred<unknown>();
      const history = vi
        .fn()
        .mockRejectedValueOnce(
          new GatewayProtocolRequestTimeoutError({
            method: "chat.history",
            timeoutMs: 30_000,
            requestSent: true,
          }),
        )
        .mockReturnValue(retry.promise);
      const host = makeHost(history, { chatRunId: "run" });
      const admit = (id: string) =>
        expect(
          admitQueuedMessageForSession(
            host,
            captureChatOutboxAdmission(host, sessionKey),
            retainedSource(id),
          ),
        ).toBe(true);
      const stored = () => listStoredChatOutboxes(host)[0]?.queue.map((item) => item.id);
      admit("first");
      const loading = loadChatHistory(host, { deferBranches: true });
      await vi.advanceTimersByTimeAsync(60_000);
      await loading;
      expect(history).toHaveBeenCalledTimes(2);
      expect(history.mock.calls[1]![0]).toMatchObject({ inputRunIds: ["first"] });
      handleChatGatewayEvent(host, {
        sessionKey,
        runId: "run",
        state: "final",
        seq: 1,
        message: { role: "assistant", content: "Live" },
      });
      admit("later");
      expect(stored()).toEqual(["first", "later"]);
      expect(getChatPendingInputs(host)).toBeUndefined();
      retry.resolve({
        sessionInfo: { key: sessionKey, sessionId, lastRunId: "run", status: "done" },
        messages: [],
        inputReceipts: [{ runId: "first", state: "consumed", consumedByEventId: "saved" }],
      });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(stored()).toEqual(["later"]);
      expect(host.chatQueue.map((item) => item.id)).toEqual(["later"]);
      expect(host.chatMessages.at(-1)).toMatchObject({ content: "Live" });
      expect(host.request.mock.calls.some(([method]) => method === "chat.send")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["absent", "receipt", true],
    ["empty", "receipt", true],
    ["absent", "row", true],
    ["empty", "row", true],
    ["absent", "stale queued row", true],
    ["empty", "stale queued row", true],
    ["empty", "mixed queued rows", true],
    ["empty", "unqueried row", false],
    ["absent", "unqueried receipt", false],
    ["empty", "unknown", false],
    ["empty", "empty receipts", false],
    ["absent", "missing", false],
    ["empty", "pending", false],
    ["absent", "wrong session", false],
    ["empty", "stale owner", false],
    ["empty", "replaced view", false],
  ] as const)(
    "settles only a confirmed outbox cancellation behind a live answer (%s view, %s)",
    async (initial, evidence, retired) => {
      vi.useFakeTimers();
      onTestFinished(() => {
        vi.useRealTimers();
      });
      const retry = createDeferred<unknown>();
      const history = vi
        .fn()
        .mockRejectedValueOnce(
          new GatewayProtocolRequestTimeoutError({
            method: "chat.history",
            timeoutMs: 30_000,
            requestSent: true,
          }),
        )
        .mockReturnValueOnce(retry.promise);
      const host = makeHost(history, { chatRunId: "run" });
      const empty = { items: [], total: 0, queuedCount: 0 };
      if (initial === "empty") {
        applyChatPendingInputs(host, empty);
      }
      const admit = (id: string, runId: string) =>
        expect(
          admitQueuedMessageForSession(
            host,
            captureChatOutboxAdmission(host, sessionKey),
            retainedSource(id, runId),
          ),
        ).toBe(true);
      const stored = () => listStoredChatOutboxes(host)[0]?.queue.map((item) => item.id);
      admit("first", "first-run");
      const loading = loadChatHistory(host, { deferBranches: true });
      await vi.advanceTimersByTimeAsync(60_000);
      await loading;
      expect(getChatHistoryLoadState(host).phase).toBe("failed");
      expect(history.mock.calls.map(([params]) => params.inputRunIds)).toEqual([
        ["first-run"],
        ["first-run"],
      ]);
      handleChatGatewayEvent(host, {
        sessionKey,
        runId: "run",
        state: "final",
        seq: 1,
        message: { role: "assistant", content: "Live" },
      });
      admit("later", "later-run");
      expect(stored()).toEqual(["first", "later"]);
      if (evidence === "stale owner") {
        host.connectionEpoch = (host.connectionEpoch ?? 0) + 1;
      }
      if (evidence === "replaced view") {
        clearChatPendingInputs(host);
        applyChatPendingInputs(host, empty);
      }
      const selected = getChatPendingInputs(host);
      const rowOnly = evidence === "row" || evidence === "unqueried row";
      const runId = evidence.startsWith("unqueried")
        ? "later-run"
        : evidence === "unknown"
          ? "unknown-run"
          : "first-run";
      const row = queuedInput("server-input", 1, undefined, runId);
      const mixed = evidence === "mixed queued rows";
      const fresh = queuedInput("fresh", 2);
      retry.resolve({
        sessionInfo: {
          key: sessionKey,
          sessionId: evidence === "wrong session" ? "other" : sessionId,
          lastRunId: "run",
          status: "done",
        },
        messages: [],
        pendingInputs: rowOnly
          ? { items: [{ ...row, state: "cancelled", queued: undefined }], total: 1 }
          : mixed
            ? { items: [row, fresh], total: 22, queuedCount: 2, nextBefore: 21 }
            : evidence === "stale queued row"
              ? { items: [row], total: 1, queuedCount: 1 }
              : undefined,
        inputReceipts:
          rowOnly || evidence === "missing"
            ? undefined
            : evidence === "empty receipts"
              ? []
              : [
                  evidence === "pending"
                    ? { runId, state: "pending", queued: true }
                    : { runId, state: "pending", cancelled: true },
                ],
      });
      await vi.advanceTimersByTimeAsync(0);
      await vi.dynamicImportSettled();
      const expected = retired ? ["later"] : ["first", "later"];
      expect(stored()).toEqual(expected);
      expect(host.chatQueue.map((item) => item.id)).toEqual(expected);
      expect(getChatPendingInputs(host)).toBe(selected);
      if (initial === "empty") {
        expectPage(host, empty);
        expect(selected?.queuedInputs).toEqual(mixed ? [fresh] : []);
        expect(selected?.queuedCount).toBe(mixed ? 1 : 0);
      }
      if (evidence !== "wrong session" && evidence !== "stale owner") {
        expect(getChatHistoryLoadState(host).phase).toBe("idle");
      }
      expect(host.chatMessages.at(-1)).toMatchObject({ content: "Live" });
      expect(host.request.mock.calls.map(([method]) => method)).toEqual([
        "chat.history",
        "chat.history",
      ]);
    },
  );

  it.each(["empty-queue", "complete-page", "partial-page-receipts"] as const)(
    "retires consumed server queue chips outside the transcript window using %s",
    async (source) => {
      const consumed = queuedInput("Already handled while disconnected", 1);
      const retained = queuedInput("Still waiting on the server", 2);
      const replacement = queuedInput("New request from another participant", 3);
      let pendingInputs: ChatPendingInputsPage = {
        items: [consumed, retained],
        total: 2,
        queuedCount: 2,
      };
      let inputReceipts: ChatInputReceipts | undefined = undefined;
      const host = makeHost(() => ({
        sessionId,
        messages: [{ role: "assistant", content: "Recent activity only" }],
        pendingInputs,
        ...(inputReceipts ? { inputReceipts } : {}),
      }));
      await loadChatHistory(host);
      expect(await queueText(host)).toEqual([consumed.message.content, retained.message.content]);

      pendingInputs = { items: [], total: 21, nextBefore: 21, queuedCount: 2 };
      await loadChatHistory(host);
      expect(await queueText(host)).toEqual([consumed.message.content, retained.message.content]);

      pendingInputs =
        source === "empty-queue"
          ? { items: [], total: 21, nextBefore: 21, queuedCount: 0 }
          : {
              items: [replacement],
              total: source === "complete-page" ? 1 : 21,
              queuedCount: source === "complete-page" ? 1 : 2,
              ...(source === "partial-page-receipts" ? { nextBefore: 21 } : {}),
            };
      inputReceipts =
        source === "partial-page-receipts"
          ? [{ runId: retained.runId, state: "pending", queued: true }]
          : undefined;
      await loadChatHistory(host);

      expect(await queueText(host)).toEqual(
        source === "empty-queue"
          ? []
          : source === "complete-page"
            ? [replacement.message.content]
            : [retained.message.content, replacement.message.content],
      );
      expect(readChatInputRunIds(host)).not.toContain(consumed.runId);
      expect(host.request.mock.calls.some(([method]) => method === "chat.send")).toBe(false);
    },
  );

  it("refreshes every live queued input across receipt batches without reordering the shelf", async () => {
    const inputs = Array.from({ length: 51 }, (_, index) => queuedInput(`queued-${index}`, index));
    const host = makeHost(
      (params: { inputRunIds?: string[] }) => ({
        sessionId,
        messages: [],
        pendingInputs: { items: [], total: 71, nextBefore: 21 },
        inputReceipts: params.inputRunIds?.map((runId) =>
          runId === "browser-input"
            ? { runId, state: "consumed", consumedByEventId: "browser-result" }
            : {
                runId,
                state: "pending",
                ...(runId === "queued-50" ? {} : { queued: true }),
              },
        ),
      }),
      { chatQueue: [retainedSource("browser-input")] },
    );
    for (let offset = 0; offset < inputs.length; offset += 20) {
      applyChatPendingInputs(host, { items: inputs.slice(offset, offset + 20), total: 71 });
    }
    await loadChatHistory(host);
    expect((await queueText(host)).slice(0, inputs.length)).toEqual(
      inputs.map((item) => item.message.content),
    );
    await loadChatHistory(host);
    expect(await queueText(host)).toEqual(inputs.slice(0, 50).map((item) => item.message.content));
    expect(host.chatQueue).toEqual([]);
  });

  it.each([
    { kind: "own message", message: input.message, latestIds: ["latest", "earlier"] },
    {
      kind: "command result",
      message: {
        role: "user",
        content: [],
        provenance: { kind: "internal_system", sourceTool: "exec" },
      },
      latestIds: ["latest"],
    },
  ])("returns to the latest page after a revoked $kind", async ({ message, latestIds }) => {
    const revoked = { state: "cancelled", queued: undefined, endCause: "revoked" } as const;
    const earlier = { ...queuedInput("earlier", 1), ...revoked, message };
    const latest = queuedInput("latest", 2);
    const host = makeHost((params: { pendingBefore?: number }) => ({
      sessionId,
      pendingInputs: { items: [params.pendingBefore === 2 ? earlier : latest], total: 2 },
    }));
    applyChatPendingInputs(host, { items: [latest], total: 2, nextBefore: 2 });
    const ids = () => getChatPendingInputs(host)?.page.items.map((item) => item.id);
    await loadChatPendingInputs(host, 2);
    expect(ids()).toEqual(["earlier"]);
    await loadChatPendingInputs(host);
    expect(ids()).toEqual(latestIds);
  });

  it.each([
    { name: "distinct acceptedAt on one page", secondAt: 1001, split: false },
    { name: "distinct acceptedAt across two pages", secondAt: 1001, split: true },
    { name: "tied acceptedAt on one page", secondAt: 1000, split: false },
    { name: "tied acceptedAt across two pages", secondAt: 1000, split: true },
  ])("$name", async ({ secondAt, split }) => {
    const first = queuedInput("z-first", 1000, "pending:z-first", "run-A");
    const second = queuedInput("a-second", secondAt, "pending:a-second", "run-B");
    const latest = split ? { items: [second], nextBefore: 2 } : { items: [first, second] };
    const host = makeQueueShelfHost((before) => ({
      ...(before === 2 ? { items: [first] } : latest),
      total: 2,
      queuedCount: 2,
    }));
    applyChatPendingInputs(host, { items: [], total: 0, queuedCount: 0 });
    await loadChatPendingInputs(host);
    const reads = requestCalls(host.request, "chat.history");
    expect(reads).toHaveLength(split ? 2 : 1);
    expect(reads[0]?.[1]).not.toHaveProperty("pendingBefore");
    if (split) {
      expect(reads[1]?.[1]).toMatchObject({ pendingBefore: 2, inputRunIds: ["run-B"] });
    }

    await expectQueueShelfAndEmptyEnter(host, ["z-first", "a-second"], "run-A");
  });

  it("keeps the older tie first when Earlier replaces discovery at the same cursor", async () => {
    const first = queuedInput("z-first", 1000, "pending:z-first", "run-A");
    const second = queuedInput("a-second", 1000, "pending:a-second", "run-B");
    const earlier = { items: [first], total: 2, queuedCount: 2 };
    const started = createDeferred();
    const stale = createDeferred<ChatPendingInputsPage>();
    const pendingPage = vi
      .fn()
      .mockReturnValueOnce({ items: [second], nextBefore: 2, total: 2, queuedCount: 2 })
      .mockImplementationOnce(() => {
        started.resolve();
        return stale.promise;
      })
      .mockReturnValue(earlier);
    const host = makeQueueShelfHost(pendingPage);
    applyChatPendingInputs(host, { items: [], total: 0, queuedCount: 0 });

    const discovering = loadChatPendingInputs(host);
    await started.promise;
    await loadChatPendingInputs(host, 2);
    const reads = requestCalls(host.request, "chat.history");
    expect(reads).toHaveLength(3);
    expect(reads[0]?.[1]).not.toHaveProperty("pendingBefore");
    for (const [, params] of reads.slice(1)) {
      expect(params).toMatchObject({ pendingBefore: 2, inputRunIds: ["run-B"] });
    }
    expect(await queueText(host)).toEqual(["z-first", "a-second"]);

    stale.resolve({ items: [{ ...first, queued: undefined }], total: 2, queuedCount: 1 });
    await discovering;
    expectPage(host, earlier, 2);
    await expectQueueShelfAndEmptyEnter(host, ["z-first", "a-second"], "run-A");
  });

  it.each([false, true])(
    "keeps wider history order when Earlier replaces discovery (second cancelled=%s)",
    async (cancelled) => {
      const first = queuedInput("z-first", 1000, "pending:z-first", "run-A");
      const second = queuedInput("a-second", 1000, "pending:a-second", "run-B");
      const wider = createDeferred<unknown>();
      const earlier = createDeferred<unknown>();
      const host = makeHost(
        ({ limit }: { limit: number }) => {
          if (limit === 8) {
            return {
              sessionId,
              messages: [],
              pendingInputs: { items: [second], total: 2, queuedCount: 2, nextBefore: 2 },
            };
          }
          return limit === 80 ? wider.promise : earlier.promise;
        },
        { currentSessionId: null, chatRunId: "active-run", chatStream: "Working" },
      );
      await loadChatHistory(host, { deferBranches: true });
      await vi.dynamicImportSettled();
      const loading = loadChatHistory(host, { deferBranches: true });
      const paging = loadChatPendingInputs(host, 2);
      await vi.dynamicImportSettled();
      const reads = requestCalls(host.request, "chat.history");
      const olderQuery = expect.objectContaining({
        limit: 20,
        pendingBefore: 2,
        inputRunIds: ["run-B"],
      });
      expect(reads.map(([, params]) => params)).toEqual([
        expect.objectContaining({ limit: 8 }),
        olderQuery,
        expect.objectContaining({ limit: 80, inputRunIds: ["run-B"] }),
        olderQuery,
      ]);
      wider.resolve({
        sessionId,
        messages: [],
        pendingInputs: { items: [first, second], total: 2, queuedCount: 2 },
        inputReceipts: [
          {
            runId: "run-B",
            state: "pending",
            ...(cancelled ? { cancelled: true } : { queued: true }),
          },
        ],
      });
      await loading;
      const expected = cancelled ? ["z-first"] : ["z-first", "a-second"];
      const view = expectDefined(getChatPendingInputs(host), "pending inputs");
      expect(view.loading).toBe(true);
      expect(view.page.items.map((item) => item.id)).toEqual(["a-second"]);
      expect(view.queuedInputs.map((item) => item.id)).toEqual(
        cancelled ? ["z-first"] : ["a-second", "z-first"],
      );
      expect(await queueText(host)).toEqual(expected);

      earlier.resolve({
        sessionId,
        pendingInputs: { items: [{ ...first, queued: undefined }], total: 2, queuedCount: 1 },
        inputReceipts: [{ runId: "run-B", state: "pending", queued: true }],
      });
      await paging;
      expect(view.before).toBe(2);
      await expectQueueShelfAndEmptyEnter(host, expected, "run-A");
    },
  );

  it("keeps a receipt-backed tied input first on a disjoint Earlier page", async () => {
    const held = queuedInput("z-held", 1000, "pending:z-held", "run-A");
    const later = queuedInput("a-later", 1000, "pending:a-later", "run-B");
    const host = makeQueueShelfHost(() => ({
      items: [later],
      total: 3,
      nextBefore: 2,
      queuedCount: 2,
    }));
    applyChatPendingInputs(host, { items: [held], total: 1, queuedCount: 1 });
    applyChatPendingInputs(
      host,
      { items: [input], total: 3, nextBefore: 21, queuedCount: 2 },
      { queriedRunIds: ["run-A"], receipts: [{ runId: "run-A", state: "pending", queued: true }] },
    );
    await loadChatPendingInputs(host, 21);

    expect(requestCalls(host.request, "chat.history").map(([, params]) => params)).toEqual([
      expect.objectContaining({ pendingBefore: 21, inputRunIds: ["run-A"] }),
    ]);
    await expectQueueShelfAndEmptyEnter(host, ["z-held", "a-later"], "run-A");
  });

  it("inserts a discovered tie before its newer page but after an older held row", async () => {
    const held = queuedInput("z-held", 1000, "pending:z-held", "run-A");
    const missing = queuedInput("m-missing", 1000, "pending:m-missing", "run-B");
    const newest = queuedInput("a-newest", 1000, "pending:a-newest", "run-C");
    const host = makeQueueShelfHost((before) => {
      if (before === undefined) {
        return { items: [newest], nextBefore: 4, total: 4, queuedCount: 3 };
      }
      if (before === 4) {
        return { items: [input], nextBefore: 3, total: 4, queuedCount: 3 };
      }
      return { items: [missing], nextBefore: 2, total: 4, queuedCount: 3 };
    });
    applyChatPendingInputs(host, { items: [held], total: 1, queuedCount: 1 });
    await loadChatPendingInputs(host);

    const reads = requestCalls(host.request, "chat.history");
    expect(reads).toHaveLength(3);
    expect(reads[0]?.[1]).not.toHaveProperty("pendingBefore");
    expect(reads[1]?.[1]).toMatchObject({ pendingBefore: 4 });
    expect(reads[2]?.[1]).toMatchObject({ pendingBefore: 3 });
    await expectQueueShelfAndEmptyEnter(host, ["z-held", "m-missing", "a-newest"], "run-A");
  });

  it("keeps an unbounded held tie before the trailing arrival on an overlapping page", async () => {
    const shared = queuedInput("shared", 100);
    const held = queuedInput("held", 100);
    const arrival = queuedInput("arrival", 100);
    const newest = queuedInput("newest", 100);
    const host = makeQueueShelfHost(() => ({ items: [shared, arrival], total: 4, queuedCount: 4 }));
    applyChatPendingInputs(host, { items: [shared, held], total: 2, queuedCount: 2 });
    applyChatPendingInputs(host, { items: [newest], nextBefore: 4, total: 4, queuedCount: 3 });

    await loadChatPendingInputs(host, 4);
    expect(await queueText(host)).toEqual(["shared", "held", "arrival", "newest"]);
  });

  it("merges an overlapping earlier page in place and appends a tied latest arrival", async () => {
    const first = queuedInput("first", 100);
    const missing = queuedInput("missing", 100);
    const shared = queuedInput("shared", 100);
    const last = queuedInput("last", 100);
    const consumed = queuedInput("consumed", 100);
    const absent = queuedInput("absent", 100);
    const updated = { ...shared, message: { role: "user", content: "Updated text" } };
    const newest = queuedInput("newest", 100);
    const host = makeHost((params: { pendingBefore?: number; inputRunIds?: string[] }) =>
      params.pendingBefore === 4
        ? {
            sessionId,
            pendingInputs: { items: [missing, updated], total: 6, queuedCount: 6 },
            inputReceipts: params.inputRunIds?.map((runId) => ({
              runId,
              state: "pending",
              queued: true,
            })),
          }
        : {
            sessionId,
            pendingInputs: {
              items: [{ ...first, state: "cancelled", queued: undefined }, missing, last, newest],
              total: 7,
              queuedCount: 4,
              nextBefore: 4,
            },
            inputReceipts: [
              { runId: "first", state: "pending", cancelled: true },
              { runId: "missing", state: "pending", queued: true },
              { runId: "shared", state: "pending", queued: true },
              { runId: "last", state: "pending", queued: true },
              { runId: "consumed", state: "consumed", consumedByEventId: "reply" },
            ],
          },
    );
    applyChatPendingInputs(host, {
      items: [first, shared, last, consumed, absent],
      total: 6,
      queuedCount: 5,
    });
    await loadChatPendingInputs(host, 4);
    expect(await queueText(host)).toEqual([
      "first",
      "missing",
      "Updated text",
      "last",
      "consumed",
      "absent",
    ]);
    await loadChatPendingInputs(host);
    expect(await queueText(host)).toEqual(["missing", "Updated text", "last", "newest"]);
  });

  it("keeps surviving tied rows in place when a sparse update cancels an earlier row", () => {
    const first = queuedInput("first", 100);
    const held = queuedInput("held", 100);
    const refreshed = queuedInput("refreshed", 100);
    const arrival = queuedInput("arrival", 100);
    const updated = { ...refreshed, message: { role: "user", content: "Updated" } };
    const items = [{ ...first, state: "cancelled" as const, queued: undefined }, arrival, updated];
    const rows = reconcileQueuedInputs(
      makeChatHost(),
      [first, held, refreshed],
      { items, total: 4 },
      undefined,
      [],
      "delta",
    );
    expect(rows).toEqual([held, updated, arrival]);
  });

  it("puts an edit in the place of its original when it arrives before the send is answered", async () => {
    const host = makeHost({ sessionId, messages: [] });
    const [first, original, last] = ["first", "original", "last"].map((id, at) =>
      queuedInput(id, at),
    );
    applyChatPendingInputs(host, {
      items: [first!, original!, last!],
      total: 3,
      queuedCount: 3,
    });
    host.chatQueue = [
      {
        id: "edit",
        text: "edited",
        createdAt: 1,
        sendRunId: "edited",
        sendAttempts: 1,
        sendState: "sending",
        replacesQueued: "original",
      },
    ];
    applyChatPendingInputs(host, {
      items: [queuedInput("row", 1, undefined, "edited")],
      total: 3,
      queuedCount: 3,
      nextBefore: 3,
    });
    expect(await queueText(host)).toEqual(["first", "row", "last"]);
  });

  it("discovers the whole queue without changing pages and retains it until an exact receipt", async () => {
    let queued = true;
    const oldest = queuedInput("old", 1, "pending:old");
    const newest = queuedInput("new", 2, "pending:new");
    const latestPage = { items: [newest], total: 21, nextBefore: 21, queuedCount: 2 };
    const host = makeHost((params: { pendingBefore?: number; inputRunIds?: string[] }) => ({
      sessionId,
      messages: [],
      pendingInputs:
        params.pendingBefore === 21 ? { items: [oldest], total: 21, queuedCount: 2 } : latestPage,
      inputReceipts: params.inputRunIds?.map((runId) => ({
        runId,
        state: "pending",
        ...(runId !== oldest.runId || queued ? { queued: true } : {}),
      })),
    }));
    applyChatPendingInputs(host, { items: [], total: 0 });
    await loadChatPendingInputs(host);
    expectPage(host, latestPage);
    expect(await queueText(host)).toEqual(["old", "new"]);
    expect(host.request.mock.calls.map(([, params]) => params)).toEqual([
      expect.objectContaining({ limit: 20, maxBytes: 8 * 1024 }),
      expect.objectContaining({ limit: 20, maxBytes: 8 * 1024, pendingBefore: 21 }),
    ]);
    applyChatPendingInputs(host, latestPage);
    expect(readChatInputRunIds(host)).toContain(oldest.runId);
    await loadChatHistory(host);
    expect(await queueText(host)).toEqual(["old", "new"]);
    queued = false;
    latestPage.queuedCount = 1;
    await loadChatHistory(host);
    expect(await queueText(host)).toEqual(["new"]);
    expect(readChatInputRunIds(host)).not.toContain(oldest.runId);
  });

  it.each([
    { delivery: "page", order: "pagination-first" },
    { delivery: "delta", order: "refresh-first" },
    { delivery: "page", order: "navigation-during-refresh" },
    { delivery: "delta", order: "navigation-during-refresh" },
  ])(
    "preserves pending-input navigation through a $delivery refresh ($order)",
    async ({ delivery, order }) => {
      const navigation = createDeferred<unknown>();
      const refresh = createDeferred<unknown>();
      const canonical = untimedMessage("user", "Canonical", { id: "canonical", seq: 1 });
      const latestPage: ChatPendingInputsPage = {
        items: [
          queuedInput("latest-input", input.acceptedAt, "pending:latest-input", "latest-run"),
        ],
        total: 21,
        nextBefore: 21,
      };
      const refreshedLatestPage: ChatPendingInputsPage = {
        ...latestPage,
        items: [queuedInput("newer-input", input.acceptedAt, undefined, "newer-run")],
      };
      const during = order === "navigation-during-refresh";
      const pending = { ...input, state: "queued" as const };
      const olderQueued = queuedInput("older-queued", 2);
      const olderPage: ChatPendingInputsPage = {
        items: during ? [pending, olderQueued] : [pending],
        total: 21,
      };
      const refreshedOlderPage: ChatPendingInputsPage = {
        items: during ? [input, olderQueued] : [input],
        total: 21,
        queuedCount: 1,
      };
      let olderReads = 0;
      const reread = createDeferred<unknown>();
      let refreshFinished = false;
      const host = makeChatPageHost({
        sessionKey,
        currentSessionId: sessionId,
        chatRunId: "active-run",
        chatStream: "Live output",
        chatQueueModeOverride: "interrupt",
        chatEffectiveQueueMode: "interrupt",
        chatMessage: "Unsent draft",
        chatMessages: [canonical],
        chatHistoryPagination: { hasMore: false, completeSnapshot: true },
        requestHandlers: {
          "chat.history": (params: { pendingBefore?: number }) =>
            params.pendingBefore === 21
              ? ++olderReads === 1
                ? navigation.promise
                : reread.promise
              : refreshFinished
                ? { sessionId, pendingInputs: refreshedLatestPage }
                : refresh.promise,
        },
      });
      cacheChatSessionSnapshot(
        host.chatMessagesBySession,
        host,
        { sessionKey },
        {
          messages: [canonical],
          sessionId,
          pagination: host.chatHistoryPagination,
          ...(delivery === "delta" ? { deltaCursor: "previous" } : {}),
        },
      );
      const consumedSource = retainedSource("consumed-source");
      expect(
        admitQueuedMessageForSession(
          host,
          captureChatOutboxAdmission(host, sessionKey),
          consumedSource,
        ),
      ).toBe(true);
      const outbox = expectDefined(listStoredChatOutboxes(host)[0], "retained input outbox");
      expect(
        await retireDeliveredQueuedUserTurn(host, consumedSource.sendRunId, outbox, {
          retainUntilConsumed: true,
        }),
      ).toBe("retained");
      expect(listStoredChatOutboxes(host)[0]?.queue.map((item) => item.id)).toEqual([
        consumedSource.id,
      ]);
      expect(host.chatMessages).toHaveLength(2);
      applyChatPendingInputs(host, latestPage);
      const paging = loadChatPendingInputs(host, 21);
      if (order === "pagination-first") {
        navigation.resolve({ sessionId, pendingInputs: olderPage });
        await paging;
        expect(getChatPendingInputs(host)?.before).toBe(21);
      }

      if (!during) {
        handlePageGatewayEvent(host, {
          type: "event",
          event: "sessions.changed",
          payload: { sessionKey, agentId: "main", reason: "send", hasActiveRun: true },
        });
      } else if (delivery === "delta") {
        setChatHistoryCursor(host, "previous");
      }
      const refreshing = loadChatHistory(host, { deferBranches: true });
      if (during) {
        expect(host.request.mock.calls.map(([, params]) => params)).toContainEqual(
          expect.objectContaining({
            ...(delivery === "delta" ? { cursor: "previous" } : {}),
            inputRunIds: ["consumed-source", "latest-run"],
          }),
        );
        navigation.resolve({ sessionId, pendingInputs: olderPage });
        await paging;
        expectPage(host, olderPage, 21);
        expect(readChatInputRunIds(host)).toContain("latest-run");
        await vi.dynamicImportSettled();
        expect(host.request.mock.calls.some(([method]) => method === "chat.send")).toBe(false);
      }
      refresh.resolve({
        ...(delivery === "delta"
          ? { kind: "delta", deltaCursor: "next", messages: [] }
          : { sessionId, messages: [canonical] }),
        sessionInfo: {
          key: sessionKey,
          sessionId,
          hasActiveRun: true,
          status: "running",
          queueMode: "followup",
          effectiveQueueMode: "followup",
        },
        pendingInputs: refreshedLatestPage,
        inputReceipts: [
          { runId: "consumed-source", state: "consumed", consumedByEventId: "aggregate" },
          { runId: "latest-run", state: "consumed", consumedByEventId: "latest-input" },
        ],
      });
      await refreshing;
      refreshFinished = true;
      if (order === "refresh-first") {
        navigation.resolve({ sessionId, pendingInputs: olderPage });
        await paging;
      }

      expectPage(host, olderPage, 21);
      expect.soft(host.chatQueueModeOverride).toBe("followup");
      expect.soft(host.chatEffectiveQueueMode).toBe("followup");
      expect(host.chatMessage).toBe("Unsent draft");
      await vi.dynamicImportSettled();
      expect(olderReads).toBe(order === "refresh-first" ? 1 : 2);
      if (order !== "refresh-first") {
        const queuedRun = during ? "older-queued" : "newer-run";
        expect(host.request.mock.calls.at(-1)?.[1]).toMatchObject({
          pendingBefore: 21,
          limit: 20,
          inputRunIds: [queuedRun],
        });
        reread.resolve({
          sessionId,
          pendingInputs: refreshedOlderPage,
          inputReceipts: [{ runId: queuedRun, state: "pending", queued: true }],
        });
        await vi.waitFor(() => expectPage(host, refreshedOlderPage, 21));
        expect(olderReads).toBe(2);
      }
      expect(host.chatMessages).toEqual([canonical]);
      expect(host.chatQueue).toEqual([]);
      expect(listStoredChatOutboxes(host)).toEqual([]);
      expect(host).toMatchObject({ chatRunId: "active-run", chatStream: "Live output" });
      expect(host.request.mock.calls.some(([method]) => method === "chat.send")).toBe(false);
      expect(await queueText(host)).toEqual(during ? ["older-queued"] : ["newer-input"]);
      expect(readChatInputRunIds(host)).toContain(during ? "older-queued" : "newer-run");
      expect(readChatInputRunIds(host)).not.toContain("latest-run");

      await loadChatPendingInputs(host);
      expect(getChatPendingInputs(host)?.before).toBeUndefined();
      expect(getChatPendingInputs(host)?.page).toEqual(refreshedLatestPage);
      expect(host.request.mock.calls.some(([method]) => method === "chat.send")).toBe(false);
    },
  );

  it.each(["page", "delta"] as const)(
    "refreshes only the selected cursor without a usable queue payload (%s)",
    async (delivery) => {
      const refresh = createDeferred<unknown>();
      const pending = { ...input, state: "queued" as const };
      const selected = { items: [pending], total: 21 };
      const cancelled = { items: [input], total: 21 };
      let olderReads = 0;
      const host = makeHost(
        (params: { pendingBefore?: number }) =>
          params.pendingBefore === 21
            ? { sessionId, pendingInputs: ++olderReads === 1 ? selected : cancelled }
            : refresh.promise,
        {
          chatRunId: "active-run",
          chatQueueModeOverride: "interrupt",
          chatEffectiveQueueMode: "interrupt",
          chatMessage: "Keep drafting",
          chatMessagesBySession: new Map(),
        },
      );
      applyChatPendingInputs(host, { items: [], total: 21, nextBefore: 21 });
      if (delivery === "delta") {
        setChatHistoryCursor(host, "previous");
      }
      const loading = loadChatHistory(host, { deferBranches: true });
      expect(host.request.mock.calls[0]?.[1]).toMatchObject({
        ...(delivery === "delta" ? { cursor: "previous" } : {}),
        limit: 80,
      });
      await loadChatPendingInputs(host, 21);
      expectPage(host, selected, 21);
      refresh.resolve({
        ...(delivery === "delta" ? { kind: "delta", deltaCursor: "next" } : { sessionId }),
        messages: [],
        sessionInfo: {
          key: sessionKey,
          sessionId,
          hasActiveRun: true,
          status: "running",
          effectiveQueueMode: "followup",
        },
        inputReceipts: [],
      });
      await loading;
      await vi.dynamicImportSettled();
      expect.soft(host.chatQueueModeOverride).toBeUndefined();
      expect.soft(host.chatEffectiveQueueMode).toBe("followup");
      expect(olderReads).toBe(2);
      expectPage(host, cancelled, 21);
      expect(host.request.mock.calls.map(([method]) => method)).toEqual([
        "chat.history",
        "chat.history",
        "chat.history",
      ]);
      expect(host.request.mock.calls.at(-1)?.[1]).toMatchObject({ limit: 20, pendingBefore: 21 });
      expect(host.chatMessage).toBe("Keep drafting");
    },
  );

  it.each([
    "page",
    "delta",
    "failed",
    "newer navigation",
    "newer history",
    "refresh first",
    "newer history failed",
    "navigation after refresh",
    "repeated",
    "row only",
    "receipt only",
    "still queued",
    "empty",
    "complete",
    "consumed",
    "pending",
    "foreign",
  ] as const)("refreshes Latest in place when navigation overlaps history (%s)", async (kind) => {
    const original = createDeferred<unknown>();
    const reread = createDeferred<unknown>();
    const nextHistory = createDeferred<unknown>();
    const first = queuedInput("first", 22);
    const later = queuedInput("later", 23);
    const cancelled = { ...first, state: "cancelled" as const, queued: undefined };
    const oldPage = { items: [first], total: 21, queuedCount: 1, nextBefore: 21 };
    const earlier = { items: [input], total: 22, queuedCount: 2 };
    const latest = { items: [first, later], total: 22, queuedCount: 2, nextBefore: 21 };
    const updated = { ...latest, items: [cancelled, later], queuedCount: 1 };
    const newer = {
      ...latest,
      items: [first, later, queuedInput("third", 24)],
      total: 23,
      queuedCount: 3,
    };
    const cancellation = { runId: "first", state: "pending", cancelled: true } as const;
    const stillQueued = (runId: string) => ({ runId, state: "pending", queued: true }) as const;
    const params: { limit: number; pendingBefore?: number; inputRunIds?: string[] }[] = [];
    let ordinary = 0;
    let latestReads = 0;
    const newerResult = {
      sessionId,
      messages: [],
      pendingInputs: newer,
      inputReceipts: [stillQueued("first"), stillQueued("later")],
    };
    const controls = new Map<string, ChatInputReceipts | undefined>([
      ["empty", undefined],
      ["complete", undefined],
      ["consumed", [{ runId: "first", state: "consumed", consumedByEventId: "saved" }]],
      ["pending", [stillQueued("first")]],
      ["foreign", [{ ...cancellation, runId: "later" }]],
    ]);
    const unchanged = controls.has(kind);
    const fromLatest =
      unchanged || kind === "row only" || kind === "receipt only" || kind === "still queued";
    const selections = kind === "repeated" ? 2 : 1;
    const host = makeHost(
      (query: (typeof params)[number]) => {
        params.push(query);
        if (query.limit !== 20) {
          return ++ordinary === 1 ? original.promise : nextHistory.promise;
        }
        if (query.pendingBefore === 21) {
          return {
            sessionId,
            pendingInputs: latestReads ? earlier : { ...earlier, total: 21, queuedCount: 1 },
            inputReceipts: query.inputRunIds?.map(stillQueued),
          };
        }
        return ++latestReads <= selections
          ? {
              sessionId,
              pendingInputs: latest,
              inputReceipts: query.inputRunIds?.map(stillQueued),
            }
          : reread.promise;
      },
      { chatMessage: "Draft", chatMessagesBySession: new Map() },
    );
    applyChatPendingInputs(host, oldPage);
    if (!fromLatest) {
      await loadChatPendingInputs(host, 21);
      expect(getChatPendingInputs(host)?.before).toBe(21);
    }
    if (kind === "delta") {
      setChatHistoryCursor(host, "previous");
    }
    const loading = loadChatHistory(host, { deferBranches: true });
    expect(params.at(-1)).toMatchObject({
      limit: 80,
      inputRunIds: ["first"],
      ...(kind === "delta" ? { cursor: "previous" } : {}),
    });
    if (fromLatest) {
      await loadChatPendingInputs(host, 21);
      expect(getChatPendingInputs(host)?.before).toBe(21);
    }
    await loadChatPendingInputs(host);
    if (kind === "repeated") {
      await loadChatPendingInputs(host, 21);
      await loadChatPendingInputs(host);
    }
    expectPage(host, latest);
    const calls = params.length;
    const stalePage =
      kind === "complete"
        ? { items: [first], total: 1, queuedCount: 1 }
        : unchanged || kind === "receipt only"
          ? { items: [], total: 0, queuedCount: 0 }
          : { ...oldPage, items: [cancelled], queuedCount: 0 };
    original.resolve({
      ...(kind === "delta" ? { kind: "delta", deltaCursor: "next" } : { sessionId }),
      messages: [],
      sessionInfo: { key: sessionKey, sessionId },
      pendingInputs: kind === "receipt only" || kind === "pending" ? undefined : stalePage,
      inputReceipts: unchanged
        ? controls.get(kind)
        : kind === "row only"
          ? undefined
          : [cancellation],
    });
    await loading;
    await vi.dynamicImportSettled();
    expectPage(host, latest);
    if (unchanged) {
      expect(params).toHaveLength(calls);
      expect(readChatInputRunIds(host)).toEqual(
        kind === "consumed" ? ["later"] : ["first", "later"],
      );
      expect(host.request.mock.calls.every(([method]) => method === "chat.history")).toBe(true);
      return;
    }
    expect(readChatInputRunIds(host)).toEqual(["first", "later"]);
    expect(params).toHaveLength(calls + 1);
    expect(params.at(-1)).toMatchObject({ limit: 20, inputRunIds: ["first", "later"] });
    expect(params.at(-1)).not.toHaveProperty("pendingBefore");
    if (kind === "newer navigation") {
      await loadChatPendingInputs(host, 21);
    }
    if (kind === "newer history") {
      nextHistory.resolve(newerResult);
      await loadChatHistory(host, { deferBranches: true });
    }
    const loadingNewer =
      kind === "refresh first" ||
      kind === "newer history failed" ||
      kind === "navigation after refresh"
        ? loadChatHistory(host, { deferBranches: true })
        : undefined;
    if (loadingNewer) {
      expect(params.at(-1)).toMatchObject({ limit: 80, inputRunIds: ["first", "later"] });
    }
    if (kind === "failed") {
      reread.reject(new Error("Latest unavailable"));
    } else {
      reread.resolve({
        sessionId,
        pendingInputs: kind === "still queued" ? latest : updated,
        inputReceipts: [
          kind === "still queued" ? stillQueued("first") : cancellation,
          stillQueued("later"),
        ],
      });
    }
    await vi.dynamicImportSettled();
    if (loadingNewer) {
      expectPage(host, updated);
      expect(readChatInputRunIds(host)).toEqual(["later"]);
      if (kind === "navigation after refresh") {
        await loadChatPendingInputs(host);
      }
      if (kind === "newer history failed") {
        nextHistory.reject(new Error("Newer history unavailable"));
      } else {
        nextHistory.resolve(newerResult);
      }
      await loadingNewer;
      await vi.dynamicImportSettled();
      const accepted = kind === "refresh first";
      expectPage(host, accepted ? newer : updated);
      expect(readChatInputRunIds(host)).toEqual(accepted ? ["first", "later", "third"] : ["later"]);
      expect(getChatPendingInputs(host)?.queuedCount).toBe(accepted ? 3 : 1);
      expect(host.chatMessage).toBe("Draft");
      expect(params).toHaveLength(calls + (kind === "navigation after refresh" ? 3 : 2));
      expect(host.request.mock.calls.every(([method]) => method === "chat.history")).toBe(true);
      return;
    }
    const stale = kind === "newer navigation" || kind === "newer history";
    const changed = !stale && kind !== "failed" && kind !== "still queued";
    expectPage(
      host,
      kind === "newer navigation"
        ? earlier
        : kind === "newer history"
          ? newer
          : changed
            ? updated
            : latest,
      kind === "newer navigation" ? 21 : undefined,
    );
    const expected =
      kind === "newer history"
        ? ["first", "later", "third"]
        : changed
          ? ["later"]
          : ["first", "later"];
    expect(readChatInputRunIds(host)).toEqual(expected);
    expect(getChatPendingInputs(host)?.queuedCount).toBe(expected.length);
    expect(getChatPendingInputs(host)?.error).toBe(
      kind === "failed" ? "Latest unavailable" : undefined,
    );
    expect(params).toHaveLength(calls + (stale ? 2 : 1));
    expect(host.chatMessage).toBe("Draft");
    expect(host.request.mock.calls.every(([method]) => method === "chat.history")).toBe(true);
  });

  it.each(["idle", "discovering", "navigate"])(
    "revalidates an unflagged queued Latest row after a cancellation (%s)",
    async (kind) => {
      const history = createDeferred<unknown>();
      const discovery = createDeferred<unknown>();
      const hidden = queuedInput("hidden", 10);
      const discovered = { items: [hidden], total: 21, queuedCount: 1 };
      const first = { ...queuedInput("first", 22), queued: undefined };
      const cancelled = { ...first, state: "cancelled" as const };
      const earlier = { items: [input], total: 21, queuedCount: 0 };
      const latest =
        kind === "idle"
          ? { items: [first], total: 1, queuedCount: 0 }
          : { items: [first], total: 21, queuedCount: 1, nextBefore: 21 };
      const updated = { ...latest, items: [cancelled] };
      let latestReads = 0;
      const params: { limit: number; pendingBefore?: number; inputRunIds?: string[] }[] = [];
      const host = makeHost((query: (typeof params)[number]) => {
        params.push(query);
        if (query.limit !== 20) {
          return history.promise;
        }
        if (query.pendingBefore === 21 && latestReads) {
          return discovery.promise;
        }
        if (query.pendingBefore === 11) {
          return { sessionId, pendingInputs: discovered };
        }
        return {
          sessionId,
          pendingInputs:
            query.pendingBefore === 21 ? earlier : ++latestReads === 1 ? latest : updated,
        };
      });
      applyChatPendingInputs(host, earlier);
      await loadChatPendingInputs(host, 21);
      const loading = loadChatHistory(host, { deferBranches: true });
      expect(params.at(-1)?.inputRunIds).toBeUndefined();
      const navigating = loadChatPendingInputs(host);
      await vi.dynamicImportSettled();
      expectPage(host, latest);
      expect(getChatPendingInputs(host)?.queuedInputs).toEqual([]);
      if (kind !== "idle") {
        expect(params.at(-1)).toMatchObject({ limit: 20, pendingBefore: 21 });
      }
      history.resolve({ sessionId, messages: [], pendingInputs: updated });
      await loading;
      await vi.dynamicImportSettled();
      if (kind === "navigate") {
        await loadChatPendingInputs(host, 11);
      }
      discovery.resolve({ sessionId, pendingInputs: discovered });
      await navigating;
      await vi.dynamicImportSettled();
      expect(latestReads).toBe(kind === "navigate" ? 1 : 2);
      expectPage(
        host,
        kind === "navigate" ? discovered : updated,
        kind === "navigate" ? 11 : undefined,
      );
      expect(readChatInputRunIds(host)).toEqual(kind === "idle" ? [] : ["hidden"]);
      if (kind === "discovering") {
        expect(params.at(-1)).toMatchObject({ limit: 20, inputRunIds: ["hidden"] });
        expect(params.at(-1)).not.toHaveProperty("pendingBefore");
      }
      expect(host.request.mock.calls.every(([method]) => method === "chat.history")).toBe(true);
    },
  );

  it.each(["page", "chip", "old first", "navigation", "ordinary"] as const)(
    "keeps the acknowledged steer newer than a cancellation refresh (%s)",
    async (kind) => {
      const history = createDeferred<unknown>();
      const reread = createDeferred<unknown>();
      const afterSteer = createDeferred<unknown>();
      const first = queuedInput("first", 22);
      const cancelled = { ...first, state: "cancelled" as const, queued: undefined };
      const later =
        kind === "chip"
          ? queuedInput("later", 23)
          : {
              ...queuedInput("later", 23),
              queued: undefined,
              steerNow: { status: "available" as const, tools: [] },
            };
      const latest = {
        items: [first, later],
        queuedCount: kind === "chip" ? 2 : 1,
        total: 22,
        nextBefore: 21,
      };
      const stale = { ...latest, items: [cancelled, later], queuedCount: latest.queuedCount - 1 };
      const fresh = { items: [cancelled], queuedCount: 0, total: 21, nextBefore: 21 };
      const earlier = { items: [input], queuedCount: 0, total: 21 };
      let reads = 0;
      const host = makeChatHost({
        sessionKey,
        currentSessionId: sessionId,
        requestHandlers: {
          "chat.history": (query: { limit: number; pendingBefore?: number }) => {
            if (query.limit !== 20) {
              return history.promise;
            }
            if (query.pendingBefore === 21) {
              return { sessionId, pendingInputs: earlier };
            }
            if (++reads === 1) {
              return { sessionId, pendingInputs: latest };
            }
            return reads === 2 ? reread.promise : afterSteer.promise;
          },
          "chat.steerNow":
            kind === "chip" ? { status: "accepted" } : { status: "interrupted", tools: [] },
        },
      });
      applyChatPendingInputs(host, { items: [first], queuedCount: 1, total: 1 });
      const loading = loadChatHistory(host, { deferBranches: true });
      await loadChatPendingInputs(host);
      history.resolve({ sessionId, messages: [], pendingInputs: fresh });
      await loading;
      await vi.dynamicImportSettled();
      expectPage(host, latest);
      expect(reads).toBe(2);
      const oldResult = { sessionId, pendingInputs: stale };
      if (kind === "ordinary") {
        await requestPendingInputPage(host, undefined, "refresh");
        reread.resolve(oldResult);
        await vi.dynamicImportSettled();
        expect(reads).toBe(2);
        expectPage(host, stale);
        return;
      }
      const steering =
        kind === "chip"
          ? steerQueuedChatMessage(host, "pending-input:later")
          : mutateChatPendingInput(host, { kind: "steer", runId: "later" });
      await vi.dynamicImportSettled();
      expect(host.request.mock.calls.filter(([method]) => method === "chat.steerNow")).toEqual([
        [
          "chat.steerNow",
          expect.objectContaining({
            sessionId,
            runId: "later",
            ...(kind === "chip" ? { retryQueued: true } : {}),
          }),
          ...(kind === "chip" ? [{ onSent: expect.any(Function) }] : []),
        ],
      ]);
      if (kind === "navigation") {
        await loadChatPendingInputs(host, 21);
      }
      if (kind === "old first") {
        reread.resolve(oldResult);
        await vi.dynamicImportSettled();
        expectPage(host, latest);
      }
      afterSteer.resolve({ sessionId, pendingInputs: fresh });
      await steering;
      if (kind !== "old first") {
        reread.resolve(oldResult);
      }
      await vi.dynamicImportSettled();
      expectPage(
        host,
        kind === "navigation" ? earlier : fresh,
        kind === "navigation" ? 21 : undefined,
      );
      expect(readChatInputRunIds(host)).toEqual([]);
      expect(reads).toBe(3);
      expect(host.request.mock.calls.some(([method]) => method === "chat.send")).toBe(false);
    },
  );

  it.each(["navigation", "discovery"] as const)(
    "refreshes the selected page when a steer settles during %s",
    async (kind) => {
      const held = createDeferred<unknown>();
      const fresh = { items: [input], total: 21, queuedCount: 0 };
      const cursors: (number | undefined)[] = [];
      const host = makeChatHost({
        sessionKey,
        currentSessionId: sessionId,
        requestHandlers: {
          "chat.history": ({ pendingBefore }: { pendingBefore?: number }) => {
            cursors.push(pendingBefore);
            return cursors.length === 1 ? held.promise : { sessionId, pendingInputs: fresh };
          },
          "chat.steerNow": { status: "accepted" },
        },
      });
      applyChatPendingInputs(host, {
        items: [queuedInput("later", 22)],
        total: 21,
        nextBefore: 21,
        queuedCount: 1,
      });
      const reading = requestPendingInputPage(host, 21, kind);
      await vi.dynamicImportSettled();
      const steering = steerQueuedChatMessage(host, "pending-input:later");
      await vi.dynamicImportSettled();
      const before = kind === "navigation" ? 21 : undefined;
      expect(cursors).toEqual(kind === "navigation" ? [21] : [21, undefined]);
      held.resolve({
        sessionId,
        pendingInputs: { items: [queuedInput("old", 3)], total: 21, queuedCount: 1 },
      });
      await Promise.all([reading, steering]);
      await vi.dynamicImportSettled();
      expect(cursors).toEqual([21, before]);
      expectPage(host, fresh, before);
      expect(readChatInputRunIds(host)).toEqual([]);
      expect(host.request.mock.calls.map(([method]) => method)).toEqual([
        "chat.history",
        "chat.steerNow",
        "chat.history",
      ]);
    },
  );

  it.each([
    ["history-first", false],
    ["history-first", true],
    ["steer-refresh-first", false],
    ["steer-refresh-first", true],
  ] as const)(
    "preserves a newer steer refresh against older history (%s, consumed=%s)",
    async (order, consumed) => {
      const history = createDeferred<unknown>();
      const refresh = createDeferred<unknown>();
      const first = queuedInput("first", 1);
      const later = queuedInput("later", 2);
      const cancelled = { ...first, state: "cancelled" as const, queued: undefined };
      const initial = { items: [first], total: 1, queuedCount: 1 };
      const newer = { items: [cancelled, later], total: 2, queuedCount: 1 };
      const host = makeChatHost({
        sessionKey,
        currentSessionId: sessionId,
        requestHandlers: {
          "chat.history": (query: { limit: number }) =>
            query.limit === 20 ? refresh.promise : history.promise,
          "chat.steerNow": {},
        },
      });
      applyChatPendingInputs(host, initial);
      const loading = loadChatHistory(host, { deferBranches: true });
      const steering = mutateChatPendingInput(host, { kind: "steer", runId: "first" });
      await vi.dynamicImportSettled();
      expect(host.request.mock.calls.map(([method]) => method)).toEqual([
        "chat.history",
        "chat.steerNow",
        "chat.history",
      ]);
      const oldResult = {
        sessionId,
        messages: [],
        pendingInputs: initial,
        ...(consumed
          ? { inputReceipts: [{ runId: "first", state: "consumed", consumedByEventId: "saved" }] }
          : {}),
      };
      const newResult = { sessionId, pendingInputs: newer };
      if (order === "history-first") {
        history.resolve(oldResult);
        await loading;
        refresh.resolve(newResult);
        await steering;
      } else {
        refresh.resolve(newResult);
        await steering;
        history.resolve(oldResult);
        await loading;
      }
      await vi.dynamicImportSettled();
      expectPage(host, newer);
      expect(getChatPendingInputs(host)?.queuedInputs.map((item) => item.runId)).toEqual(["later"]);
      expect(getChatPendingInputs(host)?.queuedCount).toBe(1);
      expect(host.request.mock.calls.some(([method]) => method === "chat.send")).toBe(false);
      expect(host.request).toHaveBeenCalledTimes(3);
    },
  );

  it.each([
    "failed",
    "stale",
    "unflagged",
    "updated",
    "late",
    "live",
    "outbox",
    "outbox navigation",
  ] as const)(
    "settles a separate consumed input during a steer refresh without restoring its chip (%s)",
    async (outcome) => {
      const late = outcome === "late" || outcome === "live";
      if (late) {
        vi.useFakeTimers();
        onTestFinished(() => {
          vi.useRealTimers();
        });
      }
      const history = createDeferred<unknown>();
      const refresh = createDeferred<unknown>();
      const first = queuedInput("first", 1);
      const later = {
        ...queuedInput("later", 2),
        queued: undefined,
        steerNow: { status: "available" as const, tools: [] },
      };
      const outbox = outcome === "outbox" || outcome === "outbox navigation";
      const initial = outbox
        ? { items: [later], total: 1, queuedCount: 0 }
        : { items: [first, later], total: 2, queuedCount: 1 };
      const read = vi.fn().mockReturnValue(history.promise);
      if (late) {
        read.mockRejectedValueOnce(
          new GatewayProtocolRequestTimeoutError({
            method: "chat.history",
            timeoutMs: 30_000,
            requestSent: true,
          }),
        );
      }
      const host = makeChatHost({
        sessionKey,
        currentSessionId: sessionId,
        chatRunId: late ? "run" : null,
        requestHandlers: {
          "chat.history": (query: { limit: number; pendingBefore?: number }) => {
            if (query.pendingBefore === 21) {
              return {
                sessionId,
                pendingInputs: { items: [queuedInput("third", 3)], total: 21, queuedCount: 1 },
              };
            }
            return query.limit === 20 ? refresh.promise : read();
          },
          "chat.steerNow": { status: "interrupted", tools: [] },
        },
      });
      applyChatPendingInputs(host, initial);
      if (outbox) {
        expect(
          admitQueuedMessageForSession(
            host,
            captureChatOutboxAdmission(host, sessionKey),
            retainedSource("first"),
          ),
        ).toBe(true);
      }
      const loading = loadChatHistory(host, { deferBranches: true });
      if (late) {
        await vi.advanceTimersByTimeAsync(60_000);
        await loading;
        if (outcome === "live") {
          handleChatGatewayEvent(host, {
            sessionKey,
            runId: "run",
            state: "final",
            seq: 1,
            message: { role: "assistant", content: "Live" },
          });
        }
      }
      const steering = mutateChatPendingInput(host, { kind: "steer", runId: "later" });
      await vi.dynamicImportSettled();
      expect(host.request.mock.calls.map(([method]) => method)).toEqual([
        ...(late ? ["chat.history"] : []),
        "chat.history",
        "chat.steerNow",
        "chat.history",
      ]);
      expect(host.request.mock.calls[0]![1]).toMatchObject({ inputRunIds: ["first"] });
      expect(host.request.mock.calls.at(-2)?.[1]).toMatchObject({ runId: "later" });
      history.resolve({
        sessionId,
        sessionInfo: { key: sessionKey, sessionId, lastRunId: "run", status: "done" },
        messages: late
          ? [
              {
                role: "assistant",
                content: "Saved",
                stopReason: "stop",
                __openclaw: { id: "saved", runId: "run", seq: 1 },
              },
            ]
          : [],
        inputReceipts: [{ runId: "first", state: "consumed", consumedByEventId: "saved" }],
      });
      await loading;
      if (late) {
        await vi.dynamicImportSettled();
        await vi.advanceTimersByTimeAsync(0);
        expect(host.chatMessages.at(-1)).toMatchObject({
          content: outcome === "live" ? "Live" : "Saved",
        });
      }
      expectPage(host, initial);
      expect(readChatInputRunIds(host)).toEqual([]);
      const fresh = { items: [queuedInput("third", 3)], total: 1, queuedCount: 1 };
      if (outcome === "failed" || late) {
        refresh.reject(new Error("Refresh failed"));
      } else if (outbox) {
        expect(host.chatQueue).toEqual([]);
        expect(host.request.mock.calls.at(-1)?.[1]).toMatchObject({
          inputRunIds: ["first"],
          limit: 20,
        });
        if (outcome === "outbox navigation") {
          await loadChatPendingInputs(host, 21);
        }
        refresh.resolve({
          sessionId,
          pendingInputs: { items: [first, later], total: 2, queuedCount: 1 },
          inputReceipts: [{ runId: "first", state: "pending", queued: true }],
        });
      } else if (outcome === "unflagged") {
        refresh.resolve({
          sessionId,
          pendingInputs: {
            items: [{ ...first, queued: undefined }, ...fresh.items],
            total: 2,
            queuedCount: 1,
          },
        });
      } else {
        refresh.resolve({ sessionId, pendingInputs: outcome === "stale" ? initial : fresh });
      }
      await steering;
      if (outcome === "outbox navigation") {
        expectPage(host, { ...fresh, total: 21 }, 21);
        expect(readChatInputRunIds(host)).toEqual(["third"]);
        expect(host.request).toHaveBeenCalledTimes(4);
        return;
      }
      if (outbox) {
        expect(getChatPendingInputs(host)?.queuedInputs).toEqual([]);
      }
      const added = outcome === "updated" || outcome === "unflagged";
      if (outcome === "stale" || outbox) {
        expectPage(host, { items: [later], total: 1, queuedCount: 0 });
      } else if (added) {
        expectPage(host, fresh);
      }
      expect(readChatInputRunIds(host)).toEqual(added ? ["third"] : []);
      expect(getChatPendingInputs(host)?.queuedCount).toBe(added ? 1 : 0);
      expect(host.request).toHaveBeenCalledTimes(late ? 4 : 3);
    },
  );

  it.each([
    ["history", false],
    ["navigation", false],
    ["history", true],
    ["navigation", true],
  ] as const)(
    "keeps new Latest inputs when %s starts first and Earlier settles last (stale=%s)",
    async (firstRead, stale) => {
      const history = createDeferred<unknown>();
      const earlier = createDeferred<unknown>();
      const first = queuedInput("first", 22);
      const later = queuedInput("later", 23);
      const host = makeHost((query: { limit: number }) =>
        query.limit === 20 ? earlier.promise : history.promise,
      );
      const latest = { items: [first], total: 21, nextBefore: 21, queuedCount: 1 };
      applyChatPendingInputs(host, latest);
      const load = () => loadChatHistory(host, { deferBranches: true });
      const started = firstRead === "history" ? load() : undefined;
      const paging = loadChatPendingInputs(host, 21);
      await vi.dynamicImportSettled();
      const loading = started ?? load();
      const queries = host.request.mock.calls.map(([, params]) => params);
      const pageQuery = expect.objectContaining({
        limit: 20,
        pendingBefore: 21,
        inputRunIds: ["first"],
      });
      const transcript = expect.objectContaining({ limit: 80, inputRunIds: ["first"] });
      expect(queries).toEqual(started ? [transcript, pageQuery] : [pageQuery, transcript]);
      history.resolve({
        sessionId,
        messages: [],
        pendingInputs: { ...latest, items: [later] },
        inputReceipts: [{ runId: "first", state: "consumed", consumedByEventId: "saved" }],
      });
      await loading;
      const selected = { items: [input], total: 21, queuedCount: 1 };
      earlier.resolve({
        sessionId,
        pendingInputs: stale ? { items: [first, input], total: 22, queuedCount: 2 } : selected,
        inputReceipts: stale ? [{ runId: "first", state: "pending", queued: true }] : [],
      });
      await paging;
      expect(readChatInputRunIds(host)).toEqual(["later"]);
      expectPage(host, selected, 21);
      expect(getChatPendingInputs(host)?.queuedCount).toBe(1);
      expect(await queueText(host)).toEqual(["later"]);
      expect(host.request.mock.calls.map(([method]) => method)).toEqual([
        "chat.history",
        "chat.history",
      ]);
    },
  );

  it.each([
    "receipt",
    "row",
    "outbox",
    "failed",
    "updated",
    "unqueried",
    "unqueried row",
    "new selection",
    "refresh",
    "discovery",
    "deferred refresh fails",
    "deferred refresh stale",
  ] as const)(
    "settles a late cancellation behind a live reply during a pending page read (%s)",
    async (kind) => {
      vi.useFakeTimers();
      onTestFinished(() => {
        vi.useRealTimers();
      });
      const retry = createDeferred<unknown>();
      const held = createDeferred<unknown>();
      const read = vi
        .fn()
        .mockRejectedValueOnce(
          new GatewayProtocolRequestTimeoutError({
            method: "chat.history",
            timeoutMs: 30_000,
            requestSent: true,
          }),
        )
        .mockReturnValueOnce(retry.promise);
      const first = queuedInput("first-input", 1, undefined, "first-run");
      const cancelled = { ...first, state: "cancelled" as const, queued: undefined };
      const other = {
        ...queuedInput("other", 2),
        queued: undefined,
        steerNow: { status: "available" as const, tools: [] },
      };
      const later = queuedInput("later", 3);
      const deferred = kind === "deferred refresh fails" || kind === "deferred refresh stale";
      const discovery = kind === "discovery" || deferred;
      const outbox = kind === "outbox" || kind === "discovery";
      const newer = kind === "new selection";
      const initial = {
        items: outbox ? [other] : [first, other],
        total: 22,
        queuedCount: kind === "outbox" ? 0 : deferred ? 2 : 1,
        nextBefore: 21,
      };
      const selected = { items: [first, other], total: 22, queuedCount: 1 };
      let navigated = false;
      const host = makeChatHost({
        sessionKey,
        currentSessionId: sessionId,
        chatRunId: "run",
        requestHandlers: {
          "chat.history": (query: { limit: number; pendingBefore?: number }) => {
            if (query.limit !== 20) {
              return read();
            }
            if (newer && !navigated && query.pendingBefore === 21) {
              navigated = true;
              return { sessionId, pendingInputs: selected };
            }
            if (deferred && query.pendingBefore === undefined) {
              return kind === "deferred refresh fails"
                ? Promise.reject(new Error("Unsent unavailable"))
                : {
                    sessionId,
                    pendingInputs: initial,
                    inputReceipts: [{ runId: "later", state: "pending", queued: true }],
                  };
            }
            return held.promise;
          },
          "chat.steerNow": { status: "interrupted", tools: [] },
        },
      });
      if (outbox) {
        expect(
          admitQueuedMessageForSession(
            host,
            captureChatOutboxAdmission(host, sessionKey),
            retainedSource("source", "first-run"),
          ),
        ).toBe(true);
      }
      applyChatPendingInputs(host, initial);
      await vi.dynamicImportSettled();
      const loading = loadChatHistory(host, { deferBranches: true });
      await vi.advanceTimersByTimeAsync(60_000);
      await loading;
      handleChatGatewayEvent(host, {
        sessionKey,
        runId: "run",
        state: "final",
        seq: 1,
        message: { role: "assistant", content: "Live" },
      });
      if (newer) {
        await loadChatPendingInputs(host, 21);
      }
      const steering = !discovery && kind !== "refresh";
      const reading = steering
        ? mutateChatPendingInput(host, { kind: "steer", runId: "other" })
        : discovery
          ? undefined
          : requestPendingInputPage(host, undefined, "refresh");
      await vi.dynamicImportSettled();
      const methods = [
        "chat.history",
        "chat.history",
        ...(newer ? ["chat.history"] : []),
        ...(steering ? ["chat.steerNow"] : []),
        "chat.history",
      ];
      const calls = () => host.request.mock.calls.map(([method]) => method);
      expect(calls()).toEqual(methods);
      const queries = host.request.mock.calls.filter(([method]) => method === "chat.history");
      expect(queries[discovery ? 2 : 1]?.[1]).toMatchObject({
        limit: 80,
        inputRunIds: ["first-run"],
      });
      expect(queries.at(discovery ? 0 : -1)?.[1]).toMatchObject({
        limit: 20,
        inputRunIds: ["first-run"],
      });
      const keepFirst = newer || kind === "unqueried" || kind === "unqueried row";
      const rowOnly = kind === "row" || kind === "unqueried row";
      const row =
        kind === "unqueried row" ? { ...later, state: "cancelled", queued: undefined } : cancelled;
      retry.resolve({
        sessionId,
        sessionInfo: { key: sessionKey, sessionId, lastRunId: "run", status: "done" },
        messages: [],
        pendingInputs: rowOnly
          ? { items: [row, queuedInput("stale", 4)], queuedCount: 1, total: 23, nextBefore: 17 }
          : undefined,
        inputReceipts: rowOnly
          ? undefined
          : [
              {
                runId: kind === "unqueried" ? "later" : "first-run",
                state: "pending",
                cancelled: true,
              },
            ],
      });
      await vi.advanceTimersByTimeAsync(0);
      const settled = { ...initial, items: [cancelled, other], queuedCount: deferred ? 1 : 0 };
      if (deferred) {
        expect.soft(getChatPendingInputs(host)?.page).toEqual(settled);
        expect(calls()).toEqual(methods);
        held.resolve({ sessionId, pendingInputs: { items: [later], total: 22, queuedCount: 1 } });
        await vi.dynamicImportSettled();
        expectPage(host, settled);
        expect(getChatPendingInputs(host)?.error).toBe(
          kind === "deferred refresh fails" ? "Unsent unavailable" : undefined,
        );
        expect(readChatInputRunIds(host)).toEqual(["later"]);
        expect(await queueText(host)).toEqual(["later"]);
        expect(calls()).toEqual([...methods, "chat.history"]);
        expect(host.request.mock.calls.at(-1)?.[1]).toMatchObject({
          limit: 20,
          inputRunIds: ["later"],
        });
        expect(host.request.mock.calls.at(-1)?.[1]).not.toHaveProperty("pendingBefore");
        return;
      }
      expectPage(
        host,
        newer ? selected : keepFirst || outbox ? initial : settled,
        newer ? 21 : undefined,
      );
      expect.soft(readChatInputRunIds(host)).toEqual(keepFirst ? ["first-run"] : []);
      expect.soft(getChatPendingInputs(host)?.queuedCount).toBe(keepFirst || discovery ? 1 : 0);
      expect(getChatPendingInputs(host)?.queueBefore).toBe(21);
      if (kind === "failed") {
        held.reject(new Error("Refresh failed"));
      } else {
        const updated = kind === "updated";
        held.resolve({
          sessionId,
          pendingInputs: {
            items: updated ? [later] : [first, later],
            total: 22,
            queuedCount: updated ? 1 : 2,
          },
          inputReceipts: updated ? [] : [{ runId: "first-run", state: "pending", queued: true }],
        });
      }
      await reading;
      await vi.dynamicImportSettled();
      const expected = keepFirst ? ["first-input", "later"] : kind === "failed" ? [] : ["later"];
      expect(await queueText(host)).toEqual(expected);
      expect(getChatPendingInputs(host)?.queuedCount).toBe(expected.length);
      expectPage(
        host,
        discovery
          ? initial
          : kind === "failed"
            ? settled
            : {
                items: kind === "updated" ? [later] : [keepFirst ? first : cancelled, later],
                total: 22,
                queuedCount: expected.length,
              },
        newer ? 21 : undefined,
      );
      expect(host.chatMessages.at(-1)).toMatchObject({ content: "Live" });
      expect(calls()).toEqual(methods);
    },
  );

  it.each([
    ["user-stop", undefined, "during"],
    ["user-stop", undefined, "after"],
    ["failed", "This message could not be started. Send it again.", "during"],
    ["failed", "This message could not be started. Send it again.", "stale"],
    [undefined, "Canceled before the agent started. Copy the message and send it again.", "during"],
  ] as const)(
    "uses a matching server cancellation on Earlier (%s, %s, %s)",
    async (endCause, text, timing) => {
      const held = createDeferred<unknown>();
      const first = queuedInput("first", 1, undefined, "first-run");
      const later = queuedInput("later", 22);
      const earlier = { items: [first], total: 22, queuedCount: 2 };
      const latest = { items: [later], total: 22, queuedCount: 1, nextBefore: 21 };
      const host = makeHost(
        vi
          .fn()
          .mockResolvedValueOnce({
            sessionId,
            pendingInputs: earlier,
            inputReceipts: [{ runId: "later", state: "pending", queued: true }],
          })
          .mockReturnValue(held.promise),
      );
      applyChatPendingInputs(host, latest);
      await loadChatPendingInputs(host, 21);
      expectPage(host, earlier, 21);
      const refresh = requestPendingInputPage(host, 21, "refresh", {
        receipts: [{ runId: "first-run", state: "pending", cancelled: true }],
      });
      await vi.dynamicImportSettled();
      const view = expectDefined(getChatPendingInputs(host), "Earlier");
      const notices = () =>
        buildPendingInputItems(view.page.items, { canResend: true }).filter(
          (item) => item.kind === "notice",
        );
      expect(notices().map((item) => item.text)).toEqual(["Canceled"]);
      expect(notices()[0]?.retiredPendingInput).toBeUndefined();
      const cancelled = { ...first, queued: undefined, state: "cancelled" as const, endCause };
      applyChatPendingInputs(host, {
        ...latest,
        items: [{ ...cancelled, id: "unrelated", runId: "unrelated-run" }, later],
      });
      expect(notices().map((item) => item.text)).toEqual(["Canceled"]);
      if (timing === "after") {
        held.reject(new Error("Earlier unavailable"));
        await refresh;
      }
      applyChatPendingInputs(host, { ...latest, items: [cancelled, later] });
      await vi.dynamicImportSettled();
      expect.soft(notices().map((item) => item.text)).toEqual(text ? [text] : []);
      if (timing === "stale") {
        held.resolve({ sessionId, pendingInputs: earlier });
      } else if (timing === "during") {
        held.reject(new Error("Earlier unavailable"));
      }
      await refresh;
      expectPage(host, { ...earlier, items: [cancelled], queuedCount: 1 }, 21);
      expect(notices().map((item) => item.text)).toEqual(text ? [text] : []);
      expect(notices()[0]?.retiredPendingInput?.id).toBe(text ? "first" : undefined);
      expect(view.error).toBe(timing === "stale" ? undefined : "Earlier unavailable");
      expect(readChatInputRunIds(host)).toEqual(["later"]);
      expect(host.request.mock.calls.map(([method]) => method)).toEqual([
        "chat.history",
        "chat.history",
        ...(timing === "after" ? ["chat.history"] : []),
      ]);
    },
  );

  it.each([
    ["receipt", "active", "stale"],
    ["row", "active", "stale"],
    ["both", "active", "stale"],
    ["both", "active", "failed"],
    ["receipt", "active", "failed"],
    ["both", "before ack", "failed"],
    ["receipt", "before ack", "failed"],
    ["both", "before ack", "stale"],
    ["receipt", "before ack", "stale"],
    ["receipt", "replaced refresh", "stale"],
    ["both", "replaced refresh", "failed"],
    ["transcript", "before ack", "failed"],
    ["transcript", "active", "failed"],
    ["transcript", "before ack", "stale"],
    ["unrelated", "active", "stale"],
    ["no match", "active", "stale"],
    ["both", "navigated", "stale"],
  ] as const)(
    "keeps a different input's late cancellation through queue-chip Steer (%s, %s, %s)",
    async (evidence, timing, outcome) => {
      vi.useFakeTimers();
      onTestFinished(() => {
        vi.useRealTimers();
      });
      const retry = createDeferred<unknown>();
      const ack = createDeferred<unknown>();
      const refresh = createDeferred<unknown>();
      const transcript = evidence === "transcript";
      const previous = timing === "replaced refresh" ? createDeferred<unknown>() : undefined;
      const first = {
        ...queuedInput("A", 1, undefined, "run-a"),
        ...(transcript
          ? { queued: undefined, steerNow: { status: "available" as const, tools: [] } }
          : {}),
      };
      const steering = queuedInput("B", 2, undefined, "run-b");
      const early = timing === "before ack" || timing === "replaced refresh";
      const receiptOnly = evidence === "receipt" || transcript;
      const cancelled = {
        ...first,
        state: "cancelled" as const,
        queued: undefined,
        steerNow: undefined,
        ...(early && !receiptOnly ? { endCause: "failed" } : {}),
      };
      const later = queuedInput("C", 3);
      const initial = {
        items: [first, steering],
        total: 22,
        queuedCount: transcript ? 1 : 2,
        nextBefore: 21,
      };
      const settled = { ...initial, items: [cancelled, steering], queuedCount: 1 };
      const navigated = timing === "navigated";
      const history = vi
        .fn()
        .mockRejectedValueOnce(
          new GatewayProtocolRequestTimeoutError({
            method: "chat.history",
            timeoutMs: 30_000,
            requestSent: true,
          }),
        )
        .mockReturnValueOnce(retry.promise);
      if (navigated) {
        history.mockResolvedValueOnce({
          sessionId,
          pendingInputs: { items: [first, steering], total: 22, queuedCount: 2 },
        });
      }
      if (previous) {
        history.mockReturnValueOnce(previous.promise);
      }
      history.mockReturnValueOnce(refresh.promise);
      const host = makeChatHost({
        sessionKey,
        currentSessionId: sessionId,
        chatRunId: "run",
        requestHandlers: { "chat.history": history, "chat.steerNow": () => ack.promise },
      });
      applyChatPendingInputs(host, initial);
      if (transcript) {
        expect(
          admitQueuedMessageForSession(
            host,
            captureChatOutboxAdmission(host, sessionKey),
            retainedSource("outbox", "run-a"),
          ),
        ).toBe(true);
      }
      const loading = loadChatHistory(host, { deferBranches: true });
      await vi.advanceTimersByTimeAsync(60_000);
      await loading;
      expect(history.mock.calls[1]?.[0]).toMatchObject({
        limit: 80,
        inputRunIds: ["run-a", "run-b"],
      });
      if (navigated) {
        await loadChatPendingInputs(host, 21);
      }
      const view = expectDefined(getChatPendingInputs(host), "selected page");
      const selected = view.page;
      const reading = previous && requestPendingInputPage(host, undefined, "refresh");
      if (reading) {
        await vi.dynamicImportSettled();
        expect(history.mock.calls[2]?.[0]).toMatchObject({
          limit: 20,
          inputRunIds: ["run-a", "run-b"],
        });
      }
      expect(host.chatRunId).toBe("run");
      expect(hasDirectSessionRun(host)).toBe(true);
      const action = steerQueuedChatMessage(host, "pending-input:B");
      expect(host.request.mock.calls.at(-1)).toEqual([
        "chat.steerNow",
        expect.objectContaining({ sessionId, runId: "run-b", retryQueued: true }),
        { onSent: expect.any(Function) },
      ]);
      const visible = () => view.queuedInputs.filter((item) => item.queued).map((item) => item.id);
      expect(visible()).toEqual(transcript ? [] : ["A"]);
      const acknowledge = async () => {
        ack.resolve({ status: "accepted" });
        await vi.dynamicImportSettled();
        expect(history.mock.calls.at(-1)?.[0]).toMatchObject({
          limit: 20,
          inputRunIds: early ? ["run-b"] : ["run-a", "run-b"],
        });
        expect(history.mock.calls.at(-1)?.[0].pendingBefore).toBe(navigated ? 21 : undefined);
      };
      if (!early) {
        await acknowledge();
        expect(view.request?.kind).toBe("refresh");
      }
      expect(host.chatRunId).toBe("run");
      handleChatGatewayEvent(host, {
        sessionKey,
        runId: "run",
        state: "final",
        seq: 1,
        message: { role: "assistant", content: "Live" },
      });
      expect(host.chatMessages.at(-1)).toMatchObject({ content: "Live" });
      const unrelated = evidence === "unrelated";
      const keep = unrelated || evidence === "no match" || navigated;
      const row = unrelated ? { ...later, state: "cancelled", queued: undefined } : cancelled;
      retry.resolve({
        sessionId,
        sessionInfo: { key: sessionKey, sessionId, lastRunId: "run", status: "done" },
        messages: [],
        pendingInputs: receiptOnly
          ? undefined
          : {
              items:
                evidence === "no match"
                  ? [first, queuedInput("stale", 4)]
                  : [row, queuedInput("stale", 4)],
              total: 26,
              queuedCount: 2,
              nextBefore: 17,
            },
        inputReceipts:
          evidence === "row"
            ? undefined
            : [
                {
                  runId: unrelated ? "C" : "run-a",
                  state: "pending",
                  cancelled: evidence !== "no match" || undefined,
                },
              ],
      });
      await vi.advanceTimersByTimeAsync(0);
      await vi.dynamicImportSettled();
      expect(view.queueBefore).toBe(21);
      expect.soft(visible()).toEqual(keep ? ["A"] : []);
      if (keep) {
        expect(view.page).toBe(selected);
      } else {
        expect.soft(view.page).toEqual(settled);
      }
      if (early) {
        expect(history).toHaveBeenCalledTimes(previous ? 3 : 2);
        await acknowledge();
      }
      const failed = outcome === "failed";
      if (failed) {
        refresh.reject(new Error("Queue unavailable"));
      } else {
        refresh.resolve({
          sessionId,
          pendingInputs: { items: [first, later], total: 22, queuedCount: transcript ? 1 : 2 },
          inputReceipts: early ? [] : [{ runId: "run-a", state: "pending", queued: true }],
        });
      }
      await action;
      previous?.resolve({ sessionId, pendingInputs: initial });
      await reading;
      expect(host.request.mock.calls.map(([method]) => method)).toEqual([
        "chat.history",
        "chat.history",
        ...(navigated || previous ? ["chat.history"] : []),
        "chat.steerNow",
        "chat.history",
      ]);
      expect(host.chatMessages.at(-1)).toMatchObject({ content: "Live" });
      expect(await queueText(host)).toEqual(failed ? [] : keep ? ["A", "C"] : ["C"]);
      if (failed) {
        expect(view.error).toBe("Queue unavailable");
        expectPage(host, settled);
      } else {
        expectPage(
          host,
          { items: [keep ? first : cancelled, later], total: 22, queuedCount: keep ? 2 : 1 },
          navigated ? 21 : undefined,
        );
        expect(view.queuedCount).toBe(keep ? 2 : 1);
      }
      if (early || transcript) {
        const notices = buildPendingInputItems(view.page.items, { canResend: true }).filter(
          (item) => item.kind === "notice",
        );
        expect(notices.map((item) => item.text)).toEqual([
          receiptOnly ? "Canceled" : "This message could not be started. Send it again.",
        ]);
        expect(notices[0]?.retiredPendingInput?.id).toBe(receiptOnly ? undefined : "A");
      }
    },
  );

  it.each([
    "transcript",
    "chip",
    "receipt",
    "receipt chip",
    "unrelated",
    "superseded",
    "updated",
  ] as const)(
    "keeps late cancellation evidence and unrelated wait reasons across Send now (%s)",
    async (kind) => {
      vi.useFakeTimers();
      onTestFinished(() => {
        vi.useRealTimers();
      });
      const retry = createDeferred<unknown>();
      const refresh = createDeferred<unknown>();
      const history = vi
        .fn()
        .mockRejectedValueOnce(
          new GatewayProtocolRequestTimeoutError({
            method: "chat.history",
            timeoutMs: 30_000,
            requestSent: true,
          }),
        )
        .mockReturnValueOnce(retry.promise)
        .mockReturnValueOnce(refresh.promise);
      const host = makeChatHost({
        sessionKey,
        currentSessionId: sessionId,
        chatRunId: "run",
        requestHandlers: {
          "chat.history": history,
          "chat.steerNow": { status: "interrupted", tools: [] },
        },
      });
      const receipt = kind === "receipt" || kind === "receipt chip";
      const first = {
        ...queuedInput("first", 1),
        queued: kind === "chip" || kind === "receipt chip" ? (true as const) : undefined,
      };
      const steer = {
        ...queuedInput("steer", 2),
        queued: undefined,
        steerNow: { status: "available" as const, tools: [] },
      };
      const waiting = queuedInput("waiting", 3);
      const initial = {
        items: [first, steer, waiting],
        total: 23,
        queuedCount: first.queued ? 2 : 1,
        waitingFor: "automation" as const,
        nextBefore: 21,
      };
      applyChatPendingInputs(host, initial);
      if (kind === "receipt") {
        expect(
          admitQueuedMessageForSession(
            host,
            captureChatOutboxAdmission(host, sessionKey),
            retainedSource("outbox", "first"),
          ),
        ).toBe(true);
      }
      const loading = loadChatHistory(host, { deferBranches: true });
      await vi.advanceTimersByTimeAsync(60_000);
      await loading;
      handleChatGatewayEvent(host, {
        sessionKey,
        runId: "run",
        state: "final",
        seq: 1,
        message: { role: "assistant", content: "Live" },
      });
      const steering = mutateChatPendingInput(host, { kind: "steer", runId: "steer" });
      await vi.dynamicImportSettled();
      expect(history.mock.calls.map(([query]) => query.limit)).toEqual([80, 80, 20]);
      expect(history.mock.calls[1]?.[0].inputRunIds).toEqual(
        first.queued || receipt ? ["first", "waiting"] : ["waiting"],
      );
      const cancelled = {
        ...(kind === "unrelated" ? queuedInput("unknown", 4) : first),
        queued: undefined,
        state: "cancelled" as const,
      };
      retry.resolve({
        sessionId,
        sessionInfo: { key: sessionKey, sessionId, lastRunId: "run", status: "done" },
        messages: [],
        pendingInputs: receipt ? undefined : { items: [cancelled], total: 1, queuedCount: 0 },
        inputReceipts: receipt
          ? [{ runId: "first", state: "pending", cancelled: true }]
          : undefined,
      });
      await vi.advanceTimersByTimeAsync(0);
      const view = expectDefined(getChatPendingInputs(host), "selected page");
      const settled = { ...initial, items: [cancelled, steer, waiting], queuedCount: 1 };
      expect.soft(view.page).toEqual(kind === "unrelated" ? initial : settled);
      expect.soft(view.queuedInputs).toEqual([{ ...waiting, waitingFor: "automation" }]);
      const replacement = { items: [first, waiting], total: 24, nextBefore: 12, queuedCount: 1 };
      if (kind === "superseded") {
        applyChatPendingInputs(host, replacement);
      }
      if (kind === "updated") {
        refresh.resolve({ sessionId, pendingInputs: { ...replacement, items: [waiting] } });
      } else {
        refresh.reject(new Error("Refresh failed"));
      }
      await steering;
      expect(host.request.mock.calls.map(([method]) => method)).toEqual([
        "chat.history",
        "chat.history",
        "chat.steerNow",
        "chat.history",
      ]);
      expect(host.chatMessages.at(-1)).toMatchObject({ content: "Live" });
      expect(await queueText(host)).toEqual(["waiting"]);
      if (kind === "updated" || kind === "superseded") {
        expect(view.error).toBeUndefined();
        expect(view.queuedInputs[0]?.waitingFor).toBeUndefined();
        expectPage(host, kind === "updated" ? { ...replacement, items: [waiting] } : replacement);
        return;
      }
      expect(view.error).toBe("Refresh failed");
      expect.soft(view.queuedInputs).toEqual([{ ...waiting, waitingFor: "automation" }]);
      expect(view.queueBefore).toBe(21);
      expect(view.queuedCount).toBe(1);
      if (kind === "unrelated") {
        expect(view.page).toBe(initial);
        return;
      }
      expectPage(host, settled);
      const notices = buildPendingInputItems(view.page.items, { canResend: receipt }).filter(
        (item) => item.kind === "notice",
      );
      expect(notices).toEqual([
        expect.objectContaining({ key: "pending-input:first:state", text: "Canceled" }),
      ]);
      expect(notices[0]?.retiredPendingInput?.id).toBe(receipt ? undefined : "first");
    },
  );

  const navigationOrders = [
    "history first",
    "navigation first",
    "live final",
    "return to Latest",
    "new on Latest",
    "Earlier fails",
  ] as const;
  it.each(navigationOrders)(
    "keeps only the new queue chip when cancellation overlaps navigation (%s)",
    async (order) => {
      const failed = order === "Earlier fails";
      const live = order === "live final" || failed;
      const returning = order === "return to Latest" || order === "new on Latest";
      const history = createDeferred<unknown>();
      const selection = createDeferred<unknown>();
      const first = queuedInput("first", 22);
      const later = queuedInput("later", 23);
      const cancelled = { ...first, state: "cancelled" as const, queued: undefined };
      const receipt = { runId: "first", state: "pending", cancelled: true };
      const initial = { items: [first], total: 21, queuedCount: 1 };
      const latest = { items: [cancelled, later], total: 22, queuedCount: 1, nextBefore: 21 };
      const read = vi.fn().mockReturnValue(history.promise);
      if (live) {
        vi.useFakeTimers();
        onTestFinished(() => {
          vi.useRealTimers();
        });
        read.mockRejectedValueOnce(
          new GatewayProtocolRequestTimeoutError({
            method: "chat.history",
            timeoutMs: 30_000,
            requestSent: true,
          }),
        );
      }
      const host = makeHost(
        (query: { limit: number; pendingBefore?: number }) => {
          if (returning && query.pendingBefore === 21) {
            return { sessionId, pendingInputs: initial };
          }
          return query.limit === 20 ? selection.promise : read();
        },
        { chatRunId: live ? "run" : null },
      );
      applyChatPendingInputs(host, { ...initial, nextBefore: 21 });
      if (returning) {
        await loadChatPendingInputs(host, 21);
        expectPage(host, initial, 21);
      }
      const load = () => loadChatHistory(host, { deferBranches: true });
      const started = order === "navigation first" ? undefined : load();
      if (live) {
        await vi.advanceTimersByTimeAsync(60_000);
        await started;
        handleChatGatewayEvent(host, {
          sessionKey,
          runId: "run",
          state: "final",
          seq: 1,
          message: { role: "assistant", content: "Live" },
        });
      }
      const before = returning ? undefined : 21;
      const paging = loadChatPendingInputs(host, before);
      await vi.dynamicImportSettled();
      const loading = started ?? load();
      const queries = host.request.mock.calls.map(([, params]) => params);
      const limits = returning ? [20, 80, 20] : live ? [80, 80, 20] : started ? [80, 20] : [20, 80];
      expect(queries).toEqual(
        limits.map((limit) => expect.objectContaining({ limit, inputRunIds: ["first"] })),
      );
      const selected = returning ? latest : { items: [input], total: 22, queuedCount: 1 };
      history.resolve({
        sessionId,
        sessionInfo: { key: sessionKey, sessionId, lastRunId: "run", status: "done" },
        messages: [],
        pendingInputs:
          order === "new on Latest" ? { ...latest, items: [cancelled], queuedCount: 0 } : latest,
        inputReceipts: [receipt],
      });
      await loading;
      if (live) {
        await vi.advanceTimersByTimeAsync(0);
        expect(host.chatMessages.at(-1)).toMatchObject({ content: "Live" });
      }
      if (failed) {
        selection.reject(new Error("Earlier unavailable"));
      } else {
        selection.resolve({ sessionId, pendingInputs: selected, inputReceipts: [receipt] });
      }
      await paging;
      if (failed) {
        expectPage(host, { ...initial, items: [cancelled], queuedCount: 0, nextBefore: 21 });
        expect(getChatPendingInputs(host)?.error).toBe("Earlier unavailable");
      } else {
        expectPage(host, selected, before);
      }
      expect(getChatPendingInputs(host)?.queuedCount).toBe(1);
      expect(readChatInputRunIds(host)).toEqual(["later"]);
      expect(await queueText(host)).toEqual(["later"]);
      expect(host.request.mock.calls.map(([method]) => method)).toEqual(
        limits.map(() => "chat.history"),
      );
    },
  );

  it.each(["stale row and receipt", "stale receipt", "fresh"] as const)(
    "keeps a cancelled outbox run off the queue when Earlier loads behind a live final (%s)",
    async (destination) => {
      vi.useFakeTimers();
      onTestFinished(() => {
        vi.useRealTimers();
      });
      const retry = createDeferred<unknown>();
      const earlier = createDeferred<unknown>();
      const history = vi
        .fn()
        .mockRejectedValueOnce(
          new GatewayProtocolRequestTimeoutError({
            method: "chat.history",
            timeoutMs: 30_000,
            requestSent: true,
          }),
        )
        .mockReturnValueOnce(retry.promise)
        .mockReturnValueOnce(earlier.promise);
      const host = makeHost(history, { chatRunId: "run" });
      applyChatPendingInputs(host, { items: [], total: 21, queuedCount: 0, nextBefore: 21 });
      expect(
        admitQueuedMessageForSession(
          host,
          captureChatOutboxAdmission(host, sessionKey),
          retainedSource("outbox", "first-run"),
        ),
      ).toBe(true);
      const loading = loadChatHistory(host, { deferBranches: true });
      await vi.advanceTimersByTimeAsync(60_000);
      await loading;
      handleChatGatewayEvent(host, {
        sessionKey,
        runId: "run",
        state: "final",
        seq: 1,
        message: { role: "assistant", content: "Live" },
      });
      expect(getChatPendingInputs(host)?.queuedInputs).toEqual([]);
      const paging = loadChatPendingInputs(host, 21);
      await vi.dynamicImportSettled();
      expect(history.mock.calls.map(([params]) => params)).toEqual([
        expect.objectContaining({ limit: 80, inputRunIds: ["first-run"] }),
        expect.objectContaining({ limit: 80, inputRunIds: ["first-run"] }),
        expect.objectContaining({ limit: 20, pendingBefore: 21, inputRunIds: ["first-run"] }),
      ]);
      const receipt = { runId: "first-run", state: "pending", cancelled: true };
      retry.resolve({
        sessionInfo: { key: sessionKey, sessionId, lastRunId: "run", status: "done" },
        messages: [],
        inputReceipts: [receipt],
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(host.chatQueue).toEqual([]);
      const first = queuedInput("first-input", 1, undefined, "first-run");
      const cancelled = { ...first, state: "cancelled" as const, queued: undefined };
      const later = queuedInput("later", 2);
      const fresh = destination === "fresh";
      const offPage = destination === "stale receipt";
      earlier.resolve({
        sessionId,
        pendingInputs: {
          items: offPage ? [later] : [fresh ? cancelled : first, later],
          total: 22,
          queuedCount: fresh ? 1 : 2,
        },
        inputReceipts: fresh ? [receipt] : [{ runId: "first-run", state: "pending", queued: true }],
      });
      await paging;
      expect(await queueText(host)).toEqual(["later"]);
      expect(getChatPendingInputs(host)?.queuedCount).toBe(1);
      expectPage(
        host,
        { items: offPage ? [later] : [cancelled, later], total: 22, queuedCount: 1 },
        21,
      );
      expect(readChatInputRunIds(host)).toEqual(["later"]);
      expect(host.chatMessages.at(-1)).toMatchObject({ content: "Live" });
      expect(host.request.mock.calls.map(([method]) => method)).toEqual([
        "chat.history",
        "chat.history",
        "chat.history",
      ]);
    },
  );

  it.each(["Latest", "direct Latest", "discovery"] as const)(
    "keeps a consumed outbox input retired during %s navigation",
    async (kind) => {
      const history = createDeferred<unknown>();
      const stale = createDeferred<unknown>();
      const earlier = { items: [input], total: 21, queuedCount: 0 };
      const latest = { items: [], total: 22, queuedCount: 2, nextBefore: 11 };
      const host = makeHost((query: { limit: number; pendingBefore?: number }) => {
        if (query.limit !== 20) {
          return history.promise;
        }
        if (query.pendingBefore === 21) {
          return { sessionId, pendingInputs: earlier };
        }
        return kind === "discovery" && !query.pendingBefore
          ? { sessionId, pendingInputs: latest }
          : stale.promise;
      });
      applyChatPendingInputs(host, { items: [], total: 21, queuedCount: 0, nextBefore: 21 });
      if (kind === "direct Latest") {
        await loadChatPendingInputs(host, 21);
      }
      expect(
        admitQueuedMessageForSession(
          host,
          captureChatOutboxAdmission(host, sessionKey),
          retainedSource("first"),
        ),
      ).toBe(true);
      const loading = loadChatHistory(host, { deferBranches: true });
      expect(host.request.mock.calls.at(-1)?.[1]).toMatchObject({ inputRunIds: ["first"] });
      if (kind !== "direct Latest") {
        await loadChatPendingInputs(host, 21);
      }
      expectPage(host, earlier, 21);
      const returning = loadChatPendingInputs(host);
      await vi.dynamicImportSettled();
      const count = kind === "discovery" ? 4 : 3;
      expect(host.request).toHaveBeenCalledTimes(count);
      expect(host.request.mock.calls.at(-1)?.[1]).toMatchObject({
        limit: 20,
        inputRunIds: ["first"],
      });
      history.resolve({
        sessionId,
        messages: [],
        inputReceipts: [{ runId: "first", state: "consumed", consumedByEventId: "saved" }],
      });
      await loading;
      expect(host.chatQueue).toEqual([]);
      const later = queuedInput("later", 2);
      stale.resolve({
        sessionId,
        pendingInputs: { items: [queuedInput("first", 1), later], total: 2, queuedCount: 2 },
        inputReceipts: [{ runId: "first", state: "pending", queued: true }],
      });
      await returning;
      expect(readChatInputRunIds(host)).toEqual(["later"]);
      expect(getChatPendingInputs(host)?.queuedCount).toBe(1);
      expectPage(
        host,
        kind === "discovery" ? latest : { items: [later], total: 1, queuedCount: 1 },
      );
      expect(host.request).toHaveBeenCalledTimes(count);
    },
  );

  it.each(["connection", "owner", "own-only"] as const)(
    "does not refresh a selected cursor outside the original page owner (%s)",
    async (kind) => {
      const response = createDeferred<unknown>();
      const own = kind === "own-only";
      const selected = { items: [{ ...input, endCause: "revoked" as const }], total: 21 };
      const host = makeChatPageHost({
        sessionKey,
        currentSessionId: sessionId,
        chatQueueModeOverride: "interrupt",
        chatEffectiveQueueMode: "interrupt",
        requestHandlers: {
          "chat.history": (params: { pendingBefore?: number }) =>
            params.pendingBefore === 21 ? { sessionId, pendingInputs: selected } : response.promise,
          "chat.pendingInputs.own": { sessionId, pendingInputs: selected },
        },
      });
      if (own) {
        await loadOwnCancelledInputs(host);
      } else {
        applyChatPendingInputs(host, page);
      }
      const loading = loadChatHistory(host, { deferBranches: true });
      if (kind === "owner") {
        clearChatPendingInputs(host);
        applyChatPendingInputs(host, page);
      }
      await loadChatPendingInputs(host, 21);
      expectPage(host, selected, 21);
      const calls = host.request.mock.calls.length;
      if (kind === "connection") {
        host.connectionEpoch++;
      }
      response.resolve({
        sessionId,
        sessionInfo: {
          key: sessionKey,
          sessionId,
          queueMode: "followup",
          effectiveQueueMode: "followup",
        },
        messages: [],
        pendingInputs: { items: [queuedInput("stale", 3)], queuedCount: 1, total: 1 },
      });
      await loading;
      await vi.dynamicImportSettled();
      expect(host.request).toHaveBeenCalledTimes(calls);
      expectPage(host, selected, 21);
      expect(getChatPendingInputs(host)?.queuedInputs).toEqual([]);
      expect(getChatPendingInputs(host)?.ownOnly).toBe(own ? true : undefined);
      if (kind === "connection") {
        expect(host.chatQueueModeOverride).toBe("interrupt");
        expect(host.chatEffectiveQueueMode).toBe("interrupt");
      }
    },
  );

  it.each(["refresh-first", "latest-first"])(
    "lets latest navigation replace a coalesced background custody refresh (%s)",
    async (order) => {
      const refresh = createDeferred<unknown>();
      const latest = createDeferred<unknown>();
      const olderPage: ChatPendingInputsPage = { items: [input], total: 2 };
      const latestPage: ChatPendingInputsPage = { items: [], total: 0 };
      let olderReads = 0;
      const host = makeHost((params: { pendingBefore?: number }) =>
        params.pendingBefore === 2
          ? ++olderReads === 1
            ? { sessionId, pendingInputs: olderPage }
            : refresh.promise
          : latest.promise,
      );
      expect(
        admitQueuedMessageForSession(
          host,
          captureChatOutboxAdmission(host, sessionKey),
          retainedSource("retained-source", input.runId),
        ),
      ).toBe(true);
      applyChatPendingInputs(host, page);
      await loadChatPendingInputs(host, 2);
      expect(host.chatQueue.some((item) => item.id === "retained-source")).toBe(false);

      for (let index = 0; index < 3; index++) {
        applyChatPendingInputs(host, latestPage);
      }
      await vi.waitFor(() => expect(olderReads).toBe(2));
      expect(getChatPendingInputs(host)?.loading).toBe(false);
      expect(getChatPendingInputs(host)?.before).toBe(2);
      const showLatest = loadChatPendingInputs(host);
      const settleRefresh = async () => {
        refresh.resolve({
          sessionId,
          pendingInputs: { items: [{ ...input, state: "cancelled" }], total: 1 },
        });
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 0);
        });
      };
      if (order === "refresh-first") {
        await settleRefresh();
        expect(getChatPendingInputs(host)?.loading).toBe(true);
      }
      latest.resolve({ sessionId, pendingInputs: latestPage });
      await showLatest;
      if (order === "latest-first") {
        await settleRefresh();
      }

      expectPage(host, latestPage);
      expect(host.chatQueue.some((item) => item.id === "retained-source")).toBe(false);
      expect(olderReads).toBe(2);
    },
  );

  it.each(["session", "connection", "source"])(
    "stops invalidated custody rereads after the %s changes",
    async (change) => {
      const response = createDeferred<unknown>();
      const host = makeHost(() => response.promise);
      const history = [{ role: "user", content: "Canonical history" }];
      host.chatMessages = history;
      applyChatPendingInputs(host, page);
      const paging = loadChatPendingInputs(host, 2);
      await vi.waitFor(() => expect(host.request).toHaveBeenCalledTimes(1));
      if (change !== "session") {
        applyChatPendingInputs(host, page);
      }
      if (change === "session") {
        host.currentSessionId = "replacement-session";
      } else if (change === "connection") {
        host.connectionEpoch += 1;
      } else {
        clearChatPendingInputs(host);
        applyChatPendingInputs(host, page);
      }
      response.resolve({
        sessionId,
        pendingInputs: { items: [], total: change === "session" ? 2 : 0 },
      });
      await paging;
      expect(host.chatMessages).toBe(history);
      if (change === "session") {
        expect(getChatPendingInputs(host)).toBeUndefined();
      } else {
        expectPage(host, page);
      }
      expect(host.request).toHaveBeenCalledTimes(1);
    },
  );

  it("keeps the displayed custody page and reports a failed navigation without retrying", async () => {
    const response = createDeferred<unknown>();
    const olderPage: ChatPendingInputsPage = { items: [input], total: 2 };
    const host = makeHost((params: { pendingBefore?: number }) =>
      params.pendingBefore === 2 ? { sessionId, pendingInputs: olderPage } : response.promise,
    );
    applyChatPendingInputs(host, page);
    await loadChatPendingInputs(host, 2);
    const paging = loadChatPendingInputs(host);
    applyChatPendingInputs(host, page);
    response.reject(new Error("Could not load latest messages"));
    await paging;

    expectPage(host, olderPage, 2);
    expect(getChatPendingInputs(host)?.error).toContain("Could not load latest messages");
    const view = renderChatView({ historyState: host, sessionKey });
    const error = "Could not load latest messages";
    expect(
      view.querySelector(".chat-conversation-notices .chat-pending-inputs[role=status]")
        ?.textContent,
    ).toContain(error);
    expect(view.querySelector(".chat-footer")?.textContent).not.toContain(error);
    expect(host.request).toHaveBeenCalledTimes(2);
  });
});

it.each([false, true])(
  "keeps newer queue custody when older history resolves (replacement=%s)",
  async (replacement) => {
    const consumed = queuedInput("Already delivered", 1);
    const waiting = queuedInput("Previously waiting", 22);
    const retained = queuedInput("Still waiting", 22);
    const entered = createDeferred();
    const reply = createDeferred<{ sessionId: string; pendingInputs: ChatPendingInputsPage }>();
    const host = makeHost((params: { pendingBefore?: number }) => {
      expect(params.pendingBefore).toBe(21);
      entered.resolve();
      return reply.promise;
    });
    const held = replacement ? [consumed, waiting] : [consumed];
    applyChatPendingInputs(host, { items: held, total: held.length, queuedCount: held.length });
    applyChatPendingInputs(host, {
      items: [input],
      total: 21,
      nextBefore: 21,
      queuedCount: held.length,
    });
    const reading = loadChatPendingInputs(host, 21);
    const expected = replacement ? [waiting.message.content, retained.message.content] : [];
    try {
      await Promise.race([
        entered.promise,
        reading.then(() => {
          throw new Error("History settled before the deferred reply");
        }),
      ]);
      applyChatPendingInputs(
        host,
        { items: replacement ? [retained] : [], total: 20, queuedCount: expected.length },
        {
          receipts: [
            { runId: consumed.runId!, state: "consumed", consumedByEventId: "older-event" },
          ],
          queriedRunIds: [consumed.runId!],
        },
      );
      expect(await queueText(host)).toEqual(expected);
    } finally {
      reply.resolve({
        sessionId,
        pendingInputs: { items: [consumed], total: 21, queuedCount: 1 },
      });
      await reading;
    }
    expect(getChatPendingInputs(host)?.before).toBe(21);
    expect(await queueText(host)).toEqual(expected);
  },
);
