import { beforeEach, expect, it, vi } from "vitest";
import { sleepWithAbort } from "../../../infra/backoff.js";
import {
  recoverAfterTransportDrop,
  type TransportDropScenario,
} from "./attempt-recovery.test-support.js";

vi.mock("../../../infra/backoff.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../infra/backoff.js")>()),
  sleepWithAbort: vi.fn(async () => {}),
}));
beforeEach(() => vi.mocked(sleepWithAbort).mockClear());

// The stream owner drops a whitespace runaway's partial call; reasoning left on the failed
// reply is not replayed, so the retry resends the user turn instead of a hidden continuation.
it.each<[string, TransportDropScenario, boolean]>([
  ["reasoning only", {}, true],
  ["visible text", { content: [{ type: "text", text: "Partial" }] }, false],
])(
  "after a whitespace runaway with %s, resends the user turn in place: %s",
  async (_name, scenario, replays) => {
    const fixture = await recoverAfterTransportDrop({
      errorCode: "degenerate_output",
      errorMessage: "Tool-call argument stream exceeded the consecutive whitespace limit",
      diagnostics: [],
      ...scenario,
    });
    expect(fixture.recovery.action).toBe("retry");
    expect(fixture.continueFromCurrentTranscript).toHaveBeenCalledExactlyOnceWith({
      includeToolFailureInstruction: false,
      messages: undefined,
      unsettledTail: !replays,
    });
  },
);
