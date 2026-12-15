import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { WorkerTaskError } from "../../infra/worker-task-pool.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { chatHistoryHandlers } from "./chat-history-handler.js";
import * as chatHistoryPages from "./chat-history-pages.js";
import * as chatHistoryRecovery from "./chat-history-recovery.js";
import { createHistoryReadContext } from "./chat-history.test-helpers.js";
import type { RespondFn } from "./types.js";

describe("chat history worker availability", () => {
  it.each([
    { code: "overloaded", message: "session history is busy; retry shortly" },
    { code: "unavailable", message: "session history is temporarily unavailable; retry shortly" },
    { code: "timeout", message: "session history read timed out; retry shortly" },
  ] as const)(
    "returns retryable history errors when a worker is $code",
    async ({ code, message }) => {
      await withOpenClawTestState({ scenario: "minimal" }, async () => {
        setRuntimeConfigSnapshot({});
        const context = await createHistoryReadContext();
        const readSpy = vi
          .spyOn(chatHistoryPages, "readChatHistoryPage")
          .mockRejectedValue(new WorkerTaskError("internal worker failure detail", code));
        try {
          for (const method of ["chat.history", "chat.startup"] as const) {
            const respond = vi.fn<RespondFn>();
            await expectDefined(
              chatHistoryHandlers[method],
              "history handler",
            )({
              params: { sessionKey: "agent:main:worker-availability" },
              client: null,
              context,
              respond,
              req: { type: "req", id: "worker-availability", method },
              isWebchatConnect: () => false,
            });
            expect(respond).toHaveBeenCalledExactlyOnceWith(
              false,
              undefined,
              expect.objectContaining({
                code: "UNAVAILABLE",
                message,
                retryable: true,
                retryAfterMs: 250,
                details: { method },
              }),
            );
          }
        } finally {
          readSpy.mockRestore();
        }
      });
    },
  );

  it("preserves unexpected history worker failures for the request error owner", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      setRuntimeConfigSnapshot({});
      const context = await createHistoryReadContext();
      const failure = new WorkerTaskError("unexpected worker task failure", "failed");
      const readSpy = vi
        .spyOn(chatHistoryPages, "readChatHistoryPage")
        .mockRejectedValueOnce(failure);
      const respond = vi.fn<RespondFn>();
      try {
        await expect(
          expectDefined(
            chatHistoryHandlers["chat.history"],
            "history handler",
          )({
            params: { sessionKey: "agent:main:worker-availability" },
            client: null,
            context,
            respond,
            req: { type: "req", id: "worker-availability", method: "chat.history" },
            isWebchatConnect: () => false,
          }),
        ).rejects.toBe(failure);
        expect(respond).not.toHaveBeenCalled();
      } finally {
        readSpy.mockRestore();
      }
    });
  });

  it.each(["chat.history", "chat.startup"] as const)(
    "waits for a transient run change to settle during %s",
    async (method) => {
      await withOpenClawTestState({ scenario: "minimal" }, async () => {
        setRuntimeConfigSnapshot({});
        const context = await createHistoryReadContext();
        let reads = 0;
        const cutSpy = vi
          .spyOn(chatHistoryRecovery, "captureHistoryRunCut")
          .mockImplementation(() => () => (++reads <= 3 ? ("run-changed" as const) : undefined));
        const respond = vi.fn<RespondFn>();
        try {
          await expectDefined(
            chatHistoryHandlers[method],
            "history handler",
          )({
            params: { sessionKey: "agent:main:run-change-settle" },
            client: null,
            context,
            respond,
            req: { type: "req", id: "run-change-settle", method },
            isWebchatConnect: () => false,
          });
          expect(reads).toBe(4);
          expect(respond).toHaveBeenCalledOnce();
          const [ok, payload, error] = respond.mock.calls[0]!;
          expect(error).toBeUndefined();
          expect(ok).toBe(true);
          expect(payload).toMatchObject({ messages: [] });
        } finally {
          cutSpy.mockRestore();
        }
      });
    },
  );

  it("returns retryable UNAVAILABLE when run changes persist past the settle budget", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      setRuntimeConfigSnapshot({});
      const context = await createHistoryReadContext();
      const cutSpy = vi
        .spyOn(chatHistoryRecovery, "captureHistoryRunCut")
        .mockImplementation(() => () => "run-changed" as const);
      const respond = vi.fn<RespondFn>();
      try {
        await expectDefined(
          chatHistoryHandlers["chat.history"],
          "history handler",
        )({
          params: { sessionKey: "agent:main:run-change-exhausted" },
          client: null,
          context,
          respond,
          req: { type: "req", id: "run-change-exhausted", method: "chat.history" },
          isWebchatConnect: () => false,
        });
        expect(respond).toHaveBeenCalledExactlyOnceWith(
          false,
          undefined,
          expect.objectContaining({
            code: "UNAVAILABLE",
            message: "session run changed while reading history; reload the conversation",
            retryable: true,
            retryAfterMs: 250,
            details: { method: "chat.history" },
          }),
        );
      } finally {
        cutSpy.mockRestore();
      }
    });
  });

  it("aborts promptly when the request signal fires during run-change settling", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      setRuntimeConfigSnapshot({});
      const context = await createHistoryReadContext();
      const abortController = new AbortController();
      let reads = 0;
      const cutSpy = vi
        .spyOn(chatHistoryRecovery, "captureHistoryRunCut")
        .mockImplementation(() => () => {
          reads += 1;
          if (reads === 2) {
            setTimeout(() => abortController.abort(new Error("client disconnected")), 5);
          }
          return "run-changed" as const;
        });
      const respond = vi.fn<RespondFn>();
      try {
        await expect(
          expectDefined(
            chatHistoryHandlers["chat.history"],
            "history handler",
          )({
            params: { sessionKey: "agent:main:run-change-abort" },
            client: null,
            context,
            respond,
            signal: abortController.signal,
            req: { type: "req", id: "run-change-abort", method: "chat.history" },
            isWebchatConnect: () => false,
          }),
        ).rejects.toThrow(/client disconnected/);
        expect(reads).toBe(2);
        expect(respond).not.toHaveBeenCalled();
      } finally {
        cutSpy.mockRestore();
      }
    });
  });
});
