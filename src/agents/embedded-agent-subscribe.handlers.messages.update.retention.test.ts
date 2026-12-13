import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { runNodeScript } from "../../test/helpers/run-node-script.js";

it("holds one copy of a streaming reply while its deltas arrive", async ({ signal }) => {
  const result = await runNodeScript(
    [
      "--expose-gc",
      "--import",
      "./scripts/tsx.mjs",
      "scripts/perf/assistant-text-update-measure.ts",
      "--mode",
      "retention",
      "--workload",
      "responses-final",
      "--warmup",
      "1",
      "--max-retained-mib",
      "8",
    ],
    process.env,
    undefined,
    { cwd: fileURLToPath(new URL("../../", import.meta.url)), signal },
  );
  expect(result.error).toBeUndefined();
  expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
});
