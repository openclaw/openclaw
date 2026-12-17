import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { runRetentionNodeScript } from "../../../test/helpers/run-node-script.js";
import type { ContextRetentionResult } from "./agent-loop.retention.test-support.js";
import { agentCoreRetentionEntrypoints } from "./retention-runtime.test-support.js";

it("releases replaced histories and settled agents through retained tool contexts", async ({
  signal,
}) => {
  const result = await runRetentionNodeScript(agentCoreRetentionEntrypoints.context, {
    cwd: fileURLToPath(new URL("../../../", import.meta.url)),
    signal,
  });
  expect(result.error, result.stderr).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  const observed: ContextRetentionResult = JSON.parse(result.stdout);
  expect(observed).toEqual({
    calls: 5,
    replacements: 4,
    observedHistories: 4,
    retained: [],
    completed: true,
    settledToolContext: {
      snapshots: 1,
      agentRetained: false,
      historyRetained: false,
      attributionPreserved: true,
      pendingInput: false,
    },
  });
}, 30_000);
