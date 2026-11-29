import { expect, test, vi } from "vitest";
import { closeGatewayTestWebSocket } from "../../test/helpers/gateway-websocket.js";
import { persistSessionTranscriptTurn } from "../config/sessions/session-accessor.js";
import * as historyWorker from "../config/sessions/session-history-worker-runtime.js";
import { WorkerTaskError } from "../infra/worker-task-pool.js";
import { emitSessionTranscriptUpdate } from "../sessions/transcript-events.js";
import * as preparedRow from "./session-event-prepared-row.js";
import { waitForSessionEvent } from "./session-message-event.test-support.js";
import * as readers from "./session-transcript-readers.js";
import { rpcReq, writeSessionStore } from "./test-helpers.server.js";
import { setupGatewaySessionsTestHarness } from "./test/server-sessions.test-helpers.js";

const { createSessionStoreDir, openClient } = setupGatewaySessionsTestHarness();

// PROBE (diagnosis only): records every step of the overload publication path.
test.for(["by-id", "count"] as const)(
  "delivers selected-session %s updates after worker overload",
  { repeats: 25 },
  async (read, { signal }) => {
    const calls: string[] = [];
    let phase = "setup";
    let failNext = false;
    const t0 = performance.now();
    const note = (text: string) =>
      calls.push(`${(performance.now() - t0).toFixed(0)}ms ${phase} ${text}`);
    const caller = () =>
      (new Error().stack ?? "")
        .split("\n")
        .slice(3, 8)
        .map((line) => line.trim())
        .join(" < ");
    const originalWorker = historyWorker.readSessionHistoryPageInWorker;
    const originalCount = readers.readSessionMessageCountAsync;
    const originalById = readers.readSessionMessageByIdAsync;
    const originalPrepared = preparedRow.withPreparedEventRow;
    const traced = <T>(label: string, run: () => Promise<T>) => {
      note(`${label} enter`);
      return run().then(
        (value) => {
          note(`${label} resolve`);
          return value;
        },
        (error: unknown) => {
          note(`${label} reject ${String(error)}`);
          throw error;
        },
      );
    };
    const spies = [
      vi.spyOn(historyWorker, "readSessionHistoryPageInWorker").mockImplementation(((
        request: { kind: string },
        abort?: AbortSignal,
      ) => {
        note(`worker ${request.kind} fail=${failNext} ${caller()}`);
        if (failNext) {
          failNext = false;
          return Promise.reject(new WorkerTaskError("worker task capacity reached", "overloaded"));
        }
        return (originalWorker as (...args: unknown[]) => Promise<unknown>)(request, abort);
      }) as never),
      vi
        .spyOn(readers, "readSessionMessageCountAsync")
        .mockImplementation((scope) => traced("count", () => originalCount(scope))),
      vi
        .spyOn(readers, "readSessionMessageByIdAsync")
        .mockImplementation(((...args: Parameters<typeof originalById>) =>
          traced("byId", () => originalById(...args))) as never),
      vi
        .spyOn(preparedRow, "withPreparedEventRow")
        .mockImplementation((projection, query, publish) =>
          traced("preparedRow", () =>
            originalPrepared(projection, query, (row, ancestors) => {
              note("publish callback");
              publish(row, ancestors);
            }),
          ),
        ),
    ];
    signal.addEventListener("abort", () => {
      console.error(`[probe ${read}] ABORT\n${calls.join("\n")}`);
    });
    const { storePath } = await createSessionStoreDir();
    const target = {
      agentId: "main",
      sessionId: "sess-main",
      sessionKey: "agent:main:main",
      storePath,
    };
    await writeSessionStore({
      entries: { main: { sessionId: target.sessionId, updatedAt: Date.now() } },
      storePath,
    });
    const transcriptMessage = {
      role: "user",
      content: [{ type: "text", text: "early selected prompt" }],
      timestamp: Date.now(),
    };
    const persisted = await persistSessionTranscriptTurn(target, {
      messages: [{ eventId: "msg-selected", message: transcriptMessage }],
      updateMode: "none",
    });
    expect(persisted.messages.filter((m) => m.appended)).toHaveLength(1);

    const { ws } = await openClient({ scopes: ["operator.read"] });
    await using cleanup = { [Symbol.asyncDispose]: () => closeGatewayTestWebSocket(ws) };
    void cleanup;
    ws.on("message", (data: unknown) => {
      const message = JSON.parse(String(data)) as {
        type?: string;
        event?: string;
        payload?: Record<string, unknown>;
      };
      if (message.type === "event") {
        note(
          `WS ${message.event} key=${String(message.payload?.sessionKey)} seq=${String(message.payload?.messageSeq)} body=${message.payload?.message !== undefined}`,
        );
      }
    });
    const subscribeRes = await rpcReq(ws, "sessions.messages.subscribe", { key: "main" });
    expect(subscribeRes).toMatchObject({ ok: true, payload: { key: target.sessionKey } });
    const waitForEvent = (event: string) =>
      waitForSessionEvent(ws, event, { sessionKey: target.sessionKey }, signal);
    const update = {
      target,
      message: {
        ...transcriptMessage,
        ...(read === "by-id" ? { content: [{ type: "text", text: "stale queued prompt" }] } : {}),
      },
      ...(read === "by-id" ? { messageId: "msg-selected" } : {}),
    };
    {
      phase = "armed";
      failNext = true;
      const changed = waitForEvent("sessions.changed");
      emitSessionTranscriptUpdate(update);
      const invalidation = await changed;
      expect(invalidation.payload).toMatchObject({
        sessionKey: target.sessionKey,
        phase: "message",
      });
      expect(invalidation.payload).not.toHaveProperty("message");
      expect(invalidation.payload).not.toHaveProperty("messageSeq");
    }

    phase = "second";
    const nextMessage = waitForEvent("session.message");
    emitSessionTranscriptUpdate(update);
    const messageEvent = await nextMessage;
    expect(messageEvent.payload).toMatchObject({
      sessionKey: target.sessionKey,
      messageSeq: 1,
      message: transcriptMessage,
    });
    if (read === "by-id") {
      expect(messageEvent.payload).toMatchObject({
        messageId: "msg-selected",
        message: {
          __openclaw: {
            id: "msg-selected",
            seq: 1,
            transcriptPosition: { source: expect.any(String), rawSeq: expect.any(Number) },
          },
        },
      });
    }
    console.error(`[probe ${read}] PASS\n${calls.join("\n")}`);
    for (const spy of spies) {
      spy.mockRestore();
    }
  },
);
