import assert from "node:assert/strict";
import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { normalizeEmbeddedRunAttempt } from "./run/attempt-normalization.js";
import {
  makeAttempt,
  makeNormalizationInput,
  makePromptState,
} from "./run/attempt-normalization.test-support.js";
import { MAX_CONSECUTIVE_IDLE_TIMEOUTS_BEFORE_OUTPUT } from "./run/idle-timeout-breaker.js";

function withAssistant(assistant: ReturnType<typeof makeCliUsageAssistant>) {
  return { lastAssistant: assistant as never, currentAttemptAssistant: assistant as never };
}

function makeCliUsageAssistant(stopReason: "aborted" | "error" | "stop", text = "legacy reply") {
  return {
    role: "assistant",
    api: "cli",
    provider: "openai",
    model: "gpt-5.6-luna",
    content: [{ type: "text", text }],
    usage: { input: 128_814, output: 3_000, cacheRead: 992_953, totalTokens: 1_124_767 },
    stopReason,
    timestamp: 1,
  };
}

describe("normalizeEmbeddedRunAttempt", () => {
  it("keeps the physical-attempt source when idle timeouts trip the breaker despite billed partial output", async () => {
    const attempt = {
      ...makeAttempt(),
      modelAttempt: {
        provider: "openai",
        model: "gpt-5.6-luna",
        credentialSource: { kind: "profile" as const },
      },
      terminal: { kind: "timeout" as const, phase: "prompt" as const, source: "idle" as const },
      attemptUsage: { output: 36 },
    };
    const input = makeNormalizationInput(attempt);
    let result: Awaited<ReturnType<typeof normalizeEmbeddedRunAttempt>> | undefined;
    for (let index = 0; index < MAX_CONSECUTIVE_IDLE_TIMEOUTS_BEFORE_OUTPUT; index += 1) {
      result = await normalizeEmbeddedRunAttempt(input);
    }

    assert(result?.action === "complete", `expected complete, got ${result?.action}`);
    expect(result.result.meta.agentMeta?.credentialSource).toEqual({ kind: "profile" });
  });

  it("waits for pending user-turn persistence before deriving retry suppression", async () => {
    const persistence = createDeferred();
    const state = makePromptState(async () => {
      await persistence.promise;
      state.activePrompt.persisted = true;
    });
    let settled = false;

    const resultPromise = normalizeEmbeddedRunAttempt(
      makeNormalizationInput(makeAttempt(), state),
    ).then((result) => {
      settled = true;
      return result;
    });

    await Promise.resolve();
    expect(state.waitForCurrentUserMessagePersistence).toHaveBeenCalledOnce();
    expect(settled).toBe(false);
    expect(state.suppressNextUserMessagePersistence).toBe(false);

    persistence.resolve();
    const result = await resultPromise;

    expect(result.action).toBe("proceed");
    expect(state.suppressNextUserMessagePersistence).toBe(true);
  });

  it("writes canonical assistant abort lifecycle metadata", async () => {
    const assistant = makeCliUsageAssistant("aborted", "");
    const setTerminalLifecycleMeta = vi.fn();
    const attempt = makeAttempt({
      ...withAssistant(assistant),
      setTerminalLifecycleMeta,
    });

    const result = await normalizeEmbeddedRunAttempt(makeNormalizationInput(attempt));

    assert(result.action === "proceed", `expected proceed, got ${result.action}`);
    result.setTerminalLifecycleMeta({ replayInvalid: false, livenessState: "blocked" });
    expect(setTerminalLifecycleMeta).toHaveBeenCalledWith({
      replayInvalid: false,
      livenessState: "blocked",
      stopReason: "aborted",
      aborted: true,
    });
  });
});
