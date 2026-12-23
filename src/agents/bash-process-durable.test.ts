import { expect, it } from "vitest";
import { runNodeScript } from "../../test/helpers/run-node-script.js";
import { resolveRuntimeWorkerUrl } from "../infra/runtime-worker-url.js";
import { agentProcessTestEntrypoints } from "./process-runtime.test-support.js";

const FULL_QUEUES = "queue (is|stays) full|reads stay full|kept for the next start";
const LOST_COMMANDS = "^reports an ordinary command|^keeps a lost command";

// Three runs of one file, so each part has its own time limit.
it.skipIf(process.platform === "win32").each([
  ["through the host writer broker", [`--test-skip-pattern=${FULL_QUEUES}`]],
  [
    "while queues are full",
    [`--test-name-pattern=${FULL_QUEUES}`, `--test-skip-pattern=${LOST_COMMANDS}`],
  ],
  ["when a stop lost an ordinary command", [`--test-name-pattern=${LOST_COMMANDS}`]],
])("launches and adopts durable session processes %s", async (_scope, filters) => {
  const result = await runNodeScript(
    (workerArgv) => [
      ...filters,
      ...workerArgv(resolveRuntimeWorkerUrl(agentProcessTestEntrypoints.durableProcesses)),
    ],
    { ...process.env, NODE_ENV: "test" },
    undefined,
  );
  expect(result.error, result.stderr).toBeUndefined();
  expect(result.status, [result.stdout, result.stderr].join("\n")).toBe(0);
});
