import { it } from "vitest";
import { compareSharedForkSelection } from "./session-shared-fork-selection.test-support.js";
import { withTranscriptDatabase } from "./session-transcript-fixture.test-support.js";

it(
  "shares only cuts that the complete fork planner would copy unchanged",
  () => compareSharedForkSelection(withTranscriptDatabase, 160),
  120_000,
);
