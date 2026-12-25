import { describe, expect, it } from "vitest";
import { mergeRunEntryExecutionTrace } from "../../agents/embedded-agent-runner/run-entry-terminal.js";
import type { EmbeddedAgentRunResult } from "./agent-runner-execution.types.js";
import {
  recordFallbackContinuation,
  selectFallbackContinuationMetadata,
} from "./agent-runner-fallback-candidate.js";

function createResult(text: string): EmbeddedAgentRunResult {
  return {
    payloads: [{ text }],
    meta: {
      durationMs: 1,
      error: {
        kind: "incomplete_turn",
        message: `${text} failed`,
      },
    },
  };
}

describe("selectFallbackContinuationMetadata", () => {
  it("keeps the request of a clean turn that has neither payloads nor an error", () => {
    const records: Parameters<typeof recordFallbackContinuation>[0] = [];
    const result: EmbeddedAgentRunResult = { payloads: undefined, meta: { durationMs: 1 } };
    const continueWorkRequests = [{ reason: "next step", delaySeconds: 30 }];
    recordFallbackContinuation(records, {
      result: { payloads: undefined, meta: { durationMs: 1 } },
      continueWorkRequests: [{ reason: "an earlier candidate", delaySeconds: 5 }],
    });
    recordFallbackContinuation(records, { result, continueWorkRequests });

    const finished = mergeRunEntryExecutionTrace({
      result,
      config: {},
      terminalStatus: "ok",
      provider: "openai",
      model: "gpt",
      requestedProvider: "openai",
      requestedModel: "gpt",
      fallbackAttempts: [],
    });

    expect(finished).not.toBe(result);
    expect(selectFallbackContinuationMetadata(finished, records).continueWorkRequests).toBe(
      continueWorkRequests,
    );
  });

  it("keeps requests from an earlier preferred result after exhausted-result merging", () => {
    const preferredResult = createResult("preferred");
    const latestResult = createResult("latest");
    const mergedResult: EmbeddedAgentRunResult = {
      ...latestResult,
      payloads: preferredResult.payloads,
      meta: {
        ...latestResult.meta,
        error: preferredResult.meta.error,
      },
    };

    expect(
      selectFallbackContinuationMetadata(mergedResult, [
        {
          result: preferredResult,
          continueWorkRequests: [{ reason: "continue preferred", delaySeconds: 5 }],
          compactionTraceparent: "00-preferred",
          rawContinuationText: "preferred\n[[CONTINUE_DELEGATE: preferred task]]",
        },
        {
          result: latestResult,
          continueWorkRequests: [{ reason: "continue latest", delaySeconds: 10 }],
          compactionTraceparent: "00-latest",
          rawContinuationText: "latest\n[[CONTINUE_DELEGATE: latest task]]",
        },
      ]),
    ).toEqual({
      continueWorkRequests: [{ reason: "continue preferred", delaySeconds: 5 }],
      compactionTraceparent: "00-preferred",
      rawContinuationText: "preferred\n[[CONTINUE_DELEGATE: preferred task]]",
    });
  });
});
