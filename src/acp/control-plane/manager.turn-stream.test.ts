import type {
  AcpRuntime,
  AcpRuntimeHandle,
  AcpRuntimeTurnResult,
} from "@openclaw/acp-core/runtime/types";
import { assert, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { resolveEmbeddedRunTerminal } from "../../agents/embedded-agent-runner/run/terminal-resolution.js";
import { makeTerminalInput } from "../../agents/embedded-agent-runner/run/terminal-resolution.test-support.js";
import { resolveDeferredLifecycleTerminal } from "../../auto-reply/reply/agent-lifecycle-terminal.js";
import { projectSessionRunFailurePresentation } from "../../sessions/session-run-error-presentation.js";
import { readProviderRunFailurePresentation } from "../../shared/provider-run-failure-presentation.js";
import { AcpRuntimeError } from "../runtime/errors.js";
import { consumeAcpTurnStream } from "./manager.turn-stream.js";

describe("ACP prompt notification settlement", () => {
  it("settles accepted prompts and preserves native model-failure recovery", async () => {
    const binding = createDeferred();
    const entered = createDeferred();
    let result = createDeferred<AcpRuntimeTurnResult>();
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

    const nativeError = {
      code: "RUNTIME",
      message: `Internal error: ${JSON.stringify({
        error: {
          code: 404,
          message: "This model is no longer available to new users.",
          status: "NOT_FOUND",
        },
      })}`,
    };
    result = createDeferred<AcpRuntimeTurnResult>();
    result.resolve({ status: "failed", error: nativeError });
    const failure: unknown = await consumeAcpTurnStream({
      runtime,
      turn: { handle, text: "fixture", mode: "prompt", requestId: "provider-failure" },
      eventGate: { open: true },
    }).catch((error: unknown) => error);
    assert(failure instanceof AcpRuntimeError);
    const resolved = await resolveEmbeddedRunTerminal(
      makeTerminalInput({
        assistant: undefined,
        attemptOverrides: {
          terminal: { kind: "failed", source: "prompt", error: failure },
          replayMetadata: { hadPotentialSideEffects: false, replaySafe: false },
        },
      }),
    );
    assert(resolved.action === "complete");
    expect(resolved.result.meta.error?.reason).toBe("model_not_found");
    const failedResult = {
      ...resolved.result,
      meta: {
        ...resolved.result.meta,
        agentMeta: { sessionId: "binding", provider: "fallback-provider", model: "fallback-model" },
      },
    };
    const terminal = resolveDeferredLifecycleTerminal(
      failedResult,
      nativeError.message,
      resolved.result.payloads?.find((payload) => payload.isError)?.text,
    );
    expect(terminal.metadata.errorObservation).toEqual({ failoverReason: "model_not_found" });
    const presentation = readProviderRunFailurePresentation(terminal.metadata.errorObservation);
    expect(presentation).toMatchObject({
      recoveries: ["choose_model"],
      description: expect.any(String),
    });
    const storedPresentation = projectSessionRunFailurePresentation({
      summary: terminal.error,
      observation: terminal.metadata.errorObservation,
    });
    expect(storedPresentation).toEqual(presentation);
    expect(projectSessionRunFailurePresentation({ storedPresentation })).toEqual(presentation);
    expect(
      resolveDeferredLifecycleTerminal(failedResult, undefined, terminal.error, {
        errorObservation: undefined,
      }).metadata,
    ).toEqual({ errorObservation: undefined });
  });
});
