import { it } from "vitest";
import { verifyRecordingDecision } from "./recording-decision.test-support.js";
import { withTranscriptDatabase } from "./session-transcript-fixture.test-support.js";
it("closes both prepared recording writers before allowing one successor", () =>
  verifyRecordingDecision(withTranscriptDatabase));
