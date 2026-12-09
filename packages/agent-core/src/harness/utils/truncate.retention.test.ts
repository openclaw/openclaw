import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { runRetentionNodeScript } from "../../../../../test/helpers/run-node-script.js";
import { agentCoreRetentionEntrypoints } from "../../retention-runtime.test-support.js";

it.for([64, 4096])(
  "owns head output with a %i limit",
  { timeout: 30_000 },
  async (limit, { signal }) => {
    const result = await runRetentionNodeScript(
      agentCoreRetentionEntrypoints.truncate,
      {
        cwd: fileURLToPath(new URL("../../../../../", import.meta.url)),
        signal,
      },
      [String(limit)],
    );
    expect(result.error, result.stderr).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    const observed = JSON.parse(result.stdout);
    expect(observed.results).toHaveLength(8);
    // Eight small outputs may allocate, but must not retain eight 2MiB sources.
    expect(observed.heapUsedIncrease).toBeLessThan(1024 * 1024);
    expect(observed.externalIncrease).toBeLessThan(1024 * 1024);
  },
);
