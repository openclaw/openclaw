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

it("recognizes an archived transcript error rebuilt from the SQLite worker", () => {
  const transported = Object.assign(new Error("Transcript is in cold storage."), {
    name: "SessionTranscriptColdError",
    code: "TRANSCRIPT_COLD",
  });
  expect(
    describeTranscriptCorrectionFailure("webchat failure correction", transported, format),
  ).toBe("webchat failure correction skipped: transcript archived before the rewrite committed");
  expect(
    describeTranscriptCorrectionFailure(
      "webchat failure correction",
      Object.assign(new Error("other"), { code: "TRANSCRIPT_COLD" }),
      format,
    ),
  ).toBe("webchat failure correction failed: other");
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
