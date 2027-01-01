import { afterEach, beforeEach, expect, it } from "vitest";
import { releaseRunEntryTurnState } from "../agents/embedded-agent-runner/run-entry-turn-state.js";
import { assertModelFallbackTranscriptContinuable } from "../agents/model-fallback-transcript-continuation.js";
import {
  claimAgentRunContext,
  getAgentRunContext,
  registerAgentRunContext,
  resetAgentRunRegistryForTest,
} from "./agent-run-registry.js";

beforeEach(resetAgentRunRegistryForTest);
afterEach(resetAgentRunRegistryForTest);

const handoff = { unsettledTail: true };

it("preserves an in-flight transcript continuation across a lifecycle replacement", () => {
  registerAgentRunContext("run", {
    sessionKey: "agent:main:test",
    lifecycleGeneration: "gen-1",
    transcriptContinuation: handoff,
  });
  claimAgentRunContext("run", {
    sessionKey: "agent:main:test",
    lifecycleGeneration: "gen-2",
  });
  expect(getAgentRunContext("run")?.transcriptContinuation).toEqual(handoff);
  expect(() => assertModelFallbackTranscriptContinuable("run", "CLI")).toThrow(
    /cannot continue this turn after its completed tool calls/,
  );
});

it("starts a fresh registration clean and still clears at end of turn", () => {
  registerAgentRunContext("fresh", { sessionKey: "agent:main:fresh" });
  expect(getAgentRunContext("fresh")?.transcriptContinuation).toBeUndefined();
  expect(() => assertModelFallbackTranscriptContinuable("fresh", "CLI")).not.toThrow();

  registerAgentRunContext("handoff-run", {
    sessionKey: "agent:main:handoff",
    transcriptContinuation: handoff,
  });
  releaseRunEntryTurnState("handoff-run");
  expect(getAgentRunContext("handoff-run")?.transcriptContinuation).toBeUndefined();
});
