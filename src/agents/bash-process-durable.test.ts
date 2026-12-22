import { expect, it } from "vitest";
import { runNodeScript } from "../../test/helpers/run-node-script.js";
import { resolveRuntimeWorkerUrl } from "../infra/runtime-worker-url.js";
import { agentProcessTestEntrypoints } from "./process-runtime.test-support.js";

const FULL_QUEUE_TESTS = "queue (is|stays) full|reads stay full|kept for the next start";

// Two runs of one file, so each half has its own time limit.
it.skipIf(process.platform === "win32").each([
  ["through the host writer broker", "skip"],
  ["while queues are full", "name"],
])("launches and adopts durable session processes %s", async (_scope, filter) => {
  const result = await runNodeScript(
    (workerArgv) => [
      `--test-${filter}-pattern=${FULL_QUEUE_TESTS}`,
      ...workerArgv(resolveRuntimeWorkerUrl(agentProcessTestEntrypoints.durableProcesses)),
    ],
    { ...process.env, NODE_ENV: "test" },
    undefined,
  );
  expect(result.error, result.stderr).toBeUndefined();
  expect(result.status, [result.stdout, result.stderr].join("\n")).toBe(0);
});
