import { describe, expect, it } from "vitest";
import { mergeEmbeddedAgentRunResultForModelFallbackExhaustion } from "../../agents/embedded-agent-runner/result-fallback-classifier.js";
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

  it("does not give a clean winner without a request an earlier candidate's request", () => {
    const records: Parameters<typeof recordFallbackContinuation>[0] = [];
    recordFallbackContinuation(records, {
      result: createResult("failed"),
      continueWorkRequests: [{ reason: "the failed candidate", delaySeconds: 5 }],
    });
    const winner: EmbeddedAgentRunResult = { payloads: undefined, meta: { durationMs: 1 } };
    recordFallbackContinuation(records, { result: winner, continueWorkRequests: [] });

    expect(
      selectFallbackContinuationMetadata({ ...winner, meta: { ...winner.meta } }, records)
        .continueWorkRequests,
    ).toEqual([]);
  });

  it("keeps the preferred candidate's request when the exhausted result carries the latest one", () => {
    const records: Parameters<typeof recordFallbackContinuation>[0] = [];
    const preferredResult = createResult("preferred");
    const latestResult = createResult("latest");
    recordFallbackContinuation(records, {
      result: preferredResult,
      continueWorkRequests: [{ reason: "continue preferred", delaySeconds: 5 }],
    });
    recordFallbackContinuation(records, {
      result: latestResult,
      continueWorkRequests: [{ reason: "continue latest", delaySeconds: 10 }],
    });

    expect(
      selectFallbackContinuationMetadata(
        mergeEmbeddedAgentRunResultForModelFallbackExhaustion({ latestResult, preferredResult }),
        records,
      ).continueWorkRequests,
    ).toEqual([{ reason: "continue preferred", delaySeconds: 5 }]);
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
