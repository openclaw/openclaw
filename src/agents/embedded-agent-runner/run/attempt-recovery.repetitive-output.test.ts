import { beforeEach, expect, it, vi } from "vitest";
import { sleepWithAbort } from "../../../infra/backoff.js";
import {
  handleAssistantFailureAfterRecovery,
  recoverAfterTransportDrop,
  type TransportDropScenario,
} from "./attempt-recovery.test-support.js";

vi.mock("../../../infra/backoff.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../infra/backoff.js")>()),
  sleepWithAbort: vi.fn(async () => {}),
}));
beforeEach(() => vi.mocked(sleepWithAbort).mockClear());

const stopped = {
  errorCode: "openclaw_repetitive_output",
  errorMessage: "Repetitive output stopped. Shorten or rephrase your request before retrying.",
  diagnostics: [],
  content: [{ type: "text", text: "[Repetitive output stopped]" }],
  assistantTexts: ["[Repetitive output stopped]"],
  fallbackConfigured: true,
} satisfies TransportDropScenario;

it.each<[string, TransportDropScenario]>([
  ["no prior completed tools", { noTools: true }],
  ["admitted tools still active", { activeCount: 1 }],
  [
    "answer text kept before the stop",
    {
      content: [
        { type: "text", text: "The note is written." },
        { type: "text", text: "[Repetitive output stopped]" },
      ],
      assistantTexts: ["The note is written.", "[Repetitive output stopped]"],
    },
  ],
])("does not continue a repetition stop with %s", async (_name, scenario) => {
  const fixture = await recoverAfterTransportDrop({ ...stopped, ...scenario });
  expect(fixture.recovery).toEqual({ action: "proceed" });
  expect(fixture.continueFromCurrentTranscript).not.toHaveBeenCalled();
  expect(fixture.failoverRetryController.transientRetryCount).toBe(0);
});

it("continues settled tool results once per run after a repetition stop", async () => {
  const fixture = await recoverAfterTransportDrop({ ...stopped, replaySafe: false });
  expect(fixture.recovery).toMatchObject({ action: "retry", lastRetryFailoverReason: null });
  expect(fixture.markOwnedTranscriptRetry).toHaveBeenCalledOnce();
  expect(fixture.continueFromCurrentTranscript).toHaveBeenCalledExactlyOnceWith({
    unsettledTail: true,
    includeToolFailureInstruction: false,
  });
  // A good model step in between does not buy a second continue: the next stop is terminal.
  fixture.contextRecoveryState
    .beginAttempt(undefined)
    .onContextAccountingEvent({ kind: "model", contextTokens: undefined, successful: true });
  expect(await fixture.recover()).toEqual({ action: "proceed" });
  expect(fixture.continueFromCurrentTranscript).toHaveBeenCalledOnce();
  expect(sleepWithAbort).not.toHaveBeenCalled();
  expect(fixture.failoverRetryController.transientRetryCount).toBe(0);
  expect(await handleAssistantFailureAfterRecovery(fixture)).toMatchObject({ action: "proceed" });
  expect(fixture.failoverRetryController.advanceAuthProfile).not.toHaveBeenCalled();
});
