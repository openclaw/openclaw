import { beforeEach, expect, it, vi } from "vitest";
import { sleepWithAbort } from "../../../infra/backoff.js";
import { buildChildCompletionFindings } from "../../subagents/announce/subagent-announce-result.js";
import { resolveRunEntryTerminalOutcome } from "../run-entry-terminal.js";
import {
  handleAssistantFailureAfterRecovery,
  recoverAfterTransportDrop,
  type TransportDropScenario,
} from "./attempt-recovery.test-support.js";
import { buildEmbeddedRunPayloads } from "./payloads.js";
import { resolveEmbeddedRunTerminal } from "./terminal-resolution.js";
import { emptyAssistant, makeTerminalInput } from "./terminal-resolution.test-support.js";

vi.mock("../../../infra/backoff.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../infra/backoff.js")>()),
  sleepWithAbort: vi.fn(async () => {}),
}));
beforeEach(() => vi.mocked(sleepWithAbort).mockClear());

// A whitespace runaway is a model fault: the turn ends at once with a clear reason, with no
// backoff, no resend of the transcript and no failover to another model or profile.
it.each<[string, TransportDropScenario]>([
  ["reasoning only", {}],
  ["no output", { content: [] }],
  ["settled tools before the runaway", { content: [], replaySafe: false }],
])("ends a whitespace runaway as a failure with %s", async (_name, scenario) => {
  const fixture = await recoverAfterTransportDrop({
    errorCode: "degenerate_output",
    errorMessage: "Tool-call argument stream exceeded the consecutive whitespace limit",
    diagnostics: [],
    fallbackConfigured: true,
    ...scenario,
  });
  expect(fixture.recovery).toEqual({ action: "proceed" });
  expect(sleepWithAbort).not.toHaveBeenCalled();
  expect(fixture.continueFromCurrentTranscript).not.toHaveBeenCalled();
  expect(fixture.failoverRetryController.transientRetryCount).toBe(0);
  expect(await handleAssistantFailureAfterRecovery(fixture)).toMatchObject({ action: "proceed" });
  expect(fixture.failoverRetryController.advanceAuthProfile).not.toHaveBeenCalled();
  const [payload] = buildEmbeddedRunPayloads({ ...fixture.attempt, sessionKey: "runaway-test" });
  expect(payload).toMatchObject({ isError: true });
  expect(payload?.text).toContain("The model returned only blank output");
  expect(payload?.text).toContain("ask it to continue, or choose another model.");
});

// Unattended runs (subagents, tasks) report to their parent through the run terminal outcome.
// A runaway arrives there as a failure carrying the same cause-and-next-step copy the person
// sees, never as an empty success, including after visible progress earlier in the turn.
it.each([
  ["reasoning only", [{ type: "thinking" as const, thinking: "Checking which files changed." }]],
  ["no output", []],
  ["visible progress first", [{ type: "text" as const, text: "Found the failing test." }]],
])("hands a whitespace runaway with %s back to the parent as a failure", async (_name, content) => {
  const assistant = emptyAssistant({
    content,
    stopReason: "error",
    errorCode: "degenerate_output",
    errorMessage: "Tool-call argument stream exceeded the consecutive whitespace limit",
  });
  const resolved = await resolveEmbeddedRunTerminal(makeTerminalInput({ assistant }));
  if (resolved.action !== "complete") {
    throw new Error(`expected a completed terminal, got ${resolved.action}`);
  }
  expect(resolved.result.meta).toMatchObject({
    stopReason: "error",
    error: { code: "degenerate_output" },
  });
  const outcome = resolveRunEntryTerminalOutcome({
    result: resolved.result,
    fallbackExhausted: false,
  });
  expect(outcome).toMatchObject({ status: "error" });
  // What the parent model reads about its child.
  const findings = buildChildCompletionFindings([
    {
      childSessionKey: "agent:main:subagent:runaway",
      task: "Fix the failing test",
      createdAt: 1,
      execution: { endedAt: 2, outcome: { status: "error", error: outcome.error } },
    },
  ]);
  expect(findings).toContain("status: error: ⚠️ The model returned only blank output");
  expect(findings).toContain("ask it to continue, or choose another model.");
});
