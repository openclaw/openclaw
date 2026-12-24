import { it } from "vitest";
import { compareSharedMessageForks } from "./session-shared-message-fork.test-support.js";
import { withTranscriptDatabase } from "./session-transcript-fixture.test-support.js";

it(
  "forks from any message exactly like an independent copy",
  () => compareSharedMessageForks(withTranscriptDatabase, 120),
  120_000,
);
