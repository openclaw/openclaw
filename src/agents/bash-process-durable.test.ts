import { expect, it } from "vitest";
import { runNodeScript } from "../../test/helpers/run-node-script.js";
import { resolveRuntimeWorkerUrl } from "../infra/runtime-worker-url.js";
import { agentProcessTestEntrypoints } from "./process-runtime.test-support.js";

const KEPT = "kept for the next start";
const FULL_QUEUES = `queue (is|stays) full|reads stay full|${KEPT}`;
const LOST_COMMANDS = "^keeps a lost command|^reports an ordinary command";

// Five runs of one file, so each part has its own time limit.
it.skipIf(process.platform === "win32").each([
  ["through the host writer broker", [`--test-skip-pattern=${FULL_QUEUES}`]],
  [
    "while queues are full",
    [`--test-name-pattern=${FULL_QUEUES}`, `--test-skip-pattern=${LOST_COMMANDS}|${KEPT}`],
  ],
  ["when a result was kept for the next start", [`--test-name-pattern=${KEPT}`]],
  ["when a stop lost a command", [`--test-name-pattern=${LOST_COMMANDS}(?!.* (never|every) )`]],
  ["when a stop had all or no room", ["--test-name-pattern=(never has room|every write)$"]],
])("launches and adopts durable session processes %s", async (_scope, filters) => {
  const result = await runNodeScript(
    (workerArgv) => [
      ...filters,
      ...workerArgv(resolveRuntimeWorkerUrl(agentProcessTestEntrypoints.durableProcesses)),
    ],
    { ...process.env, NODE_ENV: "test" },
    undefined,
    // Live, so that a time limit still shows how long each case took.
    { onReady: (child) => void child.stdout!.pipe(process.stdout, { end: false }) },
  );
  expect(result.error, result.stderr).toBeUndefined();
  expect(result.status, [result.stdout, result.stderr].join("\n")).toBe(0);
});
