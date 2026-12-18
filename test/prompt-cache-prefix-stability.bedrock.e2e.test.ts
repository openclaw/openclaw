import { it } from "vitest";
import { usePrefixStabilityJourney } from "./prompt-cache-prefix-stability.test-support.js";

const runJourney = usePrefixStabilityJourney();

it(
  "keeps one session prefix append-only through every trigger until compaction",
  { timeout: 400_000 },
  () => runJourney("bedrock-converse-stream"),
);
