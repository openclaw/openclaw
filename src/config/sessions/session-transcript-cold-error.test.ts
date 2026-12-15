import { expect, it } from "vitest";
import {
  SessionTranscriptColdError,
  describeTranscriptCorrectionFailure,
} from "./session-transcript-cold-error.js";

const format = (error: unknown) => (error instanceof Error ? error.message : String(error));

it("names an archived transcript as a skipped correction", () => {
  expect(
    describeTranscriptCorrectionFailure(
      "webchat media finalization",
      new SessionTranscriptColdError("archived-session"),
      format,
    ),
  ).toBe("webchat media finalization skipped: transcript archived before the rewrite committed");
});

it("keeps other correction failures as failures", () => {
  expect(
    describeTranscriptCorrectionFailure(
      "webchat failure correction",
      new Error("writer fence closed"),
      format,
    ),
  ).toBe("webchat failure correction failed: writer fence closed");
});
