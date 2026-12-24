import { it } from "vitest";
import { compareSharedHistories } from "./session-shared-history.test-support.js";
import { withTranscriptDatabase } from "./session-transcript-fixture.test-support.js";

it(
  "keeps shared forks identical to independent copies through every kind of edit",
  () => compareSharedHistories(withTranscriptDatabase, 60),
  600_000,
);
