import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { withinTest } from "../../../test/helpers/promise.js";
import { registerAgentSessionLoopTestLifecycle } from "../../agents/sessions/agent-session-loop-correctness.test-support.js";
import {
  appendTranscriptMessage,
  listSessionPendingInputs,
  loadSessionEntry,
  loadTranscriptEventsSync,
  patchSessionEntryCore,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import {
  resolveSqliteScope,
  toDatabaseOptions,
} from "../../config/sessions/session-accessor.sqlite-scope.js";
import { readActiveTranscriptEntryAnchor } from "../../config/sessions/session-accessor.sqlite-transcript-admitted-read.js";
import { rewriteTranscriptMessageAtAnchor } from "../../config/sessions/session-accessor.transcript.js";
import { waitForSessionTranscriptIndexReconcile } from "../../config/sessions/session-transcript-reconcile.js";
import * as reconcile from "../../config/sessions/session-transcript-reconcile.js";
import {
  holdReconcileAck,
  useReconcileWorkerObserver,
} from "../../config/sessions/session-transcript-reconcile.test-support.js";
import { WRITER_QUEUES } from "../../config/sessions/store-writer-state.js";
import { rotateAgentEventLifecycleGeneration } from "../../infra/agent-events.js";
import { GatewayOperatorAccessUnavailableError } from "../../infra/operator-authority-error.js";
import { getSessionControllerWorkCount } from "../../sessions/session-controller.lifecycle.js";
import { rpcSourceTesting } from "../../sessions/session-lifecycle-admission.test-support.js";
import { confirmPersistedRecording } from "../../sessions/user-turn-transcript-updates.js";
import { preparePersistedUserTurnMessageForTranscriptWrite } from "../../sessions/user-turn-transcript.metadata.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { handleGatewayRequest } from "../server-methods.js";
import { pendingChatSendDedupeKey } from "../server-shared.js";
import { getSessionRowProjection } from "../session-row-projection-access.js";
import { dispatchInboundMessageMock, installGatewayTestHooks } from "../test-helpers.js";
import {
  holdSessionWriter,
  observeChatReservation,
} from "./chat-send-admission-fixtures.test-support.js";
import * as attachments from "./chat-send-attachments.js";
import { useBrowserFollowupFixture } from "./chat-send-pending-inputs.test-support.js";
import { settleCommittedAssistantMedia } from "./chat-transcript-media-enrichment.js";
import { initializeSessionReadContext } from "./sessions-read-cache.test-support.js";
import type { RespondFn } from "./types.js";

vi.mock("node:worker_threads", async () =>
  (
    await import("../../config/sessions/session-transcript-reconcile.test-support.js")
  ).createObservedWorkerThreads(),
);
const observer = useReconcileWorkerObserver();

async function sendWithStalledRepair(fixture: Awaited<ReturnType<typeof createRebuildingFixture>>) {
  const hold = holdReconcileAck(observer, "plan-start", fixture.scope.sessionId);
  const config = fixture.context.getRuntimeConfig;
  using timer = vi.spyOn(AbortSignal, "timeout");
  const cfg = { ...config(), timeouts: { "gateway.chat-history-wait": 100 } };
  fixture.context.getRuntimeConfig = () => cfg;
  try {
    const request = fixture.send();
    await hold.paused;
    const response = await request;
    expect(timer).toHaveBeenCalledWith(100);
    expect(reconcile.isSessionTranscriptIndexReconcileRunning(fixture.databaseOptions)).toBe(true);
    return response;
  } finally {
    fixture.context.getRuntimeConfig = config;
    observer.onTask = undefined;
    hold.release();
  }
}

installGatewayTestHooks();
registerAgentSessionLoopTestLifecycle();
const createBrowserFollowupFixture = useBrowserFollowupFixture();

async function createRebuildingFixture() {
  const fixture = await createBrowserFollowupFixture({
    active: false,
    persistDuringDispatch: true,
  });
  const runId = fixture.params.idempotencyKey;
  await appendTranscriptMessage(fixture.scope, {
    eventId: "current-leaf",
    message: { role: "assistant", content: "Existing response.", timestamp: 2 },
  });
  fixture.params.expectedLeafEntryId = "current-leaf";
  const databaseOptions = toDatabaseOptions(resolveSqliteScope(fixture.scope));
  await waitForSessionTranscriptIndexReconcile(databaseOptions);
  const before = loadTranscriptEventsSync(fixture.scope);
  const markRebuilding = () =>
    openOpenClawAgentDatabase(databaseOptions)
      .db.prepare(
        "UPDATE session_transcript_index_state SET needs_rebuild = 1 WHERE session_id = ?",
      )
      .run(fixture.scope.sessionId);
  const assertNoDispatch = async () => {
    expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
    expect(rpcSourceTesting.size).toBe(0);
    expect(fixture.context.dedupe.has(pendingChatSendDedupeKey(runId))).toBe(false);
    expect(await listSessionPendingInputs(fixture.scope)).toEqual({ items: [], total: 0 });
    expect(loadTranscriptEventsSync(fixture.scope)).toEqual(before);
    expect(getSessionControllerWorkCount()).toBe(0);
  };
  const send = async (method = "chat.send", params: unknown = fixture.params) => {
    const respond = vi.fn<RespondFn>();
    await handleGatewayRequest({
      req: { type: "req", id: runId, method, params },
      client: fixture.client,
      context: fixture.context,
      respond,
      isWebchatConnect: () => true,
    });
    return respond;
  };
  return {
    ...fixture,
    sendBound: fixture.send,
    send,
    databaseOptions,
    beforeSession: loadSessionEntry(fixture.scope),
    markRebuilding,
    assertNoDispatch,
    async [Symbol.asyncDispose]() {
      await waitForSessionTranscriptIndexReconcile(databaseOptions);
      await fixture.cleanup();
    },
  };
}

it("admits a guarded follow-up immediately after confirming a recording in a large chat", async () => {
  await using fixture = await createRebuildingFixture();
  const { scope } = fixture;
  await appendTranscriptMessage(scope, {
    eventId: "long",
    message: { role: "user", content: "x".repeat(4 * 1024 * 1024), timestamp: 3 },
  });
  const message = preparePersistedUserTurnMessageForTranscriptWrite(
    {
      role: "user",
      content: "",
      timestamp: 4,
      __openclaw: { chatSendRuntime: { recordingRevision: "revision" } },
    },
    scope,
  );
  expect(message?.excludeFromContext).toBe(true);
  await appendTranscriptMessage(scope, { eventId: "clip", message });
  await waitForSessionTranscriptIndexReconcile(fixture.databaseOptions);
  const anchor = readActiveTranscriptEntryAnchor({ ...scope, entryId: "clip" });
  if (!anchor) {
    throw new Error("Missing recording anchor");
  }
  const admission = { ...anchor, logicalTurnId: "clip", role: "user" as const };
  const state = () =>
    openOpenClawAgentDatabase(fixture.databaseOptions)
      .db.prepare(
        "SELECT needs_rebuild, context_eligible FROM session_transcript_index_state JOIN session_transcript_active_events USING (session_id) WHERE session_id = ? AND event_seq = ?",
      )
      .get(scope.sessionId, anchor.rawSeq);
  expect(await confirmPersistedRecording(admission, "other")).toBeUndefined();
  expect(state()).toMatchObject({ needs_rebuild: 0, context_eligible: 0 });
  expect(await confirmPersistedRecording(admission, "revision")).toBeDefined();
  expect(state()).toMatchObject({ needs_rebuild: 0, context_eligible: 1 });
  fixture.params.expectedLeafEntryId = "clip";
  expect((await fixture.send()).mock.calls[0]?.[0]).toBe(true);
  await fixture.finishDispatch();
  expect(dispatchInboundMessageMock).toHaveBeenCalledOnce();
});

function expectRebuildingResponse(respond: ReturnType<typeof vi.fn<RespondFn>>) {
  expect(respond).toHaveBeenCalledExactlyOnceWith(false, undefined, {
    code: "UNAVAILABLE",
    message: "Chat history is rebuilding. Try again shortly.",
    details: { method: "chat.send" },
    retryable: true,
    retryAfterMs: 250,
  });
  expect(JSON.stringify(respond.mock.calls)).not.toContain("cloud-session");
}

it("does not wait on healthy admission or prepare a committed attachment again on cold replay", async () => {
  await using fixture = await createRebuildingFixture();
  using preparation = vi.spyOn(attachments, "prepareChatSendAttachments");
  using wait = vi.spyOn(reconcile, "waitForSessionTranscriptProjection");
  fixture.params.attachments = [
    {
      type: "file",
      mimeType: "text/plain",
      fileName: "review.txt",
      content: Buffer.from("Original file").toString("base64"),
    },
  ];
  const accepted = await fixture.send();
  expect(accepted.mock.calls[0]?.[0]).toBe(true);
  expect(wait).not.toHaveBeenCalled();
  await fixture.finishDispatch();
  const before = loadTranscriptEventsSync(fixture.scope);
  fixture.context.dedupe.clear();
  fixture.markRebuilding();
  expectRebuildingResponse(await fixture.send());
  await waitForSessionTranscriptIndexReconcile(fixture.databaseOptions);
  expect(preparation).toHaveBeenCalledOnce();
  expect(dispatchInboundMessageMock).toHaveBeenCalledOnce();
  expect(loadTranscriptEventsSync(fixture.scope)).toEqual(before);
});

it("preserves the order of two sends across the same repair", async ({ signal }) => {
  await using fixture = await createRebuildingFixture();
  const hold = holdReconcileAck(observer, "plan-start", fixture.scope.sessionId);
  fixture.markRebuilding();
  const first = fixture.send();
  const secondParams = { ...fixture.params, message: "Second question", idempotencyKey: "second" };
  let second: ReturnType<typeof fixture.send> | undefined;
  try {
    await withinTest(hold.paused, signal);
    using reservation = observeChatReservation(fixture.context, "second");
    second = fixture.sendBound(undefined, {}, secondParams);
    await withinTest(reservation.wait(second), signal);
    expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
  } finally {
    observer.onTask = undefined;
    hold.release();
  }
  expect((await first).mock.calls[0]?.[0]).toBe(true);
  fixture.releaseDispatch();
  expect((await second).mock.calls[0]?.[0]).toBe(true);
  await fixture.finishDispatch();
  expect(dispatchInboundMessageMock).toHaveBeenCalledTimes(2);
  expect(
    dispatchInboundMessageMock.mock.calls.map(([request]) => request.ctx.BodyForAgent),
  ).toEqual([fixture.params.message, secondParams.message]);
});

async function preparePictureReply(
  fixture: Awaited<ReturnType<typeof createRebuildingFixture>>,
  originalText: string,
) {
  const { scope, databaseOptions } = fixture;
  await appendTranscriptMessage(scope, {
    eventId: "long",
    message: { role: "user", content: "x".repeat(4 * 1024 * 1024), timestamp: 3 },
  });
  const url = "https://example.test/chart.png";
  await appendTranscriptMessage(scope, {
    eventId: "report",
    message: {
      role: "assistant",
      content: [{ type: "text", text: originalText }],
      stopReason: "stop",
      timestamp: 4,
      __openclaw: { runId: "chart-run" },
    },
  });
  await waitForSessionTranscriptIndexReconcile(databaseOptions);
  const state = () =>
    openOpenClawAgentDatabase(databaseOptions)
      .db.prepare(
        "SELECT needs_rebuild,leaf_event_id FROM session_transcript_index_state WHERE session_id=?",
      )
      .get(scope.sessionId);
  expect(state()).toMatchObject({ needs_rebuild: 0, leaf_event_id: "report" });
  const media = { type: "image" as const, url };
  const settle = async () => {
    const result = await settleCommittedAssistantMedia({
      scope,
      messageId: "report",
      runId: "chart-run",
      content: [{ type: "text", text: "Chart ready." }, media],
      mediaUrls: [url],
      mediaBySource: new Map([[url, [media]]]),
      expectedLifecycleRevision: null,
      assertCurrent() {},
    });
    expect(result?.messageId).toBe("report");
  };
  return { state, settle };
}

it.each([
  ["changes the", "Chart ready.\nMEDIA:https://example.test/chart.png"],
  ["adds the first", ""],
])(
  "keeps chat.history readable when a picture reply %s caption in a large chat",
  async (_, originalText) => {
    await using fixture = await createRebuildingFixture();
    await initializeSessionReadContext(fixture.context);
    await getSessionRowProjection(fixture.context)!.ensureMaterialized();
    const history = async () => {
      const response = await fixture.send("chat.history", {
        sessionKey: fixture.scope.sessionKey,
        limit: 1,
      });
      const [ok, payload, error] = response.mock.calls[0]!;
      expect(ok, error?.message).toBe(true);
      return payload;
    };
    await history();
    const { state, settle } = await preparePictureReply(fixture, originalText);
    const hold = holdReconcileAck(observer, "plan-start", fixture.scope.sessionId);
    try {
      await settle();
      expect(state()).toMatchObject({ needs_rebuild: 0, leaf_event_id: "report" });
      expect(await history()).toMatchObject({
        messages: [
          {
            role: "assistant",
            content: [{ type: "text", text: "Chart ready." }, { type: "image" }],
          },
        ],
      });
    } finally {
      observer.onTask = undefined;
      hold.release();
    }
  },
);

it("rebuilds after a message leaves the context of a large chat and admits a send during the rebuild once", async ({
  signal,
}) => {
  await using fixture = await createRebuildingFixture();
  const { scope } = fixture;
  const { state, settle } = await preparePictureReply(
    fixture,
    "Chart ready.\nMEDIA:https://example.test/chart.png",
  );
  const hold = holdReconcileAck(observer, "plan-start", scope.sessionId);
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  using timer = vi.spyOn(AbortSignal, "timeout").mockImplementation((milliseconds) => {
    if (milliseconds === 3000) {
      hold.release();
    }
    return timeout(milliseconds);
  });
  let accepted: Awaited<ReturnType<typeof fixture.send>>;
  try {
    await settle();
    const anchor = readActiveTranscriptEntryAnchor({ ...scope, entryId: "long" });
    await rewriteTranscriptMessageAtAnchor(anchor!, (message) => ({
      ...(message as Record<string, unknown>),
      excludeFromContext: true,
    }));
    await withinTest(hold.paused, signal);
    fixture.params.expectedLeafEntryId = "report";
    accepted = await fixture.send();
  } finally {
    observer.onTask = undefined;
    hold.release();
  }
  expect(timer).toHaveBeenCalledWith(3000);
  expect(state()).toMatchObject({ needs_rebuild: 0 });
  expect(accepted.mock.calls[0]).toMatchObject({ 0: true, 1: { status: "started" } });
  await fixture.finishDispatch();
  expect(dispatchInboundMessageMock).toHaveBeenCalledOnce();
  expect(loadTranscriptEventsSync(scope)).toHaveLength(6);
});

it("rejects without mutation, then admits the same safe retry exactly once after reconciliation", async () => {
  await using fixture = await createRebuildingFixture();
  fixture.markRebuilding();
  expectRebuildingResponse(await sendWithStalledRepair(fixture));
  await fixture.assertNoDispatch();
  expect(loadSessionEntry(fixture.scope)).toEqual(fixture.beforeSession);
  await waitForSessionTranscriptIndexReconcile(fixture.databaseOptions);
  const accepted = await fixture.send();
  expect(accepted.mock.calls[0]).toMatchObject({ 0: true, 1: { status: "started" } });
  await fixture.finishDispatch();
  const after = loadTranscriptEventsSync(fixture.scope);
  expect(
    after.filter(
      (event) =>
        isRecord(event) &&
        event.type === "message" &&
        isRecord(event.message) &&
        event.message.role === "user",
    ),
  ).toHaveLength(2);
  const replay = await fixture.send();
  expect(replay.mock.calls[0]?.[0]).toBe(true);
  expect(dispatchInboundMessageMock).toHaveBeenCalledOnce();
  expect(loadTranscriptEventsSync(fixture.scope)).toEqual(after);
});

it.each(["active leaf", "settings"] as const)(
  "still rejects changed %s on the retry",
  async (change) => {
    await using fixture = await createRebuildingFixture();
    fixture.params.expectedPermissionMode = null;
    fixture.markRebuilding();
    expectRebuildingResponse(await sendWithStalledRepair(fixture));
    await fixture.assertNoDispatch();
    await waitForSessionTranscriptIndexReconcile(fixture.databaseOptions);
    if (change === "active leaf") {
      fixture.params.expectedLeafEntryId = "obsolete-leaf";
    } else {
      await patchSessionEntryCore(fixture.scope, () => ({ permissionMode: "full" }));
    }
    const response = await fixture.send();
    expect(response.mock.calls[0]?.[2]).toMatchObject({
      code: "INVALID_REQUEST",
      details: {
        reason: change === "active leaf" ? "active-leaf-changed" : "session-settings-changed",
      },
    });
    await fixture.assertNoDispatch();
  },
);

it.for(["caller deadline", "operation deadline", "abort"] as const)(
  "withdraws a blocked writer after repair on %s",
  async (change, { signal }) => {
    await using fixture = await createRebuildingFixture();
    const { scope, params } = fixture;
    const cfg = {
      ...fixture.context.getRuntimeConfig(),
      timeouts: { "gateway.chat-history-wait": change === "operation deadline" ? 2000 : 10000 },
    };
    fixture.context.getRuntimeConfig = () => cfg;
    if (change === "caller deadline") {
      params.timeoutMs = 2000;
    }
    const hold = holdReconcileAck(observer, "plan-start", scope.sessionId);
    fixture.markRebuilding();
    const request = fixture.send();
    let writer: ReturnType<typeof holdSessionWriter> | undefined;
    try {
      await withinTest(hold.paused, signal);
      writer = holdSessionWriter(scope.storePath);
      await withinTest(writer.entered, signal);
      hold.release();
      await withinTest(waitForSessionTranscriptIndexReconcile(fixture.databaseOptions), signal);
      const pending = () => WRITER_QUEUES.get(scope.storePath)?.pending;
      await vi.waitFor(() => expect(pending()).toHaveLength(1));
      if (change === "abort") {
        const stopped = await fixture.send("chat.abort", {
          sessionKey: scope.sessionKey,
          runId: params.idempotencyKey,
        });
        expect(stopped.mock.calls[0]?.[1]).toMatchObject({ aborted: true });
      }
      const started = performance.now();
      const response = await withinTest(request, signal);
      expect(performance.now() - started).toBeLessThan(change === "abort" ? 1000 : 3000);
      if (change === "abort") {
        expect(response.mock.calls[0]?.[1]).toMatchObject({
          status: "timeout",
          summary: "aborted",
        });
      } else {
        expectRebuildingResponse(response);
      }
      expect(pending()).toHaveLength(0);
      expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
    } finally {
      observer.onTask = undefined;
      hold.release();
      writer?.release();
      await writer?.finished;
      await request;
    }
    await fixture.assertNoDispatch();
  },
);

it.for(["branch", "settings", "session", "access", "abort", "caller deadline"] as const)(
  "does not dispatch after a change during history recovery: %s",
  async (change, { signal }) => {
    await using fixture = await createRebuildingFixture();
    const { scope, params } = fixture;
    const seed = fixture.activeTranscript.at(-1);
    if (!isRecord(seed) || typeof seed.id !== "string" || !fixture.beforeSession) {
      throw new Error("Missing original session anchor");
    }
    params.expectedPermissionMode = null;
    const config = fixture.context.getRuntimeConfig();
    const cfg = { ...config, timeouts: { "gateway.chat-history-wait": 10000 } };
    fixture.context.getRuntimeConfig = () => cfg;
    if (change === "caller deadline") {
      params.timeoutMs = 1500;
    }
    const hold = holdReconcileAck(observer, "plan-start", scope.sessionId);
    fixture.markRebuilding();
    let revoked = false;
    using timer = vi.spyOn(AbortSignal, "timeout");
    const request = fixture.sendBound(vi.fn(), {
      sessionMutationCommitGuard: () => {
        if (revoked) {
          throw new GatewayOperatorAccessUnavailableError();
        }
      },
    });
    try {
      await withinTest(hold.paused, signal);
      const writer = holdSessionWriter(scope.storePath);
      try {
        await withinTest(writer.entered, signal);
        if (change !== "caller deadline") {
          expect(timer).toHaveBeenCalledWith(10000);
        }
        expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
      } finally {
        writer.release();
        await writer.finished;
      }
      if (change === "settings") {
        await patchSessionEntryCore(scope, () => ({ permissionMode: "full" }));
      } else if (change === "session") {
        await replaceSessionEntry(scope, { ...fixture.beforeSession, sessionId: "replacement" });
      } else if (change === "branch") {
        await appendTranscriptMessage(scope, {
          eventId: "sibling",
          parentId: seed.id,
          message: { role: "assistant", content: "Other branch" },
        });
      } else if (change === "access") {
        revoked = true;
      } else {
        if (change === "abort") {
          const stopped = await fixture.send("chat.abort", {
            sessionKey: scope.sessionKey,
            runId: params.idempotencyKey,
          });
          expect(stopped.mock.calls[0]?.[1]).toMatchObject({ aborted: true });
        }
        const result = await withinTest(request, signal);
        expect(result.mock.calls[0]?.[1]).not.toMatchObject({ status: "started" });
        expect(reconcile.isSessionTranscriptIndexReconcileRunning(fixture.databaseOptions)).toBe(
          true,
        );
      }
    } finally {
      observer.onTask = undefined;
      hold.release();
    }
    const result = await request;
    if (change !== "abort" && change !== "caller deadline") {
      expect(result.mock.calls[0]?.[0]).toBe(false);
    }
    await waitForSessionTranscriptIndexReconcile(fixture.databaseOptions);
    expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
    expect(await listSessionPendingInputs(scope)).toEqual({ items: [], total: 0 });
    expect(
      loadTranscriptEventsSync(scope).some(
        (event) =>
          isRecord(event) && isRecord(event.message) && event.message.content === params.message,
      ),
    ).toBe(false);
  },
);

it.for(["expired", "removed", "lifecycle rotation", "chat abort"] as const)(
  "never revives a %s reservation while projection is rebuilding",
  async (change, { signal }) => {
    await using fixture = await createRebuildingFixture();
    const runId = fixture.params.idempotencyKey;
    const writer = holdSessionWriter(fixture.scope.storePath);
    let request: ReturnType<typeof fixture.send> | undefined;
    try {
      await writer.entered;
      fixture.markRebuilding();
      let key: string;
      {
        using reservation = observeChatReservation(fixture.context, runId);
        key = reservation.key;
        request = fixture.send();
        await withinTest(reservation.wait(request), signal);
        expect(fixture.context.dedupe.has(key)).toBe(true);
      }
      if (change === "removed") {
        fixture.context.dedupe.delete(key);
      } else if (change === "expired") {
        const reservation = fixture.context.dedupe.get(key);
        if (!reservation || !isRecord(reservation.payload)) {
          throw new Error("Expected a live pending chat reservation");
        }
        fixture.context.dedupe.set(key, {
          ...reservation,
          payload: { ...reservation.payload, expiresAtMs: 1 },
        });
      } else if (change === "lifecycle rotation") {
        rotateAgentEventLifecycleGeneration();
      } else {
        const abortResponse = await fixture.send("chat.abort", {
          sessionKey: fixture.scope.sessionKey,
          runId,
        });
        expect(abortResponse.mock.calls[0]?.[1]).toMatchObject({ aborted: true });
      }
      writer.release();
      await writer.finished;
      const response = await request;
      expect(JSON.stringify(response.mock.calls)).not.toContain("cloud-session");
      await fixture.assertNoDispatch();
      await waitForSessionTranscriptIndexReconcile(fixture.databaseOptions);
      const aborted = { status: "timeout", summary: "aborted" };
      expect(response.mock.calls[0]?.[1]).toMatchObject(aborted);
      const retry = await fixture.send();
      expect(retry).toHaveBeenCalledExactlyOnceWith(
        true,
        expect.objectContaining(aborted),
        undefined,
        { cached: true },
      );
      fixture.params.message = "A different input must not reuse the aborted request.";
      expect(await fixture.send()).toHaveBeenCalledExactlyOnceWith(
        false,
        undefined,
        expect.objectContaining({
          code: "INVALID_REQUEST",
          details: { reason: "chat-request-conflict" },
        }),
      );
      await fixture.assertNoDispatch();
    } finally {
      writer.release();
      await writer.finished;
      await request;
    }
  },
);
