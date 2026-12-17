import type {
  AcpRuntime,
  AcpRuntimeEvent,
  AcpRuntimeHandle,
  AcpRuntimeTurnResult,
} from "@openclaw/acp-core/runtime/types";
import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { consumeAcpTurnStream } from "./manager.turn-stream.js";

describe("ACP prompt notification settlement", () => {
  it("joins an accepted prompt notification before publishing a completed result", async () => {
    const binding = createDeferred();
    const entered = createDeferred();
    const result = createDeferred<AcpRuntimeTurnResult>();
    const handle: AcpRuntimeHandle = {
      sessionKey: "agent:main:acp:binding",
      backend: "fixture",
      runtimeSessionName: "binding",
    };
    const runtime: AcpRuntime = {
      ensureSession: async () => handle,
      async *runTurn() {},
      startTurn: (input) => ({
        requestId: input.requestId,
        promptStarted: Promise.resolve(),
        events: (async function* () {})(),
        result: result.promise,
        cancel: async () => {},
        closeStream: async () => {},
      }),
      cancel: async () => {},
      close: async () => {},
    };
    const onEvent = vi.fn();
    let settled = false;
    const operation = consumeAcpTurnStream({
      runtime,
      turn: { handle, text: "fixture", mode: "prompt", requestId: "binding" },
      eventGate: { open: true },
      onPromptStarted: async () => {
        entered.resolve();
        await binding.promise;
      },
      onEvent,
    }).then((outcome) => {
      settled = true;
      return outcome;
    });

    try {
      await entered.promise;
      result.resolve({ status: "completed" });
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      expect(settled).toBe(false);
      expect(onEvent).not.toHaveBeenCalled();
    } finally {
      result.resolve({ status: "completed" });
      binding.resolve();
      await operation;
    }
    await expect(operation).resolves.toEqual({ sawOutput: false, terminalStatus: "completed" });
    expect(onEvent).toHaveBeenCalledWith({ type: "done", status: "completed" });
  });
});

describe("ACP agent error responses", () => {
  it.each(["result", "legacy"] as const)(
    "validates the %s response without replacing diagnostics",
    async (boundary) => {
      const handle: AcpRuntimeHandle = {
        sessionKey: "agent:main:acp:binding",
        backend: "fixture",
        runtimeSessionName: "binding",
      };
      const valid = { message: "This account cannot use the selected model.", code: -32603 };
      for (const [response, agentResponse] of [
        [valid, valid],
        [undefined, undefined],
        ["not an error response", undefined],
        [{ message: 42, code: -32603 }, undefined],
        [{ message: valid.message, code: "-32603" }, undefined],
        [{ message: valid.message, code: Number.NaN }, undefined],
      ] as const) {
        const diagnostic = {
          code: "ACP_TURN_FAILED",
          detailCode: "PROVIDER_ERROR",
          message: "host diagnostic",
        };
        const error = { ...diagnostic, retryable: false };
        Object.assign(error, { agentResponse: response });
        const runtime: AcpRuntime = {
          ensureSession: async () => handle,
          async *runTurn() {
            yield { type: "error", ...error };
          },
          ...(boundary === "result"
            ? {
                startTurn: (input: { requestId: string }) => ({
                  requestId: input.requestId,
                  events: (async function* () {})(),
                  result: Promise.resolve({ status: "failed" as const, error }),
                  cancel: async () => {},
                  closeStream: async () => {},
                }),
              }
            : {}),
          cancel: async () => {},
          close: async () => {},
        };
        const onEvent = vi.fn<(event: AcpRuntimeEvent) => void>();
        await expect(
          consumeAcpTurnStream({
            runtime,
            turn: { handle, text: "fixture", mode: "prompt", requestId: "binding" },
            eventGate: { open: true },
            onEvent,
          }),
        ).rejects.toMatchObject({ ...diagnostic, agentResponse });
        const forwarded = onEvent.mock.calls[0]?.[0];
        expect(forwarded).toMatchObject({ type: "error", ...diagnostic, retryable: false });
        expect(forwarded?.type === "error" ? forwarded.agentResponse : undefined).toEqual(
          agentResponse,
        );
      }
    },
  );
});
