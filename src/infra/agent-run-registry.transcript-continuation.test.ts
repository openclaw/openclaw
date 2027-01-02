import { expectDefined } from "@openclaw/normalization-core/expect";
import { afterEach, beforeEach, expect, it } from "vitest";
import { releaseRunEntryTurnState } from "../agents/embedded-agent-runner/run-entry-turn-state.js";
import { assertModelFallbackTranscriptContinuable } from "../agents/model-fallback-transcript-continuation.js";
import {
  claimAgentRunContext,
  claimAgentRunDelegatedAuthority,
  getAgentRunContext,
  registerAgentRunContext,
  releaseAgentRunDelegatedAuthority,
  resetAgentRunRegistryForTest,
  validateAgentRunDelegatedAuthority,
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

it("keeps the handoff through a delegated-authority rebind and clears at final release", () => {
  registerAgentRunContext("rebind-run", {
    sessionKey: "agent:main:rebind",
    transcriptContinuation: handoff,
  });
  const first = claimAgentRunDelegatedAuthority({ instanceId: "candidate-1", runId: "rebind-run" });
  expect(() => assertModelFallbackTranscriptContinuable("rebind-run", "CLI")).toThrow(
    /cannot continue this turn after its completed tool calls/,
  );
  // Candidate transition: the replacement authority claims while the prior
  // claim is released. The owner set must never empty in between, or the
  // context (and the handoff with it) is deleted before CLI admission.
  const second = claimAgentRunDelegatedAuthority({
    instanceId: "candidate-2",
    runId: "rebind-run",
  });
  expect(validateAgentRunDelegatedAuthority(first)).toBe(false);
  expect(getAgentRunContext("rebind-run")?.transcriptContinuation).toEqual(handoff);
  expect(() => assertModelFallbackTranscriptContinuable("rebind-run", "CLI")).toThrow(
    /cannot continue this turn after its completed tool calls/,
  );
  // A context registered outside the claim survives delegated release by design
  // (preserveAfterRelease), with the handoff intact.
  releaseAgentRunDelegatedAuthority(second);
  expect(getAgentRunContext("rebind-run")?.transcriptContinuation).toEqual(handoff);
  // A claim-created context has no pre-existing generation, so the final
  // release still clears it.
  const fresh = claimAgentRunDelegatedAuthority({
    instanceId: "candidate-3",
    runId: "fresh-claim-run",
  });
  expect(getAgentRunContext("fresh-claim-run")).toBeDefined();
  releaseAgentRunDelegatedAuthority(fresh);
  expect(getAgentRunContext("fresh-claim-run")).toBeUndefined();
});

it("keeps a claim-created handoff across a delegated-authority rebind", () => {
  // Production shape (raw-429 serial): the first candidate's delegated claim
  // creates the registry context, the accepted settled-tools handoff sets the
  // flag on it, and the replacement candidate claims while the prior claim is
  // still held. A release-first transition would empty the owner set and clear
  // the claim-created context (no preserveAfterRelease) before CLI admission.
  const first = claimAgentRunDelegatedAuthority({
    instanceId: "candidate-1",
    runId: "created-run",
  });
  const created = expectDefined(getAgentRunContext("created-run"));
  created.transcriptContinuation = handoff;
  const second = claimAgentRunDelegatedAuthority({
    instanceId: "candidate-2",
    runId: "created-run",
  });
  expect(validateAgentRunDelegatedAuthority(first)).toBe(false);
  expect(getAgentRunContext("created-run")?.transcriptContinuation).toEqual(handoff);
  expect(() => assertModelFallbackTranscriptContinuable("created-run", "CLI")).toThrow(
    /cannot continue this turn after its completed tool calls/,
  );
  // The claim-created context still clears at its final release.
  releaseAgentRunDelegatedAuthority(second);
  expect(getAgentRunContext("created-run")).toBeUndefined();
});
