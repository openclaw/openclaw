import { it } from "vitest";
import { usePrefixRandomizedJourney } from "./prompt-cache-prefix-randomized.test-support.js";

const { seeds, runJourney } = usePrefixRandomizedJourney("1,2");

for (const seed of seeds) {
  it(`keeps the session prefix append-only for journey seed ${seed}`, { timeout: 600_000 }, () =>
    runJourney("bedrock-converse-stream", seed),
  );
}
